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

## 合前说明
- **SHA 与 QA 核对**：由 `agent-workflow approve --merge` 在合并前自动校验 MR 最新提交 SHA 与独立测试报告 `PASS` 的 `candidate_sha` 一致；若合入更新触发了新提交，旧 QA 结论自动标 `stale` 并按新 SHA 复验。
- **源分支与关单**：默认按项目配置决定合并后是否删除源分支（可在合并页面调整）；禁止写 `Closes #`，统一通过项目验收流程闭环。
