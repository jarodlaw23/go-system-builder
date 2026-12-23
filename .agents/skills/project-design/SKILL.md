---
name: project-design
description: 显式调用以澄清需求、确定设计分线并形成可独立验收的批准基线。
---

# 设计

1. 核对现状。沿实际入口查看相关界面、接口、权限、持久化与历史数据。先核实可由代码和证据回答的问题；存在真实取舍时，提出带推荐和代价的选项。需求、假设、未决项、排除范围分别标为 `confirmed`、`assumed`、`open`、`out_of_scope`。
   - 涉及 UI 时按当次要求查项目设计指南（如有 `docs/design/ui.md` 则先读），打开已认可的样板图或渲染样板页面。选与本次角色和主任务相近的样板，说明沿用的风格、布局及需调整的状态。交给独立会话时附上可访问的样板路径和取舍。
2. 用 [Design Router](../../references/design-router-and-tracks.md) 选择 **System / Module / Feature / Architecture / Quick Change / Bug Fix**。已明确且低风险的缺陷可转 [修复](../project-fix/SKILL.md)，局部快改写清 AC 后可转 [开发](../project-dev/SKILL.md)。金额、库存、权限、租户、并发或迁移触发设计升级。按范围多选 A（对象、角色与字段）、B（事件与状态）、C（路径与交互）；架构 Profile 在 `simple`、`lightweight-ddd`、`advanced` 中选择。
3. 对照 [领域建模](../../references/domain-modeling.md)、[状态与事件](../../references/state-machine-and-events.md)、[数据库变更](../../references/database-change.md)、[安全审查](../../references/security-review.md) 按风险核对设计。需要原型时读取 [原型接缝](../../references/ui-prototype-seam.md)，标清模拟范围及真实接口、写入作用域、刷新重读和历史数据映射；交互原型可交由独立 UI 模型会话仅在原型草稿目录高频迭代（不碰正式源码与测试），定稿后须先将差异回填至唯一设计基线再锁 SHA。设计默认只产方案与必要原型。
   - 涉及 UI 时核对技术栈和已有组件，按 [组件复用](../../references/ui-component-reuse.md) 选择探索、混合（默认）或严格复用。用宿主可用能力探索不同布局，比较主次动线并删减无用装饰。按 [视觉复验](../../references/ui-design-quality.md) 约定重要界面在桌面与窄屏用相同数据和对应视口对照实测。
4. 将结论写到同一 Issue 或 [实施计划](../../../templates/implementation-plan.md)。Design-to-Test 将权限、状态转换与不变量转成编号稳定、可观察的 AC，逐条给出入口、条件、动作、结果与需要的测试层级。涉及公共接口、权限、迁移或历史数据时，写清兼容与恢复要求。
5. 设计期方案审查。适用于 `feature`、`arch`、`module`、`system`，以及 `risks` 非空或涉及数据库表结构变更的方案。其余 `bug_fix` 与 `quick_change` 默认跳过。需求对齐并写完 `docs/plans/<topic>.md` 草稿后、交主人最终拍板前，在全新上下文中做最多 1 轮物理只读方案审查。审查仅在设计期进行，不进入交付 QA、不触发远端 CI、不建交付工单。
   - 常规功能优先用宿主自带的物理只读子 Agent。架构、大模块或数据库变更优先用 Bot 自定义区或主人当次指定的跨模型物理只读通道，例如原生只读工具或操作系统级只读沙盒。只读沙盒须保留查文件能力。没有工具白名单的 `orca agent launch` 禁用于此审查。审完用 `git status` 核对零意外改动。
   - 将每条意见标为 `P0`、`P1` 或 `P2`。纯内部实现指用户从界面操作、导出文件、持久化数据和业务结果中感知不到的改动，例如命名、拆分函数、补齐内部测试路径或 AC 技术校验。总控直接吸收合理的 `P0` / `P1` 技术补漏，忽略 `P2` 风格建议。
   - 界面或前端可见的字段、标签、按钮、列、提示、交互步骤和导出 Word/PDF 展示内容，以及业务规则、权限、错误语义、表结构、历史数据和对外接口契约的变更，均须请主人拍板。连同 `P0` / `P1` 实质分歧放入 `Needs you` 方案确认卡片，按 ① 变化 ② 影响 ③ A/B 选项及推荐呈报。
6. 核对方案引用、必填项、跨模块冲突和迁移恢复。提交 `docs/plans/*.md` 锁定 `specRevision` 前执行「10 秒只读预检」：① 只读核对目标测试套件是否存在既有 `skip`/已知失败，避免 AC 写死「0 跳过」撞车；② 核对仓库是否存在目录/平铺守卫或架构写权边界限制新建文件路径；③ 新增错误码/路由、删改组件或调整状态/字段过滤口径前，全仓 `rg` 核对所有引用、既有测试（含集成/E2E）及真实写入方存储值；④ 核对 AC 声明的检查命令与目标执行环境（含远端 CI 沙箱）的预装依赖边界一致。人工 `approve` 后锁定设计文档完整 Git SHA。经授权，按稳定 `plan_key` 幂等同步可执行任务，并校验 `depends_on` 无环。批准前草稿如已登记，只能处于 `stage:backlog`；批准基线变化时先重新确认。见 [GitLab 与远程 CI](../../references/gitlab-and-remote-ci.md)。
7. 交付设计路径和版本、已确认与待确认事项、AC、风险、依赖与下一步。宿主若尚未提供审批或发布能力，记录待执行项及其前置条件。
