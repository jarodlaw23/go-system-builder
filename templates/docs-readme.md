# 项目文档导航

本仓库文档遵循“按需自建、用后归位”原则，不预建空业务目录。

| 目录 | 归属 | 用途与约定 |
| --- | --- | --- |
| `docs/plans/` | 框架消费 | 经确认的设计方案与切片实施计划（审批时锁定 Git SHA） |
| `docs/solutions/` | 框架消费 | `project-compound` 沉淀的 ≤1 页复利经验（支持平铺或按 1 级分类子目录存放，执行引擎按风险与模块路径自动检索注入） |
| `docs/architecture/` | 项目按需 | 系统架构、模块边界、数据流与领域约定 |
| `docs/design/prototypes/` | 项目按需 | 交互原型交付产物与接缝对照说明（如单文件 HTML） |
| `docs/operations/` | 项目按需 | 环境拓扑、部署手册、排查与运维 Runbook |

## 两条仓库卫生红线

1. **过程证据不入 `docs/`**：运行日志（`.log`/`.jsonl`/`.tap`）、`playwright-report/`、`test-results/` 与大批量 QA/E2E 过程截图统一留在被 Git 忽略的 `.agent-runtime/` 或 GitLab Issue / CI Artifacts，避免污染仓库与触发 `agent-workflow doctor` 卫生告警。
2. **测试夹具不依赖临时/归档文档**：单元与 E2E 测试禁止硬编码读取临时原型或历史归档目录中的文件；稳定测试夹具应放在 `testdata/` 或 `fixtures/` 等专用目录。
