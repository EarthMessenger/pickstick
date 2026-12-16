import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath, URL } from 'node:url';

/**
 * onnxruntime-web 在源码里用 `new URL('ort-wasm-*.wasm', import.meta.url)` 引用 wasm，
 * Vite 会把 ~26MB 的 wasm 当作静态资源输出，超过 Cloudflare Pages/Workers 单文件 25MiB 限制。
 * transformers.js 在运行时已把 `env.backends.onnx.wasm.wasmPaths` 指向 jsDelivr 上同版本的 wasm，
 * 因此这份内置副本永远不会被访问，构建时直接剔除。
 */
function dropOrtWasm(): Plugin {
  return {
    name: 'pickstick:drop-ort-wasm',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (chunk.type === 'asset' && /ort-wasm.*\.wasm$/.test(fileName)) {
          delete bundle[fileName];
        }
      }
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [vue(), tailwindcss(), dropOrtWasm()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['@huggingface/transformers'],
  },
});
