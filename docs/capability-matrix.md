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

2026-12-08（北京时间），隔离测试仓 `http://172.16.88.152:9999/hkbcs/workflow-demo`，框架基线 `fdada3b`（`allow_insecure_http: true`，触发白名单用户 `jarod.luo`）。

| 验证项 | 实测动作 | 结果 |
| --- | --- | --- |
| 基线测试与 `plan_key` 幂等建单 | `main` 跑 4 项演示测试后连续执行两次 `agent-workflow approve` | 4 项基线测试全过；GitLab 仅建 2 个 Issue（`#1 FIN-DEMO-01`、`#2 FIN-DEMO-02`），二次审批幂等复用零重复。 |
| 评论触发、异构 QA 与防重防自激 | 在 `#1` 发 `/agent test profile=qa` 并连跑两次 `dispatch --once` | Claude `sonnet`（GLM-5.3-Flash）在候选 `d7102ed` 上通过 2 项固定 E2E 并自动回写报告与切换标签；二次轮询中触发评论返回 `duplicate`、工作流回写返回 `ignored`，QA 仅执行一次。 |
| 两段合并门禁与下游解锁 | MR `!1` 合并前后分别执行 `approve --merge` | 合并前返回 `ready_to_merge` 并保持 `AwaitingMerge`；MR 合并（`6282094`）后再确认转 `Done`，`#1` 自动切 `stage:done`，下游 `#2` 通过依赖检查解锁。 |
| 尚未现场实跑项 | — | MR 补推触发 `stale`、215 SSH 远端测试、GitLab CI Runner 与 `launchd` 定时轮询留待后续按需实测。 |
