# 进阶与底层参考手册

本文档承接完整六维配置、单次契约执行、单机双工作流、GitLab 异步评论派单、SSH / GitLab CI 远端脚本以及操作系统定时调度等进阶说明；新用户快速起手请先阅读 [README](../README.md)。

---

## 1. 手工逐项接入 Layer A（不使用 CLI 时）

如仅希望在 IDE 中手动使用纯文本方法，不安装全局引擎：

1. 将根目录 [AGENTS.md](../AGENTS.md) 的通用约定并入项目规则，在 `CLAUDE.md` 中写入 `@AGENTS.md` 导入，保留项目自己的权限、架构、运行与发布要求。
2. 按相同相对路径复制 8 套 [.agents Skill](../.agents/skills/)、9 份[短参考](../.agents/references/)、[.claude 薄入口](../.claude/skills/)及[实施计划模板](../templates/implementation-plan.md)。
3. 在新会话显式调用 `$project-orchestrator` / `$project-design` 等入口；独立 QA 须在新会话中获得已批准规格、完整候选 SHA 与脱敏证据。
4. 参考 [GitLab 模板](../templates/gitlab/)与[远端验证脚本模板](../templates/ci/remote-verify.sh)规范交接与固定检查。受保护命令受[策略数据](../config/protected-commands.json)约束。

---

## 2. 配置层级、完整六维结构与自定义运行时

配置按 **`全局 (~/.config/agent-workflow/config.yaml) → 项目 (.workflow/agents.yaml → .workflow/project.yaml) → 任务覆盖 (--override FILE)`** 合并：映射按键合并、数组整体替换；使用简写键（`dev`/`qa`/`fix`/`checks`）时先在内存展开再做完整六维 Schema 与引用校验，并计算不可变 `config_hash`。

- **参考样例**：[模型与宿主样例](../config/agents.example.yaml)、[执行与环境样例](../config/project.example.yaml)。
- **六大维度**：`model`、`runtime`（`mock` / `codex` / `agy` / `zcode` / `claude` / `generic-cli`）、`agent_host`（`local` / `remote-approved`）、`tool_profile`（如 `qa-readonly` 禁写）、`execution_target`（`local` / `ssh` / `gitlab-ci` / `mock`）、`environment_target`（`isolated_test` 等，`verify_identity` 必须输出 `{candidate_sha, build_id}`）。
- **ZCode 与 Generic CLI**：可用 `binary_path` 或 `node_script_path`，参数槽支持 `{{model}}`、`{{prompt}}`、`{{output_path}}`、`{{cwd}}`、`{{allowed_tools}}`。独立 QA 的 `tool_profile` 强制只读，且编排层与适配器双层禁止开启 `persist_session`。

---

## 3. 单次推理、独立测试与真实模型冒烟

```bash
agent-workflow validate CONTRACT FILE
agent-workflow run --task FILE --project DIR [--profile NAME] [--fixture FILE | --check ID]
```

- `run --task` 将请求、运行时、模型、宿主与提交校验结果落盘到 `.agent-runtime/runs/<runId>/file-out.json`（候选 SHA 须等于当前 HEAD；`--fixture` 仅限 `mock`）。单次推理不授予独立验收通过。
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
- 重复批准相同 `plan_key` 会幂等更新原任务并校验 `depends_on` 无环。
- 本地模式可省略 `mergeRef`，交付与 `approve --merge` 核对同一运行引用 `refs/agent-workflow/runs/<runId>`；显式指定分支时须以 `refs/heads/` 开头。GitLab 模式省略 `mrIid` 时自动推送规范短分支（`feature/<iid>-<slug>` / `bugfix/<iid>-<slug>`）并创建或更新 `Refs #<iid>` MR，亦可显式传入已有 `mrIid`。

### 日志追踪、暂停、插话与接管

```bash
agent-workflow runs [--project DIR] [--limit 10] [--json]
agent-workflow status --run RUN_ID
agent-workflow logs --run RUN_ID [-f|--follow] [--raw]
agent-workflow pause --run RUN_ID
agent-workflow steer --run RUN_ID (--message TEXT | --file PATH)
agent-workflow resume --run RUN_ID
agent-workflow submit --run RUN_ID --commit SHA
agent-workflow cancel --run RUN_ID
```

- `logs` 默认输出脱敏日志，`--raw` 输出 JSONL（单次运行上限 2 MiB）。
- `pause` 保留开发/修复 worktree 中的未提交改动；待 `status` 确认已暂停后，可用 `steer` 追加一条不超过 8 KiB 的纠偏指令并在 `resume` 时注入提示词。`ReadyForTest`、`Testing` 与从 `Testing` 暂停的运行禁止插话。
- 人工接管提交新 commit 后用 `submit --run ID --commit SHA`，仍强制从 `StaticGating` 重过删测红线（`exit 2`）与写边界校验。

---

## 5. GitLab 看板联动、SSH / GitLab CI 与定时调度

### 内网与 HTTPS GitLab 配置

1. 在 `gitlab` 配置 `api_base_url`、`project_id`（数字或 `group/project`）与 `token_env`（环境变量名）；仅当指向公司内网 RFC1918 私网 IP（`10.*`、`172.16-31.*`、`192.168.*`）的明文 HTTP 时需显式设置 `allow_insecure_http: true`，公网明文 `http://` 仍被禁止。支持可选 `remote`、`base_branch`、`target_branch`、`auto_mr`、`remove_source_branch`、`post_merge_stage`、`close_issue_on_done`、`require_different_host`、`host_label`、`stack_on_ready_merge`（以及顶层可选 `stage_timeout_ms` 默认 60 分钟、`check_timeout_ms` 默认 5 分钟）。配好后可运行 `agent-workflow doctor --project /path/to/project --check-remote` 做只读全链路自检（核验 `token_env` 导出、GitLab Issues/Pipelines API 连通性与 SSH 目标免密及远端脚本可执行状态，默认不带 `--check-remote` 仍保持纯离线）。
2. 首次接入运行 `agent-workflow gitlab bootstrap --project /path/to/project` 幂等补齐 `stage:*` / `prio:*` / `type:*` / `claimed:*` 彩色标签与看板列；`run delivery` 省略 `mrIid` 时自动推送规范短分支（`feature/<iid>-<slug>` / `bugfix/<iid>-<slug>`）并创建/更新 `Refs #<iid>` MR。
3. 设置 `dispatcher_host`、`allowed_trigger_users`；授权用户在 GitLab Issue 单独一行评论 `/agent test` 或 `/agent test profile=qa` 后运行：
   ```bash
   agent-workflow dispatch --once --project /path/to/project [--recipe FILE]
   ```
4. 引擎自带 `workflow-dispatcher:reply` 防自激标记、本地 `claimed` 领取账本和防重复触发；本地交付在 `ReadyForTest` 会自动预跑 AC 声明的白名单检查命令，QA 最多支持 3 轮补测。合并前执行 `approve --merge --run RUN_ID`：MR 未合并时返回 `ready_to_merge` 并保持下游锁定，GitLab 页面合并后再次执行同一命令才转 `Done`（若配置 `post_merge_stage` 则先切入该列，待验证后用 `gitlab close --plan-key KEY` 关单）并解锁下游依赖。若启用 `gitlab.stack_on_ready_merge: true`，上游进入 `stage:ready-merge` 即可按单亲堆叠分支解锁下游（多未合父依赖自动拒绝），可用 `agent-workflow gitlab next --run --drain` 连续交付多单 MR；合前 `approve --merge` 强制拦截越序合并，并在上游已合后自动将子 MR 目标分支 retarget 回主目标分支。若期间 MR 推了新 commit，旧 QA 结论自动判 `stale` 退回 `StaticGating`；可用 `agent-workflow gitlab branches` 只读盘点可清理短分支（`--delete-merged --confirm` 才真删）。
5. **Orca 原生界面联动**：检测到在 Orca 会话中运行时（且非 `AGENT_WORKFLOW_ORCA=0`），`onRunStart` 自动展示外部工作区、创建唯一规范任务分支子 Worktree（如 `feature/<iid>-<slug>` / `bugfix/<iid>-<slug>`）与内置 `Workflow · <planKey>` 实时终端，并在同一子 Worktree 拉起可见的 `Codex`（开发/返修）与 `Claude`（独立 QA）原生 Chat 会话（不可用时自动无缝降级至无头 CLI 沙盒）；默认清空 `--gitlab-mr`/`--gitlab-issue` 避免内网 GitLab 徽标转圈（如需开启设 `AGENT_WORKFLOW_ORCA_GITLAB_LINKS=1`），并在 `AwaitingMerge` 标未读与打开变更文件；`approve --merge` 或 `cancel` 时自动清理子 Worktree。在 T3 Code 或无头环境中自动静默跳过。

### SSH 与 GitLab CI 同源验证协议

- 业务仓在受保护参考分支配置 [GitLab CI 模板](../templates/ci/gitlab-ci.yml)，并与 `SSHExecutor` 共用 `scripts/ci/remote-verify.sh`（源自 [验证脚本模板](../templates/ci/remote-verify.sh)）。
- 统一传入 3 参数：`<40位_candidate_sha> <client_request_id> <command_id>`（示例白名单 `verify`、`self-check`、`fixed-e2e`），返回含 `build_id` 与真实 `exit_code` 的 JSON 回执。
- 切换执行后端时仅需在 `qa`（或对应执行配置）修改 1 行 `execution_target`（如 `ssh-isolated` ↔ `gitlab-ci-isolated`），恢复既有运行仍沿用原配置；GitLab CI 支持按 `level: 1..3` 逐层拉取受限脱敏文本产物。

### 操作系统定时调度模板

先确保调度账号进程环境中已导出 `token_env` 凭据并手动跑通 `dispatch --once`，再按宿主系统挂载（均默认每 5 分钟轮询一次，受 `dispatcher_host` 单控租约约束）：

| 系统 | 模板及加载命令 |
| --- | --- |
| **macOS** | 复制 [launchd.plist](../templates/scheduler/launchd.plist) 至 `~/Library/LaunchAgents/org.agent-workflow.dispatch.plist`，执行 `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/org.agent-workflow.dispatch.plist` |
| **Windows** | 在任务计划程序导入 [windows-task.xml](../templates/scheduler/windows-task.xml)，填写真实路径与运行账号 |
| **Linux** | 复制 [service](../templates/scheduler/agent-workflow-dispatch.service) 与 [timer](../templates/scheduler/agent-workflow-dispatch.timer) 至 `~/.config/systemd/user/`，执行 `systemctl --user daemon-reload && systemctl --user enable --now agent-workflow-dispatch.timer` |

---

## 6. 里程碑与追溯文档

- [架构蓝图](architecture/framework-blueprint.md) · [ADR-001 核心决策](decisions/ADR-001-core-decisions.md) · [ADR-002 交互与运行期演进](decisions/ADR-002-ux-and-runtime-evolutions.md)
- [能力与实测矩阵](capability-matrix.md) · [现行执行计划](plans/active-v0-execution-plan.md)
- [v3.0 原始终审版](plans/2026-12-06-final-execution-plan-v3.md) · [历史讨论稿](plans/archive/) · 旧版基线保留于 Git 历史标签/提交 `upstream-v0.3.2-workflow`（`0bea691`）。
