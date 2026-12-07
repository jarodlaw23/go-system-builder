# 通用多 Agent 工作流

Layer A 可以在 Codex 和 Claude Code 中手动调用。V0.1 增加本地 CLI、六维配置、契约校验和单次执行。项目共用 [AGENTS.md](AGENTS.md)，工作方法集中在 [Skill 正文](.agents/skills/)，专题内容按需读[短参考](.agents/references/)，Claude Code 通过 [CLAUDE.md](CLAUDE.md) 与[薄入口](.claude/skills/) 使用同一套方法。

| 工作 | Codex | Claude Code |
| --- | --- | --- |
| 澄清需求、批准设计与拆单 | `$project-design` | `/project-design` |
| 开发业务功能并自测 | `$project-dev` | `/project-dev` |
| 按缺陷类型做最小修复 | `$project-fix` | `/project-fix` |
| 在新会话独立验收 | `$project-test` | `/project-test` |
| 审查代码或方案 | `$project-review` | `/project-review` |
| 沉淀一页以内的可复用经验 | `$project-compound` | `/project-compound` |
| 查询运行、暂停、纠偏及人工交接 | `$project-ops` | `/project-ops` |

从项目根目录打开会话，显式选择入口并给出目标、任务和验收依据。开发自测结束后，给独立 QA 一个新的会话、已批准的规格、完整候选 SHA 与脱敏的证据索引。QA 按必测 AC 逐项判定，交接记录实际 runtime、model、host。合并前由人工核对 MR HEAD 仍等于 QA 通过的 SHA。

## 在业务项目中手工接入

1. 将 [AGENTS.md](AGENTS.md) 的通用约定并入项目规则，将 `@AGENTS.md` 导入 Claude 的项目入口，保留项目自己的权限、架构、运行与发布要求。
2. 以相同项目相对路径放置七套 [.agents Skill](.agents/skills/)、九份[短参考](.agents/references/)、对应的 [.claude 薄入口](.claude/skills/)及[实施计划模板](templates/implementation-plan.md)。核对命名、忽略规则和已有定制。
3. 在新会话显式调用相应入口运行范围明确的任务。测试数据、浏览器、服务及数据库使用项目现有隔离与验证条件。复制模板前按项目需要接入。
4. 用 [GitLab 模板](templates/gitlab/)记录开发、提测和 MR 交接。业务项目从[验证脚本模板](templates/ci/remote-verify.sh)配置固定测试入口，供 SSH 与 GitLab CI 共用。受保护命令由[策略数据](config/protected-commands.json)和宿主权限约束。

## 在本机运行 V0.1

安装 Node.js 22。运行 TypeScript 测试使用支持类型剥离的 22.6 或更新版本。

```sh
npm ci
npm run build
npm test
node dist/cli/index.js doctor
node dist/cli/index.js init /path/to/project --dry-run
node dist/cli/index.js init /path/to/project
node dist/cli/index.js sync /path/to/project
node dist/cli/index.js validate task /path/to/task.json
```

可用 `npm install -g .` 将已构建的 CLI 装为 `agent-workflow`。首次在本机接入时，先生成一份全局配置，再初始化业务仓。

```sh
agent-workflow setup
agent-workflow init /path/to/project --minimal
agent-workflow doctor --project /path/to/project
```

`setup` 探测本机原生 CLI，将主机、用户和基础执行配置写到 `~/.config/agent-workflow/config.yaml`，文件权限为 `0600`。按配置中的注释填写自己的模型名，凭据由客户端登录或受控环境提供。可用 `setup --path FILE` 生成到其他位置，再给工作流命令传 `--global FILE`。覆盖已有文件需显式传 `setup --force`。

`init --minimal` 同步项目 Skill、参考和模板，并在缺少 `.workflow/project.yaml` 时按 Go 或 Node 项目生成精简配置。项目共用全局 Agent 配置，已有 `.workflow/agents.yaml` 会保留。完整模板仍可用 `init /path/to/project` 生成，预览可加 `--dry-run`。

配置优先级为全局、项目、受信任的任务覆盖文件，后者覆盖前者。映射按键合并，数组整体替换，最终配置通过 Schema 和 Profile 引用检查后生成稳定的 `config_hash`。任务配置文件由操作员指定，里面的启动器和路径应与项目配置同样可信。

[模型与宿主样例](config/agents.example.yaml)及[执行与环境样例](config/project.example.yaml)展示了六个维度。切换 Profile 或模型时修改 YAML；模型 ID 和自定义启动路径由项目提供。ZCode 和 Generic CLI 可用 `binary_path` 或 `node_script_path`。参数槽以独立参数传入，如 `{{model}}`、`{{prompt}}`、`{{output_path}}`、`{{cwd}}`、`{{allowed_tools}}`。内置 Codex 采用空工具名单和只读沙箱，Claude 将工具名单传给客户端。Antigravity 的默认参数使用计划模式和沙箱，非空工具名单需要配置客户端支持的对应参数。自定义入口应先核实客户端是否能执行所选工具限制。

`run --task FILE --project DIR` 执行一次推理，校验输出的请求、运行时、模型、宿主和提交，再在 `.agent-runtime/runs/` 保存 File-Out。候选 SHA 必须等于该检出的 HEAD。模拟运行需提供 `--fixture`。明确传入 `--check ID` 时，可对隔离环境执行 Profile 中选定的固定验证命令，不发起推理。SSH 使用配置里的远程验证、状态脚本和已信任的 SSH 主机；远端脚本的安装与实测在后续阶段安排。单次推理的 File-Out 不授予独立验收通过。

[虚构收款样例](examples/demo-receipt-app/README.md)用于本地边界验证。真实模型冒烟需要已登录的本机客户端、可访问的模型以及宿主允许的初始化和网络权限。

```sh
RUN_REAL_CLI_TESTS=1 REAL_CODEX_MODEL="$CODEX_MODEL_ID" REAL_CLAUDE_MODEL="$CLAUDE_MODEL_ID" \
  node --experimental-strip-types --test --test-name-pattern 'Codex and Claude File-Out' tests/real-cli-smoke.test.ts
```

## 单机双主工作流

`agent-workflow run design --request design.json --project DIR` 先给出任务路由与适用参考。设计请求包含 `tasks` 和可选的 `approval: {specRevision, designRef}`。人工核对已提交的文档后以同一请求加 `--approve` 发布本地任务。重复批准同一 `plan_key` 更新原任务。

`agent-workflow run delivery --request delivery.json --project DIR` 消费已批准任务。请求使用 `planKey`、`baseSha`、`developProfile`、`testProfile`、`selfCheckCommand` 和 `supplementCommands`。可选 `fixProfile`，也可传已提交的 `candidateSha` 和 `developer` 直接进入静态门禁。交付使用隔离工作区、配置选定的 Execution Target 和 `isolated_test` Environment Target。环境的 `verify_identity` 必须输出 `{candidate_sha, build_id}`。开发与修复使用明确配置的写入权限，独立 QA 可请求同一候选 SHA 的白名单补测。

在 `.agent-runtime/runs/<run-id>/run-summary.md` 查看结果。本地模式可省略 `mergeRef`，交付和 `approve --merge` 都核对 `refs/agent-workflow/runs/<runId>`，自动开发完成后在 `AwaitingMerge` 等待人工审核。若显式填写 `mergeRef`，请使用 `refs/heads/` 下的分支引用。引用指向变化会使原 QA 结果失效并回到静态门禁。GitLab 模式必填 `mrIid`。

`run design` 和设计审批 `approve` 省略 `--request` 时读取项目的 `.workflow/design.json`。`run delivery` 省略 `--request` 或 `dispatch --once` 省略 `--recipe` 时，先尝试 `.workflow/delivery.json`，缺失时再尝试 `.workflow/delivery-recipe.yaml`。显式参数可直接选用其他文件。

### 调度与恢复

`agent-workflow approve --request design.json --project DIR` 批准设计并同步本地任务。调度时设置项目的 `dispatcher_host` 为当前唯一主机名，并配置 `allowed_trigger_users`。调度输入为操作员受信的本地笔记文件，格式为 `[{note_id,actor,body,request}]`。请求包含 `project`（项目的真实绝对路径）、`issue`（本地任务 ID 或 plan key）、`request_id`、`candidate_sha`、`spec_revision` 和 `profile`。它通过 `dispatch --once --notes FILE --recipe FILE` 或 `run test --request FILE --recipe FILE` 共用同一领取账本。

`status --run ID` 显示当前阶段。恢复使用同一项目和配置执行 `resume --run ID`，需要人工接管新提交时用 `submit --run ID --commit SHA`。后者从静态门禁继续。活跃任务可用 `cancel --run ID` 请求取消。人工合并前可用 `approve --merge --run ID` 复核本地候选引用并确认交付。自动化与人工操作共享持久化预算和租约。复核时保留原工作区和含版本信息的运行报告。

SSH 适配器支持项目预先配置的固定验证、查询与可选取消脚本。SSH 与 GitLab CI 都在发起远程任务前保存 `client_request_id`。恢复时先查询同一请求，远端结果不明确则暂停待人工核对。

### 运行日志、暂停与纠偏

```sh
agent-workflow runs --limit 10
agent-workflow status --run RUN_ID
agent-workflow logs --run RUN_ID -f
agent-workflow pause --run RUN_ID
agent-workflow steer --run RUN_ID --message '保持现有断言，补充金额边界的测试'
agent-workflow resume --run RUN_ID
```

`runs` 默认列出最近 20 条运行，可用 `--limit` 指定 1 至 200 条，或用 `--json` 获取结构化结果。`logs` 默认渲染脱敏记录，`--raw` 输出 JSONL，`-f` 追踪至结束或暂停，也可按 Ctrl+C 停止查看。过长的行会整行丢弃，每次运行的过程记录最多 2 MiB。

`pause` 保留开发或修复 worktree 内的未提交改动。待 `status` 显示已暂停后，可用 `steer --message TEXT` 或 `steer --file PATH` 加入一条最多 8 KiB 的纠偏指令。续跑时开发或修复阶段会读取这些指令与工作区摘要，生成新提交后重新经过静态门禁。`ReadyForTest`、`Testing` 以及从 `Testing` 暂停的运行禁止插话。`cancel` 结束运行并清理已保留的 worktree。使用显式调用的 `project-ops` 时，每次状态变更均须先确认动作与目标。

Codex 与 Claude Code 的开发或修复 Profile 可设置 `persist_session: true` 以保留原生会话。默认关闭。独立 QA 始终使用新会话，且拒绝开启该配置。运行状态与摘要会记录捕获到的会话 ID，并提示可用的原生接管命令。工作流续跑使用 `agent-workflow resume`。

## GitLab 与 GitLab CI 离线版

1. 从[项目配置示例](config/project.example.yaml)启用顶层 `gitlab`。`api_base_url` 应指向隔离 GitLab 的 HTTPS `/api/v4` 入口，`project_id` 支持数字 ID 或 `group%2Fproject`。HTTP 仅用于 `127.0.0.1` 或 `localhost` 的本地 Mock。`token_env` 填环境变量**名称**，通过调度账号的受控进程环境提供有必要项目权限的凭据。Node、Runner 候选进程和模型之间按各自职责隔离凭据。
2. 设置 `dispatcher_host`、`allowed_trigger_users` 和 `auto_fix: false`。用 `approve --request design.json --project DIR` 审批设计并按 `plan_key` 同步 Issue。已有交付请求可沿用，在 GitLab 模式填写 `mrIid` 作为实时合前核对的 MR IID。提测评论单独一行填写 `/agent test` 或 `/agent test profile=qa`，其中 `qa` 对应交付请求的 `testProfile`。Issue 交接头可绑定 `candidate_sha`、`profile` 与 `request_id`，也可由操作员在交付请求配置固定 `candidateSha`。本地领取账本与 GitLab 回写标记共同防止重复执行。QA 失败时 `auto_fix: false` 会暂停并交由人工处理。
3. 同时配置 `ssh-isolated` 和 `gitlab-ci-isolated` 两个执行目标。在 QA Profile 中将 `execution_target: ssh-isolated` 改为 `execution_target: gitlab-ci-isolated` 即可用同一套检查切换新运行。恢复既有运行时继续使用其原配置。为受保护的 CI 控制 ref 安装[流水线模板](templates/ci/gitlab-ci.yml)，并在业务仓将[共用脚本](templates/ci/remote-verify.sh)接入 `scripts/ci/remote-verify.sh`。SSH 与 CI 都传入候选 SHA、请求 ID 和命令 ID。SSH 查询和取消脚本在命令 ID 后接收可选 Job ID。示例白名单为 `verify`、`self-check`、`fixed-e2e`，接入时在共用脚本中配置同名固定命令。回执包含候选 SHA、请求 ID、命令 ID、实际退出码以及可选的非敏感 `WORKFLOW_BUILD_ID`。专用 Runner 必须落实操作系统级凭据隔离。产物按允许的路径和 L1–L3 层级逐文件拉取。业务项目按需生成已脱敏的 L2 失败片段与 L3 指定制品。自动拉取限于可检查并脱敏的 UTF-8 文本。截图和压缩 Trace 在 GitLab 中由获准人员查阅。

```sh
agent-workflow dispatch --once --project /path/to/project \
  --recipe /path/to/project/.workflow/delivery-recipe.yaml
agent-workflow approve --merge --project /path/to/project --run RUN_ID
```

每个调度实例轮询一份已批准的交付请求。保留调度工作区中的本地审批记录。更新 Issue 交接头或更换候选后，由白名单账号发布新的 `/agent test` 评论。操作员合并前运行 `approve --merge` 核对实时 MR HEAD，得到 `ready_to_merge` 后在 GitLab 完成人工合并。合并后再次执行该命令，确认 MR 状态为 `merged` 才会结束任务并解锁下游。候选 SHA 发生变化时，旧验收标记为 `stale` 并重新进入静态门禁。

### 操作系统定时调度

复制对应模板并替换 CLI、Node、项目和交付请求的绝对路径。用受控方式向调度账号的进程环境注入 `token_env` 指定的凭据，模板只配置调用参数。先在对应账号下运行上面的 `dispatch --once`，再安装定时任务。模板默认约每五分钟运行，由同一 `dispatcher_host` 的租约与领取账本控制重复执行。

| 系统 | 模板及安装方式 |
| --- | --- |
| macOS | 将 [launchd.plist](templates/scheduler/launchd.plist) 放入 `~/Library/LaunchAgents/org.agent-workflow.dispatch.plist`，用 `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/org.agent-workflow.dispatch.plist` 加载。 |
| Windows | 在任务计划程序导入 [windows-task.xml](templates/scheduler/windows-task.xml)，设置实际运行账号。模板由 `node.exe` 直接执行 `agent-workflow` 的 package bin，使用已登录用户的权限。 |
| Linux | 将 [service](templates/scheduler/agent-workflow-dispatch.service) 和 [timer](templates/scheduler/agent-workflow-dispatch.timer) 放入 `~/.config/systemd/user/`，运行 `systemctl --user daemon-reload` 和 `systemctl --user enable --now agent-workflow-dispatch.timer`。 |

离线自动化测试在本地回环 Mock 上覆盖 Issue、评论、MR SHA、CI 请求恢复和产物读取。运行这些用例需要宿主允许进程绑定 `127.0.0.1` 的临时端口。真实隔离 GitLab、SSH Runner、ZCode/GLM 与三种宿主的定时任务实跑留给现场验收。

## 文档和里程碑

- [现行执行计划](docs/plans/active-v0-execution-plan.md)列出各阶段规格与硬验收。[架构蓝图](docs/architecture/framework-blueprint.md)包含数据流与时序图，[核心决策](docs/decisions/ADR-001-core-decisions.md)记录定稿取舍。
- [能力矩阵](docs/capability-matrix.md)区分本机只读实测与待验证的能力。V0.1 可使用 `agent-workflow init/sync`。V0.2 提供本地设计审批和单机交付。V0.3 支持单次调度、恢复和取消。`fw-v0.4-offline` 交付 GitLab、CI 与定时调度模板的离线实现，`fw-v0.4a` 和 `fw-v0.4b` 对应后续现场验收。
- `fw-v0.4-ux` 增加全局配置、极简接入、默认请求路径和本地运行引用核对。独立 QA 提示词包含结果结构，输出解析兼容单个 Markdown 代码围栏中的 JSON，仍按既有门禁验收。
- [原始终审](docs/plans/2026-12-06-final-execution-plan-v3.md)与[历史草案](docs/plans/archive/)供追溯。旧框架在 `upstream-v0.3.2-workflow` 的 `0bea691fade6bd7dfccbb543dd26dfb14f57d854` 历史提交中备查。

宿主文档见 [Codex Skills](https://developers.openai.com/codex/skills) 和 [Claude Code Skills](https://code.claude.com/docs/en/skills)。
