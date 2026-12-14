# fw-v0.4.13 · 一句话角色切换、提前探测与轻量用量交付

2026-12-14，FW-0413，基线 `4cbe6a4`（`fw-v0.4.12-rc.1`）。沿用单调度器、隔离工作树、静态红线、独立只读 QA、配置指纹和人工合并顺序，不新增第二套配置体系、模型预设、模型池或常驻服务。

## 范围与决定

- **confirmed**　优先解决模型切换易用性（P0）：用户只需用自然语言告诉 Bot 切换 `dev`/`qa`/`fix` 模型、强度、测试目标、查询分工或恢复默认，无需手动创建、保管或传参 `once.yaml`，无需手动跑 `doctor` 或记忆恢复参数。底层复用现有 `loadConfig`、`--override`、配置指纹与权限校验。
- **confirmed**　补齐异常前移与误报修复（P1）：修复 `[claude-code:unrecognized_model]` 等无害客户端告警被误判为 `model` 拒绝错误并在日志/诊断中污染正常或真实失败结果的问题；支持在昂贵远端 CI 派发前按显式授权执行一次合成只读 `--probe-qa` 预检，探测失败产生 0 次远端流水线派发，日常稳态路径 0 次额外探测。
- **confirmed**　补齐轻量 Effort/Token 遥测与 QA 交付摘要优化（P1）：在 `telemetry.json` 阶段记录中复用客户端已有用量补充 `requestedEffort`、`inputTokens`、`outputTokens`、`cachedInputTokens`、`usageSource` 与 `observedModel`（无法可靠归属时记 `null`，绝不估算或把未知算作 `0`）；精简并统一 MR 受管 QA 摘要，清晰呈现候选、验证范围、关键结论、可核验链接与未测边界，保留人工正文且候选变更不残留旧结论/旧图。
- **assumed**　托管临时覆盖仅保存在调度机项目私有的 `.agent-runtime/overrides/`（目录 `0700`、文件 `0600`）并在启动交付时快照到 `.agent-runtime/runs/<runId>/override.json`，严禁保存凭据或全量环境。不同客户端别名可能共用后端额度，仅可核实的客户端返回字段记入 `observedModel`。
- **open**　无阻断本轮框架实现的待决项；具体业务项目的远端验证分支、截图试点与实战样本评估在业务仓另行验证。
- **out_of_scope**　不硬编码任何业务项目名、IP、Runner、测试命令或供应商；不开启 `parallel_checks`、`deployment_job`、自动降级切模型、自动合并或新常驻守护进程；不修改既有已发布版本内容。

## 设计与架构改动

沿用 `CLI → Config/Override Store → Delivery Engine → Adapters/Executors → GitLab` 分层，不新增配置层或状态机状态：

1. **P0 托管角色覆盖与统一切换入口（`src/config/overrides.ts`、`src/cli/role.ts`、`src/cli/{index,workflows,lifecycle,gitlab}.ts`）**
   - 新增私有存储 `src/config/overrides.ts`：
     - 任务级临时覆盖：`.agent-runtime/overrides/tasks/<sha256(planKey)>.json`（`0700`/`0600`、`O_NOFOLLOW` 防链接穿越、临时文件原子替换），仅存最小角色差异（`dev`/`qa`/`fix` 的 `runtime`/`model`/`effort`/`where`，其中 `effort: null` 表示显式清除继承强度）及元数据（`planKey`、`updatedAt`），拒绝任何凭据字段。
     - 运行级快照：启动 `beginDelivery` 或 `reverify` 时，将生效的最小覆盖（无论是显式 `--override` 还是任务级托管覆盖）快照至 `.agent-runtime/runs/<runId>/override.json`（`0600`）。
     - 自动解析优先级：显式 `--override FILE` > 按 `--run ID` 读取 `runs/<runId>/override.json` > 按 `--plan-key KEY` 读取 `overrides/tasks/<hash(KEY)>.json` > 无覆盖（走项目默认）。支持 `doctor`、`approve`、`run delivery`、`dispatch`、`run test`、`resume`、`submit`、`cancel`、`approve --merge`、`reverify` 与 `gitlab next`。
     - 终态清理：运行经 `approve --merge` 进入 `Done` 或经 `cancel` 进入 `Cancelled` 后，自动清理该 `planKey` 对应的任务级待启动覆盖（保留 `runs/<runId>/override.json` 供审计与幂等确认），确保下一张新任务自动恢复项目默认，且同项目多单、跨项目目录完全隔离。
   - 新增统一子命令 `agent-workflow role`：
     - `role show [--project DIR] [--plan-key KEY | --run ID] [--global FILE] [--override FILE] [--json]`：展示 `dev`/`qa`/`fix` 当前客户端、模型、请求强度、来源、执行目标、隔离环境、是否存在临时覆盖，以及可用于替换的已配置独立候选（附依据与未验证提示，严禁输出凭据）。
     - `role set --project DIR --plan-key KEY --role dev|qa|fix [--runtime R] [--model M] [--effort E|default] [--where TARGET] [--also-fix] [--global FILE] [--json]`：写入前经 `loadConfig` + `optionError` + QA 只读与禁用 `persist_session` 校验，不兼容 `effort` 或未知目标直接报错并列出允许档位（禁止静默降档）；`--effort default` 写入 `effort: null`（与省略区分）；修改 `dev` 且未传 `--also-fix` 时，若 `fix` 原先继承 `dev` 且无独立覆盖，则显式锁定 `fix` 为原有效配置，保证“仅改开发、其他不变”。
     - `role clear --project DIR --plan-key KEY [--role dev|qa|fix] [--json]`：清除指定任务（或单角色）的待启动覆盖，不影响已启动运行的恢复。
     - `role default --project DIR --role dev|qa|fix [--runtime R] [--model M] [--effort E|default] [--where TARGET] [--apply] [--json]`：默认仅预览变更；传 `--apply` 时用 `YAML.parseDocument` AST 仅修改 `.workflow/project.yaml` 中该角色原有字段（保留注释、格式及 `profiles`/简写风格），全量 `loadConfig` 校验通过后原子落盘。
   - 新增受管复验切换入口 `agent-workflow reverify --project DIR --run RUN_ID [--probe-qa] [--global FILE] [--override FILE]`：
     - 严禁热改原运行 `RUN_ID` 的 `configHash` 或绕过租约；
     - 核查原运行非活跃且处于可安全复验态（`Testing`/`ReadyForTest` 暂停、`AwaitingMerge` 或已有完整候选交接且无未提交 WIP 工作树改动；若 `Developing`/`FixingProduct`/`FixingTest` 含保留工作树改动则显式拒绝并提示先保存/提交或原配置续跑，不丢工作）；
     - 校验 `candidateSha`、`specRevision`、`developer` 交接与（GitLab 模式）当前 MR 最新头提交一致（候选漂移直接拒绝）；
     - 使用新任务覆盖（或显式 `--override`）发起全新 `runId` 与全新 `requestId` 的 `verificationOnly` 交付（保留原 MR、候选 SHA、基线与 `developer` 身份，不重跑开发，绝不跨请求复用旧回执）。

2. **P1 提前 QA 探测与错误分类修复（`src/adapters/options.ts`、`src/adapters/native.ts`、`src/cli/{probe-qa,workflows,lifecycle}.ts`）**
   - `runtimeFailure` 与 `runNative` 忽略已知无害客户端告警（如 `[claude-code:unrecognized_model] ...`），不在 `transcript.jsonl` 错写拒绝提示，也不把成功结果或后续真实错误（配额耗尽、429、未登录、无头权限拒绝、空输出、非法 JSON）误判为 `model` 拒绝；真实模型/参数拒绝继续准确识别为 `model`。
   - `run delivery`、`reverify` 与 `dispatch --once` 支持显式 `--probe-qa`（默认关闭，稳态 0 次额外探测）：启用时在进入 `ReadyForTest` 派发任何远端 CI 之前先执行 `probeQa`，失败立即退出并保证 0 次远端 pipeline POST；不支持探测的自定义运行时返回明确未验证提示而不伪装通过。

3. **P1 轻量 Effort/Token 遥测与 QA 摘要优化（`src/adapters/{interface,native,process-tree}.ts`、`src/cli/workflows.ts`、`src/integrations/gitlab.ts`）**
   - `src/adapters/process-tree.ts` 的 `redactText` 仅对明确白名单的数值型用量键（`input_tokens`、`output_tokens`、`cached_input_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`、`total_tokens`、`inputTokens`、`outputTokens`、`cachedInputTokens`、`cacheReadTokens`、`totalTokens`）且值严格为非负整数或 `null` 时放行，其余所有字符串值、凭据键及未知 `*token*` 键维持原严格脱敏规则。
   - `AgentResult` 新增可选 `usage`：`{ inputTokens, outputTokens, cachedInputTokens, source, observedModel? }`。
     - Codex `--json`：从 `turn.completed` 事件提取 `usage.input_tokens`、`usage.output_tokens`、`usage.cached_input_tokens`（逐轮去重累加，来源 `codex:turn.completed`）；
     - Claude `stream-json`：仅从顶层 `type: "result"` 事件的 `usage` 提取 `input_tokens`、`output_tokens`、`cache_read_input_tokens`（严禁累加中间 `assistant` 事件避免双计，来源 `claude:result.usage`），仅在明确出现单一模型名时记录 `observedModel`；
     - 其余运行时或字段缺失时记 `null`（来源 `unavailable`），严禁估算或填 `0`。
   - `telemetry.json` 在各阶段条目补充 `requestedEffort`（字符串或 `null`）、`inputTokens`、`outputTokens`、`cachedInputTokens`、`usageSource`、`observedModel`，并写入聚合 `totals`（区分单轮阶段与累计汇总，仅汇总已知非空数值，全部未知时为 `null`），完全兼容历史 `telemetry.json`。
   - 优化 `publishDelivery` 写入 MR 的受管 QA 摘要：包含状态、当前候选、验证范围（区分自测 / 远端检查 / 独立 QA / 合后环境实测）、关键结论、Issue 链接、经校验的当前候选截图链接（候选变化或未导出时不挂旧图）与未测边界；同一评论原地更新并保留人工正文，不含任何业务项目硬编码。

4. **版本、Bot 技能与文档同步**
   - `package.json` 与 `package-lock.json` 更新至 `0.4.13-rc.1`。
   - 更新 `.agents/skills/project-orchestrator/SKILL.md`、`templates/orca/bot-soul.md`、`README.md`、`docs/advanced-reference.md`、`config/project.example.yaml`：明确自然语言角色切换映射、Bot 自动调用 `role show/set/clear/default`、`doctor --probe-qa` 与 `reverify` 的规程，严禁要求普通用户手建 `once.yaml`。

## 兼容与回退

- 保留既有 `--override FILE`、`.workflow/project.yaml` 简写与 `profiles` 格式、`config_hash` 不可变校验及旧版 `telemetry.json` 读取。旧运行无 `override.json` 时沿用原有加载逻辑。
- 回退方式：停止新交付并等待在途任务结束，切换回 `fw-v0.4.12-rc.1` 安装包与提交 `4cbe6a4`；`.agent-runtime/overrides/` 目录对旧版完全无害可安全移除，已修改的 `.workflow/project.yaml` 可用 Git 恢复。无数据库或远端协议破坏性变更。

## 验收条件（AC）

- **AC1（必选 · `fixed-e2e`）**：统一角色切换覆盖全部 7 类场景——仅改 `dev` 时保留原有效 `fix`；仅改 `fix.effort` 不改其他角色；`--effort default` 写 `effort: null` 清除继承强度且与省略可区分；切换 `qa` 保留只读工具与测试目标且拒绝不兼容 `effort`；`role show` 输出分工与兼容候选；`role default --apply` 保留 `.workflow/project.yaml` 注释与原风格；`role clear` 与任务终态清理后下张单恢复默认，且同项目多单、跨项目、Bot/进程重启后均不串用、可恢复，并验证实际适配器收到的参数与权限。
- **AC2（必选 · `fixed-e2e`）**：受管复验 `reverify` 不热改原运行指纹，校验候选/MR 漂移与未保存开发 WIP 保护，发起新请求并重新收证而不重跑开发，绝不跨请求复用回执；失败的 `--probe-qa` 产生 0 次远端 pipeline POST，成功仅派发一组预期作业，稳态不传 `--probe-qa` 时产生 0 次额外探测；不支持探测的自定义运行时明确标示未验证。
- **AC3（必选 · `fixed-e2e`）**：`[claude-code:unrecognized_model]` 告警伴随有效结果时返回成功且不在 transcript 误报模型拒绝，伴随真实错误（额度、429、鉴权、权限、空输出、非法 JSON）时正确归类原故障，不误报 `model`；真实模型/effort 拒绝仍正确归类 `model`。
- **AC4（必选 · `fixed-e2e`）**：`telemetry.json` 准确记录 `requestedEffort`、`inputTokens`、`outputTokens`、`cachedInputTokens`、`usageSource`、`observedModel` 与累计 `totals`（不估算、不双计、未知为 `null`、兼容旧记录）；MR 受管摘要展示候选、验证范围、关键结论、证据与未测边界，保留人工正文且候选变更后不挂旧结论或旧图。
- **AC5（必选 · `self-check` & `fixed-e2e`）**：版本升至 `0.4.13-rc.1`，更新总控 Skill、Bot 托管模板、README、进阶参考与配置示例且不含业务硬编码；`npm run build`、`npm test` 全部通过（含新增集成测试），无删测或削弱断言。

## 实施与验收记录

- **交付基线与过程**：基于公开基线 `4cbe6a4`（`fw-v0.4.12-rc.1`），设计基线锁定于 `e0dc97b`。由 `fw-v0.4.12-rc.1` 锁定调度器在隔离工作树执行全流程交付（开发与返修：`gpt-6.2-sol`，独立只读 QA：限制仅暴露 `Read/Glob/Grep` 的独立客户端模型），经两轮真实 `product_defect` 自动返修后，最终候选 `fce1161` 通过静态门禁、构建自检、全量测试与第 3 轮独立只读 QA（`AwaitingMerge` / `qa: "passed"`）。
- **干净环境回归**：`npm ci && npm run build && npm test -- --test-concurrency=3` 全部通过（213 项中 212 项通过、0 失败、1 项默认跳过的 opt-in 真实客户端冒烟）；`git diff --check` 通过。
- **边界与后续验证**：上述单元测试与集成测试均为离线与本地回环模拟验证；真实多业务任务的开发质量、Token 用量统计与远端 CI 交付体验将在业务项目试点中继续收集。
