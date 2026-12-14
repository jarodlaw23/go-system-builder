# V0.0 本机能力矩阵

探针日期为 2026-12-06（北京时间）。执行环境为 macOS 15.8.3（24H241）、Intel x86_64，工作目录为框架仓库。探针仅查看本机命令帮助、版本或路径。

| 工具 | 探针 | 退出码 | 本机观察 |
| --- | --- | ---: | --- |
| Node.js | `node -v` | 0 | `v22.22.2`，满足规划的 Node ≥22。 |
| Codex | `codex --help` | 0 | 显示 `exec` 非交互入口与 `--sandbox` 选项。启动时警告无法创建 PATH aliases（`Operation not permitted`），帮助仍正常输出。 |
| Antigravity | `agy --help` | 0 | 显示 `--print`、`--output-format`、`--json-schema` 和 `--model`。也列出 `--remote-agent`，本轮未检验它与 `--print` 能否组合。 |
| Claude Code | `claude --help` | 0 | 显示 `-p/--print`、`--output-format` 和 `--permission-mode`。 |
| ZCode / GLM | `command -v zcode` | 1 | 当前 shell 的 PATH 未发现 `zcode`，无解析路径。未运行 ZCode，未获取帮助与版本，安装状态未知。 |

本轮仅确认帮助文本中列出的参数。账户授权、实际模型、非交互 File-Out、进程终止、Remote Agent、技能发现与模型调用均未实跑。

## 后续验证条件

| 对象 | 待核实项目 |
| --- | --- |
| ZCode 自定义路径 | 后续适配器须支持配置显式可执行路径和模型；设置路径后先经授权只读执行 `--version` 或 `--help`。V0.1 再按计划验证非交互路径及输出，模型参数形状由实测确定。 |
| 公司 GitLab | V0.4a 在获准的隔离项目核实 Issue、评论、触发者鉴权、去重与 MR SHA，V0.4b 再核实 Runner Job 和 Artifacts。V0.0 未访问。 |
| 215 SSH | V0.4a 经批准核实固定命令、候选 SHA、Build ID、Playwright 证据、退出码和脱敏回收。V0.0 未访问。 |
| 105 / 200 | V0.5+ 才考虑 Staging 和 Production 的同制品晋级。V0.0 未访问。 |

范围和阶段见[现行执行计划](plans/active-v0-execution-plan.md)。

## V0.1 验收记录

同一台 macOS Intel 主机，Node v22.22.2。V0.1 的 `doctor` 使用配置中的路径探测，Codex、Antigravity 和 Claude 帮助均退出 0。ZCode 仍未发现（`ENOENT`）。模拟 CLI 在虚构收款项目使用同一入口执行两个 YAML 模型配置，均产生通过 Schema 和身份检查的 File-Out。

| 验证 | 结果 |
| --- | --- |
| 原生 Codex File-Out | 设 `RUN_REAL_CLI_TESTS=1` 实跑，退出 1。宿主限制导致状态数据库不可写，进程内 app-server 初始化返回 `Operation not permitted`。 |
| 原生 Claude File-Out | 同次冒烟实跑，退出 1。客户端返回 `Not logged in · Please run /login`。 |
| 两个原生 CLI 的 File-Out 门槛 | 尚未通过。两项均无 File-Out，不能用模拟结果代替。 |
| ZCode 自定义路径 | 本机以自建 Node 启动器夹具验证参数和私有 File-Out，原生 ZCode 未跑。 |
| Local / SSH 与进程树 | 本地执行器和 macOS 进程组终止已验证。SSH 用替身传输，未访问远端，Windows 终止路径尚未实机运行。 |

## V0.4-offline 原生双 CLI 实测验收记录

2026-12-07（北京时间），分支 `codex/workflow-lightweight`，基线 `5d2ef8e`（含 `ClaudeAdapter` `--restricted` 网关环境变量安全透传修复），Node `v22.22.2`（macOS Intel 原生终端，无沙箱回环端口封锁）。

| 验证项 | 命令 / 配置 | 退出码 | 实测结果 |
| --- | --- | ---: | --- |
| 全量测试套件（含双原生 CLI + 8 项 GitLab 回环 + 14 项故障注入） | `RUN_REAL_CLI_TESTS=1 REAL_CODEX_MODEL="gpt-6.2-sol" REAL_CLAUDE_MODEL="sonnet" npm test` | 0 | **75 通过、0 失败、0 跳过**（总耗时 29.7 秒）。 |
| 原生 Codex File-Out | `codex-cli 0.173.0`，YAML 注入 `gpt-6.2-sol` | 0 | 在隔离收款样例上真实返回通过 `result.schema.json` 与身份核对的 File-Out（11.5 秒）。 |
| 原生 Claude CLI（智谱 GLM 网关）File-Out | 本机 `~/.claude/settings.json` 配置 `open.bigmodel.cn/api/anthropic` 并将 `sonnet` 映射至 `GLM-5.3-Flash[1M]` | 0 | 保持 `--restricted` 屏蔽不可信项目配置与 hooks，自动透传用户级 `ANTHROPIC_*` / `CLAUDE_CODE_*` 网关环境；真实返回通过 Schema 与身份核对的 File-Out（10.1 秒）。注：`claude` CLI 本地会拦截带 `[1M]` 后缀的未知模型名，改用映射别名 `sonnet` 可正常命中 `GLM-5.3-Flash[1M]`。 |
| ZCode / GLM 独立客户端 | `command -v zcode` | 1 | 本机 Mac 尚未安装 `zcode`（`ENOENT`）；自定义 Node 启动器夹具已通过单测，原生 `zcode` 留待已安装主机实测。 |
| 真实公司 GitLab / 215 SSH / OS 定时调度 | — | 未执行 | 8 项本地回环 HTTP 集成测试已全绿；真实隔离测试 GitLab、215 SSH 与定时调度留待 `fw-v0.4a` / `fw-v0.4b` 现场验收。 |

## V0.4-ops 流式采集与运行控制实测记录

2026-12-07（北京时间），分支 `codex/workflow-lightweight`，基线 `74344cb`（含 `redactText` 防破坏 JSON 容器括号修复），Node `v22.22.2`（macOS Intel 原生终端）。

| 验证项 | 命令 / 配置 | 退出码 | 实测结果 |
| --- | --- | ---: | --- |
| 全量测试套件（含 `V0.4-ops` + 8 项 GitLab 回环 + 14 项故障注入 + 双原生流式 CLI） | `RUN_REAL_CLI_TESTS=1 REAL_CODEX_MODEL="gpt-6.2-sol" REAL_CLAUDE_MODEL="sonnet" npm test` | 0 | **85 通过、0 失败、0 跳过**（总耗时 60.7 秒）。 |
| 原生 Codex 流式事件 + 私有 File-Out | `codex exec --json --output-last-message ...`（`gpt-6.2-sol`） | 0 | 真实返回 JSONL 流并通过 `result.schema.json` 与身份核对（28.3 秒）。 |
| 原生 Claude CLI（智谱 GLM 网关）流式事件 + 增量 File-Out | `claude --print --restricted --output-format stream-json --verbose`（`sonnet` → `GLM-5.3-Flash[1M]`） | 0 | 含嵌套 `usage.output_tokens_details` 的终结 `result` 行经脱敏后完整解析并通过 Schema 核对（15.8 秒）。 |
| `runs` / `logs -f` / `pause` / `steer` / `persist_session` / `project-ops` | 离线零 Token 集成测试 | 0 | 保留可编辑 worktree 草稿、人工插话不破坏 `config_hash`、续跑仍强制过 `StaticGating` 删测红线与写边界、独立 QA 双层硬禁 `persist_session` 全部通过。 |

## V0.4a 内网真实 GitLab 联调实测记录（阶段 1）

2026-12-08（北京时间），隔离测试仓 `https://gitlab.example.invalid/team/workflow-demo`，框架基线 `fdada3b`（`allow_insecure_http: true`，触发白名单用户 `alice`）。

| 验证项 | 实测动作 | 结果 |
| --- | --- | --- |
| 基线测试与 `plan_key` 幂等建单 | `main` 跑 4 项演示测试后连续执行两次 `agent-workflow approve` | 4 项基线测试全过；GitLab 仅建 2 个 Issue（`GitLab Issue 1 · FIN-DEMO-01`、`GitLab Issue 2 · FIN-DEMO-02`），二次审批幂等复用零重复。 |
| 评论触发、异构 QA 与防重防自激 | 在 `GitLab Issue 1` 发 `/agent test profile=qa` 并连跑两次 `dispatch --once` | Claude `sonnet`（GLM-5.3-Flash）在候选 `d7102ed` 上通过 2 项固定 E2E 并自动回写报告与切换标签；二次轮询中触发评论返回 `duplicate`、工作流回写返回 `ignored`，QA 仅执行一次。 |
| 两段合并门禁与下游解锁 | `MR 1` 合并前后分别执行 `approve --merge` | 合并前返回 `ready_to_merge` 并保持 `AwaitingMerge`；MR 合并（`6282094`）后再确认转 `Done`，`GitLab Issue 1` 自动切 `stage:done`，下游 `GitLab Issue 2` 通过依赖检查解锁。 |
| 尚未现场实跑项 | — | MR 补推触发 `stale`、215 SSH 远端测试、GitLab CI Runner 与 `launchd` 定时轮询留待后续按需实测。 |

## V0.4a 实战深化与 Orca 原生闭环实测记录（阶段 2）

2026-12-09 ～ 2026-12-10（北京时间），隔离测试仓 [team/workflow-demo](https://gitlab.example.invalid/team/workflow-demo)（收尾后 `main` @ `19e4fd2`，全量 23/23 通过），框架分支 `codex/workflow-lightweight`（`06594d4`，`src/*/*.ts` 共 7,499 行，单元测试 `127` 条：通过 `126`、失败 `0`、默认跳过 `1` 条 opt-in live 冒烟）。

| 验证项 | 实测动作 | 结果 |
| --- | --- | --- |
| `FIN-DEMO-06` 快捷流与 Orca 双可见会话 | [GitLab Issue 5](https://gitlab.example.invalid/team/workflow-demo/-/issues/5) / `MR 5`（`1eb4ac0`） | 跑通 `bug_fix` 快捷流、Orca 规范子 Worktree 与 Dev/QA 双可见原生 Chat 闭环并收尾关闭。 |
| `FIN-DEMO-07` 完整 Feature 与结构化审计 | [GitLab Issue 6](https://gitlab.example.invalid/team/workflow-demo/-/issues/6) / `MR 6`（`077a5e2b`） | 锁定 `docs/plans/invoice-void.md` 基线 SHA，HTTP GitLab 推送建 MR，`codex:gpt-6.2-sol` 开发 + `claude:sonnet` 只读 QA、结构化中文审计摘要与合前检查、`approve --merge --close` 收尾（`stage:done`）。 |
| `FIN-DEMO-08` 自动返修、密封命令校验与 `stale` | [GitLab Issue 7](https://gitlab.example.invalid/team/workflow-demo/-/issues/7) / `MR 7`（`e5f5685f`） | 触发真实 `product_defect` 自动返修（`648632d2` → `FixingProduct` → `e05ebb31`），验证 `AC-3` 密封 `qa_supplement` `self-check` 命令强校验、`compound_tip` 提示；`MR 7` 补推 `d9a2ad22` 触发 `stale` 退回并通过 `resume` 重验关闭（`stage:done`）。 |
| `FIN-DEMO-09` Orca Bot 宿主配置与并发冲突恢复 | [GitLab Issue 8](https://gitlab.example.invalid/team/workflow-demo/-/issues/8) / `MR 8`（`a09897ad`） | 通过 `agent-workflow setup --orca-bot`（[templates/orca/bot-soul.md](../templates/orca/bot-soul.md) 托管块）配置 `sample-app` Bot 完成两轮交互对齐与交付（`docs/plans/health-check.md`）；并发 MR 冲突合并 `c836c195` 后全量 `stale` 重验关闭，`workflow-demo` `main` 23/23 通过。 |
| 阶段 2 结束时待实跑项 | — | `215` 真实 `SSHExecutor`（含 Playwright 证据回收）、`GitLabCIExecutor` Runner 现场运行、定时轮询（`launchd` / Orca `automations` 已按要求延后）、真模型 `test_defect` / `design_defect` 现场分支、原生 `zcode`。 |

## V0.4a 业务沙盒接入与 215 SSH 混跑实测记录（阶段 3）

2026-12-10（北京时间），独立业务沙盒仓 [team/sample-business-sandbox](https://gitlab.example.invalid/team/sample-business-sandbox)（`GitLab 项目 ID 58`，收尾后 `main` @ `00b280d8`；本机 Go `./utils/...` & `./middleware/...` 6 个有测包与 `test:dev:entry` 10/10 全部通过；原业务仓 `GitLab 项目 ID 55`、`Runner ID 2` 及 `215` 原目录零改动），框架分支 `codex/workflow-lightweight`（`c63ad84`，`src/*/*.ts` 共 7,495 行，单元测试 `129` 条：通过 `128`、失败 `0`、默认跳过 `1` 条 opt-in live 冒烟）。

| 验证项 | 实测动作 | 结果 |
| --- | --- | --- |
| 阶段 1：Dev/QA 双执行器分流与混跑单测 | `src/cli/workflows.ts` 拆分 `devExecutor`/`qaExecutor` 与拓扑提示；`npm run build && npm test` | 支持 `dev: local` + `qa: ssh` 自定义混跑及切回全本地还原；`129` 条单测中通过 `128`、失败 `0`、默认跳过 `1`。 |
| 阶段 2：沙盒全本地基线闭环（`SAMPLE-SBX-01`） | [GitLab Issue 1](https://gitlab.example.invalid/team/sample-business-sandbox/-/issues/1) / `MR 1`（`30147bee`） | 完成 `dev: local` + `qa: local` 全闭环：`codex:gpt-6.2-sol` 开发、`claude:sonnet` 触发 `go-unit` 密封补测、0 返修一次通过并合并关闭（`stage:done`）。 |
| 阶段 3：`215` 独立沙盒与 SSH 固定 E2E 冒烟 | `215` 部署 `/opt/qa-sandbox/agent-workflow-sandbox`；`agent-workflow run --profile qa --check fixed-e2e` | 通过独立只读 Deploy Token 与 `bin/verify` 完成远端校验（`run_id: 999df298`），`buildId: sample-sandbox-qa-1` 执行 Go + Node + Playwright `crm56/entry.spec.ts` `4 passed / 0 skipped`（总耗时 `50s`）。 |
| 阶段 3：`dev: local + qa: ssh` 混合交付闭环（`SAMPLE-SBX-02`） | [GitLab Issue 2](https://gitlab.example.invalid/team/sample-business-sandbox/-/issues/2) / `MR 2`（`00b280d8`） | `codex:gpt-6.2-sol` 在本机与 Orca 会话完成改动及 `self-check`（`local`），`claude:sonnet` 配合 `SSHExecutor` 在 `215` 完成 `fixed-e2e`（`63.8s`，`ssh` `qa-user@172.16.0.20`），0 返修一次通过；合并清理后 `stage:done`。 |
| 阶段 3 后续复验 | `GitLabCIExecutor` | 示例业务仓 已在 215 的专用 Runner 上实跑，见 [fw-v0.4.7 接入记录](plans/fw-v0.4.7.md#sample-app-215)。 |
| 其余待实跑项 | — | 定时轮询（`launchd` / Orca `automations` 已按要求延后）、真模型 `test_defect` / `design_defect` 现场分支、原生 `zcode`。 |
