# ADR-003 `v0.5.0` 架构体量治理、确定性防线与跨平台诚实边界

状态为定稿（随 `FW-0428` 锁基线审查并经合入签核后生效），作为 [ADR-001](ADR-001-core-decisions.md) 与 [ADR-002](ADR-002-ux-and-runtime-evolutions.md) 的增量演进记录。不修改 `ADR-001` 与 `ADR-002` 的历史追溯性；现行路线与实证依据见 [FW v0.5 演进总方案](../plans/fw-v0.5-roadmap.md)。

## 背景：ADR-002 决策 17 的体量欠账

`ADR-002` 决策 17 曾约定核心源码 `src/` 非测试 TypeScript 维持 **`≤ 8,000` 物理行**（当时实测 `7,872` 行）。随 `FW-0420`～`FW-0424` 仓外项目绑定、UI 指导、交付容错、`PausedDesign` 增量续跑与 QA 反套话增强，`src/` 在 v0.5 规划起点（`94789ce`）达到 **`11,739` 行**；随 `FW-0425`～`FW-0427` 补齐派单归属、配方闭合、双环境分离、统一 PASS 封印、只读 `gc` 盘点与 `always_load`，在 `006ff38` 实测为 **`12,598` 行**（超出旧上限 `4,598` 行）。

经复盘，超出的代码均为可验证的模式 C 确定性安全与跨项目通用能力（而非无序冗余脚本）。强行删减至 `8,000` 行会直接削弱防错、封存与恢复保护。因此立本 ADR 正式取代 `ADR-002` 决策 17 中的僵化全仓行数上限，改立可持续的模块级治理与质量边界。

## 增量决策（22–26）

| 演进编号 | 主题 | 定稿决策与约束边界 |
| --- | --- | --- |
| **22** | **依赖硬红线与模块级渐进拆解（取代决策 17 全仓 8,000 行上限）** | ① 运行期外部依赖继续严控为纯 JS 的 **`ajv`、`ajv-formats`、`yaml` 三项**，零 C++ 编译依赖、零守护进程、零新增运行依赖；<br>② 取消全仓 `≤ 8,000` 物理行僵化上限，改为模块治理：新增独立源码模块目标 **`≤ 450` 行**（单一职责）；<br>③ 存量超过 `900` 行的热点文件（当前为 `src/cli/workflows.ts`、`src/integrations/gitlab.ts`、`src/engine/runner-delivery.ts`）禁止继续堆入可独立的纯辅助/格式化逻辑，随实质改动渐进抽离；`FW-0428` 先从 `src/cli/workflows.ts`（1,501 行）无损抽离纯报告/拓扑格式化函数至 `src/cli/report-format.ts` 并保留公共重导出兼容性。 |
| **23** | **派单归属、配方闭合与只读体检（固化 `FW-0425`）** | ① `gitlab next --run/--drain` 统一强制校验 `dispatcher_host` 主机归属，并在跨轮间重建后端；<br>② `approve`（在成功解析完整配置时）、`deriveDeliveryRecipe` 与显式配方统一执行检查命令闭合校验（禁止本地静默丢弃未知 `ac.command`），远端 `gitlab-ci`/`ssh` 目标支持可选 `known_commands`；<br>③ `doctor` 输出只读磁盘可用空间诊断（可选 `min_free_disk_mb`，不入 `config_hash`）；关键配方与门禁错误携带稳定 `[AW_...]` 短错误码与恢复提示。 |
| **24** | **分离环境、统一 PASS 封印与如实披露（固化 `FW-0426`）** | ① `SelfChecking` 严格按开发侧 `environment_target` 与 `devExpectedBuildId` 验真，不与 QA 环境混用（`reverify` 跳过开发侧 `isolated_test` 检查，`cancel` 跳过环境校验）；<br>② `publishDelivery` 与 `approve --merge`（含 `--execute`）共享唯一 `verifySealedPass` 守卫，封印缺失/损坏/不匹配时阻断全部 Issue/MR PASS 写入与合并（注：独立人工关单路径 `gitlab close` 校验合入 SHA 与路由，不重读封条）；<br>③ 运行清单持久化生效超时（向后兼容旧运行缺失可选键），防同 `config_hash` 漂移；<br>④ `candidate_audit` 显式披露 `changed_files_total`、`changed_files_truncated`、`diff_truncated` 与固定安全 `diff_error`；GitLab QA 提示按 `expected_ref_sha` 实测能力动态披露认证边界。 |
| **25** | **QA 两段式收敛、阻塞诊断、只读 `gc` 与 `always_load`（固化 `FW-0427`）** | ① 单次 QA 调用内分 **Step 1（全档位必做：回执/AC/写域/冻结设计/真实断言）** 与 **Step 2（有界扩查）**，高风险、任一 diff 截断/错误、`design_truncated`、`design_excerpt` 缺失或 **`receipt_bodies_omitted === true`**（`FW-0428` 显式写入指令）均须触发扩查，绝不新增软放行状态；<br>② `fix` 可选阻塞回执写入 `fix-blocked.json` 并复用既有 `Paused` 与已扣预算（不增模型自选状态、不退预算）；<br>③ `agent-workflow gc` 严格只读盘点（零写入、零加锁、零删除），映射开发与 QA 哈希 worktree，外机 lease 不做 PID 探测；<br>④ `artifact_paths` 可选 `always_load: true` 在下载名额与正文字节预算两层优先送达并显式报缺；新增纯 stdlib 文档/UI 产物校验参考脚本与 `init --minimal` 多栈只读建议。 |
| **26** | **延后/否决边界与诚实跨平台矩阵** | ① **明确砍掉或延后至 v0.5 之后**：`worktree.shared_symlinks`（砍掉，防主仓污染与提交泄露）、`static_guards` 塞入 `StaticGating`（否决，守住纯静态零执行边界）、Orca Plugin/`.worktreeinclude`/Automations（砍掉）、`batch_mode` CI（延后）、`--parallel N` 多车道（延后）、自动切付费 `qa.fallback`（延后）、`risk_overrides` 自动降档（冻结）、GitHub 后端（延后，待真实业务仓验证）；<br>② **诚实平台矩阵**：发布说明必须逐项区分通过、失败、默认跳过与未执行项，不得用旧版本或容器结果冒充其他平台通过。截至本 ADR 锁基线时：`FW-0427`（`006ff38`）已在 macOS（Node 22）实测全量通过（341 通过 / 0 失败 / 1 默认跳过）；`fw-v0.5.0`（`FW-0428`）本机验收结论待合并签核时按候选 SHA、OS 与 Node/Git 版本如实回填；Ubuntu 容器（Node 22 / Git 2.39.5）仅在 `FW-0420` 节点实测通过（旧版 Git 2.34.1 被正确提前拒绝）；`FW-0425`～`FW-0428` 在 Linux 容器、Windows 原生、WSL 2 与真实远程 Linux 虚拟机均尚未复测；真实双客户端 File-Out 冒烟默认跳过；真实业务仓上的两段式 QA A/B 提速幅度与 `completed:false` 遵循度待上线实测。 |

## 兼容性与恢复约束

- 保留既有 `.agent-runtime/runs/<runId>/` 旧运行续跑兼容性：`stageTimeoutMs`、`checkTimeoutMs`、`devExpectedBuildId` 均保持可选缺省兼容；`gc` 保持纯只读不误删 `Paused` 运行；外部项目绑定（`FW-0421`）与仓内 `.workflow/project.yaml` 互斥校验不变。
- 活动中的 `docs/plans/*.md` 保持原路径不动，避免破坏在途或历史运行的 `designGate` 路径引用。
- 若未来某模块需要打破“新增 `≤ 450` 行”软预算或引入第四项运行期依赖，须先修订或新增 ADR 并获用户明确批准。
