# fw-v0.4.17 · 移除 MR 描述中的纯展示复选框，消除虚假未完成任务计数

2026-12-16，FW-0417，基线 `4216fa3`（`fw-v0.4.16-rc.1`）。本轮仅做最小文案与模板修正，不改动 GitLab 项目合并保护设置、不新增讨论线程锁、不改动 `approve --merge` / `mergeHeadGate` / 静态门禁语义。

## 背景与根因

- `src/cli/workflows.ts` 生成 MR 描述时在 `## 合前检查（维护人确认）` 下写入了两行 Markdown 复选框（`- [ ]`），`templates/gitlab/handoff-mr.md` 亦保留三行静态 `- [ ]`。
- GitLab 会将描述中的 `- [ ]` 统计为 MR Tasks（例如 `0 of 2 tasks completed`），但 GitLab 原生并不会因为 `- [ ]` 未勾选而禁用 Merge 按钮；而 SHA 一致性实际已由 `agent-workflow approve --merge` 的 `mergeHeadGate` 在代码中强制核验，且合后验收发生在合并之后，导致已合并 MR 长期显示刺眼的 `0/2` 误导维护人。

## 范围与设计决定

1. **自动生成 MR 描述（`src/cli/workflows.ts`）**
   - 将原 `## 合前检查（维护人确认）` 与两行 `- [ ]` 替换为无任务复选框的普通说明区块：
     ```markdown
     ## 合前说明
     - **SHA 与 QA 核对**：由 `agent-workflow approve --merge` 在合并前自动校验 MR 最新提交 SHA 与独立测试报告 `PASS` 的 `candidate_sha` 一致（若有新提交将自动标 `stale` 并退回重验）。
     - **源分支与验收**：默认合并后<删除|保留>源分支，合并后按项目流程完成验收；实时 QA 结论见下方评论区。
     ```
   - 保持 `config.gitlab?.remove_source_branch === false ? '保留' : '删除'` 动态文案不变，不引入 `Closes #` 或 GitLab quick actions，不改变任何 MR 关联（`Refs #<id>`）或 `ensureMergeRequest` API 参数。

2. **静态 MR 模板对齐（`templates/gitlab/handoff-mr.md`）**
   - 将原 `## 合前检查（维护人确认）` 及三行 `- [ ]` 替换为与 `workflows.ts` 口径一致的 `## 合前说明` 普通列表：
     ```markdown
     ## 合前说明
     - **SHA 与 QA 核对**：由 `agent-workflow approve --merge` 在合并前自动校验 MR 最新提交 SHA 与独立测试报告 `PASS` 的 `candidate_sha` 一致；若合入更新触发了新提交，旧 QA 结论自动标 `stale` 并按新 SHA 复验。
     - **源分支与关单**：默认按项目配置决定合并后是否删除源分支（可在合并页面调整）；禁止写 `Closes #`，统一通过项目验收流程闭环。
     ```
   - 模板其他章节（关联任务、变更摘要、自测与检查）与 Issue 模板（`dev-task.md`、`test-only-task.md`）保持不变。

3. **回归测试（`tests/gitlab-board-and-automr.test.ts`）**
   - 在不删除、不跳过、不弱化任何既有断言的前提下，补充自动化测试验证：
     - 自动创建的 MR 描述包含 `## 合前说明`、不含 Markdown 任务复选框（`/^\s*-\s*\[[ xX]\]/m`）；
     - 默认（`remove_source_branch` 未设置）显示 `默认合并后删除源分支`，显式设置 `remove_source_branch: false` 时显示 `默认合并后保留源分支`（且 `remove_source_branch` API 参数仍为 `false`）；
     - `templates/gitlab/handoff-mr.md` 包含 `## 合前说明` 且不含 Markdown 任务复选框（`/^\s*-\s*\[[ xX]\]/m`）。

4. **版本与索引同步（`package.json`、`package-lock.json`、`README.md`、`docs/README.md`）**
   - 版本号升至 `0.4.17-rc.1`；同步更新 `README.md` 本轮候选版本号与 `docs/README.md` 版本范围和变更表（标注 `本地候选`，待人工确认发布后再打标签推送）。零项目名、零内网 IP、零敏感词硬编码。

## 不在范围内

- 不修改 `src/engine/gates.ts`、`src/cli/lifecycle.ts`、`src/integrations/gitlab.ts`、`contracts/`。
- 不修改 GitLab 项目合并保护设置，不新增讨论线程门禁。
- 不修改 Issue 描述里的 AC 复选框（`gitlab.ts`、`dev-task.md`、`test-only-task.md`）。

## 兼容与回退

- 100% 向后兼容既有配置、`approve --merge` 校验与所有静态门禁；回退直接切回 `fw-v0.4.16-rc.1` 标签或安装包。

## 验收条件（AC）

- **AC1（必选 · `fixed-e2e`）**：`src/cli/workflows.ts` 生成的 MR 描述以 `## 合前说明` 普通列表替代原 `- [ ]` 复选框（不含 `/^\s*-\s*\[[ xX]\]/m`），保留 `Refs #<id>` 且不含 `Closes #`；默认配置显示 `默认合并后删除源分支`，`remove_source_branch: false` 时显示 `默认合并后保留源分支` 且 `ensureMergeRequest` 传参保持一致；`templates/gitlab/handoff-mr.md` 同步为 `## 合前说明` 且不含 Markdown 任务复选框。
- **AC2（必选 · `self-check` & `fixed-e2e`）**：版本号升至 `0.4.17-rc.1`，`README.md` 与 `docs/README.md` 同步且无任何项目/内网/敏感硬编码；`npm run build` 与全量 `npm test` 通过且无删测或弱化断言。

## 实施与验收记录

- **交付与独立验收**：基于基线 `4216fa3`（设计锁 `9d85920`），由锁定调度器（`fw-v0.4.16-rc.1`，运行 `483dc2c1-7aaf-48c7-9451-a031ca0e2b79`）在隔离工作树完成开发（`gpt-6.2-sol`，候选 `6f7317f`）与严格只读独立 QA（`claude` / `glm-5.4`，仅暴露 `Read/Glob/Grep`），首轮零返修通过（`AwaitingMerge` → `Done` / `qa: "passed"`）。
- **回归验证**：锁定 `self-check`（`npm run build`）与 `fixed-e2e`（`npm run build && npm test`）均退出 `0`（239 项中 238 项通过、0 失败、1 项默认跳过的 opt-in 真实 CLI 冒烟）。
- **边界说明**：未修改 GitLab 项目合并保护设置，未新增讨论线程锁；存量已合并或未再交付的 MR 不会回填，仅新创建或后续重新交付的 MR 采用 `## 合前说明`。
