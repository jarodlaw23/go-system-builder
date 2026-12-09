---
plan_key: "<稳定任务键，如 FIN-01>"
task_mode: dev_and_test
depth: feature
priority: p2
design_ref: "<设计文档路径#章节>"
spec_revision: "<40 位设计锁定 SHA>"
base_branch: main
target_branch: main
depends_on: []
write_paths: []
forbidden_paths: []
risks: []
work_branch: ""
candidate_sha: ""
mr_iid: null
last_dev_host: ""
last_dev_model: ""
last_test_host: ""
last_test_model: ""
retry_count: 0
---

## 任务目标
<!-- 说明要实现什么功能或修复什么缺陷，以及面向用户的可观察结果 -->

## 范围与约束
- **允许写入路径**：`src/...`、`tests/...`
- **禁止修改路径（物理红线）**：`<!-- 如有禁改核心账本/配置请填写 -->`
- **需保留的行为与兼容性**：`<接口、权限、历史数据约束>`

## 执行与测试环境
- **基线 → 目标分支**：`main` → `main`
- **测试执行拓扑**：`local`（本机隔离工作区）/ `ssh`（远端测试主机）/ `gitlab-ci`（远端 CI）
- **环境备注**：`<端口隔离、前置脚本、是否需要合入后环境复验>`

## 验收条件（Given / When / Then / Evidence）
- [ ] **AC-1**（必选）：给定……，当……，应当……；证据：……
- [ ] **AC-2**（必选）：回归与全量检查通过

/label ~"stage:ready-dev" ~"prio:p2" ~"type:feat"
