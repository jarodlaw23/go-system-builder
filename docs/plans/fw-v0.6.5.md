# FW-0605 实施计划：`fw-v0.6.5` Codex 只读 QA 读文件修复与快修分档实用化

> **目标版本**：`fw-v0.6.5`（基于 `codex/workflow-lightweight` @ `748fd2e` / `fw-v0.6.4`，严格保持 3 项纯 JS 运行依赖：`ajv`、`ajv-formats`、`yaml`）
> **深度与风险**：`bug_fix` · 风险标签：`compatibility`, `qa`
> **状态**：已完成源码与契约预检，用户已确认按此方案经 `agent-workflow` 隔离交付与独立只读 QA 验收。

---

## 一、目标与四态范围边界

### 1.1 背景与实证根因

1. **`CodexAdapter` 只读 QA 失去本地文本读取能力（P0 缺陷）**：
   - 现行 `src/adapters/codex.ts:18` 在只读阶段（`!writable`）无条件传入 `['--disable', 'shell_tool', '--disable', 'unified_exec']`。
   - 在 `codex-cli 0.180+` 下，禁用 `shell_tool` 与 `unified_exec` 后客户端没有任何本地文本读取工具（`doctor --probe-qa` 实测报错 `{"error":"No local text-file reader is available."}`，且一旦候选 Diff `> 14 KB` 需要读取工作树或临时只读 `qa-baseline` 目录即触发 `inconclusive` 死锁）。
   - 同时 `src/adapters/options.ts:34` 仅对 `gpt-6.2-sol` 放行 `'max'` / `'ultra'` 强度（未覆盖同系列 `gpt-6.3-astra` / `gpt-6.2-astra` / `gpt-6-sol`），且 `withoutRuntimeWarnings` 未过滤 Codex CLI 的 `-c/--config for model_reasoning_effort is deprecated` 良性告警。
2. **`delivery_policy.quick_fix` 对补齐回归测试的小修复误升级（P1 减负）**：
   - 现行 `contracts/agent-config.schema.json:23-24` 与 `src/engine/quick-fix.ts:6-7` 将 `dev_effort` / `qa_effort` 锁死在 `['low', 'medium']`，使用 `ultra` 作为常规默认的仓库无法将快修分档设为更稳妥的 `'high'`；
   - `src/engine/quick-fix.ts:56` 的 `edits.length > 120` 将纯新增测试代码行数一并计入 120 行上限，导致“业务代码仅改 10 行、规范追加 200 行单元测试”的小缺陷被误判为 `large-diff` 退回重型 `standard` 档位。

### 1.2 具体实施规格

1. **修复 `CodexAdapter` 只读文件读取与告警过滤（`src/adapters/codex.ts`、`src/adapters/options.ts`）**：
   - `src/adapters/codex.ts`：
     - 当 `writable === true` 时保持现行 `--sandbox workspace-write` 与禁网/排除 `/tmp` 参数一字不改；
     - 当 `!writable` 且 `request.toolProfile.allowed_tools.some(tool => ['Read', 'Glob', 'Grep'].includes(tool))`（显式授予只读文件审查工具，如 `qa-readonly`）时：依靠 `--sandbox read-only` 操作系统级只读禁网沙盒保护，传入 `['--web-search', 'disabled', '--no-subagents']`，**不再**传入 `--disable shell_tool --disable unified_exec`，使只读 QA 与 `doctor --probe-qa` 可正常读取工作树及 `qa-baseline` 只读目录且物理无法写入任何文件；
     - 当 `!writable` 且未授予任何读文件工具（如 `allowed_tools: []` 零工具模式）时：继续保留 `['--disable', 'shell_tool', '--disable', 'unified_exec']`，兼容既有零工具契约测试。
   - `src/adapters/options.ts`：
     - `levels.codex` 对 `model === 'gpt-6.2-sol' || /^gpt-6(?:\.\d+)?-(?:astra|sol)$/i.test(model ?? '')` 支持 `['low', 'medium', 'high', 'xhigh', 'max', 'ultra']`，其余模型保持 `['none', 'minimal', 'low', 'medium', 'high', 'xhigh']`；
     - `withoutRuntimeWarnings(message)` 增加过滤 `/^\s*Warning:\s*-c\/--config for model_reasoning_effort is deprecated\./iu` 单行良性告警。

2. **增强 `delivery_policy.quick_fix` 实用性（`contracts/agent-config.schema.json`、`src/engine/quick-fix.ts`）**：
   - `contracts/agent-config.schema.json` 与 `src/engine/quick-fix.ts`：`QuickFixPolicy` 的 `dev_effort` 与 `qa_effort` 枚举扩充为 `['low', 'medium', 'high']`（未显式配置时在 `workflows.ts` 仍默认回退 `'medium'`）。
   - `src/engine/quick-fix.ts`：
     - 与 `qa-baseline.ts` 对齐定义本地 `isTest(path)` 辅助判定；
     - `inspectDiff` 在遍历统一补丁时根据 `diff --git a/... b/<path>` 及 hunk 前 `+++ b/<path>` 追踪当前文件是否为测试文件（无文件头的纯片段默认按非测试代码计）；
     - 保持 `64 KiB` 总补丁上限、`!edits.length` 非空校验、全文件（含测试文件）`sensitive` 敏感词升级与 `testDelta === 'additive'` 零删改旧测试行防篡改要求 100% 不变；仅将 `> 120` 行阈值改为统计**非测试文件**的变更行数（`codeEdits > 120`），不再因积极补充新增测试行而误触发 `large-diff`。

3. **版本升号 `0.6.5` 与回归测试**：
   - 更新 `package.json:3` 与 `package-lock.json:3,9` 为 `"0.6.5"`（严格保持 3 项运行依赖）；
   - 按预检清单仅更新 2 份版本测试字面量：`tests/external-project-binding.test.ts:12`（`fw-v0.6.4` → `fw-v0.6.5`）与 `tests/report-format-and-release.test.ts:15,18,19,20`（`0.6.4` → `0.6.5`）；
   - 在 `tests/adapters.test.ts`、`tests/models.test.ts`、`tests/quick-fix.test.ts` 末尾追加新独立 `test(...)` 块（不删改既有测试断言），覆盖：
     1. `CodexAdapter` 在 `qa-readonly`（`['Read', 'Glob', 'Grep']`）下启用 `--sandbox read-only --web-search disabled --no-subagents` 且不禁用只读查文件工具，而在 `allowed_tools: []` 下仍禁用 `shell_tool` 与 `unified_exec`；
     2. `gpt-6.3-astra` 支持 `high`/`max`/`ultra` 且良性 `model_reasoning_effort is deprecated` 告警不会在其它故障时被误判为 `model` 错误；
     3. `quick_fix` schema 与配置加载接受 `dev_effort: 'high'` / `qa_effort: 'high'`，且“10 行非测试改动 + 200 行纯新增测试改动”保持 `mode: 'quick'`，而“121 行非测试改动”或含敏感词的测试改动仍升级为 `mode: 'standard'`。

### 1.3 四态标注
- **`confirmed`**：落地上述改动并发布 `fw-v0.6.5`；零新增运行依赖；保护主工作区既有未提交文档草稿。
- **`assumed`**：Node.js ≥ 22；本机无活跃交付租约后再替换全局 CLI。
- **`open`**：无。
- **`out_of_scope`**：修改 `reverify.ts` 状态机或封存契约；修改 `docs/` 下其他未提交文件。

---

## 二、写入与禁改范围

- **`write_paths`**：
  - `package.json`
  - `package-lock.json`
  - `contracts/agent-config.schema.json`
  - `src/adapters/codex.ts`
  - `src/adapters/options.ts`
  - `src/engine/quick-fix.ts`
  - `tests/adapters.test.ts`
  - `tests/models.test.ts`
  - `tests/quick-fix.test.ts`
  - `tests/external-project-binding.test.ts`
  - `tests/report-format-and-release.test.ts`
- **`forbidden_paths`**：
  - `docs/`、`README.md`、`.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`examples/`、`templates/`、`tools/`、`src/engine/gates.ts`、`src/engine/state-machine.ts`、`src/cli/reverify.ts`、`src/integrations/`

---

## 三、验收条件（一命令一 AC）

| AC | 必测 | 检查命令 | 验收标准（Given / When / Then） |
| --- | :---: | --- | --- |
| **AC-1** | 是 | `self-check` | Given 更新后的源码、Schema 与版本清单，When 执行 `self-check`（`npm run build`、`--version === fw-v0.6.5`、运行依赖检查），Then 编译零报错、版本输出 `fw-v0.6.5`、运行依赖仍严格仅为 `ajv`、`ajv-formats`、`yaml`。 |
| **AC-2** | 是 | `fixed-e2e` | Given 全部 **53 份测试文件**，When 执行 `fixed-e2e`（`--test-concurrency=2`），Then 零失败、零取消、仅保留既有 1 条 `real-cli-smoke` 默认跳过；新增测试证实 `CodexAdapter` `qa-readonly` 参数修复、良性告警过滤与 `gpt-6.3-astra` 档位校验、`quick_fix` `high` 档位及非测试代码 120 行阈值生效，且全部既有 498 项测试零回退。 |

---

## 四、交付验收记录

- **基线提交**：`d9489336e268dae7af1845c0317219f76fa8947b`（锁定 `docs/plans/fw-v0.6.5.md`）
- **开发与复验运行**：
  - 开发运行 `ccc5943d-07d6-4d69-ab4e-cc3e143d15db`（`codex:gpt-6.2-sol (high)` 开发耗时 `3.8m` / 输出 `8,629` tokens，产出候选 `ea9a9babb91c31076875160e1b36afaf370d6d20`；按用户通道退场通知暂停 `claude-glm` 阶段）；
  - 复验运行 `e9aa375d-b238-41a0-81a2-be50d7cf7cd6`（`claude-minimax:MiniMax-M4[1M] (medium)` 独立只读 QA 耗时 `2.0m` / 输出 `7,622` tokens，通过 `--add-dir` 基线包完整审阅 `15.5 KB` 差异并判定 `passed`）。
- **封存回执与校验**：
  - `self-check`：`exit 0`（`4.5s`），`--version === fw-v0.6.5`，运行依赖严格保持 `ajv`、`ajv-formats`、`yaml`；
  - `fixed-e2e`：`exit 0`（`1,450.5s`），53 份测试文件 **564 通过 / 0 失败 / 0 取消 / 1 默认跳过**（基线实跑 559 通过 + 新增 5 项测试全绿）；
  - 封印核验：`SHA_MATCH / REQUEST_MATCH / SEAL_MATCH / RECEIPTS_ALL_ZERO` 全为 `true`。
- **真实 CLI 补验边界**：候选合入并升级全局 `fw-v0.6.5` 后，使用真实 `codex-cli 0.180.0`（`gpt-6.3-astra`）执行 `doctor --probe-qa` 验证只读文件读取与沙箱零改动。
