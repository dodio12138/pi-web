# Studio Implementation Status

架构基线：V1.0（设计完成，开发尚未启动）。目标：dodio12138/pi-web custom。同步前源码 HEAD：540f0190f763dfa30487a9c3f15b7c3a49712619。

## 文档入口

- [Studio Architecture V1.0](Studio_Architecture_V1.0.md)：完整技术规范
- [M0 开发任务书](M0_Development_Plan.md)：任务 DAG、交付物、实际验收
- [M0 开发启动和恢复提示词](M0_Agent_Prompt.md)：交给 Claude Code / Codex
- [架构决策、证据和开放问题](Architecture_Decisions.md)：ADR 及取舍
- [ContextScope 现有设计](../contextscope.zh-CN.md)
- [Pi Book Atlas](../../packages/pi-book-atlas/README.md)

## 进度与证据

| 阶段 | 当前状态 | 备注 |
|---|---|---|
| M0 协议基线 | NOT STARTED | 本轮仅文档同步及 GitHub 文件只读审查，未实际运行开发测试 |
| M1 Resource/Registry | BLOCKED | 依赖 M0 gate |
| M2 Resolver/Materializer/Workspace | BLOCKED | 依赖 M1 |
| M3 Runtime/Context | BLOCKED | 依赖 M2 与 Host 能力实测 |
| M4 Task/Workflow/Verification | BLOCKED | 依赖 M3 |
| M5 Workbench | BLOCKED | 依赖 M4 |
| M6 集成/稳定性 | BLOCKED | 依赖 M5 |

ST-001A/B：已观察相关仓库文档与 package.json；正式 M0 审计和真实 smoke **NOT RUN**。ST-002–007：NOT STARTED。所有测试在 M0 执行前均不得记为 PASS。

**下一动作**：开发 Agent 从 custom 建开发分支，读完整 AGENTS.md 与上述文档，执行 ST-001A（基线审计），写 docs/architecture/m0/repo-baseline.md。然后按 M0_Development_Plan 的 DAG 推进，勿直接进入 M1。每次恢复先核查实际 git 状态。

## 每次 checkpoint 更新模板

| Task | 状态 (TODO / RUNNING / PASS / FAIL / BLOCKED / NOT RUN) | 提交/文件 | 测试命令与 exit code | 证据/风险 | 下一步 |
|---|---|---|---|---|---|
| ST-xxx | TODO | — | NOT RUN | — | — |

记录实际版本、工作树状态、已完成范围、未验证的 capability、重要 ADR 与开放问题；避免写模型私有推理或原始敏感会话。M0 Agent 创建并维护 m0/status.md、test-report.md、acceptance.md；本文件只作为跨阶段入口更新。禁止用“文档已写/Agent 自称完成”代替运行证据。
