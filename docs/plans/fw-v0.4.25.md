# FW-0425 实施计划：派单归属与配方闭合（v0.5 Batch A）

> **关联路线图**：[FW v0.5 演进总方案](fw-v0.5-roadmap.md)（批次 A）
> **基线起点**：`codex/workflow-lightweight` @ `94789ceacaf41102f563f5083dcd917a98f50fe1`
> **深度与风险**：`feature` · 风险标签：`config`, `dispatch`, `compatibility`
> **状态**：已完成 1 轮跨模型物理只读审查并吸收全部 1 项 P0、6 项 P1 与 2 项 P2 改进，待用户最终确认后锁基线 SHA 并经 `agent-workflow` 隔离交付与独立 QA 验收。

---

## 一、目标与四态范围边界

### 1.1 目标（4 项聚焦改动）
1. **【P0】统一自动派单所有者校验（`dispatcher_host`）**：
   - `agent-workflow gitlab next --run` 与 `--run --drain` 在首次读取看板、认领任务或任何本地状态写入之前，从同一权威配置快照（**排除 `--override` 对 `dispatcher_host` 的篡改**，与 `reverify` 保持一致）读取并校验 `dispatcher_host` 必须匹配本机 `hostname()`；
   - `--drain` 每轮循环从同一有效配置快照重新解析后端与归属，避免跨轮复用旧后端对象；
   - 只读预览 `gitlab next`（不带 `--run`）保持原样不受限制；
   - **诚实边界**：对在项目配置、仓外绑定或全局配置中显式绑定唯一 `dispatcher_host` 的项目，可确保非归属主机在零 GitLab HTTP 请求、零租约写入前即拒绝；未显式声明 `dispatcher_host` 的单机简写项目沿用既有 `hostname()` 默认值（跨机独占调度仍须由团队显式声明唯一 `dispatcher_host`）。
2. **【P0】全入口统一检查命令闭合校验**：
   - **修复 `approve` 吞配置错**：区分“无交付角色/检查配置的纯设计仓或纯 GitLab 配置（允许继续纯设计审批与 `--issue --preview`）”与“已配置交付角色/检查/目标/阈值但配置损坏（直接报错，严禁吞错）”；多任务按各 `task.plan_key` 逐一加载有效配置校验全部任务；
   - **统一命令校验与远端可选 `known_commands`**：
     - 本地目标：修复 `deriveDeliveryRecipe` 静默过滤未知 `ac.command` 的现存 Bug，与 `approve`、显式 `delivery.json` 配方共用同一校验器；
     - 远端目标（`gitlab-ci` / `ssh`）：新增可选 `known_commands` 列表（非 `preflight` 唯一命令 ID）；声明时，`validateProfileReferences` 同步校验 `build_checks`/`parallel_checks`/`screenshot_checks` 均在 `known_commands` 内，且 `approve` / `deriveDeliveryRecipe` / `deliveryRecipe` 均前置校验命令白名单（未声明时 100% 向后兼容，远端受信入口保持权威）；
     - 显式配方额外校验：每条 `required: true` 且绑定了 `command` 的 AC，其命令必须被 `fixedCheckCommands`、`supplementCommands` 或目标 `build_checks` 覆盖，防止显式配方漏掉必测命令直到 QA 才爆 `inconclusive`；
     - 校验时机前移且不误伤取消/复验：纯配方命令校验在 `beginDelivery` 触碰 `--probe-qa` 与 `withDeliveryLease` 写 owner 之前执行；仅在 `starting === true` 时对任务/配方施加严格执行校验（`cancel` 的 `starting === false` 路径不受新校验阻断）；`reverify` 跳过 `SelfChecking` 时豁免对 `devTarget` 的 `selfCheckCommand` 校验，首次 `test_only`/`verificationOnly`（仍跑自测）正常校验；保留现有 `required: false, command: 'preflight'` 在派生时的忽略兼容；
   - **非阻断未绑定 AC 提示（零破坏契约）**：在 `runDesign` 返回的顶层结果中附加可选 `warnings?: string[]`（仅当存在 `required: true` 且同时省略 `command` 与 `evidence` 的 AC 时出现）；**不写入 `stderr`**（保护 `tests/orca-bridge.test.ts:237`），**不改变 `approve --brief` 的 `{ routes, published }` 精确键集合**（保护 `tests/gitlab-integration.test.ts:157`）。
3. **【P1】`doctor` 只读磁盘空间诊断（按项目可配阈值，零破坏 `config_hash`）**：
   - 新增顶层可选诊断字段 `min_free_disk_mb`（正整数 MiB），**明确排除在 `config_hash` 之外**（调整磁盘阈值不会导致在途运行在 `resume` / `approve --merge` / `cancel` 时被误判配置变更）；
   - `doctor` 只读查询工作区卷与 `os.tmpdir()` 卷的 `fs.promises.statfs(path, { bigint: true })`；仅当 `.agent-runtime` 的 `lstat` 返回 `ENOENT` 时回退查询项目根，若 `.agent-runtime` 为软链、非目录或 `EACCES` 则显式报告不可用/异常而不掩盖；
   - `doctor --project` 即使在尚未配置角色的仓库也能读取 `min_free_disk_mb`；实测低于阈值输出 `[AW_LOW_DISK_SPACE]` 并退出 1，配置了阈值但无法读取磁盘空间输出 `[AW_DISK_CHECK_UNAVAILABLE]` 并退出 1；未配置阈值时纯信息输出且不改变退出码。
4. **【P1】关键报错稳定短错误码（紧凑前缀，100% 保留既有英文子串）**：
   - 单点前置错误（`assertDispatcherHost`、未知检查命令、非法配方、磁盘不足/不可读）使用 `[AW_...]` 前缀 + 原样英文消息 + 简短恢复提示；
   - `gates.ts` 逐路径错误仅加紧凑短前缀（`[AW_TEST_REDLINE]`、`[AW_INVALID_TEST_FILENAME]`、`[AW_FORBIDDEN_PATH]`、`[AW_WRITE_SCOPE]`）+ 原样英文消息，**不在每条路径后追加长提示**（避免在 1,024 字节暂停原因或 GitLab 摘要中挤掉后续违规路径）。

### 1.2 四态标注
- **`confirmed`**：上述 4 项改动、零现有测试破坏、零新增依赖、保持 `StaticGating` 纯静态、`min_free_disk_mb` 不参与 `config_hash`。
- **`assumed`**：Node.js ≥ 22 原生支持 `fs.promises.statfs(path, { bigint: true })`。
- **`open`**：无阻塞业务决策；待用户确认后锁基线 SHA 启动隔离交付。
- **`out_of_scope`**：Batch B（`SelfChecking` 环境隔离、PASS 前封印校验、`candidate_audit` 完整度标记、超时入清单、GitLab QA 强度披露）、Batch C（QA 两段式收敛、`fix` 诊断透传、`gc` 盘点、L3 样例、`init` 探测）、Batch D（ADR-003 与 `v0.5.0` 发版）。

---

## 二、详细技术设计

### 2.1 新建公共纯模块：`src/engine/recipe-checks.ts`
将检查命令闭合校验与稳定短错误码收口到独立模块，避免继续膨胀 `src/cli/workflows.ts`：

1. **错误码定义与格式化**：
   ```ts
   export type DiagnosticCode =
     | 'AW_WRONG_DISPATCHER_HOST'
     | 'AW_UNKNOWN_CHECK_COMMAND'
     | 'AW_INVALID_CHECK_RECIPE'
     | 'AW_LOW_DISK_SPACE'
     | 'AW_DISK_CHECK_UNAVAILABLE'
     | 'AW_TEST_REDLINE'
     | 'AW_INVALID_TEST_FILENAME'
     | 'AW_FORBIDDEN_PATH'
     | 'AW_WRITE_SCOPE';

   export function formatDiagnostic(code: DiagnosticCode, message: string, hint?: string): string {
     return hint ? `[${code}] ${message} (${hint})` : `[${code}] ${message}`;
   }
   ```
2. **目标命令校验 `assertKnownTargetCommand(target, command, context)`**：
   - `command` 必须满足 `safeExecutionId(command)` 且不为 `'preflight'`；
   - `target.kind === 'local'`：要求 `Object.hasOwn(target.commands, command)`；
   - `target.kind === 'gitlab-ci' || target.kind === 'ssh'`：若 `target.known_commands` 已声明，要求 `target.known_commands.includes(command)`；
   - 不满足时抛出 `formatDiagnostic('AW_UNKNOWN_CHECK_COMMAND', context.message, context.hint)`，其中 AC 校验的 `context.message` 原样保持 `Task ${planKey} AC ${id} references unknown check command "${command}"`。
3. **任务 AC 校验 `validateTaskAcceptanceChecks(task, qaTarget, options?: { strictOptionalPreflight?: boolean })`**：
   - 遍历 `task.acceptance ?? []`：
     - 若 `ac.command !== undefined`：
       - 当 `!ac.required && ac.command === 'preflight' && !options?.strictOptionalPreflight` 时跳过（保持 `tests/gitlab-board-and-automr.test.ts:785` 对可选 `preflight` 的既有忽略契约）；
       - 其余一律调用 `assertKnownTargetCommand(qaTarget, ac.command, ...)`（`approve` 对本地目标保持拒绝任意 `ac.command === 'preflight'` 与未登记命令，或统一对 `required: true` 的 `preflight` 与所有未知命令硬拒绝；注：`approve` 对 `local` 的既有逻辑 `ac.command === 'preflight' || !Object.hasOwn(target.commands, ac.command)` 仅当 `strictOptionalPreflight: qaTarget.kind === 'local'` 时严格一致，同时 `deriveDeliveryRecipe` 传 `strictOptionalPreflight: false` 兼容既有可选 `preflight` 派生单测！）；
     - 收集 `warnings`：对 `ac.required === true && ac.command === undefined && ac.evidence === undefined` 生成 1 条可读提示。
4. **配方校验 `validateRecipeTargetCommands(recipe, devTarget, qaTarget, options?: { skipSelfCheck?: boolean })`**（纯配方静态检查，无需先读远端任务，可在 `beginDelivery` 触碰 `--probe-qa` 与 `withDeliveryLease` 之前执行）：
   - 当 `!options?.skipSelfCheck && !recipe.reverify` 时：校验 `recipe.selfCheckCommand` 对 `devTarget` 合法（非空、非 `preflight`、满足 `devTarget` 本地/远端 `known_commands`）；
   - 校验 `recipe.fixedCheckCommands ?? []` 与 `recipe.supplementCommands` 每项对 `qaTarget` 合法；
   - 不要求 `fixedCheckCommands` 非空（兼容 `tests/workflow-ux.test.ts:718` 的纯补充检查夹具）。
5. **任务-配方覆盖校验 `validateRecipeTaskCoverage(recipe, task, qaTarget)`**（在 `deliveryRecipe(..., starting=true)` 拿到 `approved.task` 后执行）：
   - 先调用 `validateTaskAcceptanceChecks(task, qaTarget)`；
   - 构造 `scheduled = new Set([...(recipe.fixedCheckCommands ?? []), ...recipe.supplementCommands, ...Object.keys(qaTarget.build_checks ?? {})])`；
   - 对每条 `ac.required === true && ac.command !== undefined`，要求 `scheduled.has(ac.command)`，否则抛出 `[AW_INVALID_CHECK_RECIPE] Task ${task.plan_key} AC ${ac.id} requires command "${ac.command}" which is not scheduled in the delivery recipe`。
6. **修正 `deriveDeliveryRecipe` 默认命令选择（`src/cli/workflows.ts`）**：
   - 增加可选第 5 参数 `options?: { skipSelfCheck?: boolean }`（`src/cli/lifecycle.ts` 的 `reverify` 传 `{ skipSelfCheck: true }`）；
   - 先调用 `validateTaskAcceptanceChecks(entry.task, qaTarget)`（若有 `entry`），彻底移除 `local` 分支静默过滤 `&& ids.includes(c)`；
   - 远端 `devTarget` 的 `selfCheckCommand` 按 `devTarget` 自身选择（而非跟随 `qaTarget.kind`）：若 `devTarget.kind === 'local'` 沿用 `pickSelf`；若 `devTarget.kind === 'gitlab-ci' || devTarget.kind === 'ssh'`：有 `known_commands` 时优先选 `known_commands` 中的 `'self-check'` / `'ci-verify'` / 首项，无 `known_commands` 时按 `devTarget.kind === 'gitlab-ci' ? 'ci-verify' : 'self-check'`；
   - 远端 `qaTarget` 的基础固定命令：若 `qaTarget.known_commands` 已声明，仅当默认基命令（`gitlab-ci` 为 `'ci-verify'`、`ssh` 为 `'fixed-e2e'`）在 `known_commands` 内且未被标可选时才自动加入；若加上必测 AC 命令后 `fixed` 仍为空，则从 `known_commands` 中取首个非可选命令作为基命令；若仍为空则抛出 `[AW_INVALID_CHECK_RECIPE] Remote delivery requires at least one non-optional check command`。

### 2.2 `gitlab next --run/--drain` 权威归属校验与配置快照统一
- **位置**：`src/config/loader.ts`、`src/cli/gitlab.ts`、`src/engine/lease.ts`。
- **实现逻辑**：
  1. 在 `src/config/loader.ts` 新增导出 `loadGitLabDispatchAuthority(options: ConfigOptions)`（注意：内部读 `dispatcher_host` 时**忽略 `overridePath` / `override` / `planKey` / `runId`**，仅合并 `global` + 仓内/仓外项目配置，与 `reverify` 的 `authority` 口径一致）：
     - 若合并后存在 `dispatcher_host` 且不是非空字符串（含显式 `null` 在非简写场景之外的非法类型），抛出 `Invalid agent-config: dispatcher_host must be a non-empty string`；
     - 返回 `dispatcherHost = typeof raw.dispatcher_host === 'string' && raw.dispatcher_host.trim() ? raw.dispatcher_host : hostname()`。
  2. 在 `src/cli/gitlab.ts` 的 `next` 分支：
     - 不带 `--run`：保持现行只读查询行为不变，不调用 `assertDispatcherHost`；
     - 带 `--run`（单次与 `--drain` 每轮循环体开头）：
       1. `await assertWorktreeCapability(repo)`（保持工作树错误优先级不变）；
       2. 从同一配置上下文加载 `{ gitlab }`、`actors` 与 `authorityHost = await loadGitLabDispatchAuthority({ projectRoot: repo, globalPath: values.global })`；若缺少 `gitlab` 仍抛既有 `GitLab configuration is required...`；
       3. `assertDispatcherHost(authorityHost)`——**早于 `new GitLabTaskBackend(...)` 与 `backend.nextBoardTask()`**，确保错误主机零 HTTP 请求、零审批缓存写入、零租约写入；
       4. 在选出任务并 `loadConfig({ ...opts, planKey: next.task.plan_key })` 后、进入 `beginDelivery` 前，再次以权威配置核验（防多轮间配置修改）；
       5. `--drain` 每轮使用当轮新构造的 `backend`（而非循环外陈旧实例）。
  3. `src/engine/lease.ts` (`assertDispatcherHost`)：报错改为 `formatDiagnostic('AW_WRONG_DISPATCHER_HOST', 'Automatic dispatch requires the configured dispatcher_host', 'update dispatcher_host in project/global config or run on the owning host')`。

### 2.3 修复 `approve` 吞配置错与多形态配置兼容
- **位置**：`src/config/loader.ts`、`src/cli/workflows.ts`、`src/engine/runner-design.ts`。
- **实现逻辑**：
  1. 在 `src/config/loader.ts` 新增导出只读辅助 `loadOptionalApproveConfig(options: ConfigOptions)`：
     - 调用 `readEffectiveConfig(options)`（任何 YAML/JSON 语法错误、保留键、仓外绑定冲突、不可读显式文件都会**立即抛出，绝不吞错**）；
     - 检查合并后的 `raw` 是否包含任何交付/检查/诊断配置键：`['default_profile', 'profiles', 'dev', 'qa', 'fix', 'checks', 'runtimes', 'agent_hosts', 'tool_profiles', 'execution_targets', 'environment_targets', 'min_free_disk_mb', 'stage_timeout_ms', 'check_timeout_ms', 'auto_fix']`（或未知顶层键——即除了 `['gitlab', 'allowed_trigger_users', 'dispatcher_host', 'keep_skills']` 之外存在任何键）；
     - 若上述键**均不存在**（纯裸仓、`{}`、或仅含 `gitlab` / `allowed_trigger_users` 的 GitLab-only 审批夹具如 `tests/gitlab-integration.test.ts:136`）：返回 `undefined`，允许纯设计/GitLab-only 审批继续，不强求完整交付角色；
     - 若存在任一上述键（或未知顶层键）：调用完整 `loadConfig(options)`，**不 catch 吞错**，任何配置错误立即暴露给用户！
  2. 在 `src/cli/workflows.ts` 的 `mode === 'design'` 且 `values.approve` 分支：
     - 对 `plan.tasks` 中每个 `task` 分别调用 `loadOptionalApproveConfig({ ...opts, planKey: task.plan_key })`（复用首任务已加载结果当 `task.plan_key === opts.planKey`），若返回有效 `taskConfig`，取 `qa = taskConfig.profiles.qa ?? taskConfig.profiles[taskConfig.default_profile]` 及 `target = taskConfig.execution_targets[qa.execution_target]`，调用 `validateTaskAcceptanceChecks(task, target, { strictOptionalPreflight: target.kind === 'local' })` 并在发布前（`runDesign` / `approveIssue` 之前）拦截全部非法命令；
     - 收集所有任务的非阻断 `warnings`（不含 `--brief`）；在 `runDesign` 返回对象中仅当 `warnings.length > 0` 时附加 `warnings`（不写 `stderr`；`approve --brief` 仍严格只输出 `{ routes: result.routes, published: result.published }`；`--issue --preview` 保持既有返回结构不变）。

### 2.4 Schema、校验器与 `config_hash` 边界
- **位置**：`contracts/agent-config.schema.json`、`src/executors/interface.ts`、`src/contracts/validator.ts`、`src/config/loader.ts`。
- **实现逻辑**：
  1. `contracts/agent-config.schema.json`：
     - 顶层 `properties` 新增 `"min_free_disk_mb": { "type": "integer", "minimum": 1, "maximum": 1048576 }`；
     - `gitlabCiTarget.properties` 与 `executionTarget` 的 `ssh` 分支 `properties` 均新增可选 `known_commands`（`type: array`, `minItems: 1`, `maxItems: 128`, `uniqueItems: true`, items 为非 `preflight` 的 `$ref: #/definitions/key`）。
  2. `src/executors/interface.ts`：`SshTarget` 与 `GitLabCiTarget` 新增 `known_commands?: readonly string[];`。
  3. `src/contracts/validator.ts` (`validateProfileReferences`)：
     - 对 `target.kind === 'gitlab-ci' || target.kind === 'ssh'` 且 `target.known_commands` 存在时：校验 `Object.keys(target.build_checks ?? {})`、以及 `gitlab-ci` 的 `parallel_checks ?? []` 与 `screenshot_checks ?? []` 全部包含在 `new Set(target.known_commands)` 中，否则抛 `Invalid agent-config: unknown ... command <cmd> for <name> (not in known_commands)`。
  4. `src/config/loader.ts`：
     - `AgentConfig` 新增 `min_free_disk_mb?: number`；
     - 计算 `config_hash` 时（原 443 行附近）显式剔除纯诊断字段 `min_free_disk_mb`（如 `const { min_free_disk_mb: _ignored, ...hashed } = config;`），确保调整磁盘门槛不会破坏任何既有运行记录的 `resume`、`approve --merge` 或 `cancel`；
     - 新增导出只读辅助 `loadMinFreeDiskMb(options: ConfigOptions): Promise<number | undefined>`（经 `readEffectiveConfig` 读取并校验其为 `1..1048576` 安全整数），供 `doctor --project` 在未配角色时也能读取显式磁盘阈值。

### 2.5 `doctor` 只读磁盘空间诊断
- **位置**：`src/cli/index.ts`。
- **实现逻辑**：
  1. 新增只读辅助 `inspectDiskSpace(projectDir: string)`：
     - 针对工作区：调用 `lstat(join(projectDir, '.agent-runtime'))`：
       - 若为普通目录 -> 查询 `statfs(join(projectDir, '.agent-runtime'), { bigint: true })`；
       - 仅当错误码为 `ENOENT` -> 回退查询 `statfs(projectDir, { bigint: true })`；
       - 若为符号链接、非目录或 `EACCES` 等其他错误 -> 不回退、直接返回 `{ ok: false, reason: '工作区 .agent-runtime 不可用或非目录' }`；
     - 针对临时目录：独立调用 `statfs(tmpdir(), { bigint: true })`；
     - 容量计算严格使用 BigInt：`Number((info.bavail * info.bsize) / 1048576n)`；
  2. `doctor` 输出与退出码规则：
     - 始终输出只读摘要行：`磁盘可用空间 · 工作区 <X MiB | 不可读取> · 临时目录 <Y MiB | 不可读取>`（路径脱敏）；
     - 解析阈值：`const minDiskMb = loadedConfig?.min_free_disk_mb ?? (projectDiagnosis ? await loadMinFreeDiskMb({ projectRoot: cwd, globalPath: values.global, overridePath: values.override }) : undefined);`
     - 若 `minDiskMb !== undefined`：
       - 若任一卷不可读取 -> 打印 `[AW_DISK_CHECK_UNAVAILABLE]`（含原因）并置 `rolesValid = false`；
       - 否则若任一卷可用空间 `< minDiskMb` -> 打印 `[AW_LOW_DISK_SPACE]`（含实测 MiB 与阈值 `min_free_disk_mb`）并置 `rolesValid = false`；
       - 等于阈值（`=== minDiskMb`）视为通过；
     - 未配置 `min_free_disk_mb` 时纯信息展示，不影响 `doctor` 退出码。

### 2.6 `gates.ts` 紧凑短错误码前缀
- **位置**：`src/engine/gates.ts`。
- 仅在每条原因前增加短前缀，**不追加逐路径尾部提示**，完整保留既有英文子串：
  - `Removed or replaced existing test file:` / `Cannot inspect committed test change:` / `Added skip/only:` / `Removed or changed an existing assertion:` / `Cannot inspect committed test file:` -> 前缀 `[AW_TEST_REDLINE] `
  - `Invalid test filename:` -> 前缀 `[AW_INVALID_TEST_FILENAME] `
  - `Touched forbidden path:` -> 前缀 `[AW_FORBIDDEN_PATH] `
  - `Write outside ${scope.kind} scope:` -> 前缀 `[AW_WRITE_SCOPE] `

---

## 三、写入与禁改范围（`write_paths` / `forbidden_paths`）

- **`write_paths`**：
  - `contracts/agent-config.schema.json`
  - `src/contracts/validator.ts`
  - `src/executors/interface.ts`
  - `src/config/loader.ts`
  - `src/engine/lease.ts`
  - `src/engine/gates.ts`
  - `src/engine/recipe-checks.ts`（新增）
  - `src/engine/runner-design.ts`
  - `src/cli/gitlab.ts`
  - `src/cli/workflows.ts`
  - `src/cli/lifecycle.ts`
  - `src/cli/index.ts`
  - `tests/dispatch-and-recipe-preflight.test.ts`（新增，遵循自描述命名规范）
- **`forbidden_paths`**：
  - `docs/`
  - `package.json`、`package-lock.json`
  - `.agents/`、`.claude/`、`templates/`
  - `src/engine/state-machine.ts`、`src/engine/runner-delivery.ts`
  - `src/integrations/worktree.ts`、`src/integrations/orca.ts`、`src/integrations/gitlab.ts`
  - `src/executors/gitlab-ci.ts`、`src/executors/ssh.ts`

---

## 四、验收条件（AC — 严格一命令一 AC）

| AC | 必测 | 检查命令 | 验收标准（Given / When / Then） |
| --- | :---: | --- | --- |
| **AC-1** | 是 | `build` | Given 修改后的 TypeScript 源码与 Schema，When 运行 `npm run build`，Then 零错误编译产出 `dist/`，且 `package.json` 运行依赖仍仅为 `ajv`、`ajv-formats`、`yaml`。 |
| **AC-2** | 是 | `preflight-test` | Given 新增测试套件 `tests/dispatch-and-recipe-preflight.test.ts`，When 运行单测，Then 完整覆盖并验证：① `gitlab next --run` 与 `--run --drain` 在错误权威 `dispatcher_host`（即使传 `--override` 试图覆盖 `dispatcher_host` 也无效）下于首次 GitLab HTTP 请求和本地写入前退出 1 并输出 `[AW_WRONG_DISPATCHER_HOST]`，且只读 `gitlab next` 保持正常，`--drain` 跨轮不复用陈旧后端；② `approve` 对纯未配置仓与 GitLab-only 配置保持成功、对含损坏交付配置的仓库不再吞错、对多任务各自 `plan_key` 覆盖配置与本地未知命令/远端 `known_commands` 越界均以 `[AW_UNKNOWN_CHECK_COMMAND]` 拦截、`approve --brief` 保持 `['published', 'routes']` 精确键且 `stderr` 为空、`runDesign` 顶层对未绑命令/证据的必测 AC 返回 `warnings`；③ `deriveDeliveryRecipe`（含可选 `preflight` 兼容、远端 `known_commands` 无默认 `ci-verify` 的基命令选择、`reverify` 跳过自测校验）与显式 `delivery.json` 配方（含纯配方检查早于 `--probe-qa`/owner 写入、缺失必测 AC 覆盖报错、历史运行 `cancel` 不被阻断）全部按规范工作；④ `validateProfileReferences` 校验 `gitlab-ci`/`ssh` 的 `build_checks`/`parallel_checks`/`screenshot_checks` 均在 `known_commands` 内；⑤ 通过 `--import` preload + `syncBuiltinESMExports()` 注入固定 `statfs` 结果验证 `doctor` 只读磁盘诊断（覆盖低于阈值 `[AW_LOW_DISK_SPACE]` 退出 1、等于阈值退出 0、`.agent-runtime` 软链/`EACCES` 输出 `[AW_DISK_CHECK_UNAVAILABLE]` 退出 1、无角色但设 `min_free_disk_mb` 仍生效、修改 `min_free_disk_mb` 不改变 `config_hash`、目录结构只读零变更）；⑥ 静态门禁与派单错误带紧凑 `[AW_...]` 短码、保留原英文核心子串，多路径长原因不被尾部提示挤掉。 |
| **AC-3** | 是 | `full-test` | Given 全部既有测试与新增测试，When 运行全量测试，Then 全部用例零失败（保留既有的 `real-cli-smoke.test.ts` 默认跳过项，无新增跳过、无改弱或删除既有测试）。 |

---

## 五、设计期独立只读审查记录（已完成）

- **审查方式**：1 轮跨模型操作系统级物理只读审查（`codex exec -s read-only`，模型 `gpt-6.2-sol`，强度 `high`，基线 `94789ce`；审后 `git status` 确认零意外改动）。
- **已吸收的审查发现（1 P0 + 6 P1 + 2 P2 全部闭环）**：
  - **P0-1**：`loadGitLabDispatchAuthority` 排除 `--override` 篡改 `dispatcher_host`（对齐 `reverify` 权威口径），并诚实收窄未配置 `dispatcher_host` 简写单机项目的跨机声明边界；
  - **P1-1**：`--drain` 每轮从同一配置快照重新构建后端与归属校验，避免跨轮配置漂移，并将错误主机校验置于 `nextBoardTask()` 之前做到零 HTTP 零写入；
  - **P1-2**：用 `loadOptionalApproveConfig` 替代粗粒度 catch，同时兼容裸仓与 `gitlab-integration.test.ts` 的 GitLab-only/`{}` 夹具，且绝不吞掉已存在交付配置的损坏报错；
  - **P1-3**：将非阻断 `warnings` 仅放在 `runDesign` 顶层结果，保持 `approve --brief` 精确键 `['published', 'routes']` 与 `stderr === ''` 零回归；
  - **P1-4**：将纯配方命令校验前移至 `beginDelivery` 的 `--probe-qa` 与 `withDeliveryLease` 之前；`deliveryRecipe` 仅在 `starting === true` 施加严格校验，确保 `cancel` 不被阻断；将 `src/cli/lifecycle.ts` 与 `src/engine/runner-design.ts` 补入 `write_paths`；
  - **P1-5**：修正远端 `known_commands` 默认基命令选择、按 `devTarget` 解析自测默认命令、显式配方校验必测 AC 覆盖、保留派生阶段对可选 `preflight` 的既有忽略兼容、按是否实际执行 `SelfChecking` 区分 `reverify` 与首次 `test_only`；
  - **P1-6**：将 `min_free_disk_mb` 排除出 `config_hash`（不阻断存量运行恢复/合并/取消），支持无角色仓的 `doctor --project` 读取，并将不可读取拆分为独立 `[AW_DISK_CHECK_UNAVAILABLE]`；
  - **P2-1/P2-2**：`statfs(path, { bigint: true })` 仅对 `ENOENT` 回退项目根、软链/权限错独立报告，测试采用 `--import` + `syncBuiltinESMExports()` 确定性注入；`gates.ts` 仅加紧凑短码前缀不追加逐路径长提示。

---

## 六、实施与验收记录

- **交接快照**　任务 FW-0425 · 运行 e4b44fc6-b49f-4798-8f69-bb916c5cefae · 本地 · MR 未绑定 · 候选 6f92b649f18020c545d781119c450aba67dbe3b8 · 独立 QA 通过 · 请求 67ff2429-defa-42c4-804c-6574d7096258 · 证据 result.json、result-seal.json · 首份回执 fixed-client-0f84060b892166aaff6128bec3a44e72.json
- 2026-12-24，本地开发分支 `codex/workflow-lightweight`，设计基线 `58026d4c9d310352ae2142b1998f2d228191cef1`。Codex `gpt-6.2-sol (high)` 隔离开发并经 1 轮自动返修，GLM-5.4 (`high`) 全新只读会话验收，`BUILD` / `REGRESSION` / `DISPATCH_AND_RECIPE_CLOSURE` / `DISK_AND_DIAGNOSTICS` 全部 `passed (ci_fixed)`，封存摘要校验通过。已通过 `approve --merge` 收尾 `Done` 并快进合入 `6f92b64`，重建成功。
- 实跑证据：`output/fw0425/validation-*/tests.stdout` 全量 38 份测试文件（含新增 `tests/dispatch-and-recipe-preflight.test.ts`），**318 通过 / 0 失败 / 0 取消 / 1 默认跳过**（`Codex and Claude File-Out on the synthetic receipt project # SKIP`），零既有测试文件修改，`package.json` 运行依赖保持 `ajv`、`ajv-formats`、`yaml` 三项。
- 本机只读实测：`node dist/cli/index.js doctor --project /Users/ljw/project/go-system-builder` 退出 0 并输出 `磁盘可用空间 · 工作区 13264 MiB · 临时目录 13264 MiB`。
- 遗留观察（不阻断，后续批次按需处理）：① `doctor --probe-qa` 低磁盘退出 1 时提示“角色配置无效，未发起请求”措辞可优化；② `fixed-e2e` 回执 `stdout` 截断导致 QA 无法从回执直接读取完整计数（已由本机完整 `tests.stdout` 核验）；③ 真实 GitLab/SSH/CI 与跨平台（Windows/WSL/远程 Linux）未执行。
