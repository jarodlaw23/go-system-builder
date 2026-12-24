# FW-0430 实施计划：`v0.5.2` 词段边界脱敏、JSON 安全流式脱敏、QA Diff 预算保护与 GitLab CI 模板加固

> **关联版本**：`fw-v0.5.1`（`8c23deb` / 文档同步 `a690984`）修复单（升级至 `fw-v0.5.2`）
> **基线起点**：`codex/workflow-lightweight` @ `a690984`
> **深度与风险**：`bug_fix` · 风险标签：`security`, `compatibility`, `qa`
> **状态**：已完成 1 轮物理只读设计审查（拦截并吸收 4 P0 / 3 P1 / 2 P2），准备锁基线 SHA 并经 `agent-workflow` 隔离交付与独立 QA 验收。

---

## 一、目标与四态范围边界

### 1.1 目标（3 项真实生产缺陷修复 + 版本升号 `0.5.2`）

背景：`hkbcs` 实跑 `CRM-CLEAN-05` 暴露两处框架真缺陷与一处通用模板欠账：
- 运行 `f4aa85e1`（耗时 23.5 分钟）已由独立 QA 产出合规 JSON 判决，但因 `redactText()` 缺少词段边界将业务字段 `secretary_corp_registered_address` 误判为密钥，且在 `JSON.parse()` 前把单引号字符串值替换成未转义双引号 `[REDACTED]`，直接撑爆外层 `stream-json` 并丢弃结果（同时 9 个新版 Claude 遥测整数字段也被错标 `[REDACTED]`）；
- 运行 `600aa0fb`（7 项 215 必检全过）因 64 KiB 提示词信封裁剪顺序把 `candidate_audit.diff` 排在可重读参考文档、经验文档与指南之前，优先将 Diff 清空导致只读 QA 被迫判 `inconclusive`；
- 通用 CI 模板 `templates/ci/gitlab-ci.yml` 未显式声明 `fetch`、清理标志与前置清除 `workflow/` 目录。

具体实施规格（已完整吸收 1 轮只读审查全部 P0/P1 意见）：

1. **词段边界敏感键判定 `isSensitiveKey(key)`**（从 `src/adapters/process-tree.ts` 导出）：
   - 严格按以下顺序规范化 `key`：① 驼峰拆分（`([a-z0-9])([A-Z])` → `$1 $2`，`([A-Z]+)([A-Z][a-z])` → `$1 $2`）；② **先转小写 `.toLowerCase()`**；③ 字母与数字边界拆分（`([a-z])([0-9])` → `$1 $2`，`([0-9])([a-z])` → `$1 $2`）；④ 按 `/[^a-z0-9]+/` 切分并过滤空项得到 `words`。
   - 仅当任一单词匹配 `/(?:(?:api|secret)keys?|tokens?|passwords?|passwd|secrets?|credentials?|authorizations?)$/`，或相邻单词满足 `words[i].endsWith('api') && /^keys?$/.test(words[i + 1])` 时返回 `true`。
   - 明确放行（返回 `false`）：`secretary`、`secretary_corp_registered_address`、`SECRETARY_NAME`、`companySecretary`、`secretarial`、`tokenizer`、`tokenized`、`primaryKey`、`plan_key`、`api_version`。
   - 明确拦截（返回 `true`）：`secret`、`secrets`、`client_secret`、`clientSecret`、`JWT_SECRET`、`SECRET2`、`JWT_SECRET2`、`SECRETKEY`、`AWS_SECRETKEY`、`api_key`、`api_keys`、`apiKeys`、`MYAPI_KEY`、`apikey`、`token`、`tokens`、`customTokens`、`TOKEN1`、`password`、`PASSWORD2`、`passwd`、`credential`、`credentials`、`authorization`、`authorizations`。

2. **两步 O(N) 防绕过 `redactText()`**（`src/adapters/process-tree.ts`）：
   - 保留原有 ANSI 转义清理、字面 `secretValues` 替换、私钥块、`Bearer`/`Basic`、URL 用户信息以及 `sk-`/`gh*_`/`glpat-`/`AKIA` 令牌前缀脱敏逻辑不变。
   - 将末尾键值 `.replace(...)` 改为两步扫描器（消除非敏感键吞值绕过与 O(N²) 回溯）：
     - 第一步：仅扫描「键名 + 分隔符」前缀，正则 `/(?<![\w-])(["']?([\w-]+)["']?\s*[:=]\s*)/g`。
     - 第二步：若 `!isSensitiveKey(key)`，**仅推进过该前缀，绝不吞掉后续值区**，确保下一轮 `.exec()` 继续扫描 JSON 字符串内部（如 `message` 字段里嵌有 `password` 赋值）、日志行内部（如 `Error` 前缀后嵌有 `password` 赋值）以及 URL 查询参数（如 `?foo` 含 `1` 后拼 `&access_token` 赋值）。
     - 第三步：若 `isSensitiveKey(key)`，在 `prefixRe.lastIndex` 处用粘性正则 `/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;[\]{}]+/y` 匹配值。仅当 `usageKeys.has(key)` 且原始值匹配 `/^(?:0|[1-9][0-9]*|null)$/u` 时原样保留（字面 `secretValues` 已在前面替换）；否则替换为 `prefix + '"' + REDACTED + '"'` 并推进 `prefixRe.lastIndex`。

3. **扩展显式 `usageKeys` 遥测白名单**（`src/adapters/process-tree.ts`）：
   - 在既有 11 项之外补充 Claude/Codex/OpenAI 确切计数字段：`thinking_tokens`、`ephemeral_1h_input_tokens`、`ephemeral_5m_input_tokens`、`cacheReadInputTokens`、`cacheCreationInputTokens`、`maxOutputTokens`、`thinkingTokens`、`cacheCreationEphemeral5mInputTokens`、`cacheCreationEphemeral1hInputTokens`、`reasoning_tokens`、`reasoningTokens`、`cached_tokens`、`cachedTokens`、`max_output_tokens`、`prompt_tokens`、`completion_tokens`、`promptTokens`、`completionTokens`。
   - 保持显式白名单策略，`customTokens` 即使为非负整数仍必须脱敏（保留 `tests/adapters.test.ts` 现有契约）。

4. **JSON 安全流式脱敏 `Lines.finish()`**（`src/adapters/process-tree.ts`）：
   - 先去除 ANSI 转义；当 `!oversized && !this.sensitiveLine` 且去首尾空白后的文本以 `{` 开头并以 `}` 结尾时，在 `try/catch` 内尝试 `JSON.parse(cleaned)`。
   - 若解析结果为非空普通对象（非数组），调用递归 `redactJsonValue(parsed, secrets, depth)`（最大深度 `64`，超限 fail-closed 返回 `REDACTED`）：
     - 字符串 → `redactText(value, secrets)`；
     - 数组 → 逐元素递归 `redactJsonValue`；
     - 对象 → 用 `Object.fromEntries(...)` 构造（防 `__proto__` 原型污染）；对原始 `key` 调 `isSensitiveKey(key)`，输出键名为 `redactText(key, secrets)`；
       - 若 `isSensitiveKey(key)` 为 `true`：当值为对象或数组时，**仅**对显式白名单容器 `usageContainerKeys`（`output_tokens_details`、`input_tokens_details`、`prompt_tokens_details`、`completion_tokens_details`、`outputTokensDetails`、`inputTokensDetails`、`promptTokensDetails`、`completionTokensDetails`）且非数组时继续递归，其余敏感键下的数组或对象（如 `secrets` 数组、`credentials` 嵌套对象）一律整块替换为 `REDACTED`；当值为原始类型时，仅在 `usageKeys.has(key)` 且为 `null` 或非负安全整数且 `redactText(String(entry), secrets) === String(entry)` 时保留，否则替换为 `REDACTED`；
       - 若 `isSensitiveKey(key)` 为 `false`：继续递归 `redactJsonValue`。
   - 向 `Lines` 传入合并后的 `[...secretValues, ...lineSecrets]`，以兼容多行密钥；序列化为 `JSON.stringify(redacted)` 后再核验不存在任何原始 `secretValues` 子串（若某密钥跨越 JSON 语法分隔符或 JSON 序列化/解析抛错，则安全回退到 `redactText(text, this.secrets)`）。
   - `src/adapters/native.ts` 的 `safeFileOut()` 保持 fail-closed：一旦 `terminal` 含 `[REDACTED]` 或未脱敏敏感内容仍拒绝作为 `fileOut` 返回。

5. **统一全仓剩余敏感键调用点**：
   - `src/adapters/process-tree.ts` 的 `environmentSecrets()` 改用 `isSensitiveKey(key)`（保留既有 `enabled`/`mode`/`flag` 及布尔占位值排除逻辑）。
   - `src/engine/prompt-builder.ts` 的 `safePromptText()` 改用 `isSensitiveKey(key)` 回调函数清理已脱敏占位符前缀。
   - `src/engine/runner-delivery.ts` 的 `redactEvidence()` 与 `promptNote()` 改用 `isSensitiveKey(key)`，并将 `promptNote()` 与 `safePromptText()` 的单/双/无引号占位符匹配对齐。

6. **保护 `candidate_audit.diff` 裁剪优先级**（`src/engine/prompt-builder.ts` 与 `src/cli/workflows.ts`）：
   - `src/engine/prompt-builder.ts` 的 `fitBudget()`：先缩减并移除 `matched_references`、再移除 `compound_solutions`、再缩减并移除 `skill_guide`，之后才裁剪 `candidate_audit.diff`；裁剪 `candidate_audit.diff` 时改用 `safePromptText(pack.candidate_audit.diff, secrets, target)` 取代裸 `clipUtf8`，避免刚好切在敏感键分隔符后误触信封敏感检查。
   - `src/cli/workflows.ts` 的 `buildPrompt()` 64 KiB 裁剪队列：将删除 `matched_references`、`compound_solutions`、`skill_guide` 移到清空 `candidate_audit.diff` 之前。

7. **加固通用 GitLab CI 模板**（`templates/ci/gitlab-ci.yml`）：
   - 在 `workflow-verify.variables` 中显式设置 `GIT_STRATEGY: fetch`、`GIT_DEPTH: "0"`、`GIT_CLEAN_FLAGS: "-ffdx"`、`GIT_FETCH_EXTRA_FLAGS: "--prune --quiet --no-tags"`，并用简短注释说明保留 `GIT_DEPTH: "0"` 的必要性及禁止项目 CI/CD 变量把清理标志覆盖为 `none`。
   - 在 `workflow-verify.script` 紧接 `set -eu` 之后立即执行 `rm -rf -- workflow`（早于退出码 `64` 的参数校验，防止 `artifacts: when: always` 上传上一轮残留产物）。

8. **版本升号 `0.5.2` 与测试覆盖**：
   - 将 `package.json:3`、`package-lock.json:3,9` 升为 `"0.5.2"`，保持严格 3 项纯 JS 运行依赖（`ajv`、`ajv-formats`、`yaml`）。
   - 同步更新 3 份既有测试（附锁定 `spec_revision` 的 `test_diff_justification`，零删测、零新增跳过、零弱化断言）：
     - `tests/report-format-and-release.test.ts`（第 15、18、19、20 行 `0.5.1` → `0.5.2`）；
     - `tests/external-project-binding.test.ts`（第 12 行 `fw-v0.5.1` → `fw-v0.5.2`）；
     - `tests/environment-and-evidence-consistency.test.ts`（第 417-420 行更新为两段断言：先验证略紧预算 `fullPackBytes - 1_200` 下先裁 `matched_references` 并保持 `diff_truncated === false`，再验证更紧预算下 `candidate_audit.diff` 被正确前缀裁剪且 `diff_truncated === true`）。
   - 新增 `tests/v052-redaction-audit-and-ci-template.test.ts`（第 43 份测试文件），完整验证上述 1–7 项行为与边界反例。

### 1.2 四态标注
- **`confirmed`**：上述 8 项改动、严格 3 项纯 JS 运行依赖、零弱化既有断言、合后升级本机全局 CLI 至 `fw-v0.5.2` 并同步 `hkbcs`、`platform`、`workflow-demo` 与对应 Bot。
- **`assumed`**：Node.js ≥ 22；本轮仅打本地 `fw-v0.5.2` 标签，不执行 `git push`、不修改任何业务仓 `.workflow/project.yaml` 或 `hkbcs` 的 `workflow/qa-215` 分支、不删除 `hkbcs` 工作树。
- **`open`**：无阻塞业务决策。
- **`out_of_scope`**：业务仓 `workflow/qa-215` 分支切换、跨平台矩阵复测、`git push`、远端 `batch_mode` CI。

---

## 二、写入与禁改范围（`write_paths` / `forbidden_paths`）

- **`write_paths`**：
  - `package.json`
  - `package-lock.json`
  - `src/adapters/process-tree.ts`
  - `src/adapters/native.ts`
  - `src/engine/prompt-builder.ts`
  - `src/engine/runner-delivery.ts`
  - `src/cli/workflows.ts`
  - `templates/ci/gitlab-ci.yml`
  - `tests/external-project-binding.test.ts`
  - `tests/report-format-and-release.test.ts`
  - `tests/environment-and-evidence-consistency.test.ts`
  - `tests/v052-redaction-audit-and-ci-template.test.ts`（新增）
- **`forbidden_paths`**：
  - `docs/`、`README.md`、`contracts/`、`.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`examples/`

---

## 三、验收条件（AC — 严格一命令一 AC）

| AC | 必测 | 检查命令 | 验收标准（Given / When / Then） |
| --- | :---: | --- | --- |
| **AC-1** | 是 | `self-check` | Given 更新后的源码与版本清单，When 执行 `self-check`（`npm run build`、`--version === fw-v0.5.2`、运行依赖检查），Then 编译零报错、版本输出 `fw-v0.5.2`、运行依赖仍仅为 `ajv`、`ajv-formats`、`yaml`。 |
| **AC-2** | 是 | `fixed-e2e` | Given 全部 43 份测试文件（42 份既有 + 新增 `tests/v052-redaction-audit-and-ci-template.test.ts`），When 执行 `fixed-e2e` 全量低并发回归（`--test-concurrency=2`），Then 全部用例零失败、零取消、仅保留既有 1 条 `real-cli-smoke` 默认跳过，3 份既有测试仅按 `test_diff_justification` 调整，且新测试证实词段边界放行 `secretary_*` 并拦截 `SECRET2`/`SECRETKEY`/`apiKeys`、两步 `redactText` 堵死非敏感键吞值绕过、`usageKeys` 显式放行新增 Claude/Codex 字段而仍拦 `customTokens`、JSON 流式脱敏不撑爆 Claude `stream-json` 且拦截敏感容器并保留 `safeFileOut` fail-closed、`fitBudget` 与 64 KiB `buildPrompt` 先裁参考/经验/指南保住 `candidate_audit.diff`、`gitlab-ci.yml` 声明 `fetch` + `GIT_DEPTH: "0"` + `GIT_CLEAN_FLAGS: "-ffdx"` + `--prune` 并在退出 64 前清空 `workflow/`。 |

---

## 四、10 秒只读预检记录

1. **基线测试**：42 份测试文件，357 通过 / 0 失败 / 1 默认跳过（`FW-0429` @ `031e6e4`）。
2. **版本与依赖引用检索**：`0.5.1` 在可执行与测试侧仅命中 `package.json:3`、`package-lock.json:3,9`、`tests/external-project-binding.test.ts:12`、`tests/report-format-and-release.test.ts:15,18,19,20`。
3. **关联测试核查**：`tests/environment-and-evidence-consistency.test.ts:417-420` 依赖旧 `fitBudget` 顺序，已列入 `write_paths`；`:481-494`（55 KB 描述触发清空 Diff）与 `tests/contracts-and-init.test.ts:853` 经核对仍保持兼容。
4. **模板测试核查**：`tests/remote-requirements.test.ts:58-73` 与 `tests/gitlab-cli.test.ts:52-75` 直接经 `YAML.parse` 执行 `workflow-verify.script[0]`，完全兼容。
5. **命名守卫与沙箱提示**：新测试文件名无黑名单词。Codex 沙箱限制回环端口监听，开发期仅需运行 `npm run build` 与无网络单测；完整 43 份 `fixed-e2e` 由引擎在沙箱外正式执行。

---

## 五、设计期独立只读审查记录（已完成）

- **审查方式**：1 轮物理只读子 Agent 代码审查（基线 `a690984`；审后工作区零改动）。
- **审查结论**：共拦截 **4 P0 / 3 P1 / 2 P2**，已全部闭环吸收进第 1.1 节规格：
  - **P0-1**：将单次全吞式键值正则改为两步 O(N) 扫描器，堵死 `message` / `Error` / URL 查询参数等非敏感键吞值绕过；
  - **P0-2**：`redactJsonValue` 敏感键下仅允许 `usageContainerKeys` 白名单容器递归，其余敏感键下的数组与嵌套对象一律整块脱敏；
  - **P0-3**：固定 `isSensitiveKey` 规范化顺序（先驼峰拆分、再小写、再字母数字拆分），补齐 `api_keys`/`apiKeys`/`MYAPI_KEY`/`SECRETKEY` 等复合及复数词匹配；
  - **P0-4**：将 `tests/environment-and-evidence-consistency.test.ts`、`tests/report-format-and-release.test.ts`、`tests/external-project-binding.test.ts` 及 `package-lock.json` 列入 `write_paths` 并配 `test_diff_justification`；
  - **P1-1**：JSON 对象键名也过 `redactText`（`Object.fromEntries` 防原型污染）、合并 `secretValues` 与 `lineSecrets`、限制递归深度 `64` 防栈溢出、处理 ANSI 包裹 JSON、数值白名单改为 `redactText` 子串安全校验；
  - **P1-2**：`rm -rf -- workflow` 置于 `set -eu` 之后脚本最开头，并显式写入 `GIT_CLEAN_FLAGS: "-ffdx"`；
  - **P1-3**：`fitBudget` 裁剪 `candidate_audit.diff` 改用 `safePromptText` 防切在敏感键分隔符后触发信封错误；
  - **P2-1 / P2-2**：补充 Codex/OpenAI 常用 `usageKeys`；`promptNote` 与 `safePromptText` 匹配规则对齐；`fitBudget` 同步在裁剪 Diff 前释放 `skill_guide`；`GIT_FETCH_EXTRA_FLAGS` 保留 `--quiet`。

---

## 六、实施与验收记录

- **交接快照**　任务 FW-0430 · 运行 906369e1-dcb5-49a6-86f1-a59486daf2cc · 本地 · MR 未绑定 · 候选 a458e2bf05ffa1d5582630e6897f6f8332a13548 · 独立 QA 通过 · 请求 74383e0d-87a9-435a-a948-67f7d9ba5281 · 证据 result.json、result-seal.json · 首份回执 fixed-client-599800268dccaee3675756704b7c899c.json
- 2026-12-24，本地开发分支 `codex/workflow-lightweight`，设计基线 `48e59df3ad01053882abd3d1b1f6410ea185628d`。
- **完整审计轨迹**：
  - 原单 `b453def3-6992-4051-b653-f0a95c92f189` 首轮候选 `2976055`（Codex `gpt-6.2-sol high`）在 `fixed-e2e` 中检出 3 项既有 `qa-convergence-gc-and-init.test.ts` 用例失败（新 `safeFileOut` 解码 JSON 后因可选 `blocked_files` 含敏感诊断路径整包拒收）；GLM-5.4 判 `failed` / `product_defect` 后进入 `FixingProduct`，Codex 产出修复候选 `a458e2bf05ffa1d5582630e6897f6f8332a13548`（在 `src/adapters/native.ts` 仅针对私有 `fix` File-Out 丢弃不安全的 `blocked_files` 条目后继续执行 `redactJsonValue` 校验，保留 `blocked_reason`、非 `fix` 阶段与 `stdout` 路径严格 fail-closed，并同步 `tests/external-project-binding.test.ts:307` 版本匹配正则）；第 2 轮 `fixed-e2e` 实测 43 份套件 **365 通过 / 0 失败 / 0 取消 / 1 默认跳过**（`output/fw0430/validation-Olrzsq/tests.stdout`）；但第 2 轮 GLM-5.4 在旧版宿主 CLI `fw-v0.5.0` 下遭遇 `test runtime failed`（旧版脱敏/JSON 污染缺陷），原单原样保留；
  - 官方 `reverify` 运行 `906369e1-dcb5-49a6-86f1-a59486daf2cc`（`claude-glm:glm-5.4 high`，`output/fw0430/check-reverify.cjs` 在 `< 3.4 KiB` 合并回执预算内附带 3 份改动测试的精确 `-U0` 基线 diff 与旧版宿主兼容说明）：`self-check`（`exit 0`）与 `fixed-e2e`（`exit 0`，43 份套件 **365 通过 / 0 失败 / 0 取消 / 1 默认跳过**，`output/fw0430/validation-FYyRWO/tests.stdout`）均未截断，独立 QA 判 `passed`，`SEAL_MATCH: true`、`REQUEST_MATCH: true`、`SHA_MATCH: true`。
- **补记设计外细节核对**：① `src/adapters/native.ts:110-122` 新增私有 `fix` 阻断回执丢弃不安全 `blocked_files` 的挽救逻辑，与 `src/cli/workflows.ts` 既有过滤口径一致，未放宽 `blocked_reason`、非 `fix` 阶段或 `stdout` 安全边界；② `tests/external-project-binding.test.ts:307` 同步更新 `doctor` 输出中的 `fw-v0.5.2` 版本正则，未弱化断言。
- **真实业务场景只读复放（基于合入后新编 `dist/`）**：
  - `hkbcs` `f4aa85e1` 第 288 行模式（`secretary_corp_registered_address` 单引号中文值 + 9 项新版 Claude 遥测整数字段 + `output_tokens_details`）：`redactText`、`redactJsonValue` 与 `runProcess` 流式往返全部 `PASS`（保留业务字段与遥测数字，JSON 结构零损坏）；
  - `hkbcs` `600aa0fb` `assembleStageContext` 紧预算复放：`matched_references` 被优先移除，`candidate_audit.diff` 完整保留（`13,322` 字符未截断）。
- **收尾与未验证边界**：经 `approve --merge` 收尾 `Done` 并快进合入 `a458e2bf`，重编 `--version` 输出 `fw-v0.5.2`，`gc --project . --json` 确认零孤立工作树。后续纯文档/Layer A 提交同步 `.agents/references/gitlab-and-remote-ci.md`、`docs/guides/advanced-reference.md`、`README.md`、`docs/README.md`、`docs/architecture/framework-blueprint.md` 并打本地标签 `fw-v0.5.2`（未推送）。真实 Claude CLI 联调（`real-cli-smoke` 默认跳过）、真实 GitLab Runner 上的 `fetch` 与 `parallel_checks`、Linux 容器、Windows 原生与 WSL 2 仍未复测。
