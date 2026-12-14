# 轻量多 Agent 工作流改造建议汇总（旧 V3.2 复用与 GitLab 看板整合）

> 保存日期：2026-12-03  
> 依据基线：旧框架 `upstream-v0.3.2-workflow`（`0bea691`）、现行轻量分支 `codex/workflow-lightweight`（`29369cd`，已完成 v0.2 的 `project-design` 与 `cross-layer-verification.md` 落地及双宿主验收）、参考业务项目 `sample-business` GitLab 看板规范、历史讨论稿 `agent-harness-refactor-blueprint-2026-12-02.md` 与 `agent_framework_readonly_audit_prompt.md`，以及开源标杆 `open-gsd/gsd-core`、`EveryInc/compound-engineering-plugin`、`anthropics/cwc-workshops`。

---

## 一、核心结论：四层解耦 + GitLab 做任务中枢

继续以 `codex/workflow-lightweight` 为新主干，彻底放弃旧版 Go Hook 和 S0–S12 状态机；将旧框架高价值方法论、三个开源框架的精华以及 `sample-business` 成熟的 GitLab 看板规范整合进来，建成一套**模型无关、宿主薄适配、入口可扩展、GitLab 做唯一任务中枢**的多 Agent 工作流。

### 对两份历史讨论稿的取舍评估
1. **`agent_framework_readonly_audit_prompt.md`**：主张“共享核心 + 薄适配 + 按需入口 + 拒绝无证据造新编排器”，这基本就是当前 `codex/workflow-lightweight` 已落地的方向，直接沿用其克制原则，无需从头重跑一遍只读审计。
2. **`agent-harness-refactor-blueprint-2026-12-02.md`**：
   - **必须吸收的 5 条工程原则**：
     1. 彻底解耦“宿主（Codex / Antigravity / Claude Code / OpenCode）”、“模型（GPT / Claude / GLM）”与“角色（方案 / 开发 / 独立 QA）”，换模型不复制流程；
     2. `execution_status`（执行结束）与 `verdict`（`PASS / FAIL / BLOCKED`）彻底分离，退出码 0 但缺必测项绝不算通过；
     3. 一套业务验收标准 + 两层验证责任（开发必自测，QA 查覆盖和跨层组合路径，共享同一 `verify` 口径）；
     4. 环境/权限/额度问题记为 `BLOCKED`，严禁盲目改业务代码；业务返修硬上限 2 轮熔断；
     5. 唯一控制者原则，禁止 Hook、Agent、Scheduler 多头改状态。
   - **需要规避的风险**：避免在未验证前从零再造一套沉重的本地状态机；用 GitLab Issue + 顶部 YAML 交接头承接业务任务队列（Phase 1），后续再按需叠加轻量编排器（Phase 2）。

---

## 二、四层架构与可扩展多入口设计

```text
Layer 4  任务与编排层    内网 GitLab 看板 + Issue 顶部 YAML 交接头（Phase 1 人工接力；Phase 2 可选轻编排器）
Layer 3  项目接入层      业务仓库的 AGENTS.md 项目段 + docs/local-development.md + 项目真实测试/构建命令
Layer 2  多宿主薄适配层  Codex / Antigravity（原生读 .agents/skills）| Claude Code（.claude/skills 薄指针）| OpenCode+GLM（指向同一套正文）
Layer 1  共享方法层      AGENTS.md（≤10条底线）+ .agents/skills/project-*（可扩展入口）+ .agents/references/*（按需短知识卡）
```

### 5+1 可扩展入口（均显式调用、不自动乱触发）

| 入口 | 定位 | 推荐默认角色/模型示例（可随时切换） | 核心产出 |
| --- | --- | --- | --- |
| **`project-design`**（含 Brainstorm，已在 `94bce3d` 落地） | 需求澄清、多方案对比、静态原型、真实系统接缝核对（默认只设计不改业务代码） | Antigravity | 写入同一 Issue 或 `docs/plans/` 的方案、接缝说明、可观察验收项、按需原型 |
| **`project-dev`** | 按验收完成完整业务能力（全栈闭环）+ 开发自测 + 推送候选 SHA | Codex | 工作分支、完整 40 位 `candidate_sha`、MR、自测证据与交接评论 |
| **`project-test`** | 独立 QA：核对 `HEAD == candidate_sha`、复核开发自测、跨层/异常/浏览器验证 | GLM 或异构模型/异机 | `PASS / FAIL / BLOCKED` 结论、实跑命令与日志、真实/替身边界声明 |
| **`project-fix`** | Bug 复现、根因定位、最小修复、定向回归（不强走设计） | Codex | 根因说明、最小修复提交、复现与边界验证结果 |
| **`project-review`** | 只读代码/方案/PR 审查，提供可定位证据 | 异构模型 | 带文件行号与触发条件的问题清单、已审/未覆盖范围 |
| **`project-compound`**（可选复利入口） | 关单或修完典型坑后沉淀 1 页经验文档 | 任意模型 | `docs/solutions/<topic>.md` 或补充项目规则 |

后续扩展新入口（如 `project-migrate`、`project-perf`、`project-release`）只需新增 1 个目录和 1 条索引，无需修改核心流程。

---

## 三、借鉴三大开源项目与 S0–S12 流程瘦身

### 开源标杆取舍
| 开源项目 | 吸收机制 | 不照搬部分 |
| --- | --- | --- |
| **`open-gsd/gsd-core`** | Fresh-Context 分离（规划/实现/验证分干净会话治上下文腐烂）；Verify 与 UAT 分离 | 私有 `.planning/` 状态目录、内置 Guard Hooks |
| **`EveryInc/compound-engineering-plugin`** | 极简四步循环（Brainstorm/Plan → Work → Review → Compound）；`docs/solutions/` 复利沉淀；Model Tiers 模型分层 | 数十个按特定技术栈写死的细分专业 Agent |
| **`anthropics/cwc-workshops`** | Interview-to-Spec → 静态 HTML 发散原型 → 可机读 DOM/测试契约；用可组合 Skill + 确定性脚本替代单体巨型提示；`rightmodel` 实测选型思维 | 教学向 `/workshop` 壳与单厂商 Managed Agents 绑定 |

### S0–S11/S12 逐阶段处置
| 旧阶段 | 处置 | 新版归宿 |
| --- | --- | --- |
| **S0 需求设计 + S2 架构/UI 设计** | 合并精简、改为按需 | **`project-design`**（现状代码核对 + 不代批 + 真实系统接缝 + 按需 HTML 原型） |
| **S1 初始化** | 删除 | GitLab 建 Issue + 切短分支 |
| **S3 合同 + S4 TASK 波次** | 删除强制阶段 | 接缝写进同一计划，公共契约直接更新代码/OpenAPI |
| **S5 文档审查** | 删除强制阶段 | 复杂方案按需走 `project-review` |
| **S6 构建实现** | 保留为核心入口 | **`project-dev`**（单人全栈闭环 + 开发必测） |
| **S7 全量独立验证** | 保留为独立入口 | **`project-test`**（异构模型/异机 + 跨层验证参考） |
| **S8 根因调查 + S9 缺陷修复** | 合并精简 | **`project-fix`** + GitLab `stage:rework`（返修上限 2 轮熔断） |
| **S10 验收与发布审计** | 去问卷、留底线 | 交付时标注真实依赖 vs 替身、未验项、兼容与恢复边界 |
| **S11 人工发布关口** | 交还真实工程设施 | GitLab 受保护分支人工合并 MR + staging 验收 + 生产人工审批 |

---

## 四、弃用旧 Go Hook 后的替代防线

1. **流程调度/阻断/回执/会话恢复 Hook**（`SessionStart`、`Stop`、`PostToolUse`、`PostToolUseFailure`、`SubagentStop`、`PreCompact`）→ **彻底退出**。
2. **硬安全红线**（原 `PreToolUse` 中的受保护命令表）→ 移交 3 层原生防线：
   - GitLab Protected Branches + 人工 Merge MR；
   - 宿主自身沙箱与命令权限策略；
   - `.gitlab-ci.yml` CI/CD 门禁。
3. 未来如有极窄本地校验需求（如防提交明文 `.env`），仅使用标准 git `pre-commit` / `pre-push` 或单职责短脚本，永不把工作流状态机写回 Agent Hook。

---

## 五、DOCS 与交付物 / JSON / 原型 6 目录规范

铁律：**先回答谁生成、谁消费、何时失效；无消费者的文件/JSON 一律不建。**

| 产物类型 | 规范落点 | 对应入口 | 是否入 Git |
| --- | --- | --- | --- |
| 1. 长期架构与业务事实 | `docs/architecture/` | `design` / `dev` | 入 Git |
| 2. UI 规范与可运行原型 | 说明放 `docs/design/`；可运行 HTML/Vue 原型放源码侧 `web/prototypes/<module>/` | `design` | 入 Git |
| 3. 当前任务与实施计划 | 简单任务直接写 GitLab Issue；复杂任务放 `docs/plans/YYYY-MM-DD-<topic>.md`（Issue 顶部 `plan_ref` 链接，不双份维护） | `design` 创建，`dev`/`fix`/`test` 更新 | 入 Git / Issue |
| 4. 验证结论与证据 JSON | 结论回写 GitLab Issue 评论；长报告放 `docs/reports/`；脚本结果 JSON 归档放 `docs/reports/evidence/<issue-or-topic>/`（强绑定 `candidate_sha`） | `dev` / `test` / `review` | 结论入 Issue/Git；截图/日志/临时文件放忽略目录或 CI artifacts |
| 5. 复利经验库 | `docs/solutions/<topic>.md`（每篇 ≤1 页：症状、根因、正确做法、防回归点） | `fix` / `review` / `compound` | 入 Git |
| 6. 协作规则与模板 | `docs/rules/` + `.gitlab/issue_templates/` + `.gitlab/merge_request_templates/` + `templates/implementation-plan.md` | 维护人 | 入 Git |

- **JSON 保留**：业务 schema/fixture/config JSON；测试 runner 产出的结构化结果 JSON（含命令、退出码、`candidate_sha`、分项结果）。
- **JSON 弃用**：`loop-state.json`、`cases.json`、`scenario-coverage.json`、回执/问卷 JSON 及人工抄写双份交付 JSON。

---

## 六、旧框架 8 个 Agent 与 47 个 Skill 评估处置

### 8 个 Agent（`0bea691:agents/`）→ 全部弃用，保持 0 份硬编码 Agent 文件
- `backend-builder`、`frontend-builder`、`test-builder` → 弃用（取消前后端机械拆写域，改为 `project-dev` 业务能力闭环）。
- `delivery-verifier`、`qa`、`e2e-tester` → 三合一为 `project-test` 入口 + 跨层验证参考。
- `investigator` → 吸收进 `project-fix`。
- `document-verifier` → 弃用（按需归入 `project-review`）。

### 47 个 Skill（`0bea691:skills/`）→ 4 档处置
1. **核心方法类（13 个）**：提取精华融入 5 个核心入口 + 1 份跨层验证参考。
2. **设计与原型类（4 个）**：仅提取 `ui-prototyping` 的原型接缝规范为短参考；业务项目自有定制原型 Skill 保留在业务仓库；其余暂缓/弃用。
3. **高风险专项类（5 个：`database-change`、`security-review`、`state-machine-design`、`performance-review`、`reliability-review`）**：不常驻、不建入口，遇到真实任务时逐步提取为 20–40 行 `.agents/references/` 短参考。
4. **浏览器 E2E 类（2 个）**：通用框架不绑死浏览器工具；端口隔离、多 clone `.env.loop.local` 等环境事实留在业务项目 `docs/local-development.md`。
5. **通用技术栈类（17 个：Gin/GORM/Vue/Pinia/TS/ESLint 等）**：全部移出通用框架默认包；项目独有踩坑沉淀进业务项目 `docs/solutions/`。
6. **旧引擎耦合类（6 个：`loop-orchestration`、`agent-dispatch` 等）**：彻底弃用，归档保留在 `upstream-v0.3.2-workflow`。

---

## 七、GitLab 看板体系通用化改造要点

基于 `sample-business/docs/rules/two-device-gitlab-workflow.md` 做 4 处去项目硬编码泛化：
1. 环境名参数化：`feature/test3`、`deploy_105`、`stage:verify-staging` 抽象为项目可配置的 `staging_branch`、`deploy_staging`、`stage:verify-staging`。
2. 支持多模型与多宿主字段：交接头记录 `host` + `runtime` + `model`；交叉检验支持“异机或异构模型（`test_host != last_dev_host || test_model != last_dev_model`）”。
3. 新增可选列 `stage:design`，`req_ref` 泛化为 `plan_ref`。
4. 保留 `claimed:<host>`、`lease_until`、`retry_count / max_retries`、`Refs #<id>` 与 40 位 `candidate_sha` 强核对，平滑衔接后续自动化调度层。
