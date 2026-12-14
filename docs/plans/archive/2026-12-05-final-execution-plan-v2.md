# 通用多 Agent 自动化开发框架：最终架构蓝图与逐步骤实施方案（v2.0 全图解终审版）

> **版本**：Final Master Plan v2.0（2026-12-05 自审增强版）  
> **执行分支**：`codex/workflow-lightweight`（每完成一个阶段打轻量 tag：`fw-v0.0` ～ `fw-v0.4`，支持随时回退）  
> **历史保护**：旧框架完整保留在 `upstream-v0.3.2-workflow`（`0bea691`），只读备查，绝不删除历史。  
> **核心目标**：建成一套**模型零硬编码、跨项目一键复用、AI 推理与远程重计算分离、由确定性程序控制流转（模式 C）**的轻量级多 Agent 开发框架。

---

## 一、方案严格自审：提前堵住的 6 个关键工程隐患

在正式动工前，对前一版方案进行了反向挑刺审查，提前修正以下 **6 个若实施后才发现会返工的隐患**：

| 编号 | 发现的潜在隐患 | 修正后的定稿设计 |
| --- | --- | --- |
| **自审 1** | **后台自动测试污染开发者正在写代码的工作区**：人正在本地主目录用 Codex App 改新代码，若后台 `dispatch --once` 在同一目录执行 `git checkout <candidate_sha>` 跑独立测试，会直接报错或冲掉未保存修改。 | **强制工作区隔离**：主仓库目录永远只留给开发者交互使用；`dispatch --once` 或自动任务一律在独立的受管 `git worktree`（`.agent-runtime/worktrees/<task-id>/`）中检出指定 `candidate_sha` 运行，测完自动释放。 |
| **自审 2** | **SQLite 在首版并非刚需，且 Node 22 内置 `node:sqlite` 带有 `ExperimentalWarning`**：单机一次任务只有几十条状态事件，强绑 7 张关系表会让调试不直观，且实验性 API 跨小版本可能变动。 | **抽象 `StateStore` 接口，默认采用“原子 JSON + 追加式 JSONL + 目录锁”**：`.agent-runtime/runs/<runId>/state.json`（临时文件写完 `rename` 原子替换）+ `events.jsonl`，肉眼/编辑器可直接查看，**零数据库依赖**；将 `SqliteStateStore` 作为同一接口下的可选插件（仅在高频多项目队列时启用）。 |
| **自审 3** | **框架源码与业务项目混放风险**：若把框架的 `src/`、`node_modules/` 复制进 Go+Vue 业务项目，会严重污染业务仓库。 | **“引擎全局单装、规范按项目轻装”**：框架仓库在开发机全局编译链接一次（`npm link` 暴露 `agent-workflow` CLI）；业务项目通过 `agent-workflow init` **只拷入纯文本规范与 `.workflow/` 配置**，业务仓零框架代码污染。 |
| **自审 4** | **不同模型 CLI 的输入上下文拼装不一致**：若 Codex、ZCode（GLM）、Antigravity 各自随便拼提示词，切换模型时行为会漂移。 | **统一 `PromptBuilder` 上下文信封**：所有 Adapter 共享同一套信封组装逻辑，只传入：`[入口 Skill 路径] + [Router 命中的短参考路径] + [任务与批准设计路径] + [L1/L2 证据摘要] + [File-Out 输出 JSON 路径与 Schema]`。 |
| **自审 5** | **缺少“人工中途接手续跑（Escape Hatch）”**：当自动修复 2 轮熔断进入 `paused`，人手改 3 行修好后，如果只能从头重跑会非常痛苦。 | **支持人工接管续跑**：`agent-workflow submit --run <id> --commit <sha>` 允许人工修复后直接把新 SHA 注入当前运行链，记入 `actor: human`，无缝从 `self_check` 或 `independent_test` 续跑。 |
| **自审 6** | **Windows 与 macOS 命令脚本兼容差异**：业务项目在 Mac 与 Windows 双机协作时，`bash scripts/ci/*.sh` 在原生 Windows 可能找不到默认 shell。 | **双端命令解析与 `doctor` 预检**：`LocalExecutor` 在 Windows 自动探测 Git Bash 或支持 `.workflow/project.yaml` 按 `unix / win` 覆盖命令，`agent-workflow doctor` 提前校验脚本可执行性。 |

---

## 二、全景架构与六维配置设计（附架构图）

### 2.1 框架整体分层与跨项目复用架构图

```mermaid
flowchart TD
    subgraph USER["触发与协作入口（人机共用界面）"]
        GL["内网 GitLab（Issue 看板 / MR / 评论指令 / CI Artifacts）"]
        IDE["开发者交互终端 / IDE（Antigravity / Codex App / ZCode / Claude）"]
        SCHED["OS 定时任务（launchd / Task Scheduler / systemd）"]
    end

    subgraph ENGINE["全局单次安装的框架引擎（go-system-builder：Layer B 确定性控制面）"]
        CLI["统一 CLI（init / doctor / run / approve / submit / dispatch --once / resume / cancel）"]
        ORCH["Workflow Engine（唯一状态推进 / 门禁校验 / 预算熔断 / 崩溃恢复）"]
        RTR["双路由器：Design Router（深度+A/B/C+DDD）& Test Router（风险分层+4级加载）"]
        PB["统一 Prompt 信封构建器 + File-Out JSON 回收校验（ajv）"]
        STORE["StateStore 状态接口（默认：原子 JSON + JSONL + 租约锁；可选：SQLite）"]
        GUARD["安全命令拦截器（protected-commands.json）"]
    end

    subgraph ADAPTERS["可插拔双适配器层（模型与算力彻底解耦）"]
        AA["AgentAdapter（AI 推理）：Codex / Antigravity / ZCode-GLM / Claude / GenericCLI / Mock"]
        EA["ExecutionAdapter（重计算）：Local / SSH（如215脚本）/ GitLab CI Runner / Mock"]
    end

    subgraph PROJ["任意目标业务项目（通过 agent-workflow init 轻量化接入：Layer A）"]
        SYNC["框架同步区：.agents/skills（5+1入口）+ .agents/references（8份短参考）+ .claude/"]
        PCFG["业务配置区：.workflow/agents.yaml（自定义模型路由）+ .workflow/project.yaml（环境与脚本）"]
        PDOCS["业务文档区：docs/{architecture,design,plans,reports,solutions,rules}/"]
        WT["隔离运行区（忽略不入Git）：.agent-runtime/worktrees/ & runs/"]
    end

    GL <--> CLI
    IDE --> CLI
    IDE -.->|"不启动引擎也可直接读 Layer A 手工工作"| SYNC
    SCHED --> CLI
    CLI --> ORCH
    ORCH --> RTR
    ORCH --> PB
    ORCH <--> STORE
    ORCH --> GUARD
    PB --> AA
    ORCH --> EA
    PCFG --> ORCH
    AA --> SYNC
    AA --> PDOCS
    EA --> WT
```

### 2.2 每一层核心组件详细说明（谁在什么时候做什么）

1. **Layer A（纯文本共享规范层，装进每个业务项目）**
   - **是什么**：`AGENTS.md`（≤15 行底线）+ 5+1 个显式入口 Skill（`design / dev / test / fix / review / compound`）+ 8 份 30–60 行按需短参考 + 6 份标准 JSON Schema。
   - **什么时候用**：无论是你在 IDE 里手动和模型对话，还是由后台引擎自动调度，模型读取的都是这一份完全相同的规范。
2. **Layer B（模式 C 确定性编排层，全局安装为 `agent-workflow` 命令）**
   - **是什么**：≤5,000 行 TypeScript 编写的轻量控制程序（仅依赖纯 JS 的 `ajv` 和 `yaml`）。
   - **具体做什么**：管死所有“不能靠大模型自觉”的规则——检查设计是否已人工批准、检查前置任务 `depends_on` 是否完成、创建隔离 Worktree、执行真实测试命令看退出码、核对 40 位 `commit_sha` 与部署 `build_id`、强制校验必测验收项（AC）是否全覆盖、控制自动修复最多 2 轮熔断。
3. **双适配器与六维解耦配置（100% 零硬编码模型）**
   - **六维自由组合**：在 `.workflow/agents.yaml` 与 `.workflow/project.yaml` 中，每个阶段（包括交互设计、开发、自测、独立 QA、修复、审查）都可以独立指定：
     `Model（任意模型）` × `Runtime（codex / agy / zcode / claude / generic-cli）` × `Agent Host（本地 / 获准远端）` × `Tool Profile（允许工具集）` × `Execution Target（本地 / 215 SSH / GitLab Runner）` × `Environment（隔离测试 / 105 Staging / 200 生产）`。
   - **切换成本为零**：想把设计从 Gemini 换成 Claude，或把测试从 ZCode（GLM）换成其他模型，只改 1 行 YAML（或在 GitLab 评论写 `/agent test profile=xxx`），不动任何框架代码。

### 2.3 关于状态存储（`StateStore` 与 SQLite）的清晰定位

> **直接回答你的疑问：SQLite 不是强制必选项！**

- **它原本扮演什么角色**：仅在启用 **Layer B 自动调度（如后台定时跑 `dispatch --once`）** 时，用来在本地记录“哪条 GitLab 评论已经处理过（防重复调模型）”、“当前跑到哪一步了”、“已经自动返修几轮了（防重启后无限循环）”、“哪个任务正在占用隔离工作区（租约锁）”。**如果你只是在 IDE 里手动调 Skill，完全用不到它。**
- **为什么首版推荐默认用“原子 JSON + JSONL 文件存储”，把 SQLite 降为可选实现**：
  1. 单机跑任务每次只有十几条状态记录，用 `.agent-runtime/runs/<runId>/state.json`（写临时文件再原子 `rename`）+ `events.jsonl` 追加日志 + 目录锁，已经能 100% 满足幂等、恢复和互斥需求；
  2. 纯文本 JSON 打开文件夹就能直接看懂、排障极快，还能避开 Node 22 `node:sqlite` 的实验性 API 警告；
  3. 我们在代码里定义统一的 `StateStore` 接口（仅 6 个方法）：V0.1–V0.4 默认内置零依赖的 **`FileStateStore`**；未来只有当你在一台中心调度机上高频并发跑几十个项目、需要复杂跨项目 SQL 统计时，才按需切换 `SqliteStateStore`。

---

## 三、核心工作流、状态机与全链路时序图

### 3.1 主工作流一：系统与模块设计流程（`system-design`）

说明：把模糊想法变成可开发、可测试的确定性基线；小改动自动走短路径，高风险自动升格。

```mermaid
flowchart TD
    S0["输入：新系统构想 / 模块需求 / 原型初稿"] --> S1["Step 1：读取现有代码、架构与复利经验库 docs/solutions/"]
    S1 --> S2{"Step 2：任务深度与风险判定"}
    S2 -->|"明确小 Bug"| TO_FIX["直达 project-fix（跳过重设计）"]
    S2 -->|"简单低风险小改动"| TO_SHORT["在 Issue 写清验收项 -> 直达 project-dev"]
    S2 -->|"新系统 / 新模块 / 跨层或高风险（金额/权限/并发/迁移）"| S3["Step 3：需求发散并标注四态（confirmed / assumed / open / out_of_scope）"]
    S3 --> S4["Step 4：Design Router 选架构档位（simple / lightweight-ddd / advanced）并多选分线"]
    S4 --> TA["分线 A：对象关系 / CTA 角色权限矩阵 / 三层字段校验"]
    S4 --> TB["分线 B：业务事件流 / 状态三分法 / 事务幂等与异常补偿"]
    S4 --> TC["分线 C：操作频率负荷聚类 / 页面范式 / 空态错误并发状态"]
    TA --> S5["Step 5：跨分线融合 + 真实系统接缝核对（数据源 / 持久化作用域 / 刷新重读 / 历史兼容）"]
    TB --> S5
    TC --> S5
    S5 --> S6["Step 6：按需生成静态/可交互原型（标注模拟数据与真实接口映射）"]
    S5 --> S7["Step 7：Design-to-Test 从业务规则直接导出 AC 验收标准与测试预言"]
    S6 --> S8["Step 8：按风险裁剪完备性自审（程序检引用 + AI 检语义冲突）"]
    S7 --> S8
    S8 --> S9{"Step 9：人工确认设计基线"}
    S9 -->|"打回调整"| S5
    S9 -->|"批准（绑定文档 Git SHA）"| S10["Step 10：幂等拆分可独立验收任务 + depends_on 依赖 -> 同步至 GitLab Issue"]
```

### 3.2 主工作流二：功能交付、独立测试与四分流闭环（`feature-delivery`）

说明：开发必须自测；独立 QA 在隔离 Worktree 与新会话运行；严格区分产品 Bug、设计缺失、环境阻塞与证据不足。

```mermaid
flowchart TD
    D0["待开发 GitLab Issue（前置 depends_on 已完成）"] --> D1["Step 1：校验设计批准 SHA 有效 + 分配隔离 Worktree 租约"]
    D1 -->|"设计未批或已过期"| BACK_DESIGN["拦截：回流 project-design 确认基线"]
    D1 -->|"校验通过"| D2["Step 2：调用开发 Profile（可配置任意模型）全栈实现功能与必要测试"]
    D2 --> D3["Step 3：ExecutionAdapter 执行确定性开发自测（本地轻量 或 远程 215 脚本/CI）"]
    D3 -->|"自测失败 & 自修未超1次"| D2
    D3 -->|"环境不可达或自修超限"| PAUSE["Paused 暂停态：记录证据并通知人工（绝不盲改业务代码）"]
    D3 -->|"自测真实退出码 = 0"| D4["Step 4：固定完整 40位 commit_sha + 生成 Handoff + 发布 /agent test"]
    D4 --> D5["Step 5：准备隔离测试环境 + 核对实际运行 Build ID 与 commit_sha 一致"]
    D5 -->|"版本漂移或环境启动失败"| PAUSE
    D5 -->|"环境与版本核对通过"| D6["Step 6：新会话启动 QA Profile（如 ZCode-GLM 或任意异构模型）"]
    D6 --> D7["Step 7：Test Router 按风险跑测 + L1->L4 渐进读证据 + 可选视觉比对原型"]
    D7 --> D8{"Step 8：Acceptance Gate 程序硬校验"}
    D8 -->|"passed（必测AC全过且证据真实存在）"| D9["Step 9：回写通过报告 -> 人工审核合并 MR"]
    D8 -->|"failed: product_defect & 累计返修 < 2轮"| FIX["Step 10：调用修复 Profile 复现定位 + 最小修复 + 补回归用例"]
    FIX --> D3
    D8 -->|"failed: design_defect（规则冲突或缺失）"| BACK_DESIGN
    D8 -->|"blocked / inconclusive / 返修达2轮上限"| PAUSE
    D9 --> D10["Step 11：合并后按集成 SHA 构建不可变制品 -> 105 Staging 验收 -> 人工批准上 200"]
    D10 --> D11["可选 Step 12：project-compound 提炼 1 页踩坑经验入 docs/solutions/"]
```

### 3.3 确定性任务运行状态机图（`stateDiagram-v2`）

说明：所有状态跃迁仅由 `Workflow Engine` 唯一函数触发并落盘记录，任何崩溃恢复都从上一个确定检查点续跑。

```mermaid
stateDiagram-v2
    [*] --> Pending
    Pending --> Designing: run design
    Designing --> AwaitingDesignApproval: 设计与AC生成完毕
    AwaitingDesignApproval --> Designing: 人工要求修改
    AwaitingDesignApproval --> ReadyForDev: approve（锁死文档SHA）
    Pending --> ReadyForDev: 已有批准基线或简单任务

    ReadyForDev --> Developing: 依赖满足 & 获取租约
    Developing --> SelfChecking: 代码实现完成
    SelfChecking --> Developing: 自测失败（有界自修<=1次）
    SelfChecking --> ReadyForTest: 自测退出码0 & 生成40位SHA交接包
    SelfChecking --> Paused: 环境故障或自修超限

    ReadyForTest --> Testing: dispatch --once 或 run test（隔离Worktree + 新会话）
    Testing --> AwaitingMerge: Gate校验 passed
    Testing --> Fixing: failed(product_defect) 且 fix_round < 2
    Testing --> Designing: failed(design_defect) 规则缺失回流
    Testing --> Paused: blocked / inconclusive / fix_round >= 2

    Fixing --> SelfChecking: 修复提交产生新 commit_sha
    Paused --> SelfChecking: 人工接管 submit 新 commit_sha
    Paused --> Testing: 环境恢复后 resume 重测
    Paused --> Cancelled: cancel（清理进程树与租约）

    AwaitingMerge --> StagingVerify: 人工合并 MR 触发集成构建
    AwaitingMerge --> Done: 无需 Staging 的任务人工关单
    StagingVerify --> Done: Staging/UAT 通过（生产发布另走独立人工审批）
```

### 3.4 本地自定义模型 + 远程算力机 + GitLab 全链路交互时序图

说明：展示每一步消息、代码、计算和报告是如何在不同节点间精确流转的。

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户（架构确认 / 看板管理）
    participant DesignAI as 设计 Profile（如 Antigravity/自定义模型）
    participant DevAI as 开发 Profile（如 Codex/自定义模型）
    participant GL as 内网 GitLab（Issue / MR / Pipeline）
    participant Remote as 远程算力机 215（Runner 或 SSH 脚本，无海外模型）
    participant Disp as 本地 Dispatcher（dispatch --once）
    participant QAAI as 独立 QA Profile（如 ZCode-GLM/自定义模型）

    User->>DesignAI: 提出需求，交互收敛方案、原型接缝与 AC
    DesignAI->>GL: 提交 docs/plans/ 设计文档与任务拆分 Issue
    User->>GL: 人工确认批准（锁定设计文档 Git SHA，置 stage:ready-dev）

    User->>DevAI: 在主工作区按 project-dev 实现功能
    DevAI->>GL: Git push 任务分支（完整 40位 candidate_sha）并建 MR
    GL->>Remote: 触发构建与重测试（或由 SSHExecutor 调同一 remote-verify.sh）
    Remote->>Remote: 检出精确 SHA -> Go/Vue构建 -> 隔离MySQL集成 -> 固定Playwright E2E
    Remote->>GL: 上传真实退出码、测试摘要、失败日志、截图与 Trace 到 Artifacts

    DevAI->>GL: 确认自测通过，发提测评论 /agent test profile=qa-default
    Disp->>GL: 定时轮询读取新评论（校验 note_id 未处理 & 非机器自回写）
    Disp->>Disp: 在 .agent-runtime/worktrees/ 创建隔离工作区检出 candidate_sha
    Disp->>GL: 按精确 Job ID 拉取 L1 摘要与 L2 失败片段（不拉全量巨型日志）
    Disp->>QAAI: 组装标准 Prompt 信封，新会话启动独立 QA
    QAAI->>QAAI: 对照批准设计基线审查覆盖度 + 按需读 L3 截图做视觉检查
    opt 发现边界漏测需补跑
        QAAI->>Disp: 请求执行已注册的白名单补测脚本/Job
        Disp->>Remote: 按同一 candidate_sha 触发补测并取回证据
    end
    QAAI->>Disp: 将结构化结论写入 File-Out JSON 文件
    Disp->>Disp: Acceptance Gate 强校验 Schema、SHA、Build ID 与必测 AC
    Disp->>GL: 回写带防自激标记的报告评论，流转标签（ready-merge / rework / blocked）
    User->>GL: 看板审阅报告，人工点击 Merge MR
```

---

## 四、文档管理与交付物治理规范（彻底理清放 `docs/` 还是放 GitLab）

这是保证框架仓库和所有接入的业务项目长期干净、不堆积垃圾文件的核心制度。

### 4.1 黄金分流图：一份内容到底该放哪？

```mermaid
flowchart TD
    IN["产生一份新文档 / 数据 / 报告 / 产物"] --> Q1{"它是否需要跨任务长期生效，供后续代码和模型反复查阅？"}
    Q1 -->|"是（长期知识资产）"| GIT_DOCS["放入仓库 docs/ 并随 Git 提交"]
    Q1 -->|"否（单次任务过程或运行产物）"| Q2{"它是否是给人或下棒模型看的任务结论 / 交接摘要？"}
    Q2 -->|"是（单次交付记录）"| GITLAB_ISSUE["直接写入 GitLab Issue / MR 描述或评论"]
    Q2 -->|"否（大体积机器证据或内部运行态）"| Q3{"是否需要跨机器共享或留作交付凭证？"}
    Q3 -->|"是（构建包/截图/Trace/测试XML）"| GITLAB_ART["上传至 GitLab CI Job Artifacts（设保留期，评论贴链接）"]
    Q3 -->|"否（锁/重试计数/临时缓存）"| LOCAL_IGN["放入本地忽略目录 .agent-runtime/ 或 output/（严禁入Git）"]

    GIT_DOCS --> D_SUB["细分：architecture（架构）/ design（UI规范）/ rules（规则）/ solutions（踩坑复利）/ plans（仅跨模块大方案）"]
```

### 4.2 框架仓库自身（`go-system-builder`）的文档收口方案

目前 `go-system-builder/docs/plans/` 下有 4 个演进过程中的方案文件。在 V0.0 第一步按以下结构彻底规整：

```text
go-system-builder/docs/
├── architecture/
│   └── framework-blueprint.md          # 【唯一现行架构蓝图】以后对框架做补充完善，直接更新这一份权威文档！
├── decisions/
│   └── ADR-001-core-decisions.md       # 【重大决策记录】后续新增或修改技术决策在此追加短 ADR
├── capability-matrix.md                # 【实测能力表】本机 CLI、Node、215、GitLab 真实探针结果
├── knowledge/
│   └── design-methodology/             # 【按需参考书架】6份设计方法论精简归档（永不自动塞进模型上下文）
└── plans/
    ├── active-v0-execution-plan.md     # 【唯一当前施工单】本实施方案与里程碑勾选状态
    └── archive/                        # 【历史过程归档】后续模型默认不读，保持历史可追溯
        ├── lightweight-framework-plan.md
        ├── 2026-12-03-multi-agent-lightweight-design-recommendations.md
        ├── 2026-12-03-mode-c-architecture-audit-and-refactor-plan.md
        └── 2026-12-04-unified-agent-framework-master-plan.md
```

- **后续如果对框架有补充或完善放哪里？**
  - 改架构/加能力 → 更新 `docs/architecture/framework-blueprint.md`（有重大取舍补一条 `docs/decisions/ADR-xxx.md`）；
  - 施工进度/阶段验收摘要 → 更新 `docs/plans/active-v0-execution-plan.md` 对应里程碑小节；
  - **不再每次讨论都新建一个按日期命名的巨型 plan 文件**，彻底杜绝多份方案口径打架。

### 4.3 接入任意业务项目（如 `sample-business` / 新 ERP）时的产出归属表

| 产出物 | 放在业务项目 `docs/`（入 Git） | 放在 GitLab（Issue / MR / Artifacts） | 放在本地忽略区（`.agent-runtime/`） |
| --- | --- | --- | --- |
| 系统架构、模块边界、限界上下文 | ✅ `docs/architecture/` | ❌ | ❌ |
| UI 规范索引（可运行原型留 `web/prototypes/`） | ✅ `docs/design/` | ❌ | ❌ |
| **跨模块/高风险大功能**的设计方案 | ✅ `docs/plans/YYYY-MM-DD-<topic>.md` | 🔗 Issue 顶部 `plan_ref` 填路径链接 | ❌ |
| **普通单点功能 / 日常 Bug** 的需求与验收项 | ❌ **不建文件** | ✅ 直接写进 **GitLab Issue 正文** | ❌ |
| 开发提测交接包、独立 QA 测试报告、代码审查结论 | ❌（仅里程碑大复盘才归档 `docs/reports/`） | ✅ 直接回写 **GitLab Issue / MR 评论** | 本地留当次 JSON 快照 |
| Playwright 截图、Trace、JUnit XML、构建包 | ❌ **严禁入 Git** | ✅ **GitLab CI Artifacts**（评论附链接） | 本地跑时放 `output/` |
| 修完典型坑后的防回归经验沉淀 | ✅ `docs/solutions/<topic>.md`（≤1 页） | 🔗 关单评论顺手贴链接 | ❌ |
| 阶段流转状态、评论去重记录、Worktree 锁、返修计数 | ❌ **严禁入 Git** | 仅投影为 `stage:*` 看板标签 | ✅ `.agent-runtime/` |

---

## 五、逐阶段施工路线与硬验收清单（V0.0 → V0.4）

```mermaid
flowchart LR
    M0["V0.0 目录清理 + 文档收口 + Layer A 8份短参考 + CLI探针"] --> M1["V0.1 TS骨架 + 6份Schema + 双Adapter(含ZCode/GenericCLI) + init命令"]
    M1 --> M2["V0.2 双主工作流 + Prompt信封 + 隔离Worktree + Develop->Test闭环"]
    M2 --> M3["V0.3 FileStateStore原子状态/租约/恢复 + 10项零Token故障注入全绿"]
    M3 --> M4["V0.4 GitLab API接入 + /agent评论防自激 + 215脚本与Runner闭环"]
```

### 阶段 V0.0：目录清理、文档规整、Layer A 补全与环境探针（预计 1–2 天）
1. **清理幽灵目录**：删除根目录下 8 个仅残留 `.DS_Store` 的空目录（`blueprint/`、`internal/`、`skills/`、`tests/`、`tools/`、`docs/design/`、`docs/examples/`、`docs/reports/`）。
2. **文档按第 4.2 节收口**：建立 `docs/architecture/framework-blueprint.md`、`docs/plans/active-v0-execution-plan.md`，并将现有 4 份历史过程文档移入 `docs/plans/archive/`。
3. **补全 Layer A 共享资产**：
   - 升级 `project-design`（深度分级 + 四态标记 + Design Router + Design-to-Test）与 `project-test`（Test Router + 4 级证据加载 + 五态四分流）；新增 `project-compound`（双宿主入口）；
   - 补齐 `.agents/references/` 下全部 8 份短参考（`cross-layer-verification`、`design-router-and-tracks`、`domain-modeling`、`state-machine-and-events`、`database-change`、`security-review`、`ui-prototype-seam`、`gitlab-board-handoff`、`remote-ci-execution` 合并精炼为 8 份）；
   - 从 `0bea691` 提取 `config/protected-commands.json`；新增 `templates/gitlab/` 与 `templates/ci/remote-verify.sh`；更新 `.gitignore` 与 `README.md`。
4. **实测探针**：只读探测本机 `codex`、`agy`、`claude` 的非交互参数与版本，记录 `zcode` 自定义路径接口要求及内网 GitLab/Runner 核实状态，输出 `docs/capability-matrix.md`。
- **V0.0 验收门禁**：所有链接、禁用隐式调用元数据、`git diff --check`、零旧 Hook 残留检查全绿 → 提交并打 tag `fw-v0.0`。

### 阶段 V0.1：契约 Schema、双适配器（零硬编码模型）与 `init` 脚手架（预计 3–4 天）
1. **TS 极简工程**：Node ≥22 + TypeScript，运行时仅依赖 `ajv`、`ajv-formats`、`yaml`（零 C++ 编译依赖），测试用 `node:test`。
2. **6 份标准 JSON Schema + 校验器**：`task`、`agent-config`（6 维配置，所有阶段模型可自定义）、`workflow`、`handoff`、`environment`、`result`。
3. **多项目接入器**：实现 `agent-workflow init <dir> [--sync] [--dry-run]`，严格只更新框架同步区，保护业务项目 `.workflow/` 与 `AGENTS.md`。
4. **统一 `PromptBuilder` + 双适配器**：
   - `AgentAdapter`：`MockAdapter`、`CodexAdapter`、`AntigravityAdapter`、`ClaudeAdapter`、`ZCodeAdapter`（GLM 官方 CLI，支持配置任意路径与任意模型 ID）、`GenericCliAdapter`（YAML 模板接入任意未来新 CLI）；全部支持跨平台杀进程树、日志脱敏与 File-Out JSON 回收；
   - `ExecutionAdapter`：`MockExecutionAdapter`、`LocalExecutor`（含 Windows/Mac 脚本兼容解析）、`SSHExecutor`（调用远程标准脚本）。
5. **虚构验证项目**：建立 `examples/demo-receipt-app/`（含金额并发不变量、单测与固定 Playwright 用例，零公司数据）及 CLI（`doctor / validate / init / run`）。
- **V0.1 验收门禁**：Schema 正反单测全绿；`init` 安全同步单测全绿；`doctor` 准确报告本机 CLI；显式授权跑通 2 个本地原生 CLI 返回合法结构化结果；改 YAML 切换模型零代码改动 → 打 tag `fw-v0.1`。

### 阶段 V0.2：双主工作流、隔离 Worktree 与 `Develop → Test` 闭环（预计 4–5 天）
1. **核心控制组件**：`Design Router & Test Router`、`protected-commands.json` 命令拦截、4 步环境契约与 Build ID 核对、`LocalTaskBackend`（含 `depends_on` DAG 无环与完成校验）。
2. **隔离 Worktree 管理器**：实现 `src/integrations/worktree.ts`，确保自动任务与 `dispatch --once` 永远在 `.agent-runtime/worktrees/<task-id>/` 隔离运行，绝不触碰开发者主工作区。
3. **两条主工作流与人工接管**：
   - `system-design` + `approve`（锁死设计文档 Git SHA，文档变更自动令旧审批失效）；
   - `feature-delivery` + 单入口 `develop / submit / test / fix / review / compound`（含人工接管 `submit` 续跑 + 每次运行生成 `run-summary.md` 指标卡）+ 本地 `dispatch --once`。
- **V0.2 验收门禁**：在 `examples/demo-receipt-app/` 跑通：① 简单改动走短路径、高风险改动升格；② 未审批禁入开发；③ 主工作区保留未提交草稿时，`dispatch --once` 在隔离 Worktree 安全完成独立 QA 且主工作区毫发无损；④ 产品缺陷自动 `fix` 闭环、设计缺失自动回流 `design`；⑤ 人工 `submit` 接管续跑成功 → 打 tag `fw-v0.2`。

### 阶段 V0.3：原子状态存储、租约恢复与 10 项零 Token 故障注入验收（预计 3–4 天）
1. **`StateStore` 接口与默认 `FileStateStore`**：实现跨平台原子 JSON 状态写入（`write temp + rename`）、追加式 `events.jsonl`、跨重启持久化的返修计数器、`note_id` 幂等索引、带 `fencing_token` 与心跳的工作区租约锁（可选预留 `SqliteStateStore` 扩展点）。
2. **生命周期控制**：完善 `status`、`cancel`（杀进程树并释放租约）、`resume`（崩溃或断线重启后先核对本地进程与远程 Job 状态，复用有效产物，绝不重复提交或重复触发）。
3. **10 项零 Token 故障注入自动化测试**（<15 秒跑完）：
   - ① 退出码 0 缺必测 AC / 非法 JSON → `inconclusive`；② 代码漂移 / Build ID 不符 → 拒用旧报告；③ 环境/额度故障 → `blocked` 不改代码；④ 跨进程重启连续 2 轮失败 → 精准熔断 `paused`；⑤ 并发重复触发 → 租约互斥无双写；⑥ 超时/`cancel` → 孙进程全杀且迟到结果被 `fencing_token` 拒绝；⑦ 写完报告未推进状态崩溃 → `resume` 不重复副作用；⑧ 远程 Job 触发后断线重启 → 先对账不重发；⑨ 同一 `note_id` 重复轮询 → 幂等跳过；⑩ 单账号回写评论与代码块 `/agent test` → 防自激零误触。
- **V0.3 验收门禁**：全量单测 + 10 项故障注入连续运行 3 遍 100% 通过，`src/` 核心非测试代码 ≤5,000 行 → 打 tag `fw-v0.3`。

### 阶段 V0.4：GitLab 实战接入、远程 `215` 计算闭环与 ZCode 联调（预计 4–5 天）
1. **`GitLabTaskBackend` + `/agent` 评论解析器**：读写 Issue 顶部 YAML 交接头与 `stage:*` 标签，解析 `/agent <entry> [profile=xxx]`，带机器防自激标记回写简洁报告评论。
2. **`GitLabCIExecutor`**：按精确 `pipeline_id / job_id` 查状态并按 L1→L3 分层拉取 Artifacts；与 `SSHExecutor` 共用业务项目同一套 `scripts/ci/*.sh`。
3. **定时调度模板与隔离仓实战**：提供 macOS `launchd` / Windows Task Scheduler / Linux `systemd` 模板；在隔离测试 GitLab 仓库跑通“本地开发 → 远程重计算 → `/agent test` → `dispatch --once` → 独立 QA（含 ZCode/GLM 实测）→ 报告回写”。
- **V0.4 验收门禁**：隔离 GitLab 仓库全链路实跑通过，`SSHExecutor` 与 `GitLabCIExecutor` 切换零脚本改动 → 打 tag `fw-v0.4`。

---

## 六、开工前最终确认点

审阅本 v2.0 终稿后，请确认以下 3 点无误，我们即刻按 **V0.0** 第一步动手：
1. **状态存储方案**：同意采用 **`StateStore` 抽象接口 + 默认零依赖原子 JSON/JSONL 文件存储（SQLite 仅作未来高频队列可选插件）** 吗？
2. **文档与交付治理**：同意按第 4.2 节将框架 `docs/` 收口为“1 份现行蓝图 + 1 份当前施工单 + `archive/` 历史归档”，并按第 4.1/4.3 节区分 Git `docs/` 与 GitLab 交付物吗？
3. **6 项自审补丁（尤其是自动测试强制走隔离 Worktree 保护本地在编代码、引擎全局单装 + `agent-workflow init` 轻接入业务项目）** 是否符合你的预期？
