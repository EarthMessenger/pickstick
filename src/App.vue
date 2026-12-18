<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { Monitor } from '@lucide/vue';
import TopToolbar from '@/components/TopToolbar.vue';
import AssetLibrarySidebar from '@/components/AssetLibrarySidebar.vue';
import EditorCanvas from '@/components/EditorCanvas.vue';
import RightInspectorSidebar from '@/components/RightInspectorSidebar.vue';
import ExternalCutoutModal from '@/components/ExternalCutoutModal.vue';
import BrandLogo from '@/components/BrandLogo.vue';
import {
  addImageFileToCanvas,
  copySelectedToInternalClipboard,
  cycleActiveHandle,
  deleteSelectedLayers,
  duplicateSelectedLayers,
  editorState,
  fitViewportToArtboard,
  initProjectWithBackgroundImage,
  LEFT_SIDEBAR_WIDTH,
  nudgeActiveSelectionOrHandle,
  pasteFromInternalClipboard,
  redo,
  RIGHT_SIDEBAR_WIDTH,
  showToast,
  undo,
} from '@/store/editor';

const MIN_VIEWPORT_WIDTH = 768;
const MIN_VIEWPORT_HEIGHT = 480;

const viewportWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1280);
const viewportHeight = ref(typeof window !== 'undefined' ? window.innerHeight : 800);

const isScreenTooSmall = computed(
  () => viewportWidth.value < MIN_VIEWPORT_WIDTH || viewportHeight.value < MIN_VIEWPORT_HEIGHT,
);

function updateViewportSize() {
  viewportWidth.value = window.innerWidth;
  viewportHeight.value = window.innerHeight;
}

function onGlobalKeyDown(e: KeyboardEvent) {
  const target = e.target as HTMLElement | null;
  const isTyping =
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable);

  if (isTyping || editorState.editingTextLayerId) return;

  const mod = e.ctrlKey || e.metaKey;

  if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
    return;
  }

  if (mod && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    redo();
    return;
  }

  if (mod && e.key.toLowerCase() === 'd') {
    e.preventDefault();
    duplicateSelectedLayers();
    return;
  }

  if (mod && e.key.toLowerCase() === 'c') {
    copySelectedToInternalClipboard();
    return;
  }

  if (mod && editorState.hasProject && !editorState.externalCutoutOpen) {
    if (e.key === '0') {
      e.preventDefault();
      fitViewportToArtboard();
      return;
    }
    if (e.key === '=' || e.key === '+' || e.key === '-') {
      e.preventDefault();
      const factor = e.key === '-' ? 1 / 1.2 : 1.2;
      const prevZoom = editorState.viewport.zoom;
      const nextZoom = Math.max(0.05, Math.min(12, prevZoom * factor));
      const leftInset = editorState.leftSidebarOpen ? LEFT_SIDEBAR_WIDTH : 0;
      const rightInset = editorState.rightSidebarOpen ? RIGHT_SIDEBAR_WIDTH : 0;
      const cx = leftInset + (editorState.viewport.containerWidth - leftInset - rightInset) / 2;
      const cy = editorState.viewport.containerHeight / 2;
      const wx = (cx - editorState.viewport.panX) / prevZoom;
      const wy = (cy - editorState.viewport.panY) / prevZoom;
      editorState.viewport.zoom = nextZoom;
      editorState.viewport.panX = cx - wx * nextZoom;
      editorState.viewport.panY = cy - wy * nextZoom;
      return;
    }
  }

  const isCutoutMode = editorState.activeTool.startsWith('cutout-');

  if (!isCutoutMode && !editorState.externalCutoutOpen) {
    if (e.key === 'Tab') {
      if (cycleActiveHandle(e.shiftKey)) {
        e.preventDefault();
        return;
      }
    }

    if (
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowRight' ||
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown'
    ) {
      const step = e.shiftKey ? 10 : e.altKey ? 0.2 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      if (nudgeActiveSelectionOrHandle(dx, dy)) {
        e.preventDefault();
        return;
      }
    }
  }

  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (
      !isCutoutMode &&
      editorState.selectedLayerIds.length > 0 &&
      !editorState.externalCutoutOpen
    ) {
      e.preventDefault();
      deleteSelectedLayers();
    }
    return;
  }

  if (!mod && !e.altKey && !editorState.externalCutoutOpen) {
    const k = e.key.toLowerCase();
    if (k === 'v') editorState.activeTool = 'select';
    else if (k === 'h') editorState.activeTool = 'pan';
    else if (k === 't') editorState.activeTool = 'text';
    else if (k === 'p') editorState.activeTool = 'freehand';
    else if (k === 'l') editorState.activeTool = 'line';
    else if (k === 'a') editorState.activeTool = 'arrow';
    else if (k === 'r') editorState.activeTool = 'rect';
    else if (k === 'o') editorState.activeTool = 'ellipse';
    else if (k === 'm') editorState.activeTool = 'mosaic-rect';
    else if (k === 'w') editorState.activeTool = 'cutout-wand';
  }
}

async function onGlobalPaste(e: ClipboardEvent) {
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  ) {
    return;
  }

  const items = e.clipboardData?.items;
  if (items) {
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          e.preventDefault();
          if (!editorState.hasProject) {
            await initProjectWithBackgroundImage(blob, '剪贴板背景图.png');
          } else {
            await addImageFileToCanvas(blob, '剪贴板图片.png');
            showToast('已从剪贴板粘贴图片图层', 'success');
          }
          return;
        }
      }
    }
  }

  if (pasteFromInternalClipboard()) {
    e.preventDefault();
  }
}

onMounted(() => {
  updateViewportSize();
  window.addEventListener('resize', updateViewportSize);
  window.addEventListener('keydown', onGlobalKeyDown);
  window.addEventListener('paste', onGlobalPaste);
});

onBeforeUnmount(() => {
  window.removeEventListener('resize', updateViewportSize);
  window.removeEventListener('keydown', onGlobalKeyDown);
  window.removeEventListener('paste', onGlobalPaste);
});
</script>

<template>
  <div class="h-screen w-screen flex flex-col bg-slate-950 text-slate-100 overflow-hidden">
    <TopToolbar />

    <div class="relative flex-1 min-h-0 overflow-hidden">
      <EditorCanvas />
      <AssetLibrarySidebar />
      <RightInspectorSidebar />
    </div>

    <ExternalCutoutModal />

    <!-- Toast Notifications -->
    <div class="fixed bottom-12 right-5 z-50 flex flex-col gap-2 pointer-events-none">
      <div
        v-for="t in editorState.toasts"
        :key="t.id"
        class="rounded-xl px-3.5 py-2 text-xs font-medium shadow-xl border backdrop-blur transition-all"
        :class="
          t.type === 'error'
            ? 'bg-slate-900/95 border-rose-500/50 text-rose-500'
            : 'bg-slate-900/95 border-slate-700 text-slate-200'
        "
      >
        {{ t.message }}
      </div>
    </div>

    <!-- Small Screen Viewport Guard Overlay -->
    <div
      v-if="isScreenTooSmall"
      data-small-screen-guard="true"
      class="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/95 backdrop-blur-md p-6"
    >
      <div
        class="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900 p-6 text-center shadow-2xl space-y-4"
      >
        <div class="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-slate-800 bg-slate-950 p-2">
          <BrandLogo class="h-full w-full" />
        </div>
        <div class="space-y-1.5">
          <h2 class="text-base font-semibold text-slate-100">当前屏幕尺寸过小</h2>
          <p class="text-xs leading-relaxed text-slate-400">
            PickStick 拾贴是一款面向桌面端与大屏平板的图片编辑工具，请在更宽敞的窗口中使用。
          </p>
        </div>
        <div
          class="inline-flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/80 px-3 py-1.5 text-xs text-slate-300"
        >
          <Monitor class="h-3.5 w-3.5 text-blue-400 shrink-0" />
          <span class="font-mono">{{ viewportWidth }} × {{ viewportHeight }} px</span>
          <span class="text-slate-600">/</span>
          <span class="text-slate-400">需 ≥ {{ MIN_VIEWPORT_WIDTH }} × {{ MIN_VIEWPORT_HEIGHT }}</span>
        </div>
        <p class="text-[11px] text-slate-500">
          拉宽浏览器窗口或切换横屏后将自动恢复编辑界面，当前画布内容不会丢失。
        </p>
      </div>
    </div>
  </div>
</template>
