# FW-0426 实施计划：环境与证据一致性（v0.5 Batch B）

> **关联路线图**：[FW v0.5 演进总方案](fw-v0.5-roadmap.md)（批次 B）
> **基线起点**：`codex/workflow-lightweight` @ `5866d5f`（已含 `FW-0425` @ `6f92b64`）
> **深度与风险**：`feature` · 风险标签：`evidence`, `environment`, `compatibility`
> **状态**：已完成 1 轮跨模型物理只读审查（`codex exec -s read-only`），全部 1 项 P0、6 项 P1 与 3 项 P2 改进已闭环吸收，准备锁基线 SHA 并经 `agent-workflow` 隔离交付与独立 QA 验收。

---

## 一、目标与四态范围边界

### 1.1 目标（5 项聚焦修复）
1. **【P0】修复 `SelfChecking` 混用 QA 环境生命周期与 `expectedBuildId`**：
   - `SelfChecking` 严格使用 `devProfile.environment_target`（含 `devEnv` 的 4 条调度机侧生命周期命令、`devEnv.expected_build_id` 身份核对及 `devTarget.kind === 'local'` 时的 `devTarget.commands.preflight`）；
   - `handoff.json`（预期 QA Build ID）、`handoffGate`、`ReadyForTest`、`Testing` 与 QA 回执仍严格使用 `qaProfile.environment_target` / `qaTarget`；
   - `reverify`（跳过 `SelfChecking`）与 `cancel`（仅做清理）不强制校验 `devEnv.kind === 'isolated_test'`；
   - 仅当 `dev` 与 `qa` 环境名相同且执行目标也相同时行为完全不变（若环境名相同但执行目标不同，`SelfChecking` 的 `preflight` 改取 `devTarget`，修正旧错配）。
2. **【P0】统一 `publishDelivery` 与 `approve --merge` 的 `result-seal.json` 验真门禁（彻底封死 Issue 阻断后仍可合并漏洞）**：
   - 抽出共享纯函数 `verifySealedPass(store, state)`（放在 `src/engine/runner-delivery.ts`），同时验证 `state.requestId`、`state.candidateSha`、`result.json`（`request_id === state.requestId && tested_commit === state.candidateSha && status === 'passed'`）与 `result-seal.json`（`seal.requestId === state.requestId && seal.digest === sha256(raw)`）；
   - `publishDelivery` 在**任何** Issue/MR PASS 副作用前执行一次封印读取与校验，并用同一次结果生成 Issue、MR 与快照（不再重读产生撕裂）；封印缺失/损坏/不匹配时绝不写 `PASS`、`passed_qa_sha`、`stage:ready-merge` 或勾选 `[x]`；
   - `approve --merge`（`src/cli/lifecycle.ts`，覆盖 `ready_to_merge`、`merged` 与 `--execute`）在执行 `stage === 'Done'` 合并或收尾前，强制调用同一 `verifySealedPass(store, state)`，杜绝“Issue 已阻断但 MR 仍可合并并写回 `passed_qa_sha`”的跨入口绕过。
3. **【P1】持久化生效超时（`stageTimeoutMs` / `checkTimeoutMs`）并严格前置校验**：
   - `DeliveryInput`、`delivery-input.json` 与 `manifest` 记录本次实际生效的 `stageTimeoutMs` 与 `checkTimeoutMs`；
   - 独立超时校验函数 `assertManifestTimeoutsMatch(oldRaw, current)` 早于 `revisedDesign`、`redlineResume` 与普通续跑的分支校验（确保设计修订不能绕过超时漂移，且 `lifecycle.ts` 在 `PausedDesign` 叠单 MR `retargetMergeRequest` 前先做超时漂移拦截，零远端副作用）；
   - 向后兼容旧运行：若旧清单缺 `stageTimeoutMs` 或 `checkTimeoutMs`（或 `devExpectedBuildId`），比较与 `reviewedManifestChange` 均按“旧清单未记录该键则不报错”处理（兼容 `repair-resume.test.ts` 等从旧格式/引擎直跑续跑的运行）；
   - `cancel` 解耦超时解析与 dev 环境准入校验；`reverify` 将超时解析前移至可选 `--probe-qa` 与 owner 写入之前。
4. **【P1】`candidate_audit` 完整度/截断/读取失败显式标记（贯通 44 KiB 与 64 KiB 两层裁剪）**：
   - 为 `StageContextPack['candidate_audit']` 增加 `changed_files_total: number | null`（读取失败时为 `null`，避免与已确认零变更混淆）、`changed_files_truncated: boolean`、`diff_truncated: boolean`、`diff_error?: string`（固定操作名安全摘要，绝不泄露敏感原始 stderr）；
   - `baseSha === candidateSha` 时输出 `changed_files: [], changed_files_total: 0, changed_files_truncated: false, diff_truncated: false, diff: ''`；
   - `assembleStageContext` 初始 14,000 B 裁剪、`safePromptText` 脱敏缩减、`fitBudget`（44 KiB）裁剪、**以及 `workflows.ts` 的 `buildPrompt`（64 KiB）将 `diff` 置空**时，只要实际发生了丢弃/截断，必须置 `diff_truncated = true`；
   - QA 指令明确按布尔值 `=== true` 检查截断/错误字段，并在无法获取必需基线 diff 证据时保持 `inconclusive`。
5. **【P1】精确的 GitLab QA / local / SSH 认证强度披露**：
   - 按实际校验能力生成 `invoke(..., 'test', ...)` 的第 `(1)` 条：
     - `gitlab-ci` 且已配置 `expected_ref_sha`：声明已认证命令回执的 `candidate_sha`，且 pipeline 元数据 `ref_sha`（及 job 提供的提交字段）与回执 `build_id` 已按预期值核验；
     - `gitlab-ci` 未配置 `expected_ref_sha`：声明已匹配 ref 名并认证命令回执的 `candidate_sha` / `client_request_id` / `verify_command_id` 与 job 成功状态，同时明确披露 **pipeline/job 提交 SHA 与回执预期 Build ID 均未锁定**；
     - `local` / `ssh`：声明已认证命令回执的 `candidate_sha` 并通过独立 `verify_identity` 核验环境身份（明确注明 SSH 回执可选 `build_id` 未与预期值逐回执比对）；
   - 全部保留现有测试断言所需的顺序与反套话句（含 `authenticated the sealed evidence bindings`、`exit_code === 0`、`Check each receipt`、`Report failed`、`Do not open summary by restating agreement among candidate_sha, build_id, and expected_ref_sha.`）。

### 1.2 四态标注
- **`confirmed`**：上述 5 项修复；更新 3 处直接构造无封条 `AwaitingMerge`/`passed` 状态的既有测试夹具（`tests/gitlab-integration.test.ts` 两处 + `tests/merge-dependencies.test.ts` 一处），附锚定本设计完整 SHA 的 `test_diff_justification`。
- **`assumed`**：Node.js ≥ 22；SSH/GitLab 远端执行器本身不在本批修改。
- **`open`**：无阻塞业务决策。
- **`out_of_scope`**：Batch C（QA 两段式收敛、`fix` 诊断、`gc` 只读盘点、L3 样例、`init` 探测）、Batch D（ADR-003 与 `v0.5.0`）、`StaticGating` 修改、新增运行依赖。

---

## 二、详细技术设计

### 2.1 分离 `SelfChecking` 与 QA 环境生命周期（`src/cli/workflows.ts`、`src/engine/runner-delivery.ts`）
1. `src/engine/runner-delivery.ts`：
   - `DeliveryInput` 增加可选 `devExpectedBuildId?: string`、`stageTimeoutMs?: number`、`checkTimeoutMs?: number`；
   - `manifest` 仅在 `devExpectedBuildId !== undefined && devExpectedBuildId !== expectedBuildId` 时写入 `devExpectedBuildId`，并在 `stageTimeoutMs` / `checkTimeoutMs` 已提供时写入；
   - `SelfChecking`（第 702 行）调用 `checkDeliveryIdentity(ctx, input.devExpectedBuildId ?? expectedBuildId, actions)`；若 `prepare`/`check`/`verify_identity` 抛出主错误且 `finally` 中的 `teardownEnvironment` 也抛错，仅在存在主错误时保留主错误（不覆盖首个失败原因）。
2. `src/cli/workflows.ts`：
   - 新增导出纯函数 `resolveEffectiveTimeouts(config)`，供 `beginDelivery`、`reverify` 与 `deliveryRecipe` 在任何 `--probe-qa` / owner / MR 副作用前统一解析（`cancel` 不调用）；
   - `deliveryRecipe(repo, config, recipe, starting = false, options?: { forCancel?: boolean; timeouts?: { stageTimeoutMs: number; checkTimeoutMs: number } })`：
     - 校验 `qaEnv.kind === 'isolated_test'`（`forCancel` 时跳过环境准入与超时解析）；
     - 仅当 `!options?.forCancel && !recipe.reverify` 时校验 `devEnv.kind === 'isolated_test'`；
     - 为 `devEnv` 与 `qaEnv` 分别构造 `LocalExecutor` 生命周期（同名时复用同一实例）；
     - `stageEnv(ctx)`：`ctx.stage === 'SelfChecking'` 时返回 `{ lifecycle: devLifecycle, target: devTarget }`，否则返回 `{ lifecycle: qaLifecycle, target: qaTarget }`；
     - 明确注释：远端 SSH/CI 自测时，调度机上的 `devEnv` 4 条命令应幂等安全（若远端自管生命周期则用 noop）；`selfCheckGate` 核验 `candidateSha` + `clientRequestId`。
     - 传入 `devExpectedBuildId: devEnv.expected_build_id` 与 `timeouts` 到 `DeliveryInput`。
   - `src/cli/lifecycle.ts`：
     - `cancel` 调用 `deliveryRecipe(repo, config, saved.recipe, false, { forCancel: true })`；
     - `reverify` 在可选 `--probe-qa` 与 `beginDelivery` 前调用 `resolveEffectiveTimeouts(config)` 并透传。

### 2.2 共享封印校验 `verifySealedPass`（`src/engine/runner-delivery.ts`、`src/cli/workflows.ts`、`src/cli/lifecycle.ts`）
1. 在 `src/engine/runner-delivery.ts` 新增并导出：
   ```ts
   export interface SealedPassCheck {
     ok: boolean;
     reason?: string;
     raw?: string;
     result?: Record<string, unknown>;
     seal?: ProofSeal;
   }
   export async function verifySealedPass(
     store: FileStateStore,
     state: Pick<DeliveryState, 'runId' | 'candidateSha' | 'requestId' | 'passedQaSha'>,
     preloaded?: { raw?: string | null; sealRaw?: string | null },
   ): Promise<SealedPassCheck>
   ```
   - 严检：`state.requestId` 非空、`isSha(state.candidateSha)`、`state.passedQaSha === state.candidateSha`、可读且可解析 `result.json` 与 `result-seal.json`、`parsed.request_id === state.requestId`、`parsed.tested_commit === state.candidateSha`、`parsed.status === 'passed'`、`seal.requestId === state.requestId`、`seal.digest === sha256(raw)`；
   - 失败时返回 `{ ok: false, reason }`（不抛未捕获异常，不篡改磁盘 `state.json`）。
2. `publishDelivery`（`src/cli/workflows.ts`）：
   - 在计算 `report`/`passed`/`stage`/`passedAcceptanceIds` **之前**一次性读取 `result.json` 与 `result-seal.json`，调用 `verifySealedPass`（复用同一次读取，并给 `runSnapshot` 传入可选 `preloaded` 结果避免重读撕裂）；
   - 当 `validPass && !passCheck.ok`：
     - `report = undefined`, `passed = false`, `kind = 'blocked'`, `stage = 'stage:blocked'`, `passedAcceptanceIds = []`；
     - 使用局部 `effectiveReason = state.reason || 'QA result seal is missing or mismatched; refusing to publish PASS'` 写入评论（不篡改磁盘 `state.reason`）；
     - **MR 同步规则（四态清晰）**：若当前运行拥有 `owner` 且 `route.mr_iid`、`route.candidate_sha === state.candidateSha`、`route.work_branch` 匹配当前尝试，允许同步更新该托管 MR 摘要为 `阻塞（QA 证据封条缺失或不匹配）`，避免出现 Issue 显示阻断而 MR 继续显示旧 PASS；若是旧运行或 MR HEAD 已变或非当前 owner，仍严禁覆盖别人的有效摘要。
   - 非 `validPass` 的 `failed`/`blocked`/`inconclusive` 维持现有行为（兼容既有诊断单测与 `gitlab-board-and-automr.test.ts:1160`）。
3. `approve --merge`（`src/cli/lifecycle.ts`）：
   - 保留 `mergeHeadGate` 对 MR HEAD 已变更（`stale`）的正常退回 `StaticGating` 路径；
   - 当判定为 `stage === 'Done'`（含 `ready_to_merge`、`merged`、`--execute` 及幂等 `state.stage === 'Done'` 核验）之前，强制调用 `verifySealedPass(store, state)`；若 `!passCheck.ok`，立即抛出 `'Cannot merge or confirm PASS: ' + passCheck.reason`，绝不发起 MR 合并请求或写回 `passed_qa_sha`。
4. **3 处既有夹具适配**（均已只读确认，附 `test_diff_justification`）：
   - `tests/gitlab-integration.test.ts:335-344`（`seed()` 造无 `requestId`/无封条 `AwaitingMerge` 夹具）-> 补写 `requestId`、`result.json`、`result-seal.json`（保留 `stale-mr` 退回与后续 `ready_to_merge` / `merged` 原断言）；
   - `tests/gitlab-integration.test.ts:540-549`（`publishDelivery` 遥测去重 `passed` 夹具）-> 补写匹配 `result-seal.json`（保留原有全部去重与报告断言）；
   - `tests/merge-dependencies.test.ts:68-75`（`seed()` 造无 `requestId`/无封条 `AwaitingMerge` 夹具）-> 补写 `requestId`、`result.json`、`result-seal.json`（保留 `stale-qa`、`verified-qa` 与 `blocked-writer` 原断言）。
   - `tests/gitlab-integration.test.ts:595-597`（`Paused` + 请求不匹配的旧 `passed`）保持原样不改。

### 2.3 清单兼容性与超时漂移前移（`src/engine/runner-delivery.ts`、`src/cli/lifecycle.ts`）
1. 在 `src/engine/runner-delivery.ts` 新增并导出 `assertManifestTimeoutsMatch(oldRaw: string | undefined, timeouts: { stageTimeoutMs?: number; checkTimeoutMs?: number })`：
   - 解析 `oldRaw`（非 JSON 交由后续原比较报错）；
   - 仅检查 `old` 中**已存在**的 `stageTimeoutMs` / `checkTimeoutMs`：若 `current` 有值且不相等，立即抛出 `'Delivery approval or execution configuration changed (timeout drift)'`；
   - `deliver()` 在 `revisedDesign`、`redlineResume` 与普通续跑**之前**调用 `assertManifestTimeoutsMatch`；
   - `sameManifest(oldRaw, manifest)` 与 `reviewedManifestChange(oldRaw, manifest)` 均剔除 `old` 中缺失的可选字段（`stageTimeoutMs`、`checkTimeoutMs`、`devExpectedBuildId`）后执行严格 `isDeepStrictEqual`，确保：
     - `FW-0426` 之前不含这些键的旧运行（及 `repair-resume.test.ts`）可无缝续跑/红线续跑；
     - 新运行一旦记录了这些键，任何漂移均被严格拦截。
2. `src/cli/lifecycle.ts`：`PausedDesign` 叠单 MR 在执行 `backend.retargetMergeRequest(...)` **之前**先解析超时并调用 `assertManifestTimeoutsMatch(manifest, timeouts)`，防止超时漂移时留下远端 MR 已被改目标的副作用。

### 2.4 `candidate_audit` 完整度/截断/读取失败（`src/engine/prompt-builder.ts`、`src/cli/workflows.ts`）
1. `StageContextPack['candidate_audit']` 扩展为：
   ```ts
   candidate_audit?: {
     changed_files: { path: string; status: string }[];
     changed_files_total: number | null;
     changed_files_truncated: boolean;
     diff_truncated: boolean;
     diff_error?: string;
     write_paths: string[];
     forbidden_paths: string[];
     diff: string;
   };
   ```
2. `assembleStageContext` (`stage === 'test'`)：
   - `baseSha === candidateSha`：`changed_files: [], changed_files_total: 0, changed_files_truncated: false, diff_truncated: false, diff: ''`（无 `diff_error`）；
   - `baseSha !== candidateSha`：
     - 分别 `try/catch` 调用 `gitDiffEntries` 与 `git diff`；失败时记录固定脱敏操作名错误（如 `'git diff --name-status failed'` / `'git diff failed'`），拼装后确保 `Buffer.byteLength(diff_error) <= 512` 且幂等脱敏；
     - `gitDiffEntries` 失败 -> `changed_files: [], changed_files_total: null, changed_files_truncated: false`；成功 -> `changed_files_total: entries.length, changed_files_truncated: entries.length > 64, changed_files: entries.slice(0, 64)`；
     - `git diff` 成功 -> 对比原始 `rawDiff` 与 `safePromptText(rawDiff, secrets, 14_000)`：只要 `rawDiff !== diffText`（包含 14,000 B 裁剪或脱敏占位替换发生信息丢失时，但纯无敏感短 diff 保持 `false`），置 `diff_truncated = true`（`git diff` 失败时 `diff: '', diff_truncated: true`）。
3. `fitBudget`（44 KiB）裁剪 `pack.candidate_audit.diff` 时，若 `target < prevBytes`（实际缩短），置 `pack.candidate_audit.diff_truncated = true`；
4. `src/cli/workflows.ts` 的 `buildPrompt`（64 KiB）将 `contextPack.candidate_audit.diff = ''` 时，若此前 `diff.length > 0`，必须同步置 `contextPack.candidate_audit.diff_truncated = true`；
5. QA 指令 `(2)` 明确要求：当 `changed_files_truncated === true`、`diff_truncated === true` 或存在 `diff_error` 时，用可用只读工具定向补查缺失变更（注意 deleted 文件/旧行或无工具权限时无法靠读当前树补齐，若缺少必需基线证据则保持 `status="inconclusive"`）。

### 2.5 动态认证强度披露（`src/cli/workflows.ts`）
- 依据 `qaTarget` 生成第 `(1)` 条，精确对齐源码真实校验边界：
  - `gitlab-ci` + `expected_ref_sha`：`'The engine has authenticated the sealed evidence bindings (command receipts match candidate_sha/request/command, pipeline ref_sha pinned, receipt build_id verified on pinned CI) and the pass gate requires exit_code === 0.'`
  - `gitlab-ci` 无 `expected_ref_sha`：`'The engine has authenticated the sealed evidence bindings (ref name matched; command receipts match candidate_sha/request/command and job status) and the pass gate requires exit_code === 0; expected_ref_sha is not pinned, so pipeline/job commit SHA and expected receipt build_id were not enforced.'`
  - `local` / `ssh`：`'The engine has authenticated the sealed evidence bindings (command receipts match candidate_sha/request; environment identity checked via verify_identity' + (qaTarget.kind === 'ssh' ? '; optional SSH receipt build_id is not compared against expected_build_id' : '') + ') and the pass gate requires exit_code === 0.'`
- 完整保留 `Check each receipt in directives.evidence for its exit_code and verify coverage of every required AC. Report failed if any receipt has a nonzero exit_code;` 及 `Do not open summary by restating agreement among candidate_sha, build_id, and expected_ref_sha.` 与 `workflow-ux.test.ts` 全部必需子串。

---

## 三、写入与禁改范围（`write_paths` / `forbidden_paths`）

- **`write_paths`**：
  - `src/cli/workflows.ts`
  - `src/cli/lifecycle.ts`
  - `src/engine/runner-delivery.ts`
  - `src/engine/prompt-builder.ts`
  - `tests/gitlab-integration.test.ts`（仅 2 处既有 `passed` 夹具补写 `result-seal.json`）
  - `tests/merge-dependencies.test.ts`（仅 1 处 `seed()` 夹具补写 `requestId`/`result.json`/`result-seal.json`）
  - `tests/environment-and-evidence-consistency.test.ts`（新增）
- **`forbidden_paths`**：
  - `docs/`
  - `package.json`、`package-lock.json`
  - `contracts/`
  - `.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`templates/`
  - `src/engine/state-machine.ts`、`src/engine/gates.ts`、`src/engine/recipe-checks.ts`
  - `src/integrations/`、`src/executors/`、`src/config/`、`src/cli/index.ts`、`src/cli/gitlab.ts`

---

## 四、验收条件（AC — 严格一命令一 AC）

| AC | 必测 | 检查命令 | 验收标准（Given / When / Then） |
| --- | :---: | --- | --- |
| **AC-1** | 是 | `build` | Given 修改后的 TypeScript 源码，When 运行 `npm run build` 与 `--version` 及运行依赖校验，Then 零错误编译，版本 `fw-v0.4.20-rc.1`，运行依赖仅 `ajv`、`ajv-formats`、`yaml`。 |
| **AC-2** | 是 | `fixed-e2e` | Given 全部 39 份测试文件（38 份既有 + 新增 `tests/environment-and-evidence-consistency.test.ts`），When 执行全量回归，Then 全部零失败、仅保留既有 1 条默认跳过。 |
| **AC-3** | 是 | `fixed-e2e` | Given `tests/environment-and-evidence-consistency.test.ts`，When 运行验证，Then 覆盖并证实：① 双环境（不同 `expected_build_id`）下 `SelfChecking` 的 `prepare`/`preflight`/`verify_identity`/`teardown` 走 dev 环境与 `devExpectedBuildId`，`handoff.json`/`ReadyForTest`/`Testing` 走 QA 环境与 QA `expectedBuildId`；`reverify`（dev 非 `isolated_test`）与 `cancel` 不被误拦；`SelfChecking` 主错误不被 teardown 错误吞掉；② `verifySealedPass` 同时守卫 `publishDelivery`（Issue 与当前尝试 MR 均拒绝未封/坏封 PASS，不改写非当前尝试有效 MR）与 `approve --merge`（包括 `--execute` 在 Issue 已阻断/封条缺失时拒绝合并且零合并请求）；③ `delivery-input.json` 记录生效超时，旧运行缺 `stageTimeoutMs`/`checkTimeoutMs`/`devExpectedBuildId` 仍可普通续跑与红线续跑，新运行超时漂移在 `resume`、`revisedDesign`（早于 MR retarget）被拦截；④ `candidate_audit` 在等 SHA、>64 文件、>14,000 B、`fitBudget` 二次裁剪、`buildPrompt` 64 KiB 置空、`gitDiffEntries` 失败（`changed_files_total: null`）与 `git diff` 失败时准确置位标记与固定安全 `diff_error`；⑤ `gitlab-ci`（有/无 `expected_ref_sha`）、`local`、`ssh` 的 QA 提示如实披露实际认证边界并保留全部反套话与 `workflow-ux` 子串。 |

---

## 五、10 秒只读预检记录

1. **基线测试**：38 份测试文件，318 通过 / 0 失败 / 1 默认跳过。
2. **命名守卫**：新测试文件 `tests/environment-and-evidence-consistency.test.ts` 无黑名单词。
3. **既有测试影响面全检**：已确认仅 `tests/gitlab-integration.test.ts`（第 335–344 与 540–549 行）与 `tests/merge-dependencies.test.ts`（第 68–75 行）3 处合成夹具构造无封条 `AwaitingMerge`/`passed`，均已列入 `write_paths` 并在交付时通过 `test_diff_justification` 锚定本设计完整 SHA；`tests/gitlab-integration.test.ts:595-597`、`tests/repair-resume.test.ts`、`tests/design-resume.test.ts`、`tests/gitlab-board-and-automr.test.ts:1160`、`tests/handoff-format.test.ts`、`tests/workflow-ux.test.ts`、`tests/qa-report-and-gitlab-resilience.test.ts` 均 100% 兼容。
4. **环境边界**：全部本地离线执行，零外部网络依赖。

---

## 六、设计期独立只读审查记录（已完成）

- **审查方式**：1 轮跨模型操作系统级物理只读审查（`codex exec -s read-only`，模型 `gpt-6.2-sol`，强度 `high`，基线 `5866d5f`；审后 `git status` 确认零意外改动）。
- **已吸收全部发现（1 P0 + 6 P1 + 3 P2）**：
  - **P0-1**：抽出共享 `verifySealedPass` 同时守卫 `publishDelivery` 与 `approve --merge`（含 `--execute`），封死 Issue 阻断后仍可合并的绕过；
  - **P1-1**：明确远端自测仍走 `devEnv` 调度机侧 4 命令、主错误不被 `teardown` 覆盖、`reverify`/`cancel` 解耦 dev 环境校验；
  - **P1-2**：`devExpectedBuildId` 仅在双环境不同时写入清单，且对旧清单缺字段兼容；收窄共用环境表述（区分不同 `execution_target` 的 `preflight`）；
  - **P1-3**：`publishDelivery` 一次读取共用封印结果（不重读撕裂），不篡改磁盘 `state.reason`，明确当前尝试与非当前尝试 MR 摘要规则；
  - **P1-4**：独立 `assertManifestTimeoutsMatch` 置于 `revisedDesign`/`redlineResume`/普通续跑及叠单 MR `retarget` 之前；`reviewedManifestChange` 兼容旧清单缺可选键；`cancel` 解耦超时解析；`reverify` 超时解析前移；
  - **P1-5**：补齐 `buildPrompt` 64 KiB 裁剪置 `diff_truncated = true`、读取失败时 `changed_files_total: null` 与固定脱敏 `diff_error`、等 SHA 明示零变更、`=== true` 布尔判断；
  - **P1-6**：按实际代码校准 `gitlab-ci`（有/无 `expected_ref_sha`）与 `local`/`ssh` 认证强度措辞；
  - **P2-1/P2-2/P2-3**：补齐 `src/cli/lifecycle.ts` 与 `tests/merge-dependencies.test.ts` 至 `write_paths`；说明 `test_diff_justification` 随外部 `design.json` 传入，不触及仓库禁改文件；保留全部 `workflow-ux` / `qa-report-and-gitlab-resilience` 断言子串。

---

## 七、实施与验收记录

- **交接快照**　任务 FW-0426 · 运行 44952ffb-efbc-46d9-81fc-b8b0c3ecc5e6 · 本地 · MR 未绑定 · 候选 0f09c9737a3b664549c730f4ced159bc127e959c · 独立 QA 通过 · 请求 83e761f2-60c3-41f9-914e-8528338c39ce · 证据 result.json、result-seal.json · 首份回执 fixed-client-030deb619a84e34d4cfcad4486594efc.json
- 2026-12-24，本地开发分支 `codex/workflow-lightweight`，设计基线 `e428b809961127c8541d53141af036022ae2be96`。Codex `gpt-6.2-sol (high)` 隔离开发**一次通过、0 轮返修**（23.6m），GLM-5.4 (`high`) 全新只读会话验收（13.6m），`BUILD` / `REGRESSION` / `ENV_AND_EVIDENCE_CONSISTENCY` 全部 `passed (ci_fixed)`，封存摘要校验通过。已通过 `approve --merge` 收尾 `Done` 并快进合入 `0f09c97`，重建成功。
- 实跑证据：`output/fw0426/validation-*/tests.stdout` 全量 39 份测试文件（含新增 `tests/environment-and-evidence-consistency.test.ts`），**327 通过 / 0 失败 / 0 取消 / 1 默认跳过**（`Codex and Claude File-Out on the synthetic receipt project # SKIP`），`package.json` 运行依赖保持 `ajv`、`ajv-formats`、`yaml` 三项。
- 遗留观察（不阻断）：① `fixed-e2e` 回执 `stdout` 在本轮仍因输出长度被截断（将在 `FW-0427`/`FW-0428` 的 `check.cjs` 中精简摘要解决）；② 远端 SSH/CI 自测叠加调度机 `devEnv` 生命周期、`route.request_id` 异请求分支及真实远端部署未执行；③ `gitlab close`（禁改路径）依赖 `stage:done` 未复查封印，属人工显式收尾入口。
