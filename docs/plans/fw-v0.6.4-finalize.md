# fw-v0.6.4 定稿收口（简洁 Fail-Closed、大仓 Worktree 超时与 TAP 计数保留）

2026-12-28。基线 `3f614f8c2789c122210d68f162597c3529666987`（方案 B，已通过 547 项离线回归）。本收口完整保留 `3f614f8` 既有的 0.6.4 护栏与便携升级脚本，仅补齐 3 项小范围、高价值定稿改动，不引入多文件启发式历史反推，不改版本号、依赖、JSON 契约或既有测试文件。

## 1. 需求四态与信任边界

- **`confirmed`（已确认）**：
  1. **简洁白名单 Fail-Closed 的旧版外部 QA 目标保护**：
     - 在 `src/cli/merge-target.ts` 实现统一校验 `requireMergeTargetProof(repo, store, state, saved, owner)`，由 `src/cli/lifecycle.ts` 与 `src/cli/linked-repair.ts` 共享调用：
       - `src/cli/lifecycle.ts`：仅对 GitLab 合并（`gitlab && entry && mr && mrIid`）执行，放在 `state.stage === 'Done'` 与 `mr.state === 'merged'` 对账旁路之后、`mergeHeadGate`（保留既有 `stale` 退回 `StaticGating` 语义）及常规归属/封印校验之后、且在 `retargetMergeRequest` 与任何远端写操作之前，确保被拒时预检与 `--execute` 均零远端写入。
       - `src/cli/linked-repair.ts`：仅对子单尚未落地的合并路径执行（`!journal && !landed` 或在 `remote()` 确认 `!landing` 之后、任何写操作之前），确保已合并断线后的 `reconcile_only` 对账路径完整放行。
     - 在 `src/integrations/gitlab.ts` 的 `checkHead()` 中，将原 `if (reverify && externalTarget) externalTarget = mr.targetBranch;` 放宽为：
       - `if (reverify || (!request && !resume && options?.guardPublication && item.stage === 'stage:ready-test')) externalTarget = mr.targetBranch;`
       - 这样：① 对缺目标旧单执行一次 `agent-workflow reverify --run ID` 后，新运行必带 `externalTarget` 与 `handoffTracked: true`；② 新版常规 `stage:ready-test` 交接在通过 `isAllowedMrTarget` 校验后也自动固化 `externalTarget`，直接按原规则放行合并。
     - `requireMergeTargetProof` 白名单规则（精简在 ~55 行内，不堆叠启发式反推）：
       - 当 `owner?.externalTarget !== undefined`：要求 `owner.handoffTracked === true && typeof owner.externalTarget === 'string' && owner.externalTarget.length > 0`（具体分支一致性继续由 `lifecycle.ts` / `linked-repair.ts` 既有逻辑核对）。
       - 当 `owner?.externalTarget === undefined`（历史 `0.6.3` / 旧版记录无实测目标）：若存在 `reverifyFromRunId` 则沿父链检查（带已访问集合防环，并核对同 `gitlabIssue`/`mrIid`/`planKey`/`specRevision`），仅放行以下完好可证实的非外部来源：
         1. **授权开发返修（`rework`）**：`recipe.reworkOrigin && state.reworkLanding && !recipe.verificationOnly && state.history[0] === 'Developing' && events[0]?.stage === 'Developing' && owner?.reverifyFrom === recipe.reworkOrigin`；
         2. **完好普通开发单**：`!recipe.verificationOnly && !recipe.reworkOrigin && state.history[0] === 'Developing' && events[0]?.stage === 'Developing' && runId !== requestId && runId !== retryFromRequestId` 且 `runId` 不在 `claimedTestRuns(store, repo)` 中；
         3. **完好显式提交普通单（非 `verificationOnly`）**：`!recipe.verificationOnly && !recipe.reworkOrigin && state.history[0] === 'StaticGating' && events[0]?.stage === 'StaticGating' && events[1]?.stage === 'SelfChecking' && recipe.candidateSha === state.candidateSha && runId !== requestId && runId !== retryFromRequestId` 且 `runId` 不在 `claimedTestRuns(store, repo)` 中；
         4. **纯早期历史直接快照（无分阶段产物）**：`!parent && owner?.handoffTracked === undefined && !recipe.verificationOnly && !recipe.reworkOrigin && state.history.length === 2 && state.history[0] === 'Testing' && state.history[1] === 'AwaitingMerge' && runId !== requestId && runId !== retryFromRequestId` 且运行目录中不存在 `events.jsonl` 与 `handoff.json`。
       - **其余一切无法确认来源的旧记录（包括旧 `0.6.3` 外部 `/agent test` 缺 `externalTarget`、旧版 `ready-test` 缺 `externalTarget`、中断缺事件或字段残缺的旧记录）一律 Fail-Closed**，抛出包含 `[AW_QA_TARGET]` 的错误，提示在获准目标分支重新执行 `agent-workflow reverify --run <ID>` 后再合并，预检与 `--execute` 均零远端写入。
  2. **大仓 `git worktree add` 与 `remove` 超时放宽（`src/integrations/git.ts`, `src/integrations/worktree.ts`）**：
     - 在 `src/integrations/git.ts` 将 `git()` 的可选参数类型从 `{ signal?: AbortSignal }` 放宽为 `{ signal?: AbortSignal; timeoutMs?: number }`（内部 `execGit` 已原生支持 `timeoutMs`，不改变默认 30 秒超时）。
     - 在 `src/integrations/worktree.ts` 导出 `WORKTREE_GIT_TIMEOUT_MS = 180_000`，在 `withWorktree` 的 `git worktree add` 与 `git worktree remove --force` 两处显式传入 `{ timeoutMs: WORKTREE_GIT_TIMEOUT_MS }`；`withWorktree` 的 `options` 增加可选参数 `runGit?: typeof git`（默认 `git`），供单元测试确定性断言超时透传，不改变既有调用签名。
  3. **截断 TAP 回执保留结构化 `tapCounts`（`src/adapters/process-tree.ts`）**：
     - `ProcessResult` 新增可选字段 `tapCounts?: { pass: number; fail: number; skipped: number; tests?: number; cancelled?: number }`。
     - `observeTap` 正则扩展为 `/^# (tests|pass|fail|skipped|cancelled) (\d{1,12})$/u`。
     - 当 `stdout.truncated && pass !== undefined && fail !== undefined` 时，**完全保留既有 `tapSummary` 字符串格式不变**（避免破坏已有断言），同时在返回值上附带 `tapCounts` 对象（精确记录 `pass`、`fail`、`skipped` 以及观测到的 `tests`、`cancelled`），使其随 `LocalExecutor` 与 `runner-delivery` 自动写入封存回执 JSON 供只读 QA 在 L1 直接确认零跳过。
- **`assumed`（已核实假设）**：
  - Node 22，macOS 本地离线测试环境，依赖保持 `ajv`、`ajv-formats`、`yaml` 三项不变，版本保持 `0.6.4`。
  - `.agent-runtime/` 属于本机可信运行目录。
- **`open`（已拍板锁定）**：
  - 信任边界明确锁定：**不受理测试夹具中人为同时删除/篡改多个 `.agent-runtime/` 内部状态文件的构造反例**；非上述白名单的残缺旧记录统一 Fail-Closed 报 `AW_QA_TARGET` 引导跑一次 `reverify`，属于预期安全降级，不视为误拦缺陷。
  - 全部新增回归用例放入新建文件 `tests/v064-finalize-guards.test.ts`，不改动任何既有测试文件。
- **`out_of_scope`（本次范围外）**：
  - 不修改 `package.json`、`package-lock.json`、`contracts/`、已有测试文件、升级脚本或真实 HKBCS/GitLab 环境；不新增配置开关、守护进程或修改返修预算上限。

## 2. 允许写入与禁改边界

- **允许写入（`write_paths`）**：
  - `src/cli/merge-target.ts`
  - `src/cli/lifecycle.ts`
  - `src/cli/linked-repair.ts`
  - `src/integrations/gitlab.ts`
  - `src/integrations/git.ts`
  - `src/integrations/worktree.ts`
  - `src/adapters/process-tree.ts`
  - `tests/v064-finalize-guards.test.ts`
- **物理禁改（`forbidden_paths`）**：
  - `package.json`、`package-lock.json`、`contracts/`、`docs/plans/`、`.agents/`、`.claude/`、`examples/`、`templates/`、`tools/`、`tests/gitlab-board-and-automr.test.ts`、`tests/delivery.test.ts`、`tests/report-format-and-release.test.ts`

## 3. 验收矩阵（`plan_key: fw-v064-final`）

| 验收编号 | 级别与命令 | 验收规格（Given / When / Then / Evidence） |
| --- | --- | --- |
| **AC-1** | 必选 · `self-check` | Given 基于锁定基线的隔离候选，When 执行 `self-check`（隔离 `npm run build` + `fw-v0.6.4` 版本/依赖/契约零变更核对 + 定向测试 `tests/v064-finalize-guards.test.ts`、`tests/adapters.test.ts`、`tests/report-format-and-release.test.ts`、`tests/git-gates-redline.test.ts`），Then 全部通过、退出码 0、零失败零跳过；覆盖旧外部 QA 缺目标拒绝（普通与关联修复预检/执行零写入）、`reverify` 后固定 `externalTarget` 恢复合并、新版 `stage:ready-test` 固化 `externalTarget` 放行、完好普通开发/`rework` 放行、已合并对账放行、`withWorktree` 的 `add`/`remove` 均透传 `180_000` 超时、截断 TAP 输出保留 `tapCounts`（含 `skipped: 0`）且 `tapSummary` 原格式不变。 |
| **AC-2** | 必选 · `fixed-e2e` | Given 同一候选，When 执行 `fixed-e2e` 全量离线回归套件（547 项 `3f614f8` 基线用例全部保留 + 新增 `tests/v064-finalize-guards.test.ts` 用例，总计 ≥ 550 项），Then 无任何失败、取消或新增跳过，仅保留原有默认跳过的真实 Codex/Claude 联调 1 项，退出码 0；既有全部测试文件零改动。 |

## 4. 设计审查吸纳记录

经 1 轮物理只读设计审查，已吸纳 4 项 P0/P1 技术补漏：① 将 `src/integrations/git.ts` 加入 `write_paths` 并放宽 `git()` 的 `timeoutMs` 类型声明；② 在 `gitlab.ts` `checkHead()` 同步为新版常规 `stage:ready-test` 固化 `externalTarget`；③ 明确 `lifecycle.ts` 与 `linked-repair.ts` 调用顺序，保住 `stale-mr` 退回与 `reconcile_only` 对账语义并确保拒绝时零远端写入；④ `checks.mjs` 基线用例名校验升级为 `3f614f8` 全部 547 项基线。
