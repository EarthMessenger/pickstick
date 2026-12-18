import type {
  ArtboardConfig,
  BoxShapeLayer,
  EditorLayer,
  FreehandLayer,
  ImageLayer,
  LineShapeLayer,
  MosaicLayer,
  Point,
  TextLayer,
} from '@/types/editor';
import { getResource } from '@/store/resources';
import {
  buildTextFontString,
  DEG_TO_RAD,
  distanceToSegment,
  getLayerWorldAABB,
  measureTextLayerDimensions,
  worldToLayerLocal,
} from '@/utils/geometry';

// Pooled scratch canvases for real-time Mosaic & Gaussian Blur masks
let smallScratch: HTMLCanvasElement | null = null;
let scrambleScratch: HTMLCanvasElement | null = null;
let effectScratch: HTMLCanvasElement | null = null;
let maskScratch: HTMLCanvasElement | null = null;

function ensureScratchCanvas(
  existing: HTMLCanvasElement | null,
  w: number,
  h: number,
): HTMLCanvasElement {
  const canvas = existing ?? document.createElement('canvas');
  if (canvas.width < w) canvas.width = Math.max(w, 64);
  if (canvas.height < h) canvas.height = Math.max(h, 64);
  return canvas;
}

/** Fast deterministic 32-bit integer mixing (splitmix-style) for world-locked privacy PRNG */
function hash2(a: number, b: number): number {
  let h = (Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b ^ 0xc2b2ae35, 0x27d4eb2d)) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39) >>> 0;
  h ^= h >>> 15;
  return h >>> 0;
}

function hash3(seed: number, x: number, y: number): number {
  return hash2(hash2(seed, x | 0), y | 0);
}

function makeMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Applies anti-restoration spatial permutation + coarse quantization + luminance/chroma jitter
 * onto a downsampled cell grid, defeating Depix exact-block lookup and disrupting AI spatial cues.
 */
function perturbMosaicGrid(
  ctx: CanvasRenderingContext2D,
  sw: number,
  sh: number,
  seed: number,
  gxStart: number,
  gyStart: number,
  j: number,
) {
  const imgData = ctx.getImageData(0, 0, sw, sh);
  const dst = imgData.data;
  const src = new Uint8ClampedArray(dst);

  const opaqueCells: number[] = [];
  for (let i = 0; i < sw * sh; i++) {
    if (src[i * 4 + 3] > 16) {
      opaqueCells.push(i);
    }
  }
  if (opaqueCells.length === 0) return;

  const localRad = Math.max(1, Math.round(1 + j * 3));
  const pGlobal = 0.35 * j * j;
  const qStep = Math.max(1, Math.round(4 + 18 * j));
  const lumAmp = 16 + 56 * j;
  const chromaAmp = 8 + 26 * j;

  for (let cy = 0; cy < sh; cy++) {
    for (let cx = 0; cx < sw; cx++) {
      const dstCellIdx = cy * sw + cx;
      const dstOff = dstCellIdx * 4;
      const origA = src[dstOff + 3];
      if (origA === 0) continue;

      const rng = makeMulberry32(hash3(seed, gxStart + cx, gyStart + cy));

      let srcCellIdx = dstCellIdx;
      if (rng() < pGlobal) {
        srcCellIdx = opaqueCells[Math.floor(rng() * opaqueCells.length)];
      } else {
        const dx = Math.round((rng() * 2 - 1) * localRad);
        const dy = Math.round((rng() * 2 - 1) * localRad);
        const sx = Math.max(0, Math.min(sw - 1, cx + dx));
        const sy = Math.max(0, Math.min(sh - 1, cy + dy));
        const candIdx = sy * sw + sx;
        if (src[candIdx * 4 + 3] > 16) {
          srcCellIdx = candIdx;
        }
      }

      const srcOff = srcCellIdx * 4;
      const lumShift = (rng() * 2 - 1) * lumAmp;

      const rQ = Math.round(src[srcOff] / qStep) * qStep;
      const gQ = Math.round(src[srcOff + 1] / qStep) * qStep;
      const bQ = Math.round(src[srcOff + 2] / qStep) * qStep;

      const r = rQ + lumShift + (rng() * 2 - 1) * chromaAmp;
      const g = gQ + lumShift + (rng() * 2 - 1) * chromaAmp;
      const b = bQ + lumShift + (rng() * 2 - 1) * chromaAmp;

      dst[dstOff] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
      dst[dstOff + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
      dst[dstOff + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
      dst[dstOff + 3] = origA;
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.max(0, Math.min(r, Math.min(w, h) / 2));
  ctx.beginPath();
  if (radius === 0) {
    ctx.rect(x, y, w, h);
  } else {
    ctx.roundRect(x, y, w, h, radius);
  }
}

function applyDash(ctx: CanvasRenderingContext2D, style: 'solid' | 'dashed', strokeWidth: number) {
  if (style === 'dashed') {
    const dash = Math.max(6, strokeWidth * 2.5);
    const gap = Math.max(4, strokeWidth * 1.6);
    ctx.setLineDash([dash, gap]);
  } else {
    ctx.setLineDash([]);
  }
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  from: Point,
  to: Point,
  strokeWidth: number,
  color: string,
) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const headLen = Math.max(12, strokeWidth * 3.6);
  const wingAngle = Math.PI / 6.5;

  ctx.save();
  ctx.setLineDash([]);
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(1.5, strokeWidth);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(
    to.x - headLen * Math.cos(angle - wingAngle),
    to.y - headLen * Math.sin(angle - wingAngle),
  );
  ctx.lineTo(
    to.x - headLen * 0.72 * Math.cos(angle),
    to.y - headLen * 0.72 * Math.sin(angle),
  );
  ctx.lineTo(
    to.x - headLen * Math.cos(angle + wingAngle),
    to.y - headLen * Math.sin(angle + wingAngle),
  );
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function drawSmoothPolyline(ctx: CanvasRenderingContext2D, pts: Point[]) {
  if (pts.length === 0) return;
  ctx.beginPath();
  if (pts.length === 1) {
    ctx.arc(pts[0].x, pts[0].y, 0.5, 0, Math.PI * 2);
    return;
  }
  ctx.moveTo(pts[0].x, pts[0].y);
  if (pts.length === 2) {
    ctx.lineTo(pts[1].x, pts[1].y);
    return;
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const midX = (pts[i].x + pts[i + 1].x) / 2;
    const midY = (pts[i].y + pts[i + 1].y) / 2;
    ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last.x, last.y);
}

/** Draws a single non-mosaic layer assuming ctx is already positioned at layer local origin (0,0) */
export function drawNonMosaicLayerLocal(
  ctx: CanvasRenderingContext2D,
  layer: Exclude<EditorLayer, MosaicLayer>,
) {
  switch (layer.type) {
    case 'image': {
      const imgLayer = layer as ImageLayer;
      const res = getResource(imgLayer.resourceId);
      if (res) {
        ctx.drawImage(
          res.image,
          -imgLayer.width / 2,
          -imgLayer.height / 2,
          imgLayer.width,
          imgLayer.height,
        );
      }
      break;
    }

    case 'text': {
      const t = layer as TextLayer;
      if (t.bgEnabled) {
        drawRoundedRectPath(
          ctx,
          -t.width / 2,
          -t.height / 2,
          t.width,
          t.height,
          t.bgRadius,
        );
        ctx.fillStyle = t.bgColor;
        ctx.fill();
      }

      const nat = measureTextLayerDimensions(t);
      const sx = nat.width > 0 ? t.width / nat.width : 1;
      const sy = nat.height > 0 ? t.height / nat.height : 1;

      ctx.save();
      ctx.scale(sx, sy);
      ctx.font = buildTextFontString(t);
      ctx.textBaseline = 'middle';
      ctx.textAlign = t.textAlign;

      const lines = (t.text || '').split('\n');
      const lineHeight = t.fontSize * 1.28;
      const totalTextH = lines.length * lineHeight;
      const startY = -totalTextH / 2 + lineHeight / 2;
      const pad = t.bgEnabled ? t.bgPadding : 6;

      let anchorX = 0;
      if (t.textAlign === 'left') anchorX = -nat.width / 2 + pad + t.strokeWidth;
      else if (t.textAlign === 'right') anchorX = nat.width / 2 - pad - t.strokeWidth;

      for (let i = 0; i < lines.length; i++) {
        const ly = startY + i * lineHeight;
        const lineText = lines[i];
        if (!lineText) continue;
        if (t.strokeWidth > 0) {
          ctx.lineJoin = 'round';
          ctx.miterLimit = 2;
          ctx.lineWidth = t.strokeWidth * 2;
          ctx.strokeStyle = t.strokeColor;
          ctx.strokeText(lineText, anchorX, ly);
        }
        ctx.fillStyle = t.color;
        ctx.fillText(lineText, anchorX, ly);
      }
      ctx.restore();
      break;
    }

    case 'rect': {
      const box = layer as BoxShapeLayer;
      drawRoundedRectPath(
        ctx,
        -box.width / 2,
        -box.height / 2,
        box.width,
        box.height,
        box.cornerRadius,
      );
      if (box.fillEnabled) {
        ctx.fillStyle = box.fillColor;
        ctx.fill();
      }
      if (box.strokeWidth > 0) {
        applyDash(ctx, box.strokeStyle, box.strokeWidth);
        ctx.strokeStyle = box.strokeColor;
        ctx.lineWidth = box.strokeWidth;
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
      break;
    }

    case 'ellipse': {
      const ell = layer as BoxShapeLayer;
      ctx.beginPath();
      ctx.ellipse(0, 0, Math.max(1, ell.width / 2), Math.max(1, ell.height / 2), 0, 0, Math.PI * 2);
      if (ell.fillEnabled) {
        ctx.fillStyle = ell.fillColor;
        ctx.fill();
      }
      if (ell.strokeWidth > 0) {
        applyDash(ctx, ell.strokeStyle, ell.strokeWidth);
        ctx.strokeStyle = ell.strokeColor;
        ctx.lineWidth = ell.strokeWidth;
        ctx.stroke();
      }
      break;
    }

    case 'line':
    case 'arrow': {
      const ln = layer as LineShapeLayer;
      ctx.beginPath();
      ctx.moveTo(ln.p1.x, ln.p1.y);
      ctx.lineTo(ln.p2.x, ln.p2.y);
      applyDash(ctx, ln.strokeStyle, ln.strokeWidth);
      ctx.strokeStyle = ln.strokeColor;
      ctx.lineWidth = Math.max(1, ln.strokeWidth);
      ctx.lineCap = 'round';
      ctx.stroke();

      if (ln.type === 'arrow') {
        drawArrowHead(ctx, ln.p1, ln.p2, ln.strokeWidth, ln.strokeColor);
        if (ln.arrowHead === 'both') {
          drawArrowHead(ctx, ln.p2, ln.p1, ln.strokeWidth, ln.strokeColor);
        }
      }
      break;
    }

    case 'freehand': {
      const fh = layer as FreehandLayer;
      if (fh.points.length === 0) break;
      const sx = fh.baseWidth > 0 ? fh.width / fh.baseWidth : 1;
      const sy = fh.baseHeight > 0 ? fh.height / fh.baseHeight : 1;
      const scaledPts = fh.points.map((p) => ({ x: p.x * sx, y: p.y * sy }));
      drawSmoothPolyline(ctx, scaledPts);
      applyDash(ctx, fh.strokeStyle, fh.strokeWidth);
      ctx.strokeStyle = fh.strokeColor;
      ctx.lineWidth = Math.max(1, fh.strokeWidth);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (fh.points.length === 1) {
        ctx.fillStyle = fh.strokeColor;
        ctx.fill();
      } else {
        ctx.stroke();
      }
      break;
    }
  }
}

function renderMosaicLayerOnComposite(
  compCanvas: HTMLCanvasElement,
  compCtx: CanvasRenderingContext2D,
  layer: MosaicLayer,
  artboard: ArtboardConfig,
  scale: number,
) {
  const W = compCanvas.width;
  const H = compCanvas.height;
  if (W <= 0 || H <= 0) return;

  const aabb = getLayerWorldAABB(layer);
  const extraWorld =
    layer.maskKind === 'brush' ? (layer.brushSize ?? 24) * 1.2 + 4 : 4;

  const rx0 = Math.max(0, Math.floor((aabb.minX - extraWorld) * scale));
  const ry0 = Math.max(0, Math.floor((aabb.minY - extraWorld) * scale));
  const rx2 = Math.min(W, Math.ceil((aabb.maxX + extraWorld) * scale));
  const ry2 = Math.min(H, Math.ceil((aabb.maxY + extraWorld) * scale));

  if (rx2 - rx0 <= 1 || ry2 - ry0 <= 1) return;

  const j = Math.max(0, Math.min(1, (layer.privacyJitter ?? 0) / 100));
  const seed = (layer.privacySeed ?? 1337) >>> 0;

  let effX = rx0;
  let effY = ry0;
  let effW = rx2 - rx0;
  let effH = ry2 - ry0;

  if (layer.mode === 'solid') {
    effectScratch = ensureScratchCanvas(effectScratch, effW, effH);
    const effectCtx = effectScratch.getContext('2d')!;
    effectCtx.setTransform(1, 0, 0, 1, 0, 0);
    effectCtx.filter = 'none';
    effectCtx.globalCompositeOperation = 'source-over';
    effectCtx.fillStyle = layer.solidColor || '#161616';
    effectCtx.fillRect(0, 0, effW, effH);
  } else if (layer.mode === 'pixelate') {
    const blockPx = Math.max(2, Math.round(layer.intensity * scale));
    const phaseX =
      j > 0 ? Math.floor(((hash2(seed, 0x9e3779b1) >>> 0) / 0x100000000) * blockPx) : 0;
    const phaseY =
      j > 0 ? Math.floor(((hash2(seed, 0x85ebca77) >>> 0) / 0x100000000) * blockPx) : 0;

    // World-locked grid with optional secret sub-block phase offset (zero swim when dragging!)
    const gxStart = Math.floor((rx0 - phaseX) / blockPx);
    const gyStart = Math.floor((ry0 - phaseY) / blockPx);
    const gxEnd = Math.ceil((rx2 - phaseX) / blockPx);
    const gyEnd = Math.ceil((ry2 - phaseY) / blockPx);
    const sw = Math.max(1, gxEnd - gxStart);
    const sh = Math.max(1, gyEnd - gyStart);

    effX = gxStart * blockPx + phaseX;
    effY = gyStart * blockPx + phaseY;
    effW = sw * blockPx;
    effH = sh * blockPx;

    scrambleScratch = ensureScratchCanvas(scrambleScratch, sw, sh);
    const scrambleCtx = scrambleScratch.getContext('2d', { willReadFrequently: true })!;
    scrambleCtx.setTransform(1, 0, 0, 1, 0, 0);
    scrambleCtx.imageSmoothingEnabled = true;
    scrambleCtx.clearRect(0, 0, sw, sh);
    if (artboard.backgroundType === 'solid') {
      scrambleCtx.fillStyle = artboard.backgroundColor;
      scrambleCtx.fillRect(0, 0, sw, sh);
    }

    const srcX = Math.max(0, effX);
    const srcY = Math.max(0, effY);
    const srcX2 = Math.min(W, effX + effW);
    const srcY2 = Math.min(H, effY + effH);
    if (srcX2 > srcX && srcY2 > srcY) {
      scrambleCtx.drawImage(
        compCanvas,
        srcX,
        srcY,
        srcX2 - srcX,
        srcY2 - srcY,
        (srcX - effX) / blockPx,
        (srcY - effY) / blockPx,
        (srcX2 - srcX) / blockPx,
        (srcY2 - srcY) / blockPx,
      );
    }

    if (j > 0) {
      perturbMosaicGrid(scrambleCtx, sw, sh, seed, gxStart, gyStart, j);
    }

    effectScratch = ensureScratchCanvas(effectScratch, effW, effH);
    const effectCtx = effectScratch.getContext('2d')!;
    effectCtx.setTransform(1, 0, 0, 1, 0, 0);
    effectCtx.filter = 'none';
    effectCtx.globalCompositeOperation = 'source-over';
    effectCtx.clearRect(0, 0, effW, effH);
    effectCtx.imageSmoothingEnabled = false;
    effectCtx.drawImage(scrambleScratch, 0, 0, sw, sh, 0, 0, effW, effH);
    effectCtx.imageSmoothingEnabled = true;
  } else {
    // Gaussian blur with padded source sampling + pre-blur spatial scrambling when privacyJitter > 0
    const blurPx = Math.max(1, layer.intensity * scale);
    const pad = Math.ceil(blurPx * 2.2);
    const pw = effW + pad * 2;
    const ph = effH + pad * 2;
    smallScratch = ensureScratchCanvas(smallScratch, pw, ph);
    const padCtx = smallScratch.getContext('2d')!;
    padCtx.setTransform(1, 0, 0, 1, 0, 0);
    padCtx.clearRect(0, 0, pw, ph);
    if (artboard.backgroundType === 'solid') {
      padCtx.fillStyle = artboard.backgroundColor;
      padCtx.fillRect(0, 0, pw, ph);
    }
    const sx = Math.max(0, effX - pad);
    const sy = Math.max(0, effY - pad);
    const sx2 = Math.min(W, effX + effW + pad);
    const sy2 = Math.min(H, effY + effH + pad);
    padCtx.drawImage(
      compCanvas,
      sx,
      sy,
      sx2 - sx,
      sy2 - sy,
      sx - (effX - pad),
      sy - (effY - pad),
      sx2 - sx,
      sy2 - sy,
    );

    if (j > 0) {
      const cellPx = Math.max(4, Math.round(Math.max(6, blurPx) * (0.45 + 0.55 * j)));
      const gw = Math.max(1, Math.ceil(effW / cellPx));
      const gh = Math.max(1, Math.ceil(effH / cellPx));
      const gxStart = Math.floor(effX / cellPx);
      const gyStart = Math.floor(effY / cellPx);

      scrambleScratch = ensureScratchCanvas(scrambleScratch, gw, gh);
      const scrambleCtx = scrambleScratch.getContext('2d', { willReadFrequently: true })!;
      scrambleCtx.setTransform(1, 0, 0, 1, 0, 0);
      scrambleCtx.imageSmoothingEnabled = true;
      scrambleCtx.clearRect(0, 0, gw, gh);
      scrambleCtx.drawImage(smallScratch, pad, pad, effW, effH, 0, 0, gw, gh);

      perturbMosaicGrid(scrambleCtx, gw, gh, seed, gxStart, gyStart, j);

      padCtx.imageSmoothingEnabled = true;
      padCtx.drawImage(scrambleScratch, 0, 0, gw, gh, pad, pad, effW, effH);
    }

    effectScratch = ensureScratchCanvas(effectScratch, effW, effH);
    const effectCtx = effectScratch.getContext('2d')!;
    effectCtx.setTransform(1, 0, 0, 1, 0, 0);
    effectCtx.globalCompositeOperation = 'source-over';
    effectCtx.clearRect(0, 0, effW, effH);
    effectCtx.filter = `blur(${blurPx}px)`;
    effectCtx.drawImage(smallScratch, 0, 0, pw, ph, -pad, -pad, pw, ph);
    effectCtx.filter = 'none';
  }

  if (layer.maskKind === 'rect') {
    compCtx.save();
    compCtx.globalAlpha = layer.opacity;
    compCtx.scale(scale, scale);
    compCtx.translate(layer.x, layer.y);
    compCtx.rotate(layer.rotation * DEG_TO_RAD);
    compCtx.scale(layer.flipX ? -1 : 1, layer.flipY ? -1 : 1);
    compCtx.beginPath();
    compCtx.rect(-layer.width / 2, -layer.height / 2, layer.width, layer.height);
    compCtx.clip();

    compCtx.setTransform(1, 0, 0, 1, 0, 0);
    compCtx.drawImage(effectScratch!, 0, 0, effW, effH, effX, effY, effW, effH);
    compCtx.restore();
  } else if (layer.maskKind === 'brush' && layer.points && layer.points.length > 0) {
    maskScratch = ensureScratchCanvas(maskScratch, effW, effH);
    const maskCtx = maskScratch.getContext('2d')!;
    maskCtx.setTransform(1, 0, 0, 1, 0, 0);
    maskCtx.globalCompositeOperation = 'source-over';
    maskCtx.clearRect(0, 0, effW, effH);

    maskCtx.save();
    maskCtx.translate(-effX, -effY);
    maskCtx.scale(scale, scale);
    maskCtx.translate(layer.x, layer.y);
    maskCtx.rotate(layer.rotation * DEG_TO_RAD);
    maskCtx.scale(layer.flipX ? -1 : 1, layer.flipY ? -1 : 1);

    const bw = layer.baseWidth && layer.baseWidth > 0 ? layer.baseWidth : layer.width;
    const bh = layer.baseHeight && layer.baseHeight > 0 ? layer.baseHeight : layer.height;
    const sx = bw > 0 ? layer.width / bw : 1;
    const sy = bh > 0 ? layer.height / bh : 1;
    const scaledPts = layer.points.map((p) => ({ x: p.x * sx, y: p.y * sy }));

    drawSmoothPolyline(maskCtx, scaledPts);
    const brushW = (layer.brushSize ?? 28) * ((Math.abs(sx) + Math.abs(sy)) / 2);
    maskCtx.strokeStyle = '#ffffff';
    maskCtx.fillStyle = '#ffffff';
    maskCtx.lineWidth = Math.max(2, brushW);
    maskCtx.lineCap = 'round';
    maskCtx.lineJoin = 'round';
    if (scaledPts.length === 1) {
      maskCtx.beginPath();
      maskCtx.arc(scaledPts[0].x, scaledPts[0].y, Math.max(2, brushW / 2), 0, Math.PI * 2);
      maskCtx.fill();
    } else {
      maskCtx.stroke();
    }
    maskCtx.restore();

    maskCtx.globalCompositeOperation = 'source-in';
    maskCtx.drawImage(effectScratch!, 0, 0, effW, effH, 0, 0, effW, effH);
    maskCtx.globalCompositeOperation = 'source-over';

    compCtx.save();
    compCtx.globalAlpha = layer.opacity;
    compCtx.drawImage(maskScratch, 0, 0, effW, effH, effX, effY, effW, effH);
    compCtx.restore();
  }
}

export interface CompositeRenderOptions {
  scale?: number;
  /** Force solid fallback background (e.g. when exporting JPEG) */
  forceSolidBackground?: string;
}

/** Renders the complete Artboard and all visible layers onto targetCanvas */
export function renderArtboardComposite(
  targetCanvas: HTMLCanvasElement,
  artboard: ArtboardConfig,
  layers: EditorLayer[],
  options: CompositeRenderOptions = {},
) {
  const scale = options.scale ?? 1;
  const W = Math.max(1, Math.round(artboard.width * scale));
  const H = Math.max(1, Math.round(artboard.height * scale));

  if (targetCanvas.width !== W) targetCanvas.width = W;
  if (targetCanvas.height !== H) targetCanvas.height = H;

  const ctx = targetCanvas.getContext('2d')!;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, W, H);

  if (options.forceSolidBackground) {
    ctx.fillStyle = options.forceSolidBackground;
    ctx.fillRect(0, 0, W, H);
  } else if (artboard.backgroundType === 'solid') {
    ctx.fillStyle = artboard.backgroundColor;
    ctx.fillRect(0, 0, W, H);
  }

  for (const layer of layers) {
    if (!layer.visible || layer.opacity <= 0) continue;

    if (layer.type === 'mosaic') {
      renderMosaicLayerOnComposite(targetCanvas, ctx, layer, artboard, scale);
      continue;
    }

    ctx.save();
    ctx.globalAlpha = layer.opacity;
    ctx.scale(scale, scale);
    ctx.translate(layer.x, layer.y);
    ctx.rotate(layer.rotation * DEG_TO_RAD);
    ctx.scale(layer.flipX ? -1 : 1, layer.flipY ? -1 : 1);
    drawNonMosaicLayerLocal(ctx, layer);
    ctx.restore();
  }
}

/** Generates a crisp thumbnail data URL for any vector/text layer saved into an Asset Library */
export function renderLayerThumbnailDataUrl(layer: EditorLayer, thumbSize = 144): string {
  const canvas = document.createElement('canvas');
  canvas.width = thumbSize;
  canvas.height = thumbSize;
  const ctx = canvas.getContext('2d')!;

  if (layer.type === 'mosaic') {
    // Stylized checkerboard mosaic icon for mosaic asset if ever needed
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(24, 24, thumbSize - 48, thumbSize - 48);
    return canvas.toDataURL('image/png');
  }

  const extra = 'strokeWidth' in layer ? (layer.strokeWidth || 0) * 2 + 12 : 16;
  const srcW = Math.max(24, layer.width + extra);
  const srcH = Math.max(24, layer.height + extra);
  const fitScale = Math.min((thumbSize - 16) / srcW, (thumbSize - 16) / srcH);

  ctx.save();
  ctx.translate(thumbSize / 2, thumbSize / 2);
  ctx.rotate(layer.rotation * DEG_TO_RAD);
  ctx.scale(
    fitScale * (layer.flipX ? -1 : 1),
    fitScale * (layer.flipY ? -1 : 1),
  );
  drawNonMosaicLayerLocal(ctx, layer);
  ctx.restore();

  return canvas.toDataURL('image/png');
}

/** Hit-tests a single layer at world (artboard) coordinates */
export function hitTestLayer(
  layer: EditorLayer,
  worldPt: Point,
  toleranceWorld = 6,
): boolean {
  if (!layer.visible || layer.locked) return false;

  const local = worldToLayerLocal(worldPt, layer);
  const hw = layer.width / 2;
  const hh = layer.height / 2;

  switch (layer.type) {
    case 'line':
    case 'arrow': {
      const dist = distanceToSegment(local, layer.p1, layer.p2);
      return dist <= Math.max(toleranceWorld, layer.strokeWidth / 2 + toleranceWorld);
    }

    case 'freehand': {
      if (
        Math.abs(local.x) > hw + toleranceWorld + layer.strokeWidth ||
        Math.abs(local.y) > hh + toleranceWorld + layer.strokeWidth
      ) {
        return false;
      }
      const sx = layer.baseWidth > 0 ? layer.width / layer.baseWidth : 1;
      const sy = layer.baseHeight > 0 ? layer.height / layer.baseHeight : 1;
      const hitDist = Math.max(toleranceWorld, layer.strokeWidth / 2 + toleranceWorld);
      if (layer.points.length === 1) {
        const p = { x: layer.points[0].x * sx, y: layer.points[0].y * sy };
        return Math.hypot(local.x - p.x, local.y - p.y) <= hitDist;
      }
      for (let i = 0; i < layer.points.length - 1; i++) {
        const a = { x: layer.points[i].x * sx, y: layer.points[i].y * sy };
        const b = { x: layer.points[i + 1].x * sx, y: layer.points[i + 1].y * sy };
        if (distanceToSegment(local, a, b) <= hitDist) return true;
      }
      return false;
    }

    case 'mosaic': {
      if (layer.maskKind === 'brush' && layer.points && layer.points.length > 0) {
        const bw = layer.baseWidth && layer.baseWidth > 0 ? layer.baseWidth : layer.width;
        const bh = layer.baseHeight && layer.baseHeight > 0 ? layer.baseHeight : layer.height;
        const sx = bw > 0 ? layer.width / bw : 1;
        const sy = bh > 0 ? layer.height / bh : 1;
        const brushHalf = ((layer.brushSize ?? 28) * ((Math.abs(sx) + Math.abs(sy)) / 2)) / 2;
        const hitDist = Math.max(toleranceWorld, brushHalf + 3);
        if (layer.points.length === 1) {
          const p = { x: layer.points[0].x * sx, y: layer.points[0].y * sy };
          return Math.hypot(local.x - p.x, local.y - p.y) <= hitDist;
        }
        for (let i = 0; i < layer.points.length - 1; i++) {
          const a = { x: layer.points[i].x * sx, y: layer.points[i].y * sy };
          const b = { x: layer.points[i + 1].x * sx, y: layer.points[i + 1].y * sy };
          if (distanceToSegment(local, a, b) <= hitDist) return true;
        }
        return false;
      }
      return Math.abs(local.x) <= hw + toleranceWorld && Math.abs(local.y) <= hh + toleranceWorld;
    }

    case 'ellipse': {
      const rx = Math.max(1, hw);
      const ry = Math.max(1, hh);
      const norm = (local.x / (rx + toleranceWorld)) ** 2 + (local.y / (ry + toleranceWorld)) ** 2;
      if (layer.fillEnabled) {
        return norm <= 1;
      }
      const innerRx = Math.max(0.1, rx - layer.strokeWidth / 2 - toleranceWorld);
      const innerRy = Math.max(0.1, ry - layer.strokeWidth / 2 - toleranceWorld);
      const innerNorm = (local.x / innerRx) ** 2 + (local.y / innerRy) ** 2;
      return norm <= 1 && innerNorm >= 0.82;
    }

    case 'rect': {
      const inOuter =
        Math.abs(local.x) <= hw + layer.strokeWidth / 2 + toleranceWorld &&
        Math.abs(local.y) <= hh + layer.strokeWidth / 2 + toleranceWorld;
      if (!inOuter) return false;
      if (layer.fillEnabled) return true;
      const inInner =
        Math.abs(local.x) < hw - layer.strokeWidth / 2 - toleranceWorld &&
        Math.abs(local.y) < hh - layer.strokeWidth / 2 - toleranceWorld;
      return !inInner;
    }

    default: {
      return Math.abs(local.x) <= hw + toleranceWorld && Math.abs(local.y) <= hh + toleranceWorld;
    }
  }
}
