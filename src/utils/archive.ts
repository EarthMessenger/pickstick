import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type {
  ArtboardConfig,
  AssetItem,
  AssetLibrary,
  AssetKind,
  EditorLayer,
  TextLayer,
} from '@/types/editor';
import {
  editorState,
  fitViewportToArtboard,
  resetHistoryWithCurrentState,
  showToast,
} from '@/store/editor';
import {
  generateId,
  getResource,
  registerBlobResource,
} from '@/store/resources';
import {
  renderArtboardComposite,
  renderLayerThumbnailDataUrl,
} from '@/renderer/sceneRenderer';

/** Backward-compatibly converts legacy 'emoji' archive entries into standard vector TextLayers */
function upgradeLegacyLayer<T extends Record<string, unknown>>(raw: T): T {
  if (raw && raw.type === 'emoji') {
    const emojiStr = typeof raw.emoji === 'string' ? raw.emoji : '✨';
    const fontSize = typeof raw.fontSize === 'number' ? raw.fontSize : 64;
    const upgraded: Record<string, unknown> = {
      ...raw,
      type: 'text',
      text: emojiStr,
      fontFamily: 'sans-serif',
      fontSize,
      fontWeight: 'normal',
      fontStyle: 'normal',
      textAlign: 'center',
      color: '#ffffff',
      strokeColor: '#161616',
      strokeWidth: 0,
      bgEnabled: false,
      bgColor: '#161616',
      bgPadding: 14,
      bgRadius: 10,
    };
    delete upgraded.emoji;
    return upgraded as unknown as T;
  }
  return raw;
}

function normalizeAssetKind(rawKind: string): AssetKind {
  if (rawKind === 'emoji') return 'text';
  if (rawKind === 'svg' || rawKind === 'text' || rawKind === 'vector') return rawKind;
  return 'bitmap';
}

function sanitizeFilename(input: string): string {
  return (input || 'untitled')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .trim()
    .slice(0, 64) || 'untitled';
}

function extFromMimeOrName(mimeType: string, name: string, isSvg: boolean): string {
  if (isSvg || mimeType.includes('svg')) return 'svg';
  if (mimeType.includes('jpeg') || mimeType.includes('jpg')) return 'jpg';
  if (mimeType.includes('webp')) return 'webp';
  if (mimeType.includes('gif')) return 'gif';
  const match = name.match(/\.([a-zA-Z0-9]+)$/);
  if (match) return match[1].toLowerCase();
  return 'png';
}

function mimeFromExt(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

export function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

interface LibraryManifestEntry {
  id: string;
  name: string;
  kind: AssetKind;
  width: number;
  height: number;
  file?: string;
  templateLayer?: Omit<EditorLayer, 'id' | 'x' | 'y'>;
}

interface LibraryManifest {
  format: 'pickstick-library' | 'imagedit-library';
  version: 1;
  name: string;
  items: LibraryManifestEntry[];
}

export async function exportAssetLibraryZip(library: AssetLibrary) {
  if (library.items.length === 0) {
    showToast('当前素材库为空，暂无可导出的素材', 'info');
    return;
  }

  const files: Record<string, Uint8Array> = {};
  const entries: LibraryManifestEntry[] = [];

  for (let i = 0; i < library.items.length; i++) {
    const item = library.items[i];
    if ((item.kind === 'bitmap' || item.kind === 'svg') && item.resourceId) {
      const res = getResource(item.resourceId);
      if (!res) continue;
      const ext = extFromMimeOrName(res.mimeType, res.name, res.isSvg);
      const filePath = `assets/${String(i + 1).padStart(3, '0')}_${sanitizeFilename(item.name)}.${ext}`;
      const bytes = new Uint8Array(await res.blob.arrayBuffer());
      files[filePath] = bytes;
      entries.push({
        id: item.id,
        name: item.name,
        kind: item.kind,
        width: item.width,
        height: item.height,
        file: filePath,
      });
    } else if (item.templateLayer) {
      entries.push({
        id: item.id,
        name: item.name,
        kind: item.kind,
        width: item.width,
        height: item.height,
        templateLayer: item.templateLayer,
      });
    }
  }

  const manifest: LibraryManifest = {
    format: 'pickstick-library',
    version: 1,
    name: library.name,
    items: entries,
  };

  files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2));
  const zipped = zipSync(files, { level: 6 });
  const blob = new Blob([zipped.buffer as ArrayBuffer], { type: 'application/zip' });
  triggerBlobDownload(blob, `${sanitizeFilename(library.name)}.zip`);
  showToast(`已导出素材包「${library.name}.zip」`, 'success');
}

export async function importAssetLibraryZip(zipFile: File): Promise<AssetLibrary | null> {
  const buf = new Uint8Array(await zipFile.arrayBuffer());
  const unzipped = unzipSync(buf);

  const rawLibName =
    zipFile.name.replace(/\.(pickstick-lib\.|imagedit-lib\.)?zip$/i, '') || '导入素材库';

  // Look for manifest.json at root or one directory deep
  let manifestKey: string | undefined;
  let prefix = '';
  for (const key of Object.keys(unzipped)) {
    if (key === 'manifest.json') {
      manifestKey = key;
      prefix = '';
      break;
    }
    if (key.endsWith('/manifest.json') && !key.startsWith('__MACOSX')) {
      manifestKey = key;
      prefix = key.slice(0, -'manifest.json'.length);
      break;
    }
  }

  if (manifestKey) {
    const manifest = JSON.parse(strFromU8(unzipped[manifestKey])) as LibraryManifest;
    const rawFormat = (manifest as unknown as { format?: string }).format;
    if (rawFormat === 'pickstick-project' || rawFormat === 'imagedit-project') {
      await importProjectArchiveZip(zipFile);
      return null;
    }

    const items: AssetItem[] = [];
    for (const entry of manifest.items ?? []) {
      if (entry.file) {
        const fileBytes = unzipped[prefix + entry.file] ?? unzipped[entry.file];
        if (!fileBytes) continue;
        const mime = mimeFromExt(entry.file);
        const blob = new Blob([fileBytes.buffer as ArrayBuffer], { type: mime });
        const res = await registerBlobResource(blob, entry.name);
        items.push({
          id: generateId('asset'),
          name: entry.name,
          kind: res.isSvg ? 'svg' : 'bitmap',
          thumbnailUrl: res.objectUrl,
          width: res.width,
          height: res.height,
          resourceId: res.id,
        });
      } else if (entry.templateLayer) {
        const upgradedTemplate = upgradeLegacyLayer(
          JSON.parse(JSON.stringify(entry.templateLayer)) as Record<string, unknown>,
        ) as unknown as Omit<EditorLayer, 'id' | 'x' | 'y'>;
        const tempLayer = {
          ...(upgradedTemplate as TextLayer),
          id: 'thumb_tmp',
          x: 0,
          y: 0,
        } as EditorLayer;
        const thumb = renderLayerThumbnailDataUrl(tempLayer, 144);
        items.push({
          id: generateId('asset'),
          name: entry.name,
          kind: normalizeAssetKind(entry.kind),
          thumbnailUrl: thumb,
          width: entry.width,
          height: entry.height,
          templateLayer: upgradedTemplate,
        });
      }
    }

    const newLib: AssetLibrary = {
      id: generateId('lib'),
      name: manifest.name || rawLibName,
      items,
    };
    editorState.libraries.push(newLib);
    editorState.activeLibraryId = newLib.id;
    showToast(`已导入素材库「${newLib.name}」（${items.length} 项）`, 'success');
    return newLib;
  }

  // Fallback: import any standard image/SVG ZIP archive!
  const items: AssetItem[] = [];
  for (const [path, bytes] of Object.entries(unzipped)) {
    if (path.endsWith('/') || path.startsWith('__MACOSX') || path.includes('/.')) continue;
    if (!/\.(png|jpe?g|webp|gif|svg|bmp)$/i.test(path)) continue;
    if (bytes.byteLength === 0) continue;

    const baseName = path.split('/').pop() || '素材';
    const mime = mimeFromExt(baseName);
    try {
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mime });
      const res = await registerBlobResource(blob, baseName);
      items.push({
        id: generateId('asset'),
        name: baseName.replace(/\.[^.]+$/, ''),
        kind: res.isSvg ? 'svg' : 'bitmap',
        thumbnailUrl: res.objectUrl,
        width: res.width,
        height: res.height,
        resourceId: res.id,
      });
    } catch {
      // skip invalid file
    }
  }

  if (items.length === 0) {
    showToast('ZIP 包中未发现可用的图片或矢量素材', 'error');
    return null;
  }

  const newLib: AssetLibrary = {
    id: generateId('lib'),
    name: rawLibName,
    items,
  };
  editorState.libraries.push(newLib);
  editorState.activeLibraryId = newLib.id;
  showToast(`已导入素材包「${newLib.name}」（${items.length} 项）`, 'success');
  return newLib;
}

interface ProjectArchiveSchema {
  format: 'pickstick-project' | 'imagedit-project';
  version: 1;
  projectName: string;
  artboard: ArtboardConfig;
  layers: EditorLayer[];
  resources: Array<{
    id: string;
    name: string;
    mimeType: string;
    file: string;
  }>;
  libraries?: Array<{
    name: string;
    items: LibraryManifestEntry[];
  }>;
}

export async function exportProjectArchiveZip(includeLibraries = true) {
  const files: Record<string, Uint8Array> = {};
  const neededResourceIds = new Set<string>();

  for (const layer of editorState.layers) {
    if (layer.type === 'image') {
      neededResourceIds.add(layer.resourceId);
    }
  }

  const serializedLibraries: ProjectArchiveSchema['libraries'] = [];
  if (includeLibraries) {
    for (const lib of editorState.libraries) {
      if (lib.items.length === 0) continue;
      const libEntries: LibraryManifestEntry[] = [];
      for (const item of lib.items) {
        if (item.resourceId) {
          neededResourceIds.add(item.resourceId);
          libEntries.push({
            id: item.id,
            name: item.name,
            kind: item.kind,
            width: item.width,
            height: item.height,
            file: item.resourceId, // resolved from resources map
          });
        } else if (item.templateLayer) {
          libEntries.push({
            id: item.id,
            name: item.name,
            kind: item.kind,
            width: item.width,
            height: item.height,
            templateLayer: item.templateLayer,
          });
        }
      }
      serializedLibraries.push({ name: lib.name, items: libEntries });
    }
  }

  const resourceMeta: ProjectArchiveSchema['resources'] = [];
  for (const resId of neededResourceIds) {
    const res = getResource(resId);
    if (!res) continue;
    const ext = extFromMimeOrName(res.mimeType, res.name, res.isSvg);
    const filePath = `resources/${res.id}.${ext}`;
    files[filePath] = new Uint8Array(await res.blob.arrayBuffer());
    resourceMeta.push({
      id: res.id,
      name: res.name,
      mimeType: res.mimeType,
      file: filePath,
    });
  }

  const projectData: ProjectArchiveSchema = {
    format: 'pickstick-project',
    version: 1,
    projectName: editorState.projectName,
    artboard: editorState.artboard,
    layers: editorState.layers,
    resources: resourceMeta,
    libraries: serializedLibraries.length > 0 ? serializedLibraries : undefined,
  };

  files['project.json'] = strToU8(JSON.stringify(projectData, null, 2));
  const zipped = zipSync(files, { level: 6 });
  const blob = new Blob([zipped.buffer as ArrayBuffer], { type: 'application/zip' });
  triggerBlobDownload(blob, `${sanitizeFilename(editorState.projectName)}.pickstick.zip`);
  showToast('可编辑工程文件已导出 (.pickstick.zip)', 'success');
}

export async function importProjectArchiveZip(file: File) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const unzipped = unzipSync(buf);

  if (!unzipped['project.json']) {
    throw new Error('不是有效的 .pickstick.zip 工程包（缺少 project.json）');
  }

  const schema = JSON.parse(strFromU8(unzipped['project.json'])) as ProjectArchiveSchema;
  if (schema.format !== 'pickstick-project' && schema.format !== 'imagedit-project') {
    throw new Error('工程文件格式不匹配');
  }

  for (const r of schema.resources ?? []) {
    const bytes = unzipped[r.file];
    if (!bytes) continue;
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: r.mimeType });
    await registerBlobResource(blob, r.name, r.id);
  }

  editorState.projectName = schema.projectName || '导入工程';
  editorState.artboard = schema.artboard;
  editorState.layers = (schema.layers ?? []).map(
    (l) => upgradeLegacyLayer(l as unknown as Record<string, unknown>) as unknown as EditorLayer,
  );
  editorState.selectedLayerIds = [];
  editorState.editingTextLayerId = null;
  editorState.activeTool = 'select';
  editorState.hasProject = true;

  if (schema.libraries && schema.libraries.length > 0) {
    for (const savedLib of schema.libraries) {
      const restoredItems: AssetItem[] = [];
      for (const entry of savedLib.items) {
        if (entry.file) {
          const res = getResource(entry.file);
          if (!res) continue;
          restoredItems.push({
            id: generateId('asset'),
            name: entry.name,
            kind: res.isSvg ? 'svg' : 'bitmap',
            thumbnailUrl: res.objectUrl,
            width: res.width,
            height: res.height,
            resourceId: res.id,
          });
        } else if (entry.templateLayer) {
          const upgradedTemplate = upgradeLegacyLayer(
            JSON.parse(JSON.stringify(entry.templateLayer)) as Record<string, unknown>,
          ) as unknown as Omit<EditorLayer, 'id' | 'x' | 'y'>;
          const tempLayer = {
            ...(upgradedTemplate as TextLayer),
            id: 'thumb_tmp',
            x: 0,
            y: 0,
          } as EditorLayer;
          restoredItems.push({
            id: generateId('asset'),
            name: entry.name,
            kind: normalizeAssetKind(entry.kind),
            thumbnailUrl: renderLayerThumbnailDataUrl(tempLayer, 144),
            width: entry.width,
            height: entry.height,
            templateLayer: upgradedTemplate,
          });
        }
      }
      if (restoredItems.length > 0) {
        const lib: AssetLibrary = {
          id: generateId('lib'),
          name: savedLib.name,
          items: restoredItems,
        };
        editorState.libraries.push(lib);
        editorState.activeLibraryId = lib.id;
      }
    }
  }

  resetHistoryWithCurrentState();
  requestAnimationFrame(() => fitViewportToArtboard());
  showToast(`已恢复工程「${editorState.projectName}」`, 'success');
}

export async function exportArtboardAsImage(
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp',
  scale = 1,
  quality = 0.92,
) {
  const canvas = document.createElement('canvas');
  const forceBg =
    mimeType === 'image/jpeg' && editorState.artboard.backgroundType === 'transparent'
      ? '#ffffff'
      : undefined;

  renderArtboardComposite(canvas, editorState.artboard, editorState.layers, {
    scale,
    forceSolidBackground: forceBg,
  });

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('生成图片失败'))),
      mimeType,
      quality,
    );
  });

  const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
  const scaleTag = scale !== 1 ? `@${scale}x` : '';
  triggerBlobDownload(blob, `${sanitizeFilename(editorState.projectName)}${scaleTag}.${ext}`);
  showToast(`已导出 ${canvas.width} × ${canvas.height} ${ext.toUpperCase()} 图片`, 'success');
}

export async function copyArtboardImageToClipboard(scale = 1) {
  if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
    showToast('当前浏览器环境不支持写入图片剪贴板', 'error');
    return;
  }

  const canvas = document.createElement('canvas');
  renderArtboardComposite(canvas, editorState.artboard, editorState.layers, { scale });

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('转换 PNG 失败'))), 'image/png');
  });

  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  showToast('已复制合成图片到剪贴板', 'success');
}
