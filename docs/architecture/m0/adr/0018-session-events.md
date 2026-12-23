# M0-ADR-0018 会话事件与去重

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；schemaVersion 1
- 修改：[M0-ADR-0009](0009-resources-locks-scopes-events.md) 决策 8 的事件字段；补充 M0-ADR-0002 决策 1

## 问题

1. 规范第 13.1 节要求每个事件都有 `runId`、`projectId`，而 Pi 自己产生的历史没有 Studio 运行，未归类的会话也没有项目。
2. SSE 帧没有 ID，重连会重复，增量会丢。

## 来源

规范第 13.1、15、29 节；[host-capabilities.md](../host-capabilities.md) 第 3 节；`packages/studio-core/src/protocol/events.ts`；`packages/studio-adapter-pi/src/events.ts`、`live.ts`。

## 决策

### 协议

1. `runId`、`projectId`、`branchId` 改为可选，并加两条规则：
   - 只有 Studio 自己运行才会有的事件（`run.*`、`tool.approved`）必须有 `runId`。
   - 只有 `session.created` 可以没有 `branchId`。
2. 没有 `projectId` 表示未归类，不表示“当前项目”。adapter 从不按路径猜测，只接受调用者给出的归属。
3. `seq` 在一次运行内递增；没有运行时，在会话内递增。
4. `schemaVersion` 仍为 1：以前有效的事件都仍有效，而且还没有保存过任何数据。

### 映射

1. 事件只来自会话文件。一个可读条目对应一个事件，去重键是“会话 + 条目 ID”。
2. `eventId`、`branchId` 是随机 ID，第一次记录时生成，存在 ledger 里。ledger 与事件必须在同一事务中保存。
3. `seq` 是条目所在的行号，会话头为 0。`payloadRef` 是该行原始字节的 SHA-256。
4. `payload` 只有类型、角色、模型、工具名、字节区间等，不含正文和路径。
5. 文件只是变长时，只产生新条目的事件；前缀变过时返回 `INTEGRITY_FAILED`，不产生事件。
6. 以前可读的条目因后来的行（如重复使用 ID）变得不可读时，列在 `noLongerReadable`，已有事件不改。

| Pi 条目 | 事件 |
|---|---|
| 会话头 | `session.created`；是否为 fork 只记真假，不记路径 |
| 用户、助手消息 | `message.completed`，含义是已写入最终形式；怎样结束看 `stopReason` |
| 工具结果 | `tool.completed` 或 `tool.failed` |
| 压缩 | `context.compacted` |
| 用量 | `usage.reported` |
| 其他已知条目、其他角色 | `pi.session/<类型>`、`pi.message/<角色>`，只记录 |
| 未知类型或异常形式 | `pi.unrecognized/<类型>` |

### 实时帧

SSE 帧与进程内事件只变成三种信号：显示增量、替换正在显示的内容、重新读文件。它们没有可用的 ID（例外见“重审记录”），类型上也不能成为事件。重连后重新读文件即可补齐。

## 候选

| 放弃的方案 | 原因 |
|---|---|
| 为未归类会话造一个占位项目或运行 | 假的归属会进入授权和统计 |
| 另设一种“宿主历史”事件 | 两套结构，消费者要处理两次 |
| 由宿主 ID 算出 `eventId` | ADR-0004 规定 ID 是随机的；同一文件导入两个 Studio 时会相撞 |
| 给 SSE 帧编号 | 编号只在一次连接内有意义 |
| 从助手消息拆出 `tool.requested` | 没有自己的持久化 ID；工具调用仍可从消息中读到 |

## 后果

- 正文不在事件里，要读正文须回到会话文件；文件被删就读不到。
- 用户之后把会话归入项目时，旧事件仍没有 `projectId`，归属由显式映射给出（Q-06，M1）。
- 使用这份协议的代码不能再假设事件有 `runId` 或 `projectId`。

## 验证

`events.test.mjs`；`pi-host.test.mjs` 中断开再重连 SSE 的测试；studio-core 的 `protocol.test.mjs`。

## 重审记录

2026-12-23，Pi Web 0.24.1 新增 `user_message_entry` 帧，带用户消息的持久化条目 ID。决策不变：助手消息、工具结果等仍没有 ID，重连后这一帧也不重发，只靠它会漏事件。adapter 把它当作“重新读文件”的信号。`pi-host.test.mjs` 断言只有这一种帧带 ID，且与文件中的条目一致。

## 何时重审

SSE 增加持久化 ID；M1 开始由 Studio 启动运行。
