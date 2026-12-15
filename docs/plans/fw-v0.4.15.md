# fw-v0.4.15 · 大型仓库同包测试返修信封防膨胀与报错拆分

2026-12-15，FW-0415，基线 `c646af7`（基于 `fw-v0.4.14-rc.1` 文档归整提交）。沿用既有单调度器、隔离工作树、静态防删测与写域门禁、独立只读 QA、配置指纹和人工合并流程；无破坏性配置或契约变更。

## 背景与根因

在包含上千个同包测试文件（如 Go `*_test.go` 与业务源码并排存放）的大型单体仓库中，当任务的 `write_paths` 包含多个业务模块目录且独立 QA 判定为 `test_defect` 进入 `FixingTest` 阶段时：
1. `testRepairPaths` 通过 `git ls-tree -r` 将所有存量同包测试文件逐条展开进 `directives.allowed_paths`（实测 1,159 个文件即占 `68,399` 字节，直接突破 `65,536` 字节 Stage Envelope 上限）；
2. `workflows.ts` 的预算裁剪器仅裁剪 `context_pack`（甚至先删光 `failure_dossier` 与 `design_excerpt`），未压缩超长的 `directives.allowed_paths`；
3. 当业务目录内尚未创建任何存量测试文件时，旧 `testRepairPaths` 返回空数组导致 `No authorized paths for test_defect repair`，无法在测试返修阶段新建首个同包测试文件；
4. `workflows.ts` 将“检测到疑似敏感信息”与“超过 64 KiB 体积上限”合并为同一句报错，误导排障。

## 范围与设计决定

1. **`testRepairPaths` 大仓有界化与任务改动优先（`src/engine/gates.ts`、`src/engine/runner-delivery.ts`）**
   - `testRepairPaths(repo, head, scope, options?: { baseSha?: string; maxConcreteFiles?: number })` 新增可选 `options`（默认 `maxConcreteFiles = 32`）。
   - 保持中小型范围 100% 向后兼容：当未指定 `allowed_files` 且混合目录下的存量合规测试文件数 `1..maxConcreteFiles` 时，返回值与原行为完全一致（保留专用测试目录 `dir/`、单测文件及具体同包测试文件路径）。
   - 大仓自动折叠（`concrete.length > maxConcreteFiles`）：
     - 若提供了合法 `baseSha`（`runner-delivery.ts` 传入运行基线 `base`），优先保留 `baseSha..head` 本单实际新增或修改的合规测试文件（最多 `maxConcreteFiles` 条），确保返修模型第一时间定位本单测试；
     - 对混合源码目录根 `root`，不再展开上千条无关历史测试路径，改为输出紧凑的目录级同包测试通配提示 `${root}/**/*{_test.go,.test.*,.spec.*,test_*.py}`。
   - 空测试目录补齐（`concrete.length === 0`）：对确属目录的混合写路径根（原始 `write_paths` 以 `/` 结尾，或 `head` 树中存在 `${root}/` 下的跟踪文件，排除类似 `src/app.ts` 的单一生产文件根），输出 `${root}/**/*{_test.go,.test.*,.spec.*,test_*.py}`，允许 `FixingTest` 在尚无测试的新包目录内新建同包测试文件；单一非测试文件根仍返回空以维持严格边界。
   - 硬安全门禁零放松：返修提交后的 `checkStaticDelta` / `checkWriteScopeGate` 保持逐文件 Git Diff 硬校验（`kind === 'test_defect'` 严禁触碰任何非 `isTestRepair` 生产代码或 `forbidden_paths`）。

2. **信封预算纵深防御与报错精确拆分（`src/cli/workflows.ts`）**
   - 在 `invoke` 组装 JSON 信封时，不原地污染调用方传入的 `directives`；当 `directives.allowed_paths` 条目超过 `48` 条且信封超预算（或预压缩）时，在删除 `context_pack.failure_dossier` 之前优先将信封副本及传给 Orca Chat 卡片预览的 `allowedPaths` 折叠为前 `32` 条加 `"... (<N> more authorized paths; enforced by git static gate)"`，确保 `failure_dossier` 与关键上下文不被巨型路径列表挤掉。
   - 将原合并报错拆分为两条独立精确的错误：
     - 命中脱敏规则时：`Stage envelope contains potentially sensitive data`
     - 超过 64 KiB 上限时：`Stage envelope exceeds 64 KiB limit (<actual> bytes)`

3. **版本与文档索引同步（`package.json`、`package-lock.json`、`README.md`、`docs/README.md`）**
   - 版本号升至 `0.4.15-rc.1`，同步更新 `README.md` 与 `docs/README.md` 候选版本记录。

## 兼容与回退

- 100% 向后兼容既有 `testRepairPaths(repo, head, scope)` 三参数调用、中小仓库返回值及所有静态门禁语义。
- 回退方式：切回 `fw-v0.4.14-rc.1` 标签或安装包。

## 验收条件（AC）

- **AC1（必选 · `fixed-e2e`）**：当混合写路径目录下存在超过 `32` 个（如 `1,200` 个）同包 `*_test.go` 文件时，`testRepairPaths` 优先输出 `baseSha..head` 变更的测试文件并折叠为目录级测试通配项（JSON 体积 `< 4 KiB`）；中小型范围（`<= 32` 个同包测试文件）保持原有精确返回列表不变；目录级写路径（如 `pkg/newsvc/` 仅含 `service.go` 尚无测试）可返回同包测试通配项以支持新建测试，而单一生产文件写路径（如 `src/app.ts`）仍返回空列表；`checkStaticDelta` 对 `test_defect` 依然严格放行新建/修改测试文件并拦截任何生产代码改动（`exit 1`）与禁改路径（`exit 2`）。
- **AC2（必选 · `fixed-e2e`）**：`workflows.ts` 在大路径列表场景下不会挤掉 `context_pack.failure_dossier`，信封总大小保持 `<= 65,536` 字节；敏感信息拦截单独报 `Stage envelope contains potentially sensitive data`，超体积单独报 `Stage envelope exceeds 64 KiB limit (<bytes> bytes)`。
- **AC3（必选 · `self-check` & `fixed-e2e`）**：版本更新为 `0.4.15-rc.1`，`README.md` 与 `docs/README.md` 同步且无任何业务/内网硬编码，`npm run build` 与全量 `npm test` 通过且无删测或弱化断言。

## 实施与验收记录

- **交付与独立验收**：基于基线 `c646af7`，由锁定调度器（`fw-v0.4.14-rc.1`）在隔离工作树完成开发（`gpt-6.2-sol`）与严格只读独立 QA（`claude` / `glm-5.4`，仅暴露 `Read/Glob/Grep`），首轮零返修通过（候选 `0feb26e` → `AwaitingMerge` / `qa: "passed"`）。
- **回归验证**：`npm run build` 与全量 `npm test` 通过（223 项中 222 项通过、0 失败、1 项默认跳过的 opt-in 真实 CLI 冒烟）。
