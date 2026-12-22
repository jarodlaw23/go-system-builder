# fw-v0.4.22 · 交付恢复、Orca 超时草稿保留与 QA 封存回执抄写容错（`FW-0422`）

2026-12-23 · `FW-0422` · 用户已确认修复三项实测暴露的框架止血缺陷并独立验收。仓库 `go-system-builder`，分支 `codex/workflow-lightweight`，基线 `83b60ed4c92d94e86dff0e33cef404b0eca3e5f7`（包版本维持 `0.4.20-rc.1`，不改业务仓配置、不覆盖全局安装、不推送远端，保护主工作区已有的 `src/engine/gates.ts` 与 `src/integrations/gitlab.ts` 未提交改动）。

## 1. 确认范围与根因（四态标注）

- `confirmed` **修复缺陷 1（QA 封存标识 1～2 字符手抄笔误致整轮有效验收作废）**：只读 QA 模型在全部固定检查回执 `exit_code === 0` 且给出有效结论时，偶发在手抄 36 位 `request_id` 或 32 位十六进制回执文件名 `evidence_ref`（如 `2ffd` 漏抄为 `2fd`、`f24e` 误抄为 `f24a`）时产生 1～2 字符笔误，被判 `QA report identity drift` 或 `Invalid or missing evidence` 导致整单暂停重跑。现与 `fw-v0.4.16` 对齐：在 [workflows.ts](../../src/cli/workflows.ts) 中基于**本轮已封印且 `exit_code === 0` 的真实回执真值表**，对 `request_id`、`tested_commit` 及 `acceptance[*].evidence_ref` 的 1～2 字符近邻笔误做确定性唯一匹配规范化并写入 `transcript.jsonl`。非近似串（如 `other-request`）、40 位等长 3 处错字（`typo-3`）、`producer` 不一致、声明命令不匹配、回执不存在或 `exit_code !== 0` 一律维持失败关闭（fail-closed）。
- `confirmed` **修复缺陷 2（`Developing` 阶段暂停后执行 `submit --commit` 报 `Invalid handoff` 崩溃）**：运行在 `Developing` 阶段暂停时 `state.developer` 与 `saved.recipe.developer` 均为 `undefined`；此后调用 `agent-workflow submit --run ID --commit SHA` 提交外部整理好的候选时，[lifecycle.ts](../../src/cli/lifecycle.ts) 未填充兜底 `developer` 身份，导致过完自测后在 `handoffGate` 报错崩溃。现为 `submit` 补齐 `{ actual_runtime: 'manual', actual_model: 'external', actual_host: hostname() }`（保留本机 `hostname()` 以继续受 `require_different_host` 异机验收约束）。
- `confirmed` **修复缺陷 3（Orca Chat 超时或异常中断丢失未提交草稿，且回退无头模式重置完整阶段超时导致双倍重跑）**：
  1. [orca.ts](../../src/integrations/orca.ts) 在 `develop`/`fix` 超时或异常回退调用 `rollbackWt()` 重置可见子工作树前，若子工作树相对 `input.candidateSha` 存在已改/新增文件（排除 `.DS_Store`），先将工作区快照写入 Git 对象库（`write-tree` + `commit-tree`）锚定到 `refs/agent-workflow/drafts/<runId>` 并落盘 `orca-draft.json`，随后仍照常执行 `rollbackWt()` 恢复 `taskWt` 与 `targetCwd` 干净基线（100% 兼容既有 `OrcaBridge` 单元测试断言）。
  2. [workflows.ts](../../src/cli/workflows.ts) 在 Orca Chat 返回 `undefined` 降级无头时，按 `remainingMs = stageTimeoutMs - (Date.now() - started)` 共享同一阶段总超时预算：若 Orca 会话尝试已耗尽预算（`remainingMs <= 1_000`），直接按阶段超时暂停而不再新开 60 分钟无头双倍重跑；若 `remainingMs > 1_000` 或后续执行 `agent-workflow resume --run ID` 续跑同一 `candidateSha`，自动将最新 `orca-draft.json` 的 `treeSha` 干净恢复进工作树并刷新 `worktree_wip_summary`，当候选推进到新提交或运行 `Done`/`Cancelled` 收尾时清理草稿引用与 `orca-draft.json`。
- `assumed` 既有 34 个测试文件（含 `tests/orca-bridge.test.ts`、`tests/workflow-ux.test.ts`、`tests/delivery.test.ts`）无需修改任何断言即可全量通过。
- `open` 无待决项。
- `out_of_scope` 不修改任何业务仓配置，不改 `contracts/`、`src/engine/gates.ts` 或 `src/integrations/gitlab.ts`，不新增配置项或 CLI 子命令，不更新全局安装。

## 2. 设计细节与安全不变量

### 2.1 QA 封存标识与回执文件名的确定性近邻规范化（`src/cli/workflows.ts`）

导出纯函数 `normalizeQaReportIdentity(body, expected)` 供单测直接覆盖正反例，仅当 `body` 为普通对象、`typeof body.status === 'string'`、`!Array.isArray(body.supplement_commands)` 且 `body.build_id === expected.buildId` 时执行：

1. **距离度量**：`hammingDistance(a, b)`（仅限等长字符串逐位不等计数）与 `boundedEditDistance(a, b, max = 2)`（标准 Levenshtein 距离，超出 `max` 返回 `max + 1`）。
2. **`tested_commit` 与 `request_id` 联合校验**：
   - `differsFromBase(val)`：当 `expected.baseSha === expected.candidateSha`（如 `test_only`）时恒为真；否则要求 `val !== expected.baseSha && !expected.baseSha.startsWith(val) && boundedEditDistance(val, expected.baseSha, 2) > 2`。
   - `tested_commit` 可规范化条件：等于 `expected.candidateSha`，或 `isSha(expected.candidateSha)` 且 `differsFromBase(tested)` 并满足：① `tested.length >= 7 && expected.candidateSha.startsWith(tested)`；或 ② `tested.length === 40 && isSha(tested) && hammingDistance(tested, expected.candidateSha) <= 2`（数学上 100% 拒绝 `typo-3` 的 3 位替换反例）；或 ③ `tested.length !== 40 && /^[0-9a-f]{38,42}$/.test(tested) && boundedEditDistance(tested, expected.candidateSha, 2) <= 2`（覆盖漏/多敲 1～2 位）。
   - `request_id` 可规范化条件：等于 `expected.requestId`，或 `expected.requestId.length >= 16 && actualReq.length >= 16 && boundedEditDistance(actualReq, expected.requestId, 2) <= 2` 且 `tested_commit` 满足上述条件。
   - 规范化发生时写入 `transcript`：`QA request_id normalized: <raw> -> <expected.requestId>` 与既有精确文案 `QA tested_commit normalized: <raw> -> <expected.candidateSha>`。
3. **`acceptance[*].evidence_ref` 唯一近邻对齐**：
   - 仅当规范化后的 `request_id === expected.requestId` 且 `tested_commit === expected.candidateSha` 且 `Array.isArray(body.acceptance)` 时遍历每条 `item`：
   - 仅处理 `item && typeof item === 'object' && item.executed === true && typeof item.evidence_ref === 'string'` 且 `expected.receipts` 中无精确同名 `evidence_ref`、同时原值符合 `/^(?:fixed|supplement)-client-[0-9a-f]{28,36}\.json$/` 的条目；
   - 在本轮真实回执 `expected.receipts` 中筛选**同时满足 4 条**的候选 `r`：① `r.exit_code === 0`；② `boundedEditDistance(item.evidence_ref, r.evidence_ref, 2) <= 2`；③ `typeof item.producer === 'string' && item.producer === r.producer`；④ 若任务定义 `(task.acceptance ?? [])` 中该 `item.acceptance_id` 声明了 `command`，则 `r.command_id === command`。
   - **仅当 `matches.length === 1`（唯一无歧义）**时，替换为 `matches[0].evidence_ref` 并记录 `transcript`：`QA evidence_ref normalized (<acceptance_id>): <raw> -> <canonical>`；否则保持原值失败关闭。

### 2.2 `Developing` 暂停后的 `submit --commit` 身份兜底（`src/cli/lifecycle.ts`）

- 从 `node:os` 导入 `hostname`；在 `lifecycle.ts` 构造 `recipe` 时，若 `command === 'submit'` 且 `state.developer ?? saved.recipe.developer` 为 `undefined`，填入 `{ actual_runtime: 'manual', actual_model: 'external', actual_host: hostname() }`（普通 `resume` 不变）。
- 在 `cancel` 收尾路径调用 `git(repo, ['update-ref', '-d', 'refs/agent-workflow/drafts/' + runId]).catch(() => undefined)` 清理草稿引用。

### 2.3 Orca 超时/闪断草稿保护、无僵尸恢复与剩余超时共享（`src/integrations/orca.ts`、`src/cli/workflows.ts`）

1. **回滚前快照与双端干净同步（`src/integrations/orca.ts`）**：
   - 在 `tryRunStageInOrcaChat`（仅 `isGitWt && input.stage !== 'test'`）的 `timedOut` 分支与 `catch` 分支调用 `rollbackWt()` 之前，若已拿到 `wt`：
     - 若 `await headSha(wt) !== input.candidateSha` 且 `assertDescendant(wt, input.candidateSha, await headSha(wt))` 成立，执行 `git reset --soft input.candidateSha`；
     - 执行 `git(wt, ['add', '--all', '--', '.', ':(glob,exclude)**/.DS_Store'])`（防 `GIT_CONFIG_GLOBAL=/dev/null` 下吸入 `.DS_Store`）；若 `git status --porcelain -z` 非空，执行 `write-tree` 得 `treeSha`、`commit-tree` 得 `draftSha`，在主仓写入 `refs/agent-workflow/drafts/<runId>` 并写 `orca-draft.json`（`{ baseSha: input.candidateSha, treeSha, draftSha, stage: input.stage }`），同时 `onTranscript` 记录 `[orca-chat] preserved draft snapshot <shortSha>`；任何快照异常静默忽略后照常 `rollbackWt()`，返回值保持 `{ timedOut: true, sessionId }` 或 `undefined` 不变。
   - 开局同步草稿进 `wt`（重置 `wt` 到 `input.candidateSha` 后、`agent launch`/`send` 前，限 `isGitWt && input.stage !== 'test'`）：若 `input.targetCwd` 含未提交草稿（`status --porcelain -z` 非空），在 `input.targetCwd` 执行 `add --all`（排除 `.DS_Store`）+ `write-tree`，在 `wt` 执行 `read-tree --reset -u <treeSha>`，随后**对 `input.targetCwd` 与 `wt` 双端均执行 `git reset`** 释放暂存区。
   - 成功回合从 `wt` 同步回 `input.targetCwd` 时（第 369-374 行）：先在 `input.targetCwd` 执行 `git reset --hard input.candidateSha` + `git clean -fd`（不加 `-x`，保留受 `.gitignore` 忽略的 `node_modules` 软链与缓存，同时清除续跑中被模型删掉的旧草稿未追踪文件，防“僵尸文件复活”），再在 `wt` `add --all`（排除 `.DS_Store`），若非空则 `write-tree` + 在 `input.targetCwd` `read-tree --reset -u <treeSha>`。
   - 在 `finalizeOrcaRun` 最顶部（`isOrcaEnabled()` 判断之前）以及 `onRunSettled` 的 `Done` / `Cancelled` 分支均清理 `refs/agent-workflow/drafts/<runId>`（忽略错误）。
2. **共享阶段超时与草稿恢复（`src/cli/workflows.ts`）**：
   - 辅助函数 `restoreOrcaDraft(cwd, store, runId, candidateSha)`：读取 `orca-draft.json`，若 `baseSha === candidateSha` 且 `isSha(treeSha)`，对 `cwd` 先执行 `git reset --hard candidateSha` + `git clean -fd`（不加 `-x`），再 `git read-tree --reset -u treeSha` + `git reset`，返回脱敏后的 `worktreeWipSummary`（`status --short` + `diff --stat HEAD`）。
   - 在 `edit` 进入 `invoke` 前：若当前 `ctx.cwd` 无未提交改动且存在同 `candidateSha` 的 `orca-draft.json`，调用 `restoreOrcaDraft` 恢复草稿并合并更新 `directives.worktree_wip_summary`。
   - 在 `invoke` 中记录调用前 `priorDraftSha`；当 `chatEnabled` 且 `tryRunStageInOrcaChat` 返回 `undefined` 时：
     - 计算 `remainingMs = stageTimeoutMs - (Date.now() - started)`；
     - 若本次调用产生了新的 `orca-draft.json`（`draftSha !== priorDraftSha` 且 `baseSha === ctx.candidateSha`），先调用 `restoreOrcaDraft` 将刚抢救的最新草稿写回 `ctx.cwd`，并在剩余预算足够时同步更新 `stageDirectives.worktree_wip_summary` 重建 `prompt`（体积仍受 64 KiB 裁剪保护）；
     - 若 `remainingMs <= 1_000`（Orca 会话已耗尽阶段预算），直接置 `surface = 'orca-chat'`、`output = { exitCode: null, timedOut: true, aborted: false }` 按超时暂停，不再拉起第二轮 60 分钟无头重跑；否则以 `timeoutMs: remainingMs` 调用无头适配器（兼容 `10_000ms` 短超时测试夹具）。
   - 当 `edit` 成功提交新 `sha !== ctx.candidateSha` 后，清理 `refs/agent-workflow/drafts/<runId>` 并覆盖清空 `orca-draft.json`（如写入 `{}`）。

## 3. 写入、禁改与审查记录

- **允许修改（`write_paths`）**：`src/cli/workflows.ts`、`src/cli/lifecycle.ts`、`src/integrations/orca.ts`、`docs/architecture/framework-blueprint.md`、`tests/delivery-resilience.test.ts`。
- **严禁修改（`forbidden_paths`）**：`.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`contracts/`、`config/`、`templates/`、`src/engine/`、`src/integrations/gitlab.ts`、`src/integrations/git.ts`、`src/integrations/worktree.ts`、`src/adapters/`、`src/executors/`、`src/config/`、`docs/plans/`、`package.json`、`package-lock.json`；既有 34 个测试文件不入 `write_paths`（零删改断言）。
- **设计审查记录**：已完成 1 轮独立 `research` 子 Agent 物理只读审查，0 项 P0；3 项 P1（`reset --hard + clean -fd` 防删文件僵尸复活与双端 `git reset`、`remainingMs <= 1_000` 兼容 `10s` 短超时夹具、40 位 SHA 用 Hamming `<= 2` 杜绝 `typo-3` 碰撞并显式要求 `r.exit_code === 0`）及 2 项 P2（排除 `.DS_Store`、离线收尾清理草稿引用）已全部纳入本稿。

## 4. 验收条件（一命令一必检 AC + 独立行为审计 AC）

| 编号 | 给定条件 | 执行动作 | 可观察的预期结果 |
| --- | --- | --- | --- |
| BUILD | 当前候选与锁定依赖 | `self-check` 执行 `npm run build` 与 `--version` 校验 | 编译退出 `0`，版本保持 `fw-v0.4.20-rc.1`，无新增依赖 |
| REGRESSION | 同一候选独立 QA 工作树 | `fixed-e2e` 重建并运行全部 35 个测试文件（34 份既有套件 + `tests/delivery-resilience.test.ts`） | 全部既有套件与新增套件零失败、零新增跳过 |
| QA_TYPO_NORMALIZATION | 已封存真实通过回执，模拟 QA 输出：① `evidence_ref` 漏 1 字（`2ffd -> 2fd`）或错 1～2 字（`f24e -> f24a`）；② `request_id` 错 1～2 字；③ 反例：`other-request`、40 位 `typo-3`、`evidence_ref` 差 3+ 字、编造文件名、`producer` 不匹配、或回执 `exit_code = 1` | 运行 `normalizeQaReportIdentity` 与完整 `run delivery` | ①② 唯一对齐真实回执并在 `transcript.jsonl` 留痕，推进 `AwaitingMerge`；③ 全部失败关闭拒绝，不误放行 |
| SUBMIT_AFTER_DEV_PAUSE | 运行在 `Developing` 暂停（`state.developer` 未生成），外部提交合法修改 `newSha` | 执行 `agent-workflow submit --run ID --commit <newSha>` | 自动补齐兜底 `developer` 身份，顺利通过 `StaticGating`、`SelfChecking`、`handoffGate` 与独立 QA 达 `AwaitingMerge` |
| ORCA_DRAFT_AND_BUDGET | 模拟 `Orca` CLI：① `develop` 写文件后超时，核验 `taskWt` 回滚干净但 `orca-draft.json` 与 `refs/agent-workflow/drafts/<runId>` 保留，随后 `resume` 恢复草稿（含删掉旧草稿临时文件不复活）完成交付；② Orca 闪断耗尽预算（`remainingMs <= 1_000`）直接按超时暂停不跑第二轮无头，有剩余预算回退则继承草稿与剩余时限完成，结单/取消后草稿引用自动清理 | 运行黑盒 CLI / 引擎交付测试 | 草稿无损恢复且删文件不复活，单阶段总耗时受预算约束不双倍重跑，完结/取消后 `refs/agent-workflow/drafts/<runId>` 已清理 |

## 5. 实施与验收记录

- **交接快照**　任务 FW-0422 · 运行 18d9ae1d-e8ea-487d-a42f-162c93e23c76 · 本地 · MR 未绑定 · 候选 b387c8bd80ec3dc1977b87532036c4a550a844e6 · 独立 QA 通过 · 请求 d6d85a68-154e-4630-aaf2-154f33fe325f · 证据 result.json、result-seal.json · 首份回执 fixed-client-71122c9f963c9894cd661c5f63d2aa6e.json
- **隔离开发与独立验收**：2026-12-23，`go-system-builder` 本地开发分支 `codex/workflow-lightweight`，设计锁 `31cfd61488ced69ad6ba291b5a6aac948dfddd38`。由本机已安装的 `fw-v0.4.20-rc.1` 在隔离工作树调度，Codex（`gpt-6.2-sol`，`effort: high`）一次生成候选 `b387c8bd80ec3dc1977b87532036c4a550a844e6`，首轮零返修通过静态门禁、自测、全量回归与独立只读 GLM 5.4（`claude-glm:glm-5.4`，仅开放 `Read/Glob/Grep`）验收。全部 5 项 AC（`BUILD`、`REGRESSION`、`QA_TYPO_NORMALIZATION`、`SUBMIT_AFTER_DEV_PAUSE`、`ORCA_DRAFT_AND_BUDGET`）均判 `passed`。经 `approve --merge` 收尾为 `Done / passed`，本地 `git merge --ff-only` 快进合入并重新 `npm run build` 成功。
- **全量回归与保护校验**：macOS（Node v22.22.2），`fixed-e2e` 跑完 35 个测试文件（34 份既有套件 + 新增 `tests/delivery-resilience.test.ts` 16 项用例），完整 TAP 留存于本机 `output/fw0422/validation-*/tests.stdout`：共 288 条测试（4 组套件），287 通过、0 失败、0 取消、1 默认跳过（既有 opt-in 双客户端冒烟）；合入后在主工作区再次直跑 `tests/delivery-resilience.test.ts` 16/16 通过。主工作区已有的 `src/engine/gates.ts` 与 `src/integrations/gitlab.ts` 未提交差异 SHA-256（`c40d9c4d5ae968ed729891aef94b4b5985067e712d398476fb694ebb8a83adb0`）在合入前后逐字节一致。未修改任何业务项目配置、未覆盖本机全局 CLI、未推送远端。
