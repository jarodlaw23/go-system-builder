# FW v0.5 通用多 Agent 框架演进总方案与审查基线（草案）

> **状态**：草案待架构审查（仅用于规划、审视正收益与跨项目通用性；任何单批实施前须单独落盘 `docs/plans/fw-v0.4.xx.md`、过物理只读审查并获用户确认，随后经 `agent-workflow` 隔离交付与独立 QA 验收）。
> **规划起点**：`go-system-builder` `codex/workflow-lightweight` @ `94789ceacaf41102f563f5083dcd917a98f50fe1`（已含 `FW-0422` + `FW-0423` + `FW-0424`；`src/` 非测试 TS 约 11,739 行，运行依赖保持 `ajv`、`ajv-formats`、`yaml` 三项）。
> **定位目标**：在 100% 守住 [ADR-001](../decisions/ADR-001-core-decisions.md) 与 [ADR-002](../decisions/ADR-002-ux-and-runtime-evolutions.md) 模式 C 确定性安全护城河的前提下，把框架从“深度适配单仓 GitLab 的强校验引擎”演进为**不降质量却快 2～3 倍、低摩擦跨项目通用、无人值守更稳、与 Orca/GitHub 生态做安全加法**的 `v0.5.0` 通用工程底座。

---

## 一、实证基线与痛点来源（绝不拍脑袋）

### 1.1 `hkbcs` 全量 78 次实战运行复盘（2026-12-11 ~ 2026-12-23）

数据来源：`/Users/ljw/project/hkbcs-admin-go/hkbcs-admin-go/.agent-runtime/runs/` 全量 78 个 UUID 交付目录 + `~/.orca/bots/hkbcs/MEMORY.md`。

| 维度 | 实测数据 | 关键洞察 |
| --- | --- | --- |
| 任务与运行量 | 48 个唯一 `plan_key` / 78 次交付运行（48 `Done`、24 `Cancelled`、6 条 12/14–17 遗留 `Paused`） | 20/48 任务（41.7%）需 2～6 轮运行；34/48 `Done` 一次过，14/48 含中途暂停或返修 |
| 阶段纯 AI 耗时 | QA `test`: 91 次 / **23.6h**（均 15.5m）<br>Dev `develop`: 63 次 / **23.3h**（均 22.2m）<br>Fix `fix`: 13 次 / **2.1h**（均 9.5m） | QA 总耗时已超过开发；自动返修触发率低且单次快 |
| 按深度 QA 均耗时 | `quick_change` **17.9m** > `module` **15.7m** > `feature` **15.6m** > `bug_fix` **15.1m** | 严重倒挂：轻任务与重模块共用一套无边界探索 QA 流水线 |
| 任务深度构成 | `bug_fix`（41）+ `quick_change`（6）= **60.3%**（47/78） | 六成以上为中轻单，却承受与核心金融模块同等重型开销 |
| QA 模型行为 | `glm-5.4 (max)` 75 次：均 **17.7m**、均输出 **75,417 tokens**、均缓存 **6.5M**<br>`claude:opus` 14 次：均 **5.9m** | 无收敛策略时，高档位只读 QA 存在过度全库探索 |
| 固定检查回执量 | 69 次运行共产生 **447 份** `fixed-client-*` 回执（均 **6.5 条/单**；`bug_fix` 最高 15 条，`quick_change` 10 条） | `gitlab-ci` 逐命令起独立冷 Pipeline，每单重复克隆与冷编译 |
| `FW-0423/0424` 实战验证 | Issue #101（`b09ac7af`，2026-12-23 19:54 合并）命中 `PausedDesign` 后原地续跑，二次开发仅 6.8m（原 15.7m），QA 报告去套话直接输出缺口 | 证明 `PausedDesign` 废单与 QA 套话截断问题已获实证闭环 |

### 1.2 现存尚未解决的 6 类结构性缺口（结合 `hkbcs` + `platform` + `workflow-demo`）

1. **执行层忽视风险分档**：`src/engine/router.ts` 已计算 `depth` 与 `riskLevel (low/medium/high)`，但 `src/config/loader.ts` 与 `src/engine/runner-delivery.ts` 从未消费风险分档，导致 60% 的轻单承受重型 QA 与全量检查。
2. **廉价配置/契约错误晚暴露**：
   - `src/cli/workflows.ts` 的 `deriveDeliveryRecipe`（`local` 分支）对 AC 中引用了不存在的检查命令会**静默过滤**而非在 `approve` 时硬报错；
   - `gitlab-ci`/`ssh` 目标缺少可选命令白名单与环境能力声明，漏配命令或撞仓库守卫（如 `flat-root-guard`）往往在跑完 30～40 分钟开发+CI 后才由 QA 判 `inconclusive`/`design_defect`（历史废单 `5dbefe95`、`088fe239`、`79a598e9`、`dead79ce`、`644676b8`、`94545b62`）。
3. **串行排队 + 逐命令冷 CI**：`src/cli/gitlab.ts` 的 `--drain` 严格单轨串行；`src/executors/gitlab-ci.ts` 每条命令触发独立 Pipeline，缺乏单 Pipeline 批跑多命令能力。
4. **无人值守恢复短板**：通道额度耗尽/429（`d9ec88fe` 等 4 单）无受控备用切换；返修定位到写域外根因（`0155bdc9`、`3456cc5f`）无法结构化升级，直接撞 `Fix must produce a new candidate SHA`；历史遗留 `Paused` 运行无清理入口；多单连续构建缺少磁盘空间预检（踩过 `ENOSPC`）。
5. **跨项目通用性断层**：
   - 看板队列与原子合并强绑定 `GitLabTaskBackend`（1,203 行），`LocalTaskBackend`（168 行）无 `next --drain` / 列表操作，**完全缺少 GitHub Issues/PR 后端**；
   - `src/cli/init.ts` 仅探测 `go.mod` / `package.json`，不识 Python/Rust/Makefile/Monorepo；`worktree.ts` 不支持声明式共享软链/文件拷贝，迫使 `hkbcs/.workflow/project.yaml` 手写 ~120 行内联 Node 胶水脚本。
6. **UI 与导出文档“假通过”盲区**：`hkbcs/MEMORY.md` 连续 4 次纠偏均指向“HTTP 200 / 单测通过，但页面布局截断或导出 DOCX 表体为空”，框架缺少通用的 L3 产物/视觉结构化验收契约。

---

## 二、铁律与不可退让的架构红线（审查基准）

任何提案若触发以下任一红线，**必须修改方案或直接否决**：

1. **模式 C 确定性安全零退化**：状态推进、写域校验、`StaticGating`、删测/跳测红线（`exit 2`）、物理只读 QA（`['Read','Glob','Grep']` + `persist_session: false`）、回执封存与 `request_id`/`candidate_sha`/`build_id` 强绑定严禁弱化。
2. **绝不向通用框架渗漏单项目业务逻辑**：任何 `hkbcs` 特有字段、目录名、215 私有路径或脚本名均不得写死进框架代码，必须抽象为通用的配置协议。
3. **不盲降高风险质量**：涉及金额、权限、租户、并发、数据库迁移、跨模块架构的任务保持高配深度验证；绝不新增 `passed_with_advisories` 等软放行状态。
4. **零新增重量级外部运行依赖**：核心引擎运行依赖继续严控为 `ajv`、`ajv-formats`、`yaml` 三项纯 JS 包；不引入数据库守护进程或平台绑定脚本。
5. **严控复杂度与代码膨胀**：`src/` 已达 11,739 行（`workflows.ts` 1,348 行、`gitlab.ts` 1,203 行、`runner-delivery.ts` 908 行）。每项新能力须证明**净正收益 > 长期维护成本**，并结合特性演进逐步拆分巨石文件，避免“功能堆砌变重”。
6. **授权与配置指纹一致性**：保持 `config_hash` 与显式授权边界清晰，禁止未经用户声明的静默付费切换或绕过审批。

---

## 三、待审查的 8 项核心升级提案（分 4 批演进草案）

### 批次 1：`FW-0425` — 风险分层提速、左移防废单与批处理 CI（P0）

#### 提案 1：风险分层执行引擎（Tiered Delivery + 两段式 QA 收敛）
- **目标**：消费 `routeDesign`/`routeTest` 已算出的 `depth` 与 `riskLevel (low/medium/high)`，在不降高风险质量前提下压缩 60% 轻中任务耗时。
- **拟改动点**：
  - `contracts/agent-config.schema.json` + `src/config/loader.ts`：支持可选的 `risk_overrides`（或 `profiles.<role>.effort_by_risk` / `qa_by_risk`），仅在项目显式配置时生效；未配置时 100% 保持现行行为；
  - `src/cli/workflows.ts` + `src/engine/prompt-builder.ts`：QA 提示词升级为明确的两段式收敛指令（Step 1：先逐项核对 `candidate_audit` Diff、AC 与封存回执契约符合度；Step 2：若为 `high` 风险或 Step 1 发现疑点再做跨文件与安全深查；`low` 风险且 Step 1 无异常立即收敛输出，禁止无意义泛读无关目录）。
- **待审查质疑点**：
  - `config_hash` 在 run 级固定，按任务风险派生 effort/profile 是否破坏既有 `config_hash` / `override.json` / `role show` 的透明度与可复现性？
  - 提示词级“两段式收敛”对 GLM-5.4 `max` 实际降噪效果有多大？是否需要配合适配器的 `--max-turns` 或预算上限，还是会有误截断真 Bug 的风险？

#### 提案 2：确定性“左移预检引擎”（Approve 闭合校验 + 极速 `static_guards` + 磁盘预检）
- **目标**：把原本在第 30～40 分钟才炸的廉价错误左移到第 2 秒拦截。
- **拟改动点**：
  - `approve` / `deriveDeliveryRecipe`（`src/cli/workflows.ts` + `src/integrations/task-backend.ts`）：
    1. 修复 `local` 目标静默丢弃未知 `ac.command` 的现存 Bug，改为硬报错；
    2. 允许 `gitlab-ci`/`ssh` 目标可选声明 `known_commands: string[]`（或校验列表），声明时 `approve` 即硬校验每个 `ac.command` 存在；
    3. 当 `required: true` 的 AC 既未绑定 `command` 也未标明人工/非命令验收方式时给出清晰告警或阻断策略（需审查默认严格度，避免误伤旧任务/单测！）；
  - `StaticGating`（`src/engine/gates.ts` + `src/engine/runner-delivery.ts`）：支持在 `project.yaml` 的本地目标中声明 `static_guards: [cmdId, ...]`（秒级无副作用检查，如平铺守卫/lint/格式校验），在 `StaticGating` 后、`SelfChecking`/推送远端之前执行，失败直接按普通错误打回开发或暂停；
  - 磁盘空间预检：启动隔离交付或 `doctor` 时检查 `.agent-runtime` 与 `os.tmpdir()` 可用空间（如 `< 2 GiB` 提前告警/阻断，防 `ENOSPC`）。
- **待审查质疑点**：
  - `static_guards` 放在 `StaticGating` 与直接把命令列在 `self-check`（或新增 `self_check_commands` 数组）相比，哪种更简洁、不会在状态机引入新隐式状态？
  - `static_guards` 属于执行本地不可信代码吗？在 `candidateSha` 上跑 `static_guards` 会不会破坏 `StaticGating` 原本“纯静态零代码执行”的安全边界？**（高危架构问题，务必重点审查！）**

#### 提案 3：GitLab CI 可选单 Pipeline 批跑多检查（`batch_mode`）
- **目标**：将单任务 5～9 次冷启动 GitLab Pipeline 合并为 1 次 Pipeline、仍产出每条命令独立的封存回执。
- **拟改动点**：
  - `src/executors/gitlab-ci.ts` + `contracts/agent-config.schema.json`：给 `gitlab-ci` 目标新增可选 `batch_mode: true`（默认 `false` 完全向后兼容）；
  - 启用时向远端传入 `VERIFY_COMMAND_IDS="cmd1,cmd2,..."` 与 `BATCH_CLIENT_REQUEST_ID`，远端脚本产出 `workflow/receipts/<cmdId>.json`；引擎仍按每条命令校验 `candidate_sha`、`client_request_id`、`verify_command_id`、`build_id`、`exit_code` 并分别写入 `fixed-<clientId>.json` 封存。
- **待审查质疑点**：
  - 批跑模式与现有 `parallel_checks`（已实现 2 路并行）的关系是什么？若 1 条 Pipeline 里某条命令挂了，`job.status` 为 `failed` 时，其余已通过命令的回执如何与 `(job.status === 'success') !== (exitCode === 0)` 兼容？
  - 批跑单 Job 耗时叠加后是否容易撞单 Job 超时？需要业务仓 `.gitlab-ci.yml` 配合改动，通用性与投入产出比是否划算？

---

### 批次 2：`FW-0426` — 跨项目通用底座：统一看板后端 + 智能初始化 + 声明式工作树（P1）

#### 提案 4：统一 `BoardBackend` 抽象（Local 队列补全 + GitHub 后端 + 拆分 `gitlab.ts`）
- **目标**：让**本地项目、GitLab 项目、GitHub 项目**享有同等的 `board next --run --drain`、状态标签与 `approve --merge --execute` 自动化闭环，同时拆解 1,203 行的 `src/integrations/gitlab.ts`。
- **拟改动点**：
  - 抽出 `src/integrations/board-backend.ts` 统一接口，拆分 `gitlab.ts` 为 `gitlab-client.ts` / `gitlab-board.ts` / `gitlab-mr.ts`；
  - 增强 `LocalTaskBackend`：新增 `tasks list` / `next --run --drain` / 本地分支快进合入收尾；
  - 新增 `GitHubTaskBackend`（调用本机已登录的 `gh` CLI 或 GitHub REST API + `token_env`）：支持 `github` 配置块、Issue Frontmatter/标签映射、PR 创建与 `approve --merge --execute` 校验 `head.sha === passedQaSha` 后合并。
- **待审查质疑点**：
  - 复用 `gh` CLI vs 直接 `fetch` GitHub REST API（与 `GitLabClient` 一致，零额外依赖、易离线 mock 测试）：哪条路线更稳、更符合框架零外部工具假设？
  - 新增 `board` 顶层子命令同时保留 `gitlab` 别名，是否会造成命令体系分裂？

#### 提案 5：零胶水接入（智能 `init --detect` + 声明式 `worktree` 共享链接 + 默认只读档案）
- **目标**：彻底消灭在 `.workflow/project.yaml` 手写 120 行内联 Node 准备/清理脚本的痛点，实现任意主流技术栈 1 条命令无痛接入。
- **拟改动点**：
  - `src/integrations/worktree.ts` + `contracts/agent-config.schema.json`：支持可选声明式 `worktree.shared_symlinks`（只允许指向主仓内、禁止逃逸与符号链环、创建后 `teardown` 自动清理）与 `worktree.copy_files`（受控小文件白名单，脱敏/不进 git）；
  - `src/cli/init.ts`：扩展 `--minimal` / 默认探测支持 Go、Node/pnpm/npm、Python（`pyproject.toml`/`pytest`/`uv`）、Rust（`Cargo.toml`）、Makefile 与前后端 Monorepo（如同时存在 `server/go.mod` 与 `web/package.json`）；
  - `src/config/loader.ts`：确认 `qa-readonly` 在任何简写/完整配置下无需重复手写 `tool_profiles`。
- **待审查质疑点**：
  - `worktree.shared_symlinks` 在跨平台（Windows 需管理员权限或 Junction）与安全（软链进入工作树后可能被 `git status` 误追踪或被 AI 误改主仓 `node_modules`！）方面有哪些坑？如果 AI 在 worktree 里运行 `npm install` 把主仓软链里的 `node_modules` 改坏了怎么办？**（务必重点审查！）**

---

### 批次 3：`FW-0427` — 并发吞吐与无人值守韧性（P1/P2）

#### 提案 6：冲突感知多车道并行调度（`--parallel N`）
- **目标**：当队列中有多个 `depends_on` 独立且 `write_paths` 严格不相交的 `ready-dev` 任务时，允许显式开启 `--parallel 2`（默认仍为 `1`）并发交付。
- **拟改动点**：
  - `src/cli/gitlab.ts` / `board` 调度器：对候选任务做静态图判定（无依赖边 + 规范化后的 `write_paths` 目录前缀互不包含），使用独立 worktree + 独立 `runId` 租约并行推进；
  - 合并时仍保持严格串行（合前逐个校验与 rebase/retarget）。
- **待审查质疑点**：
  - 两个任务 `write_paths` 不相交，但**间接耦合**（如修改公共依赖、或同时在本地跑 `go test`/占同一测试端口/Docker 容器/215 单 Runner 排队）时，并行是否反而引发端口冲突、高并发偶发测试失败（参见 `FW-0420` 并发踩坑！）与本机 CPU/内存打满？
  - 在个人开发机（单 Mac + 单 215 Runner）场景下，并行 2 条道的**真实净提速**到底有多少，对比“批处理 CI + 风险分层 QA”的性价比如何？

#### 提案 7：无人值守韧性增强（白名单 `qa.fallback` + 返修结构化升级 + `gc` + Frontmatter 解决方案检索 + JIT 报错导航）
- **目标**：减少整夜排队中途卡死与人工救火成本。
- **拟改动点**：
  - **7a. 白名单 `qa.fallback`**：仅命中明确额度/限流/认证错误且配置显式声明 `fallback_profiles` 时自动切换备用 QA 通道；
  - **7b. `fix` 结构化升级**：允许 `project-fix` 在只读排查后判定超出写域或设计冲突时输出结构化升级信号（`escalate`），替代 `Fix must produce a new candidate SHA` 硬崩；
  - **7c. `agent-workflow gc`**：安全清理/归档过期已终结或僵尸 `Paused` 运行与孤立草稿引用；
  - **7d. `docs/solutions/` Frontmatter 匹配 + JIT 门禁导航**：升级现有 `loadCompoundSolutions` 支持可选 `paths:`/`tags:` 精确匹配；将 `gates.ts` 关键报错补充 `{ code, why, must_read, next_action }`。
- **待审查质疑点**：
  - **7a (`qa.fallback`)**：违反“未经用户同意不自动切换付费通道”的既有原则吗？`config_hash` 与 `override.json` 如何记录中途切换以防破坏可审计性？
  - **7b (`fix` 升级)**：若允许 `fix` 自己举手投降说 `scope_blocked`，会不会被偷懒的模型滥用来逃避修复？如何防止模型滥用？

---

### 批次 4：`FW-0428` — 生态融合、L3 视觉/产物契约与 `v0.5.0` 收口（P2）

#### 提案 8：L3 视觉与产物验收契约 + Orca/Prompt 生态精简 + `v0.5.0`
- **目标**：堵住 UI/文档类假通过盲区、降低总控常驻 Prompt 体积、提供可选 Orca 生态增效并收口正式版。
- **拟改动点**：
  - **8a. L3 产物摘要契约**：定义通用的 `workflow/artifact-summary.json` 可选 L3 证据规范（检查脚本可把解包后的文档正文摘要/页数、或页面布局检查指标写入），供 QA 核验；
  - **8b. Prompt/文档瘦身**：把重复出现在 `SOUL.md`、`project-orchestrator/SKILL.md`、`docs/README.md`、`docs/guides/orca-bot-playbook.md` 中的三灯授权与流程规则收口为单真源短文本，减少 ~37KB 常驻上下文；归档 `docs/plans/fw-v0.4.6~0.4.20.md` 至 `docs/plans/archive/`；
  - **8c. Orca 安全加法**：`init --with-orca` 可选生成 `.worktreeinclude` / Orca Automations 示例；远期评估轻量只读 Orca Plugin 面板；
  - **8d. `workflows.ts` 拆分与跨平台实测**：按职责拆解 1,348 行的 `workflows.ts`，补齐 Linux/Windows 实测后发布 `fw-v0.5.0`。
- **待审查质疑点**：
  - **8a** 是应该做成引擎强约束，还是轻量化参考规范 + 现有 `artifact_paths` L2/L3 机制复用（避免重复造轮子）？
  - **8c** 的 Orca Plugin 面板是真刚需还是过度工程？

---

## 四、待独立架构审查重点裁决的问题清单

请独立只读架构审查者基于 `go-system-builder` 真实源码、`ADR-001`、`ADR-002` 与多项目通用性视角，对上述 **8 项提案逐一给出裁决（`保留` / `重塑简化` / `延后` / `砍掉`）**，并重点回答：
1. 哪些提案与现有代码已有机制重叠、或性价比过低（复杂度 > 真实收益）？
2. 哪些提案存在隐藏的安全/确定性红线破坏（如 `static_guards` 污染纯静态 `StaticGating`、`shared_symlinks` 污染主仓、自动 `qa.fallback` 破坏 `config_hash` 与付费边界、`fix` 升级被偷懒滥用）？
3. 哪些提案真正具有**跨项目普适正收益**，且应该调整先后顺序（例如 `FW-0425` 内部是否过胖、应该如何精简拆分）？
4. 现有代码库中是否有被本草案遗漏的、比上述提案 ROI 更高的痛点或架构隐患？

---

## 五、独立架构审查与修订定稿（2026-12-23）

- **审查方式**：1 轮跨模型操作系统级物理只读沙盒审查（`codex exec -s read-only`，模型 `gpt-6.2-sol`，强度 `high`，基线 `94789ce`；审后 `git status` 确认工作区零意外改动），随后主控已对照真实源码逐行二次核验全部 P0/P1 代码发现。
- **审查总裁决**：**原草案退回重排**。原草案过早把高复杂度/低确定收益项（`batch_mode`、`--parallel N`、`shared_symlinks`、自动换付费通道、GitHub 后端）塞入 v0.5，且遗漏了现行代码库中 **3 处真实 P0 确定性缺口 + 3 处 P1 隐患 + 1 项 P0 架构体量欠账**。

### 5.1 原 8 项提案的逐项硬裁决

| 原提案 | 最终裁决 | 核心理由（经源码二次核验） |
| --- | --- | --- |
| **1. 风险分层执行 & QA 收敛** | **重塑简化（P1）** | `task.schema.json` 允许 `risks: []`，仅凭未命中关键词就把任务标 `low` 并降级 QA/模型档位会把文案疏漏变成放行漏洞；先冻结 `risk_overrides` 与 `--max-turns`，改为**单次 QA 调用内两段式收敛**（先核对契约/Diff/AC/封存回执与真实断言，遇高风险信号或截断/缺证再扩查），并在相同候选上实测提速幅度。 |
| **2. 左移预检（命令闭合 + `static_guards` + 磁盘）** | **重塑简化（闭合 P0 / 其余 P1）** | ① `workflows.ts:1244` 的 `approve` 会吞掉 `loadConfig` 失败且 `workflows.ts:264` 的 `deriveDeliveryRecipe` 会静默过滤本地未知 `ac.command`，需统一前移强校验并补远端可选 `known_commands`；② **`static_guards` 严禁塞进 `StaticGating`**（会破坏纯静态零代码执行边界，可经 `SelfChecking` 受控顺序执行廉价守卫）；③ 磁盘预检改为 `doctor` 只读报告 + 可配阈值（不写死 2 GiB）。 |
| **3. GitLab CI `batch_mode`** | **延后（v0.5 之后，P2）** | 破坏现有 `gitlab-ci.ts:166` 的 `(job.status === 'success') !== (exitCode === 0)` 交叉核验，且与 `parallel_checks` 职责冲突、需同步改所有业务仓 `.gitlab-ci.yml`。现阶段先在项目 CI 侧优化缓存与检出策略。 |
| **4. 统一 `BoardBackend` & GitHub 后端** | **延后（v0.5 之后，P2）** | 在尚无真实 GitHub 业务仓待交付前真空建设完整后端，认证/并发合并/恢复成本远大于即时收益；待实际启动 GitHub 项目时再实装验证。`LocalTaskBackend` 已有 `list()`，需要时可轻量暴露只读查询。 |
| **5. 零胶水接入 & `shared_symlinks`** | **重塑简化（P1），`shared_symlinks` 砍掉** | **`shared_symlinks` 存在主仓污染与提交泄露双重高危**：AI 在 worktree 跑 `npm install` 会穿透软链改坏主仓依赖，且 `workflows.ts:900` 的 `git add --all` 可能把软链暂存进候选提交，叠加 Windows 兼容问题，**坚决砍掉**（通用替代为共享包管理器下载缓存，依赖树保持 worktree 隔离）；`init` 探测改为列出清单与歧义的“可审阅建议”，不盲猜 monorepo 入口。 |
| **6. `--parallel N` 多车道并行** | **延后（v0.5 之后，P2）** | `write_paths` 不相交挡不住共享端口/DB/Docker/缓存/单 Runner 队列冲突，且先合入一单会导致另一单基线漂移、旧 QA 证明作废重跑；单开发机 + 单 Runner 下净收益未成立，先采集串行等待数据再决定。 |
| **7a. `qa.fallback` 自动切通道** | **延后（v0.5 之后，P2）** | 自动切付费通道与既有授权及 `config_hash` 追溯冲突；现阶段保留结构化错误分类 + 同通道有界 429 退避，跨通道仍走明确授权的 `role set` + `reverify`。 |
| **7b. `fix` 结构化升级** | **重塑简化（P1）** | **不新增模型自选状态，防偷懒滥用**；复用现有 `blocked_reason` 作为暂停诊断附注，仍计入返修尝试（不退预算），完成修复仍须产新 SHA 并过全门禁。 |
| **7c. `agent-workflow gc`** | **重塑简化（P1）** | 先做**只读盘点**（区分终结残留、活动租约、保留草稿与孤立资源），严禁仅凭年龄自动删除 `Paused` 运行或跨机误判 PID。 |
| **7d. Solutions Frontmatter & 门禁错误码** | **重塑简化（错误码 P1 / Frontmatter P2）** | `loadCompoundSolutions` 已按 `write_paths` 词与风险词打分；优先为未知检查、环境漂移、越界等补稳定短错误码与恢复提示，Frontmatter 等出现真实误命中案例再加。 |
| **8a. L3 产物摘要契约** | **重塑简化（P1）** | 不膨大全局 `result.schema.json`；复用现有 `artifact_paths`（L1–L3 允许列表），确保必需摘要在低风险路由下也能送达 QA，并提供 2 份通用参考样例（文档拆包结构校验 + UI 布局检查脚本，异常返回非零）。 |
| **8b. Prompt / 文档瘦身** | **重塑简化（P2）** | 可收口重复文案但高危授权须保留可见；**严禁随意移动仍在被运行引用的 `docs/plans/*.md`**（会导致 `designGate` 无法读取原路径）。 |
| **8c. Orca Plugin / `.worktreeinclude` / Automations** | **砍掉（移出 v0.5）** | 引入新的复制面、执行授权面与并行状态展示路径，当前缺乏跨项目刚需证据；按需在现有指南维护用法示例即可。 |
| **8d. 拆文件、跨平台与发版** | **重塑简化（发布签核 P0 / 拆分 P2）** | 拆文件随实质修复局部渐进推进，不搞停摆大重构；发版前必须先处置 ADR-002 8,000 行超限欠账，并如实声明实测平台边界。 |

### 5.2 源码核验新发现的 6 个高 ROI 真缺口 + 1 项 P0 架构债

| 级别 | 已核实现状与代码定位 | 为什么比“堆新功能”更值钱 |
| --- | --- | --- |
| **P0** | **自动派单归属校验缺失**：`src/cli/gitlab.ts:41-72` 的 `gitlab next --run/--drain` 绕过了 `dispatcher_host` 主机校验（`dispatch` 有，`gitlab next` 无），双克隆可并发抢单 | 直接修复 ADR-001 决策 02 跨机互斥漏洞，改动极小 |
| **P0** | **开发自测混用 QA 环境**：`src/cli/workflows.ts:675-693`、`1048` 与 `src/engine/runner-delivery.ts:695` 在 `SelfChecking` 中用 `qaProfile.environment_target` 创建生命周期并以 QA `expectedBuildId` 验真，而请求却发给开发执行器与开发 Build ID | **跨项目通用架构硬伤**：任何“本地开发 + 远端测试”分离项目都会踩坑 |
| **P0** | **Issue 与 MR 的 PASS 封印校验不一致**：`src/cli/workflows.ts:539-555` 先把 GitLab Issue 标成 `PASS` / `stage:ready-merge` / 勾选 `[x]`，之后才在 MR 分支核验 `result-seal.json` | 堵住恢复或异常证据下 Issue 被错标 PASS 的一致性缺口 |
| **P0** | **ADR-002 第 17 项体量欠账**：约束 `src/ ≤ 8,000` 行，现行实数 `11,739` 行（超 47%） | 不先立项处置（新 ADR 明确合理治理口径或瘦身），发版即违约 |
| **P1** | **`candidate_audit` 静默降级与截断无标识**：`src/engine/prompt-builder.ts:272-275`、`328-337` 把 Git Diff 读取失败静默转成空串、64 文件上限与 Diff 二次截断均未告知 QA | **安全提速 QA 的硬前提**：不补全完整度标记，缩短 QA 搜索会放过截断后的真缺陷 |
| **P1** | **有效超时可在同 `config_hash` 下漂移**：`src/config/loader.ts:443` + `src/cli/workflows.ts:48,687` 进程环境变量可覆盖超时却未入清单 | 几行改动即可补齐运行可复现性与续跑一致性 |
| **P1** | **GitLab QA 提示过度声称认证强度**：`src/executors/gitlab-ci.ts:168` 在未配置 `expected_ref_sha` 时不校验回执 `build_id`/`ref_sha`，但 `src/cli/workflows.ts:1106` 无条件向 QA 声称已完成两者认证 | 消除误导独立 QA 的虚假信任假设 |

### 5.3 审查定稿后的 v0.5 四批次精简演进路线（每批克制、正收益可实测）

| 批次 | 目标定位 | 纳入范围（全部经正收益与通用性核验） | 验收与退出标准 |
| --- | --- | --- | --- |
| **`FW-0425`（Batch A）** | **派单归属与配方闭合（P0 防错底盘）** | ① `gitlab next --run/--drain` 统一补齐 `dispatcher_host` 归属校验；<br>② 统一 `approve` / `deriveDeliveryRecipe` / 显式配方的检查命令闭合校验（修 `approve` 吞配置错 + 修 `local` 静默丢未知命令 + 为 `gitlab-ci`/`ssh` 增可选 `known_commands` + 无 `command` 必测 AC 明确提示）；<br>③ `doctor` 只读磁盘空间报告（可配阈值）+ 关键配方/门禁稳定短错误码与恢复提示。 | 非指定主机与非法/漏绑检查在认领、调模型、派远端 CI 之前 100% 明确拒绝；覆盖自动配方、显式配方与纯设计审批。 |
| **`FW-0426`（Batch B）** | **环境与证据一致性（P0 确定性加固）** | ① 修复 `SelfChecking` 混用 QA 环境生命周期与 `expectedBuildId`（按阶段独立解析）；<br>② `publishDelivery` 将 `result-seal.json` 校验前移至任何 Issue/MR PASS 写入之前；<br>③ 运行清单记录生效超时防漂移；<br>④ 补齐 `candidate_audit` 完整度/截断/读取失败显式标记；<br>⑤ 按实际校验结果动态生成 GitLab QA 认证强度披露。 | 分离 dev/qa 环境双 Build ID 实测通过；封印缺失阻断全部 PASS 写入；长 Diff/Git 失败均显式标记；保持 `StaticGating` 纯静态。 |
| **`FW-0427`（Batch C）** | **可实测的 QA 提速、恢复诊断与通用产物体验（P1）** | ① 基于 Batch B 完整度标记落地**单次 QA 两段式收敛**（先契约/回执/断言，截断或疑点触发扩查）；<br>② `fix` 阻塞诊断透传至既有 `Paused`（不增模型自选状态、不退预算）；<br>③ `gc` 只读运行态盘点（识别可安全归属的终结残留，不误删 `Paused`）；<br>④ L3 产物摘要送达修补 + 2 份通用参考样例（文档拆包校验 / UI 布局脚本）+ `init` 多栈可审阅探测建议。 | 同候选 A/B 对照实测 QA 时长、必测覆盖与缺陷检出率；在至少 1 个非 HKBCS 项目（如 `platform`）验证通用性；如实记录真实提速幅度（不夸大）。 |
| **`FW-0428`（Batch D）** | **架构债清偿与 `v0.5.0` 正式签核** | ① 新增 ADR-003 正式处置 ADR-002 体量差额并定模块治理边界；<br>② 随需局部拆解 `workflows.ts` / 精简重复文档文案（不动活动设计引用路径）；<br>③ 核验旧运行恢复兼容与多平台验证矩阵，发布 `fw-v0.5.0`。 | 发布说明清晰列明通过、失败、跳过与未执行的平台和工作流；GitHub 后端、批 CI、多车道、自动换付费通道明确留在 v0.5 之外按需再议。 |

> **v0.5 核心验收承诺收敛为三句话**：① 可预判的配置与归属错误在执行前暴露；② 每条通过结论在任意跨项目分离环境下都具备一致的身份与封存证据；③ QA 提速建立在完整上下文披露和同口径实测之上，不以牺牲模式 C 安全边界为代价。
