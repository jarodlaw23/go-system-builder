# 通用多 Agent 工作流

V0.0 提供可在 Codex 和 Claude Code 中手动调用的 Layer A。项目共用 [AGENTS.md](AGENTS.md)，工作方法集中在 [Skill 正文](.agents/skills/)，专题内容按需读[短参考](.agents/references/)，Claude Code 通过 [CLAUDE.md](CLAUDE.md) 与[薄入口](.claude/skills/) 使用同一套方法。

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

## 文档和里程碑

- [现行执行计划](docs/plans/active-v0-execution-plan.md)列出各阶段规格与硬验收。[架构蓝图](docs/architecture/framework-blueprint.md)包含数据流与时序图，[核心决策](docs/decisions/ADR-001-core-decisions.md)记录定稿取舍。
- [能力矩阵](docs/capability-matrix.md)区分本机只读实测与待验证的能力。全局安装 Layer B、`agent-workflow init/sync` 和自动调度按后续阶段完成。V0.0 从手工接入开始。
- [原始终审](docs/plans/2026-12-06-final-execution-plan-v3.md)与[历史草案](docs/plans/archive/)供追溯。旧框架在 `upstream-v0.3.2-workflow` 的 `0bea691fade6bd7dfccbb543dd26dfb14f57d854` 历史提交中备查。

宿主文档见 [Codex Skills](https://developers.openai.com/codex/skills) 和 [Claude Code Skills](https://code.claude.com/docs/en/skills)。
