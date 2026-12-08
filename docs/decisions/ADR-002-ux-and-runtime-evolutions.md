# ADR-002 交互总控、简写配置与运行期演进

状态为已定稿，作为 [ADR-001](ADR-001-core-decisions.md) 的增量演进记录，不修改原始 `ADR-001` 与 v3.0 终审基线的历史追溯性。现行实测状态见[能力矩阵](../capability-matrix.md)。

| 演进编号 | 主题 | 定稿决策与边界 |
| --- | --- | --- |
| **13** | **三层交互模型与统一总控入口** | 在底层 `Layer A`（8 套双宿主 Skill 与 9 份短参考）与 `Layer B`（`agent-workflow` 确定性引擎）之上引入统一对话总控层：`AGENTS.md` 默认把需求开发、Brainstorm、缺陷修复与进度控制路由至 `project-orchestrator`（另配 `project-ops` 供显式状态操作）。总控分流“新功能/设计对齐”与“`bug_fix` 快捷流”，面向用户以纯人话汇报，同时严禁绕过引擎门禁代改业务代码或自审 QA。 |
| **14** | **两层配置与 10 行简写语法糖** | 保留完整六维配置模型不变，增加一层“全局 `setup --dev RUNTIME:MODEL --qa RUNTIME:MODEL --auto-fix` 默认配置 + 项目 10 行简写（`dev` / `qa` / `fix` / `checks`）”。`loader` 在内存执行 `expandShorthand` 自动补全内置运行时、局部环境身份探针、`dev-write` 与独立 QA 强制 `qa-readonly` 并支持单字段继承全局配置，随后仍必须通过完整的六维 JSON Schema 与交叉引用校验，严禁在简写层弱化任何安全检查。 |
| **15** | **运行透明化、可编辑暂停与纠偏隔离** | 原生流式输出经脱敏与长度截断后写入 `transcript.jsonl`（单次运行上限 2 MiB），提供 `runs` / `logs -f` 只读观测。`pause` 保留开发或修复 worktree 中的未提交草稿；`steer` 将最多 8 KiB 的纠偏指令独立落盘并在 `resume` 时注入提示词，**不修改审批时的 `config_hash`**；独立 QA 阶段在编排层与适配器双层硬禁 `persist_session` 且禁止插话；续跑与人工 `submit` 仍强制重过 `StaticGating`。 |
| **16** | **内网私网 GitLab 与两段合前确认** | GitLab 与 GitLab CI 端点新增显式 `allow_insecure_http: true` 开关，仅允许指向 RFC1918 私网 IPv4（`10.*`、`172.16-31.*`、`192.168.*`）的公司内网地址，公网明文 `http://` 仍被拒绝，且非回环主机仍强校验 `token_env` 隔离。无 GitLab 且省略 `mergeRef` 时，本地合前确认核对运行专用引用 `refs/agent-workflow/runs/<runId>`；启用 GitLab 时 `approve --merge` 区分 `ready_to_merge`（MR 尚未合并，保持 `AwaitingMerge` 与下游锁定）与 `merged`（转 `Done`、切 `stage:done` 并解锁下游）。 |
| **17** | **核心代码体量护栏同步调整** | 在吸收运维控制（`runs`/`logs`/`pause`/`steer`/`persist_session`）、QA 信封修复、7 项交付前安全硬化、简化 `setup`/`init --minimal` 与简写配置扩展后，`src/` 非测试 TypeScript 代码体量上限由 `≤ 5,000 行` 上调为 **`≤ 6,000 物理行`**（当前 `5,800` 行）。运行期外部依赖继续严控为纯 JS 的 `ajv`、`ajv-formats`、`yaml` 三项，零新增运行期依赖。 |
