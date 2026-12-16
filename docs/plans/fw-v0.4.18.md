# fw-v0.4.18 · GitLab 开发 MR 原子合并执行开关（`--execute`）、绿/黄/红三灯免打扰规约与一命令一 AC

2026-12-16，FW-0418，基线 `709852d`（`fw-v0.4.17-rc.1`）。本轮基于连续多单无人值守交付与 42 张 `Needs you` 卡片的复盘，补齐引擎级 GitLab MR 原子合并能力，并将总控与 Bot 的分级授权升级为“绿灯自动按推荐推进 / 黄灯合规自愈续跑 / 红灯三点人话请示”，消除机械合并三连问、纯设计文档锁版本空等与单条 AC 混写多命令漏跑问题，同时保持既有安全门禁、配置指纹兼容与跨项目通用性。

## 背景与根因

1. `agent-workflow approve --merge` 此前仅提供只读合前核验（返回 `ready_to_merge` 后要求人工去网页点击合并再二次执行收尾），框架缺少带 `sha` 原子锁的正式合并动作，导致无人值守或获授权代合时只能临时手写脚本调 GitLab API（源分支清理参数不统一且拆成两步）。
2. 总控与 Bot 模板此前只有黄/红两档，把“向开发集成分支推送已批准纯设计文档、QA 通过且无架构/SQL 变更的开发 MR 合并、常规批次关单”与“生产发布、业务逻辑/架构变更”绑在同一条人工请示红线上，产生大量纯流程过场打扰。
3. `task.schema.json` 每条 `acceptance` 仅绑定单个 `command`，当单条 AC 文字描述混入多条必检命令时会导致未填入 `command` 的检查漏跑并触发 QA `inconclusive` 重测。

## 范围与设计决定

1. **`approve --merge --execute` 原子合并与可选 `gitlab.auto_merge` 开关（`contracts/agent-config.schema.json`、`src/integrations/gitlab.ts`、`src/cli/lifecycle.ts`、`src/cli/index.ts`）**
   - `contracts/agent-config.schema.json` 的 `definitions.gitlab.properties` 新增可选布尔字段 `"auto_merge": { "type": "boolean" }`（不设必填，未配置时不影响既有 `config_hash` 指纹）。
   - `GitLabConfig` 新增 `auto_merge?: boolean`，`gitlabConfigKeys` 纳入 `'auto_merge'`。
   - `GitLabClient`（或 `GitLabTaskBackend`）新增 `mergeMergeRequest(iid: string | number, options: { expectedHeadSha: string; removeSourceBranch?: boolean; signal?: AbortSignal }): Promise<GitLabMergeStatus>`：
     - 校验 `expectedHeadSha` 为合法 40 位十六进制 SHA；
     - 若 `this.config.auto_merge === false`，抛出 `Automated GitLab merge is disabled by project configuration`；
     - 计算 `removeSource = options.removeSourceBranch ?? this.config.remove_source_branch ?? true`；
     - 调用 `PUT merge_requests/${gitlabId(iid)}/merge`，请求体为 `{ sha: options.expectedHeadSha, should_remove_source_branch: removeSource }`；
     - 合并请求成功后返回 `await this.getMergeRequestStatus(iid, options.signal)`（确认实时状态）。
   - `src/cli/lifecycle.ts`：
     - 新增 `--execute` 布尔参数；若传入 `--execute`（或 `--execute=...`）但命令不是 `approve` 或未同时传 `--merge`，抛出 `--execute is only supported by approve --merge`；
     - 当 `values.execute === true` 且 `config.gitlab?.auto_merge === false` 时，抛出 `Automated GitLab merge is disabled by project configuration`；
     - 在 `approve --merge` 中保留默认不传 `--execute` 时的 100% 原有只读行为（未合并时如有堆叠上游已合则先 `retargetMergeRequest`，随后输出 `merge_check: 'ready_to_merge'` 并返回 `0`）；
     - 当 `values.execute === true` 且 `stage === 'Done'`、`gitlab && mr && mrIid` 且 `mr.state === 'opened'` 时：
       - 在完成既有全部前置校验（`state.qa === 'passed'`、`candidateSha === passedQaSha`、`specRevision` 与 `task` 一致、`assertDependenciesMerged`、`assertReady`、`mergeHeadGate`）及必要的堆叠 `retargetMergeRequest(mrIid, finalTarget!)` 后，校验目标分支等于 `finalTarget`；
       - 调用 `gitlab.mergeMergeRequest(mrIid, { expectedHeadSha: state.passedQaSha })` 更新 `mr`：
         - 若捕获 `GitLabHttpError` 且 `status === 409`，重新读取 `latest = await gitlab.getMergeRequestStatus(mrIid)`；若 `mergeHeadGate(latest.headSha, state.passedQaSha).status === 'stale'`，则将 `live = latest.headSha`、`stage = 'StaticGating'`，按既有 `stale` 分支落盘回退并返回 `exitCode = 1`；否则抛出 `GitLab refused to merge MR !${mrIid} (HTTP ${error.status})`；
         - 若捕获其他 `GitLabHttpError`，抛出 `GitLab refused to merge MR !${mrIid} (HTTP ${error.status})`（不推进到 `Done`）；
       - 确认返回 `mr.state === 'merged'`（否则抛出 `GitLab MR !${mrIid} is not merged yet (state: ${mr.state})`），然后直接走同一套 `transition(state, 'Done', ...)`、`confirm()`（携带合并后的 `mr` 回执写入 `markDone`）、`clearTaskOverrides` 与 `finalizeOrcaRun`，单次命令原子收尾 `Done`。
   - `src/cli/index.ts` 帮助文本更新为：`agent-workflow approve --merge [--execute] --run ID [--close]`。

2. **绿/黄/红三灯分级授权与“一命令一 AC”通用规约（`templates/orca/bot-soul.md`、`.agents/skills/project-orchestrator/SKILL.md`、`docs/guides/orca-bot-playbook.md`、`README.md`、`docs/README.md`）**
   - 100% 保留既有契约测试锁定的 5 条核心句式（`git grep.*write_paths.*test_diff_justification.*SHA`、`wc -c.*魔数.*%PDF-.*PK.*PNG.*JPEG`、`黄灯.*总控按已批准设计复核，交独立 QA 二次校验.*resume --run ID --redline-reviewed`、`红灯.*design_defect.*受保护分支.*人工决定`、`①.*②.*③.*A\/B.*推荐`），且零项目名、零内网 IP、零本机路径硬编码：
     - **一命令一 AC**：每条必检检查命令单独拆为一条 `acceptance`（一命令一 AC，禁止在单条 AC 描述中塞入多个检查命令却只填一个 `command`）。
     - **绿灯自动推进（免打扰）**：不涉及业务逻辑、功能交互、架构/数据结构变化与生产环境的常规流程动作，默认按推荐项自动推进、不发 `Needs you` 打断：① 将已确认方案的纯设计文档（`docs/plans/*.md`，不含业务代码、测试、配置或 CI 文件）提交至开发集成分支锁定基线 SHA；② 多任务默认单轨串行排队与仅作用于本机仓库的无害 Git 传输参数；③ 走完 `agent-workflow`、必检与独立 QA 均 `PASS`、SHA 一致且未命中红灯的开发集成分支 MR，直接用 `agent-workflow approve --merge --execute --run ID` 原子合并并按配置清理源分支（禁止手写零散合并脚本）；④ 无数据库 SQL 迁移与环境配置变更的常规批次，在已获合后验证或批次授权时自动推进测试验证环境实测与 `agent-workflow gitlab close` 关单并汇总汇报。
     - **黄灯可原地续跑**：在既有漏填 `test_diff_justification` 或漏列 1～2 个同契约测试文件的 `resume --run ID --redline-reviewed` 基础上，补充：若仅因建单漏配 1 条已有白名单检查命令导致 QA 判 `inconclusive`，合规补齐命令并复用原候选提交重跑验收，最终合并汇报用一句话说明。
     - **红灯停下请示**：保留删/替测试、新增跳测或聚焦、疑似弱化断言或无法确认影响、新需求首次定稿、变更业务口径/功能交互/接口契约或出现 `design_defect`、新增或修改数据库表结构（SQL 迁移）/外部依赖/部署环境配置、高风险核心断言偏离、未经授权合并生产或发布分支、改受保护分支（如远端验证脚本分支，已确认的纯设计文档除外）、删非本单分支、发布生产环境、使用未授权的付费模型，或返修预算耗尽，均须人工决定。
     - **请示只写三点**：保持 `①`、`②`、`③` A/B 选项与明确推荐。

3. **契约与集成回归测试（`tests/gitlab-board-and-automr.test.ts`、`tests/contracts-and-init.test.ts`）**
   - 在 `tests/gitlab-board-and-automr.test.ts` 的模拟 GitLab 服务中新增 `PUT merge_requests/:iid/merge` 路由（校验 `input.sha` 与当前分支 HEAD：失配返回 `409`，支持可选冲突状态码模拟；成功时置 `state = 'merged'`、`merge_commit_sha = head`、`remove_source_branch = Boolean(input.should_remove_source_branch)`，并在 `should_remove_source_branch` 为真时删除 `remoteDir` 中对应源分支 ref），验证：
     - 不传 `--execute` 保持 `ready_to_merge` 且 MR 仍为 `opened`；
     - 传 `--execute` 原子完成（含堆叠子 MR 自动 retarget 后合并）、按 `remove_source_branch` 删除/保留远端源分支、更新 Issue 阶段并使运行一步进入 `Done`；
     - `gitlab.auto_merge: false` 时 `--execute` 报错拒绝且不合并；
     - 合并瞬间远端分支 HEAD 发生漂移（`409`）时自动转入 `StaticGating`（`qa: 'stale'`，退出码 `1`）且不标 `Done`；
     - 非 `approve --merge` 命令传入 `--execute` 显式报错。
   - 在 `tests/contracts-and-init.test.ts` 验证 `gitlab.auto_merge` Schema 合法性，以及上述 5 个入口文档同时包含 `绿灯`、`approve --merge --execute` 与 `一命令一 AC`。

4. **版本与索引更新（`package.json`、`package-lock.json`、`README.md`、`docs/README.md`）**
   - 版本升至 `0.4.18-rc.1`，同步 `README.md` 与 `docs/README.md`（先标 `本地候选`，待发布提交时转正式标签）。

## 不在范围内

- 不修改 `src/engine/gates.ts`、`src/engine/runner-delivery.ts`、`contracts/task.schema.json`、`contracts/result.schema.json`。
- 不开启默认无条件自动合并（未传 `--execute` 时 `approve --merge` 行为零变化）。

## 兼容与回退

- 100% 向后兼容既有 `.workflow/project.yaml`（无新增必填项，既有运行 `config_hash` 不变）与既有 CLI 调用；回退直接切回 `fw-v0.4.17-rc.1` 标签或安装包。

## 验收条件（AC）

- **AC1（必选 · `fixed-e2e`）**：`approve --merge --execute --run ID` 在通过全部既有合前门禁（及必要的堆叠 retarget）后，携带 `{ sha: passedQaSha, should_remove_source_branch }` 调用 GitLab `PUT merge_requests/:iid/merge` 原子合并并一步推进至 `Done`（按 `remove_source_branch` 删除或保留源分支）；不传 `--execute` 保持 `ready_to_merge` 原行为；`gitlab.auto_merge: false` 时拒绝 `--execute`；合并遇到 `409` 且 HEAD 漂移时回退 `StaticGating`（`stale`，exit `1`），其他 HTTP 错误拒绝并不标 `Done`；非 `approve --merge` 传 `--execute` 报错。
- **AC2（必选 · `fixed-e2e`）**：`contracts/agent-config.schema.json` 支持可选布尔 `gitlab.auto_merge`；`templates/orca/bot-soul.md`、`.agents/skills/project-orchestrator/SKILL.md`、`docs/guides/orca-bot-playbook.md`、`README.md`、`docs/README.md` 均完整保留既有 5 条授权契约断言，并新增 `绿灯`、`approve --merge --execute` 与 `一命令一 AC` 规范（零业务项目名、零内网 IP、零本机路径硬编码）。
- **AC3（必选 · `self-check` & `fixed-e2e`）**：版本号升至 `0.4.18-rc.1`，`npm run build` 与全量 `npm test` 通过且无删测、无新增跳测、无弱化既有断言。

## 实施与验收记录

- **交付与独立验收**：基于基线 `709852d`（设计锁 `871e746`），由锁定调度器（`fw-v0.4.17-rc.1`，运行 `38a2cd1d-8ac0-4459-a155-1012da5ae7d8`）在隔离工作树完成开发（`gpt-6.2-sol`，候选 `2b473d5`）与严格只读独立 QA（`claude` / `glm-5.4`，仅暴露 `Read/Glob/Grep`），首轮零返修通过（`AwaitingMerge` → `Done` / `qa: "passed"`）。
- **回归验证**：锁定 `self-check`（`npm run build`）与 `fixed-e2e`（`npm run build && npm test`）均退出 `0`（244 项中 243 项通过、0 失败、1 项默认跳过的 opt-in 真实 CLI 冒烟）。
- **边界说明**：未传 `--execute` 时 `approve --merge` 保持原有只读核验不变；真实 GitLab 在堆叠子 MR retarget 后的合并可计算状态存在秒级异步窗口，若瞬时返回 `405`/`409`（非 HEAD 漂移），命令将失败关闭保留 `AwaitingMerge`，重试一次即可。
