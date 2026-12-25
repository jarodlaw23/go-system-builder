# FW-0503 实施计划：`fw-v0.5.3` 运行可观测性、防刷屏与重跑硬熔断、必检失败快修

> **目标版本**：`fw-v0.5.3`（升级自 `fw-v0.5.2`，维持严格 3 项运行期纯 JS 依赖：`ajv`、`ajv-formats`、`yaml`）
> **基线起点**：`codex/workflow-lightweight` @ `49b632e`（相对 `fw-v0.5.2` `05bce51` 仅含未修改源码的 `docs/plans/fw-v0.4.31.md`，按 ADR-003 保持活动计划路径不动）
> **深度与风险**：`arch` · 风险标签：`compatibility`, `security`, `qa`
> **状态**：已完成 1 轮跨模型物理只读交叉审查（Codex `gpt-6.2-sol` 只读沙盒，拦截并吸收 2 P0 / 6 P1 / 4 P2），待主人确认终稿后锁基线进入隔离交付。

---

## 一、背景与真实生产问题

2026-12-25 在本仓推进 `FW-0431` 交付时，暴露出四类影响真实使用体验与成本的框架级痛点（累计耗时超 3 小时、烧毁 30+ 万输出 Token，仍未合入）：

1. **黑盒盲等（可观测性缺失）**：无头模式（`AGENT_WORKFLOW_ORCA=0` 或重定向 stdout/stderr）运行期间不输出实时进度；单设 `AGENT_WORKFLOW_ORCA_MODE=bridge` 既不会启用 Orca，也会建多余子工作树并把 `Workflow · <planKey>` 终端藏进子工作树，且 `reverify`/`test_only` 在首轮固定检查期间无终端；`status --run ID` 缺一屏体检摘要；`logs -f` 遇刷屏 `[REDACTED]` 会冲爆终端。
2. **流式 `inPrivateKey` 跨行锁死 + 无刷屏早停熔断**：`src/adapters/process-tree.ts` 中 `Lines` 对单行 NDJSON（`claude --output-format stream-json`）在解析 JSON 前先扫描 `-----BEGIN ... PRIVATE KEY-----` 并将 `inPrivateKey` 跨行保持为 `true`；一旦某行 JSON 含未闭合 `BEGIN PRIVATE KEY` 夹具，后续所有 JSON 行（含最终 `{"type":"result",...}`）会被整行抹为 `"[REDACTED]"`，导致 `native.ts` 解析不到结果并报 `test runtime failed`；面对 2,100～3,100 行/分钟的异常刷屏缺乏早停熔断。
3. **`reverify` 无次数上限导致 Agent 自主死磕**：`reverify` 未统计同一候选或复验链的累计复验数，也无硬上限与并发防绕过保护，导致单任务连续发起 4 轮重试仍未请示主人。
4. **确定性必检已明确失败（`exit != 0`）仍强跑 35 分钟重型独立 QA**：`FW-0430`（35.8m）与 `FW-0431`（36.5m）在 `fixed-e2e` 已经明确 `exit 1` 报错时，仍无条件拉起完整独立 QA 陪跑半个多小时才转 `FixingProduct`。

---

## 二、四态确认范围

- `confirmed` **先基于 `fw-v0.5.2` 基线实施治本版并升级本机全局 CLI 至 `fw-v0.5.3`**，再用新版框架快速验收既有 `FW-0431` 候选与 `FW-0432`。
- `confirmed` **允许必检失败快修（Fast-Fail to Fix）**：默认开启且可通过项目/覆盖配置 `fast_fix_on_check_failure: false` 关闭；确定性必检（`fixedCheckCommands`）明确 `exit != 0` 时跳过当轮重型独立 QA、携脱敏失败回执直接转 `FixingProduct`；**铁律不变**——必检全部通过后仍必须经完整独立只读 QA 通过与封印校验，才可进入 `AwaitingMerge`。
- `confirmed` **补齐看得见 + 停得住**：新增实时 stderr 进度流、`status --run ID --summary` 一屏体检、`logs -f` 重复 `[REDACTED]` 折叠与 stderr 运行头、Orca `bridge` 模式在主工作树直接拉起 `Workflow · <planKey>` 可见终端（并严守主工作树不可误改/误删）；修复 `Lines` 仅在完整有界合法 JSON 对象上消除本行引入的 PEM 状态；新增默认常开的流式刷屏熔断 `[AW_STREAM_FLOOD]`、可选配置 `stage_stall_timeout_ms` 无进展早停 `[AW_STAGE_STALL]`、以及基于权威项目配置与并发租约保护的 `reverify` 硬上限 `max_reverify`（默认 `2`，超限报 `[AW_REVERIFY_LIMIT]`，须显式 `--force-reverify` 人工授权覆盖）。
- `confirmed` **补齐总控/Bot 规约**：严禁静默黑盒盲等（优先 `AGENT_WORKFLOW_ORCA=1` 或 `AGENT_WORKFLOW_ORCA_MODE=bridge`）、复验超限或长耗时红灯请示、禁止双会话同仓定时轮询、QA 按需选用中速/快速只读通道。
- `assumed` 未配置新增 3 个可选键时既有 `config_hash` 与历史运行续跑 100% 兼容；`DeliveryInput.fastFixOnCheckFailure` 直调默认 `false`，CLI 层默认 `true`。
- `open` 见提交前终审卡片确认全部外部可见行为。
- `out_of_scope` 本单不合入 `FW-0431` 或 `FW-0432`；不修改 `docs/plans/fw-v0.4.31.md`；不引入中心服务、数据库或第四项运行依赖；不弱化 `gates.ts`、`verifySealedPass` 或 `cancel` 指纹校验；开发单禁改 `.agents/`、`.claude/`（合入签核后统一同步 Layer A）。

---

## 三、架构分线与模块级详细规格（已吸收 1 轮跨模型只读审查全部 2 P0 / 6 P1 / 4 P2）

按 ADR-003 决策 22，严禁继续往 `src/cli/workflows.ts`（1,428 行）和 `src/engine/runner-delivery.ts`（987 行）堆砌格式化/统计代码；新增独立单一职责模块 `src/engine/run-observability.ts`（目标 `≤ 360` 物理行），热点文件仅做轻量回调接入。

### 分线 A：可观测性与 Orca 观测解耦（吸收 P0-2 / P2-1 / P2-2 / P2-3）

1. **新建 `src/engine/run-observability.ts`（`≤ 360` 行）**：
   - **`createProgressReporter(options)`**：
     - 默认开关：`enabled ?? (process.env.AGENT_WORKFLOW_PROGRESS !== '0')`，输出至 `stream ?? process.stderr`（**永不写 `stdout`**）；所有文本经 `redactText(..., environmentSecrets())` 脱敏并清除控制字符。
     - 提供 `onStage(stage, detail?)`、`onCheck(commandId, exitCode, durationMs, tapSummary?)`、`onTranscript(entry)`、`onNotice(message)`、`stop()`；周期心跳默认 `60_000 ms` 且 `.unref()`，`finally` 必清。
   - **准确阶段时间与 `status --run ID --summary`（吸收 P2-2）**：
     - `DeliveryState` 新增可选字段：`stageStartedAt?: string`（`mark()` 切换阶段时写入 ISO 时间）、`stageDeadlineAt?: string`（进入带超时的阶段执行时写入 ISO 截止时间，退出/终态清除）；旧运行缺少这两项时如实显示 `未知`，绝不拿文件 mtime 冒充。
     - `src/engine/store.ts` 复用路径安全校验新增只读方法 `listRunIds()` 与尾部有界读取辅助（跳过无效/软链条目，绝不加锁、不写盘）。
     - `readRunObservability(repo, store, runId)` 聚合 `state.json`、`telemetry.json`、`delivery-input.json`、`local-recipe.json` 与 `transcript.jsonl` 尾部样本，明确标注 **`[REDACTED]` 计数（尾部样本）**，输出 `reverifyDepth` 与同候选去重 `reverifyAttempts`、`stageStartedAt` / `stageDeadlineAt` / 距超时余量（缺则 `未知`）、最近活跃时间、返修计数与 Token 累计；`formatRunSummary` 渲染人话体检卡片。
   - **`logs -f` 折叠与非破坏运行头（吸收 P2-1）**：
     - `createLogRedactionCollapser()` 按 `(type, runtime, model, text)` 精确匹配连续重复的 `[REDACTED]` 行，跨 `readTranscriptChunk` 批次保持计数；遇新事件、空闲超时或流退出时有界 flush `[已折叠 N 条连续 [REDACTED] 输出]`；`--raw` 100% 保持原 JSONL 序列不变。
     - 紧凑运行头**仅在非 `--raw` 的 `--follow` 模式下写入 `process.stderr`**，确保非 follow 模式 `logs` 的 `stdout` 第一行仍是原事件（100% 兼容 `tests/ops-control.test.ts:72`）。
   - **CLI 旗标前置归属校验（吸收 P2-1）**：
     - 在 `src/cli/index.ts` 与 `src/cli/lifecycle.ts` 中（`--help` / `--version` 早返回之后、命令分派之前）显式校验：`--summary` 仅允许 `status`，`--force-reverify` 仅允许 `reverify`，其他命令传入一律报错退出 `1`。

2. **Orca `bridge` 观测解耦与主工作树硬防线（吸收 P0-2 / P2-3）**：
   - **启动优先级清晰化（P2-3）**：`isOrcaEnabled()` 明确规则：`AGENT_WORKFLOW_ORCA === '0'` 强制关闭；否则只要满足 `AGENT_WORKFLOW_ORCA_MODE === 'bridge'`、`AGENT_WORKFLOW_ORCA_BIN`、`AGENT_WORKFLOW_ORCA === '1'`、`ORCA_CLI_COMMAND`、`ORCA_AGENT_SESSION_ID` 任一条件即启用（单设 `AGENT_WORKFLOW_ORCA_MODE=bridge` 即可生效）。
   - **提前启动观测终端（P2-3）**：在 `workflows.ts` 运行状态落盘可读后、固定检查（`ReadyForTest`）开始前即可触发 `onRunStart`（不仅限于 `develop` 与 `qa` 回调），确保 `reverify` 与 `test_only` 在漫长的 `fixed-e2e` 期间就能看到 `Workflow · <planKey>` 实时终端；按 `terminalTarget`（`main` vs `child`）去重记录 `terminalCreated` + `terminalTarget`。
   - **观测目标与受管子工作树所有权彻底隔离（P0-2 硬防线）**：
     - `OrcaBridgeState` 明确区分：`taskWorktreePath` 仅在本次受管创建且经校验为独立非主工作树时写入，**`bridge` 模式绝不写入 `taskWorktreePath` 或 `taskBranch`，绝不调用 `worktree create`**；
     - 在 `bridge` 模式下：`onRunStart` 直接在主工作树 `path:${repo}` 挂载 `Workflow · <planKey>` 实时终端；`onWorktreeActive`、`onHandoffReady`、`onRunSettled` 仅对主工作树 `path:${repo}` 更新 `--workspace-status` 与 `--comment`（**严禁传 `--display-name` 篡改主仓名**）；
     - 完整模式按分支复用已有 worktree 时，通过规范化 `realpath` 严格排除主工作树 `canonicalRepo` 及其任意软链别名；
     - `syncWorktreeHead` 与 `finalizeOrcaRun` 执行任何 `git checkout -f` / `git clean -fd` / `orca worktree rm` 前，必须同时满足：**① `saved.taskWorktreePath` 非空；② `realpath(saved.taskWorktreePath) !== realpath(repo)`；③ 该路径位于当前仓库 `git worktree list --porcelain` 注册的次级工作树列表内**；**彻底取消 `finalizeOrcaRun` 中仅凭 `taskBranch` 按 `branch:` 回退删除工作树的危险逻辑**，即使旧运行记录切换模式、主仓检出同名分支或仅有 `taskBranch` 也绝不可能误伤主工作树。

---

### 分线 B：流式防锁死、刷屏/停滞早停熔断与 `reverify` 硬上限（吸收 P0-1 / P1-4 / P1-5）

1. **`Lines` 单行 JSON 脱敏不锁死（吸收 P0-1 硬防线）**：
   - `ProcessOptions` 无需新增宽泛超限复位开关；在 `src/adapters/process-tree.ts` 的 `Lines` 中：
     - 记录本行进入前的状态 `enteredInPrivateKey = this.inPrivateKey`；
     - 在 `finish()` 中，**仅当 `!oversized && !enteredInPrivateKey`** 且 `cleaned.startsWith('{') && cleaned.endsWith('}')` 且 `JSON.parse(cleaned)` 成功返回 plain object，且经 `redactJsonValue(parsed, this.secrets)` 序列化后再次确认不包含任何 `this.secrets` 明文时：输出脱敏后的 JSON 字符串，并**将 `this.inPrivateKey = false`、`this.sensitiveLine = false`**（彻底阻止单行 JSON 字符串里未闭合的 `BEGIN PRIVATE KEY` 泄漏到后续 NDJSON 行）；
     - 若本行**超限（`oversized`）**、或解析失败、或已处于 `enteredInPrivateKey === true`、或非 plain object（例如 `stderr` 多行 PEM 或跨 chunk 的超长纯文本 PEM），**一律保持既有跨行 `inPrivateKey` 脱敏状态不复位**（零安全退化，100% 保护 `tests/adapters.test.ts:292` 与结构化 stdout 中的超长纯文本 PEM）；若因此触发持续 `[REDACTED]`，交由下方刷屏熔断快速止损。

2. **刷屏早停熔断 `[AW_STREAM_FLOOD]` 与可选无进展熔断 `[AW_STAGE_STALL]`（吸收 P1-4）**：
   - `AgentRequest` 新增可选字段：`stallTimeoutMs?: number`、`floodLimit?: { maxLines: number; windowMs: number }`（默认 `{ maxLines: 300, windowMs: 60_000 }`）。
   - 在 `src/adapters/native.ts`（`runNative`）中维护单一首因状态 `abortCause?: { kind: 'external_abort' | 'stage_timeout' | 'stream_flood' | 'stage_stall'; message: string }`，通过内部 `guardController = new AbortController()` 与 `request.signal` 组合后传给 `runProcess`：
     - **进展事件 vs 异常 stdout 精确分类**：
       - 对 `codex` / `claude` 的 `stdout`：有效结构化进展事件（合法 JSON 且命中 `session` / `tool` / `assistant` / `result` / `turn.started` / `turn.completed` / `turn.failed`）清空连续异常队列并重置 Stall 计时器；
       - `TRUNCATED_LINE`、`JSON.parse` 失败的纯文本/`[REDACTED]` 行、以及未知非进展结构化 stdout 行（排除 `withoutRuntimeWarnings` 过滤掉的客户端已知启动提示）一律计入 `windowMs` 滚动异常窗口；达到 `maxLines` 立即记录首因 `[AW_STREAM_FLOOD]`、写入 transcript 告警并 `guardController.abort()`；
       - `stderr` 输出**不重置** Stall 计时器（防止反复打印噪音 stderr 无限推迟停滞超时）。
     - **可选无进展超时 `[AW_STAGE_STALL]`**：仅在配置 `stage_stall_timeout_ms`（整数 `60_000..7_200_000`，默认省略不启用，明确覆盖无头原生适配器；Orca Chat 路径仍由 `stage_timeout_ms` 控制并在文档如实披露）时生效；`finally` 必清定时器。
     - **进程树回收与退出责任**：当 `guardController` 触发中止后，等待 `runProcess` 完成整个进程组 SIGTERM/SIGKILL 回收后再抛出明确诊断错误（区分 spawn 失败、外部取消、总超时、`[AW_STREAM_FLOOD]`、`[AW_STAGE_STALL]`），不吞真实外部取消信号。

3. **`reverify` 权威上限 + 并发原子占位 + 链深/尝试数分离（吸收 P1-5）**：
   - 配置新增可选顶层键 `max_reverify?: number`（整数 `0..10`，默认 `2`）；**`reverify` 上限严格取自受信权威项目配置 `authority.max_reverify ?? 2`**（绝不读取 `--override` 中的 `max_reverify`，防止通过 `--override` 静默抬高上限绕过 `--force-reverify`）。
   - `DeliveryState` 与 `delivery-input.json` 新增可选持久化字段：`reverifyFromRunId?: string`、`reverifyDepth?: number`（父链深度，首次 `reverify` 为 `parentDepth + 1`）、`reverifyAttempts?: number`（同一 `(planKey, candidateSha)` 的去重尝试序号）。
   - **并发原子防绕过租约**：在 `lifecycle.ts` `reverify` 中，获取同一候选作用域租约（如 `reverify-${sha256(original.planKey + ':' + state.candidateSha).slice(0, 32)}`），在锁内原子完成：
     1. 扫描 `.agent-runtime/runs/` 统计同一 `(planKey, candidateSha)` 既有 `reverify` 运行数（识别新字段 `reverifyFromRunId` 与旧清单 `reverify: true`；遇到归属疑似本链但损坏不可读的清单时显式记录并在报错/摘要中透明披露）；
     2. 计算 `usedAttempts` 与 `parentDepth`，校验 `usedAttempts >= limit && !values['force-reverify']` 时拒绝启动并报 `[AW_REVERIFY_LIMIT]`；
     3. 在锁内预创建新运行初始骨架/占位（写入 `reverifyFromRunId`、`reverifyDepth`、`reverifyAttempts`）后再释放候选计数锁，杜绝两个并发 `reverify` 进程同时读到同一余额绕过上限；
     4. `--force-reverify` **仅跳过数量判断**，100% 保留原有主机归属、触发白名单、handoff、审批、GitLab owner 与草稿保护校验。

---

### 分线 C：必检失败快修与状态/发布/恢复闭环（吸收 P1-1 / P1-2 / P1-3 / P1-6）

1. **配置与契约兼容（吸收 P1-6）**：
   - `contracts/agent-config.schema.json` 与 `src/config/loader.ts` 新增 3 个可选顶层属性：`fast_fix_on_check_failure`（boolean）、`max_reverify`（integer `0..10`）、`stage_stall_timeout_ms`（integer `60_000..7_200_000`）。
   - 未配置这 3 个键时不物化默认值，既有配置 `config_hash` 100% 字节级不变（旧运行无缝升级续跑）；新运行清单持久化 `fastFixOnCheckFailure` 与 `stageStallTimeoutMs`（若配置）锁定指纹，兼容读取缺少这两项的旧清单；降级回 `0.5.2` 须移除配置中显式新增的 3 个键，且不支持用 `0.5.2` 续跑已落盘新字段的新运行（如实披露，不夸大“无损降级”）。
   - `cancel` 100% 保持原配置指纹验证不变。

2. **状态机与持久化恢复闭环（吸收 P1-2）**：
   - `src/engine/state-machine.ts`：
     - `edges.ReadyForTest` 扩展为 `['Testing', 'FixingProduct', 'Paused']`；
     - `repair` 预算逻辑同时覆写 `from === 'ReadyForTest' && to === 'FixingProduct' ? 'productFixes' : ...`，由**单次状态机转移**统一裁定是递增 `productFixes` 进入 `FixingProduct`，还是因预算耗尽直接落盘 `Paused`（`paused_from_stage: 'ReadyForTest'`、`pause_reason: 'budget'`）。
     - **安全铁律不变**：`AwaitingMerge` 仅可由 `Testing` 在 `passedQaSha === candidateSha` 下进入。
   - `src/cli/lifecycle.ts`（`resume`）：当运行停在 `ReadyForTest`（`paused_from_stage === 'ReadyForTest'` 或活跃 `ReadyForTest`）时，恢复起点保持为 `'ReadyForTest'`（不再强推到 `'Testing'`），确保固定检查与快修分流能按原阶段正确续跑。
   - `src/engine/runner-delivery.ts`：
     - `DeliveryInput` 新增可选 `fastFixOnCheckFailure?: boolean`（直接调 `runDelivery()` 缺省 `false`，100% 兼容 `tests/delivery.test.ts`）；`deliveryRecipe()` 在 `config.fast_fix_on_check_failure !== false && !recipe.verificationOnly && !recipe.reverify && Boolean(actions.fix)` 时传 `true`；
     - 在 `ReadyForTest` 跑完 `fixedCheckCommands` 且完成每条回执 `evidenceReceiptGate`、候选身份验真与 `teardownEnvironment` 后，若存在 `exit_code !== 0` 且 `input.fastFixOnCheckFailure === true`：
       - **跳过 `actions.test(...)`**，持久化本轮快修证据文件 `fast-fix.json`（绑定 `request_id`、`candidate_sha`、失败命令列表与脱敏摘要）；
       - 离开 `withWorktree(qaId)` 后：先设 `state.qa = 'product_defect'`，再调用**单次** `await mark('FixingProduct')`——
         - 若状态机实际落盘为 `Paused`（预算耗尽，已自动带 `pause_reason: 'budget'`），补写清晰 `state.reason`（含失败命令 ID 与预算耗尽）并持久化后直接结束循环（绝不再调 `pause()` 把 `qa` 覆写为 `blocked` 或丢掉 `budget`！）；
         - 若状态机实际落盘为 `FixingProduct`，先按当前 `requestId` 幂等调用 `actions.onRework?.(context(cwd), state)`（含中断恢复 `FixingProduct` 时若本 `requestId` 尚未发布则补发一次，记录 `reworkPublishedRequestId` 避免重复刷评论），再调用 `fix('product_defect')`；返修沿用失败轮 `requestId` 以读取本轮 `fixed-*.json`，产出新 SHA 通过 `StaticGating` 后再生成下一轮新 `requestId` 与新 `handoff.json`。
     - 若 `fixedCheckCommands` 全部 `exit_code === 0`，100% 沿原路径进入 `Testing` 执行完整独立只读 QA。

3. **旧报告不吞新卷宗 + 无 QA 报告时发布与摘要诚实展示（吸收 P1-3）**：
   - `src/engine/prompt-builder.ts`（`buildFailureDossier`）：读取 `result.json` 时，若 `result.tested_commit !== candidateSha || result.request_id !== state.requestId`，**仅忽略该失配旧报告，绝不提前 `return undefined`**，继续读取本轮 `fixed-*.json`（含 `stderr_tail` / `stdout_tail` / `tapSummary` / `tapFailures`）与 `fast-fix.json`，并合成紧凑 `dossier.previous_result = { status: 'failed', failure_kind: 'product_defect', summary }`。
   - `src/cli/workflows.ts`（`publishDelivery`）：当 `state.stage === 'FixingProduct'`（或因必检预算耗尽停在 `Paused` 且 `paused_from_stage === 'ReadyForTest'`）且无当前轮 `result.json` 但存在绑定当前 `requestId` + `candidateSha` 的 `fast-fix.json` 时：
     - `kind` 正确归类为 `'product_defect'`、`stage` 归类为 `'stage:rework'`（预算耗尽暂停时归为 `'stage:blocked'`），不再误报为 `blocked`；
     - 标题标注 `必检失败，直转自动返修`，正文中输出失败的 `fixed-*` 检查命令表，并明确标明独立 QA 为 `未执行（必检失败已直转返修）`；
     - `run-summary.md` 与 `runSnapshot` 同样区分“独立 QA 未执行（必检失败直转返修）”与“独立 QA 通过/未确认”，`verifySealedPass` 100% 不动。

4. **既有 CLI 夹具精确兼容（吸收 P1-1 与首轮回归核验）**：
   - `tests/workflow-ux.test.ts` 第 292 行 `ci_fixed assertion failure reaches independent QA and routes to FixingProduct` 用例与 `tests/gitlab-board-and-automr.test.ts` 第 357 行 `GitLab delivery without mrIid...` 用例均旨在验证旧版“首轮必检失败进独立测试报告 Round 1 再路由返修”路径；在 `write_paths` 与 `test_diff_justification` 显式授权下，仅在这两处旧夹具配置显式加 `fast_fix_on_check_failure: false`（`harness()` 增加可选 `fastFixOnCheckFailure?: boolean` 仅由第 358 行传入 `false`），**两份测试的全部既有断言 100% 保持不动**；默认快修全链路与修后独立 QA 由新增测试套件完整覆盖。

---

### 分线 D：总控/Bot 规约、文档同步与版本升级（吸收 P2-4）

- 更新 `templates/orca/bot-soul.md`、`docs/guides/orca-bot-playbook.md`、`docs/guides/advanced-reference.md`、`docs/architecture/framework-blueprint.md`、`README.md`、`docs/README.md`（保留 `tests/contracts-and-init.test.ts` 全部既有正则，严禁含真实本机路径/内网 IP/业务项目名），沉淀：反黑盒观测（`AGENT_WORKFLOW_ORCA=1` / `AGENT_WORKFLOW_ORCA_MODE=bridge` + `status --summary`）、`reverify` 超限红灯（严禁自动 `--force-reverify`）、单仓单总控会话防轮询撞车、必检快修与 QA 档位分层。
- 升级 `package.json`（`version`）与 `package-lock.json`（根 `version` 与 `packages[""].version`）至 `0.5.3`；按预检清单与 `test_diff_justification`（绑定本批准设计完整 SHA）仅更新：
  - `tests/external-project-binding.test.ts`（第 12 行与第 307 行版本字面量）
  - `tests/report-format-and-release.test.ts`（第 15、18、19、20 行版本字面量）
  - `tests/workflow-ux.test.ts`（仅 `ci_fixed` 夹具显式设 `fast_fix_on_check_failure: false`，不改任何断言）
  - `tests/gitlab-board-and-automr.test.ts`（仅 `harness()` 增可选 `fastFixOnCheckFailure` 且第 358 行旧用例显式设 `false`，不改任何断言）
- 交付候选合入签核后，由维护人同步 Layer A（`.agents/skills/project-orchestrator/SKILL.md`）、补全验收记录、打 `fw-v0.5.3` 标签、生成安装包并升级本机全局 CLI。

---

## 四、写入边界、兼容与恢复

- **允许修改（`write_paths`）**：
  - `src/engine/run-observability.ts`（新增，`≤ 360` 行）
  - `src/engine/store.ts`
  - `src/engine/state-machine.ts`
  - `src/engine/runner-delivery.ts`
  - `src/engine/prompt-builder.ts`
  - `src/adapters/process-tree.ts`
  - `src/adapters/native.ts`
  - `src/adapters/interface.ts`
  - `src/integrations/orca.ts`
  - `src/config/loader.ts`
  - `src/cli/workflows.ts`
  - `src/cli/lifecycle.ts`
  - `src/cli/ops.ts`
  - `src/cli/index.ts`
  - `contracts/agent-config.schema.json`
  - `templates/orca/bot-soul.md`
  - `docs/guides/orca-bot-playbook.md`
  - `docs/guides/advanced-reference.md`
  - `docs/architecture/framework-blueprint.md`
  - `README.md`
  - `docs/README.md`
  - `package.json`
  - `package-lock.json`
  - `tests/external-project-binding.test.ts`
  - `tests/report-format-and-release.test.ts`
  - `tests/workflow-ux.test.ts`
  - `tests/gitlab-board-and-automr.test.ts`
  - `tests/v053-observability-fuses-fastfix.test.ts`（新增黑盒回归套件）
- **严禁修改（`forbidden_paths`）**：
  - `.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`docs/plans/`、`src/engine/gates.ts`、`src/integrations/gitlab.ts`、`src/executors/`、`src/cli/role.ts`、`src/cli/project.ts`、`src/cli/migrate.ts`、`src/cli/init.ts`。
- **兼容与恢复**：
  - 未设置新配置项时，既有配置 `config_hash` 与旧运行续跑保持兼容；
  - 若需回退至 `fw-v0.5.2`：先从配置移除显式写入的新增 3 项可选键，再以 `fw-v0.5.2` 包重装全局 CLI；已持久化新字段的 `0.5.3` 运行按 `0.5.3` 收尾或新开运行，不以 `0.5.2` 强行续跑。

---

## 五、验收条件（一命令一必检 AC + 独立行为审计 AC）

| 编号 | 给定条件 | 执行动作 | 可观察的预期结果 |
| --- | --- | --- | --- |
| `BUILD` | 候选提交与锁定依赖 | `self-check` 执行 `npm run build`、校验 `fw-v0.5.3`（含 `package.json` 与 `package-lock.json` 双字段）与严格 3 项运行依赖 | 退出 `0`，零新增运行依赖，`agent-workflow --version` 输出 `fw-v0.5.3` |
| `REGRESSION` | 同一候选独立 QA 工作树 | `fixed-e2e` 重建并以 `--test-concurrency=2` 执行全部 **44 份测试文件**（42 份根 `tests/*.test.ts` + 2 份 `examples/demo-receipt-app` 套件） | 零失败、零取消、仅保留既有 `real-cli-smoke` 1 项默认跳过；既有 4 份测试文件仅含批准清单内改动，无删测/跳测/弱化断言；新增套件全部通过 |
| `OBSERVABILITY` | 隔离项目夹具运行交付、`status`、`logs` 与 Orca `bridge` 模拟 | ① `run delivery` stderr 实时输出阶段/检查/心跳且 `stdout` 为纯 JSON，`AGENT_WORKFLOW_PROGRESS=0` 静默；② `status --run ID` 维持原 JSON，`status --run ID --summary` 展示准确 `stageStartedAt`/deadline（旧运行示 `未知`）、尾部样本 `[REDACTED]` 计数与 `reverify` 深度/次数；③ 非 follow `logs` stdout 首行不变，非 raw `-f` 运行头写 stderr 且跨批折叠连续 `[REDACTED]`，`--raw` 不变，非法旗标位置拒跑；④ 单设 `AGENT_WORKFLOW_ORCA_MODE=bridge` 启用观测，在固定检查前即于主树建 `Workflow · <planKey>` 终端、不建子树、不篡改主树名，且旧记录切换模式/主树同名分支/仅 `taskBranch` 均绝不 checkout/clean/rm 主树 | 全部可观测与主树防护断言通过，无凭据泄漏与残留定时器 |
| `FUSES_AND_REDACTION` | 模拟 `claude` NDJSON 流、跨 chunk 超长 PEM、刷屏/停滞进程及并发 `reverify` 夹具 | ① 有界合法单行 JSON 含未闭合 `BEGIN PRIVATE KEY` 脱敏且不锁死后续 `result` 行，而超长非完整行与多行 `stderr` PEM 仍保持严格跨行脱敏；② 不可解析/`[REDACTED]`/`TRUNCATED_LINE` 刷屏触发 `[AW_STREAM_FLOOD]` 早停回收子进程树；③ 显式 `stage_stall_timeout_ms` 仅受有效结构化事件重置（不被 stderr 噪音推迟），超时报 `[AW_STAGE_STALL]`，未配不触发；④ `max_reverify` 取权威项目配置（不可被 `--override` 静默抬高），并发 `reverify` 受候选租约串行防绕过，超限报 `[AW_REVERIFY_LIMIT]`，仅 `--force-reverify` 跳过计数并保留全部原门禁 | 全部脱敏、早停与并发上限断言通过 |
| `FAST_FIX_SAFETY` | 必检首轮失败 + 次轮全绿、预算耗尽、中断恢复、旧 `result.json` 干扰与 GitLab 发布夹具 | ① 默认配置下 `fixed-e2e` 首轮失败跳过 `actions.test`（调用 0 次），经 `ReadyForTest -> FixingProduct` 进入返修，忽略失配旧 `result.json` 读取本轮失败回执，修好全绿后必须过 `Testing` 独立 QA 才达 `AwaitingMerge`；② 预算耗尽时单次转移直接落盘 `Paused (budget)` 且不白跑 QA；③ 中断后 `ReadyForTest` 按原阶段恢复、`FixingProduct` 幂等补发 `onRework`，`publishDelivery` 归类 `stage:rework` 并含检查表与“独立 QA 未执行”标识；④ `fast_fix_on_check_failure: false` 或 `reverify` 保持进 `Testing`，绝无任何路径绕过 `Testing` 进入 `AwaitingMerge` | 全部快修、恢复、发布与安全不变量通过 |

---

## 六、设计期审查记录

- **2026-12-25**：已使用跨模型物理只读沙盒（Codex `gpt-6.2-sol`，`--sandbox read-only`）对初稿执行 1 轮全仓对照审查（`git status` 核对零意外改动），共提出 **2 项 P0、6 项 P1、4 项 P2**；全部纯内部技术边界及安全加固已完整吸收进本终稿，涉及用户/外部可见的新选项、默认行为与兼容边界经主人拍板确认后锁基线进入隔离交付。

---

## 七、实施与验收记录

- **交接快照**　任务 FW-0503 · 运行 e4bdce20-c60c-4b18-be59-e15483be49c7 · 本地 · MR 未绑定 · 候选 97867be654208a190bf1a88cfa4a56a17852f192 · 独立 QA 通过 · 请求 24f84680-ef35-4d75-b96e-3e7bb5e83a54 · 证据 result.json、result-seal.json · 首份回执 fixed-client-bded2343d34a1d25aa82b312e1206d3e.json
- **交付与验收轨迹**（2026-12-25，本地开发分支 `codex/workflow-lightweight`，环境 macOS darwin/x64、Node v22.22.2）：
  - **首轮运行 `eb03a904`**（基线 `bf50dc37`，候选 `7276ec1b`）：Codex `gpt-6.2-sol (ultra)` 在 15.8 分钟完成全部核心模块与新测试，`self-check` 通过，`fixed-e2e` 373/380 通过、检出 6 项回归（`native.ts` `throwAbortCause` 对 `external_abort`/`stage_timeout` 误抛、`orca.ts` 复用外部次级工作树未记 `taskWorktreePath`、`gitlab-board-and-automr.test.ts:358` 旧非快修夹具）；首轮 `glm-5.4 (medium)` 在 3.7 分钟收尾时因读取测试源码中连续私钥头触发旧宿主 `fw-v0.5.2` 自身未修的 `Lines` 锁死（`test runtime failed`），原单留存备查。
  - **第 2 轮运行 `e4bdce20`**（基线 `83902b99`，候选 `97867be654208a190bf1a88cfa4a56a17852f192`）：Codex `gpt-6.2-sol (ultra)` 8.4 分钟完成 3 处定向修复与字符串拼接 PEM 夹具避坑；`self-check`（4.2s，exit 0，含 4 份既有测试 `-U0` 差异，未截断）与 `fixed-e2e`（11.2m，exit 0，44 份测试文件 **379 通过 / 0 失败 / 0 取消 / 1 默认跳过**，完整 TAP 留存 `output/fw0503/validation-*/tests.stdout`）均一次通过；独立只读 QA（`claude-glm:glm-5.4`，`effort=medium`）耗时 **5.5 分钟（328.9s，15,809 输出 Token）** 判定 `passed`（`SHA_MATCH: true`、`REQUEST_MATCH: true`、`SEAL_MATCH: true`、`RECEIPTS_ALL_ZERO: true`）。
  - **规模与合规核对**：新增单一职责模块 `src/engine/run-observability.ts` 实测 **234 行**（远低于 ADR-003 450 行预算）；28 个变更文件全在批准 `write_paths` 内；4 份既有测试仅改版本字面量及两处旧非快修夹具，零删测/跳测/弱化断言；运行期依赖维持 `ajv`、`ajv-formats`、`yaml` 三项不变。
- **独立 QA 披露的未覆盖边界（如实记录）**：
  - 流式脱敏、刷屏/停滞熔断与 Orca `bridge` 终端及主工作树防误删由本地子进程夹具和临时 Git 仓实证，尚未覆盖真实双 CLI 冒烟（默认跳过）与跨平台（Linux/Windows/WSL 2）实测；
  - `0.5.2` 落盘的旧运行无 `taskWorktreeOwned` 标记，升级后收尾保守跳过删除其旧子工作树（不误删，可用 `gc` 盘点）；
  - 本单在 `fw-v0.5.2` 宿主下自举，内联 diff 仍受 14 KB 截断限制，独立 QA 通过完整通读核心源码、4 份既有测试 `-U0` 差异回执及 379/0/1 全量回归下结论；
  - 默认常开的刷屏熔断依赖进展事件白名单，后续升级至全局 `fw-v0.5.3` 后，将立即用真实任务（`FW-0431` 与 `FW-0432`）完成真实 CLI 与真实 Orca `bridge` 主树终端实机检验。
- **合入与发布收尾**：经 `agent-workflow approve --merge` 收尾 `Done` 并快进合入 `97867be6`，重编通过、`--version` 输出 `fw-v0.5.3`、`status --run e4bdce20 --summary` 实测正常；同步 Layer A（`.agents/skills/project-orchestrator/SKILL.md`）并打本地标签 `fw-v0.5.3`、打包 `output/releases/agent-workflow-0.5.3.tgz`、在零活跃租约空闲窗口完成本机全局 CLI 升级。
