# 框架版本与架构索引

新接入项目先看[安装、角色配置与常用命令](../README.md)。维护框架先查下表，进入相应版本的计划看决策、实施范围和复验。正在评审的候选与已打标签的版本分开记录。

## 当前变更

| 版本或代码范围 | 重点 | 架构变化 | 决策与验证 |
| --- | --- | --- | --- |
| `fw-v0.4.14-rc.1`，起点 `2434bd7`，发布 `054dadd` | `config_dir` 多后端隔离（Claude 多后端与原生 Codex/ZCode 共存）、`agy` 只读无头修复、内置默认精简配置、`remote-checks/` 独立落盘与轻量 Compound/Bot 会话规约 | 沿用既有分层与状态机；新增可选 `RuntimeSpec.config_dir`、内置角色默认值及 `.agent-runtime/remote-checks/`（读取兼容旧路径） | [决策与复验](plans/fw-v0.4.14.md) · [安装与切换](../README.md) · [进阶配置](advanced-reference.md) · 已发布候选标签 |
| `fw-v0.4.13-rc.1`，起点 `4cbe6a4`，验收 `fce1161` | 托管角色覆盖与 `role` 统一切换、授权 `reverify`、远端前 `--probe-qa`、告警误判修复、轻量 Effort/Token 遥测与精简 MR 摘要 | 沿用既有配置加载与指纹校验，新增项目私有 `.agent-runtime/overrides/`，不新增第二套配置层或状态 | [决策与复验](plans/fw-v0.4.13.md) · [安装与切换](../README.md) · [进阶配置](advanced-reference.md) · 已发布候选标签 |
| `fw-v0.4.12-rc.1`，起点 `bd5377c`，发布 `4cbe6a4` | Codex 强度、按需 QA 探测、复用会议原单与 MR 验收摘要 | 沿用既有阶段，CI 可校验验证版本并关联截图，初始化和审批精简 | [决策与复验](plans/fw-v0.4.12.md) · [原单接入](advanced-reference.md#issue-intake) · [验证版本与截图](advanced-reference.md#ci-identity) · 已发布候选标签 |
| `fw-v0.4.11-rc.1`，起点 `306cdd7`，验收 `46dd1ab` | 防重复交付、减少无关上下文、安装与分支保护 | 复用现有租约，可选作业关联与两路固定检查，默认顺序不变 | [决策与复验](plans/fw-v0.4.11.md) · [并行配置](advanced-reference.md#parallel-checks) · [部署作业](advanced-reference.md#deployment-evidence) · 本地候选 |
| `fw-v0.4.10-rc.1`，起点 `150926a`，实现 `8c41447` | 环境验收批次记录、跨工作区交接与 Bot 简报 | 沿用原有阶段，配置合后验收的项目在关单时校验证据 | [变更与验证](plans/fw-v0.4.10.md) · [批次示例](advanced-reference.md#deployment-evidence) · [交接快照](advanced-reference.md#handoff-snapshot) · 本地候选 |
| `fw-v0.4.9-rc.1`，起点 `966b2db`，指南 `268f2e8` | 团队配置同步、定期开票并发与真实 HTTP 验收 | 框架执行层不变。专项命令和隔离环境由项目维护 | [接入和验收](plans/fw-v0.4.9.md) · [如何选集成验证](advanced-reference.md#integration-checks) · 本地候选 |
| `fw-v0.4.8-rc.1`，起点 `0c9ff8d`，代码 `729d6ba`，快照 `966b2db` | 按变更触发构建、分开记录 Playwright、CDP 与 Ego、215 发票集成环境 | QA 必检队列按目标配置追加构建，保留现有执行层与审批 | [决策与验证](plans/fw-v0.4.8.md) · [构建配置](advanced-reference.md#build-checks) · 本地候选 |
| fw-v0.4.7 候选，起点 `c93c03d`，代码 `9a6fb45`，引用修订 `7662832` | 多项目目标选择、远端必检、GitLab 交接 | 执行目标可绑定环境，沿用现有分层 | [设计与验证](plans/fw-v0.4.7.md) · [团队接入](advanced-reference.md#team-qa) · [示例业务仓 与 215 实跑](plans/fw-v0.4.7.md#sample-app-215) · [引用与验证顺序](plans/fw-v0.4.7.md#fw-047-links) · 独立 QA 通过，未发布 |
| fw-v0.4.6 候选，起点 `bd5377c`，代码 `0834374`，文档整合 `539330d` | 交接、验收和恢复、角色模型与强度 | 调整既有边界与返回值，沿用两层执行结构 | [方案、复验与本地快照](plans/fw-v0.4.6.md) · 独立 QA 通过，未发布 · [示例业务仓 本地接入与补测](plans/fw-v0.4.6.md#sample-app-接入复核) |
| `314551d..bd5377c` | 项目专属 Bot、原型接力、堆叠 MR、按验收条件预载检查、多轮补测和超时配置 | 扩展调度与任务依赖，默认允许堆叠 | [使用入口](../README.md)、[架构演进](architecture/framework-blueprint.md) |

## 版本沿革

上表中的 `-rc.1` 为本地候选标签。下表列出此前的 Git 标签，短提交号指向代码提交。用 `git describe --tags --always --dirty` 查当前检出版本，用 `git diff <旧标签>..<新标签> --stat` 查版本间的实际差异。从 fw-v0.4.11-rc.1 起，`agent-workflow --version` 用包版本显示框架里程碑，早期版本按 Git 标签核对。

| 标签 | 提交 | 本次交付及影响面 |
| --- | --- | --- |
| fw-v0.4.5-doctor-remote | `314551d` | 远端只读探测与精简，沿用原执行流程 |
| fw-v0.4.4-audit-ready | `78fb58a` | 审查修复、文档导航模板、大仓库与 Orca 读取 |
| fw-v0.4.3-migrate-ready | `b36d246` | 旧框架迁移与定制资产保护 |
| fw-v0.4.2-ssh-ready | `3edfa95` | 分离开发与测试执行器，扩展设计上下文 |
| fw-v0.4-orca-ready | `2a14bcb` | Orca 会话、自动返修和分支实测 |
| fw-v0.4-rc | `a6c0a73` | 候选版检查与交付补漏 |
| fw-v0.4-ux | `cf48338` | 全局初始化、简写配置与 QA 交付 |
| fw-v0.4-ops.1 | `2b9b602` | 保护流式结果的 JSON 结构 |
| fw-v0.4-ops | `74344cb` | 运行控制与实时记录 |
| fw-v0.4-offline | `5d2ef8e` | GitLab 与 CI 离线集成 |
| fw-v0.3.1 | `4c8c443` | 保留证据并修复恢复路径 |
| fw-v0.3 | `422d66e` | 引入调度租约与崩溃恢复 |
| fw-v0.2 | `8931b60` | 隔离设计与交付工作流 |
| fw-v0.1 | `33fad91` | 契约与适配器 |
| fw-v0.0 | `de9b2c3` | 基础约定与本机探测 |

## 查阅与维护

- [架构蓝图](architecture/framework-blueprint.md)描述分层、数据流与现行增量。[ADR-001](decisions/ADR-001-core-decisions.md)和 [ADR-002](decisions/ADR-002-ux-and-runtime-evolutions.md)保留原始取舍。
- [历史实施基线](plans/active-v0-execution-plan.md)覆盖 V0.0 至 V0.4b。[能力矩阵](capability-matrix.md)记载当时实测环境，不能替代新版本验证。[进阶配置](advanced-reference.md)与[迁移手册](migration-from-legacy.md)按需查阅。
- 每轮只维护一份[实施计划](../templates/implementation-plan.md)。登记起点、变更原因、架构有无变化、对外兼容、验收证据和回退方法。需要更新架构时改蓝图的现行说明。仅在形成新的长期取舍时另写 ADR。
- 验证结束回填原计划。正式发布后用实际标签与提交更新本表，保留原链接。运行日志、截图和临时调研材料留在运行目录或交付系统。
