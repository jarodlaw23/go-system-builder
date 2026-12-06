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

从项目根目录打开会话，显式选择入口并给出目标、任务和验收依据。开发自测结束后，给独立 QA 一个新的会话、已批准的规格、完整候选 SHA 与脱敏的证据索引。QA 按必测 AC 逐项判定，交接记录实际 runtime、model、host。合并前由人工核对 MR HEAD 仍等于 QA 通过的 SHA。

## 在业务项目中手工接入

1. 将 [AGENTS.md](AGENTS.md) 的通用约定并入项目规则，将 `@AGENTS.md` 导入 Claude 的项目入口，保留项目自己的权限、架构、运行与发布要求。
2. 以相同项目相对路径放置六套 [.agents Skill](.agents/skills/)、九份[短参考](.agents/references/)、对应的 [.claude 薄入口](.claude/skills/)及[实施计划模板](templates/implementation-plan.md)。核对命名、忽略规则和已有定制。
3. 在新会话显式调用相应入口运行范围明确的任务。测试数据、浏览器、服务及数据库使用项目现有隔离与验证条件。复制模板前按项目需要接入。
4. 用 [GitLab 模板](templates/gitlab/)记录开发、提测和 MR 交接。未来 SSH 与 CI 可采用同一[验证脚本模板](templates/ci/remote-verify.sh)，由业务项目配置固定测试入口。[特性分支 CI 示例](templates/ci/.gitlab-ci.example.yml)需人工接入。受保护命令的[策略数据](config/protected-commands.json)供后续引擎消费，V0.0 依靠宿主和项目现有安全控制。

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

可用 `npm install -g .` 将已构建的 CLI 装为 `agent-workflow`。业务仓保存各自的 `.workflow/agents.yaml` 和 `.workflow/project.yaml`。配置优先级为全局、项目、受信任的任务覆盖文件，后者覆盖前者。全局路径默认为 `~/.config/agent-workflow/config.yaml`，可用 `--global` 明确指定。映射按键合并，数组整体替换，最终配置通过 Schema 和 Profile 引用检查后生成稳定的 `config_hash`。任务配置文件由操作员指定，里面的启动器和路径应与项目配置同样可信。

[模型与宿主样例](config/agents.example.yaml)及[执行与环境样例](config/project.example.yaml)展示了六个维度。切换 Profile 或模型时修改 YAML；模型 ID 和自定义启动路径由项目提供。ZCode 和 Generic CLI 可用 `binary_path` 或 `node_script_path`。参数槽以独立参数传入，如 `{{model}}`、`{{prompt}}`、`{{output_path}}`、`{{cwd}}`、`{{allowed_tools}}`。内置 Codex 采用空工具名单和只读沙箱，Claude 将工具名单传给客户端。Antigravity 的默认参数使用计划模式和沙箱，非空工具名单需要配置客户端支持的对应参数。自定义入口应先核实客户端是否能执行所选工具限制。

`run --task FILE --project DIR` 执行一次推理，校验输出的请求、运行时、模型、宿主和提交，再在 `.agent-runtime/runs/` 保存 File-Out。候选 SHA 必须等于该检出的 HEAD。模拟运行需提供 `--fixture`。明确传入 `--check ID` 时，可对隔离环境执行 Profile 中选定的固定验证命令，不发起推理。SSH 使用配置里的远程验证、状态脚本和已信任的 SSH 主机；远端脚本的安装与实测在后续阶段安排。单次推理的 File-Out 不授予独立验收通过。

[虚构收款样例](examples/demo-receipt-app/README.md)用于本地边界验证。真实模型冒烟需要已登录的本机客户端、可访问的模型以及宿主允许的初始化和网络权限。

```sh
RUN_REAL_CLI_TESTS=1 REAL_CODEX_MODEL="$CODEX_MODEL_ID" REAL_CLAUDE_MODEL="$CLAUDE_MODEL_ID" \
  node --experimental-strip-types --test --test-name-pattern 'Codex and Claude File-Out' tests/real-cli-smoke.test.ts
```

## 单机双主工作流

`agent-workflow run design --request design.json --project DIR` 先给出任务路由与适用参考。设计请求包含 `tasks` 和可选的 `approval: {specRevision, designRef}`。人工核对已提交的文档后以同一请求加 `--approve` 发布本地任务。重复批准同一 `plan_key` 更新原任务。

`agent-workflow run delivery --request delivery.json --project DIR` 消费已批准任务。请求使用 `planKey`、`baseSha`、`mergeRef`（本地候选分支引用）、`developProfile`、`testProfile`、`selfCheckCommand` 和 `supplementCommands`。可选 `fixProfile`，也可传已提交的 `candidateSha` 和 `developer` 直接进入静态门禁。交付使用隔离工作区、本地 Execution Target 和 `isolated_test` Environment Target；环境的 `verify_identity` 必须输出 `{candidate_sha, build_id}`。开发与修复使用明确配置的写入权限，独立 QA 可请求同一候选 SHA 的白名单补测。

在 `.agent-runtime/runs/<run-id>/run-summary.md` 查看结果。合前 gate 核对 `mergeRef` 的实时 SHA。测试和验收报告仅适用于其绑定的候选提交。

### 调度与恢复

`agent-workflow approve --request design.json --project DIR` 批准设计并同步本地任务。调度时设置项目的 `dispatcher_host` 为当前唯一主机名，并配置 `allowed_trigger_users`。调度输入为操作员受信的本地笔记文件，格式为 `[{note_id,actor,body,request}]`。请求包含 `project`（项目的真实绝对路径）、`issue`（本地任务 ID 或 plan key）、`request_id`、`candidate_sha`、`spec_revision` 和 `profile`。它通过 `dispatch --once --notes FILE --recipe FILE` 或 `run test --request FILE --recipe FILE` 共用同一领取账本。

`status --run ID` 显示当前阶段。恢复使用同一项目和配置执行 `resume --run ID`，需要人工接管新提交时用 `submit --run ID --commit SHA`。后者从静态门禁继续。活跃任务可用 `cancel --run ID` 请求取消。人工合并前可用 `approve --merge --run ID` 复核本地候选引用并确认交付。自动化与人工操作共享持久化预算和租约。复核时保留原工作区和含版本信息的运行报告。

SSH 适配器支持项目预先配置的固定验证、查询与可选取消脚本，且按 `client_request_id` 保留意图。查询不明确时暂停待核对。V0.3 的远程验收使用本地传输夹具。真实脚本、凭据和 GitLab 接入留待获准的隔离环境验收。

## 文档和里程碑

- [现行执行计划](docs/plans/active-v0-execution-plan.md)列出各阶段规格与硬验收。[架构蓝图](docs/architecture/framework-blueprint.md)包含数据流与时序图，[核心决策](docs/decisions/ADR-001-core-decisions.md)记录定稿取舍。
- [能力矩阵](docs/capability-matrix.md)区分本机只读实测与待验证的能力。V0.1 可使用 `agent-workflow init/sync`。V0.2 提供本地设计审批和单机交付。V0.3 支持单次调度、恢复和取消。GitLab 联动按执行计划分阶段实施。
- [原始终审](docs/plans/2026-12-06-final-execution-plan-v3.md)与[历史草案](docs/plans/archive/)供追溯。旧框架在 `upstream-v0.3.2-workflow` 的 `0bea691fade6bd7dfccbb543dd26dfb14f57d854` 历史提交中备查。

宿主文档见 [Codex Skills](https://developers.openai.com/codex/skills) 和 [Claude Code Skills](https://code.claude.com/docs/en/skills)。
