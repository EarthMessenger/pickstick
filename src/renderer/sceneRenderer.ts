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

  const blockPx = Math.max(2, Math.round(layer.intensity * scale));
  let rx = Math.max(0, Math.floor((aabb.minX - extraWorld) * scale));
  let ry = Math.max(0, Math.floor((aabb.minY - extraWorld) * scale));
  const rx2 = Math.min(W, Math.ceil((aabb.maxX + extraWorld) * scale));
  const ry2 = Math.min(H, Math.ceil((aabb.maxY + extraWorld) * scale));

  if (layer.mode === 'pixelate') {
    // Phase-lock mosaic grid to artboard origin so dragging the box doesn't swim!
    rx = Math.floor(rx / blockPx) * blockPx;
    ry = Math.floor(ry / blockPx) * blockPx;
  }

  const rw = Math.min(W - rx, Math.ceil((rx2 - rx) / (layer.mode === 'pixelate' ? blockPx : 1)) * (layer.mode === 'pixelate' ? blockPx : 1));
  const rh = Math.min(H - ry, Math.ceil((ry2 - ry) / (layer.mode === 'pixelate' ? blockPx : 1)) * (layer.mode === 'pixelate' ? blockPx : 1));

  if (rw <= 1 || rh <= 1) return;

  effectScratch = ensureScratchCanvas(effectScratch, rw, rh);
  const effectCtx = effectScratch.getContext('2d')!;
  effectCtx.setTransform(1, 0, 0, 1, 0, 0);
  effectCtx.filter = 'none';
  effectCtx.globalCompositeOperation = 'source-over';
  effectCtx.clearRect(0, 0, rw, rh);

  if (layer.mode === 'pixelate') {
    const sw = Math.max(1, Math.round(rw / blockPx));
    const sh = Math.max(1, Math.round(rh / blockPx));
    smallScratch = ensureScratchCanvas(smallScratch, sw, sh);
    const smallCtx = smallScratch.getContext('2d')!;
    smallCtx.imageSmoothingEnabled = true;
    smallCtx.clearRect(0, 0, sw, sh);
    smallCtx.drawImage(compCanvas, rx, ry, rw, rh, 0, 0, sw, sh);

    effectCtx.imageSmoothingEnabled = false;
    effectCtx.drawImage(smallScratch, 0, 0, sw, sh, 0, 0, rw, rh);
    effectCtx.imageSmoothingEnabled = true;
  } else {
    // Gaussian blur with padded source sampling to prevent transparent edge halo
    const blurPx = Math.max(1, layer.intensity * scale);
    const pad = Math.ceil(blurPx * 2.2);
    const pw = rw + pad * 2;
    const ph = rh + pad * 2;
    smallScratch = ensureScratchCanvas(smallScratch, pw, ph);
    const padCtx = smallScratch.getContext('2d')!;
    padCtx.clearRect(0, 0, pw, ph);
    if (artboard.backgroundType === 'solid') {
      padCtx.fillStyle = artboard.backgroundColor;
      padCtx.fillRect(0, 0, pw, ph);
    }
    const sx = Math.max(0, rx - pad);
    const sy = Math.max(0, ry - pad);
    const sx2 = Math.min(W, rx + rw + pad);
    const sy2 = Math.min(H, ry + rh + pad);
    padCtx.drawImage(
      compCanvas,
      sx,
      sy,
      sx2 - sx,
      sy2 - sy,
      sx - (rx - pad),
      sy - (ry - pad),
      sx2 - sx,
      sy2 - sy,
    );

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
    compCtx.drawImage(effectScratch, 0, 0, rw, rh, rx, ry, rw, rh);
    compCtx.restore();
  } else if (layer.maskKind === 'brush' && layer.points && layer.points.length > 0) {
    maskScratch = ensureScratchCanvas(maskScratch, rw, rh);
    const maskCtx = maskScratch.getContext('2d')!;
    maskCtx.setTransform(1, 0, 0, 1, 0, 0);
    maskCtx.globalCompositeOperation = 'source-over';
    maskCtx.clearRect(0, 0, rw, rh);

    maskCtx.save();
    maskCtx.translate(-rx, -ry);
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
    maskCtx.drawImage(effectScratch, 0, 0, rw, rh, 0, 0, rw, rh);
    maskCtx.globalCompositeOperation = 'source-over';

    compCtx.save();
    compCtx.globalAlpha = layer.opacity;
    compCtx.drawImage(maskScratch, 0, 0, rw, rh, rx, ry, rw, rh);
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
