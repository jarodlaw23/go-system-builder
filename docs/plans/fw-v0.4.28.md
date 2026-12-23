# FW-0428 实施计划：架构债清偿、局部拆解与 `v0.5.0` 正式签核（v0.5 Batch D）

> **关联路线图**：[FW v0.5 演进总方案](fw-v0.5-roadmap.md)（批次 D）
> **基线起点**：`codex/workflow-lightweight` @ `61eb92c`（已含 `FW-0425` @ `6f92b64`、`FW-0426` @ `0f09c97`、`FW-0427` @ `006ff38`）
> **深度与风险**：`arch` · 风险标签：`architecture`, `compatibility`, `release`
> **状态**：已完成 1 轮跨模型物理只读审查（`codex exec -s read-only`），全部 3 项 P1 与 3 项 P2 发现已闭环吸收，准备锁基线 SHA 并经 `agent-workflow` 隔离交付与独立 QA 验收。

---

## 一、目标与四态范围边界

### 1.1 目标（3 项克制收口：D1 / D2 / D3）
1. **D1 — 架构债立项清偿（`ADR-003`，纯文档随本计划锁基线）**：
   - 新增 [ADR-003](../decisions/ADR-003-v05-architecture-and-governance.md)，正式处置 `ADR-002` 决策 17 的全仓 `≤ 8,000` 物理行上限欠账（`src/` 实测 `12,598` 行），确立 `v0.5.0` 运行依赖硬红线（严格 3 项纯 JS 包）、模块级软预算（新增 `≤ 450` 行、存量热点禁继续堆积纯辅助逻辑）、模式 C 确定性不变量（`FW-0425`–`FW-0427`）与诚实跨平台验证矩阵。
2. **D2 — 局部无损拆解、信封触发补漏与 `0.5.0` 版本升号（经 `agent-workflow` 隔离交付）**：
   - **纯报告与拓扑格式化模块拆解**：从 `src/cli/workflows.ts`（1,501 行）无损抽离 14 项纯格式化/报告辅助函数至新建 `src/cli/report-format.ts`（约 125 行，远低于 450 行预算，零循环依赖）：
     - `formatExecutionTopology`、`formatTopologySummary`、`formatCommandSpec`、`parseTapSummary`
     - `modelProse`、`fixReason`、`handoffLabels`、`handoffKeys`、`businessHandoff`、`formatBusinessHandoff`、`formatAuditSummary`、`formatAuditNotes`、`reportTable`、`qaNoteDetail`
     - `src/cli/workflows.ts` 导入这些辅助并**原样重导出**公共符号 `formatBusinessHandoff`、`formatExecutionTopology`、`formatTopologySummary`，100% 保持既有调用方与测试兼容性；
   - **QA 64 KiB 末档保护触发补齐与死导入清理**：在 `src/cli/workflows.ts` 移除未使用的 `clipUtf8` 导入（第 16 行）；在 QA Step 2 有界扩查触发条件中补入 `directives.receipt_bodies_omitted === true`（回填 `FW-0427` 验收记录所认可的 64 KiB 末档信封保护，确保被剔除重复回执正文时 QA 必须扩查核实）；
   - **正式版本升号至 `0.5.0`**：仅将 `package.json` 第 3 行及 `package-lock.json` 第 3、9 行 `"version"` 从 `"0.4.20-rc.1"` 升至 `"0.5.0"`（**零依赖、零脚本、零 `files` 字段改动**）；
   - **测试版本锚点更新与新回归用例**：更新仓库内唯一硬编码旧版本号的两处测试断言——`tests/external-project-binding.test.ts:12`（`'fw-v0.4.20-rc.1'` → `'fw-v0.5.0'`）与 `tests/external-project-binding.test.ts:307`（`/fw-v0\.4\.20-rc\.1.*差异或软链遮蔽 1/` → `/fw-v0\.5\.0.*差异或软链遮蔽 1/`，保持诊断断言语义不变，附锚定设计基线 SHA 的 `test_diff_justification`）；新增 `tests/report-format-and-release.test.ts`，直接验证 `report-format.ts` 行为、`workflows.ts` 重导出引用等价性、QA 提示包含 `directives.receipt_bodies_omitted === true` 触发且保留全部 `FW-0426`/`FW-0427`/`workflow-ux` 必需子串，以及 `package.json` / `package-lock.json` 版本一致与运行依赖边界。
3. **D3 — 主文档同步与本地 `fw-v0.5.0` 签核（合入后在主检出执行纯文档提交）**：
   - 将 `README.md`、`docs/README.md`、`docs/architecture/framework-blueprint.md`、`docs/guides/orca-bot-playbook.md`、`docs/guides/advanced-reference.md` 同步至 `fw-v0.5.0`（保留 `fw-v0.4.20-rc.1` 历史条目不改写，不移动任何活动 `docs/plans/*.md` 以防破坏 `designGate` 路径引用）；
   - 合入后复跑 `npm run build`、核验 `node dist/cli/index.js --version === fw-v0.5.0`、复跑文档/契约相关测试，提交纯文档收尾并打本地标签 `fw-v0.5.0`（不推送远端）。

### 1.2 四态标注
- **`confirmed`**：`ADR-003`、`src/cli/report-format.ts` 报告与拓扑格式化模块拆解、重导出兼容、`clipUtf8` 死导入清理、`directives.receipt_bodies_omitted === true` 显式写入 Step 2 扩查指令、`package.json`/`package-lock.json` 升至 `0.5.0`、`tests/external-project-binding.test.ts:12,307` 更新、新增 `tests/report-format-and-release.test.ts`、合入后纯文档同步与本地 `fw-v0.5.0` 标签。
- **`assumed`**：Node.js ≥ 22；本轮仅发布本地开发分支与本地标签，不执行 `git push` 或 npm 发布。
- **`open`**：无阻塞业务决策。
- **`out_of_scope`**：业务代码行为变化、GitLab/Orca/runner 其余模块大拆解、`gc --apply`、移动历史 `docs/plans/*.md`、Windows/WSL 2/远端 Linux 虚拟机实测（在发布说明诚实标注为未执行）、`FW-0427` 其余 3 项非阻断观察（多作业 `always_load` 去重、`evidence_ref` 斜杠规则、`gc` 对 `test-claims-*` 与不存在目录提示）。

---

## 二、详细技术设计

### 2.1 `src/cli/report-format.ts`（新建）
- 仅含两个导入：
  - `import type { AgentConfig } from '../config/loader.js';`
  - `import { publicText } from '../integrations/gitlab.js';`
  - 注：`publicText` 在模块加载时经 `gitlab.ts` 间接同步读取 Schema，在调用时读取进程脱敏环境变量；本次抽离不引入新的运行时循环依赖（仓库既有 `loader` ↔ `registry` 与 `prompt-builder` ↔ `runner-delivery` 两个环保持不动），亦不反向引用 `workflows.ts`。
- 原样迁入以下 14 项声明（`handoffLabels` 与 `handoffKeys` 保留模块内部不导出；导出其余 12 项函数供 `workflows.ts` 与直测使用）：
  - 导出：`formatExecutionTopology`、`formatTopologySummary`、`formatCommandSpec`、`parseTapSummary`、`modelProse`、`fixReason`、`businessHandoff`、`formatBusinessHandoff`、`formatAuditSummary`、`formatAuditNotes`、`reportTable`、`qaNoteDetail`
  - 内部：`handoffLabels`、`handoffKeys`
- 迁移后保持函数签名、正则、字符上限（`fixReason` 300、`businessHandoff` 1000/250、`formatAuditSummary` 1800/10 条、`formatAuditNotes` 220/180、`qaNoteDetail` 600）与脱敏语义 **100% 字节级一致**。

### 2.2 `src/cli/workflows.ts`（最小精简与补漏）
- 移除第 16 行未使用的 `clipUtf8`（保留 `assembleStageContext, safePromptText`）；
- 新增：
  ```ts
  import {
    businessHandoff, fixReason, formatAuditNotes, formatBusinessHandoff,
    formatCommandSpec, formatExecutionTopology, formatTopologySummary,
    modelProse, parseTapSummary, qaNoteDetail, reportTable,
  } from './report-format.js';
  export { formatBusinessHandoff, formatExecutionTopology, formatTopologySummary };
  ```
- 在 QA Step 2 提示词句子中加入 `directives.receipt_bodies_omitted === true`（注：64 KiB 裁剪在 `src/cli/workflows.ts:848` 先移除 `design_excerpt` 再于第 861 行置位 `receipt_bodies_omitted = true`，故此举将已有隐式触发显式写明在指令中，同时完全保留 `tests/qa-convergence-gc-and-init.test.ts:157-169` 全部既有子串断言）：
  - 原文：`...design_truncated === true, context_pack.design_excerpt is missing or empty, or Step 1 reveals anomalies or integration boundaries.`
  - 改为：`...design_truncated === true, context_pack.design_excerpt is missing or empty, directives.receipt_bodies_omitted === true, or Step 1 reveals anomalies or integration boundaries.`
- 其余逻辑一行不改（包括 `receipt_bodies_omitted` 裁剪触发条件、环境隔离、PASS 封印、`always_load` 与 `fix-blocked.json` 全部不变）。

### 2.3 版本升号与测试夹具
- `package.json`：仅 `"version": "0.4.20-rc.1"` → `"version": "0.5.0"`。
- `package-lock.json`：仅根对象（第 3 行）与 `packages[""]`（第 9 行）`"version"` → `"0.5.0"`，依赖树与 `integrity` 哈希零变更。
- `tests/external-project-binding.test.ts:12`：仅 `const version = 'fw-v0.4.20-rc.1';` → `const version = 'fw-v0.5.0';`；
- `tests/external-project-binding.test.ts:307`：仅 `/fw-v0\.4\.20-rc\.1.*差异或软链遮蔽 1/` → `/fw-v0\.5\.0.*差异或软链遮蔽 1/`（诊断断言其余部分不变）；
- 新增 `tests/report-format-and-release.test.ts`：
  1. 校验 `package.json` 与 `package-lock.json`（两处）版本均为 `'0.5.0'` 且 `dependencies` 严格为 `['ajv', 'ajv-formats', 'yaml']`；
  2. 校验 `workflows.ts` 重导出的 `formatBusinessHandoff`、`formatExecutionTopology`、`formatTopologySummary` 与 `report-format.ts` 严格引用相等（`===`）；
  3. 覆盖 `report-format.ts` 中 `parseTapSummary`、`formatCommandSpec`、`modelProse`、`fixReason`、`formatAuditSummary`（1,800 字/10 条裁剪）、`formatAuditNotes`（超 220 字分段）、`reportTable`（限长省略）、`qaNoteDetail`（600 字句末截断）的正反例；
  4. 通过既有 `deliveryRecipe` / QA 调用夹具验证 QA 提示词包含 `directives.receipt_bodies_omitted === true` 且保留 `FW-0426` / `FW-0427` 必需子串。

---

## 三、写入与禁改范围（`write_paths` / `forbidden_paths`）

- **`write_paths`**（D2 交付单）：
  - `package.json`
  - `package-lock.json`
  - `src/cli/report-format.ts`（新增）
  - `src/cli/workflows.ts`
  - `tests/external-project-binding.test.ts`（仅第 12 行与第 307 行版本字面量，附 `test_diff_justification`）
  - `tests/report-format-and-release.test.ts`（新增）
- **`forbidden_paths`**：
  - `docs/`、`README.md`、`contracts/`、`.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`templates/`、`examples/`
  - `src/engine/`、`src/integrations/`、`src/executors/`、`src/config/`、`src/adapters/`
  - `src/cli/index.ts`、`src/cli/gitlab.ts`、`src/cli/lifecycle.ts`、`src/cli/init.ts`、`src/cli/ops.ts`、`src/cli/role.ts`、`src/cli/migrate.ts`、`src/cli/probe-qa.ts`

---

## 四、验收条件（AC — 严格一命令一 AC）

| AC | 必测 | 检查命令 | 验收标准（Given / When / Then） |
| --- | :---: | --- | --- |
| **AC-1** | 是 | `self-check` | Given 更新后的源码与版本文件，When 执行 `self-check`（`npm run build`、`--version === fw-v0.5.0`、运行依赖检查），Then 零错误编译、CLI 输出 `fw-v0.5.0`、运行依赖仍仅为 `ajv`、`ajv-formats`、`yaml`。 |
| **AC-2** | 是 | `fixed-e2e` | Given 全部 41 份测试文件（40 份既有 + 新增 `tests/report-format-and-release.test.ts`），When 执行 `fixed-e2e` 全量回归（遵守一命令一 AC），Then 全部用例零失败、仅保留既有 1 条 `real-cli-smoke` 默认跳过，`tests/external-project-binding.test.ts` 仅改动第 12 行与第 307 行版本字面量，且 `tests/report-format-and-release.test.ts` 完整证实：① `package.json` 与 `package-lock.json` 两处版本均为 `0.5.0` 且依赖未变；② `workflows.ts` 3 项重导出符号与 `report-format.ts` 严格 `===`；③ `report-format.ts` 12 项导出函数正反例与脱敏/截断行为一致；④ QA Step 2 提示词包含 `directives.receipt_bodies_omitted === true` 并保留既有断言子串。 |

---

## 五、10 秒只读预检记录

1. **基线测试**：40 份测试文件，341 通过 / 0 失败 / 1 默认跳过（`FW-0427` @ `006ff38`）。
2. **硬编码版本检索**：全仓同时检索字面量 `0.4.20` 与正则转义 `0\.4\.20` 及 `fw-v0.`，`src/`、`templates/`、`.agents/` 零硬编码；`tests/` 命中 `tests/external-project-binding.test.ts:12` 与 `:307` 两处（`tests/cli-version.test.ts` 动态读取 `package.json`）。
3. **死导入与调用核对**：`clipUtf8` 在 `src/cli/workflows.ts` 仅出现于第 16 行导入声明；14 项迁出函数除 `workflows.ts` 内部调用外，仅 `formatBusinessHandoff`、`formatExecutionTopology`、`formatTopologySummary` 被外部测试/模块引用，已全部重导出。
4. **环境边界**：全部离线本地单测，零外部网络依赖。
5. **命名守卫**：`tests/report-format-and-release.test.ts` 无命名守卫违规词。

---

## 六、设计期独立只读审查记录（已完成）

- **审查方式**：1 轮跨模型操作系统级物理只读审查（`codex exec -s read-only`，模型 `gpt-6.2-sol`，强度 `high`，基线 `61eb92c`；审后 `git status` 确认零意外改动，全文保留于 `output/fw0428/design-review.txt`）。
- **审查结论**：**0 P0 / 3 P1 / 3 P2**，已全部闭环吸收：
  - **P1-1**：补入 `tests/external-project-binding.test.ts:307` 的转义正则 `/fw-v0\.4\.20-rc\.1.*差异或软链遮蔽 1/`（与第 12 行共用 `test_diff_justification`，诊断断言其余不变），并同步更新 `output/fw0428/check.cjs` 版本与 41 份文件数断言；
  - **P1-2**：修正 `ADR-003` 中过早宣称 `fw-v0.5.0` macOS 通过的表述，准确限定 `006ff38`（`FW-0427`）与 `FW-0420`（Ubuntu 容器 / Git 2.34.1 拒检）各自时点；
  - **P1-3**：合并原 `AC-2`/`AC-3` 为单一 `AC-2`（`REGRESSION_AND_RELEASE` -> `fixed-e2e`），严格遵守一命令一 AC；
  - **P2-1**：如实说明 `publicText` 间接读取 Schema 与进程环境变量、`report-format.ts` 导出 12 项函数（`handoffLabels`/`handoffKeys` 留内部，`workflows.ts` 导入 11 项并重导出 3 项），记录仓库既有 2 个环未被引入或放大；
  - **P2-2**：准确说明 `receipt_bodies_omitted` 在 `workflows.ts:848` 删 `design_excerpt` 后于 `:861` 置位，补入 Step 2 使触发显式可见且保持既有断言；
  - **P2-3**：在 `ADR-003` 限定 `FW-0425` `approve` 命令闭合仅在完整配置解析时执行、`FW-0426` `verifySealedPass` 仅覆盖 `publishDelivery` 与 `approve --merge`（`gitlab close` 不重读封条）。

---

## 七、实施与验收记录

- **交接快照**　任务 FW-0428 · 运行 94130193-ef85-4a13-9667-b29bc8292a31 · 本地 · MR 未绑定 · 候选 4432cf332304c54c449117bd5f4731731ab693fe · 独立 QA 通过 · 请求 f3ba1caa-d764-4a2e-9ce7-b6d29401b386 · 证据 result.json、result-seal.json · 首份回执 fixed-client-bd66033ab9f4922f4f432ac02fb0e7fb.json
- 2026-12-24，本地开发分支 `codex/workflow-lightweight`，设计基线 `c4f78bb0517fc526ecf05869229e000b42d19f66`。Codex `gpt-6.2-sol (high)` 隔离开发，**0 轮返修**（`productFixes: 0`、`testFixes: 0`、`selfFixes: 0`），GLM-5.4 (`high`) 全新只读会话验收（`observedModel: glm-5.4`），`BUILD` 与 `REGRESSION_AND_RELEASE` 全部 `passed (ci_fixed)`，封存摘要校验通过（`SEAL_OK: true`），总耗时 37m35s。
- 合前人工/主控全量核验：`git diff c4f78bb..4432cf3 -- src/cli/workflows.ts` 对比 `src/cli/report-format.ts`（119 行）确认 14 项迁出声明零未匹配行（补齐 QA 无 shell 时的等价性人工目检提示）；`src/cli/workflows.ts` 由 1,501 行降至 1,394 行，`src/**/*.ts` 合计 12,610 行；`package.json`（第 3 行）与 `package-lock.json`（第 3、9 行）均仅升至 `0.5.0`；`tests/external-project-binding.test.ts` 仅改动第 12、307 行版本字面量；`approve --merge` 收尾 `Done`、快进合入 `4432cf3`、重建成功、`--version` 输出 `fw-v0.5.0`、`gc --project . --json` 确认 `94130193` 为 `terminal_clean`。
- **实测与未执行平台边界（`fw-v0.5.0` 诚实矩阵）**：
  - **通过**：macOS（`Darwin 24.6.0 x86_64`，Node `v22.22.2`，Git `2.39.3 (Apple Git-146)`）全量 41 份测试文件，**350 通过 / 0 失败 / 0 取消 / 1 默认跳过**（`output/fw0428/validation-xvn0gq/tests.stdout`），运行依赖严格为 `ajv`、`ajv-formats`、`yaml`。
  - **历史时点通过（非本版复测）**：Ubuntu 22.04 断网容器（Node 22.22.2 / Git 2.39.5）仅在 `FW-0420` 节点实测通过（Git 2.34.1 被提前拒绝）。
  - **默认跳过**：真实双客户端 File-Out 冒烟（`real-cli-smoke`，未获本轮授权执行）。
  - **未执行 / 待后续实测**：`FW-0425`～`FW-0428` 在 Linux 容器、Windows 原生、WSL 2 与真实远程 Linux 虚拟机上的全量复测；真实业务仓对两段式 QA 收敛与 `completed:false` 阻塞形状的遵循度及 A/B 提速幅度；`npm` 远端发布与 `git push`（本地已打标签 `fw-v0.5.0`，待主人审阅后决定推送）。
- **QA 非阻断跟进观察**：① 排查 QA 信封在 `workflows.ts` diff 被裁剪止于 `@@ -358,14 +335,6 @@` 时未显式标 `diff_truncated` 的装配边界（留作后续小单核查）；② `tests/report-format-and-release.test.ts:199` 以 59,500 字节逼近 64 KiB 裁剪阈值，日后 QA 指令变长时将显式报错提醒调整夹具。
