# FW-0507 · QA 报告与关联修复交付

2026-12-27，框架仓 codex/workflow-lightweight。批准方案 A。feature，advanced，A 权限、B 状态、C 命令交互。L1，无页面、数据库或历史数据迁移。风险为合并授权、并发漂移、重复派发、证据和旧版本兼容。

## 现场及取舍

- confirmed　目标是解决两类实测阻断，避免重复消耗、额外业务单和把验收失败当作通过。框架本机 fw-v0.5.6。业务项目和所有历史产物只读。
- 现场七次独立 QA 中四份报告因附带 route、session_id 被统一拒收，其中两份原判失败、一份不确定、一份通过。最近一次十项必检与十条引用的请求、命令和候选匹配，缺正式封印。上版覆盖了切换时的身份、交接和新请求，未覆盖换完模型验出缺陷再返修的组合，也未用真实业务报告验证契约。
- 三个关联修复 MR 的直接目标都是上一级开发分支，无普通堆叠依赖。框架可创建，但合并只认最终主线或改指主线的已合依赖。普通复验锁原 SHA，即使手工合回也会卡住。历史 PASS 所用验证脚本可能已升级，不能跳过配置指纹。实测两层链均有父候选与直接子基线对应。
- assumed　同一受信调度端、同一 GitLab 项目，已批准任务和可证实的开发交接可读。调度期间须独占两条开发分支的写入及 MR 编辑。现有 GitLab 合并调用只提供源 SHA 条件，无法原子锁住目标或阻止站外编辑。无法安排独占时不执行。远端状态不确定时只对账，禁止盲重试、自动回滚或强推。
- confirmed　通过全量回归和独立 QA 后合入本地框架分支，保留旧版回退包、打包升级本机 CLI，不推送远端。回退包 output/releases/agent-workflow-0.5.6.tgz 中 116 个文件已和本机安装逐一核对一致。
- confirmed　用户选择 A，两处一起修复。由业务总控在合回前确认独占，无法保证时只做预检。框架本机隔离环境，Codex 开发和返修，Claude-GLM 独立只读验收。HKBCS 保持 MiniMax，不操作其任务。
- open　无。
- out_of_scope　直接操作业务项目、线上服务或业务 Bot，改名单、生产发布、放宽红线、修改旧证据。普通 reverify 保持只验收。本次先评估后续同单返修，禁止把复验账号直接升级成写代码权限。

## 1　QA 输入和输出

在最终 QA 响应入口处理，保留 directives.route 和既有适配器。明确标出只读上下文，输出模板只列合法字段。仅当最终报告原始 request_id、tested_commit、build_id 与本轮完全一致，且所带顶层 route 与实际下发的 JSON 结构完全一致、session_id 与本次下发的 QA 上下文 ID 完全一致时，允许在内存里一次性移除所带的这一个或两个字段，记录字段名。缺席时维持标准路径。禁止把模型客户端的会话号当成上下文 ID。禁止与近似纠错叠加掩盖错配，禁止更改报告结论、执行情况、证据、权限或模型选择。不新增模型调用。补验请求保持原有独立协议。

其余未知键、值不符、嵌套错误、缺字段、重复 AC、错误类型等照旧拒绝。保留 Schema、客户端可信身份、独立性、请求、SHA、构建、回执、命令绑定、覆盖和封印全链校验。诊断显示安全字段名及路径，限制长度和数量，过滤凭据及控制字符，禁止输出值与报告全文。检查证据摘要截断，保留既有脱敏和大小限制，提示明确可见证据缺口，不用截断推定通过。旧拒收报告不补签。原请求原配置仍有效时可由原总控 resume，重新取得独立 QA。固定远程作业只可按同请求同候选同命令的既有对账机制核验，跨请求必取新证据。

## 2　只合回直接父开发分支

1. 新增 GitLab 专用 `approve --merge --run CHILD --repair-of PARENT` 只读预检，明确显示父子计划、MR、两端提交、直接目标和下一步。显式授权且能独占分支后加 `--execute` 才合回。禁用 --close、跨后端、覆盖授权、自动改指或隐式执行。按权威项目配置、原调度端、已授权 GitLab 凭据属主、项目合并开关和 GitLab 实际合并权限双重约束。无权限或无法证明关系时拒绝。不得将复验名单当成独立合并授权。
2. 兼容历史运行，允许以明确父子运行组合授权本次关系，禁止只信任 MR 当前目标、相似名称或单方配方。锁内核对两单当前 owner、权威审批和任务、项目 ID、Issue、MR、请求、候选、交接、工作分支、目标、最终主线和最新 GitLab 状态。父单暂停且可交接，父 MR 打开，父分支为该 MR 的受管源分支，非主线、默认或受保护分支。子单为直接关联的独立修复，目标及基线分支均须等于父源，baseSha 等于父当前候选和 HEAD，子 HEAD 从该基线开发，子 MR 未被改指。不得与普通堆叠依赖混用。两层修复逐层绑定。子单须当前 AwaitingMerge、最新正式独立 PASS、已验提交、封印、配置指纹一致。父单可为旧配置，但须核对可信后端、任务、交接及审批，旧配置不提供新证据。缺少可核对的归属或关联则停。父审批范围不覆盖子改动时合前明确拦截。
3. 防止从普通合并、已合确认、环境收尾、重试等入口绕过目标分支约束。子 MR 被改指最终主线必须拒绝。普通 MR 与原有合法堆叠照常工作。当前 run 或请求已易主时旧 PASS 不得合并。稳定顺序串行化父子操作，执行前重验，记录不可混用的本地合回意图。仅调用原生 GitLab MR 合并，绑定子 SHA。核对真实合并回执、落地 SHA、父分支和代码树，支持可证明的快进、合并提交或 squash，其余停下。外部漂移或未知结果不得报成功。中断重入只核对同一关系的实际结果，禁止二次合并。子单只记录已合回，不触发部署、环境验收、自动关单或主线完成。父单未重验前禁止沿用旧通过。

## 3　原单重验

`reverify --run PARENT --after-repair CHILD` 只接受上述成功且匹配的合回记录。持锁复核父子、原审批、权威授权、当前归属、最新实际父 HEAD 和未消费关系。限原父 MR、原任务，按实际落地 SHA 创建新运行及请求。保留真实开发者和修复来源，确保 QA 与开发及修复独立。重新走完整静态门禁、原范围和红线、自测、当前配置必检及独立 QA，保留预算、历史证据及封印，禁用跨请求复用。子单闭环不能代替父单通过。保证重入幂等及失败可恢复，丢失证据时停，不能用外部 recipe 或普通 reverify 提供任意新候选。父单若也是关联修复，用其新通过的运行继续上一级。普通 reverify 同 SHA 约束不动。

同步 CLI 帮助与受管说明。Bot 只按原需求汇总，建关联单前确认合回条件。复验后未通过区分证据缺失、格式错误与真缺陷，告知最小恢复操作及哪些会消耗额度，避免循环。后续同单返修建议由原开发授权单独恢复写权，沿用原 MR、原范围和剩余预算，拒绝把简单模型切换当作重置次数或扩权。普通授权内修复优先使用原交付返修，无独立范围、审批或并行需要时避免另开业务单。

## 方案审查补充

独立只读审查一轮，无 P0。五项 P1、一项 P2。独占安排已获用户确认，技术项纳入原验收。

- 由业务总控协调项目合并负责人确保从核对到合回完成期间，两条开发分支和两个 MR 无其他人或调度器修改。在预检后明确授权，执行须携带本次预检输出的短时确认值 `--confirm-exclusive VALUE`，绑定项目、操作者、父子运行、两分支与两端提交、目标和有效期。不得作为独立凭据。执行当次重验，过期或变更即失效，未知结果只能对账。未获保证只做预检，Bot 不自行宣称已独占。这是操作约定及漂移防护，不能防止站外人员违反约定并在最后瞬间改指。
- 所有合并与收尾入口在任何远端写入前按原始可信交接识别非主线直接目标，尚无合回意图记录时也要防改指。已支持的合法堆叠按真实依赖单独核对。关联修复的 GitLab CI 需核对固定验证脚本版本、最新 ref 与对应的回执，拒绝可变未固定 ref 或漂移。普通未接 GitLab CI 的任务按既有验证执行。
- 父原候选和落地提交只允许按核实的合回记录单次转换。原静态基线不变，累计修复者都要满足独立性。先在关联记录持久化唯一新 run 和请求，再预留额度并转移归属，模拟两次写入间中断，重入仅恢复同一运行，不能重复扣额或派发。
- 回显处理在近似纠错之前，回显路径只允许精确匹配，不得修订证据引用。增补与近似错字同时出现的负例。

## 验收、范围与恢复

- AC-1 · self-check　隔离候选 npm run build 成功，CLI 与两份清单升至 fw-v0.5.7，依赖仍仅 ajv、ajv-formats、yaml。
- AC-2 · fixed-e2e　45 个文件并发 2 全量运行，零失败、零取消，仅默认真实 CLI 冒烟跳过。扩充既有黑盒，仅合成模型、模拟 GitLab、本机隔离。覆盖标准 JSON、两个字段各自及一起精确回显、错值、其他键、嵌套、缺失、非法状态、错 SHA 和请求、假证据、漏项重复未执行、真实失败和不确定、封印、续跑及不新增付费调用。覆盖合法合回及重验、缺授权与关系、伪造后端、封印不符、父子漂移、改指主线、旧 PASS、配置变更、新 SHA、幂等和两层链路，保留普通合并和堆叠回归。验证拒绝无合并或错误发布。报告模拟与未实测边界。
- write_paths　src/cli/index.ts、src/cli/lifecycle.ts、src/cli/workflows.ts、src/cli/reverify.ts、src/cli/linked-repair.ts、src/integrations/gitlab.ts、src/integrations/git.ts、src/engine/runner-delivery.ts、src/engine/prompt-builder.ts、src/engine/gates.ts、src/engine/store.ts、src/engine/router.ts、src/integrations/task-backend.ts、src/executors/gitlab-ci.ts、src/engine/state-machine.ts、src/contracts/validator.ts、README.md、docs/guides/advanced-reference.md、docs/guides/orca-bot-playbook.md、.agents/skills/project-orchestrator/SKILL.md、.agents/references/gitlab-and-remote-ci.md、templates/orca/bot-soul.md、tests/gitlab-board-and-automr.test.ts、tests/qa-report-and-gitlab-resilience.test.ts、tests/workflow-ux.test.ts、tests/report-format-and-release.test.ts、tests/external-project-binding.test.ts、package.json、package-lock.json。仅增补必要夹具及用例，原版本测试只更新版本字面量，不削弱断言。
- forbidden_paths　docs/README.md、docs/plans/、docs/decisions/、docs/architecture/、.workflow/、.agent-runtime/、contracts/、src/adapters/、examples/、.claude/ 及所有非授权路径。保护主树其他文档。无需更新业务配置、迁移数据库、重写旧运行或覆盖已安装 Bot。旧版不识别新合回记录，须使用支持版本完成在途对账，回退前保留记录。仅在确认范围内本机打包、试装和升级，保留旧包，不推远端。
