# 让 UI 设计沿用项目认可的样板

2026-12-22 · FW-UI-EXAMPLES · go-system-builder · codex/workflow-lightweight · 起点 21eddfd。用户已确认按推荐优化框架及 platform，明确允许学习 Rhea 和 Luma 的组件。沿用先前的 UI 设计工作流，本单修正已复现的意图遗漏以及无法发现项目样板的指导缺口。

## 目标与处理范围

- 已核实 feature 标题“根据架构图画一下 platform 的组织名册”遗漏三份 UI 指导，带“原型图”时命中。项目有自己的审美约定时，单凭技术栈、架构图和既有控件无法稳定传达样板中的视觉层级。
- 本单框架改动仅限 src/engine/router.ts、现有 tests/ui-design-guidance.test.ts 末尾追加测试、.agents/skills/project-design/SKILL.md 以及 design-router-and-tracks 和现有三份 UI 参考。无数据、授权、外部 API、版本、运行配置、生产依赖变更，无新托管文件。保持原安全限制和上下文预算。不改其他工作树、已有未提交的 gates、gitlab 文件或平台项目。
- 本机按既有配置调度隔离开发，独立只读验收。本单在框架仓完成，不发远端、不发布。验收通过后再从干净候选打包更新本机 CLI。失败时保留旧安装和原业务项目。
- 另由设计会话独立落实 platform 的项目级设计入口、docs/design/ui.md、原型样板与原型专用共享样式，保留只读 Bot、业务源码、在改的融合原型和生产依赖。这里的样板偏好只属于该项目。框架开发者及其测试不要跨仓操作。

## 框架修复与可复验结果

1. 沿用现有任务标题、描述及风险的意图识别。在窄范围中文绘制请求和明确界面对象组合中识别“根据架构图画一下 platform 的组织名册”“帮我画员工名册”“画一个审批工作台”等省略“页面”的表达。保留已有明确 UI 意图，不因单独出现“画”“架构”“名册”或“设计”泛化。“画一下组织名册的数据流图”“绘制组织名册接口时序图”“画一下系统架构图”“导出员工名册”“设计原型模式”“优化内存布局”等不应触发。保持已有风险优先级、轻改与修复目的地及 CI 分线。仅在既有 UI 测试文件末尾添加足够的正反例。
2. 设计入口和既有 UI 参考明确优先按用户当次要求和项目约定检查已认可的样板与项目指南（如 docs/design/ui.md，若有），实际查看可读参考图或真实渲染，区分风格、布局、状态与库的能力。高频筛选比较适合表格，低频识别浏览可用网格卡片，保留业务可达性，分清样例和真实数据。在项目允许下复用已有控件或原生实现，不强制装库。相同数据与视口核对桌面和窄屏，说明差异、未验证范围。不能依赖用户机器的绝对路径、某一品牌或强制安装包。保持原规则的关键字、头部价值、参考和技能的字节预算，不引入额外审批。
3. 按默认完整测试集执行构建、版本及回归。新增路由测试必须实际运行，保留原先手动开启的双客户端冒烟。核对通过后用本机验证包试运行样例并验证全局安装的规则。项目只接入设计路径，不要求接入全套交付。

## 交付记录

2026-12-22 · macOS · Node.js 22.22.2 · 框架本地分支 `codex/workflow-lightweight` · 计划基线 `3623dc6`。

- 运行 `a94f67d2-c058-4734-a010-aa929acbd579` 先在隔离工作树完成路由和测试。因开发环境对设计资料目录只读，暂停后由设计会话补齐五份指导，使用 `agent-workflow submit` 重新送验。候选 `f67a93ef42136c8d2f9a15d86344d808ef210ce1` 的静态检查、自查、固定回归与独立 QA 通过。请求 `078f53f6-03d2-4abb-8925-f1baa99e616a`，回执 `result.json`、`result-seal.json`。本地无 MR，`approve --merge` 确认已验 SHA 后状态为 `Done`，以 `git merge --ff-only` 收入开发分支。两个既有未提交文件的差异摘要一致，临时工作树已清理。未推送。
- 执行 `npm run build`、版本检查及默认测试脚本全部 34 个文件，测试并发为 2。271 项通过、0 失败、1 项按原约定跳过（手动启用 Codex 与 Claude 双客户端冒烟）。合入后再跑 `node --experimental-strip-types --test tests/ui-design-guidance.test.ts`，10 项全部通过。完整回归见本机 `output/ux-pass-uVrtNO/validation-qGpint/tests.stdout`。
- 从已验 SHA 的 `git archive` 离线安装构建依赖，构建并打包。独立目录试装通过后保留原安装备份 `output/ux-pass-uVrtNO/previous-install`，本机全局 CLI 由 `fw-v0.4.19-rc.1` 升至 `fw-v0.4.20-rc.1`。全局安装的 `dist`、`.agents` 与干净构建逐文件一致。用 `run design` 对 platform 预览 7 条请求。画名册、画工作台、美化名册命中三份 UI 指导，数据流图、接口时序图、导出名册和内存布局均未触发 UI 指导。未建交付单。有限关键词匹配仍可能漏判。
- platform 在 `docs/platform-architecture-archive` 的现有工作区（起点 `8fc5d7a`）修改 `AGENTS.md`，新增 `docs/design/ui.md`、三份 `.agents/references/ui-*.md` 以及 `docs/design/prototypes/ui-patterns/`。只接入 UI 指导，保留只读 Bot 和现有配置。`project show` 报告的 1 处差异为 `ui-prototype-seam.md` 最后一处交付核对链接指向项目指南，以免连带导入完整交付资料。未改融合原型、生产源码与依赖。原型依赖该工作区正在迭代的相邻资源，项目改动留在工作区，未提交他人的文件。
- 浏览器以 `playwright-core` 1.62.1、Chromium 运行 `node verify.cjs`，独立控件、两组模拟数据及 1440、1024、390、320px 下的查找、筛选、切换、人员档案、调岗弹窗、授权跳转、键盘与重置隔离通过。HTTP 预览检查 17 个宽度的两种视图与刷新链接，离线包 `output/ux-pass-uVrtNO/Foundry-UI.zip` 解压复验通过。未连接生产 API，未验真实授权、写入或部署。后续融合原型资源增减时同时更新样板脚本清单并复跑浏览器检查。
