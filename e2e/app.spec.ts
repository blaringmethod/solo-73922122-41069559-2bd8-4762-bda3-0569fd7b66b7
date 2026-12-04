import { test, expect, type Page } from '@playwright/test';
import JSZip from 'jszip';
import fs from 'node:fs';

const OUT_DIR = '/tmp/e2e';

declare global {
  interface Window {
    __FG?: {
      docStore: { getSnapshot: () => any; commit: (d: any) => void; snapshot: () => any };
      exportSignsZip: (doc: any, onProgress?: (p: any) => void, options?: any) => Promise<Blob>;
      model: Record<string, any>;
      fragmentLibrary: { retainedCount: number; lastSuccessCount: number };
      armExportFault: (stage?: 'render' | 'zip', times?: number) => void;
      clearExportFault: () => void;
    };
  }
}

test.beforeAll(() => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
});

test.describe('删层重建与单牌定制（真实界面操作）', () => {
  test('删层清除各牌改动，同名重加从母版值开始；拖拽与逐项恢复生效', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.sign-row')).toHaveCount(12);
    // 默认打开 001，且种子覆盖了主标题文字
    await expect(page.locator('.stage-svg')).toContainText('1F · 大厅导览');
    await page.screenshot({ path: `${OUT_DIR}/01-default-sign001.png` });

    // 打开 005 号牌（种子里它没有任何改动）
    await page.locator('.sign-row', { hasText: '005 · B1 停车' }).click();
    await expect(page.locator('.mode-segmented button.seg-active')).toContainText('005');

    // 母版添加一个文字层
    await page.locator('.add-layer-grid button', { hasText: '文字层' }).click();
    await expect(page.locator('.context-chip.chip-master')).toContainText('直接改母版');

    // 命名为「实测同名层」并写母版文字
    const nameInput = page.locator('.property-card .layer-form > .field-row:first-child input.text-input');
    await nameInput.fill('实测同名层');
    const masterTextArea = page.locator('.property-card textarea').first();
    await masterTextArea.fill('母版默认文字AAA');
    await page.screenshot({ path: `${OUT_DIR}/02-master-new-layer.png` });

    const tempRow = () => page.locator('.layer-row', { hasText: '实测同名层' }).last();
    await expect(tempRow()).toBeVisible();

    // 回到 005 牌的单牌上下文（新增图层后模式被切到母版）
    await page.locator('.sign-row', { hasText: '005 · B1 停车' }).click();
    await expect(page.locator('.context-chip.chip-sign')).toContainText('005');

    // 在单牌属性里改文字 → 形成该牌对该层的文字覆盖
    await page.locator('.property-card textarea').first().fill('牌005私改文字BBB');
    await expect(page.locator('.stage-svg')).toContainText('牌005私改文字BBB');

    // 在画布上真实拖动该层的透明命中区 → 形成位置覆盖
    const hitRect = page
      .locator('.stage-svg .stage-layer', {
        has: page.locator('title', { hasText: '实测同名层' }),
      })
      .locator('rect[fill="transparent"]');
    await hitRect.waitFor({ state: 'visible' });
    const box = await hitRect.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width / 2 + 90, box!.y + box!.height / 2 + 55, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(150);

    const changeGroup = page.locator('.change-group', { hasText: '实测同名层' });
    await expect(changeGroup).toBeVisible();
    await expect(changeGroup).toContainText('文字内容');
    await expect(changeGroup).toContainText('图层位置');
    await page.screenshot({ path: `${OUT_DIR}/03-sign-overrides.png` });

    // 逐项恢复「文字内容」：文字回到母版当前值，位置覆盖保留
    const textItem = changeGroup.locator('.change-item', { hasText: '文字内容' });
    await textItem.getByRole('button', { name: /恢复/ }).click();
    await expect(changeGroup).not.toContainText('文字内容');
    await expect(changeGroup).toContainText('图层位置');
    await expect(page.locator('.property-card textarea').first()).toHaveValue('母版默认文字AAA');

    // 母版删层（两步确认）→ 各牌该层改动一并清除
    await tempRow().locator('button[aria-label="删除 实测同名层"]').click();
    await tempRow().locator('button.confirm-delete').click();
    await expect(page.locator('.layer-row', { hasText: '实测同名层' })).toHaveCount(0);
    // 改动清空后清单区渲染空状态（.change-list 不再存在），整个恢复卡片不应再出现该层名
    await expect(page.locator('.inspector-card')).not.toContainText('实测同名层');

    const overridesAfterDelete = await page.evaluate(() => {
      const d = (window as any).__FG.docStore.getSnapshot();
      const s5 = d.signs.find((s: any) => s.name.includes('005'));
      return s5.overrides;
    });
    expect(Object.keys(overridesAfterDelete)).toHaveLength(0);
    await page.screenshot({ path: `${OUT_DIR}/04-after-delete.png` });

    // 重新添加「同名层」：新 id、无任何覆盖、从母版默认值「新文字层」开始
    await page.locator('.add-layer-grid button', { hasText: '文字层' }).click();
    await page.locator('.property-card .layer-form > .field-row:first-child input.text-input').fill('实测同名层');
    await page.locator('.sign-row', { hasText: '005 · B1 停车' }).click();

    // 005 此时无任何改动 → 恢复卡片显示空状态，不含同名层的改动分组
    await expect(page.locator('.inspector-card')).toContainText('没有任何单独改动');
    await expect(page.locator('.inspector-card')).not.toContainText('实测同名层');
    await expect(page.locator('.stage-svg')).toContainText('新文字层');
    await expect(page.locator('.stage-svg')).not.toContainText('牌005私改文字BBB');

    const recreateCheck = await page.evaluate(() => {
      const d = (window as any).__FG.docStore.getSnapshot();
      const layer = d.layers.find((l: any) => l.name === '实测同名层');
      const s5 = d.signs.find((s: any) => s.name.includes('005'));
      return { newId: layer.id, hasOverride: Boolean(s5.overrides[layer.id]), text: layer.text };
    });
    expect(recreateCheck.text).toBe('新文字层');
    expect(recreateCheck.hasOverride).toBe(false);
    await page.screenshot({ path: `${OUT_DIR}/05-after-recreate-same-name.png` });
  });

  test('母版改动只传播给未改过的属性；单牌恢复取母版当前值', async ({ page }) => {
    await page.goto('/');
    // 001 的主标题文字被覆盖；在母版改主标题字号与文字
    await page.locator('.mode-segmented button', { hasText: '母版预览' }).click();
    await page.locator('.layer-row', { hasText: '主标题' }).first().click();
    const textArea = page.locator('.property-card textarea').first();
    await textArea.fill('母版标题已改版');
    // 主标题是文字层：字号字段的 aria-label 为「字号」（旋转/透明度才是 range-number）
    await page.locator('input[aria-label="字号"]').fill('120');

    // 001：文字保持私改值，但字号跟随母版 120
    await page.locator('.sign-row', { hasText: '001 · 一层大厅' }).click();
    await expect(page.locator('.stage-svg')).toContainText('1F · 大厅导览');
    const s1 = await page.evaluate(() => {
      const d = (window as any).__FG.docStore.getSnapshot();
      const layer = d.layers.find((l: any) => l.id === 'layer-title');
      const s = d.signs[0];
      const eff = { ...layer, ...(s.overrides['layer-title'] ?? {}) };
      return { text: eff.text, fontSize: eff.fontSize };
    });
    expect(s1.text).toBe('1F · 大厅导览');
    expect(s1.fontSize).toBe(120);

    // 004 完全未改标题 → 文字跟随母版
    await page.locator('.sign-row', { hasText: '004 · 四层展厅' }).click();
    await expect(page.locator('.stage-svg')).toContainText('母版标题已改版');

    // 001 逐项恢复文字 → 立即拿到母版当前文字
    await page.locator('.sign-row', { hasText: '001 · 一层大厅' }).click();
    const titleGroup = page.locator('.change-group', { hasText: '主标题' });
    await titleGroup.locator('.change-item', { hasText: '文字内容' }).getByRole('button', { name: /恢复/ }).click();
    await expect(page.locator('.stage-svg')).toContainText('母版标题已改版');
  });
});

test.describe('整套导出', () => {
  test('真实按钮导出 500 块 ZIP：500 个独立 SVG，点击后改版不进入文件', async ({ page }) => {
    await page.goto('/');
    await page.locator('button', { hasText: '排满 500' }).click();
    await expect(page.locator('.sign-row')).toHaveCount(500);

    const titleAtClick = await page.evaluate(() =>
      (window as any).__FG.docStore.getSnapshot().layers.find((l: any) => l.id === 'layer-title').text,
    );
    expect(titleAtClick).toBe('楼层导览');

    const downloadPromise = page.waitForEvent('download', { timeout: 90_000 });
    await page.locator('button.export-btn').click();

    // 点击导出后立刻在界面上改版母版（尽量落在出图期间；快照在点击时已生成）
    await page.locator('.mode-segmented button', { hasText: '母版预览' }).click();
    await page.locator('.layer-row', { hasText: '主标题' }).first().click();
    await page.locator('.property-card textarea').first().fill('出图途中UI改版-MARKER');

    const download = await downloadPromise;
    const zipPath = `${OUT_DIR}/full-500.zip`;
    await download.saveAs(zipPath);
    await expect(page.locator('.export-status')).toContainText('已打包 500 块牌');
    await page.screenshot({ path: `${OUT_DIR}/06-export-done.png` });

    const archive = await JSZip.loadAsync(fs.readFileSync(zipPath));
    const svgs = Object.values(archive.files).filter((f) => f.name.endsWith('.svg'));
    expect(svgs).toHaveLength(500);
    let markerHits = 0;
    let firstSignText = '';
    for (const f of svgs) {
      const text = await f.async('string');
      expect(text).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(text.trimEnd().endsWith('</svg>')).toBe(true);
      if (text.includes('出图途中UI改版-MARKER')) markerHits += 1;
      if (f.name.includes('sign-001-')) firstSignText = text;
    }
    expect(markerHits).toBe(0);
    expect(firstSignText).toContain('1F · 大厅导览');
  });

  test('浏览器内确定性交错：导出回调进行中改实时文档，快照产物不变', async ({ page }) => {
    await page.goto('/');
    await page.locator('button', { hasText: '排满 500' }).click();
    await expect(page.locator('.sign-row')).toHaveCount(500);

    const probe = await page.evaluate(async () => {
      const FG = (window as any).__FG;
      const snapshot = FG.model.captureSnapshot(FG.docStore.getSnapshot());
      const marker = `E2E-INTERLEAVE-${Date.now()}`;
      let mutated = false;
      const blob = await FG.exportSignsZip(snapshot, (p: any) => {
        if (p.done >= 50 && !mutated) {
          mutated = true;
          FG.docStore.commit(
            FG.model.updateMasterLayer(FG.docStore.getSnapshot(), 'layer-title', { text: marker }),
          );
        }
      });
      const b64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
      return { mutated, marker, b64, size: blob.size };
    });

    expect(probe.mutated).toBe(true);
    const archive = await JSZip.loadAsync(Buffer.from(probe.b64, 'base64'));
    const svgs = Object.values(archive.files).filter((f) => f.name.endsWith('.svg'));
    expect(svgs).toHaveLength(500);
    for (const f of svgs) {
      const text = await f.async('string');
      expect(text).not.toContain(probe.marker);
      expect(text).toContain('xmlns="http://www.w3.org/2000/svg"');
    }
  });
});

test.describe('片段复用优化：500 牌改母版 / 恢复单牌 / 失败重试', () => {
  // 从下载的 ZIP 中按牌序号取 SVG 文本
  async function svgByName(archive: JSZip, prefix: string): Promise<string> {
    const file = archive.file(new RegExp(prefix));
    expect(file, `ZIP 中缺少 ${prefix}…`).toBeTruthy();
    return file![0].async('string');
  }

  test('首轮 17 个新片段；改母版仅 1 个新片段且私改牌保留自己的字；恢复后 0 新增；打包失败照留并可重试', async ({
    page,
  }) => {
    await page.goto('/');
    await page.locator('button', { hasText: '排满 500' }).click();
    await expect(page.locator('.sign-row')).toHaveCount(500);

    const exportViaButton = async (label: string): Promise<string> => {
      const downloadPromise = page.waitForEvent('download', { timeout: 90_000 });
      await page.locator('button.export-btn').click();
      const download = await downloadPromise;
      const zipPath = `${OUT_DIR}/frag-${label}.zip`;
      await download.saveAs(zipPath);
      await expect(page.getByTestId('export-done-message')).toContainText('已打包 500 块牌', {
        timeout: 60_000,
      });
      return zipPath;
    };

    // —— 第一次导出：页面内片段库为空，14 个母版默认片段 + 3 个种子覆盖变体 = 17 个新片段 ——
    const zip1 = await exportViaButton('1-first');
    await expect(page.getByTestId('fragment-stats')).toContainText('本次新生成 17 个可见图层片段');
    await expect(page.getByTestId('fragment-stats')).toContainText('包内同值共用 6983 处');
    await page.screenshot({ path: `${OUT_DIR}/07-fragment-first-export.png` });

    const arch1 = await JSZip.loadAsync(fs.readFileSync(zip1));
    expect(Object.values(arch1.files).filter((f) => f.name.endsWith('.svg'))).toHaveLength(500);
    expect(await svgByName(arch1, 'sign-001-')).toContain('1F · 大厅导览');

    // —— 改母版主标题文字（只改母版，不动任何单牌覆盖）——
    await page.locator('.mode-segmented button', { hasText: '母版预览' }).click();
    await page.locator('.layer-row', { hasText: '主标题' }).first().click();
    await page.locator('.property-card textarea').first().fill('导览总标题-V2实测');

    // —— 第二次导出：只有变化的母版标题片段需要新生成（1 个），16 个复用最近成功库 ——
    const zip2 = await exportViaButton('2-master-changed');
    await expect(page.getByTestId('fragment-stats')).toContainText('本次新生成 1 个可见图层片段');
    await expect(page.getByTestId('fragment-stats')).toContainText('复用最近成功片段 16 个');
    await page.screenshot({ path: `${OUT_DIR}/08-fragment-after-master-change.png` });

    const arch2 = await JSZip.loadAsync(fs.readFileSync(zip2));
    expect(Object.values(arch2.files).filter((f) => f.name.endsWith('.svg'))).toHaveLength(500);
    // 未私改标题的 004 跟随母版新字
    expect(await svgByName(arch2, 'sign-004-')).toContain('导览总标题-V2实测');
    // 单独改过文字的 001 仍用自己的字，绝不被母版新字替换
    const s001AfterMaster = await svgByName(arch2, 'sign-001-');
    expect(s001AfterMaster).toContain('1F · 大厅导览');
    expect(s001AfterMaster).not.toContain('导览总标题-V2实测');
    // 003 的文字 + 金色填充覆盖保持
    const s003 = await svgByName(arch2, 'sign-003-');
    expect(s003).toContain('3F · 餐饮导览');
    expect(s003).toContain('fill="#FFD98A"');

    // —— 把 001 的「文字内容」逐项恢复为母版当前值 ——
    await page.locator('.sign-row', { hasText: '001 · 一层大厅' }).click();
    const titleGroup = page.locator('.change-group', { hasText: '主标题' });
    await expect(titleGroup).toBeVisible();
    await titleGroup
      .locator('.change-item', { hasText: '文字内容' })
      .getByRole('button', { name: /恢复/ })
      .click();
    await expect(page.locator('.stage-svg')).toContainText('导览总标题-V2实测');

    // —— 第三次导出：001 标题与母版新值同键，全部 16 个片段都可复用 → 新生成 0 ——
    const zip3 = await exportViaButton('3-restored-to-master');
    await expect(page.getByTestId('fragment-stats')).toContainText('本次新生成 0 个可见图层片段');
    await expect(page.getByTestId('fragment-stats')).toContainText('复用最近成功片段 16 个');
    await expect(page.getByTestId('fragment-stats')).toContainText('包内同值共用 6984 处');
    await page.screenshot({ path: `${OUT_DIR}/09-fragment-zero-new-after-restore.png` });

    const arch3 = await JSZip.loadAsync(fs.readFileSync(zip3));
    const s001Restored = await svgByName(arch3, 'sign-001-');
    expect(s001Restored).toContain('导览总标题-V2实测');
    expect(s001Restored).not.toContain('1F · 大厅导览');

    // —— 武装一次 ZIP 阶段故障，点真实导出按钮：失败提示 + 本批 16 个片段照留 ——
    await page.evaluate(() => (window as any).__FG.armExportFault('zip'));
    await page.locator('button.export-btn').click();
    await expect(page.getByTestId('export-error-result')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('export-error-result')).toContainText('模拟 ZIP 打包失败');
    await expect(page.getByTestId('fragment-retained')).toContainText('本批 16 个片段已照留');
    const libState = await page.evaluate(() => {
      const lib = (window as any).__FG.fragmentLibrary;
      return { retained: lib.retainedCount, lastSuccess: lib.lastSuccessCount };
    });
    expect(libState.retained).toBe(16); // 失败批次片段仍在保留库
    expect(libState.lastSuccess).toBe(16); // 最近成功库仍是第三次成功的批次，未被失败替换
    await page.screenshot({ path: `${OUT_DIR}/10-export-failure-fragments-retained.png` });

    // —— 重试（故障只武装一次，已被消耗）：成功，0 新片段，ZIP 完整可开 ——
    const zip4 = await exportViaButton('4-retry-after-failure');
    await expect(page.getByTestId('fragment-stats')).toContainText('本次新生成 0 个可见图层片段');
    await expect(page.getByTestId('fragment-stats')).toContainText('复用最近成功片段 16 个');
    await page.screenshot({ path: `${OUT_DIR}/11-export-retry-success.png` });

    const arch4 = await JSZip.loadAsync(fs.readFileSync(zip4));
    const svgs4 = Object.values(arch4.files).filter((f) => f.name.endsWith('.svg'));
    expect(svgs4).toHaveLength(500);
    for (const f of svgs4) {
      const text = await f.async('string');
      expect(text).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(text.trimEnd().endsWith('</svg>')).toBe(true);
    }
    expect(await svgByName(arch4, 'sign-001-')).toContain('导览总标题-V2实测');
    // 从未单独改过的第 500 块始终跟随母版当前文字（这里是改后的标题）
    expect(await svgByName(arch4, 'sign-500-')).toContain('导览总标题-V2实测');
  });
});
