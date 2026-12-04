// 整套导出：把快照中的每块牌渲染成独立 SVG，再打成一个 ZIP。
// 关键语义：调用方必须在「点击导出的同一时刻」传入 captureSnapshot(doc)
// 的深拷贝；本管线只读写这份快照，出图期间用户对实时文档的任何编辑
// 都不会进入本次导出。
//
// 片段复用：每个「牌 × 可见母版图层」合并覆盖后得到生效图层，
// 由 FragmentBatch 按内容键取用 <g> 片段 —— 同值共用、命中跳过生成；
// 跨导出只复用最近一次成功打包的片段库；打包失败时本批片段照留。

import JSZip from 'jszip';
import { type DocState, svgFileName } from './model';
import { renderSignSvg, renderSignSvgWithFragmentProvider } from './svg';
import {
  defaultFragmentLibrary,
  type FragmentLibrary,
  type FragmentReport,
} from './fragmentCache';

export interface ExportProgress {
  done: number;
  total: number;
  phase: 'render' | 'zip' | 'done';
}

export type ProgressListener = (p: ExportProgress) => void;

export interface ExportSignsOptions {
  /** 片段库；缺省使用页面级单例，使同一页面多次点击导出之间可以复用 */
  fragmentLibrary?: FragmentLibrary;
  /** 片段统计回报（成功提交或失败保留时各触发一次） */
  onFragmentReport?: (report: FragmentReport) => void;
  /** 确定性故障注入（单元测试用）：在指定阶段主动抛错 */
  fault?: 'render' | 'zip';
}

/** 返回的 ZIP Blob 上附带本次片段统计，方便调用方直接读取 */
export type ExportZipBlob = Blob & { fragmentReport: FragmentReport };

const YIELD_EVERY = 20;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * 自动化实测 / 控制台用的故障注入开关：
 * arm 一次后，下一次走默认片段库的 exportSignsZip 会在指定阶段抛错，
 * 用来核对「打包失败 → 本批片段照留 → 重试成功」。
 * 真实用户路径不会触发它（只有显式调用 armExportFault 才武装）。
 */
export const exportFaultInjection: {
  armed: { stage: 'render' | 'zip'; remaining: number } | null;
  arm: (stage?: 'render' | 'zip', times?: number) => void;
  armOnce: (stage?: 'render' | 'zip') => void;
  clear: () => void;
  consume: (stage: 'render' | 'zip') => boolean;
} = {
  armed: null,
  arm(stage = 'zip', times = 1) {
    this.armed = { stage, remaining: Math.max(1, times) };
  },
  armOnce(stage = 'zip') {
    this.arm(stage, 1);
  },
  clear() {
    this.armed = null;
  },
  consume(stage) {
    if (this.armed && this.armed.stage === stage) {
      this.armed.remaining -= 1;
      if (this.armed.remaining <= 0) this.armed = null;
      return true;
    }
    return false;
  },
};

export class ExportPipelineError extends Error {
  constructor(
    message: string,
    readonly stage: 'render' | 'zip',
  ) {
    super(message);
    this.name = 'ExportPipelineError';
  }
}

/**
 * 生成整套 SVG 的 ZIP Blob。
 * 每渲染 YIELD_EVERY 块就让出一次事件循环，保证出图期间界面可照常编辑。
 * 片段复用统计挂在返回 Blob 的 `fragmentReport` 上，同时经 onFragmentReport 回报。
 */
export async function exportSignsZip(
  snapshot: DocState,
  onProgress?: ProgressListener,
  options: ExportSignsOptions = {},
): Promise<ExportZipBlob> {
  const library = options.fragmentLibrary ?? defaultFragmentLibrary;
  const batch = library.beginBatch();
  const total = snapshot.signs.length;
  const zip = new JSZip();
  const folder = zip.folder('floor-signs') ?? zip;

  const fail = (stage: 'render' | 'zip', message: string): never => {
    throw new ExportPipelineError(message, stage);
  };

  try {
    for (let i = 0; i < total; i += 1) {
      const sign = snapshot.signs[i];
      // 片段取用走批次缓存：同值命中即返回共享字符串，未命中才生成
      const svg = renderSignSvgWithFragmentProvider(snapshot, sign, (layer) =>
        batch.acquire(layer).svg,
      );
      folder.file(svgFileName(i, sign), svg, { compression: 'STORE' });
      if ((i + 1) % YIELD_EVERY === 0 || i + 1 === total) {
        onProgress?.({ done: i + 1, total, phase: 'render' });
        // 让出主线程：React 可以响应期间的编辑与进度刷新
        await yieldToEventLoop();
        // 渲染阶段故障注入点（每 20 块一次）：此时本批片段已生成一部分
        if (options.fault === 'render' || exportFaultInjection.consume('render')) {
          fail('render', '模拟出图阶段失败（故障注入）：批次中断');
        }
      }
    }

    onProgress?.({ done: total, total, phase: 'zip' });
    // 打包阶段故障注入点：所有片段已齐备，ZIP 尚未生成
    if (options.fault === 'zip' || exportFaultInjection.consume('zip')) {
      fail('zip', '模拟 ZIP 打包失败（故障注入）：generateAsync 中止');
    }

    // 统一生成 Uint8Array 再包成 Blob：浏览器与 Node 测试环境行为一致
    const bytes = await zip.generateAsync(
      {
        type: 'uint8array',
        compression: 'STORE',
      },
      (meta) => {
        onProgress?.({ done: Math.round(meta.percent), total: 100, phase: 'zip' });
      },
    );
    onProgress?.({ done: total, total, phase: 'done' });

    // 成功：本批片段成为「最近一次成功打包用过的片段」，供下次导出只在其中找复用项
    const stats = batch.finalize();
    library.commitSuccess(batch);
    const report: FragmentReport = {
      ...stats,
      committed: true,
      retained: false,
      retainedPoolSize: library.retainedCount,
    };
    options.onFragmentReport?.(report);

    // 复制出独立 ArrayBuffer，兼容新版 TS 的 Uint8Array 泛型类型与 BlobPart
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    const blob = new Blob([buffer], { type: 'application/zip' }) as ExportZipBlob;
    Object.defineProperty(blob, 'fragmentReport', { value: report, enumerable: false });
    return blob;
  } catch (err) {
    // 打包失败：这批片段照留（合并进 retained，不清空、不提升为最近成功库）
    library.retainBatch(batch);
    const stats = batch.finalize();
    const report: FragmentReport = {
      ...stats,
      committed: false,
      retained: true,
      retainedPoolSize: library.retainedCount,
    };
    options.onFragmentReport?.(report);
    throw err;
  }
}

/** 单块牌的独立 SVG 字符串（供「下载此牌」使用，取调用时刻的实时状态） */
export function exportSingleSignSvg(doc: DocState, signId: string): string | null {
  const sign = doc.signs.find((s) => s.id === signId);
  return sign ? renderSignSvg(doc, sign) : null;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 延迟回收，确保浏览器已开始读取
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadTextFile(text: string, filename: string, mime = 'image/svg+xml'): void {
  downloadBlob(new Blob([text], { type: `${mime};charset=utf-8` }), filename);
}

export function timestampSlug(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
