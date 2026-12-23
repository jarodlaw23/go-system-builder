# FW-0423：设计冲突暂停（`PausedDesign`）原地增量续修与一致性闭环

2026-12-23 · `go-system-builder` · 分支 `codex/workflow-lightweight` · 目标：消除 `PausedDesign` 修订设计后丢弃既有候选代码、从零重写、闭包基线错位与返修预算残留 4 类工程风险，在不弱化任何静态红线与独立 QA 门禁的前提下支持原地增量补修。

## 1. 现状核对与四态边界

- **confirmed（已核实源码缺陷）**：
  1. **闭包 `baseSha` 错位**：[lifecycle.ts](../../src/cli/lifecycle.ts) 在 `PausedDesign -> ReadyForDev` 续跑时，先以旧 `saved.recipe.baseSha`（`oldBaseSha`）调用 `deliveryRecipe(...)`，随后才改写 `input.baseSha = input.approval.specRevision`；但 `deliveryRecipe` 内部闭包的 `baseSha`（用于 `assembleStageContext` 计算 QA `candidate_audit` Diff、`afterSelfCheck` 统计变更与写回 `local-recipe.json` / GitLab `base_sha`）仍停在 `oldBaseSha`。
  2. **既有候选改动被丢弃**：[runner-delivery.ts](../../src/engine/runner-delivery.ts) 在 `resume === 'ReadyForDev'` 时直接从空白 `newBaseSha` 检出工作树，丢弃上一轮已实现的 `oldBaseSha..oldCandidateSha` 全部代码，迫使开发者重新编写数十个文件。
  3. **开发阶段缺少设计冲突上下文**：`PausedDesign -> ReadyForDev` 进入 `stage: 'develop'`，但 `develop` 既拿不到上一轮 `design-conflict.md` / `result.json` 的冲突摘要，也不知道工作区继承的 WIP 来源。
  4. **返修预算残留**：[state-machine.ts](../../src/engine/state-machine.ts) 在 `PausedDesign -> ReadyForDev` 合法转移时未重置 `productFixes / testFixes / selfFixes`，若上一轮废设计已耗尽预算，修订新设计后首轮正常返修即误触发预算熔断。
- **assumed（环境约束假设）**：本机与 Linux 均使用 Git ≥ 2.38（支持 `git merge-tree --write-tree --no-messages <branch1> <branch2>`，**不依赖** Git 2.40+ 才引入的 `--merge-base` 参数）；当 `oldBaseSha` 不是 `newBaseSha` 祖先时，改用无损二进制补丁预检迁移。
- **open**：无（设计冲突后“原地增量继承 + 保留完整静态门禁与独立 QA 重验”已由用户确认）。
- **out_of_scope（严禁触碰）**：不修改 `src/engine/gates.ts` 与 `src/integrations/gitlab.ts`（保护主工作区既有未提交差异）；不修改 `.agents/`、`.claude/`、`contracts/`、`package.json`；不改动 `test_only` / `verificationOnly` 拒绝从 `PausedDesign` 直接 `resume` 的既有契约；不修改业务项目 `hkbcs` 配置与本机全局 CLI 安装。
  - **已知 `gitlab.ts` 边界留痕**：因本单禁改 `src/integrations/gitlab.ts`，通过在 `edit-handoff-${sha}.json` 写入 `previousSha: ctx.designResume?.priorCandidateSha ?? ctx.candidateSha`，已覆盖 GitLab 模式下修订后停在 `StaticGating` / `SelfChecking` 再 `resume`/`submit` 的 `checkHead()` 兼容；若 GitLab 模式下修订后恰停在 `Developing` 或 `PausedRedline` 再二次 `resume`，其 `beforeEdit` 扩展留待 `gitlab.ts` 未提交变更落地后另单补齐。

## 2. 详细修复方案

### 2.1 统一 `PausedDesign -> ReadyForDev` 的新基线、堆叠安全与命令刷新（`src/cli/lifecycle.ts`）

- 在 `lifecycle.ts` 的 `resume()` 中，调用 `deliveryRecipe(repo, config, recipe)` **之前**：
  - 若 `state.stage === 'PausedDesign' && resumeStage === 'ReadyForDev'`：
    - 先检查 `saved.recipe.verificationOnly` 或旧 `delivery-input.json` 中 `task.task_mode === 'test_only'`，保持既有拒绝报错（`Verification-only design changed...`）不变；
    - 通过 `backend.assertReady(saved.recipe.planKey)` 读取最新已批准任务 `approved`；若 `approved.task.task_mode === 'test_only'` 同样在写状态前拒绝报错；
    - 若 `approved.approval.specRevision === state.specRevision`，提前抛出 `'A revised approved design is required'`；
    - **堆叠 MR 安全防分裂检查**：若 `saved.recipe.finalTargetBranch && saved.recipe.targetBranch && saved.recipe.targetBranch !== saved.recipe.finalTargetBranch`（堆叠子任务）：
      - 校验 `saved.recipe.baseSha` 是否已是 `approved.approval.specRevision` 的祖先（即上游分支已并入最终目标分支）：若是，则同步将 `recipe.targetBranch = saved.recipe.finalTargetBranch`、`recipe.baseBranch = config.gitlab?.base_branch ?? saved.recipe.finalTargetBranch`（并在 GitLab 模式下若存在 `saved.recipe.mrIid` 先调用 `backend.retargetMergeRequest(saved.recipe.mrIid, saved.recipe.finalTargetBranch)`）；
      - 若上游尚未合并，失败关闭抛出明确错误（要求先合入上游分支或重新起堆叠交付，禁止静默切基线导致 MR 差异反向回滚上游改动）；
    - **刷新修订任务声明的新检查命令**：调用 `deriveDeliveryRecipe(config, saved.recipe.planKey, { task: approved.task })`，将新版 `task.acceptance` 声明的必检/补测命令与 `saved.recipe` 原有命令取去重并集更新至 `fixedCheckCommands` / `supplementCommands`；
    - 构造 `recipe = { ...saved.recipe, baseSha: approved.approval.specRevision, targetBranch, baseBranch, fixedCheckCommands, supplementCommands, candidateSha: values.commit, developer }` 后再调用 `deliveryRecipe(repo, config, recipe)`，确保 `input.baseSha`、`recipe.baseSha`、QA `candidate_audit`、MR 交接与 `local-recipe.json` 全链路统一锚定 `newBaseSha = approved.approval.specRevision`。
- 保持 `withDeliveryLease` 在 GitLab 模式下的既有校验不破坏：调用 `withDeliveryLease` 时仍传入绑定旧 MR/分支的 `saved.recipe`（仅在 lease 内部构造新 `recipe`）。

### 2.2 修订设计后原地无损继承旧候选代码（`src/integrations/git.ts` + `src/engine/runner-delivery.ts`）

- 在 `src/integrations/git.ts` 新增确定性辅助函数：
  - `isAncestor(repo, ancestor, descendant, options?)`：执行 `git merge-base --is-ancestor`，退出 `0` 返回 `true`，退出 `1` 返回 `false`，其余错误（含 `AbortError` / 退出 `128`）继续抛出。
  - `carryOverDeltaToWorktree(repo, cwd, options: { oldBaseSha, oldCandidateSha, newBaseSha, designFile?, signal? })`：
    - 规范化 `designFile`：去除 `#anchor`、去除前导 `./`，若包含 `..` / `\` / `\0` 则拒绝；所有涉及 `designFile` 的 Git pathspec 一律使用 `-- :(literal)${designFile}`。
    - 前置检查：`isSha(oldBaseSha) && isSha(oldCandidateSha) && isSha(newBaseSha)`、`oldBaseSha !== oldCandidateSha`、且 `isAncestor(repo, oldBaseSha, oldCandidateSha)` 为 `true`；否则返回 `{ status: 'none' }`。
    - 使用既有 `gitDiffEntries(repo, oldBaseSha, oldCandidateSha)` 检查变更文件清单：若为空返回 `{ status: 'none' }`；若包含 `designFile` 返回 `{ status: 'skipped_design_touch' }`（严禁旧候选触碰新修订设计文档）；检查 `git diff --raw --no-renames --ignore-submodules=none` 是否含 `160000`（submodule/gitlink），若含则安全返回 `{ status: 'conflict' }`（交由干净基线重开）。
    - **路径 A（`isAncestor(repo, oldBaseSha, newBaseSha)` 为 `true`）**：
      - 在 `repo` 执行纯内存三方合并 `git merge-tree --write-tree --no-messages <newBaseSha>^{commit} <oldCandidateSha>^{commit}`（不触碰主工作区与索引，兼容 Git 2.38/2.39+）；
      - **仅**当 `!signal?.aborted` 且退出码严格等于 `1`（合并冲突）时返回 `{ status: 'conflict' }`；退出 `128`、对象损坏或 `AbortError` 一律继续上抛；
      - 退出 `0` 时解析首行 40 位 `treeSha`（校验 `isSha`）；在 `cwd` 执行 `git read-tree --reset -u <treeSha>` 随后 `git reset`（mixed reset 到 `HEAD = newBaseSha`）。
    - **路径 B（`oldBaseSha` 不是 `newBaseSha` 的祖先，如设计提交被 amend/rebase）**：
      - 以原始 `Buffer`（绕开 UTF-8 强解码，且上限 `16 MiB`，超限返回 `{ status: 'conflict' }`）执行：
        `git -c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.relative=false diff --binary --full-index --no-ext-diff --no-textconv --no-renames --ignore-submodules=none --src-prefix=a/ --dst-prefix=b/ <oldBaseSha>^{commit} <oldCandidateSha>^{commit} --`；
      - 若输出为空 Buffer 返回 `{ status: 'none' }`；
      - 通过 `spawn` 管道喂入补丁（**提前绑定 `child.stdin.on('error', () => {})` 防止 `EPIPE` 崩溃**）：先在 `cwd` 执行 `git apply --whitespace=nowarn --check -` 零副作用预检；预检失败返回 `{ status: 'conflict' }` 且保持 `cwd` 干净；预检通过后再执行 `git apply --whitespace=nowarn -`。
    - **原子回滚与最终防线核验（路径 A/B 共用）**：
      - 任何 `cwd` 写入阶段异常均先执行 `git reset --hard <newBaseSha> && git clean -fd` 回滚，不留脏状态；
      - 检查 `git status --porcelain=v1 -z --untracked-files=all`：若为空（例如旧改动已完全存在于 `newBaseSha`），返回 `{ status: 'none' }`；
      - 确认 `headSha(cwd) === newBaseSha`；若指定了 `designFile`，检查 `git status --porcelain=v1 --untracked-files=all -- :(literal)${designFile}` 必须为空（若意外非空则 `git reset --hard <newBaseSha> && git clean -fd` 并返回 `{ status: 'conflict' }`）；
      - 返回 `{ status: 'applied', summary }`（`summary` 为 `git status --short` + `git diff --stat=4096,4080 HEAD`）。

- 在 `src/engine/prompt-builder.ts` 导出既有脱敏截断助手 `clipUtf8` 与 `safePromptText`（并补充二次校验：确保末尾剥离悬空 `[:=]\s*$` 且 `redactText(JSON.stringify(value), secrets) === JSON.stringify(value)`，否则回退安全摘要），供 `runner-delivery.ts` 与 `workflows.ts` 复用，杜绝误触发 `Stage envelope contains potentially sensitive data`。

- 在 `src/engine/runner-delivery.ts` 的 `runDelivery` 中：
  - **修复 `worktreePreserved` 陈旧标志**：
    - `reuseDraft` 改为 `Boolean(previous?.worktreePreserved && input.candidateSha === undefined && !revisedDesign)`；
    - 每次进入 `StaticGating` 或 `PausedDesign` 时清除 `delete state.worktreePreserved`，防止后续 `withWorktree` 误报 `Preserved worktree candidate mismatch`。
  - **崩溃安全持久化 `design-resume.json`**：
    - 当 `revisedDesign` 为 `true` 时，在 `mark('ReadyForDev')` **之前**：
      1. `try/catch` 安全解析旧 `delivery-input.json` 读取 `oldBaseSha = prior.base`、`oldCandidateSha = previous.candidateSha`、`oldSpecRevision = previous.specRevision`；
      2. 读取 `design-conflict.md`（若缺失则回退读取旧 `result.json`，且严格校验 `parsed.failure_kind === 'design_defect' && parsed.tested_commit === previous.candidateSha && (!previous.requestId || parsed.request_id === previous.requestId)`）提取经 `safePromptText(..., 2_000)` 脱敏的 `conflictSummary`；
      3. 将 `{ oldBaseSha, oldCandidateSha, oldSpecRevision, conflictSummary }` 原子写入 `design-resume.json` 并紧接着更新 `delivery-input.json` / `local-recipe.json`，随后再执行 `mark('ReadyForDev')`（确保任意崩溃点恢复后既不报 manifest 漂移、也不丢继承元数据）；
    - 当 `resume === 'ReadyForDev'`（含从 `ReadyForDev` 崩溃恢复）或 `resume === 'Developing'` 恢复时，读取 `design-resume.json`：
      - 仅在 `resume === 'ReadyForDev'` 进入初始 `develop()` 前调用 `carryOverDeltaToWorktree`，把 `designResume` 与继承 `worktreeWipSummary` **仅**传递给初始 `develop()`（`develop()` 正常完成并提交新候选后立即清空局部变量并覆盖清空 `design-resume.json` 写入 `{}`，绝不泄漏到后续 `fix('self_check' | 'product_defect' | 'test_defect')` 轮次）；
      - 若在 `Developing` 阶段暂停后二次恢复（`resume === 'Developing'`，且 `design-resume.json` 尚有效），透传 `conflictSummary` 给 `develop()` 而不重复执行 `carryOverDeltaToWorktree`（已有草稿由 `worktreePreserved` / `orca-draft.json` 保留）；
    - `gateBase` 保持等于 `base`（`newBaseSha`），提交后 `StaticGating` 对整个累计差异 `newBaseSha..newCandidateSha` 执行完整 `assertDesignUnchanged`、`write_paths`、`forbidden_paths` 与删测 `exit 2` 红线校验。

### 2.3 设计冲突上下文透传、预算裁剪与 `edit-handoff` 锚定（`src/cli/workflows.ts`）

- 在 `DeliveryContext`（`src/engine/runner-delivery.ts`）新增可选 `designResume` 字段。
- 在 `workflows.ts` 的 `edit()` 中：
  - 当 `stage === 'develop'` 且存在 `ctx.designResume` 时：
    - 在 `transcript.jsonl` 写入可读轨迹 `[design-resume] ...`（标明继承成功、无改动跳过或冲突回退干净基线）；
    - 若 `ctx.designResume.carriedOver === true` 或首次进入新基线开发，清理旧 `orca-draft.json`（仅当 `draft.baseSha !== ctx.candidateSha` 时清理，避免误清本轮新基线上的暂停草稿）；
    - 显式以 **`snake_case`** 构造 `directives.design_resume`：`{ prior_candidate_sha, prior_base_sha, prior_spec_revision, carried_over, status, conflict_summary }`；
    - 在 `instructions` 中明确引导：
      - `carried_over === true`：工作区已继承上一轮候选的未提交改动，请对照最新批准设计 `approval.designRef` 与 `directives.design_resume.conflict_summary` 做最小增量调整，保留所有仍符合新设计的既有代码；若某些继承文件已移出新版 `allowed_paths` 或进入 `forbidden_paths`，须先将其还原至 `HEAD`。
      - `carried_over === false`：上一轮候选与新基线存在合并冲突或无法安全继承，已回退至干净新基线，请直接按最新批准设计与 `directives.design_resume.conflict_summary` 重新实现。
  - 在 `workflows.ts` 的 `buildPrompt()` 64 KiB 裁剪队列中：克隆 `stageDirectives.design_resume` 后按顺序支持截断 `conflict_summary`（至 500 字节）→ 删除 `conflict_summary` → 删除 `worktree_wip_summary`（位于保留 `design_excerpt` 之前的合理档位），确保大仓不超 64 KiB。
  - 在 `workflows.ts` 写 `edit-handoff-${sha}.json` 时，记录 `previousSha: ctx.designResume?.priorCandidateSha ?? ctx.candidateSha`（保持 `afterSelfCheck` 仅在 `edit.stage === 'fix'` 时展示 `返修前 SHA` 的既有显示不变，同时让 GitLab 模式在修订后若停在 `StaticGating`/`SelfChecking` 仍能被 `withDeliveryLease` 识别旧 MR `headSha`）。

### 2.4 状态机重置修订设计的返修预算（`src/engine/state-machine.ts`）

- 在 `transition()` 中，当 `from === 'PausedDesign' && to === 'ReadyForDev'`（已通过 `action === 'resume' && options.designApproved` 校验）时：
  - 重置 `next.productFixes = 0; next.testFixes = 0; next.selfFixes = 0;`；
  - 清除 `delete next.qa; delete next.passedQaSha;`；
  - 保留 `state.history` 完整记录，所有既有 `validateBudget`、单轮上限（`product ≤ 2`、`test ≤ 2`、`self ≤ 1`、总计 `≤ 3`）和其余状态迁移规则不变。

## 3. 写入边界、禁改红线与审查记录

- **允许修改（`write_paths`）**：`src/engine/state-machine.ts`、`src/engine/prompt-builder.ts`、`src/integrations/git.ts`、`src/engine/runner-delivery.ts`、`src/cli/lifecycle.ts`、`src/cli/workflows.ts`、`docs/architecture/framework-blueprint.md`、`tests/design-resume.test.ts`。
- **严禁修改（`forbidden_paths`）**：`.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`contracts/`、`config/`、`templates/`、`src/engine/gates.ts`、`src/integrations/gitlab.ts`、`src/integrations/worktree.ts`、`src/integrations/orca.ts`、`src/adapters/`、`src/executors/`、`src/config/`、`docs/plans/`、`package.json`、`package-lock.json`；既有测试文件不入 `write_paths`（零删改既有断言）。
- **设计期物理只读审查记录**：已完成 1 轮独立 `research` 子 Agent 物理只读审查，共识别 1 项 P0、6 项 P1、4 项 P2，已全部吸收落地到第 2 节：
  - `P0-1`（GitLab 修订后中途暂停 `checkHead()` 失配 → `edit-handoff` 锚定 `priorCandidateSha` 并留痕 `gitlab.ts` 范围边界）；
  - `P1-1`（Git 路径 A/B 禁用仓内 diff 配置、防 `EPIPE`、区分 exit 1 与 exit 128/AbortError、空补丁与已合入判 `none`、`:(literal)` pathspec 规范化与异常自动回滚）；
  - `P1-2`（堆叠 MR 修订设计的基线/目标分支一致性校验与上游未合入时失败关闭）；
  - `P1-3`（清除陈旧 `worktreePreserved` 防止 `Preserved worktree candidate mismatch`）；
  - `P1-4`（限制 `designResume`/`worktreeWipSummary` 仅注入初始 `develop()`，不泄漏至后续 `fix()`）；
  - `P1-5`（`directives.design_resume` 严格 `snake_case` 与 `buildPrompt` 64 KiB 裁剪克隆）；
  - `P1-6`（复用 `safePromptText`/`clipUtf8` 并二次验证脱敏幂等性防误报敏感数据）；
  - `P2-1..4`（修订为 `test_only` 前置拒绝、`design-resume.json` 崩溃恢复持久化、新版 AC 检查命令并集刷新、旧 `delivery-input.json` / `result.json` 防御性校验）。

## 4. 验收条件（一命令一必检 AC + 独立行为审计 AC）

| 编号 | 给定条件 | 执行动作 | 可观察的预期结果 |
| --- | --- | --- | --- |
| BUILD | 当前候选与锁定依赖 | `self-check` 执行 `npm run build` 与 `--version` 校验 | 编译退出 `0`，版本保持 `fw-v0.4.20-rc.1`，无新增依赖 |
| REGRESSION | 同一候选独立 QA 工作树 | `fixed-e2e` 重建并运行 `package.json` 展开的全部测试文件（既有 35 份测试文件 + 新增 `tests/design-resume.test.ts` 共 36 份） | 全部既有套件与新增套件零失败、零新增跳过 |
| DESIGN_RESUME_CARRYOVER | 首轮开发改多文件（含已消耗 `testFixes = 2`）后 QA 判 `design_defect` 停在 `PausedDesign`；用户修订设计文档提交 `newSpecRevision` 并重新 `approve`（同时测试新 AC 命令刷新与含 `"[REDACTED]"` 脱敏文本的冲突摘要） | 执行 `agent-workflow resume --run <ID>`，模拟开发仅增量修改 1 个目标文件（保留其余继承文件），并验证后续进入 `fix()` 不再泄漏旧 `worktree_wip_summary`，最终完成自测与独立 QA | 开发启动时工作树位于 `newBaseSha` 且已携带全部旧候选变更与 `snake_case` `directives.design_resume.conflict_summary`；返修预算归零；QA `candidate_audit` Diff 相对 `newBaseSha` 计算；`local-recipe.json` 的 `baseSha === newBaseSha`；不触发误报敏感数据；最终达 `AwaitingMerge` 且保留原有修改与增量修改 |
| DESIGN_RESUME_SAFETY | 构造反例：① 新设计基线与旧候选改同一行产生三方冲突；② `oldBaseSha` 非 `newBaseSha` 祖先（设计提交被 amend/重放，含无冲突二进制/代码补丁、已合入空差异、以及有冲突回退）；③ 修订后缩小 `write_paths` 或新增 `forbidden_paths` 而开发未回退继承文件；④ 堆叠 MR 上游未合入时拒绝切基线、上游已合入时同步切至 `finalTargetBranch`；⑤ 修订为 `test_only` 或原 `test_only` 任务尝试 `resume`；⑥ 携带陈旧 `worktreePreserved` 标志从 `PausedDesign` 恢复 | 运行黑盒 CLI 与引擎单元测试 | ① 冲突零崩溃无冲突标记，工作树保持干净 `newBaseSha` 并带 `carried_over: false`；② 非祖先无冲突安全继承且不触碰 `designRef`，有冲突安全回退干净基线；③ `StaticGating` 按 `newBaseSha..newCandidateSha` 拦截越界/红线；④ 堆叠防分裂生效；⑤ `test_only` 拒绝 `resume`；⑥ 陈旧 `worktreePreserved` 不崩溃且安全重建工作树 |

## 5. 实施与验收记录

- **交接快照**　任务 FW-0423 · 运行 977ead73-f983-4da7-b95f-361cf5a1082d · 本地 · MR 未绑定 · 候选 c3c3cec1c9f8383b12128f6f64840b25be928a2b · 独立 QA 通过 · 请求 fa1ec1d6-25a9-4d83-aa6c-97cdcb907ddf · 证据 result.json、result-seal.json · 首份回执 fixed-client-88246709fa304ee591a670479982388b.json
- **隔离开发与独立验收**：2026-12-23，`go-system-builder` 本地开发分支 `codex/workflow-lightweight`，设计锁 `27aa63a5cb5c63bac782d08c1e5c529065c96aa1`。由本机已安装的 `fw-v0.4.20-rc.1` 在隔离工作树调度，Codex（`gpt-6.2-sol`，`effort: high`）一次生成候选 `c3c3cec1c9f8383b12128f6f64840b25be928a2b`（仅修改 8 个允许路径），首轮零返修通过静态门禁、自测、全量回归与独立只读 GLM 5.4（`claude-glm:glm-5.4`，仅开放 `Read/Glob/Grep`）验收。全部 4 项 AC（`BUILD`、`REGRESSION`、`DESIGN_RESUME_CARRYOVER`、`DESIGN_RESUME_SAFETY`）均判 `passed`。经 `approve --merge` 收尾为 `Done / passed`，本地 `git merge --ff-only` 快进合入并重新 `npm run build` 成功。
- **全量回归与保护校验**：macOS（Node v22.22.2，Git 2.39.3），`fixed-e2e` 跑完 36 个测试文件（35 份既有套件 + 新增 `tests/design-resume.test.ts` 15 项用例），完整 TAP 留存于本机 `output/fw0423/validation-3ODVkR/tests.stdout`：共 303 条测试（4 组套件），302 通过、0 失败、0 取消、1 默认跳过（既有 opt-in 双客户端冒烟）；合入后在主工作区再次直跑 `tests/design-resume.test.ts` 15/15 通过。主工作区已有的 `src/engine/gates.ts` 与 `src/integrations/gitlab.ts` 未提交差异 SHA-256（`c40d9c4d5ae968ed729891aef94b4b5985067e712d398476fb694ebb8a83adb0`）在合入前后逐字节一致。未修改任何业务项目配置、未覆盖本机全局 CLI、未推送远端。
- **独立 QA 标明的未验证边界**：① 新增套件主要覆盖本地任务后端 + 真实 Git + 真实 CLI 进程（含模拟夹具 Agent），真实/假 GitLab 服务器上的修订续跑（含 MR retarget 与修订后停于 `StaticGating`/`SelfChecking` 的二次 `resume`）及 Linux Git 环境尚未实测；② 因本单禁改 `src/integrations/gitlab.ts`，GitLab 模式下修订后若停在 `Developing` 或 `PausedRedline` 再二次 `resume`，仍受既有 `withDeliveryLease` 远端 `headSha` 校验约束，留待后续 `gitlab.ts` 未提交改动落地后补齐。
