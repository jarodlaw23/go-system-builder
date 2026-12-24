# FW-0429 实施计划：`v0.5.1` 复审缺陷收口与 Layer A 入口补齐

> **关联版本**：`fw-v0.5.0`（`3032a15`）复审收口单（升级至 `fw-v0.5.1`）
> **基线起点**：`codex/workflow-lightweight` @ `3032a15`
> **深度与风险**：`bug_fix` · 风险标签：`compatibility`, `diagnostics`, `qa`
> **状态**：已完成 1 轮跨模型物理只读审查（`codex exec -s read-only`），全部 0 P0 / 2 P1 / 3 P2 发现已闭环吸收，准备锁基线 SHA 并经 `agent-workflow` 隔离交付与独立 QA 验收。

---

## 一、目标与四态范围边界

### 1.1 目标（6 项精准收口，修复复审发现的 2 P1 + 3 P2 + Layer A 遗漏）
1. **【P1-1 + P2-5a】`gc` 准确识别历史远端意图、GitLab/派单台账及无效项目路径**（`src/engine/gc.ts`、`src/cli/ops.ts`）：
   - 新增运行分类 `'metadata_ledger'`；
   - 识别历史远端意图目录 `legacyRemoteIntent = /^remote-[a-f0-9]{64}$/`：当 `state.json` 同时含字符串 `status`、`clientRequestId`、`commandId` 时，按 `RemoteIntent['status']` 映射（`completed` → `'terminal'`，`paused` → `'paused'`，`dispatching`/`running` → `'non_terminal'`，其余 `undefined`）；非上述形状仍走原有 `stage`/`status` 逻辑，不影响既有 `'remote'` 测试项；
   - 识别台账目录 `metadataLedger = /^(?:gitlab-(?:adoption|approval|delivery|binding)|test-claims)-[a-f0-9]{64}$/`：须存在可读 JSON 对象 `state.json`（且 `test-claims-*` 须通过 `dispatcherWorktrees(id, state) !== undefined`，缺失或损坏保持 `'unknown_state'`）；对 `test-claims-*` **无论当前是否已挂载 worktree**，一律查询共享 `'test-dispatch'` 租约（覆盖认领落盘后至检出出现前的竞态窗口）；保留 `lease === 'live'` → `'active_lease'`、`unknown_host` → `'unknown_owner_host'`、`invalid` → `'unknown_state'`；无活跃/外机/无效租约时，若仍关联 `worktree` 或 `draft_ref` 资源归为 `'non_terminal_unleased'`，若 **`!inventoryComplete`**（`!treesComplete || uncertainTrees.has(runId) || !drafts.absenceKnown`）保持 **`'unknown_state'`**，仅在盘点完整且确认无资源时归为 `'metadata_ledger'`；
   - `inspectRuntimeGc(projectRoot)` 在 `realpath` 失败（含 `ENOENT`）时始终向 `report.skippedEntries` 追加 `{ path: '.', reason: errorCode(error) ?? 'read_error' }`，保持 `draftRefsStatus: 'error'`；`src/cli/ops.ts` 的 `gc` 子命令打印 JSON 后，若 `skippedEntries.some(entry => entry.path === '.')` 返回退出码 `1`，否则返回 `0`。
2. **【P1-2】`always_load: true` 多作业两轮准入、去重与准确告警**（`src/cli/workflows.ts`）：
   - 保持跨 `jobs` 的下载名额分配（`64 - refs.length`）、`!jobs.size` 时的 `'no verification job'` 告警与抓取顺序不变（`required` 先于 `normal`，兼容 `tests/qa-convergence-gc-and-init.test.ts:563,581`）；
   - 按 `ref.path` 汇总各作业的下载候选（保留各作业顺序）及失败类型（`slotLimited` / `readFailed`）；
   - 全部作业下载完成后采用**两轮准入**（每路径候选均按**回执倒序**遍历；注：并行检查保留声明顺序，故此处不承诺墙钟时间最新，仅优先末尾回执副本），并按 `ref.path` 对相同 `item.text` 静默去重：
     - **第一轮（保底覆盖）**：按 `required` 声明顺序，为每个 `ref.path` 最多准入 **1 份**可放入 `remaining - reserve` 的副本，防止单路径多份不同副本挤占其他必需路径的首份预算；
     - **第二轮（补充不同副本）**：按 `required` 声明顺序，为各路径遍历其余**内容不同**的副本，能放入 `remaining - reserve` 则追加进 `alwaysLoaded`；若仍超预算且该路径已载入（`loadedCount > 0`），追加 `'text byte budget exceeded (additional job copy omitted)'`；
   - 当某路径 **`loadedCount === 0`** 时，对该路径**逐项输出所有实际命中的失败原因**（`budgetExceeded` → `'text byte budget exceeded'`；`readFailed` → `'missing, unreadable, oversized or non-text'`；`slotLimited` → `'download reference limit'`），完整保留既有 `tests/qa-convergence-gc-and-init.test.ts:569-582` 全部断言（包括 `required-31.txt: download reference limit`）且不隐瞒同路径多作业的真实失败；当 `loadedCount > 0` 时，绝不再输出 `'missing, unreadable, oversized or non-text'` 或 `'download reference limit'` 误报，仅在存在不同额外副本超预算时追加 `'text byte budget exceeded (additional job copy omitted)'`。
3. **【P2-3】`fixBlocked` 的 `evidence_ref` 与存储层命名规则对齐**（`src/cli/workflows.ts`）：
   - 与 `FileStateStore.assertArtifactName`（`src/engine/store.ts:86-88`）对齐并保留更严格的 `..` 禁令：将正则改为 `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/`，禁止 `/`、结尾 `.` 与 `..`，同时保持 `unchanged(ref)` 脱敏一致性校验。
4. **【P2-4】`doctor --probe-qa` 区分磁盘问题与角色配置问题**（`src/cli/index.ts`）：
   - 将磁盘检查状态从 `rolesValid` 拆分为独立 `let diskIssue: string | undefined;`：工作区/临时目录不可读时置 `'磁盘空间不可读取，未发起请求。'`，低于 `min_free_disk_mb` 时置 `'磁盘可用空间低于阈值，未发起请求。'`；
   - 在 `values['probe-qa'] && loadedConfig` 分支优先判定 `!rolesValid`（`'角色配置无效，未发起请求。'`），其次判定 `diskIssue`（`{ ok: false, detail: diskIssue }`），均无异常再执行 `probeQa(loadedConfig, cwd)`；
   - 末尾非探测分支退出码改为 `if (!rolesValid || diskIssue) return 1;`。
5. **【P2-5b】`loadOptionalApproveConfig` 允许纯设计仓合法 `min_free_disk_mb`**（`src/config/loader.ts`）：
   - 抽离 `validateMinFreeDiskMb(threshold: unknown): number | undefined`（报错文案保持 `'Invalid agent-config: min_free_disk_mb must be an integer between 1 and 1048576'`）；
   - 将 `'min_free_disk_mb'` 加入 `designConfigKeys`；
   - 在 `loadOptionalApproveConfig` 无非设计键返回 `undefined` 前调用 `validateMinFreeDiskMb(snapshot.raw.min_free_disk_mb)`（保留 `tests/dispatch-and-recipe-preflight.test.ts:488` 对 `min_free_disk_mb: 0` 的拒绝，同时放行合法值）；
   - `loadMinFreeDiskMb` 复用 `validateMinFreeDiskMb`；保持 `doctor` 对仅含 `min_free_disk_mb`（含 `--global`）的回退诊断不变，且 `--probe-qa` / `--check-remote` 遇到无效配置时仍先于磁盘检查抛错退出。
6. **Layer A 入口补齐 + `0.5.1` 升号 + 回归测试**：
   - 在 `templates/orca/bot-soul.md`（交付单内修改）简洁补齐 `agent-workflow gc [--project DIR] [--json]`（严格只读盘点残留）与 `Fix blocked:` 暂停时查看运行目录 `fix-blocked.json` 诊断的指引（不改既有规则与 `tests/contracts-and-init.test.ts` 全部断言）；`.agents/skills/project-ops/SKILL.md` 与 `.agents/skills/project-orchestrator/SKILL.md` 因 Codex `workspace-write` 沙箱将 `.agents/` 设为物理只读，移至合入后纯文档/Layer A 收尾提交中同步补齐（随 `README.md`/`docs/` 一并复跑契约测试核验）；
   - 仅将 `package.json:3` 与 `package-lock.json:3,9` 的 `"version"` 从 `"0.5.0"` 升至 `"0.5.1"`（零依赖、零脚本改动）；
   - 更新仓库内全部硬编码 `0.5.0` 的测试字面量：`tests/external-project-binding.test.ts:12,307` 与 `tests/report-format-and-release.test.ts:15,18,19,20`（配锚定设计基线 SHA 的 `test_diff_justification`）；`README.md:34`、`docs/README.md` 与 `docs/architecture/framework-blueprint.md` 等文档指向留待合入后纯文档提交同步（隔离交付期间 `docs/` 与 `README.md` 保持禁改）；
   - 新增 `tests/v051-gc-artifacts-and-doctor.test.ts`（总计 42 份测试文件），完整覆盖上述 6 项修复与边界反例。

### 1.2 四态标注
- **`confirmed`**：上述 6 项改动、严格 3 项纯 JS 依赖、零弱化既有断言、合后升级本机全局 CLI 至 `fw-v0.5.1` 并重新同步 `platform`/`hkbcs`/`workflow-demo` 与对应 Bot。
- **`assumed`**：Node.js ≥ 22；本轮仅打本地 `fw-v0.5.1` 标签，不执行 `git push` 或修改 `hkbcs/.workflow/project.yaml` 与清理 `hkbcs` 工作树。
- **`open`**：无阻塞业务决策。
- **`out_of_scope`**：`gc --apply` 删除功能、GitLab/Runner 改造、跨平台复测、远端推送。

---

## 二、写入与禁改范围（`write_paths` / `forbidden_paths`）

- **`write_paths`**：
  - `package.json`
  - `package-lock.json`
  - `src/engine/gc.ts`
  - `src/cli/ops.ts`
  - `src/cli/workflows.ts`
  - `src/cli/index.ts`
  - `src/config/loader.ts`
  - `templates/orca/bot-soul.md`
  - `tests/external-project-binding.test.ts`（仅第 12、307 行版本字面量，附 `test_diff_justification`）
  - `tests/report-format-and-release.test.ts`（仅第 15、18、19、20 行版本字面量，附 `test_diff_justification`）
  - `tests/v051-gc-artifacts-and-doctor.test.ts`（新增）
- **`forbidden_paths`**：
  - `docs/`、`README.md`、`contracts/`、`.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`examples/`
  - `src/engine/state-machine.ts`、`src/engine/runner-delivery.ts`、`src/engine/runner-design.ts`、`src/engine/gates.ts`、`src/engine/recipe-checks.ts`、`src/engine/router.ts`、`src/engine/prompt-builder.ts`、`src/engine/store.ts`、`src/engine/lease.ts`、`src/engine/dispatcher.ts`
  - `src/integrations/`、`src/executors/`、`src/adapters/`、`src/contracts/`
  - `src/cli/gitlab.ts`、`src/cli/lifecycle.ts`、`src/cli/init.ts`、`src/cli/role.ts`、`src/cli/migrate.ts`、`src/cli/probe-qa.ts`、`src/cli/report-format.ts`

---

## 三、验收条件（AC — 严格一命令一 AC）

| AC | 必测 | 检查命令 | 验收标准（Given / When / Then） |
| --- | :---: | --- | --- |
| **AC-1** | 是 | `self-check` | Given 更新后的源码与版本文件，When 执行 `self-check`（`npm run build`、`--version === fw-v0.5.1`、运行依赖检查），Then 零错误编译、CLI 输出 `fw-v0.5.1`、运行依赖仍仅为 `ajv`、`ajv-formats`、`yaml`。 |
| **AC-2** | 是 | `fixed-e2e` | Given 全部 42 份测试文件（41 份既有 + 新增 `tests/v051-gc-artifacts-and-doctor.test.ts`），When 执行 `fixed-e2e` 全量回归，Then 全部用例零失败、仅保留既有 1 条 `real-cli-smoke` 默认跳过，且两份既有测试仅更新 `0.5.0` → `0.5.1` 版本字面量；同时 `tests/v051-gc-artifacts-and-doctor.test.ts` 完整证实：① `gc` 正确将历史 `remote-<64hex>`（含 `stage: Testing` + `status: completed/paused/running`）按 `RemoteIntent` 状态分类、将盘点完整且无资源无活跃租约的合法 `gitlab-{adoption,approval,delivery,binding}-<64hex>` 与 `test-claims-<64hex>` 归类为 `metadata_ledger`（损坏/缺失或盘点不完整保持 `unknown_state`，`test-claims-*` 在尚无 worktree 但共享 `test-dispatch` 租约存活时仍报 `active_lease`，无租约有资源归为 `non_terminal_unleased`）、对不存在 `--project` 目录记录 `skippedEntries: [{ path: '.', reason: 'ENOENT' }]` 并退出码 `1`；② `always_load: true` 多作业场景下，仅后续作业存在的产物不产生 `missing` 误报、跨作业相同正文静默去重、两轮准入保障多路径首份不被单路径多份副本饿死（回执倒序优先末尾副本）、在 `loadedCount === 0` 时逐项输出所有实际命中的失败原因（含 `required-31.txt: download reference limit`，存在不同额外副本超预算时仅追加 `(additional job copy omitted)`），并保留 `!jobs.size` 时的 `'no verification job'`；③ `fixBlocked` 拒绝含 `/` 或结尾 `.` 的 `evidence_ref` 且继续接受合法 artifact 名；④ `doctor --probe-qa` 在有效角色配置 + 低磁盘/不可读磁盘下返回对应磁盘诊断文案且不发起探测、不误报“角色配置无效”，同时普通 `doctor` 仍诊断仅含 `min_free_disk_mb` 的配置且 `--probe-qa` 仍对无效配置提前报错；⑤ `loadOptionalApproveConfig` 放行纯设计仓合法 `min_free_disk_mb` 且继续拒绝非法值（如 `0`）；⑥ `templates/orca/bot-soul.md` 包含 `gc` 只读盘点与 `fix-blocked.json` 诊断指引且零私有地址/路径泄漏（`.agents/skills/` 两份指南在合入后纯文档/Layer A 提交中同步补齐并复跑契约测试）。 |

---

## 四、10 秒只读预检记录

1. **基线测试**：41 份测试文件，350 通过 / 0 失败 / 1 默认跳过（`FW-0428` @ `4432cf3`）。
2. **硬编码版本检索**：全仓检索 `0.5.0` 与 `0\.5\.0`，可执行与测试侧命中 `package.json:3`、`package-lock.json:3,9`、`tests/external-project-binding.test.ts:12,307`、`tests/report-format-and-release.test.ts:15,18,19,20`（`src/`、`templates/`、`.agents/` 零硬编码）；文档侧当前版本指针（如 `README.md:34`）在合入后纯文档提交中同步更新至 `fw-v0.5.1`。
3. **真实台账形状核验**：`hkbcs` 与 `workflow-demo` 的 `remote-*`、`gitlab-{adoption,approval,delivery,binding}-*` 与 `test-claims-*` 均为 64 位小写十六进制后缀，且 `remote-*` 实际含 `"stage":"Testing","status":"completed"`；`store.ts:87` `assertArtifactName` 为 `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/` 且禁止结尾 `.`。
4. **命名守卫与环境边界**：`tests/v051-gc-artifacts-and-doctor.test.ts` 无黑名单词，全离线单测。

---

## 五、设计期独立只读审查记录（已完成）

- **审查方式**：1 轮跨模型操作系统级物理只读审查（`codex exec -s read-only`，模型 `gpt-6.2-sol`，强度 `high`，基线 `3032a15`；审后 `git status` 确认零意外改动，全文保留于 `output/fw0429/design-review.txt`）。
- **审查结论**：**0 P0 / 2 P1 / 3 P2**，已全部闭环吸收：
  - **P1-1**：`always_load` 改为两轮准入（第一轮保底每路径 1 份，第二轮再补充不同内容副本），并将“最新作业”表述修正为“回执倒序 / 优先末尾回执副本”（因并行检查保留声明顺序）；
  - **P1-2**：`metadata_ledger` 增加 `inventoryComplete` 要求（盘点不完整保持 `unknown_state`），且 `test-claims-*` 无论是否已挂载 worktree 一律查询共享 `test-dispatch` 租约；
  - **P2-1**：明确保留 `'no verification job'` 与 `loadedCount === 0` 混合失败下的确定性告警优先级；
  - **P2-2**：显式补充 `doctor` 对仅含 `min_free_disk_mb` 的回退诊断与 `--probe-qa` 无效配置提前报错测试要求；
  - **P2-3**：明确 `README.md:34` 等当前版本文档指针在合入后纯文档提交中同步。
- **首轮试跑（`2a462f13`，已取消）回填修订**：Codex 开发沙箱物理限制 `.agents/` 为只读，且检出 `required-31.txt` 在 `readFailed && slotLimited` 同时命中时压制 `'download reference limit'` 与 `tests/qa-convergence-gc-and-init.test.ts:575-582` 冲突。本修订将两份 `.agents/skills/*.md` 移至合入后纯文档/Layer A 提交，并将 `loadedCount === 0` 改为逐项输出所有实际命中的失败原因；另注明 Codex 沙箱禁止回环端口监听（43 项替身测试属沙箱预期限制），开发期只需跑 `npm run build` 及非网络单测即可提交，完整 `fixed-e2e` 由引擎在沙箱外执行。

---

## 六、实施与验收记录

- **交接快照**　任务 FW-0429 · 运行 a85ab692-87b7-4135-8bbb-72778bd7599b · 本地 · MR 未绑定 · 候选 031e6e4a35d303eca7db05a92186f8fd9ad65ffb · 独立 QA 通过 · 请求 c0f384f9-2ac5-4afd-8554-59ba390015a0 · 证据 result.json、result-seal.json · 首份回执 fixed-client-59987fa7edae5b4926696ae58c5d77df.json
- 2026-12-24，本地开发分支 `codex/workflow-lightweight`，设计基线 `a598281a678a634caf6afcfc105f50cb940e43b7`。
- **完整审计轨迹**：
  - `2a462f13`（已取消）：开发期检出 `.agents/` 沙箱只读及 `required-31.txt` 告警冲突，修订计划后重发；
  - `5f31a955`（保留 `Paused / inconclusive`）：Codex `gpt-6.2-sol (high)` 0 返修产出 `031e6e4a35d303eca7db05a92186f8fd9ad65ffb`，42 份测试 357 通过 / 0 失败 / 1 默认跳过；独立 GLM-5.4 报告“阻断缺陷：未发现”，但因 `candidate_audit.diff` 在 14 KB 处截断（无 `git` 读取剩余 4 文件基线差异）严格判 `inconclusive`；
  - `c9914b10`（已取消）：首次官方 `reverify` 因并发跑 `hkbcs` `CRM-CLEAN-04A` 且缓冲输出而在 25m 超时；
  - `a85ab692`（正式 `reverify`，**`Done / passed`**）：`check-reverify.cjs` 改为文件描述符实时直写 `tests.stdout`（超时调至 30m），将 4 个被截断文件的精确零上下文基线 diff 随封存回执无截断送达 QA（`stdoutTruncated: false`），GLM-5.4（`high`）判 `passed`、`SEAL_OK: true`、`BUILD` 与 `REGRESSION_AND_V051_FIXES` 均 `exit_code: 0`；42 份测试文件 **357 通过 / 0 失败 / 0 取消 / 1 默认跳过**（`output/fw0429/validation-vX9duv/tests.stdout`）。
- 合前人工确认与收尾：快进合入 `031e6e4`，重建 `--version` 输出 `fw-v0.5.1`，`gc --project . --json` 确认 `a85ab692` 为 `terminal_clean`、零孤立工作树；合后纯文档/Layer A 提交同步 `.agents/skills/project-ops/SKILL.md`、`.agents/skills/project-orchestrator/SKILL.md`、`README.md`、`docs/README.md` 与 `docs/architecture/framework-blueprint.md`，打本地标签 `fw-v0.5.1`（未推送）。
- **实测与边界**：macOS 离线回归通过；真实 GitLab 多作业 `always_load` 流水线、真实低磁盘/不可读卷、Linux 容器/Windows/WSL 2/远端主机及 `real-cli-smoke` 仍未执行或默认跳过。
- **犬粮复盘建议**：本次 `5f31a955` 实证 `fw-v0.5.0` 的 `diff_truncated: true` 守卫有效拦截了盲目放行，但也暴露当候选 diff 超过 14,000 B 且 QA 仅限 `["Read","Glob","Grep"]`（无 `git`）时容易触发 `inconclusive`。后续可单独评估 `FW-0430`（在隔离 QA 工作树外/受控只读通道提供完整基线 diff 分片证据）。
