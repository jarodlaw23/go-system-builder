# 通用多 Agent 开发工作流框架：统一总设计方案与施工手册

> **日期**：2026-12-04（2026-12-05 合入远程 CI 执行与 GitLab 轻量调度增量）
> **状态**：主框架总方案（已整合 Remote CI 执行分离与 GitLab `/agent` 轻量调度；唯一权威口径）
> **当前分支基线**：`codex/workflow-lightweight` @ `2d80c56`（已含 v0.2 `project-design`、`cross-layer-verification.md` 及两份前置历史方案）
> **旧框架审计基线**：`upstream-v0.3.2-workflow` @ `0bea691fade6bd7dfccbb543dd26dfb14f57d854`
> **现网业务参考**：`sample-business`（GitLab 双机看板规范、`.gitlab/issue_templates/`、`.gitlab-ci.yml`、`ui-prototyping` v4.0.0、`web/prototypes/`、`scripts/loop-env.mjs`、`.mcp.example.json`）
> **综合依据**：整合 `agent-workflow-framework-blueprint.md`（V1.0 模式 C 蓝图）、`v1.1`（设计推导 / A-B-C / DDD / 独立测试）、`agent-workflow-remote-ci-execution-supplement.md`（本地 AI + 远程 Runner 计算分离）、`agent-workflow-gitlab-dispatch-handoff-supplement.md`（GitLab 评论交接与 `dispatch --once`）、六份设计方法论文档、三大开源参考（`open-gsd/gsd-core`、`EveryInc/compound-engineering-plugin`、`anthropics/cwc-workshops`）及前两份历史方案（[轻量多 Agent 建议](2026-12-03-multi-agent-lightweight-design-recommendations.md)、[模式 C 架构审计与重构方案](2026-12-03-mode-c-architecture-audit-and-refactor-plan.md)）。

---

## 一、核心原则与顶层校准

### 1.1 已确认的不可动摇原则
1. **Runtime / 模型无关**：建设一套独立于单一模型与单一客户端的通用开发工作流框架，绝不在 Codex、Antigravity、Claude Code、OpenCode 等客户端各自复制整套规范。
2. **模式 C 为主（确定性程序调度）**：由确定性程序控制合法状态跃迁、审批门禁、版本核对、预算熔断与恢复；大模型负责开放式设计、实现、审查与探索，但**严禁由模型自然语言自称“通过”或直接裁决全局状态**。
3. **两条主工作流 + 可独立调用的扩展入口**：保留**系统/模块设计工作流**与**功能交付工作流**；`design (brainstorm)`、`dev`、`test`、`fix`、`review`（及可选 `compound`）既可独立调用，也可串联执行。
4. **角色、宿主、模型三者彻底解耦**：默认可用 Antigravity/Gemini 做设计、Codex 做开发与修复、GLM（或异构模型）做独立测试，但全部声明式配置（全局 → 项目 → 任务三级覆盖），换模型不改工作流代码。
5. **零厂商强绑定**：Hermes、T3 Code、Orca、Conductor 等均为可选工具或扩展 Adapter，绝不作为核心强依赖。
6. **弃用旧版 Go Hook 与 S0–S12 重状态机**：全局保持 **0 个流程控制型 Agent Hook**，将硬安全边界交给 GitLab 保护分支、宿主沙箱、CI/CD 与 `protected-commands.json` 策略拦截。

### 1.2 从 `v1.1` 吸收的 6 项核心增强
1. **Design Router（任务深度分级 + A/B/C 多选路由 + 高风险强制升级）**：
   - 先区分 6 档任务深度：`System Design`、`Module Design`、`Feature Design`、`Quick Change`、`Architecture Change`、`Bug Fix`。
   - 混合复杂场景允许同时命中 **A（OOUX/ORCA 对象、关系、CTA 权限、三层校验）**、**B（Event Modeling、命令/事件/读模型、状态三分法、幂等与异常）**、**C（操作频率/输入负荷/风险三维聚类、页面范式、完整 UI 状态与并发冲突）**。
   - **高风险强制升级**：凡触及 `money`（金额）、`inventory`（库存）、`authorization`（权限）、`tenant`（租户隔离）、`concurrency`（并发写入）、`migration`（迁移）任一因素，即使改动文件很少也强制升级对应的设计与测试义务。
2. **按需架构 Profile（`simple` / `lightweight-ddd` / `advanced-domain`）+ 直接复用旧版 DDD Skill**：
   - 经代码实查，`0bea691:skills/domain-driven-design/SKILL.md`（44 行）质量极高，已明确“简单 CRUD 不强制战术 DDD，只为明确不变量与语言边界引入聚合/限界上下文”。直接清洗掉旧协议头后复用为按需短参考，不重复发明。
3. **Design-to-Test 规则穿透 + Test Router（风险驱动测试分层）**：
   - 设计产物直接成为测试预言（Oracle）：CTA 权限矩阵 → 授权正反例；对象/字段三层校验 → 输入边界；状态机 → 合法/非法跃迁；不变量 → 真实目标数据库（如 MySQL）并发事务集成测试；UI 状态 → 空态/错误/冲突；批准原型 → 视觉比对。
   - Test Router 按改动风险决定必测层级（纯文案 / 普通 CRUD / 金额并发权限 / 架构迁移 / Bug），不搞一律全 E2E 或固定测试比例。
4. **Fix 失败四分流（补齐“设计缺陷回流”关键闭环）**：
   - 将独立测试结果明确拆为 5 种终态/分流：
     - `passed` → 待人工审核 / MR 合并；
     - `failed:product_defect` → 进入 `fix`（上限 2 轮熔断）；
     - `failed:design_defect` → **规则缺失或冲突，严禁 Fix 盲猜，强制回流 `design` 重新确认基线**；
     - `blocked` → 环境/权限/额度/数据前置失败，**不触发自动改业务代码**；
     - `inconclusive` → 证据不足或必需 AC 缺失，绝不算通过。
5. **四层规范清晰边界（`Knowledge` / `Skill` / `Workflow` / `Runtime`）**：
   - `Knowledge`（六份 Drive 方法论原文、案例）归档按需查阅，永不常驻注入；`Skill / References` 承载可执行短方法；`Workflow` 承载确定性流转与硬门禁；`Runtime / Adapter` 负责执行与归一化。
6. **需求四态标记与设计完备性审计**：
   - 设计阶段强制区分 `confirmed`（已确认）、`assumed`（暂定假设）、`open`（待确认阻塞项）、`out_of_scope`（明确不做），防止发散脑补需求静默进入 V1；复杂设计按风险裁剪执行 16 项完备性审计（程序检字段/引用/版本 + AI 检语义冲突 + 人工拍板业务取舍）。

### 1.3 明确拍板的 3 条防回重红线
1. **技术栈终局拍板：编排层选 `Node.js (22/24 LTS) + TypeScript + SQLite`，不再修补旧 16.3 万行 Go Runtime**：
   - 代码审计铁证（`0bea691`）：68 个 `internal/` 包与 Claude Hook JSON 协议、`.claude/loop-state.json` 和 S0–S11 强耦合；`settings.json` 10 类 Hook（4 个 `*`）叠加 `hook_budget.go` 双进程 spawn 导致单次工具调用冷启动 4 次 OS 进程；`filelock/lock.go` 10ms 自旋与 8s 预算冲突；跨平台硬断裂（`check_runner.go:44` 硬编码 `sh -c`、`check_other.go` 非 Linux 直接报错、`launcher.ps1` 拒绝非 X64 Windows）；`internal/adapter` 并非多模型适配器。
   - 新编排层控制在 **≤5,000 行非测试 TS**（压减 97%+），与 Codex SDK、Playwright、GLM API、JSON Schema、后续 Vue UI 天然同构；**业务项目自身的 Go + MySQL 后端完全不动**。
2. **禁止小任务背负重产物**：
   - `Quick Change` 与普通 `Feature` 只用 1 张 GitLab Issue 或 1 份 `templates/implementation-plan.md`，绝不强制生成 `Design Package Manifest` 和全套 A/B/C 矩阵；仅 `System / Module Design` 或高风险功能才生成精简索引 Manifest。
3. **精简锚点编号体系**：
   - 统一只保留 3 个轻量锚点：**任务 ID**（`GitLab Issue 42` 或 `FIN-004`）、**验收 ID**（`AC-01`）、**高风险规则 ID**（按需 `RULE-01`），不再恢复旧版 `REQ → CASE → Story → PATH → SYNC → TASK` 多层重嵌套编号。

### 1.4 额外补齐的 4 项关键工程机制
1. **File-Out Contract（跨 CLI 结构化输出统一落盘契约）**：
   - 不赌所有厂商 CLI 都原生支持 `--output-schema`。编排器为每次阶段尝试分配唯一路径 `.agent-runtime/runs/<runId>/<stage>-<attempt>.output.json`，要求 Agent 写入该文件（同时支持 stdout 末尾 fenced JSON 兜底），由编排器统一用 `ajv` 做 Schema 校验 + 产物文件存在性校验。跨 Codex / Antigravity / Claude Code / OpenCode+GLM 100% 通用。
2. **Token 与上下文硬预算纪律**：
   - 常驻最小化：`AGENTS.md` 永远 ≤15 行（<500 tokens）；所有 Skill 禁用隐式调用；`Knowledge` 永不自动注入；
   - 按需路由加载：仅把 `Design Router` / `Test Router` 命中的 20–60 行 `.agents/references/*.md` 路径传给该阶段；
   - 证据传引用不传全文：跨阶段交接只传文件路径 + 摘要 + SHA + 截断后的错误关键片段（单阶段日志摘要上限 4KB，全量日志落盘 artifacts 按需查阅）。
3. **测试环境 4 步标准生命周期契约**：
   - 吸收 `sample-business` 的 `.env.loop.local` 与 `env:doctor` 经验，在业务项目 `config/project.yaml` 声明 4 个项目命令：`prepare`（启动/部署隔离环境）、`verify_identity`（健康探测 + 核对实际 Build ID / Commit SHA）、`reset_data`（重置测试数据/fixture）、`teardown`（停止与清理）。框架不硬编码任何 Go/MySQL/Vite 命令。
4. **复利知识回流闭环（`project-compound` + `docs/solutions/`）**：
   - 借鉴 `EveryInc/compound-engineering-plugin`：每次修完典型跨层 Bug 或发现系统性风险，沉淀 1 页 `docs/solutions/<topic>.md`（症状、根因、正确写法、防回归点），后续 `project-design` 查现状时优先检索，让所有模型共享项目经验。

---

## 二、最终方案架构设计

### 2.1 两层物理分离、四层逻辑清晰架构

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ Layer B：模式 C 确定性编排层（可选启动，Node.js + TS + SQLite，≤5,000 行）      │
│   CLI：doctor / validate / run / approve / submit / dispatch --once /      │
│        status / cancel / resume                                            │
│   Workflow Engine：唯一状态机 / Design&Test Router / 门禁 / 租约 / 预算 / 恢复│
│   双适配器并列：                                                            │
│     - AgentAdapter（推理）：Mock / Codex / Antigravity / OpenCode-GLM / Vision│
│     - ExecutionAdapter（重计算）：Local / SSH / GitLab CI / Remote Browser  │
│   Task & Infra Integrations：LocalTaskBackend / GitLab Adapter / Git / Env  │
└───────────────────────────────────┬────────────────────────────────────────┘
                                    │ 消费同一套规范、Schema 与策略表（零漂移）
┌───────────────────────────────────▼────────────────────────────────────────┐
│ Layer A：纯文本共享规范与契约层（零运行时依赖，现网项目立即可用）               │
│   AGENTS.md (≤15行底线) + 多宿主薄适配 (Codex / Antigravity / Claude / OC)   │
│   5+1 可扩展入口 Skills：design / dev / test / fix / review (+ compound)     │
│   按需短参考 (.agents/references/)：跨层验证 / 设计路由A-B-C / DDD / 状态机   │
│              数据库变更 / 安全审查 / 原型接缝 / GitLab看板 / 远程CI执行       │
│   6 份标准契约 (contracts/*.schema.json) + 危险命令表 (protected-commands)   │
│   模板 (implementation-plan.md + templates/gitlab/) + 知识库 (knowledge/)    │
└────────────────────────────────────────────────────────────────────────────┘
```

- **Layer A 独立可用**：即使不运行 Layer B 编排器，业务项目在 Phase 1 人工 + GitLab 看板模式下即可通过 Codex、Antigravity、Claude Code、OpenCode/GLM 直接使用同一套入口与规范。
- **Layer B 零重复消费**：编排器直接读取 Layer A 的 Skills、短参考、6 份 Schema 与 `protected-commands.json`，手工交付（`submit`）与自动调度完全兼容。

### 2.2 四项逻辑 Harness 与 5+1 可扩展入口

| 逻辑 Harness | 对外入口 | 推荐默认角色/模型示例（可配置切换） | 核心职责与完成门槛 |
| --- | --- | --- | --- |
| **Design Harness** | `project-design`（含 Brainstorm） | Antigravity / Gemini | 查现状 → 四态需求发散 → Design Router（深度 + A/B/C + DDD Profile）→ 按需原型与接缝 → Design-to-Test 规格 → 审计 → 人工审批绑定 Git revision → 拆分任务与依赖；默认不改业务代码 |
| **Coding Harness** | `project-dev` | Codex | 领单核对基线（不足则回 Design）→ 全栈闭环实现 → 程序执行真实 `self_check` → 采集 40 位 `commit_sha` 输出 Handoff |
| **Coding Harness** | `project-fix` | Codex | 固定原始失败版本与复现 → 根因定位 → 最小修复 + 补回归 → 复用 `self_check` → 新 commit & 新 Handoff 重新提测 |
| **Testing Harness** | `project-test` | GLM（OpenCode / CLI）或异构模型 | 独立新会话 → 核对 `HEAD == commit_sha` 与部署 Build ID → Test Router 按风险执行确定性测试 + 可选 GLM 视觉审查 → 输出结构化报告并四分流；默认不得修改业务代码或测试预言 |
| **Testing Harness** | `project-review` | 异构模型 | 只读审查代码、Diff、方案或设计完备性，按影响输出带文件行号与触发条件的证据清单 |
| **Compound 层** | `project-compound`（可选） | 任意模型 | 沉淀典型故障与架构经验到 `docs/solutions/<topic>.md`（每篇 ≤1 页） |

> 后续扩展新入口（如 `project-migrate`、`project-perf`、`project-release`），只需新增 1 个 `.agents/skills/project-<name>/` 目录及 1 行配置注册，不改引擎核心。

### 2.3 两条主工作流与独立调用路径

#### 主工作流一：系统/模块设计（`system-design`）
```mermaid
flowchart TD
    A[用户需求 / 现有系统] --> B[现状核对 + 识别深度/风险]
    B --> C[发散探索：confirmed/assumed/open/out_of_scope]
    C --> D[Design Router：A对象 / B流程事件 / C交互 + 架构Profile]
    D --> E[跨分线融合 + 接口/数据/原型接缝]
    E --> F[Design-to-Test：验收标准与测试规格]
    F --> G[按风险裁剪完备性审计]
    G --> H{人工审批：绑定 Git revision}
    H -->|要求修改| E
    H -->|通过| I[固定 Design Package / 计划基线]
    I --> J[幂等拆分任务 + depends_on DAG → Issue/Task Backend]
```

#### 主工作流二：功能交付（`feature-delivery`，独立 `test`/`fix` 复用同一阶段实现）
```mermaid
flowchart TD
    A[领取依赖已满足任务] --> B[核对批准设计基线与影响范围]
    B -->|设计缺失或冲突| D[局部 Design + 人工审批]
    D --> C[Develop 全栈实现]
    B -->|基线充分| C
    C --> S[程序执行真实 self_check]
    S -->|失败且自修预算未尽| C
    S -->|超限或阻塞| P[Paused：人工介入]
    S -->|通过| H[采集 40位 SHA + 生成 Handoff]
    H --> E[环境 4步准备 + 核对 Build ID/SHA]
    E -->|环境或版本不匹配| P
    E -->|就绪| T[独立新会话 Test：Test Router + 可选 GLM 视觉]
    T --> G{Acceptance Gate 客观校验}
    G -->|passed| R[人工审核 + MR 合并]
    G -->|failed: product_defect & 未超2轮| F[Fix 复现/修复/补回归]
    F --> S
    G -->|failed: design_defect| D
    G -->|blocked / inconclusive / 超限| P
    R -->|批准合并| DONE[Done / Staging 验收]
```

### 2.4 标准化契约、SQLite 状态模型与双适配器（Agent + Execution）
- **6 份核心 JSON Schema（`contracts/*.schema.json`）**：`task`、`agent-config`、`workflow`、`handoff`、`environment`、`result`。
  - **向前兼容扩展字段（不另建平行契约）**：
    - `handoff` 增加：`request_id`（关联 GitLab `note_id`）、`self_check.pipeline_id` / `job_ids[]`、`execution.{agent_host, target, environment}`、`qa_profile`；
    - `result` 增加：`pipeline_id` / `job_ids[]`、`tested_build`（对应实际构建身份如 `APP_VERSION`）；机器枚举统一小写 `passed / failed / blocked / inconclusive` + `failure_kind: product_defect | design_defect`（GitLab 评论展示层再渲染为大写 `PASS / FAIL / BLOCKED / INCONCLUSIVE`）。
- **程序 vs 模型填报硬边界**：
  - **程序采集与校验**：40 位 `commit_sha`、实际 `build_id`、命令退出码、Pipeline/Job ID、开始结束时间、日志摘要、产物存在性、`run_id / attempt_id / fencing_token`、持久化修复计数、必需 AC 覆盖度。
  - **模型补充**：设计方案与取舍、改动摘要、风险分析、缺陷根因、复现步骤、视觉观察与改进建议。
- **SQLite WAL 7 张运行态表（`.agent-runtime/runtime.db`）**：
  - `tasks`（任务映射、依赖、业务状态、版本）
  - `workflow_runs`（`run_id`、工作流版本、有效配置哈希、当前阶段、全局预算）
  - `stage_runs`（阶段、attempt、`execution_status`、会话 ID、远程 `pipeline_id / job_id`、退出码、耗时）
  - `approvals`（审批人、结论、绑定文档/原型/代码 revision）
  - `artifacts`（类型、路径、内容摘要、绑定 SHA 与环境身份）
  - `events`（状态跃迁日志、评论 `note_id` 幂等去重与外部同步状态）
  - `leases`（工作区互斥锁、持有者、心跳、过期时间、`fencing_token`）
- **统一 `AgentAdapter` 接口（`src/adapters/interface.ts`，只管 AI 推理）**：
  - `probe(config): Promise<CapabilityReport>`
  - `start(input: StageInput): Promise<RunHandle>`（强制 `spawn(bin, args)` 非 shell 拼接 + File-Out Contract 输出路径）
  - `events(runId): AsyncIterable<AgentEvent>`（脱敏 + 日志限流截断）
  - `result(runId): Promise<StageResult>`（执行态与业务验收严格分离）
  - `cancel(runId): Promise<void>`（跨平台进程树彻底终止：Unix `-pgid` + Windows 进程树清理）
  - `resume?(input): Promise<RunHandle>`（仅在 `probe` 确认支持且上下文兼容时启用）
- **独立 `ExecutionAdapter` 接口（`src/executors/interface.ts`，只管确定性计算与工具执行）**：
  - `probe(target): Promise<CapabilityReport>`
  - `start(input: ExecutionRequest): Promise<ExecutionHandle>`（仅允许执行白名单注册脚本或 CI Job ID，**严禁执行模型拼接的任意 shell**）
  - `status(handle): Promise<ExecutionStatus>`（支持本地断线重启后按 `pipeline_id / job_id` 远程对账）
  - `collect(handle): Promise<ExecutionEvidence>`（按精确 Job ID / SHA 拉取客观报告与产物，绝不用可变分支“最新成功报告”替代）
  - `cancel(handle): Promise<void>`
  - 实现形态：`MockExecutionAdapter`、`LocalExecutor`、`SSHExecutor`（过渡复用现有脚本）、`GitLabCIExecutor`、按需 `RemoteBrowserExecutor`（探索测试在有界浏览器会话内完成，避免每次点击触发新 Pipeline）。

### 2.4.1 AI 推理与远程重计算分离（三维解耦配置）
为适配“**本地可访问海外模型但算力有限，远程开发机/Runner 算力充足但无海外模型访问权限**”的真实内网约束，配置拆成 3 个正交维度（统一放在 `config/agents.example.yaml` 与 `config/project.example.yaml`）：
1. **Who（推理角色与宿主）**：`profiles`（`role → runtime + model + agent_host + skill + session_policy`）。默认方案 A（本地 AI 推理 + 远程确定性执行）为首选可降级基线；若远程存在获准国内模型（方案 B）或企业 AI Gateway（方案 C），仅改 Profile 即可切换。
2. **Where（重计算执行位置）**：`execution_targets`（`local`、`remote_dev` 经 `gitlab-ci`/`ssh` + `runner_tags` + `model_access: none`、`remote_browser` 按需启用）。
3. **Target（被测/部署目标环境）**：`environments`（`isolated_test`、`staging`、`production`，引用非明文凭据与 4 步环境生命周期命令）。

> **结合 `sample-business/.gitlab-ci.yml` 的现网落地校准**：
> - 现网已有注册好的 `sample-app-test` Runner、`APP_VERSION="test3-${CI_PIPELINE_IID}-${CI_COMMIT_SHORT_SHA}"` 构建身份和 fail-closed 的 `./server --crm-readiness-check` JSON 门禁，框架直接复用，不另造运维部署平台；
> - 特性分支（`feature/*` / `bugfix/*`）与现网 `feature/test3` 部署链天然隔离，可在特性分支安全新增远程构建/自测/QA Job；
> - **Build Once, Deploy Many 真实前提**：`sample-business/.gitlab-ci.yml:63` 目前在构建期注入 `VITE_BASE_PATH="http://${HOST}"`，后端 Go 镜像可直接 Build Once，前端镜像须先统一走相对路径 `/api`（由 nginx 透传）后才能无改跨环境晋级。

### 2.5 业务项目 DOCS 与产物 6 目录规范

铁律：**先回答谁生成、谁消费、何时失效；无消费者的文件/JSON 一律不建。**

| 产物类型 | 规范目录/位置 | 生产者 | 是否入 Git |
| --- | --- | --- | --- |
| 1. 长期架构与领域边界 | `docs/architecture/`（含 ADR、Context Map） | `design` / `dev` | 入 Git |
| 2. UI 规范与可运行原型 | 说明与索引放 `docs/design/`；可运行 HTML/Vue 原型留源码侧 `web/prototypes/<module>/`（标明模拟与真实接口映射） | `design` | 入 Git |
| 3. 当前任务与计划基线 | 简单任务直接写 **GitLab Issue**；复杂跨模块任务放 `docs/plans/YYYY-MM-DD-<topic>.md`（Issue 顶部 `plan_ref` 链接，不双份维护） | `design` 创建，`dev/fix/test` 更新 | 入 Git / Issue |
| 4. 验证报告与结构化证据 | 结论回写 **GitLab Issue 评论**；长报告放 `docs/reports/`；脚本结果 JSON 归档放 `docs/reports/evidence/<id>/`（强绑 `commit_sha`） | `dev` / `test` / `review` | 结论入 Issue/Git；截图/日志/临时产出放忽略目录或 CI artifacts |
| 5. 复利踩坑知识库 | `docs/solutions/<topic>.md`（每篇 ≤1 页） | `fix` / `review` / `compound` | 入 Git |
| 6. 协作规范、知识与模板 | `docs/rules/`、`docs/knowledge/`（不自动加载）、`.gitlab/issue_templates/`、`templates/` | 维护人 | 入 Git |

### 2.6 GitLab 看板、评论协议与轻量 Dispatcher 协同
- **三处权威不打架**：
  - GitLab Issue 顶部 YAML 交接头 = **业务任务当前摘要**；
  - 每次 `/agent <entry>` 评论 = **一次不可变的逻辑请求（按 `note_id` 幂等）**；
  - SQLite `runtime.db` = **唯一运行态与远程 Job 对账真相**（保存远程 `pipeline_id / job_id`，本地断线重启先对账再恢复，不重复触发）。
- **轻量 Dispatcher = `agent-workflow dispatch --once`**：
  - 不是第二个引擎，而是 `src/cli/index.ts` 的一个子命令，复用同一 `Workflow Engine`、`TaskBackend` 与 SQLite 运行库；
  - 无论是本机/VM 的 OS 定时器（macOS `launchd` / Windows Task Scheduler / Linux `systemd timer`）、GitLab CI Schedule 还是未来 Webhook，**全部调用同一个 `dispatch --once`**；无有效新请求直接退出，零模型调用。
- **评论触发协议与单账号防自激红线**：
  - 优先采用自定义指令格式 **`/agent <entry> [profile=<name>]`**（兼容已注册机器人账号时的 `@workflow-bot <entry>`），只允许选择白名单注册的入口和 Profile；
  - 针对双机共用同一 GitLab 账号的现实约束，Dispatcher 回写评论必须携带机器标记（如 `<!-- workflow-dispatcher:reply request_id=... -->`）并按 SQLite `note_id` 严格去重，同时忽略代码块与引用块内的示例文本，彻底防止自激循环；
  - **首条自动化高 ROI 切片**：保留 Antigravity 交互式 Design 与 Codex App 人工开发体验，优先自动打通 **`Develop 提交与自测 → /agent test → Dispatcher 调独立 QA（GLM/异构）→ 回写报告`**。
- **从 `sample-business` 泛化的 4 处看板改造**：
  1. 业务环境名参数化：`feature/test3` / `deploy_105` / `stage:verify-staging` 抽象为项目可配置的 `staging_branch` / `deploy_staging` / `stage:verify-staging`；
  2. 多模型/多宿主字段：交接头记录 `host + runtime + model`，异构防自测规则支持 `test_host != last_dev_host || test_model != last_dev_model`；
  3. 看板列接入可选 `stage:design`，`req_ref` 泛化为 `plan_ref`；
  4. 保留 40 位 `candidate_sha` 强核对、`retry_count / max_retries: 2`、`claimed:<host>`、`lease_until`、`Refs #<id>` 禁止自动关单，确保 Phase 1（人工接力）到 V0.4（`GitLabTaskBackend` 自动调度）零格式迁移成本。

---

## 三、旧框架与现网资产保留/改写/淘汰权威清单

| 资产来源 | 具体模块/文件 | 处置 | 详细说明与落点 |
| --- | --- | --- | --- |
| **现行 `codex/workflow-lightweight` (`2d80c56`)** | `AGENTS.md`, `CLAUDE.md`, `.agents/skills/project-{design,dev,fix,test,review}`, `.agents/references/cross-layer-verification.md`, `templates/implementation-plan.md`, `.claude/skills/` | **保留为 Layer A 底座** | 已通过 v0.1/v0.2 双宿主验收，直接在其上做增量增强 |
| **旧 `0bea691`：13 项核心方法 Skill** | `requirement-funnel`, `specification-planning`, `user-flow-design`, `integration-verification`, `bug-resolution`, `impact-analysis`, `acceptance-and-handoff`, `testing-strategy` 等 | **已完成主体提取，补齐残缺细节** | 补入四态标记、Design-to-Test 与跨层反例；旧全文留 `0bea691` 归档 |
| **旧 `0bea691`：5 项高价值领域/高风险 Skill** | `domain-driven-design`（44行，极佳）、`state-machine-design`、`database-change`、`security-review`、`performance-review`（+`reliability-review`） | **洗净提取为按需短参考** | 删去旧 `agent-protocol.md` 权威头，V0.0 首批提取 `domain-modeling.md`、`state-machine-and-events.md`、`database-change.md`、`security-review.md` 到 `.agents/references/`，按 Router 风险命中加载 |
| **旧 `0bea691`：受保护危险命令表** | `docs/control/protected-commands.json` | **直接保留** | 拷入 `config/protected-commands.json`，供新引擎 `src/engine/policy.ts` 拦截强推/发布/删库命令 |
| **旧 `0bea691`：跨平台进程树清理** | `internal/processtree/process_unix.go` & `process_windows.go` | **保留思想、TS 复写** | 写入 `src/adapters/process-tree.ts`，确保超时与 `cancel` 不留失控孙进程 |
| **`sample-business`：原型与本地环境资产** | `.claude/skills/ui-prototyping/` (v4.0.0)、`web/prototypes/`、`scripts/loop-env.mjs`、`.mcp.example.json`、`tools/crm-cdp-verify` | **留在业务项目，框架配置引用** | 不复制第二套原型系统；框架仅维护 `ui-prototype-seam.md`，通过 `config/project.yaml` 指向业务项目路径与命令 |
| **`sample-business`：GitLab 双机看板规范** | `docs/rules/two-device-gitlab-workflow.md` + `.gitlab/issue_templates/` + `.gitlab/merge_request_templates/` | **泛化抽离进框架** | 落点：`templates/gitlab/`、`.agents/references/gitlab-board-handoff.md`、V0.4 `src/integrations/gitlab/` |
| **六份 Drive 设计方法论文档** | `00 总纲`、`01A ORCA`、`01B Event Modeling`、`01C Fiori`、`02A 融合审计`、`02B 图表` | **分层吸收** | 原文精简版放 `docs/knowledge/design-methodology/`（不自动加载）；核心决策浓缩为 ~60 行 `.agents/references/design-router-and-tracks.md` 按需读取 |
| **旧 `0bea691`：68 包 Go Runtime 与 10 类 Hook** | `cmd/loop-harness`, `internal/*`（16.3万行非测试 Go）, `settings.json`, `docs/control/loop-definition.json` | **彻底淘汰（留旧分支归档）** | 由 ≤5,000 行 TS 模式 C 编排器 + GitLab 保护分支 + 宿主沙箱 + CI 取代 |
| **旧 `0bea691`：8 个硬编码 Agent + 6 个引擎 Skill + 17 个通用技术栈 Skill** | `agents/*.md`、`loop-orchestration` 等 6 个、`gin`/`gorm`/`vue-router`/`eslint` 等 17 个 | **全部淘汰/移出通用框架** | 角色归 `config/agents.yaml`；通用语法现代模型已内化，项目独有坑沉淀至 `docs/solutions/` |

---

## 四、目标仓库完整目录结构（增量演进，不推翻现有分支）

```text
go-system-builder/
├── AGENTS.md                                    # [已有] ≤15 行通用底线
├── CLAUDE.md                                    # [已有] @AGENTS.md
├── README.md                                    # [更新] Layer A 纯规范用法 + Layer B CLI 用法
├── .gitignore                                   # [更新] 忽略 .agent-runtime/、dist/、node_modules/
├── .agents/                                     # [Layer A：共享方法唯一权威]
│   ├── skills/
│   │   ├── project-design/SKILL.md (+ openai.yaml)    # [V0.0 增强] 深度分级 + 四态 + Router + Design-to-Test
│   │   ├── project-dev/SKILL.md (+ openai.yaml)       # [已有]
│   │   ├── project-fix/SKILL.md (+ openai.yaml)       # [已有]
│   │   ├── project-test/SKILL.md (+ openai.yaml)      # [V0.0 微调] 增加四分流与 Test Router 指引
│   │   ├── project-review/SKILL.md (+ openai.yaml)    # [已有]
│   │   └── project-compound/SKILL.md (+ openai.yaml)  # [V0.0 可选新增] 复利经验沉淀
│   └── references/                              # [按需短参考，每份 25–60 行]
│       ├── cross-layer-verification.md          # [已有]
│       ├── design-router-and-tracks.md          # [V0.0 新增] 深度分级 + A/B/C 多选 + 16 项按风险审计
│       ├── domain-modeling.md                   # [V0.0 提取自 0bea691:domain-driven-design] + 3档 Profile
│       ├── state-machine-and-events.md          # [V0.0 提取自 0bea691:state-machine-design + 01B]
│       ├── database-change.md                   # [V0.0 提取自 0bea691:database-change]
│       ├── security-review.md                   # [V0.0 提取自 0bea691:security-review]
│       ├── ui-prototype-seam.md                 # [V0.0 新增] 原型模拟数据与真实接口映射约定
│       ├── gitlab-board-handoff.md              # [V0.0 泛化自 sample-business]
│       └── remote-ci-execution.md               # [V0.0 新增] 本地AI+远程Runner计算分离与证据拉取约定
├── .claude/skills/project-*/SKILL.md            # Claude Code 薄指针（禁止隐式调用）
├── templates/
│   ├── implementation-plan.md                   # [已有]
│   └── gitlab/                                  # [V0.0 新增] 泛化 dev-task / test-only-task / handoff-mr
├── config/
│   ├── agents.example.yaml                      # [V0.1 新增] Profiles（Role/Runtime/Model/AgentHost）路由模板
│   ├── defaults.yaml                            # [V0.1 新增] 预算、超时、重试上限
│   ├── project.example.yaml                     # [V0.1 新增] 业务项目命令、Execution Targets、4步环境契约、原型路径
│   └── protected-commands.json                  # [V0.0 提取自 0bea691] 受保护危险命令表
├── contracts/                                   # [V0.1 新增：6 份标准 JSON Schema]
│   ├── task.schema.json
│   ├── agent-config.schema.json
│   ├── workflow.schema.json
│   ├── handoff.schema.json                      # 含 request_id / pipeline_id / execution / qa_profile
│   ├── environment.schema.json
│   └── result.schema.json                       # 含 pipeline_id / job_ids / tested_build / failure_kind
├── src/                                         # [V0.1–V0.4 新增：Layer B 轻量 TS 编排层]
│   ├── types/
│   ├── contracts/validator.ts                   # ajv Schema 校验 + 文件存在性/语义门禁
│   ├── config/loader.ts                         # 全局/项目/任务三级合并 + 有效配置哈希
│   ├── adapters/                                # AgentAdapter（只管 AI 推理）
│   │   ├── interface.ts                         # 统一 AgentAdapter 接口
│   │   ├── process-tree.ts                      # 非 shell spawn + 进程树终止 + File-Out + 脱敏日志
│   │   ├── mock.ts                              # MockAdapter（故障注入主力）
│   │   ├── codex.ts                             # Codex CLI Adapter
│   │   ├── antigravity.ts                       # Antigravity CLI Adapter（按 V0.0 实测）
│   │   ├── opencode.ts                          # OpenCode / GLM CLI Adapter
│   │   └── glm-vision.ts                        # 可选 GLM 视觉审查适配器
│   ├── executors/                               # ExecutionAdapter（只管确定性计算与工具执行）
│   │   ├── interface.ts                         # 统一 ExecutionAdapter 接口
│   │   ├── mock.ts                              # MockExecutionAdapter（远程故障注入）
│   │   ├── local.ts                             # LocalExecutor（白名单脚本执行）
│   │   ├── ssh.ts                               # SSHExecutor（过渡复用现有标准脚本）
│   │   └── gitlab-ci.ts                         # [V0.4] GitLabCIExecutor（Pipeline/Job/Artifacts API）
│   ├── engine/
│   │   ├── store.ts                             # SQLite WAL 7 表 + 事务 + note_id 去重
│   │   ├── lease.ts                             # 互斥租约 + 心跳 + fencing_token
│   │   ├── router.ts                            # Design Router & Test Router 确定性风险升级
│   │   ├── state-machine.ts                     # 唯一合法状态跃迁 + 持久化预算计数
│   │   ├── runner-design.ts                     # 主工作流一：system-design
│   │   ├── runner-delivery.ts                   # 主工作流二：feature-delivery + 单入口
│   │   ├── dispatcher.ts                        # dispatch --once（解析/鉴权/去重/对账/调引擎）
│   │   ├── gates.ts                             # design_gate / self_check / handoff / acceptance_gate / fix_budget
│   │   └── policy.ts                            # protected-commands.json 拦截
│   ├── integrations/
│   │   ├── task-backend.ts                      # TaskBackend 统一接口 + LocalTaskBackend
│   │   ├── gitlab.ts                            # [V0.4] GitLabTaskBackend + /agent 评论解析与防自激回写
│   │   ├── environment.ts                       # 4 步环境生命周期 + Build ID 核对
│   │   └── git.ts                               # 40 位 SHA 采集、工作区干净度核对
│   └── cli/index.ts                             # doctor / validate / run / approve / submit / dispatch --once / status / cancel / resume
├── tests/                                       # [V0.1–V0.3 新增]
│   ├── contracts.test.ts
│   ├── router-and-state.test.ts
│   ├── fault-injection.test.ts                  # 零 Token 故障注入套件（<15s）
│   └── adapters-smoke.test.ts                   # 仅显式授权开启时跑真实 CLI
├── examples/demo-receipt-app/                   # [V0.1 新增] 隔离虚构收款演示项目（零公司数据）
└── docs/
    ├── capability-matrix.md                     # [V0.0 实测输出] 本机 CLI/平台能力实测表
    ├── knowledge/design-methodology/            # [按需归档，不自动注入]
    └── plans/                                   # 框架自身演进方案与验收记录
```

---

## 五、分阶段施工路线与硬验收标准（V0.0 → V0.6）

> **铁律**：先用 **Mock Adapter + 虚构项目** 将全部状态流转、风险路由与故障恢复跑成 100% 确定性自动化测试（零 Token 消耗），再接入真实原生 CLI 验证多模型交接；绝不边调状态机边烧真实模型 Token，也不在未经批准前连接公司真实仓库。

### V0.0：Layer A 收口与本机/内网实测探针（1–2 天）
- **交付**：
  1. 增强 `project-design` 与 `project-test`；补齐 `.agents/references/` 下 8 份短参考（含新增 `remote-ci-execution.md`）、可选 `project-compound`、`templates/gitlab/` 与 `config/protected-commands.json`。
  2. 现场实测前提并输出 `docs/capability-matrix.md`：① macOS/Windows Node 版本及 `node:sqlite` 可用性；② 首批 2 个首选原生 CLI 的 `--help`/非交互参数/认证状态；③ GLM 通道与数据合规边界；④ 进程树终止在 macOS/Windows 下的实际行为；⑤ 内网 GitLab REST API、可用 Runner 标签、Artifacts API 与依赖镜像源能力（供 V0.4）。
- **硬验收**：
  - [ ] 所有 Markdown 相对链接、双宿主禁用隐式调用、`git diff --check`、零旧 Hook 残留全绿；
  - [ ] Layer A 可直接同步到现有业务项目跑通人工多模型 Phase 1；
  - [ ] 实测确认至少 2 个本地可用原生 CLI 的非交互执行能力及 GitLab Runner 真实现状。

### V0.1：契约 Schema、双 Adapter 接口与 Mock/双 CLI 探通（3–4 天）
- **交付**：
  1. 极简 TS 骨架（仅引入 `ajv`、`yaml`、SQLite 驱动，预构建 JS 执行）。
  2. 6 份 JSON Schema + 运行时强校验器（一次性包含 `request_id / pipeline_id / job_ids / tested_build / execution_target / agent_host`）。
  3. `AgentAdapter` 接口 + File-Out Contract 输出收集器 + 跨平台进程树管理器；同步落地 `ExecutionAdapter` 接口 + `MockExecutionAdapter` + `LocalExecutor`。
  4. `MockAdapter` + 最小 CLI（`doctor / validate / run`）+ 2 个真实原生 CLI Adapter。
  5. 虚构隔离项目 `examples/demo-receipt-app/`（极简收款核销应用，含 1 个金额并发不变量、单测与 Playwright E2E，零公司数据）。
- **硬验收**：
  - [ ] 6 份 Schema 正反测试 100% 通过；
  - [ ] `doctor` 如实报告本机能力，不伪造不支持项；
  - [ ] 2 个不同原生 Runtime 通过同一接口在虚构项目返回合法结构化输出；改 `config/agents.yaml` 换模型不改任何代码。

### V0.2：两条主工作流 + 四分流闭环（优先打通 Develop → Test 切片）（4–5 天）
- **交付**：
  1. `LocalTaskBackend`（含 `depends_on` DAG 无环与前置完成校验）、`protected-commands.json` 拦截、4 步环境生命周期校验。
  2. `system-design` 主工作流（Design Router 深度/风险路由 + 人工 `approve` 绑定 Git revision + 幂等拆任务）。
  3. `feature-delivery` 主工作流 + 独立单入口 `develop / submit / test / fix` + `dispatch --once` 本地验证（支持人工/Codex 开发后 `submit` 正式提测 → `dispatch --once` 启动新会话独立 QA + Test Router + 可选 GLM 视觉审查 → `acceptance_gate` 五态四分流 → 有界 `fix` 循环）。
- **硬验收（虚构项目 5 个必过场景）**：
  - [ ] 简单文案改动不触发完整 DDD 与 A/B/C 全矩阵；
  - [ ] 高风险收款功能未审批禁止开工，审批文档变更后旧审批自动失效；
  - [ ] 完整走通“设计审批 → 人工或自动开发与真实自测 → 正式提测 → `dispatch --once` 独立测试 → 人工审核”；
  - [ ] 植入产品缺陷自动闭环 `test(failed:product_defect) → fix → 新 commit & self_check → 新 handoff → test(passed)`；
  - [ ] 构造规则缺失触发 `failed:design_defect` 回流 Design（不盲目改代码）；仅改 `config/agents.yaml` 切换模型重跑成功，全程零依赖 Hermes/T3/Orca。

### V0.3：SQLite 持久化、租约恢复与 10 项故障注入验收（4–5 天）
- **交付**：
  1. SQLite WAL 7 表持久化、唯一事务状态跃迁函数、跨重启持久化预算计数与 `note_id` 幂等表。
  2. 工作区互斥租约（`leases + fencing_token` + 心跳）、幂等键、`cancel / status / resume`、远程 Job 断线对账、日志截断与脱敏。
  3. 零 Token 故障注入自动化测试套件（<15 秒）。
- **硬验收（全部 10 项自动化断言通过）**：
  - [ ] 退出码 0 但缺必测 AC 或 JSON 非法 → 判 `inconclusive` 暂停，不放行；
  - [ ] 测试期间代码漂移、Pipeline SHA 或 Build ID 不匹配 → 拒绝旧报告；
  - [ ] 环境/权限/额度/依赖源阻塞 → 判 `blocked` 暂停，不触发 `fix`；
  - [ ] 连续 2 轮失败（中途模拟进程重启）→ 预算不重置，精准熔断 `paused`；
  - [ ] 并发重复启动同任务 / 定时器重叠 → 租约互斥，无双写；
  - [ ] 超时或 `cancel` → 孙进程全杀，迟到回写被 `fencing_token` 拒绝；
  - [ ] 报告写完、状态推进前注入崩溃 → `resume` 复用有效产物，不重复提交代码；
  - [ ] 远程 Job 已触发、本地 Dispatcher 断线重启 → 先按 `pipeline_id / job_id` 对账，不重复触发远程构建/测试；
  - [ ] 同一 `/agent test` 评论 `note_id` 重复轮询或 Webhook 重投 → 幂等去重不重复调用模型；
  - [ ] 单账号环境下 Dispatcher 回写评论及代码块中含 `/agent test` 示例文本 → 机器标记过滤，绝不自激循环。

### V0.4–V0.6：GitLab 远程实战、并行隔离与生态扩展（V0.3 通过后再批准启动）
- **V0.4 GitLab 实战接入**：落地 `GitLabTaskBackend` + `GitLabCIExecutor`（按精确 `pipeline_id / job_id` 读状态与拉 Artifacts）+ `/agent` 评论解析器 + `dispatch --once` 配合 OS timer（macOS `launchd` / Windows Task Scheduler / Linux `systemd`）；先隔离测试仓库跑通“本地 AI + 远程 Runner 重计算”，再授权接入业务项目。
- **V0.5 多任务并行隔离**：Git Worktree + 远程端口/数据库哈希槽位（吸收 `sample-business/scripts/loop-env.mjs`）+ GitLab `resource_group` 互斥 + 受控远程浏览器探索会话；**首版绝不自建分布式 Worker Pool**。
- **V0.6 可视化与生态扩展**：轻量 Vue 管理界面、`Build Once, Deploy Many` 制品晋级（复用业务已有 CI/readiness，前端须先去构建期 host 绑定）、按实测接入更多 Runtime（OpenCode / Claude / Hermes / T3 / Orca）。

---

## 六、进入 V0.0 前待确认项

1. **V0.1 首批接入的两个原生 CLI**：优先打通哪两个？（如 `Codex CLI` + `Antigravity CLI` / `Claude Code CLI` / `OpenCode (GLM)`）
2. **分支策略**：直接在 `codex/workflow-lightweight` 推进 V0.0–V0.3，还是在 V0.0 之后为 Layer B 单独切出迭代分支（如 `codex/mode-c-orchestrator`）？

---

## 七、修订记录

- **2026-12-04**：整合 V1.0 模式 C 蓝图、V1.1（Design/Test Router、A/B/C、DDD 复用、Fix 四分流）与旧框架 `0bea691` 代码级审计，形成统一总方案初稿。
- **2026-12-05**：合入《GitLab CI 驱动的本地 Agent、远程计算与多环境测试交付方案》与《GitLab 驱动的多 Agent 交付与轻量调度方案》：新增 AI 推理与远程重计算三维解耦、`ExecutionAdapter`、`agent-workflow dispatch --once`、`/agent` 评论协议与单账号防自激、3 项远程/调度故障注入验收，并结合 `sample-business/.gitlab-ci.yml` 校准现网 Runner 与前端 Build Once 前提。
