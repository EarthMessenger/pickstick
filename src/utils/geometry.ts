import type { EditorLayer, Point, TextLayer } from '@/types/editor';

export const DEG_TO_RAD = Math.PI / 180;
export const RAD_TO_DEG = 180 / Math.PI;

export function rotatePoint(p: Point, angleDeg: number): Point {
  const rad = angleDeg * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: p.x * cos - p.y * sin,
    y: p.x * sin + p.y * cos,
  };
}

/** Convert artboard world coordinates to layer's local space (unrotated, unflipped, centered at 0,0) */
export function worldToLayerLocal(world: Point, layer: EditorLayer): Point {
  const dx = world.x - layer.x;
  const dy = world.y - layer.y;
  const unrotated = rotatePoint({ x: dx, y: dy }, -layer.rotation);
  return {
    x: unrotated.x * (layer.flipX ? -1 : 1),
    y: unrotated.y * (layer.flipY ? -1 : 1),
  };
}

/** Convert layer's local space coordinates back to artboard world space */
export function layerLocalToWorld(local: Point, layer: EditorLayer): Point {
  const flipped = {
    x: local.x * (layer.flipX ? -1 : 1),
    y: local.y * (layer.flipY ? -1 : 1),
  };
  const rotated = rotatePoint(flipped, layer.rotation);
  return {
    x: layer.x + rotated.x,
    y: layer.y + rotated.y,
  };
}

/** Convert world coordinates to layer's unrotated frame (after flip or before flip — here unrotated frame for resize handles) */
export function worldToLayerRotatedFrame(world: Point, layer: EditorLayer): Point {
  return rotatePoint({ x: world.x - layer.x, y: world.y - layer.y }, -layer.rotation);
}

export function layerRotatedFrameToWorld(framePt: Point, layer: EditorLayer): Point {
  const r = rotatePoint(framePt, layer.rotation);
  return { x: layer.x + r.x, y: layer.y + r.y };
}

export function distanceToSegment(p: Point, a: Point, b: Point): number {
  const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
  if (l2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / l2;
  t = Math.max(0, Math.min(1, t));
  const projX = a.x + t * (b.x - a.x);
  const projY = a.y + t * (b.y - a.y);
  return Math.hypot(p.x - projX, p.y - projY);
}

export interface FontPreset {
  id: string;
  label: string;
  value: string;
}

export const FONT_PRESETS: FontPreset[] = [
  {
    id: 'sans',
    label: '默认黑体',
    value: 'PingFang SC, Microsoft YaHei, Noto Sans CJK SC, sans-serif',
  },
  {
    id: 'serif',
    label: '衬线宋体',
    value: 'Songti SC, SimSun, Noto Serif CJK SC, DejaVu Serif, serif',
  },
  {
    id: 'kai',
    label: '楷体手写',
    value: 'KaiTi, Kaiti SC, STKaiti, LXGW WenKai, cursive',
  },
  {
    id: 'mono',
    label: '等宽代码',
    value: 'JetBrains Mono, Fira Code, Consolas, DejaVu Sans Mono, monospace',
  },
];

const GENERIC_FONT_FAMILIES = new Set([
  'sans-serif',
  'serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'ui-rounded',
  'emoji',
  'math',
  'fangsong',
]);

const EMOJI_FALLBACK_FONTS = [
  'Apple Color Emoji',
  'Segoe UI Emoji',
  'Noto Color Emoji',
];

function parseFontFamilyTokens(rawFontFamily: string): string[] {
  const cleaned = (rawFontFamily || '')
    .replace(/^\s*font-family\s*:\s*/i, '')
    .replace(/;+\s*$/, '')
    .trim();
  if (!cleaned) return [];
  return cleaned
    .split(',')
    .map((part) => part.trim().replace(/^['"]+|['"]+$/g, '').trim())
    .filter(Boolean);
}

/**
 * Normalizes any user-entered font family string into a valid CSS font-family list
 * with proper quoting and OS color-emoji fallback.
 */
export function formatCssFontFamily(rawFontFamily: string): string {
  const tokens = parseFontFamilyTokens(rawFontFamily);
  const formatted: string[] = [];
  let hasGeneric = false;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (GENERIC_FONT_FAMILIES.has(lower)) {
      formatted.push(lower);
      hasGeneric = true;
    } else {
      const escaped = token.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      formatted.push(`"${escaped}"`);
    }
  }

  if (!hasGeneric) {
    formatted.push('sans-serif');
  }

  const existingLower = new Set(tokens.map((t) => t.toLowerCase()));
  for (const emojiFont of EMOJI_FALLBACK_FONTS) {
    if (!existingLower.has(emojiFont.toLowerCase())) {
      formatted.push(`"${emojiFont}"`);
    }
  }

  return formatted.join(', ');
}

let measureCtx: CanvasRenderingContext2D | null = null;
function getMeasureContext(): CanvasRenderingContext2D {
  if (!measureCtx) {
    const c = document.createElement('canvas');
    measureCtx = c.getContext('2d')!;
  }
  return measureCtx;
}

const singleFontDetectCache = new Map<string, boolean>();

function isSingleFontInstalled(fontName: string): boolean {
  const key = fontName.toLowerCase();
  const cached = singleFontDetectCache.get(key);
  if (cached !== undefined) return cached;

  const ctx = getMeasureContext();
  const sample = 'mmmmmmlli01永国Wg';
  const baselines = ['monospace', 'serif', 'sans-serif'] as const;
  const escaped = fontName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  let matched = false;
  for (const base of baselines) {
    ctx.font = `normal normal 72px ${base}`;
    const baseM = ctx.measureText(sample);
    ctx.font = `normal normal 72px "${escaped}", ${base}`;
    const testM = ctx.measureText(sample);

    if (
      Math.abs(testM.width - baseM.width) > 0.05 ||
      Math.abs((testM.actualBoundingBoxAscent ?? 0) - (baseM.actualBoundingBoxAscent ?? 0)) > 0.05 ||
      Math.abs((testM.actualBoundingBoxDescent ?? 0) - (baseM.actualBoundingBoxDescent ?? 0)) > 0.05
    ) {
      matched = true;
      break;
    }
  }

  singleFontDetectCache.set(key, matched);
  return matched;
}

/**
 * Checks whether a user-entered font family matches an installed local system font.
 * Returns 'generic' for empty/generic/built-in preset stacks so only custom inputs show status.
 */
export function checkFontAvailableOnSystem(
  rawFontFamily: string,
): 'generic' | 'matched' | 'missing' {
  const trimmed = (rawFontFamily || '').trim();
  if (!trimmed) return 'generic';
  if (FONT_PRESETS.some((p) => p.value.toLowerCase() === trimmed.toLowerCase())) {
    return 'generic';
  }

  const tokens = parseFontFamilyTokens(trimmed).filter(
    (t) => !GENERIC_FONT_FAMILIES.has(t.toLowerCase()),
  );
  if (tokens.length === 0) return 'generic';

  for (const token of tokens) {
    if (isSingleFontInstalled(token)) {
      return 'matched';
    }
  }
  return 'missing';
}

export function buildTextFontString(
  layer: Pick<TextLayer, 'fontStyle' | 'fontWeight' | 'fontSize' | 'fontFamily'>,
): string {
  return `${layer.fontStyle} ${layer.fontWeight} ${Math.max(8, layer.fontSize)}px ${formatCssFontFamily(layer.fontFamily)}`;
}

export function measureTextLayerDimensions(
  layer: Pick<
    TextLayer,
    'text' | 'fontFamily' | 'fontSize' | 'fontWeight' | 'fontStyle' | 'bgEnabled' | 'bgPadding' | 'strokeWidth'
  >,
): { width: number; height: number } {
  const ctx = getMeasureContext();
  ctx.font = buildTextFontString(layer);
  const lines = (layer.text || ' ').split('\n');
  const lineHeight = layer.fontSize * 1.28;
  let maxLineW = 16;
  for (const line of lines) {
    const m = ctx.measureText(line || ' ');
    const actualW = (m.actualBoundingBoxLeft ?? 0) + (m.actualBoundingBoxRight ?? 0);
    const lineW = Math.max(m.width, actualW);
    if (lineW > maxLineW) maxLineW = lineW;
  }
  const pad = layer.bgEnabled ? layer.bgPadding * 2 : 12;
  const strokeExtra = layer.strokeWidth * 2;
  return {
    width: Math.ceil(maxLineW + pad + strokeExtra),
    height: Math.ceil(lines.length * lineHeight + pad + strokeExtra),
  };
}

export function getLayerWorldAABB(layer: EditorLayer): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  const hw = layer.width / 2;
  const hh = layer.height / 2;
  const corners = [
    layerRotatedFrameToWorld({ x: -hw, y: -hh }, layer),
    layerRotatedFrameToWorld({ x: hw, y: -hh }, layer),
    layerRotatedFrameToWorld({ x: hw, y: hh }, layer),
    layerRotatedFrameToWorld({ x: -hw, y: hh }, layer),
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of corners) {
    if (c.x < minX) minX = c.x;
    if (c.y < minY) minY = c.y;
    if (c.x > maxX) maxX = c.x;
    if (c.y > maxY) maxY = c.y;
  }
  return { minX, minY, maxX, maxY };
}
