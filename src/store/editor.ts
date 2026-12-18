import { computed, reactive, ref, watch } from 'vue';
import type {
  ArtboardConfig,
  AssetItem,
  AssetLibrary,
  ControlHandleKind,
  EditorLayer,
  ImageLayer,
  LineShapeLayer,
  Point,
  ResolvedTheme,
  SamModelSource,
  TextLayer,
  ThemeMode,
  ToolDefaults,
  ToolType,
} from '@/types/editor';
import { generateId, getResource, registerBlobResource } from '@/store/resources';
import {
  checkFontAvailableOnSystem,
  FONT_PRESETS,
  layerLocalToWorld,
  layerRotatedFrameToWorld,
  measureTextLayerDimensions,
  rotatePoint,
} from '@/utils/geometry';
import { renderLayerThumbnailDataUrl } from '@/renderer/sceneRenderer';

interface HistorySnapshot {
  artboard: ArtboardConfig;
  layers: EditorLayer[];
}

const MAX_HISTORY = 60;

function cloneSnapshot(artboard: ArtboardConfig, layers: EditorLayer[]): HistorySnapshot {
  return JSON.parse(JSON.stringify({ artboard, layers }));
}

const defaultLibId = generateId('lib');

const THEME_STORAGE_KEY = 'pickstick-theme-mode';

function loadInitialThemeMode(): ThemeMode {
  try {
    const saved =
      localStorage.getItem(THEME_STORAGE_KEY) ?? localStorage.getItem('imagedit-theme-mode');
    if (saved === 'light' || saved === 'dark' || saved === 'system') {
      return saved;
    }
  } catch {
    // ignore storage access errors
  }
  return 'system';
}

const systemMediaQuery =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

const systemPrefersDark = ref<boolean>(systemMediaQuery ? systemMediaQuery.matches : true);

if (systemMediaQuery) {
  systemMediaQuery.addEventListener('change', (e) => {
    systemPrefersDark.value = e.matches;
  });
}

export const editorState = reactive({
  hasProject: false,
  projectName: '未命名画板',

  artboard: {
    width: 1200,
    height: 800,
    backgroundType: 'transparent',
    backgroundColor: '#ffffff',
  } as ArtboardConfig,

  layers: [] as EditorLayer[],
  selectedLayerIds: [] as string[],
  activeHandle: null as ControlHandleKind | null,
  snapEnabled: true,
  editingTextLayerId: null as string | null,

  activeTool: 'select' as ToolType,

  toolDefaults: {
    strokeColor: '#ef4444',
    strokeWidth: 4,
    strokeStyle: 'solid',
    fillEnabled: false,
    fillColor: 'rgba(239, 68, 68, 0.2)',
    arrowHead: 'end',
    fontFamily: FONT_PRESETS[0].value,
    fontSize: 40,
    fontWeight: 'bold',
    textColor: '#ffffff',
    textStrokeColor: '#161616',
    textStrokeWidth: 3,
    textBgEnabled: false,
    textBgColor: '#161616',
    mosaicMode: 'pixelate',
    mosaicIntensity: 18,
    mosaicBrushSize: 36,
    mosaicPrivacyJitter: 60,
    mosaicSolidColor: '#161616',
    wandTolerance: 32,
    wandContiguous: true,
    wandFeather: 1,
  } as ToolDefaults,

  viewport: {
    zoom: 1,
    panX: 0,
    panY: 0,
    containerWidth: 800,
    containerHeight: 600,
  },

  libraries: [
    {
      id: defaultLibId,
      name: '我的收集',
      items: [],
    },
  ] as AssetLibrary[],
  activeLibraryId: defaultLibId,

  leftSidebarOpen: true,
  rightSidebarOpen: true,
  themeMode: loadInitialThemeMode() as ThemeMode,

  samModelSource: 'huggingface' as SamModelSource,
  externalCutoutOpen: false,
  externalCutoutFile: null as File | null,

  history: [] as HistorySnapshot[],
  historyIndex: -1,

  clipboardLayers: [] as EditorLayer[],

  customFonts: [] as string[],

  toasts: [] as Array<{ id: string; message: string; type: 'info' | 'success' | 'error' }>,
});

export const systemTheme = computed<ResolvedTheme>(() =>
  systemPrefersDark.value ? 'dark' : 'light',
);

export const resolvedTheme = computed<ResolvedTheme>(() => {
  if (editorState.themeMode === 'system') {
    return systemTheme.value;
  }
  return editorState.themeMode;
});

export function setThemeMode(mode: ThemeMode) {
  editorState.themeMode = mode;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

watch(
  resolvedTheme,
  (theme) => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.colorScheme = theme;
    }
  },
  { immediate: true },
);

export const canvasDragCollectState = reactive({
  active: false,
  overLibrary: false,
  targetLibId: null as string | null,
  label: '',
  count: 0,
  clientX: 0,
  clientY: 0,
});

export function resetCanvasDragCollectState() {
  canvasDragCollectState.active = false;
  canvasDragCollectState.overLibrary = false;
  canvasDragCollectState.targetLibId = null;
  canvasDragCollectState.label = '';
  canvasDragCollectState.count = 0;
}

export const selectedLayers = computed(() =>
  editorState.layers.filter((l) => editorState.selectedLayerIds.includes(l.id)),
);

export const primarySelectedLayer = computed<EditorLayer | null>(() => {
  if (editorState.selectedLayerIds.length !== 1) return null;
  return editorState.layers.find((l) => l.id === editorState.selectedLayerIds[0]) ?? null;
});

export const activeLibrary = computed<AssetLibrary>(() => {
  const found = editorState.libraries.find((l) => l.id === editorState.activeLibraryId);
  if (found) return found;
  if (editorState.libraries.length === 0) {
    const fallback: AssetLibrary = { id: generateId('lib'), name: '我的收集', items: [] };
    editorState.libraries.push(fallback);
  }
  editorState.activeLibraryId = editorState.libraries[0].id;
  return editorState.libraries[0];
});

export const canUndo = computed(() => editorState.historyIndex > 0);
export const canRedo = computed(
  () => editorState.historyIndex >= 0 && editorState.historyIndex < editorState.history.length - 1,
);

export function showToast(
  message: string,
  type: 'info' | 'success' | 'error' = 'info',
  duration = 2600,
) {
  const id = generateId('toast');
  editorState.toasts.push({ id, message, type });
  setTimeout(() => {
    const idx = editorState.toasts.findIndex((t) => t.id === id);
    if (idx !== -1) editorState.toasts.splice(idx, 1);
  }, duration);
}

export function pushHistory() {
  const snap = cloneSnapshot(editorState.artboard, editorState.layers);
  if (editorState.historyIndex < editorState.history.length - 1) {
    editorState.history.splice(editorState.historyIndex + 1);
  }
  editorState.history.push(snap);
  if (editorState.history.length > MAX_HISTORY) {
    editorState.history.shift();
  }
  editorState.historyIndex = editorState.history.length - 1;
}

export function resetHistoryWithCurrentState() {
  editorState.history = [cloneSnapshot(editorState.artboard, editorState.layers)];
  editorState.historyIndex = 0;
}

let pendingHistoryTimer: ReturnType<typeof setTimeout> | null = null;

export function flushDebouncedHistory() {
  if (pendingHistoryTimer !== null) {
    clearTimeout(pendingHistoryTimer);
    pendingHistoryTimer = null;
    pushHistory();
  }
}

export function scheduleDebouncedHistory(delayMs = 320) {
  if (pendingHistoryTimer !== null) {
    clearTimeout(pendingHistoryTimer);
  }
  pendingHistoryTimer = setTimeout(() => {
    pendingHistoryTimer = null;
    pushHistory();
  }, delayMs);
}

export function undo() {
  flushDebouncedHistory();
  if (!canUndo.value) return;
  editorState.editingTextLayerId = null;
  editorState.activeHandle = null;
  editorState.historyIndex -= 1;
  const snap = cloneSnapshot(
    editorState.history[editorState.historyIndex].artboard,
    editorState.history[editorState.historyIndex].layers,
  );
  editorState.artboard = snap.artboard;
  editorState.layers = snap.layers;
  const validIds = new Set(editorState.layers.map((l) => l.id));
  editorState.selectedLayerIds = editorState.selectedLayerIds.filter((id) => validIds.has(id));
}

export function redo() {
  flushDebouncedHistory();
  if (!canRedo.value) return;
  editorState.editingTextLayerId = null;
  editorState.activeHandle = null;
  editorState.historyIndex += 1;
  const snap = cloneSnapshot(
    editorState.history[editorState.historyIndex].artboard,
    editorState.history[editorState.historyIndex].layers,
  );
  editorState.artboard = snap.artboard;
  editorState.layers = snap.layers;
  const validIds = new Set(editorState.layers.map((l) => l.id));
  editorState.selectedLayerIds = editorState.selectedLayerIds.filter((id) => validIds.has(id));
}

export const LEFT_SIDEBAR_WIDTH = 256;
export const RIGHT_SIDEBAR_WIDTH = 272;

export function fitViewportToArtboard(padding = 32) {
  const cw = Math.max(200, editorState.viewport.containerWidth);
  const ch = Math.max(200, editorState.viewport.containerHeight);
  const leftInset = editorState.leftSidebarOpen ? LEFT_SIDEBAR_WIDTH : 0;
  const rightInset = editorState.rightSidebarOpen ? RIGHT_SIDEBAR_WIDTH : 0;
  const availW = Math.max(200, cw - leftInset - rightInset);
  const aw = Math.max(1, editorState.artboard.width);
  const ah = Math.max(1, editorState.artboard.height);

  const padX = Math.min(padding, availW * 0.08);
  const padY = Math.min(padding, ch * 0.08);
  const scaleX = (availW - padX * 2) / aw;
  const scaleY = (ch - padY * 2) / ah;
  const zoom = Math.max(0.05, Math.min(2.5, Math.min(scaleX, scaleY)));

  editorState.viewport.zoom = Number(zoom.toFixed(4));
  editorState.viewport.panX = Math.round(leftInset + (availW - aw * zoom) / 2);
  editorState.viewport.panY = Math.round((ch - ah * zoom) / 2);
}

export async function initProjectWithBackgroundImage(file: Blob, name = '背景图片') {
  const res = await registerBlobResource(file, name);
  const cleanTitle = name.replace(/\.[^.]+$/, '') || '未命名画板';
  editorState.projectName = cleanTitle;
  editorState.artboard = {
    width: res.width,
    height: res.height,
    backgroundType: 'transparent',
    backgroundColor: '#ffffff',
  };

  const bgLayer: ImageLayer = {
    id: generateId('layer'),
    type: 'image',
    name: `背景: ${cleanTitle}`,
    resourceId: res.id,
    naturalWidth: res.width,
    naturalHeight: res.height,
    isSvg: res.isSvg,
    x: res.width / 2,
    y: res.height / 2,
    width: res.width,
    height: res.height,
    rotation: 0,
    flipX: false,
    flipY: false,
    opacity: 1,
    visible: true,
    locked: false,
    isBackground: true,
  };

  editorState.layers = [bgLayer];
  editorState.selectedLayerIds = [];
  editorState.editingTextLayerId = null;
  editorState.activeTool = 'select';
  editorState.hasProject = true;
  resetHistoryWithCurrentState();
  requestAnimationFrame(() => fitViewportToArtboard());
  showToast(`已载入背景图 (${res.width} × ${res.height})`, 'success');
}

export function initBlankProject(
  width = 1280,
  height = 720,
  backgroundType: 'transparent' | 'solid' = 'solid',
  backgroundColor = '#ffffff',
) {
  editorState.projectName = '新建画板';
  editorState.artboard = {
    width: Math.max(32, Math.round(width)),
    height: Math.max(32, Math.round(height)),
    backgroundType,
    backgroundColor,
  };
  editorState.layers = [];
  editorState.selectedLayerIds = [];
  editorState.editingTextLayerId = null;
  editorState.activeTool = 'select';
  editorState.hasProject = true;
  resetHistoryWithCurrentState();
  requestAnimationFrame(() => fitViewportToArtboard());
}

export async function replaceOrInsertBackgroundImage(file: Blob, name = '背景图片') {
  if (!editorState.hasProject) {
    await initProjectWithBackgroundImage(file, name);
    return;
  }
  const res = await registerBlobResource(file, name);
  const existingBgIdx = editorState.layers.findIndex((l) => l.isBackground);
  const bgLayer: ImageLayer = {
    id: generateId('layer'),
    type: 'image',
    name: `背景: ${name.replace(/\.[^.]+$/, '')}`,
    resourceId: res.id,
    naturalWidth: res.width,
    naturalHeight: res.height,
    isSvg: res.isSvg,
    x: res.width / 2,
    y: res.height / 2,
    width: res.width,
    height: res.height,
    rotation: 0,
    flipX: false,
    flipY: false,
    opacity: 1,
    visible: true,
    locked: false,
    isBackground: true,
  };

  if (existingBgIdx >= 0) {
    // Keep existing layers positioned proportionally or centered while matching new background if desired
    bgLayer.x = editorState.artboard.width / 2;
    bgLayer.y = editorState.artboard.height / 2;
    const fit = Math.min(
      editorState.artboard.width / res.width,
      editorState.artboard.height / res.height,
    );
    bgLayer.width = Math.round(res.width * fit);
    bgLayer.height = Math.round(res.height * fit);
    editorState.layers.splice(existingBgIdx, 1, bgLayer);
  } else {
    bgLayer.x = editorState.artboard.width / 2;
    bgLayer.y = editorState.artboard.height / 2;
    editorState.layers.unshift(bgLayer);
  }
  pushHistory();
  showToast('背景图层已更新', 'success');
}

export function resizeArtboard(
  newWidth: number,
  newHeight: number,
  anchor: 'center' | 'top-left' = 'center',
) {
  const w = Math.max(32, Math.min(12000, Math.round(newWidth)));
  const h = Math.max(32, Math.min(12000, Math.round(newHeight)));
  if (w === editorState.artboard.width && h === editorState.artboard.height) return;

  const dx = anchor === 'center' ? (w - editorState.artboard.width) / 2 : 0;
  const dy = anchor === 'center' ? (h - editorState.artboard.height) / 2 : 0;

  editorState.artboard.width = w;
  editorState.artboard.height = h;

  if (dx !== 0 || dy !== 0) {
    for (const layer of editorState.layers) {
      layer.x += dx;
      layer.y += dy;
    }
  }
  pushHistory();
}

export function expandArtboardPadding(paddingPx: number) {
  resizeArtboard(
    editorState.artboard.width + paddingPx * 2,
    editorState.artboard.height + paddingPx * 2,
    'center',
  );
  fitViewportToArtboard();
  showToast(`画板四周已扩展 ${paddingPx}px`, 'info');
}

export function fitArtboardToSelectedImage(layerId?: string) {
  const target =
    (layerId ? editorState.layers.find((l) => l.id === layerId) : primarySelectedLayer.value) ??
    editorState.layers.find((l) => l.isBackground);
  if (!target) return;

  const dx = target.width / 2 - target.x;
  const dy = target.height / 2 - target.y;
  editorState.artboard.width = Math.max(32, Math.round(target.width));
  editorState.artboard.height = Math.max(32, Math.round(target.height));
  for (const l of editorState.layers) {
    l.x += dx;
    l.y += dy;
  }
  target.rotation = 0;
  pushHistory();
  fitViewportToArtboard();
  showToast('画板尺寸已贴合所选图层', 'success');
}

export function addTextLayer(initialText = '双击编辑文字', worldPos?: Point): TextLayer {
  const d = editorState.toolDefaults;
  const base = {
    text: initialText,
    fontFamily: d.fontFamily,
    fontSize: d.fontSize,
    fontWeight: d.fontWeight,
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
  const layer: TextLayer = {
    id: generateId('layer'),
    type: 'text',
    name: `文字: ${initialText.slice(0, 10)}`,
    x: worldPos?.x ?? editorState.artboard.width / 2,
    y: worldPos?.y ?? editorState.artboard.height / 2,
    width: dims.width,
    height: dims.height,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    flipX: false,
    flipY: false,
    opacity: 1,
    visible: true,
    locked: false,
    ...base,
  };

  editorState.layers.push(layer);
  editorState.selectedLayerIds = [layer.id];
  editorState.activeTool = 'select';
  pushHistory();
  return layer;
}

const MIN_TEXT_FONT_SIZE = 8;
const MAX_TEXT_FONT_SIZE = 800;

export function solveTextFontSizeFromHeight(layer: TextLayer, targetHeight: number): number {
  const lines = (layer.text || ' ').split('\n');
  const pad = layer.bgEnabled ? layer.bgPadding * 2 : 12;
  const strokeExtra = layer.strokeWidth * 2;
  // Subtract 0.5 to cleanly invert Math.ceil in measureTextLayerDimensions
  const raw = (targetHeight - 0.5 - pad - strokeExtra) / Math.max(1, lines.length * 1.28);
  return Math.max(MIN_TEXT_FONT_SIZE, Math.min(MAX_TEXT_FONT_SIZE, Math.round(raw)));
}

export function updateTextLayerMetrics(layer: TextLayer) {
  // Canonicalize legacy scaleY into fontSize so scaleY is always 1
  const rawSy = layer.scaleY && layer.scaleY > 0 ? layer.scaleY : 1;
  let sx = layer.scaleX && layer.scaleX > 0 ? layer.scaleX : 1;
  if (Math.abs(rawSy - 1) > 0.01) {
    layer.fontSize = Math.max(
      MIN_TEXT_FONT_SIZE,
      Math.min(MAX_TEXT_FONT_SIZE, Math.round(layer.fontSize * rawSy)),
    );
    sx = Number((sx / rawSy).toFixed(4));
  }
  layer.fontSize = Math.max(
    MIN_TEXT_FONT_SIZE,
    Math.min(MAX_TEXT_FONT_SIZE, Math.round(layer.fontSize || 40)),
  );
  layer.scaleX = sx;
  layer.scaleY = 1;

  const dims = measureTextLayerDimensions(layer);
  layer.width = Math.max(8, Number((dims.width * sx).toFixed(1)));
  layer.height = Math.max(8, Number(dims.height.toFixed(1)));
  if (!layer.customNamed) {
    layer.name = `文字: ${(layer.text || '空').replace(/\n/g, ' ').slice(0, 12)}`;
  }
}

export function syncTextLayerScaleFromBox(
  layer: TextLayer,
  options?: { preserveFontSize?: boolean; lockScaleX?: number },
) {
  if (options?.lockScaleX !== undefined) {
    const lockedSx = options.lockScaleX > 0 ? options.lockScaleX : 1;
    layer.fontSize = solveTextFontSizeFromHeight(layer, layer.height);
    layer.scaleX = Number(lockedSx.toFixed(4));
    layer.scaleY = 1;
    const dims = measureTextLayerDimensions(layer);
    layer.width = Math.max(8, Number((dims.width * layer.scaleX).toFixed(1)));
    layer.height = Math.max(8, Number(dims.height.toFixed(1)));
    return;
  }

  if (!options?.preserveFontSize) {
    const currentDims = measureTextLayerDimensions(layer);
    if (Math.abs(layer.height - currentDims.height) >= 1) {
      layer.fontSize = solveTextFontSizeFromHeight(layer, layer.height);
    }
  }

  const dims = measureTextLayerDimensions(layer);
  layer.scaleY = 1;
  layer.scaleX = Number((Math.max(4, layer.width) / Math.max(1, dims.width)).toFixed(4));
  layer.width = Math.max(4, Number(layer.width.toFixed(1)));
  layer.height = Math.max(8, Number(dims.height.toFixed(1)));
}

export function recordCustomFont(rawFont: string) {
  const cleaned = (rawFont || '')
    .replace(/^\s*font-family\s*:\s*/i, '')
    .replace(/;+\s*$/, '')
    .trim();
  if (!cleaned) return;
  const lower = cleaned.toLowerCase();
  if (FONT_PRESETS.some((p) => p.value.toLowerCase() === lower)) return;
  if (checkFontAvailableOnSystem(cleaned) === 'missing') return;

  const existingIdx = editorState.customFonts.findIndex((f) => f.toLowerCase() === lower);
  if (existingIdx !== -1) {
    editorState.customFonts.splice(existingIdx, 1);
  }
  editorState.customFonts.unshift(cleaned);
  if (editorState.customFonts.length > 8) {
    editorState.customFonts.pop();
  }
}

export function removeCustomFont(font: string) {
  const idx = editorState.customFonts.indexOf(font);
  if (idx !== -1) {
    editorState.customFonts.splice(idx, 1);
  }
}

export async function addImageFileToCanvas(file: Blob, name: string, worldPos?: Point): Promise<ImageLayer> {
  if (!editorState.hasProject) {
    await initProjectWithBackgroundImage(file, name);
    return editorState.layers[0] as ImageLayer;
  }

  const res = await registerBlobResource(file, name);
  const maxDim = Math.max(editorState.artboard.width, editorState.artboard.height) * 0.65;
  let w = res.width;
  let h = res.height;
  if (w > maxDim || h > maxDim) {
    const ratio = Math.min(maxDim / w, maxDim / h);
    w = Math.round(w * ratio);
    h = Math.round(h * ratio);
  }

  const layer: ImageLayer = {
    id: generateId('layer'),
    type: 'image',
    name: name.replace(/\.[^.]+$/, '') || '贴图',
    resourceId: res.id,
    naturalWidth: res.width,
    naturalHeight: res.height,
    isSvg: res.isSvg,
    x: worldPos?.x ?? editorState.artboard.width / 2,
    y: worldPos?.y ?? editorState.artboard.height / 2,
    width: w,
    height: h,
    rotation: 0,
    flipX: false,
    flipY: false,
    opacity: 1,
    visible: true,
    locked: false,
  };
  editorState.layers.push(layer);
  editorState.selectedLayerIds = [layer.id];
  editorState.activeTool = 'select';
  pushHistory();
  return layer;
}

export function placeAssetOnCanvas(item: AssetItem, worldPos?: Point): EditorLayer | null {
  if (!editorState.hasProject) {
    initBlankProject(1280, 800, 'solid', '#ffffff');
  }

  const pos = worldPos ?? {
    x: editorState.artboard.width / 2,
    y: editorState.artboard.height / 2,
  };

  if ((item.kind === 'bitmap' || item.kind === 'svg') && item.resourceId) {
    const res = getResource(item.resourceId);
    if (!res) {
      showToast('找不到该素材资源', 'error');
      return null;
    }
    const maxDim = Math.max(editorState.artboard.width, editorState.artboard.height) * 0.55;
    let w = res.width;
    let h = res.height;
    if (w > maxDim || h > maxDim) {
      const ratio = Math.min(maxDim / w, maxDim / h);
      w = Math.round(w * ratio);
      h = Math.round(h * ratio);
    }

    const layer: ImageLayer = {
      id: generateId('layer'),
      type: 'image',
      name: item.name,
      resourceId: res.id,
      naturalWidth: res.width,
      naturalHeight: res.height,
      isSvg: res.isSvg,
      x: pos.x,
      y: pos.y,
      width: w,
      height: h,
      rotation: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      visible: true,
      locked: false,
    };
    editorState.layers.push(layer);
    editorState.selectedLayerIds = [layer.id];
    editorState.activeTool = 'select';
    pushHistory();
    return layer;
  }

  if (item.templateLayer) {
    const cloned = JSON.parse(JSON.stringify(item.templateLayer)) as EditorLayer;
    cloned.id = generateId('layer');
    cloned.x = pos.x;
    cloned.y = pos.y;
    cloned.locked = false;
    cloned.visible = true;
    if (cloned.type === 'text') {
      updateTextLayerMetrics(cloned);
    }
    editorState.layers.push(cloned);
    editorState.selectedLayerIds = [cloned.id];
    editorState.activeTool = 'select';
    pushHistory();
    return cloned;
  }

  return null;
}

export async function addFilesToLibrary(files: File[] | FileList, targetLibId?: string): Promise<number> {
  const lib =
    editorState.libraries.find((l) => l.id === (targetLibId ?? editorState.activeLibraryId)) ??
    activeLibrary.value;

  let added = 0;
  for (const file of Array.from(files)) {
    const lower = file.name.toLowerCase();
    const isImage =
      file.type.startsWith('image/') ||
      /\.(png|jpe?g|webp|gif|svg|bmp|avif)$/i.test(lower);
    if (!isImage) continue;

    try {
      const res = await registerBlobResource(file, file.name);
      const item: AssetItem = {
        id: generateId('asset'),
        name: file.name.replace(/\.[^.]+$/, '') || '素材',
        kind: res.isSvg ? 'svg' : 'bitmap',
        thumbnailUrl: res.objectUrl,
        width: res.width,
        height: res.height,
        resourceId: res.id,
      };
      lib.items.unshift(item);
      added++;
    } catch {
      // skip broken image file
    }
  }
  return added;
}

export function saveLayerToActiveLibrary(
  layer: EditorLayer,
  targetLibId?: string,
  silent = false,
): AssetItem | null {
  const lib =
    (targetLibId ? editorState.libraries.find((l) => l.id === targetLibId) : undefined) ??
    activeLibrary.value;

  if (layer.type === 'image') {
    const res = getResource(layer.resourceId);
    if (!res) return null;
    const item: AssetItem = {
      id: generateId('asset'),
      name: layer.name.replace(/^背景:\s*/, '') || '图片素材',
      kind: res.isSvg ? 'svg' : 'bitmap',
      thumbnailUrl: res.objectUrl,
      width: res.width,
      height: res.height,
      resourceId: res.id,
    };
    lib.items.unshift(item);
    if (!silent) showToast(`已收藏到「${lib.name}」`, 'success');
    return item;
  }

  if (layer.type === 'mosaic') {
    if (!silent) showToast('动态打码遮罩不支持存入素材库', 'info');
    return null;
  }

  const thumb = renderLayerThumbnailDataUrl(layer, 144);
  const copy = JSON.parse(JSON.stringify(layer)) as Record<string, unknown>;
  delete copy.id;
  delete copy.x;
  delete copy.y;

  const kind = layer.type === 'text' ? 'text' : 'vector';

  const item: AssetItem = {
    id: generateId('asset'),
    name: layer.name,
    kind,
    thumbnailUrl: thumb,
    width: Math.round(layer.width),
    height: Math.round(layer.height),
    templateLayer: copy as unknown as Omit<EditorLayer, 'id' | 'x' | 'y'>,
  };

  lib.items.unshift(item);
  if (!silent) showToast(`矢量素材已收藏到「${lib.name}」`, 'success');
  return item;
}

export function saveLayersToLibrary(layers: EditorLayer[], targetLibId?: string): number {
  const lib =
    (targetLibId ? editorState.libraries.find((l) => l.id === targetLibId) : undefined) ??
    activeLibrary.value;
  let saved = 0;
  for (const layer of layers) {
    if (saveLayerToActiveLibrary(layer, lib.id, true)) {
      saved++;
    }
  }
  if (saved === 1) {
    showToast(`已收藏「${layers[0].name}」到「${lib.name}」`, 'success');
  } else if (saved > 1) {
    showToast(`已收藏 ${saved} 个元素到「${lib.name}」`, 'success');
  } else if (layers.length > 0) {
    showToast('动态打码遮罩不支持存入素材库', 'info');
  }
  return saved;
}

export function createLibrary(name?: string): AssetLibrary {
  const lib: AssetLibrary = {
    id: generateId('lib'),
    name: name?.trim() || `素材库 ${editorState.libraries.length + 1}`,
    items: [],
  };
  editorState.libraries.push(lib);
  editorState.activeLibraryId = lib.id;
  return lib;
}

export function deleteLibrary(libId: string) {
  if (editorState.libraries.length <= 1) {
    editorState.libraries[0].items = [];
    showToast('已清空当前素材库', 'info');
    return;
  }
  const idx = editorState.libraries.findIndex((l) => l.id === libId);
  if (idx !== -1) {
    editorState.libraries.splice(idx, 1);
    if (editorState.activeLibraryId === libId) {
      editorState.activeLibraryId = editorState.libraries[Math.max(0, idx - 1)].id;
    }
  }
}

export function deleteSelectedLayers() {
  if (editorState.selectedLayerIds.length === 0) return;
  const toDelete = new Set(editorState.selectedLayerIds);
  const before = editorState.layers.length;
  editorState.layers = editorState.layers.filter((l) => !toDelete.has(l.id) || l.locked);
  if (editorState.layers.length !== before) {
    editorState.selectedLayerIds = [];
    editorState.editingTextLayerId = null;
    pushHistory();
  }
}

export function generatePrivacySeed(): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return (buf[0] >>> 0) || 1;
  }
  return (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
}

export function duplicateSelectedLayers() {
  const targets = selectedLayers.value;
  if (targets.length === 0) return;
  const newIds: string[] = [];
  for (const l of targets) {
    const copy = JSON.parse(JSON.stringify(l)) as EditorLayer;
    copy.id = generateId('layer');
    copy.name = `${l.name} 副本`;
    copy.x += 24;
    copy.y += 24;
    copy.locked = false;
    copy.isBackground = false;
    if (copy.type === 'mosaic') {
      copy.privacySeed = generatePrivacySeed();
    }
    editorState.layers.push(copy);
    newIds.push(copy.id);
  }
  editorState.selectedLayerIds = newIds;
  pushHistory();
}

export function copySelectedToInternalClipboard() {
  if (selectedLayers.value.length === 0) return;
  editorState.clipboardLayers = JSON.parse(JSON.stringify(selectedLayers.value));
  showToast(`已复制 ${editorState.clipboardLayers.length} 个图层`, 'info', 1500);
}

export function pasteFromInternalClipboard(): boolean {
  if (editorState.clipboardLayers.length === 0) return false;
  const newIds: string[] = [];
  for (const l of editorState.clipboardLayers) {
    const copy = JSON.parse(JSON.stringify(l)) as EditorLayer;
    copy.id = generateId('layer');
    copy.x += 28;
    copy.y += 28;
    copy.locked = false;
    copy.isBackground = false;
    if (copy.type === 'mosaic') {
      copy.privacySeed = generatePrivacySeed();
    }
    editorState.layers.push(copy);
    newIds.push(copy.id);
  }
  editorState.selectedLayerIds = newIds;
  pushHistory();
  return true;
}

export function renameLayer(layerId: string, rawName: string): boolean {
  const layer = editorState.layers.find((l) => l.id === layerId);
  if (!layer) return false;
  const nextName = rawName.trim();
  if (!nextName || nextName === layer.name) return false;
  layer.name = nextName;
  layer.customNamed = true;
  pushHistory();
  return true;
}

/**
 * Moves a layer to a target slot in the visual top-to-bottom stack (0 = above topmost layer, N = below bottommost layer).
 */
export function moveLayerToVisualSlot(layerId: string, insertVisualSlot: number): boolean {
  const visualList = [...editorState.layers].reverse();
  const fromIdx = visualList.findIndex((l) => l.id === layerId);
  if (fromIdx === -1) return false;

  const clampedSlot = Math.max(0, Math.min(visualList.length, insertVisualSlot));
  if (clampedSlot === fromIdx || clampedSlot === fromIdx + 1) {
    return false;
  }

  const [moved] = visualList.splice(fromIdx, 1);
  const destIdx = clampedSlot > fromIdx ? clampedSlot - 1 : clampedSlot;
  visualList.splice(destIdx, 0, moved);
  editorState.layers = visualList.reverse();
  pushHistory();
  return true;
}

export function reorderLayer(layerId: string, action: 'up' | 'down' | 'top' | 'bottom') {
  const idx = editorState.layers.findIndex((l) => l.id === layerId);
  if (idx === -1) return;
  const [item] = editorState.layers.splice(idx, 1);
  if (action === 'up') {
    editorState.layers.splice(Math.min(editorState.layers.length, idx + 1), 0, item);
  } else if (action === 'down') {
    editorState.layers.splice(Math.max(0, idx - 1), 0, item);
  } else if (action === 'top') {
    editorState.layers.push(item);
  } else if (action === 'bottom') {
    editorState.layers.unshift(item);
  }
  pushHistory();
}

watch(
  () => editorState.selectedLayerIds.join(','),
  () => {
    editorState.activeHandle = null;
  },
);

export function updateLineEndpointsFromWorld(
  layer: LineShapeLayer,
  p1World: Point,
  p2World: Point,
) {
  const cx = (p1World.x + p2World.x) / 2;
  const cy = (p1World.y + p2World.y) / 2;
  layer.x = Number(cx.toFixed(2));
  layer.y = Number(cy.toFixed(2));
  layer.rotation = 0;
  layer.flipX = false;
  layer.flipY = false;
  layer.p1 = {
    x: Number((p1World.x - cx).toFixed(2)),
    y: Number((p1World.y - cy).toFixed(2)),
  };
  layer.p2 = {
    x: Number((p2World.x - cx).toFixed(2)),
    y: Number((p2World.y - cy).toFixed(2)),
  };
  layer.width = Math.max(4, Number(Math.abs(p2World.x - p1World.x).toFixed(2)));
  layer.height = Math.max(4, Number(Math.abs(p2World.y - p1World.y).toFixed(2)));
}

export function getControlHandleLabel(handle: ControlHandleKind | null): string {
  switch (handle) {
    case 'p1':
      return '起点 P1';
    case 'p2':
      return '终点 P2';
    case 'nw':
      return '左上角点';
    case 'n':
      return '上边界点';
    case 'ne':
      return '右上角点';
    case 'e':
      return '右边界点';
    case 'se':
      return '右下角点';
    case 's':
      return '下边界点';
    case 'sw':
      return '左下角点';
    case 'w':
      return '左边界点';
    default:
      return '整体位置';
  }
}

export function cycleActiveHandle(reverse = false): boolean {
  const sel = primarySelectedLayer.value;
  if (!sel || sel.locked || !sel.visible) return false;

  const sequence: Array<ControlHandleKind | null> =
    sel.type === 'line' || sel.type === 'arrow'
      ? [null, 'p1', 'p2']
      : [null, 'nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

  const curIdx = sequence.indexOf(editorState.activeHandle);
  const baseIdx = curIdx === -1 ? 0 : curIdx;
  const nextIdx = reverse
    ? (baseIdx - 1 + sequence.length) % sequence.length
    : (baseIdx + 1) % sequence.length;

  editorState.activeHandle = sequence[nextIdx];
  return true;
}

const BOX_HANDLE_SIGNS: Record<
  Exclude<ControlHandleKind, 'p1' | 'p2'>,
  { sx: -1 | 0 | 1; sy: -1 | 0 | 1 }
> = {
  nw: { sx: -1, sy: -1 },
  n: { sx: 0, sy: -1 },
  ne: { sx: 1, sy: -1 },
  e: { sx: 1, sy: 0 },
  se: { sx: 1, sy: 1 },
  s: { sx: 0, sy: 1 },
  sw: { sx: -1, sy: 1 },
  w: { sx: -1, sy: 0 },
};

export function nudgeActiveSelectionOrHandle(dx: number, dy: number): boolean {
  const sel = primarySelectedLayer.value;
  const handle = editorState.activeHandle;

  if (sel && !sel.locked && sel.visible && handle !== null) {
    if ((sel.type === 'line' || sel.type === 'arrow') && (handle === 'p1' || handle === 'p2')) {
      const p1W = layerLocalToWorld(sel.p1, sel);
      const p2W = layerLocalToWorld(sel.p2, sel);
      if (handle === 'p1') {
        p1W.x += dx;
        p1W.y += dy;
      } else {
        p2W.x += dx;
        p2W.y += dy;
      }
      updateLineEndpointsFromWorld(sel, p1W, p2W);
      scheduleDebouncedHistory();
      return true;
    }

    if (sel.type !== 'line' && sel.type !== 'arrow' && handle !== 'p1' && handle !== 'p2') {
      const { sx, sy } = BOX_HANDLE_SIGNS[handle];
      const anchorLocal = {
        x: -sx * (sel.width / 2),
        y: -sy * (sel.height / 2),
      };
      const anchorWorld = layerRotatedFrameToWorld(anchorLocal, sel);
      const localDelta = rotatePoint({ x: dx, y: dy }, -sel.rotation);

      const newW = sx !== 0 ? Math.max(4, sel.width + sx * localDelta.x) : sel.width;
      const newH = sy !== 0 ? Math.max(4, sel.height + sy * localDelta.y) : sel.height;

      sel.width = Number(newW.toFixed(1));
      sel.height = Number(newH.toFixed(1));
      if (sel.type === 'text') {
        syncTextLayerScaleFromBox(sel, { preserveFontSize: sy === 0 });
      }

      const centerOffsetRotated = rotatePoint(
        {
          x: sx !== 0 ? (sx * sel.width) / 2 : 0,
          y: sy !== 0 ? (sy * sel.height) / 2 : 0,
        },
        sel.rotation,
      );
      sel.x = Number((anchorWorld.x + centerOffsetRotated.x).toFixed(2));
      sel.y = Number((anchorWorld.y + centerOffsetRotated.y).toFixed(2));
      scheduleDebouncedHistory();
      return true;
    }
  }

  const movable = selectedLayers.value.filter((l) => !l.locked && l.visible);
  if (movable.length === 0) return false;

  for (const l of movable) {
    l.x = Number((l.x + dx).toFixed(2));
    l.y = Number((l.y + dy).toFixed(2));
  }
  scheduleDebouncedHistory();
  return true;
}
