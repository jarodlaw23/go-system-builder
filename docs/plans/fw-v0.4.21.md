# fw-v0.4.21 · 本机私有仓外项目配置绑定与接入来源版本核验（候选 `fw-v0.4.20-rc.1`）

2026-12-20 · `FW-0421` · 用户已确认按推荐路线实施并完成端到端验收。仓库 `go-system-builder`，分支 `codex/workflow-lightweight`，基线 `a13401db514bc2bc4931ea813a8f3270cd5542ec`（承接 `FW-0420` 已验提交 `d857f5671cc4505b1f4c27f9ef8be63705058f9c`）。本批将包版本升至本地候选 `0.4.20-rc.1`（`agent-workflow --version` 输出 `fw-v0.4.20-rc.1`），不推送远端、不覆盖正有活跃任务的全局安装。

## 1. 确认范围（四态标注）

- `confirmed` 实现本机私有设置目录下的仓外项目配置登记（`agent-workflow project show|list|bind|unbind`），将外部项目配置置于项目层（与 `.workflow/project.yaml` 同层互斥），使业务仓无需提交 `.workflow/` 或 `.agents/` 即可接入统一工作流，且与任务级 `role set` / 运行快照及显式 `--override` 正交叠加。
- `confirmed` 外部登记仅接受显式 `--project DIR`，按规范化主检出路径（`realpath`）及可核实仓库身份（主检出、`git_common_dir`、根提交集合 `root_commits`、脱敏本地远端列表 `remotes`）匹配。重名不同路径、目录移动、同路径换为非 Git/空仓/不同根提交仓库、修改或增删远端地址、或仓内存在 `.workflow/project.yaml` / `.workflow/agents.yaml` 时一律硬阻断，绝不串用或静默掩盖。
- `confirmed` `project bind` 与 `project unbind` 默认只读预览（加 `--apply` 才落盘）；预览与 `project show|list` 不触碰业务仓、Git 元数据、Bot 配置、远端或本机私有设置目录。正式绑定仅在 `<canonicalGlobalDir>/projects/<sha256(canonicalRoot)>/`（`0700`/`0600` 权限）持久化，禁止与业务仓双向包含，禁止将任何凭据或 URL 用户口令/查询令牌落盘。已绑定项目用 `project bind --project DIR --force [--apply]`（未传 `--from`）时默认保留既有仓外 `project.yaml` 原文与注释、仅校验配置并刷新仓库身份；显式传 `--from FILE` 时替换仓外 `project.yaml`。
- `confirmed` 注册信息贯穿 `doctor --project`、`role show|set|clear|default`、`approve`（配合 `--request FILE`）、`run delivery`、`run --task`、`gitlab bootstrap|next|branches|close`、`dispatch --once`、`run test`、`resume`、`submit`、`reverify`、`cancel`、`approve --merge` 与 `migrate`（`keep_skills` 读取）。仓外绑定项目的 `role default --apply` 仅持私有设置目录租约锁原子更新仓外 `project.yaml`，不在业务仓创建 `.agent-runtime/leases`。外部配置变更改变 `config_hash`，受运行指纹、任务快照、工具权限与审批门禁约束。
- `confirmed` `project show` 与 `doctor --project` 显示当前框架版本、项目配置来源（仓外绑定 / 仓内 `.workflow` / 未配置）、34 项受管 Skill 与参考资料实际来源（全部回退框架包 / 仓内同步一致 / 仓内差异或软链副本遮蔽框架默认）、业务入口（`AGENTS.md`、`CLAUDE.md`、`docs/README.md` 保留状态）及可选 `--orca-bot NAME` 托管块状态。
- `assumed` 未绑定项目的 `loadConfig` 仅做一次私有绑定路径只读检查（`ENOENT` 即返回），不覆盖 `options.projectRoot` 原值，对既有非 Git 夹具与仓内项目保持零额外 `git` 调用与 100% 原有行为。
- `open` 无待决项。
- `out_of_scope` 不修改状态机、静态删测红线（`gates.ts`）、契约 Schema（`contracts/`）或远程执行器协议；绑定与正式交付分别授权（正式交付仍写 `.agent-runtime/` 与本地 Git 引用，要求原工作区绝对零写入时应在已提交基线的独立克隆副本上绑定执行）；不触碰本机正在运行的其他业务任务或全局安装目录。

## 2. 架构分线与信任边界（`arch` / `advanced` · 分线 A + B）

### 分线 A：存储拓扑、软链安全、崩溃恢复租约与凭据零落盘

1. **规范化路径与双向隔离（`src/config/registry.ts`）**
   - 对 `globalDir = dirname(resolve(globalPath ?? defaultGlobalConfig().path))` 取最近已存在祖先目录的 `realpath` 再拼接剩余段得到 `canonicalGlobalDir`，令 `projectsRoot = join(canonicalGlobalDir, 'projects')`（兼容 macOS `/var -> /private/var`、`/tmp -> /private/tmp`）。
   - 定位绑定键时用局部变量 `canonicalProjectRoot = await realpath(projectRoot).catch(() => resolve(projectRoot))` 计算 `hash = sha256(canonicalProjectRoot)`，**绝不改写 `loadConfig` 中原有的 `options.projectRoot`**（保持 `runtime.config_dir` 相对路径解析与既有契约一致）。
   - 写入前执行**双向包含禁止校验**（`projectsRoot` 与 `canonicalRoot` 互不相等且互不为前缀子路径）；自 `canonicalGlobalDir` 向下对 `projects`、`.locks`、`<hash>`、`binding.json`、`project.yaml` 逐级 `lstat` 拒绝符号链接。
   - POSIX 下 `projectsRoot`、`.locks` 与 `entryDir` 目录强制 `0700`（`(mode & 0o077) === 0`），`binding.json` 与 `project.yaml` 强制普通文件（`isFile()`、`nlink === 1`、`O_NOFOLLOW`、`size <= 65_536`、`(mode & 0o077) === 0`）。权限过宽、软硬链接或半残缺条目（缺任一文件）一律报错拒绝。

2. **崩溃可恢复的 PID 租约与无撕裂原子发布**
   - 在 `<projectsRoot>/.locks/<hash>` 实现与 `src/engine/lease.ts` 同协议的 PID 租约：`mkdtemp(join(locksDir, '.new-'))` 写 `0600` 的 `owner-<uuid>.json`（`{ pid, host, fencing_token }`）并 `rename` 到 `.locks/<hash>`；撞锁时若同主机 `process.kill(owner.pid, 0)` 报 `ESRCH` 则自动回收死锁，落盘前核验 `fencing_token`，释放时删 `owner` 与空锁目录。
   - **首次绑定整目录原子发布**：`entryDir` 不存在时，在 `projectsRoot` 下建 `0700` 暂存目录 `.staging-<rand>`，写完、`chmod(0o600)` 并 `fsync` `project.yaml` 与 `binding.json` 后单次 `rename(stagingDir, entryDir)` 发布，防并发无锁只读观察到半残缺目录；`--force` 更新或 `role default --apply` 在 `projectsRoot` 下用 `.tmp-<rand>` 单文件原子 `rename` 覆盖目标文件。
   - `project list` 枚举 `projectsRoot` 时跳过 `.locks` 及 `.staging-*`/`.tmp-*` 暂存项，仅扫描 `/^[0-9a-f]{64}$/` 条目（遇非预期软链或杂项仍报错）。

3. **远端 URL 与配置凭据剥离**
   - 读取 `git config --local --null --get-regexp '^remote\..*\.url$'`：仅当错误精确为 `'Git config failed (1)'` 时记为 `[]`；按 `\0` 切分条目、按首个 `\n` 分离 `remote.<name>.url`（支持含 `.` 远端名）与 URL。
   - **严格区分 URI 与 SCP 格式剥离凭据**：
     - 仅当 `/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)`（显式含 `://`）时用 `new URL(raw)` 解析，清空 `username`、`password`、`search`、`hash`；
     - 不含 `://` 的 SCP 地址（避免被 `new URL` 误解析为 opaque scheme！）若含 `@`（`prefix@host:path`），剥离 `@` 前的 `:secret` 口令段（及含令牌特征或命中敏感环境变量的用户段，如仅保留无口令安全用户名或统一规范为无口令 `user@host:path` / `host:path`，只要含 `:` 或命中密钥即剥离口令/令牌），最后统一过 `redactText(sanitized, environmentSecrets())`。
   - `project bind --from FILE` 若 `redactText(rawText, environmentSecrets()) !== rawText` 直接拒绝；无论是否传 `--from`，均以 `{ projectRoot: canonicalRoot, globalPath, projectConfig, projectLayerName: 'external-project', ignoreExternalBinding: true }` 调 `loadConfig` 做完整契约与 `token_env` 校验。

### 分线 B：身份核验、图层合并与 CLI 契约

1. **仓库身份采集与运行期校验**
   - `project bind` 先过 `assertWorktreeCapability(dir)`，再只读采集 `canonical_root`、`git_common_dir`（等于 `--absolute-git-dir`）、`root_commits`（`git rev-list --max-parents=0 HEAD` 排序去重 40 位 SHA 非空数组，空仓拒绝绑定）与排序后的脱敏 `remotes`。
   - 运行期 `verifyExternalBinding`（仅当 `entryDir` 存在时执行；未绑定遇 `ENOENT` 直接返回，零 `git` 调用）：
     1. 若 `canonical_root` 下存在 `.workflow/project.yaml` 或 `.workflow/agents.yaml`（`lstat` 非 `ENOENT`），立即抛 `Conflicting project configuration: external project binding and in-repo .workflow configuration cannot both be active`；
     2. 核对当前目录仍为主检出且 `canonical_root`、`git_common_dir`、`root_commits`、`remotes` 与 `binding.json` 完全一致（不调 `git worktree list`；目标目录退化为非 Git 目录、空仓或关联工作树导致 `git` 返回非 `ENOENT` 错误时，统一包装为 `External project binding identity mismatch`）。

2. **配置图层、CLI 命令与来源核验**
   - **图层顺序（`src/config/loader.ts`）**：未绑定为 `global → agents.yaml → project.yaml → override`；已绑定仓外配置为 `global → external-project → override`。`effort === 'default'` 清除继承同时匹配 `source === 'project.yaml' || source === 'external-project'`。`loadConfig` 返回 `projectSource: { kind: 'external' | 'in-repo' | 'none'; path?: string; bindingPath?: string }`。
   - **`agent-workflow project`（`src/cli/project.ts`、`src/cli/index.ts`）**：
     - `project bind --project DIR [--from FILE] [--global FILE] [--apply] [--force] [--json]`：必须显式传 `--project DIR`；仓内含 `.workflow/*.yaml` 拒绝；已绑定未加 `--force` 拒绝（`Project is already externally bound; pass --force to replace it`）；已绑定加 `--force` 未传 `--from` 时保留既有仓外 `project.yaml` 原文与注释仅刷新身份，传 `--from` 时替换配置；无 `--apply` 双零写入预览，有 `--apply` 原子落盘私有目录。
     - `project unbind --project DIR [--global FILE] [--apply] [--json]`：必须显式传 `--project DIR`；支持现存路径、悬空软链或已删除/移动路径（取最近存在祖先 `realpath` 拼接定位原绑定键），不校验目标仓 `.workflow` 冲突或 Git 身份；无 `--apply` 零写入预览，有 `--apply` 持锁移除条目。
     - `project show [--project DIR] [--global FILE] [--orca-bot NAME] [--json]` 与 `project list [--global FILE] [--json]`：纯只读零写入。`project list` 返回各条目 `status`（`valid` / `missing_directory` / `identity_mismatch` / `in_repo_conflict`）。`project show` 返回框架版本 `fw-v0.4.20-rc.1` 与安装包路径、配置来源与核验状态、34 项受管资产状态（`framework-only` / `in-repo-synced` / `in-repo-drifted`，仓内软链安全计入差异/自定义遮蔽项不抛错）、`AGENTS.md`/`CLAUDE.md`/`docs/README.md` 状态、可选 `--orca-bot NAME`（校验合法名称，区分 `current`/`outdated`/`unmanaged`/`malformed`/`missing`，遇 `malformed` 或绑定冲突/失配退出 `1`），并附原工作区零写入的独立克隆副本建议。
   - **联动入口**：
     - `src/cli/role.ts`：`role show` 含 `projectConfigSource`；仓外项目的 `role default` 先过 `verifyExternalBinding` 并传 `projectLayerName: 'external-project'`，预览零写入，`--apply` 持私有目录锁原子更新仓外 `project.yaml`（检测并发冲突、保留注释，业务仓不建 `.agent-runtime/leases`）。
     - `src/cli/index.ts`：`doctor --project` 输出项目配置来源与规则/技能来源摘要（含框架版本与差异遮蔽提示）；仓外绑定报错在 `catch` 中原样抛出退出 `1`。
     - `src/cli/gitlab.ts`：报错保留前缀 `'GitLab configuration is required in .workflow/project.yaml (or external project binding)'`。
     - `src/cli/migrate.ts`：`migrateCli` 支持 `--global FILE`，仓内无 `.workflow/project.yaml` 时从已核验仓外配置读 `keep_skills`。

## 3. 写入、兼容与恢复边界

- **允许修改（`write_paths`）**：`src/config/registry.ts`、`src/config/loader.ts`、`src/cli/project.ts`、`src/cli/index.ts`、`src/cli/init.ts`、`src/cli/role.ts`、`src/cli/gitlab.ts`、`src/cli/migrate.ts`、`templates/orca/bot-soul.md`、`docs/guides/orca-bot-playbook.md`、`docs/guides/advanced-reference.md`、`docs/architecture/framework-blueprint.md`、`README.md`、`docs/README.md`、`package.json`、`package-lock.json`、`tests/external-project-binding.test.ts`。
- **严禁修改（`forbidden_paths`）**：`.agents/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`contracts/`、`config/`、`src/engine/`、`src/adapters/`、`src/executors/`、`src/integrations/`、`docs/plans/`（锁 SHA 后禁改；注：Codex `workspace-write` 操作系统沙盒将 `.agents/` 挂载为物理只读，首次试跑 `22391d5e` 因无法写 `.agents/` 主动返回 `completed: false` 并已取消，现按 `FW-0420` 同口径将 `.agents/` 与 `.claude/` 列入禁改路径，接入说明统一写入上述 6 份可写文档与 `bot-soul.md`）。既有 32 个测试文件不入 `write_paths`（建单 JSON 勿写 `tests/` 目录前缀，既有测试由精确 `write_paths` 与 `checkTestTamperingGate` 双重硬保护）。
- **文档硬约束**：`bot-soul.md`、`orca-bot-playbook.md`、`README.md`、`docs/README.md`（及保持只读不变的 `project-orchestrator/SKILL.md`）必须保留 `tests/contracts-and-init.test.ts` 全部既有正则断言，严禁含真实本机路径（`/Users/`、`/home/`）、私网 IP 或业务项目名。
- **审查记录**：已完成 1 轮独立 `research` 子 Agent 物理只读审查，3 项 P0 与 5 项 P1 全部闭环纳入本稿。

## 4. 验收条件（一命令一必检 AC + 独立行为审计 AC）

| 编号 | 给定条件 | 执行动作 | 可观察的预期结果 |
| --- | --- | --- | --- |
| BUILD | 当前候选与锁定依赖 | `self-check` 执行 `npm run build` | 编译退出 `0`，无新增运行时依赖，`agent-workflow --version` 输出 `fw-v0.4.20-rc.1` |
| REGRESSION | 同一候选独立 QA 工作树 | `fixed-e2e` 重建并运行既有测试与 `tests/external-project-binding.test.ts` | 既有默认用例无新增失败/跳过/取消/漏跑，新增黑盒套件全部通过 |
| BINDING_ZERO_WRITE | 含中文/空格路径的干净 Git 主仓（无 `.workflow/`、`.agents/`，含带口令的 HTTP 与 SCP 远端）及隔离全局配置 | ① 依次运行 `project bind` 预览、`project show`、`project bind --apply`、`doctor --project`、`role show`、`role default` 预览与 `--apply`、`project unbind` 预览与 `--apply` 并比对业务仓快照；② 重新绑定后测 `role set --plan-key` 与 `migrate --dry-run` | 步骤 ① 预览双零写入，`--apply` 仅写私有 `projects/`（`0700`/`0600`），业务仓文件树与 `.git` 零变化（无 `.agent-runtime/leases`），HTTP/SCP 凭据与环境变量密钥零落盘；步骤 ② `role set`（写 `.agent-runtime/`）与仓外 `checks`、`keep_skills` 正常叠加 |
| IDENTITY_AND_CONFLICT | 模拟：同名兄弟目录、目录移动、同路径换为非 Git/空仓/不同根提交仓、改远端（及 `--force` 无 `--from` 保留原 YAML 刷身份）、仓内增 `.workflow/*.yaml`、关联工作树、`--global` 指仓内、缺 `--project`、死锁 PID 回收、中途改仓外配置后 `resume`/`approve --merge` | 运行 `project bind|unbind|show|list`、`doctor`、`role` 与生命周期入口 | 异常均非零退出并脱敏提示，绝不串用或静默掩盖；`--force` 保留原 YAML 与注释刷身份；死锁自动回收；改仓外配置被 `config_hash` 拦截；删目录/冲突后 `unbind --apply` 可安全清理 |
| SOURCE_VISIBILITY | ① 纯仓外零同步仓；② `init --minimal` 一致仓；③ 差异 `SKILL.md` + 软链 `CLAUDE.md` + 自定义 `AGENTS.md` + 最新/过期/损坏 marker 的 Bot `SOUL.md` | 运行 `project show [--orca-bot NAME] [--json]` 与 `doctor --project` | 准确显示 `fw-v0.4.20-rc.1`、配置来源、34 项资产回退/一致/遮蔽计数、业务 `AGENTS.md` 保留及 Bot 托管块状态（损坏 marker 退出 `1`），全程零写盘 |

## 5. 实施与验收记录

- **交接快照**　任务 FW-0421 · 运行 41696ab8-e094-42bf-aad2-ba66eae972e1 · 本地 · MR 未绑定 · 候选 e28efc7839060c6ed41a9b9d6695a4651572ec0f · 独立 QA 通过 · 请求 ef7deb2c-767f-426f-b52f-17ab4d54def4 · 证据 result.json、result-seal.json · 首份回执 fixed-client-3e8acec27a7e6df4ba4f0ad699965056.json
- **交付与独立验收**：2026-12-20，`go-system-builder` 本地开发分支 `codex/workflow-lightweight`。设计锁 `c18502e7b9ffbcb882392e0f16453fe23f341ffc`；原开发运行 `9bde5ea5-084c-4ecf-bc7a-2819e058f4a8` 由 Codex（`gpt-6.2-sol`）在隔离工作树生成候选 `e28efc7839060c6ed41a9b9d6695a4651572ec0f` 并通过静态门禁与构建/全量检查，首轮 GLM 回填 `request_id` 末尾抄错 1 位、次轮 `max` 强度长连接中断，遂按规程保留原记录并经官方 `reverify`（运行 `41696ab8-e094-42bf-aad2-ba66eae972e1`）由 `claude-glm:glm-5.4` 在全新只读会话（仅开放 `Read/Glob/Grep`）完成独立验收。5 项 AC（`BUILD`、`REGRESSION`、`BINDING_ZERO_WRITE`、`IDENTITY_AND_CONFLICT`、`SOURCE_VISIBILITY`）全部 `passed`，候选与已验 SHA 一致。经 `approve --merge` 收尾为 `Done / passed`，本地快进合入并重跑 `npm run build` 成功，`agent-workflow --version` 输出 `fw-v0.4.20-rc.1`。
- **全量回归与补测**：macOS（Node v22.22.2，Git 2.39.3），正式复验 `self-check` 与 `fixed-e2e`（33 个测试文件，`--test-concurrency=2`，完整 TAP 输出留存于本机 `output/fw0421/validation-*/tests.stdout`）均退出 `0`：共 262 条测试（4 组套件），261 通过、0 失败、0 取消、1 默认跳过（既有 opt-in 真实双 CLI 冒烟）。合入后按独立 QA 复测入口追加验证：以 macOS 非规范软链根 `/tmp/...` 执行 `project bind --apply` 后再用 `/private/tmp/...` 执行 `project show` 正常识别 `external`（34 项受管资产全数回退框架包）且全局 `config.yaml` 字节零变化；通过软链别名将 `--global` 指向仓内子目录时被双向包含校验拒绝。
- **演示项目零侵入验证**：① 对本机现有 `workflow-demo` 执行纯只读 `project show`，零改动识别出其当前为 `in-repo` 配置，且 34 项受管资产中 25 项一致、9 项旧版副本遮蔽 `fw-v0.4.20-rc.1`，`git status` 前后零变化；② 在隔离克隆副本中移除仓内 `.workflow/`、`.agents/` 与 `.claude/` 模拟纯零侵入业务仓，依次验证 `project bind` 预览（双零写入）、`project bind --apply`、`role default --apply`（仅更新私有 `projects/` 配置，业务仓无 `.workflow/` 与 `.agent-runtime/`）、`doctor --project` 与 `run --task --check`（`self-check` 与 `fixed-e2e` 均退出 `0`），仓库无 `.workflow/` 目录且工作区保持干净。
- **隔离与未覆盖边界**：全程未触碰本机正在运行的其他业务任务、未改写本机全局 `~/.config/agent-workflow/config.yaml` 或全局安装目录、未推送或发布。Windows 原生、WSL 2 与远程 Linux 虚拟机实测仍待按 `fw-v0.4.20.md` 跨平台标准另行取证。
