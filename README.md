# 楼层导览牌套版系统（Floor Sign Studio）

展馆楼层导览牌的套版网页：**一份带文字与图形图层的母版，最多排 500 块牌**；
可打开任意一块牌预览、单独改字或移动图层；母版改动按「属性键」只传播给没单独改过的属性；
单牌可逐项恢复母版当前值；母版删层会清掉各牌在该层的改动，同名重加从母版值开始；
整套导出为可单独打开的 SVG（ZIP 打包），出图期间可照常编辑，文件内容以点击导出瞬间的快照为准。
导出管线内置**可见图层片段级复用**：同一母版图层在各牌上合并覆盖后，生效值相同的 `<g>` 片段只生成一次、
同包跨牌共用；再次导出只从「最近一次成功打包用过的片段」里找复用项；打包失败时本批片段照留。
打包成功后页头显示本次新生成的可见图层片段数与复用/共用统计。

技术栈：Vite 5 + TypeScript 5 + React 18 + JSZip；测试 Vitest + Playwright；部署 Docker Compose + nginx。

## 本地开发

```bash
npm install
npm run dev        # http://localhost:5173
```

## 构建与测试

```bash
npm run build      # tsc 类型检查 + vite 生产构建（dist/）
npm run test       # 核心模型 / 继承 / 删层重建 / 导出快照 / 片段复用语义的单元测试（22 个）
npm run preview    # 本地预览生产构建 http://localhost:4173

# 浏览器端到端实测（需先 npm run build，并安装 chromium）
npx playwright install chromium
npm run e2e         # 5 个端到端用例（含 500 牌片段复用、改母版、恢复单牌、打包失败重试）
```

## Docker Compose 启动

```bash
docker compose up --build -d
# 打开 http://localhost:8080
docker compose logs -f
docker compose down
```

镜像为多阶段构建：`node:22-alpine` 内 `npm ci && npm run build`，产物由 `nginx:1.27-alpine` 托管。
不使用 Docker 时，也可以直接 `npm ci && npm run build && npm run preview -- --host 0.0.0.0`。

## 功能与语义说明

### 数据模型（`src/core/model.ts`）

- `DocState = { canvas, layers: MasterLayer[], signs: Sign[] }`；
- 每个母版图层有稳定 `id`（种子图层用固定 id，新增图层用 `uid()`）；
- 每块牌的改动是稀疏覆盖表 `sign.overrides[layerId][propKey] = value`：
  - 没有某个属性键 → 生效值取母版当前值，母版改动自动传播；
  - 有某个属性键 → 该属性保持单牌值，母版改动不覆盖它；
  - 「位置」项对应 `x/y` 两个键，「字体」项对应 `fontFamily/fontWeight/fontSize`。
- 逐项恢复 = 删除对应属性键（`restoreOverrideItem`），随后立即合并到母版当前值；
  另有「恢复此层全部」「恢复整牌全部」。
- `deleteMasterLayer` 删除母版图层时，同步删除所有牌 `overrides[layerId]`；
  重新添加同名图层会生成**新 id**，旧覆盖不可能复活，天然从母版默认值开始。

### 导出（`src/core/exporter.ts` + `src/core/svg.ts` + `src/core/fragmentCache.ts`）

- 点击导出时同步 `structuredClone(doc)` 得到快照；渲染管线只遍历快照，
  每 20 块 `setTimeout(0)` 让出主线程并回报进度，因此出图期间界面可继续编辑；
- 每个牌渲染为带 `<?xml?>`、`xmlns`、`width/height/viewBox` 的独立 SVG
  （中文、多行文本、矩形圆角、椭圆、路径、描边、透明度均支持，XML 转义）；
- JSZip 以 STORE 方式打包到 `floor-signs/sign-001-牌名.svg …`（中文文件名保留 UTF-8 标志），
  浏览器触发下载 `楼层导览牌整套SVG-时间戳.zip`；
- 右侧牌册面板另有「下载此牌 SVG」，取点击时刻的实时状态。

**片段级复用（省掉重复出图）**

- 每个「牌 × 可见母版图层」先合并覆盖得到生效图层；`fragmentKey()` 对所有影响 SVG 输出的
  字段做固定顺序规范化序列化，键相同即出图用到的值相同；
- `FragmentBatch.acquire()` 按三级顺序取片段：① 本批次已取过 → 直接共用（同包跨牌去重，
  第二次起不再调用 `renderLayerSvg`）；② 命中 `FragmentLibrary` 中**最近一次成功打包**提交的
  片段库 → 复用其字符串并跳过生成；③ 都未命中 → 才调用 `renderLayerSvg()` 生成新片段；
- 一次成功打包结束后 `commitSuccess()`：本批实际入包的去重片段整体成为下一次导出唯一的跨导出
  复用来源（更早批次、失败批次都不作为命中源）；打包抛错时 `retainBatch()` 把本批片段并入
  `retainedFragments` **照留**（不清空、不替换最近成功库），重试不受影响；
- 正确性由内容键保证：母版改字后，单牌文字覆盖值不同 → 键不同 → 该牌仍用自己的字；
  单牌把文字恢复为母版当前值后 → 键与母版片段相同 → 自然并到同一份片段；
- 导出结果 `Blob.fragmentReport`（及 `onFragmentReport` 回调）给出
  `generatedFragments`（本次新生成的可见图层片段数）、`reusedLastSuccessFragments`、
  `sharedSlots`、`visibleSlots` 等统计；页头成功提示与 `data-testid="fragment-stats"` 展示新生成数；
- 实测默认 12 种子牌 + 排满 500 后共 7000 个可见槽位，首轮仅 **17** 个不同片段新生成
  （14 个母版默认片段 + 3 个种子覆盖变体），其余 6983 槽位包内共用；母版改一处文字后再次导出
  仅 **1** 个新片段；把 001 的文字恢复为母版值后再次导出 **0** 个新片段；
- 自动化实测可经 `window.__FG.armExportFault('zip')` 武装一次性打包故障
  （或给 `exportSignsZip` 传 `{ fault: 'zip' | 'render' }`），用于核对失败保留与重试。

### 界面

- 左栏：母版图层管理（添加文字/矩形/椭圆/路径、显隐、上下移层、两步确认删除）+
  上下文属性表单（母版模式直接改母版；单牌模式写覆盖，每个被改项带 ↺ 恢复按钮）；
- 中栏：800×1200 画布按容器自适应缩放，点选图层、指针拖动移动（写 x/y 覆盖或母版坐标）、
  方向键微调（Shift=10px）；单牌模式下被改过的图层有琥珀虚线框与「改」角标；
- 右栏：牌数步进（1–500，可一键排满 500）、搜索、牌列表（显示改动项数徽标）、
  当前牌的改动清单（按图层分组、逐项恢复 / 全部恢复 / 下载单牌 SVG）；
- 页头导出按钮带进度条与状态提示。

## 实测与验收

见 [`验收报告.md`](./验收报告.md)：第二至六节为基线交付（含删层重建、出图途中改版的实测步骤与结果、余项）；
**第七节为 2026-12-04 片段复用优化迭代**（17→1→0 新片段、改母版私改保字、单牌恢复归并、打包失败照留与重试、
22 个单测 + 5 个 E2E 全过、证据文件清单与 Docker 核对）。
