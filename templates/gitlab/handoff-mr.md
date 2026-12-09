## 关联任务
Refs #<Issue 编号>

## 变更摘要
- **计划键**：`<plan_key>`
- **工作分支 → 目标分支**：`<work_branch>` → `<target_branch>`
- **最新完整 SHA**：`<40 位 candidate_sha>`
- **开发端**：`<host_label>` (`<hostname>`) / `<runtime:model>`
- **主要改动文件**：
  - `<path>`

## 自测与检查
- 自测命令 `<selfCheckCommand>` → `PASS`

## 合前检查（维护人确认）
- [ ] MR 最新提交 SHA 与独立测试报告 `PASS` 的 `candidate_sha` 完全一致
- [ ] 若合入更新触发了新提交，旧 QA 结论自动标 `stale` 并按新 SHA 复验
- [ ] 合并时保持勾选 **Delete source branch**；禁止写 `Closes #`，统一通过验收清单闭环
