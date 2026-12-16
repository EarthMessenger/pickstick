import type { Point } from '@/types/editor';

export type MaskCombineMode = 'replace' | 'add' | 'subtract';

export function combineMasks(
  existing: Uint8Array | null,
  incoming: Uint8Array,
  mode: MaskCombineMode,
): Uint8Array {
  if (!existing || existing.length !== incoming.length || mode === 'replace') {
    return incoming;
  }
  const out = new Uint8Array(existing.length);
  if (mode === 'add') {
    for (let i = 0; i < out.length; i++) {
      out[i] = existing[i] > incoming[i] ? existing[i] : incoming[i];
    }
  } else {
    for (let i = 0; i < out.length; i++) {
      const v = existing[i] - incoming[i];
      out[i] = v > 0 ? v : 0;
    }
  }
  return out;
}

/** Fast O(W*H) separable 1D box blur on an alpha mask for smooth feathered cutout edges */
export function featherAlphaMask(
  mask: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  const r = Math.max(0, Math.min(16, Math.round(radius)));
  if (r <= 0) return mask;

  const temp = new Uint8Array(width * height);
  const out = new Uint8Array(width * height);
  const windowSize = r * 2 + 1;

  // Horizontal pass
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    let sum = mask[rowOffset] * (r + 1);
    for (let dx = 1; dx <= r; dx++) {
      sum += mask[rowOffset + Math.min(width - 1, dx)];
    }
    for (let x = 0; x < width; x++) {
      temp[rowOffset + x] = Math.round(sum / windowSize);
      const removeIdx = Math.max(0, x - r);
      const addIdx = Math.min(width - 1, x + r + 1);
      sum += mask[rowOffset + addIdx] - mask[rowOffset + removeIdx];
    }
  }

  // Vertical pass
  for (let x = 0; x < width; x++) {
    let sum = temp[x] * (r + 1);
    for (let dy = 1; dy <= r; dy++) {
      sum += temp[Math.min(height - 1, dy) * width + x];
    }
    for (let y = 0; y < height; y++) {
      out[y * width + x] = Math.round(sum / windowSize);
      const removeY = Math.max(0, y - r);
      const addY = Math.min(height - 1, y + r + 1);
      sum += temp[addY * width + x] - temp[removeY * width + x];
    }
  }

  return out;
}

/** Rasterizes a polygon or rectangle (in target image pixel coordinates) into an alpha mask */
export function createPolygonMask(
  width: number,
  height: number,
  points: Point[],
  featherPx = 0,
): Uint8Array {
  const mask = new Uint8Array(width * height);
  if (points.length < 3 || width <= 0 || height <= 0) return mask;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, width, height);

  if (featherPx > 0) {
    ctx.filter = `blur(${featherPx}px)`;
  }

  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(points[i].x, points[i].y);
  }
  ctx.closePath();
  ctx.fill();

  const imgData = ctx.getImageData(0, 0, width, height).data;
  for (let i = 0, p = 3; i < mask.length; i++, p += 4) {
    mask[i] = imgData[p];
  }
  return mask;
}

export function createRectMask(
  width: number,
  height: number,
  p1: Point,
  p2: Point,
  featherPx = 0,
): Uint8Array {
  const x1 = Math.max(0, Math.min(p1.x, p2.x));
  const y1 = Math.max(0, Math.min(p1.y, p2.y));
  const x2 = Math.min(width, Math.max(p1.x, p2.x));
  const y2 = Math.min(height, Math.max(p1.y, p2.y));
  if (x2 - x1 < 1 || y2 - y1 < 1) return new Uint8Array(width * height);
  return createPolygonMask(
    width,
    height,
    [
      { x: x1, y: y1 },
      { x: x2, y: y1 },
      { x: x2, y: y2 },
      { x: x1, y: y2 },
    ],
    featherPx,
  );
}

/**
 * Pure algorithmic Color Tolerance Magic Wand (supports both Contiguous Flood-Fill and Global Color match)
 */
export function createMagicWandMask(
  imageData: ImageData,
  seedX: number,
  seedY: number,
  tolerance: number,
  contiguous: boolean,
  featherPx = 1,
): Uint8Array {
  const { width, height, data } = imageData;
  const sx = Math.max(0, Math.min(width - 1, Math.floor(seedX)));
  const sy = Math.max(0, Math.min(height - 1, Math.floor(seedY)));

  const seedOffset = (sy * width + sx) * 4;
  const sr = data[seedOffset];
  const sg = data[seedOffset + 1];
  const sb = data[seedOffset + 2];
  const sa = data[seedOffset + 3];

  // Perceptual weighted RGB+A distance squared threshold (scaled so tolerance 0..128 maps naturally)
  const maxWeightedSq = (tolerance * 3.32) ** 2;

  const matchesColor = (pixelIdx: number): boolean => {
    const o = pixelIdx * 4;
    const da = data[o + 3] - sa;
    if (sa < 12 && data[o + 3] < 12) return true;
    const dr = data[o] - sr;
    const dg = data[o + 1] - sg;
    const db = data[o + 2] - sb;
    const distSq = 2 * dr * dr + 4 * dg * dg + 3 * db * db + 2 * da * da;
    return distSq <= maxWeightedSq;
  };

  const total = width * height;
  const rawMask = new Uint8Array(total);

  if (!contiguous) {
    for (let i = 0; i < total; i++) {
      if (matchesColor(i)) rawMask[i] = 255;
    }
  } else {
    const visited = new Uint8Array(total);
    const queue = new Int32Array(total);
    let head = 0;
    let tail = 0;

    const startIdx = sy * width + sx;
    visited[startIdx] = 1;
    queue[tail++] = startIdx;

    while (head < tail) {
      const idx = queue[head++];
      rawMask[idx] = 255;

      const x = idx % width;
      const y = (idx - x) / width;

      if (x > 0) {
        const left = idx - 1;
        if (!visited[left] && matchesColor(left)) {
          visited[left] = 1;
          queue[tail++] = left;
        }
      }
      if (x < width - 1) {
        const right = idx + 1;
        if (!visited[right] && matchesColor(right)) {
          visited[right] = 1;
          queue[tail++] = right;
        }
      }
      if (y > 0) {
        const up = idx - width;
        if (!visited[up] && matchesColor(up)) {
          visited[up] = 1;
          queue[tail++] = up;
        }
      }
      if (y < height - 1) {
        const down = idx + width;
        if (!visited[down] && matchesColor(down)) {
          visited[down] = 1;
          queue[tail++] = down;
        }
      }
    }
  }

  return featherPx > 0 ? featherAlphaMask(rawMask, width, height, featherPx) : rawMask;
}

export function maskHasSelection(mask: Uint8Array | null): boolean {
  if (!mask) return false;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] > 8) return true;
  }
  return false;
}

/**
 * Renders a vivid visual overlay canvas showing the selected mask tint + bright crisp boundary edge
 */
export function renderMaskOverlayToCanvas(
  targetCanvas: HTMLCanvasElement,
  mask: Uint8Array,
  width: number,
  height: number,
) {
  if (targetCanvas.width !== width) targetCanvas.width = width;
  if (targetCanvas.height !== height) targetCanvas.height = height;

  const ctx = targetCanvas.getContext('2d')!;
  const imgData = ctx.createImageData(width, height);
  const out = imgData.data;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      const a = mask[idx];
      const o = idx * 4;
      if (a <= 12) {
        // Dim unselected exterior slightly for unmistakable focus
        out[o] = 15;
        out[o + 1] = 23;
        out[o + 2] = 42;
        out[o + 3] = 85;
        continue;
      }

      const isBorder =
        x === 0 ||
        x === width - 1 ||
        y === 0 ||
        y === height - 1 ||
        mask[idx - 1] <= 16 ||
        mask[idx + 1] <= 16 ||
        mask[idx - width] <= 16 ||
        mask[idx + width] <= 16;

      if (isBorder) {
        // Crisp bright cyan-emerald contour border
        out[o] = 52;
        out[o + 1] = 211;
        out[o + 2] = 153;
        out[o + 3] = 250;
      } else {
        // Subtle translucent cyan tint inside selected region
        out[o] = 56;
        out[o + 1] = 189;
        out[o + 2] = 248;
        out[o + 3] = Math.round((a / 255) * 78);
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

export interface ExtractedCutoutResult {
  canvas: HTMLCanvasElement;
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
}

/**
 * Extracts a tight-cropped transparent canvas containing only the masked pixels from sourceImageData
 */
export function extractMaskedCutoutCanvas(
  sourceImageData: ImageData,
  mask: Uint8Array,
): ExtractedCutoutResult | null {
  const { width, height, data } = sourceImageData;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[row + x] > 4 && data[(row + x) * 4 + 3] > 0) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) return null;

  const cropW = maxX - minX + 1;
  const cropH = maxY - minY + 1;

  const canvas = document.createElement('canvas');
  canvas.width = cropW;
  canvas.height = cropH;
  const ctx = canvas.getContext('2d')!;
  const outImg = ctx.createImageData(cropW, cropH);
  const out = outImg.data;

  for (let cy = 0; cy < cropH; cy++) {
    const sy = minY + cy;
    for (let cx = 0; cx < cropW; cx++) {
      const sx = minX + cx;
      const srcIdx = sy * width + sx;
      const srcO = srcIdx * 4;
      const dstO = (cy * cropW + cx) * 4;

      const maskAlpha = mask[srcIdx];
      if (maskAlpha <= 4) continue;

      out[dstO] = data[srcO];
      out[dstO + 1] = data[srcO + 1];
      out[dstO + 2] = data[srcO + 2];
      out[dstO + 3] = Math.round((data[srcO + 3] * maskAlpha) / 255);
    }
  }

  ctx.putImageData(outImg, 0, 0);
  return {
    canvas,
    cropX: minX,
    cropY: minY,
    cropW,
    cropH,
  };
}

/**
 * Punches a transparent hole in sourceImageData wherever mask > 0 (for "剪切入库 / 挖空原图")
 */
export function punchHoleWithMaskCanvas(
  sourceImageData: ImageData,
  mask: Uint8Array,
): HTMLCanvasElement {
  const { width, height, data } = sourceImageData;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  const outImg = ctx.createImageData(width, height);
  const out = outImg.data;

  out.set(data);
  for (let i = 0; i < mask.length; i++) {
    const m = mask[i];
    if (m > 0) {
      const alphaIdx = i * 4 + 3;
      out[alphaIdx] = Math.round((out[alphaIdx] * (255 - m)) / 255);
    }
  }

  ctx.putImageData(outImg, 0, 0);
  return canvas;
}

export function getImageElementImageData(img: HTMLImageElement, w: number, h: number): ImageData {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(img, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}
