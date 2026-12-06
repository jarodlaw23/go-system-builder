---
plan_key: "<关联开发任务的稳定设计任务键>"
spec_revision: "<批准设计提交的 40 位 Git SHA>"
candidate_sha: "<MR 候选的 40 位 Git SHA>"
request_id: "<唯一 TestRequest ID>"
---

# 候选交接

Refs #<Issue 编号>

- 行为变化、受影响范围和需保留的行为：`<体验、接口、权限、数据>`。
- 设计路径及章节、目标分支、最小写边界：`<填写>`。
- 开发实际 `runtime / model / host`：`<填写>`。
- 静态门禁、开发自测、CI 或 SSH 固定测试：`<命令、环境、退出码与证据版本>`。
- 远端 `client_request_id`、适用的 `pipeline_id / job_id` 及已脱敏的证据入口：`<填写或说明未执行>`。

## QA 与合并

- 独立 QA 实际 `runtime / model / host`、被测 SHA、逐条 AC 归属及客观证据：`<填写>`。
- 结论、阻塞或剩余风险：`<填写>`。仅在验收通过后填 `passed_qa_sha`。
- 合前人工核对当前 `MR.head_sha == passed_qa_sha`。若 HEAD 更新，将旧结论标为 `stale`，以新 SHA 重过静态门禁和验收。
