import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import {
  createInitialDoc,
  setSignCount,
  updateMasterLayer,
  restoreOverrideItem,
  captureSnapshot,
  resolveLayer,
  svgFileName,
  type DocState,
} from '../src/core/model';
import { renderSignSvg } from '../src/core/svg';
import { exportSignsZip, ExportPipelineError } from '../src/core/exporter';
import {
  FragmentLibrary,
  FragmentBatch,
  fragmentKey,
} from '../src/core/fragmentCache';

/** 独立计算一份文档里所有「牌 × 可见层」生效片段的内容键集合 */
function expectedKeys(doc: DocState): Set<string> {
  const keys = new Set<string>();
  for (const sign of doc.signs) {
    for (const master of doc.layers) {
      if (!master.visible) continue;
      const effective = resolveLayer(master, sign.overrides[master.id]);
      keys.add(fragmentKey(effective));
    }
  }
  return keys;
}

async function readZipSvgs(blob: Blob): Promise<Map<string, string>> {
  const archive = await JSZip.loadAsync(await blob.arrayBuffer());
  const map = new Map<string, string>();
  for (const f of Object.values(archive.files)) {
    if (f.dir || !f.name.endsWith('.svg')) continue;
    // 键统一用 ZIP 内的文件名（basename），与 svgFileName() 对齐
    map.set(f.name.split('/').pop() ?? f.name, await f.async('string'));
  }
  return map;
}

describe('片段内容键', () => {
  it('相同生效值键相同；改母版文字、单牌私改文字、恢复后键的归并符合继承语义', () => {
    let doc = createInitialDoc();
    const masterTitle = doc.layers.find((l) => l.id === 'layer-title')!;
    const sign1 = doc.signs[0]; // 文字覆盖为 1F · 大厅导览
    const sign4 = doc.signs[3]; // 无标题覆盖

    const kMasterOld = fragmentKey(masterTitle);
    const kSign1Own = fragmentKey(resolveLayer(masterTitle, sign1.overrides['layer-title']));
    const kSign4Follows = fragmentKey(resolveLayer(masterTitle, sign4.overrides['layer-title']));
    expect(kSign4Follows).toBe(kMasterOld); // 未覆盖 → 与母版同值同键
    expect(kSign1Own).not.toBe(kMasterOld); // 单独改过文字 → 不同键，不会共用母版片段

    doc = updateMasterLayer(doc, 'layer-title', { text: '母版新标题 V2' });
    const masterNew = doc.layers.find((l) => l.id === 'layer-title')!;
    const kMasterNew = fragmentKey(masterNew);
    expect(kMasterNew).not.toBe(kMasterOld);
    // 牌 001 仍用自己的字 → 键依旧是私改片段，不跟随母版新键
    const sign1After = doc.signs[0];
    expect(fragmentKey(resolveLayer(masterNew, sign1After.overrides['layer-title']))).toBe(kSign1Own);

    // 把 001 的文字项恢复为母版当前值 → 生效值 == 母版新值 → 键并入母版新键
    doc = restoreOverrideItem(doc, 'sign-001', 'layer-title', 'text');
    const sign1Restored = doc.signs[0];
    expect(sign1Restored.overrides['layer-title']).toBeUndefined();
    expect(fragmentKey(resolveLayer(masterNew, sign1Restored.overrides['layer-title']))).toBe(
      kMasterNew,
    );
  });

  it('键只由渲染相关字段决定，与图层对象的字段书写顺序无关', () => {
    const doc = createInitialDoc();
    const layer = doc.layers.find((l) => l.id === 'layer-subtitle')!;
    // 按与接口声明不同的顺序重建同一组键值（含 id/name）
    const entries = Object.entries(layer) as [keyof typeof layer, unknown][];
    const reordered = Object.fromEntries([...entries].reverse()) as unknown as typeof layer;
    expect(fragmentKey(reordered)).toBe(fragmentKey(layer));
  });
});

describe('同包内片段共用（500 牌规模）', () => {
  it('7000 个可见槽位只生成去重后的片段数，且缓存拼装的 SVG 与纯渲染逐字一致', async () => {
    const doc = setSignCount(createInitialDoc(), 500);
    const snapshot = captureSnapshot(doc);
    const lib = new FragmentLibrary();
    const blob = await exportSignsZip(snapshot, undefined, { fragmentLibrary: lib });
    const report = blob.fragmentReport;

    const keys = expectedKeys(snapshot);
    expect(keys.size).toBeGreaterThan(0);
    expect(report.visibleSlots).toBe(500 * snapshot.layers.filter((l) => l.visible).length);
    expect(report.generatedFragments).toBe(keys.size); // 首次导出、库为空：每个不同键生成一次
    expect(report.distinctFragments).toBe(keys.size);
    expect(report.reusedLastSuccessFragments).toBe(0);
    expect(report.sharedSlots).toBe(report.visibleSlots - keys.size); // 其余槽位全部包内共用
    expect(report.committed).toBe(true);
    expect(lib.lastSuccessCount).toBe(keys.size);

    const svgs = await readZipSvgs(blob);
    expect(svgs.size).toBe(500);
    // 逐牌与不经过缓存的纯渲染结果比对：共用片段不改变任何一个文件
    for (let i = 0; i < snapshot.signs.length; i += 1) {
      const sign = snapshot.signs[i];
      const name = svgFileName(i, sign);
      const fromZip = svgs.get(name);
      expect(fromZip, `缺少 ${name}`).toBeTruthy();
      expect(fromZip).toBe(renderSignSvg(snapshot, sign));
      expect(fromZip).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(fromZip!.trimEnd().endsWith('</svg>')).toBe(true);
    }
  });
});

describe('跨导出复用：只认最近一次成功打包的片段', () => {
  it('改母版文字后仅 1 个新片段；私改文字的牌仍用自己的字；恢复后零新增并并入母版片段', async () => {
    let doc = createInitialDoc(); // 12 牌，含 001/002/003 三处种子覆盖
    const lib = new FragmentLibrary();

    // 第一次成功打包：建立「最近成功片段库」
    const snapA = captureSnapshot(doc);
    const blobA = await exportSignsZip(snapA, undefined, { fragmentLibrary: lib });
    const keysA = expectedKeys(snapA);
    expect(blobA.fragmentReport.generatedFragments).toBe(keysA.size);
    expect(blobA.fragmentReport.committed).toBe(true);

    // 改母版主标题文字（只改 text 一个值）
    doc = updateMasterLayer(doc, 'layer-title', { text: '母版新标题-V2实测' });
    const snapB = captureSnapshot(doc);
    const keysB = expectedKeys(snapB);
    const newKeys = [...keysB].filter((k) => !keysA.has(k));
    expect(newKeys).toHaveLength(1); // 只有母版主标题这一个键发生变化

    const blobB = await exportSignsZip(snapB, undefined, { fragmentLibrary: lib });
    const repB = blobB.fragmentReport;
    expect(repB.generatedFragments).toBe(1); // 命中复用 → 跳过其余全部片段生成
    expect(repB.reusedLastSuccessFragments).toBe(keysB.size - 1);
    expect(repB.committed).toBe(true);
    expect(lib.lastSuccessCount).toBe(keysB.size);

    const svgsB = await readZipSvgs(blobB);
    const textOf = (index: number) =>
      svgsB.get(svgFileName(index, snapB.signs[index]))!;
    // 未改过标题的 004 跟随母版新字
    expect(textOf(3)).toContain('母版新标题-V2实测');
    // 单独改过文字的 001 仍用自己的字，且不含母版新字
    expect(textOf(0)).toContain('1F · 大厅导览');
    expect(textOf(0)).not.toContain('母版新标题-V2实测');
    // 003 的文字+金色填充双覆盖保持
    expect(textOf(2)).toContain('3F · 餐饮导览');
    expect(textOf(2)).toContain('fill="#FFD98A"');
    expect(textOf(2)).not.toContain('母版新标题-V2实测');

    // 把 001 的标题文字恢复为母版当前值
    doc = restoreOverrideItem(doc, 'sign-001', 'layer-title', 'text');
    const snapC = captureSnapshot(doc);
    const keysC = expectedKeys(snapC);
    expect([...keysC].every((k) => keysB.has(k))).toBe(true); // 恢复后所有键都在上次成功批里

    const blobC = await exportSignsZip(snapC, undefined, { fragmentLibrary: lib });
    const repC = blobC.fragmentReport;
    expect(repC.generatedFragments).toBe(0); // 没有任何新值 → 零片段生成
    expect(repC.reusedLastSuccessFragments).toBe(keysC.size);
    expect(repC.committed).toBe(true);

    const svgsC = await readZipSvgs(blobC);
    const sign001C = svgsC.get(svgFileName(0, snapC.signs[0]))!;
    expect(sign001C).toContain('母版新标题-V2实测'); // 恢复后取母版当前值
    expect(sign001C).not.toContain('1F · 大厅导览');
  });
});

describe('打包失败：本批片段照留，且不污染最近成功库；重试成功', () => {
  it('ZIP 阶段失败后保留本批片段、最近成功库不变；重试按规则复用/生成并产出完整 ZIP', async () => {
    let doc = setSignCount(createInitialDoc(), 60);
    const lib = new FragmentLibrary();
    const snap0 = captureSnapshot(doc);
    const keys0 = expectedKeys(snap0);

    // 第一次导出就在 ZIP 阶段失败（库为空）
    let failureReport: any = null;
    await expect(
      exportSignsZip(snap0, undefined, {
        fragmentLibrary: lib,
        fault: 'zip',
        onFragmentReport: (r) => {
          failureReport = r;
        },
      }),
    ).rejects.toBeInstanceOf(ExportPipelineError);

    expect(failureReport.committed).toBe(false);
    expect(failureReport.retained).toBe(true);
    expect(failureReport.distinctFragments).toBe(keys0.size);
    expect(failureReport.generatedFragments).toBe(keys0.size);
    expect(lib.retainedCount).toBe(keys0.size); // 这批片段照留
    expect(lib.lastSuccessCount).toBe(0); // 失败不产生「最近成功」池

    // 重试（去掉故障）：失败保留库不作为跨导出命中源（规则：只认最近成功打包），
    // 因此仍需生成全部片段，但产物完整正确
    const retry = await exportSignsZip(snap0, undefined, { fragmentLibrary: lib });
    expect(retry.fragmentReport.committed).toBe(true);
    expect(retry.fragmentReport.generatedFragments).toBe(keys0.size);
    expect(lib.lastSuccessCount).toBe(keys0.size);
    const retrySvgs = await readZipSvgs(retry);
    expect(retrySvgs.size).toBe(60);

    // 在已有成功库之后改一处母版文字，再让第二次导出在打包阶段失败
    doc = updateMasterLayer(doc, 'layer-title', { text: '失败重试场景-母版改字' });
    const snap1 = captureSnapshot(doc);
    const keys1 = expectedKeys(snap1);
    const newKeyCount = [...keys1].filter((k) => !keys0.has(k)).length;
    expect(newKeyCount).toBe(1);

    let fail2Report: any = null;
    await expect(
      exportSignsZip(snap1, undefined, {
        fragmentLibrary: lib,
        fault: 'zip',
        onFragmentReport: (r) => {
          fail2Report = r;
        },
      }),
    ).rejects.toBeInstanceOf(ExportPipelineError);

    // 失败批次的取用来自己的批次+最近成功库：1 个新键生成，其余命中上次成功
    expect(fail2Report.generatedFragments).toBe(1);
    expect(fail2Report.reusedLastSuccessFragments).toBe(keys1.size - 1);
    expect(fail2Report.retained).toBe(true);
    // 失败批次的新片段并入保留库（照留），旧保留物也仍在
    expect(lib.retainedCount).toBe(keys0.size + 1);
    // 最近成功库仍是上一次成功的 keys0，未被失败批次替换
    expect(lib.lastSuccessCount).toBe(keys0.size);
    expect(lib.snapshotLastSuccess().has(fragmentKey(doc.layers.find((l) => l.id === 'layer-title')!))).toBe(
      false,
    );

    // 再次重试：新键不在「最近成功库」中 → 生成这 1 个；其余复用；成功后提交新池
    const finalBlob = await exportSignsZip(snap1, undefined, { fragmentLibrary: lib });
    expect(finalBlob.fragmentReport.generatedFragments).toBe(1);
    expect(finalBlob.fragmentReport.reusedLastSuccessFragments).toBe(keys1.size - 1);
    expect(finalBlob.fragmentReport.committed).toBe(true);
    expect(lib.lastSuccessCount).toBe(keys1.size);

    const finalSvgs = await readZipSvgs(finalBlob);
    expect(finalSvgs.size).toBe(60);
    const sign4 = finalSvgs.get(svgFileName(3, snap1.signs[3]))!;
    expect(sign4).toContain('失败重试场景-母版改字');
    // 001 的私改文字不受母版改字影响
    expect(finalSvgs.get(svgFileName(0, snap1.signs[0]))).toContain('1F · 大厅导览');
  });

  it('渲染阶段失败也保留已生成的批次片段', async () => {
    const doc = setSignCount(createInitialDoc(), 60);
    const lib = new FragmentLibrary();
    let report: any = null;
    await expect(
      exportSignsZip(captureSnapshot(doc), undefined, {
        fragmentLibrary: lib,
        fault: 'render',
        onFragmentReport: (r) => {
          report = r;
        },
      }),
    ).rejects.toBeInstanceOf(ExportPipelineError);
    expect(report.retained).toBe(true);
    expect(report.distinctFragments).toBeGreaterThan(0);
    expect(lib.retainedCount).toBe(report.distinctFragments);
    expect(lib.lastSuccessCount).toBe(0);
  });
});

describe('FragmentBatch 单元行为', () => {
  it('同一图层连续取用只渲染一次，状态依次为 generated / batch-shared', () => {
    const lib = new FragmentLibrary();
    const batch = lib.beginBatch();
    const layer = createInitialDoc().layers.find((l) => l.id === 'layer-gold-bar')!;
    const first = batch.acquire(layer);
    const second = batch.acquire(layer);
    expect(first.status).toBe('generated');
    expect(second.status).toBe('batch-shared');
    expect(first.svg).toBe(second.svg);
    expect(batch.stats.generatedFragments).toBe(1);
    expect(batch.stats.sharedSlots).toBe(1);
    expect(batch.finalize().distinctFragments).toBe(1);
  });

  it('不可见图层返回空片段且不计入可见槽位', () => {
    const lib = new FragmentLibrary();
    const batch = new FragmentBatch(lib);
    const layer = { ...createInitialDoc().layers.find((l) => l.id === 'layer-gold-bar')!, visible: false };
    const got = batch.acquire(layer);
    expect(got.svg).toBe('');
    expect(got.status).toBe('hidden');
    expect(batch.stats.visibleSlots).toBe(0);
  });
});
