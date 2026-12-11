# 项目工作约定

- 从用户目标和可观察的验收条件出发。按需读取现有 README、文档导航（`docs/README.md`）、`docs/architecture/`、`docs/design/`、接口定义和相关测试。现行行为以代码和验证为据，变更目标以用户确认的需求、Issue 或计划为据。
- 目标、验收或对外承诺发生实质变化时，先更新原任务中的决定，再复验受影响的部分。
- 涉及公共接口、权限、迁移或历史数据时，实施前在同一计划里写清必须保留的行为，以及适用的兼容和恢复要求。具体字段、架构与发布规则由业务项目维护。
- 使用项目已有的实现、测试入口和安全控制。保护用户已有改动、凭据和真实数据。写入、网络、发布等操作遵守当前宿主权限和项目授权。
- 普通功能由当前执行者负责相关界面、接口、权限、数据和反馈的整体结果。根据范围选择验证；确需并行时先明确写入范围、共享接口和整合责任，隔离工作区、服务和产物。
- 当用户提出功能开发、需求讨论（brainstorm）、缺陷修复或工作流进度/操作请求且未指定其他入口时，默认按 [总控编排](.agents/skills/project-orchestrator/SKILL.md) 推进：先对齐方案与改动边界，获用户确认后再经 `agent-workflow` 确定性门禁调度开发、测试与返修，严禁绕过门禁直接代改业务代码或自审通过。单阶段显式调用仍可使用 [设计](.agents/skills/project-design/SKILL.md)、[开发](.agents/skills/project-dev/SKILL.md)、[修复](.agents/skills/project-fix/SKILL.md)、[测试](.agents/skills/project-test/SKILL.md) 或 [审查](.agents/skills/project-review/SKILL.md)。其他请求按实际范围直接处理，只读取本次需要的正文。
- 小任务在现有 Issue 或回复中记录结果。范围大、需要交接或有关键决策时，使用一份 [实施计划](templates/implementation-plan.md)。交接写清仓库、分支、提交或可取得的未提交改动、验收、命令、环境、实际结果和下一步。区分通过、失败、跳过和未执行。
