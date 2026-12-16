<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  ref,
  watch,
} from 'vue';
import {
  CopyPlus,
  Eraser,
  FolderOpen,
  Lasso,
  Loader2,
  RotateCcw,
  Sparkles,
  SquareDashed,
  Wand2,
  X,
} from '@lucide/vue';
import type { Point, SamPromptPoint } from '@/types/editor';
import {
  activeLibrary,
  editorState,
  placeAssetOnCanvas,
  resolvedTheme,
  showToast,
} from '@/store/editor';
import {
  generateId,
  registerBlobResource,
  registerCanvasResource,
} from '@/store/resources';
import {
  combineMasks,
  createMagicWandMask,
  createPolygonMask,
  createRectMask,
  extractMaskedCutoutCanvas,
  featherAlphaMask,
  getImageElementImageData,
  type MaskCombineMode,
  maskHasSelection,
  renderMaskOverlayToCanvas,
} from '@/utils/segmentation';
import {
  decodeSamMask,
  encodeImageForSam,
  samStatus,
} from '@/utils/samClient';

type ModalTool = 'rect' | 'lasso' | 'wand' | 'sam';

const modalCanvasRef = ref<HTMLCanvasElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);

const activeTool = ref<ModalTool>('wand');
const sourceImg = ref<HTMLImageElement | null>(null);
const sourceImageData = ref<ImageData | null>(null);
const sourceKey = ref('');
const sourceName = ref('外部素材图');

const mask = ref<Uint8Array | null>(null);
const maskVer = ref(0);
const overlayCanvas = document.createElement('canvas');

const previewPts = ref<Point[]>([]);
const samPts = ref<SamPromptPoint[]>([]);
const samBox = ref<[number, number, number, number] | null>(null);

const wandTolerance = ref(32);
const wandContiguous = ref(true);
const featherPx = ref(1);

let dragging = false;
let dragCombine: MaskCombineMode = 'replace';
let dragPts: Point[] = [];

const hasSelection = computed(() => {
  void maskVer.value;
  return maskHasSelection(mask.value);
});

async function loadExternalBlob(blob: Blob, name: string) {
  const res = await registerBlobResource(blob, name);
  sourceImg.value = res.image;
  sourceName.value = name.replace(/\.[^.]+$/, '') || '外部抠图';
  sourceKey.value = `ext:${res.id}`;
  sourceImageData.value = getImageElementImageData(res.image, res.width, res.height);
  clearSelection();
  nextTick(() => {
    redraw();
    if (activeTool.value === 'sam') {
      void prepareSam();
    }
  });
}

watch(
  () => editorState.externalCutoutOpen,
  async (open) => {
    if (open && editorState.externalCutoutFile) {
      await loadExternalBlob(editorState.externalCutoutFile, editorState.externalCutoutFile.name);
      editorState.externalCutoutFile = null;
    } else if (open) {
      nextTick(() => redraw());
    }
  },
);

watch([activeTool, resolvedTheme], ([t]) => {
  if (t === 'sam' && sourceImageData.value) {
    void prepareSam();
  }
  redraw();
});

async function prepareSam() {
  if (!sourceImageData.value || !sourceKey.value) return;
  try {
    await encodeImageForSam(sourceKey.value, sourceImageData.value, editorState.samModelSource);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '加载 SlimSAM 失败', 'error');
  }
}

async function runSam() {
  if (!sourceImageData.value || !sourceKey.value) return;
  if (samPts.value.length === 0 && !samBox.value) {
    setMask(null);
    return;
  }
  try {
    await encodeImageForSam(sourceKey.value, sourceImageData.value, editorState.samModelSource);
    const { mask: raw } = await decodeSamMask(sourceKey.value, samPts.value, samBox.value);
    const out =
      featherPx.value > 0
        ? featherAlphaMask(raw, sourceImageData.value.width, sourceImageData.value.height, featherPx.value)
        : raw;
    setMask(out);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'AI 抠图失败', 'error');
  }
}

function setMask(next: Uint8Array | null) {
  mask.value = next;
  maskVer.value++;
  if (next && sourceImageData.value && maskHasSelection(next)) {
    renderMaskOverlayToCanvas(
      overlayCanvas,
      next,
      sourceImageData.value.width,
      sourceImageData.value.height,
    );
  }
  redraw();
}

function clearSelection() {
  mask.value = null;
  maskVer.value++;
  previewPts.value = [];
  samPts.value = [];
  samBox.value = null;
  redraw();
}

function getLayout() {
  const canvas = modalCanvasRef.value;
  const img = sourceImg.value;
  const data = sourceImageData.value;
  if (!canvas || !img || !data) return null;
  const rect = canvas.getBoundingClientRect();
  const cw = Math.max(200, rect.width);
  const ch = Math.max(200, rect.height);
  const pad = 24;
  const scale = Math.min((cw - pad * 2) / data.width, (ch - pad * 2) / data.height);
  const drawW = data.width * scale;
  const drawH = data.height * scale;
  const ox = (cw - drawW) / 2;
  const oy = (ch - drawH) / 2;
  return { cw, ch, scale, ox, oy, drawW, drawH, imgW: data.width, imgH: data.height };
}

function clientToImagePt(clientX: number, clientY: number): Point | null {
  const canvas = modalCanvasRef.value;
  const layout = getLayout();
  if (!canvas || !layout) return null;
  const rect = canvas.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  return {
    x: (sx - layout.ox) / layout.scale,
    y: (sy - layout.oy) / layout.scale,
  };
}

function redraw() {
  const canvas = modalCanvasRef.value;
  const img = sourceImg.value;
  const layout = getLayout();
  if (!canvas || !img || !layout) return;

  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(layout.cw * dpr);
  canvas.height = Math.round(layout.ch * dpr);
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, layout.cw, layout.ch);

  // Image frame
  ctx.fillStyle = resolvedTheme.value === 'light' ? '#dcdcdc' : '#2c2c2c';
  ctx.fillRect(layout.ox, layout.oy, layout.drawW, layout.drawH);
  ctx.drawImage(img, layout.ox, layout.oy, layout.drawW, layout.drawH);

  if (hasSelection.value) {
    ctx.drawImage(overlayCanvas, layout.ox, layout.oy, layout.drawW, layout.drawH);
  }

  if (previewPts.value.length >= 2) {
    ctx.beginPath();
    ctx.moveTo(
      layout.ox + previewPts.value[0].x * layout.scale,
      layout.oy + previewPts.value[0].y * layout.scale,
    );
    for (let i = 1; i < previewPts.value.length; i++) {
      ctx.lineTo(
        layout.ox + previewPts.value[i].x * layout.scale,
        layout.oy + previewPts.value[i].y * layout.scale,
      );
    }
    ctx.closePath();
    ctx.fillStyle = 'rgba(76, 154, 255, 0.2)';
    ctx.fill();
    ctx.strokeStyle = '#4c9aff';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([5, 3]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (activeTool.value === 'sam') {
    if (samBox.value) {
      const bx = layout.ox + samBox.value[0] * layout.scale;
      const by = layout.oy + samBox.value[1] * layout.scale;
      const bw = (samBox.value[2] - samBox.value[0]) * layout.scale;
      const bh = (samBox.value[3] - samBox.value[1]) * layout.scale;
      ctx.strokeStyle = '#4c9aff';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(bx, by, bw, bh);
      ctx.setLineDash([]);
    }
    for (const p of samPts.value) {
      ctx.beginPath();
      ctx.arc(
        layout.ox + p.x * layout.scale,
        layout.oy + p.y * layout.scale,
        6,
        0,
        Math.PI * 2,
      );
      ctx.fillStyle = p.label === 1 ? '#22c55e' : '#ef4444';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }
}

function onPointerDown(e: PointerEvent) {
  if (!sourceImageData.value) return;
  const pt = clientToImagePt(e.clientX, e.clientY);
  if (!pt) return;
  const { width, height } = sourceImageData.value;

  if (activeTool.value === 'sam' && (e.button === 2 || e.altKey)) {
    if (pt.x >= 0 && pt.y >= 0 && pt.x <= width && pt.y <= height) {
      samPts.value.push({ x: pt.x, y: pt.y, label: 0 });
      void runSam();
      redraw();
    }
    return;
  }

  if (e.button !== 0) return;

  dragCombine = e.shiftKey ? 'add' : e.altKey ? 'subtract' : 'replace';

  if (activeTool.value === 'wand') {
    if (pt.x < 0 || pt.y < 0 || pt.x >= width || pt.y >= height) return;
    const m = createMagicWandMask(
      sourceImageData.value,
      pt.x,
      pt.y,
      wandTolerance.value,
      wandContiguous.value,
      featherPx.value,
    );
    setMask(combineMasks(mask.value, m, dragCombine));
    return;
  }

  modalCanvasRef.value?.setPointerCapture(e.pointerId);
  dragging = true;
  dragPts = [pt];
  previewPts.value = [pt];
}

function onPointerMove(e: PointerEvent) {
  if (!dragging) return;
  const pt = clientToImagePt(e.clientX, e.clientY);
  if (!pt) return;
  if (activeTool.value === 'rect' || activeTool.value === 'sam') {
    const p1 = dragPts[0];
    dragPts = [p1, pt];
    previewPts.value = [
      { x: p1.x, y: p1.y },
      { x: pt.x, y: p1.y },
      { x: pt.x, y: pt.y },
      { x: p1.x, y: pt.y },
    ];
  } else {
    const last = dragPts[dragPts.length - 1];
    if (Math.hypot(pt.x - last.x, pt.y - last.y) >= 2) {
      dragPts.push(pt);
      previewPts.value = [...dragPts];
    }
  }
  redraw();
}

function onPointerUp(e: PointerEvent) {
  if (!dragging) return;
  dragging = false;
  modalCanvasRef.value?.releasePointerCapture(e.pointerId);
  previewPts.value = [];

  const data = sourceImageData.value;
  if (!data) return;

  if (activeTool.value === 'rect' && dragPts.length >= 2) {
    const m = createRectMask(data.width, data.height, dragPts[0], dragPts[1], featherPx.value);
    if (maskHasSelection(m)) setMask(combineMasks(mask.value, m, dragCombine));
  } else if (activeTool.value === 'lasso' && dragPts.length >= 3) {
    const m = createPolygonMask(data.width, data.height, dragPts, featherPx.value);
    if (maskHasSelection(m)) setMask(combineMasks(mask.value, m, dragCombine));
  } else if (activeTool.value === 'sam') {
    const p1 = dragPts[0];
    const p2 = dragPts[1] ?? p1;
    if (Math.hypot(p2.x - p1.x, p2.y - p1.y) >= 8) {
      samBox.value = [
        Math.max(0, Math.min(p1.x, p2.x)),
        Math.max(0, Math.min(p1.y, p2.y)),
        Math.min(data.width, Math.max(p1.x, p2.x)),
        Math.min(data.height, Math.max(p1.y, p2.y)),
      ];
    } else if (p1.x >= 0 && p1.y >= 0 && p1.x <= data.width && p1.y <= data.height) {
      samPts.value.push({ x: p1.x, y: p1.y, label: 1 });
    }
    void runSam();
  }
  redraw();
}

async function extractToLibrary(alsoPlaceOnCanvas = false) {
  if (!sourceImageData.value || !mask.value) return;
  const extracted = extractMaskedCutoutCanvas(sourceImageData.value, mask.value);
  if (!extracted) {
    showToast('选区内没有像素', 'info');
    return;
  }

  const itemName = `${sourceName.value}_${activeLibrary.value.items.length + 1}`;
  const res = await registerCanvasResource(extracted.canvas, `${itemName}.png`);
  const asset = {
    id: generateId('asset'),
    name: itemName,
    kind: 'bitmap' as const,
    thumbnailUrl: res.objectUrl,
    width: res.width,
    height: res.height,
    resourceId: res.id,
  };
  activeLibrary.value.items.unshift(asset);

  if (alsoPlaceOnCanvas) {
    placeAssetOnCanvas(asset);
    showToast(`已入库并放置到画布`, 'success');
  } else {
    showToast(`已存入素材库「${activeLibrary.value.name}」（可继续抠下一块）`, 'success');
  }
  clearSelection();
}

async function onPickFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    await loadExternalBlob(file, file.name);
  }
  input.value = '';
}

onBeforeUnmount(() => {
  dragging = false;
});
</script>

<template>
  <div
    v-if="editorState.externalCutoutOpen"
    class="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
  >
    <div
      class="w-full max-w-5xl h-[86vh] rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl flex flex-col overflow-hidden"
    >
      <!-- Modal Header -->
      <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-slate-800">
        <div class="flex items-center gap-2">
          <span class="text-sm font-semibold text-slate-100">从外部图片专门抠取素材</span>
          <span class="text-xs text-slate-400">
            → 存入当前库「{{ activeLibrary.name }}」
          </span>
        </div>

        <div class="flex items-center gap-2">
          <input
            ref="fileInputRef"
            type="file"
            accept="image/*"
            class="hidden"
            @change="onPickFile"
          />
          <button
            type="button"
            class="flex items-center gap-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs px-3 py-1.5 cursor-pointer"
            @click="fileInputRef?.click()"
          >
            <FolderOpen class="w-3.5 h-3.5" />
            <span>选择/更换外部图片</span>
          </button>
          <button
            type="button"
            class="p-1.5 rounded-lg text-slate-400 hover:text-slate-50 hover:bg-slate-800 cursor-pointer"
            @click="editorState.externalCutoutOpen = false"
          >
            <X class="w-4 h-4" />
          </button>
        </div>
      </div>

      <!-- Tool Sub-bar -->
      <div class="flex flex-wrap items-center gap-2 px-4 py-2 bg-slate-950/60 border-b border-slate-800 text-xs">
        <div class="flex items-center gap-1 bg-slate-800/80 p-0.5 rounded-lg">
          <button
            type="button"
            class="flex items-center gap-1 px-2.5 py-1 rounded-md transition cursor-pointer"
            :class="activeTool === 'rect' ? 'bg-blue-600 text-white' : 'text-slate-300 hover:text-slate-50'"
            @click="activeTool = 'rect'"
          >
            <SquareDashed class="w-3.5 h-3.5" />
            <span>矩形框选</span>
          </button>
          <button
            type="button"
            class="flex items-center gap-1 px-2.5 py-1 rounded-md transition cursor-pointer"
            :class="activeTool === 'lasso' ? 'bg-blue-600 text-white' : 'text-slate-300 hover:text-slate-50'"
            @click="activeTool = 'lasso'"
          >
            <Lasso class="w-3.5 h-3.5" />
            <span>自由套索</span>
          </button>
          <button
            type="button"
            class="flex items-center gap-1 px-2.5 py-1 rounded-md transition cursor-pointer"
            :class="activeTool === 'wand' ? 'bg-blue-600 text-white' : 'text-slate-300 hover:text-slate-50'"
            @click="activeTool = 'wand'"
          >
            <Wand2 class="w-3.5 h-3.5" />
            <span>颜色魔棒</span>
          </button>
          <button
            type="button"
            class="flex items-center gap-1 px-2.5 py-1 rounded-md transition cursor-pointer"
            :class="activeTool === 'sam' ? 'bg-blue-600 text-white' : 'text-slate-300 hover:text-slate-50'"
            @click="activeTool = 'sam'"
          >
            <Sparkles class="w-3.5 h-3.5" />
            <span>AI 智能抠图</span>
          </button>
        </div>

        <template v-if="activeTool === 'wand'">
          <span class="text-slate-400 ml-2">容差 {{ wandTolerance }}</span>
          <input v-model.number="wandTolerance" type="range" min="1" max="120" class="w-24 accent-blue-400" />
          <label class="flex items-center gap-1 text-slate-300 cursor-pointer">
            <input v-model="wandContiguous" type="checkbox" class="accent-blue-400" />
            <span>仅连通区</span>
          </label>
        </template>

        <template v-if="activeTool === 'sam'">
          <select
            v-model="editorState.samModelSource"
            class="bg-slate-800 text-slate-200 rounded px-2 py-1 text-xs"
            @change="prepareSam"
          >
            <option value="huggingface">HuggingFace 官方</option>
            <option value="local">本地目录 (./models/)</option>
          </select>
          <span
            v-if="samStatus.loadingModel || samStatus.encodingImage || samStatus.decodingMask"
            class="flex items-center gap-1 text-blue-300"
          >
            <Loader2 class="w-3.5 h-3.5 animate-spin" />
            {{ samStatus.progressText || '推理中...' }}
          </span>
          <span v-else class="text-slate-400">左键点选主体(+) · 右键排除(-) · 或拉框</span>
          <button
            v-if="samPts.length > 0 || samBox"
            type="button"
            class="p-1 rounded bg-slate-800 text-slate-300 hover:text-slate-50 cursor-pointer"
            @click="clearSelection"
          >
            <RotateCcw class="w-3.5 h-3.5" />
          </button>
        </template>

        <div class="ml-auto flex items-center gap-2">
          <button
            v-if="hasSelection"
            type="button"
            class="flex items-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 px-2.5 py-1 cursor-pointer"
            @click="clearSelection"
          >
            <Eraser class="w-3.5 h-3.5" />
            <span>重选</span>
          </button>
          <button
            type="button"
            :disabled="!hasSelection"
            class="flex items-center gap-1 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:pointer-events-none text-white font-medium px-3 py-1 cursor-pointer"
            @click="extractToLibrary(false)"
          >
            <CopyPlus class="w-3.5 h-3.5" />
            <span>加入素材库</span>
          </button>
          <button
            type="button"
            :disabled="!hasSelection"
            class="flex items-center gap-1 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:pointer-events-none text-white font-medium px-3 py-1 cursor-pointer"
            @click="extractToLibrary(true)"
          >
            <span>入库并放到画布</span>
          </button>
        </div>
      </div>

      <!-- Canvas Body -->
      <div class="relative flex-1 bg-checkerboard flex items-center justify-center overflow-hidden">
        <div
          v-if="!sourceImg"
          class="rounded-2xl border-2 border-dashed border-slate-700 bg-slate-900/90 px-10 py-12 text-center cursor-pointer hover:border-blue-400 transition"
          @click="fileInputRef?.click()"
        >
          <p class="text-sm font-medium text-slate-200 mb-1">点击选择一张外部参考图或贴纸合集图</p>
          <p class="text-xs text-slate-400">可连续从同一张图中抠出多个局部素材存入素材库，不影响当前画板</p>
        </div>

        <canvas
          v-show="sourceImg"
          ref="modalCanvasRef"
          class="w-full h-full block touch-none cursor-crosshair"
          @pointerdown="onPointerDown"
          @pointermove="onPointerMove"
          @pointerup="onPointerUp"
          @contextmenu.prevent
        />
      </div>
    </div>
  </div>
</template>
