import type { ArtboardConfig, EditorLayer, Point } from '@/types/editor';
import { getLayerWorldAABB } from '@/utils/geometry';

export interface SnapGuideLine {
  orientation: 'vertical' | 'horizontal';
  /** X coordinate (for vertical) or Y coordinate (for horizontal) in artboard world space */
  pos: number;
  /** Start coordinate along the perpendicular axis */
  from: number;
  /** End coordinate along the perpendicular axis */
  to: number;
  source: 'artboard' | 'layer';
}

interface SnapCandidate {
  value: number;
  source: 'artboard' | 'layer';
  extentMin: number;
  extentMax: number;
}

export interface SnapTargets {
  xLines: SnapCandidate[];
  yLines: SnapCandidate[];
}

export function collectSnapTargets(
  artboard: ArtboardConfig,
  layers: EditorLayer[],
  excludedLayerIds: Set<string>,
): SnapTargets {
  const xLines: SnapCandidate[] = [
    { value: 0, source: 'artboard', extentMin: 0, extentMax: artboard.height },
    { value: artboard.width / 2, source: 'artboard', extentMin: 0, extentMax: artboard.height },
    { value: artboard.width, source: 'artboard', extentMin: 0, extentMax: artboard.height },
  ];

  const yLines: SnapCandidate[] = [
    { value: 0, source: 'artboard', extentMin: 0, extentMax: artboard.width },
    { value: artboard.height / 2, source: 'artboard', extentMin: 0, extentMax: artboard.width },
    { value: artboard.height, source: 'artboard', extentMin: 0, extentMax: artboard.width },
  ];

  for (const layer of layers) {
    if (!layer.visible || excludedLayerIds.has(layer.id)) continue;
    const box = getLayerWorldAABB(layer);
    const cx = (box.minX + box.maxX) / 2;
    const cy = (box.minY + box.maxY) / 2;

    xLines.push(
      { value: box.minX, source: 'layer', extentMin: box.minY, extentMax: box.maxY },
      { value: cx, source: 'layer', extentMin: box.minY, extentMax: box.maxY },
      { value: box.maxX, source: 'layer', extentMin: box.minY, extentMax: box.maxY },
    );

    yLines.push(
      { value: box.minY, source: 'layer', extentMin: box.minX, extentMax: box.maxX },
      { value: cy, source: 'layer', extentMin: box.minX, extentMax: box.maxX },
      { value: box.maxY, source: 'layer', extentMin: box.minX, extentMax: box.maxX },
    );
  }

  return { xLines, yLines };
}

function findClosestCandidate(
  queryValues: number[],
  candidates: SnapCandidate[],
  threshold: number,
): { delta: number; matched: SnapCandidate } | null {
  let bestDist = threshold;
  let bestDelta = 0;
  let bestCandidate: SnapCandidate | null = null;

  for (const q of queryValues) {
    for (const cand of candidates) {
      const dist = Math.abs(cand.value - q);
      if (
        dist < bestDist - 0.01 ||
        (Math.abs(dist - bestDist) <= 0.01 &&
          dist <= threshold &&
          cand.source === 'artboard' &&
          bestCandidate?.source !== 'artboard')
      ) {
        bestDist = dist;
        bestDelta = cand.value - q;
        bestCandidate = cand;
      }
    }
  }

  return bestCandidate ? { delta: bestDelta, matched: bestCandidate } : null;
}

/**
 * Computes X/Y snap offsets and visual alignment guide lines when moving one or more layers
 */
export function computeMoveSnap(
  proposedAABB: { minX: number; maxX: number; minY: number; maxY: number },
  targets: SnapTargets,
  thresholdWorld: number,
): { snapDx: number; snapDy: number; guides: SnapGuideLine[] } {
  const cx = (proposedAABB.minX + proposedAABB.maxX) / 2;
  const cy = (proposedAABB.minY + proposedAABB.maxY) / 2;

  const guides: SnapGuideLine[] = [];
  let snapDx = 0;
  let snapDy = 0;

  const matchX = findClosestCandidate(
    [proposedAABB.minX, cx, proposedAABB.maxX],
    targets.xLines,
    thresholdWorld,
  );
  if (matchX) {
    snapDx = matchX.delta;
  }

  const matchY = findClosestCandidate(
    [proposedAABB.minY, cy, proposedAABB.maxY],
    targets.yLines,
    thresholdWorld,
  );
  if (matchY) {
    snapDy = matchY.delta;
  }

  const finalMinX = proposedAABB.minX + snapDx;
  const finalMaxX = proposedAABB.maxX + snapDx;
  const finalMinY = proposedAABB.minY + snapDy;
  const finalMaxY = proposedAABB.maxY + snapDy;

  if (matchX) {
    guides.push({
      orientation: 'vertical',
      pos: matchX.matched.value,
      from: Math.min(finalMinY, matchX.matched.extentMin) - 12,
      to: Math.max(finalMaxY, matchX.matched.extentMax) + 12,
      source: matchX.matched.source,
    });
  }

  if (matchY) {
    guides.push({
      orientation: 'horizontal',
      pos: matchY.matched.value,
      from: Math.min(finalMinX, matchY.matched.extentMin) - 12,
      to: Math.max(finalMaxX, matchY.matched.extentMax) + 12,
      source: matchY.matched.source,
    });
  }

  return { snapDx, snapDy, guides };
}

/**
 * Snaps a single 2D point (e.g. line/arrow endpoint or shape corner) to nearby X/Y targets
 */
export function computePointSnap(
  pt: Point,
  targets: SnapTargets,
  thresholdWorld: number,
): { point: Point; guides: SnapGuideLine[] } {
  const guides: SnapGuideLine[] = [];
  let x = pt.x;
  let y = pt.y;

  const matchX = findClosestCandidate([pt.x], targets.xLines, thresholdWorld);
  if (matchX) {
    x = matchX.matched.value;
  }

  const matchY = findClosestCandidate([pt.y], targets.yLines, thresholdWorld);
  if (matchY) {
    y = matchY.matched.value;
  }

  if (matchX) {
    guides.push({
      orientation: 'vertical',
      pos: x,
      from: Math.min(y, matchX.matched.extentMin) - 12,
      to: Math.max(y, matchX.matched.extentMax) + 12,
      source: matchX.matched.source,
    });
  }

  if (matchY) {
    guides.push({
      orientation: 'horizontal',
      pos: y,
      from: Math.min(x, matchY.matched.extentMin) - 12,
      to: Math.max(x, matchY.matched.extentMax) + 12,
      source: matchY.matched.source,
    });
  }

  return { point: { x, y }, guides };
}

/**
 * Snaps active resize edges when resizing an upright (0° or 180°) image/shape layer
 */
export function computeUprightResizeSnap(params: {
  anchorWorld: Point;
  rawWidth: number;
  rawHeight: number;
  origWidth: number;
  origHeight: number;
  rotation: number;
  signX: -1 | 0 | 1;
  signY: -1 | 0 | 1;
  lockAspect: boolean;
  targets: SnapTargets;
  thresholdWorld: number;
}): { width: number; height: number; guides: SnapGuideLine[] } {
  const normRot = ((params.rotation % 360) + 360) % 360;
  const is0 = normRot < 0.5 || normRot > 359.5;
  const is180 = Math.abs(normRot - 180) < 0.5;
  if (!is0 && !is180) {
    return { width: params.rawWidth, height: params.rawHeight, guides: [] };
  }

  const dirFactor = is180 ? -1 : 1;
  const effSignX = (params.signX * dirFactor) as -1 | 0 | 1;
  const effSignY = (params.signY * dirFactor) as -1 | 0 | 1;

  let width = params.rawWidth;
  let height = params.rawHeight;
  const guides: SnapGuideLine[] = [];

  const movingEdgeX =
    effSignX !== 0 ? params.anchorWorld.x + effSignX * width : null;
  const movingEdgeY =
    effSignY !== 0 ? params.anchorWorld.y + effSignY * height : null;

  const matchX =
    movingEdgeX !== null
      ? findClosestCandidate([movingEdgeX], params.targets.xLines, params.thresholdWorld)
      : null;
  const matchY =
    movingEdgeY !== null
      ? findClosestCandidate([movingEdgeY], params.targets.yLines, params.thresholdWorld)
      : null;

  if (params.lockAspect && params.origWidth > 0 && params.origHeight > 0) {
    const ratio = params.origWidth / params.origHeight;
    const distX = matchX ? Math.abs(matchX.delta) : Infinity;
    const distY = matchY ? Math.abs(matchY.delta) : Infinity;

    if (matchX && distX <= distY) {
      const candidateW = Math.abs(matchX.matched.value - params.anchorWorld.x);
      if (candidateW >= 10) {
        width = candidateW;
        height = width / ratio;
        const minY = Math.min(
          params.anchorWorld.y - (effSignY === 0 ? height / 2 : 0),
          params.anchorWorld.y + (effSignY === 0 ? height / 2 : effSignY * height),
        );
        const maxY = minY + height;
        guides.push({
          orientation: 'vertical',
          pos: matchX.matched.value,
          from: Math.min(minY, matchX.matched.extentMin) - 12,
          to: Math.max(maxY, matchX.matched.extentMax) + 12,
          source: matchX.matched.source,
        });
      }
    } else if (matchY) {
      const candidateH = Math.abs(matchY.matched.value - params.anchorWorld.y);
      if (candidateH >= 10) {
        height = candidateH;
        width = height * ratio;
        const minX = Math.min(
          params.anchorWorld.x - (effSignX === 0 ? width / 2 : 0),
          params.anchorWorld.x + (effSignX === 0 ? width / 2 : effSignX * width),
        );
        const maxX = minX + width;
        guides.push({
          orientation: 'horizontal',
          pos: matchY.matched.value,
          from: Math.min(minX, matchY.matched.extentMin) - 12,
          to: Math.max(maxX, matchY.matched.extentMax) + 12,
          source: matchY.matched.source,
        });
      }
    }
    return { width, height, guides };
  }

  // Independent axis snapping
  if (matchX) {
    const candidateW = Math.abs(matchX.matched.value - params.anchorWorld.x);
    if (candidateW >= 10) {
      width = candidateW;
    }
  }
  if (matchY) {
    const candidateH = Math.abs(matchY.matched.value - params.anchorWorld.y);
    if (candidateH >= 10) {
      height = candidateH;
    }
  }

  const x1 =
    effSignX === 0
      ? params.anchorWorld.x - width / 2
      : Math.min(params.anchorWorld.x, params.anchorWorld.x + effSignX * width);
  const x2 = x1 + width;
  const y1 =
    effSignY === 0
      ? params.anchorWorld.y - height / 2
      : Math.min(params.anchorWorld.y, params.anchorWorld.y + effSignY * height);
  const y2 = y1 + height;

  if (matchX && Math.abs(Math.abs(matchX.matched.value - params.anchorWorld.x) - width) < 0.5) {
    guides.push({
      orientation: 'vertical',
      pos: matchX.matched.value,
      from: Math.min(y1, matchX.matched.extentMin) - 12,
      to: Math.max(y2, matchX.matched.extentMax) + 12,
      source: matchX.matched.source,
    });
  }
  if (matchY && Math.abs(Math.abs(matchY.matched.value - params.anchorWorld.y) - height) < 0.5) {
    guides.push({
      orientation: 'horizontal',
      pos: matchY.matched.value,
      from: Math.min(x1, matchY.matched.extentMin) - 12,
      to: Math.max(x2, matchY.matched.extentMax) + 12,
      source: matchY.matched.source,
    });
  }

  return { width, height, guides };
}
