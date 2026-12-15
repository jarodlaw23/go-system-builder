# 老项目清理旧框架（`loop-harness`）并迁移实操手册

本手册面向**此前已接入旧版 `loop-harness` 工作流**（存在 `.claude/bin/loop-harness*`、`.claude/agents/`、40+ 旧 `.claude/skills/`、`package.json` 失效 `loop*` 脚本或历史 `.claude/evidence/`）的现有业务项目。

> **核心原则**：**先硬检测、默认预览、白名单永久保护、定制资产先抢救后清理、绝不触碰业务代码与发布链路**；始终在独立迁移分支上操作，核对干净后再合并。

---

## 一、三层防线总览（从硬到软）

1. **Layer 1（硬检查）**：`agent-workflow doctor --project <DIR>` 自动探测旧框架残留指纹（`.claude/bin/loop-harness*`、`.claude/loop-state.json` / `loop-events.jsonl` / `loop.md` / `framework-installation.json` / `.claude/agents/`、非受管旧 `.claude/skills/`、`package.json` 失效 `loop*` 脚本），并给出下一步命令；同时对 `docs/` 下被追踪的运行日志（`.log`/`.jsonl`/`.tap`）、`playwright-report`/`test-results` 或单目录堆叠 `≥ 15` 张过程截图给出仓库卫生提示（过程证据应留在 gitignored 的 `.agent-runtime/` 或 GitLab Issue / CI Artifacts）。
2. **Layer 2（安全迁移工具）**：`agent-workflow migrate --cleanup-legacy [--project DIR] [--dry-run | --apply] [--purge-evidence] [--keep-skill NAME]`，**默认强制 `--dry-run`（零删除）**，永久保护业务规则/私密文件/现役 Skill，先通过 `git grep` 扫描源码/测试/脚本中的硬编码路径引用并结合 `framework-installation.json` SHA-256 与非标文件扫描把定制/受引用项单独归类为 **`[需先抢救/确认去向]`**（绝不自动静默删除）。
3. **Layer 3（初始化与总控联动）**：`agent-workflow init` 与 `project-orchestrator` 在老项目首次接入时自动探测并提示先跑 `--dry-run`，经人工确认后再执行 `--apply`。

---

## 二、清理与保留边界对照表

| 分类 | 路径 / 项 | 处理策略 |
| --- | --- | --- |
| **永久保护白名单**（任何模式绝对不触碰） | `.claude/rules/`、`.claude/settings.json`、`CLAUDE.local.md`、`.agents/`、现役受管 `.claude/skills/`（8 个 `project-*` + `ui-prototyping` + `.agents/skills/` 同步项 + `.workflow/project.yaml` 中 `keep_skills`）、所有 `git check-ignore` 命中或未追踪本地私密/临时文件（如 `.claude/glm.json`、`minimax.json`、`.claude/tmp/`、`.DS_Store`） | **原样保留** |
| **需先抢救 / 确认去向**（禁止静默删除） | 不在 `loop-harness` 标准清单中的项目定制 Skill、相对 `framework-installation.json` SHA-256 发生过业务修改的旧 Skill/文档、含额外 `references/` 资料的旧 Skill | **单独列出提示**；请先导出有效知识至 `docs/architecture/` 或 `docs/solutions/`（或迁入 `.agents/skills/` / 登记 `keep_skills` 留用） |
| **可安全清理的旧框架残留** | 未经修改的标准 `loop-harness` 旧 Skill、`.claude/agents/`、`.claude/bin/loop-harness*`（若目录内仅有该二进制则删目录，保留非 `loop-harness` 自定义脚本）、`.claude/loop.md`、`.claude/loop-state.json`、`.claude/loop-events.jsonl`、`.claude/framework-installation.json`、标准 `.claude/docs/`、`package.json` 中指向 `.claude/bin/loop-harness` 的 `loop*` 脚本 | **`--apply` 精准移除**，并同步刷新精简版 `.claude/README.md` |
| **历史只读证据目录** | `.claude/evidence/`、`.claude/assignments/`、`.claude/decisions/`、`.claude/workgroups/`、`.claude/review/` | **默认保留提示**；仅当确认旧基线分支已在 Git 历史留存后显式追加 `--purge-evidence` 才一并清理 |

---

## 三、同事按步迁出核对清单（6 步闭环）

### Step 1：切出独立迁移分支（保留旧基线）
```bash
cd /path/to/your-legacy-project
git status                                  # 确认当前工作区干净或已妥善保存
git checkout -b chore/migrate-agent-workflow
```
*(若希望保留一条旧框架完整基线分支，建议基于旧主干切出新集成分支如 `feature/test7`，旧分支冻结不动。)*

### Step 2：接入新版 `agent-workflow`
```bash
agent-workflow init . --minimal
```
`init` 写入 `.agents/`、`templates/implementation-plan.md`、8 个双宿主 `project-*` Skill 并保留既有 `AGENTS.md` / `CLAUDE.md`；若探测到旧 `loop-harness` 残留，会直接提示下一步预览命令。

### Step 3：只读预览与业务资产抢救（**必做**）
```bash
agent-workflow migrate --cleanup-legacy --project . --dry-run
```
逐项核对输出报告中的四个区块：
- [ ] **`[受保护保留]`**：确认 `.claude/rules/`、`.claude/settings.json`、`.claude/glm.json` 等私密文件与受管 Skill 均在保护列；
- [ ] **`[需先抢救/确认去向]`**：逐个检查标出的定制 Skill / `references/` 文件，将有价值的领域文档（如 Word 字段手册、业务口径）迁入 `docs/architecture/` 或 `docs/solutions/`；需要继续作为现役 Skill 留用的，迁入 `.agents/skills/` 或登记到 `.workflow/project.yaml` 的 `keep_skills`；
- [ ] **Git 历史核查提示**：若报告提示近期提交曾删除 `.claude/skills/` 且怀疑误删，先用 `git show <sha> --stat` / `git checkout <sha>^ -- <路径>` 核查恢复；
- [ ] **`[手工提示]`**：若 `.claude/settings.json` 仍含旧 `loop-harness` `hooks` 区块，请手工删去 `hooks` 段（保留 `permissions.deny` 与 `worktree` 配置），防止拦截 Claude Code 只读 QA；
- [ ] **仓库 `docs/` 文档治理边界**：框架只强制约束自身消费的 `docs/plans/` 与 `docs/solutions/`（其他业务文档目录如 `architecture/`、`design/prototypes/` 由项目按需自建，不预建空目录）；若需手工清理仓库根 `docs/` 中的旧报告/归档，**删前务必先执行 `git grep -F "<待删路径>" -- ':!docs/**' ':!*.md'` 核查源码/测试/脚本是否硬编码引用**，且运行日志、QA/E2E 截图堆与临时过程证据统一留在 `.agent-runtime/` 或 GitLab Issue / CI Artifacts，不提交进 Git `docs/`。

### Step 4：人工确认后执行安全清理
```bash
# 仅清理旧框架技能/角色/二进制与 package.json 失效 loop* 脚本（保留历史证据目录）
agent-workflow migrate --cleanup-legacy --project . --apply

# 若已确认旧基线分支完整留存在 Git 历史中，可追加 --purge-evidence 一并清理历史只读证据目录
agent-workflow migrate --cleanup-legacy --project . --apply --purge-evidence
```
完成后，手工移除已抢救完毕的旧定制 Skill 目录（若无需再留）。

### Step 5：对齐 `AGENTS.md`、`CLAUDE.md` 与 `.workflow/project.yaml`
- 将旧版 `AGENTS.md` 中**真正属于业务项目的规范**（技术栈、端口、`.claude/rules/` 入口、验证命令、禁止触碰的发布分支）精简并入新版 [AGENTS.md](../../AGENTS.md) 底部，`CLAUDE.md` 指向 `@AGENTS.md`；
- 按项目实际命令补全 `.workflow/project.yaml`（绝不写入明文 Token，一律用 `token_env`）。

### Step 6：最终硬校验与提交
```bash
agent-workflow doctor --project .
git status
git diff --stat
```
核对项：
- [ ] `agent-workflow doctor --project .` 显示 `Legacy check: clean (no loop-harness remnants detected)`；
- [ ] `.claude/rules/`、`.claude/settings.json`、本地 gitignored 私密文件、业务源码与测试 100% 完好；
- [ ] 项目构建与单测通过后提交迁移分支并提 MR 审核。
