# 通用多 Agent 框架架构蓝图

从[版本索引](../README.md)查当前候选、发布点和验证结果。下方 v3.0 正文保留原始设计和目标目录，部分目标跨越多个里程碑。历史取舍见 [ADR-001](../decisions/ADR-001-core-decisions.md)、[ADR-002](../decisions/ADR-002-ux-and-runtime-evolutions.md) 与 [ADR-003](../decisions/ADR-003-v05-architecture-and-governance.md)，历史范围见 [V0 执行计划](../plans/archive/active-v0-execution-plan.md)和 [v3.0 签字版](../plans/archive/2026-12-06-final-execution-plan-v3.md)。

## 当前实现与候选增量

### fw-v0.6.4 门禁收敛与复验返修闭环

`role check` 只读核对本地交接、动态必检、权限与预算。GitLab 模式下查询凭据属主，不读取远端工单或 MR。正式复验、首次 QA 回写和中断补发再核对工单阶段、认领、运行归属及 MR 源分支、目标分支和候选。交接分步写入，每次只认可本步允许的字段变化。人工阻塞、撤销认领或无法核实的部分写入会停止流程，保留原单供核对。框架中断可凭同一次交接记录恢复，上游合入后仍允许堆叠改指。每次候选进入 QA 前持久化实际触发的动态必检清单，复验与关联修复合回统一取并集重验。复验保持 QA 只读，派生新运行后旧运行在 GitLab 与纯本地模式均封存为审计记录；若复验再次确认可返修缺陷且原开发链路授权与累计预算有效，总控可在最新运行通过 `review-qa` 批准回原 MR 返修，并可通过可选 `write_paths`、`exclude_paths` 在静态门禁强制收窄本次修改文件。工单回写保留 `web` 头部验收项并限定勾选区间，全仓索引隔离单张坏单，`hold` 暂缓单不阻塞独立任务自动选单。

### fw-v0.6.3 缺陷复核和恢复

`beginDelivery` 给新 CLI 运行锁定复核策略，续跑读取原清单。独立 QA 提出可返修缺陷时，引擎保留原请求、候选、报告和封存摘要，写入 `Paused`。总控通过[复核入口](../guides/advanced-reference.md#总控复核独立-qa-意见)核对事实、必要性和范围，先写入含原报告的决定记录，再原子更新运行状态。授权复用调度端、账号和原归属。审批标识绑定请求、候选、报告、配置、操作者和上次决定。批准后沿用状态机扣一次预算，后续按原产品或测试权限编辑，独立 QA 不拥有审批权。可争议的报告不能直接改成通过。这里只校验授权和证据关联，事实和必要性由总控判断。

```mermaid
flowchart LR
  Q[独立 QA] -->|通过且证据齐全| M[原合并门禁]
  Q -->|可返修缺陷| R{总控逐项复核}
  R -->|真实且必须修| F[授权范围内返修]
  F --> C[新提交重新检查] --> Q
  R -->|证据有争议| V[同一候选只读复验] --> Q
  R -->|信息不足或越界| H[暂缓并记录理由]
  H -->|补证后重新预览| R
```

单调度端用现有运行及工单租约保护审批、补发和合并。退回单保留原归属，创建分支使用空预期，续推核对旧头并验证继承关系。新设计从获批基线重建时须有明确的旧候选和已继承改动记录。普通合并在写前检查当前 Issue、MR 和完整通过证据，人工正文在原对象内局部更新，日志继续脱敏。GitLab 不提供跨对象原子事务，仍需避免并行改动。

交接前先保存与请求及报告绑定的意向。断线后查实际状态，仅补缺失的阶段或评论，保留人工阻塞。热修首建 MR 先记录创建意向，恢复只绑定原请求与唯一 MR，不授予生产合并能力。复验保留原命中的构建，并用新目标重新执行。按封存的重试链和每次合回记录追溯同层及嵌套修复。缺少历史证据时停止自动收尾。

### fw-v0.6.2 关联修复单的终态

修复单合回父分支后进入 `stage:repair-landed`。普通 `gitlab close` 继续要求直接落入集成分支。根单验收关闭后，Bot 检查其关联单，从根向下分别调用 [gitlab close-repair](../guides/advanced-reference.md#关联修复单收尾)。预检只读，显式执行只允许目标单从已合回转为已关闭的 `stage:done`。无需重跑交付引擎，旧运行和配置保持原样。

CLI 逐级核对当前归属、GitLab 身份、审批与独立 QA，沿合回日志及同单复验、授权返修的交接记录追到根单。默认 QA 模型已变更时，只用封存结果中的原模型名在内存中重算配置指纹，仍须匹配原指纹。逐级核对已合并 MR 的项目、分支、提交和本地 Git 关系，要求根单原目标即集成分支。后端校验已关闭上级的受管摘要和本单环境证据。执行时按固定顺序持有运行与归属租约并重做校验，写前再读各单，单次更新保留人工正文、写入关联和验收摘要、切换阶段并关闭指定单，随后回读。重复执行须与归档一致。GitLab 跨单没有原子事务，遇并发变化或结果不明先只读对账。禁止用该入口合并、部署或关闭根单。

### fw-v0.6.1 候选的交付路径

[快修、生产热修和队列](../guides/fast-fixes-and-hotfixes.md)共用同一个交付引擎、审批、工作树、运行租约和证据存储。项目通过 `delivery_policy` 分别启用三个能力，缺省沿用原流程。优先级决定何时领取，风险决定检查强度，线上版本和审批决定变更能去哪个分支。这三个判断互相独立。普通开发和生产热修均须通过独立只读 QA。

```mermaid
flowchart TD
    A[已批准的任务和设计版本] --> B[单调度端在交接点选单]
    B --> C{生产热修}
    C -->|否| D[项目原有开发基线与目标]
    C -->|是| E[核对线上提交、保护分支、验证目标及审批]
    D --> F[锁内复核并记录归属]
    E --> F
    F --> G[开发、静态门禁和自测]
    G --> H[核对候选分支及 MR 交接]
    H --> I[按累计差异升级检查并执行必检]
    I --> J[独立 QA 与回执核验]
    I -->|符合必检失败返修条件| K[按授权及剩余次数返修]
    J -->|有阻断缺陷| P{总控复核}
    P -->|批准| K
    P -->|争议或越界| R[复验或暂缓]
    K -->|新候选| G
    J -->|同一提交通过| L[待合并]
    L --> M[按原规则处理普通 MR]
    L --> N[生产由负责人核准合并和发布]
    N --> O[核验部署、两路回同步与人工关单]
```

图示 GitLab 主路径。确认不足时保留原运行并暂停。只读复验从原候选进入门禁，不获得开发权限。合入与上线是不同的事实。

| 责任位置 | 判定、持久化与恢复 |
| --- | --- |
| `engine/priority-queue.ts`、`integrations/gitlab.ts` | 看板保存等待单，调度租约内保存一条预留，Issue 租约内复核归属。启动前检查设计。预检失败且无归属、运行目录、状态和租约才释放空预留。已取消的历史交接在队列中跳过。暂停、未知归属或冲突不能重领。 |
| `cli/workflows.ts`、`engine/quick-fix.ts`、`engine/runner-delivery.ts` | 初次按任务分类，之后按真实差异和返修计数复核。后续处理的常规强度随配方和运行输入保存。标签变化不会使续跑降为快修。基础、审批、按路径及构建检查继续生效。 |
| `cli/reverify.ts`、`cli/linked-repair.ts` | 沿用原归属、候选和复验预算。复验统一保留原配方、当前必检和已核实的关联检查。角色预检核对本地清单，正式执行再核验关联证据与目标登记。切换模型不能改变授权。 |
| `cli/production.ts`、`cli/hotfix.ts` | 生产从已部署提交派生独立分支，审批与执行分别核对开发和 QA 的 CI 提交。要求异机 QA 的项目当前无法使用该热修交接。恢复先确认原归属、同项目同 MR、审批和远端提交。提交已发布时按原作者和交接快照查缺补漏，真实返修才对原头提交做受限推送。若返修推送已完成而工单仍停在上一个候选，核对原交接记录和提交链，再更新同一 MR 的说明与工单。查询与收尾可重放原覆盖文件，仍校验配置指纹，收尾授权另取自可信配置。 |
| QA 适配层与 `contracts/result.schema.json` | 命令结果认引擎回执，静态审查缺陷写入总体失败和摘要。只在身份完全一致、已登记命令有唯一成功固定回执、未做补测且其余记录可核对时，把误报为已执行但无引用的失败补测记作未运行。纠正写入转录，保留原失败和固定回执，继续校验契约和封存结果。通过报告不能使用此纠正。 |

版本切换及恢复按[同一实施计划](../plans/fw-v0.6.md)执行。旧运行留在原调度目录和旧安装，现场无在途运行后再升级。候选程序、受管说明和项目策略分开交付，测试环境与生产环境由项目登记。

[`fw-v0.5.5` 方案](../plans/fw-v0.5.5.md)在保持 `36` 项受管资产与 `6,000 B` 参考预算零膨胀的前提下，于 `.agents/references/ui-prototype-seam.md`（前 `1,000 B` 内补齐“仅审阅壳”边界、末尾新增分档章节）、`ui-design-quality.md` 与设计/总控/Bot 接力规程沉淀 L1 免原型 / L2 模块工作台（保留完整外层导航壳与相邻兄弟页签，可选 `baseline` 对照） / L3 系统全景（首屏产品全景地图）三档交互原型范式及五项网页内建导览结构（场景目录四要素一键直达、跨角色共享薄台账加 `proto:` 前缀、非侵入演示工具与生产隔离），并在 `src/engine/router.ts` 新增分句守卫 `mentionsPrototypeFlow` 精准识别全景/动线/场景目录同时排除架构图、测试目录与后端埋点误触。

[`fw-v0.5.4` 方案](../plans/fw-v0.5.4.md)新增 `src/engine/qa-baseline.ts`（246 行），在独立 QA 阶段为大变更生成位于系统临时目录的只读隔离基线证据包（`candidate.diff`、`changed-files.txt`、`baseline/<relPath>` 与 `static_test_gate`），仅在非持久化只读 `test` 阶段通过 `--add-dir` 挂载（对 `.claude`、`CLAUDE.md`、`CLAUDE.local.md`、`AGENTS.md` 等指令目录/文件做路径段拦截，构建异常时经 `onDiagnostic` 脱敏写入运行转录与进度通知），并在发生截断时自动将 Orca Chat QA 降级到无头只读沙盒、64 KiB 裁剪末级先释出内联文件列表保基线索引，消除 `> 14 KB` Diff 截断导致的 QA `inconclusive` 死锁。

[`fw-v0.5.3` 方案](../plans/fw-v0.5.3.md)将运行体检、进度和脱敏日志折叠收口到 `run-observability.ts`，Orca bridge 在主工作树挂载实时终端。工作树同步或删除只认已登记的受管次级工作树。原生流式适配器以首因触发早停并等待进程组回收。复验按计划和候选 SHA 在租约内计数并占位。已验真的必检失败可从 `ReadyForTest` 直接进入产品返修，复用既有返修预算。进入 `AwaitingMerge` 仍需同一候选在 `Testing` 通过独立 QA 与封印校验。

截至 `bd5377c`，同一项目由总控发起、确定性引擎推进。GitLab 堆叠 MR 允许上游待合入时准备下游分支。它仍要按依赖核验合入顺序，队列的连续执行也不等于多个写入者同时抢单。

[fw-v0.4.6 方案](../plans/fw-v0.4.6.md)沿用设计与执行分层、单调度器、隔离工作树、独立验收和人工合并。变化集中在四个接缝。

| 接缝 | 候选设计 | 保留的约束 |
| --- | --- | --- |
| 配置 → 执行 | 按角色选择客户端、模型与可选推理强度，展示请求来源 | 保留每个角色的工具、主机、执行与环境边界，配置选择无法证明供应商实际路由 |
| 开发 → QA | 可选交接文字解释业务与复测入口，引擎提供版本与检查事实 | 文字不会改变证据、状态或授权，QA 独立形成结论 |
| QA → 返修或合入 | 固定检查和验收逐项核实，失败原因随当前候选交给修复者 | 旧结果不能替代新版本验收，测试修复与产品修复的写域分开 |
| 引擎 → GitLab | 区分运行中断、测试结论、合入与后续环境验收 | 设计版本、开发起点、测试候选、合入版本和环境制品各有来源，按项目风险决定是否补充整批验证 |

[fw-v0.4.7](../plans/fw-v0.4.7.md) 继续沿用以上分层。项目可给执行目标绑定一个已登记的隔离环境，新任务选择位置时随目标解析。个人 SSH 身份留在调用端，项目保留取码、执行入口及验收责任。远端按任务选择必检命令，保留默认检查。交接使用稳定的信息结构与自然语言说明，输出和证据分离。参见[团队接入](../guides/advanced-reference.md#team-qa)。

[fw-v0.4.8](../plans/fw-v0.4.8.md) 在 QA 必检队列前增加可选的[构建选择](../guides/advanced-reference.md#build-checks)。引擎比较锁定基线与候选的 Git 差异，按所选执行目标的目录或文件规则追加构建，再执行原有必检。项目维护受信命令及运行环境。浏览器入口分别留证，复用原有 QA、返修和人工确认流程。示例业务仓 的临时数据库、文档渲染和浏览器安装属于 215 的项目配置。

[fw-v0.4.9](../plans/fw-v0.4.9.md) 沿用相同的命令派发与回执校验机制。[集成验证指南](../guides/advanced-reference.md#integration-checks)按业务风险选择实测范围。示例业务仓 在受保护的验证入口登记定期开票专项，隔离数据库、浏览器与测试身份由项目维护，现有项目无需增加配置文件。

[fw-v0.4.10](../plans/fw-v0.4.10.md) 保留原有调度和审批阶段。GitLab 项目配置了 `post_merge_stage` 时，本地运行结束后任务仍待环境实测。关单时核对[验收人提交的批次记录](../guides/advanced-reference.md#deployment-evidence)和已合入的 QA 候选，在一次 Issue 更新中保存本单验收结果、更新标签并关闭。没有环境阶段的项目保持原流程。[交接快照](../guides/advanced-reference.md#handoff-snapshot)从本轮运行记录生成，供跨工作区查找原始依据，授权和当前任务状态仍由原流程判断。

[fw-v0.4.11](../plans/fw-v0.4.11.md) 在同一调度目录内按 GitLab 项目和 Issue 互斥交付，保留对当前候选的授权只读复验。独立 QA 默认按序检查，GitLab CI 目标可用 [parallel_checks](../guides/advanced-reference.md#parallel-checks) 指定已隔离的相邻固定检查，最多两路。已配置环境验收的项目可校验部署作业是否包含本单落地提交。实际运行版本和业务结果仍须现场确认。

[fw-v0.4.12](../plans/fw-v0.4.12.md) 继续使用原有角色、检查目标与环境。按模型验证强度，真实 QA 探测只在显式请求时运行。单项审批可以[复用原 Issue](../guides/advanced-reference.md#issue-intake)。GitLab CI 可[锁定验证分支提交](../guides/advanced-reference.md#ci-identity)，结合环境构建标识核验作业。已核实归属、MR 和候选的交付可更新一条 QA 摘要，按需附上本次作业的截图目录。合并条件仍由原有证据和审批流程决定。

[fw-v0.4.13](../plans/fw-v0.4.13.md) 在既有配置加载器与有效配置指纹之上引入受控的 `role show/set/clear/default` 统一角色切换入口，把任务级临时覆盖收口到项目私有 `.agent-runtime/overrides/`（告别手写 `once.yaml`，结单自动清理），并补充远端 CI 前可选 `--probe-qa` 预检与已有完整候选换模型重审 `reverify --run ID`。

[fw-v0.4.14](../plans/fw-v0.4.14.md) 为 `RuntimeSpec` 新增可选 `config_dir`（为 `claude` 注入独立 `CLAUDE_CONFIG_DIR` 并剥离父进程串号环境变量、为 `codex` 注入独立 `CODEX_HOME`，支持多供应商共存且纳入配置指纹），修复 `agy` 只读无头 `--mode plan` 冲突，内置角色/工具/本地环境缺省值以进一步瘦身 `project.yaml`，将新建远端意图隔离至 `.agent-runtime/remote-checks/`（读取兼容旧路径），明确同设计多切片默认连续堆叠交付规约，并将框架文档统一划分为 `guides/`、`architecture/`、`decisions/`、`plans/` 四区。

[fw-v0.4.15](../plans/fw-v0.4.15.md) 对大型单体仓库的 `testRepairPaths` 做有界化压缩（当同包存量测试文件超过阈值时，优先列出本单 `baseSha..head` 已改动的测试文件并折叠为目录级同包测试通配项，同时支持尚无测试的新包目录创建首个测试文件，提交后仍由 `checkStaticDelta` 逐文件执行硬写域校验），在 `workflows.ts` 裁剪信封时优先折叠超长 `allowed_paths` 以保护 `failure_dossier`，并将敏感信息报错与 64 KiB 体积上限报错精确拆分。

[fw-v0.4.16](../plans/fw-v0.4.16.md) 消除长耗时实跑中的 4 类确定性摩擦：① QA 身份漂移逐字段报错，同步只读 QA 在 `request_id`/`build_id` 匹配时自动规范化 `tested_commit` 1～2 位抄写偏差或 `>=7` 位合法前缀并写入 transcript；② 新增 `resume --redline-reviewed`，支持 `PausedRedline` 在仅更新 `test_diff_justification` 或严格扩充 `write_paths` 时原地续跑并重跑完整静态门禁；③ `pushCandidateBranch` 对瞬时网络/5xx 退避重试，0 改动返修透传脱敏 `handoff.summary` 且不覆盖既有交接文件，重复缓存检查遥测按四元组去重；④ 在 Bot 模板与说明书沉淀建单前 grep、二进制魔数校验、红/黄灯分级授权与三点人话请示模板。

[fw-v0.4.17](../plans/fw-v0.4.17.md) 将自动生成的 MR 描述与 `templates/gitlab/handoff-mr.md` 中的静态 `- [ ]` 复选框替换为普通 `## 合前说明` 列表，消除已合并 MR 长期显示虚假未完成任务计数的问题，同时完整保留 `approve --merge` 的 SHA 自动核验与 `remove_source_branch` 动态策略。

[fw-v0.4.18](../plans/fw-v0.4.18.md) 为 `approve --merge` 新增可选 `--execute` 原子合并开关（在完成全部合前门禁与堆叠 retarget 后，携带 `sha: passedQaSha` 与 `should_remove_source_branch` 调用 GitLab 合并接口一步收尾 `Done`，遇 `409` HEAD 漂移自动退回 `StaticGating`，并支持 `gitlab.auto_merge: false` 项目级禁用），同时在通用 Bot 模板、总控 Skill 与说明书落地“绿灯按推荐自动推进 / 黄灯合规原地续跑 / 红灯三点人话请示”三灯规约与“一命令一 AC”建单防漏检规则。

[fw-v0.4.19](../plans/fw-v0.4.19.md) 补齐 `OrcaBridge` 开发会话复用的生命周期护栏（超时、异常降级无头或 `Paused` 时清空 `devSessionId` / `devSettings`，并通过 `qaRepairAttempt` 与 `shouldReuseOrcaDevSession` 限制仅 `self_check` 与首轮 QA 返修复用、第 2 轮 QA 返修强制开新会话），在通用入口与 `project-design` 落地设计期 1 轮物理只读方案审查（非 QA 阶段、跨模型只读沙盒保留查文件能力、`orca agent launch` 不冒充物理只读）与“纯内部实现 vs 外部/界面可见变更”分级确认边界，并在 `project-dev` 增加只读子 Agent 并行探索、主 Agent 单线写入的软约束。

[fw-v0.4.20](../plans/fw-v0.4.20.md) 为 `doctor --project` 与 8 个核心执行入口补齐 Git 主检出、工作树能力及已选客户端就绪前置检查（在访问远端后端或写入运行态前失败关闭），并使角色配置预览严格零写入、在写锁被占用时仍保持可读。

[fw-v0.4.21](../plans/fw-v0.4.21.md) 将仓外绑定接入配置加载器的项目层。本地候选 `fw-v0.4.20-rc.1` 按 Git 主检出路径、公共 Git 目录、根提交集合和脱敏远端验证身份。绑定与仓内项目配置互斥。首次登记在私有目录内原子发布，更新由 PID 租约保护。运行沿用有效配置指纹，`project show` 和 `doctor --project` 核对安装版本、配置来源和受管资产差异。

[FW-UI-CONTEXT](../plans/ui-design-quality.md) 与 [FW-UI-EXAMPLES](../plans/ui-design-patterns.md) 补齐 UI 设计质量、组件复用与样板路由指导：设计期读取命中参考全文，开发/返修/QA 共享 6,000 字节参考预算（单篇上限 2,500 字节，紧预算优先保留审批设计与失败证据）；路由扩展覆盖省略“页面”的中文界面绘制请求并排除架构图、时序图与数据流图，设计入口优先核查项目已认可的视觉样板与 `docs/design/ui.md`。

[fw-v0.4.22](../plans/fw-v0.4.22.md) 修复三处交付中断。QA 在构建身份一致时对请求 ID 和候选 SHA 的 1～2 字符抄写偏差做规范化，等长 40 位 SHA 按逐位差异计数。回执名须唯一匹配本轮通过的封存回执，且归属和已声明的命令一致。修正写入审计日志，原有验真门禁继续拒绝不一致的证据。开发暂停后人工提交新候选时，缺失的开发身份用 `manual/external` 和本机主机名补齐。

Orca 开发或返修超时、异常退出时先保存工作树快照，再回滚可见工作树。快照引用为 `refs/agent-workflow/drafts/<runId>`，`orca-draft.json` 绑定原候选和草稿树。恢复同一候选时先重置并清除未忽略的未跟踪文件，避免重新带回已删除的草稿文件，同时保留受忽略规则保护的缓存。Orca 与无头回退共用阶段预算，剩余不超过 1 秒时按超时暂停。有剩余预算时无头接续最新草稿和工作树摘要。候选推进、交付结束或取消时清理草稿引用。

[fw-v0.4.24](../plans/fw-v0.4.24.md) 要求独立 QA 逐条核对封存回执退出码和必测 AC，并按阻断缺陷、覆盖缺口与人工实测项、结论的顺序报告。Issue 审计正文最多 1,800 字、10 条，评论总预算为 6,000 字，MR 关键结论最多 600 字。返修摘要与设计冲突正文最多 4,096 UTF-8 字节，提示词吃紧时先安全缩减返修摘要。静态门禁只对新增测试文件检查命名，删测、跳测和弱化断言仍触发红线。GitLab Issue 和 Notes 每页拉取 20 条。设计修订续跑通过旧候选与新基线配对或当前候选的编辑交接核对远端 SHA，开发自测返修继续携带尚未替换的远端候选。

[`fw-v0.5.0`（`FW-0425`～`FW-0428`，`ADR-003`）](../decisions/ADR-003-v05-architecture-and-governance.md) 汇总了 v0.5 四批确定性加固与正式签核：`FW-0425`（`6f92b64`）统一 `gitlab next --run/--drain` 的 `dispatcher_host` 校验与跨轮后端重建、全入口检查命令闭合及远端可选 `known_commands`、`doctor` 只读磁盘诊断（`min_free_disk_mb`）与 `[AW_...]` 短错误码；`FW-0426`（`0f09c97`）分离 `SelfChecking` 开发与 QA 环境、统一 `verifySealedPass` 封印守卫（覆盖 `publishDelivery` 与 `approve --merge`）、持久化生效超时、显式标记 `candidate_audit` 完整度并动态披露 QA 认证边界；`FW-0427`（`006ff38`）引入 QA 两段式收敛指令、`fix-blocked.json` 阻塞诊断（不退预算）、严格只读 `gc` 运行态盘点、`artifact_paths` 可选 `always_load` 两层优先、通用参考校验脚本与 `init --minimal` 多栈只读建议；`FW-0428`（`4432cf3`）立 `ADR-003` 取代旧 8,000 行上限，从 `workflows.ts` 无损抽离 `src/cli/report-format.ts`（119 行，`workflows.ts` 1,394 行），显式补齐 `directives.receipt_bodies_omitted === true` 扩查触发，并正式升号 `0.5.0`（macOS 350/0/1 全量通过，其余平台矩阵见[FW-0428 验收](../plans/fw-v0.4.28.md)）。

[`fw-v0.5.1`（`FW-0429`，`031e6e4`）](../plans/fw-v0.4.29.md) 完成复审缺陷收口：`gc` 新增 `metadata_ledger` 并按 `RemoteIntent` 状态识别历史 `remote-<64hex>`（覆盖无 worktree 时的共享 `test-dispatch` 租约窗口与盘点完整度检查，不存在项目目录退出 `1`）；`always_load` 多作业改为两轮准入、相同正文静默去重与准确逐项告警；`fixBlocked` 的 `evidence_ref` 与存储层命名规则对齐并严格禁 `/`；`doctor --probe-qa` 将磁盘状态拆离 `rolesValid`；`loadOptionalApproveConfig` 放行纯设计仓合法 `min_free_disk_mb` 并继续拒绝非法值；同步补齐 Layer A 的 `gc` 与 `fix-blocked.json` 排查指引（macOS 42 份测试 357/0/1 经官方 `reverify` 无截断复验通过）。

[`fw-v0.5.2`（`FW-0430`，`a458e2b`）](../plans/fw-v0.4.30.md) 根治 示例业务仓 实跑暴露的两处缺陷并加固通用 CI 模板：导出词段边界 `isSensitiveKey()` 统一全仓敏感键判定，将 `redactText()` 改为两步 O(N) 防绕过扫描器并扩展 Claude/Codex 遥测白名单；`Lines.finish()` 对单行 JSON 改用深度上限 64、仅白名单容器递归的 `redactJsonValue()`，杜绝普通字段触发未转义引号破坏 `stream-json`（私有 `fix` File-Out 可丢弃不安全 `blocked_files` 诊断路径，其余路径与阶段保持 fail-closed）；`fitBudget()`（改用 `safePromptText` 裁 diff）与 64 KiB `buildPrompt()` 均先释放可重读参考/经验/指南以保住 `candidate_audit.diff`；`templates/ci/gitlab-ci.yml` 显式声明 `GIT_STRATEGY: fetch`、`GIT_DEPTH: "0"`、`GIT_CLEAN_FLAGS: "-ffdx"`、`GIT_FETCH_EXTRA_FLAGS: "--prune --quiet --no-tags"` 与开头 `rm -rf -- workflow`（macOS 43 份测试 365/0/1 经官方 `reverify` 通过）。

## v3.0 及 ADR-002 历史基线

> **当前架构演进增补（相对下方 v3.0 终审基线，详见 [ADR-002](../decisions/ADR-002-ux-and-runtime-evolutions.md)）**：
> 1. **顶层对话总控层**：新增第 7、8 套双宿主 Skill——[project-orchestrator](../../.agents/skills/project-orchestrator/SKILL.md)（结合 [AGENTS.md](../../AGENTS.md) 默认自动路由，分流新功能与 `bug_fix` 快捷流、纯人话汇报）与 [project-ops](../../.agents/skills/project-ops/SKILL.md)。
> 2. **两层极简配置与零胶水交付**：支持 `agent-workflow setup --dev --qa --auto-fix` 全局默认与项目 10 行简写语法糖（`dev`/`qa`/`fix`/`checks`），内存展开后仍 100% 过六维 Schema 与 `qa-readonly`（默认 `['Read', 'Glob', 'Grep']` 只读审计工具）校验；支持 `execution_targets.*.commands.preflight` 前置体检与 `run delivery --plan-key <KEY>` 零胶水直跑（免手写 `delivery.json`）。
> 3. **运行透明化、上下文装配与对抗式 QA**：增加 `runs` / `logs -f` 脱敏流式日志、`pause` 保留草稿与独立 `steer` 纠偏、`persist_session` 开发可选与 QA 双层硬禁；`assembleStageContext` 为各阶段自动注入规范引导、风险参考、`docs/solutions/` 复利文档、锁定设计切片、`fix` 失败卷宗（`failure_dossier`）与 QA 候选审计 Diff（`candidate_audit`），并强制执行 `forbidden_paths` 物理红线（`exit 2` 转 `PausedRedline`）。
> 4. **GitLab 标准 SSOT、看板队列与表格回执**：Issue 正文采用标准 YAML `---` Frontmatter + 四段式中文结构（任务目标/范围与约束/执行与测试环境/`- [ ]`→`- [x]` 验收清单），支持跨机白名单作者验真 SSOT、`prio:*`/`type:*` 分类标签、`gitlab next` 优先级领单（`rework > ready-test > ready-dev`，`p0..p3`），以及含环境拓扑与检查命令/AC 证据矩阵表的中文交付报告；支持 RFC1918 私网 HTTP 显式开关与 `ready_to_merge` / `merged` 双态合前门禁。
> 5. **Orca 原生深度集成、旧框架迁移防线、远端体检与体量护栏**：在运行起点直接于 Orca 中创建唯一规范任务分支子 Worktree（如 `bugfix/<iid>-<slug>`）及内部 `Workflow · <planKey>` 实时终端，并在同一子 Worktree 中拉起可见的 `Codex`/`Claude` 原生 Chat 会话（`orca agent launch --surface chat`，`git write-tree`/`read-tree` 确定性同步改动；不可用时自动降级 headless 沙盒），同时抑制内网 GitLab MR 徽标导致的桌面端无限转圈；新增 `doctor` 旧框架（`loop-harness`）混装硬检查、`--check-remote` 只读远端连通自检与 `migrate --cleanup-legacy` 安全迁移清理（默认 `--dry-run`、白名单保护与定制资产抢救识别），`init` 缺失时生成不覆盖的 `docs/README.md` 导航，`docs/solutions/` 支持平铺与 1 级分类子目录自动检索。随 `fw-v0.5.2` 增量演进，当前 `src/` 非测试 TS 代码实测 `12,766` 行（按 [ADR-003](../decisions/ADR-003-v05-architecture-and-governance.md) 实行模块级治理），运行期依赖仍维持 `ajv`、`ajv-formats`、`yaml` 三项不变。

## 一、顶层架构定位与核心设计定稿

### 1.1 三维立体架构映射（纵向 × 横向 × 底层）

1. **纵向生命周期（两层解耦）**：
   - **设计层（Design Layer）**：将模糊构想收敛为经人工批准、带 Git SHA 锁定的设计基线；**审批通过后再按稳定 `plan_key` 幂等发布可执行 GitLab Issues**（草稿单若提前登记则置 `stage:backlog` 不可领单）。默认只产设计与原型，不改正式业务代码。
   - **执行层（Execution Layer）**：消费已批准的可执行 Issue，在隔离 `git worktree` 中完成编码、静态守门、确定性自测、独立新会话 QA、有界修复与人工审核合并。遇到规格冲突绝不瞎猜，按固定 4 行评论模板退回设计层。
2. **横向能力域（四大逻辑 Harness + Compound 复利层）**：
   - **Design Harness**（入口：`project-design`）：现状核对、四态发散、Design Router（6 档深度 + A/B/C 多选 + DDD 三档 Profile）、原型接缝、Design-to-Test、`plan_key` 幂等拆单。设计期可读命中参考全文。开发、返修和测试从现有预算中给 UI 和风险参考分配摘要份额，审批设计和失败证据在紧预算下优先保留。
   - **Workflow Harness**（核心：`Workflow Engine` + `Dispatcher`）：模式 C 唯一状态推进者；管审批锁 SHA、单 Dispatcher 租约互斥、预写意图远程对账、删测红线（`exit 2`）、最小写边界、持久化预算熔断与 MR 合前 SHA 复核。
   - **Coding Harness**（入口：`project-dev` / `project-fix`）：全栈切片实现、可测试性标识补位、原地最小修复、确定性开发自测。
   - **Testing Harness**（入口：`project-test` / `project-review`）：独立新会话验收、自描述黑盒测试维护、Test Router 风险分层、L1～L4 四级渐进证据加载、同 SHA 白名单补测、五态完整分流（含 `test_defect`）、防合谋断言保护。
   - **Compound 复利层**（可选入口：`project-compound`）：将典型跨层坑提炼为 ≤1 页的 `docs/solutions/<topic>.md`，供后续所有模型检索复用。
3. **底层物理承载（双层分离，支持跨任意项目复用）**：
   - **Layer A（纯文本共享规范与契约层，按项目轻接入）**：通过 `agent-workflow init` 装入任意业务仓库，零运行时依赖，脱离后台引擎也可在 IDE 中直接工作。
   - **Layer B（模式 C 确定性编排层，开发机全局单次安装）**：Node.js ≥22 + TypeScript（v3.0 原始目标 ≤5,000 行；现行按 [ADR-003](../decisions/ADR-003-v05-architecture-and-governance.md) 实行模块级治理，仍仅依赖纯 JS 的 `ajv`、`ajv-formats`、`yaml`，零 C++ 编译依赖、零 Python 混编），全局暴露 `agent-workflow` CLI，绝不污染业务仓库源码树。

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

### 1.3 v0.5 现行架构增补（6 条运行期确定性防线）

| 增补项 | 现行架构规则（`fw-v0.5.0` ～ `fw-v0.5.2`） |
| --- | --- |
| **1. 模块级治理替代全仓行数上限（`ADR-003`）** | 取消旧 `≤ 8,000` 行僵化上限，新独立模块目标 `≤ 450` 行、存量 `> 900` 行热点渐进拆解（如 `src/cli/report-format.ts`）；继续死守 `ajv`、`ajv-formats`、`yaml` 三项纯 JS 运行依赖与零守护进程。 |
| **2. 全入口配方闭合与派单归属防线** | `approve` / `deriveDeliveryRecipe` / 显式配方 / `gitlab next --run/--drain` 统一核验权威 `dispatcher_host` 与命令白名单（远端可选 `known_commands`），输出紧凑 `[AW_...]` 短诊断码；`doctor` 提供只读磁盘阈值诊断（`min_free_disk_mb`，不入 `config_hash`）。 |
| **3. 开发/QA 双环境分离与统一封印守卫** | `SelfChecking` 与 `Testing` 独立绑定环境与 `expected_build_id`，持久化生效超时防漂移；`publishDelivery` 与 `approve --merge` 统一先验 `verifySealedPass`（`result-seal.json`）再写任何 PASS 或合并。 |
| **4. 词段边界脱敏、JSON 安全流式脱敏与 QA Diff 预算保护** | 全仓敏感键判定收口至词段边界 `isSensitiveKey()`（避免 `secretary_*` 等业务词误判）；`redactText()` 两步 O(N) 防绕过扫描并扩展显式 `usageKeys` 遥测白名单；`Lines.finish()` 对单行 JSON 结构化脱敏不破坏 `stream-json` 且仅白名单容器递归；`fitBudget()` 与 64 KiB `buildPrompt()` 均先释放可重读参考/经验/指南以保住 `candidate_audit.diff`。 |
| **5. 单次 QA 两段式收敛与 L3 必需产物直达** | 显式披露 `candidate_audit` 完整度/截断/错误与认证强度；低风险且 Step 1 无异常时快速收敛，高风险或截断/缺证触发有界扩查；`artifact_paths[].always_load: true` 两轮准入与去重保障关键摘要必达。 |
| **6. 非破坏性运维、阻塞诊断与通用校验样例** | 严格只读 `agent-workflow gc` 盘点运行态与 `metadata_ledger`（不误删 `Paused` 或外机租约）；`fix` 阻塞结构化写入 `fix-blocked.json`（不退预算）；通用参考脚本 `examples/artifact-checks/` 与显式 `GIT_STRATEGY: fetch` + `GIT_DEPTH: "0"` CI 模板开箱即用。 |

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
        PROJ_FILES[".agents/skills（8入口）+ .agents/references（11份短参考）+ .workflow/（模型与环境配置）+ docs/ + tests/"]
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

    ReadyForTest --> Testing: 固定检查全绿或关闭快修（新会话 + 隔离Worktree）
    ReadyForTest --> FixingProduct: 已验真必检失败且具备快修预算
    ReadyForTest --> Paused: 快修预算耗尽（记 from=ReadyForTest）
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

    PausedDesign --> ReadyForDev: 修订审批后锁定新基线并重置返修预算
    PausedRedline --> StaticGating: 人工恢复测试或补设计归因后 resume
    Paused --> StaticGating: 人工接管 submit 注入新SHA续跑
    Paused --> SelfChecking: 仅当 paused_from==SelfChecking 且环境恢复后 resume
    Paused --> Testing: 仅当 paused_from==Testing 且环境恢复后 resume
    Paused --> Cancelled: cancel 释放资源
```

设计冲突后的续跑仍使用原运行 ID。重新审批后，`resume` 以新设计提交为代码基线，合并新旧验收检查清单，并清除旧 QA 结论和三个返修计数。堆叠交付必须确认上游基线已进入新设计提交，再同步切换目标分支。验证专用交付须以绑定新版审批的候选发起新一轮 QA。

执行层先保存旧候选和脱敏冲突摘要，再写入新基线配置和 `ReadyForDev` 状态。首次开发以该基线检出隔离工作树，通过 Git 三方合并或经预检的二进制补丁恢复旧候选差异。冲突时从干净的新基线继续，旧候选触及设计文件或 Git 子模块时也走干净基线。继承差异和冲突摘要随开发提示词交接，提交后的返修使用本轮上下文。

静态门禁审查从新基线到新候选的完整差异，覆盖继承文件、设计文档、写入授权和测试红线。开发自测、候选差异审计和交接记录共用同一新基线，独立 QA 在单独工作树中核验新候选 SHA 和新版验收证据。GitLab 的 `StaticGating` 与 `SelfChecking` 恢复可用开发交接识别远端旧候选，修订后停在 `Developing` 或 `PausedRedline` 时仍受原有远端候选绑定约束。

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

### 3.1 框架仓库（`go-system-builder`）整理后的完整现行结构

```text
go-system-builder/
├── AGENTS.md                                    # 全局共享极简底线规则（≤15行，默认总控编排路由）
├── CLAUDE.md                                    # @AGENTS.md
├── README.md                                    # 框架首页、安装方式、极简配置与常用命令速查
├── LICENSE
├── .gitignore                                   # 严格白名单 + 忽略 .agent-runtime/、dist/、node_modules/、output/
├── package.json                                 # Node >=22, ESM, bin: agent-workflow, 仅依赖 ajv / ajv-formats / yaml
├── tsconfig.json
│
├── .agents/                                     # 【Layer A 同步区：随 init/sync 同步到业务项目】
│   ├── skills/                                  # 8 套双宿主标准技能（含 agents/openai.yaml）
│   │   ├── project-orchestrator/SKILL.md        # 统一自然语言总控入口（方案对齐、配置切换、确定性调度、合前确认）
│   │   ├── project-ops/SKILL.md                 # 运行期查询、暂停、插话纠偏、续跑、重验与取消
│   │   ├── project-design/SKILL.md              # 需求四态澄清、风险路由与独立验收设计基线
│   │   ├── project-dev/SKILL.md                 # 隔离工作区切片实现、开发自测与候选交接
│   │   ├── project-fix/SKILL.md                 # 失败复现定位与按缺陷归属最小返修
│   │   ├── project-test/SKILL.md                # 固定 SHA 只读独立验收、同 SHA 补测与 AC 级证据核对
│   │   ├── project-review/SKILL.md              # 代码、设计、测试差异与交付证据审查
│   │   └── project-compound/SKILL.md            # 返修/踩坑后硬约束防线或 ≤1 页复利经验沉淀
│   └── references/                              # 11 份高密度按需短参考（命中才读）
│       ├── cross-layer-verification.md          # 跨层真实链路与反例核对
│       ├── blackbox-test-governance.md          # 自描述黑盒目录、同名成对、禁工单号命名、防删测与防合谋
│       ├── design-router-and-tracks.md          # 6档深度、A/B/C多选、高风险升级、plan_key拆单检查
│       ├── domain-modeling.md                   # 领域建模与 3 档架构 Profile
│       ├── state-machine-and-events.md          # 状态机与事件建模三分法
│       ├── database-change.md                   # 数据库变更与迁移回滚规范
│       ├── security-review.md                   # 安全与权限边界审查规范
│       ├── ui-prototype-seam.md                 # 原型草稿隔离、模拟数据标注与真实接口接缝回填规范
│       ├── ui-design-quality.md                 # 信息布局、状态、可访问性与视觉复验
│       ├── ui-component-reuse.md                # 按项目规范选择设计模式与组件
│       └── gitlab-and-remote-ci.md              # GitLab 看板、原单接入、远程 CI 双 SHA、环境批次关单与分层加载
│
├── .claude/skills/project-*/SKILL.md            # Claude Code 8 个薄入口指针（disable-model-invocation: true）
│
├── templates/                                   # 【通用初始化与集成模板】
│   ├── docs-readme.md                           # 业务仓 docs/README.md 导航与仓库卫生红线模板
│   ├── implementation-plan.md                   # 跨模块功能与版本实施计划模板
│   ├── orca/bot-soul.md                         # Orca Bot 通用总控托管区块模板（setup --orca-bot 幂等刷新）
│   ├── gitlab/                                  # dev-task.md / test-only-task.md / handoff-mr.md
│   ├── ci/                                      # remote-verify.sh / gitlab-ci.yml / .gitlab-ci.example.yml
│   └── scheduler/                               # launchd.plist / windows-task.xml / systemd service & timer
│
├── config/                                      # 【配置样例与安全命令策略表】
│   ├── agents.example.yaml                      # 六维角色与运行时样例（零硬编码模型）
│   ├── project.example.yaml                     # 项目检查命令、多后端角色、SSH / GitLab CI 目标与隔离环境样例
│   ├── defaults.yaml                            # 默认返修预算与日志摘要上限
│   └── protected-commands.json                  # 危险发布/强推拦截规则表
│
├── contracts/                                   # 【6 份标准 JSON Schema】
│   ├── task.schema.json                         # plan_key, depth, risks[], depends_on[], write_paths[], forbidden_paths[]
│   ├── agent-config.schema.json                 # 六维配置、config_dir、build_checks、parallel_checks、known_commands、min_free_disk_mb、always_load 等契约校验
│   ├── workflow.schema.json                     # 阶段路由、paused_from_stage 与预算定义
│   ├── handoff.schema.json                      # request_id, commit_sha, spec_revision, 实际执行身份与流水线快照
│   ├── environment.schema.json                  # 4步隔离环境生命周期与 expected_build_id
│   └── result.schema.json                       # AC 级 executed/status/producer/evidence_ref 与 failure_kind
│
├── src/                                         # 【Layer B 确定性引擎源码：全局编译使用，不拷入业务项目】
│   ├── types/index.ts
│   ├── contracts/validator.ts                   # ajv Schema 校验 + AC 归属与密封证据真实存在核验
│   ├── config/
│   │   ├── loader.ts                            # 全局/项目/任务三级合并、简写语法糖、内置缺省填充与有效配置指纹
│   │   ├── overrides.ts                         # .agent-runtime/overrides/ 任务级托管覆盖读写与自动清理
│   │   └── registry.ts                          # 仓外私有项目绑定、Git 主检出身份核验与 PID 租约发布
│   ├── adapters/                                # AI 推理适配器（AgentAdapter）
│   │   ├── interface.ts / index.ts / native.ts / options.ts
│   │   ├── process-tree.ts                      # 非 shell spawn、跨平台进程树回收、脱敏与环境净化
│   │   ├── codex.ts                             # 原生 Codex CLI（支持 effort 与 CODEX_HOME 隔离）
│   │   ├── claude.ts                            # Claude Code CLI（支持只读限制与 CLAUDE_CONFIG_DIR 多后端隔离）
│   │   ├── antigravity.ts                       # Antigravity (agy) CLI（兼容只读 plan 模式无头调用）
│   │   ├── zcode.ts                             # ZCode CLI（严格禁用写入工具白名单）
│   │   ├── generic-cli.ts                       # 通用 YAML 参数槽启动器
│   │   └── mock.ts
│   ├── executors/                               # 确定性检查执行器（ExecutionAdapter）
│   │   ├── interface.ts / mock.ts / local.ts
│   │   ├── ssh.ts                               # 远程 SSH 标准脚本（带 client_request_id 与断线状态对账）
│   │   └── gitlab-ci.ts                         # GitLab CI Pipeline/Job 触发、验证分支 SHA 锁定、截图与分层 Artifacts 回收
│   ├── engine/
│   │   ├── store.ts                             # FileStateStore（runs/ 与 remote-checks/ 原子持久化与兼容回读）
│   │   ├── lease.ts                             # 目录互斥租约、dispatcher_host 校验与 fencing_token
│   │   ├── router.ts                            # Design Router & Test Router
│   │   ├── prompt-builder.ts                    # 上下文信封、设计切片、复利经验检索、失败卷宗与 QA 审计包组装
│   │   ├── gates.ts                             # 设计锁 SHA、删测 exit 2 红线、写边界、AC 归属与 MR 合前门禁
│   │   ├── policy.ts                            # protected-commands.json 拦截器
│   │   ├── recipe-checks.ts                     # [AW_...] 短错误码与全入口检查配方闭合校验
│   │   ├── gc.ts                                # 严格只读运行态盘点、租约窗口核对与 metadata_ledger
│   │   ├── state-machine.ts                     # 唯一合法状态转换器与持久化预算计数
│   │   ├── runner-design.ts                     # 设计层执行流、approve 与原单复用
│   │   ├── runner-delivery.ts                   # 交付主循环、build_checks、QA 密封补测与 run-summary.md
│   │   └── dispatcher.ts                        # dispatch --once 单轨互斥、触发鉴权与远端预写意图对账
│   ├── integrations/
│   │   ├── worktree.ts                          # 隔离 Worktree 检出与回收
│   │   ├── git.ts                               # 40 位 SHA、测试篡改检测与写边界校验
│   │   ├── orca.ts                              # Orca 子工作树、实时日志终端与可见开发/返修会话桥接
│   │   ├── task-backend.ts                      # TaskBackend 接口与本地任务存储
│   │   ├── gitlab.ts                            # GitLab API、看板列、堆叠 MR 基线解析与自动 retarget、交付摘要回写
│   │   └── environment-evidence.ts              # 合后环境验收批次记录与可选部署作业落地 SHA 校验
│   └── cli/
│       ├── index.ts                             # CLI 统一命令路由与版本输出
│       ├── init.ts                              # setup / setup --orca-bot / init [--minimal] / sync
│       ├── project.ts                           # project show / list / bind / unbind 仓外绑定与来源核验
│       ├── role.ts                              # role show / set / clear / default [--apply]
│       ├── probe-qa.ts                          # doctor [--check-remote] [--probe-qa]
│       ├── workflows.ts                         # run design|delivery / approve / dispatch / reverify
│       ├── lifecycle.ts                         # submit / resume / cancel / approve --merge
│       ├── ops.ts                               # runs / status / logs / pause / steer / gc
│       ├── report-format.ts                     # 纯报告与拓扑格式化辅助，从 workflows.ts 无损抽离
│       ├── gitlab.ts                            # gitlab bootstrap / branches / next [--run [--drain]] / close
│       └── migrate.ts                           # migrate --cleanup-legacy 旧框架安全迁移与资产抢救
│
├── tests/                                       # 41 份框架自动化测试套件（连同 examples/demo-receipt-app/ 共 43 份 node:test，覆盖契约、门禁、容错与集成）
├── examples/
│   ├── artifact-checks/                         # check-doc-body.mjs / check-ui-summary.mjs 通用产物参考校验脚本
│   └── demo-receipt-app/                        # 隔离虚构收款核销演示项目（零业务隐私数据）
└── docs/                                        # 【四区规范化框架文档】
    ├── README.md                                # 文档总导航与版本变更索引
    ├── guides/                                  # 说明书与实操教程（5分钟上手 / Orca Bot 说明书 / 迁移手册 / 进阶参考）
    ├── architecture/framework-blueprint.md      # 唯一现行架构蓝图（本文档）
    ├── decisions/                               # ADR-001 / ADR-002 / ADR-003 长期架构决策记录
    └── plans/                                   # fw-v0.4.* 版本实施单与 archive/ 历史基线归档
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
