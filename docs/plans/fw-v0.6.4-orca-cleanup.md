# fw-v0.6.4-orca-cleanup · 合并收尾时补齐 `rework`/`reverify`/关联修复的 Orca 子 Worktree 自动清理

2026-12-28。基线 `7114783987142098ba8cfd6994eb4eca4cdeadd1`（`fw-v0.6.4`）。修复 HKBCS 实际运行中暴露的 2 处精确 Orca 子 Worktree 清理遗漏，不改版本、依赖、契约或既有测试文件。

## 根因与修复边界

1. **`src/integrations/orca.ts`（`finalizeOrcaRun`）**：
   - 根因：首轮运行创建 Orca 子 Worktree 时在其 `orca-bridge.json` 中记录 `taskWorktreeOwned: true`，但派生出的 `rework` / `reverify` 新运行复用该子 Worktree 时写入 `taskWorktreeOwned: false`（或在主树终端模式下不含 `taskWorktreePath`）。最终合入的是新运行，`finalizeOrcaRun` 仅检查当前运行的 `saved?.taskWorktreeOwned === true`，导致子 Worktree 永远残留。
   - 修复：在 `finalizeOrcaRun` 内增加精简的谱系归属解析：
     - 若当前运行自身 `orca-bridge.json` 已有 `taskWorktreeOwned === true && taskWorktreePath`，沿用现行逻辑直接清理；
     - 若当前运行为 `finalStatus === 'completed'`（已完成合并收尾）且自身未标记 `taskWorktreeOwned: true`，则沿谱系（`state.reverifyFromRunId` 与 `local-recipe.json` 中的 `recipe.reworkOrigin`，带 `visited` 防环集合与 `isSafeId` 校验）向上查找首个 `orca-bridge.json` 标记 `taskWorktreeOwned === true && typeof taskWorktreePath === 'string' && taskWorktreePath.length > 0` 的祖先运行；若当前运行记录了自身的 `taskWorktreePath`（`preferredPath`），仅当祖先的 `taskWorktreePath === preferredPath` 时才继承清理（避免误删外部独立工作树）；若当前运行未记录 `taskWorktreePath`，则继承该祖先的 `taskWorktreePath`。
     - 安全底线：`finalStatus === 'todo'`（取消单次 `reverify`/`rework` 运行）时**绝不继承祖先归属**，只允许清理当前运行自身拥有的子 Worktree，避免取消复验误删父运行的活跃工作树；保留既有 `process.env.AGENT_WORKFLOW_ORCA_MODE !== 'bridge'` 守卫与 `registeredSecondary` 二次校验。
2. **`src/cli/linked-repair.ts`（`linkedRepair`）**：
   - 根因：关联修复通过 `approve --merge --run CHILD --repair-of PARENT --execute` 合回父分支并置 `stage:repair-landed` / `Done` 后，未调用 `finalizeOrcaRun`，导致所有关联修复单的 Orca 子 Worktree 均无法自动清除。
   - 修复：在 `linkedRepair` 确认合回落地、写入 `journal.landed`、`stage:repair-landed` 与子运行 `Done` 状态之后，调用 `await finalizeOrcaRun(repo, child.store, childId, pair.child.plan, 'completed')`（`preview` 及未确认落地路径绝不调用）。
3. **`tests/orca-cleanup-lineage.test.ts`（新增行为回归，零改动既有测试）**：
   - 覆盖 `rework` 复用子工作树及主终端无 `taskWorktreePath` 时的继承清理；
   - 覆盖多跳 `reverify` 在 `completed` 时继承清理、但在 `todo`（取消）时绝不误删祖先工作树；
   - 覆盖外部非框架自有工作树（无任何祖先 `taskWorktreeOwned: true`）与环状 `reverifyFromRunId` 的安全不删除、不死循环；
   - 覆盖 `linkedRepair` 在 `preview` 零清理、在 `--execute` 落地后触发 `orca worktree rm --force --delete-branch`（含 `reverify` 子单继承清理）。

## 允许写入与禁改范围

- **`write_paths`**：`src/integrations/orca.ts`、`src/cli/linked-repair.ts`、`tests/orca-cleanup-lineage.test.ts`
- **`forbidden_paths`**：`package.json`、`package-lock.json`、`contracts/`、`docs/plans/`、`.agents/`、`.claude/`、`examples/`、`templates/`、`tools/`、`tests/orca-bridge.test.ts`、`tests/gitlab-board-and-automr.test.ts`

## 验收条件（`plan_key: fw-orca-cleanup-fix`）

- **AC-1 (`self-check`)**：隔离构建 `fw-v0.6.4`、版本/依赖/契约零变更，定向运行 `tests/orca-cleanup-lineage.test.ts`、`tests/orca-bridge.test.ts`、`tests/v064-finalize-guards.test.ts` 全部通过、退出码 0、零失败零跳过。
- **AC-2 (`fixed-e2e`)**：全量离线回归套件（554 项 `7114783` 基线用例全部保留 + 新增 `tests/orca-cleanup-lineage.test.ts` ≥ 3 项，总计 ≥ 557 项）零失败零取消，仅保留默认跳过 1 项真实 Codex/Claude 联调，退出码 0。
