# FW-0424：QA 报告去套话与解除盲截断、设计前只读预检及门禁/GitLab 遗留收口

2026-12-23 · `go-system-builder` · 分支 `codex/workflow-lightweight` · 目标：在不弱化 ADR-001 决策 08/11 强绑定验真与四态判决的前提下，消除 QA 报告套话与下游多处盲截断，补齐 Layer A 设计锁基线前 10 秒只读预检，并收口主工作区两处已验证合理的未提交热修（`gates.ts`、`gitlab.ts`）以及 `FW-0423` 留痕的 GitLab `beforeEdit` 全阶段兼容与假服务器测试。

## 1. 现状核对、合理性审查与四态边界

- **confirmed（已逐行核实）**：
  1. **QA 套话与下游 5 处盲截断**：
     - [workflows.ts](../../src/cli/workflows.ts) QA 指令未禁止开头复述 `candidate_sha`/`build_id`/`refSha` 一致性套话，且 `publishDelivery` 在 `summary` 入口截断于 `1,200` 字、`formatAuditSummary` 截断于 `640` 字 / `6` 条、评论总预算 `3,940` 字、MR 评论 `detail` 截断于 `240` 字；
     - [prompt-builder.ts](../../src/engine/prompt-builder.ts) `buildFailureDossier` 将 `previous_result.summary` 截断于 `1,500` 字节；
     - [runner-delivery.ts](../../src/engine/runner-delivery.ts) `designConflict()` 调用 `safeLine(summary)` 硬截断于 `1,024` 字符，且 `readDesignResume()` 截断于 `2,000` 字节，导致多缺陷 `design-conflict.md` 在句中被腰斩。
  2. **Layer A 设计锁基线前 10 秒只读预检**：
     - `.agents/skills/project-design/SKILL.md`、`.agents/skills/project-orchestrator/SKILL.md` 与 `templates/orca/bot-soul.md`（Orca Bot 托管主入口）尚缺「锁 SHA 前 10 秒只读预检」清单；
     - **沙箱约束**：macOS 上 Codex `workspace-write` 沙箱对 `.agents/` 目录只读，故引擎代码单不把 `.agents/` 放入 Codex `write_paths`，Layer A 文案由设计侧按批准内容补齐后统一走全量测试与验收（且经核实 `project-design` / `project-orchestrator` 不进入 `prompt-builder.ts` 的 5,000 字节 `skill_guide`，不影响 `ui-design-guidance.test.ts`）。
  3. **主工作区两处未提交热修 + `FW-0423` GitLab `beforeEdit` 边界**：
     - `src/engine/gates.ts:366`（仅对 `status === 'A'` 新增测试文件做 `badTestName` 命名拦截）：解除修改历史坏名测试文件时的死锁，保留所有 `exit 2` 删测/跳测/弱化断言红线，与 `tests/git-gates-redline.test.ts` 100% 兼容。
     - `src/integrations/gitlab.ts:161-175, 608`（`pages()` 支持 `perPage`、拉取 Issue 与 Notes 列表采用 `perPage = 20`）：避免百单大仓或长评论触发 `maxResponseBytes = 1 MiB` 失败，需补充 `perPage` 边界校验（`1..100` 整数）。
     - `src/integrations/gitlab.ts:551-573` + `src/cli/workflows.ts:897`（`FW-0423` P0-1 完整收口）：`design-resume.json` 在进入 `StaticGating` 前即清空为 `{}`，因此须分两层闭合：① `ReadyForDev`/`Developing` 阶段（`develop()` 提交前）由 `design-resume.json` 严格校验 `oldCandidateSha`/`newBaseSha` 匹配；② `Developing(self_check)`/`StaticGating`/`PausedRedline`/`SelfChecking` 阶段（`develop()` 提交后）由 `edit-handoff-${candidate}.json` 校验 `previousSha`，且 `workflows.ts` 在 `fix('self_check')` 时继承未推送的 `previousSha`。
     - **合单建议**：三处共约 30 行核心代码，推荐并入 `FW-0424` 一次性收口并补齐 GitLab 假服务器修订续跑测试，合并后主工作区 100% 干净。
  4. **既有测试基线变更披露（P0 审查检出）**：
     - 放宽 `formatAuditSummary`（`640 -> 1,800`）与 `publishDelivery` 评论总预算（`3,940 -> 6,000`）后，`tests/gitlab-integration.test.ts:481-495, 619-626` 原先按 `640`/`3,940` 构造的夹具长度不足以触发截断（导致 `/word…$/`、`< 4096` 与 `/部分明细已省略/` 失败）。须将 `tests/gitlab-integration.test.ts` 列入 `write_paths` 并附锚定本设计 SHA 的 `test_diff_justification`，按新阈值放大测试夹具输入以**等价保持原截断与脱敏断言不弱化**。
- **assumed（保留不变量）**：
  - `contracts/result.schema.json` 四态判决与 `request_id / tested_commit / build_id / evidence_ref` 强绑定验真零改动；
  - `tests/handoff-format.test.ts` 与 `tests/workflow-ux.test.ts`（含 4 处 QA Prompt 英文关键词断言）100% 通过零修改。
- **open**：无（用户已于 2026-12-23 确认全部按推荐选项 A 执行：① 将 `gates.ts`、`gitlab.ts` 分页与全阶段 `beforeEdit` 及假 GitLab 修订续跑测试并入 `FW-0424` 一次收口；② Layer A 10 秒只读预检同步写入 `.agents/skills/project-design/SKILL.md`、`.agents/skills/project-orchestrator/SKILL.md` 与 `templates/orca/bot-soul.md`，并附设计锁 `test_diff_justification` 调整 `tests/gitlab-integration.test.ts` 两处阈值夹具；③ 验收合入且确认 `hkbcs` 无运行进程后升级本机全局 CLI，若 `b09ac7af` 仍处于 `PausedDesign` 非终态则暂缓改动 `~/.config/agent-workflow/config.yaml`）。
- **out_of_scope**：不修改 `contracts/result.schema.json`；不引入软放行状态；不弱化删测红线或证据强验真；不改动 `hkbcs` / `platform` 业务仓库配置；未获确认前不执行交付、推送或覆盖全局安装。

## 2. 详细技术方案

### 2.1 QA Prompt 去套话与下游截断放宽

1. **`src/cli/workflows.ts`（QA Prompt 指令）**：
   - 在 `test()` 的 `instructions` 中明确说明：引擎已验证封存回执的真实性绑定（`candidate_sha` / `build_id` / `ref_sha`）并在通过门禁强制校验 `exit_code === 0`，但 QA 仍必须逐条核对每份回执的 `exit_code`（遇非 0 须据实判 `failed`）及必测 AC 覆盖；
   - 明确禁止在 `summary` 开头重复罗列 `candidate_sha`、`build_id`、`expected_ref_sha` 一致性套话，要求按固定三段中文顺序书写：**`① 阻断缺陷（含文件:行号与复现/反例；通过时省略）→ ② 覆盖缺口与人工实测项 → ③ 结论`**；
   - 完整保留 `tests/workflow-ux.test.ts` 断言的 4 处关键英文指令（`single raw JSON object`、`unexecuted AC use skipped or not_run and a null evidence_ref`、`return ONLY {"supplement_commands":[...]}`、`Supplement rounds are exhausted; do NOT return {"supplement_commands":...}.`）。
2. **`src/engine/prompt-builder.ts`（返修卷宗预算与安全裁剪）**：
   - `buildFailureDossier` 中 `previous_result.summary` 预算由 `1_500` 字节提升至 **`4_096` 字节**；
   - `fitBudget(pack, maxBytes, designNote, secrets)` 在超预算时先按原有顺序裁剪 diff / 参考 / 复利 / skill，并在删除 `design_excerpt` 之前增加安全兜底：使用 **`safePromptText(summary, secrets, 1_500)`**（非裸 `clipUtf8`，防止截断出悬空 `token:` 触发误报敏感数据）将 `failure_dossier.previous_result.summary` 压回 `1_500` 字节；同时在 `workflows.ts:buildPrompt` 删除 `failure_dossier` 前也增加同一 `4_096 -> 1_500` 安全降档。
3. **`src/engine/runner-delivery.ts`（统一 UTF-8 字节口径，消除设计冲突句中截断）**：
   - `safeLine(value, maxBytes = 1_024)` 改用 `clipUtf8` 按 UTF-8 字节安全截断（不切裂代理对/emoji，默认 `1_024` 字节）；
   - `designConflict(designRef, summary)` 对 `summary` 使用 `safeLine(summary || ..., 4_096)`；
   - `readDesignResume()` 与 `runDelivery` 写入 `design-resume.json` 时将 `conflictSummary` 上限统一对齐为 **`4_608` 字节**（容纳 4 行模板头 + 完整 `4_096` 字节冲突正文，且下游 64 KiB 裁剪链已覆盖动态收缩）。
4. **`src/cli/workflows.ts`（GitLab Issue 与 MR 评论预算）**：
   - `publishDelivery` 中 `summary` 入口截断由 `1,200` 放宽至 **`2,400`** 字符；
   - `formatAuditSummary(raw, maxChars = 1_800)` 默认上限由 `640` 放宽至 **`1,800`** 字符、条目上限由 `6` 放宽至 **`10`** 条；`formatAuditNotes` 保持单条 `<= 220` 字符展示在主节、超长部分拆入 `#### 审计补充`（100% 兼容 `tests/handoff-format.test.ts`）；
   - `publishDelivery` 评论总预算由 `3,940` 提升至 **`6,000`** 字符；
   - MR 评论 `syncQaNote` 的 `detail` 由 `240` 放宽至 **`600`** 字符：先 `modelProse(backend.redact(report.summary)).replace(/\s+/gu, ' ').trim()`，超限时在 `maxChars - 1` 窗口内按句末（`。`/`；`/`. `/`; `）或空格优雅截断并追加 `…`，保证最终总长严格 `<= 600` 字符。

### 2.2 Layer A「设计锁基线前 10 秒只读预检」

- 同步写入 `.agents/skills/project-design/SKILL.md`、`.agents/skills/project-orchestrator/SKILL.md` 与 `templates/orca/bot-soul.md`（严格通用措辞、零业务私有名称与路径，完整保留 `tests/contracts-and-init.test.ts` 全部既有正则）：
  1. **测试基线核对**：只读核对目标测试套件是否存在既有 `skip`/已知失败，避免 AC 写死「0 跳过」撞车；
  2. **目录与文件放置守卫核对**：检查仓库是否存在目录/平铺守卫或架构写权边界限制新建文件路径；
  3. **引用、契约与写入口径全仓 `rg`**：新增错误码/路由、删改组件或调整状态/字段过滤口径前，全仓 `rg` 核对所有引用、既有测试（含集成/E2E）及真实写入方存储值；
  4. **远端执行环境依赖核对**：核对 AC 声明的检查命令与目标执行环境（如远端 CI 沙箱）的预装依赖边界一致，缺失依赖的专项不得硬绑到无该依赖的目标。

### 2.3 收口 `gates.ts` 与 `gitlab.ts` 热修及 `FW-0423` 全阶段 `beforeEdit` 兼容

1. **`src/engine/gates.ts`**：
   - `testChanges` 命名校验改为 `if (status === 'A' && badTestName.test(posix.basename(path)))`，仅拦截新增违规命名测试文件，放行对历史遗留坏名测试的正常维护（`status === 'M'`）；删除/替换、新增 `skip`/`only`、弱化断言等 `exit 2` 红线对 `A`/`M` 全部不变。
2. **`src/integrations/gitlab.ts` + `src/cli/workflows.ts`**：
   - `pages<T>(path, signal?, perPage = 100)`：强制校验 `Number.isInteger(perPage) && perPage >= 1 && perPage <= 100`（非法值抛错），`maxPages = Math.max(50, Math.ceil(5000 / perPage))`；`index()`、`fetchTestNotes()` 与 `syncQaNote()` 均传 `perPage = 20`，避免大仓 Issue 列表或长 QA 评论列表撞上 `maxResponseBytes = 1 MiB` 限制。
   - `workflows.ts:edit()`：当 `stage === 'fix' && failureKind === 'self_check'` 时，读取旧 `edit-handoff-${ctx.candidateSha}.json`；若 `candidateSha === ctx.candidateSha` 且存在合法 40 位 `previousSha`（代表 `ctx.candidateSha` 尚未推送至远端 MR），继承该 `previousSha` 写入新 `edit-handoff-${sha}.json`，避免 `self_check` 重试覆盖掉远端 MR `headSha`。
   - `gitlab.ts:withDeliveryLease()`：
     - 将读取 `edit-handoff-${candidate}.json` 的阶段白名单从 `['StaticGating', 'SelfChecking']` 扩展为 **`['Developing', 'StaticGating', 'PausedRedline', 'SelfChecking']`**（`try/catch` 安全解析并校验 `exact(sha, edit.previousSha)`）；
     - 针对 `['ReadyForDev', 'Developing']`（`develop()` 尚未产出新提交的窗口），额外安全读取 `design-resume.json`：仅当 `exact(sha, record.oldCandidateSha) && exact(sha, record.newBaseSha) && (candidate === record.newBaseSha || candidate === record.oldCandidateSha)` 时，将 `record.oldCandidateSha` 纳入 `allowedRemoteCandidates`（**严禁**使用宽泛的 `specRevision` 匹配，杜绝远端 MR 推进后被回滚至旧废候选）；
     - `routing.candidate_sha` 与 `checkHead()` 核验统一检查 `allowedRemoteCandidates`（仅含合法 40 位 SHA）。
3. **主工作区合入安全规程（消除未提交差异冲突）**：
   - 锁定本设计时仅 `git add -- docs/plans/fw-v0.4.24.md`；
   - `FW-0424` 候选通过独立 QA 且 `approve --merge` 后，先对比候选 diff 确认完整覆盖主工作区 `gates.ts` 与 `gitlab.ts` 改动，再 `git stash push -m "pre-fw0424-hotfix" -- src/engine/gates.ts src/integrations/gitlab.ts` → `git merge --ff-only <candidateSha>` → 核对零漏改后 `git stash drop` → `npm run build`。

## 3. 写入边界、禁改红线与审查记录

- **引擎交付单 `write_paths`**：`src/cli/workflows.ts`、`src/engine/prompt-builder.ts`、`src/engine/runner-delivery.ts`、`src/engine/gates.ts`、`src/integrations/gitlab.ts`、`docs/architecture/framework-blueprint.md`、`tests/gitlab-integration.test.ts`（附锚定本设计 SHA 的 `test_diff_justification`，仅随新 `1,800`/`6,000` 阈值放大 2 处截断测试夹具输入，零弱化断言）、`tests/qa-report-and-gitlab-resilience.test.ts`。
- **Layer A Skill / 模板更新路径**（因 macOS Codex 沙箱对 `.agents/` 只读，不在 Codex `write_paths` 内，按批准内容补齐后经全量测试与独立 QA 验收）：`.agents/skills/project-design/SKILL.md`、`.agents/skills/project-orchestrator/SKILL.md`、`templates/orca/bot-soul.md`。
- **严禁修改（`forbidden_paths`）**：`.agent-runtime/`、`.workflow/`、`contracts/`、`config/`、`src/engine/state-machine.ts`、`src/integrations/git.ts`、`src/integrations/worktree.ts`、`src/integrations/orca.ts`、`src/adapters/`、`src/executors/`、`src/config/`、`docs/plans/`、`package.json`、`package-lock.json`；其余 35 份既有测试文件零改动。
- **设计期物理只读审查记录**：已完成 1 轮独立 `research` 子 Agent 物理只读审查，共检出 2 项 P0、5 项 P1、3 项 P2，已全部吸收落地到第 2 节：
  - `P0-1`（`tests/gitlab-integration.test.ts:492, 624-625` 受 `1,800`/`6,000` 阈值影响 → 纳入 `write_paths` + 附设计锁 `test_diff_justification` 放大夹具输入）；
  - `P0-2`（`design-resume.json` 在进入 `StaticGating` 前即清空为 `{}` → `edit-handoff` 白名单扩至 `['Developing','StaticGating','PausedRedline','SelfChecking']` + `workflows.ts` 跨 `self_check` 继承 `previousSha`）；
  - `P1-1`（移除过宽的 `previous.specRevision === record.newBaseSha` 匹配，仅在 `ReadyForDev`/`Developing` 严格校验 `oldCandidateSha`/`newBaseSha`）；
  - `P1-2`（统一 `safeLine` / `designConflict` / `readDesignResume` 为 UTF-8 字节口径 `4,096`/`4,608`）；
  - `P1-3`（精准重写 QA Prompt 防止误导忽略 `exit_code !== 0`，并保留 `workflow-ux.test.ts` 4 处英文子串）；
  - `P1-4`（`fitBudget` 与 `buildPrompt` 降档裁剪使用 `safePromptText` 防敏感数据误报）；
  - `P1-5`（补齐 `git stash` + `git merge --ff-only` 干净合入规程）；
  - `P2-1..3`（10 秒预检同步入 `templates/orca/bot-soul.md`、`notes` 分页同步 `perPage=20`、`syncQaNote` 截断严格 `<= 600` 字符）。

## 4. 验收条件（一命令一必检 AC + 行为审计 AC）

| 编号 | 给定条件 | 执行动作 | 可观察的预期结果 |
| --- | --- | --- | --- |
| BUILD | 当前候选与锁定依赖 | `self-check` 执行 `npm run build` 与 `--version` 校验 | 编译退出 `0`，版本保持 `fw-v0.4.20-rc.1`，无新增依赖 |
| REGRESSION | 同一候选独立 QA 工作树 | `fixed-e2e` 重建并运行全部 37 份测试文件（36 份既有套件 + `tests/qa-report-and-gitlab-resilience.test.ts`） | 全部既有套件与新增套件零失败、零新增跳过 |
| QA_REPORT_AND_BUDGET | 构造含 3 个独立阻断缺陷的长 QA `summary`（> 2,500 字节）与真实 QA Prompt 组装 | 验证 QA Prompt 指令、`buildFailureDossier`、`fitBudget`、`designConflict`、`publishDelivery` Issue 评论与 `syncQaNote` MR 摘要 | QA Prompt 禁止复述一致性套话、要求「阻断缺陷→覆盖缺口→结论」且仍要求核查 `exit_code`；`buildFailureDossier` 保留 ≤ 4,096 字节且紧预算用 `safePromptText` 安全降档不误报敏感数据；`designConflict` 保留 ≤ 4,096 字节；GitLab Issue 评论保留 ≤ 1,800 字 / 6,000 总预算、MR 摘要优雅截断严格 ≤ 600 字；`result.schema.json` 四态与强绑定验真零弱化 |
| GATES_AND_GITLAB_RESILIENCE | 构造：① 修改已存在历史坏名测试文件（`M`）vs 新增坏名测试文件（`A`）vs 删测/跳测/弱化断言；② 假 GitLab 服务器多页 Issue 与 Notes（`per_page=20`）及非法 `perPage`；③ 假 GitLab 服务器 `PausedDesign -> approve -> resume`（含堆叠 MR `retarget`、以及修订后停在 `Developing` / `PausedRedline` / `StaticGating` / `SelfChecking` 与跨 `self_check` 重试后的二次 `resume`）与伪造 `oldCandidateSha` 反例 | 运行黑盒与假服务器测试 | ① 仅新增坏名测试报 `exit 1`，修改历史坏名测试放行（`exit 0`），删测/跳测/弱化仍 `exit 2` 红线拦截；② Issue 与 Notes 按 `per_page=20` 拉全并拒绝非法 `perPage`；③ GitLab 假服务器修订续跑及任意中断后二次 `resume` 全链路通过，伪造或已过期的 `oldCandidateSha` 均被拒绝 |

## 5. 实施与验收记录

- **交接快照**　任务 FW-0424 · 运行 34b558cf-2993-4666-a826-5d5d7696a7c7 · 本地 · MR 未绑定 · 候选 2ee605c54da622150494c47ec539e8e5eb1595c9 · 独立 QA 通过 · 请求 790eedf3-6493-46dd-981c-b9e78f74a744 · 证据 result.json、result-seal.json · 首份回执 fixed-client-c736a0d84a61c4187519a541fd4667e4.json
- **隔离开发与独立验收**：2026-12-23，`go-system-builder` 本地开发分支 `codex/workflow-lightweight`，设计锁 `3be3f90290ddf819f9317b2f41aab8fdffa8554f`。由本机已安装的 `fw-v0.4.20-rc.1` 在隔离工作树调度，Codex（`gpt-6.2-sol`，`effort: high`）一次生成候选 `2ee605c54da622150494c47ec539e8e5eb1595c9`（仅修改 8 个允许路径，含设计锁 `test_diff_justification` 覆盖的 `tests/gitlab-integration.test.ts` 两处阈值夹具同步），首轮零返修通过静态门禁、自测、全量回归与独立只读 GLM 5.4（`claude-glm:glm-5.4`，仅开放 `Read/Glob/Grep`）验收。全部 4 项 AC（`BUILD`、`REGRESSION`、`QA_REPORT_AND_BUDGET`、`GATES_AND_GITLAB_RESILIENCE`）均判 `passed`（注：候选在 `reportTable` 中一并补充了超过 32 行 AC 时的 `moreRows` 省略提示，语义正确且已通过独立 QA 核验）。
- **合入、主工作区热修收口与 Layer A 预检补齐**：经 `approve --merge` 收尾为 `Done / passed`，核对候选 `src/engine/gates.ts` 与 `src/integrations/gitlab.ts` 完整覆盖主工作区原未提交热修后，暂存并清理已涵盖的旧热修、`git merge --ff-only` 快进合入并重新 `npm run build` 成功。随后按已确认方案第 2.2 节将「锁基线前 10 秒只读预检」同步写入 `.agents/skills/project-design/SKILL.md`、`.agents/skills/project-orchestrator/SKILL.md` 与 `templates/orca/bot-soul.md` 并复跑全套契约与 UI 指导测试验证通过。
- **全量回归与未验证边界**：macOS（Node v22.22.2，Git 2.39.3），`fixed-e2e` 跑完 37 份测试文件（36 份既有套件 + 新增 `tests/qa-report-and-gitlab-resilience.test.ts`），完整 TAP 留存于本机 `output/fw0424/validation-JdiHEv/tests.stdout`：共 309 条测试（4 组套件），308 通过、0 失败、0 取消、1 默认跳过（既有 opt-in 双客户端冒烟）。QA 标明假 GitLab 为本机模拟服务器/mock，真实内网 GitLab 的 `x-next-page` 分页与部署实测未执行。
