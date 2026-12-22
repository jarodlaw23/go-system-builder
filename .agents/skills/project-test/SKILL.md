---
name: project-test
description: 显式调用以对固定提交做独立验收、按同一 SHA 补测并记录 AC 级证据。
---

# 独立测试

1. 从独立新会话开始。核对任务、批准的 `spec_revision`、`candidate_sha`、环境 Build ID、白名单和 AC，记录实际 `runtime/model/host`。采用受控数据，按任务授权执行已有检查；版本漂移、权限或环境不可用时暂停。
2. 根据 AC 和风险选择可推翻预期的反例，如真实接口返回结构、拒绝路径、滚动后的预览与刷新重读。按 [黑盒测试治理](../../references/blackbox-test-governance.md) 组织自描述用例。测试围绕模块与能力命名，浏览器和 API 用例同名语义成对，禁工单号、修复号或日期命名。跨层行为按需读 [跨层验证](../../references/cross-layer-verification.md)。
   - 重要界面按 [视觉复验](../../references/ui-design-quality.md) 在授权范围内实际查看候选的桌面与窄屏渲染，核对主任务、键盘焦点、长内容和适用状态。用 [原型接缝](../../references/ui-prototype-seam.md) 核对模拟与真实覆盖，用 [组件复用](../../references/ui-component-reuse.md) 核对批准的约定。只有链接、缺工具或未执行时记录缺证，必要时请求同 SHA 的白名单补测。
3. 按 [证据加载规则](../../references/gitlab-and-remote-ci.md) 渐进读取 L1–L4：版本与概要、AC 与失败片段、关联截图或精确制品、受控的同 SHA 补测或探索。先脱敏；进入模型的失败摘要最多 4KB。发现必测 AC 缺口时，指定白名单脚本或用例 ID 请求同一 `candidate_sha` 补测，归属 `qa_supplement`。
4. 防合谋。用批准的 AC 推导期望值，优先核对用户可见行为或 API 契约。不要把实现输出、自测结论或开发给定的定位器直接当作通过依据；不得通过降低旧断言、跳过测试或修改候选业务代码来取得通过。
5. 逐条报告 `acceptance_id`、`executed`、`status`、`producer`（`dev_self_check`、`ci_fixed`、`qa_supplement`）、`runner_host`、`actual_runtime`、`actual_model`、`evidence_ref`。记录实际命令、结果、退出状态与 `tested_commit`。核对全部固定检查。即使 AC 未引用，必跑失败或缺回执也不能通过。必测 AC 未执行、被跳过、证据缺失、SHA 不匹配或缺独立证据均不能通过。
6. 按实际发现组织 `summary`，先写缺口、影响和复测入口。核对证据、变更边界及断言质量，覆盖不足须标明。 `passed` 记录 `passed_qa_sha`； `product_defect` 按写边界转产品修复； `test_defect` 只允许测试路径修复； `design_defect` 用四行模板回设计； `blocked`（环境、权限、额度或版本阻塞）与 `inconclusive`（无法形成充分证据）分别记录，均暂停。新 SHA 重过静态门禁与验收。环境实测按批次记录部署版本及结果，逐单回链。合并记录不能证明环境验证通过。
