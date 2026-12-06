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
