# 通用多 Agent 自动化开发框架：完整架构蓝图、数据流与逐步骤实施方案（v3.0 最终签字版）

本文件是 V0.0–V0.4b 的历史施工基线，保留 v3.0 终审全文。后续变更和验证从[版本索引](../../README.md)进入。架构查阅见[框架蓝图](../../architecture/framework-blueprint.md)，定稿取舍见 [ADR-001](../../decisions/ADR-001-core-decisions.md)，实测见[能力矩阵](capability-matrix.md)。
[原始签字版](2026-12-06-final-execution-plan-v3.md)和[历史讨论稿](./)供追溯。每次仅实施得到授权的阶段。


> **版本**：Final Master Plan v3.0-final（2026-12-06，已吸收交叉审查全部有效补丁）
> **执行分支**：`codex/workflow-lightweight`（每完成一个里程碑打轻量回退标签：`fw-v0.0` ～ `fw-v0.4`）
> **旧版归档基线**：旧框架完整保留于 `upstream-v0.3.2-workflow`（`0bea691`），只读备查，绝不破坏历史。
> **已落地现状核实**：当前分支已落地 Codex 与 Claude Code 共用的 5 个基础 Skill 及人工跨会话交接（Linux/Mac 隔离样例已验）；本方案中的自动调度、内网 GitLab 联动、215 远程测试与 ZCode 适配均属于**待实施、待现场验证**范围。
> **前序整合来源**：完整融合 V1.0/V1.1 蓝图、远程 CI 与 GitLab 轻量调度方案、分布式六维参考、上游 PR 15 提纯的 **5 项轻量防坑机制**，以及跨模型独立审查指出的 **7 项状态机/交接/恢复/边界修补**。

---

## 一、顶层架构定位与核心设计定稿

### 1.1 三维立体架构映射（纵向 × 横向 × 底层）

1. **纵向生命周期（两层解耦）**：
   - **设计层（Design Layer）**：将模糊构想收敛为经人工批准、带 Git SHA 锁定的设计基线；**审批通过后再按稳定 `plan_key` 幂等发布可执行 GitLab Issues**（草稿单若提前登记则置 `stage:backlog` 不可领单）。默认只产设计与原型，不改正式业务代码。
   - **执行层（Execution Layer）**：消费已批准的可执行 Issue，在隔离 `git worktree` 中完成编码、静态守门、确定性自测、独立新会话 QA、有界修复与人工审核合并。遇到规格冲突绝不瞎猜，按固定 4 行评论模板退回设计层。
2. **横向能力域（四大逻辑 Harness + Compound 复利层）**：
   - **Design Harness**（入口：`project-design`）：现状核对、四态发散、Design Router（6 档深度 + A/B/C 多选 + DDD 三档 Profile）、原型接缝、Design-to-Test、`plan_key` 幂等拆单。
   - **Workflow Harness**（核心：`Workflow Engine` + `Dispatcher`）：模式 C 唯一状态推进者；管审批锁 SHA、单 Dispatcher 租约互斥、预写意图远程对账、删测红线（`exit 2`）、最小写边界、持久化预算熔断与 MR 合前 SHA 复核。
   - **Coding Harness**（入口：`project-dev` / `project-fix`）：全栈切片实现、可测试性标识补位、原地最小修复、确定性开发自测。
   - **Testing Harness**（入口：`project-test` / `project-review`）：独立新会话验收、自描述黑盒测试维护、Test Router 风险分层、L1～L4 四级渐进证据加载、同 SHA 白名单补测、五态完整分流（含 `test_defect`）、防合谋断言保护。
   - **Compound 复利层**（可选入口：`project-compound`）：将典型跨层坑提炼为 ≤1 页的 `docs/solutions/<topic>.md`，供后续所有模型检索复用。
3. **底层物理承载（双层分离，支持跨任意项目复用）**：
   - **Layer A（纯文本共享规范与契约层，按项目轻接入）**：通过 `agent-workflow init` 装入任意业务仓库，零运行时依赖，脱离后台引擎也可在 IDE 中直接工作。
   - **Layer B（模式 C 确定性编排层，开发机全局单次安装）**：Node.js ≥22 + TypeScript（≤5,000 行非测试代码，运行时仅依赖纯 JS 的 `ajv`、`ajv-formats`、`yaml`，零 C++ 编译依赖、零 Python 混编），全局暴露 `agent-workflow` CLI，绝不污染业务仓库源码树。

### 1.2 已锁定的 12 条核心架构铁律

| 编号 | 核心机制 | 定稿规则说明 |
| --- | --- | --- |
| **1** | **阶段模型 100% 零硬编码** | 任何阶段均不绑定特定模型；通过 `全局 → 项目(.workflow/agents.yaml) → 任务/评论(profile=xxx)` 三级覆盖自由指定。内置 `CodexAdapter`、`AntigravityAdapter`、`ZCodeAdapter`（GLM 官方 CLI，替代 OpenCode）、`ClaudeAdapter` 及 **`GenericCliAdapter`**（YAML 模板接入未来任意新 CLI）。交接与报告强制记录实际 `runtime / model / host`。 |
| **2** | **零依赖原子文件状态存储 + 单 Dispatcher 约束** | 抽象 6 方法 `StateStore` 接口；默认内置零数据库依赖的 **`FileStateStore`**（`.agent-runtime/runs/<runId>/state.json` 临时文件 `rename` 原子写入 + `events.jsonl` 追加日志 + 目录租约锁 `fencing_token`），`SqliteStateStore` 仅作可选扩展。**首版硬约束单项目仅允许配置指定的唯一 `dispatcher_host` 开启自动轮询**，非指定主机拒绝启动，避免双机本地锁互相不可见。 |
| **3** | **预写意图（Write-Ahead `client_request_id`）防远程失联** | 发起任何远程 SSH/CI Job 前，先原子落盘 `dispatching` 状态与唯一 `client_request_id` 并将其传入远端；若本地尚未记录 `job_id` 即崩溃，重启后用 `client_request_id` 查远端对账：**有结果复用 / 运行中继续等 / 查询不明直接 `Paused` 交人工，绝不盲目重发**。 |
| **4** | **AI 推理与重计算分离 + 同源脚本** | `AgentAdapter` 管推理，`ExecutionAdapter`（`Local / SSH / GitLabCI`）管重计算；**`SSHExecutor` 与 `GitLabCIExecutor` 共用业务仓库同一套 `scripts/ci/*.sh`**。首期实战（V0.4a）优先跑通 `215` 现有 SSH 固定测试（含 Playwright），CDP 留给后续探索场景。 |
| **5** | **单轨唯一触发 + 权限与脱敏边界** | 人工 `/agent test` 评论与 CLI `submit` 归入同一不可变 `TestRequest`（绑定项目、Issue、40 位 `candidate_sha`、设计 `spec_revision`、白名单 Profile）；**本地直跑前先标 `claimed`，轮询器见已领直接跳过，杜绝双启 QA**。领取前验触发者白名单；Runner 凭据与候选代码隔离；日志/截图送模型前脱敏；单账号回写强制带机器标记 + `note_id` 幂等防自激。 |
| **6** | **自动运行强制隔离 Worktree** | 主仓库目录永远留给开发者交互编码；自动任务与 `dispatch --once` 强制在 `.agent-runtime/worktrees/{task-id}/` 独立检出 `candidate_sha`，测完释放。 |
| **7** | **全路径必过静态门禁 + 按原因恢复 + 总预算封顶** | **`FixingProduct`、`FixingTest`、人工 `submit` 全部必须以新 SHA 重过 `StaticGating`**，任何路径不得绕过删测或写边界检查。`Paused` 必须记录 `paused_from_stage`，`resume` 只能回到暂停前对应合法阶段。运行中阶段均支持 `cancel`（杀本地进程树 + 尝试取消远端 Job + 释放租约）。预算封顶：`product_defect ≤ 2`、`test_defect ≤ 2`、**单次交付总自动修复 ≤ 3 轮**。 |
| **8** | **AC 级证据归属与同 SHA 白名单补测** | 独立 QA 不只是读开发 CI 报告：对照批准的 AC 清单核查漏测，可对同一 `candidate_sha` 发起白名单补测。每条必测 AC 必须记录 `executed`、`status`、`producer (dev_self_check / ci_fixed / qa_supplement)`、`evidence_ref`，无 `skipped/not_run` 且证据真实存在才允许 `passed`。 |
| **9** | **MR 合前 SHA 复核与发布边界** | `AwaitingMerge` 阶段人工合并前必须核对 `MR.head_sha === passed_qa_sha`；若开发又推了新 commit，旧 QA 结论自动标 `stale` 并退回 `StaticGating`。**V0.4 验收止于 QA 回写与人工核对合并**；105 Staging 集成构建与 200 同制品晋级归 V0.5+（并须在业务项目复核前端构建期 `VITE_BASE_PATH` 写死问题）。 |
| **10** | **防 AI 删测/跳测物理红线（`exit 2`）** | 确定性门禁扫描测试 `git diff`——纯新增测试自动放行；删除旧测试文件、新增 `.skip`/`.only`/`t.Skip` 或无依据改弱旧断言，立即触发 `exit 2` 转 `PausedRedline` 交人工裁决（除非附锚定设计变更的 `test_diff_justification`）。 |
| **11** | **五态完整分流（含 `test_defect`）+ 最小写边界** | 独立测试完整覆盖 `passed`、`product_defect`（修业务代码，不得越界修改无关目录）、`test_defect`（只准修 `tests/` 绝不碰业务代码）、`design_defect`（在 GitLab Issue 发固定 4 行轻量冲突评论并暂停回流设计，不建重型 DCR 目录）、`blocked`、`inconclusive`。明确可测试性白名单（允许 `data-testid`/稳定错误码，禁测试后门）与防合谋铁律。 |
| **12** | **自描述黑盒规范 + `plan_key` 幂等拆单 + `init/sync` 双模式** | 测试按 `tests/e2e/<模块>/<对象>-<能力>.spec.ts` 与 `tests/api/<模块>/<对象>_<能力>_test.*` 同名成对内聚，禁文件名带 `issue-xx`/`bug-xx`/日期；大功能按稳定 `plan_key` 幂等同步 Issue；`init` 首次接入按“同步区强写、业务区仅缺失时创建”执行，`sync` 升级仅更新同步区绝不覆盖业务配置。 |

> **明确不引入的四项重负担（防回重红线）**：① 不引入 ZCode `.dwf.ts` 专有动态工作流编译与锁死；② 不引入 Python + TS 双语言混合脚本；③ 不引入重型 W3C DTCG UI Token 编译器；④ 不单独维护 `ASSETS.md` 台账脚本；⑤ 不在首版引入分布式锁服务或中心队列数据库。

---

## 二、全景可视化蓝图（11 张完整修正与新增 Mermaid 图）

### 图 1：宏观总架构图（纵向双层 × 横向四大 Harness × 底层全局引擎与业务轻接入）

```mermaid
flowchart TD
    subgraph DESIGN_LAYER["纵向第一层：设计层（Design Layer — 默认只产设计与任务，不改业务代码）"]
        DH["Design Harness（project-design：现状核对 / 四态发散 / A-B-C路由 / 按需DDD / 原型接缝 / Design-to-Test）"]
        HUMAN_GATE1{"人工设计审批（锁定设计文档 Git SHA）"}
        PLAN_SYNC["plan_key 幂等拆单器（审批通过后发布可执行 GitLab Issue）"]
        DH --> HUMAN_GATE1
        HUMAN_GATE1 -->|"批准"| PLAN_SYNC
    end

    subgraph EXEC_LAYER["纵向第二层：执行层（Execution Layer — 隔离 Worktree 确定性交付）"]
        WH["Workflow Harness（模式C引擎：唯一状态机 / 单Dispatcher / 预写意图对账 / 删测exit 2红线 / 写边界 / MR合前SHA核对）"]
        CH["Coding Harness（project-dev & project-fix：全栈实现 / 可测试性白名单 / 原地最小修复 / 确定性自测）"]
        TH["Testing Harness（project-test & project-review：新会话独立QA / 同SHA白名单补测 / 自描述黑盒 / L1-L4加载 / 五态含test_defect）"]
        COMP["Compound 复利层（可选 project-compound：提炼 ≤1页经验入 docs/solutions/）"]

        WH --> CH
        WH --> TH
        WH --> COMP
    end

    PLAN_SYNC -->|"发布可执行 Issue"| WH
    TH -.->|"design_defect（4行评论模板回报）"| DH

    subgraph LAYER_B["底层承载 B：全局单次安装的 TS 引擎（go-system-builder -> agent-workflow CLI）"]
        AD_POOL["双适配器池：AgentAdapter（Codex/Antigravity/ZCode-GLM/Claude/GenericCLI）+ ExecutionAdapter（Local/SSH/GitLabCI）"]
        FSTORE["零依赖 FileStateStore（原子 state.json + events.jsonl + 预写意图 + 租约锁）"]
    end

    subgraph LAYER_A["底层承载 A：任意业务项目轻量化接入区（agent-workflow init/sync 接入，零引擎源码污染）"]
        PROJ_FILES[".agents/skills（5+1入口）+ .agents/references（9份短参考）+ .workflow/（模型与环境配置）+ docs/ + tests/"]
    end

    WH --> AD_POOL
    WH <--> FSTORE
    AD_POOL --> PROJ_FILES
```

---

### 图 2：六维可配置路由与四节点物理拓扑图（区分 SSH 直连、Runner 领 Job 与候选/发布制品分离）

```mermaid
flowchart LR
    subgraph CONFIG6["六维正交配置（.workflow/agents.yaml & project.yaml，零硬编码）"]
        C1["1. Model（任意模型 ID）"]
        C2["2. Runtime（codex / agy / zcode / claude / generic-cli）"]
        C3["3. Agent Host（local / remote-approved）"]
        C4["4. Tool Profile（阶段工具白名单）"]
        C5["5. Execution Target（local / ssh / gitlab-ci）"]
        C6["6. Environment（isolated_test / staging / production）"]
    end

    subgraph NODE_LOCAL["节点 1：本地开发机（唯一 dispatcher_host，具备获准模型访问）"]
        L_AI["设计 / 开发 / 独立QA 推理进程（记录实际 runtime/model/host）"]
        L_DISP["本地引擎（run / submit / dispatch --once）"]
        L_WT[".agent-runtime/worktrees/（自动任务隔离检出区）"]
    end

    subgraph NODE_GL["中心枢纽：内网 GitLab"]
        GL_ISSUE["Issue 看板 / MR / 评论请求 / 候选验证 Artifacts"]
        GL_REL["合并后集成构建流水线与不可变发布制品摘要（V0.5+）"]
    end

    subgraph NODE_215["节点 2：远程算力机 215（高算力，无海外模型网络）"]
        R_SSH["路径A（V0.4a首期）：SSHExecutor 调标准 scripts/ci/remote-verify.sh"]
        R_RUN["路径B（V0.4b可选）：GitLab Runner 主动领 Job 调同一脚本"]
        R_ENV["隔离 MySQL + Go/Vue构建 + Playwright固定测试 -> 产出候选验证报告"]
    end

    subgraph NODE_105["节点 3：Staging 测试机 105（V0.5+）"]
        STG_APP["部署合并后固定发布制品 + readiness 门禁 + UAT"]
    end

    subgraph NODE_200["节点 4：Production 生产机 200（V0.5+）"]
        PROD_APP["人工独立审批后晋级同一制品摘要 + 健康冒烟"]
    end

    CONFIG6 --> L_DISP
    L_DISP --> L_AI
    L_DISP --> L_WT
    L_AI <-->|"推送代码 / 读脱敏证据"| GL_ISSUE
    L_DISP <-->|"唯一控端轮询 & 回写"| GL_ISSUE
    L_DISP -->|"路径A：带 client_request_id 直连 SSH"| R_SSH
    GL_ISSUE <-->|"路径B：Runner 主动拉取 Job 与回传 Artifacts"| R_RUN
    R_SSH --> R_ENV
    R_RUN --> R_ENV
    R_ENV -->|"候选验证报告与截图回传"| GL_ISSUE
    GL_ISSUE -->|"人工核对 HEAD 后 Merge MR"| GL_REL
    GL_REL -->|"构建发布制品（复核前端配置）"| STG_APP
    STG_APP -->|"绑定同一制品摘要晋级"| PROD_APP
```

---

### 图 3：端到端核心数据流与契约流转图（Data Flow Diagram）

```mermaid
flowchart TD
    REQ["1. 用户原始需求 / 构想"] -->|"project-design + approve"| DOC_SPEC["2. 批准的设计基线文档 docs/plans/*.md（锁定 spec_revision SHA）"]
    DOC_SPEC -->|"审批通过后按 plan_key 幂等同步"| ISSUE["3. 可执行 GitLab Issue（顶部 YAML 交接头 + AC 清单）"]

    ISSUE -->|"分配隔离目录"| WT["4. 隔离工作区 .agent-runtime/worktrees/{task-id}/"]
    DOC_SPEC --> PB["5. PromptBuilder 标准上下文信封（入口Skill + 命中短参考 + 设计路径 + File-Out路径）"]
    ISSUE --> PB
    WT --> PB

    PB -->|"AgentAdapter 调用开发 Profile"| CODE_DIFF["6. 业务代码与自描述黑盒测试提交（产生 40位 commit_sha）"]
    CODE_DIFF -->|"git diff 静态守门"| DIFF_GATE["7. 最小写边界 + 命名正则 + 删测/跳测红线（违例 exit 2 -> PausedRedline）"]
    DIFF_GATE -->|"先落盘 client_request_id 再调 ExecutionAdapter"| SELF_EV["8. 215/本地确定性自测退出码 + 报告"]
    SELF_EV -->|"生成唯一 TestRequest（防双启）"| HANDOFF["9. 不可变交接契约 handoff.json（含实际 dev model/host）"]

    HANDOFF -->|"215 跑固定自动化（含Playwright）"| ART["10. 候选测试证据（JUnit / 失败日志 / 截图 / Trace）"]
    ART -->|"权限检查 + 脱敏 + L1-L4 渐进加载"| QA_PB["11. 独立新会话 QA 信封（隔离开发历史）"]
    DOC_SPEC --> QA_PB

    QA_PB -->|"QA核查漏测 + 按需对同SHA发起白名单补测"| RES_JSON["12. File-Out 结论 result.json（含每条AC的 executed/producer/model/evidence）"]
    RES_JSON -->|"Acceptance Gate 硬校验 + MR HEAD 核对"| STATE_DB["13. FileStateStore（原子 state.json + events.jsonl + run-summary.md）"]
    STATE_DB -->|"带防自激标记回写"| GL_OUT["14. GitLab 报告评论 + stage:* 标签更新（或 4行设计冲突回流评论）"]
```

---

### 图 4：设计层主工作流详细流程图（`system-design`）

```mermaid
flowchart TD
    S0["输入：系统构想 / 模块需求 / 原型初稿 / 执行层退回的 4行设计冲突"] --> S1["Step 1：读取现有代码、架构文档与复利库 docs/solutions/"]
    S1 --> S2{"Step 2：6档任务深度与高风险标签判定"}
    S2 -->|"Bug Fix（明确缺陷且规则清晰）"| GO_FIX["分流：直达 project-fix"]
    S2 -->|"Quick Change（低风险局部小改）"| GO_DEV["分流：在 Issue 写清 AC 后直达 project-dev"]
    S2 -->|"System / Module / Feature / Arch 或命中高风险（金额/库存/权限/租户/并发/迁移）"| S3["Step 3：需求发散并强制标注四态（confirmed / assumed / open / out_of_scope）"]

    S3 --> S4["Step 4：Design Router 选定 DDD 档位（simple / lightweight-ddd / advanced）并多选分线"]
    S4 --> TA["分线 A：OOUX对象关系 / CTA角色权限矩阵 / 字段三层校验"]
    S4 --> TB["分线 B：Event Modeling 事件流 / 状态三分法 / 幂等与异常切片"]
    S4 --> TC["分线 C：操作频率负荷风险聚类 / 页面范式 / 空态错误冲突全状态"]

    TA --> S5["Step 5：跨分线融合 + 真实系统接缝核对（数据源 / 持久化作用域 / 刷新重读 / 历史数据兼容）"]
    TB --> S5
    TC --> S5

    S5 --> S6["Step 6：按需生成静态/可交互原型（复用项目 ui-prototyping，显式标注模拟与真实接口映射）"]
    S5 --> S7["Step 7：Design-to-Test 穿透（将权限/状态/不变量直接转化为 AC 与测试层级要求）"]
    S6 --> S8["Step 8：完备性审计（程序检引用与必填项 + AI 检跨模块冲突与迁移回滚）"]
    S7 --> S8

    S8 --> S9{"Step 9：人工确认设计基线"}
    S9 -->|"需调整"| S5
    S9 -->|"批准（approve 绑定设计文档 Git SHA）"| S10["Step 10：分配稳定 plan_key（如 FIN-01）+ depends_on DAG 校验 -> 幂等发布可执行 GitLab Issues"]
```

---

### 图 5：执行层主工作流详细流程图（`feature-delivery`，明确单轨消费、全回静态门禁与 V0.4 边界）

```mermaid
flowchart TD
    subgraph V04_SCOPE["V0.4 硬验收范围（止于 QA 回写与人工核对 HEAD 合并 MR）"]
        E0["可执行 GitLab Issue（前置 depends_on 已完成）"] --> E1["Step 1：核对设计批准 SHA 未过期 + 创建隔离 Worktree 并获取租约"]
        E1 -->|"设计未批或文档已变更"| TO_DESIGN["拦截：退回 project-design 重新确认"]
        E1 -->|"校验通过"| E2["Step 2：Coding Harness（project-dev）全栈实现 + 按自描述规范补测试"]

        E2 --> E3{"Step 3：统一静态守门（最小写边界 + 命名正则 + 删测/跳测红线）"}
        E3 -->|"命中删测 / 新增.skip / 无依据改弱旧断言（exit 2）"| PAUSE_RED["PausedRedline：人工红线，严禁自动重试"]
        E3 -->|"测试文件名违规或普通 lint 错误"| E2
        E3 -->|"静态守门通过"| E4["Step 4：ExecutionAdapter 执行确定性自测（本地 或 215 SSH/CI，先落盘 client_request_id）"]

        E4 -->|"自测失败 & 自修预算 ≤ 1次"| E2
        E4 -->|"环境不可达或自修超限"| PAUSE_ENV["Paused（记 paused_from_stage）：绝不盲改业务代码"]
        E4 -->|"自测退出码 = 0"| E5["Step 5：采集完整 40位 commit_sha 生成不可变 TestRequest（单轨消费防双启）"]

        E5 --> E6["Step 6：核验触发者权限 + 准备隔离环境并核对 Build ID 与 SHA 一致"]
        E6 -->|"权限拒绝 / 版本漂移 / 环境失败"| PAUSE_ENV
        E6 -->|"核对一致"| E7["Step 7：Testing Harness（project-test）独立新会话启动（脱敏 L1-L4 证据 + 按需同SHA白名单补测 + 防合谋）"]

        E7 --> E8{"Step 8：Acceptance Gate 客观校验（AC逐项归属 + 证据存在性）"}
        E8 -->|"1. passed（必测AC全执行且通过）"| E9["Step 9：回写通过报告 -> 进入 AwaitingMerge"]
        E8 -->|"2. failed: product_defect & 预算未超"| FIX_PROD["Step 10a：project-fix 原地最小修业务代码（校验 allowed_files）"]
        E8 -->|"3. failed: test_defect & 预算未超"| FIX_TEST["Step 10b：仅修正 tests/ 脚本/定位器/夹具（物理严禁改业务代码）"]
        E8 -->|"4. failed: design_defect"| DCR_COMMENT["Step 10c：发固定 4行设计冲突评论 -> 暂停回流 project-design"]
        E8 -->|"5. blocked / inconclusive / 总自动修复达3轮上限"| PAUSE_ENV

        FIX_PROD -->|"新SHA必过静态门禁"| E3
        FIX_TEST -->|"新SHA必过静态门禁（查越界与防删测）"| E3
        PAUSE_ENV -.->|"人工修复后 submit --commit {新SHA}"| E3
        PAUSE_RED -.->|"人工裁决恢复测试或补归因后 resume"| E3

        E9 --> MERGE_CHK{"合前门禁：核对 MR 当前 HEAD == passed_qa_sha"}
        MERGE_CHK -->|"MR 出现新 Push（旧 QA 标 stale 失效）"| E3
        MERGE_CHK -->|"SHA 一致 -> 人工审阅合并 MR"| MR_DONE["MR 合并完成（V0.4 闭环终点）"]
    end

    subgraph V05_PLUS["V0.5+ 远期发布晋级（复用业务 CI，前端须先复核构建期配置）"]
        MR_DONE --> E11["按合并后集成 SHA 构建不可变发布制品 -> 105 Staging 验收 -> 人工审批按同一制品摘要晋级 200"]
        E11 --> E12["可选：project-compound 沉淀 ≤1页经验至 docs/solutions/"]
    end
```

---

### 图 6：确定性运行状态机图（`stateDiagram-v2`，全路径过门禁、按暂停来源恢复与运行中可取消）

```mermaid
stateDiagram-v2
    [*] --> Pending
    Pending --> Designing: run design
    Designing --> AwaitingApproval: 设计方案与AC生成完成
    Designing --> Cancelled: cancel 终止进程
    AwaitingApproval --> Designing: 人工打回修改
    AwaitingApproval --> ReadyForDev: approve 锁SHA并幂等发布 plan_key Issue

    Pending --> ReadyForDev: 已有有效设计基线或简单任务
    ReadyForDev --> Developing: 依赖满足且获取隔离Worktree租约
    Developing --> StaticGating: 编码完成提交新SHA
    Developing --> Cancelled: cancel 杀进程树并释放租约

    StaticGating --> PausedRedline: 命中删测或跳测红线 exit 2
    StaticGating --> Paused: 越界写 write_paths（记 from=StaticGating）
    StaticGating --> SelfChecking: 静态守门与命名校验通过
    StaticGating --> Cancelled: cancel

    SelfChecking --> Developing: 自测失败且自修未超1次
    SelfChecking --> Paused: 环境故障或自修超限（记 from=SelfChecking）
    SelfChecking --> ReadyForTest: 自测退出码0生成唯一 TestRequest
    SelfChecking --> Cancelled: cancel 杀本地并尝试取消远端Job

    ReadyForTest --> Testing: 唯一控端领取（新会话 + 隔离Worktree）
    Testing --> AwaitingMerge: Gate校验 passed（记录 passed_qa_sha）
    Testing --> FixingProduct: failed(product_defect) 且未超总预算
    Testing --> FixingTest: failed(test_defect) 且未超总预算
    Testing --> PausedDesign: failed(design_defect) 发4行冲突评论
    Testing --> Paused: blocked / inconclusive / 预算耗尽（记 from=Testing）
    Testing --> Cancelled: cancel 杀本地并尝试取消远端补测Job

    FixingProduct --> StaticGating: 最小修复业务代码产出新SHA
    FixingProduct --> Cancelled: cancel
    FixingTest --> StaticGating: 仅修复 tests 目录产出新SHA（必重过静态门禁）
    FixingTest --> Cancelled: cancel

    AwaitingMerge --> StaticGating: 检测到 MR 新 Push（旧 QA 标 stale 失效）
    AwaitingMerge --> Done: 合前核对 HEAD==passed_qa_sha 后人工合并 MR

    PausedDesign --> ReadyForDev: 设计修订重新 approve 更新基线后 resume
    PausedRedline --> StaticGating: 人工恢复测试或补设计归因后 resume
    Paused --> StaticGating: 人工接管 submit 注入新SHA续跑
    Paused --> SelfChecking: 仅当 paused_from==SelfChecking 且环境恢复后 resume
    Paused --> Testing: 仅当 paused_from==Testing 且环境恢复后 resume
    Paused --> Cancelled: cancel 释放资源
```

---

### 图 7A：时序图（上）— 设计审批、本地开发自测、215 远程执行与正式提测

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户（设计拍板 / 维护人）
    participant DesAI as 设计 Profile（任意自定义模型）
    participant DevAI as 开发 Profile（任意自定义模型）
    participant GL as 内网 GitLab（Issue / MR / Artifacts）
    participant Engine as 本地唯一控制引擎（FileStateStore）
    participant R215 as 远程算力机 215（V0.4a SSH / V0.4b Runner，无海外模型）

    User->>DesAI: 发起 project-design 澄清需求、原型接缝与 AC
    DesAI->>GL: 提交 docs/plans/ 设计草案（此时尚未发布可执行单）
    User->>Engine: 人工审阅后执行 approve（锁死设计文档 spec_revision SHA）
    Engine->>GL: 按稳定 plan_key 幂等创建/更新可执行 Issue（置 stage:ready-dev）

    User->>DevAI: 在本地主工作区执行 project-dev 实现全栈切片与黑盒测试
    DevAI->>Engine: 触发统一静态守门（删测红线 exit 2、最小写边界、测试命名正则）
    DevAI->>GL: Git push 分支（40位 candidate_sha）并建 MR（Refs #编号）
    Engine->>Engine: 先原子落盘 dispatching + client_request_id（防断线失联）
    Engine->>R215: V0.4a 通过 SSH 调 scripts/ci/remote-verify.sh（V0.4b 切 GitLab Runner）
    R215->>R215: 检出精确 SHA -> 编译 -> 隔离MySQL集成 -> 固定Playwright E2E
    R215-->>Engine: 返回退出码、JUnit 摘要、失败片段、截图与 Trace（或上传 Artifacts）
    Engine->>Engine: 核对自测退出码=0，生成带唯一 request_id 的不可变 handoff.json（含实际 dev model/host）
    Engine->>GL: 发布正式提测交接（评论 /agent test profile=qa-default，标记唯一请求）
```

---

### 图 7B：时序图（下）— 单轨领取、独立新会话 QA、同 SHA 白名单补测与全部分流

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户（MR 审阅合并）
    participant GL as 内网 GitLab（Issue / MR / Artifacts）
    participant Disp as 本地唯一 Dispatcher（dispatch --once）
    participant R215 as 远程算力机 215（无海外模型）
    participant QAAI as 独立 QA Profile（如 ZCode-GLM 或任意异构模型）

    Disp->>GL: 轮询 Notes API（核验触发者白名单、过滤机器自回写标记、检查 note_id 与 request_id 未被直跑消费）
    Disp->>Disp: 原子写入 state.json 领取请求，在 .agent-runtime/worktrees/ 独立检出 candidate_sha
    Disp->>Disp: 按 L1-L4 渐进拉取脱敏测试摘要与失败片段（≤4KB）
    Disp->>QAAI: 组装标准 Prompt 信封，新会话启动独立 QA（传批准设计路径、AC 清单与 File-Out 路径）
    QAAI->>QAAI: 逐条对照批准 AC 检查覆盖度与漏测 + 按需审查脱敏 L3 截图（严守防合谋规则）

    opt QA 发现必测 AC 漏测，需对同一 candidate_sha 发起白名单补测
        QAAI->>Disp: 提交白名单补测请求（指定注册脚本/用例 ID + 同一 candidate_sha）
        Disp->>Disp: 校验脚本在白名单内，先落盘 client_request_id
        Disp->>R215: 按同一 candidate_sha 触发补测并取回客观结果与截图
        R215-->>Disp: 返回补测退出码与证据（标 producer=qa_supplement）
        Disp->>QAAI: 喂回脱敏补测证据供 QA 汇总最终判定
    end

    QAAI->>Disp: 写入 File-Out result.json（每条 AC 含 executed/status/producer/evidence_ref）
    Disp->>Disp: Acceptance Gate 硬核对 SHA、Build ID、必测 AC 无 skipped、证据文件真实存在

    alt passed（必测 AC 全部实证通过）
        Disp->>GL: 回写带机器防自激标记的通过评论（记录 passed_qa_sha 与实际 model/host），置 stage:ready-merge
        User->>GL: 核对 MR 当前 HEAD == passed_qa_sha 后人工点击 Merge MR
    else failed: product_defect 或 test_defect
        Disp->>GL: 回写结构化失败报告与复现命令，置 stage:rework（V0.4a 人工触发修 / V0.4b 开 auto_fix 且总返修≤3轮）
    else failed: design_defect
        Disp->>GL: 发固定 4行设计冲突评论，置 stage:blocked 暂停回流 project-design
    else blocked（环境/权限/额度/版本漂移）或 inconclusive（证据不足/缺必测AC）
        Disp->>GL: 回写明确阻塞/待补证据原因并置 stage:blocked，严禁触发改业务代码
    end
```

---

### 图 8：文档管理与交付物归属分流图（Git `docs/` vs GitLab vs 本地忽略区）

```mermaid
flowchart TD
    NEW_ITEM["新产生的信息 / 文档 / 报告 / 运行数据"] --> CHECK1{"是否跨任务长期有效，需随源码版本演进供后续模型反复查阅？"}

    CHECK1 -->|"是（长期工程资产 -> 进 Git docs/）"| GIT_ZONE["Git 仓库 docs/ 目录"]
    GIT_ZONE --> G1["框架自身仓库 go-system-builder/docs/：仅保留 1份现行 architecture/framework-blueprint.md + 1份 active-v0-execution-plan.md + decisions/ADR + capability-matrix.md（旧方案全归档 plans/archive/）"]
    GIT_ZONE --> G2["业务项目仓库 docs/：architecture/（架构）| design/（UI规范索引，原型留web/prototypes/）| plans/（仅跨模块大方案）| solutions/（≤1页踩坑复利）| rules/（协作规则）"]

    CHECK1 -->|"否（单次任务过程或运行期产物 -> 严禁塞进 Git docs/）"| CHECK2{"是否是给人或下一棒 Agent 看的单次任务需求 / 交接 / 测试报告 / 4行设计冲突？"}

    CHECK2 -->|"是（单次协作记录 -> 进 GitLab Issue/MR）"| GL_ZONE["GitLab Issue 正文（普通需求与 YAML 交接头）+ Issue/MR 评论（提测交接 / QA报告 / 审查结论）"]

    CHECK2 -->|"否（二进制证据或调度器内部账本）"| CHECK3{"是否属于需要跨机器查阅的测试与构建证据？"}
    CHECK3 -->|"是（截图 / Trace / JUnit XML / 构建制品）"| ART_ZONE["GitLab CI Job Artifacts（设保留期限，评论仅贴链接）"]
    CHECK3 -->|"否（state.json / events.jsonl / Worktree锁 / 临时日志）"| IGN_ZONE["本地 .gitignore 忽略区：.agent-runtime/ 与 output/（永不入 Git）"]
```

---

### 图 9：V0.0 → V0.4b 分阶段施工路线与门禁推进图（纵向视图，排顺依赖）

```mermaid
flowchart TD
    V0["V0.0 底座清理与 Layer A 收口：清8个空目录 + 归档旧文档 + 5+1入口与9份短参考 + CLI探针"]
    V0 -->|"门禁全绿 tag: fw-v0.0"| V1["V0.1 契约、双Adapter、init/sync与最小State原语：纯TS零C++依赖 + 6份Schema + Codex/AGY/ZCode/Claude/GenericCLI + init(空仓/老仓双测) + 最小state.json读写"]
    V1 -->|"Schema与双CLI实测通过 tag: fw-v0.1"| V2["V0.2 单机顺序主链与5项防坑门禁：设计审批 + plan_key幂等 + 隔离Worktree + 删测exit 2红线 + 写边界 + 五态含test_defect（单次run串联，不含定时轮询与崩溃恢复）"]
    V2 -->|"虚构收款项目单机主链全绿 tag: fw-v0.2"| V3["V0.3 完整状态机、租约恢复与14项故障注入：FileStateStore + 单dispatcher_host锁 + client_request_id预写意图对账 + dispatch --once + 人工submit续跑 + 运行中cancel + 14项零Token故障注入"]
    V3 -->|"连续3轮零偶发失败 tag: fw-v0.3"| V4A["V0.4a 首期跨模型黄金闭环（最低风险）：auto_fix=false + 215现有SSH脚本(含Playwright) -> 本地异构QA(ZCode-GLM/自定义)与白名单补测 -> GitLab回写 -> 人工核对HEAD合并MR"]
    V4A -->|"隔离仓实战稳定3-5单 tag: fw-v0.4a"| V4B["V0.4b 切配置平滑放量：按需切 executor=gitlab-ci、开 auto_fix=true 与 OS 定时调度"]
    V4B -->|"全链路通过 tag: fw-v0.4b"| DONE["投入多业务项目日常使用（V0.5+ 再按需扩展并行隔离与105/200发布晋级）"]
```

---

### 图 10：远程 Job 预写意图（`client_request_id`）断线崩溃对账流程图

```mermaid
flowchart TD
    START["准备触发远程 SSH 或 GitLab CI Job"] --> PRE["Step 1：原子写入 state.json（status=dispatching, client_request_id=req-xxx, remote_job_id=null）"]
    PRE --> CALL["Step 2：携带 client_request_id 发起远程调用（环境变量 / 远程运行目录 .remote-runs/{req-xxx}/）"]
    CALL -->|"正常返回"| SAVE_ID["Step 3：原子更新 state.json（status=running, remote_job_id=真实ID）"]
    CALL -.->|"本地进程在写入 remote_job_id 前崩溃或断网"| REBOOT["重启后执行 resume 或 dispatch --once"]

    REBOOT --> DETECT["检测到未闭环的 dispatching 记录与 client_request_id"]
    DETECT --> QUERY{"Step 4：拿 client_request_id 查询远端（215 目录状态 或 GitLab Pipeline/Job 变量）"}
    QUERY -->|"远端已存在且已完成，且 SHA 与退出码完整"| REUSE["分支 1：直接复用远端已有结果与证据，绝不重跑，推进下一阶段"]
    QUERY -->|"远端已存在且仍在运行中"| ATTACH["分支 2：回填 remote_job_id，转入 running 状态继续等待"]
    QUERY -->|"远端明确确认无此记录且网络正常"| SAFE_RETRY["分支 3：在允许重试次数内安全重新发起或交由上层策略决定"]
    QUERY -->|"远端不可达 / 权限异常 / 查询结果模糊无法确认"| PAUSE_SAFE["分支 4：强制进入 Paused 交人工核对，严禁盲目重发产生双份副作用"]
```

---

## 三、目录蓝图与核心契约细化规格

### 3.1 框架仓库（`go-system-builder`）整理后的完整目标结构

```text
go-system-builder/
├── AGENTS.md                                    # 全局共享极简底线规则（≤15行）
├── CLAUDE.md                                    # @AGENTS.md
├── README.md                                    # 框架快速上手、全局安装与多项目接入指南
├── LICENSE
├── .gitignore                                   # 严格白名单 + 忽略 .agent-runtime/、dist/、node_modules/、output/
├── package.json                                 # Node >=22, ESM, bin: agent-workflow, 仅依赖 ajv / ajv-formats / yaml
├── tsconfig.json
│
├── .agents/                                     # 【Layer A 同步区：随 init/sync 同步到业务项目】
│   ├── skills/
│   │   ├── project-design/SKILL.md (+ agents/openai.yaml)
│   │   ├── project-dev/SKILL.md (+ agents/openai.yaml)
│   │   ├── project-fix/SKILL.md (+ agents/openai.yaml)
│   │   ├── project-test/SKILL.md (+ agents/openai.yaml)
│   │   ├── project-review/SKILL.md (+ agents/openai.yaml)
│   │   └── project-compound/SKILL.md (+ agents/openai.yaml)
│   └── references/                              # 9 份高密度按需短参考（每份 30–60 行，命中才读）
│       ├── cross-layer-verification.md          # 跨层真实链路与反例核对
│       ├── blackbox-test-governance.md          # 自描述黑盒目录、同名成对、禁工单号命名、防删测与防合谋
│       ├── design-router-and-tracks.md          # 6档深度、A/B/C多选、高风险升级、plan_key拆单检查
│       ├── domain-modeling.md                   # 洗净自旧版 DDD Skill + 3档架构 Profile
│       ├── state-machine-and-events.md          # 洗净自旧版状态机 Skill + 事件建模三分法
│       ├── database-change.md                   # 洗净自旧版数据库变更与迁移回滚规范
│       ├── security-review.md                   # 洗净自旧版安全与权限边界审查规范
│       ├── ui-prototype-seam.md                 # 原型模拟数据标注与真实接口映射规范
│       └── gitlab-and-remote-ci.md              # GitLab看板、/agent权限与防自激、4行设计冲突模板、远程215与L1-L4加载
│
├── .claude/skills/project-*/SKILL.md            # Claude Code 6 个薄入口指针（disable-model-invocation: true）
│
├── templates/                                   # 【通用初始化模板】
│   ├── implementation-plan.md                   # 跨模块功能计划模板
│   ├── gitlab/                                  # dev-task.md / test-only-task.md / handoff-mr.md（支持 plan_key）
│   ├── ci/                                      # remote-verify.sh 与特性分支 .gitlab-ci.example.yml
│   └── scheduler/                               # launchd.plist / windows-task.xml / systemd.timer 示例
│
├── config/                                      # 【配置样例与安全命令策略表】
│   ├── agents.example.yaml                      # 六维角色 Profile 样例（零硬编码模型）
│   ├── project.example.yaml                     # 业务项目命令、唯一 dispatcher_host、Execution Targets、4步环境契约
│   ├── defaults.yaml                            # 默认预算（产品≤2、测试≤2、总修复≤3、自修≤1、日志摘要≤4KB）
│   └── protected-commands.json                  # 提取自 0bea691 的危险发布/强推拦截规则表
│
├── contracts/                                   # 【6 份标准 JSON Schema】
│   ├── task.schema.json                         # 含 plan_key, depth, risks[], depends_on[], write_paths[]
│   ├── agent-config.schema.json                 # 六维配置 + dispatcher_host + 触发者白名单校验
│   ├── workflow.schema.json                     # 阶段路由、paused_from_stage 与预算定义
│   ├── handoff.schema.json                      # 含唯一 request_id, commit_sha, dev actual_runtime/model/host, pipeline_id
│   ├── environment.schema.json                  # 4步环境生命周期与 expected_build_id
│   └── result.schema.json                       # 含每条AC的 executed/status/producer/evidence_ref 与 failure_kind
│
├── src/                                         # 【Layer B 引擎源码：全局编译使用，不拷入业务项目】
│   ├── types/index.ts
│   ├── contracts/validator.ts                   # ajv Schema 校验 + AC归属与证据文件真实存在校验
│   ├── config/loader.ts                         # 全局/项目/任务三级配置合并 + 有效配置哈希
│   ├── adapters/                                # AI 推理适配器（AgentAdapter）
│   │   ├── interface.ts
│   │   ├── process-tree.ts                      # 非 shell spawn + 跨平台进程树终止 + 输入输出脱敏与截断
│   │   ├── mock.ts
│   │   ├── codex.ts
│   │   ├── antigravity.ts
│   │   ├── zcode.ts                             # ZCode CLI（GLM 官方客户端，支持自定义路径与任意模型）
│   │   ├── claude.ts
│   │   └── generic-cli.ts                       # 通用 YAML 参数模板适配器（接入未来任意新 CLI）
│   ├── executors/                               # 确定性计算适配器（ExecutionAdapter）
│   │   ├── interface.ts
│   │   ├── mock.ts
│   │   ├── local.ts                             # 白名单本地脚本执行（兼容 Mac/Win Git Bash）
│   │   ├── ssh.ts                               # 远程 215 标准脚本（带 client_request_id 与远程状态查询）
│   │   └── gitlab-ci.ts                         # GitLab Pipeline/Job 精确查询、对账与 L1-L3 分层拉取 Artifacts
│   ├── engine/
│   │   ├── store.ts                             # StateStore 6方法接口 + 默认零依赖 FileStateStore（原子JSON+JSONL）
│   │   ├── lease.ts                             # 单机目录互斥锁 + dispatcher_host 校验 + fencing_token
│   │   ├── router.ts                            # Design Router & Test Router
│   │   ├── prompt-builder.ts                    # 统一上下文信封、脱敏检查与 File-Out 协议组装器
│   │   ├── gates.ts                             # 设计锁SHA / 删测exit 2红线 / 最小写边界 / 自测 / AC归属验收 / MR合前SHA核对
│   │   ├── policy.ts                            # protected-commands.json 拦截器
│   │   ├── state-machine.ts                     # 唯一合法状态转换器 + paused_from_stage + 持久化预算计数
│   │   ├── runner-design.ts                     # 设计层执行流 + approve + plan_key 幂等拆单
│   │   ├── runner-delivery.ts                   # 执行层交付流 + 人工 submit 接管 + run-summary.md
│   │   └── dispatcher.ts                        # dispatch --once 单轨去重、触发者鉴权、预写意图对账
│   ├── integrations/
│   │   ├── worktree.ts                          # .agent-runtime/worktrees/ 隔离检出与回收
│   │   ├── git.ts                               # 40位 SHA、MR HEAD 核对、测试篡改检测、写边界核对
│   │   ├── environment.ts                       # prepare / verify_identity / reset_data / teardown
│   │   ├── task-backend.ts                      # TaskBackend 接口（含 syncPlanByKey）+ LocalTaskBackend
│   │   └── gitlab.ts                            # GitLab API、YAML头读写、/agent鉴权防自激解析、4行设计冲突回写
│   └── cli/
│       ├── index.ts                             # init / sync / doctor / validate / run / approve / submit / dispatch / status / resume / cancel
│       └── init.ts                              # 双模式多项目初始化（init：空仓补齐业务区 / sync：仅更新同步区）
│
├── tests/                                       # 框架自身测试套件（node:test）
│   ├── contracts-and-init.test.ts               # Schema 正反测 + 空仓 init 与老仓 sync 双场景单测
│   ├── git-gates-redline.test.ts                # 删测 exit 2 红线、命名正则、product/test_defect 写边界、MR 新Push失效
│   ├── router-and-plan-sync.test.ts             # 风险路由与 plan_key 幂等同步
│   ├── fault-injection.test.ts                  # 14 项零 Token 故障注入自动化测试
│   └── real-cli-smoke.test.ts                   # 仅 RUN_REAL_CLI_TESTS=1 时运行的真实 CLI 冒烟
│
├── examples/demo-receipt-app/                   # 隔离虚构收款核销验证项目（零公司数据）
└── docs/                                        # 框架自身精简文档区
    ├── architecture/framework-blueprint.md      # 唯一现行架构蓝图
    ├── decisions/ADR-001-core-decisions.md      # 架构决策记录
    ├── capability-matrix.md                     # 本机与环境实测能力表
    ├── knowledge/design-methodology/            # 6 份设计方法论精简归档（不自动注入）
    └── plans/
        ├── active-v0-execution-plan.md          # 当前唯一施工单
        └── archive/                             # 历史讨论方案统一归档目录
```

### 3.2 关键机制精确规格

1. **`agent-workflow init` vs `agent-workflow sync` 写入边界**：
   - **`init <dir> [--dry-run]`**（新项目首次接入）：
     - 强制写入/覆盖**框架同步区**：`.agents/skills/project-*`、`.agents/references/*.md`、`.claude/skills/project-*`、`templates/implementation-plan.md`；
     - **仅在缺失时创建（已存在绝不覆盖）**业务接入区：`AGENTS.md`、`CLAUDE.md`、`.workflow/agents.yaml`、`.workflow/project.yaml`、`.gitignore` 的 `.agent-runtime/` 忽略段；
   - **`sync <dir> [--dry-run]`**（老项目框架升级）：
     - **只更新框架同步区**，绝对不触碰业务接入区任何文件。
2. **防删测/跳测物理红线 `checkTestTamperingGate(baseRef, headRef, justification?)`**：
   - 纯新增测试文件或纯新增 `test(...)` / `func Test...` 块 → `PASS (exit 0)`；
   - 文件名命中 `/(issue|bug|fix|bugfix|pr|ticket)-?\d+|\d{8}/i` → `FAIL_NAMING (exit 1)`；
   - 删除既有测试文件、新增 `.skip` / `.only` / `t.Skip`、或无合法 `test_diff_justification` 删除/改弱既有断言 → **`REDLINE_TAMPERING (exit 2)`**，转 `PausedRedline` 交人工裁决。
3. **AC 级证据归属校验（`result.schema.json` + `acceptance_gate`）**：
   - 每条必测 AC 必须带：`{ acceptance_id, executed, status, producer, runner_host, actual_runtime, actual_model, evidence_ref }`；
   - 凡必测 AC 中存在 `executed === false`、`status === 'skipped'`、`evidence_ref` 文件缺失、`tested_commit !== candidate_sha` 或无独立验证证据，强制拒绝 `passed`（转 `inconclusive` 或 `blocked`）。
4. **设计冲突 4 行轻量回报评论模板**：
   ```markdown
   <!-- workflow-dispatcher:reply kind=design_defect -->
   ### [设计基线冲突回报] 暂停等待澄清
   1. **冲突锚点**：`<设计文档路径#章节 或 Issue AC 编号>`
   2. **复现命令与位置**：`<命令>`（代码位置：`<file:line>`）
   3. **预期 vs 实际冲突**：`<一句话说明两处规则为何矛盾或缺失什么字段语义>`
   4. **待拍板问题**：`<只列需要人或 project-design 决定的选项，不擅自代批>`
   ```

---

## 四、V0.0 → V0.4b 逐步骤详细实施方案与硬验收标准（已排顺阶段依赖）

---

### 阶段 V0.0：仓库清理、文档归档、Layer A 全量收口与本机探针（预计 1–2 天）

#### 步骤清单
- **Step 0.1（清理幽灵空目录）**：删除根目录下 8 个仅含 `.DS_Store` 的空壳目录：`blueprint/`、`internal/`、`skills/`、`tests/`、`tools/`、`docs/design/`、`docs/examples/`、`docs/reports/`。
- **Step 0.2（文档规范归档）**：
  - 建立 `docs/architecture/framework-blueprint.md`、`docs/decisions/ADR-001-core-decisions.md`、`docs/plans/active-v0-execution-plan.md`；
  - 将 `lightweight-framework-plan.md`、`2026-12-03-*`、`2026-12-04-*`、`2026-12-05-*` 统一移入 `docs/plans/archive/` 归档。
- **Step 0.3（升级 5+1 入口与 9 份短参考）**：
  - 更新 `project-design`（6 档深度、四态标记、Design Router、Design-to-Test、`approve` 后再 `plan_key` 幂等拆单）；
  - 更新 `project-dev` 与 `project-fix`（可测试性白名单、禁删测红线、最小写边界、4 行设计冲突回报）；
  - 更新 `project-test`（自描述黑盒规范、L1–L4 证据加载、同 SHA 白名单补测、五态分流含 `test_defect`、防合谋铁律）；
  - 新增 `project-compound`（双宿主入口）；编写 `.agents/references/` 全部 9 份短参考（每份 30–60 行）。
- **Step 0.4（安全表与通用模板）**：提取 `0bea691:docs/control/protected-commands.json` 至 `config/protected-commands.json`；创建 `templates/gitlab/`、`templates/ci/remote-verify.sh`；更新 `.gitignore` 与 `README.md`。
- **Step 0.5（只读环境能力探针）**：实测本机 `node -v`、`codex --help`、`agy --help`、`claude --help`，记录 `zcode` 自定义路径接口要求及内网 GitLab/215 待核实项，输出 `docs/capability-matrix.md`。

#### V0.0 硬验收标准
- [ ] 自动化校验脚本确认所有相对链接有效、6 个 Skill 双宿主禁用隐式调用、零旧 Hook/Runtime 残留；
- [ ] `git status` 确认 8 个幽灵空目录已清除，`git diff --check` 全绿；
- [ ] 提交 commit 并打回退标签 **`fw-v0.0`**。

---

### 阶段 V0.1：契约 Schema、零硬编码双适配器、`init/sync` 与最小 State 原语（预计 3–4 天）

#### 步骤清单
- **Step 1.1（TS 工程骨架）**：创建 `package.json`（仅依赖 `ajv`、`ajv-formats`、`yaml` + 开发期 `typescript`、`@types/node`）、`tsconfig.json`，配置 `npm run build` 与 `npm test`（`node --test`）。
- **Step 1.2（6 份契约与强校验器）**：落地 `contracts/*.schema.json`（含 AC 级 `executed/producer/model`、`request_id`、`plan_key`、`write_paths`、`test_diff_justification`、`failure_kind`）与 `src/contracts/validator.ts`。
- **Step 1.3（六维配置、`init/sync` 与最小原子状态读写原语）**：
  - 实现 `src/config/loader.ts`（三级覆盖 + `dispatcher_host` + 触发者白名单 + `config_hash`）与 `config/*.example.yaml`；
  - 实现 `src/cli/init.ts`（`init` 与 `sync` 双模式 + `--dry-run`）；
  - 实现 `src/engine/store.ts` 的最小 `FileStateStore` 原子 `state.json` 读写与 `events.jsonl` 追加原语（为 V0.2 顺序主链提供落盘支撑）。
- **Step 1.4（PromptBuilder + 双适配器池）**：
  - 实现 `src/engine/prompt-builder.ts`（标准上下文信封 + 脱敏检查 + File-Out 落盘路径）；
  - 实现 `src/adapters/process-tree.ts`（非 shell 参数数组 `spawn` + Unix/Windows 进程树杀伤 + 脱敏日志限流）；
  - 实现推理适配器：`MockAdapter`、`CodexAdapter`、`AntigravityAdapter`、`ZCodeAdapter`（GLM 官方 CLI，支持自定义路径与任意模型）、`ClaudeAdapter`、`GenericCliAdapter`；
  - 实现执行适配器：`MockExecutionAdapter`、`LocalExecutor`（Mac/Win 兼容）、`SSHExecutor`（支持传入 `client_request_id` 与远端结果查询）。
- **Step 1.5（隔离演示项目与基础 CLI）**：创建 `examples/demo-receipt-app/`（含金额并发不变量、单测与 `tests/e2e/finance/receipt-register.spec.ts`），打通 `agent-workflow doctor / validate / init / sync / run`。

#### V0.1 硬验收标准
- [ ] `npm run build && npm test`：6 份 Schema 正反测、**空仓 `init` 补齐 `AGENTS.md/.workflow/` 与老仓 `init/sync` 不覆盖业务自定义配置双单测** 100% 通过；
- [ ] `node dist/cli/index.js doctor` 如实报告本机 CLI 状态，零虚报；
- [ ] 显式开启 `RUN_REAL_CLI_TESTS=1` 时，本机 2 个可用原生 CLI 在 `examples/demo-receipt-app/` 通过同一接口返回合法 File-Out JSON，改 YAML 换模型零代码改动；
- [ ] 提交 commit 并打回退标签 **`fw-v0.1`**。

---

### 阶段 V0.2：单机顺序双主工作流、隔离 Worktree 与全部静态/验收门禁（预计 4–5 天）

> 本阶段聚焦**单机顺序主链**的正确性与 5 项新防坑门禁，不提前混入定时轮询 `dispatch --once` 与复杂崩溃恢复（统一放在 V0.3）。

#### 步骤清单
- **Step 2.1（隔离 Worktree 与全部客观门禁）**：
  - 实现 `src/integrations/worktree.ts`（`.agent-runtime/worktrees/{task-id}/` 隔离检出与回收）；
  - 实现 `src/integrations/git.ts` 与 `src/engine/gates.ts`：
    - `checkTestTamperingGate`（删测/跳测 `exit 2` 红线 + 测试命名正则 `exit 1`）；
    - `checkWriteScopeGate`（`product_defect` 与 `test_defect` 各自严格写边界，**两者修完均必须重过 `StaticGating`**）；
    - `design_gate`（锁设计 SHA）、`self_check_gate`、`handoff_gate`、`acceptance_gate`（AC 逐项 `executed/producer` 归属 + SHA/Build ID/文件存在性）、`merge_head_gate`（核对 `MR.head_sha === passed_qa_sha`，新 Push 令旧 QA 失效）。
- **Step 2.2（路由、安全拦截与 `plan_key` 幂等拆单）**：
  - 实现 `src/engine/router.ts`（Design Router & Test Router 含 L1–L4 证据加载）、`src/engine/policy.ts`（`protected-commands.json` 拦截）、`src/integrations/task-backend.ts`（含 `syncPlanByKey` 与 `depends_on` 无环校验）及 `LocalTaskBackend`。
- **Step 2.3（单机双主工作流串联）**：
  - 实现 `src/engine/runner-design.ts`（先审批锁 SHA 再 `plan_key` 幂等发布可执行任务）；
  - 实现 `src/engine/runner-delivery.ts`（串联 `develop → StaticGating → self_check → handoff → independent_test(含白名单补测) → 五态分流 → 有界 fix 重过 StaticGating → MR 合前 SHA 核对` + 输出 `run-summary.md`）。

#### V0.2 实施边界

保留 V0.1 的单次 `run --task`、Schema 和接入配置边界。双主工作流通过显式子命令进入。审批绑定已提交设计文档，开发和修复在隔离检出运行，独立 QA 重新检出候选提交。合前门禁复核实时本地引用，之后交人工。运行产物保存在 `.agent-runtime/`，候选由运行专用 Git ref 保留。暂停原因和候选版本可查，跨进程恢复和远程对账安排在 V0.3。

#### V0.2 硬验收标准（在 `examples/demo-receipt-app/` 单机实证）
- [ ] 简单文案走短路径，高风险收款自动升格加载 DDD/DB/安全参考；审批后 `plan_key` 幂等拆单零重复；
- [ ] 主工作区保留未提交草稿时，自动任务在隔离 Worktree 完成执行，主工作区毫发无损；
- [ ] 删旧断言或加 `.skip` 触发 `exit 2` 进 `PausedRedline`；`product_defect` 越界改无关文件或 `test_defect` 偷改业务代码均在 `StaticGating` 被精准拦截；
- [ ] 完整跑通 `passed`（含 QA 白名单补测与 AC 归属校验）、`product_defect`、`test_defect`、`design_defect`（4 行冲突评论）以及 **QA 通过后新增提交使旧结论自动标 `stale` 退回 `StaticGating`**；
- [ ] 提交 commit 并打回退标签 **`fw-v0.2`**。

---

### 阶段 V0.3：完整状态机、单控租约、预写意图恢复与 14 项零 Token 故障注入（预计 3–4 天）

#### 步骤清单
- **Step 3.1（完整状态机、租约互斥与单控约束）**：
  - 实现 `src/engine/state-machine.ts`（严格执行图 6 全部合法跃迁、`paused_from_stage` 定向恢复、总返修 ≤3 轮跨重启持久化计数）；
  - 实现 `src/engine/lease.ts`（单机目录锁 + `fencing_token` + 强校验当前主机等于配置 `dispatcher_host`）；
  - 实现 `src/engine/dispatcher.ts`（`dispatch --once` 单轨消费去重、触发者权限白名单、预写意图 `client_request_id` 远程对账三分支）以及 CLI `submit`（人工接管续跑）、`status`、`cancel`（运行中终止本地进程树并尝试取消远端 Job）、`resume`。
- **Step 3.2（14 项零 Token 故障注入自动化测试套件 `tests/fault-injection.test.ts`）**：
  1. 退出码 0 但必测 AC 为 `skipped/not_run` 或 JSON 非法 → 判 `inconclusive` 暂停；
  2. 测试期间代码漂移或 Build ID 不一致 → 拒用旧报告；
  3. 环境/权限/额度故障 → 判 `blocked` 暂停，不触发 `fix`；
  4. 跨进程重启连续失败达单类上限（2 轮）或总上限（3 轮，含产品/测试交替乒乓）→ 预算不重置，精准熔断 `Paused`；
  5. 同机并发重复启动 / 定时器重叠 → 租约互斥零双写；
  6. 阶段运行中超时或 `cancel` → 派生孙进程全杀、远端尝试取消、迟到回写被 `fencing_token` 拒绝；
  7. 报告写完、状态推进前注入崩溃 → `resume` 复用有效产物不重复提交；
  8. 远程 Job 已记 `job_id` 后本地断线重启 → 先对账不重发；
  9. **同一 `/agent test` 评论 `note_id` 重复轮询，或本地已 `run test` 直跑消费同一 `request_id`** → 单轨幂等跳过零双启；
  10. 单账号回写评论、未授权触发者及代码块中 `/agent test` 示例 → 精准过滤与拒权，零自激；
  11. AI 加 `.skip` 或删旧断言 → `exit 2` 拦截进入 `PausedRedline`；
  12. `test_defect` 偷改业务源码或 `product_defect` 越界改无关目录 → 重过 `StaticGating` 精准拦截；
  13. **远程 Job 已创建但本地尚未保存 `job_id` 前崩溃** → 重启按 `client_request_id` 对账（分别验证“复用已有结果 / 接续等待 / 查询不明进 `Paused`”三分支）；
  14. **非配置 `dispatcher_host` 主机启动自动轮询，或 `Paused(from=SelfChecking)` 试图非法 `resume` 跳入 `Testing`** → 均被确定性硬拒绝。

#### V0.3 实施边界

保留原来的 V0.1 和 V0.2 CLI 入口。调度只消费受信的本地输入，持久化请求与运行账本存于项目忽略目录。恢复核对候选、批准基线、Build ID 和配置哈希后才能复用产物。锁只在指定本地主机控制自动调度，无法明确确认远程作业身份时暂停。实测用虚构收款仓库、真实本地进程和替身远端；真实 GitLab/SSH 上线仍由后续阶段验收。

#### V0.3 硬验收标准
- [ ] `npm test`（含 14 项零 Token 故障注入，全程 <15 秒）连续运行 3 遍 100% 通过；
- [ ] `src/` 非测试 TS 代码总行数 ≤5,000 行；
- [ ] 提交 commit 并打回退标签 **`fw-v0.3`**。

---

### 阶段 V0.4：GitLab 实战闭环（拆为 V0.4a 首期黄金主链 → V0.4b 配置放量）（预计 4–5 天）

#### V0.4 离线交付边界

保留本地任务后端、文件轮询与既有执行配置。GitLab 请求只通过配置指定的端点和令牌环境变量，离线验收使用无令牌的回环替身。Issue 的设计审批和任务内容以本地已批准快照核对；更新交接后旧评论不能触发新候选。SSH 与 CI 共用现有预写意图账本，CI 以流水线 ID 定位远端动作，再校验作业、候选 SHA 和请求 ID。查询不明确时暂停，确认分支发生变动时清除旧 QA 结论。此次只打 `fw-v0.4-offline`，V0.4a/V0.4b 标签留待隔离内网实测。

#### V0.4a：首期跨模型黄金实战主链（最低风险上线，约 2–3 天）
- **交付**：
  1. 实现 `src/integrations/gitlab.ts`（`GitLabTaskBackend`：`plan_key` 幂等建单/更新、YAML 交接头读写、`stage:*` 互斥标签、触发者白名单 `/agent` 解析、防单账号自激回写、4 行设计冲突评论与合前 `MR.head_sha` 核对）。
  2. 在隔离测试 GitLab 仓库，采用 **`auto_fix: false` + `SSHExecutor` 调用 `215` 标准 `scripts/ci/remote-verify.sh`（含固定 Playwright E2E）**，实跑完整跨模型主链：
     `本地开发与定向自测 → 提交固定 40位 SHA → 215 SSH 跑固定测试 → 本地另一模型独立 QA（含 ZCode-GLM 实测与按需白名单补测）→ 回写 GitLab 报告 → 人工核对 HEAD 合并 MR`。
- **V0.4a 验收门禁**：
  - [ ] 隔离 GitLab 仓库全链路实跑通过；测试新 Push 令旧 QA 结论自动失效；
  - [ ] 更新 `docs/capability-matrix.md`（记录 ZCode/GLM、215 SSH、GitLab API 实测结果）；
  - [ ] 打标签 **`fw-v0.4a`**。

#### V0.4b：稳定后切配置放量（约 2 天，零代码重构）
- **交付**：
  1. 实现 `src/executors/gitlab-ci.ts`（`GitLabCIExecutor`：按精确 `pipeline_id / job_id` 查状态与按 L1–L3 分层拉取 Artifacts），复用与 `SSHExecutor` 完全相同的 `scripts/ci/remote-verify.sh`。
  2. 输出 `templates/scheduler/`（macOS `launchd` / Windows Task Scheduler / Linux `systemd` 定时调 `agent-workflow dispatch --once`）。
  3. 仅改 `.workflow/project.yaml` 切换 `executor: gitlab-ci`、按需启用 `auto_fix: true` 完成复验。
- **V0.4b 验收门禁**：
  - [ ] `SSHExecutor` 与 `GitLabCIExecutor` 切换仅改 1 行配置；OS 定时调度稳定零重跑；
  - [ ] 打标签 **`fw-v0.4b`**。

> **V0.5+ 后续演进（V0.4 稳定运行后再按需开启）**：多任务并行 Worktree + 多槽位端口/DB 隔离、远程 CDP 受控探索会话、以及 105 Staging / 200 Production 同制品晋级（实施前须在业务项目复核前端构建期 `VITE_BASE_PATH` 写死问题）。

---

## V0.4-ops 运行透明化与人工介入

现有命令、工作流清单、修复预算与配置散列计算继续适用。旧配置缺少 `persist_session` 时沿用无状态运行，独立 QA 在编排和原生适配器两层拒绝持久会话。过程日志与人工指令独立于审批输入落盘，脱敏后才写入。人工暂停仅保留所属的隔离检出；续跑核对原候选，人工提交与开发、返修提交都进入 `StaticGating`。验证见回归测试，交付标签为 `fw-v0.4-ops`。

## V0.4-ux 轻量接入与本地交付

以 `fw-v0.4-ops.1` 为基线。QA 仍接收 JSON 提示词，结果优先严格解析，唯一匹配的 Markdown 围栏可作为回退。解析结果继续通过现有 Schema、身份、SHA、Build ID 和证据门禁。

本地交付和人工合前确认共用同一运行引用。显式本地分支和 GitLab MR 保留各自的核对要求。引用漂移后原验收失效并回到静态门禁，既有运行记录无需迁移。

`setup` 原子发布通过校验的无凭据配置，默认拒绝覆盖。`init --minimal` 保留既有业务配置和框架同步范围，完整 `init` 与显式请求路径继续适用。使用临时配置和合成回执验收，交付标签为 `fw-v0.4-ux`。

## 五、终审定稿确认

本 `v3.0-final` 已完整修补交叉审查指出的全部逻辑漏洞、阶段依赖与图表一致性问题，并原位保存于仓库 `docs/plans/2026-12-06-final-execution-plan-v3.md`。

随时告诉我 **“开始执行 V0.0”**（或点击卡片 **Proceed**），即刻进入 **V0.0 → Step 0.1** 正式施工。
