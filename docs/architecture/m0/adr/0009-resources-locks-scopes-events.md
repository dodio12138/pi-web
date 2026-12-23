# M0-ADR-0009 资源、项目锁、作用域与事件

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；schemaVersion 1

## 问题

规范给出了接口，但有些字段的约束没有写明。需要定到能校验的程度，并保证身份、发布、内容、实例四者不混。

## 来源

规范第 6、7.1、9.1、13.1、14 节；`manifest.ts`、`project.ts`、`lock.ts`、`scope.ts`、`access.ts`、`events.ts`。

## 决策

1. **版本与范围**：发布版本是不含 build metadata 的规范 SemVer。范围以 node-semver 为准；`latest`、URL、空文本拒绝。
2. **挂载**：`agent-only` 不能有 `path`；`managed-asset` 必须有；`seed` 可省略，表示项目根。
3. **锁的检查**分两步：schema 只查结构，`assertLockClosure` 查闭包。
   - 悬空边、缺失的根、重复的实例/边/根、同一资源两个版本、到不了的实例、`instanceId` 与内容不符、版本不在边的范围内：`PLAN_INVALID`。
   - 同时给出 ProjectManifest 时，还查每个 binding 恰有一个根，且资源和范围相符。
   - 闭包完整但有环：`UNSUPPORTED_CAPABILITY`（`dependency.cycle`）。
4. **作用域**：`personal`、`agentProfile` 独立，不能有上级或所属项目；`studio` 必须有 `studioId`；`project`、`workspace`、`task` 必须有 `studioId` 和 `projectId`；会话、分支、运行可以暂不归属项目。
5. **授权**：默认拒绝。只有操作者、作用域、权限三者都精确相同，策略摘要是当前的，且未过期、未撤销，才允许。没有通配符，不从上级作用域继承。
6. **未知权限**：保留在记录里供显示，永远不产生授权。格式错误的授权整条作废。
7. 授权检查只是规范第 6 章公式中的一项。资源绑定、任务范围和显式拒绝由以后的 gateway 检查。
8. **事件**：核心类型取自规范第 13.1 节；扩展类型必须写成 `命名空间/名称`，只记录，不驱动状态；其他未知类型拒绝。`payloadRef` 是 blob 摘要。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 未知权限 | 拒绝整条授权 | 新版本加一个权限名，旧版本就读不了其余内容 |
| 环 | 归入 `PLAN_INVALID` | 规范要求与无效、无解分开 |
| 锁内多余实例 | 忽略 | 会装入没人需要的内容 |

## 后果

- 规范的 RuntimeEvent 必须有 `runId`、`projectId`，所以会话创建事件和未归类的会话暂时无法表示，留给 ST-006。已由 [ADR-0018](0018-session-events.md)（Proposed）改为可选。
- 没有 `feature` 的 optional 依赖目前合法，但没有开关能启用它，留给 ST-005。
- Scope、Grant 按规范没有 `schemaVersion`，由存放它们的容器负责版本。

## 验证

`test/lock.test.mjs`（两个项目锁定同一资源的不同版本；两个库使用同一 slug）、`test/access.test.mjs`、`test/protocol.test.mjs`。

## 何时重审

ST-005 定下求解器输出；M1 实现授权存储。
