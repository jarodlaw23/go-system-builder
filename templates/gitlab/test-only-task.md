---
plan_key: "<稳定任务键，如 QA-01>"
task_mode: test_only
depth: quick_change
priority: p2
design_ref: "<设计文档路径#章节>"
spec_revision: "<40 位设计锁定 SHA>"
base_branch: main
target_branch: main
depends_on: []
write_paths: []
forbidden_paths: []
risks: []
work_branch: "<待测分支名>"
candidate_sha: "<待测完整 40 位 SHA>"
mr_iid: null
last_dev_host: "<如来自开发机，填写以触发异构回避>"
last_dev_model: ""
last_test_host: ""
last_test_model: ""
retry_count: 0
---

## 验证目标
<!-- 说明要独立验证的提交、功能范围、回归套件或排查结论 -->

## 范围与约束
- **允许写入路径**：`无（纯只读独立验收单）`
- **核对前提**：`git rev-parse HEAD` 与 `candidate_sha` 完全一致，执行端与开发端满足异构要求

## 执行与测试环境
- **测试执行拓扑**：`local`（本机隔离副本）/ `ssh`（远端测试主机）/ `gitlab-ci`（远端 CI）
- **执行命令与前提**：`<如 npm test / go -C server test ./... / Playwright>`

## 验收条件（Given / When / Then / Evidence）
- [ ] **AC-1**（必选）：核对 `HEAD == candidate_sha` 且所有指定回归用例全部通过；证据：……
- [ ] **AC-2**（必选）：提交包含执行位置、实际命令与分项表格的独立测试报告

/label ~"stage:ready-test" ~"prio:p2" ~"type:test-only"
