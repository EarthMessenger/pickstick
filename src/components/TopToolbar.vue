<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import {
  ArrowUpRight,
  Circle,
  ClipboardCopy,
  Download,
  FileArchive,
  FolderOpen,
  Grid,
  Hand,
  ImagePlus,
  Lasso,
  Minus,
  Monitor,
  Moon,
  MousePointer2,
  Paintbrush,
  PanelLeft,
  PanelRight,
  Pencil,
  Pentagon,
  Redo2,
  Sparkles,
  Square,
  SquareDashed,
  Sun,
  Type,
  Undo2,
  Wand2,
} from '@lucide/vue';
import type { ThemeMode, ToolType } from '@/types/editor';
import BrandLogo from '@/components/BrandLogo.vue';
import {
  addImageFileToCanvas,
  canRedo,
  canUndo,
  editorState,
  redo,
  replaceOrInsertBackgroundImage,
  resolvedTheme,
  setThemeMode,
  showToast,
  systemTheme,
  undo,
} from '@/store/editor';
import {
  copyArtboardImageToClipboard,
  exportArtboardAsImage,
  exportProjectArchiveZip,
  importProjectArchiveZip,
} from '@/utils/archive';

const showExportPopover = ref(false);
const showThemePopover = ref(false);

const THEME_OPTIONS: Array<{ mode: ThemeMode; label: string }> = [
  { mode: 'light', label: '浅色模式（白天）' },
  { mode: 'dark', label: '深色模式（黑夜）' },
  { mode: 'system', label: '跟随系统' },
];

const exportFormat = ref<'image/png' | 'image/jpeg' | 'image/webp'>('image/png');
const exportScale = ref<number>(1);
const includeLibsInProject = ref(true);

const bgFileInputRef = ref<HTMLInputElement | null>(null);
const insertImgInputRef = ref<HTMLInputElement | null>(null);
const projectInputRef = ref<HTMLInputElement | null>(null);

const popoverRootRef = ref<HTMLDivElement | null>(null);
const toolsStripRef = ref<HTMLDivElement | null>(null);
const canScrollToolsLeft = ref(false);
const canScrollToolsRight = ref(false);

function updateToolsScrollIndicators() {
  const el = toolsStripRef.value;
  if (!el) return;
  const maxScroll = el.scrollWidth - el.clientWidth;
  canScrollToolsLeft.value = maxScroll > 2 && el.scrollLeft > 2;
  canScrollToolsRight.value = maxScroll > 2 && el.scrollLeft < maxScroll - 2;
}

function onToolsStripWheel(e: WheelEvent) {
  const el = toolsStripRef.value;
  if (!el || el.scrollWidth <= el.clientWidth) return;

  // Preserve native horizontal trackpad gestures when horizontal delta dominates
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
  if (e.deltaY === 0) return;

  e.preventDefault();
  const scale = e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? el.clientWidth : 1;
  el.scrollLeft += e.deltaY * scale;
  updateToolsScrollIndicators();
}

function selectTool(tool: ToolType) {
  editorState.activeTool = tool;
  showExportPopover.value = false;
  showThemePopover.value = false;
}

function chooseTheme(mode: ThemeMode) {
  setThemeMode(mode);
  showThemePopover.value = false;
}

async function onBgFileSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    await replaceOrInsertBackgroundImage(file, file.name);
  }
  input.value = '';
}

async function onInsertImageSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = input.files;
  if (files) {
    for (let i = 0; i < files.length; i++) {
      await addImageFileToCanvas(files[i], files[i].name);
    }
  }
  input.value = '';
}

async function onLoadProjectSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    try {
      await importProjectArchiveZip(file);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导入工程包失败', 'error');
    }
  }
  input.value = '';
}

function onDocumentClick(e: MouseEvent) {
  if (!popoverRootRef.value) return;
  if (!popoverRootRef.value.contains(e.target as Node)) {
    showExportPopover.value = false;
    showThemePopover.value = false;
  }
}

let toolsResizeObserver: ResizeObserver | null = null;

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentClick);
  if (toolsStripRef.value) {
    updateToolsScrollIndicators();
    toolsResizeObserver = new ResizeObserver(updateToolsScrollIndicators);
    toolsResizeObserver.observe(toolsStripRef.value);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentClick);
  toolsResizeObserver?.disconnect();
});
</script>

<template>
  <header
    ref="popoverRootRef"
    class="h-12 shrink-0 border-b border-slate-800/90 bg-slate-900/95 px-2.5 flex items-center justify-between gap-1.5 z-30"
  >
    <!-- Left Brand + File Actions -->
    <div class="flex items-center gap-1 min-w-0 shrink-0">
      <button
        type="button"
        class="p-1.5 rounded-lg text-slate-400 hover:text-slate-50 hover:bg-slate-800 transition cursor-pointer"
        :class="{ 'text-blue-400 bg-slate-800/70': editorState.leftSidebarOpen }"
        title="展开/收起左侧素材库"
        @click="editorState.leftSidebarOpen = !editorState.leftSidebarOpen"
      >
        <PanelLeft class="w-4 h-4" />
      </button>

      <div class="flex items-center gap-1.5 px-1">
        <BrandLogo class="w-5 h-5 shrink-0" />
        <span
          class="text-slate-100 font-bold text-sm tracking-tight"
          title="PickStick（拾贴）— 轻量纯前端抠图与素材贴图编辑器"
        >
          PickStick
        </span>
        <input
          v-model="editorState.projectName"
          type="text"
          class="w-20 xl:w-28 bg-transparent hover:bg-slate-800/70 focus:bg-slate-800 rounded px-1 py-0.5 text-xs text-slate-200 focus:outline-none truncate"
          title="点击重命名工程"
        />
      </div>

      <input
        ref="bgFileInputRef"
        type="file"
        accept="image/*,.svg"
        class="hidden"
        @change="onBgFileSelected"
      />
      <input
        ref="insertImgInputRef"
        type="file"
        accept="image/*,.svg"
        multiple
        class="hidden"
        @change="onInsertImageSelected"
      />
      <input
        ref="projectInputRef"
        type="file"
        accept=".zip"
        class="hidden"
        @change="onLoadProjectSelected"
      />

      <button
        type="button"
        class="flex items-center gap-1 rounded-lg bg-slate-800/90 hover:bg-slate-700 text-slate-200 text-xs px-2.5 py-1.5 transition cursor-pointer"
        title="导入或更换画板背景图"
        @click="bgFileInputRef?.click()"
      >
        <ImagePlus class="w-3.5 h-3.5 text-blue-400" />
        <span class="hidden xl:inline">{{ editorState.hasProject ? '换背景' : '导背景' }}</span>
      </button>

      <button
        type="button"
        class="flex items-center gap-1 rounded-lg bg-slate-800/90 hover:bg-slate-700 text-slate-200 text-xs px-2.5 py-1.5 transition cursor-pointer"
        title="打开本地 .pickstick.zip 工程文件继续编辑"
        @click="projectInputRef?.click()"
      >
        <FolderOpen class="w-3.5 h-3.5 text-slate-400" />
        <span class="hidden xl:inline">打开工程</span>
      </button>
    </div>

    <!-- Center Tools Strip (supports mouse wheel vertical -> horizontal scrolling) -->
    <div class="relative flex-1 min-w-0 flex items-center justify-center">
      <div
        ref="toolsStripRef"
        data-tools-strip="true"
        class="flex items-center gap-1 max-w-full overflow-x-auto no-scrollbar"
        @wheel="onToolsStripWheel"
        @scroll="updateToolsScrollIndicators"
      >
        <!-- Navigation & Vector Text -->
        <div class="flex items-center gap-0.5 shrink-0 rounded-xl bg-slate-950/80 border border-slate-800 p-0.5">
        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'select'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="选择与变换 (V)"
          @click="selectTool('select')"
        >
          <MousePointer2 class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'pan'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="平移视图 (H 或按住空格拖拽)"
          @click="selectTool('pan')"
        >
          <Hand class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'text'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="添加矢量文字 / Emoji (T)"
          @click="selectTool('text')"
        >
          <Type class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg text-slate-400 hover:text-slate-50 hover:bg-slate-800 transition cursor-pointer"
          title="直接插入外部贴图 / SVG 图层"
          @click="insertImgInputRef?.click()"
        >
          <ImagePlus class="w-4 h-4" />
        </button>
      </div>

      <!-- Drawing & Dynamic Mosaic/Blur Tools -->
      <div class="flex items-center gap-0.5 shrink-0 rounded-xl bg-slate-950/80 border border-slate-800 p-0.5">
        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'freehand'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="自由绘制画笔 (P)"
          @click="selectTool('freehand')"
        >
          <Pencil class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'line'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="直线 (按住 Shift 锁定 45°)"
          @click="selectTool('line')"
        >
          <Minus class="w-4 h-4 -rotate-45" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'arrow'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="箭头标注 (A)"
          @click="selectTool('arrow')"
        >
          <ArrowUpRight class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'rect'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="矩形框 (按住 Shift 绘制正方形)"
          @click="selectTool('rect')"
        >
          <Square class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'ellipse'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="画圈 / 椭圆 (按住 Shift 绘制正圆)"
          @click="selectTool('ellipse')"
        >
          <Circle class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'mosaic-rect'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="拉框马赛克 / 高斯模糊遮罩"
          @click="selectTool('mosaic-rect')"
        >
          <Grid class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'mosaic-brush'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="画笔涂抹马赛克 / 高斯模糊遮罩"
          @click="selectTool('mosaic-brush')"
        >
          <Paintbrush class="w-4 h-4" />
        </button>
      </div>

      <!-- Selection & Magic Cutout Tools -->
      <div class="flex items-center gap-0.5 shrink-0 rounded-xl bg-slate-950/80 border border-slate-800 p-0.5">
        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'cutout-rect'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="矩形选区抠图入库"
          @click="selectTool('cutout-rect')"
        >
          <SquareDashed class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'cutout-lasso'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="自由手绘套索抠图入库"
          @click="selectTool('cutout-lasso')"
        >
          <Lasso class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'cutout-polygon'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="多边形折线套索抠图入库"
          @click="selectTool('cutout-polygon')"
        >
          <Pentagon class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="p-1.5 rounded-lg transition cursor-pointer"
          :class="
            editorState.activeTool === 'cutout-wand'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-400 hover:text-slate-50 hover:bg-slate-800'
          "
          title="颜色容差魔棒选择入库"
          @click="selectTool('cutout-wand')"
        >
          <Wand2 class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition cursor-pointer"
          :class="
            editorState.activeTool === 'cutout-sam'
              ? 'bg-blue-600 text-white shadow'
              : 'text-slate-300 hover:text-slate-50 hover:bg-slate-800'
          "
          title="浏览器本地 AI 魔法点选抠图 (SlimSAM)"
          @click="selectTool('cutout-sam')"
        >
          <Sparkles class="w-3.5 h-3.5" />
          <span class="hidden xl:inline">AI抠图</span>
        </button>
      </div>
      </div>

      <!-- Subtle overflow edge fades when tools strip is horizontally scrollable -->
      <div
        v-if="canScrollToolsLeft"
        class="pointer-events-none absolute left-0 top-0 bottom-0 w-5 bg-gradient-to-r from-slate-900 to-transparent"
      />
      <div
        v-if="canScrollToolsRight"
        class="pointer-events-none absolute right-0 top-0 bottom-0 w-5 bg-gradient-to-l from-slate-900 to-transparent"
      />
    </div>

    <!-- Right History & Export Controls -->
    <div class="flex items-center gap-1.5 shrink-0">
      <div class="flex items-center gap-0.5 bg-slate-950/70 border border-slate-800 rounded-lg p-0.5">
        <button
          type="button"
          :disabled="!canUndo"
          class="p-1.5 rounded text-slate-300 hover:text-slate-50 hover:bg-slate-800 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          title="撤销 (Ctrl+Z)"
          @click="undo"
        >
          <Undo2 class="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          :disabled="!canRedo"
          class="p-1.5 rounded text-slate-300 hover:text-slate-50 hover:bg-slate-800 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          title="重做 (Ctrl+Y)"
          @click="redo"
        >
          <Redo2 class="w-3.5 h-3.5" />
        </button>
      </div>

      <!-- Theme Switcher (Light / Dark / Follow System) -->
      <div class="relative">
        <button
          type="button"
          class="p-1.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 text-slate-300 hover:text-slate-50 transition cursor-pointer"
          :class="{ 'text-blue-400': showThemePopover }"
          :title="
            editorState.themeMode === 'system'
              ? `外观主题: 跟随系统（当前${resolvedTheme === 'dark' ? '深色' : '浅色'}）`
              : editorState.themeMode === 'dark'
                ? '外观主题: 深色模式（黑夜）'
                : '外观主题: 浅色模式（白天）'
          "
          @click="
            showThemePopover = !showThemePopover;
            showExportPopover = false;
          "
        >
          <Monitor v-if="editorState.themeMode === 'system'" class="w-3.5 h-3.5" />
          <Sun v-else-if="editorState.themeMode === 'light'" class="w-3.5 h-3.5" />
          <Moon v-else class="w-3.5 h-3.5" />
        </button>

        <div
          v-if="showThemePopover"
          class="absolute right-0 top-10 w-44 rounded-xl border border-slate-700 bg-slate-900 p-1.5 shadow-2xl z-50 text-xs space-y-0.5"
        >
          <div class="px-2 py-1 text-[11px] font-medium text-slate-400">界面外观模式</div>
          <button
            v-for="opt in THEME_OPTIONS"
            :key="opt.mode"
            type="button"
            class="w-full flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 transition cursor-pointer"
            :class="
              editorState.themeMode === opt.mode
                ? 'bg-blue-600 text-white font-medium'
                : 'text-slate-200 hover:bg-slate-800'
            "
            @click="chooseTheme(opt.mode)"
          >
            <span class="flex items-center gap-2">
              <Sun v-if="opt.mode === 'light'" class="w-3.5 h-3.5 shrink-0" />
              <Moon v-else-if="opt.mode === 'dark'" class="w-3.5 h-3.5 shrink-0" />
              <Monitor v-else class="w-3.5 h-3.5 shrink-0" />
              <span>{{ opt.label }}</span>
            </span>
            <span
              v-if="opt.mode === 'system'"
              class="text-[10px]"
              :class="editorState.themeMode === 'system' ? 'text-white/80' : 'text-slate-400'"
            >
              {{ systemTheme === 'dark' ? '深色' : '浅色' }}
            </span>
          </button>
        </div>
      </div>

      <button
        type="button"
        :disabled="!editorState.hasProject"
        class="flex items-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none text-slate-200 text-xs px-2.5 py-1.5 transition cursor-pointer"
        title="一键复制合成图到系统剪贴板"
        @click="copyArtboardImageToClipboard(1)"
      >
        <ClipboardCopy class="w-3.5 h-3.5 text-slate-400" />
        <span class="hidden lg:inline">复制成图</span>
      </button>

      <div class="relative">
        <button
          type="button"
          :disabled="!editorState.hasProject"
          class="flex items-center gap-1 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:pointer-events-none text-white text-xs font-medium px-3 py-1.5 transition cursor-pointer"
          @click="
            showExportPopover = !showExportPopover;
            showThemePopover = false;
          "
        >
          <Download class="w-3.5 h-3.5" />
          <span>导出</span>
        </button>

        <!-- Export Popover -->
        <div
          v-if="showExportPopover"
          class="absolute right-0 top-10 w-72 rounded-xl border border-slate-700 bg-slate-900 p-3.5 shadow-2xl z-50 text-xs"
        >
          <div class="font-semibold text-slate-100 mb-2.5">导出合成图片</div>
          <div class="space-y-2.5">
            <div class="flex items-center justify-between">
              <span class="text-slate-400">图片格式</span>
              <select
                v-model="exportFormat"
                class="bg-slate-800 text-slate-100 rounded-lg px-2.5 py-1 focus:outline-none"
              >
                <option value="image/png">PNG (无损 / 支持透明)</option>
                <option value="image/jpeg">JPEG (体积小)</option>
                <option value="image/webp">WebP (高压缩支持透明)</option>
              </select>
            </div>

            <div class="flex items-center justify-between">
              <span class="text-slate-400">分辨率倍率</span>
              <div class="flex items-center gap-1 bg-slate-800 rounded-lg p-0.5">
                <button
                  v-for="s in [0.5, 1, 2]"
                  :key="s"
                  type="button"
                  class="px-2 py-0.5 rounded transition cursor-pointer"
                  :class="exportScale === s ? 'bg-blue-600 text-white' : 'text-slate-300 hover:text-slate-50'"
                  @click="exportScale = s"
                >
                  {{ s }}x
                </button>
              </div>
            </div>

            <div class="text-[11px] text-slate-400">
              输出像素:
              {{ Math.round(editorState.artboard.width * exportScale) }} ×
              {{ Math.round(editorState.artboard.height * exportScale) }} px
            </div>

            <button
              type="button"
              class="w-full rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-medium py-1.5 transition cursor-pointer"
              @click="
                exportArtboardAsImage(exportFormat, exportScale);
                showExportPopover = false;
              "
            >
              下载图片
            </button>
          </div>

          <div class="my-3 border-t border-slate-800" />

          <div class="font-semibold text-slate-100 mb-1.5">保存可继续编辑的工程包</div>
          <label class="flex items-center gap-1.5 text-slate-300 mb-2.5 cursor-pointer">
            <input v-model="includeLibsInProject" type="checkbox" class="accent-blue-400" />
            <span>同时打包当前会话内的素材库</span>
          </label>
          <button
            type="button"
            class="w-full flex items-center justify-center gap-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 font-medium py-1.5 transition cursor-pointer"
            @click="
              exportProjectArchiveZip(includeLibsInProject);
              showExportPopover = false;
            "
          >
            <FileArchive class="w-3.5 h-3.5 text-slate-400" />
            <span>导出 .pickstick.zip 工程</span>
          </button>
        </div>
      </div>

      <button
        type="button"
        class="p-1.5 rounded-lg text-slate-400 hover:text-slate-50 hover:bg-slate-800 transition cursor-pointer"
        :class="{ 'text-blue-400 bg-slate-800/70': editorState.rightSidebarOpen }"
        title="展开/收起右侧属性与图层栏"
        @click="editorState.rightSidebarOpen = !editorState.rightSidebarOpen"
      >
        <PanelRight class="w-4 h-4" />
      </button>
    </div>
  </header>
</template>
