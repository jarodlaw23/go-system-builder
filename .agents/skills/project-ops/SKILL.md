---
name: project-ops
description: 显式调用以用自然语言查询已登记的工作流运行，确认后执行审批、暂停、纠偏、续跑、提测或取消。
---

# 工作流运行操作

以当前项目目录为起点。先用 `agent-workflow runs --limit 10` 核对项目运行，按 `agent-workflow status --run ID` 确认阶段和候选提交。人工提交后用 `git rev-parse HEAD` 只读核对候选 SHA。目标不明确时向用户澄清，严禁猜测 `runId` 或 SHA。操作另一项目时附 `--project DIR`。

当用户要求“初始化当前项目工作流”时，可执行 `agent-workflow init . --minimal`，再用 `agent-workflow doctor --project .` 检查配置。

以下操作使用官方 `agent-workflow` CLI。执行任何审批、暂停、纠偏、续跑、提测、取消或合前核对前，必须先用一句话向用户确认具体动作与目标 `runId` 或 SHA，并等待明确答复。审批拆单时还须确认设计 SHA 与请求文件。

| 用户意图 | 命令 |
| --- | --- |
| 列出运行、查看状态 | `agent-workflow runs --limit 10` 或 `agent-workflow status --run ID` |
| 只读盘点运行残留、工作树与草稿引用 | `agent-workflow gc [--project DIR] [--json]`（严格只读，零删除） |
| 查看过程日志 | `agent-workflow logs --run ID -f` |
| 审批设计并拆单 | `agent-workflow approve --request FILE` |
| 暂停运行 | `agent-workflow pause --run ID` |
| 补充说明或纠偏 | `agent-workflow steer --run ID --message TEXT` 或 `agent-workflow steer --run ID --file PATH` |
| 续跑 | `agent-workflow resume --run ID` |
| 人工改完后提测 | `git rev-parse HEAD` 核对 SHA，再执行 `agent-workflow submit --run ID --commit SHA` |
| 取消运行 | `agent-workflow cancel --run ID` |
| 合前核对 | `agent-workflow approve --merge --run ID` |

运行中需要插话时，先按确认流程暂停，待 `status` 显示已暂停后再确认并提交纠偏。纠偏仅在下一次开发或修复执行时生效，仍经过静态门禁和独立 QA。遇到 `Fix blocked:` 暂停时，查看对应运行目录的 `fix-blocked.json`，核对阻塞原因、涉及文件与证据验证状态。追踪日志时可按 Ctrl+C 停止查看。

严禁手动编辑 `.agent-runtime/`，严禁擅自合并 MR。纠偏内容应省略凭据。仅汇报 CLI 已确认的实际状态、候选 SHA 和错误。
