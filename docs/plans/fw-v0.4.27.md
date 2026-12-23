# FW-0427 实施计划：QA 两段式收敛、返修阻塞诊断、`gc` 只读盘点与通用产物/接入体验（v0.5 Batch C）

> **关联路线图**：[FW v0.5 演进总方案](fw-v0.5-roadmap.md)（批次 C）
> **基线起点**：`codex/workflow-lightweight` @ `80d0d16`（已含 `FW-0425` @ `6f92b64`、`FW-0426` @ `0f09c97`）
> **深度与风险**：`feature` · 风险标签：`qa`, `diagnostics`, `compatibility`
> **状态**：已完成 1 轮跨模型物理只读审查（`codex exec -s read-only`），全部 7 项 P1 与 4 项 P2 发现已闭环吸收，准备锁基线 SHA 并经 `agent-workflow` 隔离交付与独立 QA 验收。

---

## 一、目标与四态范围边界

### 1.1 目标（4 项聚焦升级）
1. **【P1】单次 QA 调用内两段式收敛指令**：
   - 在完全保留 `FW-0426` 认证披露、diff 完整度断言、`qa-report-and-gitlab-resilience` 反套话及 `workflow-ux` 全部必需子串的前提下，将 QA 流程清晰组织为 **Step 1（全档位必做：回执/AC/写域/冻结设计/真实断言）** 与 **Step 2（按需有界扩查）**；
   - Step 2 触发条件显式涵盖：`route.riskLevel === 'high'`、`changed_files_truncated === true`、`diff_truncated === true`、`diff_error` 存在、`design_truncated === true`、**或 `context_pack.design_excerpt` 缺失/为空**（防止读取冻结设计失败或脱敏为空却未置 `design_truncated` 时提前收敛）、或 Step 1 发现异常/集成边界；
   - `low` 仅影响扩查范围，绝不弱化写域、回执、必测 AC 与真实断言核查；未做同候选 A/B 对照实测前不宣称具体提速百分比。
2. **【P1】结构化 `fix` 阻塞诊断透传（复用既有 `Paused`，绝不退预算）**：
   - 返修预算已在状态机进入 `FixingProduct`/`FixingTest`/`Developing`（`self_check`）时扣除；抛错后保持既有 `Paused` + 已扣预算不退还；
   - 在 `fix` 提示词中明示可选阻塞回执形状 `{ completed: false, blocked_reason, blocked_files?, evidence_ref? }`；
   - 严格路径校验与脱敏写入最近一次诊断文件 `fix-blocked.json`（普通 I/O 失败绝不抢占 `Fix blocked:` 暂停原因，取消/失租异常继续上抛）。
3. **【P1】严格只读 `agent-workflow gc [--project DIR] [--json]` 运行态盘点**：
   - 独立只读模块 `src/engine/gc.ts` + `src/engine/lease.ts` 导出只读 `readLeaseOwner` 辅助；零写入、零加锁、零目录创建；
   - 完整识别开发 worktree（`<runId>`）与 QA worktree（`qa-${sha256(runId).slice(0, 32)}`），区分 `active_lease` / `unknown_owner_host` / `paused_retained` / `non_terminal_unleased` / `terminal_clean` / `terminal_orphan_worktree` / `terminal_orphan_draft_ref` / `unknown_state` / `unowned_resource`；
   - Git 异常/非 Git 目录显式披露 `draftRefsStatus`（绝不误判 `terminal_clean`），字节大小使用 `bigint` 十进制字符串统计并披露遍历截断/权限错误。
4. **【P1】L3 必需产物 `always_load`（两层优先级保障）+ 2 份通用参考样例 + `init --minimal` 多栈只读建议**：
   - 在 `gitlabCiTarget.artifact_paths` 新增可选 `always_load?: boolean`（缺省与 `false` 等价，白名单严格比较 `always_load === true`），同时在**下载名额筛选（`64 - refs.length`）与正文字节预算（12,288 B）两层**优先保障 `always_load: true` 产物，并在其 404/超大/非文本/被省略时显式报告缺失诊断；
   - 新增 2 份零依赖通用参考脚本 `examples/artifact-checks/check-doc-body.mjs` 与 `check-ui-summary.mjs`（不被 `npm test` glob 误扫、不进 npm 打包）；
   - 新增只读 `detectStackSuggestions(root)` 仅在 `init --minimal` 的 stdout 末尾追加建议行（安全处理 `--dry-run` 不存在的根目录、不可读目录和符号链；100% 保持现有 Go/Node 最小配置生成与 15 行上限不变）。

### 1.2 四态标注
- **`confirmed`**：上述 4 项改动、零既有测试修改、零新增依赖、保持 `StaticGating` 纯静态。
- **`assumed`**：Node.js ≥ 22；`examples/artifact-checks/*.mjs` 为仓库内参考样例。
- **`open`**：无阻塞业务决策。
- **`out_of_scope`**：Batch D（ADR-003、`workflows.ts` 拆分、`0.5.0` 发版）、`gc --apply` 删除功能、GitHub 后端/批 CI/多车道。

---

## 二、详细技术设计

### 2.1 两段式 QA 收敛指令（`src/cli/workflows.ts`）
- **原样保留第 `(1)` 条**（`FW-0426` 动态生成逻辑与全部单行顺序：`authenticated the sealed evidence bindings` → `exit_code === 0` → `Check each receipt` → `Report failed`）；
- **原样保留第 `(2)` 条关键子串**（`changed_files_truncated === true, diff_truncated === true, or diff_error is present`、删文件/旧行、`status="inconclusive"`、`required baseline diff evidence`）；
- 在步骤 `(2)` 与 `(3)` 后清晰标注两段式策略（含当前 `route.riskLevel`）：
  - **Step 1 (all risk levels)**: Audit receipts, required AC coverage, write boundaries, `approval.designRef`/`design_excerpt`, and verify added/changed tests contain genuine behavioral assertions;
  - **Step 2 (bounded expansion)**: Expand workspace reads with Read/Glob/Grep whenever `risk_level=high`, OR `changed_files_truncated === true`, `diff_truncated === true`, `diff_error` is present, `design_truncated === true`, `context_pack.design_excerpt` is missing/empty (read frozen design at `approval.specRevision`!), OR Step 1 reveals anomalies/integration boundaries; on `risk_level=low` with untruncated context, present `design_excerpt`, zero errors, and clean Step 1, converge immediately to the final JSON verdict without scanning unrelated directories.
- **原样保留**反套话句、中文三段顺序、single raw JSON、unexecuted AC、`supplement_commands` 与耗尽分支全部文本契约。

### 2.2 结构化 `fix` 阻塞诊断（`src/cli/workflows.ts`）
- 在 `edit()` 的 `fix` 提示词末尾补充一句说明：当根因超出允许路径或受设计/环境阻塞无法修复时，可返回 `{ completed: false, blocked_reason, blocked_files?: string[], evidence_ref?: string }`（仍保持“不自行 commit/发布”、正常情况仍返回 `completed: true`）；
- 处理 `stage === 'fix' && body?.completed === false && typeof body.blocked_reason === 'string' && body.blocked_reason.trim()`：
  1. `reason = fixReason(body.blocked_reason) || '[REDACTED]'`（沿用现有脱敏、去换行、≤300 字符逻辑）；
  2. `blocked_files` 严格过滤：最多 16 项、去重、仅保留满足仓库相对路径规则（非空、非绝对、无空段/`.``..`/`:`/`\`/控制字符、每项 ≤160 UTF-8 字节）且**经 `modelProse` 与 `redactText` 后完全未变化**的条目（凡会被脱敏/改写的条目一律丢弃，绝不改造成另一个错误路径！）；
  3. `evidence_ref` 校验：单字符串匹配 `/^[A-Za-z0-9][A-Za-z0-9_./-]{0,127}$/`、无 `..`、脱敏未变，且仅当 `store.readArtifact(ctx.runId, evidenceRef)` 实际存在时标 `evidence_verified: true`（否则 `evidence_verified: false`）；
  4. 写入 `fix-blocked.json`（覆盖保存“最近一次阻塞诊断”，含 `stage: 'fix'`, `failure_kind`, `candidate_sha`, `reason`, `blocked_files?`, `evidence_ref?`, `evidence_verified?`, `recorded_at`）：
     - 使用 `try { await ctx.lease.fenced(...); } catch (writeErr) { if (ctx.signal?.aborted || /lease|fencing/i.test(String(writeErr))) throw writeErr; /* keep Fix blocked primary error */ }` 确保普通 I/O 错误不抢占 `Fix blocked:`；
  5. 当 `blocked_files` 非空时在 `Fix blocked: ${reason}` 后仅在剩余空间内附加紧凑 ` [files: ...]`（总长 ≤300 字符或保留原 `reason` 优先）；**当 `blocked_files` 缺省/为空时零变化**，100% 兼容 `tests/workflow-ux.test.ts:276` 全部断言。

### 2.3 只读 `gc` 盘点（`src/engine/lease.ts`、`src/engine/gc.ts`、`src/cli/ops.ts`、`src/cli/index.ts`）
1. `src/engine/lease.ts`：导出只读 `readLeaseOwner(repo: string, id: string): Promise<{ status: 'none' | 'live' | 'dead' | 'unknown_host' | 'invalid'; owner?: Owner }>`（逐层 `lstat` 不跟随符号链、不创建目录、不删文件；`owner.host !== hostname()` 立即返回 `unknown_host` 不调 `process.kill`；本机仅 `ESRCH` 判 `dead`，`EPERM` 判 `live`；损坏/不可读/非文件/多文件返回 `invalid`）。
2. `src/engine/gc.ts`：新增并导出 `inspectRuntimeGc(projectRoot: string): Promise<GcReport>`：
   - 严格只读，绝不 `mkdir`/`writeFile`/`unlink`/`rename`/取锁；
   - 逐层 `lstat` 检查 `.agent-runtime`、`runs`、`worktrees`、`leases` 及子项，跳过符号链接/特殊文件并记入 `skippedEntries`；
   - **Git 草稿引用**：复用 `src/integrations/git.ts` 只读 `git()`（剥离 `GIT_*` 环境变量防串仓），先判断是否处于本仓有效 Git 工作树（非 Git 标 `draftRefsStatus: 'not_git'`，权限/缺失/失败标 `draftRefsStatus: 'error'`），执行 `git for-each-ref --format=%(refname) refs/agent-workflow/drafts/` 并严格匹配 `^refs/agent-workflow/drafts/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$`；
   - **开发与 QA worktree 归属映射**：对每个有效 `runId`，同时映射开发 worktree `<runId>` 与 QA worktree `qa-${sha256(runId).slice(0, 32)}`（`digest` 与 `runner-delivery.ts:469` 一致），绝不把活跃 QA checkout 误报为孤立项；
   - **状态归类**：
     - `lease.status === 'live'` -> `active_lease`；
     - `lease.status === 'unknown_host'` -> `unknown_owner_host`；
     - `lease.status === 'invalid'` -> `unknown_state`；
     - 无活跃/外机/损坏租约时：
       - `state.json` 损坏/不可读/无合法 `stage` 或 `status` -> `unknown_state`；
       - `stage` 为 `Done` / `Cancelled`（或通用 `run` 的 `status` 为 `completed` / `failed`）：无 worktree 且无 draft ref 且 `draftRefsStatus !== 'error'` -> `terminal_clean`；若 `draftRefsStatus === 'error'` 且无 worktree -> `unknown_state`；若有 worktree/draft ref -> 标记 `hasOrphanWorktree` / `hasOrphanDraftRef`（类别优先 `terminal_orphan_worktree`，若两者都有在 `flags` 中同时列出；仅 draft ref 则 `terminal_orphan_draft_ref`）；
       - `stage` 为 `Paused` / `PausedDesign` / `PausedRedline` -> `paused_retained`；
       - 其余 -> `non_terminal_unleased`；
     - 无对应 `runs/<runId>` 的孤立 worktree 或 draft ref -> 单列 `unowned_resource`（标明资源类型与字节数）。
   - **字节统计口径**：逻辑文件大小（`lstat.size`，计普通文件与符号链本身、不去重硬链接、不跟随目录软链），使用 `bigint` 累计并以十进制字符串 `logicalBytes` 输出；设最大递归深度（16）与每项最大条目数（20,000），超限或遇 `EACCES`/`ENOENT` 时置 `sizeIncomplete: true` 并记录原因。
3. `src/cli/ops.ts`：在 `if (!runId)` 校验**之前**处理 `command === 'gc'`，支持 `--project DIR` 与 `--json`；`src/cli/index.ts` 将 `'gc'` 加入 `ops` 分派与 `usage`。

### 2.4 `always_load` + 通用参考脚本 + `init --minimal` 建议
1. **`always_load`（两层优先级 + 缺失报告）**：
   - `contracts/agent-config.schema.json`：给 `gitlabCiTarget.artifact_paths.items.properties` 加 `"always_load": { "type": "boolean" }`；
   - `src/executors/interface.ts`：`artifact_paths: { path: string; level: 1 | 2 | 3; always_load?: boolean }[]`；
   - `src/executors/gitlab-ci.ts` (`downloadArtifacts`)：白名单校验严格比较 `Boolean(ref.always_load) === Boolean(entry.always_load)`（拒绝把缺省/`false` 提权为 `true`），筛选条件 `ref.level <= maxLevel || ref.always_load === true`；
   - `src/cli/workflows.ts` (`test` -> `report`)：
     - **名额优先级（64 条上限）**：先保留所有 `always_load === true` 的目标产物名额，再填充普通 `ref.level <= maxLevel` 项；
     - **字节优先级（12,288 B 预算）**：对 `always_load === true` 的已下载产物先独立调用 `loadEvidence`（用 `level: 1` 保证不被普通 L1/L2 挤掉，上限保留给后续普通证据的份额，剩余预算再加载普通回执与产物；最终按 `[...alwaysLoaded, ...normalLoaded]` 组合传入 `directives.evidence`）；
     - **缺失报告**：记录 `required_artifact_notes`（当 `always_load === true` 项因 404/413/415、超出 64 条名额、二进制/非 UTF-8 或超出字节预算未能载入时写入简短说明并传入 `directives.required_artifact_warnings`），绝不静默丢弃；
     - 普通无 `always_load` 的 `level: 3` 项（如 `tests/gitlab-cli.test.ts:197` 的 `diagnostics.txt`）在 `evidenceLevel === 2` 时**100% 继续跳过不下载**。
2. **2 份纯 stdlib 参考脚本**（`examples/artifact-checks/`）：
   - `check-doc-body.mjs`：校验 JSON 摘要（`body_text`/`tables`）或纯文本文件（`--min-chars N`），空正文退出 1 并打印 JSON；
   - `check-ui-summary.mjs`：校验 UI 检查 JSON 摘要（`console_errors === 0`、`overflow_count === 0`、可选 `expected_count === visible_count`），违规退出 1 并打印 JSON。
3. **`init --minimal` 多栈只读建议**（`src/cli/init.ts`、`src/cli/index.ts`）：
   - 导出 `detectStackSuggestions(root: string): Promise<string[]>`：安全 `lstat` 检查根目录（兼容 `--dry-run` 根目录尚不存在、不可读、非目录直接返回 `[]`）与一层常见子目录（`server`、`web`、`backend`、`frontend`，跳过符号链）；
   - 检测到 `pyproject.toml`/`Cargo.toml`/`Makefile` 或多栈/子目录清单时返回可读的建议 `checks:` 行；`minimalProject(root)` 保持 Go 优先、Node 次之、15 行上限 **100% 不变**；
   - `src/cli/index.ts` 仅在 `init` 且 `--minimal` 时将建议行追加到 stdout 末尾（探测本身吞掉只读访问异常，绝不把已成功的 `init` 变成失败）。

---

## 三、写入与禁改范围（`write_paths` / `forbidden_paths`）

- **`write_paths`**：
  - `contracts/agent-config.schema.json`
  - `src/executors/interface.ts`
  - `src/executors/gitlab-ci.ts`
  - `src/engine/lease.ts`
  - `src/engine/gc.ts`（新增）
  - `src/cli/workflows.ts`
  - `src/cli/ops.ts`
  - `src/cli/index.ts`
  - `src/cli/init.ts`
  - `examples/artifact-checks/check-doc-body.mjs`（新增）
  - `examples/artifact-checks/check-ui-summary.mjs`（新增）
  - `tests/qa-convergence-gc-and-init.test.ts`（新增）
- **`forbidden_paths`**：
  - `docs/`
  - `package.json`、`package-lock.json`
  - `.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`templates/`
  - `src/engine/state-machine.ts`、`src/engine/runner-delivery.ts`、`src/engine/gates.ts`、`src/engine/recipe-checks.ts`、`src/engine/router.ts`、`src/engine/prompt-builder.ts`、`src/engine/store.ts`
  - `src/integrations/`、`src/config/`、`src/cli/gitlab.ts`、`src/cli/lifecycle.ts`

---

## 四、验收条件（AC — 严格一命令一 AC）

| AC | 必测 | 检查命令 | 验收标准（Given / When / Then） |
| --- | :---: | --- | --- |
| **AC-1** | 是 | `build` | Given 修改后的源码、Schema 与参考脚本，When 运行 `npm run build`、`--version === fw-v0.4.20-rc.1` 及运行依赖校验，Then 零错误编译，运行依赖仍仅为 `ajv`、`ajv-formats`、`yaml`。 |
| **AC-2** | 是 | `fixed-e2e` | Given 全部 40 份测试文件（39 份既有 + 新增 `tests/qa-convergence-gc-and-init.test.ts`），When 执行全量回归，Then 全部用例零失败、仅保留既有 1 条默认跳过（明确涵盖 `FW-0426` 4 后端披露断言、2 条 diff 断言、`gitlab-cli.test.ts:197` 与 `workflow-ux.test.ts:276`）。 |
| **AC-3** | 是 | `fixed-e2e` | Given `tests/qa-convergence-gc-and-init.test.ts`，When 运行验证，Then 完整证实：① 两段式 QA 指令区分 `low`/`high` 与截断/错误/`design_excerpt` 缺失触发，保留全部 `FW-0426` 与 `workflow-ux` 子串；② `fix` 返回 `completed:false` + `blocked_reason` + `blocked_files`（含非法/敏感路径丢弃）+ `evidence_ref`（存在/不存在核验）时写 `fix-blocked.json`、保持 `Paused` 且不退预算；诊断 I/O 失败不抢占 `Fix blocked:`；③ `agent-workflow gc --project ... --json` 严格只读零写入，覆盖无 `.agent-runtime`、非 Git、`for-each-ref` 失败、损坏 `state.json`、外机 lease（不调 PID 探测）、本机存活/已死/无效 lease、QA 哈希 worktree 不误判孤立、`terminal_clean`/`terminal_orphan_worktree`/`terminal_orphan_draft_ref`/`unowned_resource`、`bigint` 十进制字符串字节数；④ `always_load: true` 的 `level: 3` 产物在低风险下优先占据名额与字节预算并送达 QA，不可读/404 时有 `required_artifact_warnings`，白名单拒绝将 `false`/缺省提权为 `true`，普通无 `always_load` 的 `level: 3` 仍跳过；⑤ `check-doc-body.mjs` 与 `check-ui-summary.mjs` 正反例退出码准确；⑥ `detectStackSuggestions` 与 `init --minimal` 覆盖 Python/Rust/Makefile/Monorepo 子目录、`--dry-run` 不存在根目录、符号链跳过，且 Go/Node 最小配置契约不变。 |

---

## 五、10 秒只读预检记录

1. **基线测试**：39 份测试文件，327 通过 / 0 失败 / 1 默认跳过。
2. **命名守卫**：`tests/qa-convergence-gc-and-init.test.ts` 无黑名单词。
3. **既有测试断言核对**：确认 `tests/gitlab-cli.test.ts:197`、`tests/workflow-ux.test.ts:276`、`tests/environment-and-evidence-consistency.test.ts:496`、`tests/qa-report-and-gitlab-resilience.test.ts:361`、`tests/contracts-and-init.test.ts:293-340` 全部保持兼容。
4. **环境边界**：全部离线本地单测，零外部网络依赖。

---

## 六、设计期独立只读审查记录（已完成）

- **审查方式**：1 轮跨模型操作系统级物理只读审查（`codex exec -s read-only`，模型 `gpt-6.2-sol`，强度 `high`，基线 `80d0d16`；审后 `git status` 确认零意外改动）。
- **已吸收全部发现（0 P0 + 7 P1 + 4 P2）**：
  - **P1-1/P1-2**：将 `context_pack.design_excerpt` 缺失/为空补入 Step 2 扩查条件；逐字保留 `FW-0426` 第 `(1)` 条 4 后端披露及第 `(2)` 条 diff 断言全部必需子串；
  - **P1-3/P1-4**：在 `fix` 提示词明示可选阻塞形状；诊断写失败不抢占 `Fix blocked:`；`blocked_files` 丢弃会被脱敏/改写的条目；`evidence_ref` 核验真实性；空 `blocked_files` 零变化兼容 `workflow-ux.test.ts:276`；
  - **P1-5/P1-6**：`src/engine/lease.ts` 补入 `write_paths` 导出只读 `readLeaseOwner`；`gc` 逐层 `lstat`、外机 host 跳过 PID 探测、`ESRCH` 判死/`EPERM` 判活、映射 QA 哈希 worktree、区分 `not_git`/`error`/损坏 `state.json`/旧 `status`/`unowned_resource`；
  - **P1-7**：`always_load` 实现名额与字节两层优先、白名单严比 `Boolean(always_load)`、不可读/404 显式写入 `required_artifact_warnings`；
  - **P2-1~P2-4**：字节统计改为 `bigint` 十进制字符串 + 深度/条目上限标记 `sizeIncomplete`；`init --minimal` 建议兼容 `--dry-run`/不可读/符号链；确认 `examples/` 不被 `npm test`/打包误扫。

---

## 七、实施与验收记录

- **交接快照**　任务 FW-0427 · 运行 2269570d-e6bd-45f8-ae72-f18c01567f30 · 本地 · MR 未绑定 · 候选 006ff38af32d794c60eaec8915a9a9550533e410 · 独立 QA 通过 · 请求 27c520d0-ee5a-4da6-a67f-02b1c309a660 · 证据 result.json、result-seal.json · 首份回执 fixed-client-1ead481908257f25e80c754f87f5cc5b.json
- 2026-12-24，本地开发分支 `codex/workflow-lightweight`，设计基线 `723d0cb71a1e47b3c3f23b23c4f5f8fe64d4fb99`。Codex `gpt-6.2-sol (high)` 隔离开发并经 1 轮自动返修（`productFixes: 1`），GLM-5.4 (`high`) 全新只读会话验收，`BUILD` / `REGRESSION` / `QA_CONVERGENCE_GC_AND_INIT` 全部 `passed (ci_fixed)`，封存摘要校验通过。紧凑 `check.cjs` 摘要首次实现 `tapSummary: "341 pass / 0 fail / 1 skip"` 直入遥测无截断。
- 实跑证据：`output/fw0427/validation-*/tests.stdout` 全量 40 份测试文件（含新增 `tests/qa-convergence-gc-and-init.test.ts`），**341 通过 / 0 失败 / 0 取消 / 1 默认跳过**，运行依赖保持 `ajv`、`ajv-formats`、`yaml` 三项。
- 清理说明：本轮 CLI 在写入 `AwaitingMerge`、`result.json` 与 `result-seal.json` 后于 `finally` 删除开发工作树时报 `Directory not empty`（退出码 1）；经核实原因系 Codex 在隔离工作树 `tmp/` 下运行 `chmod` 单测留下的无写权临时目录 `qa-convergence-Kx1uKS`。已通过 `approve --merge` 收尾 `Done`、快进合入 `006ff38`、重建成功，并用新增 `gc --project . --json` 现场精准检出 `terminal_orphan_worktree (EACCES)`，随后 `chmod -R u+rwX` + 清理 + `git worktree prune` 确认恢复 `terminal_clean`。在非 HKBCS 仓库 `/Users/ljw/project/platform` 实测 `gc --json` 退出 0。
- 设计回填与遗留观察：① 认可并保留候选新增的 `receipt_bodies_omitted: true` 最后一档 64 KiB 信封保护（仅剔除重复回执正文，保留结构化回执元数据），并在 `FW-0428` 将其补入 QA Step 2 扩查触发与移除未用 `clipUtf8` 导入；② `always_load` 多作业去重告警、`fix-blocked.json` `evidence_ref` 斜杠规则与 `gc` 对 `test-claims-*` 的归类及不存在目录提示列为后续小单候选；③ 真实模型对 `completed:false` 阻塞形状与两段式收敛的遵循度待上线同口径 A/B 实测。
