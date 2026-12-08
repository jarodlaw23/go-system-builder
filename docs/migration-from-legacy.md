# 老项目清理旧框架并迁移实操手册

本手册面向**此前已接入旧版工作流**（例如存在 `.claude/settings.json` 旧 hook、`.claude/bin/` 包装器、大量历史非 `project-*` skills、超长旧版 `AGENTS.md` 或旧证据目录）的现有业务项目。

> **核心原则**：**只清理旧框架胶水，绝不触碰业务代码、部署脚本和生产环境**；在独立 Git 分支上操作，未核对干净前不要合并回主分支。

---

## 1. 清理与保留对照表

在开始删除任何文件前，先对照下面三列盘点项目现有目录：

| 分类 | 常见文件 / 目录示例 | 处理方式 |
| --- | --- | --- |
| **必须保留（严禁误删）** | 业务源码（Go / Vue / TS）、数据库迁移、`tests/`、`Makefile`、`Dockerfile`、`.gitlab-ci.yml`（先评估再复用）、项目架构设计文档、`.env.example` | **原封不动** |
| **需要人工合并** | 旧版 `AGENTS.md`、`CLAUDE.md` 中描述**业务域规范、架构边界、公共接口/权限/发布约束**的段落 | **先备份摘出**，再并入新生成的 `AGENTS.md` |
| **可安全清理的旧框架残留** | 旧 `.claude/settings.json` 中的旧 hook 配置、`.claude/bin/`、非 `project-*` 的旧工作流 skills、旧版独立证据目录（如 `.evidence/` / 旧 `runs` 临时日志，非业务数据） | **确认无业务依赖后移除** |

> 之所以不提供“一键自动删除旧目录 CLI”，是因为各业务仓库常把自定义脚本或项目特化规则混放在这些路径里；按对照表在独立分支上人工确认删除更安全。

---

## 2. 六步安全迁移流程

### Step 1：切出干净的迁移分支并备份旧规则

```bash
cd /path/to/your-legacy-project
git status                         # 确保当前工作区干净或已妥善保存手头改动
git checkout -b chore/migrate-agent-workflow

# 若旧版 AGENTS.md 体积较大、混有业务规则，先做一份临时备份对照（合完再删）
cp AGENTS.md AGENTS.legacy.bak.md 2>/dev/null || true
```

### Step 2：清理旧框架残留（只清非业务项）

先检查旧配置文件里哪些确实属于旧框架包装器：

```bash
# 查看旧 Claude / Agent 目录内容，逐项核实后再删
ls -la .claude .agents 2>/dev/null || true
```

确认无自定义业务脚本后，清理旧框架胶水文件（保留项目自己的自定义规则与测试）：

```bash
# 示例：清理旧钩子二进制与旧工作流 skills（按实际清单精准删除，不要通配盲删）
rm -rf .claude/bin .claude/hooks
rm -f .claude/settings.json        # 若里面还有项目自己的非框架设置，请手工编辑移除 hooks 段即可
```

> 如果你的项目里原本没有任何重要业务规则在旧 `.claude/skills/` 里，也可先只移除与新版 `project-*` 同名或废弃的旧 skill 目录，再用 `git status` 逐项复核。

### Step 3：接入新版轻量工作流

假设本机已经做过 `agent-workflow setup --dev ... --qa ... --auto-fix`：

```bash
# 若刚才备份并准备用新版精简 AGENTS.md 替换旧超长版本，可先移走旧 AGENTS.md 让 init 生成新基线
mv AGENTS.md AGENTS.legacy.bak.md 2>/dev/null || true

agent-workflow init . --minimal
```

这一步会自动放入：
- 新版 [AGENTS.md](../AGENTS.md)（自动路由总控编排）与 `CLAUDE.md`；
- 8 套双宿主 Skill（含 `project-orchestrator`、`project-design`、`project-dev`、`project-fix`、`project-test`、`project-review`、`project-compound`、`project-ops`）与 9 份短参考；
- 在 `.gitignore` 补入 `/.agent-runtime/`。

### Step 4：把业务专属规范并回 `AGENTS.md`

对照 `AGENTS.legacy.bak.md`，只把**真正属于这个业务项目**的约定（例如：服务端口号、数据库隔离约束、前端构建环境变量注意点、严禁触碰的发布分支）补充到新的 `AGENTS.md` 底部，**不要**把旧框架的长篇工作流说教再抄回来。完成后删除备份文件：

```bash
rm -f AGENTS.legacy.bak.md
```

### Step 5：写入 10 行项目配置（`.workflow/project.yaml`）

根据项目的测试命令（如 `go test ./...` / `npm test` / 远端 `215` 脚本）更新 `.workflow/project.yaml`：

```yaml
dev: { runtime: codex,  model: gpt-6.2-sol, where: local }
qa:  { runtime: claude, model: sonnet,      where: local }
auto_fix: true

checks:
  self-check: ["go", "test", "./..."]
  fixed-e2e:  ["npm", "run", "test:e2e"]

# 若需联动公司内网 GitLab Issue / MR 看板再启用：
# gitlab:
#   api_base_url: http://172.16.0.10:9999/api/v4
#   project_id: group/your-project
#   token_env: WORKFLOW_GITLAB_TOKEN
#   allow_insecure_http: true
```

### Step 6：验证与提交

```bash
agent-workflow doctor --project .
git status
git diff --stat
```

确认只删掉了预期内的旧框架胶水、`.workflow/project.yaml` 不含任何明文 Token 或密码，即可提交本次迁移分支并在 T3 Code / Orca 中先拿一个小改动试跑一轮。
