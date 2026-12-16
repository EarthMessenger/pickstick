<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue';
import TopToolbar from '@/components/TopToolbar.vue';
import AssetLibrarySidebar from '@/components/AssetLibrarySidebar.vue';
import EditorCanvas from '@/components/EditorCanvas.vue';
import RightInspectorSidebar from '@/components/RightInspectorSidebar.vue';
import ExternalCutoutModal from '@/components/ExternalCutoutModal.vue';
import {
  addImageFileToCanvas,
  copySelectedToInternalClipboard,
  cycleActiveHandle,
  deleteSelectedLayers,
  duplicateSelectedLayers,
  editorState,
  initProjectWithBackgroundImage,
  nudgeActiveSelectionOrHandle,
  pasteFromInternalClipboard,
  redo,
  showToast,
  undo,
} from '@/store/editor';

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
  window.addEventListener('keydown', onGlobalKeyDown);
  window.addEventListener('paste', onGlobalPaste);
});

onBeforeUnmount(() => {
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
  </div>
</template>
