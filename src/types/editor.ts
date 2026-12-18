export type ToolType =
  | 'select'
  | 'pan'
  | 'text'
  | 'freehand'
  | 'line'
  | 'arrow'
  | 'rect'
  | 'ellipse'
  | 'mosaic-rect'
  | 'mosaic-brush'
  | 'cutout-rect'
  | 'cutout-lasso'
  | 'cutout-polygon'
  | 'cutout-wand'
  | 'cutout-sam';

export type ControlHandleKind =
  | 'nw'
  | 'n'
  | 'ne'
  | 'e'
  | 'se'
  | 's'
  | 'sw'
  | 'w'
  | 'p1'
  | 'p2';

export interface Point {
  x: number;
  y: number;
}

export interface ArtboardConfig {
  width: number;
  height: number;
  backgroundType: 'transparent' | 'solid';
  backgroundColor: string;
}

export interface MediaResource {
  id: string;
  name: string;
  mimeType: string;
  blob: Blob;
  objectUrl: string;
  image: HTMLImageElement;
  width: number;
  height: number;
  isSvg: boolean;
}

export interface LayerBase {
  id: string;
  name: string;
  /** Center X in artboard space */
  x: number;
  /** Center Y in artboard space */
  y: number;
  width: number;
  height: number;
  /** Rotation angle in degrees */
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  opacity: number;
  visible: boolean;
  locked: boolean;
  isBackground?: boolean;
  /** True if the user manually renamed this layer (prevents auto-overwriting name) */
  customNamed?: boolean;
}

export interface ImageLayer extends LayerBase {
  type: 'image';
  resourceId: string;
  naturalWidth: number;
  naturalHeight: number;
  isSvg?: boolean;
}

export interface TextLayer extends LayerBase {
  type: 'text';
  text: string;
  fontFamily: string;
  fontSize: number;
  /** Horizontal scale factor relative to natural measured text width (default 1) */
  scaleX?: number;
  /** Vertical scale factor relative to natural measured text height (default 1) */
  scaleY?: number;
  fontWeight: 'normal' | 'bold';
  fontStyle: 'normal' | 'italic';
  textAlign: 'left' | 'center' | 'right';
  color: string;
  strokeColor: string;
  strokeWidth: number;
  bgEnabled: boolean;
  bgColor: string;
  bgPadding: number;
  bgRadius: number;
}

export interface BoxShapeLayer extends LayerBase {
  type: 'rect' | 'ellipse';
  strokeColor: string;
  strokeWidth: number;
  strokeStyle: 'solid' | 'dashed';
  fillEnabled: boolean;
  fillColor: string;
  cornerRadius: number;
}

export interface LineShapeLayer extends LayerBase {
  type: 'line' | 'arrow';
  /** Start and end points relative to layer center (x, y) */
  p1: Point;
  p2: Point;
  strokeColor: string;
  strokeWidth: number;
  strokeStyle: 'solid' | 'dashed';
  arrowHead: 'end' | 'both';
}

export interface FreehandLayer extends LayerBase {
  type: 'freehand';
  /** Points normalized around local center (0,0) relative to baseWidth/baseHeight */
  points: Point[];
  baseWidth: number;
  baseHeight: number;
  strokeColor: string;
  strokeWidth: number;
  strokeStyle: 'solid' | 'dashed';
}

export type MosaicMode = 'pixelate' | 'blur' | 'solid';

export interface MosaicLayer extends LayerBase {
  type: 'mosaic';
  mode: MosaicMode;
  /** Block size in px (for pixelate) or blur radius in px (for blur) */
  intensity: number;
  /** Anti-restoration random perturbation strength 0..100 (spatial shuffle + color/phase jitter) */
  privacyJitter?: number;
  /** Per-layer cryptographic random seed for deterministic, flicker-free privacy perturbation */
  privacySeed?: number;
  /** Opaque redaction fill color when mode === 'solid' */
  solidColor?: string;
  maskKind: 'rect' | 'brush';
  /** Only used when maskKind === 'brush' */
  points?: Point[];
  brushSize?: number;
  baseWidth?: number;
  baseHeight?: number;
}

export type EditorLayer =
  | ImageLayer
  | TextLayer
  | BoxShapeLayer
  | LineShapeLayer
  | FreehandLayer
  | MosaicLayer;

export type AssetKind = 'bitmap' | 'svg' | 'text' | 'vector';

export interface AssetItem {
  id: string;
  name: string;
  kind: AssetKind;
  /** Preview URL (objectUrl or dataUrl) */
  thumbnailUrl: string;
  width: number;
  height: number;
  /** Present for bitmap & svg assets */
  resourceId?: string;
  /** Present for text / vector shape preset assets */
  templateLayer?: Omit<EditorLayer, 'id' | 'x' | 'y'>;
}

export interface AssetLibrary {
  id: string;
  name: string;
  items: AssetItem[];
}

export interface SamPromptPoint {
  x: number; // in target image pixel coordinates
  y: number;
  label: 1 | 0; // 1 = positive (include), 0 = negative (exclude)
}

export type SamModelSource = 'huggingface' | 'local';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export interface ToolDefaults {
  strokeColor: string;
  strokeWidth: number;
  strokeStyle: 'solid' | 'dashed';
  fillEnabled: boolean;
  fillColor: string;
  arrowHead: 'end' | 'both';
  fontFamily: string;
  fontSize: number;
  fontWeight: 'normal' | 'bold';
  textColor: string;
  textStrokeColor: string;
  textStrokeWidth: number;
  textBgEnabled: boolean;
  textBgColor: string;
  mosaicMode: MosaicMode;
  mosaicIntensity: number;
  mosaicBrushSize: number;
  mosaicPrivacyJitter: number;
  mosaicSolidColor: string;
  wandTolerance: number;
  wandContiguous: boolean;
  wandFeather: number;
}
