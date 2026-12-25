# FW-0504 实施计划：`fw-v0.5.4` 只读 QA 隔离基线证据包（承接 `FW-0431` 破除 14 KB Diff 截断死锁 + 2 项加固）

> **目标版本**：`fw-v0.5.4`（承接原 `FW-0431` [fw-v0.4.31.md](fw-v0.4.31.md) 方案并基于已升级的 `fw-v0.5.3` `d4b62a0` 顺延合入，严格维持 3 项纯 JS 运行依赖：`ajv`、`ajv-formats`、`yaml`）
> **基线起点**：`codex/workflow-lightweight` @ `d4b62a0`（`fw-v0.5.3`）
> **深度与风险**：`bug_fix` · 风险标签：`security`, `compatibility`, `qa`
> **状态**：已继承 [fw-v0.4.31.md](fw-v0.4.31.md) 完成的 1 轮独立只读设计审查（4 P0 / 5 P1 / 2 P2）并纳入 2026-12-25 QA 复审提出的 2 项加固（`CLAUDE.local.md` 黑名单 + 失败诊断写入运行转录），用户已确认按此方案交付。

---

## 一、目标与四态范围边界

- `confirmed` 将原 `FW-0431` 经过验证的只读 QA 隔离基线证据包方案（参考本地历史候选 `8e39606b7d12410c2e91327fff7489f61637a768`） cleanly 移植到 `fw-v0.5.3` 基线上，破除只读 QA 在 `> 14 KB` Diff 截断或 64 KiB 裁空内联 Diff 时的 `inconclusive` 死锁，并升版至 `fw-v0.5.4`。
- `confirmed` 同步补齐前序独立 QA 提出的 2 项小加固：
  1. **指令文件黑名单补齐 `CLAUDE.local.md`**：`src/engine/qa-baseline.ts` 的 `safeSnapshotPath` 在原有 `.claude`、`CLAUDE.md`、`AGENTS.md`、`.agents`、`.codex`、`.gemini`、`GEMINI.md`、`.cursor` 基础上补充排除 `CLAUDE.local.md`（大小写不敏感）；
  2. **构建异常/不可用透明记录诊断**：`prepareQaBaselineBundle` 新增可选回调 `onDiagnostic?: (reason: string) => void`，当临时目录校验不通过、元数据超内联预算或发生构建异常返回 `undefined` 时，经脱敏输出一句紧凑原因（如 `QA baseline bundle unavailable: ...`），并在 `src/cli/workflows.ts` 写入运行 `transcript.jsonl`（`type: 'workflow'`）与进度汇报器 `progress?.onNotice(...)`，告别静默吞错。
- `assumed` 严格兼容 `fw-v0.5.3` 刚刚新增的可观测性、流式防锁死、刷屏/停滞/复验熔断与必检快修，不回退或覆盖 `fw-v0.5.3` 任何逻辑。
- `open` 无待决项。
- `out_of_scope` 不修改 `docs/plans/fw-v0.4.31.md`、`.agents/`、`.claude/`、`src/engine/gates.ts`、`src/engine/state-machine.ts`、`src/engine/run-observability.ts` 或 `src/integrations/`。

---

## 二、实施规格（继承 `fw-v0.4.31.md` 全部核心契约 + 2 项加固）

1. **新增单一职责模块 `src/engine/qa-baseline.ts`（目标 `≤ 260` 行，符合 ADR-003 决策 22）**：
   - 完整保留 `fw-v0.4.31.md` 第 1.2 节规格：`realpath(mkdtemp(join(tmpdir(), 'aw-qa-base-')))`、无敏感词根键名、独立 `try/catch` 写入 `candidate.diff`（`2 MiB` 上限、区分 `full_diff_truncated` 与 `diff_redacted`）、`changed-files.txt`（`256 KiB` 上限）、单次 `git ls-tree -r --long -z` + 4 级优先导出 `baseline/<relPath>`（`128` 文件 / 单文件 `256 KiB` / 总计 `4 MiB`）、`static_test_gate` 静态防篡改摘要、只读权限封锁（`0o500`/`0o400`）与跨平台 `cleanup()`（先 `lstat` 恢复 `0o700`/`0o600` 再删除）。
   - **加固 1**：`safeSnapshotPath` 拦截段集合加入 `claude\.local\.md`：
     `/^(?:\.|\.\.|\.git|\.claude|claude\.md|claude\.local\.md|agents\.md|\.agents|\.codex|\.gemini|gemini\.md|\.cursor)$/i`。
   - **加固 2**：选项支持 `onDiagnostic?: (reason: string) => void`；当 `prepareQaBaselineBundle` 在校验或构建中抛出异常返回 `undefined` 前，调用 `onDiagnostic(redactText(...))` 报告脱敏原因（无异常且正常返回 `undefined` 的同 SHA / 非法 SHA 场景不误报）；`workflows.ts` 将该回调接到 `store.appendTranscript(ctx.runId, { type: 'workflow', text })` 与 `progress?.onNotice(text)`。
2. **只读附加目录适配器契约（`src/adapters/interface.ts`、`src/adapters/native.ts`、`src/adapters/claude.ts`、`src/adapters/antigravity.ts`）**：
   - `AgentRequest` 新增可选 `readOnlyDirs?: readonly string[]`（与 `fw-v0.5.3` 的 `stallTimeoutMs`/`floodLimit` 共存）；
   - `validateRequest()` 与 `runNative()` fail-closed 校验只读目录（仅限 `stage === 'test'`、无 `workspace-write`、仅 `Read/Glob/Grep`、`resolve(dir) === dir`、非根目录、非 `.agent-runtime/.git/.claude`、无敏感词、`lstat.isDirectory() && realpath === dir`）；
   - `ClaudeAdapter` 在 `--tools` 之前、`AntigravityAdapter` 在 `--model` 之前展开 `--add-dir`；`CodexAdapter` 不传 `--add-dir`。
3. **上下文注入、Orca 降级保护与 64 KiB 裁剪（`src/engine/prompt-builder.ts`、`src/cli/workflows.ts`）**：
   - 严格在 `fw-v0.5.3` 最新 `prompt-builder.ts` 与 `workflows.ts` 之上增量集成（完整保留 `fw-v0.5.3` 的 `fast-fix` 失败卷宗、`progress`、`stageDeadline`、`reverify` 与 `publishDelivery` 逻辑）：
     - `StageContextOptions` 新增可选 `qaBaseline?: QaBaselineMetadata`；
     - `invoke()` 接收 `{ readOnlyDirs, qaBaseline }`，截断/错误时对 opted-in Orca chat QA 置 `chatEnabled = false` 走支持 `--add-dir` 的无头只读沙盒；
     - 64 KiB 裁剪末尾先清空内联 `changed_files` 保 `baseline_bundle`，极端大描述时再清除 `static_test_gate`/`baseline_bundle` 并同步移除指令中新增的括号提示段；
     - `actions.test(ctx)` 外层构建并 `finally` 清理 `qaBaseline`，传入 `onDiagnostic` 写入 transcript；保留既有测试要求的精确 QA 指令首尾子串。
4. **版本升级至 `0.5.4` 与黑盒测试**：
   - 更新 `package.json:3` 与 `package-lock.json:3,9` 为 `"0.5.4"`（严格保留 3 项运行依赖）；
   - 按 10 秒预检清单更新 2 份既有版本测试（仅更新版本号字面量）：
     - `tests/external-project-binding.test.ts`（第 12、307 行 `0.5.3` → `0.5.4`）
     - `tests/report-format-and-release.test.ts`（第 15、18、19、20 行 `0.5.3` → `0.5.4`）
   - 新增 `tests/v054-qa-baseline-bundle.test.ts`（第 45 份测试文件），完整覆盖 `fw-v0.4.31.md` 全部场景并补充验证：① `CLAUDE.local.md` 被排除出 `baseline/`；② `tmpdir` 命中禁区或构建异常时调用 `onDiagnostic` 并在交付 transcript 留下脱敏记录。

---

## 三、写入与禁改范围

- **`write_paths`**：
  - `package.json`
  - `package-lock.json`
  - `src/engine/qa-baseline.ts`（新增）
  - `src/adapters/interface.ts`
  - `src/adapters/native.ts`
  - `src/adapters/claude.ts`
  - `src/adapters/antigravity.ts`
  - `src/engine/prompt-builder.ts`
  - `src/cli/workflows.ts`
  - `tests/external-project-binding.test.ts`
  - `tests/report-format-and-release.test.ts`
  - `tests/v054-qa-baseline-bundle.test.ts`（新增）
- **`forbidden_paths`**：
  - `docs/`、`README.md`、`contracts/`、`.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`examples/`、`templates/`、`src/engine/gates.ts`、`src/engine/state-machine.ts`、`src/engine/run-observability.ts`、`src/integrations/`

---

## 四、验收条件（一命令一 AC）

| AC | 必测 | 检查命令 | 验收标准（Given / When / Then） |
| --- | :---: | --- | --- |
| **BUILD** | 是 | `self-check` | Given 更新后的源码与版本清单，When 执行 `self-check`（`npm run build`、`--version === fw-v0.5.4`、`package.json` 与 `package-lock.json` 双版本字段及 3 项运行依赖校验），Then 编译零报错、版本输出 `fw-v0.5.4`、运行依赖仍仅为 `ajv`、`ajv-formats`、`yaml`。 |
| **REGRESSION_AND_V054** | 是 | `fixed-e2e` | Given 全部 **45 份测试文件**（44 份既有 + 新增 `tests/v054-qa-baseline-bundle.test.ts`），When 执行 `fixed-e2e` 低并发全量回归（`--test-concurrency=2`），Then 零失败、零取消、仅保留既有 1 条 `real-cli-smoke` 默认跳过，2 份既有测试仅按 `test_diff_justification` 更新版本号，新测试完整证实 >14 KB 与 64 KiB 裁空基线包验收、二进制与 `CLAUDE.md`/`CLAUDE.local.md`/`.claude` 防护、失败诊断落 `transcript`、多行脱敏防误折叠、Orca 降级与 `--add-dir` 安全边界，且全部既有 `fw-v0.5.3` 测试保持全绿。 |

---

## 五、交付验收记录

- **基线提交**：`3bcca749c41681468c3d58ec5c18c437e4858681`（锁定 `docs/plans/fw-v0.5.4.md`）
- **交付运行**：`d67b6554-16be-4756-a3ba-56d71cf185c4`（宿主全局 `fw-v0.5.3` + `AGENT_WORKFLOW_ORCA_MODE=bridge` 主工作树实时终端；开发 `codex:gpt-6.2-sol (ultra)` 输出 `19,477` tokens / `8.7m`；独立只读 QA `claude:glm-5.4 (medium)` 输出 `8,128` tokens / `2.0m`；零返修、零重试）
- **候选提交**：`7249f4e0d246ee6914ad53012a163863dfb60a4d`（12 份文件均落在 `write_paths` 内；新增 `src/engine/qa-baseline.ts` `246` 行、新增 `tests/v054-qa-baseline-bundle.test.ts` `580` 行）
- **封存回执与校验**：
  - `self-check`：`exit 0`（`3.7s` / `4.0s`），`--version === fw-v0.5.4`，运行依赖严格仅为 `ajv`、`ajv-formats`、`yaml`
  - `fixed-e2e`：`exit 0`（`924.5s`），45 份测试文件 **394 通过 / 0 失败 / 0 取消 / 1 默认跳过**（`real-cli-smoke`）
  - 独立 QA 判定：`passed`（`request_id: 8b0e3946-bf15-412d-b90c-046f6b846522`，`SHA_MATCH / REQUEST_MATCH / SEAL_MATCH / RECEIPTS_ALL_ZERO` 全为 `true`）
- **未验证边界（诚实披露）**：
  - 本次调度宿主为 `fw-v0.5.3`，端到端真实 `claude` CLI 携带 `--add-dir` 读取 `>14 KB` 截断基线包的实跑验证将在全局 CLI 升至 `fw-v0.5.4` 后由下一单（`FW-0505`）实机复核；`real-cli-smoke` 仍为默认跳过。
