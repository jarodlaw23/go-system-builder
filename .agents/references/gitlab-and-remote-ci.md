# GitLab 看板与远程验证

用于约定 Issue、MR、独立 QA 和确定性执行的交接。V0.0 提供手工约定，调度、内网访问与远程联动在后续阶段验证。

## 任务、权限与单轨交接

- 草案保持 `stage:backlog`。人工批准锁定 `spec_revision` 后，按稳定 `plan_key` 幂等发布任务并进入 `stage:ready-dev`。
- `stage:*` 标签互斥。Issue 保留 AC 和交接头，MR 与报告引用该 Issue，大件证据用有保留期限的 Artifacts。
- 人工 `/agent test` 与 CLI `submit` 共用不可变 TestRequest，记录项目、Issue、40 位 `candidate_sha`、`spec_revision`、白名单 Profile 和 `request_id`。
- 领取前核验触发者及 Profile 白名单，忽略代码块内示例、机器回写标记与已处理的 `note_id`。
- 自动轮询仅由配置指定的唯一 `dispatcher_host` 执行。本地直跑先标记 `claimed`，轮询方跳过同一请求。
- 候选代码在隔离检出目录执行。Runner 凭据与候选代码隔离，仅向模型提供授权且脱敏的日志与图像。

## 独立会话证据与远程执行

- L1 先读状态、SHA、Build ID、验收覆盖与退出码摘要。
- L2 对失败项读取脱敏的 JUnit 摘要、错误片段和复现指令，按 4 KB 摘要预算裁剪。
- L3 按 AC 定向读取截图、Trace 或指定 Artifacts，GitLab CI 记录精确的 `pipeline_id` 与 `job_id`。
- L4 证据仍不足时核查相关上下文，并可对同一候选 SHA 发起约定白名单补测，记录 `producer=qa_supplement`。
- V0.4a SSH 与 V0.4b GitLab Runner 共用业务仓库的 `scripts/ci/remote-verify.sh`。按项目环境契约准备、核对身份、重置隔离数据和清理。
- 215 的首期固定测试包含 Playwright。AI 推理位于获准模型访问的宿主，候选报告记录实际运行环境。
- 远程调用前持久化 `client_request_id`。已有结果则复用，运行中继续等，查询不明暂停；仅明确不存在且符合预算才考虑重试。

## 设计冲突回报

将以下内容写入对应任务。V0.0 用于交接内容准备，发布需遵守任务授权。

```markdown
<!-- workflow-dispatcher:reply kind=design_defect -->
### [设计基线冲突回报] 暂停等待澄清
1. **冲突锚点**：`<设计文档路径#章节 或 Issue AC 编号>`
2. **复现命令与位置**：`<命令>`（代码位置：`<file:line>`）
3. **预期 vs 实际冲突**：`<一句话说明两处规则为何矛盾或缺失什么字段语义>`
4. **待拍板问题**：`<只列需要人或 project-design 决定的选项，不擅自代批>`
```

- 通过后记 `passed_qa_sha` 并置 `stage:ready-merge`；产品或测试缺陷回写证据并置 `stage:rework`；设计冲突、阻塞或证据不足置 `stage:blocked`。
- 合并前由人工核对 `MR.head_sha === passed_qa_sha`。新提交令旧结论变为 `stale`，新 SHA 回静态门禁。
- V0.4 闭环止于 QA 回写和人工核对合并。105、200 的发布制品晋级与环境验收归 V0.5+。
