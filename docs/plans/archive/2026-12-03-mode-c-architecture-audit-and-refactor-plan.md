# 通用多 Agent 开发工作流框架：架构审计报告与渐进式重构方案（V0.0–V0.3）

> **审计基线**：
> - 旧框架：`go-system-builder` @ `upstream-v0.3.2-workflow`（`0bea691fade6bd7dfccbb543dd26dfb14f57d854`）
> - 现行轻量分支：`go-system-builder` @ `codex/workflow-lightweight`（`29369cd`，已完成 v0.2：`94bce3d` 新增 `project-design` 与 `.agents/references/cross-layer-verification.md`，`29369cd` 记录双宿主验收）
> - 业务侧成熟实践参考：`sample-business`（本地工作副本，含 `docs/rules/two-device-gitlab-workflow.md`、`.gitlab/issue_templates/`、`.claude/skills/ui-prototyping/`、`.mcp.example.json`）
> - **目标基线**：`agent-workflow-framework-blueprint.md`（v1.0，2026-12-03，模式 C 确定性调度 + 两条主工作流 + 统一 Agent Adapter + 标准化交接协议 + 模型可配置化）
> - **方案状态**：待确认执行；确认后再按 V0.0–V0.3 分阶段实施。

---

## 0. 核心策略建议：如何避免“重写成第二个重框架”

**把“规范/契约共享层（Layer A）”与“模式 C 确定性调度引擎（Layer B）”严格分层，二者消费同一套 `skills/`、`references/`、`contracts/` 和安全策略表。**

- **Layer A（纯文本与契约层，零运行时依赖）**：直接以现有 `codex/workflow-lightweight`（`29369cd`）和 `sample-business` GitLab 看板规范为起点扩展。即使**不启动任何守护进程或编排器**，Codex、Claude Code、Antigravity、OpenCode/GLM 也能通过同一套 Skills、计划模板和 GitLab 交接头立刻工作。
- **Layer B（模式 C 确定性编排层，轻量 TypeScript CLI + SQLite）**：在 Layer A 之上新增极薄的 `engine/`、`adapters/`、`integrations/`、`cli/`（目标核心非测试代码控制在 **3,000–5,000 行 TS**，对比旧版 Go 引擎的 **163,660 行**），只做确定性的事：**状态机推进、租约与互斥锁、JSON Schema 校验、真实命令自检、统一 Adapter 调用各原生 CLI、预算与熔断、崩溃恢复**。
- **零厂商强绑定**：不依赖 Hermes、T3 Code、Orca 或任何单一模型厂商；上述工具未来仅作为可选 UI 前端或额外 `AgentAdapter` 接入。

---

## 1. 当前旧框架真实架构与主要问题（代码级审计）

### 1.1 现状全景（跨分支与业务侧真实资产）

| 资产来源 | 规模与真实构成 | 当前真实运行机制 |
| --- | --- | --- |
| **旧框架 `0bea691`** | 跟踪 2,250 个文件；Go 模块 `go 1.26`（`cmd/loop-harness` + **`internal/` 下 68 个包**，共 1,789 个 Go 文件 / 374,411 行，其中 `cmd/`+`internal/` 非测试代码 604 文件 / 163,660 行）；47 个 Skill；8 个硬编码 Agent；10 类 Claude Hook（`settings.json`）；`docs/control/` 5 份控制文件；`tools/` 12 项脚本 | **事件驱动倒挂状态机**：Claude Code 每次工具调用/启停触发 `settings.json` Hook → 启动 `loop-harness` 二进制 → 读写 `.claude/loop-state.json` + journal → 执行 S0–S11 阶段门禁与问卷接收 → 通过 `additionalContext` 向 Claude 注入下一步指令（`DRIVE()`）。 |
| **轻量分支 `29369cd`** | 已完成 v0.1 + v0.2：短 `AGENTS.md`、`CLAUDE.md`、5 个 `.agents/skills/project-{design,dev,fix,test,review}` + `openai.yaml`、5 个 `.claude/skills/` 薄包装、`.agents/references/cross-layer-verification.md`、`templates/implementation-plan.md`、`.gitignore`、`README.md`、`docs/plans/lightweight-framework-plan.md` | **纯规范共享层（零 Hook、零 Runtime）**：已在 Linux 通过 Codex + Claude Code 双宿主 v0.1/v0.2 验收，但尚缺原型接缝参考、通用 GitLab 模板、JSON Schema 契约和模式 C 确定性自动调度。 |
| **业务项目 `sample-business`** | 仍挂载旧 Hook 运行时，但团队已自发演进出 3 套高价值真实资产：① `docs/rules/two-device-gitlab-workflow.md` + `.gitlab/issue_templates/`（GitLab 看板 + 顶部 YAML 交接头 + 40 位 SHA 核对 + 异构交叉测试 + 2 轮返修熔断）；② `.claude/skills/ui-prototyping/`（v4.0.0）+ `web/prototypes/`（成熟 HTML 原型系统）；③ `scripts/loop-env.mjs` + `.mcp.example.json`（多 clone 端口隔离 + `chrome-devtools` / `crm-cdp-verify` / `mysql` MCP）。 | GitLab 看板已在 Phase 1 人工模式跑通；本地多 clone 环境隔离与 Playwright / CDP 验证成熟；但尚未抽离为框架通用能力。 |

### 1.2 旧框架 `0bea691` 六大核心问题（均有代码位置证据）

#### 问题 1：Hook 承担状态机与双进程派发，导致频繁卡死与严重性能损耗
- **10 类 Hook 全量拦截**：`0bea691:settings.json` 为 `PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`ConfigChange` 全部配置 `"matcher": "*"`，并额外挂载 `SessionStart`、`SubagentStart`、`SubagentStop`、`TeammateIdle`、`Stop`、`PreCompact`。
- **单次工具调用触发 4 次 OS 进程创建**：`0bea691:internal/cli/hook_budget.go:79-85` 的 `RunWithHookBudget` 启动外层超时守护进程后，再次 `exec` 自身运行 `__hook-worker`。这意味着模型每执行一次普通文件读写或命令，都会先后触发 `PreToolUse`（2 个进程）+ `PostToolUse`（2 个进程）= **4 次进程冷启动**（Windows 上开销尤为显著）。
- **文件锁自旋争用 + 短预算超时**：`0bea691:internal/filelock/lock.go:19-40` 使用 10ms 轮询自旋抢占 `Flock`/`LockFileEx`；而 `hook_budget.go:20-24` 仅给普通 Hook 8 秒预算（S4 28 秒）。子代理并发或快速连续工具调用时，多个 Hook 进程争抢同一状态锁极易超时阻断；且 Windows 侧 `internal/filelock/lock_windows.go:30` 仅识别 `syscall.Errno(33)` 为锁竞争，其他共享冲突错误直接失败。
- **Hook 越权推进状态机**：`0bea691:internal/adapter/dispatch.go:46-57` 中 `Actor: "hook"` 直接调用 `transition.Apply(GTR-004)` 写全局状态；`settings.json` 中的 `Stop` 与 `PostToolUse` 同时参与阶段推进与收件，形成多头状态写入与续跑死循环风险。

#### 问题 2：跨平台兼容性在代码层面存在多处硬断裂
- **Windows 非 X64 直接报错**：`0bea691:tools/loop-harness-launcher.ps1:4` 硬编码 `if ($platformArch -ne 'X64') { throw ... }`。
- **命令执行强依赖 POSIX `sh`**：`0bea691:internal/integration/check_runner.go:44` 硬编码 `exec.CommandContext(ctx, "sh", "-c", command)`，在原生 Windows 无 `sh` 环境直接不可用；`settings.json` 亦硬编码 POSIX 引号与 `$CLAUDE_PROJECT_DIR`。
- **非 Linux 直接禁用隔离检查**：`0bea691:internal/workspace/check_other.go:1-12`（`//go:build !linux`）直接返回错误 `"isolated Worker checks are unavailable on this platform"`，macOS 和 Windows 均无法使用隔离检查。

#### 问题 3：完全没有真正的多 Runtime / 多模型适配能力
- `0bea691:internal/adapter/dispatch.go` 名称叫 `adapter`，实际上只是内部状态机错误桥接器。
- 整个 68 包 Go 引擎深度绑定 **Claude Code 专属 Hook JSON 协议** 与 `.claude/loop-state.json`；8 个 Agent 定义在 frontmatter 硬编码 `model: sonnet` / `model: haiku` 并预载 `agent-dispatch`；完全无法调度 Codex CLI、Antigravity CLI、OpenCode 或 GLM。

#### 问题 4：Token 消耗与上下文膨胀结构性偏高
- 47 个 Skill + 8 个 Agent + 12 个强制阶段（S0–S11）+ `AGENTS-template.md`（551 行）+ 大量阶段问卷/回执/合同/TASK 文件。
- 每次 `SessionStart` / `PreToolUse` / `SubagentStart` 通过 `additionalContext` 反复注入控制面提示和缺失项清单，大量 Token 消耗在“向模型解释怎么配合旧状态机”而非解决业务问题。
- 17 个通用技术栈 Skill（Gin/GORM/Vue/Pinia/TS/ESLint 等）属于现代强模型已内化知识，在框架层维护与加载性价比极低。

#### 问题 5：前后端机械拆写域导致整合遗漏
- 旧 8 角色将 `frontend-builder`、`backend-builder`、`test-builder` 强行按技术层拆分并分配隔离写域，产生大量 FE/BE/SYNC 合同同步成本，但实际业务中“页面操作 → API 路由 → 鉴权 → 持久化 → 刷新重读”接缝仍频发遗漏（如参考项目 LPF 复审与首次选人未刷新案例）。

#### 问题 6：流程过度耦合，缺乏轻量单入口与灵活裁剪
- 即便是一个 10 行代码的小 Bug，旧流程也倾向进入 REQ/S7/S8/S9/S7 全链路；缺乏“明确小 Bug 直接 `fix`、明确小功能直接 `dev`、复杂系统先 `design`”的弹性入口。

---

## 2. 目标架构与现有模块的逐项映射（保留 / 适配 / 替换 / 淘汰）

| 维度 / 旧模块 | 真实位置（证据） | 处置 | 映射到目标架构的位置与做法 |
| --- | --- | --- | --- |
| **共享极简规则与入口正文** | `29369cd`: `AGENTS.md`, `CLAUDE.md`, `.agents/skills/project-{design,dev,fix,test,review}`, `.agents/references/cross-layer-verification.md` | **直接保留并扩展** | 作为新框架 Layer A 唯一规范来源；按需增补 `project-compound` 与两份短参考（原型接缝、GitLab 交接） |
| **13 项核心方法 Skill** | `0bea691:skills/`（`requirement-funnel`, `specification-planning`, `user-flow-design`, `integration-verification`, `bug-resolution`, `impact-analysis`, `acceptance-and-handoff` 等） | **已完成主要提取** | 精华已融入 5 个核心入口 + `cross-layer-verification.md`；旧原文留在 `0bea691` 归档 |
| **原型系统与模板** | `sample-business/.claude/skills/ui-prototyping/`（v4.0.0）+ `web/prototypes/`；`0bea691:skills/ui-prototyping` | **保留并引用** | **不复制重写**；框架用 Skill Registry / 配置指针引用业务项目已有 `ui-prototyping` 与原型目录；框架侧仅抽一份 30 行 `ui-prototype-seam.md`（强制标注模拟数据与真实接口映射） |
| **GitLab 看板与交接规范** | `sample-business/docs/rules/two-device-gitlab-workflow.md` + `.gitlab/issue_templates/` | **提取适配** | 泛化 `feature/test3` / `105` 等业务硬编码，转为框架 `templates/gitlab/` + `.agents/references/gitlab-board-handoff.md` + V0.4 `integrations/gitlab/` |
| **受保护危险命令清单** | `0bea691:docs/control/protected-commands.json` | **直接保留** | 抽离为新框架 `config/protected-commands.json`，供 Orchestrator 动作执行器与本地校验直接复用（不带 16 万行 Go 引擎） |
| **高风险领域知识（5 项）** | `0bea691:skills/`（`database-change`, `security-review`, `state-machine-design`, `performance-review`, `reliability-review`） | **按需适配** | 不常驻加载；V0.2+ 按实际任务需求逐项压缩为 20–40 行 `.agents/references/` 短参考，由阶段配置按风险挂载 |
| **多 clone 环境与浏览器/MCP 工具** | `sample-business/scripts/loop-env.mjs`, `.mcp.example.json`, `tools/crm-cdp-verify` | **留在项目接入层** | 通过 `config/project.yaml` 声明命令、环境与浏览器/MCP 入口，不写死在通用框架核心 |
| **跨平台进程树终止设计** | `0bea691:internal/processtree/`（Unix `Setpgid` + Windows Job Object） | **借鉴替换** | TS `adapters/` 的 `cancel()` 实现借鉴其进程树清理思路（Unix 进程组 `-pid` + Windows `taskkill /T /F` 或 Job Object），彻底防子进程逃逸 |
| **68 包 Go Runtime 与 CLI** | `0bea691:cmd/loop-harness`, `internal/*`（37.4 万行） | **替换** | 替换为轻量 TypeScript 确定性编排器（`src/engine/` + `src/adapters/` + `src/cli/` + SQLite），目标规模压减 **97%+**；旧版完整保留在 `upstream-v0.3.2-workflow` 分支可随时回退 |
| **10 类 Claude Hooks** | `0bea691:settings.json`, `internal/hook/*`, `internal/cli/hook_budget.go` | **淘汰** | 彻底移除流程型 Agent Hook；确定性状态推进归 `engine/`，安全硬红线归 GitLab 保护分支 + 宿主沙箱 + CI + `protected-commands.json` 校验 |
| **8 个硬编码 Agent 角色** | `0bea691:agents/*.md` | **淘汰** | 替换为 `config/agents.yaml` 声明式角色映射（`architect`、`prototype_designer`、`developer`、`tester`、`bug_fixer`、`reviewer`） |
| **6 个旧引擎耦合 Skill** | `loop-orchestration`, `agent-dispatch`, `team-planning`, `document-verification`, `clean-round-evaluation`, `runtime-recovery` | **淘汰** | 随旧状态机留在历史分支 |
| **17 个通用技术栈 Skill** | `gin`, `gorm`, `vue-router`, `pinia`, `vitest`, `eslint`, `prettier` 等 | **移出框架默认包** | 现代强模型已具备通用语法知识；只把项目独有坑沉淀到业务项目 `docs/solutions/` |
| **旧状态/场景 JSON 引擎** | `.claude/loop-state.json`, `cases.json`, `scenario-coverage.json`, 问卷/回执 JSON | **替换** | 替换为 SQLite `state/runtime.db`（本地运行态）+ 6 份标准 JSON Schema 契约（Task/Config/Workflow/Handoff/Environment/Result） |

---

## 3. 最小可行方案、关键 ADR 与技术选型取舍

### 3.1 关键架构决策记录（ADR）

| ADR | 决定 | 核心理由与放弃选项的代价 |
| --- | --- | --- |
| **ADR-01：双层解耦架构** | **Layer A（纯文本 Skills/Contracts/Templates）与 Layer B（模式 C TS 编排器）严格解耦**。Layer A 可零运行时独立使用；Layer B 消费完全相同的 Skills 与 Schema。 | 避免在编排器尚未稳定前阻塞真实业务开发；同时确保人工手跑（GitLab Phase 1）与自动编排（Mode C V0.2+）产出完全兼容，无两套规范漂移。 |
| **ADR-02：编排层技术选型（Node.js 22/24 LTS + TypeScript，替代旧 Go Runtime）** | **新编排器采用 Node.js (≥22/24 LTS) + TypeScript**（预构建 JS 执行，极少外部依赖：`ajv` 做 JSON Schema 校验、`node:sqlite` 或兼容驱动、`yaml`）。**不修改业务项目的 Go 后端。** | 放弃“在旧 16 万行 Go 引擎上修补”：旧 Go 68 个包与 S0–S11/Claude Hook 深度耦合，剥离成本高于新建 3,000 行干净 TS；且 TS 与 Codex SDK、Playwright、GLM/HTTP API、JSON Schema 及后续 Vue UI 天然同构，无需维护多平台交叉编译二进制与 PowerShell X64 启动器。 |
| **ADR-03：运行态持久化（SQLite 单文件，替代 JSON 文件锁自旋）** | 运行态（`workflow_runs`, `stage_runs`, `approvals`, `artifacts`, `events`, `leases`）存放在项目隔离运行目录的 **SQLite WAL 模式单文件**（`.agent-runtime/runtime.db`）。 | 彻底解决旧版 `filelock` 10ms 自旋争用和 Windows `LockFileEx` 偶发失败；SQLite 事务天然支持原子状态迁移、持久化修复计数（重启不重置）和租约互斥，单机零部署依赖。 |
| **ADR-04：工作流执行模型（先代码 Handler + YAML 配置，不做通用 DSL 解释器）** | V0.1–V0.3 用 **YAML 声明配置（角色、模型、Skill、预算、开关）+ 2 个固定 TypeScript Workflow Runner（`system-design` 与 `feature-delivery`，支持单入口直入 `test`/`fix`）**。 | 避免过早陷入通用图灵完备 DSL 解释器的调试泥潭；同时保持配置层 100% 声明式、模型与角色零硬编码。 |
| **ADR-05：Adapter 优先非交互 CLI，零第三方编排强依赖** | 首版 `AgentAdapter` 全部基于 `child_process.spawn(bin, args)` 参数数组调用原生 CLI（无 shell 拼接）；**零依赖 Hermes / T3 Code / Orca**。 | CLI 接口最稳定、直接复用用户现有合法登录态与沙箱，且换用/新增 Runtime 只需实现 1 个 ≤200 行的 Adapter 文件。Hermes/T3/Orca 留到 V0.6 作为可选 Adapter 或外挂前端评估。 |
| **ADR-06：证据与结论硬分离 + 零流程型 Hook** | 程序负责采集 `commit_sha`、构建身份、命令退出码、Schema 校验和必需 AC 覆盖度；模型不能自行宣布 `passed`。全局 0 个流程控制 Hook。 | 根除“模型幻觉通过”“退出码 0 但漏跑必测项”“Hook 递归卡死”三类顽疾。 |

### 3.2 实施前必须现场验证的 5 项前提（V0.0 阶段完成）

在写任何真实 Runtime Adapter 代码前，必须通过只读/低成本探针核实（不凭文档猜测）：
1. **本机 Node.js 版本与 SQLite 方案**：核实 macOS（Intel/Apple Silicon）和目标 Windows 开发机的 Node 版本（若 ≥22.5 优先验证内置 `node:sqlite` 零原生编译，避免 `better-sqlite3` 跨平台 native addon 痛点）。
2. **两个首选原生 CLI 的真实非交互接口**：在目标机器跑 `--help` 核实 `codex exec`、`agy -p`（或 `claude -p` / `opencode run`）的真实参数、工作目录切换、结构化输出选项、退出码与认证状态。
3. **GLM 接入通道与数据合规边界**：核实 GLM 使用方式（OpenCode / Codex CLI / 智谱 Vision API）、当前账号额度及公司是否允许向其发送虚构/脱敏截图。
4. **Windows 与 macOS 进程树取消行为**：验证 `spawn` 非 shell 启动 + Unix 进程组 `-pid` 杀树 + Windows `taskkill /PID <pid> /T /F` 在子进程派生 grandchild（如 Playwright / Vite / Go test）时能否干净回收。
5. **内网 GitLab 版本与 API 权限**（V0.4 前核实）：核实 `http://172.16.0.10:9999` 的 REST API 版本、Personal Access Token 权限、是否支持 Scoped Labels 以及 Webhook 可达性。

---

## 4. V0.0–V0.3 任务拆分、依赖关系与分阶段验收标准

> **开发纪律**：先在 V0.1 用 **Mock Adapter + 虚构项目** 把所有正常/异常/恢复状态机跑成 100% 确定性自动化测试，再在 V0.2 接真实原生 CLI，杜绝一边调状态机一边烧真实模型 Token。

```mermaid
flowchart LR
    V00["V0.0 审计定稿 & Layer A 收口"] --> V01["V0.1 契约 Schema + Mock Adapter + 最小 CLI + 2 个真实 CLI 探针"]
    V01 --> V02["V0.2 两条主工作流 + 审批/自测/E2E/视觉审查 + 有界修复闭环"]
    V02 --> V03["V0.3 SQLite 持久化 + 租约/锁/超时/取消/崩溃恢复 + 故障注入验收"]
    V03 -.-> V04["V0.4 后续：GitLab Adapter + CI 协同（批准后启动）"]
```

### V0.0：架构基线确认与 Layer A（共享规范层）收口（预计 1–2 天）
- **任务**：
  1. 确认本审计报告与 ADR-01～06；冻结 `0bea691` 为只读历史参考。
  2. 在 `codex/workflow-lightweight`（`29369cd` 已完成 `project-design` 和 `cross-layer-verification.md`）基础上补齐剩余 Layer A 共享资产：
     - 新增 `.agents/references/ui-prototype-seam.md`、`.agents/references/gitlab-board-handoff.md`；
     - 可选新增 `.agents/skills/project-compound/`（复利经验沉淀入口）；
     - 新增 `templates/gitlab/`（泛化版 `dev-task.md`、`test-only-task.md`、`handoff-mr.md`）；
     - 复制保留 `config/protected-commands.json`（提取自 `0bea691:docs/control/protected-commands.json`）；
     - 同步更新 `README.md` 与 `.gitignore`。
  3. 执行第 3.2 节的 5 项本地环境探针，输出实测 `docs/capability-matrix.md`（写清已验证与未验证平台）。
- **依赖**：用户批准本方案。
- **验收标准**：
  - [ ] 所有相对路径链接、`git diff --check`、双宿主禁用隐式调用元数据全部通过；
  - [ ] 0 个旧 Hook/Runtime 引用残留；
  - [ ] 实测探针记录输出了至少 2 个本地可用原生 CLI 的真实版本与非交互能力。

### V0.1：契约 Schema、统一 Adapter 接口与 Mock/真实 CLI 探通（预计 3–4 天）
- **任务**：
  1. 建立轻量 TypeScript 项目骨架（`package.json`, `tsconfig.json`, 零重型框架依赖）。
  2. 编写并测试 6 份 JSON Schema 契约（`contracts/*.schema.json`）及运行时校验器（`ajv`）：`task`、`agent-config`、`workflow`、`handoff`、`environment`、`result`。
  3. 定义统一 `AgentAdapter` 接口与 `AdapterRegistry`（支持全局 → 项目 → 任务三级配置覆盖 + 有效配置哈希计算）。
  4. 实现 `MockAdapter`（可编程模拟成功、失败、超时、崩溃、非法 JSON、延迟回传）。
  5. 实现最小 CLI（`doctor`、`validate`、`run`）与**前 2 个真实原生 CLI Adapter**（按 V0.0 实测结果选定）。
  6. 搭建隔离虚构演示项目 `examples/demo-todo-app/`（极简前后端 + 1 组 Playwright E2E + 1 组单测，纯本地假数据，与公司仓库零连接）。
- **依赖**：V0.0 完成。
- **验收标准**：
  - [ ] 6 份 Schema 的正向与反向非法输入单元测试 100% 通过；
  - [ ] `agent-workflow doctor` 准确探测可用 Runtime 能力，不伪造不支持项；
  - [ ] 2 个不同原生 Runtime 通过同一 `AgentAdapter` 接口在 `examples/demo-todo-app/` 上返回通过 Schema 校验的结构化输出；
  - [ ] 修改 `config/agents.yaml` 切换某阶段模型/Runtime，无需改动任何 Workflow 代码。

### V0.2：两条主工作流最小闭环（虚构项目端到端跑通）（预计 4–5 天）
- **任务**：
  1. 实现本地文件型 `LocalTaskBackend`（兼容未来 `GitLabTaskBackend` 同一接口，含 `depends_on` DAG 无环/前置完成校验）。
  2. 实现主工作流一 `system-design`（Brainstorm/现状分析 → 架构/数据/原型 → 人工审批关口 `approve` 绑定 Git revision → 幂等拆分任务）。
  3. 实现主工作流二 `feature-delivery` 与独立单入口（`develop`、`submit`、`test`、`fix`）：
     - `self_check` 由程序直接执行真实构建/测试命令（不靠模型口述）；
     - `handoff` 由程序采集完整 40 位 `commit_sha` + 需求 `spec_revision` + `self_check` 报告并做 Schema 校验；
     - `independent_test` 强制使用新会话读取批准规格与交接包，先核对运行构建身份再跑 Playwright/固定测试；
     - 实现 `GlmVisionAdapter`（或可配置的视觉审查步骤，可选开关，对比原型截图与实测截图，不覆盖硬断言）；
     - `acceptance_gate` 校验所有必需 AC 均已执行且无缺失，区分 `passed / failed / blocked / inconclusive`；
     - `fix` 循环受 `max_auto_fix_rounds: 2` 限制，修复后强制回到 `self_check → handoff → independent_test`。
  4. 实现 `protected-commands.json` 命令策略检查（阻止编排器或动作执行器执行受保护发布/强推命令）。
- **依赖**：V0.1 完成。
- **验收标准**：
  - [ ] **设计门禁**：未执行 `approve` 或设计文档 revision 变更后，拒绝进入 `develop`；
  - [ ] **完整闭环**：在 `examples/demo-todo-app/` 跑通“设计 → 审批 → 开发+自测 → 独立测试 → 人工审核”；
  - [ ] **缺陷返修闭环**：在虚构项目中植入 1 个可复现 Bug，自动走通 `test(failed) → fix → 新 commit & self_check → 新 handoff → test(passed) → review`；
  - [ ] **模型可替换**：仅修改 `config/agents.yaml` 更换测试或开发阶段 Runtime/模型重跑同一流程，验证零代码改动且零依赖 Hermes/T3/Orca。

### V0.3：可靠执行、持久化恢复与故障注入验收（预计 4–5 天）
- **任务**：
  1. 引入 SQLite 存储层（`state/runtime.db`，WAL 模式）与 7 张核心表：`tasks`、`workflow_runs`、`stage_runs`、`approvals`、`artifacts`、`events`、`leases`。
  2. 实现事务级状态机转换函数（所有 CLI/审批/回调唯一入口）与持久化预算计数（重启进程、新提交均不重置 `max_auto_fix_rounds`）。
  3. 实现工作区互斥租约（`leases` + `fencing_token` + 心跳）与幂等键防重复触发。
  4. 实现跨平台超时控制与真实进程树终止（Unix `-pgid` + Windows 进程树清理）+ 日志大小限制与密钥脱敏。
  5. 实现 `cancel`、`status`、`resume`：恢复前检查/清理旧进程，不重复执行已完成副作用（提交/建单/部署）。
  6. 编写完整的**框架故障注入测试套件**（对应蓝图第 15.3 节全部验收项）。
- **依赖**：V0.2 完成。
- **验收标准（全部由自动化测试证明，不靠人工口述）**：
  - [ ] 进程退出码为 0 但必需测试未执行 / 报告 JSON 不合法 → 拒绝 `passed`，判 `inconclusive` 并暂停；
  - [ ] 测试期间工作区代码漂移或运行构建与 `commit_sha` 不一致 → 拒绝使用旧报告；
  - [ ] 测试环境不可达 / 权限拒绝 / 额度不足 → 判 `blocked` 并暂停，**不触发** `fix` 改代码；
  - [ ] 连续失败达到 `max_auto_fix_rounds = 2`（含中途重启进程场景）→ 准确熔断进入 `paused`，不重置计数；
  - [ ] 同一任务并发/重复触发 → 第二次被互斥租约拒绝或排队，无双写；
  - [ ] 运行中执行 `cancel` 或触发阶段超时 → 目标子进程及其派生孙进程全部退出，迟到回写被 `generation/fencing_token` 拒绝；
  - [ ] 在“报告已写完、状态推进前”注入崩溃 → `resume` 后识别已有有效产物，不重复提交代码或重复执行已完成阶段。

> **V0.4–V0.6 后续衔接（V0.3 通过后再批准启动）**：
> - **V0.4 GitLab 接入**：实现 `GitLabTaskBackend`（完全兼容 `sample-business` 的标签与顶部 YAML 交接头，含幂等对账与防双重调度）；
> - **V0.5 多任务隔离**：Git Worktree + 端口/数据库配置注入（吸收 `sample-business/scripts/loop-env.mjs` 哈希槽位机制）+ 受限并发；
> - **V0.6 可视化与生态扩展**：可选轻量 Vue 管理面板、更多 Runtime Adapter（OpenCode / Claude / Hermes / T3 / Orca 按实测按需接入）。

---

## 5. 新增/修改文件清单、契约接口与测试计划

### 5.1 拟新建/调整目录与文件结构（在现有 `codex/workflow-lightweight` @ `29369cd` 上增量演进）

```text
go-system-builder/
├── AGENTS.md                                    # [已有 v0.2] 共享底线规则（≤10条）
├── CLAUDE.md                                    # [已有] @AGENTS.md
├── README.md                                    # [更新] 双层用法（纯规范模式 + Mode C CLI 模式）
├── .gitignore                                   # [更新] 忽略 .agent-runtime/、dist/、node_modules/
├── .agents/                                     # [Layer A：纯规范唯一权威]
│   ├── skills/
│   │   ├── project-design/SKILL.md (+ openai.yaml)         # [已有 v0.2]
│   │   ├── project-dev/SKILL.md (+ openai.yaml)            # [已有 v0.2]
│   │   ├── project-fix/SKILL.md (+ openai.yaml)            # [已有 v0.1]
│   │   ├── project-test/SKILL.md (+ openai.yaml)           # [已有 v0.2]
│   │   ├── project-review/SKILL.md (+ openai.yaml)         # [已有 v0.2]
│   │   └── project-compound/SKILL.md (+ openai.yaml)       # [V0.0 可选新增]
│   └── references/
│       ├── cross-layer-verification.md          # [已有 v0.2] 跨层验证短参考
│       ├── ui-prototype-seam.md                 # [V0.0 新增] 原型与真实系统接缝参考
│       └── gitlab-board-handoff.md              # [V0.0 新增] 通用 GitLab 交接参考
├── templates/
│   ├── implementation-plan.md                   # [已有 v0.2]
│   └── gitlab/                                  # [V0.0 新增] 泛化版 dev-task.md / test-only-task.md / handoff-mr.md
├── config/                                      # [V0.0/V0.1 新增：配置模板与安全策略]
│   ├── agents.example.yaml                      # 角色 → Runtime/Model 路由模板
│   ├── defaults.yaml                            # 默认预算、超时与重试上限
│   ├── project.example.yaml                     # 业务项目接入配置模板（命令/环境/原型路径）
│   └── protected-commands.json                  # [提取自 0bea691] 受保护危险命令表
├── contracts/                                   # [V0.1 新增：6 份标准 JSON Schema]
│   ├── task.schema.json
│   ├── agent-config.schema.json
│   ├── workflow.schema.json
│   ├── handoff.schema.json
│   ├── environment.schema.json
│   └── result.schema.json
├── src/                                         # [V0.1–V0.3 新增：Layer B 轻量 TS 编排层]
│   ├── types/                                   # 从 Schema 导出的强类型定义
│   ├── contracts/validator.ts                   # JSON Schema 校验 + 语义/文件存在性校验
│   ├── config/loader.ts                         # 全局/项目/任务三级配置合并与哈希
│   ├── adapters/
│   │   ├── interface.ts                         # 统一 AgentAdapter 接口
│   │   ├── process-tree.ts                      # 跨平台非 shell spawn + 进程树终止 + 脱敏日志
│   │   ├── mock.ts                              # MockAdapter（故障注入主力）
│   │   ├── codex.ts                             # Codex CLI Adapter
│   │   ├── antigravity.ts                       # Antigravity CLI Adapter（按 V0.0 实测）
│   │   └── glm-vision.ts                        # 可选 GLM 视觉审查步骤适配器
│   ├── engine/
│   │   ├── store.ts                             # SQLite 7 表 + 事务 + WAL
│   │   ├── lease.ts                             # 互斥租约 + 心跳 + fencing_token
│   │   ├── state-machine.ts                     # 唯一合法状态转换器 + 持久化预算计数
│   │   ├── runner-design.ts                     # 主工作流一：system-design
│   │   ├── runner-delivery.ts                   # 主工作流二：feature-delivery + 单入口
│   │   ├── gates.ts                             # design_gate / self_check / handoff / acceptance_gate / fix_budget
│   │   └── policy.ts                            # protected-commands.json 拦截校验
│   ├── integrations/
│   │   ├── task-backend.ts                      # TaskBackend 统一接口 + LocalTaskBackend
│   │   └── git.ts                               # SHA 采集、干净工作区核对、分支只读检查
│   └── cli/index.ts                             # doctor / run / approve / submit / status / cancel / resume
├── tests/                                       # [V0.1–V0.3 新增：框架自身单测、集成与故障注入测试]
│   ├── contracts.test.ts
│   ├── state-machine.test.ts
│   ├── fault-injection.test.ts                  # 超时/崩溃/恢复/双写/漂移/预算超限/非法输出
│   └── adapters-smoke.test.ts                   # 仅在显式授权环境变量开启时跑真实 CLI
└── examples/demo-todo-app/                      # [V0.1 新增：隔离虚构验证项目，零公司数据]
```

### 5.2 核心接口与契约约束要点
- **`AgentAdapter` 统一接口**（`src/adapters/interface.ts`）：
  - `probe(cfg): Promise<CapabilityReport>`（返回 `available`, `version`, `supportsNonInteractive`, `supportsStructuredOutput`, `supportsVision`, `supportsResume`, `reasons[]`）
  - `start(input: StageInput): Promise<RunHandle>`（`StageInput` 明确传入 `runId`, `attemptId`, `cwd`, `skillPaths[]`, `specRef`, `handoffRef`, `timeoutMs`, `allowedTools[]`）
  - `events(runId): AsyncIterable<AgentEvent>`（统一 `stdout/stderr/tool/heartbeat/session_id`，自动脱敏并截断单条日志）
  - `result(runId): Promise<StageResult>`（明确分离 `executionStatus: 'succeeded'|'failed'|'timed_out'|'cancelled'` 与结构化 `payload`，**严禁由 Adapter 判定业务 `passed`**）
  - `cancel(runId): Promise<void>`（终止整个进程树并等待退出确认）
  - `resume?(input): Promise<RunHandle>`（可选，仅在 `probe` 声明支持时启用）
- **三类核心 Schema 强绑定字段**：
  - `handoff.schema.json`：`task_id`, `run_id`, `handoff_id`, `spec.path`, `spec.revision`(40位SHA), `spec.approval_ref`, `source.commit_sha`(40位SHA，由程序在 commit 后采集), `self_check.required_checks_passed`, `self_check.report_ref`。
  - `result.schema.json`：`task_id`, `run_id`, `handoff_id`, `tested_commit`(必须等于 `handoff.source.commit_sha`), `tested_build`, `spec_revision`, `verdict`(`passed|failed|blocked|inconclusive`), `checks[]`(每条绑 `acceptance_id`, `status`, `evidence[]`), `not_executed[]`。
  - **门禁硬规则**：只要 `not_executed` 含任意必需 AC、`tested_commit != commit_sha`、或 `evidence[]` 所指文件不存在，`acceptance_gate` 一律强制改判 `inconclusive` 或 `blocked`，绝不允许 `passed`。

### 5.3 框架测试计划（分层，低 Token 成本）
1. **确定性单元测试（每次改动必跑，<5 秒，零模型调用）**：Schema 正反校验、配置三级覆盖、DAG 循环依赖检测、`protected-commands` 拦截、状态机合法/非法跃迁。
2. **Mock Adapter 故障注入集成测试（每次改动必跑，<15 秒，零模型调用）**：覆盖 V0.3 全部 7 类故障场景（退出 0 缺证据、代码漂移、环境阻塞不改代码、返修超限跨重启不重置、并发双写租约冲突、超时杀进程树、写完产物未推进状态崩溃后 `resume`）。
3. **真实 CLI 冒烟与端到端测试（仅在用户授权且显式设置 `RUN_REAL_CLI_TESTS=1` 时执行）**：在 `examples/demo-todo-app/` 跑通两个不同原生 Runtime + 替换模型配置重跑。

---

## 6. 虚构项目验证路径：先 Mock 证流转，再真 CLI 证多模型

验证固定在独立虚构项目 `examples/demo-todo-app/`（极简前后端待办/登记收款演示应用，纯本地假数据，**绝不触碰 `sample-business` 与公司内网**），按以下 7 步递增推进：

1. **Step 1（零 Token，Mock 全路径）**：用 `MockAdapter` 跑通 `system-design`（审批拒绝修改 → 审批通过 → 拆任务）与 `feature-delivery`（自测失败 1 次自修 → 通过 → 交接 → 独立测试失败 → Fix → 重测通过 → 人工审核完成）。
2. **Step 2（零 Token，Mock 故障注入）**：依次注入环境阻塞、非法 JSON、缺失必测 AC、工作区代码漂移、超时杀树、并发重复启动、进程崩溃恢复、连续 2 轮修复熔断，全部断言状态落入预期终态/暂停态。
3. **Step 3（探针检查）**：运行 `agent-workflow doctor`，确认本机至少 2 个真实 Runtime（如 Codex + Antigravity/Claude/OpenCode）探测通过并记录实际版本号。
4. **Step 4（真 CLI 阶段 1：设计 + 人工审批）**：用 Runtime A 执行 `run design`，在虚构项目生成需求、交互原型说明与 AC；验证未 `approve` 前 `run develop` 被程序硬拒绝；人工 `approve` 后自动绑定文档 Git SHA。
5. **Step 5（真 CLI 阶段 2：开发 + 真实自测 + 独立测试）**：用 Runtime B 执行 `run develop`，实现功能并由程序跑真实单测/构建；生成不可变 Handoff；新会话执行 `run test` 核对 `commit_sha` 与真实 E2E（可选按授权开启 GLM 视觉截图审查）。
6. **Step 6（真 CLI 缺陷回环）**：在虚构项目人为制造 1 条违反 AC 的缺陷（如重复提交产生 2 条记录），验证 `test(failed) → fix → 新 commit & self_check → 新 handoff → test(passed)` 全自动有界闭环。
7. **Step 7（模型可替换 + 零厂商依赖证明）**：仅修改 `config/agents.yaml` 中某个阶段的 `runtime/model`，不改任何 Workflow 代码重新执行一次验证；全程不安装、不启动 Hermes、T3 Code 或 Orca。

---

## 7. 待确认的 4 个关键拍板项（确认后即按 V0.0 起步）

在启动 V0.0 代码开发前，需确认以下 4 个决策：
1. **双层并进策略**：是否同意先在 V0.0 落盘 **Layer A（剩余纯文本增强 + 通用 GitLab 模板 + `protected-commands.json` + 本地探针）**，再按 **V0.1 → V0.2 → V0.3** 增量建设 **Layer B（轻量 TypeScript 模式 C 编排器）**？
2. **编排层技术栈**：是否同意 Layer B 采用 **Node.js (22/24 LTS) + TypeScript + SQLite**（优先验证 Node 内置 `node:sqlite` 以避免跨平台 C++ 原生编译），彻底淘汰旧 16 万行 Go Runtime 与 10 类 Hook？
3. **V0.1 首批接入的两个真实原生 CLI**：首批优先实测接入哪两个？（例如：`Codex CLI` + `Antigravity CLI` / `Claude Code CLI` / `OpenCode (GLM)`）
4. **分支安排**：是在当前 `codex/workflow-lightweight` 分支直接推进 V0.0–V0.3，还是新切一条迭代分支（如 `codex/mode-c-orchestrator`）？
