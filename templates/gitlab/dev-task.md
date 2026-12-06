---
plan_key: "<稳定设计任务键>"
spec_revision: "<批准设计提交的 40 位 Git SHA>"
depth: "<批准的设计深度>"
risks: []
depends_on: []
write_paths: []
---

# 开发任务

- 设计基线：`<仓库相对路径#章节>`，人工审批记录：`<链接或编号>`。
- 草稿使用 `stage:backlog`。审批锁定 `spec_revision` 后按 `plan_key` 更新或创建同一 Issue，前置任务完成才允许领取。
- 用户目标与可观察结果：`<用户动作、结果和适用范围>`。
- 可写文件、兼容承诺与恢复要求：`<最小范围及需保留行为>`。

| AC 编号 | 优先级 | 前置条件与操作 | 预期结果 | 计划验证 |
| --- | --- | --- | --- | --- |
| AC-01 | 必测 | <条件与动作> | <可观察结果> | <单元、接口或端到端用例> |

## 提测所需证据

1. 记录仓库、Issue、候选分支和完整 `candidate_sha`，以及实际开发 `runtime / model / host`。
2. 对候选 SHA 执行静态门禁和开发自测。逐项记录命令、环境、退出码、AC 对应证据和未执行项。
3. 补齐同一 SHA 的隔离环境身份、固定 CI/SSH 证据与唯一 `request_id`。自动派发前写入 `client_request_id`，回收证据时绑定远端 Job 身份。
4. `submit` 和授权的 `/agent test profile=<白名单 Profile>` 共用同一 TestRequest。领取一次并记录，已有领取或执行时复用或等待原请求。
