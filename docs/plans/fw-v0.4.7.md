# fw-v0.4.7 候选 · 多人多项目远程 QA 与交接

2026-12-12 · [版本索引](../README.md) · [架构蓝图](../architecture/framework-blueprint.md) · 上版 [fw-v0.4.6](fw-v0.4.6.md)

## 为什么改

业务仓的开发者只关心测哪个变更和去哪里测。公司换账号、测试机迁移或更换 Runner 时，应由维护者在相应位置完成变更。旧的 where 只替换命令执行目标，可能继续沿用本机测试环境。远端自动交付曾经只派一个汇总命令，无法给逐项必检提供对应证据。GitLab 交接需要保留自然语言以及稳定的复测入口。

**confirmed**　沿用现有配置、GitLab 和独立验收流程。保留本机默认，支持受信的 SSH 入口和 GitLab CI 验证。简化用户选项，补齐模板、说明、检查和交付关键信息。
**assumed**　多人优先共用一个项目调度入口。开发和 QA 模型仍在获准机器运行，远端处理测试命令。以两个项目、两位同事和不同执行目标检验设计。
**open**　各环境的真实主机、账号、业务仓只读授权、受保护验证分支、隔离数据和 Runner 由项目维护者另行登记，未登记不可报为可用。
**out_of_scope**　不改现有项目或 Bot 的实际绑定，不在真实主机安装服务，不推送、不合并、不触发真实流水线，不新增调度服务、自动发现或凭据存储。

## 改动和边界

- 项目级配置维护项目身份、默认基线、测试命令、执行目标和环境。已有 MR 按候选完整 SHA 验证。日常不输入任意 IP、命令、脚本或工作目录。只在真正调用 SSH 的工作站维护个人别名、账号和密钥。多项目共用物理主机仍须各自绑定仓库、入口和隔离资源。GitLab CI 使用受保护的验证脚本版本，独立验证项目须单独具备取得业务候选的可信途径。授权、触发者与单调度主机约束保持有效。
- 在执行目标中允许声明可选的 environment_target，用于选择该目标时绑定现有环境。缺少绑定保留旧配置语义，不虚构远端验证。单次覆盖只选择已登记目标，不隐式切换开发、返修或 QA 权限。失败明确报告，避免静默变更目标。现有模型配置、工具权限、运行指纹和既有任务恢复行为保持兼容。
- 继续由引擎调度、适配器执行。远端自动选择保留已有默认命令，并去重加入该任务必检。服务端仅执行已登记的固定检查，缺命令应显式失败。返回结果绑定候选、请求和命令。由项目区分模拟接口、真实集成与部署实测。CI 模板示意受保护的入口，不能伪造业务测试成功。
- 交接保持统一信息结构，事实由引擎填充。模型说明变化、边界和复测，不限制具体措辞。兼容原完成标记和字符串交接，不得把缺失信息伪装成测试成功。QA 结论与缺口先于长表，保留人工 MR 内容及逐项校验。
- 架构分层不变。无数据库迁移、无外部依赖变更。保留用户当前工作区和以往接入指导。回退时先在原配置与对应 CLI 下收尾旧任务，恢复原版本配置及构建，移除新增可选配置，不改运行记录。

## 验收与分工

FW-047 · go-system-builder / codex/workflow-lightweight。框架基于 bd5377c 及本地候选，实施前快照 c93c03d。开发由 Codex 隔离执行。配置与文档、远端检查与模板、交接输出分别在独立副本工作，交付引擎整合；独立 QA 通过 Claude Code 只读命令行对相同候选验收。

- AC1　维护人在同一项目登记目标与配套环境，新任务仅改 QA 位置时，两者一同切换，权限、模型与普通既有配置兼容，未知目标或环境停止。
- AC2　不同使用者通过 SSH 别名或 CI 使用项目专属目标，doctor 展示角色、目标、环境与项目分支，探测和测试分开；有日常说明、首次配置模板及个人凭据边界。
- AC3　自动派单到 SSH 或 CI 时纳入逐项必检命令，保留本机自测、可选检查与精确候选证据门禁，CI 默认检查 ID 与受信模板一致。
- AC4　开发交接与 QA 首屏优先展示行为、边界和复测，缺少说明时诚实显示，兼容旧结果，保留可追溯证据和人工内容，区分模拟、集成和部署实测。
- AC5　按需补充回归测试，构建与项目默认套件通过；不改变业务仓、真实主机、Runner、发布流程、全局设置或凭据。

校验采用 npm run build、npm test、离线配置与回执夹具。这里的框架验收不构成任何一台真实机器的运行许可或就绪证明。

## 实施与复验

设计基线 `34ff3f0bc7d214bb02c1bd328d3cfcfc471fa2e4`，候选 `9a6fb452071d5eef6ecf1562e148b31c03f76e02`。隔离交付 `7c694a06-c037-482b-b2c1-7fadbf970d8b` 已到 `AwaitingMerge`，独立 QA 对同一提交验收 5 项，尚未合并、打标签或发布。验收后只在计划和[索引](../README.md)补记结果，并将独立 QA 指出的接入限制写入团队说明，程序、测试和模板不变。

| 验证 | 实际结果 |
| --- | --- |
| 框架入口 | `npm run build` 通过。默认 `npm test` 共 170 项，169 通过、0 失败、1 项需显式开启。另在合成项目启用 `RUN_REAL_CLI_TESTS=1` 补跑 `tests/real-cli-smoke.test.ts`，Codex 和 Claude Code 均能返回符合约定的结果。模型名是客户端请求值。 |
| 两位同事、两个项目 | 在临时目录分别 `setup` 和 `init --minimal`，从示例加入本地、SSH 与 CI 绑定。每个账号都能在两个项目切换目标，去掉覆盖后恢复默认。开发角色及 QA 模型不变。用 `ssh -G` 离线核实两个账号对同一主机别名的解析。未知目标、缺少环境及环境冲突被拒绝。 |
| 示例业务仓 只读推演 | 未改项目配置时，配置指纹与上一版相同。用临时配置分别对本地、SSH、CI 推导定期发票四个任务的执行清单，此前两条远端路径只列汇总命令，没有单列 18 项必检的命令 ID。本轮三条路径均覆盖 18 项，按命令去重。例如 GitLab Issue 56 除默认检查外，还会安排 `web-unit`、`web-build`、`flat-root-guard`、`web-e2e-invoice-entry`。这只验证派单，未执行发票业务测试。 |
| CI 与交接 | 用临时 Git 仓执行模板中的作业脚本，在受信脚本注册示例检查后，成功和失败各一次，回执均对应指定候选、命令、构建和请求，缺失提交无法生成通过回执。默认套件还覆盖未注册、未实现、人工 MR 内容保留、旧交接与结构化交接。GitLab 与 Orca 集成为本地模拟。 |

**独立 QA 提醒**　固定检查回执仅含末尾摘要，独立验收结合测试源码复核。旧目标未绑定环境时须核对沿用的角色环境。定时调度默认不带个人覆盖。SSH 缺失有效回执可能提示状态不明。实际环境版本须依赖项目实现的 `verify_identity`，CI 模板未自动提供实际构建标识。

**框架验收时的接入状态**　示例业务仓 在 `feature/test7` 仅登记 `project-local`。`sync --dry-run` 预览 34 项，仅总控技能说明有更新。首次接入按[团队说明](../guides/advanced-reference.md#team-qa)完成，用可读候选做成功与受控失败复验，核对回执和环境后再调整默认值。用户随后授权的现场接入单列如下。

**复查版本**　增量快照 `output/go-system-builder-fw-v0.4.7-review.bundle` 需要仓库已有 `bd5377c`。用 `git bundle verify output/go-system-builder-fw-v0.4.7-review.bundle` 检查。取出 `refs/heads/review/fw-v0.4.7` 后可用 `git diff c93c03d..9a6fb45 --stat` 核对本轮变更。

<a id="sample-app-215"></a>
## 示例业务仓 与 215 接入复验

2026-12-12 · SAMPLE-QA-CI · 现场接入沿用框架候选版。前面的快照只覆盖通用框架。本次新增授权限于 示例业务仓、本机 Orca Bot 和 215 验证环境。保留业务分支的 CI、Runner ID 2、原有 MR 和 `feature/test3` 到 105 的发布链路。没有修改业务代码或数据。

**日常使用**　把 Issue 或 MR 交给 `sample-app` Bot。开发、修复及独立 QA 模型仍在调度机，QA 自动检查默认发到 `team-qa-ci`。同事使用同一 Bot 不需要配置 SSH、填写目录或选择机器。命令行在项目下用 `agent-workflow doctor --project . --check-remote` 查看目标和 API。新任务临时回本机时，单次配置写 `qa: { where: project-local }`，用同一份 `--override FILE` 调度、恢复和合前确认。旧任务沿用启动时配置。

**定位版本**　GitLab 项目 `team/sample-business`（55），集成分支 `feature/test7`。本次取远端业务提交 `0c027942903571350771c0ecf1845156d88a18ea`。新任务按其已推送的候选完整 SHA 验收。受保护的 [workflow/qa-ci](https://gitlab.example.invalid/team/sample-business/-/tree/workflow/qa-ci) 独立保存作业和维护说明，最终验证提交 `6f93e7997897cc9dbe7ac3eea1e35cca35ab5ef2`。调度机核对验证分支版本，Runner 从项目检出候选，逐次核对 HEAD 和依赖，建临时隔离目录执行白名单命令，结束后清理。不要把验证分支合入业务分支。

| GitLab 流水线与作业 | 实际结果 |
| --- | --- |
| [284 / 610](https://gitlab.example.invalid/team/sample-business/-/pipelines/284) 与 [285 / 611](https://gitlab.example.invalid/team/sample-business/-/pipelines/285) | 验证版本 `36bce2e` 的成功与受控失败。业务候选通过。另传缺少业务 Web 清单的验证提交，退出 66，框架收到失败。 |
| [286 / 612](https://gitlab.example.invalid/team/sample-business/-/pipelines/286) 与 [287 / 613](https://gitlab.example.invalid/team/sample-business/-/pipelines/287) | 同一验证版本上，发票入口、历史、导出和定期入口 13 例通过，零跳过。`flat-root-guard` 通过，候选等于基线。 |
| [288 / 614](https://gitlab.example.invalid/team/sample-business/-/pipelines/288) | 隔离环境缺 CGO 头文件，Go 测试失败。仅对 `go-*` 只读挂载标准 C 头文件，保留 CGO 并增加缺失诊断与离线回归。 |
| [289 / 615](https://gitlab.example.invalid/team/sample-business/-/pipelines/289) 与 [290 / 616](https://gitlab.example.invalid/team/sample-business/-/pipelines/290) | 最终验证版本的 `ci-verify` 通过 Node 10 例、定期发票 Chromium 6 例，零跳过。`go-invoice-test` 执行 `go -C server test ./service/crm/invoice/... -count=1` 通过。核对了业务 SHA、请求、作业、Runner IP、命令、构建 `team-qa-ci-v1` 与退出码。 |

**交接版本**　示例业务仓 在本机 `feature/test7` 提交 `45ffd5afc`，仅同步 `.agents/skills/project-orchestrator/SKILL.md`、`.workflow/project.yaml` 和 `README.md`。未推送业务分支。Orca 同步 `~/.orca/bots/sample-app/SOUL.md`，保留项目绑定和模型配置。复查 34 项文件一致，Bot 未暂停，登录 Shell 的 GitLab 与流水线 API 检查均通过。

**独立复核**　验证入口经 `agent-workflow` 开发与独立 QA，运行 `98ccd6fa-1e48-4422-944e-e55d8b16c3e8` 和 `ae6535df-5435-4b92-a0dd-67bbf52929cb` 分别核对 `36bce2e` 和 `6f93e79`。最终 3 项验收通过，状态为 `AwaitingMerge`。复核对象是验证脚本及真实回执，未对业务 MR 作合并授权。

**Go 补验**　作业 616 的 Go 回执只记录退出状态。另在 215 用相同的隔离入口运行 `go -C server test -json ./service/crm/invoice/... -count=1`。首次只提供 `server/` 时有 2 项失败，发票交付测试还引用仓库根目录下的 `sample-app/`。使用完整的 `0c0279429` 源码重跑，顶层 160 项中 156 通过、4 跳过、0 失败，子测试 56 项中 51 通过、5 跳过、0 失败。两层分别统计。跳过的 3 项文档渲染缺少 `sample-app/.venv`，1 项支付并发与 5 个汇率子测试需要隔离 MySQL。涉及这些功能的验收仍需对应环境与单独证据。

**证据范围**　通过框架的 QA 命令入口发起，浏览器使用模拟 API，未验证真实数据库、线上业务链路或部署。前后重复运行的 6 例只计一次。定期发票 4 个任务的 18 项必检均能排入检查清单，仅复核派单覆盖。未重开 Issue 或通过 Bot 推送消息。作业保留 `workflow/receipt.json` 与 `workflow/summary.txt` 一周。

**维护与恢复**　215 的项目 Runner ID 3 仅接受保护 ref 和标签 `team-qa-ci`，并发 1。服务为当前运行账户的 `~/.config/systemd/user/team-qa-ci.service`，配置在 `~/.local/share/team-qa-ci/runner/config.toml`（600），依赖在同级 `deps/`。已启用用户服务，未改变账户的 `Linger=no`。重启或最后一个会话结束后如离线，维护人登录后用 `systemctl --user status team-qa-ci` 核对。系统盘空间紧张，本次使用 `/dev/shm` 承载作业。更新验证脚本时复核并同步项目 `isolated-qa-ci.verify_identity` 的提交，错误版本已验证会被拒绝。回退可先将新任务指向 `project-local`，等在途作业结束再停专用服务。保留原有 Runner 和业务 CI。

<a id="fw-047-links"></a>
## 2026-12-13 · FW-047-LINKS · 跨仓库引用与 215 执行顺序

用户确认调整框架、文档和 Bot 的编号展示。Orca 工作区评论、对话和跨仓库文档写明对象与编号，例如 `GitLab Issue 56`、`MR 135` 和 `Runner ID 3`。有已核实的目标地址时直接链接。保留 GitLab 内部的原生任务关联、Orca 结构化链接参数、原有开关和历史任务记录。只改展示和说明，保留角色、门禁、CI 触发条件、版本锁定和发布行为。回退时恢复展示补丁并重新构建、同步，已有交付不重跑。

**一条任务的两个提交**　通常从 `feature/test7` 建任务分支，开发自测通过后推送候选并开 MR。堆叠任务可先基于上游候选。目标为 `feature/test7` 的业务 MR 流水线只执行 `crm-flat-root-guard`。框架另经 API 发起 215 作业，不等待这条 MR 流水线完成。完整镜像构建和部署只由 `feature/test3` 的推送触发。

以 [作业 615](https://gitlab.example.invalid/team/sample-business/-/jobs/615) 为例，GitLab 流水线的提交 `6f93e799` 来自验证分支，决定用哪套脚本。参数 `CANDIDATE_SHA` 指向业务提交 `0c027942`，本次演练从远端 `feature/test7` 取值。正常交付使用当次推送的候选。作业在临时目录检出并核对完整提交，回执绑定候选、命令和请求。无需将业务代码合入验证分支。默认 `ci-verify` 覆盖 Node 入口和 Playwright 模拟 API 用例。构建、其他 E2E 与 Go 检查按任务追加。未配置独立 Ego 或 CDP 步骤。

**修订与复验**　框架基线 `6c750e6`，修订 `7662832`，架构不变。本机 示例业务仓 提交 `fb7cb254c`。运行 `4d5e8717-9d1e-404f-9033-0d2dbf50972a` 通过独立 QA 三项验收。`npm run build` 通过，`npm test` 通过 170 项、跳过 1 项需显式启用的模型测试、失败 0 项。模拟 Orca CLI 复核启动、开发、交接和验收结束四类评论与原有结构化关联。Bot 和项目同步复查无差异，项目 YAML 解析值未变。模型自由撰写的内容由模板提示，未改写历史会话，未现场测试新对话的客户端渲染。

**可复查范围**　`output/go-system-builder-fw-v0.4.7-links.bundle` 中的 `review/fw-v0.4.7-links` 保留本次框架快照，需已有 `bd5377c`。本机另整理 6 份历史报告的显示文字。对内网 GitLab 只读核对分支、Runner ID 3 和作业 615、616 的变量，未重跑业务 CI 或发布。验证分支的两处文档更正已在 `6f93e799` 上检查可应用，保存在 `output/team-qa-ci-6f93e799-docs.patch`。发布该补丁时需同步核对项目锁定的验证版本。
