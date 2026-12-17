<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  Download,
  FileArchive,
  FolderInput,
  ImagePlus,
  Pencil,
  Plus,
  Scissors,
  Search,
  Trash2,
  Type,
  X,
} from '@lucide/vue';
import type { AssetItem, TextLayer } from '@/types/editor';
import {
  activeLibrary,
  addFilesToLibrary,
  canvasDragCollectState,
  createLibrary,
  deleteLibrary,
  editorState,
  placeAssetOnCanvas,
  saveLayerToActiveLibrary,
  showToast,
} from '@/store/editor';
import { generateId } from '@/store/resources';
import { measureTextLayerDimensions } from '@/utils/geometry';
import { renderLayerThumbnailDataUrl } from '@/renderer/sceneRenderer';
import {
  exportAssetLibraryZip,
  importAssetLibraryZip,
} from '@/utils/archive';

const filesInputRef = ref<HTMLInputElement | null>(null);
const folderInputRef = ref<HTMLInputElement | null>(null);
const zipInputRef = ref<HTMLInputElement | null>(null);

const searchQuery = ref('');
const renamingLibId = ref<string | null>(null);
const renameDraft = ref('');
const isDroppingFiles = ref(false);
const htmlDropMode = ref<'files' | 'layer' | 'cutout'>('files');
const htmlHoveredLibId = ref<string | null>(null);

const highlightedDropLibId = computed(() => {
  if (canvasDragCollectState.overLibrary) {
    return canvasDragCollectState.targetLibId ?? activeLibrary.value.id;
  }
  if (isDroppingFiles.value) {
    return htmlHoveredLibId.value ?? activeLibrary.value.id;
  }
  return null;
});

const dropTargetLibraryName = computed(() => {
  const id = highlightedDropLibId.value;
  if (!id) return activeLibrary.value.name;
  return editorState.libraries.find((l) => l.id === id)?.name ?? activeLibrary.value.name;
});

const showDropOverlay = computed(
  () => isDroppingFiles.value || canvasDragCollectState.overLibrary,
);

const dropOverlayText = computed(() => {
  const libName = dropTargetLibraryName.value;
  if (canvasDragCollectState.overLibrary) {
    return `松开收藏「${canvasDragCollectState.label}」到「${libName}」`;
  }
  if (htmlDropMode.value === 'layer') {
    return `松开收藏图层到「${libName}」`;
  }
  if (htmlDropMode.value === 'cutout') {
    return `松开将抠图选区收藏到「${libName}」`;
  }
  return `松开导入到「${libName}」`;
});

const quickTextPreset = ref('');

const filteredItems = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return activeLibrary.value.items;
  return activeLibrary.value.items.filter((item) => item.name.toLowerCase().includes(q));
});

function startRenameLibrary(libId: string, currentName: string) {
  renamingLibId.value = libId;
  renameDraft.value = currentName;
}

function commitRenameLibrary() {
  if (!renamingLibId.value) return;
  const lib = editorState.libraries.find((l) => l.id === renamingLibId.value);
  if (lib && renameDraft.value.trim()) {
    lib.name = renameDraft.value.trim();
  }
  renamingLibId.value = null;
}

async function onImportImages(e: Event) {
  const input = e.target as HTMLInputElement;
  if (input.files && input.files.length > 0) {
    const count = await addFilesToLibrary(input.files);
    showToast(`已导入 ${count} 个素材到「${activeLibrary.value.name}」`, 'success');
  }
  input.value = '';
}

async function onImportFolder(e: Event) {
  const input = e.target as HTMLInputElement;
  if (input.files && input.files.length > 0) {
    const firstPath = (input.files[0] as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    const folderName = firstPath.split('/')[0] || `文件夹库 ${editorState.libraries.length + 1}`;
    const lib = createLibrary(folderName);
    const count = await addFilesToLibrary(input.files, lib.id);
    showToast(`已从文件夹创建素材库「${lib.name}」（${count} 项）`, 'success');
  }
  input.value = '';
}

async function onImportZip(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    try {
      await importAssetLibraryZip(file);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '解析 ZIP 素材包失败', 'error');
    }
  }
  input.value = '';
}

function addVectorTextPresetToLibrary() {
  const text = quickTextPreset.value.trim();
  if (!text) return;
  const d = editorState.toolDefaults;
  const base = {
    text,
    fontFamily: d.fontFamily,
    fontSize: 40,
    fontWeight: 'bold' as const,
    fontStyle: 'normal' as const,
    textAlign: 'center' as const,
    color: d.textColor,
    strokeColor: d.textStrokeColor,
    strokeWidth: d.textStrokeWidth,
    bgEnabled: d.textBgEnabled,
    bgColor: d.textBgColor,
    bgPadding: 14,
    bgRadius: 10,
  };
  const dims = measureTextLayerDimensions(base);
  const tempLayer: TextLayer = {
    id: 'tmp_txt',
    type: 'text',
    name: `文字: ${text.slice(0, 10)}`,
    x: 0,
    y: 0,
    width: dims.width,
    height: dims.height,
    rotation: 0,
    flipX: false,
    flipY: false,
    opacity: 1,
    visible: true,
    locked: false,
    ...base,
  };
  const thumb = renderLayerThumbnailDataUrl(tempLayer, 144);
  const { id: _id, x: _x, y: _y, ...templateLayer } = tempLayer;
  activeLibrary.value.items.unshift({
    id: generateId('asset'),
    name: text.slice(0, 16),
    kind: 'text',
    thumbnailUrl: thumb,
    width: dims.width,
    height: dims.height,
    templateLayer,
  });
  quickTextPreset.value = '';
  showToast(`矢量文字「${text.slice(0, 8)}」已加入当前素材库`, 'success', 1800);
}

function onAssetDragStart(e: DragEvent, item: AssetItem) {
  e.dataTransfer?.setData(
    'application/x-pickstick-asset',
    JSON.stringify({
      libId: activeLibrary.value.id,
      assetId: item.id,
    }),
  );
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'copy';
  }
}

function removeAssetItem(itemId: string) {
  const idx = activeLibrary.value.items.findIndex((i) => i.id === itemId);
  if (idx !== -1) {
    activeLibrary.value.items.splice(idx, 1);
  }
}

function detectHoveredLibTabId(e: DragEvent): string | null {
  const el = (e.target as HTMLElement | null)?.closest?.<HTMLElement>('[data-library-tab-id]');
  return el?.dataset.libraryTabId ?? null;
}

function onDragOverSidebar(e: DragEvent) {
  const types = e.dataTransfer?.types ?? [];
  if (types.includes('application/x-pickstick-asset')) return;

  e.preventDefault();
  isDroppingFiles.value = true;
  htmlHoveredLibId.value = detectHoveredLibTabId(e);

  if (types.includes('application/x-pickstick-layer-reorder')) {
    htmlDropMode.value = 'layer';
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  } else if (types.includes('application/x-pickstick-cutout-selection')) {
    htmlDropMode.value = 'cutout';
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  } else {
    htmlDropMode.value = 'files';
  }
}

function onDragLeaveSidebar(e: DragEvent) {
  const aside = e.currentTarget as HTMLElement | null;
  if (aside) {
    const rect = aside.getBoundingClientRect();
    if (
      e.clientX > rect.left &&
      e.clientX < rect.right &&
      e.clientY > rect.top &&
      e.clientY < rect.bottom
    ) {
      return;
    }
  }
  isDroppingFiles.value = false;
  htmlHoveredLibId.value = null;
}

async function onDropFilesIntoSidebar(e: DragEvent) {
  const types = e.dataTransfer?.types ?? [];
  if (types.includes('application/x-pickstick-asset')) return;

  e.preventDefault();
  const targetLibId = detectHoveredLibTabId(e) ?? htmlHoveredLibId.value ?? activeLibrary.value.id;
  isDroppingFiles.value = false;
  htmlHoveredLibId.value = null;

  const layerId = e.dataTransfer?.getData('application/x-pickstick-layer-reorder');
  if (layerId) {
    const layer = editorState.layers.find((l) => l.id === layerId);
    if (layer) {
      saveLayerToActiveLibrary(layer, targetLibId);
    }
    return;
  }

  if (e.dataTransfer?.getData('application/x-pickstick-cutout-selection')) {
    window.dispatchEvent(
      new CustomEvent('pickstick:collect-cutout', { detail: { targetLibId } }),
    );
    return;
  }

  const files = e.dataTransfer?.files;
  if (!files || files.length === 0) return;

  const zipFiles = Array.from(files).filter((f) => f.name.toLowerCase().endsWith('.zip'));
  const imgFiles = Array.from(files).filter((f) => !f.name.toLowerCase().endsWith('.zip'));

  for (const zf of zipFiles) {
    await importAssetLibraryZip(zf);
  }
  if (imgFiles.length > 0) {
    const count = await addFilesToLibrary(imgFiles, targetLibId);
    if (count > 0) {
      const libName =
        editorState.libraries.find((l) => l.id === targetLibId)?.name ?? activeLibrary.value.name;
      showToast(`已添加 ${count} 个素材到「${libName}」`, 'success');
    }
  }
}

function badgeLabel(item: AssetItem): string {
  if (item.kind === 'svg') return 'SVG';
  if (item.kind === 'text') return '矢量字';
  if (item.kind === 'vector') return '矢量';
  return `${item.width}×${item.height}`;
}
</script>

<template>
  <aside
    data-asset-library-panel="true"
    :inert="!editorState.leftSidebarOpen"
    class="absolute left-0 top-0 bottom-0 z-20 w-64 border-r border-slate-800/90 bg-slate-900/95 backdrop-blur-sm flex flex-col select-none transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform"
    :class="
      editorState.leftSidebarOpen
        ? 'translate-x-0 sidebar-open-shadow'
        : '-translate-x-full pointer-events-none'
    "
    @dragover="onDragOverSidebar"
    @dragleave="onDragLeaveSidebar"
    @drop="onDropFilesIntoSidebar"
  >
    <!-- Multi-Library Tabs Bar -->
    <div class="px-2.5 pt-2.5 pb-1.5 border-b border-slate-800">
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs font-semibold text-slate-200">素材库（纯内存会话）</span>
        <button
          type="button"
          class="flex items-center gap-0.5 text-xs text-blue-400 hover:text-blue-300 cursor-pointer"
          title="新建一个分类素材库标签"
          @click="createLibrary()"
        >
          <Plus class="w-3.5 h-3.5" />
          <span>新建库</span>
        </button>
      </div>

      <!-- Scrollable Library Tabs -->
      <div class="flex items-center gap-1 overflow-x-auto pb-1">
        <div
          v-for="lib in editorState.libraries"
          :key="lib.id"
          :data-library-tab-id="lib.id"
          class="group flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs shrink-0 transition cursor-pointer"
          :class="
            highlightedDropLibId === lib.id
              ? 'bg-blue-600/35 text-blue-200 border border-blue-400 ring-1 ring-blue-400/50'
              : lib.id === activeLibrary.id
                ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                : 'bg-slate-800/70 text-slate-400 hover:text-slate-200'
          "
          @click="editorState.activeLibraryId = lib.id"
          @dblclick="startRenameLibrary(lib.id, lib.name)"
        >
          <input
            v-if="renamingLibId === lib.id"
            v-model="renameDraft"
            type="text"
            class="w-20 bg-slate-950 text-slate-100 rounded px-1 py-0.2 text-xs focus:outline-none"
            autofocus
            @blur="commitRenameLibrary"
            @keydown.enter="commitRenameLibrary"
            @click.stop
          />
          <template v-else>
            <span class="max-w-24 truncate">{{ lib.name }}</span>
            <span class="text-[10px] opacity-65">({{ lib.items.length }})</span>
          </template>
        </div>
      </div>
    </div>

    <!-- Active Library Toolbar (Import Images / Folder / ZIP / Export ZIP / External Cutout) -->
    <div class="px-2.5 py-2 border-b border-slate-800 space-y-2">
      <input
        ref="filesInputRef"
        type="file"
        accept="image/*,.svg"
        multiple
        class="hidden"
        @change="onImportImages"
      />
      <input
        ref="folderInputRef"
        type="file"
        webkitdirectory
        multiple
        class="hidden"
        @change="onImportFolder"
      />
      <input
        ref="zipInputRef"
        type="file"
        accept=".zip"
        class="hidden"
        @change="onImportZip"
      />

      <div class="grid grid-cols-3 gap-1.5 text-[11px]">
        <button
          type="button"
          class="flex items-center justify-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 py-1.5 transition cursor-pointer"
          title="批量导入本地位图或 SVG 矢量文件到当前库"
          @click="filesInputRef?.click()"
        >
          <ImagePlus class="w-3.5 h-3.5 text-blue-400" />
          <span>导图片</span>
        </button>

        <button
          type="button"
          class="flex items-center justify-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 py-1.5 transition cursor-pointer"
          title="选择本地文件夹直接作为新素材库导入"
          @click="folderInputRef?.click()"
        >
          <FolderInput class="w-3.5 h-3.5 text-slate-400" />
          <span>文件夹</span>
        </button>

        <button
          type="button"
          class="flex items-center justify-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 py-1.5 transition cursor-pointer"
          title="导入 .zip 素材包（含矢量文字预设或纯图片包）"
          @click="zipInputRef?.click()"
        >
          <FileArchive class="w-3.5 h-3.5 text-slate-400" />
          <span>导ZIP包</span>
        </button>
      </div>

      <div class="flex items-center gap-1.5 text-[11px]">
        <button
          type="button"
          class="flex-1 flex items-center justify-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 py-1.5 whitespace-nowrap transition cursor-pointer"
          title="打开一张外部图片专门抠取多块素材入库"
          @click="editorState.externalCutoutOpen = true"
        >
          <Scissors class="w-3.5 h-3.5 text-slate-400 shrink-0" />
          <span>外部图抠图</span>
        </button>

        <button
          type="button"
          class="flex items-center justify-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 px-2.5 py-1.5 transition cursor-pointer"
          title="将当前素材库打包导出为 .zip 文件保存"
          @click="exportAssetLibraryZip(activeLibrary)"
        >
          <Download class="w-3.5 h-3.5 text-blue-400" />
          <span>导出库</span>
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-slate-50 cursor-pointer"
          title="重命名当前素材库"
          @click="startRenameLibrary(activeLibrary.id, activeLibrary.name)"
        >
          <Pencil class="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-500/15 text-slate-400 hover:text-rose-500 cursor-pointer"
          :title="editorState.libraries.length > 1 ? '关闭此素材库' : '清空当前素材库'"
          @click="deleteLibrary(activeLibrary.id)"
        >
          <Trash2 class="w-3.5 h-3.5" />
        </button>
      </div>

      <!-- Quick Add Vector Text Preset & Filter -->
      <div class="flex items-center gap-1">
        <div class="relative flex-1">
          <Type class="w-3 h-3 text-slate-500 absolute left-2 top-1/2 -translate-y-1/2" />
          <input
            v-model="quickTextPreset"
            type="text"
            placeholder="输入常用词条或 Emoji 存为矢量文字素材..."
            class="w-full rounded-lg bg-slate-950/80 border border-slate-800 pl-6 pr-2 py-1 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
            @keydown.enter="addVectorTextPresetToLibrary"
          />
        </div>
        <button
          type="button"
          :disabled="!quickTextPreset.trim()"
          class="rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-xs text-blue-300 px-2 py-1 cursor-pointer"
          @click="addVectorTextPresetToLibrary"
        >
          入库
        </button>
      </div>

      <div v-if="activeLibrary.items.length > 4" class="relative">
        <Search class="w-3 h-3 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
        <input
          v-model="searchQuery"
          type="text"
          placeholder="搜索当前素材库..."
          class="w-full rounded-lg bg-slate-950/60 border border-slate-800/80 pl-7 pr-2 py-1 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none"
        />
      </div>
    </div>

    <!-- Asset Items Grid -->
    <div class="flex-1 overflow-y-auto p-2.5">
      <div
        v-if="filteredItems.length === 0"
        class="h-full flex flex-col items-center justify-center text-center px-4 text-slate-500 text-xs space-y-2"
      >
        <p class="text-slate-400 font-medium">当前库暂无素材</p>
        <p class="leading-relaxed">
          可直接从画布或图层列表拖拽元素到这里收藏，也可拖入本地图片 / SVG / ZIP 包，或用<span class="text-slate-400">套索 / 魔棒 / AI抠图</span>入库
        </p>
      </div>

      <div v-else class="grid grid-cols-2 gap-2">
        <div
          v-for="item in filteredItems"
          :key="item.id"
          draggable="true"
          class="group relative rounded-xl border border-slate-800 bg-slate-950/70 hover:border-blue-500/60 transition overflow-hidden cursor-grab active:cursor-grabbing"
          title="点击放置到画板中央，或直接拖拽到画布任意位置"
          @dragstart="onAssetDragStart($event, item)"
          @click="placeAssetOnCanvas(item)"
        >
          <div class="h-24 w-full bg-checkerboard flex items-center justify-center p-2">
            <img
              :src="item.thumbnailUrl"
              :alt="item.name"
              class="max-h-full max-w-full object-contain pointer-events-none"
            />
          </div>

          <div class="px-2 py-1.5 flex items-center justify-between gap-1 bg-slate-900/95">
            <span class="text-[11px] text-slate-200 truncate">{{ item.name }}</span>
            <span
              class="text-[10px] px-1 rounded shrink-0"
              :class="
                item.kind === 'bitmap'
                  ? 'bg-slate-800 text-slate-400'
                  : 'bg-blue-500/20 text-blue-300'
              "
            >
              {{ badgeLabel(item) }}
            </span>
          </div>

          <button
            type="button"
            class="opacity-0 group-hover:opacity-100 absolute top-1 right-1 p-1 rounded-md bg-slate-900/90 text-slate-400 hover:text-rose-400 transition cursor-pointer"
            title="从素材库移除"
            @click.stop="removeAssetItem(item.id)"
          >
            <X class="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>

    <!-- Drop Cue -->
    <div
      v-if="showDropOverlay"
      class="pointer-events-none absolute inset-2 rounded-xl border-2 border-dashed border-blue-400 bg-blue-500/10 flex items-center justify-center z-20 px-3"
    >
      <span class="rounded-lg bg-slate-900/95 border border-blue-500/40 px-3 py-2 text-xs font-medium text-blue-300 text-center shadow-lg">
        {{ dropOverlayText }}
      </span>
    </div>
  </aside>
</template>
