# ST-001B 宿主能力清单

日期：2026-12-23。对象：提交 `56b6f5b3`，Pi Web 0.15.0，Pi SDK 1.5.0，Node 25.8.2。升级 Pi 后本表作废，需重测。

2026-12-23 合并上游后在 Pi Web 0.24.1、Pi SDK 1.11.0 上重测，结论不变，见[第 12 节](#12-pi-1110-重测)。第 2 至 9 节保留 1.5.0 的原始记录，有变化的以第 12 节为准。

结论：

1. 历史与分支可以完整只读导入，但不能用 `SessionManager.open`，它会改写部分文件。
2. 网页 SSE 没有事件 ID，也没有续传游标，不能作为 Studio 的可靠事件源。
3. 上下文替换、压缩替换在技术上都能做，但处理器出错时会退回原生行为，所以 M0 全部禁用。
4. 工具拦截只覆盖模型发起的调用，达不到规范的 `enforce`。

## 1. 分级与证据

| 级别 | 含义 |
|---|---|
| runtime-tested | 本次实际运行并看到结果 |
| contract-confirmed | 读过类型和实现，没有运行 |
| observed | 只看到代码或文档的描述 |
| unsupported | 确认没有 |
| unknown | 没有查清 |

SDK 路径简写：`sdk/` = `node_modules/@earendil-works/pi-coding-agent/dist/core/`。

运行证据有两类，都没有读真实会话，没有真实模型请求。测试和 P-H01 至 P-H07 使用临时 `HOME`；探针 3 只在内存中解析合成文本，用的是默认 `HOME`。

**现有测试**，命令为 `node --experimental-strip-types --test <文件>`，全部退出码 0：

| 组 | 文件（省略 `.test.mjs`） | 通过/总数 |
|---|---|---|
| T-history | `lib/session-reader`、`session-reader.pagination`、`session-reader-latest-entry`、`session-reader-external-write`、`session-fork`、`side-session` | 91/91 |
| T-sse | `lib/agent-event-stream`、`agent-event-wire`、`agent-event-connection` | 58/58 |
| T-compaction | `lib/rpc-manager-compaction-queue`、`rpc-manager-compaction-queue.integration` | 10/10 |
| T-tools | `lib/mcp-read-only-policy.integration`、`builtin-extensions.integration`、`rpc-manager-tool-exposure.integration`、`rpc-manager-chat-only.integration`、`rpc-manager-side.integration` | 24/24 |
| T-cancel | `lib/rpc-manager-lifecycle`、`rpc-manager-shutdown` | 56/56 |
| T-worktree | `lib/worktree` | 12/12 |
| T-trust | `lib/project-trust` | 25/25 |
| T-atlas | `packages/pi-book-atlas/test/*` | 81/81 |

**一次性探针** P-H01 至 P-H07 与探针 3：前者在临时目录里构造合成会话，用真实 SDK 连接只监听 127.0.0.1 的假模型服务（`openai-completions` 协议）。脚本没有入库。ST-006 已把其中的断言写成正式测试：历史与只读在 `packages/studio-adapter-pi/test/` 的 `import`、`read-only`、`sdk-parity`，P-H02 至 P-H07 在 `pi-host.test.mjs`（用真实 SDK）。P-H05 中约 0.2 秒的耗时没有断言。

## 2. 会话历史与分支

| 能力 | 级别 | 结果与证据 |
|---|---|---|
| 按叶子读取祖先链 | runtime-tested | 两个同级分支互不可见：`a2a` 得 `u1,a1,u2a,a2a`，`u3b` 得 `u1,a1,u2b,a2b,c1,u3b`。`sdk/session-manager.js:getBranch`、`lib/session-reader.ts:buildSessionContext`；P-H01、T-history |
| fork 截断 | runtime-tested | 新文件只含截断点以前的条目，头部有 `parentSession`，源文件不变。`createBranchedSession`、`lib/session-fork.ts:forkSessionBranch`；P-H01、T-history |
| 压缩后仍能读全历史 | runtime-tested | Pi Web 的展示历史保留被压缩的消息；模型可见内容是另一份，`buildContextEntries` 得 `c1,u2b,a2b,u3b`。P-H01 |
| 原生 `branchId` | unsupported | 分支只由叶子条目 ID 表示 |
| 旧版（v1）会话的稳定条目 ID | unsupported | 同一文件两次用 `migrateSessionEntries` 迁移，ID 不同（探针 3）。不能作为来源引用 |

**打开会话会写文件（runtime-tested，P-H01b）**

| 文件 | `openSessionManager` 之后 |
|---|---|
| v3，结尾有换行 | 不变 |
| v3，结尾没有换行 | 2204 → 2205 字节，补了换行 |
| v1 | 297 → 341 字节，被迁移重写 |
| 空文件 | 0 → 178 字节，写入新的会话头（字节数随目录路径长度变化） |

原因在 `sdk/session-manager.js` 的 `loadEntriesFromFile` 和版本迁移。会话正在写入时，末行可能没有换行，所以第二种情况不只见于损坏的文件。

**可行做法（runtime-tested）**：自己读取字节，用 SDK 导出的 `parseSessionEntries` 解析，再用 `SessionManager.inMemory(cwd, undefined, entries)` 求分支。文件不变。该解析器会静默丢掉**任何**无法解析的行，不只是末行。主管审计时实测 `a→b（损坏）→c`：`getBranch("c")` 只返回 `c`，祖先 `a` 一起消失且没有报错。adapter 必须逐行自查：末行不完整标记 `incomplete`；中间行损坏或 `parentId` 找不到时拒绝该分支。

**恢复会话也会写（runtime-tested，P-H07）**：对已有会话调用 `createAgentSession`，还没发提示词就追加了 `thinking_level_change`，740 → 866 字节。只读导入不能走这条路。

## 3. 事件与 SSE

| 能力 | 级别 | 结果与证据 |
|---|---|---|
| 实时事件流 | runtime-tested | `lib/agent-event-stream.ts:createAgentEventStream`；P-H02、T-sse |
| SSE `id:`、`seq`、续传游标 | unsupported | 两次连接的全部帧都没有。P-H02 |
| 断线后补发 | unsupported | 重连只给当前消息的快照：第二条流又收到一次 `message_start`，内容是已生成的“你好世界”，没有共同 ID |
| 增量不丢 | unsupported | 客户端跟不上时会丢弃 delta，这是有意设计。T-sse |
| 事件带持久化条目 ID | unsupported（SSE） | `lib/agent-event-wire.ts:toClientAgentEvent` 去掉了 `turn_end`、`entry_appended` 等 |
| 进程内扩展拿到条目 ID | runtime-tested | `turn_end` 给出 `messageEntryId` 和 `toolResultEntryIds`，与 JSONL 中的 ID 一致。P-H02 |
| 订阅没有副作用 | unsupported（contract-confirmed） | `app/api/agent/[id]/events/route.ts:GET` 在会话未运行时会调用 `startRpcSession`，加载扩展并可能写会话 |

因此去重键应是“会话 ID + 持久化条目 ID”，SSE 只用于界面实时显示。M0 只从 JSONL 映射事件，不连接 SSE。

## 4. 请求观察

| 能力 | 级别 | 结果与证据 |
|---|---|---|
| 看到普通对话的请求体 | runtime-tested | `before_provider_request` 收到的内容与假服务收到的 JSON 完全相同，仅测了 `openai-completions`。P-H03 |
| 看到压缩摘要的请求 | unsupported | 默认压缩发出 2 个请求，`context` 与 `before_provider_request` 都没有触发。P-H06，`sdk/agent-session.js:_runDefaultCompaction` |
| 其他协议（Anthropic、Google、Bedrock 等） | contract-confirmed | 各模块都调用 `onPayload`，没有运行 |
| 保证我们是最后一个处理器 | unsupported | 后注册的扩展还能修改，`sdk/extensions/runner.js:emitBeforeProviderRequest` |

所以即使启用，也只能对“普通对话、没有后续改写者”的请求声称精确。

## 5. 上下文注入与替换

| 能力 | 级别 | 结果与证据 |
|---|---|---|
| 替换可见消息 | runtime-tested | `context` 返回新列表后，服务只收到“第二问”；JSONL 仍保留原消息。P-H03 |
| 处理器出错时停止发送 | unsupported | 出错后照常发送**完整的原始历史**，只记录一条错误。`context` 与 `before_provider_request` 都是这样。P-H03 |

第二行是关键：如果用替换来排除敏感内容，处理器一出错，被排除的内容就会发出去。处理器可以自己捕获异常来减轻这一点，但仍有两条绕过路径：后注册的扩展可以再改写，压缩摘要请求不经过这些钩子。所以 `contextApply` 和“严格排除”必须禁用。

## 6. 工具拦截

| 情形 | 级别 | 结果（P-H04、T-tools） |
|---|---|---|
| `tool_call` 返回 block | runtime-tested | 命令没有执行，模型收到拒绝原因 |
| 处理器抛错 | runtime-tested | 命令没有执行，与上下文钩子相反 |
| 处理器修改参数 | runtime-tested | 执行了修改后的命令；代码中没有重新校验 |
| Code mode 脚本内的调用 | runtime-tested | 同样经过策略。现有例子 `lib/mcp-read-only-policy.ts:createReadOnlyMcpPolicyExtension` |
| 用户的 `!` 命令 | runtime-tested | 直接执行，不触发 `tool_call`；另有 `user_bash` 钩子 |
| 内置终端、Pi Web 自己的文件与 Git API | contract-confirmed | 不经过扩展 |
| Chat only 会话、未开启扩展的子智能体 | contract-confirmed | 不加载扩展，拦截器不在场。`lib/chat-only.ts`、`lib/subagents.ts` |
| 扩展自己启动的进程 | observed | 不受限制 |

## 7. 取消

| 情形 | 级别 | 结果（P-H05、T-cancel） |
|---|---|---|
| 取消正在运行的 bash | runtime-tested | 约 0.2 秒返回，shell 已退出 |
| 脱离进程组的子进程 | runtime-tested | **仍在运行**，探针随后自行结束了它 |
| 工具不理会取消信号 | runtime-tested | `abort()` 等待 2 秒仍未返回 |
| 取消后的状态标记 | runtime-tested | 最后一条助手消息的 `stopReason` 是 `error`，不是 `aborted`，不能用它判断是否由用户取消。只测了一种协议 |

所以只能声称 `request`。`confirmed` 需要 Studio 自己核实进程，M0 不做。

## 8. 压缩

| 能力 | 级别 | 结果（P-H06、T-compaction） |
|---|---|---|
| 观察开始与完成 | runtime-tested | `session_before_compact`、`session_compact` |
| 提供自己的摘要 | runtime-tested | 摘要被采用，0 个模型请求，`fromExtension=true`，写入原生 JSONL |
| 取消压缩 | runtime-tested | 返回“Compaction cancelled” |
| 处理器抛错 | runtime-tested | 退回原生压缩，并照常发出模型请求 |
| 自动压缩（阈值、溢出） | contract-confirmed | `sdk/agent-session.js:_runAutoCompaction`，探针只测了手动压缩 |

## 9. Worktree、项目信任、Atlas、ContextScope

| 能力 | 级别 | 说明 |
|---|---|---|
| 列出、新建、删除 worktree | runtime-tested（T-worktree） | `lib/worktree.ts:listWorktrees`、`addWorktree`、`removeWorktree` |
| 指定基准提交、租约、fence | unsupported | `addWorktree(cwd, branch)` 没有这些参数 |
| worktree 作为安全边界 | unsupported | 只是另一个目录 |
| 稳定的项目 ID | unsupported | `projectKey` 由路径算出，移动目录就会变。`lib/project-identity.ts:projectIdentityKey` |
| 项目信任 | runtime-tested（T-trust） | 只决定是否加载项目资源，不是操作授权。`lib/project-trust.ts:getProjectTrustStatus` |
| Atlas 补丁、版本检查、幂等、重启恢复、导出 | runtime-tested（T-atlas） | `packages/pi-book-atlas/src/core/store.ts:AtlasStore.applyPatch` |
| 只读打开 Atlas | unsupported | `AtlasStore.open` 会取得锁并执行恢复；其他进程持有锁时会拒绝 |
| Atlas 来源精确到字节 | unsupported | `core/schema.ts` 的 `locator` 只到消息、章节、页 |
| ContextScope | observed | 只有设计文档 `docs/contextscope.zh-CN.md`，没有实现 |

## 10. 对应规范第 13 章 `HostCapabilities`

“M0 值”是 Studio adapter 在 M0 返回的值（`packages/studio-adapter-pi/src/capabilities.ts`，见 [ADR-0019](adr/0019-host-capabilities-and-observation.md)）：它只读文件，不启动会话，也不向运行中的 Pi Web 注册扩展。

| 字段 | 宿主上限（1.5.0 与 1.11.0 相同） | M0 值 | 理由 |
|---|---|---|---|
| `history` | `tree` | `tree` | 第 2 节 |
| `requestObservation` | 普通对话 `exact-client-request`，整体不成立 | `none` | 看不到压缩请求；M0 不注册钩子 |
| `compaction` | `replace` | `observe` | 从 JSONL 的压缩条目读取；替换会写原生会话，出错会退回 |
| `contextInjection` | `replace-visible` | `none` | 出错时发送原始内容 |
| `toolInterception` | `observe`，可阻止模型调用 | `none` | 有多条绕过路径；M0 不注册钩子 |
| `sessionResume` | `true` | `false` | 恢复会写原生 JSONL |
| `branch` | `true` | `true` | 仅指读取分支，不新建 |
| `cancellation` | `request` | `none` | M0 不启动运行 |

必须保持禁用：`contextApply`、`strictExecution`、压缩替换、严格排除、把工具拦截称为强制执行。

重新开放的条件：

- `contextApply`：替换出错时能阻止发送，能确认没有后续改写者，且压缩摘要请求也受控。当前钩子不能保证后两项。
- `strictExecution`：全部危险路径经过 gateway，或在外部沙箱中运行。

## 11. 仍然未知

- 除 `openai-completions` 外，各协议的请求观察与取消表现。
- 自动压缩、分支摘要（`navigate_tree`）、重试时的请求是否经过钩子。
- 多个扩展同时改写时的真实结果。
- Linux 与 Windows 上的取消表现。
- 真实模型和真实会话：NOT RUN，任务禁止。

## 12. Pi 1.11.0 重测

对象：合并上游 `c1c21b8d` 之后的代码，Pi Web 0.24.1，Pi SDK 1.11.0，会话格式仍为 v3。证据是 `packages/studio-adapter-pi/test/` 的全部测试（`pi-host.test.mjs` 使用真实 SDK 和本机假模型服务），以及一次未入库的探针。第 1 节各组现有测试随全量测试重跑。

不变：第 2 节中打开会话会写文件的四种情形与恢复会话会写；第 4 至 8 节的钩子、拦截、取消和压缩结论；第 10 节的能力值。

变化：

| 项目 | 1.5.0 | 1.11.0 | 影响 |
|---|---|---|---|
| SSE 中的条目 ID | 没有 | Pi Web 新增 `user_message_entry` 帧，给出用户消息的条目 ID；只有这一种帧有，重连后不重发 | 仍不能作为事件源；adapter 收到它时重新读文件 |
| 取消后助手消息的 `stopReason` | `error` | `aborted`（执行工具时、回复到一半时各测一次，只测了一种协议，由探针得出，没有写成断言） | 仍不据此认定进程已停止 |
| 会话目录 | `SessionManager.create` 时创建 | 第一次写文件时才创建 | 只影响测试的准备步骤 |

没有重测：第 9 节中没有测试的条目，以及第 11 节列出的未知项。

## 13. ST-403 新增（2026-12-26，Pi 1.11.0）

证据是 `packages/studio-adapter-pi/test/run.test.mjs`（真实 SDK，本机假模型，只测 `openai-completions`），以及读过的实现（标 contract-confirmed）。

| 项目 | 级别 | 结果 |
|---|---|---|
| 会话的全部模型请求经过 `session.agent.streamFunction` | runtime-tested | 普通请求、自动重试和自动压缩的总结都经过它，请求数与服务器收到的相同。扩展的钩子看不到总结（第 4 节），这里能看到。总结用另一个 `sessionId` |
| 不经过它的请求 | contract-confirmed | 缓存续期（`cacheWarming`，默认 `idle`）直接调用 `ModelRuntime`；HTTP 客户端自己的重试（`retry.provider.maxRetries`）在它下面。两者都能用设置关掉 |
| 用量没有报告 | runtime-tested | Pi 从全 0 开始，所以“没有报告”与 0 分不开；当作不知道。中断的回答可能只有一部分用量 |
| `createAgentSession` 接受自己的 `ResourceLoader` | runtime-tested | 给一个空的，项目和人的扩展、设置、MCP、`SYSTEM.md`、`AGENTS.md`、Skill 都不加载，信任与否都一样。`DefaultResourceLoader` 没有不读 `SYSTEM.md` 的选项 |
| 不存在的工具 | runtime-tested | 不触发 `tool_call`；活动工具的 `directCallError` 可以给出原因 |
| 工具的 `operations` | runtime-tested | `read`、`ls`、`find`、`edit`、`write` 可以换掉对磁盘的访问。`grep` 只能换掉“是不是文件夹”，内容总由 ripgrep 读；没有安装时 Pi 会下载 ripgrep 和 fd |
| 会话文件 | runtime-tested | 有第一条用户消息时才写；此前的条目那时一起写入 |
| 项目的 `sessionDir` | contract-confirmed | Pi 的命令行在信任以前就读它；`SessionManager.create` 不读 |

第 10 节的能力值不变：它们说的是读取人的会话，不是 Studio 自己的运行。

## 14. ST-404 新增（2026-12-26，Pi 1.11.0）

| 项目 | 级别 | 结果 |
|---|---|---|
| Pi 从哪些环境变量读凭据 | contract-confirmed | `pi-ai/dist/env-api-keys.js`：各提供方的 `*_API_KEY`，另有 `ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_OAUTH_TOKEN`、`COPILOT_GITHUB_TOKEN`、`HF_TOKEN`；AWS、Google 的 SDK 再读自己的一批。`models.json` 的 `apiKey` 可以指定任何名字，所以没有完整的名单 |
| Pi 自己的 `bash` 给命令的环境 | contract-confirmed | `getShellEnv()` 的全部，加上 `PI_SESSION_FILE` 等；长输出写进系统的临时文件夹 |
| `executionMode: "sequential"` | runtime-tested | 一次回答里有一个这样的工具，全部调用就依次进行 |
| 工具等几个小时 | contract-confirmed | Pi 对工具没有时限，等待时没有模型请求；真实的几小时 NOT RUN |

## 15. Pi 1.12.0（2026-12-27）

合并上游 `7e668475` 时升级。逐个文件比较了 1.11.0 和 1.12.0：`pi-agent-core`、`pi-codemode`、`pi-mcp`、`pi-schema` 相同；`pi-coding-agent` 的 `core/` 里只有 `bash` 工具从什么时候开始计时变了；其余是登录、模型的数据和说明。会话格式仍为 v3。

`packages/studio-adapter-pi/test/` 的 99 项在 Node 25.8.2 上全部通过，包括真实 SDK 的会话、关卡、审批和工作流。结论与第 12 至 14 节相同，`PROVEN` 换成 1.12.0；别的版本仍然什么都不许做。
