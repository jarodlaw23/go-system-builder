# 自描述黑盒测试治理

在设计验收覆盖、开发补测、独立 QA 和测试修复时按需读取。业务行为取自批准的设计、AC 与公共契约。

## 目录与用例

- E2E：`tests/e2e/<模块>/<对象>-<能力>.spec.ts`，例如 `tests/e2e/finance/receipt-register.spec.ts`。
- API：`tests/api/<模块>/<对象>_<能力>_test.*`，例如 `tests/api/finance/receipt_register_test.go`。
- 同一能力的 API 与 E2E 使用相同模块、对象和能力词。差异用各自语言的分隔符表达。
- 文件名禁用 Issue、缺陷、PR、票号或日期。来源可写在任务和用例描述里。
- 从可调用入口观察角色、响应、错误码、状态和重读结果。选择一项能推翻实现预期的反例。
- 允许稳定 `data-testid` 和明确的业务错误码。授权放行、测试专用业务分支、隐藏 API 均不属于可测试性改动。
- 单元与 E2E 测试禁止硬编码读取临时原型、历史报告或归档文档目录中的文件；稳定测试夹具应放在专用 `testdata/` 或 `fixtures/` 等稳定目录，避免清理历史文档时破坏测试。

## 差异与修复

- 对照基线与候选的 `git diff` 检查测试命名、删测、聚焦、跳测、断言强度以及写边界。
- 纯新增测试文件或用例允许通过删测检查，仍要满足命名和写边界。
- 文件名命中 `/(issue|bug|fix|bugfix|pr|ticket)-?\d+|\d{8}/i` 属命名失败（未来门禁 `exit 1`）。
- 删除既有测试文件、新增 `.skip` / `.only` / `t.Skip`，或无合法依据删改弱原有断言，触发红线（未来门禁 `exit 2`，`PausedRedline`）。
- 规格确需调整断言时，提供锚定已批准设计变更的 `test_diff_justification`，交人工裁决。
- QA 发现缺口时独立记录。产品失败按 `product_defect` 在授权业务路径修复。
- `test_defect` 只能修改本轮授权路径内可识别的测试文件或夹具，例如根目录 `tests/` 下的既有夹具、`web/test/` 下的 `*.spec.ts` 和同包的 `*_test.go`。禁改规则优先，严禁修改生产代码。
- 禁止为迁就实际输出降低断言、把失败改为跳过或在同一次返修中混改产品和测试以制造通过。
- 修复和人工提交后的新 SHA 重新核对静态门禁与受影响 AC。旧 SHA 证据不能替代复验。

## 独立验收

- 从新会话对照批准 AC、候选 SHA、Build ID 与脱敏证据。开发自测只作为已有证据输入。
- 浏览器回归、Ego 探索和独立 CDP 诊断分别留证。注明测试环境、候选版本、模拟或真实接口、操作与观察结果。Playwright 结果不能代替另两项的实测。
- 漏测时用白名单里的脚本或用例 ID 补测同一 `candidate_sha`，归属为 `qa_supplement`。
- 每条必测 AC 记录 `acceptance_id`、`executed`、`status`、`producer`、`runner_host`、`actual_runtime`、`actual_model`、`evidence_ref`。
- 证据归属可为 `dev_self_check`、`ci_fixed`、`qa_supplement`。逐条核实证据存在且 `tested_commit` 与候选相同。
- 只有必测 AC 全执行且通过、证据可核实且有独立验证，才可判 `passed`。
- 环境、权限或版本阻塞用 `blocked`，证据不足或必测项未执行用 `inconclusive`。设计冲突按 [设计冲突回报](gitlab-and-remote-ci.md) 处理。
