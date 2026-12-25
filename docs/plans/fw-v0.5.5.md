# FW-0505 实施计划：`fw-v0.5.5` 三档（L1/L2/L3）交互原型组织范式（承接 `FW-0432`：产品全景、场景目录、跨角色演练动线与模块活基线）

> **目标版本**：`fw-v0.5.5`（承接原 `FW-0432` 方案并基于已升级全局 CLI 的 `fw-v0.5.4` `c3f722c` 顺延交付，严格维持 3 项纯 JS 运行依赖：`ajv`、`ajv-formats`、`yaml`）
> **基线起点**：`codex/workflow-lightweight` @ `c3f722c`（`fw-v0.5.4`）
> **深度与风险**：`feature` · 风险标签：`compatibility`, `ux-governance`, `qa`
> **状态**：已继承原 `FW-0432` 完成的 1 轮独立物理只读方案审查（完整吸收 2 P0 / 3 P1 / 2 P2 纯内部技术加固意见，零用户可见分歧），且前置 `fw-v0.5.4`（含只读 QA 隔离基线包）已合入并升级全局 CLI；用户已确认按此方案单轨交付。

---

## 一、目标与四态范围边界

### 1.1 背景与目标

现行三份受管 UI 参考仅约束接口接缝、异常态与多视口截图，缺少**跨页面/跨角色产品导览与模块活基线规范**：新项目首版原型易缺产品全景、网页内「场景目录」与跨角色演练动线（或把故障开关混入业务顶栏）；存量项目易另起孤岛壳裁掉菜单与相邻页签；若未标明导览与演示开关属“仅审阅壳”，转正式开发还易把切身份/注故障入口带入生产代码。本单保持 `36` 项受管资产、`develop/fix/test` 阶段 `6,000 B` 预算与 `1,000 B` 单篇 UI 摘要零膨胀、与技术栈解耦，沉淀 `L1/L2/L3` 三档原型范式并升版 `fw-v0.5.5`。

### 1.2 具体实施规格（已完整吸收 2 P0 / 3 P1 / 2 P2）

1. **升级 `.agents/references/ui-prototype-seam.md`（前 `1,000 B` 保交付接缝 + 文件末尾补三档原型范式）**：
   - **前 `1,000` UTF-8 字节窗口内**：在第 2 段 `回填入口、角色权限、写入、刷新重读及历史数据映射。`（第 `699` 字节）之后紧接补入 `导览与演示开关标为“仅审阅壳”，不迁入生产代码。`（落点约第 `771` 字节），使 `assembleStageContext` 截取前 `1,000 B` 时同时命中 `/^# 界面原型接缝/`、`/刷新重读及历史数据映射/` 与 `/仅审阅壳.*不迁入生产代码/`。
   - **文件末尾 `## 交接到验证` 之后**（严禁插在 `## 对照真实系统` 之前）：追加新章节 `## 原型组织与演练动线（按规模分档）`，规定：
     - **三档按需启用（不要求额外 JSON 清单或外部静态校验器）**：
       - `L1 免原型`：纯后端、明确小缺陷、文案微调或既有界面增删 1～2 个字段，直接跳过原型，写入设计基线与 AC；
       - `L2 模块工作台`：存量系统新增模块、复杂状态流转或跨端协同。按**业务模块**复用或建立可演进工作台原型目录（禁止按单号另起平行孤岛目录）；已上线外层菜单、列表入口与相邻兄弟页签须保持完整工作台基线（优先原样挂载或保留完整导航壳，严禁另起阉割外壳裁掉相邻页签），存量改造推荐提供 `baseline` 参数或对照开关以便同工作台、同样本对比现行与新版；
       - `L3 系统全景`：全新项目 `0→1` 或多角色跨子系统蓝图。建立统一融合原型基线，以**「产品全景」**作为首屏或一级总览入口。
     - **五项网页内建导览结构（`L2/L3` 内置在审阅壳内，不靠翻外部文档手输参数）**：
       1. **产品全景与角色入口地图**：`L3` 按角色或业务域展示工作区职责地图与高频任务直达入口（可附按实现阶段归类的能力清单跳转关联原型页）；`L2` 完整呈现模块在真实导航中的菜单与兄弟页签位置。
       2. **网页内「场景目录」**：右上角或审阅抽屉提供分类/可搜索的场景目录，每条场景固定四要素——**起点状态、验证目的、操作步骤、预期结果**，支持**一键直达（自动切角色/路由并就位对应样本）**、已体验标记与重置当前场景，覆盖正常主线、空态、只读/无权、校验拦截与异常恢复。
       3. **跨角色演练动线与共享薄台账**：跨角色链路读写**同一份 200～400 行级内存/本地薄台账**（不在原型内重写重型后端引擎；使用浏览器 `localStorage` 须加独立前缀如 `proto:` 防污染同源开发数据），上游角色提交后切下游角色立即可见同一单据变化；主干跨角色链路提供可点击推进的演练进度条。
       4. **非侵入「演示工具」**：将切换身份/演示主体、只读权限开关、加载失败或超时冲突注入、推进模拟日期与「重置演示数据」统一收进独立审阅窄条或「演示工具」浮层，不混入正式业务表单与主操作区。
       5. **审阅壳与生产隔离**：接缝表中将全景进度标签、场景目录、演练进度条与演示工具明确标为 **`仅审阅壳`**；正式业务源码与测试严禁引用原型草稿目录文件，正式开发仅实现业务视图、真实接口与服务端鉴权，严禁将切身份、故障注入或重置入口迁入生产代码。

2. **升级 `.agents/references/ui-design-quality.md`（区分原型导览点验与生产交付 QA）**：
   - 前 `1,000` UTF-8 字节一字不改（既有 `/^# 界面设计与视觉复验/` 与 `/实际打开截图.*键盘焦点/` 原位保留）。
   - 在末尾 `## 证据与独立 QA` 下新增一条：`L2/L3` 交互原型交付审阅前，须在真实浏览器实际点击网页内「场景目录」切入代表性正常、异常与只读场景，走通至少一条跨角色共享台账闭环（核对上游提交后下游视图同步变化），并点验「重置演示数据」恢复初始样本（存量模块核对外层导航壳与相邻兄弟页签未被裁切）；正式业务代码交付与独立 QA 阶段则核验正式界面未混入“仅审阅壳”导览或故障注入控件。

3. **升级设计期与总控原型接力规程（`.agents/skills/project-design/SKILL.md`、`.agents/skills/project-orchestrator/SKILL.md`、`templates/orca/bot-soul.md`、`docs/guides/orca-bot-playbook.md`）**：
   - `.claude/skills/project-{design,orchestrator}/SKILL.md` 为薄引用壳，无需修改。
   - **`project-design/SKILL.md` 第 3 步**：评估或制作原型时，先按 `ui-prototype-seam.md` 判定 `L1 免原型 / L2 模块工作台 / L3 系统全景` 并盘点目标模块既有页面与工作台原型基线；明确 `L2` 在完整模块导航壳与相邻页签上增量挂载（禁另起阉割壳）、`L3` 提供产品全景地图，`L2/L3` 网页内建场景目录（四要素 + 一键直达与重置）、跨角色共享薄台账演练动线与非侵入演示工具，并在接缝表标明“仅审阅壳，不迁入生产代码”。
   - **`project-orchestrator/SKILL.md` 第 3.1 节（保持跨宿主中性表述“拉起独立可见原型会话（如 Orca 下 `orca agent launch`）前…”）、`templates/orca/bot-soul.md` 第 2.3 节、`docs/guides/orca-bot-playbook.md` 第 2 节**：在落盘 `docs/plans/<topic>.md` 及拉起独立可见原型会话前，必先判定 `L1/L2/L3` 档位并检索目标模块既有正式页面与工作台原型基线；首条接力包除计划路径、草稿目录与禁改正式代码硬边界外，须显式写明**原型档位、必须完整保留的外层导航壳与相邻兄弟页签基线（`L2` 严禁另起阉割孤岛壳，`L3` 首屏/一级入口提供产品全景地图）、网页内建场景目录/跨角色共享薄台账演练动线/非侵入演示工具（存量改造推荐带 `baseline` 现行/新版对照）、“仅审阅壳不迁入生产代码”边界，以及浏览器实机点验场景目录跳转与重置恢复**。
   - **脱敏与契约红线**：全部 6 份升级 Markdown 严禁出现命中 `isSensitiveKey()` 的英文敏感键值写法、严禁出现英文无冒号脱敏词组（统一用中文“基础/基本”或英文 `core`/`standard`）、严禁出现 `sample-business`、`once.yaml`、`qa: { where:`、私有网段 IP 或本机绝对路径前缀，并完整保留 `contracts-and-init.test.ts`、`v051-gc-artifacts-and-doctor.test.ts` 与 `v053-observability-fuses-fastfix.test.ts` 全部既有校验语句及 `bot-soul.md` 唯一首尾托管标记。

4. **升级分句守卫的 UI 路由识别（`src/engine/router.ts`）**：
   - 扩充 `prototypeRequests`（`src/engine/router.ts:13`，保留既有 `(?![^\S\n]*(?:链|对象|模式))` 保护）：中文修饰词扩为 `交互|静态|可点击|网页|产品|工作台|全景|融合`；英文修饰词扩为 `interactive|clickable|screen|page|dashboard|workbench`。
   - 新增分句守卫函数 `mentionsPrototypeFlow(text: string): boolean` 并入 `mentionsUi()`（**禁止**把全景/动线/场景目录裸塞进无守卫 `uiTerms`）：
     - 按 `/[\r\n，。；！？,.;!?]+/u` 切分子句；
     - **子句级排除**：若同一子句匹配中文 `/(?:架构图?|数据流(?:向|图)|(?:接口)?时序图|拓扑图|部署图|ER\s*图|类图|链路图|埋点|漏斗\s*SQL|统计(?:接口|报表|SQL))/iu`，或匹配英文 `/(?<![a-z0-9_-])(?:(?:architecture|data[- ]flow|sequence|topology|deployment|er|entity[- ]relationship|class)\s+diagrams?|telemetry|analytics\s+(?:sql|pipeline|events?|aggrega[a-z0-9_]*)|sql|failover|chaos|disaster[- ]recovery|benchmark|load[- ]test)(?![a-z0-9_-])/iu`，跳过该子句；
     - **子句级正向匹配**（任一命中即返回 `true`）：
       1. 中文：`/产品全景|(?:用户|交互|页面|跨角色(?:演练)?)动线|(?<!(?:压测|测试|容灾|灾备|混沌|基准|回归|集成|单元))场景目录(?!(?:下|中|里|内|路径|文件|夹))/u`；
       2. 英文：`/(?<![a-z0-9_-])(?:product[- ]panoramas?|user[- ]journeys?|scenario[- ]catalog(?:ue)?s?)(?![a-z0-9_-])/iu`；
       3. 英文 `scenario directory`：命中 `/(?<![a-z0-9_-])scenario[- ]director(?:y|ies)(?![a-z0-9_-])/iu` 且同子句**不**命中 `/(?<![a-z0-9_-])(?:fixtures?|files?|folders?|paths?|yaml|json|ci|e2e|integration|unit|tests?)(?![a-z0-9_-])/iu`。

5. **版本升号 `0.5.5` 与零旧指纹扰动的测试覆盖**：
   - `package.json:3` 与 `package-lock.json:3,9` 升为 `"0.5.5"`（运行依赖严格保持 `ajv`、`ajv-formats`、`yaml`）。
   - 显式逐行授权更新 2 份版本测试（零删测、零新增跳过、零改其他行）：
     - `tests/report-format-and-release.test.ts` 第 **`15, 18, 19, 20`** 行（`0.5.4` → `0.5.5`）；
     - `tests/external-project-binding.test.ts` 第 **`12, 307`** 行（`fw-v0.5.4` → `fw-v0.5.5` 及 `/fw-v0\.5\.4/` → `/fw-v0\.5\.5/`）。
   - 在 `tests/ui-design-guidance.test.ts` **文件末尾追加全新独立 `test(...)` 块**（严禁改动既有 `test(...)` 块与既有 `for` 循环头数组，确保 `gates.ts` 既有断言指纹零变异），覆盖：
     1. 正向路由与全文：`'梳理四车间 ERP 的产品全景与用户动线'`、`'设计发票工作台的场景目录'`、`'优化跨角色演练动线'`、`'升级发票模块工作台原型'`、`'搭建融合原型基线'`、`'Design the product panorama and scenario catalog'`、`'Map the user journey for onboarding'`、`'Build a workbench prototype for invoicing'` 均路由至 `design` + Track `C` + 3 份 UI 参考，`routeTest` 为 `medium / 3`（叠加金额/权限升为 `high / 4`）；
     2. 负向防误触反例：`'绘制产品全景的数据流图'`、`'产品全景接口时序图'`、`'画一下系统架构全景图'`、`'数据库容灾演练场景'`、`'读取测试场景目录中的 YAML 配置'`、`'Load fixtures from the test scenario directory'`、`'Chaos engineering scenario catalog'`、`'Backend user journey telemetry aggregation SQL'` 全部严格保持 Track `A`、零 UI 参考、`low / 2`；
     3. 交付摘要与全部 6 份升级 Markdown 契约：`assembleStageContext`（`develop/fix/test`）截取的 `ui-prototype-seam.md` 前 `1,000 B` 同时命中 `/刷新重读及历史数据映射/` 与 `/仅审阅壳.*不迁入生产代码/`（单篇 `<= 2_500 B`、总计 `<= 6_000 B`）；对 `ui-prototype-seam.md`、`ui-design-quality.md`、`project-design/SKILL.md`、`project-orchestrator/SKILL.md`、`templates/orca/bot-soul.md`、`docs/guides/orca-bot-playbook.md` 逐份正向断言 L1/L2/L3 分档、完整导航壳与相邻页签基线、场景目录与重置实机点验、“仅审阅壳”生产隔离，并逐份断言无私有路径与私有 IP、且 `redactText(doc, []) === doc` 与 `safePromptText(doc, []) === doc`。

### 1.3 四态标注
- **`confirmed`**：落地上述 1–5 项并升版 `fw-v0.5.5`；零新增运行依赖；本单使用已全局安装的 `fw-v0.5.4` 执行交付与独立 QA（同步端到端实测 `fw-v0.5.4` 只读 QA 隔离基线包在 `> 14 KB` 多文档 Diff 下的真实 `--add-dir` 运行效果）。
- **`assumed`**：开发期通过 Orca Chat 隔离工作树会话执行，确保 `.agents/` 写入权限无障碍，独立 QA 仍走无头只读 `claude` 适配器携带 `--add-dir`。
- **`open`**：无阻塞决策。
- **`out_of_scope`**：改写业务仓现有原型代码；新增第 4 份受管 UI 参考文件或强制 JSON 校验器；未经授权推送远端或同步外部业务 Bot。

---

## 二、写入与禁改范围（`write_paths` / `forbidden_paths`）

- **`write_paths`**：
  - `package.json`
  - `package-lock.json`
  - `.agents/references/ui-prototype-seam.md`
  - `.agents/references/ui-design-quality.md`
  - `.agents/skills/project-design/SKILL.md`
  - `.agents/skills/project-orchestrator/SKILL.md`
  - `templates/orca/bot-soul.md`
  - `docs/guides/orca-bot-playbook.md`
  - `src/engine/router.ts`
  - `tests/ui-design-guidance.test.ts`
  - `tests/external-project-binding.test.ts`
  - `tests/report-format-and-release.test.ts`
- **`forbidden_paths`**：
  - `docs/plans/`、`docs/decisions/`、`docs/architecture/`、`README.md`、`docs/README.md`、`contracts/`、`.claude/`、`.agent-runtime/`、`.workflow/`、`examples/`、`src/engine/gates.ts`、`src/engine/state-machine.ts`、`src/engine/prompt-builder.ts`、`src/engine/qa-baseline.ts`、`src/engine/run-observability.ts`、`src/adapters/`、`src/integrations/`

---

## 三、验收条件（AC — 严格一命令一 AC）

| AC | 必测 | 检查命令 | 验收标准（Given / When / Then） |
| --- | :---: | --- | --- |
| **AC-1** | 是 | `self-check` | Given 更新后的源码、受管 UI 参考/技能/Bot 模板与版本清单，When 执行 `self-check`（`npm run build`、`--version === fw-v0.5.5`、运行依赖检查），Then 编译零报错、版本输出 `fw-v0.5.5`、运行依赖仍严格仅为 `ajv`、`ajv-formats`、`yaml`。 |
| **AC-2** | 是 | `fixed-e2e` | Given 全部 **45 份测试文件**，When 执行 `fixed-e2e`（`--test-concurrency=2`），Then 零失败、零取消、仅保留既有 1 条 `real-cli-smoke` 默认跳过；`ui-design-guidance.test.ts` 末尾新增测试证实分句守卫路由命中与架构图/测试目录/后端埋点反例零误触、`ui-prototype-seam.md` 前 `1,000 B` 携带接缝与“仅审阅壳不迁入生产代码”摘要、全部 6 份升级 Markdown 正向覆盖 L1/L2/L3 范式且零脱敏变异/零私有路径、`36` 项受管资产一致。 |

---

## 四、只读预检与独立审查记录

1. **10 秒预检**：基线 `c3f722c`（`fw-v0.5.4`）共 **45** 份测试文件（1 条默认跳过）；版本仅涉 `package.json:3`、`package-lock.json:3,9`、`report-format-and-release.test.ts:15,18,19,20`、`external-project-binding.test.ts:12,307`；`ui-prototype-seam.md` 插入点实测位于第 `699 → 771 B`（`< 1,000 B`）；6 份既有 Markdown 当前 `redactText` 与 `safePromptText` 均 `true`；本计划 `< 10 KiB`。
2. **独立只读审查（继承原 `FW-0432` 1 轮，零改动）**：吸收 `2 P0 / 3 P1 / 2 P2` 技术补漏（`P0-1` 分句排除架构图/测试文件夹/后端埋点；`P0-2` 前置全局 CLI 升至 `fw-v0.5.4` 启用 `qa-baseline`；`P1-1` 防无冒号脱敏并加零脱敏单测；`P1-2` 补 `跨角色演练动线` 与 `工作台/全景/融合原型`；`P1-3` 逐行授权版本测试并在 `ui-design-guidance.test.ts` 末尾追加独立测试覆盖 6 份 Markdown；`P2-1/P2-2` 新章节固定于 `ui-prototype-seam.md` 末尾、加 `proto:` 前缀与跨宿主表述）。

---

## 五、交付验收记录

- **基线提交**：`6698886487c12b3d179940bddbe2bb8715a53704`（锁定 `docs/plans/fw-v0.5.5.md`）
- **交付运行**：`078d3d09-fd35-47a0-8a27-f6c6e16f500e`（宿主全局 `fw-v0.5.4` + `AGENT_WORKFLOW_ORCA=1` 可见 Orca 子工作树开发会话 `orca:5d185bb6...`；开发 `codex:gpt-6.2-sol (ultra)`；独立只读 QA `claude:glm-5.4 (medium)` 耗时 `4.1m` / 输出 `21,456` tokens；零返修、零重试）
- **候选提交**：`5886ec82f87cc8082f58e77d21366167eb0254d7`（12 份文件均落在 `write_paths` 内；总 Diff `37,565` 字节 `> 14 KB`，端到端实测验证了 `fw-v0.5.4` 的 `--add-dir` 只读基线证据包在真实 `claude` CLI 下完整审阅 `37.6 KB` 无截断 Diff 并正常回收临时目录）
- **封存回执与校验**：
  - `self-check`：`exit 0`（`3.8s` / `3.5s`），`--version === fw-v0.5.5`，运行依赖严格仅为 `ajv`、`ajv-formats`、`yaml`
  - `fixed-e2e`：`exit 0`（`714.2s`），45 份测试文件 **398 通过 / 0 失败 / 0 取消 / 1 默认跳过**（`real-cli-smoke`）；`tests/ui-design-guidance.test.ts` 末尾新增 4 条独立测试全绿，36 项受管资产一致
  - 独立 QA 判定：`passed`（`request_id: afbfa493-abad-47f4-a382-e5867a56a2bc`，`SHA_MATCH / REQUEST_MATCH / SEAL_MATCH / RECEIPTS_ALL_ZERO` 全为 `true`，临时目录零残留）
- **未验证边界（诚实披露）**：
  - 新增契约测试验证了 6 份文档与路由正/负向行为；`L2/L3` 真实浏览器点验（场景目录一键直达、跨角色薄台账联动、重置演示数据与外层导航壳完整性）待下一业务原型任务现场实测；`real-cli-smoke` 仍为默认跳过。
