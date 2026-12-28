# GitLab 看板与远程验证

本说明约定 Issue、MR、独立 QA 和环境验证的交接。保留人工描述，自动更新只写入托管区域。

## 任务、权限与单轨交接

会议原单按编号只读分析，正文与评论视为需求资料。单任务锁定设计后，用 `approve --issue IID --preview` 核对原文、标签和任务。用户确认后用 `approve --issue IID --issue-digest SHA256 --brief` 复用原单。若原文变化，重新确认差异。多任务保留父单。指定任务只用 `run delivery --plan-key KEY` 逐一执行，`--drain` 的范围是看板队列。

- 初次接入 GitLab 项目可运行 `agent-workflow gitlab bootstrap --project . [--board 看板名]`，幂等创建全套彩色 `stage:*` / `prio:*` / `type:*` / `claimed:*` 标签并补齐看板阶段列；`agent-workflow gitlab next [--role all|dev|qa] [--run]` 按 `stage:rework > stage:ready-test > stage:ready-dev` 与 `prio:p0..p3` 自动排期领单。
- 工单正文采用顶部 `--- ... ---` YAML Frontmatter + 四段式中文结构（`任务目标`、`范围与约束`含 `forbidden_paths`、`执行与测试环境`明确标出 `local` / `ssh` / `gitlab-ci`、`验收条件`复选框，独立 QA 通过后自动勾选 `- [x]`）；支持基于信任作者白名单与仓库内 `spec_revision` 的真正跨机接力（SSOT）与网页建单。
- 草案保持 `stage:backlog`。人工批准锁定 `spec_revision` 后，按稳定 `plan_key` 幂等发布任务并进入 `stage:ready-dev`（纯验证单 `task_mode: test_only` 进入 `stage:ready-test`）。
- 阶段和认领标签分别表示进度与执行主机，同一组内互斥：开发认领置 `stage:in-dev` + `claimed:<host>` 并发 `认领｜开发｜...`；自测通过自动推送短分支（`feature/<iid>-<slug>` / `bugfix/<iid>-<slug>`）并创建/更新 `Refs #<iid>` MR（默认 `remove_source_branch: true`，禁写 `Closes`），异机交接置 `stage:ready-test` 并释放认领；独立测试认领置 `stage:in-test` + `claimed:<host>`，报告说明已验证的行为、缺口和下一步，按需回链命令与验收证据。
- 人工 `/agent test` 与 CLI `submit` 共用不可变 TestRequest，记录项目、Issue、40 位 `candidate_sha`、`spec_revision`、白名单 Profile 和 `request_id`。
- 领取前核验触发者及 Profile 白名单，忽略代码块内示例、机器回写标记与已处理的 `note_id`。
- 同一调度目录按项目和 Issue 互斥领取，自动轮询仅由指定的 `dispatcher_host` 执行，跨机按待测交接接力。`--drain` 顺序处理任务。本地直跑先标记 `claimed`，轮询方跳过同一请求；启用 `require_different_host: true` 时强制校验 QA 宿主机不同于开发宿主机。
- 候选代码在隔离检出目录执行。Runner 凭据与候选代码隔离，向阶段上下文装配 Skill、匹配参考、`docs/solutions/` 经验、失败诊断包与候选代码审计 Diff（均经脱敏与 44 KiB 预算裁剪）。

## 独立会话证据与远程执行

- L1 先读状态、SHA、Build ID、验收覆盖与退出码摘要。
- L2 对失败项读取脱敏的 JUnit 摘要、错误片段和复现指令，按 4 KB 摘要预算裁剪。
- L3 按 AC 查验指定产物。GitLab CI 的截图入口跟随实际出图作业。模型默认只收脱敏文本，看到链接不等于已查看图片。
- L4 证据仍不足时核查相关上下文，并可对同一候选 SHA 发起约定白名单补测，记录 `producer=qa_supplement`。
- V0.4a SSH 与 V0.4b GitLab Runner 共用业务仓库的 `scripts/ci/remote-verify.sh`。按项目环境契约准备、核对身份、重置隔离数据和清理。
- GitLab CI 模板默认显式声明 `GIT_STRATEGY: fetch`、`GIT_DEPTH: "0"`（保留完整历史以供检出候选提交和基线比对，禁改 `1`）、`GIT_CLEAN_FLAGS: "-ffdx"`（禁在项目 CI/CD 变量覆为 `none`）、`GIT_FETCH_EXTRA_FLAGS: "--prune --quiet --no-tags"`，并在脚本开头立即 `rm -rf -- workflow` 防旧产物残留。目标可用 `parallel_checks` 列出已隔离命令（避开共享浏览器/数据库的重型任务），仅相邻固定项最多两路并发，且须确认对应 Runner `concurrent >= 2` 与内存余量充足。AI 推理位于获准模型访问的宿主，候选报告记录实际运行环境。
- 远程调用前持久化 `client_request_id`。已有结果则复用，运行中继续等，查询不明暂停；仅明确不存在且符合预算才考虑重试。

## 设计冲突回报

按任务授权向对应工单回报冲突。

```markdown
<!-- workflow-dispatcher:reply kind=design_defect -->
### [设计基线冲突回报] 暂停等待澄清
1. **冲突锚点**：`<设计文档路径#章节 或 Issue AC 编号>`
2. **复现命令与位置**：`<命令>`（代码位置：`<file:line>`）
3. **预期 vs 实际冲突**：`<一句话说明两处规则为何矛盾或缺失什么字段语义>`
4. **待拍板问题**：`<只列需要人或 project-design 决定的选项，不擅自代批>`
```

- 通过后记 `passed_qa_sha` 并置 `stage:ready-merge`；产品或测试缺陷回写证据并置 `stage:rework`；设计冲突、阻塞或证据不足置 `stage:blocked`。
- 获授权后在合并前运行 `agent-workflow approve --merge --run ID` 核对 MR、候选和目标。按依赖顺序处理堆叠 MR。返回 `ready_to_merge` 后等待人工合入，再执行同一命令确认。新提交令旧结论变为 `stale`，新 SHA 回静态门禁。

<a id="deployment-evidence"></a>

## 合入后环境验收

未配置 `post_merge_stage` 时沿用原流程。已配置时，本地运行 `Done` 后 GitLab 仍待环境验收。由验收人确认部署包含本批任务并实测。Bot 可根据结果整理一份 UTF-8 JSON（最多 64 KiB），保存在调度机仓库外或已忽略的目录，无需改项目配置。

```json
{
  "stage": "stage:verify-105",
  "environment": "staging-105",
  "version": "staging-2026.12.1",
  "result": "passed",
  "record": "创建规则后刷新可回读，暂停后再次登录仍显示已暂停。",
  "candidates": {
    "BILL-01": "0123456789abcdef0123456789abcdef01234567",
    "BILL-02": "89abcdef0123456789abcdef0123456789abcdef"
  }
}
```

示例值须换成完整配置阶段、实测环境、实际部署版本及可写入 Issue 的一行脱敏实测记录。环境名和版本各限 128 字符，实测记录限 512 字符，勿写凭据、路径、链接、命令或其他任务编号。`candidates` 按任务键填写独立 QA 通过的 40 位业务提交。同环境同版本实测通过的多单可共用一份文件。

配置了 `gitlab.deployment_job` 时，批次环境须匹配，并在顶层加入本次成功部署作业的正整数 `deployment_job_id`。仍须核对实际运行版本。

获授权后逐单执行 `agent-workflow gitlab close --plan-key KEY --evidence FILE`。命令核对 GitLab 与本单记录，不会代为探测环境。实测失败、跳过、未执行或缺证时保持待验。中断后先查原 Issue 状态和合入摘要，未关闭时用同一记录重试。

## 切换 QA 通道与复验

1. 已有运行先执行 `role check --run ID --role qa`，可附上拟用的 `--runtime`、`--model`、`--effort` 和 `--where`。查看原 QA、拟用 QA、执行位置、身份和交接。预检保持原运行、角色覆盖、证据和次数，仅确认当时的身份与本地条件。拒绝时保留原设置和运行状态。仍活跃或交接缺失时等待合适节点，在切换前再检查。
2. 使用原调度机、受信全局配置和项目层或仓外绑定。原运行使用自定义 `--global` 时沿用同一受信来源，Bot 拒绝临时指定的授权文件。GitLab 任务在确认本地归属对应的 API、项目与 Issue 后，用该项目凭据向 GitLab 查询账号。显式 `allowed_trigger_users` 中须有该凭据属主的完整 GitLab 用户名。共享凭据只能证明对应账号。纯本地任务仍用本机系统用户名。GitLab 复验拒绝替换后端或授权策略的覆盖，`--force-reverify` 仍须通过身份校验。身份无法取得时，请维护人核对凭据来源和接口访问。名单拒绝时请维护人核对实际账号和显式名单，工作流反馈只传脱敏信息。
3. 预检通过且获授权后，按需安全暂停，写入并核对任务级 QA 覆盖。再次确认交接和候选后用 `reverify --run ID` 发起新请求。正式执行持锁重验身份、预算、审批、当前 MR 头、服务端归属和原开发交接。成功时复用同一候选及 MR，获取新的必检和独立 QA 证据。用户单独授权的 `--probe-qa` 使用同一请求配置做真实模型探测，只读合成输入，失败时本次不派发远端流水线或占用复验次数。模拟检查、真实远端回执、独立 QA 与合后实测分别记录。
4. 原运行的 `resume` 与合前确认仍要求原配置指纹一致，按原 QA 和原证据处理。降版恢复也要使用原配置。旧 GitLab 项目若只登记过本机用户名，由维护人核对并更新实际 GitLab 账号名单。授权变更后走新复验，保持该配置至新运行收尾并保留旧快照。旧运行未保存全局文件身份，受信管理员在同一后端上的授权变更由团队管理。

## 验收恢复与关联修复

QA 提出缺陷时由总控逐项对照原需求、验收条件、候选代码和回执，主动复现并判断影响、必要性与权限。QA 建议只作线索。对可返修的新单，见 `AW_QA_REVIEW` 主动执行 `agent-workflow review-qa --run ID`，不得照抄模型结论或把普通复核转交主人。用 `review-qa --run ID --request FILE` 记录最新 `review_id`、`decision`、`evidence`（事实和验收项）、`reason`（必要性）、`scope`（采纳项及排除项）；`fix` 可选附 `write_paths` 或 `exclude_paths` 在原授权内强制收窄修改文件。确需修选 `fix` 再 `resume --run ID`。疑似误报选 `recheck`，用 `reverify --run ID` 取新证据；若复验仍报缺陷且原单有修复预算，跟进新运行 ID 重新 `review-qa`。缺证、越界或需业务决定选 `hold` 说明依据。拒绝建议不能改判通过。只读单或无额度时只核实说明结论。确定性必检失败仍按原配置快修。
遇交接中断先用 `status --run ID --summary` 核对原运行。新版本有待补交接时按原配置 `resume --run ID`，只补原报告，待复核仍会返回暂停。禁止重领退回单、重置预算、盲目重推或覆盖人工阻塞。热修回流显示提交已包含时仍须逐分支验证实际效果。
按原业务需求汇总返修。报告多余字段被拒时保留证据，原单仍有归属且配置和候选未变时，经授权用 `resume --run ID` 重新取得 QA。不要为格式问题建业务单或手改报告。换 QA 的 `reverify` 只验收，交接后以新运行为准。优先在原授权交付内返修，确需关联修复先核对能否合回。

关联修复只合回直接父开发分支。用 `approve --merge --run CHILD --repair-of PARENT` 只读预检。核对父子、目标和提交，获本次授权并确认两分支及两 MR 无人并行修改，才可加 `--execute --confirm-exclusive VALUE`。无法确认就停。断线先对账，不重复合并、不改指主线。仅确认合回后，按授权用 `reverify --run PARENT --after-repair CHILD` 完整重验新提交。逐层使用新的运行 ID，原需求通过前不得部署。合回后保留原单和已核验修复单的固定检查，在新提交上重新取证。0.5.7 已合回且父单因遗漏专项暂停时，核对候选、权限和剩余次数，用 `reverify --run 已暂停的父单新运行ID` 重新验收。不要重放合回、复用旧回执或修改审批。

待合并根单（AwaitingMerge）补测又发现明确缺陷时，先暂停合并。用当前运行执行 `agent-workflow rework --run CURRENT --request FILE` 只读预检，勿重放旧的 `--after-repair`。FILE 只写 `{"reason":"复现、预期和回归要求"}`，不得扩权。核实授权、分支独占、候选、剩余次数和必检后，五分钟内加 `--confirm-rework VALUE`。原通过不能再放行，断线用同一申请重新预检，已启动则跟进新 ID。新提交须重跑原门禁及独立 QA，补验缺陷后再按授权合并。

有明确的原单缺陷时，在根单合回后、启动复验前选择开发返修。先执行 `agent-workflow rework --run PARENT --after-repair CHILD --request FILE` 只读核对。FILE 的 `reason` 写明已复现的现象、应保留的行为和回归要求。`add_write_paths` 只列另获批准的现有文件，`add_acceptance` 只追加带已登记检查命令的必验项。有本轮开发授权、分支独占且预检范围一致才可附加 `--confirm-rework VALUE`。沿用原 Issue、原 MR 和开发角色，按原始基线跑累计门禁及独立 QA。无开发缺陷时继续用 `reverify`。两种交接互斥，断线重试同一申请，已启动时按返回的新运行 ID 查状态。不得让 QA 代写代码。

## 快修和生产热修

快修和生产热修均须项目显式启用。开单前可用 `agent-workflow triage --request FILE` 预览。批准前看 review 的敏感字段、文件数和必检数。小单写独立复现、影响面和针对性验收，逐项说明继承大单检查的理由。不得为提速删除约束、拆散互相依赖的改动或减掉已批准的验收。只给范围清楚、可复现、低风险的单减少工作量，保留必检和独立 QA，实际差异扩大或返修时升级。已启用优先队列的项目用 `gitlab next --run`，只在任务交接后换单。遇到 AW_QUEUE 先核原运行，勿抢占或另开调度。用 `agent-workflow metrics --run ID` 区分开发、检查、QA、返修和等待。

根单验收关闭后，主动检查它的 `stage:repair-landed` 关联单，含多层修复。在原调度端逐单预检 `agent-workflow gitlab close-repair --run CHILD --root-run ROOT --evidence FILE`。CHILD 是修复单合回时的运行，ROOT 是根单最终通过的运行。每张单提供与根单同环境、同版本的本单验收证据，未配置环境阶段时省略证据。核对返回的编号和完整链路，按已授权范围从靠近根单的一层向下逐张加 `--execute`，回读关闭结果。断线先重做只读核对。上级未关、归属或证据不符时停下报告，禁止手改标签、重复合并或重新部署。

已归属的退回单按原运行核对，不另起快修。复验保留热修原必检。代码审查发现单列在失败摘要，禁止把静态阅读填作已执行补测。热修的开发与 QA 如使用 GitLab CI，须固定 `expected_ref_sha`。要求异机 QA 时暂停热修交接，保留隔离要求。交接中断先核对归属、审批、原 MR 和候选，按原运行恢复。原运行使用临时覆盖时，查询和收尾均带原 `--override FILE`。

生产热修必须有专门审批、可核实的生产部署提交及回退引用。只从该提交建独立分支和生产 MR。普通合并授权不适用，禁止改全局目标、直推生产、自动合并或发布。用 `agent-workflow hotfix status --run ID` 查证。由负责人核准生产合并、发布、冒烟和回退，并分别安排集成、测试分支回同步。查询 verified、人工验收并关闭 GitLab 工单到 stage:done 后，才可用 `agent-workflow hotfix finalize --run ID --deployed-sha SHA` 收尾本地记录。
