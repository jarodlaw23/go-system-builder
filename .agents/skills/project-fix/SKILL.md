---
name: project-fix
description: 显式调用以定位已知失败、按缺陷归属最小修复并复验新候选提交。
---

# 修复

1. 核对失败 AC、批准设计、版本、命令及证据。先复现失败，再沿调用路径定位根因。无法复现时说明已观察事实与缺失条件。规格缺失或冲突按 [四行模板](../../references/gitlab-and-remote-ci.md) 反馈并暂停转 [设计](../project-design/SKILL.md)。
2. 依据失败归属限制写入。 `product_defect` 只修允许路径内产生缺陷的业务代码；可补稳定的 `data-testid` 或错误码，禁止测试后门。 `test_defect` 仅修任务授权的 `tests/` 脚本、定位器或夹具；保留批准 AC 的断言强度。环境、权限、额度、版本漂移或证据缺失先处理阻塞，不猜测修改业务代码。
3. 依 [黑盒测试治理](../../references/blackbox-test-governance.md) 检查写边界、命名与删测红线。删除旧测试、新增 `.skip`、`.only`、`t.Skip` 或无设计锚点弱化旧断言，立即暂停交人工裁决（`exit 2`）。不通过扩大写范围、改变业务验收或改测迎合实现来消除失败。
4. 用 [跨层验证](../../references/cross-layer-verification.md) 选择原复现与直接影响的回归。产品修复、测试修复或人工变更均绑定新 SHA，再过同一静态门禁、自测与独立验收。计划中的自动修复上限为产品 2 轮、测试 2 轮、单次交付总计 3 轮；超限暂停。
5. 在同一 Issue 或计划交回缺陷归属、证据、改动范围、候选 SHA、实际 `runtime/model/host`、实跑命令、结果和未验证项。
