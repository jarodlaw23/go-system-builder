# 新项目与同事 5 分钟上手教程

本教程面向**第一次安装 `agent-workflow` 的同事**或**准备接入新业务仓库的维护人**。按你的实际场景选对应章节即可，无需一次配齐所有高级选项。

---

## 一、先选你的接入档位

| 场景 | 你需要做的事 | 预计耗时 |
| --- | --- | --- |
| **档位 1：个人 / 新项目本地跑通** | 安装 CLI → `setup` 配一次全局模型 → 业务仓 `init --minimal` | 3 分钟 |
| **档位 2：多模型后端共存（防额度耗尽）** | 在全局 `config.yaml` 用 `config_dir` 登记多个隔离后端，按需 `doctor --probe-qa` | +3 分钟 |
| **档位 3：团队 GitLab 看板 + 远程 CI 验收** | 配置 `WORKFLOW_GITLAB_TOKEN` → 启用项目 `gitlab` 与远程测试目标 → `doctor --check-remote` | +5 分钟 |

> 若你是从旧版 `loop-harness` 迁入的老仓库，请配合阅读 [老项目清理旧框架与迁移手册](migration-from-legacy.md)。日常使用 Orca 对话总控请看 [Orca Bot 日常使用说明书](orca-bot-playbook.md)。

---

## 二、第一步：安装并核对版本

前置要求：**Node.js ≥ 22.6**（`node -v`），且本机已安装至少 1 个模型客户端（如 `codex`、`claude`、`zcode`、`agy`）。

### 方式 A：团队内部安装包（推荐同事使用）

拿到维护人分发的 `agent-workflow-<version>.tgz` 后直接全局安装：

```bash
npm install -g ./agent-workflow-<version>.tgz
agent-workflow --version
```

### 方式 B：从框架源码仓库软链（推荐框架维护人使用）

```bash
git clone <框架仓库地址> /path/to/go-system-builder
cd /path/to/go-system-builder
npm ci && npm run build && npm link
agent-workflow --version
```

---

## 三、第二步：全电脑配一次默认模型（`setup`）

在个人电脑上只需执行一次，生成权限为 `0600` 的 `~/.config/agent-workflow/config.yaml`，后续所有项目自动继承：

```bash
agent-workflow setup --dev codex:gpt-6.2-sol --qa claude:sonnet --auto-fix
```

- 已有全局配置需要重置时加 `--force`。
- **安全底线**：API Key 与登录态只放在客户端自己的配置目录或受控环境变量中，**切勿**写进项目的 `.workflow/project.yaml`。

### 进阶（推荐）：在同一台电脑挂载多个备用模型后端

如果你同时拥有原生 `codex` 以及多个兼容 `claude` 外壳的模型供应商（例如供应商 A 与供应商 B），可以为每个条目指定独立的 `config_dir`，彻底隔离凭据且不会受父进程环境变量串号影响：

1. 创建独立配置目录（例如 `~/.claude-provider-a`、`~/.claude-provider-b`，权限设为 `700`），分别在各自的 `settings.json` 中填入对应网关与密钥。
2. 在 `~/.config/agent-workflow/config.yaml` 的 `runtimes` 中登记别名：

```yaml
runtimes:
  codex:
    kind: codex
    binary_path: codex
  claude-a:
    kind: claude
    binary_path: claude
    config_dir: ~/.claude-provider-a
  claude-b:
    kind: claude
    binary_path: claude
    config_dir: ~/.claude-provider-b
```

3. 切换或接入新 QA 通道后，可在授权下跑一次真实只读预检（会消耗极少量模型额度）：

```bash
agent-workflow doctor --project /path/to/your-project --probe-qa
```

看到 `QA probe: OK` 即代表该通道在严格只读工具约束下可正常读取文件并输出合规验收 JSON。

---

## 四、第三步：把新业务项目接进来（`init --minimal`）

对目标业务仓库执行极简初始化：

```bash
agent-workflow init /path/to/your-project --minimal
agent-workflow doctor --project /path/to/your-project
```

### 这一步自动帮你做了什么？
- 写入双宿主总控入口 `AGENTS.md` / `CLAUDE.md`、8 套标准技能（`.agents/skills/` 与 `.claude/skills/`）、11 份按需参考、文档导航 `docs/README.md` 与实施计划模板；
- 在 `.gitignore` 自动追加 `/.agent-runtime/`（运行态证据与临时覆盖不污染 Git）；
- 根据根目录的 `package.json` 或 `go.mod` 自动生成极简 `.workflow/project.yaml`（若已有同名业务配置则原样保留，绝不覆盖）；检测到 Python（`pyproject.toml`/`requirements.txt`）、Rust（`Cargo.toml`）、`Makefile` 或多栈 Monorepo 时会给出只读配置建议，供按需核对填写。
- 尚未初始化 Git 的纯设计新项目也可以直接运行 `init --minimal` 开展设计与原型协作；进入隔离工作树正式交付前，请先补齐 `.gitignore`、完成 `git init` 与首次基线提交，并将 `checks` 替换为真实命令。

UI 任务可先对照项目规范制作草稿，再把真实接口、权限和状态映射写回批准的设计。交付重要页面时，在授权范围查看桌面和窄屏渲染并记录缺证项。已有项目可核对 `project show` 报告的 36 项受管资产和旧副本来源，再用 `sync` 更新框架资产。[原型接缝](../../.agents/references/ui-prototype-seam.md) · [视觉复验](../../.agents/references/ui-design-quality.md) · [组件复用](../../.agents/references/ui-component-reuse.md)

### `.workflow/project.yaml` 到底要填多少东西？

**普通本地项目只需要几行 `checks`（测试白名单命令）和可选的角色简写**，底层六维字段会自动填充内置默认值（`developer`、`dev-write`、`qa-readonly`、`isolated-project`）：

```yaml
# 可选：覆盖全局默认角色分工（不写则直接继承全局 config.yaml）
dev: { runtime: codex,    model: gpt-6.2-sol, effort: high }
qa:  { runtime: claude-a, model: sonnet,      effort: max }
fix: { runtime: codex,    model: gpt-6.2-sol, effort: high }

# 必填：登记本项目允许引擎自动执行的自测与回归命令（非 shell 数组写法）
checks:
  self-check: [npm, test]
  fixed-e2e:  [npm, run, "test:e2e"]
```

配好后直接在 Orca / T3 Code / Codex / Claude Code 打开该项目对话，或绑定专属 Orca Bot（见 [Orca Bot 日常使用说明书](orca-bot-playbook.md)），即可开始正式开发。

### v0.5 常用加固项速览（按需选配）

- **`known_commands`**：在 `gitlab-ci` / `ssh` 目标列出允许命令白名单，审批与派发前提前拦截漏绑或未登记命令；
- **`min_free_disk_mb`**：顶层可选磁盘阈值（不入 `config_hash`），供 `doctor --project` 做只读可用空间诊断；
- **`artifact_paths[].always_load: true` + 通用校验样例**：保障低风险路由下关键 L3 产物摘要必达；导出文档与 UI 摘要检查可参考框架仓 `examples/artifact-checks/`（`check-doc-body.mjs` / `check-ui-summary.mjs`）；
- **CI 模板开箱默认 `fetch`**：新项目复制 `templates/ci/gitlab-ci.yml` 即默认 `GIT_STRATEGY: fetch`、`GIT_DEPTH: "0"`、`GIT_CLEAN_FLAGS: "-ffdx"` 与脚本开头 `rm -rf -- workflow`（并发检查前提详见 [进阶参考](advanced-reference.md#parallel-checks)）。

---

## 五、第四步（可选）：接入团队 GitLab 看板与远程 QA

当项目需要多人协作、自动提 MR 或把重型集成/浏览器测试放到独立验证机（GitLab CI Runner 或 SSH 验证机）执行时：

1. **在本机 Shell 环境注入 GitLab Token**（写入 `~/.zshrc`，不要写进仓库）：
   ```bash
   export WORKFLOW_GITLAB_TOKEN="你的个人或项目访问令牌"
   ```
2. **首次初始化项目看板列与标准标签**（每个 GitLab 项目只需维护人跑一次）：
   ```bash
   agent-workflow gitlab bootstrap --project /path/to/your-project
   ```
3. **克隆团队已配好远程目标的仓库后，先做只读连通体检**：
   ```bash
   agent-workflow doctor --project /path/to/your-project --check-remote
   ```
   - 若远端全部显示 `OK`，即可直接使用团队默认的远程 QA；
   - 若你在本地临时没连内网或只想单次切回本机跑验收，无需改 `project.yaml`，直接告诉 Bot *“这单 QA 切回本地目标”*（底层自动调用 `role set --plan-key <KEY> --role qa --where <本地目标名>`）。

需要从零为新项目搭建受保护的 GitLab CI 验证分支或 SSH 验证脚本时，请查阅 [进阶与底层参考手册：团队远程 QA 接入](advanced-reference.md#team-qa)。

---

## 六、后续框架版本升级怎么同步？

框架发新版后，按下面 3 条命令无损升级（**绝不会覆盖**项目的 `.workflow/project.yaml`、`AGENTS.md`、`docs/README.md` 及你的个人 Bot 保留区）：

```bash
# 1. 更新全局 CLI（二选一：装新 tgz 包，或在源码仓 git pull && npm run build）
npm install -g ./agent-workflow-<new-version>.tgz

# 2. 同步业务仓内的框架托管技能与参考文档（可先加 --dry-run 预览）
agent-workflow sync /path/to/your-project

# 3. 若使用了 Orca Bot，刷新 Bot 的通用托管操作区块
agent-workflow setup --orca-bot <你的bot名>

# 4. 可选：只读盘点运行残留、孤立工作树与草稿引用（零写入、零删除）
agent-workflow gc --project /path/to/your-project --json
```
