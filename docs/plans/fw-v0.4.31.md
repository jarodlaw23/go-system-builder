# FW-0431 实施计划：`v0.5.3` 只读 QA 隔离基线证据包（破除 14 KB Diff 截断死锁）与静态测试门禁摘要注入

> **关联版本**：`fw-v0.5.2`（`2bf7045` / 文档同步 `05bce51`）修复单（升级至 `fw-v0.5.3`）
> **基线起点**：`codex/workflow-lightweight` @ `05bce51`
> **深度与风险**：`bug_fix` · 风险标签：`security`, `compatibility`, `qa`
> **状态**：已完成 1 轮物理只读设计审查（拦截并吸收 4 P0 / 5 P1 / 2 P2），锁定基线 SHA 并经 `agent-workflow` 隔离交付与独立 QA 验收。

---

## 一、目标与四态范围边界

### 1.1 背景与真实生产复现

在 `hkbcs` 使用 `fw-v0.5.2` 交付 `HK-OCHART-FONT-01`（GitLab Issue 109，仅修改 6 个前端与测试文件）时，首轮运行 `99593798` 4 项 215 必检全绿且代码零缺陷，却因完整 `git diff` 为 29 KB 撞上框架内部结构性死锁，白废 37.8 分钟：
1. `src/engine/prompt-builder.ts:361` 将内联 `candidate_audit.diff` 硬截断在 `14,000` 字节并标记 `diff_truncated: true`（在 64 KiB 信封吃紧时，`src/cli/workflows.ts:718` 还会将内联 `diff` 清空为 `''` 并标记 `diff_truncated: true`）；
2. `src/cli/workflows.ts:1187` 要求只读 QA：当 `changed_files_truncated === true`、`diff_truncated === true` 或 `diff_error` 存在时，必须使用只读工具补查缺失改动，且被删除文件或旧代码行必须有基线证据，否则保持 `status="inconclusive"`；
3. 但只读 QA 运行在仅检出 `candidateSha` 的隔离工作树 `qaCwd` 中，工具锁死为 `['Read', 'Glob', 'Grep']`（无 `Bash` / `git diff`），且 `ClaudeAdapter` `--restricted` 与 `AntigravityAdapter` `--sandbox --mode plan` 将文件读取限制在工作区及显式 `--add-dir` 目录内——QA 物理上既读不到 `baseSha` 旧文件，也没有落盘的完整 `candidate.diff` 可读，只能判 `inconclusive`。

### 1.2 具体实施规格（已完整吸收 1 轮只读审查全部 4 P0 / 5 P1 / 2 P2 意见）

1. **新建单一职责模块 `src/engine/qa-baseline.ts`（目标 `≤ 280` 物理行，遵循 ADR-003 决策 22 新增模块 `≤ 450` 行）**：
   - 导出类型 `QaBaselineMetadata`（所有 JSON 键名严禁包含任何命中 `isSensitiveKey()` 的敏感词段如 `secret`/`token`/`password`/`credential`/`authorization`/`apikey`）、`StaticTestGateSummary`、`QaBaselineBundle`（含 `dir: string`、`metadata: QaBaselineMetadata`、`cleanup(): Promise<void>`）。
   - 导出 `prepareQaBaselineBundle(options: { repo: string; baseSha: string; candidateSha: string; task: TaskSpec; approval: DesignApproval; secrets?: readonly string[] }): Promise<QaBaselineBundle | undefined>`：
     - **前置校验与容错**：若 `!isSha(baseSha) || !isSha(candidateSha) || baseSha === candidateSha` 直接返回 `undefined`。先核验 `baseSha` 与 `candidateSha` 在 `repo` 中均为有效 commit（如 `git rev-parse --verify` 失败或测试传入 `'1'.repeat(40)`，直接返回 `undefined`，不建临时目录，保持既有 `diff_error` 行为不变）。
     - **符号链接规范化与隔离临时目录（吸收 P0-4 / P1-4）**：
       - `const rawDir = await mkdtemp(join(tmpdir(), 'aw-qa-base-')); const dir = await realpath(rawDir);`（解决 macOS `/var/folders` -> `/private/var/folders` 符号链接前缀不一致导致沙盒拒绝读取）；
       - 立即校验 `!isAbsolute(dir) || dir.startsWith('-') || /[\u0000-\u001f\u007f]/.test(dir) || redactText(dir, expandedSecrets) !== dir`，若不满足立即清理并返回 `undefined`；
       - 整个构建过程置于 `try { ... } catch { await cleanup(); return undefined; }` 内，确保中途任何异常均零临时目录残留；**严禁**写入 `qaCwd` 或 `.agent-runtime/runs/<runId>`。
     - **独立磁盘文件脱敏函数（吸收 P1-1）**：
       - 合并多行拆分密钥：`const baseSecrets = options.secrets ?? environmentSecrets(); const lineSecrets = baseSecrets.flatMap(s => s.split(/\r?\n/)).map(s => s.trim()).filter(s => s.length >= 8); const expandedSecrets = [...new Set([...baseSecrets, ...lineSecrets])];`
       - 对独立 UTF-8 磁盘文件（`candidate.diff`、`changed-files.txt`、`baseline/<relPath>`）使用 `clipUtf8(redactText(raw, expandedSecrets), limit)`（**不用**内联 JSON 专用的 `safePromptText`，防止合法多行代码被整文件折叠成 10 字节 `"[REDACTED]"`）；仅对内联 JSON 字符串（`static_test_gate.reasons`）使用 `safePromptText`。
     - **落盘文件 1 — `candidate.diff`（完整脱敏统一差异，独立 `try/catch`，吸收 P0-2 / P1-1 / P1-4）**：
       - 在独立 `try/catch` 中执行：`git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none', '--no-relative', '--no-color', `${baseSha}^{commit}`, `${candidateSha}^{commit}`, '--'])`；
       - 脱敏 `const redactedDiff = redactText(rawDiff, expandedSecrets);`，严格区分字节截断与原地掩码：`full_diff_truncated = Buffer.byteLength(redactedDiff) > MAX_BASELINE_DIFF_BYTES`（`MAX_BASELINE_DIFF_BYTES = 2 * 1024 * 1024`），`diff_redacted = redactedDiff !== rawDiff`；
       - 以 `{ flag: 'wx', mode: 0o400 }` 写入 `join(dir, 'candidate.diff')` 并记录 `full_diff_path`；若 `git diff` 因非 UTF-8 补丁或 `> 16 MiB` 抛错，捕获后设 `full_diff_path = null`、`full_diff_truncated = true`，**继续构建** `changed-files.txt`、`baseline/<relPath>` 与 `static_test_gate`。
     - **落盘文件 2 — `changed-files.txt`（完整变更清单）**：
       - 基于 `gitDiffEntries(repo, baseSha, candidateSha)` 格式化 `${status}\t${path}`，经 `redactText` 与 `256 KiB` 预算裁剪后以 `{ flag: 'wx', mode: 0o400 }` 写入 `join(dir, 'changed-files.txt')`，记录 `changed_files_path`、`changed_files_total`、`changed_files_list_truncated`。
     - **落盘目录 3 — `baseline/<relPath>`（`baseSha` 旧版只读文本快照，吸收 P0-2 / P0-3 / P1-4 / P2-1）**：
       - **单次树索引（避免数百次 `git` 子进程与二进制崩溃）**：预先执行一次 `git(repo, ['ls-tree', '-r', '--long', '-z', '--full-tree', `${baseSha}^{commit}`])`，按 `\0` 解析 `<mode> <type> <oid> <size>\t<path>`（匹配 `/^(100644|100755) blob ([0-9a-f]{40})\s+(\d+)\t([\s\S]+)$/`），建立 `Map<string, { oid: string; size: number }>`；非普通文件（`120000` symlink、`160000` submodule）天然不在普通文件表内。
       - 在 `qa-baseline.ts` 本地镜像 5 行 `isTest(path)` 判定（不修改 `forbidden_paths` 中的 `src/engine/gates.ts`），对 `entries.filter(e => e.status !== 'A')` 按 **4 级优先级**排序：① 已删测试（`status === 'D' && isTest`）→ ② 已改测试（`isTest`）→ ③ 已删非测试（`status === 'D'`）→ ④ 已改非测试，确保大量非测试文件永不挤掉测试基线快照。
       - **防指令自动注入与路径安全校验（吸收 P0-3）**：检查相对路径非空、不含 `\` / `:` / 控制字符，拆分段后不含 `.` / `..` / `.git`，**且任何路径段不得匹配 `/^(?:\.claude|claude\.md|agents\.md|\.agents|\.codex|\.gemini)$/i`**（防止 `claude --add-dir` 自动加载旧版或不受信任的 `CLAUDE.md` / `.claude` 指令文件；此类文件旧行仍作为惰性 `-` 行安全保留在 `candidate.diff` 中），且 `redactText(path, expandedSecrets) === path`。被拦截、非普通文件、`size > MAX_SNAPSHOT_FILE_BYTES`（`256 * 1024`）、超 `MAX_SNAPSHOT_FILES = 128` 或超累计 `MAX_SNAPSHOT_TOTAL_BYTES = 4 * 1024 * 1024` 的条目均递增 `skipped_snapshots`。
       - **逐文件独立 `try/catch` 读取与写入**：每个候选条目在独立 `try/catch` 中执行 `git(repo, ['cat-file', 'blob', info.oid])`；若抛非 UTF-8 错误、内容含 `\0`、或写入时遇大小写不敏感文件系统冲突（`EEXIST`/`EISDIR`/`ENOTDIR`），捕获后递增 `skipped_snapshots` 并继续导出其余文件；文本内容经 `redactText(blob, expandedSecrets)` 处理（若发生掩码则递增 `redacted_snapshots`）后以 `{ flag: 'wx', mode: 0o400 }` 写入 `join(dir, 'baseline', ...segments)`。
       - `snapshots_complete = skipped_snapshots === 0`（不把正常的测试假凭据原地掩码错标为不完整）。
     - **静态测试防篡改摘要 `static_test_gate`（吸收 P2-1）**：
       - 调用 `checkTestTamperingGate(repo, baseSha, candidateSha, justification)`（`justification` 构造与 `runner-delivery.ts:588` 一致），如实记录 `{ passed: gate.exitCode === 0, exit_code: gate.exitCode, justification_provided: Boolean(task.test_diff_justification), ...(gate.exitCode !== 0 && gate.reasons.length ? { reasons: gate.reasons.slice(0, 8).map(r => safePromptText(r, expandedSecrets, 200)) } : {}) }`。
     - **根目录与子目录只读封锁及跨平台 `cleanup()`（吸收 P1-4）**：
       - 全部文件写完后，自底向上将 `baseline` 所有子目录**及根临时目录 `dir` 本身** `chmod` 为 `0o500`（封死 POSIX 父目录 `unlink`/`creat`）；
       - `cleanup()` 先用 `lstat`（绝不跟随符号链接）自顶向下将目录恢复为 `0o700`、**文件恢复为 `0o600`**（兼容 Windows `FILE_ATTRIBUTE_READONLY`），再执行 `rm(dir, { recursive: true, force: true })`，幂等且忽略 `ENOENT`。

2. **只读附加目录适配器契约（`src/adapters/interface.ts`、`src/adapters/native.ts`、`src/adapters/claude.ts`、`src/adapters/antigravity.ts`，吸收 P0-4 / P1-5 / P2-2）**：
   - `AgentRequest` 新增可选字段 `readOnlyDirs?: readonly string[]`。
   - `validateRequest()`（`src/adapters/native.ts`）当 `request.readOnlyDirs?.length` 非空时强制 fail-closed 校验：
     - 必须满足：`request.stage === 'test'`、`!request.persistSession`、`!request.toolProfile.allowed_tools.includes('workspace-write')`、且 `request.toolProfile.allowed_tools.every(t => ['Read', 'Glob', 'Grep'].includes(t))`；
     - 每个 `dir` 必须满足：非空字符串、`!dir.startsWith('-')`、`!/[\u0000-\u001f\u007f]/.test(dir)`、`isAbsolute(dir)`、`resolve(dir) === dir && parse(dir).root !== dir`（拒绝 `/`、`C:\`、尾斜杠及 `.`/`..` 穿越）、`!dir.split(/[\\/]/).some(p => ['.agent-runtime', '.git', '.claude'].includes(p.toLowerCase()))`、且 `redactText(dir, secrets) === dir`。
   - `runNative()`（`src/adapters/native.ts`）在启动子进程前对每个 `dir` 异步校验：`(await lstat(dir)).isDirectory() && (await realpath(dir)) === dir`（拒绝符号链接目录穿越或不存在路径）。
   - `ClaudeAdapter.run()`（`src/adapters/claude.ts`）：仅当 `!writable && request.stage === 'test' && request.readOnlyDirs?.length` 时，在 `'--tools'` **之前**展开 `...request.readOnlyDirs.flatMap(dir => ['--add-dir', dir])`。
   - `AntigravityAdapter.run()`（`src/adapters/antigravity.ts`）：仅当 `!writable && request.stage === 'test' && request.readOnlyDirs?.length`（固定沙盒分支）时，在 `'--model'` **之前**展开 `...request.readOnlyDirs.flatMap(dir => ['--add-dir', dir])`。
   - `CodexAdapter` 不传 `--add-dir`（其 `--add-dir` 为可写语义，`--sandbox read-only` 本身可读本地临时目录）。

3. **上下文注入、Orca 降级保护与 64 KiB 信封裁剪（`src/engine/prompt-builder.ts` 与 `src/cli/workflows.ts`，吸收 P0-1 / P1-2 / P1-3）**：
   - `StageContextOptions` 新增可选 `qaBaseline?: QaBaselineMetadata`；仅当传入 `qaBaseline` 时，在 `pack.candidate_audit` 上附加 `baseline_bundle` 与 `static_test_gate`（总序列化体积严格 `< 900` 字节，无 `qaBaseline` 的直接单测调用保持 `candidate_audit` 键集合 100% 不变）。
   - `src/cli/workflows.ts`：
     - `invoke()` 接收可选 `{ readOnlyDirs?: readonly string[]; qaBaseline?: QaBaselineMetadata }`；
     - **Orca Chat QA 缺 `--add-dir` 自动走无头保障（吸收 P1-3）**：在计算 `chatEnabled` 时，若 `stage === 'test' && readOnlyDirs?.length && (contextPack.candidate_audit?.diff_truncated || contextPack.candidate_audit?.changed_files_truncated || Boolean(contextPack.candidate_audit?.diff_error))`，令 `chatEnabled = false` 直接走支持 `--add-dir` 的无头只读沙盒（完整内联 diff 的 Orca chat QA 测试如 `tests/orca-bridge.test.ts:261` 保持 100% 原行为）；
     - **64 KiB 裁剪队列末尾两级兜底（吸收 P1-2）**：在 `receipt_bodies_omitted` 裁剪项之后依次追加：
       1. 若仍超 `MAX_STAGE_ENVELOPE_BYTES` 且 `contextPack.candidate_audit?.changed_files.length`，清空内联 `contextPack.candidate_audit.changed_files = []` 并置 `contextPack.candidate_audit.changed_files_truncated = true`（释放 3–6 KB 同时**保住 `baseline_bundle`**）；
       2. 仅当极端超大 `task.description`（如 59.5 KB）仍超 `MAX_STAGE_ENVELOPE_BYTES` 时，才 `delete contextPack.candidate_audit?.static_test_gate; delete contextPack.candidate_audit?.baseline_bundle;`；
     - 在 `actions.test(ctx)` 外层执行 `const qaBaseline = await prepareQaBaselineBundle({ repo, baseSha: input.baseSha, candidateSha: ctx.candidateSha, task: ctx.task, approval: ctx.approval });`，并用 `try { ... } finally { await qaBaseline?.cleanup(); }` 包裹整轮 QA（覆盖全部 `supplement_commands` 轮次）；
     - **保留既有测试精确子串的 QA 指令更新（吸收 P0-1）**：将 `src/cli/workflows.ts:1187` 精确更新为（一字不改保留既有首尾断言子串，增量 `< 210` 字节）：
       ```ts
       'If changed_files_truncated === true, diff_truncated === true, or diff_error is present, seek missing changes with read-only tools (inspect context_pack.candidate_audit.baseline_bundle full_diff_path, changed_files_path, and baseline_root/<path> snapshots when present, and cross-check static_test_gate). Deleted files or old lines need baseline evidence. Keep status="inconclusive" if required baseline diff evidence is unavailable; '
       ```

4. **版本升号 `0.5.3` 与测试覆盖**：
   - `package.json:3` 与 `package-lock.json:3,9` 升为 `"0.5.3"`（严格保持 `ajv`、`ajv-formats`、`yaml` 三项运行依赖）。
   - 同步更新 2 份版本测试（附锁定 `spec_revision` 的 `test_diff_justification`，零删测、零新增跳过、零改其他断言）：
     - `tests/report-format-and-release.test.ts`（第 15、18、19、20 行 `0.5.2` → `0.5.3`）；
     - `tests/external-project-binding.test.ts`（第 12 行 `fw-v0.5.2` → `fw-v0.5.3`，第 307 行 `/fw-v0\.5\.2/` → `/fw-v0\.5\.3/`）。
   - 新增 `tests/v053-qa-baseline-bundle.test.ts`（第 44 份测试文件），验证：
     1. `> 14 KB` 多测试文件修改与已删文件场景：`diff_truncated === true`，`baseline_bundle` 落盘规范化 `realpath` 目录（文件 `0o400`、根目录与子目录 `0o500`）、完整 `candidate.diff`、`changed-files.txt` 及按 4 级优先级导出的 `baseline/<path>` 旧快照；只读 QA 读取基线快照后顺利达 `AwaitingMerge`，退出后临时目录已彻底清理、`qaCwd` 100% 干净；
     2. 含二进制文件（如 `.ttf`/`.png`）与含 `CLAUDE.md`/`.claude/*` 修改的提交：二进制与指令文件不会导致 bundle 崩溃，且 `CLAUDE.md`/`.claude/*` 绝不被导出到 `baseline/` 目录（`snapshots_complete === false`，其余测试快照完整导出）；
     3. 脱敏与多行 JSON 代码防误折叠：包含多行 `{ token:\n }` 普通代码不会被整文件折叠为 `[REDACTED]`，真实敏感赋值在 `candidate.diff` 与 `baseline/<path>` 中被掩码且 `full_diff_truncated === false, diff_redacted === true`；
     4. 64 KiB 信封裁空内联 `diff` 时仍保留 `baseline_bundle`，59.5 KB `task.description` + 多变更文件下先裁内联 `changed_files` 再兜底不超 64 KiB； opted-in Orca chat QA 在 `diff_truncated` 时自动走无头只读适配器；
     5. `validateRequest` / `runNative` / `ClaudeAdapter` / `AntigravityAdapter` / `CodexAdapter` 只读目录参数与安全拒绝反例。

### 1.3 四态标注
- **`confirmed`**：采纳方案 3A（固定模型顶配 `effort`，不做自动降档）；落地上述 1–4 项破除 14 KB Diff 截断死锁并升版 `fw-v0.5.3`；零新增运行依赖；合入后确认无在跑任务再升级本机全局 CLI 并同步业务仓托管技能块。
- **`assumed`**：Node.js ≥ 22；POSIX 环境下验证 `0o500`/`0o400` 权限位，Windows 下 `cleanup()` 先恢复 `0o700`/`0o600` 保障清理。
- **`open`**：无阻塞业务决策。
- **`out_of_scope`**：动态调整 `effort` / `risk_overrides`；直接改动 `hkbcs` 业务仓 `.workflow/project.yaml` 或 `workflow/qa-215` 分支（由 `hkbcs` Bot 独立执行）。

---

## 二、写入与禁改范围（`write_paths` / `forbidden_paths`）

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
  - `tests/v053-qa-baseline-bundle.test.ts`（新增）
- **`forbidden_paths`**：
  - `docs/`、`README.md`、`contracts/`、`.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`examples/`、`templates/`、`src/engine/gates.ts`、`src/engine/state-machine.ts`、`src/integrations/`

---

## 三、验收条件（AC — 严格一命令一 AC）

| AC | 必测 | 检查命令 | 验收标准（Given / When / Then） |
| --- | :---: | --- | --- |
| **AC-1** | 是 | `self-check` | Given 更新后的源码与版本清单，When 执行 `self-check`（`npm run build`、`--version === fw-v0.5.3`、运行依赖检查），Then 编译零报错、版本输出 `fw-v0.5.3`、运行依赖仍仅为 `ajv`、`ajv-formats`、`yaml`。 |
| **AC-2** | 是 | `fixed-e2e` | Given 全部 44 份测试文件（43 份既有 + 新增 `tests/v053-qa-baseline-bundle.test.ts`），When 执行 `fixed-e2e` 全量低并发回归（`--test-concurrency=2`），Then 零失败、零取消、仅保留既有 1 条 `real-cli-smoke` 默认跳过，2 份既有测试仅按 `test_diff_justification` 更新版本号，且新测试完整证实 >14 KB 截断与 64 KiB 裁空下只读 QA 可经隔离 `baseline_bundle` 读取完整脱敏 diff 与旧文件快照完成验收、二进制与 `CLAUDE.md`/`.claude` 防护生效、多行代码不误折叠、64 KiB 两级兜底与 Orca 降级生效、`ClaudeAdapter`/`AntigravityAdapter`/`validateRequest` 边界严密且临时目录彻底清理。 |

---

## 四、10 秒只读预检与设计期独立审查记录

1. **10 秒预检**：基线 43 份测试（365 通过 / 0 失败 / 1 默认跳过）；`0.5.2`（含正则转义 `0\.5\.2`）仅命中 `package.json:3`、`package-lock.json:3,9`、`tests/report-format-and-release.test.ts:15,18,19,20`、`tests/external-project-binding.test.ts:12,307`；新测试名通过 `badTestName` 校验；`claude --help` 与 `agy --help` 实测确认 `--add-dir` 可重复只读挂载，`codex exec --help` 确认 `--add-dir` 为可写故显式排除。
2. **设计期独立只读审查（已完成 1 轮，审后 `git status` 无意外改动）**：共识别 **4 P0 / 5 P1 / 2 P2**，已全部闭环吸收至第 1.2 节：
   - `P0-1`：一字不改保留 `src/cli/workflows.ts:1187` 首尾精确断言子串，兼容 `qa-convergence-gc-and-init.test.ts` 与 `report-format-and-release.test.ts`；
   - `P0-2`：单次 `git ls-tree -r --long -z` 预筛普通文件与 256 KiB 体积，逐文件与 `candidate.diff` 各自独立 `try/catch`，防二进制/非 UTF-8/`>16 MiB` 击穿整个 bundle；
   - `P0-3`：禁止将 `CLAUDE.md`/`.claude`/`AGENTS.md`/`.agents`/`.codex`/`.gemini` 导出至 `baseline/`，彻底阻断 `--add-dir` 自动加载旧指令；
   - `P0-4`：`mkdtemp` 后强制 `realpath` 规范化并在 `runNative` 二次校验 `lstat.isDirectory() && realpath === dir`；
   - `P1-1`：磁盘独立文件采用 `clipUtf8(redactText(...))` 防 `safePromptText` 整文件折叠，分离 `full_diff_truncated` 与 `diff_redacted`，固定无敏感词根的元数据键名；
   - `P1-2`：64 KiB 裁剪末尾先裁内联 `changed_files` 保 `baseline_bundle`，最后再兜底裁 `baseline_bundle`；
   - `P1-3`：opted-in Orca chat QA 在 `diff_truncated`/`changed_files_truncated`/`diff_error` 时自动切无头只读沙盒；
   - `P1-4`：`git diff` 显式加 `--no-renames --no-color --no-relative --ignore-submodules=none`；写完后连同根目录 `dir` 一并 `0o500`；`cleanup()` 先恢复目录 `0o700` 与文件 `0o600` 再删除；构建异常零泄漏；
   - `P1-5`：`validateRequest` 强化 `resolve(dir) === dir && parse(dir).root !== dir` 与 `.agent-runtime`/`.git`/`.claude` 黑名单；
   - `P2-1 / P2-2`：本地镜像 `isTest` 与 4 级快照优先级、如实披露 `justification_provided`、补齐 `AntigravityAdapter` `--add-dir` 支持。
