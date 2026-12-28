# 通用多 Agent 自动化开发框架（`agent-workflow`）

[5 分钟上手教程](docs/guides/getting-started.md) · [Orca Bot 使用说明书](docs/guides/orca-bot-playbook.md) · [文档与版本总索引](docs/README.md) · [角色模型与项目配置](#role-models)

把 **T3 Code / Orca / Codex / Claude Code** 接进同一条确定性研发流水线：平时你只跟总控（`Orchestrator`）用自然语言对话，框架在背后自动拉起隔离工作区、按角色配置调度开发与独立只读验收、拦截删测越界，最后把验收证据汇总给你拍板合并。

```text
你（在 T3 Code / Orca 中只和总控对话）
  └─▶ Orchestrator 总控（AGENTS.md 自动识别需求 / Bug，全程人话汇报）
        └─▶ agent-workflow 确定性引擎（隔离 Worktree · 静态删测红线 · 开发→独立只读 QA→总控复核缺陷→按需返修→合并前核对）
```

---

## 1. 安装、Link 与运行二进制

**前置条件**：本机已安装 **Node.js ≥ 22.6**（`node -v` 查看），且至少登录或配置好 1 个原生 CLI（如 `codex`、`claude`）。

```bash
git clone <你的框架仓库地址> /path/to/go-system-builder
cd /path/to/go-system-builder
npm ci
npm run build
```

构建产物在 `dist/cli/index.js`，有 **3 种运行方式**（任选一种即可）：

| 方式 | 命令 | 适用场景 | 升级框架时 |
| --- | --- | --- | --- |
| **本地软链（推荐自用）** | `npm link` | 个人开发机长期使用 | 拉取更新后只需重新 `npm run build`，全局命令自动同步 |
| **全局安装** | `npm install -g .` | 稳定版本分发 | 更新后需重新 `npm run build && npm install -g .` |
| **免装直跑** | `node /path/to/go-system-builder/dist/cli/index.js ...` | 临时试用 / 隔离环境 | 直接拉代码重编即可，不改全局 `PATH` |

**团队升级**　维护人在已核准的源码版本运行 `npm ci && npm run build && npm pack`，经团队内部渠道分发生成的 `.tgz`。同事用 `npm install -g <tgz文件路径>` 安装，再到业务仓核对版本和 QA 目标。本源码版本为 `fw-v0.6.4`（[总控复核与交接恢复](docs/guides/advanced-reference.md#总控复核独立-qa-意见) · [关联修复单收尾](docs/guides/advanced-reference.md#关联修复单收尾) · [快修、生产热修和队列](docs/guides/fast-fixes-and-hotfixes.md) · [合并前原单返修](docs/plans/fw-v0.5.10.md) · [FW-0508 原单返修与已接管工单修正](docs/plans/fw-v0.5.8.md) · [FW-0507 QA 报告与关联修复](docs/plans/fw-v0.5.7.md) · [FW-0506 QA 切换预检](docs/plans/fw-v0.5.6.md) · [FW-0505 原型范式](docs/plans/fw-v0.5.5.md) · [FW-0504 只读基线包](docs/plans/fw-v0.5.4.md) · [FW-0503 可观测与熔断](docs/plans/fw-v0.5.3.md) · [ADR-003 架构治理](docs/decisions/ADR-003-v05-architecture-and-governance.md)）。Orca 开发与返修会话在超时、异常降级或运行暂停时先将未提交改动快照保存至 `refs/agent-workflow/drafts/<runId>` 再回滚工作树并清理复用记录，无头回退与 Orca 共用同一阶段超时预算。启用会话持久化后，自测返修和首轮 QA 返修可复用，第二轮 QA 返修起开启新会话。

```bash
which agent-workflow
agent-workflow --version
agent-workflow doctor --project .
```

---

## 2. 一次性全局配置与绑定项目

### 第一步：全电脑配置一次默认模型（`setup`）

在 `~/.config/agent-workflow/config.yaml`（`0600` 权限）写入全局默认模型、自动修复策略和本机探测到的 CLI；以后所有新项目自动继承，不用逐个仓库重复填写：

```bash
agent-workflow setup --dev codex:gpt-6.2-sol --qa claude:sonnet --auto-fix

# 可选：为 Orca 独立 Bot 初始化或升级通用总控说明书（加 --project 时自动生成单项目专管骨架；
# 已有 SOUL.md 时仅刷新托管标记块，保留你自己编写的人设、项目绑定与原型偏好）
agent-workflow setup --orca-bot <bot名> [--project /path/to/your-project]
```

> 已有全局配置需要更新时加 `--force`。CLI 凭据只通过本机客户端登录态或受控环境变量注入，**严禁**将 Token 或 API Key 写入配置文件。

可在全局 `runtimes` 以不同名称登记多个 Claude 兼容后端，每个条目设自己的 `config_dir`。原生 Codex 可用独立 `CODEX_HOME`，原生 ZCode 可同时登记并保留自己的启动参数。项目通过角色引用运行时名称。经授权可用 `doctor --probe-qa` 预检当前 QA 的只读客户端。[多后端配置示例](docs/guides/advanced-reference.md#runtime-config-dir)

### 第二步：绑定业务项目（`init` / `sync`）

进入任意业务项目根目录（或传目标路径），运行极简接入：

```bash
agent-workflow init /path/to/your-project --minimal
agent-workflow doctor --project /path/to/your-project
```

`doctor --project` 在 Git 主检出根目录只读核验 Git 工作树清单。无法核验主检出、Git 工作树能力不足，或当前启用角色的客户端帮助或版本检查失败时退出 1。普通目录仍可查看配置，输出会注明交付条件未验证。默认体检只检查本机工具和配置，登录、模型访问和实际交付以另外的探测和验收为准。

- **会写入**：[AGENTS.md](AGENTS.md)（自动总控路由）、`CLAUDE.md`、[docs/README.md](templates/docs-readme.md)（文档路由与仓库卫生红线导航，不预建空业务目录）、`.agents/skills/` 与 `.claude/skills/`（含 `project-orchestrator` 等 8 套双宿主 Skill）、11 份短参考、[实施计划模板](templates/implementation-plan.md)、`.gitignore` 追加 `/.agent-runtime/`，以及缺失时自动按 Go / Node 生成 `.workflow/project.yaml`。
- **不会覆盖**：你已有的 `AGENTS.md`、`CLAUDE.md`、`docs/README.md`、`.workflow/project.yaml` 与 `.workflow/agents.yaml`（后续 `sync` 亦不触碰业务配置与 `docs/README.md`）。
- **后续框架升级同步**：在框架目录更新源码并 `npm run build` 后，到业务仓运行下面一条命令即可无损升级同步区（不碰你的业务配置）：
  ```bash
  agent-workflow sync /path/to/your-project
  ```

### 仓外绑定（仅写本机私有配置）

已有全局设置且希望业务仓保持原样时，可在 Git 主检出显式指定项目目录。仓内已有项目配置时继续使用仓内接入。

```bash
agent-workflow project bind --project . --from /path/to/project.yaml
agent-workflow project bind --project . --from /path/to/project.yaml --apply
agent-workflow project show --project .
agent-workflow doctor --project .
```

第一条命令仅预览，第二条写入全局设置目录旁的私有 `projects/`。省略 `--from` 可用全局默认值。`project list` 检查绑定状态，`project unbind --project . --apply` 清除登记。正式交付仍写运行状态和 Git 引用。原工作区要求全程零写入时，请在独立克隆中绑定并交付。[仓外接入与恢复](docs/guides/advanced-reference.md#external-project)

---

<a id="role-models"></a>

## 3. 项目配置与角色模型

已用 `setup --dev … --qa …` 配好角色时，`init --minimal` 根据项目根目录的 `go.mod` 或 `package.json` 生成本地测试入口。Node 示例仅需两行。

```yaml
checks:
  test: [npm, test]
```

Go 对应 `test: [go, test, ./...]`。Python / Rust / `Makefile` / Monorepo 项目在 `init --minimal` 时会输出只读配置建议，请核对后替换为本项目真实命令。本地默认校验 Git 候选，临时库和服务由项目自己隔离；需要校验导出文档正文或 UI 摘要结构时，可参考 [examples/artifact-checks/](examples/artifact-checks/)（`check-doc-body.mjs`、`check-ui-summary.mjs`）。

需要显式定义角色时，可沿用全局运行时，把 `.workflow/project.yaml` 控制在约 15–25 行。完整 `profiles` 也可直接引用内置 `developer`、`dev-write`、`qa-readonly`、`no-tools` 和本地 `isolated-project`。同名显式定义优先。[精简项目示例](config/project.example.yaml)

需要区分自测和独立回归时，可把上面的 `checks` 换成下例。这里假设已有 `test:e2e` 脚本，接入看板时选填下面的 GitLab 配置。

```yaml
dev: { where: local }
qa:  { where: local }

checks:
  self-check: [npm, test]
  fixed-e2e: [npm, run, "test:e2e"]

# 可选：需要对接公司 GitLab Issue / MR 看板时再取消下面注释（纯本地开发可完全不写）
# gitlab:
#   api_base_url: https://gitlab.example.invalid/api/v4
#   project_id: group/project
#   token_env: WORKFLOW_GITLAB_TOKEN
#   allow_insecure_http: true   # 仅允许内网 RFC1918 私网 HTTP，禁止公网明文 HTTP
#   base_branch: main           # 可选：功能短分支的基线
#   auto_merge: false          # 可选：禁用 --execute 主动合并
#   target_branch: main         # 可选：MR 目标分支；未写 mrIid 时自动推分支并建 MR
#   post_merge_stage: stage:verify-staging  # 可选：MR 合入后停在待验列，实测后凭批次记录关单
#   stack_on_ready_merge: false         # 可选：默认开启堆叠 MR（上游 ready-merge 自动叠单并防越序）；设为 false 可强制合并关单后才解锁下游
```

### 团队如何选测试位置

先在业务仓执行 `agent-workflow doctor --project .`，查看项目、角色、执行目标和环境。新项目先用本机。已有 MR 时，直接告诉项目 Bot “复测 MR 135 的最新候选，用已登记的 team-qa-ci，开发和返修不变”。核对项目与候选提交后再执行。缺少目标时请维护人按[远程接入说明](docs/guides/advanced-reference.md#team-qa)登记，勿让模型自行猜测主机。

新任务只切 QA 位置时，Bot 使用任务级覆盖。调度机会保存覆盖并在运行启动时建立快照。

```sh
agent-workflow role set --project . --plan-key KEY --role qa --where team-qa-ci
agent-workflow role show --project . --plan-key KEY
agent-workflow run delivery --project . --plan-key KEY --probe-qa
```

使用 `--probe-qa` 前由用户授权模型调用。选择此探测时，探测通过后再启动交付。

已有运行要换 QA 模型或测试位置时，先执行 `agent-workflow role check --run ID --role qa --where team-qa-ci`，按需传入拟用的 `--runtime`、`--model` 或 `--effort`。预检只读检查身份、角色和本地交接，保留原运行和复验次数。预检拒绝或提示等待时保留当前设置，待交接后再查。预检通过并获授权后，按需安全暂停，设置并核对任务级覆盖，再用 `reverify --run ID` 复验同一候选。只有仍持有交付归属且原配置指纹一致的运行才能按原 QA 续跑。GitLab 复验交接成功后，后续操作使用新的运行 ID。

最终 QA 报告只填报告模板字段。收到原样回传的 `route` 或 `session_id` 时，框架仅在两项与本次实际输入完全一致且请求、候选、构建身份正确时忽略所带的顶层回显，再执行完整验收。若收到格式拒绝或证据缺失，按原请求和配置核对恢复条件。[QA 报告拒收和证据恢复](docs/guides/advanced-reference.md#qa-report-recovery)

新旧 GitLab 项目均须在受信配置的 `allowed_trigger_users` 中显式登记项目 GitLab 凭据属主的用户名。共享凭据只证明其对应账号。纯本地项目仍按本机系统用户名校验。现有 Bot 须刷新托管块后方可使用新版指导。 [身份、配置与恢复步骤](docs/guides/advanced-reference.md#qa-switch-preflight) · [Bot 托管块刷新](docs/guides/orca-bot-playbook.md)

维护人可在 QA 目标下配置 [`build_checks`](docs/guides/advanced-reference.md#build-checks)，按实际改动先构建再跑原有必检，并根据[要验证的业务行为](docs/guides/advanced-reference.md#integration-checks)选择数据库、浏览器或部署验证。

默认逐项检查。如需并行执行已隔离的 GitLab CI 固定检查，在该目标下配置 [`parallel_checks`](docs/guides/advanced-reference.md#parallel-checks)，最多两路。用 `agent-workflow doctor --project .` 查看当前配置。`agent-workflow gitlab next --run --drain --max-tasks 2` 会按看板优先级顺序处理最多两张任务。只批准指定需求时，逐项执行 `agent-workflow run delivery --plan-key KEY`。数量上限不能限定具体任务。

### 从会议需求进入交付

在项目的 GitLab 创建普通 Issue，写清需求，标为 `stage:backlog`。让 Bot 按指定编号读取原文，核对影响和验收，先确认再启动。单一任务可以[复用原单](docs/guides/advanced-reference.md#issue-intake)，多个独立任务保留父需求并分别关联。普通评论和标签不会代替设计审批。

### 交接与环境验收

换工作区时，请 Bot 按原计划或 MR 的[交接快照](docs/guides/advanced-reference.md#handoff-snapshot)核对当前提交和独立 QA。启用 `post_merge_stage` 后，即使本地运行已结束，GitLab 任务仍待环境验收。可直接说“按这次部署的实际版本和实测结果整理一份批次记录，列出能关单的任务，等我确认”。见[批次示例与可选的部署作业核对](docs/guides/advanced-reference.md#deployment-evidence)。

GitLab 关联修复只合回直接父单的开发分支。先用 `approve --merge --run CHILD --repair-of PARENT` 做只读预检。获本次执行授权并确认两条开发分支和两个 MR 可独占后，才加 `--execute --confirm-exclusive VALUE`。若合回后仍有明确缺陷，先按[原单返修](docs/guides/advanced-reference.md#合回后的原单返修)单独确认开发权限。只需重验时用 `reverify --run PARENT --after-repair CHILD` 对原单的实际落地提交发起新验收。按原需求汇总，记录合回和父单新验收各自的结果。[关联修复权限、对账和复验](docs/guides/advanced-reference.md#linked-repair)

### 分别指定开发、验收和返修

在 `.workflow/project.yaml` 中按需替换上面的角色行，保留项目的 `checks`。以下模型名仅作示例，按本机客户端和账户可用范围填写。

```yaml
dev: { runtime: codex,  model: gpt-6.2-sol, effort: high }
qa:  { runtime: claude, model: sonnet,      effort: medium }
fix: { runtime: codex,  model: gpt-6.2-sol, effort: low }
```

- 全局配置、项目层和任务或运行覆盖逐层按字段覆盖。项目层来自仓内 `.workflow/agents.yaml` 和 `.workflow/project.yaml`，或者一份互斥的仓外项目配置。同一文件内简写优先于同名 `profiles`。单改模型保留工具限制、主机和测试目标。没有配置 `fix` 时沿用 `dev`，`setup --dev` 已写入独立 `fix`。设置 `auto_fix: false` 可关闭自动返修。从 0.6.3 起，新运行的模型缺陷先由总控复核，`review-qa` 只允许批准限定范围的返修、要求复验或暂缓。固定命令失败仍按原配置快速处理。
- `agent-workflow doctor --project .` 显示各角色的请求值和来源。省略 `--effort` 会继承原值。用 `role set --effort default` 清除继承并交给客户端决定。明确指定时 Codex 使用 `model_reasoning_effort`，Claude、agy 和 Orca Chat 使用 `--effort`。
- Codex 的 `gpt-6.2-sol` 可指定 `low / medium / high / xhigh / max / ultra`。本次验证的客户端将 `max` 标为最高推理深度，`ultra` 还允许自动委派。使用前核对当前客户端的 [model/list](https://developers.openai.com/codex/app-server/) 或 Orca 的 `agent models --agent codex --json`。项目默认值不会被升级改写。
- 新 QA 通道可按需运行 `agent-workflow doctor --project . --plan-key KEY --probe-qa`。仅支持固定参数的 Codex、Claude 和 agy。这会发起真实的只读模型调用，可能消耗额度。有 Read 权限时读取临时合成文件，否则只验证内联合成内容的 JSON 回复。普通 doctor 不做这次推理。探测通过仅说明该样本可用，别名背后的实际模型、强度和可用额度仍取决于客户端及服务。
- 可以对 Bot 说“这单只换开发”“仅把返修调低”“QA 用客户端默认强度”“显示当前分工”或“恢复这单默认”。Bot 用 `role set/show/clear` 管理临时配置。长期调整先用 `role default` 只读预览，经确认后加 `--apply`，按应用时的最新配置重新计算并写入。取消或合并确认后自动清除任务级覆盖。

### 接入自定义客户端

下面的 `review-cli` 代表受信任的本机启动器。替换成真实程序和经核实的参数。此例从标准输入接收请求，向标准输出写入 JSON。

```yaml
runtimes:
  review:
    kind: generic-cli
    binary_path: review-cli
    args: ["--model", "{{model}}", "--effort", "{{effort}}", "--tools", "{{allowed_tools}}"]
qa: { runtime: review, model: review-model, effort: medium }
```

参数槽必须各占一项。启动器须按 `{{allowed_tools}}` 的逗号分隔清单限制工具，空串表示无工具。若自定义启动器含 `{{effort}}`，必须指定档位。需要客户端默认值时，维护人应从参数模板移除 `--effort` 及其占位符。更多细节见[进阶参考](docs/guides/advanced-reference.md)。


---

## 4. 老项目清理旧框架并迁移

如果你的业务仓库里已经装过旧版 `loop-harness` 工作流（存在 `.claude/bin/loop-harness*`、`.claude/agents/`、大量旧 `.claude/skills/` 或 `package.json` 失效 `loop*` 脚本），请按 **3 步安全闭环**切换：

1. **先建隔离迁移分支并接入新版**：`git checkout -b chore/migrate-agent-workflow` → `agent-workflow init . --minimal`（不动业务代码、`.claude/rules/`、部署流水线与既有 `AGENTS.md`/`docs/README.md`）。
2. **只读预览与抢救业务定制资产（默认 `--dry-run` 零删除）**：运行 `agent-workflow migrate --cleanup-legacy --project . --dry-run`，逐项核对 `[受保护保留]` 与 `[需先抢救/确认去向]`（引擎会自动扫描 `git grep` 代码/测试硬编码引用与定制修改，禁止静默删除），将有价值的领域文档迁至 `docs/architecture/` 或 `docs/solutions/`。
3. **人工确认后执行清理与体检**：运行 `agent-workflow migrate --cleanup-legacy --project . --apply`（确认旧基线已在 Git 留存时可追加 `--purge-evidence`），最后用 `agent-workflow doctor --project .` 核验双框架混装与 `docs/` 仓库卫生。

完整边界对照表和 6 步迁出核对清单见 [老项目迁移指南](docs/guides/migration-from-legacy.md)。

---

## 设计期方案审查

- 适用于 `feature`、`arch`、`module`、`system`，以及 `risks` 非空或涉及数据库表结构变更的方案。其余 `bug_fix` 与 `quick_change` 默认跳过。需求对齐并写完 `docs/plans/<topic>.md` 草稿后、交主人最终拍板前，在全新上下文中做最多 1 轮物理只读方案审查。审查仅在设计期进行，不进入交付 QA、不触发远端 CI、不建交付工单。
- 常规功能优先用宿主自带的物理只读子 Agent。架构、大模块或数据库变更优先用 Bot 自定义区或主人当次指定的跨模型物理只读通道，例如原生只读工具或操作系统级只读沙盒。只读沙盒须保留查文件能力。没有工具白名单的 `orca agent launch` 禁用于此审查。审完用 `git status` 核对零意外改动。
- 将每条意见标为 `P0`、`P1` 或 `P2`。纯内部实现指用户从界面操作、导出文件、持久化数据和业务结果中感知不到的改动，例如命名、拆分函数、补齐内部测试路径或 AC 技术校验。总控直接吸收合理的 `P0` / `P1` 技术补漏，忽略 `P2` 风格建议。
- 界面或前端可见的字段、标签、按钮、列、提示、交互步骤和导出 Word/PDF 展示内容，以及业务规则、权限、错误语义、表结构、历史数据和对外接口契约的变更，均须请主人拍板。连同 `P0` / `P1` 实质分歧放入 `Needs you` 方案确认卡片，按 ① 变化 ② 影响 ③ A/B 选项及推荐呈报。

## 建单预检与分级授权

- **建单前检索测试**。改动既有业务逻辑、编号、文件名、文案、响应头或旧测试前，先用 `rg` 或 `git grep` 全仓检索受影响的测试，将文件列入 `write_paths`，并在 `test_diff_justification` 中引用已批准设计的完整 SHA。
- **先校验二进制附件**。下载 PDF、DOCX 或图片后，用 shell 核对文件大小和文件头，例如用 `wc -c` 和 `od -An -tx1 -N8` 核对字节数及魔数（`%PDF-`、`PK`、PNG、JPEG）。完成校验后才调用读图或读文件工具，避免无效附件使会话报错。
- **一命令一 AC**。每条必检命令对应一条独立的 `acceptance`，并填入该条的 `command`。多条必检命令须拆成多条 AC。
- **绿灯按推荐自动推进**。常规流程动作不涉及业务逻辑、功能交互、架构、数据结构或生产环境时，按下列范围推进，无需发送 `Needs you`。
  1. 将已确认方案的纯设计文档（`docs/plans/*.md`）提交到开发集成分支锁定基线 SHA。这次提交只包含设计文档。
  2. 多任务默认单轨串行排队。可采用仅作用于本机仓库的无害 Git 传输参数。
  3. 开发集成分支的 MR 已走完交付工作流、必检和独立 QA 均通过、候选与已验 SHA 一致且未触发红灯时，按依赖顺序用 `agent-workflow approve --merge --execute --run ID` 原子合并并按配置清理本单源分支。使用引擎入口，禁止手写合并脚本。若 `gitlab.auto_merge: false`，沿用人工合入后的收尾流程。
  4. 无数据库 SQL 迁移或环境配置变更的常规批次，已获合后验证或批次授权时，自动推进测试验证环境实测，凭验收记录执行 `agent-workflow gitlab close` 并汇总汇报。
- **关联修复逐次授权**。建单前核对合回条件。只读预检后由总控协调独占安排，执行须单独获准；合回之后核实落地提交，再申请原单重验。普通授权内修复优先沿用原交付返修。
- **黄灯可原地续跑**。仅因漏填 `test_diff_justification` 或漏列 1～2 个同契约测试文件而暂停时，总控先逐文件只读检查差异，确认符合已批准设计，无删除或替换测试、无新增 `skip`、`only` 或 `t.Skip`，无弱化断言，也不涉及金额、权限、租户、并发或迁移的高风险断言。仅补齐说明或增补遗漏路径，注明“总控按已批准设计复核，交独立 QA 二次校验”，再执行 `agent-workflow resume --run ID --redline-reviewed` 重新过完整静态门禁，最终合并汇报用一句话说明。
  - 若仅因建单漏配一条已有白名单检查命令而使 QA 判为 `inconclusive`，补齐该命令及对应 AC，复用原候选 SHA 重跑验收，并在合并汇报中用一句话说明。
- **红灯停下请示**。删除或替换测试、新增跳测或聚焦、疑似弱化断言或无法确认影响、高风险核心断言偏离、新需求首次定稿、变更业务口径、功能交互、接口契约或架构、出现 `design_defect`、新增或修改数据库表结构（SQL 迁移）、外部依赖或部署环境配置、未经授权合并生产或发布分支、改受保护分支（绿灯范围内已确认的纯设计文档除外）、删除非本单分支、发布生产环境、使用未授权的付费模型或返修预算耗尽，均须人工决定。
- 任何界面或前端可见字段、文案或展示内容的变更均属于红灯范围，按业务或功能变化请主人拍板。
- **请示只写三点**。① 用一句业务语言说明发生了什么。② 说明为何需要拍板及影响的业务或风险。③ 给出 A/B 两个选项并推荐其中一个。报错栈和文件清单留在诊断记录里。

## 5. 日常怎么用（T3 Code / Orca 对话 + 常用命令）

用 **T3 Code**、**Orca**、**Codex** 或 **Claude Code** 打开已接入的业务仓库，直接用自然语言对话即可（[AGENTS.md](AGENTS.md) 会自动引导走总控编排）：

- **做新功能**：*“帮我给收款接口增加防重校验，先和我对齐方案和改动边界再开始。”* → 对话确认后说 *“方案确认了，开干”* → 自动隔离开发、过静态删测门禁、独立只读验收、停在合并前汇报给你拍板。
- **修 Bug**：*“收款金额传负数时报错不清晰，按 bug 修复并独立测试，先和我说清楚拟改范围。”* → 确认后直接走 `bug_fix` 快捷流完成修复与复验。
- **显式调用单一阶段**：也可以按需直接点名 `$project-orchestrator`（或 `/project-orchestrator`）以及其余单阶段入口（`project-design`、`project-dev`、`project-fix`、`project-test`、`project-review`、`project-ops`、`project-compound`）。
- **通过 Orca Bot 总控（支持多项目隔离与设计期原型混合接力）**：执行 `agent-workflow setup --orca-bot <bot名> [--project /path/to/your-project]` 无损生成/升级托管说明书（[templates/orca/bot-soul.md](templates/orca/bot-soul.md)）。
  - **多项目隔离**：1～2 个关联仓可共用 1 个 Bot；多个独立主力业务推荐 **一项目一 Bot**——加 `--project <目录>` 首次创建时自动生成单项目专管顶部骨架（防串台与记忆污染，也方便在 Orca 直接整仓挂载该项目 Skill），后续统一用 `--orca-bot` 升级托管区块。
  - 独立需求建议各开一个 Bot 会话，Home Chat 汇总进度。只有经历返修或合后实测发现问题时，Bot 才在收尾询问是否沉淀为硬测试或一页经验。未回复就跳过。
  - **设计期原型混合接力**：先由擅长架构推理的模型在 Bot 定稿 `docs/plans/<topic>.md`；确认后由 Bot 按三级优先级（当次点名 > `SOUL.md` 顶部自定义偏好 > 按需向用户确认）执行 `orca agent launch --surface chat --focus` 拉起擅长 UI 的独立可见会话仅在原型草稿目录高频微调（零传话、不碰正式代码）；定稿后回 Bot 比对差异并回填唯一设计基线锁 SHA，再交由 `agent-workflow` 确定性引擎完成开发、防删测门禁、独立只读 QA 与 MR 交付。
  - UI 任务在设计期获取完整参考，正式开发、返修和 QA 获得带路径的摘要。项目已有 `docs/design/ui.md` 或认可的视觉样板时，优先实际查看样板与项目约定；默认允许探索页面布局并复用成熟组件，项目可按现有技术栈和规范调整。重要页面按批准的验收检查真实桌面与窄屏渲染，分别记录模拟、真实实现和缺证项。[原型接缝](.agents/references/ui-prototype-seam.md) · [视觉复验](.agents/references/ui-design-quality.md) · [组件复用](.agents/references/ui-component-reuse.md)
  - 顶部自定义保留区示例（`~/.orca/bots/<bot名>/SOUL.md`，托管块升级绝不覆盖）：
    ```markdown
    ## 受管项目与设计期原型偏好（自定义保留区）
    - 主管项目：`my-app` → `/path/to/my-app`
    - 默认 UI 原型模型：`--agent <如 claude / gemini>`，`--model <可选模型ID>`（留空则按次指定）
    ```

常用底层查询与控制命令速查：

| 目的 | 命令 |
| --- | --- |
| 新项目接入 / 框架升级同步 / Bot 同步 | `agent-workflow init . --minimal` / `agent-workflow sync .` / `agent-workflow setup --orca-bot <bot名>` |
| 仓外绑定 / 来源与资产核验 | `agent-workflow project bind --project . [--apply]` / `project show --project . [--orca-bot <bot名>]` / `project list` / `project unbind --project . --apply` |
| 项目体检 / 远端连通自检 / QA 只读通道预检 | `agent-workflow doctor --project . [--check-remote] [--probe-qa]` |
| 只读盘点运行态、孤立工作树与草稿引用 | `agent-workflow gc --project . --json` |
| 旧框架只读预览与迁移清理 | `agent-workflow migrate --cleanup-legacy --project . --dry-run`（确认后加 `--apply`） |
| 查询 / 已有运行换 QA 预检 / 单次切换 / 恢复 / 修改默认角色模型 | `agent-workflow role show` / `role check --run ID --role qa` / `role set --plan-key KEY --role <dev\|qa\|fix> ...` / `role clear` / `role default [--apply]` |
| 查看最近运行列表与状态 | `agent-workflow runs --limit 10` / `agent-workflow status --run RUN_ID [--summary]` |
| 初始化 GitLab 看板与盘点分支 | `agent-workflow gitlab bootstrap` / `agent-workflow gitlab branches` |
| 免胶水交付 / 已有候选换 QA 复验 / 队列领单 | `agent-workflow run delivery --plan-key KEY` / `agent-workflow reverify --run RUN_ID` / `agent-workflow gitlab next [--run [--drain]]` |
| 实时查看脱敏运行日志 | `agent-workflow logs --run RUN_ID -f` |
| 暂停 / 插话纠偏 / 续跑 | `agent-workflow pause --run RUN_ID` → `steer --run RUN_ID --message TEXT` → `resume --run RUN_ID` |
| 取消运行或合前确认 | `agent-workflow cancel --run RUN_ID` / `agent-workflow approve --merge [--execute] --run RUN_ID` |
| 待合并时补测发现缺陷，沿用原开发范围 | `agent-workflow rework --run CURRENT --request FILE`（仅 reason） |
| 合回后仍需开发的原单 | `agent-workflow rework --run PARENT --after-repair CHILD --request FILE` |
| 关联修复合回预检 / 合回后重验原单 | `agent-workflow approve --merge --run CHILD --repair-of PARENT` / `agent-workflow reverify --run PARENT --after-repair CHILD` |
| 已配置环境验收的项目获授权后逐单关闭 | `agent-workflow gitlab close --plan-key KEY --evidence FILE` |

---

交付默认在 stderr 输出脱敏进度。Orca 完整集成用 `AGENT_WORKFLOW_ORCA=1`，在主工作树查看实时终端可单设 `AGENT_WORKFLOW_ORCA_MODE=bridge`。每仓由一个总控会话负责调度和轮询。复验次数耗尽须人工决定是否加 `--force-reverify`。有自动返修配置时，验真的必检失败直接进入快修，修后全绿仍需独立只读 QA。已验证的 QA 通道可按风险选择常规、中速或快速档位。[配置与运行边界](docs/guides/advanced-reference.md#复验限额运行熔断与快修)

## 6. 常见问题（FAQ）

1. **`agent-workflow: command not found`**：确认已在框架目录执行 `npm run build` 与 `npm link`（或 `npm install -g .`），并检查 Node 全局 bin 目录在当前终端 `PATH` 中。
2. **`node` 版本报错或无法跑 `.ts` 测试**：请升级到 **Node.js ≥ 22.6**。
3. **Claude CLI 报 `unrecognized_model`**：当 `~/.claude/settings.json` 通过环境变量把模型路由到第三方/智谱网关时，配置文件与 `--qa` 里请填别名（如 `sonnet`），不要填带 `[1M]` 等扩展后缀的模型原名。
4. **公司内网 GitLab 怎么配凭据和代码拉取**：Git 代码推拉直接用你现有的 SSH Key；GitLab Issue / MR 接口在环境里设置 `export WORKFLOW_GITLAB_TOKEN=...`，配置内写 `token_env: WORKFLOW_GITLAB_TOKEN`，内网 `http://` 地址同时加 `allow_insecure_http: true`。

---

## 7. 延伸文档索引（按分类查阅）

- **快速上手与说明书（`docs/guides/`）**：[新项目与同事 5 分钟上手教程](docs/guides/getting-started.md) · [Orca Bot 日常使用说明书](docs/guides/orca-bot-playbook.md) · [老项目清理旧框架与迁移手册](docs/guides/migration-from-legacy.md) · [进阶与底层参考手册](docs/guides/advanced-reference.md)
- **架构与决策（`docs/architecture/` · `docs/decisions/`）**：[框架架构蓝图](docs/architecture/framework-blueprint.md) · [ADR-001 核心决策](docs/decisions/ADR-001-core-decisions.md) · [ADR-002 交互与运行期演进](docs/decisions/ADR-002-ux-and-runtime-evolutions.md) · [ADR-003 v0.5.0 架构治理](docs/decisions/ADR-003-v05-architecture-and-governance.md)
- **版本计划与历史归档（`docs/plans/`）**：[版本与架构总索引](docs/README.md) · [早期能力与联调实测归档](docs/plans/archive/capability-matrix.md)
