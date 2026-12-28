# 框架文档总导航与版本索引

本目录按**教程说明书、现行架构、长期决策、版本实施单**四类严格归档，禁止堆放运行日志、截图或临时草稿（过程产物统一留在被 Git 忽略的 `.agent-runtime/` 或本地 `output/`）。

## 文档分类目录

| 分类目录 | 面向人群 | 核心文档 |
| --- | --- | --- |
| `docs/guides/`（说明书与教程） | 新接入同事、项目维护人、日常使用者 | [5 分钟上手教程](guides/getting-started.md) · [Orca Bot 日常使用说明书](guides/orca-bot-playbook.md) · [老项目迁移手册](guides/migration-from-legacy.md) · [进阶与底层参考手册](guides/advanced-reference.md) |
| `docs/architecture/`（现行架构） | 框架维护人、架构审查 | [通用多 Agent 框架架构蓝图](architecture/framework-blueprint.md) |
| `docs/decisions/`（架构决策 ADR） | 框架维护人、设计追溯 | [ADR-001 核心决策](decisions/ADR-001-core-decisions.md) · [ADR-002 交互与运行期演进](decisions/ADR-002-ux-and-runtime-evolutions.md) · [ADR-003 `v0.5.0` 架构治理与跨平台边界](decisions/ADR-003-v05-architecture-and-governance.md) |
| `docs/plans/`（版本计划与归档） | 版本发布、验收审计与历史回溯 | 当前 `fw-v0.4.6` ～ `fw-v0.4.30`、`fw-v0.5-roadmap.md` 与 UI 专题版本单（见下表） · `plans/archive/`（[V0 历史实施基线](plans/archive/active-v0-execution-plan.md) · [V0 能力与联调记录](plans/archive/capability-matrix.md) · [早期设计归档](plans/archive/)） |

---

## 当前变更

| 版本或代码范围 | 重点 | 架构变化 | 决策与验证 |
| --- | --- | --- | --- |
| `fw-v0.6.4` | 统一首次回写与复验的人工阻塞/目标分支保护、动态必检并集继承、异议复验再败原单返修、可选路径收窄硬门禁与工单故障隔离 | [门禁收敛与复验闭环](architecture/framework-blueprint.md) | [实施与验收](plans/fw-v0.6.4.md) |
| `fw-v0.6.3` | [总控复核独立 QA 意见](guides/advanced-reference.md#总控复核独立-qa-意见)、保护原分支和验收、关联修复与中断恢复 | [复核和恢复路径](architecture/framework-blueprint.md) | [实施与验收](plans/fw-v0.6.3.md) |
| `fw-v0.6.2` | [关联修复单收尾](guides/advanced-reference.md#关联修复单收尾)、低风险快修、生产热修与任务优先级 | 按项目启用，保持原有交付引擎和独立 QA，见[架构蓝图](architecture/framework-blueprint.md) | [操作指南](guides/fast-fixes-and-hotfixes.md) · [实施与验收](plans/fw-v0.6.md) |
| `fw-v0.5.5`（`FW-0505`，`5886ec8`） | 三档（L1/L2/L3）交互原型组织范式（承接 `FW-0432`：产品全景、网页内场景目录、跨角色共享薄台账演练动线、非侵入演示工具与“仅审阅壳”生产隔离）及分句守卫 UI 路由 | 保持 `36` 项受管资产、前 `1,000 B` UI 摘要与 `6,000 B` 阶段预算零膨胀及 3 项纯 JS 运行依赖；`router.ts` 新增分句守卫 `mentionsPrototypeFlow` 排除架构图/测试目录/后端埋点误触；以 `fw-v0.5.4` 端到端实测 37.6 KB Diff 只读基线包通过（45 份套件 398/0/1） | [设计与验收](plans/fw-v0.5.5.md) · 本地正式标签（未推送） |
| `fw-v0.5.4`（`FW-0504`，`7249f4e`） | 只读 QA 隔离基线证据包（承接 `FW-0431` 破除 >14 KB Diff 截断死锁）、`CLAUDE.local.md` 黑名单加固与基线包异常诊断落 `transcript` | 新增 `src/engine/qa-baseline.ts`（246 行），适配器仅在非持久化只读 QA 阶段支持 `--add-dir` 挂载并在截断时安全降级无头沙盒；保持 3 项纯 JS 运行依赖与 `fw-v0.5.3` 全部熔断/可见性（45 份套件 394/0/1） | [设计与验收](plans/fw-v0.5.4.md) · 本地正式标签（未推送） |
| `fw-v0.5.3`（`FW-0503`，`97867be`） | stderr 进度、运行体检、日志折叠、Orca bridge、刷屏与停滞熔断、复验限额、必检失败快修 | 新增 `src/engine/run-observability.ts`（234 行）；同候选复验以租约防并发超额；快修复用返修预算，全绿候选仍经独立 QA 和封印校验（44 份套件 379/0/1） | [设计与验收](plans/fw-v0.5.3.md) · 本地正式标签（未推送） |
| `fw-v0.5.2`（`FW-0430`，`a458e2b`） | 根治 `secretary` 误脱敏炸 JSON：统一词段边界 `isSensitiveKey`、两步 O(N) 防绕过 `redactText`、Claude/Codex 遥测白名单、JSON 安全流式脱敏（敏感容器整块脱敏 + 深度 64 + 私有 `fix` 丢弃不安全 `blocked_files`）；`fitBudget`/`buildPrompt` 优先保留 `candidate_audit.diff`；CI 模板显式 `fetch`、`GIT_DEPTH: "0"`、`GIT_CLEAN_FLAGS: "-ffdx"` 与前置 `rm -rf -- workflow` | 严格保留 3 项纯 JS 运行依赖与模式 C 门禁；`FW-0430` 经官方 `reverify` 通过（43 份套件 365/0/1）并复放验证 示例业务仓 `f4aa85e1` 与 `600aa0fb` | [设计与验收](plans/fw-v0.4.30.md) · 本地正式标签（未推送） |
| `fw-v0.5.1`（`FW-0429`，`031e6e4`） | `fw-v0.5.0` 复审缺陷收口：`gc` 准确分类历史 `remote-<64hex>` 与完整盘点 `metadata_ledger`（`test-claims-*` 覆盖无 worktree 共享租约窗口、不存在目录退出 1）；`always_load` 多作业两轮准入、相同正文去重与准确逐项告警；`fixBlocked` 禁 `/` 与结尾 `.`；`doctor --probe-qa` 区分磁盘与角色报错；`loadOptionalApproveConfig` 放行合法 `min_free_disk_mb`；补齐 Layer A 的 `gc` 与 `fix-blocked.json` 指引 | 严格保留 3 项纯 JS 运行依赖与模式 C 门禁；`FW-0429` 实证 `diff_truncated: true` 守卫有效并经官方 `reverify` 无截断复验通过（357/0/1） | [设计与验收](plans/fw-v0.4.29.md) · 本地正式标签（未推送） |
| `fw-v0.5.0`（`FW-0428`，`4432cf3`） | 架构债清偿（`ADR-003` 取代旧 8,000 行上限，立模块级预算与诚实平台矩阵）、无损抽离 `src/cli/report-format.ts`、显式写入 `directives.receipt_bodies_omitted === true` 扩查触发、清除 `clipUtf8` 死导入、正式升号 `0.5.0` | `src/cli/report-format.ts` 119 行（12 项导出），`workflows.ts` 降至 1,394 行（重导出 3 项兼容），运行依赖严格为 `ajv`、`ajv-formats`、`yaml` | [ADR-003](decisions/ADR-003-v05-architecture-and-governance.md) · [设计与验收](plans/fw-v0.4.28.md) · 本地正式标签（未推送） |
| `fw-v0.4.20-rc.1` 增量（`FW-0427`，`006ff38`） | QA 两段式收敛指令、结构化 `fix` 阻塞诊断（`fix-blocked.json`、不退预算）、只读 `gc` 运行态盘点、`artifact_paths` 可选 `always_load` 两层优先、通用产物样例脚本与 `init --minimal` 多栈只读建议 | 新增 `src/engine/gc.ts`、`examples/artifact-checks/`；`lease.ts` 导出只读 `readLeaseOwner`；保持零删除与零新增运行依赖 | [设计与验收](plans/fw-v0.4.27.md) · 本地候选 |
| `fw-v0.4.20-rc.1` 增量（`FW-0426`，`0f09c97`） | 分离 `SelfChecking` 开发与 QA 环境、`verifySealedPass` 统一守卫发布与合并、生效超时入清单、`candidate_audit` 完整度/截断/错误显式标记、按实测能力动态披露 QA 认证强度 | 保持 `StaticGating` 纯静态与旧运行兼容；3 处合成夹具补齐封印 | [设计与验收](plans/fw-v0.4.26.md) · 本地候选 |
| `fw-v0.4.20-rc.1` 增量（`FW-0425`，`6f92b64`） | 统一 `gitlab next --run/--drain` 权威 `dispatcher_host` 校验与跨轮重建后端、全入口检查命令闭合与远端可选 `known_commands`、`doctor` 只读磁盘空间诊断（`min_free_disk_mb` 不入 `config_hash`）、紧凑 `[AW_...]` 短错误码 | 新增 `src/engine/recipe-checks.ts` 收口诊断码与配方校验；保持 `StaticGating` 纯静态与零新增运行依赖 | [设计与验收](plans/fw-v0.4.25.md) · [v0.5 路线图](plans/fw-v0.5-roadmap.md) · 本地候选 |
| `fw-v0.4.20-rc.1` 增量（`FW-0424`，`2ee605c`） | QA 报告去套话与下游预算放宽、设计锁基线前 10 秒只读预检、新增测试命名门禁与 GitLab 分页/全阶段续跑兼容 | 保持四态与强绑定验真零弱化；`buildFailureDossier` 升至 4,096 B、Issue 评论升至 6,000 字、MR 摘要升至 600 字；`pages()` 支持 `perPage=20`；`withDeliveryLease` 闭合全阶段 `beforeEdit` | [设计与验收](plans/fw-v0.4.24.md) · 本地候选 |
| `fw-v0.4.20-rc.1` 增量（`FW-0423`，`c3c3cec`） | `PausedDesign` 修订设计后原地增量继承旧候选改动、统一 `newBaseSha` 闭包、重置返修预算与堆叠防分裂 | 沿用既有状态机与静态门禁，新增纯内存 `merge-tree` / 二进制补丁预检继承、`design-resume.json` 崩溃恢复日志与 `directives.design_resume` 透传 | [设计与验收](plans/fw-v0.4.23.md) · 本地候选 |
| `fw-v0.4.20-rc.1` 增量（`FW-0422`，`b387c8b`） | QA 回执与请求 ID 轻微抄写容错、开发暂停后人工 `submit` 兜底、Orca 超时/闪断草稿快照抢救与阶段总耗时预算封顶 | 沿用既有状态机与验真门禁，新增 `refs/agent-workflow/drafts/<runId>` 与 `orca-draft.json` 草稿恢复及预算共享 | [设计与验收](plans/fw-v0.4.22.md) · 本地候选 |
| `fw-v0.4.20-rc.1` 增量（`FW-UI-EXAMPLES`，`f67a93e`） | 中文绘制意图路由补全（画名册/画工作台等且排除架构图/时序图/数据流图）与项目已认可视觉样板/`docs/design/ui.md` 优先核查 | 扩展 Design Router 意图匹配与 UI 参考指引，保持原有上下文预算与零新增托管文件 | [设计与验收](plans/ui-design-patterns.md) · 本地候选 |
| `fw-v0.4.20-rc.1` 增量（`FW-UI-CONTEXT`，`1ea2c0d`） | UI 视觉复验与组件复用指导纳入设计/开发/QA 分层预算，重要页面按批准验收复看桌面与窄屏渲染 | 扩展参考预算分配（UI 与风险共享 6,000 字节、单篇上限 2,500 字节），不改状态机与门禁 | [设计与验收](plans/ui-design-quality.md) · 本地候选 |
| `fw-v0.4.20-rc.1` 增量（`FW-0421`，`e28efc7`） | 私有仓外项目配置与接入来源核验 | `project bind` 预览 Git 主检出绑定，`project show` 与 `doctor --project` 核对配置、规则和 Skill 来源 | [设计与验收](plans/fw-v0.4.21.md) · [操作参考](guides/advanced-reference.md#external-project) |
| `FW-0420`（`d857f56`） | `doctor --project` 主检出与客户端就绪体检、8 个执行入口前置拦截、角色配置预览零写入 | 复用现有配置加载与写锁，执行前拦截不满足条件的调用，不产生无效运行记录 | [设计与验收](plans/fw-v0.4.20.md) · 本地候选 |
| `fw-v0.4.19-rc.1`，起点 `d54243b`，发布 `4221dee` | Orca 开发会话异常清理与 QA 返修复用上限，设计期单轮只读审查与可见变更确认 | 沿用既有交付阶段和项目配置。开发期允许子 Agent 并行只读查证，由主 Agent 收口写入 | [设计与验收](plans/fw-v0.4.19.md) · 已发布候选标签 |
| `fw-v0.4.18-rc.1`，起点 `709852d`，发布 `2b473d5` | 通过 QA 的开发 MR 可主动合并，新增三灯分级授权与一命令一 AC | 复用合前门禁，以已验 SHA 锁定 GitLab 合并请求，项目可关闭主动合并 | [设计与验收](plans/fw-v0.4.18.md) · 已发布候选标签 |
| `fw-v0.4.17-rc.1`，起点 `4216fa3`，发布 `6f7317f` | 自动生成的 MR 描述和交接模板改用「合前说明」普通列表，消除虚假的未完成任务计数 | 沿用现有合并前 SHA 校验和源分支配置 | [设计与验收](plans/fw-v0.4.17.md) · 已发布候选标签 |
| `fw-v0.4.16-rc.1`，起点 `8de573c`，发布 `bf5305a` | QA 身份差异明细和轻微 SHA 抄写纠正，复审后原地续跑，推送退避重试，返修原因和检查遥测 | 原地续跑沿用原运行与候选并重跑完整静态门禁。总控执行红黄灯授权 | [设计与验收](plans/fw-v0.4.16.md) · 已发布候选标签 |
| `fw-v0.4.15-rc.1`，起点 `c646af7`，发布 `8de573c` | 大型仓库优先提示本单改动的同包测试，支持为新包补首个测试，分别报告阶段信封的敏感数据与体积超限 | 路径提示优先压缩以保留失败证据，静态门禁仍按 Git 差异逐文件校验 | [决策与复验](plans/fw-v0.4.15.md) · 已发布候选标签 |
| `fw-v0.4.14-rc.1`，起点 `2434bd7`，发布 `054dadd` | `config_dir` 多后端隔离（Claude 多后端与原生 Codex/ZCode 共存）、`agy` 只读无头修复、内置默认精简配置、`remote-checks/` 独立落盘、同方案多切片连续堆叠规约与文档分类归整 | 沿用既有分层与状态机；新增可选 `RuntimeSpec.config_dir`、内置角色默认值及 `.agent-runtime/remote-checks/`（读取兼容旧路径） | [决策与复验](plans/fw-v0.4.14.md) · [5 分钟上手](guides/getting-started.md) · [Bot 说明书](guides/orca-bot-playbook.md) · [进阶配置](guides/advanced-reference.md) · 已发布候选标签 |
| `fw-v0.4.13-rc.1`，起点 `4cbe6a4`，验收 `fce1161` | 托管角色覆盖与 `role` 统一切换、授权 `reverify`、远端前 `--probe-qa`、告警误判修复、轻量 Effort/Token 遥测与精简 MR 摘要 | 沿用既有配置加载与指纹校验，新增项目私有 `.agent-runtime/overrides/`，不新增第二套配置层或状态 | [决策与复验](plans/fw-v0.4.13.md) · [安装与切换](../README.md) · [进阶配置](guides/advanced-reference.md) · 已发布候选标签 |
| `fw-v0.4.12-rc.1`，起点 `bd5377c`，发布 `4cbe6a4` | Codex 强度、按需 QA 探测、复用会议原单与 MR 验收摘要 | 沿用既有阶段，CI 可校验验证版本并关联截图，初始化和审批精简 | [决策与复验](plans/fw-v0.4.12.md) · [原单接入](guides/advanced-reference.md#issue-intake) · [验证版本与截图](guides/advanced-reference.md#ci-identity) · 已发布候选标签 |
| `fw-v0.4.11-rc.1`，起点 `306cdd7`，验收 `46dd1ab` | 防重复交付、减少无关上下文、安装与分支保护 | 复用现有租约，可选作业关联与两路固定检查，默认顺序不变 | [决策与复验](plans/fw-v0.4.11.md) · [并行配置](guides/advanced-reference.md#parallel-checks) · [部署作业](guides/advanced-reference.md#deployment-evidence) · 本地候选 |
| `fw-v0.4.10-rc.1`，起点 `150926a`，实现 `8c41447` | 环境验收批次记录、跨工作区交接与 Bot 简报 | 沿用原有阶段，配置合后验收的项目在关单时校验证据 | [变更与验证](plans/fw-v0.4.10.md) · [批次示例](guides/advanced-reference.md#deployment-evidence) · [交接快照](guides/advanced-reference.md#handoff-snapshot) · 本地候选 |
| `fw-v0.4.9-rc.1`，起点 `966b2db`，指南 `268f2e8` | 团队配置同步、定期开票并发与真实 HTTP 验收 | 框架执行层不变。专项命令和隔离环境由项目维护 | [接入和验收](plans/fw-v0.4.9.md) · [如何选集成验证](guides/advanced-reference.md#integration-checks) · 本地候选 |
| `fw-v0.4.8-rc.1`，起点 `0c9ff8d`，代码 `729d6ba`，快照 `966b2db` | 按变更触发构建、分开记录 Playwright、CDP 与 Ego、215 发票集成环境 | QA 必检队列按目标配置追加构建，保留现有执行层与审批 | [决策与验证](plans/fw-v0.4.8.md) · [构建配置](guides/advanced-reference.md#build-checks) · 本地候选 |
| fw-v0.4.7 候选，起点 `c93c03d`，代码 `9a6fb45`，引用修订 `7662832` | 多项目目标选择、远端必检、GitLab 交接 | 执行目标可绑定环境，沿用现有分层 | [设计与验证](plans/fw-v0.4.7.md) · [团队接入](guides/advanced-reference.md#team-qa) · [示例业务仓 与 215 实跑](plans/fw-v0.4.7.md#sample-app-215) · [引用与验证顺序](plans/fw-v0.4.7.md#fw-047-links) · 独立 QA 通过，未发布 |
| fw-v0.4.6 候选，起点 `bd5377c`，代码 `0834374`，文档整合 `539330d` | 交接、验收和恢复、角色模型与强度 | 调整既有边界与返回值，沿用两层执行结构 | [方案、复验与本地快照](plans/fw-v0.4.6.md) · 独立 QA 通过，未发布 · [示例业务仓 本地接入与补测](plans/fw-v0.4.6.md#sample-app-接入复核) |
| `314551d..bd5377c` | 项目专属 Bot、原型接力、堆叠 MR、按验收条件预载检查、多轮补测和超时配置 | 扩展调度与任务依赖，默认允许堆叠 | [使用入口](../README.md)、[架构演进](architecture/framework-blueprint.md) |

## 设计期方案审查

- 适用于 `feature`、`arch`、`module`、`system`，以及 `risks` 非空或涉及数据库表结构变更的方案。其余 `bug_fix` 与 `quick_change` 默认跳过。需求对齐并写完 `docs/plans/<topic>.md` 草稿后、交主人最终拍板前，在全新上下文中做最多 1 轮物理只读方案审查。审查仅在设计期进行，不进入交付 QA、不触发远端 CI、不建交付工单。
- 常规功能优先用宿主自带的物理只读子 Agent。架构、大模块或数据库变更优先用 Bot 自定义区或主人当次指定的跨模型物理只读通道，例如原生只读工具或操作系统级只读沙盒。只读沙盒须保留查文件能力。没有工具白名单的 `orca agent launch` 禁用于此审查。审完用 `git status` 核对零意外改动。
- 将每条意见标为 `P0`、`P1` 或 `P2`。纯内部实现指用户从界面操作、导出文件、持久化数据和业务结果中感知不到的改动，例如命名、拆分函数、补齐内部测试路径或 AC 技术校验。总控直接吸收合理的 `P0` / `P1` 技术补漏，忽略 `P2` 风格建议。
- 界面或前端可见的字段、标签、按钮、列、提示、交互步骤和导出 Word/PDF 展示内容，以及业务规则、权限、错误语义、表结构、历史数据和对外接口契约的变更，均须请主人拍板。连同 `P0` / `P1` 实质分歧放入 `Needs you` 方案确认卡片，按 ① 变化 ② 影响 ③ A/B 选项及推荐呈报。

## 总控建单预检与分级授权

- **建单前检索测试**。改动既有业务逻辑、编号、文件名、文案、响应头或旧测试前，先用 `rg` 或 `git grep` 全仓检索受影响的测试，将文件列入 `write_paths`，并在 `test_diff_justification` 中引用已批准设计的完整 SHA。
- **先校验二进制附件**。下载 PDF、DOCX 或图片后，用 shell 核对文件大小和文件头，例如用 `wc -c` 和 `od -An -tx1 -N8` 核对字节数及魔数（`%PDF-`、`PK`、PNG、JPEG）。完成校验后才调用读图或读文件工具，避免无效附件使会话报错。
- **一命令一 AC**。每条必检命令对应一条独立的 `acceptance`，并填入该条的 `command`。多条必检命令须拆成多条 AC。
- **绿灯按推荐自动推进**。常规流程动作不涉及业务逻辑、功能交互、架构、数据结构或生产环境时，按下列范围推进，无需发送 `Needs you`。
  1. 将已确认方案的纯设计文档（`docs/plans/*.md`）提交到开发集成分支锁定基线 SHA。这次提交只包含设计文档。
  2. 多任务默认单轨串行排队。可采用仅作用于本机仓库的无害 Git 传输参数。
  3. 开发集成分支的 MR 已走完交付工作流、必检和独立 QA 均通过、候选与已验 SHA 一致且未触发红灯时，按依赖顺序用 `agent-workflow approve --merge --execute --run ID` 原子合并并按配置清理本单源分支。使用引擎入口，禁止手写合并脚本。若 `gitlab.auto_merge: false`，沿用人工合入后的收尾流程。
  4. 无数据库 SQL 迁移或环境配置变更的常规批次，已获合后验证或批次授权时，自动推进测试验证环境实测，凭验收记录执行 `agent-workflow gitlab close` 并汇总汇报。
- **黄灯可原地续跑**。仅因漏填 `test_diff_justification` 或漏列 1～2 个同契约测试文件而暂停时，总控先逐文件只读检查差异，确认符合已批准设计，无删除或替换测试、无新增 `skip`、`only` 或 `t.Skip`，无弱化断言，也不涉及金额、权限、租户、并发或迁移的高风险断言。仅补齐说明或增补遗漏路径，注明“总控按已批准设计复核，交独立 QA 二次校验”，再执行 `agent-workflow resume --run ID --redline-reviewed` 重新过完整静态门禁，最终合并汇报用一句话说明。
  - 若仅因建单漏配一条已有白名单检查命令而使 QA 判为 `inconclusive`，补齐该命令及对应 AC，复用原候选 SHA 重跑验收，并在合并汇报中用一句话说明。
- **红灯停下请示**。删除或替换测试、新增跳测或聚焦、疑似弱化断言或无法确认影响、高风险核心断言偏离、新需求首次定稿、变更业务口径、功能交互、接口契约或架构、出现 `design_defect`、新增或修改数据库表结构（SQL 迁移）、外部依赖或部署环境配置、未经授权合并生产或发布分支、改受保护分支（绿灯范围内已确认的纯设计文档除外）、删除非本单分支、发布生产环境、使用未授权的付费模型或返修预算耗尽，均须人工决定。
- 任何界面或前端可见字段、文案或展示内容的变更均属于红灯范围，按业务或功能变化请主人拍板。
- **请示只写三点**。① 用一句业务语言说明发生了什么。② 说明为何需要拍板及影响的业务或风险。③ 给出 A/B 两个选项并推荐其中一个。报错栈和文件清单留在诊断记录里。

## 版本沿革

上表中的 `-rc.1` 为候选版本，发布状态见对应条目。下表列出此前的 Git 标签，短提交号指向代码提交。用 `git describe --tags --always --dirty` 查当前检出版本，用 `git diff <旧标签>..<新标签> --stat` 查版本间的实际差异。从 `fw-v0.4.11-rc.1` 起，`agent-workflow --version` 用包版本显示框架里程碑，早期版本按 Git 标签核对。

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

## 查阅与维护约定

- 使用与接入教程统一放在 `docs/guides/`；现行架构只维护 [架构蓝图](architecture/framework-blueprint.md)；长期设计取舍写入 [ADR-001](decisions/ADR-001-core-decisions.md)、[ADR-002](decisions/ADR-002-ux-and-runtime-evolutions.md) 与 [ADR-003](decisions/ADR-003-v05-architecture-and-governance.md)。
- [历史实施基线](plans/archive/active-v0-execution-plan.md)覆盖 V0.0 至 V0.4b，[早期能力矩阵](plans/archive/capability-matrix.md)记载当时实测环境，均已归入 `docs/plans/archive/`。
- 每轮新版本只维护一份 `docs/plans/fw-v*.md`（参照[实施计划模板](../templates/implementation-plan.md)），登记起点、变更原因、架构有无变化、对外兼容、验收证据和回退方法；里程碑结束后将过时草稿移入 `docs/plans/archive/`。
