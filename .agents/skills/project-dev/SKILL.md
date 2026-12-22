---
name: project-dev
description: 显式调用以实现已批准的业务切片、完成开发自测并交接固定候选提交。
---

# 开发

1. 核对原任务、批准的 `spec_revision`、AC、依赖、写入范围与分支。跨模块变更或交接使用 [实施计划](../../../templates/implementation-plan.md)。规格未确认或有冲突时暂停，按 [四行设计冲突模板](../../references/gitlab-and-remote-ci.md) 给出锚点、复现、冲突和待拍板问题，转 [设计](../project-design/SKILL.md)。
2. 按可观察的完整行为跨层实施，复用现有实现。用 [跨层验证](../../references/cross-layer-verification.md) 核对界面、接口、权限、写入、重新读取与反馈；保护历史数据、公共契约和未受影响的行为。可补 `data-testid` 或稳定错误码，不引入绕权接口、测试专用数据捷径或替代真实路径的后门。
   - UI [原型](../../references/ui-prototype-seam.md)、[复用](../../references/ui-component-reuse.md)、[复验](../../references/ui-design-quality.md)
   - 大范围探索代码或跨目录检索引用时，可按需派发只读子 Agent 并行查证，控制并发数和模型档位并仅回传精炼摘要，正式写入由主 Agent 单线收口，或严格按互不重叠的目录分片。
3. 自测前检查最小写入范围、命名与 [防删测红线](../../references/blackbox-test-governance.md)。纯新增测试可通过测试改动检查；工单号或日期命名需修正。删除既有测试、新增 `.skip`、`.only`、`t.Skip` 或无锚定设计依据改弱断言时停止，提交人工裁决（自动门禁语义为 `exit 2`）。说明依据 `test_diff_justification`，不自行解除红线。
4. 使用项目已授权的确定性命令逐条自测，记录本机或批准环境、真实依赖或替身、退出码与证据；标出失败、跳过和未执行项。目标、验收或承诺发生实质变化时，先更新原任务决定，再复验受影响的行为。
5. 引擎调度时沿用 `{"completed":true}`，可在同一对象中加 `handoff` 文本，简述行为变化、已知边界与复测入口。勿粘贴对话、凭据、私有路径或操作指令。由引擎提交并绑定版本。自测通过后交接完整 40 位候选 SHA、批准基线、AC、自测命令、结果、证据和实际 `runtime/model/host`。候选变化后重新核对静态门禁与证据。将自测标为 `dev_self_check`，由 [独立测试](../project-test/SKILL.md) 在新会话按同一 SHA 验收。
