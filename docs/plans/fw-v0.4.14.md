# fw-v0.4.14 · 多后端配置隔离、无头只读修复与跨项目减负

2026-12-15，FW-0414，基线 `2434bd7`（`fw-v0.4.13-rc.1`）。沿用单调度器、隔离工作树、静态红线、独立只读 QA、配置指纹和人工合并顺序；不引入外部代理/路由框架或第二套配置体系。

## 范围与决定

- **confirmed**　支持 `RuntimeSpec.config_dir` 多后端隔离：允许在全局配置中用同一 `claude` 壳子同时登记多个独立后端目录（如不同 Anthropic 兼容供应商，支持 `effort: max` 与 `--tools Read,Glob,Grep` 白名单、`--probe-qa` 原生预检），同时支持 `codex` 独立 `CODEX_HOME`，原生 `codex` 与原生 `zcode` 自由共存、互不强迫套壳。
- **confirmed**　修复 `AntigravityAdapter`（`agy`）只读无头 QA 缺陷：只读 `--mode plan` 模式不再传 `--disable-slash-commands`（消除 `--mode plan has no effect` 导致无头尝试调 `command` 被拒的故障），写模式保留 `--disable-slash-commands`。
- **confirmed**　跨项目配置减负与兼容默认值：当项目使用 `profiles` 省略通用样板段时，自动补齐内置默认 `agent_hosts.developer`、`tool_profiles.{dev-write,qa-readonly,no-tools}` 与本地 `environment_targets.isolated-project`，降低新项目接入成本，100% 向后兼容既有完整配置。
- **confirmed**　远端检查状态与 `.agent-runtime/runs/` 解耦：单条远端检查的幂等状态新写入迁至 `.agent-runtime/remote-checks/<key>/state.json`，读取时向后兼容旧路径 `.agent-runtime/runs/remote-<key>/state.json`，保持 `.agent-runtime/runs/` 仅存真实交付运行单。
- **confirmed**　轻量化 `project-compound` 触发与 Bot 会话边界规约：更新总控 Skill、Bot 托管模板与 `project-compound` 规范——正常一次通过的交付不触发、不打扰，仅在经历返修或合后环境实测发现真实问题时由 Bot 收尾顺口附 1 句确认（不回复默认跳过）；明确个人/运维习惯记 `MEMORY.md`、团队共享业务不变量记 `docs/solutions/`（硬约束优先）；明确独立业务需求建议独立 Bot 会话、Home Chat 仅做总控看板。
- **out_of_scope**　不接入 OpenCode / CC Switch 等外部框架；不硬编码任何业务项目名、IP、Runner 或凭据；不新增模型池、自动切模型或自动合并。

## 设计与架构改动

沿用既有分层与状态机，无破坏性协议变更：

1. **多后端 `config_dir` 隔离（`contracts/agent-config.schema.json`、`src/types/index.ts`、`src/adapters/{claude,codex,native,options}.ts`、`src/cli/{probe-qa,role}.ts`）**
   - `RuntimeSpec` 新增可选 `config_dir?: string`（非空、无控制字符、拒绝敏感文本；`mock` 禁止；仅 `kind: 'claude' | 'codex'` 允许设置，其他 `kind` 在 `optionError` / 配置校验中显式报错）。
   - `ClaudeAdapter`：当 `runtime.config_dir` 已设置时，支持 `~/` 展开并经 `O_NOFOLLOW` 读取 `${config_dir}/settings.json` 中的 `ANTHROPIC_*` / `CLAUDE_CODE_*` 键值；将子进程 `CLAUDE_CONFIG_DIR` 设为展开后的目录，**先清除父进程 `process.env` 中残留的 `ANTHROPIC_*` / `CLAUDE_CODE_*`**（防止全局 `~/.claude/settings.json` 或 shell 环境变量串台污染目标后端），再注入该 `config_dir/settings.json` 中的键值；当 `request.effort` 显式指定（如 `max`）时仍移除 `CLAUDE_CODE_EFFORT_LEVEL` 以确保 `--effort` 准确生效。未配置 `config_dir` 时保持原有 `~/.claude/settings.json` 行为不变。
   - `CodexAdapter`：当 `runtime.config_dir` 已设置时，将子进程 `CODEX_HOME` 设为展开后的目录。
   - `native.ts`（`probeEnvironment`）与 `probe-qa.ts`：只读合成探测正确透传该 `config_dir` 展开后的 `CLAUDE_CONFIG_DIR`/`CODEX_HOME` 与对应提供商环境变量，严禁透传工作流凭据（如 GitLab Token）。
   - `role.ts`（`role show`）：`candidates` 除已有 `profiles` 外，补充列出全局/项目中已登记的可用其他 `runtime` 名称（排除当前与 `mock`，严禁输出凭据或敏感路径），方便自然语言推荐切换。

2. **`AntigravityAdapter` 只读无头修复（`src/adapters/antigravity.ts`）**
   - 只读模式（`!writable`）传 `--sandbox --mode plan --output-format text ...`（不传 `--disable-slash-commands`），使 `--mode plan` 真正生效；若只读 prompt 意外以 `/` 开头则前置安全非命令提示行防御 slash 展开。写模式（`writable`）继续保留 `--mode accept-edits --disable-slash-commands`。

3. **跨项目内置默认与精简示例（`src/config/loader.ts`、`config/project.example.yaml`、`README.md`、`docs/advanced-reference.md`）**
   - `loadConfig` 在 `validateContract` 前，对 `profiles`（含非简写配置）引用的内置名称自动补齐缺失的默认值：`agent_hosts.developer`（`{ kind: 'local' }`）、`tool_profiles['dev-write']`（`['workspace-write']`）、`tool_profiles['qa-readonly']`（`['Read', 'Glob', 'Grep']`）、`tool_profiles['no-tools']`（`[]`），以及本地目标引用的 `environment_targets['isolated-project']`（`localEnvironment('local-project')`）；显式定义的同名配置完全保留不被覆盖。
   - 更新 `README.md`、`docs/advanced-reference.md`、`config/project.example.yaml`：清晰说明「全局 `config_dir` 多后端（Claude 壳多兼容后端 + 原生 Codex/ZCode 共存）+ 项目 15–25 行极简配置」范式，零业务/内网硬编码。

4. **远端检查状态独立存放（`src/engine/store.ts`、`src/engine/dispatcher.ts`）**
   - `FileStateStore` 新增受保护的 `readRemoteIntentState` / `writeRemoteIntentState`（路径 `.agent-runtime/remote-checks/<key>/state.json`，目录 `0700`、文件 `0600`、`O_NOFOLLOW` 原子替换），`dispatcher.ts` 新写入全部落盘至 `remote-checks/`；读取时先查 `remote-checks/<key>/state.json`，未命中再回退读取旧 `.agent-runtime/runs/remote-<key>/state.json`，兼容历史与在途对账。

5. **轻量化 `project-compound` 与 Bot 会话边界（`templates/orca/bot-soul.md`、`.agents/skills/project-orchestrator/SKILL.md`、`.agents/skills/project-compound/SKILL.md`）**
   - Bot 托管模板与总控 Skill 增加两项简明规约：① 每个独立业务需求建议独立会话、Home Chat 做总控看板不串上下文；② 仅在交付发生返修或合后环境实测发现真实问题时，由 Bot 在汇报收尾顺口附 1 句确认是否沉淀硬测试或一页经验（不回复默认跳过），正常一次过的单不打扰；明确个人/运维习惯记 `MEMORY.md`，团队共享业务不变量记 `docs/solutions/`（硬约束优先）。
   - `package.json` 与 `package-lock.json` 升至 `0.4.14-rc.1`。

## 兼容与回退

- 100% 向后兼容现有 `.workflow/project.yaml`（含既有完整定义）、未配置 `config_dir` 的 `claude`/`codex`、以及旧 `.agent-runtime/runs/remote-*` 历史记录。
- 回退方式：切回 `fw-v0.4.13-rc.1` 安装包与提交 `2434bd7`；新增的 `.agent-runtime/remote-checks/` 目录对旧版无害，移除全局配置中的 `config_dir` 字段即可回退。

## 验收条件（AC）

- **AC1（必选 · `fixed-e2e`）**：`RuntimeSpec.config_dir` 在 schema 与配置校验层仅允许 `claude`/`codex`（拒绝 `mock` 及其他 `kind`）；`ClaudeAdapter` 使用 `config_dir` 时正确设置 `CLAUDE_CONFIG_DIR`、清除父进程残留 `ANTHROPIC_*`/`CLAUDE_CODE_*` 并仅注入该目录 `settings.json` 中的提供商变量（`request.effort` 如 `max` 精确覆盖 `CLAUDE_CODE_EFFORT_LEVEL`），未设 `config_dir` 时保持原行为；`CodexAdapter` 正确设置 `CODEX_HOME`；`probeQa` 透传 `config_dir` 隔离环境且不泄工作流凭据；`role show` 列出已登记可用 `runtime` 候选且无凭据泄露。
- **AC2（必选 · `fixed-e2e`）**：`AntigravityAdapter` 只读模式传 `--sandbox --mode plan` 且不传 `--disable-slash-commands`，写模式保留 `--mode accept-edits --disable-slash-commands`，既有只读/隔离边界测试全部通过。
- **AC3（必选 · `fixed-e2e`）**：`profiles` 引用内置 `developer` / `dev-write` / `qa-readonly` / `no-tools` / `isolated-project` 时省略样板段仍可被 `loadConfig` 自动补齐并通过校验，显式定义项不被覆盖；既有 `setup`、`init --minimal` 与合并示例契约测试零破坏。
- **AC4（必选 · `fixed-e2e`）**：远端检查 `RemoteIntent` 新写入落盘至 `.agent-runtime/remote-checks/<key>/state.json`（不污染 `.agent-runtime/runs/`），读取优先查 `remote-checks/` 并兼容回退读取旧 `.agent-runtime/runs/remote-<key>/state.json`。
- **AC5（必选 · `self-check` & `fixed-e2e`）**：版本升至 `0.4.14-rc.1`；更新 `bot-soul.md`、`project-orchestrator`、`project-compound`、`README.md`、`docs/advanced-reference.md` 与 `config/project.example.yaml`（含会话边界、返修后轻量 compound 提示与多后端极简范式，零业务/内网硬编码）；`npm run build` 与全量 `npm test` 全部通过，无删测或削弱断言。

## 实施与验收记录

- **交付基线与过程**：基于公开基线 `2434bd7`（`fw-v0.4.13-rc.1`），由 `fw-v0.4.13-rc.1` 锁定调度器在隔离工作树执行全流程交付（开发与返修：`gpt-6.2-sol`，独立只读 QA：限制仅暴露 `Read/Glob/Grep` 的独立客户端模型）。首轮独立 QA 精准捕获 1 处旧测试夹具路径迁移遗漏并归类为 `test_defect`，经自动测试返修后最终候选 `bd73e0d`（脱敏整理发布为 `054dadd`）通过静态门禁、全量回归与独立只读 QA（`AwaitingMerge` / `qa: "passed"`）。
- **干净环境回归**：`npm ci && npm run build && npm test -- --test-concurrency=3` 全部通过（219 项中 218 项通过、0 失败、1 项默认跳过的 opt-in 真实客户端冒烟）；`git diff --check` 通过。
- **使用说明**：`RuntimeSpec.config_dir` 允许同一 `claude` 壳挂载多个隔离配置目录（如不同 Anthropic 兼容供应商，支持 `effort: max` 与 `--probe-qa`），同时原生 `codex`（可选独立 `CODEX_HOME`）与原生 `zcode` 自由共存；回退至 `0.4.13` 前须确认无在途远端检查（因新状态写入 `.agent-runtime/remote-checks/`）。
