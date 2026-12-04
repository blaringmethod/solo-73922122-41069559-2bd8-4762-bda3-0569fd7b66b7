// 可见图层片段的内容寻址复用库。
//
// 背景：一套导出有最多 500 块牌 × 十几个母版图层（数千个「牌 × 层」槽位），
// 但每块牌只对极少数属性做了稀疏覆盖，合并覆盖后绝大多数槽位的生效图层值完全相同，
// 渲染出的 <g>…</g> 片段也逐字相同。本模块把「相同生效值」的片段只生成一次、
// 在同一 ZIP 内与跨次导出之间共用。
//
// 复用范围（严格按需求）：
// 1. 同一次打包内：本批次已经取用过的片段直接共用（同值跨牌去重），不再调用渲染器；
// 2. 再次导出时：跨导出的可复用项【只】来自「最近一次成功打包实际用过的片段」
//    （lastSuccessFragments）。更早成功批次或失败批次的片段都不作为跨导出命中源；
// 3. 打包失败时，本批次已生成/取用的片段通过 retainBatch 照留到 retainedFragments
//    （不清空、不回滚），可用于排查与观测；但它不会被提升为下一次导出的复用池；
// 4. 成功打包后 commitSuccess：本批次实际入包的去重片段整体成为新的「最近成功片段」。
//
// 正确性：键由「合并覆盖后的生效图层」中所有影响 SVG 输出的字段规范化序列化得到
// （id/name 只用于界面，不参与出图，故不进键）。键相同 ⇔ 出图用到的值相同 ⇔
// renderLayerSvg 的输出必然相同，因此复用字符串不会把 A 牌的字串给 B 牌。
// 母版改字后，单独改过文字的牌其生效图层 text 仍是覆盖值 → 键不同 → 不会错用母版新字；
// 单牌把文字恢复为母版值后，生效值与母版当前值一致 → 键相同 → 自然并到同一片段。

import { renderLayerSvg } from './svg';
import type { MasterLayer } from './model';

/** 影响 `renderLayerSvg` 输出的全部字段（与 svg.ts 的渲染读取保持同步） */
const FRAGMENT_KEY_FIELDS = [
  'type',
  'visible',
  'x',
  'y',
  'width',
  'height',
  'rx',
  'rotation',
  'opacity',
  'fill',
  'stroke',
  'strokeWidth',
  'text',
  'fontSize',
  'fontFamily',
  'fontWeight',
  'align',
  'lineHeight',
  'letterSpacing',
  'd',
] as const satisfies readonly (keyof MasterLayer)[];

/**
 * 计算一个生效图层的内容键。
 * 固定字段顺序 + 字符串值 JSON 转义，保证不同构造路径得到同一图层值时键一致。
 */
export function fragmentKey(layer: MasterLayer): string {
  const parts: string[] = [];
  for (const field of FRAGMENT_KEY_FIELDS) {
    const value = layer[field];
    parts.push(`${field}=${typeof value === 'string' ? JSON.stringify(value) : String(value)}`);
  }
  return parts.join('|');
}

export type FragmentAcquireStatus = 'generated' | 'last-success' | 'batch-shared';

export interface AcquiredFragment {
  /** 可直接拼进牌 SVG 的 <g>…</g> 片段（不可见层为空串） */
  svg: string;
  key: string;
  /** generated=本次真正调用渲染器新生成；last-success=命中上次成功库；batch-shared=本批内同值共用 */
  status: FragmentAcquireStatus | 'hidden';
}

/** 一次导出批次的片段统计（供进度/UI/测试断言） */
export interface FragmentStats {
  /** 处理过的可见「牌 × 层」槽位数（不可见层不计） */
  visibleSlots: number;
  /** 本批次实际入包的不同片段数（= 新生成 + 取自上次成功库） */
  distinctFragments: number;
  /** 本次新生成的可见图层片段数（真正跳过/触发渲染器的次数；每个新键恰好一次） */
  generatedFragments: number;
  /** 命中「最近一次成功打包片段库」的不同片段数（跨导出复用） */
  reusedLastSuccessFragments: number;
  /** 本批次内同值共用的槽位次数（第二次及以后遇到同一键） */
  sharedSlots: number;
  /** 导出开始时最近成功库中的片段数 */
  lastSuccessPoolSize: number;
}

export function emptyFragmentStats(poolSize = 0): FragmentStats {
  return {
    visibleSlots: 0,
    distinctFragments: 0,
    generatedFragments: 0,
    reusedLastSuccessFragments: 0,
    sharedSlots: 0,
    lastSuccessPoolSize: poolSize,
  };
}

/**
 * 单次导出的批次上下文：持有本批去重片段表与计数。
 * 生命周期与一次 exportSignsZip 调用一致。
 */
export class FragmentBatch {
  /** 本批实际使用的去重片段：key -> svg（成功提交后即成为最近成功库） */
  readonly fragments = new Map<string, string>();
  readonly stats: FragmentStats;

  constructor(private readonly library: FragmentLibrary) {
    this.stats = emptyFragmentStats(library.lastSuccessCount);
  }

  /**
   * 取用一个【已合并覆盖】的生效图层对应的片段。
   * 命中顺序：本批已取 → 最近成功库 → 未命中则调用渲染器生成并计入「新生成」。
   */
  acquire(layer: MasterLayer): AcquiredFragment {
    if (!layer.visible) {
      return { svg: '', key: fragmentKey(layer), status: 'hidden' };
    }
    this.stats.visibleSlots += 1;
    const key = fragmentKey(layer);

    const inBatch = this.fragments.get(key);
    if (inBatch !== undefined) {
      this.stats.sharedSlots += 1;
      return { svg: inBatch, key, status: 'batch-shared' };
    }

    const fromLastSuccess = this.library.peekLastSuccess(key);
    if (fromLastSuccess !== undefined) {
      // 跨导出复用：跳过片段生成，直接共用最近一次成功打包的同值片段
      this.fragments.set(key, fromLastSuccess);
      this.stats.reusedLastSuccessFragments += 1;
      return { svg: fromLastSuccess, key, status: 'last-success' };
    }

    // 未命中任何可复用来源：现在才生成片段（命中路径不会调用 renderLayerSvg）
    const svg = renderLayerSvg(layer);
    this.fragments.set(key, svg);
    this.stats.generatedFragments += 1;
    return { svg, key, status: 'generated' };
  }

  /** 批次结束时汇总去重片段数 */
  finalize(): FragmentStats {
    this.stats.distinctFragments = this.fragments.size;
    return this.stats;
  }
}

export interface FragmentReport extends FragmentStats {
  /** 本次打包是否成功并已把本批提交为「最近成功库」 */
  committed: boolean;
  /** 打包失败时本批片段是否已照留 */
  retained: boolean;
  /** 失败后 retainedFragments 中的片段总数（含历史失败批次累积） */
  retainedPoolSize: number;
}

/**
 * 跨导出的片段库。页面生命周期内的模块级单例即它的默认实例；
 * 单元测试可 new 独立实例以隔离。
 */
export class FragmentLibrary {
  /** 最近一次成功打包用过的片段 —— 再次导出时唯一的跨导出复用来源 */
  private lastSuccessFragments = new Map<string, string>();
  /** 历次打包失败批次照留的片段（保留观测，不作为跨导出命中源） */
  private retainedFragments = new Map<string, string>();

  beginBatch(): FragmentBatch {
    return new FragmentBatch(this);
  }

  peekLastSuccess(key: string): string | undefined {
    return this.lastSuccessFragments.get(key);
  }

  get lastSuccessCount(): number {
    return this.lastSuccessFragments.size;
  }

  get retainedCount(): number {
    return this.retainedFragments.size;
  }

  /** 成功：本批片段整体替换为新的「最近一次成功打包用过的片段」 */
  commitSuccess(batch: FragmentBatch): void {
    this.lastSuccessFragments = new Map(batch.fragments);
  }

  /** 失败：这批片段照留（合并保存，不清空既有保留物，也不动最近成功库） */
  retainBatch(batch: FragmentBatch): void {
    for (const [key, svg] of batch.fragments) {
      this.retainedFragments.set(key, svg);
    }
  }

  /** 测试 / 控制台排查用 */
  snapshotLastSuccess(): ReadonlyMap<string, string> {
    return this.lastSuccessFragments;
  }

  snapshotRetained(): ReadonlyMap<string, string> {
    return this.retainedFragments;
  }

  reset(): void {
    this.lastSuccessFragments.clear();
    this.retainedFragments.clear();
  }
}

/** 网页内多次点击导出之间共享的默认片段库（与 docStore 同为模块单例） */
export const defaultFragmentLibrary = new FragmentLibrary();
