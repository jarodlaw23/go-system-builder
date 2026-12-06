---
plan_key: "<稳定设计任务键>"
spec_revision: "<批准设计提交的 40 位 Git SHA>"
candidate_sha: "<候选提交的 40 位 Git SHA>"
request_id: "<唯一 TestRequest ID>"
profile: "<批准的 QA Profile>"
write_paths: []
---

# 独立测试任务

- 关联项目、Issue、设计路径及章节：`<标识与相对路径>`。
- 核验启动身份、白名单和未领取状态。使用独立新会话与指向候选 SHA 的隔离环境。
- 按批准的必测 AC 核对覆盖。证据从脱敏摘要逐级加载，漏测时申请同 SHA 的白名单补测。
- 测试评判期间保持候选和断言完整。若须修复测试，另走 `test_defect` 有界流程，只准修改授权的 `tests/` 路径，新提交须重过静态门禁。

| AC 编号 | executed | status | producer | runner_host | actual_runtime / actual_model | evidence_ref |
| --- | --- | --- | --- | --- | --- | --- |
| AC-01 | <true 或 false> | <通过、失败、跳过或未执行> | <dev_self_check / ci_fixed / qa_supplement> | <实际环境> | <实际工具与模型；无推理时注明> | <可访问的脱敏证据> |

## 结论回写

- 记录实际 QA `runtime / model / host`、被测 SHA、环境 Build ID、命令与实际结果。
- `passed` 要求必测 AC 执行并全部通过，有独立、可取得且与候选版本一致的证据。
- `product_defect` 记录最小复现与业务写边界；`test_defect` 定位测试缺陷；`design_defect` 用批准的四行格式暂停并回流设计。
- `blocked` 记录环境、权限或版本阻塞；`inconclusive` 记录证据缺口或待确认事项。
- 自动回写保留机器标记，由 `note_id` 和 `request_id` 去重。
