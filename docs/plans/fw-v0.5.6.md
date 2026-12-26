# FW-0506 中途切换 QA 的身份校验与只读预检

基线为 go-system-builder 的 codex/workflow-lightweight 分支 afbfb25，目标 fw-v0.5.6。按权限风险走 feature、A/B/C、lightweight-ddd。只涉及 CLI，L1 免原型。复用现有编排、GitLab 客户端和授权配置，无数据库或新依赖。

## 目标与边界

- confirmed — 用户选择方案 B。额度不足或人工换通道时保留原开发提交、MR 和原验收证据。切换前核实权限，失败不打断原运行，指出谁没有权限和恢复办法。业务仓由用户按原 QA 继续，框架交付不碰它。
- assumed — 仅在本框架沿用上一轮已登记的开发与返修 Codex、只读独立 QA Claude GLM、本机隔离必检。用假 GitLab 与合成模型验证切换，不消耗目标业务通道额度。
- out_of_scope — 不替用户改业务仓、真实白名单、账号、已安装 Bot、默认模型或部署。禁止自动选择供应商、自动暂停和取消、篡改运行或跳过 QA。普通交付、手动暂停、原配置 resume、run test 和 GitLab 评论触发入口保持原行为。
- confirmed — 2026-12-26 独立审查后，用户确认新旧 GitLab 项目统一按已授权的 GitLab 账号复验，纯本地项目保留系统账号校验。明确共享凭据代表共享账号，原先仅登记电脑用户名的项目须核对名单。无需另设项目开关。
- open — 无。

## 实现与恢复

1. 以原运行的 local-recipe 和权威配置区分任务后端。复验身份由两条互斥路径确定。纯本地任务按原有系统用户名和本机规则校验。GitLab 任务只用权威项目配置的 GitLab 客户端，通过已有固定 GET /api/v4/user 查询当前凭据属主，以合法正整数 id 和完整有效 username 核对显式 allowed_trigger_users 中的 GitLab 用户名，精确匹配。此处授权对象是凭据属主，共享凭据只能证明服务账号。复用超时、响应上限、禁止重定向和脱敏，现有 MR 评论仅用 id 的接口仍兼容。不得将系统登录名当作 GitLab 用户名或用另一条路径兜底。不能自报身份，不采用提交作者、评论作者或 CI 凭据。
2. 先校验调度主机。名单、主机、GitLab 连接和凭据来源及次数上限取不带任务覆盖或 --override 的权威配置。对 GitLab 拒绝未显式配置名单、无凭据、身份缺失或非法、超时、无权、后端不一致、替换 API 地址/项目/凭据源/授权策略的覆盖，拒绝时不访问替换地址。简写自动填的本机名不能视为显式授权。纯本地既有覆盖测试保持原判定。保持认证和实际访问使用同一后端，不接受 --force-reverify 绕过。诊断区分本机身份、GitLab 凭据属主、名单拒绝及无法取身份，指出配置位置及修正或按原配置 resume 的条件，保留既有错误匹配，绝不回显凭据、响应正文或整张名单。
3. 新增只读 `agent-workflow role check --run ID --role qa [--runtime R --model M --effort E --where TARGET] [--json]`。按原运行找到 planKey。读取原角色及下一次任务覆盖，在内存中按 role set 语义叠加拟选字段，未传补丁时检查当前任务设置。复用角色、工具和执行位置校验。检查同一权威身份，返回原 QA、拟选 QA、测试位置、身份来源、授权及交接状态。明确不代表模型额度、访问或 QA 通过。拒绝不相容参数与错误运行。即使在原单持锁开发中也能检查，缺交接或仍在运行须明确等待，不能宣称已切换。已交接时核对本地交接与候选、已用复验次数，说明实际执行仍须查验 MR、归属、锁及最新审批。失效、超限与无权清楚区分，拒绝返回非零。预检不取得写租约，不写覆盖、缓存、计数、证据、GitLab，不启动模型、CI 或工作流。不能用会隐式写入的审批缓存或工作树登记入口。
4. 正式 reverify 在原有锁下重新鉴权。保留草稿、原始开发交接、设计审批、任务、主机、MR 当前头和归属、预算与证据封印等门禁。拒绝时不得转移归属、调用 QA、派发 CI 或占用次数。成功生成新 run/request，接续同一候选及 MR，重取必检和独立 QA 证据。保留旧运行及快照。无新增默认配置，不更改原配置指纹算法。仅授权了本机名的旧 GitLab 项目须由管理员核对实际 GitLab 授权，不能靠本机用户名通过。原配置恢复和合前核对仍校验快照。回退可用原版本按原指纹恢复，不改历史数据。
5. 更新 CLI 帮助、额度提示、受管总控和 Bot 指南。已有运行先 role check，拒绝时不 role set、不暂停，交接未完成时等待合适节点并保留原设置，切换前再检查。经用户授权后才按需要安全暂停、设置任务级 QA、确认角色和交接并 reverify。原运行 resume 仍用原 QA，未开始任务仍可离线 role set。真实探测另需授权。旧 Bot 需另行刷新托管块。

## 审查结论与验证边界

独立 Codex 只读沙盒已审查一轮。无 P0，三项 P1 和两项 P2。按以下方式补齐。

- P1 配置来源。沿用受信调度端管理的全局文件、项目层和外部绑定。与启动原单时使用同一受信 --global 来源，Bot 不接受临时指定的授权文件。对 GitLab 在网络请求前用项目 API、项目标识与 Issue 对应的本地 deliveryOwner 核实原归属，保留合法未启动子运行的恢复分支。配置被替换导致指向另一项目时零外发。旧配方没有保存全局文件身份，不能声称能检测同一后端在管理员层面更改名单、凭据或访问本机文件的行为。正式执行还要核实服务端交接。
- P1 预算。已有候选达到限额时在可选模型探测和换主前拒绝，保留锁内计数和原子占位。静态预查不能替代并发门禁。预检不预留次数，探测失败不得消耗次数。保留正式执行中原有的显式授权超限语义。
- P1 旧运行。名单若需纠正，不在业务运行中临时增删。旧运行的续跑及合前确认要求原指纹一致，降版也必须配合原配置。授权变更后走复验并保持该配置至新运行收尾，不把新旧证据混用。
- P2 旧 QA。按保存的 testProfile 和 runId 加载，禁止混入待启动任务覆盖。原指纹不匹配时标明无法还原，不能把新默认值冒充原角色。
- P2 全量范围。按 package.json 的 test 脚本覆盖 tests 下 43 个文件和 examples/demo-receipt-app 下 2 个文件，固定检查额外限制并发为 2。

## 写入范围与验收

- 允许 src/cli/{index,role,lifecycle,workflows,reverify}.ts、src/integrations/gitlab.ts、src/config/loader.ts、README.md、docs/guides/{advanced-reference,orca-bot-playbook}.md、.agents/skills/project-orchestrator/SKILL.md、.agents/references/gitlab-and-remote-ci.md、templates/orca/bot-soul.md。
- 允许 tests/gitlab-board-and-automr.test.ts 仅增补合成身份和凭据夹具及追加独立测试，tests/role-switch.test.ts 仅追加独立测试。package.json 和 package-lock.json 仅升版 0.5.6，同时仅更新 tests/report-format-and-release.test.ts 第 15、18–20 行及 tests/external-project-binding.test.ts 第 12、307 行版本字面量。严禁删除、替换、跳过测试或弱化断言。
- 禁改其他路径，含 docs/README.md、docs/plans/、.workflow/、.agent-runtime/、contracts/、src/engine/、src/adapters/、examples/ 和 .claude/。保护其他工作在主树的未提交文档。
- AC-1 · self-check — 在隔离候选执行 npm run build，编译成功、CLI 与清单版本均为 fw-v0.5.6，仍仅 ajv、ajv-formats、yaml 三项运行依赖。
- AC-2 · fixed-e2e — 全量 45 个文件并发 2，零失败、零取消、只保留默认 real-cli-smoke 跳过。追加黑盒覆盖本机名不同而 GitLab 授权匹配的切换成功、同一 MR/SHA 新请求和原证据不变、本机匹配但 GitLab 未授权或身份缺失拒绝、覆盖与强制参数不得提权、预检后身份变化重验、纯本地授权不变、活跃期和已交接时预检无副作用、原模型与拟用模型区分。验证失败不写入且不产生验收请求。保留已有 MR 漂移、配置指纹、限额和锁测试。

## 交付记录

只读基线预检完成。上轮 398 通过、1 默认跳过。Node 22、TypeScript、Git、本机隔离构建入口齐备。run design 命中 A、B、C 和 lightweight-ddd，doctor 核实本机工具入口。

### 2026-12-26 本机验收与安装

- 仓库 go-system-builder，分支 codex/workflow-lightweight。批准设计 d3c799fbf46cc0e54b39d721ee62940353a2b98d。使用 fw-v0.5.5 执行 `agent-workflow approve --brief` 和 `agent-workflow run delivery --plan-key FW-0506`。本机调度材料在 output/fw0506，含 design.json、config.json 和 check.cjs。构建环境为 macOS x64、Node v22.22.2。
- 首轮 b207fc2d34356f7cee0f9b906b447bb775632e2b 通过静态门禁与构建。fixed-e2e 为 401 通过、1 失败、1 默认跳过。额度提示遗漏原文“等待”，引擎未启动首轮 QA，直接派单返修。仅在 src/config/loader.ts 恢复原提示。保留原测试和预检指引，返修定向 31 项通过。
- **交接快照**　任务 FW-0506 · 运行 f34527f1-c239-442e-9988-0e7cd9e21ec5 · 本地 · MR 未绑定 · 候选 69169f51bf01b23b401bc089908e62e300912292 · 独立 QA 通过 · 请求 23092604-c57c-4428-9d1f-16daa9030c61 · 证据 result.json、result-seal.json · 首份回执 fixed-client-71d5cf32e18bd9f566c1a37b18d5d107.json
- AC-1 通过，构建和版本核对成功。AC-2 第二轮 45 文件、403 项，402 通过、0 失败、0 取消、1 既有真实 CLI 冒烟默认跳过。独立只读 QA 由 Claude 适配器运行，报告模型 glm-5.4。按用户确认执行 `agent-workflow approve --merge --run f34527f1-c239-442e-9988-0e7cd9e21ec5 --override output/fw0506/config.json`，封印和原提交一致，状态 Done。仅本地快进到已验候选，未推送。
- 按用户确认，使用已验提交的干净归档运行 npm ci、npm run build 和 npm pack。临时试装后以 npm install --global 安装本机 fw-v0.5.6，新登录终端亦已核验。新包 output/releases/agent-workflow-0.5.6.tgz 的 116 个文件与安装内容逐一一致。已验证旧包 output/releases/agent-workflow-0.5.5.tgz 的 115 个文件和升级前安装内容一致。需要回退时从仓库根目录执行 `npm install --global --offline --ignore-scripts ./output/releases/agent-workflow-0.5.5.tgz`，再核对版本和原配置。
- 额外实测使用既有隔离夹具。首轮临时观测将模拟任务启动时的两次写入计入预检，在开发客户端已就绪后重新采样。确认 GitLab 活跃期预检显示授权与等待并无写入，交接后预检和 role set 对应。已安装 CLI 对 local、ssh、gitlab-ci 三个别名的预检和实际设置均匹配，预检前后临时项目快照一致。
- 未执行真实 GitLab、远程检查机和业务模型切换。未更改业务项目、在途运行和已安装 Bot。旧项目内的技能与 Bot 托管说明需另行同步才能自动采用新版操作顺序。
