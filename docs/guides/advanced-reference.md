# 进阶与底层参考手册

本文档承接完整六维配置、单次契约执行、单机双工作流、GitLab 异步评论派单、SSH / GitLab CI 远端脚本以及操作系统定时调度等进阶说明；新用户快速起手请先阅读 [README](../../README.md)。

---

## 1. 手工逐项接入 Layer A（不使用 CLI 时）

如仅希望在 IDE 中手动使用纯文本方法，不安装全局引擎：

1. 将根目录 [AGENTS.md](../../AGENTS.md) 的通用约定并入项目规则，在 `CLAUDE.md` 中写入 `@AGENTS.md` 导入，保留项目自己的权限、架构、运行与发布要求。
2. 按相同相对路径复制 8 套 [.agents Skill](../../.agents/skills/)、11 份[短参考](../../.agents/references/)、[.claude 薄入口](../../.claude/skills/)及[实施计划模板](../../templates/implementation-plan.md)。
3. 在新会话显式调用 `$project-orchestrator` / `$project-design` 等入口；独立 QA 须在新会话中获得已批准规格、完整候选 SHA 与脱敏证据。
4. 参考 [GitLab 模板](../../templates/gitlab/)与[远端验证脚本模板](../../templates/ci/remote-verify.sh)规范交接与固定检查。受保护命令受[策略数据](../../config/protected-commands.json)约束。

---

## 2. 配置层级、完整六维结构与自定义运行时

配置按 **`全局 (~/.config/agent-workflow/config.yaml) → 项目（仓内 .workflow/agents.yaml → .workflow/project.yaml，或仓外绑定） → 任务或运行覆盖`** 合并：映射按键合并、数组整体替换；使用简写键（`dev`/`qa`/`fix`/`checks`）时先在内存展开再做完整六维 Schema 与引用校验，并计算不可变 `config_hash`。

- **参考样例**：[模型与宿主样例](../../config/agents.example.yaml)、[执行与环境样例](../../config/project.example.yaml)。
- **六大维度**：`model`、`runtime`（`mock` / `codex` / `agy` / `zcode` / `claude` / `generic-cli`）、`agent_host`（`local` / `remote-approved`）、`tool_profile`（如 `qa-readonly` 禁写）、`execution_target`（`local` / `ssh` / `gitlab-ci` / `mock`）、`environment_target`（`isolated_test` 等，`verify_identity` 必须输出 `{candidate_sha, build_id}`）。
- **ZCode 与 Generic CLI** 可用 `binary_path` 或 `node_script_path`。参数槽 `{{model}}` 必填，`{{prompt}}`、`{{output_path}}`、`{{cwd}}` 按需使用，每个槽各占一个参数。显式指定推理强度时须提供 `{{effort}}`，非空工具清单须提供 `{{allowed_tools}}`。仅使用确实执行工具限制的受信任启动器。空清单表示禁用工具，旧版无工具启动器可不传工具槽。独立 QA 只读，禁止开启 `persist_session`。

<a id="runtime-config-dir"></a>

### 在全局登记多个后端

将这些条目合入全局配置的 `runtimes`，再在项目的 `dev`、`qa` 或 `profiles` 引用对应名称。

```yaml
runtimes:
  claude-primary: { kind: claude, binary_path: claude, config_dir: ~/.claude-primary }
  claude-secondary: { kind: claude, binary_path: claude, config_dir: ~/.claude-secondary }
  codex-isolated: { kind: codex, binary_path: codex, config_dir: ~/.codex-isolated }
  zcode-native:
    kind: zcode
    binary_path: zcode
    # 按本机受信客户端的版本填入经过验证的 args 模板
```

- `config_dir` 仅用于 Claude 和 Codex。支持 `~/`，相对路径以项目根目录解析。配置指纹包含解析后的目录，客户端设置与凭据留在本机。
- Claude 设置 `CLAUDE_CONFIG_DIR`，清除继承的 `ANTHROPIC_*` 和 `CLAUDE_CODE_*`，再从指定目录的 `settings.json` 读取这两类变量。角色显式 `effort` 优先。Codex 设置 `CODEX_HOME` 并保留固定沙箱参数。未配置目录的运行时沿用客户端原有配置。
- `doctor --probe-qa` 用同一个原生只读适配器和合成输入验证通道。探测仅传基本系统变量及该客户端所需的允许列表，工作流凭据由进程边界过滤。`role show` 的候选只反映登记配置，客户端可用性、模型访问和额度需另行验证。
- 精简项目可省略已引用的内置定义。框架补齐本机 `developer`、`dev-write`、`qa-readonly`、`no-tools` 和本地 `isolated-project`，保留显式定义。远端目标仍须登记配套隔离环境。[项目示例](../../config/project.example.yaml)

---

<a id="external-project"></a>

### 本机私有仓外绑定

- `project bind --project DIR [--from FILE] [--global FILE]` 默认预览。确认 Git 主检出和源 YAML 后加 `--apply`。登记保存在全局配置文件同级的 `projects/`，目录权限为 `0700`，文件为 `0600`。仓内项目 YAML 与仓外层互斥。源 YAML 可引用 `token_env`，凭据值由运行环境提供。
- `project list [--global FILE]` 核对已登记目录、身份失配或仓内冲突。登记检查主检出路径、Git 公共目录、根提交集合和脱敏远端。远端调整后用 `project bind --project DIR --force --apply` 刷新身份和保留 YAML 原文，提供 `--from FILE` 才替换 YAML。旧目录删除、移动或出现仓内配置后，仍可对原目录执行 `project unbind --project DIR --apply`。
- `project show --project DIR [--orca-bot NAME] [--json]` 查看安装版本、36 项受管资产的框架回退、仓内一致或差异遮蔽，以及业务入口和 Bot 托管块状态。`doctor --project DIR` 同时核对配置和规则来源。
- `role default` 预览仍为只读。加 `--apply` 时仓外项目只更新私有 YAML。任务级 `role set` 仍写任务覆盖，`migrate --cleanup-legacy --project DIR [--global FILE] --dry-run` 读取项目的 `keep_skills`。有效配置改变后，已保存的运行仍按原 `config_hash` 核对。
- 要求原工作区绝对零写入时，从已提交基线建立独立克隆，再在克隆中绑定并进入正式交付。

## 3. 单次推理、独立测试与真实模型冒烟

```bash
agent-workflow validate CONTRACT FILE
agent-workflow run --task FILE --project DIR [--profile NAME] [--fixture FILE | --check ID]
```

- `run --task` 将请求、运行时、模型、宿主与提交校验结果落盘到 `.agent-runtime/runs/<runId>/file-out.json`（候选 SHA 须等于当前 HEAD；`--fixture` 仅限 `mock`）。单次推理不授予独立验收通过。
- 新的远端检查状态保存在 `.agent-runtime/remote-checks/<key>/state.json`。续跑和对账优先读此处，缺失时回读历史 `.agent-runtime/runs/remote-<key>/state.json`。
- 传入 `--check ID` 时仅在 `isolated_test` 环境执行指定固定命令，不触发推理。
- 运行仓库内置真实双 CLI 冒烟（需已登录原生客户端且允许调用真实模型网关）：

```bash
RUN_REAL_CLI_TESTS=1 REAL_CODEX_MODEL="$CODEX_MODEL_ID" REAL_CLAUDE_MODEL="$CLAUDE_MODEL_ID" \
  node --experimental-strip-types --test --test-name-pattern 'Codex and Claude File-Out' tests/real-cli-smoke.test.ts
```

---

## 4. 单机双主工作流、调度恢复与运行控制

### 设计审批与交付执行

```bash
agent-workflow run design [--request FILE] [--project DIR]
agent-workflow approve [--request FILE] [--project DIR]
agent-workflow run delivery [--request FILE] [--project DIR]
agent-workflow approve --merge --run RUN_ID [--project DIR]
```

- 省略 `--request` 时默认读取 `.workflow/design.json` 与 `.workflow/delivery.json`（或 `.workflow/delivery-recipe.yaml`）。
- 设计路由从任务标题、描述与风险识别 UI，`run design` 提供完整命中参考。运行期参考先读项目副本，缺失或路径含软链时回退框架。UI 与风险正文共享 6,000 字节预算，单篇最多 2,500 字节。紧预算优先保留设计和失败证据。同步前先用 `project show` 检查旧副本和差异，纯非 UI 任务沿现有检查流程。[原型接缝](../../.agents/references/ui-prototype-seam.md) · [视觉复验](../../.agents/references/ui-design-quality.md) · [组件复用](../../.agents/references/ui-component-reuse.md)
- 若改动只影响网页，可用 `agent-workflow run delivery --request FILE`，在配方里填写 `planKey` 并把 `selfCheckCommand` 设为项目已授权的前端检查，如 `web-unit`。不要同时传 `--plan-key`，否则会使用自动推导的配方。`fixedCheckCommands` 仍需列全项目必跑检查与必选 AC 的命令，选测命令列入 `supplementCommands`。
- 重复批准相同 `plan_key` 会幂等更新原任务并校验 `depends_on` 无环。
- 本地模式可省略 `mergeRef`，交付与 `approve --merge` 核对同一运行引用 `refs/agent-workflow/runs/<runId>`；显式指定分支时须以 `refs/heads/` 开头。GitLab 模式省略 `mrIid` 时自动推送规范短分支（`feature/<iid>-<slug>` / `bugfix/<iid>-<slug>`）并创建或更新 `Refs #<iid>` MR，亦可显式传入已有 `mrIid`。

### 日志追踪、暂停、插话与接管

```bash
agent-workflow runs [--project DIR] [--limit 10] [--json]
agent-workflow gc [--project DIR] [--json]
agent-workflow status --run RUN_ID [--summary]
agent-workflow logs --run RUN_ID [-f|--follow] [--raw]
agent-workflow pause --run RUN_ID
agent-workflow steer --run RUN_ID (--message TEXT | --file PATH)
agent-workflow resume --run RUN_ID
agent-workflow submit --run RUN_ID --commit SHA
agent-workflow cancel --run RUN_ID
```

- 交付运行默认把脱敏阶段、检查结果和每分钟心跳写入 stderr，stdout 保持 JSON。设置 `AGENT_WORKFLOW_PROGRESS=0` 关闭进度流。
- `status --run RUN_ID` 输出原状态 JSON，`--summary` 展示阶段起止预算、最近活动、返修和 Token 累计，以及尾部样本的 `[REDACTED]` 计数。旧记录缺少阶段时间时显示“未知”。
- `logs` 默认输出脱敏日志。跟随模式 `-f` 将运行头写入 stderr，并折叠连续重复脱敏行。`--raw` 保留原 JSONL（单次运行上限 2 MiB）。
- 单设 `AGENT_WORKFLOW_ORCA_MODE=bridge` 可在固定检查前将实时终端挂入主工作树，无需派生 Orca 子工作树。`AGENT_WORKFLOW_ORCA=0` 强制关闭 Orca 集成。
- `gc` 严格只读盘点 `.agent-runtime/` 与草稿引用（零写入、零加锁、零删除），映射开发与 QA 哈希 worktree，外机租约不做 PID 探测，明确区分 `active_lease`、`paused_retained`、`terminal_clean`、`terminal_orphan_worktree`、`terminal_orphan_draft_ref`、`metadata_ledger`、`non_terminal_unleased`、`unknown_owner_host`、`unknown_state` 与 `unowned_resource`；不存在项目目录时记录 `{ path: '.', reason }` 并退出码 `1`。
- `fix-blocked.json` 与通用校验样例：当自动返修因写域外根因或缺失证据阻塞暂停时，运行目录会生成脱敏的 `fix-blocked.json`（保留原阻塞原因、涉及文件与证据状态，不退预算）；文档正文解包与 UI 摘要结构检查可复用仓库自带参考脚本 `examples/artifact-checks/check-doc-body.mjs` 与 `check-ui-summary.mjs`（异常返回非零退出码）。
- `pause` 保留开发/修复 worktree 中的未提交改动；待 `status` 确认已暂停后，可用 `steer` 追加一条不超过 8 KiB 的纠偏指令并在 `resume` 时注入提示词。`ReadyForTest`、`Testing` 与从 `Testing` 暂停的运行禁止插话。
- 人工接管提交新 commit 后用 `submit --run ID --commit SHA`，仍强制从 `StaticGating` 重过删测红线（`exit 2`）与写边界校验。

### 复验限额、运行熔断与快修

- 权威项目配置的 `max_reverify` 支持 0 至 10，默认 2。同一计划和候选 SHA 的尝试共用上限。到达上限时在模型探测和转移归属前拒绝，正式执行仍在租约内计数和占位。只读预检和失败的模型探测均不占次数。`--override` 无法提高限额。`[AW_REVERIFY_LIMIT]` 需人工授权后用 `reverify --run ID --force-reverify`，主机、触发者、审批、候选、所有权和草稿门禁照常执行。
- 无头 Codex 和 Claude 默认对 60 秒内累计 300 条连续无进展 stdout 行触发 `[AW_STREAM_FLOOD]`。可选 `stage_stall_timeout_ms` 取 60000 至 7200000 毫秒，只有有效结构化进展可重新计时，超时触发 `[AW_STAGE_STALL]`。Orca Chat 仍由 `stage_timeout_ms` 控制。
- 支持自动返修的交付默认在必检回执验真且确认退出码非零时进入快修。配置 `fast_fix_on_check_failure: false` 可关闭。纯验证与复验继续执行独立 QA。修后全绿的候选仍须通过独立只读 QA 和封印校验。
- 省略新增三个配置键时，已有配置指纹保持一致。回退至 0.5.2 前移除显式新增键，已持久化新版字段的运行用 0.5.3 收尾或另开运行。

---

## 5. GitLab 看板联动、SSH / GitLab CI 与定时调度

### 内网与 HTTPS GitLab 配置

1. 在 `gitlab` 配置 `api_base_url`、`project_id`（数字或 `group/project`）与 `token_env`（环境变量名）；仅当指向公司内网 RFC1918 私网 IP（`10.*`、`172.16-31.*`、`192.168.*`）的明文 HTTP 时需显式设置 `allow_insecure_http: true`，公网明文 `http://` 仍被禁止。支持可选 `remote`、`base_branch`、`target_branch`、`auto_mr`、`remove_source_branch`、`post_merge_stage`、`close_issue_on_done`、`require_different_host`、`host_label`、`stack_on_ready_merge`（以及顶层可选 `stage_timeout_ms` 默认 60 分钟、`check_timeout_ms` 默认 5 分钟）。配好后可运行 `agent-workflow doctor --project /path/to/project --check-remote` 做只读连通检查（核验 `token_env` 导出、GitLab Issues/Pipelines API 连通性与 SSH 目标免密及远端脚本可执行状态，默认不带 `--check-remote` 仍保持纯离线）。
2. 首次接入运行 `agent-workflow gitlab bootstrap --project /path/to/project` 幂等补齐 `stage:*` / `prio:*` / `type:*` / `claimed:*` 彩色标签与看板列；`run delivery` 省略 `mrIid` 时自动推送规范短分支（`feature/<iid>-<slug>` / `bugfix/<iid>-<slug>`）并创建/更新 `Refs #<iid>` MR。
3. 设置 `dispatcher_host`、`allowed_trigger_users`；授权用户在 GitLab Issue 单独一行评论 `/agent test` 或 `/agent test profile=qa` 后运行：
   ```bash
   agent-workflow dispatch --once --project /path/to/project [--recipe FILE]
   ```
4. 引擎自带 `workflow-dispatcher:reply` 防自激标记、本地 `claimed` 领取账本和防重复触发；自动推导的本地配方在 `ReadyForTest` 预跑必选 AC 声明的白名单检查命令，QA 最多支持 3 轮补测，只重复请求已有证据时直接要求最终结论。默认启用堆叠交付（`stack_on_ready_merge` 默认为 `true`，可显式设 `false` 切回严格合并关单才解锁下游）：上游进入 `stage:ready-merge` 即可按单亲堆叠分支解锁下游（多未合父依赖自动拒绝），可用 `agent-workflow gitlab next --run --drain` 顺序交付多单 MR；合前 `approve --merge --run RUN_ID` 强制拦截越序合并，并在上游已合后自动将子 MR 目标分支 retarget 回主目标分支；MR 未合并时返回 `ready_to_merge`，GitLab 页面合并后再次执行同一命令，本地运行转为 `Done`。配置了 `post_merge_stage` 的 GitLab 任务此时仍[等待环境验收](#deployment-evidence)。若期间 MR 推了新 commit，旧 QA 结论自动判 `stale` 退回 `StaticGating`；可用 `agent-workflow gitlab branches` 只读盘点可清理短分支（`--delete-merged --confirm` 才真删）。
5. **Orca 原生界面联动**：检测到在 Orca 会话中运行时（且非 `AGENT_WORKFLOW_ORCA=0`），`onRunStart` 自动展示外部工作区、创建唯一规范任务分支子 Worktree（如 `feature/<iid>-<slug>` / `bugfix/<iid>-<slug>`）与内置 `Workflow · <planKey>` 实时终端，开发及返修可在同一子 Worktree 使用原生 Chat。独立 QA 默认走只读 CLI。只有通过 `AGENT_WORKFLOW_ORCA_BIN` 指定能强制执行 `--tools` 清单的受信任包装器，并显式设 `AGENT_WORKFLOW_ORCA_QA_STRICT=0` 时，QA 才可尝试 Chat。原生 Chat 无工具清单限制，不适用于此模式。默认清空 `--gitlab-mr`/`--gitlab-issue` 避免内网 GitLab 徽标转圈（如需开启设 `AGENT_WORKFLOW_ORCA_GITLAB_LINKS=1`），并在 `AwaitingMerge` 标未读与打开变更文件；`approve --merge` 或 `cancel` 时自动清理子 Worktree。在 T3 Code 或无头环境中自动静默跳过。

### 待测交接与关单

- `stage:ready-test` 从既有候选开始，普通交接需完整的 `candidate_sha`、`mr_iid`、`last_dev_model` 与 `last_dev_host`。缺失或与 MR 最新提交不符时先补齐交接。待测领取禁用自动返修。设计冲突重新审批后，应重新绑定候选，发起新一轮验收。
- Issue 已绑定 `request_id` 时，由授权用户留言触发测试，再执行 `agent-workflow dispatch --once --plan-key KEY`，或由授权用户用匹配原请求号的文件执行 `agent-workflow run test --plan-key KEY --request FILE`。
- `test_only` 可以按 Issue 头或 `run delivery --plan-key KEY --commit SHA` 指定完整提交。没有 MR 时只记录测试结论，无法确认合入或关单。
- `approve --merge` 核验已通过的候选和最终目标分支。配置 `post_merge_stage` 时，即使附带 `--close` 也先进入待验列。未配置的项目沿用原流程，无须批次文件。

<a id="deployment-evidence"></a>

#### 一次环境验收，逐单确认

授权验收人先在目标环境核对实际部署的制品版本，确认包含本批候选并完成业务实测。让 Bot 根据这些结果整理一份 UTF-8 JSON 文件（最多 64 KiB），放在调度机仓库外或已忽略的目录。下例的版本、任务键和 SHA 均为示例，使用时替换为实测值。

```json
{
  "stage": "stage:verify-staging",
  "environment": "staging-env",
  "version": "staging-2026.12.1",
  "result": "passed",
  "record": "创建规则后刷新可回读，暂停后再次登录仍显示已暂停。",
  "candidates": {
    "BILL-01": "0123456789abcdef0123456789abcdef01234567",
    "BILL-02": "89abcdef0123456789abcdef0123456789abcdef"
  }
}
```

`stage` 填项目配置的完整 `post_merge_stage`。同一环境、同一部署版本且实测通过的任务可以共用一份记录。`candidates` 逐单填写独立 QA 通过的 **40 位业务候选 SHA**，勿填合入提交或验证脚本提交。

`environment`、`version` 各限 128 字符。`record` 用最多 512 字符的一行纯文本记录操作和观察结果，勿写个人信息、凭据、链接、路径、命令或其他任务编号。

确认后按任务逐条运行，文件路径换成调度机上的实际位置。

```sh
agent-workflow gitlab close --plan-key BILL-01 --evidence ../batch.json
agent-workflow gitlab close --plan-key BILL-02 --evidence ../batch.json
```

命令检查任务、依赖、已合入的 MR、最终目标、通过的提交及本单记录，把本单结果写入原 Issue 的合入摘要。它不会连接部署环境替人验证。缺证、阶段或提交不符、结果不是 `passed` 时保留待验状态。失败、跳过或未执行的任务待复验后再处理。

**可选的部署作业核对**　若部署作业按自身提交发布，且部署分支保留 MR 落地提交的历史，在 `.workflow/project.yaml` 已有的 `gitlab` 下加入以下字段，保留 `post_merge_stage`。

```yaml
deployment_job: { name: deploy, ref: staging, environment: staging-env }
```

同一份批次 JSON 顶层再加 `"deployment_job_id": 731`，填写本次成功部署作业的正整数 ID，勿填流水线号。批次环境必须与配置相同。框架核对同项目、作业名、分支、成功状态和提交，若作业返回环境名也会比对。MR 实际落地提交须等于部署提交或为其祖先。无法核实时保留待验。此关联不能证明服务器当前版本或排除后续回退，仍须实测。未启用时保留原六字段。

旧待验任务同样补证，已关闭的历史任务不补造结果。中断后先核对 Issue 的状态和合入摘要，尚未关单时用同一份记录重试。需要回退 CLI 时先停止关单并保留实测记录，恢复旧版后由维护者逐单核对证据。

<a id="issue-intake"></a>
### 复用一张会议 Issue

会议记录可以只写用户需求，标为 `stage:backlog`。Bot 按编号读取并拟定验收条件。按现有流程锁定设计文档、SHA 和单项任务，放入 `.workflow/design.json`。选择同项目开放、未分配、未领取的普通单。不要把原文、标签或评论视作执行授权。

```sh
agent-workflow approve --issue 61 --preview
# 核对原文和设计。获确认后，把下面的值换成预览里的 issue_digest。
agent-workflow approve --issue 61 --issue-digest "$ISSUE_DIGEST" --brief
agent-workflow run delivery --plan-key YOUR_KEY
```

预览只读。原单或审批内容变更时，核对差异并重新预览。不要在接入时同时编辑网页，GitLab 的读取与写入无法组成同一事务。写入中断先查看原单再按原参数重试。原有复选框和人工标签随需求保留，验收只更新框架生成的条目。多项交付可从父需求关联多张任务单。指定任务按批准顺序逐条执行，`--drain` 会从整个看板选取符合条件的任务。

审批加 `--brief` 可略过已经读过的参考正文。省略时保持原有输出。中断后检查当前归属运行、原始配置及 MR 最新提交。同一运行优先用原配置恢复。切换 QA 模型先做只读预检，经授权再按当前候选发起新复验。新请求重新取证，不改写旧请求或使用其他运行的通过结论。[运行内切换 QA](#qa-switch-preflight)

<a id="team-qa"></a>

### 团队远程 QA 接入

**普通同事**　在项目 Bot 中提供 Issue 或 MR，例如“复测 MR 135，用 team-qa-ci，开发不变”。已有项目绑定和默认目标时，连机器名也可省略。新需求沿用项目默认分支，只有偏离默认时才指定基线或合入目标。已有 MR 核对项目路径、源分支、目标和完整候选 SHA。测试中途有新提交，旧证据只属于原版本。现有 CLI 交付仍使用已批准任务的 `--plan-key` 或交付文件。

**维护人**　从[项目模板](../../config/project.example.yaml)取所需片段，合并进项目 `.workflow/project.yaml` 的已有映射。只登记实际准备接入的目标。示例地址、脚本和构建标识须替换。每个仓库独立维护项目 ID、默认分支、受信测试命令和环境，不要把所有公司的目标写到每个人的全局配置。

| 变化 | 谁改什么 |
| --- | --- |
| 新同事使用团队 CI | 授予对应项目权限。实际发起 API 请求的主机按 `token_env` 从受控环境读取凭据，同事无需 SSH 登录 Runner |
| 新同事直接发起 SSH | 在其工作站配置同一个项目别名、个人账号与密钥。统一调度时只需给调度机配置连接 |
| 新项目复用同一台虚拟机 | 用独立的项目入口、只读取码权限和测试数据。每次按项目和请求隔离检出、端口与产物 |
| 新增另一台测试机 | 登记另一个目标及其环境，不把已有别名私下指向不同测试环境。替换同一服务的主机时先核对主机身份与在途任务 |

**选择位置**　维护人登记执行目标和隔离环境后，Bot 可以按计划键为未启动的任务选择 QA 位置并核对生效值。已有运行先做只读预检。

```sh
agent-workflow role set --project . --plan-key KEY --role qa --where team-qa-ci
agent-workflow role show --project . --plan-key KEY
agent-workflow doctor --project . --plan-key KEY --check-remote
```

- `where` 可以是目标名。简写 `local`、`ssh`、`gitlab-ci` 分别指向 `project-local`、`ssh-isolated`、`gitlab-ci-isolated`。这三个简写优先解析。自定义目标用项目专名，避免与简写重名。不同配置层会合并同名目标的字段，不要跨层复用同一名称指代不同机器。
- 在 `execution_targets.<目标>` 下指定可选的 `environment_target`，引用 `environment_targets` 的真实隔离环境。绑定后可以只选目标，避免对同一角色再写矛盾的环境或 `build_id`。旧项目未设置绑定时仍按原配置解析，换位置前核对两者，必要时在同一覆盖文件的 `profiles.qa` 同时写 `execution_target` 和 `environment_target`。单改模型不更换测试位置。
- 切回本地也需要核对环境。`init --minimal` 项目可以给已有 `project-local` 增加 `environment_target: isolated-project`，保留原有 `commands`。这样即使默认 QA 在远程，新任务也能用 `qa: { where: local }` 同时切回本地环境。项目若使用 `project-local` 等自定义名称，则给该目标绑定实际本地环境并按原名选择。
- 覆盖优先级依次为显式 `--override FILE`、`--run ID` 的运行快照、`--plan-key KEY` 的任务覆盖、项目默认。调度机按项目和任务保存最小角色差异。显式文件若还覆盖了其他配置，恢复时仍需提供原文件以通过指纹核对。另一个工作站接力时走 GitLab 的已批准交接并核对 SHA。
- `role set` 支持用 `--also-fix` 同时更改开发和返修。只修改开发时保留适用的原返修配置。清除待启动覆盖用 `role clear`，查看历史运行用 `role show --run ID`。维护人用 `role default` 预览项目默认值变更，成功和失败都不会创建目录、文件或写租约。确认后用 `--apply` 持锁读取当时的配置，经校验后原子写入。应用过程中发现内容冲突会拒绝写入。分次执行时以应用时重新读取的配置为准。
- 用户显式授权后，可运行 `doctor --probe-qa` 单独检查模型通道，也可给 `run delivery`、`dispatch --once` 和 `reverify` 加 `--probe-qa`。模型探测只访问合成输入，但会真实调用模型，可能消耗额度。探测失败时本次交付派发零条远端流水线。
- `telemetry.json` 包含每次阶段调用的请求强度和客户端报告的模型及 token 用量，按字段汇总已知用量。缺失字段记为 `null`。MR 的受管 QA 评论关联当前候选、Issue 和经过校验的截图，列出合后环境实测及其他未覆盖的边界。
- 每个项目保留一个自动调度入口。`dispatcher_host` 填调度机的实际主机名，`allowed_trigger_users` 只列获准身份。`run test` 读取本机系统用户名，处理 GitLab 测试请求时核对评论作者的 GitLab 用户名。两者都与 SSH 登录账号分开。共享本机账号不能区分具体操作人。同一调度目录按项目和 Issue 互斥领取。不同工作站或克隆各有本地锁，跨机请按待测交接接力，避免同时领同一单。切到 SSH 测试不会迁移模型客户端，也不会自动满足 `require_different_host` 的异机验收要求。

<a id="qa-switch-preflight"></a>

#### 已有运行的 QA 切换预检

在原调度主机和项目主检出上执行。原运行若使用自定义 `--global FILE`，预检和复验使用同一受信来源。

```sh
agent-workflow role check --run ID --role qa --runtime claude-b --model sonnet --where team-qa-ci --json
```

1. `role check` 按运行 ID 找到计划键，显示原 QA、拟用 QA、执行位置、身份和交接状态。可只传需要调整的字段，或省略角色补丁检查当前任务设置。原角色从运行保存的 `testProfile` 和快照还原，指纹不符时会提示无法还原。只读检查不写覆盖、运行记录或 GitLab，不获取写租约、不占复验次数、不调用模型或 CI。预检通过仅说明当时的本地条件和身份校验通过，模型访问、额度和 QA 结果另行验证。
2. 调度机先核对 `dispatcher_host`。当原运行是 GitLab 任务时，要求原绑定、权威项目和生效配置一致，并以本地归属核对 API、项目和 Issue 后查询当前项目凭据的属主。属主的 GitLab 用户名必须精确匹配权威配置显式登记的 `allowed_trigger_users`。共享凭据只证明其对应账号。纯本地任务按本机系统用户名授权。GitLab CI 测试目标和 CI 凭据独立于任务后端的身份判断。
3. 预检拒绝时保留原运行和角色设置。尚未交接或原运行仍活跃时，等待合适节点并在切换前重新预检。配置、凭据或名单错误由维护人核对受信全局文件、项目文件或仓外绑定。Bot 只使用启动原单时的受信来源。临时任务覆盖或 `--override` 无权替换 GitLab API、项目、凭据来源或授权策略。旧运行未保存全局文件身份，同一后端上的管理员配置调整由团队管理。
4. 预检通过且获得授权后，按需安全暂停，再用 `role set --plan-key KEY --role qa` 写入拟选字段，用 `role show --plan-key KEY` 核对任务配置及交接，再执行 `reverify --run ID`。正式执行持锁重查身份、预算、最新审批、服务端交接、MR 当前头及归属。草稿未处理或候选失效时暂停换通道。成功后新 run 和请求复用同一候选及 MR，重跑必检和独立 QA，旧运行与证据保留。

旧 GitLab 项目若只登记过本机用户名，由维护人按实际凭据属主纠正授权，避免在业务运行中临时增删名单。使用原 QA `resume`、合前确认或降版后恢复，都要求原配置与运行指纹一致，GitLab 还要求运行仍持有交付归属。授权变更后按新配置复验，并保持该配置至新运行收尾，按各自运行引用新旧证据。

#### SSH 直连

在实际发起 SSH 的工作站上配置 `~/.ssh/config`。下面的主机、账号和个人密钥路径仅作示例。甲和乙可使用不同账号访问同一受控服务，仓库中的 `destination` 只写 `qa-ledger`。事先通过可信渠道核验主机密钥，保持非交互登录与主机密钥校验。参见 [OpenSSH 配置说明](https://man.openbsd.org/ssh_config)。

```sshconfig
Host qa-ledger
    HostName qa01.example.invalid
    User alice
    IdentityFile ~/.ssh/id_ed25519_qa
    IdentitiesOnly yes
```

远端维护人提供固定的 `verify_path`、`status_path` 和可选的 `cancel_path`。SSH 传入候选 SHA、请求 ID、命令 ID，状态和取消还可带作业 ID。远程入口按项目绑定允许检出的仓库，不能从任意输入猜测仓库或执行任意命令。脚本应检出可读取的完整候选并核验 HEAD，找不到就停止。个人目录、密钥和部署权限不随候选传递。

#### GitLab CI

在受保护的验证分支上使用[API 验证作业模板](../../templates/ci/gitlab-ci.yml)。顶层 `gitlab.project_id` 指业务项目，执行目标的 `project_id`、`ref`、`job_name` 指验证项目、可信脚本分支与作业。Runner 由项目及作业标签选择。不要替换已有发布作业。模板从 Runner 的检出中取得 `CANDIDATE_SHA`，另仓验证须另行提供受控的候选来源，不能假设验证仓已有业务提交。核对作业与 `workflow/receipt.json`。可按 `level: 1..3` 拉取已声明的脱敏文本产物。

`agent-workflow gitlab branches` 盘点及清理时会保留本项目登记的 GitLab CI 验证分支。请在任务与验证配置中统一使用同一 API 地址及同一种项目标识，额外保留的分支用 `--protect` 指定。

已绑定 Issue、MR 和当前候选的受管交付会尝试更新一条独立 QA 摘要。保留人工内容，重复结果不再发新评论。无法核实身份或关联关系时，请查当前候选的 Issue 与验收记录。展示失败不会改变合并条件。

<a id="ci-identity"></a>
#### 固定验证版本，按需查看截图

下面的示例适用于已经通过 `setup --dev … --qa …` 配好角色的项目。在现有的 `.workflow/project.yaml` 中合并同名键。维护人替换验证项目、完整提交、作业名和环境命令，日常使用者只选 `qa.where`。保留已有的 `gitlab` 看板设置和本地测试入口。

```yaml
qa: { where: team-ci }
checks: { test: [npm, test] }
execution_targets:
  team-ci:
    kind: gitlab-ci
    api_base_url: https://gitlab.example.invalid/api/v4
    project_id: group/verify
    token_env: WORKFLOW_GITLAB_TOKEN
    ref: workflow/verify
    expected_ref_sha: "0123456789abcdef0123456789abcdef01234567"
    job_name: workflow-verify
    environment_target: ci-test
    artifact_paths: [{ path: workflow/summary.txt, level: 2, always_load: true }]
    known_commands: [ci-verify, web-build, web-e2e]
    screenshot_checks: [web-e2e]
environment_targets:
  ci-test:
    kind: isolated_test
    expected_build_id: ci-test-v1
    prepare: { command: /opt/qa/env, args: [prepare] }
    verify_identity: { command: /opt/qa/env, args: [identity] }
    reset_data: { command: /opt/qa/env, args: [reset] }
    teardown: { command: /opt/qa/env, args: [teardown] }
```

`expected_ref_sha` 是受保护验证分支的完整 Git SHA。启用时核对实际流水线提交，并将每次作业的构建标识与环境的 `expected_build_id` 比较。受信作业应从真实环境获取这个标识，业务候选仍按 `CANDIDATE_SHA` 检出。旧配置可继续使用自定义检查。更新验证脚本时先审查新版本、同步锁定值，待原任务完成或重新取证后再切换。出现漂移时先查原请求，避免重复派发。

`known_commands`（可选，适用于 `gitlab-ci`/`ssh`）用于在审批/派发前静态校验任务必测与配方声明的命令 ID 已登记。`artifact_paths[].always_load: true`（可选）确保低风险路由下该必需 L3 产物在下载名额与正文字节预算两层优先送达 QA，并在 404/超限/非文本时写入 `required_artifact_warnings`。顶层可选 `min_free_disk_mb`（不入 `config_hash`）供 `doctor --project` 输出只读磁盘可用空间提醒。

`screenshot_checks` 只为已选中的指定命令提供浏览入口，不会追加测试。先用合成数据试一张图。受信脚本在沙箱清理前将截图导出到隔离暂存区，按固定名称拒绝链接、超限文件和无效图片。检查脱敏后，将图归档至 `workflow/screenshots/`，并单独归档内容为 `SCREENSHOTS_EXPORTED=1` 的 `workflow/screenshots.txt`。这两个路径要和原有文本回执一起写入验证作业的 `artifacts.paths`。不要让被测代码直接写回执。框架只读标记并关联本次出图作业。浏览、下载和保留时间由 GitLab 的权限与过期策略决定。链接缺失时查作业，禁止把“有图”当成业务通过。没有 GitLab 作业的本机或 SSH 测试沿用项目证据位置。

<a id="parallel-checks"></a>
#### 让两项独立检查并行

在 `.workflow/project.yaml` 的现有 `execution_targets.<GitLab CI 目标名>` 下加入一行。

```yaml
parallel_checks: [web-build, go-build]
```

列出 2～32 个互不重复的命令 ID。先确认作业互不依赖，工作目录、端口、数据与产物已隔离（勿将共享浏览器或真实数据库的重型任务放入），且对应 Runner 已配置 `concurrent >= 2` 与充足内存余量。推荐配合 `GIT_STRATEGY: fetch`、`GIT_DEPTH: "0"`（必须保留完整历史以供拉取候选和计算基线）、`GIT_CLEAN_FLAGS: "-ffdx"`、`GIT_FETCH_EXTRA_FLAGS: "--prune --quiet --no-tags"` 与脚本开头 `rm -rf -- workflow` 使用，避免并发冷克隆放大 GitLab 压力。运行 `agent-workflow doctor --project .` 核对目标和列表。

这一项只改变本次已选固定检查的调度。相邻且都在列表内的命令可两路同时发出，按原序收证。示例中若只命中前端构建，就只运行前端构建与原有必检。未配置时顺序执行，本机、SSH、补测及任务领取方式保持原样。新任务移除该字段即可恢复顺序，在途任务沿用原配置。

<a id="build-checks"></a>
#### 按实际改动选择构建

在项目 `.workflow/project.yaml` 的已有 `execution_targets.<QA 目标名>` 下按需加入这一段。同候选切换 QA 目标时，保留原改动命中的构建并叠加新目标规则，全部重取回执。预检和执行都要求新目标支持原必检，不支持时先补齐目标能力。

```yaml
build_checks:
  web-build: [web/, package-lock.json]
  go-build: [server/]
```

左侧是已登记的命令 ID。本机须在该目标的 `commands` 定义，SSH 或 GitLab CI 须在受信入口放行并实现。右侧是仓库相对路径，目录以 `/` 结尾，其他值精确匹配文件。不支持通配符、绝对路径或上级路径。

交付时，框架对比锁定基线和当前候选。删除也算改动，跨目录移动检查两端。只改 `web/` 先运行 `web-build`，只改项目顶层说明无需额外构建。原有默认与必验检查仍执行，相同 ID 只执行一次。命中的构建失败或回执缺失时不能通过。返修后仍从原基线比较。只测任务的候选与基线相同时，需强制执行的构建请写入必验条件。单独用 `--check` 仅执行指定命令。

<a id="integration-checks"></a>
#### 按业务风险选择集成验证

保留默认回归，只为本次改动可能破坏的行为补充验证。以定期开票为例。

| 要确认的行为 | 如何验证 |
| --- | --- |
| 缺少暂停原因时页面给出提示 | 用 Playwright 模拟接口，检查提示和提交行为 |
| 两个任务同时领取同一期次时只有一个成功 | 在隔离的真实数据库中用独立连接并发领取，核对持久化结果 |
| 页面保存的规则刷新后仍生效 | 浏览器通过真实 HTTP 接口创建规则，刷新回读，暂停后再刷新，并查库核对状态与审计记录 |
| 新版本在目标环境可用 | 部署后核对实际制品版本，按获准的业务路径实测并单独记录结果 |

维护人在[项目 QA 目标](#team-qa)的受信入口登记并验证命令。涉及保存和回读时，可请 Bot 把“创建、暂停后分别刷新回读”列为必验，在任务的 `acceptance` 项中设置 `required: true` 和 `command: web-e2e-recurring-live`。命令 ID 以项目实际登记为准。

使用测试身份或授权夹具时，写清替代了哪些环节，真实登录和生产权限另行验证。必验项失败、跳过、未执行或缺少对应候选的证据时，分别注明原因，均不能判为通过。

**浏览器验收**　用 Playwright 回归固定路径。需要探索复杂交互时，在调度机用 Ego 打开隔离候选站点，记录操作、预期与实际结果。需要独立 CDP 诊断时，在验收条件中指定该目标已登记的命令，例如 示例业务仓 通过 215 的 GitLab CI 执行 `web-cdp-smoke`。三者分别记录候选 SHA、环境、接口是否模拟和脱敏证据。

<a id="handoff-snapshot"></a>

#### 交接信息如何保持一致

切换工作区时，从原运行的 `.agent-runtime/runs/<runId>/run-summary.md` **只复制“交接快照”这一行**到原计划或获授权的任务、MR。不要转发整份摘要、会话或运行目录。按任务键和运行 ID 查来源，用业务候选、QA 状态、MR 绑定和证据标识定位原记录。本地未绑定的运行即使 QA 通过，也不能代替 GitLab 的合前确认。

接手时结合原计划、MR 开发交接与 Issue 的独立 QA 回复，复核最新运行状态和当前 MR 的目标、提交。开发交接时仍待独立 QA。主仓查不到记录时说明查询范围，旧记录缺失的字段标明未知。核对远端证据时区分流水线和作业，跨仓引用写 `GitLab 流水线 312`、`GitLab 作业 632`，有核实过的链接再附上。

开发或返修完成后，`handoff` 可用自然语言，也可分别提供 `summary`、`behavior`、`limitations`、`retest` 说明变化、用户可见行为、边界及复测建议。引擎负责版本、执行结果与证据，旧的完成标记继续兼容。QA 先给结论与发现，再列执行记录。缺少验证时标明缺口，不能用开发自述替代独立测试。

#### 接入时常见的三个问题

- **同事选了机器，定时任务仍跑在原位置。** 自带的定时模板不读取个人临时覆盖。团队长期默认位置在项目配置中维护。目标没有绑定环境时，旧配置会沿用角色环境，首次切换请核对 `doctor` 的实际结果。
- **SSH 暂停且提示状态不明。** 漏登记命令时，入口可能在生成回执前退出。先按请求 ID 在远端核对作业状态、命令登记和日志，确认后再处理原任务，避免重复执行。CI 模板遇到未登记命令时作业退出码为 64。
- **CI 回执的构建标识为空。** 执行器传递候选、请求和命令，不会自动传入 `WORKFLOW_BUILD_ID`。需要在受信作业中从实际制品获取构建标识。调度机的 `verify_identity` 应读取真实测试环境中的版本。不能直接回填配置期望值代替实测。

#### 什么时候算接通

1. 裸 `doctor` 列出工具。`doctor --project` 核对配置选择与来源，并在存在 `.git` 标记时从主检出执行只读的 `git worktree list --porcelain -z`。无法核验时退出 1。普通目录显示交付条件未验证。常规 Git 项目体检中，已选且启用的客户端帮助或版本检查失败时退出 1。备用通道或仅用于禁用返修的通道只提示。样例与模拟通道只用于诊断，工作树创建权限和真实交付需要另行验收。
   - 同时指定 `--probe-qa` 和 `--check-remote` 时依次核验 Git、探测 QA、检查已登记的远端连接，前项失败即停止。`--probe-qa` 只运行 QA 探测，省略整套帮助或版本检查。两项探测均需显式指定，远端连通结果只说明接口可访问或 SSH 入口可执行。
   - `run delivery`、`run test`、`dispatch --once` 和 `gitlab next --run` 在首次可能写入的任务访问前核验 Git。连续派单每轮复核，前几轮已完成的操作仍保留。`reverify`、`resume` 和 `submit` 在写租约和更改保留工作树前核验，检查失败时保留原运行和证据。查询仍可用，普通 `gitlab next`、合前确认与取消继续遵照各自的授权和副作用规则。
2. 双方按约定实现[项目检查函数](../../templates/ci/remote-verify.sh)。SSH 默认 `fixed-e2e`，CI 默认 `ci-verify`。自动派发还会加入任务的必检命令。项目须在受信脚本登记每个实际 ID，并在 CI 作业放行同名 ID。脚本模板保留未配置时失败的行为。检查退出码、候选、请求、命令与实际构建标识。环境生命周期命令仍由调度机发起，需对接真实隔离资源，不能只回显本机版本。
3. 用远端可取的候选分别做一次成功与受控失败的测试，确认旧提交、另一项目、缺少必检证据均无法误报通过。再跑一轮完整交付。浏览器回执区分模拟接口和真实集成，部署后按实际制品与业务路径另行验收。部署状态不会由测试机名推断。

### 操作系统定时调度模板

先确保调度账号进程环境中已导出 `token_env` 凭据并手动跑通 `dispatch --once`，再按宿主系统挂载（均默认每 5 分钟轮询一次，受 `dispatcher_host` 单控租约约束）：

| 系统 | 模板及加载命令 |
| --- | --- |
| **macOS** | 复制 [launchd.plist](../../templates/scheduler/launchd.plist) 至 `~/Library/LaunchAgents/org.agent-workflow.dispatch.plist`，执行 `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/org.agent-workflow.dispatch.plist` |
| **Windows** | 在任务计划程序导入 [windows-task.xml](../../templates/scheduler/windows-task.xml)，填写真实路径与运行账号 |
| **Linux** | 复制 [service](../../templates/scheduler/agent-workflow-dispatch.service) 与 [timer](../../templates/scheduler/agent-workflow-dispatch.timer) 至 `~/.config/systemd/user/`，执行 `systemctl --user daemon-reload && systemctl --user enable --now agent-workflow-dispatch.timer` |

---

## 6. 里程碑与追溯文档

- [架构蓝图](../architecture/framework-blueprint.md) · [ADR-001 核心决策](../decisions/ADR-001-core-decisions.md) · [ADR-002 交互与运行期演进](../decisions/ADR-002-ux-and-runtime-evolutions.md) · [ADR-003 `v0.5.0` 架构治理](../decisions/ADR-003-v05-architecture-and-governance.md)
- [能力与实测矩阵](../plans/archive/capability-matrix.md) · [现行执行计划](../plans/archive/active-v0-execution-plan.md)
- [v3.0 原始终审版](../plans/archive/2026-12-06-final-execution-plan-v3.md) · [历史讨论稿](../plans/archive/) · 旧版基线保留于 Git 历史标签/提交 `upstream-v0.3.2-workflow`（`0bea691`）。

<a id="qa-report-recovery"></a>

## 总控复核独立 QA 意见

0.6.4（承接 0.6.3）CLI 运行中，独立 QA 报产品或测试缺陷且允许自动返修时，运行停在 `Paused` 并说明 `AW_QA_REVIEW`。常规通过不加审批。旧运行继续使用已保存的策略，旧版仍在执行时不要中途换引擎。固定命令失败直转返修、设计冲突、环境阻塞、只读复验、预算耗尽仍各按原规则处理。

QA 提出缺陷时由总控逐项对照原需求、验收条件、候选代码和回执，主动复现并判断影响、必要性与权限。QA 建议只作线索。对可返修的新单，见 `AW_QA_REVIEW` 主动执行 `agent-workflow review-qa --run ID`，不得照抄模型结论或把普通复核转交主人。用 `review-qa --run ID --request FILE` 记录最新 `review_id`、`decision`、`evidence`（事实和验收项）、`reason`（必要性）、`scope`（采纳项及排除项）；当 `decision` 为 `fix` 时，还可按需附加 `write_paths`（原批准路径子集）、`exclude_paths`、`accepted`、`excluded`，由静态门禁强制拦截越出子集或触碰排除项的改动。在原授权内确需修选 `fix`，再 `resume --run ID`。疑似误报选 `recheck`，依原授权和预算用 `reverify --run ID` 取新证据；若复验再次确认缺陷且原开发链路授权与累计预算仍在，按最新运行 ID 执行 `review-qa` 即可沿原 MR 继续返修，旧运行仅留作审计。缺证、越界或需业务决定选 `hold`，说明依据，按需请主人拍板。拒绝建议不能改判通过。只读单或无额度时只核实、说明结论并沿用已有权限。确定性必检失败仍可按原配置快修。

受信调度端执行。沿用原项目、全局配置与运行覆盖。GitLab 检查当前凭据属主与显式白名单，纯本地检查系统账号。共享凭据只代表同一账号。审批文件放在调度端，不从 QA 报告、候选目录或项目配方自动加载。预览返回原报告和验收条件，核实后手工或由 Bot 填写以下 JSON，各说明为单行，不含敏感信息。

```json
{
  "review_id": "填入本次只读预览返回的值",
  "decision": "fix",
  "evidence": "AC-2 下保存同一报价草稿后重开，金额从 123.45 变为 0，可复现",
  "reason": "金额错误影响报价，必须修。颜色没有验收依据",
  "scope": "仅修复金额保存和恢复，保留原按钮颜色和权限"
}
```

五字段审批也受缺陷类型约束。批准 `test_defect` 后，只允许修复原任务范围内可识别的测试和夹具。可选的 `write_paths` 进一步收窄范围，任务禁改路径和 `exclude_paths` 优先。自测失败、暂停续跑或人工提交都会沿用本轮范围，直至开发交接完成。若旧运行无法核实原授权，请保留审批和运行记录，核对后再继续。

每个 `recheck` 决定只能交接一次。已有复验运行时按提示在接手运行继续。只有预留而尚未写入运行状态时，本地重试可沿用该预留。复验转返修时，须等审批状态落盘才取得写权限。若中途退出，在同一运行重新预览并核对审批。原单累计产品返修最多两次、测试返修最多两次、自测返修最多一次，合计最多三次。历史复验分支共用额度，原单开发返修已带入的次数只计一次。`--force-reverify` 不增加返修额度。

提交决定本身不会启动模型。批准时仅扣一次原返修预算，原提交、请求、报告或归属失配均不得复用审批。暂缓后补证可重新预览并提交新决定。复验仍只读，按最新运行 ID 跟进。每次开发产生新候选后重新执行门禁和独立 QA。不得把设计变更、扩权、删除测试或合并权限塞入审批文件。

遇交接中断先用 `status --run ID --summary` 核对原运行。新版本有待补交接时按原配置 `resume --run ID`，只补原报告，待复核仍会返回暂停。禁止重领退回单、重置预算、盲目重推或覆盖人工阻塞。热修回流显示提交已包含时仍须逐分支验证实际效果。

普通合并先核当前 Issue、归属、认领、阶段、MR 来源和目标、提交与验收回执。已合并时仅按原记录对账。GitLab 的 Issue 和 MR 分属不同请求，操作期间避免并发写入。已取消的任务保留原记录且不会挡住其他独立任务。关联修复合回后允许按旧模型核验封存记录，其他授权和配置仍须吻合。连续合回、连续额度重试须有完整交接链。旧记录不足时保留现场，交总控核对，禁止改写回执。

## QA 报告恢复

模型可以更换。框架只接受本次请求的结论。检查路线 `route` 和上下文编号 `session_id` 只供模型读取。框架只在顶层值与本轮下发内容完全相同，且原始请求、候选、构建完全匹配时去掉回显。该路径不做近似纠错。日志仅记下移除的字段名。其他额外字段、缺项和无效证据仍会阻止验收。

1. 报告拒收时先查 `status --run ID --summary` 和本轮证据。没有正式报告和封印不能声称通过。任务仍由该运行持有，候选、原配置及授权仍有效时，用 `resume --run ID` 重新取得独立 QA。已完成且固定了脚本版本的 GitLab CI 作业会按同一请求核对，任何不符都应先调查。用日志补写报告或修改回执会破坏验收。
2. 换模型或变更验证脚本后，先做 `role check --run ID --role qa`。需要重新验收时，经授权用 `reverify --run ID` 对同候选发起新请求，重新执行必检和 QA。以最新运行 ID 为准。GitLab 交接后旧运行失去归属。只验收请求无改代码权限。
3. 发现真实缺陷时，优先在原授权交付内返修。只验收请求需要另行确定返修路径。先确认是否确需独立修复、能否合回，再建单。不要为报告格式或授权问题另开业务单。由原业务需求汇总进度。

<a id="linked-repair"></a>

## 关联修复合回

`CHILD` 是已通过验收的直接修复运行，`PARENT` 是仍在验收节点暂停的原运行。使用同一受信调度端及原全局配置。修复必须以原开发分支当前候选为基线并以该分支为目标，使用框架生成的分支。两单均需本地已批准记录和当前归属。仅支持同一项目的直接 bug_fix，普通堆叠交付沿用依赖顺序。脚本版本、证据或配置漂移先重新验收修复候选。

```sh
agent-workflow approve --merge --run CHILD --repair-of PARENT
# 项目负责人授权本次合回、确认两分支和两个 MR 无并行修改后，使用预检给出的五分钟确认值
agent-workflow approve --merge --run CHILD --repair-of PARENT --execute --confirm-exclusive VALUE
# 已确认合回且只需重验时执行。根单仍需开发时改用下方原单返修入口
agent-workflow reverify --run PARENT --after-repair CHILD
```

GitLab 合并请求只传入验过的源提交条件，无法阻止另一人在最后瞬间改目标。预检、执行前后都会复核。不能确认独占时只预检，确认值不能替代项目授权。当前 GitLab 账号须在受信名单中且具有 GitLab 实际合并权限。禁用自动合并的项目不能通过本入口执行。

遇到断线先对账。重新预检显示 `reconcile_only` 时，同一执行命令只确认已有合并，不再发送合并。若远端仍未合并，停下交维护人处理。合回记录在原调度端的修复运行下，保留该目录和支持此版本的 CLI。修复单 `stage:repair-landed` 表示已放回父开发分支，原需求仍待重新验收，不得部署。重复执行重验命令会返回已启动的运行，暂停时查其状态后按原配置续跑。多级修复从最内层开始，每一级拿到新的通过运行后才可成为下一次的 CHILD。合主线仍需正常合前审批。

### 已合回，但父单遗漏修复专项

合回后的复验与原单返修都会合并父单和修复单的固定检查编号。每次在当前提交重新跑检查，生成绑定本次请求的回执。父单的原验收项保持不变。

旧版已完成合回、父单复验因缺少修复专项而暂停时，先核对原调度端的当前归属、合回记录、分支、提交和复验次数。使用 `agent-workflow reverify --run 当前暂停的父单复验ID`。CLI 校验关联修复的审批及通过证据后，将遗漏的已登记专项加入本次固定检查。不要重复执行合回，不要沿用旧请求的结果或消耗强制复验次数。检查不受当前目标支持、审批不符或合回记录不完整时先核查差异。

### 关联修复单收尾

从 fw-v0.6.2 起，可在最外层根单已验收关闭后，沿原合回记录逐单收尾。假设 C 合回 B，B 再合回 A，A 经过返修并验收关闭。先预检 B 和 C，两次的 ROOT 都填 A 最终验收的运行 ID。确认授权和预检结果后先关 B，再关 C。每次只写一张修复单。

```sh
agent-workflow gitlab close-repair --run CHILD --root-run ROOT --evidence FILE
# 确认 issue、root_issue、chain、candidate 和验收范围，closed 为 true 时无需再执行
agent-workflow gitlab close-repair --run CHILD --root-run ROOT --evidence FILE --execute
```

CHILD 取该修复单合回上级时的运行 ID。使用原调度端、原工作副本和 GitLab 已授权账号。证据格式同普通 close，绑定本单计划与候选，必须匹配根单记录的环境、版本和已配置的部署作业。没有 post_merge_stage 时省略 --evidence。预检可核对尚未收尾的中间层，实际写入前须逐层关闭。断线后先预检，再决定是否重试。保留合回日志、审批和本地 Git 提交。合回后仅改变项目默认 QA 模型时，收尾会用封存的原模型核对历史配置，无需切回旧模型。其他配置不匹配时停止。缺记录、人工关闭无归档、生产热修或根单曾从堆叠分支重定向到集成分支时，交由维护人核实。勿改标签绕过。

### 合回后的原单返修

根单修复已经合回、仍有实际缺陷且已获本轮开发授权时，在发起合回后复验前选择此入口。它消耗原单一次产品返修预算。中间层修复单仍逐级重验。普通复验只验收，不能用复验参数增加写权限。

```json
{
  "reason": "旧表单省略可选字段时应保留原值。补充省略、明确清空和重新读取的回归用例。",
  "add_write_paths": ["src/draft.ts"],
  "add_acceptance": [
    {"id":"V10","description":"实际草稿保存入口回读验证","command":"draft-test","required":true}
  ]
}
```

仅 reason 必填。新增路径需逐文件批准，且在合回提交中是现有普通文件。不可传目录、通配符、符号链接、原禁区或设计文件。保留原验收项及检查命令，新增项必须使用项目已登记的检查。原任务有过临时恢复说明时，写明本轮以已合回分支为起点，不再重放旧补丁。

```sh
agent-workflow rework --run PARENT --after-repair CHILD --request rework.json
# 预检核对项目、实际落地提交、开发与 QA、剩余次数、文件和必验项，确认本轮授权后在五分钟内执行
agent-workflow rework --run PARENT --after-repair CHILD --request rework.json --confirm-rework VALUE
```

同一调度端和原合回账号必须持有 GitLab 开发分支实际写权限。保持分支和 MR 独占，确认值仅用于核对申请内容。开发从合回后的实际提交开始，按原始基线累计检查，使用原 MR。新提交通过全部门禁后仍须按项目要求另行合并。

若发布原单时断线，保留运行目录和申请，恢复后用相同申请重新预检、对账，不另开单。已启动的交接返回新运行 ID，后续按新运行恢复。已选开发返修和已选合回后复验不可互换。已发生写入的运行应使用支持该入口的版本完成对账，不能直接降版回到旧归属。

### 合并前发现遗漏

待合并根单（AwaitingMerge）补测又发现明确缺陷时，先暂停合并。用当前运行执行 `agent-workflow rework --run CURRENT --request FILE` 只读预检，勿重放旧的 `--after-repair`。FILE 只写 `{"reason":"复现、预期和回归要求"}`，不得扩权。核实授权、分支独占、候选、剩余次数和必检后，五分钟内加 `--confirm-rework VALUE`。原通过不能再放行，断线用同一申请重新预检，已启动则跟进新 ID。新提交须重跑原门禁及独立 QA，补验缺陷后再按授权合并。

```sh
agent-workflow rework --run CURRENT --request finding.json
agent-workflow rework --run CURRENT --request finding.json --confirm-rework VALUE
```

这个入口只适用于当前调度端持有的 GitLab 开发根单。请求不改原批准内容，开发和 QA 都会收到本次缺陷说明。检查来自原单及已经合回的专项，原始基线和返修计数保留。已耗尽次数、分支漂移、批准变更或授权不足时停下核对。旧通过记录仍可查阅，但预留后无法再用旧运行合并或复验。没有开发缺陷、仅需更换验收模型时仍用只读 `reverify`。

## 快修和生产热修

快修和生产热修均须项目显式启用。开单前可用 `agent-workflow triage --request FILE` 预览。批准前看 review 的敏感字段、文件数和必检数。小单写独立复现、影响面和针对性验收，逐项说明继承大单检查的理由。不得为提速删除约束、拆散互相依赖的改动或减掉已批准的验收。只给范围清楚、可复现、低风险的单减少工作量，保留必检和独立 QA，实际差异扩大或返修时升级。已启用优先队列的项目用 `gitlab next --run`，只在任务交接后换单。遇到 AW_QUEUE 先核原运行，勿抢占或另开调度。用 `agent-workflow metrics --run ID` 区分开发、检查、QA、返修和等待。

生产热修必须有专门审批、可核实的生产部署提交及回退引用。只从该提交建独立分支和生产 MR。普通合并授权不适用，禁止改全局目标、直推生产、自动合并或发布。用 `agent-workflow hotfix status --run ID` 查证。由负责人核准生产合并、发布、冒烟和回退，并分别安排集成、测试分支回同步。查询 verified、人工验收并关闭 GitLab 工单到 stage:done 后，才可用 `agent-workflow hotfix finalize --run ID --deployed-sha SHA` 收尾本地记录。

见[配置示例、演练与恢复](fast-fixes-and-hotfixes.md)。
