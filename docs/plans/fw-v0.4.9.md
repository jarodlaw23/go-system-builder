# fw-v0.4.9 候选 · 集成验证选择和团队接入

2026-12-13。继承框架快照 `966b2db`，对应 fw-v0.4.8。P0 恢复框架版本记录、同步 示例业务仓 配置和 Bot 指引、释放 215 缓存空间并配置 Runner 常驻。P1 在 示例业务仓 增加定期开票真库并发与浏览器专项。通用框架仅补验证选择说明，沿用现有执行器、配置和审批阶段。

**confirmed**　框架按变更选择构建并保留默认与显式必检。项目维护命令、数据和隔离方式。用户希望以实际行为选取最少够用的额外验证。示例业务仓 的按需专项用例另在项目和受保护验证仓落地，旧版不支持的新命令不得默认为通过。

**assumed**　保留现有 project.yaml、权限、历史交接和模型选择语义，区分模型运行主机与检查目标。不发布到外网。

**现场复核**　215 资源、项目版本、实测边界与恢复方法见下文。

**out_of_scope**　不变更通用引擎和 CLI、公开接口或数据。出现不兼容时保留原运行环境和项目配置，按上版快照恢复文档。无数据库迁移。

AC1　在现有团队接入指南简明说明如何从风险和行为选择模拟、数据库、真实前后端和部署验证。给出定期开票或同等简短示例，明确授权夹具、跳过、缺证和失败。

AC2　维护人有一个现行入口能够定位目标和必验，不增加独立 test.yaml、通用强制容器、额外阶段、规则或预设。使用已有链接和 CLI，保留旧项目兼容。

AC3　原构建和测试套件回归通过，文档链接可复核，不修改实现、模板及测试。

## 版本与使用入口

| 对象 | 版本与实际变更 |
| --- | --- |
| 通用框架 | 52 份已有文件逐个比对 `966b2db`，恢复原有提交历史并标记 `fw-v0.4.8-rc.1`。指南提交 `268f2e8`，本次为 `fw-v0.4.9-rc.1`。两个标签和评审包保留在本地，未对外发布。 |
| 示例业务仓 集成分支 | 内网 `feature/test7` 从 `0c0279429` 快进至 `c10757ac5`，再更新到 [1ef164653](https://gitlab.example.invalid/team/sample-business/-/commit/1ef1646534839f3343497d862a76dcf06d78da7a)。这两次同步只包含项目配置、技能、交接模板与文档。 |
| 示例业务仓 测试候选 | [MR 137](https://gitlab.example.invalid/team/sample-business/-/merge_requests/137) 从 `qa/recurring-live-215-20261213` 向 `feature/test7` 提交 [79c47c6f8](https://gitlab.example.invalid/team/sample-business/-/commit/79c47c6f8b87c99dbf0a783e20f93b63831a2c03)。以 `c10757ac5` 为起点，新增测试及计划，保留业务实现与默认用例。记录时待人工合入。 |
| 215 验证入口 | 保护分支 [workflow/qa-ci](https://gitlab.example.invalid/team/sample-business/-/commit/2343ca5cdcfe7be089a2ed031a7968be34c7790a) 从 `96ce4167` 快进至 `2343ca5c`。项目 `verify_identity` 锁定新提交，Runner ID 3 和现有回执协议不变。 |

调度机使用集成分支的最新 [项目配置](https://gitlab.example.invalid/team/sample-business/-/blob/1ef1646534839f3343497d862a76dcf06d78da7a/.workflow/project.yaml)。向 示例业务仓 Bot 说明要验证同一期的并发领取、规则保存和暂停后的真实回读，指定 `web-e2e-recurring-live` 为必验。业务候选须含专项用例。用其他工作区重验历史提交时，应沿用最新目标和环境锁定值，不能用过期配置指向已更新的验证分支。

日常回归继续使用 `ci-verify`。涉及发票持久化、并发、汇率或渲染时选 `go-invoice-test`。仅在需要从实际页面确认定期开票链路时，补选上面的专项命令。详见[按业务风险选择集成验证](../guides/advanced-reference.md#integration-checks)。

## 核查与复验

- 框架的首轮检查输出截断，未计为成功。在同一指南提交上新建独立只测工作区，显式执行构建后运行全量测试并保存日志。共 175 项通过、0 项失败、1 项既有双客户端合成测试跳过。独立 QA 通过。
- 首次真实页面预演完成创建与回读，暂停控件定位超时。校正测试中的控件标识后，完整预演通过。仅将复测通过的版本作为业务候选。在 215 临时目录另做五轮真实 MySQL 并发测试，五轮均通过。模拟缺少专项用例时入口返回 65，未上传故障候选。
- 浏览器使用实际 Vue 页面、HTTP、Go 路由、授权中间件和临时 MySQL。登录身份、菜单、公司资料及权限策略使用夹具。并发用例使用独立连接，渲染使用测试替身。真实文档渲染由发票包另验。未使用生产账号或共享数据库，未部署到 105，不能据此判断生产登录、生产授权或部署结果。
- 逐一核对内网项目 ID 55、候选、验证提交、请求、作业、Runner、构建标识、退出码及脱敏产物。专项命令还核对 Go 测试名、Playwright 的项目与用例、计数、重试次数和 PNG 截图。作业仅回传摘要，截图和原始测试数据随临时环境清理。
- 对 `2343ca5c` 的干净副本执行 `bash verify/check.sh`，离线正反例均通过。另取 `1ef164653` 的实际浏览器用例目录，在本地执行同版验证入口，确认缺少专项时返回 65。这是入口预检，未在 GitLab 上人为触发失败流水线。示例业务仓 远端连通检查通过，项目同步预检的 34 个文件均无差异。

以下作业均在内网 GitLab 的 215 专用 Runner 上执行。以同一对提交逐项指定命令验收。框架自动选取构建的逻辑另由全量回归测试覆盖。

| 证据 | 命令 | 实测结果 |
| --- | --- | --- |
| [作业 632](https://gitlab.example.invalid/team/sample-business/-/jobs/632) | `web-e2e-recurring-live` | 两项 Go 用例、一个浏览器用例和一张暂停结果截图校验通过，零跳过 |
| [作业 633](https://gitlab.example.invalid/team/sample-business/-/jobs/633) | `go-invoice-test` | 161 个顶层测试、63 个子测试，零跳过 |
| [作业 634](https://gitlab.example.invalid/team/sample-business/-/jobs/634) | `ci-verify` | 10 个 Node 用例、6 个 Playwright 模拟接口用例，零跳过 |
| [作业 635](https://gitlab.example.invalid/team/sample-business/-/jobs/635) | `go-build` | 后端编译通过 |
| [作业 636](https://gitlab.example.invalid/team/sample-business/-/jobs/636) | `web-build` | 前端构建通过 |
| [作业 637](https://gitlab.example.invalid/team/sample-business/-/jobs/637) | `web-cdp-smoke` | 队列空闲时重启专用用户服务，重新接单并通过登录页的八组原生 CDP 检查 |

业务候选 `79c47c6f8` 与验证脚本 `2343ca5c` 分别通过独立 QA，两个工作区均进入 `AwaitingMerge`。专项作业 632 用时约 114 秒。审查同时核对业务测试中的 HTTP 路由、断言与数据库回读，单凭计数与截图不能证明业务覆盖。

MR 自带的[作业 638](https://gitlab.example.invalid/team/sample-business/-/jobs/638) 通过了 CRM 目录检查。上表六项由 215 针对候选提交单独执行。合入前如候选变化，应按新提交重新核验。合入后可在包含本次用例的分支直接指定专项，部署验证单独记录。

## 215 服务维护

运行账号的 Go 编译缓存可重新生成。确认没有编译进程后通过 `go clean -cache` 清理，根分区空闲由约 4.5 GB 提高至 9.9 GB，使用率仍为 98%。保留历史验收资料、回滚镜像、其他项目数据与共享 Docker 缓存。专用作业继续使用内存文件系统，当前保持串行。数据盘可用约 1.5 TB，当前账号未获得在其根目录新建专属目录的权限。后续宜由存储维护者划出专有目录，再按保留策略迁移已核对的旧证据。

已启用该账号的 `Linger`，使用户级服务可以在退出后继续运行。该设置影响同一账号下的所有用户服务。专用服务保持 `enabled` 与 `Restart=on-failure`。可用 `loginctl show-user "$(id -u)" -p Linger` 和 `systemctl --user is-active team-qa-ci` 复核。没有强制登出其他会话或重启整机。

回退前先收尾在途任务。若需恢复账号原设置，确认其他服务也可随登出停止后使用 `loginctl disable-linger "$(id -u)"`。若需恢复验证脚本，从上一受信版本创建向前恢复提交，再同步项目锁与 Bot 指引，保留历史记录。旧入口不支持本次专项命令，不能把未执行的专项标记为通过。
