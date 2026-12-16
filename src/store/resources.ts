import type { MediaResource } from '@/types/editor';

const resourceMap = new Map<string, MediaResource>();

export function generateId(prefix = 'id'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

async function parseSvgDimensions(blob: Blob): Promise<{ width: number; height: number } | null> {
  try {
    const text = await blob.text();
    const parser = new DOMParser();
    const doc = parser.parseFromString(text, 'image/svg+xml');
    const svg = doc.querySelector('svg');
    if (!svg) return null;

    const wAttr = parseFloat(svg.getAttribute('width') || '');
    const hAttr = parseFloat(svg.getAttribute('height') || '');
    if (wAttr > 0 && hAttr > 0) {
      return { width: Math.round(wAttr), height: Math.round(hAttr) };
    }

    const viewBox = svg.getAttribute('viewBox');
    if (viewBox) {
      const parts = viewBox
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        return { width: Math.round(parts[2]), height: Math.round(parts[3]) };
      }
    }
  } catch {
    // ignore parse failure
  }
  return null;
}

async function ensureSvgHasExplicitSize(blob: Blob): Promise<{ blob: Blob; dims: { width: number; height: number } }> {
  const dims = (await parseSvgDimensions(blob)) ?? { width: 256, height: 256 };
  try {
    const text = await blob.text();
    const parser = new DOMParser();
    const doc = parser.parseFromString(text, 'image/svg+xml');
    const svg = doc.querySelector('svg');
    if (svg) {
      if (!svg.getAttribute('xmlns')) {
        svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      }
      if (!svg.getAttribute('width')) {
        svg.setAttribute('width', String(dims.width));
      }
      if (!svg.getAttribute('height')) {
        svg.setAttribute('height', String(dims.height));
      }
      const serialized = new XMLSerializer().serializeToString(doc);
      return {
        blob: new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' }),
        dims,
      };
    }
  } catch {
    // fallback to original blob
  }
  return {
    blob: new Blob([blob], { type: 'image/svg+xml;charset=utf-8' }),
    dims,
  };
}

export async function registerBlobResource(
  inputBlob: Blob,
  name: string,
  preferredId?: string,
): Promise<MediaResource> {
  if (preferredId && resourceMap.has(preferredId)) {
    return resourceMap.get(preferredId)!;
  }

  const isSvg =
    inputBlob.type.includes('svg') || name.toLowerCase().endsWith('.svg');

  let normalizedBlob = inputBlob;
  let fallbackDims = { width: 256, height: 256 };

  if (isSvg) {
    const prepared = await ensureSvgHasExplicitSize(inputBlob);
    normalizedBlob = prepared.blob;
    fallbackDims = prepared.dims;
  } else if (!inputBlob.type) {
    const lower = name.toLowerCase();
    const inferredMime = lower.endsWith('.jpg') || lower.endsWith('.jpeg')
      ? 'image/jpeg'
      : lower.endsWith('.webp')
        ? 'image/webp'
        : 'image/png';
    normalizedBlob = new Blob([inputBlob], { type: inferredMime });
  }

  const objectUrl = URL.createObjectURL(normalizedBlob);
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error(`无法加载图片资源: ${name}`));
    };
    img.src = objectUrl;
  });

  const width = image.naturalWidth > 0 ? image.naturalWidth : fallbackDims.width;
  const height = image.naturalHeight > 0 ? image.naturalHeight : fallbackDims.height;

  const id = preferredId ?? generateId('res');
  const resource: MediaResource = {
    id,
    name,
    mimeType: isSvg ? 'image/svg+xml' : normalizedBlob.type || 'image/png',
    blob: normalizedBlob,
    objectUrl,
    image,
    width,
    height,
    isSvg,
  };

  resourceMap.set(id, resource);
  return resource;
}

export async function registerCanvasResource(
  canvas: HTMLCanvasElement,
  name: string,
  mimeType = 'image/png',
): Promise<MediaResource> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Canvas 导出 Blob 失败'))),
      mimeType,
    );
  });
  return registerBlobResource(blob, name);
}

export function getResource(id: string): MediaResource | undefined {
  return resourceMap.get(id);
}

export function getAllResources(): MediaResource[] {
  return Array.from(resourceMap.values());
}
