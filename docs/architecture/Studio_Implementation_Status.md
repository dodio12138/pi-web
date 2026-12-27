# Studio Implementation Status

架构基线：V1.0（M0 已由用户接受）。目标：dodio12138/pi-web custom。同步前源码 HEAD：540f0190f763dfa30487a9c3f15b7c3a49712619。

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
| M0 协议基线 | PASS | 任务已完成并经主管审计；见 [acceptance.md](m0/acceptance.md)、[test-report.md](m0/test-report.md) |
| M1 Resource/Registry | PASS | ST-101 至 ST-105 都已通过主管审计，用户已接受；见 [m1/acceptance.md](m1/acceptance.md)、[m1/status.md](m1/status.md) |
| M2 Resolver/Materializer/Workspace | PASS | ST-200 至 ST-205 都已通过主管审计，用户已接受；写租约和快照移到 M4；见 [m2/acceptance.md](m2/acceptance.md)、[m2/status.md](m2/status.md) |
| 小界面（M3 之前，用户 2026-12-25 决定） | PASS | 三步都已通过主管审计和 Linux CI；用户 2026-12-25 同意继续下一步，没有试用；见 [ui/status.md](ui/status.md) |
| M3 Runtime/Context | PASS | ST-301 至 ST-305 都已通过主管审计，用户已接受；工具审批移到 M4；见 [m3/acceptance.md](m3/acceptance.md)、[m3/status.md](m3/status.md)；工具审批移到 M4 |
| M4 Task/Workflow/Verification | PASS | ST-401 至 ST-407 都已通过主管审计，用户已接受；见 [m4/acceptance.md](m4/acceptance.md)、[m4/status.md](m4/status.md)；另含从 M2 移来的写租约和快照（W01、W02），从 M3 移来的工具审批、取消与崩溃（RT03，RT02、RT04 的一部分） |
| M5 Workbench | PASS | 五项都已通过主管审计和 Linux CI，用户 2026-12-27 已接受，没有试用；见 [m5/acceptance.md](m5/acceptance.md)、[m5/status.md](m5/status.md) |
| M6 集成/稳定性 | RUNNING | ST-601 至 ST-604、ST-606、ST-607 都已通过主管审计；ST-605 总验收待审计：44 项里 32 项满足、12 项有写明的限制，见 [m6/items.md](m6/items.md)、[m6/acceptance.md](m6/acceptance.md)、[m6/status.md](m6/status.md) |

M0 的逐项状态、命令与证据见 [m0/status.md](m0/status.md)。M0 和 M1 的 Linux CI 都已通过；Windows 与真实模型 **NOT RUN**。

**下一动作**：审计 ST-605，看 GitHub 上最后一次运行，然后由用户决定是否接受 M6（[m6/acceptance.md](m6/acceptance.md)）。每次恢复先核查实际 git 状态。

## 每次 checkpoint 更新模板

| Task | 状态 (TODO / RUNNING / PASS / FAIL / BLOCKED / NOT RUN) | 提交/文件 | 测试命令与 exit code | 证据/风险 | 下一步 |
|---|---|---|---|---|---|
| ST-xxx | TODO | — | NOT RUN | — | — |

记录实际版本、工作树状态、已完成范围、未验证的 capability、重要 ADR 与开放问题；避免写模型私有推理或原始敏感会话。M0 Agent 创建并维护 m0/status.md、test-report.md、acceptance.md；本文件只作为跨阶段入口更新。禁止用“文档已写/Agent 自称完成”代替运行证据。
