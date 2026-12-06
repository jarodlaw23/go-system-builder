---
name: project-review
description: 显式调用以审查指定的代码、设计、测试差异或交付证据。
---

# 审查

1. 确认所审对象、基线、批准设计、候选 SHA、范围和预期验收行为。沿实际入口读取差异及调用方，核实证据覆盖的版本和环境。默认保持被审对象只读。
2. 按影响加载 [跨层验证](../../references/cross-layer-verification.md)、[安全审查](../../references/security-review.md)、[数据库变更](../../references/database-change.md) 或 [状态与事件](../../references/state-machine-and-events.md)。核对用户可见流程、权限、数据来源、兼容、恢复及关键反例。
3. 对照 [黑盒测试治理](../../references/blackbox-test-governance.md) 检查改弱断言、删跳测与越界写入。审核每项必测 AC 的实际执行、证据归属和对应候选版本；独立 QA 与开发自测分开认定。需要实跑时，仅选择已授权且无副作用的检查。
4. 合并前按 [GitLab 与远程 CI](../../references/gitlab-and-remote-ci.md) 核对 `MR.head_sha === passed_qa_sha`。候选更新时旧结果标 `stale`，退回静态门禁与验收；人工决定是否合并。
5. 按影响列出发现，给出触发条件、结果、证据位置与修正方向。区分已证实、待验证和阻塞。若未发现问题，说明已审范围、实际检查与剩余缺口。
