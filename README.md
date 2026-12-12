# 通用多 Agent 自动化开发框架（`agent-workflow`）

把 **T3 Code / Orca / Codex / Claude Code** 接进同一条确定性研发流水线：平时你只跟总控（`Orchestrator`）用自然语言对话，框架在背后自动拉起隔离工作区、调度不同模型分别开发与独立验收、拦截删测越界，最后把验收证据汇总给你拍板合并。

```text
你（在 T3 Code / Orca 中只和总控对话）
  └─▶ Orchestrator 总控（AGENTS.md 自动识别需求 / Bug，全程人话汇报）
        └─▶ agent-workflow 确定性引擎（隔离 Worktree · 静态删测红线 · 开发→独立异构 QA→按需返修→合并前核对）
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

装好后跑两条命令确认可执行文件与本机 CLI 就绪：

```bash
which agent-workflow
agent-workflow doctor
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

### 第二步：绑定业务项目（`init` / `sync`）

进入任意业务项目根目录（或传目标路径），运行极简接入：

```bash
agent-workflow init /path/to/your-project --minimal
agent-workflow doctor --project /path/to/your-project
```

- **会写入**：[AGENTS.md](AGENTS.md)（自动总控路由）、`CLAUDE.md`、[docs/README.md](templates/docs-readme.md)（文档路由与仓库卫生红线导航，不预建空业务目录）、`.agents/skills/` 与 `.claude/skills/`（含 `project-orchestrator` 等 8 套双宿主 Skill）、9 份短参考、[实施计划模板](templates/implementation-plan.md)、`.gitignore` 追加 `/.agent-runtime/`，以及缺失时自动按 Go / Node 生成 `.workflow/project.yaml`。
- **不会覆盖**：你已有的 `AGENTS.md`、`CLAUDE.md`、`docs/README.md`、`.workflow/project.yaml` 与 `.workflow/agents.yaml`（后续 `sync` 亦不触碰业务配置与 `docs/README.md`）。
- **后续框架升级同步**：在框架目录更新源码并 `npm run build` 后，到业务仓运行下面一条命令即可无损升级同步区（不碰你的业务配置）：
  ```bash
  agent-workflow sync /path/to/your-project
  ```

---

## 3. 项目配置（0～10 行简写模板，免重复写模型）

如果全局已跑过 `agent-workflow setup --dev ... --qa ... --auto-fix`，新 Go / Node 项目在 `init --minimal` 后 **可以 0 编辑直接运行**。

需要自定义本项目专属测试命令、切换本地/远程测试或接入内网 GitLab 时，`.workflow/project.yaml` **无需重复写开发/QA 模型**（自动继承全局 `runtime` 与 `model`；单次临时换模型用 `--override` 覆盖即可）：

```yaml
# 已配全局 setup 时，可省略 runtime/model，仅按需覆盖执行位置 where（local / ssh / gitlab-ci）
dev: { where: local }
qa:  { where: local }   # 切远程算力机时改为 where: ssh 或 gitlab-ci

checks:
  self-check: ["npm", "test"]
  fixed-e2e: ["npm", "run", "test:e2e"]

# 可选：需要对接公司 GitLab Issue / MR 看板时再取消下面注释（纯本地开发可完全不写）
# gitlab:
#   api_base_url: http://172.16.0.10:9999/api/v4
#   project_id: group/project
#   token_env: WORKFLOW_GITLAB_TOKEN
#   allow_insecure_http: true   # 仅允许内网 RFC1918 私网 HTTP，禁止公网明文 HTTP
#   base_branch: main           # 可选：功能短分支基线与目标分支（如 feature/test6）
#   target_branch: main         # 可选：MR 目标分支；未写 mrIid 时自动推分支并建 MR
#   post_merge_stage: stage:verify-105  # 可选：MR 合入后先停在部署验证列，验收后 gitlab close
#   stack_on_ready_merge: false         # 可选：默认开启堆叠 MR（上游 ready-merge 自动叠单并防越序）；设为 false 可强制合并关单后才解锁下游
```

> 也可以在项目里显式写 `dev: { runtime: codex, model: gpt-6.2-sol, where: local }`、`fix: { ... }`（不写则继承 `dev`）或 `qa: { runtime: claude, model: sonnet, where: ssh }` 按项目独立覆写。

---

## 4. 老项目清理旧框架并迁移

如果你的业务仓库里已经装过旧版 `loop-harness` 工作流（存在 `.claude/bin/loop-harness*`、`.claude/agents/`、大量旧 `.claude/skills/` 或 `package.json` 失效 `loop*` 脚本），请按 **3 步安全闭环**切换：

1. **先建隔离迁移分支并接入新版**：`git checkout -b chore/migrate-agent-workflow` → `agent-workflow init . --minimal`（不动业务代码、`.claude/rules/`、部署流水线与既有 `AGENTS.md`/`docs/README.md`）。
2. **只读预览与抢救业务定制资产（默认 `--dry-run` 零删除）**：运行 `agent-workflow migrate --cleanup-legacy --project . --dry-run`，逐项核对 `[受保护保留]` 与 `[需先抢救/确认去向]`（引擎会自动扫描 `git grep` 代码/测试硬编码引用与定制修改，禁止静默删除），将有价值的领域文档迁至 `docs/architecture/` 或 `docs/solutions/`。
3. **人工确认后执行清理与体检**：运行 `agent-workflow migrate --cleanup-legacy --project . --apply`（确认旧基线已在 Git 留存时可追加 `--purge-evidence`），最后用 `agent-workflow doctor --project .` 核验双框架混装与 `docs/` 仓库卫生。

完整边界对照表和 6 步迁出核对清单见 [老项目迁移指南](docs/migration-from-legacy.md)。

---

## 5. 日常怎么用（T3 Code / Orca 对话 + 常用命令）

用 **T3 Code**、**Orca**、**Codex** 或 **Claude Code** 打开已接入的业务仓库，直接用自然语言对话即可（[AGENTS.md](AGENTS.md) 会自动引导走总控编排）：

- **做新功能**：*“帮我给收款接口增加防重校验，先和我对齐方案和改动边界再开始。”* → 对话确认后说 *“方案确认了，开干”* → 自动隔离开发、过静态删测门禁、独立异构验收、停在合并前汇报给你拍板。
- **修 Bug**：*“收款金额传负数时报错不清晰，按 bug 修复并独立测试，先和我说清楚拟改范围。”* → 确认后直接走 `bug_fix` 快捷流完成修复与复验。
- **显式调用单一阶段**：也可以按需直接点名 `$project-orchestrator`（或 `/project-orchestrator`）以及其余单阶段入口（`project-design`、`project-dev`、`project-fix`、`project-test`、`project-review`、`project-ops`、`project-compound`）。
- **通过 Orca Bot 总控（支持多项目隔离与设计期原型混合接力）**：执行 `agent-workflow setup --orca-bot <bot名> [--project /path/to/your-project]` 无损生成/升级托管说明书（[templates/orca/bot-soul.md](templates/orca/bot-soul.md)）。
  - **多项目隔离**：1～2 个关联仓可共用 1 个 Bot；多个独立主力业务推荐 **一项目一 Bot**——加 `--project <目录>` 首次创建时自动生成单项目专管顶部骨架（防串台与记忆污染，也方便在 Orca 直接整仓挂载该项目 Skill），后续统一用 `--orca-bot` 升级托管区块。
  - **设计期原型混合接力**：先由擅长架构推理的模型在 Bot 定稿 `docs/plans/<topic>.md`；确认后由 Bot 按三级优先级（当次点名 > `SOUL.md` 顶部自定义偏好 > 4 点确认单询问）执行 `orca agent launch --surface chat --focus` 拉起擅长 UI 的独立可见会话仅在原型草稿目录高频微调（零传话、不碰正式代码）；定稿后回 Bot 比对差异并回填唯一设计基线锁 SHA，再交由 `agent-workflow` 确定性引擎完成开发、防删测门禁、异构独立 QA 与 MR 交付。
  - 顶部自定义保留区示例（`~/.orca/bots/<bot名>/SOUL.md`，托管块升级绝不覆盖）：
    ```markdown
    ## 受管项目与设计期原型偏好（自定义保留区）
    - 主管项目：`my-app` → `/path/to/my-app`
    - 默认 UI 原型模型：`--agent <如 claude / gemini>`，`--model <可选模型ID>`（留空则按次指定）
    ```

常用底层查询与控制命令速查：

| 目的 | 命令 |
| --- | --- |
| 项目健康体检 / 远端连通自检 / 旧框架迁移 | `agent-workflow doctor --project . [--check-remote]` / `agent-workflow migrate --cleanup-legacy --project . --dry-run` |
| 查看最近运行列表与状态 | `agent-workflow runs --limit 10` / `agent-workflow status --run RUN_ID` |
| 初始化 GitLab 看板与盘点分支 | `agent-workflow gitlab bootstrap` / `agent-workflow gitlab branches` |
| 按优先级自动领单 / 堆叠连跑 / 免胶水交付 | `agent-workflow gitlab next [--run [--drain]]` / `agent-workflow run delivery --plan-key KEY` |
| 实时查看脱敏运行日志 | `agent-workflow logs --run RUN_ID -f` |
| 暂停 / 插话纠偏 / 续跑 | `agent-workflow pause --run RUN_ID` → `steer --run RUN_ID --message TEXT` → `resume --run RUN_ID` |
| 取消运行或合前确认 | `agent-workflow cancel --run RUN_ID` / `agent-workflow approve --merge --run RUN_ID` |

---

## 6. 常见问题（FAQ）

1. **`agent-workflow: command not found`**：确认已在框架目录执行 `npm run build` 与 `npm link`（或 `npm install -g .`），并检查 Node 全局 bin 目录在当前终端 `PATH` 中。
2. **`node` 版本报错或无法跑 `.ts` 测试**：请升级到 **Node.js ≥ 22.6**。
3. **Claude CLI 报 `unrecognized_model`**：当 `~/.claude/settings.json` 通过环境变量把模型路由到第三方/智谱网关时，配置文件与 `--qa` 里请填别名（如 `sonnet`），不要填带 `[1M]` 等扩展后缀的模型原名。
4. **公司内网 GitLab 怎么配凭据和代码拉取**：Git 代码推拉直接用你现有的 SSH Key；GitLab Issue / MR 接口在环境里设置 `export WORKFLOW_GITLAB_TOKEN=...`，配置内写 `token_env: WORKFLOW_GITLAB_TOKEN`，内网 `http://` 地址同时加 `allow_insecure_http: true`。

---

## 7. 延伸文档索引

- **迁移实操**：[老项目清理旧框架与迁移手册](docs/migration-from-legacy.md)
- **进阶参考**：[完整六维配置、手动工作流、GitLab CI 与定时调度](docs/advanced-reference.md)
- **架构与决策**：[框架架构蓝图](docs/architecture/framework-blueprint.md) · [ADR-001 核心决策](docs/decisions/ADR-001-core-decisions.md) · [ADR-002 交互与运行期演进](docs/decisions/ADR-002-ux-and-runtime-evolutions.md)
- **能力与实测台账**：[本机与联调能力矩阵](docs/capability-matrix.md) · [现行执行计划](docs/plans/active-v0-execution-plan.md)
