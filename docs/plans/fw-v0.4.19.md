# fw-v0.4.19 · 开发会话复用安全收口、设计期 1 轮物理只读方案审查、可见变更边界与子 Agent 软约束

2026-12-17，FW-0419，基线 `d54243b`（`fw-v0.4.18-rc.1`）。本轮完成三项轻量、零破坏性的框架加固与通用规范升级，不新增状态机阶段、不新增必填配置、不硬编码任何业务项目名或特定供应商/模型名。

## 背景与根因

1. **开发会话复用缺少异常清理与轮次上限**：`OrcaBridge`（`src/integrations/orca.ts`）此前仅在 `stage === 'test'` 超时、异常降级或 `Paused` 时清空 `qaSessionId`，而在 `develop` / `fix` 超时、报错降级无头模式或 `Paused` 时未清空 `devSessionId` / `devSettings`；一旦开启 `persist_session: true`，后续返修可能复用已失效或状态过时的会话，且第 2 轮 QA 返修继续复用容易产生上下文膨胀与思维锚定。
2. **设计期缺少“交主人拍板前 1 轮只读挑刺”**：`project-review` 技能已存在但未挂入设计定稿前流程；同时需避免用无工具白名单的 `orca agent launch` 冒充物理只读审查，也不得把“吹毛求疵”写成模糊标准，应以“外部/界面是否可见、是否影响业务或数据”作为 `Needs you` 明确边界。
3. **开发期子 Agent 协作边界**：遵循“只读探索可并行、正式写入保持单线”原则，不在框架引擎里硬编码各客户端私有子 Agent 配置，仅在 `project-dev` 给出 1 句通用软约束。

## 范围与设计决定

1. **`devSessionId` 生命周期安全收口与返修复用上限（`src/integrations/orca.ts`、`src/engine/runner-delivery.ts`、`src/cli/workflows.ts`）**
   - `src/integrations/orca.ts`：
     - 在 `tryRunStageInOrcaChat` 的超时分支（`if (timedOut)`）与异常/降级无头分支（`catch (error)`）中：当 `input.stage !== 'test'` 时，写入 `{ devSessionId: undefined, devSettings: undefined }`（与 `stage === 'test'` 清空 `qaSessionId` / `qaSessionCandidateSha` 对齐）；
     - 在 `onRunSettled` 中：当 `info.stage === 'Paused'` 时，同步清空 `devSessionId: undefined, devSettings: undefined`（保留既有 `qaSessionId` / `qaSessionCandidateSha` 清空）。
     - `res.sessionId` 在超时返回值中保持返回本次 `orca:${sessionId}` 用于日志追溯，不受状态清空影响。
   - `src/engine/runner-delivery.ts`：
     - `DeliveryContext` 新增可选字段 `qaRepairAttempt?: number;`；
     - 在 `fix(failure)` 中调用 `actions.fix` 时传入 `qaRepairAttempt: failure === 'self_check' ? 0 : state.productFixes + state.testFixes`（注意 `state-machine.ts` 在 `mark('FixingProduct' | 'FixingTest')` 时已先将 `productFixes`/`testFixes` 加 1，因此 `self_check` 为 `0`，第 1 轮 QA 返修为 `1`，第 2 轮及以上 QA 返修为 `>= 2`）。
   - `src/cli/workflows.ts`：
     - 调用 `tryRunStageInOrcaChat` 时计算：
       `const reuseOrcaSession = Boolean(profile.persist_session) && (stage !== 'fix' || ctx.failureKind === 'self_check' || (ctx.qaRepairAttempt ?? 0) <= 1);`
       并传入 `persistSession: reuseOrcaSession`（`self_check` 秒级自修与第 1 轮 QA 返修复用同一 `devSessionId`，第 2 轮及以上 QA 返修自动开新会话破除思维锚定与上下文膨胀）；独立 QA 阶段仍保持硬禁止 `persist_session`。
     - 可导出纯辅助函数 `shouldReuseOrcaDevSession(persistSession: boolean | undefined, stage: 'develop' | 'fix' | 'test', failureKind?: string, qaRepairAttempt?: number): boolean` 便于单测直接覆盖与反例验证。

2. **设计期 1 轮物理只读方案审查、可见变更边界与子 Agent 软约束（`templates/orca/bot-soul.md`、`.agents/skills/project-orchestrator/SKILL.md`、`.agents/skills/project-design/SKILL.md`、`.agents/skills/project-dev/SKILL.md`、`docs/guides/orca-bot-playbook.md`、`README.md`、`docs/README.md`）**
   - 完整保留 `tests/contracts-and-init.test.ts` 中全部 8 条既有正则断言，且**绝不**写入任何业务项目名、内网 IP、本机路径或绑定特定供应商/模型名。
   - **设计期方案审查（在 `bot-soul.md`、`project-orchestrator/SKILL.md`、`project-design/SKILL.md`、`orca-bot-playbook.md`、`README.md`、`docs/README.md`）**：
     - 触发范围：仅针对 `feature` / `arch` / `module` / `system` 或 `risks` 非空 / 涉及数据库表结构变更的方案；`bug_fix` 与 `quick_change` 默认跳过。
     - 执行时机：与主人完成需求讨论并写出完整 `docs/plans/<topic>.md` 草稿后、**发给主人最终拍板之前**执行，**不属于**交付期 QA 阶段（不触发远端 CI、不建工单）。
     - 物理只读通道与轮次上限：**最多 1 轮**，使用全新干净上下文（不让写方案的同会话自审）：常规新功能优先使用宿主自带的物理只读子 Agent（如只读 `research` 子 Agent）；涉及架构、大模块或数据库变更时，优先使用 Bot 顶部自定义偏好区或主人当次指定的跨模型物理只读通道（例如原生只读工具或操作系统级只读沙盒命令，使用只读沙盒时须保留其只读查文件能力，勿误用无工具白名单的 `orca agent launch` 冒充物理只读），审完核对 `git status` 零意外改动。
     - **分级与“外部可见 vs 纯内部实现”边界**（禁止使用模糊措辞）：每条意见按 `P0` / `P1` / `P2` 分级并区分两类：
       - **纯内部实现（不打扰主人）**：用户在界面操作、导出文件、持久化数据与业务结果上完全感知不到的内部细节（如变量命名、函数拆分、注释、漏列的内部测试文件或 `write_paths` 补齐、补齐 AC/空态技术校验）；由 Bot 直接吸收合理的 `P0`/`P1` 技术补漏、忽略 `P2` 风格建议。
       - **外部可见或影响业务/数据（必须发 `Needs you` 拍板）**：凡涉及界面/前端可见变更（新增、删除、改名或调整展示字段、标签、按钮文案、表格列、提示语、交互步骤、导出 Word/PDF 展示内容）、业务规则/权限/错误语义、或数据库表结构/历史数据/对外接口契约变更，一律连同 `P0`/`P1` 实质分歧按 `① ② ③ A/B 推荐` 收进给主人的方案确认卡片。
     - 同步微调 `templates/orca/bot-soul.md` 第 56 行：保留 `orca agent launch` 仅授权用于设计期原型草稿目录的混合接力（不用于正式开发/返修/QA，也不冒充物理只读方案审查通道）。
     - 在 `红灯停下请示` 中明确：任何界面/前端可见字段、文案或展示内容变更属于需人工拍板的业务/功能变化。
   - **子 Agent 软约束（`.agents/skills/project-dev/SKILL.md`）**：
     - 在实施条目补充 1 句：大范围探索代码或跨目录检索引用时，可按需派发只读子 Agent 并行查证（控制并发数与模型档位，仅回传精炼摘要）；正式修改代码保持主 Agent 单线收口（或严格按互不重叠的目录分片）。

3. **回归与契约测试（`tests/orca-bridge.test.ts`、`tests/contracts-and-init.test.ts`）**
   - `tests/orca-bridge.test.ts`：
     - 验证 `develop` / `fix` 在超时（`timedOut`）、异常降级无头（`catch`）及 `onRunSettled({ stage: 'Paused', ... })` 时清空持久化与缓存的 `devSessionId` 和 `devSettings`；
     - 验证 `shouldReuseOrcaDevSession`（及 `OrcaBridge` 复用逻辑）在 `self_check`（`qaRepairAttempt = 0`）和第 1 轮 QA 返修（`qaRepairAttempt = 1`）时返回 `true`，在第 2 轮及以上 QA 返修（`qaRepairAttempt >= 2`）、`persistSession = false` 或 `stage = 'test'` 时返回 `false`。
   - `tests/contracts-and-init.test.ts`：
     - 保留全部 8 条既有正则断言，补充验证 5 个入口文档（`bot-soul.md`、`project-orchestrator/SKILL.md`、`orca-bot-playbook.md`、`README.md`、`docs/README.md`）包含设计期 1 轮只读方案审查（`方案审查`、`最多 1 轮`）与可见变更边界（`纯内部实现`、`可见`），并验证 `.agents/skills/project-design/SKILL.md` 含方案审查约束、`.agents/skills/project-dev/SKILL.md` 含只读子 Agent 并行探索与单线收口约束。

4. **版本与索引同步（`package.json`、`package-lock.json`、`README.md`、`docs/README.md`）**
   - 版本升至 `0.4.19-rc.1`，同步 `README.md`、`docs/README.md`（先标 `本地候选`，待发布提交时转正式标签）。

## 不在范围内

- 不修改 `src/engine/gates.ts`、`src/engine/state-machine.ts`、`src/cli/lifecycle.ts`、`src/integrations/gitlab.ts`、`contracts/`。
- 不为 `bug_fix` / `quick_change` 强制增加方案审查。
- 不在通用框架中硬编码任何特定模型/供应商或业务仓库配置。

## 兼容与回退

- 100% 向后兼容既有 `.workflow/project.yaml` 与 `config_hash` 指纹；回退直接切回 `fw-v0.4.18-rc.1` 标签或安装包。

## 验收条件（AC）

- **AC1（必选 · `fixed-e2e`）**：`OrcaBridge` 在 `develop`/`fix` 超时、异常降级或 `onRunSettled` 进入 `Paused` 时清空 `devSessionId` 与 `devSettings`；`runner-delivery` 向 `actions.fix` 传入正确的 `qaRepairAttempt`（`self_check` 为 `0`，第 1 轮 QA 返修为 `1`，第 2 轮 QA 返修为 `2`）；`shouldReuseOrcaDevSession` 仅在 `persistSession` 为真且为 `self_check` 或 `qaRepairAttempt <= 1` 时允许 `fix` 复用，`qaRepairAttempt >= 2`、未开启 `persistSession` 或 `stage === 'test'` 时拒绝复用。
- **AC2（必选 · `fixed-e2e`）**：5 个总控入口文档保留全部 8 条既有授权正则，并新增设计期 `方案审查`（`最多 1 轮`、物理只读、非 QA 阶段、跨模型只读沙盒保留查文件能力）与 `纯内部实现` / 界面前端 `可见` 变更边界；`project-design/SKILL.md` 与 `project-dev/SKILL.md` 同步更新（含只读子 Agent 并行探索与主 Agent 单线收口）；零业务项目名、零内网 IP、零本机路径硬编码。
- **AC3（必选 · `self-check`）**：版本号升至 `0.4.19-rc.1`，`npm run build` 退出 `0` 且无删测、无新增跳测、无弱化既有断言。

## 实施与验收记录

- **交付与独立验收**：基于基线 `d54243b`（设计锁 `a67bc86`），由锁定调度器（`fw-v0.4.18-rc.1`，运行 `186ebf9b-0fc3-4b7e-9f76-f10711e066f9`）在隔离工作树完成开发（`gpt-6.2-sol`，候选 `4221dee`）与严格只读独立 QA（`claude` / `glm-5.4`，仅暴露 `Read/Glob/Grep`），首轮零返修通过（`AwaitingMerge` → `Done` / `qa: "passed"`）。
- **回归验证**：锁定 `self-check`（`npm run build`）与 `fixed-e2e`（`npm run build && npm test`）均退出 `0`（251 项中 250 项通过、0 失败、1 项默认跳过的 opt-in 真实 CLI 冒烟）。
- **边界说明**：不新增状态机阶段或必填配置；开发会话复用上限仅在业务项目显式开启 `persist_session: true` 且处于 Orca Chat 模式时生效。
