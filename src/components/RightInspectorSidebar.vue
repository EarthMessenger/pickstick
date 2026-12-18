<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import {
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  Copy,
  Eye,
  EyeOff,
  FlipHorizontal2,
  FlipVertical2,
  GripVertical,
  Lock,
  Maximize2,
  Pencil,
  ShieldCheck,
  Shuffle,
  Sparkles,
  Trash2,
  Unlock,
  Wand2,
  X,
} from '@lucide/vue';
import type {
  ControlHandleKind,
  EditorLayer,
  LineShapeLayer,
  MosaicLayer,
  MosaicMode,
  TextLayer,
} from '@/types/editor';
import {
  deleteSelectedLayers,
  duplicateSelectedLayers,
  editorState,
  expandArtboardPadding,
  fitArtboardToSelectedImage,
  generatePrivacySeed,
  getControlHandleLabel,
  moveLayerToVisualSlot,
  nudgeActiveSelectionOrHandle,
  primarySelectedLayer,
  pushHistory,
  recordCustomFont,
  removeCustomFont,
  renameLayer,
  reorderLayer,
  resizeArtboard,
  saveLayerToActiveLibrary,
  syncTextLayerScaleFromBox,
  updateLineEndpointsFromWorld,
  updateTextLayerMetrics,
} from '@/store/editor';
import {
  checkFontAvailableOnSystem,
  FONT_PRESETS,
  getLayerWorldAABB,
  layerLocalToWorld,
} from '@/utils/geometry';

const layerFontInputRef = ref<HTMLInputElement | null>(null);
const defaultFontInputRef = ref<HTMLInputElement | null>(null);

const artboardW = ref(editorState.artboard.width);
const artboardH = ref(editorState.artboard.height);

watch(
  () => [editorState.artboard.width, editorState.artboard.height],
  ([w, h]) => {
    artboardW.value = w;
    artboardH.value = h;
  },
);

function applyArtboardSizeInput() {
  resizeArtboard(artboardW.value, artboardH.value, 'center');
}

// Reversed layer list (topmost Z-index shown first)
const reversedLayers = computed(() => [...editorState.layers].reverse());

const COLOR_PRESETS = [
  '#ef4444',
  '#f97316',
  '#eab308',
  '#22c55e',
  '#06b6d4',
  '#3b82f6',
  '#4c9aff',
  '#ffffff',
  '#161616',
];

function selectLayerFromList(layer: EditorLayer, e: MouseEvent) {
  if (renamingLayerId.value === layer.id) return;
  if (e.shiftKey) {
    const idx = editorState.selectedLayerIds.indexOf(layer.id);
    if (idx >= 0) editorState.selectedLayerIds.splice(idx, 1);
    else editorState.selectedLayerIds.push(layer.id);
  } else {
    editorState.selectedLayerIds = [layer.id];
  }
}

// Layer inline renaming state
const renamingLayerId = ref<string | null>(null);
const renameDraft = ref('');
const renameInputEl = ref<HTMLInputElement | null>(null);

function startRenameLayer(layer: EditorLayer) {
  renamingLayerId.value = layer.id;
  renameDraft.value = layer.name;
  nextTick(() => {
    renameInputEl.value?.focus();
    renameInputEl.value?.select();
  });
}

function commitRenameLayer() {
  const id = renamingLayerId.value;
  if (!id) return;
  renamingLayerId.value = null;
  renameLayer(id, renameDraft.value);
}

function cancelRenameLayer() {
  renamingLayerId.value = null;
}

function onInspectorHeaderRename(layer: EditorLayer, e: Event) {
  const input = e.target as HTMLInputElement;
  if (!renameLayer(layer.id, input.value)) {
    input.value = layer.name;
  }
}

// Layer drag-and-drop reorder state (visual top-to-bottom order)
const draggingLayerId = ref<string | null>(null);
const draggingFromVisualIdx = ref<number>(-1);
const dropInsertSlot = ref<number | null>(null);
const layerListContainerRef = ref<HTMLDivElement | null>(null);

function isLayerReorderDrag(e: DragEvent): boolean {
  return (
    draggingLayerId.value !== null ||
    Boolean(e.dataTransfer?.types.includes('application/x-pickstick-layer-reorder'))
  );
}

function computeDropSlotFromClientY(clientY: number): number | null {
  const container = layerListContainerRef.value;
  const from = draggingFromVisualIdx.value;
  if (!container) return null;
  const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-layer-row]'));
  if (rows.length === 0) return null;

  const firstRect = rows[0].getBoundingClientRect();
  if (clientY <= firstRect.top) {
    return from === 0 ? null : 0;
  }

  const lastRect = rows[rows.length - 1].getBoundingClientRect();
  if (clientY >= lastRect.bottom) {
    return from === rows.length - 1 ? null : rows.length;
  }

  let targetIdx = rows.length - 1;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i].getBoundingClientRect();
    const nextTop = i < rows.length - 1 ? rows[i + 1].getBoundingClientRect().top : Infinity;
    const boundaryBottom = (r.bottom + nextTop) / 2;
    if (clientY <= boundaryBottom) {
      targetIdx = i;
      break;
    }
  }

  if (targetIdx === from) return null;

  const r = rows[targetIdx].getBoundingClientRect();
  const rel = (clientY - r.top) / Math.max(1, r.height);

  let rawSlot: number;
  if (from >= 0 && targetIdx < from) {
    rawSlot = targetIdx === from - 1 || rel <= 0.65 ? targetIdx : targetIdx + 1;
  } else if (from >= 0 && targetIdx > from) {
    rawSlot = targetIdx === from + 1 || rel >= 0.35 ? targetIdx + 1 : targetIdx;
  } else {
    rawSlot = rel < 0.5 ? targetIdx : targetIdx + 1;
  }

  if (from >= 0 && (rawSlot === from || rawSlot === from + 1)) {
    return null;
  }
  return rawSlot;
}

function onLayerDragStart(e: DragEvent, layer: EditorLayer, visualIdx: number) {
  if (renamingLayerId.value === layer.id) {
    e.preventDefault();
    return;
  }
  draggingLayerId.value = layer.id;
  draggingFromVisualIdx.value = visualIdx;
  dropInsertSlot.value = null;
  e.dataTransfer?.setData('application/x-pickstick-layer-reorder', layer.id);
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'copyMove';
  }
}

function onLayerSectionDragOver(e: DragEvent) {
  if (!isLayerReorderDrag(e)) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  dropInsertSlot.value = computeDropSlotFromClientY(e.clientY);
}

function onLayerSectionDragLeave(e: DragEvent) {
  const section = e.currentTarget as HTMLElement | null;
  if (!section) return;
  const rect = section.getBoundingClientRect();
  if (
    e.clientX > rect.left &&
    e.clientX < rect.right &&
    e.clientY > rect.top &&
    e.clientY < rect.bottom
  ) {
    return;
  }
  dropInsertSlot.value = null;
}

function onLayerListDrop(e: DragEvent) {
  if (!isLayerReorderDrag(e)) return;
  e.preventDefault();
  e.stopPropagation();
  const id =
    draggingLayerId.value || e.dataTransfer?.getData('application/x-pickstick-layer-reorder');
  const slot = computeDropSlotFromClientY(e.clientY) ?? dropInsertSlot.value;
  clearLayerDragState();
  if (id && slot !== null) {
    moveLayerToVisualSlot(id, slot);
  }
}

function clearLayerDragState() {
  draggingLayerId.value = null;
  draggingFromVisualIdx.value = -1;
  dropInsertSlot.value = null;
}

function onTextPropUpdated(layer: TextLayer, commit = true) {
  updateTextLayerMetrics(layer);
  if (commit) pushHistory();
}

const selectedLayerFontStatus = computed(() => {
  const sel = primarySelectedLayer.value;
  if (!sel || sel.type !== 'text') return 'generic';
  return checkFontAvailableOnSystem(sel.fontFamily);
});

const defaultFontStatus = computed(() =>
  checkFontAvailableOnSystem(editorState.toolDefaults.fontFamily),
);

function onLayerFontInput(layer: TextLayer) {
  onTextPropUpdated(layer, false);
}

function onLayerFontCommit(layer: TextLayer) {
  const cleaned = layer.fontFamily
    .replace(/^\s*font-family\s*:\s*/i, '')
    .replace(/;+\s*$/, '')
    .trim();
  layer.fontFamily = cleaned;
  if (cleaned) {
    editorState.toolDefaults.fontFamily = cleaned;
    recordCustomFont(cleaned);
  }
  onTextPropUpdated(layer, true);
}

function applyFontToSelectedLayer(layer: TextLayer, fontValue: string) {
  layer.fontFamily = fontValue;
  editorState.toolDefaults.fontFamily = fontValue;
  onTextPropUpdated(layer, true);
}

function clearSelectedLayerFont(layer: TextLayer) {
  layer.fontFamily = '';
  onTextPropUpdated(layer, false);
  layerFontInputRef.value?.focus();
}

function onDefaultFontCommit() {
  const cleaned = editorState.toolDefaults.fontFamily
    .replace(/^\s*font-family\s*:\s*/i, '')
    .replace(/;+\s*$/, '')
    .trim();
  editorState.toolDefaults.fontFamily = cleaned;
  if (cleaned) {
    recordCustomFont(cleaned);
  }
}

function onLayerBoxSizeInputCommit(layer: EditorLayer) {
  layer.width = Math.max(4, Number(layer.width) || 4);
  layer.height = Math.max(4, Number(layer.height) || 4);
  if (layer.type === 'text') {
    syncTextLayerScaleFromBox(layer);
  }
  pushHistory();
}

const isSelectedTextStretched = computed(() => {
  const sel = primarySelectedLayer.value;
  if (!sel || sel.type !== 'text') return false;
  const sx = sel.scaleX ?? 1;
  return Math.abs(sx - 1) > 0.02;
});

const selectedTextWidthRatioPercent = computed(() => {
  const sel = primarySelectedLayer.value;
  if (!sel || sel.type !== 'text') return 100;
  return Math.round((sel.scaleX ?? 1) * 100);
});

function resetTextLayerScale(layer: TextLayer) {
  layer.scaleX = 1;
  layer.scaleY = 1;
  updateTextLayerMetrics(layer);
  pushHistory();
}

function clearDefaultFont() {
  editorState.toolDefaults.fontFamily = '';
  defaultFontInputRef.value?.focus();
}

const BOX_MATRIX_CELLS: Array<{ label: string; handle: ControlHandleKind | null }> = [
  { label: '↖', handle: 'nw' },
  { label: '↑', handle: 'n' },
  { label: '↗', handle: 'ne' },
  { label: '←', handle: 'w' },
  { label: '✥', handle: null },
  { label: '→', handle: 'e' },
  { label: '↙', handle: 'sw' },
  { label: '↓', handle: 's' },
  { label: '↘', handle: 'se' },
];

const lineEndpointsWorld = computed(() => {
  const sel = primarySelectedLayer.value;
  if (!sel || (sel.type !== 'line' && sel.type !== 'arrow')) return null;
  const p1 = layerLocalToWorld(sel.p1, sel);
  const p2 = layerLocalToWorld(sel.p2, sel);
  return {
    x1: Number(p1.x.toFixed(1)),
    y1: Number(p1.y.toFixed(1)),
    x2: Number(p2.x.toFixed(1)),
    y2: Number(p2.y.toFixed(1)),
  };
});

function setLineCoord(field: 'x1' | 'y1' | 'x2' | 'y2', rawValue: string) {
  const sel = primarySelectedLayer.value;
  if (!sel || (sel.type !== 'line' && sel.type !== 'arrow')) return;
  const val = Number(rawValue);
  if (Number.isNaN(val)) return;
  const p1 = layerLocalToWorld(sel.p1, sel);
  const p2 = layerLocalToWorld(sel.p2, sel);
  if (field === 'x1') p1.x = val;
  else if (field === 'y1') p1.y = val;
  else if (field === 'x2') p2.x = val;
  else if (field === 'y2') p2.y = val;
  updateLineEndpointsFromWorld(sel as LineShapeLayer, p1, p2);
  pushHistory();
}

function snapLayerToArtboardEdge(
  action: 'left' | 'h-center' | 'right' | 'top' | 'v-center' | 'bottom',
) {
  const sel = primarySelectedLayer.value;
  if (!sel || sel.locked) return;
  const box = getLayerWorldAABB(sel);
  const aw = editorState.artboard.width;
  const ah = editorState.artboard.height;

  if (action === 'left') sel.x += 0 - box.minX;
  else if (action === 'h-center') sel.x += aw / 2 - (box.minX + box.maxX) / 2;
  else if (action === 'right') sel.x += aw - box.maxX;
  else if (action === 'top') sel.y += 0 - box.minY;
  else if (action === 'v-center') sel.y += ah / 2 - (box.minY + box.maxY) / 2;
  else if (action === 'bottom') sel.y += ah - box.maxY;

  sel.x = Number(sel.x.toFixed(1));
  sel.y = Number(sel.y.toFixed(1));
  pushHistory();
}

const SOLID_REDACT_COLORS = ['#161616', '#383838', '#737373', '#d4d4d4', '#ffffff'];

function setSelectedMosaicMode(layer: MosaicLayer, mode: MosaicMode) {
  layer.mode = mode;
  if (mode === 'solid' && !layer.solidColor) {
    layer.solidColor = editorState.toolDefaults.mosaicSolidColor;
  }
  if (!layer.customNamed) {
    if (mode === 'blur') {
      layer.name = layer.maskKind === 'brush' ? '涂抹高斯模糊' : '高斯模糊区域';
    } else if (mode === 'solid') {
      layer.name = layer.maskKind === 'brush' ? '涂抹纯色遮挡' : '纯色遮挡区域';
    } else {
      layer.name = layer.maskKind === 'brush' ? '涂抹马赛克' : '马赛克区域';
    }
  }
  pushHistory();
}

function rerollMosaicPrivacySeed(layer: MosaicLayer) {
  layer.privacySeed = generatePrivacySeed();
  if ((layer.privacyJitter ?? 0) === 0) {
    layer.privacyJitter = 60;
  }
  pushHistory();
}

function getPrivacyJitterHint(jitter: number): string {
  if (jitter <= 0) return '当前无扰动（经典算法，存在 Depix / AI 还原风险）';
  if (jitter < 45) return '轻度随机扰动：破坏精确匹配，敏感文字建议 ≥ 50%';
  return '高安全随机扰动：位置打乱 + 色彩扰动，有效抵抗还原与 AI 猜测';
}

function layerTypeBadge(layer: EditorLayer): string {
  switch (layer.type) {
    case 'image':
      return layer.isBackground ? '背景' : layer.isSvg ? 'SVG' : '贴图';
    case 'text':
      return '文字';
    case 'rect':
      return '矩形';
    case 'ellipse':
      return '圆圈';
    case 'line':
      return '直线';
    case 'arrow':
      return '箭头';
    case 'freehand':
      return '手绘';
    case 'mosaic':
      return layer.mode === 'blur' ? '模糊' : layer.mode === 'solid' ? '遮挡' : '马赛克';
  }
}
</script>

<template>
  <aside
    :inert="!editorState.rightSidebarOpen"
    class="absolute right-0 top-0 bottom-0 z-20 w-[272px] border-l border-slate-800/90 bg-slate-900/95 backdrop-blur-sm flex flex-col text-xs select-none transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform"
    :class="
      editorState.rightSidebarOpen
        ? 'translate-x-0 sidebar-open-shadow'
        : 'translate-x-full pointer-events-none'
    "
  >
    <!-- Top Section: Properties Inspector -->
    <div class="flex-1 overflow-y-auto p-3 border-b border-slate-800 space-y-3.5">
      <!-- Selected Single Layer Properties -->
      <template v-if="primarySelectedLayer">
        <div class="flex items-center justify-between gap-1.5">
          <input
            :value="primarySelectedLayer.name"
            type="text"
            spellcheck="false"
            class="font-semibold text-slate-100 bg-transparent hover:bg-slate-800/70 focus:bg-slate-950 border border-transparent focus:border-blue-500 rounded px-1.5 py-0.5 min-w-0 flex-1 truncate focus:outline-none"
            title="点击重命名当前图层"
            @change="onInspectorHeaderRename(primarySelectedLayer, $event)"
            @keydown.enter="($event.target as HTMLInputElement).blur()"
          />
          <div class="flex items-center gap-1 shrink-0">
            <button
              v-if="primarySelectedLayer.type !== 'mosaic'"
              type="button"
              class="p-1.5 rounded-lg bg-blue-500/15 text-blue-300 hover:bg-blue-500/25 cursor-pointer"
              title="将此元素存入当前素材库复用"
              @click="saveLayerToActiveLibrary(primarySelectedLayer)"
            >
              <BookmarkPlus class="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              class="p-1.5 rounded-lg bg-slate-800 text-slate-300 hover:text-slate-50 cursor-pointer"
              title="复制图层 (Ctrl+D)"
              @click="duplicateSelectedLayers"
            >
              <Copy class="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              class="p-1.5 rounded-lg bg-slate-800 text-slate-300 hover:text-slate-50 cursor-pointer"
              title="水平镜像翻转"
              @click="
                primarySelectedLayer.flipX = !primarySelectedLayer.flipX;
                pushHistory();
              "
            >
              <FlipHorizontal2 class="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              class="p-1.5 rounded-lg bg-slate-800 text-slate-300 hover:text-slate-50 cursor-pointer"
              title="垂直镜像翻转"
              @click="
                primarySelectedLayer.flipY = !primarySelectedLayer.flipY;
                pushHistory();
              "
            >
              <FlipVertical2 class="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              class="p-1.5 rounded-lg bg-slate-800 hover:text-slate-300 cursor-pointer"
              :class="primarySelectedLayer.locked ? 'text-slate-400' : 'text-slate-300'"
              :title="primarySelectedLayer.locked ? '解锁图层' : '锁定图层防误触'"
              @click="
                primarySelectedLayer.locked = !primarySelectedLayer.locked;
                pushHistory();
              "
            >
              <Lock v-if="primarySelectedLayer.locked" class="w-3.5 h-3.5" />
              <Unlock v-else class="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              :disabled="primarySelectedLayer.locked"
              class="p-1.5 rounded-lg bg-slate-800 text-slate-400 hover:text-rose-400 disabled:opacity-35 cursor-pointer"
              title="删除图层 (Delete)"
              @click="deleteSelectedLayers"
            >
              <Trash2 class="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <!-- Transform Coordinates -->
        <div class="grid grid-cols-2 gap-1.5">
          <label class="flex items-center justify-between bg-slate-950/70 border border-slate-800 rounded-lg px-2 py-1">
            <span class="text-slate-500">X</span>
            <input
              v-model.number="primarySelectedLayer.x"
              type="number"
              :disabled="primarySelectedLayer.locked"
              class="w-16 bg-transparent text-right text-slate-200 focus:outline-none"
              @change="pushHistory()"
            />
          </label>
          <label class="flex items-center justify-between bg-slate-950/70 border border-slate-800 rounded-lg px-2 py-1">
            <span class="text-slate-500">Y</span>
            <input
              v-model.number="primarySelectedLayer.y"
              type="number"
              :disabled="primarySelectedLayer.locked"
              class="w-16 bg-transparent text-right text-slate-200 focus:outline-none"
              @change="pushHistory()"
            />
          </label>
          <label class="flex items-center justify-between bg-slate-950/70 border border-slate-800 rounded-lg px-2 py-1">
            <span class="text-slate-500">宽</span>
            <input
              v-model.number="primarySelectedLayer.width"
              type="number"
              min="4"
              :disabled="primarySelectedLayer.locked"
              class="w-16 bg-transparent text-right text-slate-200 focus:outline-none"
              @change="onLayerBoxSizeInputCommit(primarySelectedLayer)"
            />
          </label>
          <label class="flex items-center justify-between bg-slate-950/70 border border-slate-800 rounded-lg px-2 py-1">
            <span class="text-slate-500">高</span>
            <input
              v-model.number="primarySelectedLayer.height"
              type="number"
              min="4"
              :disabled="primarySelectedLayer.locked"
              class="w-16 bg-transparent text-right text-slate-200 focus:outline-none"
              @change="onLayerBoxSizeInputCommit(primarySelectedLayer)"
            />
          </label>
          <label class="flex items-center justify-between bg-slate-950/70 border border-slate-800 rounded-lg px-2 py-1">
            <span class="text-slate-500">旋转°</span>
            <input
              v-model.number="primarySelectedLayer.rotation"
              type="number"
              :disabled="primarySelectedLayer.locked"
              class="w-16 bg-transparent text-right text-slate-200 focus:outline-none"
              @change="pushHistory()"
            />
          </label>
          <label class="flex items-center justify-between bg-slate-950/70 border border-slate-800 rounded-lg px-2 py-1">
            <span class="text-slate-500">透明</span>
            <input
              :value="Math.round(primarySelectedLayer.opacity * 100)"
              type="number"
              min="5"
              max="100"
              class="w-14 bg-transparent text-right text-slate-200 focus:outline-none"
              @change="
                primarySelectedLayer.opacity = Math.max(
                  0.05,
                  Math.min(1, Number(($event.target as HTMLInputElement).value) / 100),
                );
                pushHistory();
              "
            />
          </label>
        </div>

        <!-- Quick Snap to Artboard Borders & Keyboard Endpoint Precision Selector -->
        <div
          v-if="!primarySelectedLayer.locked"
          class="space-y-2.5 pt-2 border-t border-slate-800/80"
        >
          <div>
            <div class="text-[11px] text-slate-400 mb-1.5">一键贴合画板边界 / 居中</div>
            <div class="grid grid-cols-6 gap-1 text-[11px]">
              <button
                type="button"
                class="rounded bg-slate-800 hover:bg-slate-700 text-slate-300 py-1 cursor-pointer"
                title="贴合画板左边界"
                @click="snapLayerToArtboardEdge('left')"
              >
                贴左
              </button>
              <button
                type="button"
                class="rounded bg-slate-800 hover:bg-slate-700 text-slate-300 py-1 cursor-pointer"
                title="画板水平居中"
                @click="snapLayerToArtboardEdge('h-center')"
              >
                横中
              </button>
              <button
                type="button"
                class="rounded bg-slate-800 hover:bg-slate-700 text-slate-300 py-1 cursor-pointer"
                title="贴合画板右边界"
                @click="snapLayerToArtboardEdge('right')"
              >
                贴右
              </button>
              <button
                type="button"
                class="rounded bg-slate-800 hover:bg-slate-700 text-slate-300 py-1 cursor-pointer"
                title="贴合画板上边界"
                @click="snapLayerToArtboardEdge('top')"
              >
                贴上
              </button>
              <button
                type="button"
                class="rounded bg-slate-800 hover:bg-slate-700 text-slate-300 py-1 cursor-pointer"
                title="画板垂直居中"
                @click="snapLayerToArtboardEdge('v-center')"
              >
                纵中
              </button>
              <button
                type="button"
                class="rounded bg-slate-800 hover:bg-slate-700 text-slate-300 py-1 cursor-pointer"
                title="贴合画板下边界"
                @click="snapLayerToArtboardEdge('bottom')"
              >
                贴下
              </button>
            </div>
          </div>

          <!-- Line / Arrow Precision Endpoint Control -->
          <div
            v-if="
              (primarySelectedLayer.type === 'line' || primarySelectedLayer.type === 'arrow') &&
              lineEndpointsWorld
            "
            class="rounded-xl bg-slate-950/70 border border-slate-800 p-2 space-y-2"
          >
            <div class="flex items-center justify-between">
              <span class="text-[11px] text-slate-300 font-medium">键盘端点控制 (Tab切换)</span>
              <div class="flex items-center gap-1">
                <button
                  type="button"
                  class="px-2 py-0.5 rounded text-[11px] cursor-pointer"
                  :class="
                    editorState.activeHandle === null
                      ? 'bg-blue-600 text-white'
                      : 'bg-slate-800 text-slate-400 hover:text-slate-50'
                  "
                  @click="editorState.activeHandle = null"
                >
                  整体
                </button>
                <button
                  type="button"
                  class="px-2 py-0.5 rounded text-[11px] cursor-pointer"
                  :class="
                    editorState.activeHandle === 'p1'
                      ? 'bg-blue-600 text-white font-semibold'
                      : 'bg-slate-800 text-slate-400 hover:text-slate-50'
                  "
                  @click="editorState.activeHandle = 'p1'"
                >
                  起点P1
                </button>
                <button
                  type="button"
                  class="px-2 py-0.5 rounded text-[11px] cursor-pointer"
                  :class="
                    editorState.activeHandle === 'p2'
                      ? 'bg-blue-600 text-white font-semibold'
                      : 'bg-slate-800 text-slate-400 hover:text-slate-50'
                  "
                  @click="editorState.activeHandle = 'p2'"
                >
                  终点P2
                </button>
              </div>
            </div>

            <div class="grid grid-cols-2 gap-1.5 text-[11px]">
              <label class="flex items-center justify-between bg-slate-900 rounded px-2 py-1">
                <span class="text-slate-500">X1</span>
                <input
                  :value="lineEndpointsWorld.x1"
                  type="number"
                  class="w-14 bg-transparent text-right text-slate-200 focus:outline-none"
                  @change="setLineCoord('x1', ($event.target as HTMLInputElement).value)"
                />
              </label>
              <label class="flex items-center justify-between bg-slate-900 rounded px-2 py-1">
                <span class="text-slate-500">Y1</span>
                <input
                  :value="lineEndpointsWorld.y1"
                  type="number"
                  class="w-14 bg-transparent text-right text-slate-200 focus:outline-none"
                  @change="setLineCoord('y1', ($event.target as HTMLInputElement).value)"
                />
              </label>
              <label class="flex items-center justify-between bg-slate-900 rounded px-2 py-1">
                <span class="text-slate-500">X2</span>
                <input
                  :value="lineEndpointsWorld.x2"
                  type="number"
                  class="w-14 bg-transparent text-right text-slate-200 focus:outline-none"
                  @change="setLineCoord('x2', ($event.target as HTMLInputElement).value)"
                />
              </label>
              <label class="flex items-center justify-between bg-slate-900 rounded px-2 py-1">
                <span class="text-slate-500">Y2</span>
                <input
                  :value="lineEndpointsWorld.y2"
                  type="number"
                  class="w-14 bg-transparent text-right text-slate-200 focus:outline-none"
                  @change="setLineCoord('y2', ($event.target as HTMLInputElement).value)"
                />
              </label>
            </div>
          </div>

          <!-- Box / Image 8-Point Boundary Handle Keyboard Matrix -->
          <div
            v-else
            class="rounded-xl bg-slate-950/70 border border-slate-800 p-2 flex items-center justify-between gap-2"
          >
            <div class="space-y-1 min-w-0">
              <div class="text-[11px] font-medium text-slate-200 truncate">
                键盘控制:
                <span
                  :class="
                    editorState.activeHandle ? 'text-slate-400' : 'text-blue-400'
                  "
                >
                  {{ getControlHandleLabel(editorState.activeHandle) }}
                </span>
              </div>
              <div class="text-[10px] text-slate-500 leading-snug">
                点右侧控制点或按 Tab 切换<br />方向键微调 1px · Shift 10px
              </div>
              <div class="flex items-center gap-1 pt-0.5">
                <button
                  type="button"
                  class="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[10px] text-slate-300 cursor-pointer"
                  @click="nudgeActiveSelectionOrHandle(-1, 0)"
                >
                  ←
                </button>
                <button
                  type="button"
                  class="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[10px] text-slate-300 cursor-pointer"
                  @click="nudgeActiveSelectionOrHandle(0, -1)"
                >
                  ↑
                </button>
                <button
                  type="button"
                  class="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[10px] text-slate-300 cursor-pointer"
                  @click="nudgeActiveSelectionOrHandle(0, 1)"
                >
                  ↓
                </button>
                <button
                  type="button"
                  class="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[10px] text-slate-300 cursor-pointer"
                  @click="nudgeActiveSelectionOrHandle(1, 0)"
                >
                  →
                </button>
              </div>
            </div>

            <div class="grid grid-cols-3 gap-1 shrink-0">
              <button
                v-for="cell in BOX_MATRIX_CELLS"
                :key="cell.handle ?? 'center'"
                type="button"
                class="w-6 h-6 rounded flex items-center justify-center text-[11px] transition cursor-pointer"
                :class="
                  editorState.activeHandle === cell.handle
                    ? cell.handle === null
                      ? 'bg-blue-600 text-white font-bold'
                      : 'bg-blue-600 text-white font-bold'
                    : 'bg-slate-800 text-slate-400 hover:text-slate-50 hover:bg-slate-700'
                "
                :title="`切换键盘方向键控制目标: ${getControlHandleLabel(cell.handle)}`"
                @click="editorState.activeHandle = cell.handle"
              >
                {{ cell.label }}
              </button>
            </div>
          </div>
        </div>

        <!-- Image Layer Specific Actions -->
        <div v-if="primarySelectedLayer.type === 'image'" class="space-y-2 pt-1 border-t border-slate-800/80">
          <div class="text-[11px] text-slate-400">
            原始分辨率: {{ primarySelectedLayer.naturalWidth }} × {{ primarySelectedLayer.naturalHeight }}
          </div>
          <div class="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              class="flex items-center justify-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 py-1.5 cursor-pointer"
              @click="fitArtboardToSelectedImage(primarySelectedLayer.id)"
            >
              <Maximize2 class="w-3.5 h-3.5 text-blue-400" />
              <span>画板贴合此图</span>
            </button>
            <button
              type="button"
              class="flex items-center justify-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 py-1.5 cursor-pointer"
              @click="editorState.activeTool = 'cutout-wand'"
            >
              <Wand2 class="w-3.5 h-3.5" />
              <span>魔棒抠此图</span>
            </button>
          </div>
          <button
            type="button"
            class="w-full flex items-center justify-center gap-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 py-1.5 cursor-pointer"
            @click="editorState.activeTool = 'cutout-sam'"
          >
            <Sparkles class="w-3.5 h-3.5 text-slate-400" />
            <span>对此图层开启 AI 魔法抠图</span>
          </button>
        </div>

        <!-- Vector Text Layer Properties -->
        <div v-if="primarySelectedLayer.type === 'text'" class="space-y-2.5 pt-2 border-t border-slate-800/80">
          <textarea
            v-model="primarySelectedLayer.text"
            rows="2"
            placeholder="输入文字或直接输入系统 Emoji（支持换行）..."
            class="w-full rounded-lg bg-slate-950 border border-slate-800 px-2.5 py-1.5 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500 resize-none"
            @focus="editorState.editingTextLayerId = null"
            @input="onTextPropUpdated(primarySelectedLayer, false)"
            @change="onTextPropUpdated(primarySelectedLayer, true)"
          />

          <!-- Custom Local Font Family Setting -->
          <div class="space-y-1.5">
            <div class="flex items-center justify-between">
              <span class="text-slate-400">字体（可填电脑字体）</span>
              <span
                v-if="selectedLayerFontStatus === 'matched'"
                class="text-[11px] text-blue-400"
              >
                本机已识别
              </span>
              <span
                v-else-if="selectedLayerFontStatus === 'missing'"
                class="text-[11px] text-slate-500"
                title="未在本机检测到此字体名，已自动回退默认字体"
              >
                未检测到，回退默认
              </span>
            </div>

            <div class="relative">
              <input
                ref="layerFontInputRef"
                v-model="primarySelectedLayer.fontFamily"
                type="text"
                spellcheck="false"
                placeholder="输入本机字体名，如 微软雅黑 / PingFang SC"
                class="w-full rounded-lg bg-slate-950 border border-slate-800 pl-2.5 pr-6 py-1.5 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
                @input="onLayerFontInput(primarySelectedLayer)"
                @change="onLayerFontCommit(primarySelectedLayer)"
                @keydown.enter.prevent="onLayerFontCommit(primarySelectedLayer)"
              />
              <button
                v-if="primarySelectedLayer.fontFamily"
                type="button"
                class="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-slate-500 hover:text-slate-200 cursor-pointer"
                title="清空以便输入新字体名"
                @click="clearSelectedLayerFont(primarySelectedLayer)"
              >
                <X class="w-3 h-3" />
              </button>
            </div>

            <div class="flex flex-wrap gap-1">
              <button
                v-for="preset in FONT_PRESETS"
                :key="preset.id"
                type="button"
                class="px-2 py-0.5 rounded text-[11px] transition cursor-pointer"
                :class="
                  primarySelectedLayer.fontFamily === preset.value
                    ? 'bg-blue-600 text-white'
                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-slate-50'
                "
                :title="preset.value"
                @click="applyFontToSelectedLayer(primarySelectedLayer, preset.value)"
              >
                {{ preset.label }}
              </button>

              <div
                v-for="cf in editorState.customFonts"
                :key="cf"
                class="inline-flex items-center rounded text-[11px] overflow-hidden border transition"
                :class="
                  primarySelectedLayer.fontFamily === cf
                    ? 'bg-blue-600/25 border-blue-500/50 text-blue-300'
                    : 'bg-slate-800/90 border-slate-700/70 text-slate-300 hover:text-slate-50'
                "
              >
                <button
                  type="button"
                  class="px-1.5 py-0.5 max-w-28 truncate cursor-pointer"
                  :title="`应用自定义字体: ${cf}`"
                  @click="applyFontToSelectedLayer(primarySelectedLayer, cf)"
                >
                  {{ cf }}
                </button>
                <button
                  type="button"
                  class="px-1 py-0.5 text-slate-500 hover:text-slate-200 cursor-pointer"
                  title="从常用列表移除"
                  @click.stop="removeCustomFont(cf)"
                >
                  ×
                </button>
              </div>
            </div>
          </div>

          <div class="flex items-center gap-1">
            <label class="flex items-center gap-1 bg-slate-800 rounded-lg px-1.5 py-1 shrink-0">
              <span class="text-slate-400 whitespace-nowrap">字号</span>
              <input
                v-model.number="primarySelectedLayer.fontSize"
                type="number"
                min="8"
                max="800"
                class="w-10 bg-transparent text-slate-100 text-right focus:outline-none"
                @change="onTextPropUpdated(primarySelectedLayer)"
              />
            </label>
            <button
              type="button"
              class="px-2 py-1 rounded-lg font-bold cursor-pointer"
              :class="
                primarySelectedLayer.fontWeight === 'bold'
                  ? 'bg-blue-600 text-white'
                  : 'bg-slate-800 text-slate-300'
              "
              title="加粗"
              @click="
                primarySelectedLayer.fontWeight =
                  primarySelectedLayer.fontWeight === 'bold' ? 'normal' : 'bold';
                onTextPropUpdated(primarySelectedLayer);
              "
            >
              B
            </button>
            <button
              type="button"
              class="px-2 py-1 rounded-lg italic cursor-pointer"
              :class="
                primarySelectedLayer.fontStyle === 'italic'
                  ? 'bg-blue-600 text-white'
                  : 'bg-slate-800 text-slate-300'
              "
              title="斜体"
              @click="
                primarySelectedLayer.fontStyle =
                  primarySelectedLayer.fontStyle === 'italic' ? 'normal' : 'italic';
                onTextPropUpdated(primarySelectedLayer);
              "
            >
              I
            </button>
            <button
              v-if="isSelectedTextStretched"
              type="button"
              class="px-1.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-blue-300 cursor-pointer"
              :title="`当前横向字宽比例 ${selectedTextWidthRatioPercent}%，点击恢复 1:1 原始字形`"
              @click="resetTextLayerScale(primarySelectedLayer)"
            >
              1:1
            </button>
            <div class="ml-auto flex items-center bg-slate-800 rounded-lg p-0.5">
              <button
                v-for="al in (['left', 'center', 'right'] as const)"
                :key="al"
                type="button"
                class="px-1.5 py-0.5 rounded cursor-pointer"
                :class="
                  primarySelectedLayer.textAlign === al
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-slate-50'
                "
                @click="
                  primarySelectedLayer.textAlign = al;
                  pushHistory();
                "
              >
                {{ al === 'left' ? '左' : al === 'center' ? '中' : '右' }}
              </button>
            </div>
          </div>

          <div class="flex items-center justify-between">
            <span class="text-slate-400">文字颜色</span>
            <input
              v-model="primarySelectedLayer.color"
              type="color"
              class="h-6 w-10 bg-transparent cursor-pointer"
              @change="pushHistory()"
            />
          </div>

          <div class="flex items-center justify-between gap-2">
            <span class="text-slate-400">外描边 ({{ primarySelectedLayer.strokeWidth }}px)</span>
            <input
              v-model.number="primarySelectedLayer.strokeWidth"
              type="range"
              min="0"
              max="16"
              class="w-24 accent-blue-400"
              @input="onTextPropUpdated(primarySelectedLayer, false)"
              @change="onTextPropUpdated(primarySelectedLayer, true)"
            />
            <input
              v-model="primarySelectedLayer.strokeColor"
              type="color"
              class="h-6 w-8 bg-transparent cursor-pointer"
              @change="pushHistory()"
            />
          </div>

          <div class="flex items-center justify-between">
            <label class="flex items-center gap-1.5 text-slate-300 cursor-pointer">
              <input
                v-model="primarySelectedLayer.bgEnabled"
                type="checkbox"
                class="accent-blue-400"
                @change="onTextPropUpdated(primarySelectedLayer)"
              />
              <span>圆角底色背景框</span>
            </label>
            <input
              v-if="primarySelectedLayer.bgEnabled"
              v-model="primarySelectedLayer.bgColor"
              type="color"
              class="h-6 w-8 bg-transparent cursor-pointer"
              @change="pushHistory()"
            />
          </div>
        </div>

        <!-- Vector Shape / Line / Arrow / Freehand Properties -->
        <div
          v-if="
            primarySelectedLayer.type === 'rect' ||
            primarySelectedLayer.type === 'ellipse' ||
            primarySelectedLayer.type === 'line' ||
            primarySelectedLayer.type === 'arrow' ||
            primarySelectedLayer.type === 'freehand'
          "
          class="space-y-2.5 pt-2 border-t border-slate-800/80"
        >
          <div>
            <div class="flex items-center justify-between mb-1.5">
              <span class="text-slate-400">线条颜色</span>
              <input
                v-model="primarySelectedLayer.strokeColor"
                type="color"
                class="h-6 w-9 bg-transparent cursor-pointer"
                @change="pushHistory()"
              />
            </div>
            <div class="flex items-center gap-1.5">
              <button
                v-for="c in COLOR_PRESETS"
                :key="c"
                type="button"
                class="h-5 w-5 rounded-full border border-slate-500/40 cursor-pointer"
                :style="{ backgroundColor: c }"
                @click="
                  primarySelectedLayer.strokeColor = c;
                  pushHistory();
                "
              />
            </div>
          </div>

          <div class="flex items-center justify-between gap-2">
            <span class="text-slate-400">线宽 {{ primarySelectedLayer.strokeWidth }}px</span>
            <input
              v-model.number="primarySelectedLayer.strokeWidth"
              type="range"
              min="1"
              max="36"
              class="w-32 accent-blue-400"
              @change="pushHistory()"
            />
          </div>

          <div class="flex items-center justify-between">
            <span class="text-slate-400">线型</span>
            <div class="flex items-center gap-1 bg-slate-800 rounded-lg p-0.5">
              <button
                type="button"
                class="px-2.5 py-0.5 rounded cursor-pointer"
                :class="
                  primarySelectedLayer.strokeStyle === 'solid'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400'
                "
                @click="
                  primarySelectedLayer.strokeStyle = 'solid';
                  pushHistory();
                "
              >
                实线
              </button>
              <button
                type="button"
                class="px-2.5 py-0.5 rounded cursor-pointer"
                :class="
                  primarySelectedLayer.strokeStyle === 'dashed'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400'
                "
                @click="
                  primarySelectedLayer.strokeStyle = 'dashed';
                  pushHistory();
                "
              >
                虚线
              </button>
            </div>
          </div>

          <div
            v-if="primarySelectedLayer.type === 'arrow'"
            class="flex items-center justify-between"
          >
            <span class="text-slate-400">箭头样式</span>
            <div class="flex items-center gap-1 bg-slate-800 rounded-lg p-0.5">
              <button
                type="button"
                class="px-2 py-0.5 rounded cursor-pointer"
                :class="
                  primarySelectedLayer.arrowHead === 'end'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400'
                "
                @click="
                  primarySelectedLayer.arrowHead = 'end';
                  pushHistory();
                "
              >
                单向
              </button>
              <button
                type="button"
                class="px-2 py-0.5 rounded cursor-pointer"
                :class="
                  primarySelectedLayer.arrowHead === 'both'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400'
                "
                @click="
                  primarySelectedLayer.arrowHead = 'both';
                  pushHistory();
                "
              >
                双向
              </button>
            </div>
          </div>

          <div
            v-if="primarySelectedLayer.type === 'rect' || primarySelectedLayer.type === 'ellipse'"
            class="flex items-center justify-between"
          >
            <label class="flex items-center gap-1.5 text-slate-300 cursor-pointer">
              <input
                v-model="primarySelectedLayer.fillEnabled"
                type="checkbox"
                class="accent-blue-400"
                @change="pushHistory()"
              />
              <span>启用内部填充</span>
            </label>
            <input
              v-if="primarySelectedLayer.fillEnabled"
              v-model="primarySelectedLayer.fillColor"
              type="color"
              class="h-6 w-9 bg-transparent cursor-pointer"
              @change="pushHistory()"
            />
          </div>

          <div
            v-if="primarySelectedLayer.type === 'rect'"
            class="flex items-center justify-between gap-2"
          >
            <span class="text-slate-400">圆角 {{ primarySelectedLayer.cornerRadius }}px</span>
            <input
              v-model.number="primarySelectedLayer.cornerRadius"
              type="range"
              min="0"
              max="80"
              class="w-28 accent-blue-400"
              @change="pushHistory()"
            />
          </div>
        </div>

        <!-- Dynamic Mosaic / Gaussian Blur / Solid Redaction Layer Properties -->
        <div v-if="primarySelectedLayer.type === 'mosaic'" class="space-y-2.5 pt-2 border-t border-slate-800/80">
          <div class="flex items-center justify-between gap-1.5">
            <span class="text-slate-400 shrink-0">打码模式</span>
            <div class="flex items-center gap-0.5 bg-slate-800 rounded-lg p-0.5">
              <button
                type="button"
                class="px-2 py-0.5 rounded cursor-pointer transition"
                :class="
                  primarySelectedLayer.mode === 'pixelate'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-300 hover:text-slate-50'
                "
                @click="setSelectedMosaicMode(primarySelectedLayer, 'pixelate')"
              >
                马赛克
              </button>
              <button
                type="button"
                class="px-2 py-0.5 rounded cursor-pointer transition"
                :class="
                  primarySelectedLayer.mode === 'blur'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-300 hover:text-slate-50'
                "
                @click="setSelectedMosaicMode(primarySelectedLayer, 'blur')"
              >
                模糊
              </button>
              <button
                type="button"
                class="px-2 py-0.5 rounded cursor-pointer transition"
                :class="
                  primarySelectedLayer.mode === 'solid'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-300 hover:text-slate-50'
                "
                title="完全纯色覆盖，零信息泄露"
                @click="setSelectedMosaicMode(primarySelectedLayer, 'solid')"
              >
                纯色
              </button>
            </div>
          </div>

          <template v-if="primarySelectedLayer.mode !== 'solid'">
            <div class="flex items-center justify-between gap-2">
              <span class="text-slate-400">
                {{ primarySelectedLayer.mode === 'pixelate' ? '像素格大小' : '模糊强度' }}
                ({{ primarySelectedLayer.intensity }})
              </span>
              <input
                v-model.number="primarySelectedLayer.intensity"
                type="range"
                min="3"
                max="64"
                class="w-28 accent-blue-400"
                @change="pushHistory()"
              />
            </div>

            <div class="rounded-xl border border-slate-800 bg-slate-950/70 p-2 space-y-1.5">
              <div class="flex items-center justify-between gap-1.5">
                <div class="flex items-center gap-1 text-slate-300 font-medium">
                  <ShieldCheck class="w-3.5 h-3.5 text-blue-400 shrink-0" />
                  <span>防还原扰动 ({{ primarySelectedLayer.privacyJitter ?? 0 }}%)</span>
                </div>
                <button
                  type="button"
                  class="flex items-center gap-0.5 rounded bg-slate-800 hover:bg-slate-700 px-1.5 py-0.5 text-[11px] text-slate-200 transition cursor-pointer"
                  title="重新随机生成一组打乱扰动（防逆向还原）"
                  @click="rerollMosaicPrivacySeed(primarySelectedLayer)"
                >
                  <Shuffle class="w-3 h-3 text-blue-400" />
                  <span>重排</span>
                </button>
              </div>
              <input
                :value="primarySelectedLayer.privacyJitter ?? 0"
                type="range"
                min="0"
                max="100"
                class="w-full accent-blue-400"
                @input="
                  primarySelectedLayer.privacyJitter = Number(($event.target as HTMLInputElement).value);
                  if (!primarySelectedLayer.privacySeed) {
                    primarySelectedLayer.privacySeed = generatePrivacySeed();
                  }
                "
                @change="pushHistory()"
              />
              <p class="text-[10px] leading-snug text-slate-400">
                {{ getPrivacyJitterHint(primarySelectedLayer.privacyJitter ?? 0) }}
              </p>
            </div>
          </template>

          <template v-else>
            <div class="rounded-xl border border-slate-800 bg-slate-950/70 p-2 space-y-2">
              <div class="flex items-center justify-between">
                <span class="text-slate-300 font-medium flex items-center gap-1">
                  <ShieldCheck class="w-3.5 h-3.5 text-blue-400" />
                  <span>纯色遮挡颜色</span>
                </span>
                <input
                  :value="primarySelectedLayer.solidColor || '#161616'"
                  type="color"
                  class="h-6 w-8 rounded bg-transparent cursor-pointer"
                  @input="
                    primarySelectedLayer.solidColor = ($event.target as HTMLInputElement).value;
                    editorState.toolDefaults.mosaicSolidColor = primarySelectedLayer.solidColor;
                  "
                  @change="pushHistory()"
                />
              </div>
              <div class="flex items-center gap-1.5">
                <button
                  v-for="c in SOLID_REDACT_COLORS"
                  :key="c"
                  type="button"
                  class="h-5 w-5 rounded border border-slate-600/80 cursor-pointer transition hover:scale-105"
                  :class="
                    (primarySelectedLayer.solidColor || '#161616').toLowerCase() === c
                      ? 'ring-2 ring-blue-400 ring-offset-1 ring-offset-slate-900'
                      : ''
                  "
                  :style="{ backgroundColor: c }"
                  @click="
                    primarySelectedLayer.solidColor = c;
                    editorState.toolDefaults.mosaicSolidColor = c;
                    pushHistory();
                  "
                />
              </div>
              <p class="text-[10px] leading-snug text-slate-400">
                完全覆盖原像素（零信息泄露），适合密码、密钥、证件号等高敏感信息
              </p>
            </div>
          </template>

          <div
            v-if="primarySelectedLayer.maskKind === 'brush'"
            class="flex items-center justify-between gap-2"
          >
            <span class="text-slate-400">涂抹笔宽 ({{ primarySelectedLayer.brushSize ?? 36 }})</span>
            <input
              v-model.number="primarySelectedLayer.brushSize"
              type="range"
              min="8"
              max="140"
              class="w-28 accent-blue-400"
              @change="pushHistory()"
            />
          </div>

          <p class="text-[11px] text-slate-500 leading-relaxed">
            提示：此遮罩实时作用于图层列表中位于它下方的所有图层。
          </p>
        </div>
      </template>

      <!-- Multi-Select Summary -->
      <template v-else-if="editorState.selectedLayerIds.length > 1">
        <div class="flex items-center justify-between">
          <span class="font-semibold text-slate-200">
            已多选 {{ editorState.selectedLayerIds.length }} 个图层
          </span>
          <div class="flex items-center gap-1">
            <button
              type="button"
              class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
              @click="duplicateSelectedLayers"
            >
              复制
            </button>
            <button
              type="button"
              class="px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-500 cursor-pointer"
              @click="deleteSelectedLayers"
            >
              删除
            </button>
          </div>
        </div>
      </template>

      <!-- No Layer Selected: Artboard & Tool Default Settings -->
      <template v-else>
        <div class="space-y-2.5">
          <div class="font-semibold text-slate-200">画板设置 (Artboard)</div>
          <div class="flex items-center gap-1.5">
            <label class="flex-1 flex items-center justify-between bg-slate-950/70 border border-slate-800 rounded-lg px-2 py-1">
              <span class="text-slate-500">宽</span>
              <input
                v-model.number="artboardW"
                type="number"
                min="64"
                max="12000"
                class="w-16 bg-transparent text-right text-slate-200 focus:outline-none"
                @change="applyArtboardSizeInput"
              />
            </label>
            <label class="flex-1 flex items-center justify-between bg-slate-950/70 border border-slate-800 rounded-lg px-2 py-1">
              <span class="text-slate-500">高</span>
              <input
                v-model.number="artboardH"
                type="number"
                min="64"
                max="12000"
                class="w-16 bg-transparent text-right text-slate-200 focus:outline-none"
                @change="applyArtboardSizeInput"
              />
            </label>
          </div>

          <div class="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              class="rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 py-1.5 cursor-pointer"
              @click="expandArtboardPadding(60)"
            >
              +60px 四周留白
            </button>
            <button
              type="button"
              class="rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 py-1.5 cursor-pointer"
              @click="fitArtboardToSelectedImage()"
            >
              贴合底图尺寸
            </button>
          </div>

          <div class="flex items-center justify-between pt-1">
            <span class="text-slate-400">画板底色</span>
            <div class="flex items-center gap-1.5">
              <select
                v-model="editorState.artboard.backgroundType"
                class="bg-slate-800 text-slate-200 rounded-lg px-2 py-1 focus:outline-none"
                @change="pushHistory()"
              >
                <option value="transparent">透明棋盘底</option>
                <option value="solid">纯色填充</option>
              </select>
              <input
                v-if="editorState.artboard.backgroundType === 'solid'"
                v-model="editorState.artboard.backgroundColor"
                type="color"
                class="h-6 w-8 bg-transparent cursor-pointer"
                @change="pushHistory()"
              />
            </div>
          </div>
        </div>

        <!-- Default Vector Text Font & Style Preferences -->
        <div class="pt-3 border-t border-slate-800 space-y-2">
          <div class="flex items-center justify-between">
            <span class="font-semibold text-slate-200">矢量文字默认字体</span>
            <span
              v-if="defaultFontStatus === 'matched'"
              class="text-[11px] text-blue-400"
            >
              本机已识别
            </span>
            <span
              v-else-if="defaultFontStatus === 'missing'"
              class="text-[11px] text-slate-500"
            >
              未检测到，回退默认
            </span>
          </div>

          <div class="relative">
            <input
              ref="defaultFontInputRef"
              v-model="editorState.toolDefaults.fontFamily"
              type="text"
              spellcheck="false"
              placeholder="输入电脑已安装的字体名，如 微软雅黑 / Inter"
              class="w-full rounded-lg bg-slate-950/80 border border-slate-800 pl-2.5 pr-6 py-1.5 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
              @change="onDefaultFontCommit"
              @keydown.enter.prevent="onDefaultFontCommit"
            />
            <button
              v-if="editorState.toolDefaults.fontFamily"
              type="button"
              class="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-slate-500 hover:text-slate-200 cursor-pointer"
              title="清空以便输入新字体名"
              @click="clearDefaultFont"
            >
              <X class="w-3 h-3" />
            </button>
          </div>

          <div class="flex flex-wrap gap-1">
            <button
              v-for="preset in FONT_PRESETS"
              :key="preset.id"
              type="button"
              class="px-2 py-0.5 rounded text-[11px] transition cursor-pointer"
              :class="
                editorState.toolDefaults.fontFamily === preset.value
                  ? 'bg-blue-600 text-white'
                  : 'bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-slate-50'
              "
              :title="preset.value"
              @click="editorState.toolDefaults.fontFamily = preset.value"
            >
              {{ preset.label }}
            </button>

            <div
              v-for="cf in editorState.customFonts"
              :key="cf"
              class="inline-flex items-center rounded text-[11px] overflow-hidden border transition"
              :class="
                editorState.toolDefaults.fontFamily === cf
                  ? 'bg-blue-600/25 border-blue-500/50 text-blue-300'
                  : 'bg-slate-800/90 border-slate-700/70 text-slate-300 hover:text-slate-50'
              "
            >
              <button
                type="button"
                class="px-1.5 py-0.5 max-w-28 truncate cursor-pointer"
                @click="editorState.toolDefaults.fontFamily = cf"
              >
                {{ cf }}
              </button>
              <button
                type="button"
                class="px-1 py-0.5 text-slate-500 hover:text-slate-200 cursor-pointer"
                title="移除"
                @click.stop="removeCustomFont(cf)"
              >
                ×
              </button>
            </div>
          </div>

          <div class="flex items-center justify-between gap-1.5 pt-0.5 whitespace-nowrap">
            <label class="flex items-center gap-1.5 bg-slate-950/70 border border-slate-800 rounded-lg px-2 py-1">
              <span class="text-slate-500">字号</span>
              <input
                v-model.number="editorState.toolDefaults.fontSize"
                type="number"
                min="10"
                max="500"
                class="w-11 bg-transparent text-right text-slate-200 focus:outline-none"
              />
            </label>
            <label class="flex items-center gap-1 text-slate-400">
              <span>字色</span>
              <input
                v-model="editorState.toolDefaults.textColor"
                type="color"
                class="h-5 w-7 bg-transparent cursor-pointer"
              />
            </label>
            <label class="flex items-center gap-1 text-slate-400">
              <span>描边</span>
              <input
                v-model.number="editorState.toolDefaults.textStrokeWidth"
                type="number"
                min="0"
                max="16"
                class="w-10 bg-slate-950/70 border border-slate-800 rounded px-1.5 py-1 text-right text-slate-200 focus:outline-none"
              />
            </label>
          </div>
        </div>

        <!-- Default Drawing / Mosaic Tool Preferences -->
        <div class="pt-3 border-t border-slate-800 space-y-2.5">
          <div class="font-semibold text-slate-200">绘图与打码默认样式</div>

          <div class="flex items-center justify-between">
            <span class="text-slate-400">画笔/图形颜色</span>
            <div class="flex items-center gap-1">
              <button
                v-for="c in ['#ef4444', '#eab308', '#22c55e', '#4c9aff', '#ffffff']"
                :key="c"
                type="button"
                class="h-4.5 w-4.5 rounded-full border border-slate-500/40 cursor-pointer"
                :class="{ 'ring-2 ring-blue-400': editorState.toolDefaults.strokeColor === c }"
                :style="{ backgroundColor: c }"
                @click="editorState.toolDefaults.strokeColor = c"
              />
              <input
                v-model="editorState.toolDefaults.strokeColor"
                type="color"
                class="h-5 w-7 bg-transparent cursor-pointer"
              />
            </div>
          </div>

          <div class="flex items-center justify-between gap-2">
            <span class="text-slate-400">默认线宽 ({{ editorState.toolDefaults.strokeWidth }}px)</span>
            <input
              v-model.number="editorState.toolDefaults.strokeWidth"
              type="range"
              min="1"
              max="28"
              class="w-28 accent-blue-400"
            />
          </div>

          <div class="flex items-center justify-between gap-1.5">
            <span class="text-slate-400 shrink-0">打码效果</span>
            <div class="flex items-center gap-0.5 bg-slate-800 rounded-lg p-0.5">
              <button
                type="button"
                class="px-2 py-0.5 rounded cursor-pointer"
                :class="
                  editorState.toolDefaults.mosaicMode === 'pixelate'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                "
                @click="editorState.toolDefaults.mosaicMode = 'pixelate'"
              >
                马赛克
              </button>
              <button
                type="button"
                class="px-2 py-0.5 rounded cursor-pointer"
                :class="
                  editorState.toolDefaults.mosaicMode === 'blur'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                "
                @click="editorState.toolDefaults.mosaicMode = 'blur'"
              >
                模糊
              </button>
              <button
                type="button"
                class="px-2 py-0.5 rounded cursor-pointer"
                :class="
                  editorState.toolDefaults.mosaicMode === 'solid'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                "
                title="纯色完全遮挡（零信息泄露）"
                @click="editorState.toolDefaults.mosaicMode = 'solid'"
              >
                纯色
              </button>
            </div>
          </div>

          <template v-if="editorState.toolDefaults.mosaicMode !== 'solid'">
            <div class="flex items-center justify-between gap-2">
              <span class="text-slate-400">打码强度 ({{ editorState.toolDefaults.mosaicIntensity }})</span>
              <input
                v-model.number="editorState.toolDefaults.mosaicIntensity"
                type="range"
                min="4"
                max="60"
                class="w-28 accent-blue-400"
              />
            </div>

            <div class="flex items-center justify-between gap-2">
              <span class="text-slate-400">防还原扰动 ({{ editorState.toolDefaults.mosaicPrivacyJitter }}%)</span>
              <input
                v-model.number="editorState.toolDefaults.mosaicPrivacyJitter"
                type="range"
                min="0"
                max="100"
                class="w-28 accent-blue-400"
              />
            </div>
          </template>

          <div v-else class="flex items-center justify-between">
            <span class="text-slate-400">遮挡颜色</span>
            <input
              v-model="editorState.toolDefaults.mosaicSolidColor"
              type="color"
              class="h-6 w-8 rounded bg-transparent cursor-pointer"
            />
          </div>

          <div
            v-if="editorState.activeTool === 'mosaic-brush'"
            class="flex items-center justify-between gap-2"
          >
            <span class="text-slate-400">涂抹笔宽 ({{ editorState.toolDefaults.mosaicBrushSize }})</span>
            <input
              v-model.number="editorState.toolDefaults.mosaicBrushSize"
              type="range"
              min="8"
              max="140"
              class="w-28 accent-blue-400"
            />
          </div>
        </div>
      </template>
    </div>

    <!-- Bottom Section: Layer Stack (Topmost to Bottommost) -->
    <div
      class="h-64 shrink-0 flex flex-col"
      @dragover="onLayerSectionDragOver"
      @dragleave="onLayerSectionDragLeave"
      @drop="onLayerListDrop"
    >
      <div class="px-3 py-2 border-b border-slate-800/80 flex items-center justify-between">
        <span class="font-semibold text-slate-200">图层顺序 ({{ editorState.layers.length }})</span>
        <span class="text-[11px] text-slate-500">拖拽排序 · 双击改名</span>
      </div>

      <div
        ref="layerListContainerRef"
        class="flex-1 overflow-y-auto p-1.5 space-y-1"
      >
        <div
          v-if="reversedLayers.length === 0"
          class="h-full flex items-center justify-center text-slate-500"
        >
          暂无图层
        </div>

        <div
          v-for="(layer, idx) in reversedLayers"
          :key="layer.id"
          data-layer-row
          :draggable="renamingLayerId !== layer.id"
          class="group relative flex items-center gap-1 rounded-lg px-1.5 py-1.5 transition cursor-pointer"
          :class="[
            editorState.selectedLayerIds.includes(layer.id)
              ? 'bg-blue-600/25 border border-blue-500/40 text-slate-100'
              : 'hover:bg-slate-800/70 text-slate-300 border border-transparent',
            draggingLayerId === layer.id ? 'opacity-45' : '',
          ]"
          @click="selectLayerFromList(layer, $event)"
          @dragstart="onLayerDragStart($event, layer, idx)"
          @dragend="clearLayerDragState"
        >
          <!-- Drop insertion indicator line (before row) -->
          <div
            v-if="dropInsertSlot === idx"
            class="pointer-events-none absolute -top-1 left-1 right-1 h-0.5 rounded-full bg-blue-500 z-10"
          />
          <!-- Drop insertion indicator line (after last row) -->
          <div
            v-if="idx === reversedLayers.length - 1 && dropInsertSlot === reversedLayers.length"
            class="pointer-events-none absolute -bottom-1 left-1 right-1 h-0.5 rounded-full bg-blue-500 z-10"
          />

          <GripVertical
            class="w-3 h-3 text-slate-500 group-hover:text-slate-400 shrink-0 cursor-grab active:cursor-grabbing"
            title="按住上下拖拽调整图层遮挡顺序"
          />

          <span
            class="text-[10px] px-1.5 py-0.5 rounded shrink-0"
            :class="
              layer.type === 'mosaic'
                ? 'bg-blue-500/20 text-slate-300'
                : layer.isBackground
                  ? 'bg-blue-500/20 text-slate-300'
                  : 'bg-slate-800 text-slate-400'
            "
          >
            {{ layerTypeBadge(layer) }}
          </span>

          <!-- Inline Rename Input -->
          <input
            v-if="renamingLayerId === layer.id"
            :ref="
              (el) => {
                if (renamingLayerId === layer.id) renameInputEl = el as HTMLInputElement | null;
              }
            "
            v-model="renameDraft"
            type="text"
            spellcheck="false"
            class="flex-1 min-w-0 bg-slate-950 border border-blue-500 rounded px-1.5 py-0.5 text-xs text-slate-100 focus:outline-none"
            @click.stop
            @mousedown.stop
            @blur="commitRenameLayer"
            @keydown.enter.stop.prevent="commitRenameLayer"
            @keydown.esc.stop.prevent="cancelRenameLayer"
          />
          <span
            v-else
            class="flex-1 min-w-0 truncate"
            :class="{ 'opacity-45 line-through': !layer.visible }"
            title="双击重命名图层"
            @dblclick.stop="startRenameLayer(layer)"
          >
            {{ layer.name }}
          </span>

          <template v-if="renamingLayerId !== layer.id">
            <!-- Rename Trigger -->
            <button
              type="button"
              class="opacity-0 group-hover:opacity-100 p-0.5 text-slate-400 hover:text-slate-50 cursor-pointer shrink-0"
              title="重命名图层"
              @click.stop="startRenameLayer(layer)"
            >
              <Pencil class="w-3 h-3" />
            </button>

            <!-- Reorder Up / Down -->
            <button
              type="button"
              class="opacity-0 group-hover:opacity-100 p-0.5 text-slate-400 hover:text-slate-50 cursor-pointer shrink-0"
              title="上移一层"
              @click.stop="reorderLayer(layer.id, 'up')"
            >
              <ArrowUp class="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              class="opacity-0 group-hover:opacity-100 p-0.5 text-slate-400 hover:text-slate-50 cursor-pointer shrink-0"
              title="下移一层"
              @click.stop="reorderLayer(layer.id, 'down')"
            >
              <ArrowDown class="w-3.5 h-3.5" />
            </button>
          </template>

          <!-- Visibility Toggle -->
          <button
            type="button"
            class="p-0.5 text-slate-400 hover:text-slate-50 cursor-pointer shrink-0"
            :title="layer.visible ? '隐藏图层' : '显示图层'"
            @click.stop="
              layer.visible = !layer.visible;
              pushHistory();
            "
          >
            <Eye v-if="layer.visible" class="w-3.5 h-3.5" />
            <EyeOff v-else class="w-3.5 h-3.5 text-slate-600" />
          </button>

          <!-- Lock Toggle -->
          <button
            type="button"
            class="p-0.5 hover:text-slate-300 cursor-pointer shrink-0"
            :class="layer.locked ? 'text-slate-400' : 'text-slate-500'"
            :title="layer.locked ? '解锁图层' : '锁定图层'"
            @click.stop="
              layer.locked = !layer.locked;
              pushHistory();
            "
          >
            <Lock v-if="layer.locked" class="w-3.5 h-3.5" />
            <Unlock v-else class="w-3.5 h-3.5 opacity-0 group-hover:opacity-100" />
          </button>
        </div>
      </div>
    </div>
  </aside>
</template>
