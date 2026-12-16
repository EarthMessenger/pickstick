import { reactive } from 'vue';
import type { SamModelSource, SamPromptPoint } from '@/types/editor';
import { generateId } from '@/store/resources';

export const samStatus = reactive({
  modelReady: false,
  loadingModel: false,
  encodingImage: false,
  decodingMask: false,
  device: '' as string,
  progressText: '' as string,
  progressPercent: 0,
  encodedImageId: '' as string,
  errorMessage: '' as string,
});

let worker: Worker | null = null;
const pendingResolvers = new Map<
  string,
  { resolve: (val: unknown) => void; reject: (err: Error) => void }
>();

const fileProgressMap = new Map<string, { loaded: number; total: number }>();

function getOrCreateWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('../workers/sam.worker.ts', import.meta.url), {
    type: 'module',
  });

  worker.onmessage = (e: MessageEvent) => {
    const msg = e.data;

    if (msg.type === 'progress') {
      const info = msg.info ?? {};
      if (info.status === 'initiate' || info.status === 'download' || info.status === 'progress') {
        samStatus.loadingModel = true;
        const file = String(info.file ?? 'model');
        if (typeof info.loaded === 'number' && typeof info.total === 'number' && info.total > 0) {
          fileProgressMap.set(file, { loaded: info.loaded, total: info.total });
          let sumLoaded = 0;
          let sumTotal = 0;
          for (const v of fileProgressMap.values()) {
            sumLoaded += v.loaded;
            sumTotal += v.total;
          }
          const pct = sumTotal > 0 ? Math.min(99, Math.round((sumLoaded / sumTotal) * 100)) : 0;
          const mbLoaded = (sumLoaded / (1024 * 1024)).toFixed(1);
          const mbTotal = (sumTotal / (1024 * 1024)).toFixed(1);
          samStatus.progressPercent = pct;
          samStatus.progressText = `下载 SlimSAM 模型 (${mbLoaded} / ${mbTotal} MB)`;
        } else if (typeof info.progress === 'number') {
          samStatus.progressPercent = Math.round(info.progress);
          samStatus.progressText = `加载 ${file} (${Math.round(info.progress)}%)`;
        }
      } else if (info.status === 'ready') {
        samStatus.loadingModel = false;
        samStatus.modelReady = true;
        samStatus.progressPercent = 100;
      }
      return;
    }

    if (msg.type === 'status') {
      samStatus.progressText = String(msg.status || '');
      return;
    }

    const reqId: string | undefined = msg.reqId;
    if (!reqId) return;
    const pending = pendingResolvers.get(reqId);
    if (!pending) return;
    pendingResolvers.delete(reqId);

    if (msg.type === 'error') {
      samStatus.loadingModel = false;
      samStatus.encodingImage = false;
      samStatus.decodingMask = false;
      samStatus.errorMessage = String(msg.message || 'AI 模型运行失败');
      pending.reject(new Error(samStatus.errorMessage));
      return;
    }

    if (msg.type === 'encoded') {
      samStatus.loadingModel = false;
      samStatus.encodingImage = false;
      samStatus.modelReady = true;
      samStatus.device = String(msg.device || 'WASM');
      samStatus.encodedImageId = String(msg.imageId || '');
      samStatus.progressText = '';
      samStatus.errorMessage = '';
      pending.resolve(msg);
      return;
    }

    if (msg.type === 'decoded') {
      samStatus.decodingMask = false;
      const mask = new Uint8Array(msg.maskBuffer as ArrayBuffer);
      pending.resolve({ mask, score: msg.score as number });
    }
  };

  return worker;
}

export async function encodeImageForSam(
  imageId: string,
  imageData: ImageData,
  source: SamModelSource,
): Promise<void> {
  if (samStatus.encodedImageId === imageId && samStatus.modelReady && !samStatus.errorMessage) {
    return;
  }

  samStatus.errorMessage = '';
  samStatus.encodingImage = true;
  if (!samStatus.modelReady) {
    samStatus.loadingModel = true;
    samStatus.progressText = '正在初始化本地 SlimSAM 模型...';
  } else {
    samStatus.progressText = '正在提取目标图像特征...';
  }

  const w = getOrCreateWorker();
  const reqId = generateId('sam_enc');
  const rgbaCopy = new Uint8ClampedArray(imageData.data).buffer;

  await new Promise((resolve, reject) => {
    pendingResolvers.set(reqId, { resolve, reject });
    w.postMessage(
      {
        type: 'encode',
        reqId,
        imageId,
        width: imageData.width,
        height: imageData.height,
        rgbaBuffer: rgbaCopy,
        source,
      },
      [rgbaCopy],
    );
  });
}

export async function decodeSamMask(
  imageId: string,
  points: SamPromptPoint[],
  box: [number, number, number, number] | null = null,
): Promise<{ mask: Uint8Array; score: number }> {
  samStatus.decodingMask = true;
  samStatus.errorMessage = '';
  const w = getOrCreateWorker();
  const reqId = generateId('sam_dec');

  const result = await new Promise<{ mask: Uint8Array; score: number }>((resolve, reject) => {
    pendingResolvers.set(reqId, {
      resolve: resolve as (val: unknown) => void,
      reject,
    });
    w.postMessage({
      type: 'decode',
      reqId,
      imageId,
      // Vue reactive proxies cannot be structured-cloned → send plain copies
      points: points.map((p) => ({ x: p.x, y: p.y, label: p.label })),
      box: box ? ([box[0], box[1], box[2], box[3]] as [number, number, number, number]) : null,
    });
  });

  return result;
}
