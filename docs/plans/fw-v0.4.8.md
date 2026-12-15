# fw-v0.4.8 候选 · 按改动选择构建与 215 验收

2026-12-13 · 继承 fw-v0.4.7 引用修订。用户已确认补齐构建检查、Ego、CDP 和 215 的隔离 MySQL 及渲染环境。

**confirmed**　日常开发沿用任务分支与开发自测。项目维护者按信任目标登记目录与检查命令，框架依据真实变更选取并去重，先执行构建，再执行原先的 QA 必检。复杂交互按需使用 Ego，独立诊断可按需指定 CDP，各自记录候选与实测证据。原有 Playwright 保持。215 作业不得连接共享库、使用业务账号或改变部署。

**assumed**　默认激活对象只包括 示例业务仓 的 team-qa-ci。web/ 对应 web-build，server/ 对应 go-build。调度机使用 Ego 浏览器，215 受保护验证分支提供独立 CDP 和发票包集成检查。已有项目、原配置、权限、GitLab、返回协议及历史证据保留，显式验收条件始终有效。无数据库迁移，无历史数据读写。

**现场复核**　实测与边界见下文。缺工具、命令失败或证据不足必须明示，不降级为通过。

**out_of_scope**　不修改 示例业务仓 产品、业务 CI、发布链路、真实服务、真实数据或历史任务，不发布框架版本。新增验证分支版本部署后按实测切换项目锁定提交。保留旧版验证入口和依赖。回退时先收尾在途任务，恢复项目配置、验证提交与原构建，必要时用 project-local 处理新任务。

## 边界与验证

框架与验证入口在两个隔离仓分别交付。构建选择、更改路径和回执由框架负责人贯通。验证仓按数据库和浏览器工具分工，统一作业入口由数据库负责人整合。由调度人核实真实环境、版本和命令回执，由独立 QA 审查。

AC1　配置可选 build_checks 使 QA 按锁定基线与候选实际差异优先执行命中的检查，支持 web/、server/、单独文件，覆盖删除和重命名。未配置保持原行为，未匹配不追加，原有必验和默认检查保留，且命令去重。

AC2　配置无效须拒绝，命中构建失败或缺少回执不可通过。补测、恢复与返修不能丢失原有必验，旧项目兼容，注册命令不可执行任意输入。

AC3　项目说明、总控与 Bot 明确按需浏览器验收及证据边界，保留 GitLab 链接约定。Playwright、独立 CDP 与 Ego 各自留证。补回归，构建和默认套件通过。

## 维护和使用

**框架**　代码快照 `729d6ba` 以 `0c9ff8d` 为起点。配置契约、交付引擎与 CLI 一起变更。沿用已有 QA 和人工合前确认，在所选目标的原有必检前追加构建。项目可在 [build_checks](../guides/advanced-reference.md#build-checks) 逐个登记命令和字面路径。未配置的目标继续按原流程运行。模型和强度仍在 `profiles` 中选择。

**示例业务仓**　`.workflow/project.yaml` 中的 `execution_targets.team-qa-ci.build_checks` 把 `web/` 与 `server/` 分别映射到 `web-build`、`go-build`。框架按真实提交差异选择，返修仍从原基线计算。仅改其他目录时保留默认回归和显式验收。验收方可按需声明 `web-cdp-smoke` 或 `go-invoice-test`。单独指定 `--check` 只运行这一项。纯验证任务的基线和候选相同则没有差异，仍需构建时把命令列为必验。

**单次覆盖**　在 示例业务仓 上用 `doctor` 核对了两种覆盖。只写 `qa: { effort: high }` 时，QA 检查仍在 `team-qa-ci`。写 `qa: { where: project-local }` 时，检查切到 `project-local` 和 `isolated-local`，保留原有 QA 模型与强度。两次均使用临时文件，项目默认配置不变。

**证据边界**　215 的 `ci-verify` 跑 Node 入口和模拟 API 的 Playwright 固定用例。独立 CDP 用管道检查同一候选的两种视口、控件与可访问名称、截图和请求状态。`checks=8` 表示预设的八组断言全部执行成功。Ego 是 Mac 上的探索入口，只允许在受信候选上启动临时预览。三者各报实测范围，真实业务联调与部署验收仍需单独记录。

## 验证记录

- 框架独立 QA 通过。隔离交付与接入本机后各执行一次 `npm run build` 和 `npm test`，每次 175 项通过、0 项失败、1 项跳过。跳过的是已有的双客户端 File-Out 合成项目测试。新增用例覆盖路径校验、跨目录移动、删除、去重、必检顺序、返修、恢复和回执缺失。
- 215 首次正式作业 617 至 621 在测试开始前失败。常驻 Runner 仍挂载着系统更新前已删除的动态库缓存。专用服务空闲重启后，原样重跑同一组检查，作业 622 至 626 全部通过。移除外层单文件挂载，保留隔离、白名单和非特权执行。维护记录见[验证分支的实施计划](https://gitlab.example.invalid/team/sample-business/-/blob/96ce416702abf374876e60740824d1c5468e046a/docs/plans/team-qa-ci.md)。
- 调度机使用 Ego 2.2.1 的独立会话打开 `0c027942` 登录页。模拟验证码，保持密码为空，点击登录后页面提示“请输入正确的密码”和“请正确填写登录信息”。停止预览后确认 `captcha=1`、`blocked=0`。本机截图在 `output/sample-app-ego-0c027942.png`。未输入业务凭据。
- 使用正式验证脚本，在 215 单独的临时目录复验拒绝路径。基于项目清单构造两个独立的错误样本，分别更改 Python 锁文件和 Web 清单。`go-invoice-test` 与 `web-cdp-smoke` 均返回 66，回执匹配各自的测试样本。此项在双层隔离环境直接执行，未提交故障样本或触发 GitLab 流水线。

### 最终接入与证据

内网项目 ID 55，保护分支 [workflow/qa-ci](https://gitlab.example.invalid/team/sample-business/-/tree/workflow/qa-ci) 的完整版本 `96ce416702abf374876e60740824d1c5468e046a`。与独立 QA 通过的 `b6862b6d` 相比只增加维护记录并更正项目编号。业务候选是远端 `feature/test7` 的 `0c027942903571350771c0ecf1845156d88a18ea`。这次按同一业务 SHA 逐一指定命令，分别核对项目、受保护分支、请求、候选、作业、215 Runner ID 3、构建标识、回执和摘要。按改动自动选取构建另由框架回归覆盖。未新建业务 MR 或发布镜像。

| 命令 | 流水线 | GitLab 证据 | 结果 |
| --- | --- | --- | --- |
| `go-build` | 301 | [作业 627](https://gitlab.example.invalid/team/sample-business/-/jobs/627) | 通过，退出码 0 |
| `web-build` | 302 | [作业 628](https://gitlab.example.invalid/team/sample-business/-/jobs/628) | 通过，退出码 0 |
| `ci-verify` | 303 | [作业 629](https://gitlab.example.invalid/team/sample-business/-/jobs/629) | `QA_COUNTS node=10 browser=6 skipped=0` |
| `web-cdp-smoke` | 304 | [作业 630](https://gitlab.example.invalid/team/sample-business/-/jobs/630) | `CDP_OK checks=8` |
| `go-invoice-test` | 305 | [作业 631](https://gitlab.example.invalid/team/sample-business/-/jobs/631) | `GO_OK tests=160 subtests=63 skipped=0 integration=invoice-v1` |

**独立复核**　最初只有离线回归，QA 要求补足现场证据。随后对 `b6862b6d` 和最终验证版本 `96ce4167` 分别执行独立 QA，均通过。核对 `git diff --name-status b6862b6 96ce416`，仅有维护者更新的 `docs/plans/team-qa-ci.md`，已纳入最终复验基线，开发与只测任务均未改写该计划。调度机用 `fixed-e2e` 运行验证脚本的离线回归并复核真实回执。215 上的默认浏览器回归使用表中的 `ci-verify`。五个请求 ID 均为 `qa048-r3-` 加命令 ID，已逐一对照 GitLab 流水线变量和原始作业产物。Ego 任务 17 使用的脚本目录与这两个验证版本逐文件一致，业务 SHA 同上，截图 SHA-256 为 `a62c3dbb82208ad7179ff7297dd985f0f8e95d94a48b77818efbd4ac70155fc8`。

**本机接入**　示例业务仓 项目本地提交 `c10757ac5`，内网业务分支保持原样。项目配置锁定最终验证 SHA。Orca 的 `sample-app` Bot 已同步，自定义项目部分保留，重复同步无变化。`agent-workflow doctor --project . --check-remote` 确认 GitLab API 可用。Mac 预览入口见项目 README。框架快照在 `output/go-system-builder-fw-v0.4.8-review.bundle` 的 `review/fw-v0.4.8`，需要基线 `bd5377c`，未发布标签。

**维护**　环境标识 `team-qa-ci-v1`。215 运行账号的 `~/.local/share/team-qa-ci/deps/integration` 提供 `invoice-v1` 依赖，约 714 MB。临时 MySQL 8 只用作业内套接字，Python 3.12、LibreOffice 7.3.7.2、Poppler 和字体支持文档渲染。清单变化先审查并更新依赖，所有命令都要通过 Web 清单校验。根分区当时剩约 4.5 GB。用户服务已启用，`Linger=no`，未验证用户全部退出或整机重启后的持续在线。遇到排队先检查 Runner 状态。无需在项目中配置个人 SSH 密钥。

**回退**　先确认在途任务已收尾。专用服务的原启动脚本备份为 `bin/runner-isolated.before-048`，仅空闲时恢复并重启该服务。验证入口需回退时从已审核的旧版本创建恢复提交，再将项目的 `verify_identity` 切到核实后的新 SHA，单独恢复旧项目规则与框架构建。切换到本机执行的任务不具备等效的 215 发票集成与 CDP 验收。
