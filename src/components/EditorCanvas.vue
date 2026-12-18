<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue';
import {
  BookmarkPlus,
  Check,
  CopyPlus,
  Eraser,
  Layers,
  Loader2,
  Magnet,
  RotateCcw,
  Scissors,
  Sparkles,
  Wand2,
  X,
} from '@lucide/vue';
import type {
  BoxShapeLayer,
  ControlHandleKind,
  EditorLayer,
  FreehandLayer,
  ImageLayer,
  LineShapeLayer,
  MosaicLayer,
  Point,
  SamPromptPoint,
  TextLayer,
} from '@/types/editor';
import {
  activeLibrary,
  addFilesToLibrary,
  addImageFileToCanvas,
  addTextLayer,
  canvasDragCollectState,
  editorState,
  fitViewportToArtboard,
  generatePrivacySeed,
  getControlHandleLabel,
  initBlankProject,
  initProjectWithBackgroundImage,
  LEFT_SIDEBAR_WIDTH,
  placeAssetOnCanvas,
  primarySelectedLayer,
  pushHistory,
  resetCanvasDragCollectState,
  resizeArtboard,
  resolvedTheme,
  RIGHT_SIDEBAR_WIDTH,
  saveLayersToLibrary,
  showToast,
  syncTextLayerScaleFromBox,
  updateTextLayerMetrics,
} from '@/store/editor';
import {
  generateId,
  getResource,
  registerCanvasResource,
} from '@/store/resources';
import {
  hitTestLayer,
  renderArtboardComposite,
} from '@/renderer/sceneRenderer';
import {
  DEG_TO_RAD,
  formatCssFontFamily,
  getLayerWorldAABB,
  layerLocalToWorld,
  layerRotatedFrameToWorld,
  RAD_TO_DEG,
  rotatePoint,
  worldToLayerLocal,
  worldToLayerRotatedFrame,
} from '@/utils/geometry';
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
  punchHoleWithMaskCanvas,
  renderMaskOverlayToCanvas,
} from '@/utils/segmentation';
import {
  decodeSamMask,
  encodeImageForSam,
  samStatus,
} from '@/utils/samClient';
import {
  importAssetLibraryZip,
  importProjectArchiveZip,
} from '@/utils/archive';
import BrandLogo from '@/components/BrandLogo.vue';
import {
  collectSnapTargets,
  computeMoveSnap,
  computePointSnap,
  computeUprightResizeSnap,
  type SnapGuideLine,
} from '@/utils/snapping';

type HandleKind = ControlHandleKind | 'rotate';

type ArtboardEdge = 'left' | 'right' | 'top' | 'bottom';

const containerRef = ref<HTMLDivElement | null>(null);
const displayCanvasRef = ref<HTMLCanvasElement | null>(null);
const textInputRef = ref<HTMLTextAreaElement | null>(null);
const welcomeFileInputRef = ref<HTMLInputElement | null>(null);

const offscreenComposite = document.createElement('canvas');
const maskOverlayCanvas = document.createElement('canvas');

const spacePressed = ref(false);
const isDragOver = ref(false);

// Active interaction state
let rafId: number | null = null;
let needsCompositeRebuild = true;

type DragSession =
  | { kind: 'pan'; startClientX: number; startClientY: number; origPanX: number; origPanY: number }
  | {
      kind: 'move';
      startWorld: Point;
      initialPositions: Array<{ id: string; x: number; y: number }>;
      initialAABB: { minX: number; maxX: number; minY: number; maxY: number };
      moved: boolean;
    }
  | {
      kind: 'resize';
      handle: Exclude<HandleKind, 'rotate' | 'p1' | 'p2'>;
      layerId: string;
      anchorWorld: Point;
      origWidth: number;
      origHeight: number;
      origFontSize?: number;
      origScaleX?: number;
      rotation: number;
      signX: -1 | 0 | 1;
      signY: -1 | 0 | 1;
    }
  | {
      kind: 'rotate';
      layerId: string;
      centerX: number;
      centerY: number;
      startMouseAngle: number;
      origRotation: number;
    }
  | {
      kind: 'line-endpoint';
      layerId: string;
      which: 'p1' | 'p2';
      fixedWorld: Point;
    }
  | {
      kind: 'artboard-edge';
      edge: ArtboardEdge;
      startClientX: number;
      startClientY: number;
      origW: number;
      origH: number;
      origPanX: number;
      origPanY: number;
      origLayerPositions: Array<{ id: string; x: number; y: number }>;
    }
  | {
      kind: 'marquee';
      startWorld: Point;
      currentWorld: Point;
    }
  | {
      kind: 'draw-shape';
      layerId: string;
      startWorld: Point;
    }
  | {
      kind: 'draw-freehand';
      layerId: string;
      rawWorldPoints: Point[];
    }
  | {
      kind: 'draw-mosaic-brush';
      layerId: string;
      rawWorldPoints: Point[];
    }
  | {
      kind: 'cutout-drag';
      tool: 'cutout-rect' | 'cutout-lasso' | 'cutout-sam-box';
      combineMode: MaskCombineMode;
      pointsImg: Point[];
    };

let activeSession: DragSession | null = null;
const marqueeBox = ref<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
const activeSnapGuides = ref<SnapGuideLine[]>([]);
const cursorHint = ref<string>('default');
const brushPreviewWorld = ref<Point | null>(null);

// Cutout state on main canvas
const isCutoutTool = computed(() => editorState.activeTool.startsWith('cutout-'));
const cutoutTargetMode = ref<'layer' | 'composite'>('layer');
const cutoutMask = ref<Uint8Array | null>(null);
const cutoutMaskVersion = ref(0);
const cutoutPreviewPointsImg = ref<Point[]>([]);
const polygonVerticesImg = ref<Point[]>([]);
const activePolygonVertexIdx = ref<number>(-1);
const polygonHoverImg = ref<Point | null>(null);
const samPoints = ref<SamPromptPoint[]>([]);
const samBox = ref<[number, number, number, number] | null>(null);

let cachedTargetKey = '';
let cachedTargetImageData: ImageData | null = null;

// Determine target image layer when cutoutTargetMode === 'layer'
const targetCutoutImageLayer = computed<ImageLayer | null>(() => {
  if (cutoutTargetMode.value === 'composite') return null;
  const sel = primarySelectedLayer.value;
  if (sel && sel.type === 'image') return sel;
  // Fallback to background image layer or topmost visible image layer
  const bg = editorState.layers.find((l) => l.type === 'image' && l.isBackground && l.visible) as
    | ImageLayer
    | undefined;
  if (bg) return bg;
  for (let i = editorState.layers.length - 1; i >= 0; i--) {
    const l = editorState.layers[i];
    if (l.type === 'image' && l.visible) return l;
  }
  return null;
});

const hasActiveCutoutSelection = computed(() => {
  void cutoutMaskVersion.value;
  return maskHasSelection(cutoutMask.value);
});

const blankDialog = reactive({
  width: 1280,
  height: 720,
  bgType: 'solid' as 'solid' | 'transparent',
  bgColor: '#ffffff',
});

function getTargetSourceInfo(): {
  key: string;
  width: number;
  height: number;
  getImageData: () => ImageData;
} | null {
  if (!editorState.hasProject) return null;

  if (cutoutTargetMode.value === 'layer' && targetCutoutImageLayer.value) {
    const layer = targetCutoutImageLayer.value;
    const res = getResource(layer.resourceId);
    if (!res) return null;
    const key = `layer:${layer.id}:${res.id}`;
    return {
      key,
      width: res.width,
      height: res.height,
      getImageData: () => {
        if (cachedTargetKey === key && cachedTargetImageData) {
          return cachedTargetImageData;
        }
        cachedTargetImageData = getImageElementImageData(res.image, res.width, res.height);
        cachedTargetKey = key;
        return cachedTargetImageData;
      },
    };
  }

  const key = `composite:${editorState.historyIndex}:${editorState.artboard.width}x${editorState.artboard.height}`;
  return {
    key,
    width: editorState.artboard.width,
    height: editorState.artboard.height,
    getImageData: () => {
      if (cachedTargetKey === key && cachedTargetImageData) {
        return cachedTargetImageData;
      }
      renderArtboardComposite(offscreenComposite, editorState.artboard, editorState.layers);
      const ctx = offscreenComposite.getContext('2d')!;
      cachedTargetImageData = ctx.getImageData(
        0,
        0,
        offscreenComposite.width,
        offscreenComposite.height,
      );
      cachedTargetKey = key;
      return cachedTargetImageData;
    },
  };
}

function worldToCutoutImageCoords(world: Point): Point | null {
  if (cutoutTargetMode.value === 'layer' && targetCutoutImageLayer.value) {
    const layer = targetCutoutImageLayer.value;
    const res = getResource(layer.resourceId);
    if (!res) return null;
    const local = worldToLayerLocal(world, layer);
    const px = ((local.x + layer.width / 2) / Math.max(1, layer.width)) * res.width;
    const py = ((local.y + layer.height / 2) / Math.max(1, layer.height)) * res.height;
    return { x: px, y: py };
  }
  return { x: world.x, y: world.y };
}

function cutoutImageCoordsToWorld(imgPt: Point): Point {
  if (cutoutTargetMode.value === 'layer' && targetCutoutImageLayer.value) {
    const layer = targetCutoutImageLayer.value;
    const res = getResource(layer.resourceId);
    if (res) {
      const lx = (imgPt.x / Math.max(1, res.width)) * layer.width - layer.width / 2;
      const ly = (imgPt.y / Math.max(1, res.height)) * layer.height - layer.height / 2;
      return layerLocalToWorld({ x: lx, y: ly }, layer);
    }
  }
  return { x: imgPt.x, y: imgPt.y };
}

function clearCutoutState() {
  cutoutMask.value = null;
  cutoutMaskVersion.value++;
  cutoutPreviewPointsImg.value = [];
  polygonVerticesImg.value = [];
  activePolygonVertexIdx.value = -1;
  polygonHoverImg.value = null;
  samPoints.value = [];
  samBox.value = null;
  scheduleRender();
}

function updateCutoutMaskOverlay(mask: Uint8Array | null) {
  cutoutMask.value = mask;
  cutoutMaskVersion.value++;
  const info = getTargetSourceInfo();
  if (mask && info && maskHasSelection(mask)) {
    renderMaskOverlayToCanvas(maskOverlayCanvas, mask, info.width, info.height);
  }
  scheduleRender();
}

// Automatically encode target image when user activates SlimSAM tool
async function triggerSamEncodeIfNeeded() {
  if (editorState.activeTool !== 'cutout-sam' || !editorState.hasProject) return;
  const info = getTargetSourceInfo();
  if (!info) return;
  try {
    const imgData = info.getImageData();
    await encodeImageForSam(info.key, imgData, editorState.samModelSource);
  } catch (err) {
    showToast(
      `SlimSAM 模型加载失败: ${err instanceof Error ? err.message : String(err)}`,
      'error',
      4000,
    );
  }
}

async function runSamDecode() {
  const info = getTargetSourceInfo();
  if (!info) return;
  if (samPoints.value.length === 0 && !samBox.value) {
    updateCutoutMaskOverlay(null);
    return;
  }
  try {
    await encodeImageForSam(info.key, info.getImageData(), editorState.samModelSource);
    const { mask } = await decodeSamMask(info.key, samPoints.value, samBox.value);
    const feathered =
      editorState.toolDefaults.wandFeather > 0
        ? featherAlphaMask(mask, info.width, info.height, editorState.toolDefaults.wandFeather)
        : mask;
    updateCutoutMaskOverlay(feathered);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'AI 抠图计算失败', 'error');
  }
}

watch(
  () => [
    editorState.activeTool,
    cutoutTargetMode.value,
    targetCutoutImageLayer.value?.id,
    targetCutoutImageLayer.value?.resourceId,
    editorState.samModelSource,
  ],
  ([newTool, , , ,], [oldTool, oldMode, oldLayerId]) => {
    if (
      cutoutTargetMode.value !== oldMode ||
      targetCutoutImageLayer.value?.id !== oldLayerId ||
      (!String(newTool).startsWith('cutout-') && String(oldTool).startsWith('cutout-'))
    ) {
      clearCutoutState();
    }
    if (newTool === 'cutout-sam') {
      void triggerSamEncodeIfNeeded();
    }
    scheduleRender();
  },
);

async function executeCutoutExtract(
  action: 'copy-lib' | 'cut-lib' | 'extract-layer',
  targetLibId?: string,
) {
  const mask = cutoutMask.value;
  const info = getTargetSourceInfo();
  if (!mask || !info || !maskHasSelection(mask)) {
    showToast('请先选择需要抠取的区域', 'info');
    return;
  }

  const srcData = info.getImageData();
  const extracted = extractMaskedCutoutCanvas(srcData, mask);
  if (!extracted) {
    showToast('选区内没有有效像素', 'info');
    return;
  }

  const lib =
    (targetLibId ? editorState.libraries.find((l) => l.id === targetLibId) : undefined) ??
    activeLibrary.value;
  const cutoutName = `抠图_${lib.items.length + 1}`;
  const cutoutRes = await registerCanvasResource(extracted.canvas, `${cutoutName}.png`);

  // Add to target Asset Library
  lib.items.unshift({
    id: generateId('asset'),
    name: cutoutName,
    kind: 'bitmap',
    thumbnailUrl: cutoutRes.objectUrl,
    width: cutoutRes.width,
    height: cutoutRes.height,
    resourceId: cutoutRes.id,
  });

  const srcLayer = cutoutTargetMode.value === 'layer' ? targetCutoutImageLayer.value : null;

  // Punch transparent hole in source layer if cutting!
  if ((action === 'cut-lib' || action === 'extract-layer') && srcLayer && !srcLayer.locked) {
    const punchedCanvas = punchHoleWithMaskCanvas(srcData, mask);
    const punchedRes = await registerCanvasResource(punchedCanvas, `${srcLayer.name}_cut.png`);
    srcLayer.resourceId = punchedRes.id;
    srcLayer.isSvg = false;
    cachedTargetKey = '';
    cachedTargetImageData = null;
  }

  // Optionally spawn as independent selected layer at exact aligned canvas position!
  if (action === 'extract-layer') {
    let worldCenter: Point;
    let displayW: number;
    let displayH: number;
    let rot = 0;
    let flipX = false;
    let flipY = false;

    if (srcLayer) {
      const srcResW = srcData.width;
      const srcResH = srcData.height;
      const cropCenterImg = {
        x: extracted.cropX + extracted.cropW / 2,
        y: extracted.cropY + extracted.cropH / 2,
      };
      worldCenter = cutoutImageCoordsToWorld(cropCenterImg);
      displayW = (extracted.cropW / srcResW) * srcLayer.width;
      displayH = (extracted.cropH / srcResH) * srcLayer.height;
      rot = srcLayer.rotation;
      flipX = srcLayer.flipX;
      flipY = srcLayer.flipY;
    } else {
      worldCenter = {
        x: extracted.cropX + extracted.cropW / 2,
        y: extracted.cropY + extracted.cropH / 2,
      };
      displayW = extracted.cropW;
      displayH = extracted.cropH;
    }

    const newLayer: ImageLayer = {
      id: generateId('layer'),
      type: 'image',
      name: cutoutName,
      resourceId: cutoutRes.id,
      naturalWidth: cutoutRes.width,
      naturalHeight: cutoutRes.height,
      x: worldCenter.x,
      y: worldCenter.y,
      width: displayW,
      height: displayH,
      rotation: rot,
      flipX,
      flipY,
      opacity: 1,
      visible: true,
      locked: false,
    };
    editorState.layers.push(newLayer);
    editorState.selectedLayerIds = [newLayer.id];
    editorState.activeTool = 'select';
    pushHistory();
    showToast(`已拎出为独立图层并存入「${lib.name}」`, 'success');
  } else if (action === 'cut-lib') {
    pushHistory();
    showToast(`已剪切入库「${lib.name}」（原图层对应区域已挖空）`, 'success');
  } else {
    showToast(`已复制入素材库「${lib.name}」`, 'success');
  }

  clearCutoutState();
}

// Watch scene content changes (requires rebuilding offscreen artboard composite)
watch(
  () => [editorState.hasProject, editorState.artboard, editorState.layers],
  () => {
    needsCompositeRebuild = true;
    scheduleRender();
  },
  { deep: true },
);

let suppressViewportWatchRender = false;

// Watch viewport / selection / theme changes (shallow, fast display-canvas repaint only!)
watch(
  () => [
    editorState.selectedLayerIds.length,
    editorState.selectedLayerIds[0],
    editorState.activeHandle,
    editorState.editingTextLayerId,
    editorState.viewport.zoom,
    editorState.viewport.panX,
    editorState.viewport.panY,
    resolvedTheme.value,
  ],
  () => {
    if (suppressViewportWatchRender) return;
    scheduleRender();
  },
);

function scheduleRender() {
  if (rafId !== null) return;
  rafId = requestAnimationFrame(() => {
    rafId = null;
    renderDisplayCanvas();
  });
}

function clientToWorld(clientX: number, clientY: number): Point {
  const rect = displayCanvasRef.value?.getBoundingClientRect();
  if (!rect) return { x: 0, y: 0 };
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  return {
    x: (sx - editorState.viewport.panX) / editorState.viewport.zoom,
    y: (sy - editorState.viewport.panY) / editorState.viewport.zoom,
  };
}

function worldToScreen(world: Point): Point {
  return {
    x: world.x * editorState.viewport.zoom + editorState.viewport.panX,
    y: world.y * editorState.viewport.zoom + editorState.viewport.panY,
  };
}

function getHandlePositionsWorld(layer: EditorLayer): Array<{ kind: HandleKind; pos: Point }> {
  if (layer.type === 'line' || layer.type === 'arrow') {
    return [
      { kind: 'p1', pos: layerLocalToWorld(layer.p1, layer) },
      { kind: 'p2', pos: layerLocalToWorld(layer.p2, layer) },
    ];
  }

  const hw = layer.width / 2;
  const hh = layer.height / 2;
  const rotOffset = 26 / editorState.viewport.zoom;
  return [
    { kind: 'nw', pos: layerRotatedFrameToWorld({ x: -hw, y: -hh }, layer) },
    { kind: 'n', pos: layerRotatedFrameToWorld({ x: 0, y: -hh }, layer) },
    { kind: 'ne', pos: layerRotatedFrameToWorld({ x: hw, y: -hh }, layer) },
    { kind: 'e', pos: layerRotatedFrameToWorld({ x: hw, y: 0 }, layer) },
    { kind: 'se', pos: layerRotatedFrameToWorld({ x: hw, y: hh }, layer) },
    { kind: 's', pos: layerRotatedFrameToWorld({ x: 0, y: hh }, layer) },
    { kind: 'sw', pos: layerRotatedFrameToWorld({ x: -hw, y: hh }, layer) },
    { kind: 'w', pos: layerRotatedFrameToWorld({ x: -hw, y: 0 }, layer) },
    { kind: 'rotate', pos: layerRotatedFrameToWorld({ x: 0, y: -hh - rotOffset }, layer) },
  ];
}

function hitTestSelectedHandles(worldPt: Point): HandleKind | null {
  const sel = primarySelectedLayer.value;
  if (!sel || sel.locked || !sel.visible) return null;
  const hitRadius = 9 / editorState.viewport.zoom;
  for (const h of getHandlePositionsWorld(sel)) {
    if (Math.hypot(worldPt.x - h.pos.x, worldPt.y - h.pos.y) <= hitRadius) {
      return h.kind;
    }
  }
  return null;
}

function hitTestArtboardEdgePills(worldPt: Point): ArtboardEdge | null {
  if (
    editorState.activeTool !== 'select' ||
    editorState.selectedLayerIds.length > 0 ||
    !editorState.hasProject
  ) {
    return null;
  }
  const z = editorState.viewport.zoom;
  const aw = editorState.artboard.width;
  const ah = editorState.artboard.height;
  const pillHalfLen = 22 / z;
  const pillHalfThick = 7 / z;

  if (
    Math.abs(worldPt.x - 0) <= pillHalfThick &&
    Math.abs(worldPt.y - ah / 2) <= pillHalfLen
  ) {
    return 'left';
  }
  if (
    Math.abs(worldPt.x - aw) <= pillHalfThick &&
    Math.abs(worldPt.y - ah / 2) <= pillHalfLen
  ) {
    return 'right';
  }
  if (
    Math.abs(worldPt.y - 0) <= pillHalfThick &&
    Math.abs(worldPt.x - aw / 2) <= pillHalfLen
  ) {
    return 'top';
  }
  if (
    Math.abs(worldPt.y - ah) <= pillHalfThick &&
    Math.abs(worldPt.x - aw / 2) <= pillHalfLen
  ) {
    return 'bottom';
  }
  return null;
}

let displayCtx: CanvasRenderingContext2D | null = null;
let cachedCheckerTheme: string | null = null;
let cachedCheckerPattern: CanvasPattern | null = null;

function getCheckerboardPattern(ctx: CanvasRenderingContext2D, isLight: boolean): CanvasPattern | null {
  const themeKey = isLight ? 'light' : 'dark';
  if (cachedCheckerPattern && cachedCheckerTheme === themeKey) {
    return cachedCheckerPattern;
  }
  const cell = 14;
  const tile = document.createElement('canvas');
  tile.width = cell * 2;
  tile.height = cell * 2;
  const tctx = tile.getContext('2d');
  if (!tctx) return null;
  tctx.fillStyle = isLight ? '#f7f7f7' : '#2c2c2c';
  tctx.fillRect(0, 0, cell * 2, cell * 2);
  tctx.fillStyle = isLight ? '#e3e3e3' : '#383838';
  tctx.fillRect(0, 0, cell, cell);
  tctx.fillRect(cell, cell, cell, cell);
  cachedCheckerPattern = ctx.createPattern(tile, 'repeat');
  cachedCheckerTheme = themeKey;
  return cachedCheckerPattern;
}

function drawFastArtboardShadow(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  isLight: boolean,
) {
  // Fast multi-ring soft drop shadow (zero shadowBlur Gaussian pass -> 100x faster when zoomed in!)
  const layers = isLight
    ? [
        { expand: 12, offsetY: 5, alpha: 0.03 },
        { expand: 7, offsetY: 3, alpha: 0.045 },
        { expand: 3, offsetY: 2, alpha: 0.06 },
        { expand: 1, offsetY: 1, alpha: 0.08 },
      ]
    : [
        { expand: 16, offsetY: 7, alpha: 0.1 },
        { expand: 9, offsetY: 4, alpha: 0.14 },
        { expand: 4, offsetY: 2, alpha: 0.18 },
        { expand: 1, offsetY: 1, alpha: 0.24 },
      ];
  ctx.save();
  for (const s of layers) {
    ctx.fillStyle = `rgba(0, 0, 0, ${s.alpha})`;
    ctx.fillRect(
      x - s.expand,
      y - s.expand + s.offsetY,
      w + s.expand * 2,
      h + s.expand * 2,
    );
  }
  ctx.restore();
}

function renderDisplayCanvas() {
  const canvas = displayCanvasRef.value;
  if (!canvas || !editorState.hasProject) return;

  const dpr = window.devicePixelRatio || 1;
  const cw = editorState.viewport.containerWidth;
  const ch = editorState.viewport.containerHeight;
  const targetW = Math.round(cw * dpr);
  const targetH = Math.round(ch * dpr);

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  if (!displayCtx) {
    displayCtx = canvas.getContext('2d', { alpha: false }) ?? canvas.getContext('2d');
  }
  const ctx = displayCtx;
  if (!ctx) return;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const isLight = resolvedTheme.value === 'light';
  const backdropHex = isLight ? '#e2e2e2' : '#161616';

  // Neutral studio canvas backdrop (opaque backing store -> no redundant clearRect needed)
  ctx.fillStyle = backdropHex;
  ctx.fillRect(0, 0, cw, ch);

  if (needsCompositeRebuild) {
    renderArtboardComposite(offscreenComposite, editorState.artboard, editorState.layers);
    needsCompositeRebuild = false;
  }

  const { zoom, panX, panY } = editorState.viewport;
  const aw = editorState.artboard.width;
  const ah = editorState.artboard.height;
  const screenX = panX;
  const screenY = panY;
  const screenW = aw * zoom;
  const screenH = ah * zoom;

  // Viewport-culled visible rect of the artboard (keeps 120fps even at 1200% zoom!)
  const visX1 = Math.max(0, screenX);
  const visY1 = Math.max(0, screenY);
  const visX2 = Math.min(cw, screenX + screenW);
  const visY2 = Math.min(ch, screenY + screenH);
  const hasVisibleArtboard = visX2 > visX1 && visY2 > visY1;

  // Lightweight artboard drop shadow (only when at least one edge is inside viewport)
  if (
    screenX + screenW + 24 > 0 &&
    screenX - 24 < cw &&
    screenY + screenH + 24 > 0 &&
    screenY - 24 < ch
  ) {
    drawFastArtboardShadow(
      ctx,
      Math.max(-32, screenX),
      Math.max(-32, screenY),
      Math.min(cw + 32, screenX + screenW) - Math.max(-32, screenX),
      Math.min(ch + 32, screenY + screenH) - Math.max(-32, screenY),
      isLight,
    );
  }

  // Transparency checkerboard behind artboard (1 single GPU pattern fill call!)
  if (hasVisibleArtboard && editorState.artboard.backgroundType === 'transparent') {
    const pattern = getCheckerboardPattern(ctx, isLight);
    if (pattern) {
      ctx.save();
      ctx.translate(screenX, screenY);
      ctx.fillStyle = pattern;
      ctx.fillRect(visX1 - screenX, visY1 - screenY, visX2 - visX1, visY2 - visY1);
      ctx.restore();
    }
  }

  // Blit only the visible slice of composited artboard
  if (hasVisibleArtboard) {
    const srcX1 = Math.max(0, (visX1 - screenX) / zoom);
    const srcY1 = Math.max(0, (visY1 - screenY) / zoom);
    const srcX2 = Math.min(aw, (visX2 - screenX) / zoom);
    const srcY2 = Math.min(ah, (visY2 - screenY) / zoom);
    const srcW = srcX2 - srcX1;
    const srcH = srcY2 - srcY1;
    if (srcW > 0 && srcH > 0) {
      const dstX = screenX + srcX1 * zoom;
      const dstY = screenY + srcY1 * zoom;
      const dstW = srcW * zoom;
      const dstH = srcH * zoom;
      ctx.save();
      ctx.imageSmoothingEnabled = zoom < 3;
      ctx.drawImage(offscreenComposite, srcX1, srcY1, srcW, srcH, dstX, dstY, dstW, dstH);
      ctx.restore();
    }
  }

  // Artboard crisp border + resolution caption
  ctx.strokeStyle = isLight ? 'rgba(0, 0, 0, 0.16)' : 'rgba(160, 160, 160, 0.32)';
  ctx.lineWidth = 1;
  ctx.strokeRect(screenX - 0.5, screenY - 0.5, screenW + 1, screenH + 1);

  ctx.fillStyle = isLight ? 'rgba(70, 70, 70, 0.78)' : 'rgba(160, 160, 160, 0.65)';
  ctx.font = '11px Inter, system-ui, sans-serif';
  ctx.fillText(`${aw} × ${ah} px`, screenX, Math.max(14, screenY - 8));

  // Draw Artboard edge drag pills when idle in select mode with no layer selected
  if (editorState.activeTool === 'select' && editorState.selectedLayerIds.length === 0) {
    ctx.save();
    ctx.fillStyle = 'rgba(76, 154, 255, 0.75)';
    const pills = [
      { x: screenX - 3, y: screenY + screenH / 2 - 18, w: 6, h: 36 },
      { x: screenX + screenW - 3, y: screenY + screenH / 2 - 18, w: 6, h: 36 },
      { x: screenX + screenW / 2 - 18, y: screenY - 3, w: 36, h: 6 },
      { x: screenX + screenW / 2 - 18, y: screenY + screenH - 3, w: 36, h: 6 },
    ];
    for (const p of pills) {
      ctx.beginPath();
      ctx.roundRect(p.x, p.y, p.w, p.h, 3);
      ctx.fill();
    }
    ctx.restore();
  }

  // Render Cutout Mask Overlay & Interactive Prompts in world space!
  if (isCutoutTool.value) {
    ctx.save();
    ctx.translate(panX, panY);
    ctx.scale(zoom, zoom);

    // Highlight target source boundary
    if (cutoutTargetMode.value === 'layer' && targetCutoutImageLayer.value) {
      const tl = targetCutoutImageLayer.value;
      ctx.save();
      ctx.translate(tl.x, tl.y);
      ctx.rotate(tl.rotation * DEG_TO_RAD);
      ctx.strokeStyle = '#4c9aff';
      ctx.lineWidth = 1.5 / zoom;
      ctx.setLineDash([6 / zoom, 4 / zoom]);
      ctx.strokeRect(-tl.width / 2, -tl.height / 2, tl.width, tl.height);
      ctx.restore();
    }

    // Draw computed mask overlay
    if (hasActiveCutoutSelection.value) {
      if (cutoutTargetMode.value === 'layer' && targetCutoutImageLayer.value) {
        const tl = targetCutoutImageLayer.value;
        ctx.save();
        ctx.translate(tl.x, tl.y);
        ctx.rotate(tl.rotation * DEG_TO_RAD);
        ctx.scale(tl.flipX ? -1 : 1, tl.flipY ? -1 : 1);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(
          maskOverlayCanvas,
          -tl.width / 2,
          -tl.height / 2,
          tl.width,
          tl.height,
        );
        ctx.restore();
      } else {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(maskOverlayCanvas, 0, 0, aw, ah);
      }
    }

    // Draw live lasso / rect rubberband preview
    if (cutoutPreviewPointsImg.value.length >= 2) {
      const ptsWorld = cutoutPreviewPointsImg.value.map(cutoutImageCoordsToWorld);
      ctx.beginPath();
      ctx.moveTo(ptsWorld[0].x, ptsWorld[0].y);
      for (let i = 1; i < ptsWorld.length; i++) {
        ctx.lineTo(ptsWorld[i].x, ptsWorld[i].y);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(76, 154, 255, 0.18)';
      ctx.fill();
      ctx.strokeStyle = '#4c9aff';
      ctx.lineWidth = 1.8 / zoom;
      ctx.setLineDash([5 / zoom, 4 / zoom]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Draw in-progress polygon vertices
    if (editorState.activeTool === 'cutout-polygon' && polygonVerticesImg.value.length > 0) {
      const ptsW = polygonVerticesImg.value.map(cutoutImageCoordsToWorld);
      ctx.beginPath();
      ctx.moveTo(ptsW[0].x, ptsW[0].y);
      for (let i = 1; i < ptsW.length; i++) {
        ctx.lineTo(ptsW[i].x, ptsW[i].y);
      }
      if (polygonHoverImg.value) {
        const hw = cutoutImageCoordsToWorld(polygonHoverImg.value);
        ctx.lineTo(hw.x, hw.y);
      }
      ctx.strokeStyle = '#4c9aff';
      ctx.lineWidth = 2 / zoom;
      ctx.stroke();

      for (let i = 0; i < ptsW.length; i++) {
        const isActiveVtx = i === activePolygonVertexIdx.value;
        if (isActiveVtx) {
          ctx.beginPath();
          ctx.arc(ptsW[i].x, ptsW[i].y, 9.5 / zoom, 0, Math.PI * 2);
          ctx.strokeStyle = '#4c9aff';
          ctx.lineWidth = 2 / zoom;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(ptsW[i].x, ptsW[i].y, (i === 0 ? 5.5 : 4.5) / zoom, 0, Math.PI * 2);
        ctx.fillStyle = isActiveVtx ? '#4c9aff' : i === 0 ? '#4c9aff' : '#ffffff';
        ctx.fill();
        ctx.strokeStyle = '#161616';
        ctx.lineWidth = 1.5 / zoom;
        ctx.stroke();
      }
    }

    // Draw SlimSAM prompt points & prompt box
    if (editorState.activeTool === 'cutout-sam') {
      if (samBox.value) {
        const p1 = cutoutImageCoordsToWorld({ x: samBox.value[0], y: samBox.value[1] });
        const p2 = cutoutImageCoordsToWorld({ x: samBox.value[2], y: samBox.value[1] });
        const p3 = cutoutImageCoordsToWorld({ x: samBox.value[2], y: samBox.value[3] });
        const p4 = cutoutImageCoordsToWorld({ x: samBox.value[0], y: samBox.value[3] });
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.lineTo(p3.x, p3.y);
        ctx.lineTo(p4.x, p4.y);
        ctx.closePath();
        ctx.strokeStyle = '#4c9aff';
        ctx.lineWidth = 2 / zoom;
        ctx.setLineDash([6 / zoom, 4 / zoom]);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      for (const pt of samPoints.value) {
        const wp = cutoutImageCoordsToWorld({ x: pt.x, y: pt.y });
        ctx.beginPath();
        ctx.arc(wp.x, wp.y, 6 / zoom, 0, Math.PI * 2);
        ctx.fillStyle = pt.label === 1 ? '#22c55e' : '#ef4444';
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2 / zoom;
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  // Selection outlines & transform handles (when not in cutout mode)
  if (!isCutoutTool.value) {
    for (const layer of editorState.layers) {
      if (!editorState.selectedLayerIds.includes(layer.id) || !layer.visible) continue;

      ctx.save();
      ctx.translate(panX, panY);
      ctx.scale(zoom, zoom);

      if (layer.type === 'line' || layer.type === 'arrow') {
        const w1 = layerLocalToWorld(layer.p1, layer);
        const w2 = layerLocalToWorld(layer.p2, layer);
        ctx.strokeStyle = 'rgba(76, 154, 255, 0.55)';
        ctx.lineWidth = 1.2 / zoom;
        ctx.beginPath();
        ctx.moveTo(w1.x, w1.y);
        ctx.lineTo(w2.x, w2.y);
        ctx.stroke();
      } else {
        ctx.save();
        ctx.translate(layer.x, layer.y);
        ctx.rotate(layer.rotation * DEG_TO_RAD);
        ctx.strokeStyle = layer.locked ? '#8a8a8a' : '#4c9aff';
        ctx.lineWidth = 1.5 / zoom;
        if (layer.type === 'mosaic') {
          ctx.setLineDash([5 / zoom, 4 / zoom]);
        }
        ctx.strokeRect(-layer.width / 2, -layer.height / 2, layer.width, layer.height);
        ctx.restore();
      }

      // Draw handles if single selected and unlocked
      if (editorState.selectedLayerIds.length === 1 && !layer.locked) {
        const handles = getHandlePositionsWorld(layer);
        const topMid = layerRotatedFrameToWorld({ x: 0, y: -layer.height / 2 }, layer);
        const rotHandle = handles.find((h) => h.kind === 'rotate');
        if (rotHandle) {
          ctx.beginPath();
          ctx.moveTo(topMid.x, topMid.y);
          ctx.lineTo(rotHandle.pos.x, rotHandle.pos.y);
          ctx.strokeStyle = '#4c9aff';
          ctx.lineWidth = 1.5 / zoom;
          ctx.stroke();
        }

        const r = 4.8 / zoom;
        for (const h of handles) {
          const isFocusedHandle = h.kind !== 'rotate' && editorState.activeHandle === h.kind;
          if (isFocusedHandle) {
            ctx.beginPath();
            ctx.arc(h.pos.x, h.pos.y, r * 2.15, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(76, 154, 255, 0.22)';
            ctx.fill();
            ctx.strokeStyle = '#4c9aff';
            ctx.lineWidth = 1.8 / zoom;
            ctx.stroke();
          }

          ctx.beginPath();
          if (h.kind === 'rotate' || h.kind === 'p1' || h.kind === 'p2') {
            ctx.arc(h.pos.x, h.pos.y, r * (isFocusedHandle ? 1.3 : 1.15), 0, Math.PI * 2);
          } else {
            const hr = isFocusedHandle ? r * 1.18 : r;
            ctx.rect(h.pos.x - hr, h.pos.y - hr, hr * 2, hr * 2);
          }
          ctx.fillStyle = isFocusedHandle
            ? '#4c9aff'
            : h.kind === 'rotate'
              ? '#4c9aff'
              : '#ffffff';
          ctx.fill();
          ctx.strokeStyle = isFocusedHandle ? '#ffffff' : '#2563eb';
          ctx.lineWidth = 1.7 / zoom;
          ctx.stroke();
        }
      }

      ctx.restore();
    }
  }

  // Smart Snap Alignment Guides
  if (activeSnapGuides.value.length > 0) {
    ctx.save();
    ctx.translate(panX, panY);
    ctx.scale(zoom, zoom);
    for (const g of activeSnapGuides.value) {
      ctx.beginPath();
      if (g.orientation === 'vertical') {
        ctx.moveTo(g.pos, g.from);
        ctx.lineTo(g.pos, g.to);
      } else {
        ctx.moveTo(g.from, g.pos);
        ctx.lineTo(g.to, g.pos);
      }
      ctx.strokeStyle = g.source === 'artboard' ? '#f43f5e' : '#f43f5e';
      ctx.lineWidth = 1.3 / zoom;
      ctx.setLineDash(g.source === 'artboard' ? [] : [4 / zoom, 3 / zoom]);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();
  }

  // Mosaic brush cursor preview circle
  if (editorState.activeTool === 'mosaic-brush' && brushPreviewWorld.value) {
    const sp = worldToScreen(brushPreviewWorld.value);
    const radius = (editorState.toolDefaults.mosaicBrushSize / 2) * zoom;
    ctx.save();
    ctx.beginPath();
    ctx.arc(sp.x, sp.y, Math.max(3, radius), 0, Math.PI * 2);
    ctx.strokeStyle = '#4c9aff';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.restore();
  }

  // Marquee selection box
  if (marqueeBox.value) {
    const s1 = worldToScreen({ x: marqueeBox.value.x1, y: marqueeBox.value.y1 });
    const s2 = worldToScreen({ x: marqueeBox.value.x2, y: marqueeBox.value.y2 });
    const rx = Math.min(s1.x, s2.x);
    const ry = Math.min(s1.y, s2.y);
    const rw = Math.abs(s2.x - s1.x);
    const rh = Math.abs(s2.y - s1.y);
    ctx.save();
    ctx.fillStyle = 'rgba(76, 154, 255, 0.12)';
    ctx.strokeStyle = '#4c9aff';
    ctx.lineWidth = 1;
    ctx.fillRect(rx, ry, rw, rh);
    ctx.strokeRect(rx, ry, rw, rh);
    ctx.restore();
  }
}

function finalizePointsIntoNormalizedBox(rawWorld: Point[]): {
  center: Point;
  width: number;
  height: number;
  localPoints: Point[];
} {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of rawWorld) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const width = Math.max(8, maxX - minX);
  const height = Math.max(8, maxY - minY);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const localPoints = rawWorld.map((p) => ({ x: p.x - cx, y: p.y - cy }));
  return { center: { x: cx, y: cy }, width, height, localPoints };
}

// Multi-touch 2-finger pinch & pan state (for touchscreens / tablets)
const activeTouchPointers = new Map<number, Point>();
let lastTouchMidpoint: Point | null = null;
let lastTouchDist = 0;

function onPointerDown(e: PointerEvent) {
  if (!editorState.hasProject) return;
  if (editorState.editingTextLayerId) {
    commitInlineTextEditing();
  }

  const canvas = displayCanvasRef.value;
  canvas?.setPointerCapture(e.pointerId);

  if (e.pointerType === 'touch') {
    activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activeTouchPointers.size === 2) {
      // Switch to two-finger pinch + pan gesture
      activeSession = null;
      const pts = Array.from(activeTouchPointers.values());
      lastTouchMidpoint = {
        x: (pts[0].x + pts[1].x) / 2,
        y: (pts[0].y + pts[1].y) / 2,
      };
      lastTouchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      return;
    }
    if (activeTouchPointers.size > 2) return;
  }

  const world = clientToWorld(e.clientX, e.clientY);

  // Middle mouse or Space+Drag or Pan tool -> Pan viewport
  if (e.button === 1 || spacePressed.value || editorState.activeTool === 'pan') {
    activeSession = {
      kind: 'pan',
      startClientX: e.clientX,
      startClientY: e.clientY,
      origPanX: editorState.viewport.panX,
      origPanY: editorState.viewport.panY,
    };
    return;
  }

  // SlimSAM right-click negative point support
  if (editorState.activeTool === 'cutout-sam' && (e.button === 2 || e.altKey)) {
    const imgPt = worldToCutoutImageCoords(world);
    const info = getTargetSourceInfo();
    if (
      imgPt &&
      info &&
      imgPt.x >= 0 &&
      imgPt.y >= 0 &&
      imgPt.x <= info.width &&
      imgPt.y <= info.height
    ) {
      samPoints.value.push({ x: imgPt.x, y: imgPt.y, label: 0 });
      void runSamDecode();
      scheduleRender();
    }
    return;
  }

  if (e.button !== 0) return;

  const tool = editorState.activeTool;

  // --- Cutout Tools ---
  if (isCutoutTool.value) {
    const imgPt = worldToCutoutImageCoords(world);
    const info = getTargetSourceInfo();
    if (!imgPt || !info) return;
    const combineMode: MaskCombineMode = e.shiftKey
      ? 'add'
      : e.altKey
        ? 'subtract'
        : 'replace';

    if (tool === 'cutout-wand') {
      if (imgPt.x < 0 || imgPt.y < 0 || imgPt.x >= info.width || imgPt.y >= info.height) {
        return;
      }
      const wandMask = createMagicWandMask(
        info.getImageData(),
        imgPt.x,
        imgPt.y,
        editorState.toolDefaults.wandTolerance,
        editorState.toolDefaults.wandContiguous,
        editorState.toolDefaults.wandFeather,
      );
      updateCutoutMaskOverlay(combineMasks(cutoutMask.value, wandMask, combineMode));
      return;
    }

    if (tool === 'cutout-polygon') {
      const clamped = {
        x: Math.max(0, Math.min(info.width, imgPt.x)),
        y: Math.max(0, Math.min(info.height, imgPt.y)),
      };
      const vtxHitRadius = 11 / editorState.viewport.zoom;
      if (polygonVerticesImg.value.length >= 3) {
        const firstW = cutoutImageCoordsToWorld(polygonVerticesImg.value[0]);
        if (Math.hypot(world.x - firstW.x, world.y - firstW.y) <= vtxHitRadius) {
          const polyMask = createPolygonMask(
            info.width,
            info.height,
            polygonVerticesImg.value,
            editorState.toolDefaults.wandFeather,
          );
          updateCutoutMaskOverlay(combineMasks(cutoutMask.value, polyMask, combineMode));
          polygonVerticesImg.value = [];
          activePolygonVertexIdx.value = -1;
          polygonHoverImg.value = null;
          return;
        }
      }
      // Check if clicking an existing non-closing vertex to select it for keyboard nudging
      for (let i = 0; i < polygonVerticesImg.value.length; i++) {
        if (i === 0 && polygonVerticesImg.value.length >= 3) continue;
        const vw = cutoutImageCoordsToWorld(polygonVerticesImg.value[i]);
        if (Math.hypot(world.x - vw.x, world.y - vw.y) <= vtxHitRadius) {
          activePolygonVertexIdx.value = i;
          scheduleRender();
          return;
        }
      }
      polygonVerticesImg.value.push(clamped);
      activePolygonVertexIdx.value = polygonVerticesImg.value.length - 1;
      scheduleRender();
      return;
    }

    if (tool === 'cutout-rect' || tool === 'cutout-lasso') {
      activeSession = {
        kind: 'cutout-drag',
        tool,
        combineMode,
        pointsImg: [imgPt],
      };
      cutoutPreviewPointsImg.value = [imgPt];
      return;
    }

    if (tool === 'cutout-sam') {
      // Dragging >6px draws a SAM bounding box prompt; clicking adds a positive point!
      activeSession = {
        kind: 'cutout-drag',
        tool: 'cutout-sam-box',
        combineMode: 'replace',
        pointsImg: [imgPt],
      };
      return;
    }
  }

  // --- Text Tool ---
  if (tool === 'text') {
    const created = addTextLayer('双击输入文字', world);
    startInlineTextEditing(created);
    return;
  }

  // --- Drawing Tools ---
  if (tool === 'rect' || tool === 'ellipse' || tool === 'line' || tool === 'arrow' || tool === 'mosaic-rect') {
    const d = editorState.toolDefaults;
    const id = generateId('layer');
    let startPt = world;
    if (editorState.snapEnabled && !e.altKey) {
      const targets = collectSnapTargets(editorState.artboard, editorState.layers, new Set());
      const snapped = computePointSnap(world, targets, 8 / editorState.viewport.zoom);
      startPt = snapped.point;
    }

    if (tool === 'line' || tool === 'arrow') {
      const ln: LineShapeLayer = {
        id,
        type: tool,
        name: tool === 'arrow' ? '箭头' : '直线',
        x: startPt.x,
        y: startPt.y,
        width: 2,
        height: 2,
        rotation: 0,
        flipX: false,
        flipY: false,
        opacity: 1,
        visible: true,
        locked: false,
        p1: { x: 0, y: 0 },
        p2: { x: 1, y: 1 },
        strokeColor: d.strokeColor,
        strokeWidth: d.strokeWidth,
        strokeStyle: d.strokeStyle,
        arrowHead: d.arrowHead,
      };
      editorState.layers.push(ln);
    } else if (tool === 'mosaic-rect') {
      const ml: MosaicLayer = {
        id,
        type: 'mosaic',
        name:
          d.mosaicMode === 'blur'
            ? '高斯模糊区域'
            : d.mosaicMode === 'solid'
              ? '纯色遮挡区域'
              : '马赛克区域',
        x: world.x,
        y: world.y,
        width: 2,
        height: 2,
        rotation: 0,
        flipX: false,
        flipY: false,
        opacity: 1,
        visible: true,
        locked: false,
        mode: d.mosaicMode,
        intensity: d.mosaicIntensity,
        privacyJitter: d.mosaicPrivacyJitter,
        privacySeed: generatePrivacySeed(),
        solidColor: d.mosaicSolidColor,
        maskKind: 'rect',
      };
      editorState.layers.push(ml);
    } else {
      const shape: BoxShapeLayer = {
        id,
        type: tool,
        name: tool === 'rect' ? '矩形' : '圆圈',
        x: world.x,
        y: world.y,
        width: 2,
        height: 2,
        rotation: 0,
        flipX: false,
        flipY: false,
        opacity: 1,
        visible: true,
        locked: false,
        strokeColor: d.strokeColor,
        strokeWidth: d.strokeWidth,
        strokeStyle: d.strokeStyle,
        fillEnabled: d.fillEnabled,
        fillColor: d.fillColor,
        cornerRadius: 0,
      };
      editorState.layers.push(shape);
    }

    editorState.selectedLayerIds = [id];
    activeSession = {
      kind: 'draw-shape',
      layerId: id,
      startWorld: startPt,
    };
    return;
  }

  if (tool === 'freehand') {
    const d = editorState.toolDefaults;
    const id = generateId('layer');
    const fh: FreehandLayer = {
      id,
      type: 'freehand',
      name: '手绘线条',
      x: world.x,
      y: world.y,
      width: 8,
      height: 8,
      baseWidth: 8,
      baseHeight: 8,
      points: [{ x: 0, y: 0 }],
      rotation: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      visible: true,
      locked: false,
      strokeColor: d.strokeColor,
      strokeWidth: d.strokeWidth,
      strokeStyle: d.strokeStyle,
    };
    editorState.layers.push(fh);
    editorState.selectedLayerIds = [id];
    activeSession = {
      kind: 'draw-freehand',
      layerId: id,
      rawWorldPoints: [world],
    };
    return;
  }

  if (tool === 'mosaic-brush') {
    const d = editorState.toolDefaults;
    const id = generateId('layer');
    const mb: MosaicLayer = {
      id,
      type: 'mosaic',
      name:
        d.mosaicMode === 'blur'
          ? '涂抹高斯模糊'
          : d.mosaicMode === 'solid'
            ? '涂抹纯色遮挡'
            : '涂抹马赛克',
      x: world.x,
      y: world.y,
      width: 16,
      height: 16,
      baseWidth: 16,
      baseHeight: 16,
      points: [{ x: 0, y: 0 }],
      brushSize: d.mosaicBrushSize,
      rotation: 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      visible: true,
      locked: false,
      mode: d.mosaicMode,
      intensity: d.mosaicIntensity,
      privacyJitter: d.mosaicPrivacyJitter,
      privacySeed: generatePrivacySeed(),
      solidColor: d.mosaicSolidColor,
      maskKind: 'brush',
    };
    editorState.layers.push(mb);
    editorState.selectedLayerIds = [id];
    activeSession = {
      kind: 'draw-mosaic-brush',
      layerId: id,
      rawWorldPoints: [world],
    };
    return;
  }

  // --- Select Tool ---
  // 1. Check transform handles on primary selected layer
  const hitHandle = hitTestSelectedHandles(world);
  const sel = primarySelectedLayer.value;
  if (hitHandle && sel) {
    if (hitHandle === 'rotate') {
      editorState.activeHandle = null;
      const startAngle = Math.atan2(world.y - sel.y, world.x - sel.x) * RAD_TO_DEG;
      activeSession = {
        kind: 'rotate',
        layerId: sel.id,
        centerX: sel.x,
        centerY: sel.y,
        startMouseAngle: startAngle,
        origRotation: sel.rotation,
      };
      return;
    }

    // Lock keyboard precision control onto the clicked endpoint/handle!
    editorState.activeHandle = hitHandle;

    if ((hitHandle === 'p1' || hitHandle === 'p2') && (sel.type === 'line' || sel.type === 'arrow')) {
      const fixedLocal = hitHandle === 'p1' ? sel.p2 : sel.p1;
      activeSession = {
        kind: 'line-endpoint',
        layerId: sel.id,
        which: hitHandle,
        fixedWorld: layerLocalToWorld(fixedLocal, sel),
      };
      return;
    }

    const signMap: Record<
      Exclude<HandleKind, 'rotate' | 'p1' | 'p2'>,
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
    const { sx, sy } = signMap[hitHandle as Exclude<HandleKind, 'rotate' | 'p1' | 'p2'>];
    const anchorLocal = {
      x: -sx * (sel.width / 2),
      y: -sy * (sel.height / 2),
    };
    activeSession = {
      kind: 'resize',
      handle: hitHandle as Exclude<HandleKind, 'rotate' | 'p1' | 'p2'>,
      layerId: sel.id,
      anchorWorld: layerRotatedFrameToWorld(anchorLocal, sel),
      origWidth: sel.width,
      origHeight: sel.height,
      origFontSize: 'fontSize' in sel ? sel.fontSize : undefined,
      origScaleX: sel.type === 'text' ? (sel.scaleX ?? 1) : undefined,
      rotation: sel.rotation,
      signX: sx,
      signY: sy,
    };
    return;
  }

  // 2. Check Artboard edge resize pills
  const hitEdge = hitTestArtboardEdgePills(world);
  if (hitEdge) {
    activeSession = {
      kind: 'artboard-edge',
      edge: hitEdge,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origW: editorState.artboard.width,
      origH: editorState.artboard.height,
      origPanX: editorState.viewport.panX,
      origPanY: editorState.viewport.panY,
      origLayerPositions: editorState.layers.map((l) => ({ id: l.id, x: l.x, y: l.y })),
    };
    return;
  }

  // 3. Hit-test layers top-to-bottom
  const hitTol = 6 / editorState.viewport.zoom;
  let hitLayer: EditorLayer | null = null;
  for (let i = editorState.layers.length - 1; i >= 0; i--) {
    if (hitTestLayer(editorState.layers[i], world, hitTol)) {
      hitLayer = editorState.layers[i];
      break;
    }
  }

  if (hitLayer) {
    editorState.activeHandle = null;
    if (e.shiftKey) {
      const idx = editorState.selectedLayerIds.indexOf(hitLayer.id);
      if (idx >= 0) {
        editorState.selectedLayerIds.splice(idx, 1);
      } else {
        editorState.selectedLayerIds.push(hitLayer.id);
      }
    } else if (!editorState.selectedLayerIds.includes(hitLayer.id)) {
      editorState.selectedLayerIds = [hitLayer.id];
    }

    const movable = editorState.layers.filter(
      (l) => editorState.selectedLayerIds.includes(l.id) && !l.locked,
    );
    if (movable.length > 0) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const ml of movable) {
        const box = getLayerWorldAABB(ml);
        if (box.minX < minX) minX = box.minX;
        if (box.minY < minY) minY = box.minY;
        if (box.maxX > maxX) maxX = box.maxX;
        if (box.maxY > maxY) maxY = box.maxY;
      }
      activeSession = {
        kind: 'move',
        startWorld: world,
        initialPositions: movable.map((l) => ({ id: l.id, x: l.x, y: l.y })),
        initialAABB: { minX, maxX, minY, maxY },
        moved: false,
      };
    }
    return;
  }

  // 4. Clicked empty space -> clear selection & begin marquee
  if (!e.shiftKey) {
    editorState.selectedLayerIds = [];
  }
  activeSession = {
    kind: 'marquee',
    startWorld: world,
    currentWorld: world,
  };
}

function onPointerMove(e: PointerEvent) {
  if (!editorState.hasProject) return;

  if (e.pointerType === 'touch' && activeTouchPointers.has(e.pointerId)) {
    activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activeTouchPointers.size === 2) {
      const pts = Array.from(activeTouchPointers.values());
      const mid = {
        x: (pts[0].x + pts[1].x) / 2,
        y: (pts[0].y + pts[1].y) / 2,
      };
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      if (lastTouchMidpoint) {
        editorState.viewport.panX += mid.x - lastTouchMidpoint.x;
        editorState.viewport.panY += mid.y - lastTouchMidpoint.y;
        if (lastTouchDist > 4 && dist > 4) {
          zoomAtClientPoint(mid.x, mid.y, dist / lastTouchDist);
        } else {
          scheduleRender();
        }
      }
      lastTouchMidpoint = mid;
      lastTouchDist = dist;
      return;
    }
  }

  const world = clientToWorld(e.clientX, e.clientY);

  if (editorState.activeTool === 'mosaic-brush') {
    brushPreviewWorld.value = world;
    scheduleRender();
  } else if (brushPreviewWorld.value) {
    brushPreviewWorld.value = null;
  }

  if (editorState.activeTool === 'cutout-polygon' && polygonVerticesImg.value.length > 0) {
    polygonHoverImg.value = worldToCutoutImageCoords(world);
    scheduleRender();
  }

  const session = activeSession;
  if (!session) {
    updateHoverCursor(world);
    return;
  }

  if (session.kind === 'pan') {
    editorState.viewport.panX = session.origPanX + (e.clientX - session.startClientX);
    editorState.viewport.panY = session.origPanY + (e.clientY - session.startClientY);
    return;
  }

  if (session.kind === 'move') {
    let dx = world.x - session.startWorld.x;
    let dy = world.y - session.startWorld.y;
    if (Math.hypot(dx, dy) > 0.5) session.moved = true;

    // Detect drag-to-collect directly into the left Asset Library sidebar
    const hitLibDrop = hitTestAssetLibraryPanel(e.clientX, e.clientY);
    if (hitLibDrop && session.moved) {
      const draggedLayers = session.initialPositions
        .map((p) => editorState.layers.find((item) => item.id === p.id))
        .filter((item): item is EditorLayer => item !== undefined && item.type !== 'mosaic');
      if (draggedLayers.length > 0) {
        // Keep layers visually anchored on canvas while collecting a copy into the library
        for (const init of session.initialPositions) {
          const l = editorState.layers.find((item) => item.id === init.id);
          if (l) {
            l.x = init.x;
            l.y = init.y;
          }
        }
        if (activeSnapGuides.value.length > 0) {
          activeSnapGuides.value = [];
        }
        canvasDragCollectState.active = true;
        canvasDragCollectState.overLibrary = true;
        canvasDragCollectState.targetLibId = hitLibDrop.targetLibId;
        canvasDragCollectState.count = draggedLayers.length;
        canvasDragCollectState.label =
          draggedLayers.length === 1
            ? draggedLayers[0].name
            : `${draggedLayers.length} 个元素`;
        canvasDragCollectState.clientX = e.clientX;
        canvasDragCollectState.clientY = e.clientY;
        scheduleRender();
        return;
      }
    }

    if (canvasDragCollectState.active) {
      resetCanvasDragCollectState();
    }

    if (editorState.snapEnabled && !e.altKey) {
      const movingSet = new Set(session.initialPositions.map((p) => p.id));
      const targets = collectSnapTargets(editorState.artboard, editorState.layers, movingSet);
      const proposed = {
        minX: session.initialAABB.minX + dx,
        maxX: session.initialAABB.maxX + dx,
        minY: session.initialAABB.minY + dy,
        maxY: session.initialAABB.maxY + dy,
      };
      const snap = computeMoveSnap(proposed, targets, 8 / editorState.viewport.zoom);
      dx += snap.snapDx;
      dy += snap.snapDy;
      activeSnapGuides.value = snap.guides;
    } else if (activeSnapGuides.value.length > 0) {
      activeSnapGuides.value = [];
    }

    for (const init of session.initialPositions) {
      const l = editorState.layers.find((item) => item.id === init.id);
      if (l) {
        l.x = Math.round((init.x + dx) * 10) / 10;
        l.y = Math.round((init.y + dy) * 10) / 10;
      }
    }
    scheduleRender();
    return;
  }

  if (session.kind === 'rotate') {
    const l = editorState.layers.find((item) => item.id === session.layerId);
    if (!l) return;
    const curAngle =
      Math.atan2(world.y - session.centerY, world.x - session.centerX) * RAD_TO_DEG;
    let nextRot = session.origRotation + (curAngle - session.startMouseAngle);
    if (e.shiftKey) {
      nextRot = Math.round(nextRot / 15) * 15;
    }
    l.rotation = Math.round(((nextRot % 360) + 360) % 360);
    return;
  }

  if (session.kind === 'line-endpoint') {
    const l = editorState.layers.find((item) => item.id === session.layerId) as
      | LineShapeLayer
      | undefined;
    if (!l) return;
    let movingWorld = world;
    if (e.shiftKey) {
      activeSnapGuides.value = [];
      const dx = world.x - session.fixedWorld.x;
      const dy = world.y - session.fixedWorld.y;
      const len = Math.hypot(dx, dy);
      const snappedAngle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
      movingWorld = {
        x: session.fixedWorld.x + len * Math.cos(snappedAngle),
        y: session.fixedWorld.y + len * Math.sin(snappedAngle),
      };
    } else if (editorState.snapEnabled && !e.altKey) {
      const targets = collectSnapTargets(
        editorState.artboard,
        editorState.layers,
        new Set([session.layerId]),
      );
      const snapped = computePointSnap(world, targets, 8 / editorState.viewport.zoom);
      movingWorld = snapped.point;
      activeSnapGuides.value = snapped.guides;
    } else {
      activeSnapGuides.value = [];
    }
    const p1W = session.which === 'p1' ? movingWorld : session.fixedWorld;
    const p2W = session.which === 'p2' ? movingWorld : session.fixedWorld;
    const cx = (p1W.x + p2W.x) / 2;
    const cy = (p1W.y + p2W.y) / 2;
    l.x = Number(cx.toFixed(2));
    l.y = Number(cy.toFixed(2));
    l.rotation = 0;
    l.flipX = false;
    l.flipY = false;
    l.p1 = { x: Number((p1W.x - cx).toFixed(2)), y: Number((p1W.y - cy).toFixed(2)) };
    l.p2 = { x: Number((p2W.x - cx).toFixed(2)), y: Number((p2W.y - cy).toFixed(2)) };
    l.width = Math.max(4, Math.abs(p2W.x - p1W.x));
    l.height = Math.max(4, Math.abs(p2W.y - p1W.y));
    scheduleRender();
    return;
  }

  if (session.kind === 'resize') {
    const l = editorState.layers.find((item) => item.id === session.layerId);
    if (!l) return;
    const relWorld = {
      x: world.x - session.anchorWorld.x,
      y: world.y - session.anchorWorld.y,
    };
    const localVec = rotatePoint(relWorld, -session.rotation);

    let newW = session.origWidth;
    let newH = session.origHeight;

    if (session.signX !== 0) {
      newW = Math.max(10, localVec.x * session.signX);
    }
    if (session.signY !== 0) {
      newH = Math.max(10, localVec.y * session.signY);
    }

    const isCorner = session.signX !== 0 && session.signY !== 0;
    const lockAspect =
      isCorner && (l.type === 'image' || l.type === 'text' ? !e.shiftKey : e.shiftKey);

    if (lockAspect && session.origWidth > 0 && session.origHeight > 0) {
      const ratio = session.origWidth / session.origHeight;
      if (session.signX !== 0 && session.signY !== 0) {
        if (newW / newH > ratio) {
          newW = newH * ratio;
        } else {
          newH = newW / ratio;
        }
      } else if (session.signX !== 0) {
        newH = newW / ratio;
      } else if (session.signY !== 0) {
        newW = newH * ratio;
      }
    }

    if (editorState.snapEnabled && !e.altKey) {
      const targets = collectSnapTargets(
        editorState.artboard,
        editorState.layers,
        new Set([session.layerId]),
      );
      const snapped = computeUprightResizeSnap({
        anchorWorld: session.anchorWorld,
        rawWidth: newW,
        rawHeight: newH,
        origWidth: session.origWidth,
        origHeight: session.origHeight,
        rotation: session.rotation,
        signX: session.signX,
        signY: session.signY,
        lockAspect,
        targets,
        thresholdWorld: 8 / editorState.viewport.zoom,
      });
      newW = snapped.width;
      newH = snapped.height;
      activeSnapGuides.value = snapped.guides;
    } else {
      activeSnapGuides.value = [];
    }

    l.width = Math.round(newW * 10) / 10;
    l.height = Math.round(newH * 10) / 10;
    if (l.type === 'text') {
      if (isCorner && lockAspect) {
        syncTextLayerScaleFromBox(l, { lockScaleX: session.origScaleX ?? 1 });
      } else {
        syncTextLayerScaleFromBox(l, { preserveFontSize: session.signY === 0 });
      }
    }

    const centerOffsetRotated = rotatePoint(
      {
        x: session.signX !== 0 ? (session.signX * l.width) / 2 : 0,
        y: session.signY !== 0 ? (session.signY * l.height) / 2 : 0,
      },
      session.rotation,
    );
    l.x = Math.round((session.anchorWorld.x + centerOffsetRotated.x) * 10) / 10;
    l.y = Math.round((session.anchorWorld.y + centerOffsetRotated.y) * 10) / 10;
    scheduleRender();
    return;
  }

  if (session.kind === 'artboard-edge') {
    const zoom = editorState.viewport.zoom;
    const dx = Math.round((e.clientX - session.startClientX) / zoom);
    const dy = Math.round((e.clientY - session.startClientY) / zoom);
    if (session.edge === 'right') {
      editorState.artboard.width = Math.max(64, session.origW + dx);
    } else if (session.edge === 'bottom') {
      editorState.artboard.height = Math.max(64, session.origH + dy);
    } else if (session.edge === 'left') {
      const nextW = Math.max(64, session.origW - dx);
      const deltaW = nextW - session.origW;
      editorState.artboard.width = nextW;
      editorState.viewport.panX = session.origPanX - deltaW * zoom;
      for (const init of session.origLayerPositions) {
        const l = editorState.layers.find((item) => item.id === init.id);
        if (l) l.x = init.x + deltaW;
      }
    } else if (session.edge === 'top') {
      const nextH = Math.max(64, session.origH - dy);
      const deltaH = nextH - session.origH;
      editorState.artboard.height = nextH;
      editorState.viewport.panY = session.origPanY - deltaH * zoom;
      for (const init of session.origLayerPositions) {
        const l = editorState.layers.find((item) => item.id === init.id);
        if (l) l.y = init.y + deltaH;
      }
    }
    scheduleRender();
    return;
  }

  if (session.kind === 'marquee') {
    session.currentWorld = world;
    marqueeBox.value = {
      x1: session.startWorld.x,
      y1: session.startWorld.y,
      x2: world.x,
      y2: world.y,
    };
    scheduleRender();
    return;
  }

  if (session.kind === 'draw-shape') {
    const l = editorState.layers.find((item) => item.id === session.layerId);
    if (!l) return;

    let targetWorld = world;
    if (editorState.snapEnabled && !e.altKey && !e.shiftKey) {
      const targets = collectSnapTargets(
        editorState.artboard,
        editorState.layers,
        new Set([session.layerId]),
      );
      const snapped = computePointSnap(world, targets, 8 / editorState.viewport.zoom);
      targetWorld = snapped.point;
      activeSnapGuides.value = snapped.guides;
    } else {
      activeSnapGuides.value = [];
    }

    if (l.type === 'line' || l.type === 'arrow') {
      let endW = targetWorld;
      if (e.shiftKey) {
        const dx = world.x - session.startWorld.x;
        const dy = world.y - session.startWorld.y;
        const len = Math.hypot(dx, dy);
        const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        endW = {
          x: session.startWorld.x + len * Math.cos(ang),
          y: session.startWorld.y + len * Math.sin(ang),
        };
      }
      const cx = (session.startWorld.x + endW.x) / 2;
      const cy = (session.startWorld.y + endW.y) / 2;
      l.x = Number(cx.toFixed(1));
      l.y = Number(cy.toFixed(1));
      l.p1 = { x: Number((session.startWorld.x - cx).toFixed(2)), y: Number((session.startWorld.y - cy).toFixed(2)) };
      l.p2 = { x: Number((endW.x - cx).toFixed(2)), y: Number((endW.y - cy).toFixed(2)) };
      l.width = Math.max(4, Number(Math.abs(endW.x - session.startWorld.x).toFixed(1)));
      l.height = Math.max(4, Number(Math.abs(endW.y - session.startWorld.y).toFixed(1)));
      scheduleRender();
      return;
    }

    let dx = targetWorld.x - session.startWorld.x;
    let dy = targetWorld.y - session.startWorld.y;
    if (e.shiftKey) {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      dx = Math.sign(dx || 1) * side;
      dy = Math.sign(dy || 1) * side;
    }
    l.width = Math.max(4, Math.round(Math.abs(dx)));
    l.height = Math.max(4, Math.round(Math.abs(dy)));
    l.x = Number((session.startWorld.x + dx / 2).toFixed(1));
    l.y = Number((session.startWorld.y + dy / 2).toFixed(1));
    scheduleRender();
    return;
  }

  if (session.kind === 'draw-freehand' || session.kind === 'draw-mosaic-brush') {
    const l = editorState.layers.find((item) => item.id === session.layerId) as
      | FreehandLayer
      | MosaicLayer
      | undefined;
    if (!l) return;
    const pts = session.rawWorldPoints;
    const prev = pts[pts.length - 1];
    if (Math.hypot(world.x - prev.x, world.y - prev.y) < 1.8 / editorState.viewport.zoom) {
      return;
    }
    pts.push(world);
    const norm = finalizePointsIntoNormalizedBox(pts);
    l.x = norm.center.x;
    l.y = norm.center.y;
    l.width = norm.width;
    l.height = norm.height;
    l.baseWidth = norm.width;
    l.baseHeight = norm.height;
    l.points = norm.localPoints;
    return;
  }

  if (session.kind === 'cutout-drag') {
    const imgPt = worldToCutoutImageCoords(world);
    if (!imgPt) return;
    if (session.tool === 'cutout-rect' || session.tool === 'cutout-sam-box') {
      const p1 = session.pointsImg[0];
      session.pointsImg = [p1, imgPt];
      cutoutPreviewPointsImg.value = [
        { x: p1.x, y: p1.y },
        { x: imgPt.x, y: p1.y },
        { x: imgPt.x, y: imgPt.y },
        { x: p1.x, y: imgPt.y },
      ];
    } else {
      const last = session.pointsImg[session.pointsImg.length - 1];
      if (Math.hypot(imgPt.x - last.x, imgPt.y - last.y) >= 2) {
        session.pointsImg.push(imgPt);
        cutoutPreviewPointsImg.value = [...session.pointsImg];
      }
    }
    scheduleRender();
  }
}

function hitTestAssetLibraryPanel(
  clientX: number,
  clientY: number,
): { targetLibId: string } | null {
  if (!editorState.leftSidebarOpen) return null;
  const panel = document.querySelector<HTMLElement>('[data-asset-library-panel]');
  if (!panel) return null;
  const rect = panel.getBoundingClientRect();
  if (
    clientX < rect.left ||
    clientX > rect.right ||
    clientY < rect.top ||
    clientY > rect.bottom
  ) {
    return null;
  }
  const tabs = panel.querySelectorAll<HTMLElement>('[data-library-tab-id]');
  for (const tab of tabs) {
    const tr = tab.getBoundingClientRect();
    if (clientX >= tr.left && clientX <= tr.right && clientY >= tr.top && clientY <= tr.bottom) {
      const libId = tab.dataset.libraryTabId;
      if (libId) return { targetLibId: libId };
    }
  }
  return { targetLibId: activeLibrary.value.id };
}

function onPointerCancel(e: PointerEvent) {
  displayCanvasRef.value?.releasePointerCapture(e.pointerId);
  if (e.pointerType === 'touch') {
    activeTouchPointers.delete(e.pointerId);
    if (activeTouchPointers.size < 2) {
      lastTouchMidpoint = null;
      lastTouchDist = 0;
    }
  }
  if (activeSession?.kind === 'move' && canvasDragCollectState.overLibrary) {
    for (const init of activeSession.initialPositions) {
      const l = editorState.layers.find((item) => item.id === init.id);
      if (l) {
        l.x = init.x;
        l.y = init.y;
      }
    }
  }
  resetCanvasDragCollectState();
  activeSnapGuides.value = [];
  activeSession = null;
  scheduleRender();
}

function onPointerUp(e: PointerEvent) {
  displayCanvasRef.value?.releasePointerCapture(e.pointerId);
  if (e.pointerType === 'touch') {
    activeTouchPointers.delete(e.pointerId);
    if (activeTouchPointers.size < 2) {
      lastTouchMidpoint = null;
      lastTouchDist = 0;
    }
  }
  if (activeSnapGuides.value.length > 0) {
    activeSnapGuides.value = [];
    scheduleRender();
  }
  if (!activeSession) {
    resetCanvasDragCollectState();
    return;
  }

  const session = activeSession;
  activeSession = null;

  if (session.kind === 'move') {
    const wasOverLib = canvasDragCollectState.overLibrary;
    const dropLibId = canvasDragCollectState.targetLibId ?? undefined;
    resetCanvasDragCollectState();

    if (wasOverLib) {
      const draggedLayers: EditorLayer[] = [];
      for (const init of session.initialPositions) {
        const l = editorState.layers.find((item) => item.id === init.id);
        if (l) {
          l.x = init.x;
          l.y = init.y;
          draggedLayers.push(l);
        }
      }
      saveLayersToLibrary(draggedLayers, dropLibId);
      scheduleRender();
      return;
    }

    if (session.moved) {
      pushHistory();
    }
    return;
  }

  if (
    session.kind === 'resize' ||
    session.kind === 'rotate' ||
    session.kind === 'line-endpoint' ||
    session.kind === 'artboard-edge'
  ) {
    pushHistory();
    return;
  }

  if (session.kind === 'marquee') {
    const x1 = Math.min(session.startWorld.x, session.currentWorld.x);
    const y1 = Math.min(session.startWorld.y, session.currentWorld.y);
    const x2 = Math.max(session.startWorld.x, session.currentWorld.x);
    const y2 = Math.max(session.startWorld.y, session.currentWorld.y);
    marqueeBox.value = null;

    if (x2 - x1 > 4 && y2 - y1 > 4) {
      const hits: string[] = [];
      for (const l of editorState.layers) {
        if (!l.visible || l.locked || l.isBackground) continue;
        const box = getLayerWorldAABB(l);
        const overlaps = box.maxX >= x1 && box.minX <= x2 && box.maxY >= y1 && box.minY <= y2;
        if (overlaps) hits.push(l.id);
      }
      editorState.selectedLayerIds = hits;
    }
    scheduleRender();
    return;
  }

  if (session.kind === 'draw-shape') {
    const l = editorState.layers.find((item) => item.id === session.layerId);
    if (l) {
      if (l.width < 5 && l.height < 5) {
        // Ignore accidental tiny click
        editorState.layers = editorState.layers.filter((item) => item.id !== l.id);
        editorState.selectedLayerIds = [];
      } else {
        if (l.type !== 'mosaic') {
          editorState.activeTool = 'select';
        }
        pushHistory();
      }
    }
    return;
  }

  if (session.kind === 'draw-freehand' || session.kind === 'draw-mosaic-brush') {
    pushHistory();
    return;
  }

  if (session.kind === 'cutout-drag') {
    const info = getTargetSourceInfo();
    cutoutPreviewPointsImg.value = [];
    if (!info) return;

    if (session.tool === 'cutout-rect' && session.pointsImg.length >= 2) {
      const rectMask = createRectMask(
        info.width,
        info.height,
        session.pointsImg[0],
        session.pointsImg[1],
        editorState.toolDefaults.wandFeather,
      );
      if (maskHasSelection(rectMask)) {
        updateCutoutMaskOverlay(combineMasks(cutoutMask.value, rectMask, session.combineMode));
      }
    } else if (session.tool === 'cutout-lasso' && session.pointsImg.length >= 3) {
      const lassoMask = createPolygonMask(
        info.width,
        info.height,
        session.pointsImg,
        editorState.toolDefaults.wandFeather,
      );
      if (maskHasSelection(lassoMask)) {
        updateCutoutMaskOverlay(combineMasks(cutoutMask.value, lassoMask, session.combineMode));
      }
    } else if (session.tool === 'cutout-sam-box') {
      const p1 = session.pointsImg[0];
      const p2 = session.pointsImg[1] ?? p1;
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      if (dist >= 8) {
        samBox.value = [
          Math.max(0, Math.min(p1.x, p2.x)),
          Math.max(0, Math.min(p1.y, p2.y)),
          Math.min(info.width, Math.max(p1.x, p2.x)),
          Math.min(info.height, Math.max(p1.y, p2.y)),
        ];
      } else if (p1.x >= 0 && p1.y >= 0 && p1.x <= info.width && p1.y <= info.height) {
        samPoints.value.push({ x: p1.x, y: p1.y, label: 1 });
      }
      void runSamDecode();
    }
    scheduleRender();
  }
}

function onDoubleClick(e: MouseEvent) {
  if (!editorState.hasProject) return;
  const world = clientToWorld(e.clientX, e.clientY);

  // Close polygon selection on double click!
  if (editorState.activeTool === 'cutout-polygon' && polygonVerticesImg.value.length >= 3) {
    const info = getTargetSourceInfo();
    if (info) {
      const combineMode: MaskCombineMode = e.shiftKey
        ? 'add'
        : e.altKey
          ? 'subtract'
          : 'replace';
      const polyMask = createPolygonMask(
        info.width,
        info.height,
        polygonVerticesImg.value,
        editorState.toolDefaults.wandFeather,
      );
      updateCutoutMaskOverlay(combineMasks(cutoutMask.value, polyMask, combineMode));
    }
    polygonVerticesImg.value = [];
    polygonHoverImg.value = null;
    return;
  }

  // Double-click TextLayer -> Inline text editor
  const hitTol = 6 / editorState.viewport.zoom;
  for (let i = editorState.layers.length - 1; i >= 0; i--) {
    const l = editorState.layers[i];
    if (l.type === 'text' && hitTestLayer(l, world, hitTol)) {
      editorState.selectedLayerIds = [l.id];
      startInlineTextEditing(l);
      return;
    }
  }
}

function updateHoverCursor(world: Point) {
  if (spacePressed.value || editorState.activeTool === 'pan') {
    cursorHint.value = 'grab';
    return;
  }
  if (editorState.activeTool !== 'select') {
    cursorHint.value = editorState.activeTool === 'text' ? 'text' : 'crosshair';
    return;
  }
  const h = hitTestSelectedHandles(world);
  if (h) {
    if (h === 'rotate') cursorHint.value = 'grab';
    else if (h === 'n' || h === 's') cursorHint.value = 'ns-resize';
    else if (h === 'e' || h === 'w') cursorHint.value = 'ew-resize';
    else if (h === 'nw' || h === 'se') cursorHint.value = 'nwse-resize';
    else if (h === 'ne' || h === 'sw') cursorHint.value = 'nesw-resize';
    else cursorHint.value = 'pointer';
    return;
  }
  const edge = hitTestArtboardEdgePills(world);
  if (edge) {
    cursorHint.value = edge === 'left' || edge === 'right' ? 'ew-resize' : 'ns-resize';
    return;
  }
  const hitTol = 6 / editorState.viewport.zoom;
  for (let i = editorState.layers.length - 1; i >= 0; i--) {
    if (hitTestLayer(editorState.layers[i], world, hitTol)) {
      cursorHint.value = 'move';
      return;
    }
  }
  cursorHint.value = 'default';
}

const MIN_ZOOM = 0.05;
const MAX_ZOOM = 12;

function zoomAtClientPoint(
  clientX: number,
  clientY: number,
  scaleFactor: number,
  immediate = false,
) {
  const rect = displayCanvasRef.value?.getBoundingClientRect();
  if (!rect || !Number.isFinite(scaleFactor) || scaleFactor <= 0 || scaleFactor === 1) return;

  const mouseX = clientX - rect.left;
  const mouseY = clientY - rect.top;
  const prevZoom = editorState.viewport.zoom;
  const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, prevZoom * scaleFactor));
  if (nextZoom === prevZoom) return;

  const worldX = (mouseX - editorState.viewport.panX) / prevZoom;
  const worldY = (mouseY - editorState.viewport.panY) / prevZoom;

  editorState.viewport.zoom = nextZoom;
  editorState.viewport.panX = mouseX - worldX * nextZoom;
  editorState.viewport.panY = mouseY - worldY * nextZoom;
  if (immediate) {
    renderDisplayCanvas();
  } else {
    scheduleRender();
  }
}

function zoomAtViewportCenter(scaleFactor: number) {
  const rect = displayCanvasRef.value?.getBoundingClientRect();
  if (!rect) return;
  const leftInset = editorState.leftSidebarOpen ? LEFT_SIDEBAR_WIDTH : 0;
  const rightInset = editorState.rightSidebarOpen ? RIGHT_SIDEBAR_WIDTH : 0;
  const cx = rect.left + leftInset + (rect.width - leftInset - rightInset) / 2;
  const cy = rect.top + rect.height / 2;
  zoomAtClientPoint(cx, cy, scaleFactor);
}

/**
 * tldraw-style trackpad & mouse wheel viewport control:
 * - Trackpad pinch / Ctrl(Cmd)+Wheel -> smooth continuous exponential zoom around cursor
 * - Trackpad two-finger drag (or Wheel without Ctrl) -> smooth 2D canvas pan
 * - Shift + vertical mouse wheel -> horizontal pan
 */
function onWheel(e: WheelEvent) {
  if (!editorState.hasProject) return;

  const target = e.target as HTMLElement | null;
  const isZoomGesture = e.ctrlKey || e.metaKey;
  if (!isZoomGesture && target?.closest('textarea, input, select')) {
    return;
  }

  e.preventDefault();

  let dx = e.deltaX;
  let dy = e.deltaY;
  if (e.deltaMode === 1) {
    dx *= 16;
    dy *= 16;
  } else if (e.deltaMode === 2) {
    dx *= 100;
    dy *= 100;
  }

  if (isZoomGesture) {
    if (dy === 0) return;
    // Distinguish discrete mouse wheel notch vs continuous trackpad pinch
    const isDiscreteNotch =
      e.deltaMode !== 0 ||
      (Math.abs(e.deltaY) >= 80 && Number.isInteger(e.deltaY) && e.deltaX === 0);
    const dz = isDiscreteNotch ? Math.sign(dy) * 14 : Math.max(-45, Math.min(45, dy));
    pendingWheelZoomDelta += dz;
    pendingWheelClientX = e.clientX;
    pendingWheelClientY = e.clientY;
    scheduleWheelFlush();
    return;
  }

  if (e.shiftKey && dx === 0 && dy !== 0) {
    dx = dy;
    dy = 0;
  }
  if (dx === 0 && dy === 0) return;

  // Dampen OS page-scroll acceleration so two-finger trackpad panning feels calm & controllable
  const WHEEL_PAN_SPEED = 0.65;
  const clampedDx = Math.max(-120, Math.min(120, dx));
  const clampedDy = Math.max(-120, Math.min(120, dy));

  pendingWheelPanX -= clampedDx * WHEEL_PAN_SPEED;
  pendingWheelPanY -= clampedDy * WHEEL_PAN_SPEED;
  scheduleWheelFlush();
}

// Coalesce high-frequency trackpad wheel events into a single rAF commit + render
let wheelFlushRafId: number | null = null;
let pendingWheelPanX = 0;
let pendingWheelPanY = 0;
let pendingWheelZoomDelta = 0;
let pendingWheelClientX = 0;
let pendingWheelClientY = 0;

function flushPendingWheel() {
  wheelFlushRafId = null;
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }

  let didPan = false;
  let didZoom = false;
  suppressViewportWatchRender = true;

  if (pendingWheelPanX !== 0 || pendingWheelPanY !== 0) {
    editorState.viewport.panX += pendingWheelPanX;
    editorState.viewport.panY += pendingWheelPanY;
    pendingWheelPanX = 0;
    pendingWheelPanY = 0;
    didPan = true;
  }

  if (pendingWheelZoomDelta !== 0) {
    const dz = pendingWheelZoomDelta;
    pendingWheelZoomDelta = 0;
    zoomAtClientPoint(pendingWheelClientX, pendingWheelClientY, Math.exp(-dz * 0.01), true);
    didZoom = true;
  }

  if (didPan && !didZoom) {
    renderDisplayCanvas();
  }

  queueMicrotask(() => {
    suppressViewportWatchRender = false;
  });
}

function scheduleWheelFlush() {
  if (wheelFlushRafId !== null) return;
  wheelFlushRafId = requestAnimationFrame(flushPendingWheel);
}

// Safari macOS native trackpad pinch GestureEvent support
interface SafariGestureEvent extends Event {
  scale: number;
  clientX: number;
  clientY: number;
}
let lastSafariGestureScale = 1;

function onSafariGestureStart(e: Event) {
  if (!editorState.hasProject) return;
  e.preventDefault();
  const ge = e as SafariGestureEvent;
  lastSafariGestureScale = ge.scale || 1;
}

function onSafariGestureChange(e: Event) {
  if (!editorState.hasProject) return;
  e.preventDefault();
  const ge = e as SafariGestureEvent;
  const nextScale = ge.scale || 1;
  const ratio = lastSafariGestureScale > 0 ? nextScale / lastSafariGestureScale : 1;
  lastSafariGestureScale = nextScale;
  zoomAtClientPoint(ge.clientX, ge.clientY, ratio);
}

function onSafariGestureEnd(e: Event) {
  if (!editorState.hasProject) return;
  e.preventDefault();
  lastSafariGestureScale = 1;
}

// Inline text editor state
const editingTextDraft = ref('');
const editingTextLayer = computed<TextLayer | null>(() => {
  if (!editorState.editingTextLayerId) return null;
  const found = editorState.layers.find((l) => l.id === editorState.editingTextLayerId);
  return found && found.type === 'text' ? found : null;
});

function startInlineTextEditing(layer: TextLayer) {
  editorState.editingTextLayerId = layer.id;
  editingTextDraft.value = layer.text;
  nextTick(() => {
    textInputRef.value?.focus();
    textInputRef.value?.select();
  });
}

function onInlineTextChange() {
  const layer = editingTextLayer.value;
  if (!layer) return;
  layer.text = editingTextDraft.value || ' ';
  updateTextLayerMetrics(layer);
}

function commitInlineTextEditing() {
  if (!editorState.editingTextLayerId) return;
  const layer = editingTextLayer.value;
  if (layer) {
    layer.text = editingTextDraft.value.trim() ? editingTextDraft.value : '文字';
    updateTextLayerMetrics(layer);
    pushHistory();
  }
  editorState.editingTextLayerId = null;
}

function onInlineEditorFocusOut(e: FocusEvent) {
  const container = e.currentTarget as HTMLElement | null;
  const next = e.relatedTarget as Node | null;
  if (container && next && container.contains(next)) return;
  commitInlineTextEditing();
}

watch(
  () => editingTextLayer.value?.text,
  (val) => {
    if (val !== undefined && val !== editingTextDraft.value) {
      editingTextDraft.value = val;
    }
  },
);

const welcomeSafePaddingStyle = computed(() => ({
  paddingLeft: `${(editorState.leftSidebarOpen ? LEFT_SIDEBAR_WIDTH : 0) + 24}px`,
  paddingRight: `${(editorState.rightSidebarOpen ? RIGHT_SIDEBAR_WIDTH : 0) + 24}px`,
}));

const overlaySafeInsetStyle = computed(() => ({
  left: `${(editorState.leftSidebarOpen ? LEFT_SIDEBAR_WIDTH : 0) + 12}px`,
  right: `${(editorState.rightSidebarOpen ? RIGHT_SIDEBAR_WIDTH : 0) + 12}px`,
}));

const editingTextRows = computed(() =>
  Math.max(2, Math.min(6, editingTextDraft.value.split('\n').length)),
);

const inlineEditorStyle = computed(() => {
  const layer = editingTextLayer.value;
  if (!layer) return {};
  const aabb = getLayerWorldAABB(layer);
  const topLeftScreen = worldToScreen({ x: aabb.minX, y: aabb.minY });
  const bottomRightScreen = worldToScreen({ x: aabb.maxX, y: aabb.maxY });
  const centerX = (topLeftScreen.x + bottomRightScreen.x) / 2;

  const cw = Math.max(320, editorState.viewport.containerWidth);
  const ch = Math.max(240, editorState.viewport.containerHeight);
  const leftInset = (editorState.leftSidebarOpen ? LEFT_SIDEBAR_WIDTH : 0) + 12;
  const rightInset = (editorState.rightSidebarOpen ? RIGHT_SIDEBAR_WIDTH : 0) + 12;
  const availW = Math.max(200, cw - leftInset - rightInset);

  const w = Math.min(300, Math.max(220, availW));
  const estHeight = editingTextRows.value * 21 + 66;
  const bottomSafe = ch - 62;

  let top = bottomRightScreen.y + 12;
  if (top + estHeight > bottomSafe) {
    const aboveTop = topLeftScreen.y - estHeight - 14;
    top = aboveTop >= 12 ? aboveTop : Math.max(12, Math.min(bottomSafe - estHeight, top));
  }
  top = Math.max(12, Math.min(Math.max(12, bottomSafe - estHeight), top));

  const maxLeft = Math.max(leftInset, cw - rightInset - w);
  const left = Math.max(leftInset, Math.min(maxLeft, centerX - w / 2));

  return {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
    width: `${Math.round(w)}px`,
  };
});

function onCutoutDragStart(e: DragEvent) {
  if (!hasActiveCutoutSelection.value) {
    e.preventDefault();
    return;
  }
  e.dataTransfer?.setData('application/x-pickstick-cutout-selection', '1');
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'copy';
  }
}

function handleCollectCutoutEvent(e: Event) {
  const detail = (e as CustomEvent<{ targetLibId?: string }>).detail;
  void executeCutoutExtract('copy-lib', detail?.targetLibId);
}

// Drag and drop assets or OS files onto canvas
function onDragOver(e: DragEvent) {
  if (
    e.dataTransfer?.types.includes('application/x-pickstick-layer-reorder') ||
    e.dataTransfer?.types.includes('application/x-pickstick-cutout-selection')
  ) {
    return;
  }
  e.preventDefault();
  isDragOver.value = true;
}

function onDragLeave() {
  isDragOver.value = false;
}

function isProjectArchiveFile(filename: string): boolean {
  const lower = filename.toLowerCase();
  return lower.endsWith('.pickstick.zip') || lower.endsWith('.imagedit.zip');
}

async function onDrop(e: DragEvent) {
  if (
    e.dataTransfer?.types.includes('application/x-pickstick-layer-reorder') ||
    e.dataTransfer?.types.includes('application/x-pickstick-cutout-selection')
  ) {
    return;
  }
  e.preventDefault();
  isDragOver.value = false;

  const world = editorState.hasProject ? clientToWorld(e.clientX, e.clientY) : undefined;

  const assetJson = e.dataTransfer?.getData('application/x-pickstick-asset');
  if (assetJson) {
    try {
      const { libId, assetId } = JSON.parse(assetJson) as { libId: string; assetId: string };
      const lib = editorState.libraries.find((l) => l.id === libId);
      const item = lib?.items.find((a) => a.id === assetId);
      if (item) {
        placeAssetOnCanvas(item, world);
      }
    } catch {
      // ignore malformed payload
    }
    return;
  }

  const files = e.dataTransfer?.files;
  if (!files || files.length === 0) return;

  if (files.length === 1 && isProjectArchiveFile(files[0].name)) {
    await importProjectArchiveZip(files[0]);
    return;
  }

  if (files.length === 1 && files[0].name.toLowerCase().endsWith('.zip')) {
    await importAssetLibraryZip(files[0]);
    return;
  }

  if (!editorState.hasProject) {
    await initProjectWithBackgroundImage(files[0], files[0].name);
    if (files.length > 1) {
      await addFilesToLibrary(Array.from(files).slice(1));
    }
    return;
  }

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (f.type.startsWith('image/') || /\.svg$/i.test(f.name)) {
      const offsetPos = world ? { x: world.x + i * 24, y: world.y + i * 24 } : undefined;
      await addImageFileToCanvas(f, f.name, offsetPos);
    }
  }
}

async function onWelcomeFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  if (isProjectArchiveFile(file.name)) {
    await importProjectArchiveZip(file);
  } else {
    await initProjectWithBackgroundImage(file, file.name);
  }
  input.value = '';
}

function handleKeyDown(e: KeyboardEvent) {
  const tag = (e.target as HTMLElement)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.code === 'Space') {
    spacePressed.value = true;
  }

  // Keyboard precision vertex control in Polygon Cutout mode
  if (editorState.activeTool === 'cutout-polygon' && polygonVerticesImg.value.length > 0) {
    const info = getTargetSourceInfo();
    if (e.key === 'Tab') {
      e.preventDefault();
      const len = polygonVerticesImg.value.length;
      const cur = activePolygonVertexIdx.value < 0 ? len - 1 : activePolygonVertexIdx.value;
      activePolygonVertexIdx.value = e.shiftKey ? (cur - 1 + len) % len : (cur + 1) % len;
      scheduleRender();
      return;
    }
    if (
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowRight' ||
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown'
    ) {
      e.preventDefault();
      const idx =
        activePolygonVertexIdx.value >= 0 &&
        activePolygonVertexIdx.value < polygonVerticesImg.value.length
          ? activePolygonVertexIdx.value
          : polygonVerticesImg.value.length - 1;
      const step = e.shiftKey ? 10 : e.altKey ? 0.2 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      const v = polygonVerticesImg.value[idx];
      const maxW = info?.width ?? editorState.artboard.width;
      const maxH = info?.height ?? editorState.artboard.height;
      v.x = Math.max(0, Math.min(maxW, Number((v.x + dx).toFixed(2))));
      v.y = Math.max(0, Math.min(maxH, Number((v.y + dy).toFixed(2))));
      activePolygonVertexIdx.value = idx;
      scheduleRender();
      return;
    }
    if (e.key === 'Backspace') {
      e.preventDefault();
      const idx =
        activePolygonVertexIdx.value >= 0 &&
        activePolygonVertexIdx.value < polygonVerticesImg.value.length
          ? activePolygonVertexIdx.value
          : polygonVerticesImg.value.length - 1;
      polygonVerticesImg.value.splice(idx, 1);
      activePolygonVertexIdx.value = polygonVerticesImg.value.length - 1;
      scheduleRender();
      return;
    }
    if (e.key === 'Enter' && polygonVerticesImg.value.length >= 3 && info) {
      e.preventDefault();
      const polyMask = createPolygonMask(
        info.width,
        info.height,
        polygonVerticesImg.value,
        editorState.toolDefaults.wandFeather,
      );
      updateCutoutMaskOverlay(combineMasks(cutoutMask.value, polyMask, 'replace'));
      polygonVerticesImg.value = [];
      activePolygonVertexIdx.value = -1;
      polygonHoverImg.value = null;
      return;
    }
  }

  // Keyboard precision point control in SlimSAM mode
  if (editorState.activeTool === 'cutout-sam' && samPoints.value.length > 0) {
    if (
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowRight' ||
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown'
    ) {
      e.preventDefault();
      const info = getTargetSourceInfo();
      const last = samPoints.value[samPoints.value.length - 1];
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      last.x = Math.max(0, Math.min(info?.width ?? 9999, last.x + dx));
      last.y = Math.max(0, Math.min(info?.height ?? 9999, last.y + dy));
      void runSamDecode();
      scheduleRender();
      return;
    }
    if (e.key === 'Backspace') {
      e.preventDefault();
      samPoints.value.pop();
      void runSamDecode();
      scheduleRender();
      return;
    }
  }

  if (e.key === 'Escape') {
    if (isCutoutTool.value) {
      clearCutoutState();
    } else if (editorState.activeHandle !== null) {
      editorState.activeHandle = null;
    } else {
      editorState.selectedLayerIds = [];
    }
  }
}

function handleKeyUp(e: KeyboardEvent) {
  if (e.code === 'Space') {
    spacePressed.value = false;
  }
}

let resizeObserver: ResizeObserver | null = null;

onMounted(() => {
  window.addEventListener('keydown', handleKeyDown);
  window.addEventListener('keyup', handleKeyUp);
  window.addEventListener('pickstick:collect-cutout', handleCollectCutoutEvent);

  const container = containerRef.value;
  if (container) {
    // Non-passive wheel & Safari gesture listeners prevent browser page zoom and back-swipe jitter
    container.addEventListener('wheel', onWheel, { passive: false });
    container.addEventListener('gesturestart', onSafariGestureStart, { passive: false });
    container.addEventListener('gesturechange', onSafariGestureChange, { passive: false });
    container.addEventListener('gestureend', onSafariGestureEnd, { passive: false });

    resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      editorState.viewport.containerWidth = Math.max(100, entry.contentRect.width);
      editorState.viewport.containerHeight = Math.max(100, entry.contentRect.height);
      scheduleRender();
    });
    resizeObserver.observe(container);
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeyDown);
  window.removeEventListener('keyup', handleKeyUp);
  window.removeEventListener('pickstick:collect-cutout', handleCollectCutoutEvent);
  const container = containerRef.value;
  if (container) {
    container.removeEventListener('wheel', onWheel);
    container.removeEventListener('gesturestart', onSafariGestureStart);
    container.removeEventListener('gesturechange', onSafariGestureChange);
    container.removeEventListener('gestureend', onSafariGestureEnd);
  }
  resetCanvasDragCollectState();
  resizeObserver?.disconnect();
  if (rafId !== null) cancelAnimationFrame(rafId);
  if (wheelFlushRafId !== null) cancelAnimationFrame(wheelFlushRafId);
  displayCtx = null;
  cachedCheckerPattern = null;
  cachedCheckerTheme = null;
});
</script>

<template>
  <div
    ref="containerRef"
    class="absolute inset-0 overflow-hidden bg-slate-950"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <!-- Empty Welcome State: Import Background or Create Blank Artboard -->
    <div
      v-if="!editorState.hasProject"
      class="h-full w-full flex items-center justify-center py-6 transition-[padding] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      :style="welcomeSafePaddingStyle"
    >
      <div
        class="max-w-lg w-full rounded-2xl border border-slate-800 bg-slate-900/90 p-7 shadow-2xl backdrop-blur"
      >
        <div class="flex items-center gap-3 mb-3">
          <div
            class="h-11 w-11 rounded-xl bg-slate-950/80 border border-slate-800 flex items-center justify-center shrink-0 p-1.5"
          >
            <BrandLogo class="w-full h-full" />
          </div>
          <div>
            <div class="flex items-baseline gap-2">
              <h1 class="text-lg font-semibold text-slate-100 tracking-tight">PickStick</h1>
              <span class="text-xs font-medium text-slate-400">拾贴 · 素材贴图编辑器</span>
            </div>
            <p class="text-xs text-slate-400 mt-0.5">
              导入背景图片自动贴合尺寸，自由拾取抠图入库与拼贴标注（支持 Ctrl+V 粘贴）
            </p>
          </div>
        </div>

        <input
          ref="welcomeFileInputRef"
          type="file"
          accept="image/*,.svg,.pickstick.zip,.imagedit.zip"
          class="hidden"
          @change="onWelcomeFileChange"
        />

        <button
          type="button"
          class="mt-3 w-full rounded-xl border-2 border-dashed border-blue-500/40 bg-blue-500/10 hover:bg-blue-500/15 hover:border-blue-400 transition py-8 px-4 flex flex-col items-center justify-center gap-2 cursor-pointer"
          @click="welcomeFileInputRef?.click()"
        >
          <span class="text-sm font-medium text-blue-300">
            点击选择背景图片 / 拖入图片或 .pickstick.zip 工程包
          </span>
          <span class="text-xs text-slate-400">
            支持 PNG · JPG · WebP · SVG · 剪贴板粘贴
          </span>
        </button>

        <div class="mt-5 pt-5 border-t border-slate-800">
          <div class="text-xs font-medium text-slate-400 mb-2.5">或新建空白自定义画板</div>
          <div class="flex flex-wrap items-center gap-2">
            <label class="flex items-center gap-1.5 bg-slate-800/80 rounded-lg px-2.5 py-1.5 text-xs">
              <span class="text-slate-400">宽</span>
              <input
                v-model.number="blankDialog.width"
                type="number"
                min="64"
                max="8000"
                class="w-16 bg-transparent text-slate-100 focus:outline-none text-right"
              />
            </label>
            <span class="text-slate-500 text-xs">×</span>
            <label class="flex items-center gap-1.5 bg-slate-800/80 rounded-lg px-2.5 py-1.5 text-xs">
              <span class="text-slate-400">高</span>
              <input
                v-model.number="blankDialog.height"
                type="number"
                min="64"
                max="8000"
                class="w-16 bg-transparent text-slate-100 focus:outline-none text-right"
              />
            </label>
            <select
              v-model="blankDialog.bgType"
              class="bg-slate-800/80 text-slate-200 rounded-lg px-2.5 py-1.5 text-xs focus:outline-none"
            >
              <option value="solid">纯色底</option>
              <option value="transparent">透明底</option>
            </select>
            <input
              v-if="blankDialog.bgType === 'solid'"
              v-model="blankDialog.bgColor"
              type="color"
              class="h-7 w-8 rounded cursor-pointer bg-transparent border-0"
            />
            <button
              type="button"
              class="ml-auto rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-medium px-3.5 py-1.5 transition cursor-pointer"
              @click="
                initBlankProject(
                  blankDialog.width,
                  blankDialog.height,
                  blankDialog.bgType,
                  blankDialog.bgColor,
                )
              "
            >
              创建画板
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Main Interactive Canvas -->
    <canvas
      v-show="editorState.hasProject"
      ref="displayCanvasRef"
      class="block h-full w-full touch-none"
      :style="{ cursor: cursorHint }"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @dblclick="onDoubleClick"
      @contextmenu.prevent
    />

    <!-- Floating Cutout Mode HUD Bar -->
    <div
      v-if="editorState.hasProject && isCutoutTool"
      class="pointer-events-none absolute top-3 z-10 flex justify-center transition-[left,right] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      :style="overlaySafeInsetStyle"
    >
      <div
        class="pointer-events-auto flex flex-wrap items-center gap-2 rounded-xl border border-slate-700/80 bg-slate-900/95 px-3 py-2 shadow-2xl backdrop-blur max-w-full"
      >
      <!-- Target Selector -->
      <div class="flex items-center gap-1.5 text-xs border-r border-slate-700/80 pr-2.5">
        <Layers class="w-3.5 h-3.5 text-blue-400" />
        <span class="text-slate-400">抠取源:</span>
        <select
          v-model="cutoutTargetMode"
          class="bg-slate-800 text-slate-100 rounded px-2 py-0.5 text-xs focus:outline-none"
        >
          <option value="layer" :disabled="!targetCutoutImageLayer">
            {{
              targetCutoutImageLayer
                ? `图层「${targetCutoutImageLayer.name.slice(0, 12)}」`
                : '无图片图层'
            }}
          </option>
          <option value="composite">整个画板合成画面</option>
        </select>
      </div>

      <!-- Magic Wand Controls -->
      <template v-if="editorState.activeTool === 'cutout-wand'">
        <div class="flex items-center gap-2 text-xs border-r border-slate-700/80 pr-2.5">
          <Wand2 class="w-3.5 h-3.5 text-slate-400" />
          <span class="text-slate-400">容差 {{ editorState.toolDefaults.wandTolerance }}</span>
          <input
            v-model.number="editorState.toolDefaults.wandTolerance"
            type="range"
            min="1"
            max="120"
            class="w-20 accent-blue-400"
          />
          <label class="flex items-center gap-1 text-slate-300 cursor-pointer">
            <input
              v-model="editorState.toolDefaults.wandContiguous"
              type="checkbox"
              class="accent-blue-400"
            />
            <span>连通</span>
          </label>
          <span class="text-slate-500">Shift加/Alt减</span>
        </div>
      </template>

      <!-- SlimSAM Controls & Download Progress -->
      <template v-if="editorState.activeTool === 'cutout-sam'">
        <div class="flex items-center gap-2 text-xs border-r border-slate-700/80 pr-2.5">
          <Sparkles class="w-3.5 h-3.5 text-slate-400" />
          <select
            v-model="editorState.samModelSource"
            class="bg-slate-800 text-slate-200 rounded px-1.5 py-0.5 text-xs focus:outline-none"
            title="AI 模型加载源"
          >
            <option value="huggingface">HuggingFace 官方</option>
            <option value="local">本地目录 (./models/)</option>
          </select>

          <div
            v-if="samStatus.loadingModel || samStatus.encodingImage || samStatus.decodingMask"
            class="flex items-center gap-1.5 text-blue-300"
          >
            <Loader2 class="w-3.5 h-3.5 animate-spin" />
            <span>{{ samStatus.progressText || 'AI 计算中...' }}</span>
          </div>
          <span v-else-if="samStatus.errorMessage" class="text-rose-400 max-w-48 truncate" :title="samStatus.errorMessage">
            {{ samStatus.errorMessage }}
          </span>
          <span v-else class="text-slate-400">
            左键点主体(+) · 右键排除(-) · 或拉框
            <span v-if="samStatus.device" class="text-slate-400">({{ samStatus.device }})</span>
          </span>

          <button
            v-if="samPoints.length > 0 || samBox"
            type="button"
            class="text-slate-300 hover:text-slate-50 bg-slate-800 rounded px-1.5 py-0.5 cursor-pointer"
            title="重置 AI 提示点"
            @click="clearCutoutState"
          >
            <RotateCcw class="w-3.5 h-3.5" />
          </button>
        </div>
      </template>

      <!-- Polygon / Lasso hint -->
      <template v-if="editorState.activeTool === 'cutout-polygon'">
        <span class="text-xs text-slate-400 border-r border-slate-700/80 pr-2.5">
          点选加顶点 · 方向键微调顶点 · Tab切顶点 · Enter/双击闭合
        </span>
      </template>
      <template v-if="editorState.activeTool === 'cutout-lasso' || editorState.activeTool === 'cutout-rect'">
        <div class="flex items-center gap-2 text-xs border-r border-slate-700/80 pr-2.5">
          <span class="text-slate-400">羽化 {{ editorState.toolDefaults.wandFeather }}px</span>
          <input
            v-model.number="editorState.toolDefaults.wandFeather"
            type="range"
            min="0"
            max="10"
            class="w-16 accent-blue-400"
          />
          <span class="text-slate-500">Shift加/Alt减</span>
        </div>
      </template>

      <!-- Cutout Confirmation Actions -->
      <div class="flex items-center gap-1.5">
        <button
          type="button"
          :disabled="!hasActiveCutoutSelection"
          :draggable="hasActiveCutoutSelection"
          class="flex items-center gap-1 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:pointer-events-none text-white text-xs font-medium px-2.5 py-1 transition cursor-pointer"
          title="点击复制入库，或直接拖拽到左侧素材库"
          @dragstart="onCutoutDragStart"
          @click="executeCutoutExtract('copy-lib')"
        >
          <CopyPlus class="w-3.5 h-3.5" />
          <span>复制入库</span>
        </button>

        <button
          v-if="cutoutTargetMode === 'layer' && targetCutoutImageLayer && !targetCutoutImageLayer.locked"
          type="button"
          :disabled="!hasActiveCutoutSelection"
          class="flex items-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-40 disabled:pointer-events-none text-slate-100 text-xs font-medium px-2.5 py-1 transition cursor-pointer"
          title="将选区存入素材库，并把原图片对应位置挖空为透明"
          @click="executeCutoutExtract('cut-lib')"
        >
          <Scissors class="w-3.5 h-3.5" />
          <span>剪切入库(挖空)</span>
        </button>

        <button
          type="button"
          :disabled="!hasActiveCutoutSelection"
          class="flex items-center gap-1 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:pointer-events-none text-white text-xs font-medium px-2.5 py-1 transition cursor-pointer"
          title="抠出作为独立可移动新图层，同时存入当前素材库"
          @click="executeCutoutExtract('extract-layer')"
        >
          <Check class="w-3.5 h-3.5" />
          <span>拎出为新图层</span>
        </button>

        <button
          v-if="hasActiveCutoutSelection"
          type="button"
          class="p-1 rounded-lg text-slate-400 hover:text-slate-50 hover:bg-slate-800 cursor-pointer"
          title="清除选区"
          @click="clearCutoutState"
        >
          <Eraser class="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          class="p-1 rounded-lg text-slate-400 hover:text-slate-50 hover:bg-slate-800 cursor-pointer"
          title="退出选区模式"
          @click="editorState.activeTool = 'select'"
        >
          <X class="w-3.5 h-3.5" />
        </button>
      </div>
      </div>
    </div>

    <!-- Inline Vector Text Editor Popover (Compact, auto-sized, never covers text) -->
    <div
      v-if="editingTextLayer"
      class="absolute z-30 rounded-xl border border-blue-500/60 bg-slate-900/95 p-2.5 shadow-2xl backdrop-blur-md flex flex-col gap-2"
      :style="inlineEditorStyle"
      @focusout="onInlineEditorFocusOut"
    >
      <textarea
        ref="textInputRef"
        v-model="editingTextDraft"
        :rows="editingTextRows"
        class="w-full resize-none rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 text-sm leading-snug text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500/70"
        :style="{ fontFamily: formatCssFontFamily(editingTextLayer.fontFamily) }"
        placeholder="输入文字或 Emoji（Enter 换行）..."
        @input="onInlineTextChange"
        @keydown.esc.stop="commitInlineTextEditing"
        @keydown.ctrl.enter.stop="commitInlineTextEditing"
        @keydown.meta.enter.stop="commitInlineTextEditing"
      />
      <div class="flex items-center justify-between gap-2 text-[11px] text-slate-400">
        <span>Enter 换行 · Ctrl+Enter 完成</span>
        <button
          type="button"
          class="rounded-md bg-blue-600 hover:bg-blue-500 text-white px-2.5 py-0.5 text-[11px] font-medium transition cursor-pointer"
          @click="commitInlineTextEditing"
        >
          完成
        </button>
      </div>
    </div>

    <!-- Floating Drag-to-Library Collect Badge -->
    <Teleport to="body">
      <div
        v-if="canvasDragCollectState.overLibrary"
        class="pointer-events-none fixed z-50 flex items-center gap-1.5 rounded-lg border border-blue-400/70 bg-slate-900/95 px-2.5 py-1.5 text-xs font-medium text-blue-300 shadow-2xl backdrop-blur"
        :style="{
          left: `${canvasDragCollectState.clientX + 14}px`,
          top: `${canvasDragCollectState.clientY + 14}px`,
        }"
      >
        <BookmarkPlus class="w-3.5 h-3.5 shrink-0 text-blue-400" />
        <span class="max-w-44 truncate">收藏「{{ canvasDragCollectState.label }}」</span>
      </div>
    </Teleport>

    <!-- Active Endpoint Precision Keyboard Banner -->
    <div
      v-if="editorState.hasProject && primarySelectedLayer && editorState.activeHandle"
      class="absolute bottom-13 left-1/2 -translate-x-1/2 z-10 flex items-center gap-2 whitespace-nowrap rounded-full border border-slate-600/40 bg-slate-950/90 px-3 py-1 text-[11px] text-slate-300 shadow-lg backdrop-blur"
    >
      <span class="font-medium text-blue-300">
        精准控制: {{ getControlHandleLabel(editorState.activeHandle) }}
      </span>
      <span class="text-slate-400/70">方向键 1px · Shift 10px · Alt 0.2px · Tab 切换 · Esc 返回</span>
    </div>

    <!-- Bottom Zoom & Snap HUD -->
    <div
      v-if="editorState.hasProject"
      class="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 flex items-center gap-1.5 whitespace-nowrap rounded-full border border-slate-800 bg-slate-900/95 px-3 py-1 text-xs text-slate-300 shadow-lg"
    >
      <button
        type="button"
        class="px-1.5 hover:text-slate-50 cursor-pointer"
        title="缩小 (Ctrl + -)"
        @click="zoomAtViewportCenter(1 / 1.2)"
      >
        −
      </button>
      <span
        class="w-12 text-center font-mono"
        title="触控板双指捏合缩放 · 双指拖动平移 · Ctrl+滚轮缩放"
      >{{ Math.round(editorState.viewport.zoom * 100) }}%</span>
      <button
        type="button"
        class="px-1.5 hover:text-slate-50 cursor-pointer"
        title="放大 (Ctrl + +)"
        @click="zoomAtViewportCenter(1.2)"
      >
        +
      </button>
      <span class="text-slate-700">|</span>
      <button
        type="button"
        class="hover:text-blue-300 cursor-pointer px-1"
        @click="fitViewportToArtboard()"
      >
        适应窗口
      </button>
      <button
        type="button"
        class="hover:text-blue-300 cursor-pointer px-1"
        @click="
          resizeArtboard(editorState.artboard.width + 120, editorState.artboard.height + 120, 'center');
          fitViewportToArtboard();
        "
        title="画板四周快速增加 60px 留白"
      >
        +四周留白
      </button>
      <span class="text-slate-700">|</span>
      <button
        type="button"
        class="flex items-center gap-1 rounded-full px-2 py-0.5 transition cursor-pointer"
        :class="
          editorState.snapEnabled
            ? 'bg-blue-500/20 text-blue-300 border border-blue-500/40'
            : 'text-slate-500 hover:text-slate-300'
        "
        title="贴合画板边界与其他图层自动磁吸（拖拽时按住 Alt 可临时忽略）"
        @click="editorState.snapEnabled = !editorState.snapEnabled"
      >
        <Magnet class="w-3 h-3" />
        <span>磁吸</span>
      </button>
    </div>

    <!-- Drag Drop Visual Cue -->
    <div
      v-if="isDragOver"
      class="pointer-events-none absolute top-3 bottom-3 z-40 rounded-2xl border-2 border-dashed border-blue-400 bg-blue-500/10 flex items-center justify-center transition-[left,right] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      :style="overlaySafeInsetStyle"
    >
      <div class="rounded-xl bg-slate-900/95 px-5 py-3 text-sm font-medium text-blue-300 shadow-xl">
        松开鼠标放置到画布，或导入 ZIP 素材包 / 工程文件
      </div>
    </div>
  </div>
</template>
