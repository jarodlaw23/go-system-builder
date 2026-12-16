# fw-v0.4.16 · QA 身份单字防漂移、PausedRedline 原地续跑、推送重试与分级授权规约

2026-12-16，FW-0416，基线 `8de573c`（`fw-v0.4.15-rc.1`）。本轮基于 6 个连续真实业务交付任务（含 11 条运行单与 7 次中断现场）的复盘结果，精准消除最耗时的确定性摩擦点，同时保持删测红线、写域边界、独立只读 QA、配置指纹与人工合并门禁零放松。

## 范围与设计决定

1. **QA 报告身份漂移明细报错与微小抄写防报废（`src/engine/runner-delivery.ts`、`src/cli/workflows.ts`）**
   - 在 `runner-delivery.ts` 中，当 `result.request_id`、`result.tested_commit` 或 `result.build_id` 与本次锁定身份不符时，保留前缀 `QA report identity drift` 并逐项输出失配字段、期望值与实际值（如 `QA report identity drift: tested_commit (expected <sha>, got <sha>)`）。
   - 在 `workflows.ts` 的同步只读 `actions.test` 返回前（`reply.body` 为最终 JSON 判定而非 `supplement_commands`）：仅当 `request_id === ctx.requestId` 且 `build_id === ctx.buildId` 且 `typeof tested_commit === 'string'` 且 `tested_commit !== ctx.candidateSha` 且 `tested_commit !== baseSha`（当 `baseSha !== ctx.candidateSha`）时，若 `tested_commit` 满足以下任一微小抄写条件：
     - 与 `ctx.candidateSha` 同为 40 位十六进制 SHA 且汉明距离 `<= 2`（例如模型手抄 40 位 SHA 时错 1～2 位字符）；或
     - 为 `ctx.candidateSha` 长度 `>= 7` 的合法前缀（短 SHA）；
     则将 `tested_commit` 规范化为 `ctx.candidateSha`，并在 `transcript` 写入一条脱敏 `workflow` 记录说明规范化详情，避免数十分钟有效 QA 审计白白作废。若 `request_id`、`build_id` 不符，或 `tested_commit` 等于 `baseSha` 或与候选 SHA 汉明距离 `> 2`，仍严格交由 `runner-delivery.ts` 抛出 `QA report identity drift: ...` 拒绝。

2. **`PausedRedline` 原地复审续跑 `--redline-reviewed`（`src/cli/lifecycle.ts`、`src/engine/runner-delivery.ts`）**
   - `lifecycle.ts` 为 `resume` 子命令新增布尔选项 `--redline-reviewed`（非 `resume` 命令传入时显式报错），透传 `redlineReviewed: values['redline-reviewed'] === true` 给 `runDelivery`。
   - `DeliveryInput` 增加可选字段 `redlineReviewed?: boolean`。
   - 在 `runner-delivery.ts` 中，当 `previous.stage === 'PausedRedline' && resume === 'StaticGating' && input.candidateSha === undefined && old !== manifest` 时：
     - 若未传入 `input.redlineReviewed === true`，仍严格抛出 `Delivery approval or execution configuration changed`；
     - 若传入 `input.redlineReviewed === true`，解析 `old` 与 `manifest` 并执行严格白名单对比：
       - `approval`、`base`、`expectedBuildId`、`selfCheckCommand`、`supplementCommands`、`fixedCheckCommands`、`buildChecks`、`allowedFiles`、`configHash`、`reverify` 必须完全深度相等；
       - `task` 中除 `test_diff_justification` 与 `write_paths` 外的所有字段（含 `plan_key`、`depth`、`spec_revision`、`forbidden_paths`、`acceptance`、`depends_on`、`risks`）必须完全深度相等；
       - 新 `task.write_paths` 必须是旧 `task.write_paths` 的超集（仅允许增补漏列路径，禁止移除原有条目）；
       - 新 `manifest` 与旧 `manifest` 必须确有 `test_diff_justification` 变化或 `write_paths` 增补；
       - 全部通过后刷新持久化 `delivery-input.json`，转入 `StaticGating` 重新执行完整 `checkStaticDelta`（删除/替换测试文件与新增 `skip`/`only`/`t.Skip` 仍 100% 拦截 `exit 2`），同时保留原 `runId`、`edit-handoff-<sha>.json`、`telemetry.json` 与 MR 绑定。若越权改动了任何其他受保护字段（如 `approval`、`forbidden_paths`、`acceptance`、`configHash`），仍抛出 `Delivery approval or execution configuration changed`。

3. **`git push` 瞬时网络/5xx 自动退避重试（`src/integrations/git.ts`）**
   - `pushCandidateBranch` 新增可选 `retryDelaysMs?: readonly number[]`（默认 `[3000, 10000]`，共最多额外重试 2 次）。
   - 仅当推送失败命中瞬时网络或远端 5xx 特征（`HTTP 5\d\d`、`RPC failed`、`unexpected disconnect`、`sideband packet`、`remote end hung up`、`Connection reset`、`timed out`、`Temporary failure`、`Could not resolve`）且 `options.signal` 未中止时，按 `retryDelaysMs` 退避重试（等待期间响应 `options.signal`）。
   - 鉴权失败（401/403）、受保护分支拒绝与 `non-fast-forward` 均不走瞬时重试；保留既有 `non-fast-forward` 仅针对非受保护任务分支的 `+refspec` 兜底（且 `+refspec` 同样复用瞬时重试辅助函数）。

4. **0 改动返修透传真实原因且不覆盖原交接记录（`src/cli/workflows.ts`）**
   - 在 `edit()` 中，若 `stage === 'fix'` 且模型返回 `body?.completed === false` 并附非空 `blocked_reason` 字符串，抛出 `Fix blocked: <经 redactText 脱敏并截断为单行 ≤ 300 字符的说明>`。
   - 若 `stage === 'fix'` 且提交检查后 `sha === ctx.candidateSha`（未产生任何新改动），在写入 `edit-handoff-${sha}.json` 之前提取 `handoff.summary`（或字符串 `handoff`），抛出 `Fix must produce a new candidate SHA: <脱敏截断说明>`（无摘要时保持 `Fix must produce a new candidate SHA`），避免覆盖上一轮的 `edit-handoff-${sha}.json` 并把写边界不足等真实解释直接暴露给总控。

5. **缓存检查遥测去重（`src/cli/workflows.ts`）**
   - 在 `recordTelemetry` 追加 `checks` 记录时，若 `evidenceRef` 已定义且 `data.checks` 中已存在同 `stage`、`commandId`、`evidenceRef` 与 `exitCode` 的记录，跳过重复追加，避免 `resume` 复用已有远端回执时在 `run-summary.md` 留下多行 `0s~2s` 重复条目。

6. **通用 Bot 模板、总控 Skill 与说明书更新（`templates/orca/bot-soul.md`、`.agents/skills/project-orchestrator/SKILL.md`、`docs/guides/orca-bot-playbook.md`、`README.md`、`docs/README.md`）**
   - 保持 100% 跨项目脱敏（零项目名、零内网 IP、零具体分支名如受保护验证分支均用泛称、不出现禁用占位词，保留既有契约测试断言字符串）：
     - 建单前置预防：修改既有业务逻辑、编号、文件名、文案、响应头或旧单测前，先全仓检索受影响测试文件列入 `write_paths` 并在 `test_diff_justification` 锚定已批准设计基线 SHA。
     - 二进制媒体巡检防线：下载的 PDF/DOCX/图片等二进制文件须先用 shell 核对字节数与文件头魔数（如 `%PDF-`、`PK`、PNG/JPEG），严禁直接对未校验二进制文件调用读图/读文件工具以防触发会话 400 死锁。
     - 静态门禁与打扰主人的红/黄灯分级授权：黄灯（仅因漏写 `test_diff_justification` 或漏列 1~2 个同契约测试文件暂停，且零删/替测试、零新增 `skip`/`only`、零改弱断言，经只读逐文件 diff 确认严格对应已批准设计且不涉金额/权限/租户/并发/迁移高风险断言）可由总控合规补齐说明并如实注明“总控按已批准设计复核，交独立 QA 二次校验”后执行 `resume --redline-reviewed` 原地续跑，在最终合 MR 汇报用 1 句话附带说明；红灯（删/替测试、`skip`/`only`、疑似弱化断言或无把握、改业务口径/`design_defect`、高风险核心断言偏离、合 MR/改受保护分支/删分支/发布/未授权付费模型、返修耗尽预算）必须停下请示。
     - 打扰主人三点人话模板：不甩报错栈或大段文件名，固定写清 ① 一句话业务人话说明发生了什么；② 为什么需要拍板（影响什么业务或风险）；③ A/B 选项并明确推荐一个。
   - 版本号（`package.json`、`package-lock.json`）升至 `0.4.16-rc.1`，同步更新 `README.md` 与 `docs/README.md`。

## 不在范围内

- 不迁移 `.agent-runtime/runs/gitlab-approval-*` 与 `gitlab-delivery-*`（保留活跃租约与运行所有权兼容，避免新旧版本并行时锁路径分裂）。
- 不修改任何业务仓库配置或受保护远端验证分支。

## 兼容与回退

- 100% 向后兼容既有 `agent-workflow` 配置、状态文件、错误前缀与所有安全门禁；回退直接切回 `fw-v0.4.15-rc.1` 标签或安装包。

## 验收条件（AC）

- **AC1（必选 · `fixed-e2e`）**：QA 身份失配时 `runner-delivery.ts` 抛出包含失配字段、期望值与实际值的 `QA report identity drift: ...`；同步 `actions.test` 在 `request_id` 与 `build_id` 匹配时自动规范化 `tested_commit` 1~2 位 hex 抄写偏差及 `>= 7` 位合法前缀并记录 transcript，同时严格拒绝 `baseSha`、汉明距离 `> 2`、`request_id` 或 `build_id` 失配。
- **AC2（必选 · `fixed-e2e`）**：`agent-workflow resume --run ID --redline-reviewed` 在 `PausedRedline` 状态下允许仅增补 `write_paths` 与/或更新 `test_diff_justification` 的原地续跑并刷新 `delivery-input.json`，保留原 `edit-handoff-<sha>.json` 且重新执行 `checkStaticDelta`（删测与 `skip`/`only` 仍被 `exit 2` 拦截）；未传 `--redline-reviewed` 或越权修改 `approval`/`forbidden_paths`/`acceptance`/`configHash` 或缩减 `write_paths` 时严格拒绝；非 `resume` 命令传入 `--redline-reviewed` 报错。
- **AC3（必选 · `fixed-e2e`）**：`pushCandidateBranch` 对瞬时 5xx/断连按 `retryDelaysMs` 重试后成功，对非瞬时错误不重试且仍拒绝受保护分支；`edit` 在 `fix` 阶段返回 `completed:false` + `blocked_reason` 时报 `Fix blocked: ...`，返回 0 改动时抛出含 `handoff.summary` 的 `Fix must produce a new candidate SHA: ...` 且不覆写既有 `edit-handoff-<sha>.json`；`recordTelemetry` 对同 `stage`/`commandId`/`evidenceRef`/`exitCode` 的重复检查记录去重。
- **AC4（必选 · `self-check` & `fixed-e2e`）**：`templates/orca/bot-soul.md`、`.agents/skills/project-orchestrator/SKILL.md`、`docs/guides/orca-bot-playbook.md`、`README.md` 与 `docs/README.md` 已更新（含前置 grep、二进制魔数校验、红/黄灯分级授权、三点人话汇报模板，零项目/内网/禁用词硬编码）；版本升至 `0.4.16-rc.1`；`npm run build` 与全量 `npm test` 全部通过且无删测或弱化断言。

## 实施与验收记录

- **交付与独立验收**：基于基线 `8de573c`，由锁定调度器（`fw-v0.4.15-rc.1`）在隔离工作树完成开发（`gpt-6.2-sol`，候选 `bf5305a`）与严格只读独立 QA（`claude` / `glm-5.4`，仅暴露 `Read/Glob/Grep`），首轮零返修通过（`AwaitingMerge` / `qa: "passed"`）。期间因 `tests/workflow-ux.test.ts` 扩展共享 `fixture` 桩分支触发 `PausedRedline`，总控只读逐行核对确认零删测、零 `skip/only`、零改弱既有断言后，按黄灯规程补齐锚定 `e905b69` 的 `test_diff_justification`（注明“总控按已批准设计复核，交独立 QA 二次校验”）并复用原候选提交交由独立 QA 二次校验通过。
- **回归验证**：`npm run build` 与全量 `npm test` 通过（238 项中 237 项通过、0 失败、1 项默认跳过的 opt-in 真实 CLI 冒烟）。
- **后续可选加固项（QA 残留提示）**：① 在引擎侧进一步约束 `--redline-reviewed` 新增的 `write_paths` 仅限测试路径并在 `events.jsonl` 记录复审审计标记；② 仅漏列新增测试文件而未改旧断言时（`exit 1` `Paused(StaticGating)`）当前仍需取消旧 Run 补齐后复用候选 SHA，后续可按需扩展原地续跑。
