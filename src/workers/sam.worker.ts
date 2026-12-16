import {
  AutoProcessor,
  env,
  RawImage,
  SamModel,
  type SamProcessor,
  type Tensor,
} from '@huggingface/transformers';
import type { SamModelSource, SamPromptPoint } from '@/types/editor';

const MODEL_ID = 'Xenova/slimsam-77-uniform';

let loadedSource: SamModelSource | null = null;
let modelPromise: Promise<{ model: SamModel; processor: SamProcessor; device: string }> | null = null;

interface CachedImageEmbedding {
  imageId: string;
  width: number;
  height: number;
  original_sizes: [number, number][];
  reshaped_input_sizes: [number, number][];
  image_embeddings: Tensor;
  image_positional_embeddings: Tensor;
}

let cachedEmbedding: CachedImageEmbedding | null = null;

function configureModelSource(source: SamModelSource) {
  env.useBrowserCache = true;
  if (source === 'local') {
    env.allowLocalModels = true;
    env.allowRemoteModels = false;
    env.localModelPath = './models/';
  } else {
    env.allowLocalModels = false;
    env.allowRemoteModels = true;
    env.remoteHost = 'https://huggingface.co/';
    env.remotePathTemplate = '{model}/resolve/{revision}/';
  }
}

async function detectWebGpuSupport(): Promise<boolean> {
  try {
    const nav = self.navigator as Navigator & {
      gpu?: { requestAdapter: () => Promise<unknown | null> };
    };
    if (!nav.gpu) return false;
    const adapter = await nav.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function ensureModelLoaded(source: SamModelSource) {
  if (modelPromise && loadedSource === source) {
    return modelPromise;
  }

  loadedSource = source;
  configureModelSource(source);

  modelPromise = (async () => {
    const progressCallback = (info: Record<string, unknown>) => {
      self.postMessage({
        type: 'progress',
        info,
      });
    };

    const processor = (await AutoProcessor.from_pretrained(MODEL_ID, {
      progress_callback: progressCallback,
    })) as SamProcessor;

    const hasWebGpu = await detectWebGpuSupport();
    if (hasWebGpu) {
      try {
        const model = (await SamModel.from_pretrained(MODEL_ID, {
          device: 'webgpu',
          dtype: 'fp32',
          progress_callback: progressCallback,
        })) as SamModel;
        return { model, processor, device: 'WebGPU' };
      } catch {
        // Fallback smoothly to WASM q8 if WebGPU fails on current driver
      }
    }

    const model = (await SamModel.from_pretrained(MODEL_ID, {
      device: 'wasm',
      dtype: 'q8',
      progress_callback: progressCallback,
    })) as SamModel;

    return { model, processor, device: 'WASM' };
  })().catch((err) => {
    modelPromise = null;
    loadedSource = null;
    throw err;
  });

  return modelPromise;
}

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data;
  const reqId: string = msg.reqId;

  try {
    if (msg.type === 'encode') {
      const source: SamModelSource = msg.source ?? 'huggingface';
      const { model, processor, device } = await ensureModelLoaded(source);

      const imageId: string = msg.imageId;
      if (cachedEmbedding && cachedEmbedding.imageId === imageId) {
        self.postMessage({
          type: 'encoded',
          reqId,
          imageId,
          device,
        });
        return;
      }

      self.postMessage({
        type: 'status',
        status: '正在提取图像特征 (Embedding)...',
      });

      const width: number = msg.width;
      const height: number = msg.height;
      const rgba = new Uint8ClampedArray(msg.rgbaBuffer as ArrayBuffer);
      const rawImg = new RawImage(rgba, width, height, 4);

      const inputs = await (processor as unknown as (img: RawImage) => Promise<{
        pixel_values: Tensor;
        original_sizes: [number, number][];
        reshaped_input_sizes: [number, number][];
      }>)(rawImg);

      const embeddings = await model.get_image_embeddings({
        pixel_values: inputs.pixel_values,
      });

      cachedEmbedding = {
        imageId,
        width,
        height,
        original_sizes: inputs.original_sizes,
        reshaped_input_sizes: inputs.reshaped_input_sizes,
        image_embeddings: embeddings.image_embeddings,
        image_positional_embeddings: embeddings.image_positional_embeddings,
      };

      self.postMessage({
        type: 'encoded',
        reqId,
        imageId,
        device,
      });
      return;
    }

    if (msg.type === 'decode') {
      if (!modelPromise || !cachedEmbedding || cachedEmbedding.imageId !== msg.imageId) {
        throw new Error('图像特征尚未就绪，请稍候重试');
      }

      const { model, processor } = await modelPromise;
      const points: SamPromptPoint[] = msg.points ?? [];
      const box: [number, number, number, number] | null = msg.box ?? null;

      // Build SAM point prompts (+ box corner points with labels 2 & 3 when box is given)
      const rawPts: number[][] = points.map((p) => [p.x, p.y]);
      const rawLabels: number[] = points.map((p) => p.label);

      if (box) {
        rawPts.push([box[0], box[1]], [box[2], box[3]]);
        rawLabels.push(2, 3);
      }

      if (rawPts.length === 0) {
        const empty = new Uint8Array(cachedEmbedding.width * cachedEmbedding.height);
        self.postMessage(
          { type: 'decoded', reqId, maskBuffer: empty.buffer, score: 0 },
          { transfer: [empty.buffer] },
        );
        return;
      }

      const imgProcessor = (processor as unknown as {
        image_processor: {
          reshape_input_points: (
            pts: number[][][][],
            orig: [number, number][],
            reshaped: [number, number][],
          ) => Tensor;
          add_input_labels: (labels: number[][][], ptsTensor: Tensor) => Tensor;
        };
      }).image_processor;

      const input_points = imgProcessor.reshape_input_points(
        [[rawPts]],
        cachedEmbedding.original_sizes,
        cachedEmbedding.reshaped_input_sizes,
      );
      const input_labels = imgProcessor.add_input_labels([[rawLabels]], input_points);

      const outputs = await (model as unknown as (inputs: Record<string, unknown>) => Promise<{
        pred_masks: Tensor;
        iou_scores: Tensor;
      }>)({
        image_embeddings: cachedEmbedding.image_embeddings,
        image_positional_embeddings: cachedEmbedding.image_positional_embeddings,
        input_points,
        input_labels,
      });

      const masks = await processor.post_process_masks(
        outputs.pred_masks,
        cachedEmbedding.original_sizes,
        cachedEmbedding.reshaped_input_sizes,
      );

      const maskTensor = masks[0];
      const scores = outputs.iou_scores.data as Float32Array;
      let bestChannel = 0;
      let bestScore = -Infinity;
      for (let i = 0; i < scores.length; i++) {
        if (scores[i] > bestScore) {
          bestScore = scores[i];
          bestChannel = i;
        }
      }

      const numPixels = cachedEmbedding.width * cachedEmbedding.height;
      const channelOffset = bestChannel * numPixels;
      const srcData = maskTensor.data;
      const outMask = new Uint8Array(numPixels);
      for (let i = 0; i < numPixels; i++) {
        outMask[i] = srcData[channelOffset + i] ? 255 : 0;
      }

      self.postMessage(
        {
          type: 'decoded',
          reqId,
          maskBuffer: outMask.buffer,
          score: Number(bestScore.toFixed(3)),
        },
        { transfer: [outMask.buffer] },
      );
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      reqId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
