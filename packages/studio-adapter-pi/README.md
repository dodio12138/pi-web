# studio-adapter-pi

Studio 与 Pi 之间唯一的接点：只读导入 Pi 会话，把条目映射成来源引用和 Studio 事件，报告宿主能力，并让 Pi 在一次尝试的工作树里工作。

还没有接入 Pi Web。`studio-core` 的 `context/` 通过 `piSessions` 使用它，见 [M3-ADR-0038](../../docs/architecture/m3/adr/0038-sessions-in-studio.md)。设计理由见 [ADR-0016](../../docs/architecture/m0/adr/0016-read-only-session-import.md) 至 [0019](../../docs/architecture/m0/adr/0019-host-capabilities-and-observation.md)。

## 用法

```ts
import { createLedger, importSession, quoteText, readReference, readSessionBytes, recordEvents } from "studio-adapter-pi";

const snapshot = importSession(await readSessionBytes(directory, fileName)); // 不写、不迁移、不启动会话
const cut = snapshot.cut(leafId);                  // 从根到叶子的完整祖先链；不完整就抛错
const { events, ledger } = recordEvents(snapshot, savedLedger ?? createLedger(snapshot), { recordedAt });
const reference = quoteText(cut, ledger.sessionId, { entryId, blockIndex, start, end });
readReference(laterCut, reference);                // 文件前缀变过就抛错
```

`events` 与 `ledger` 要在同一个事务里保存。文件有损坏时先看 `snapshot.issues`；`snapshot.lastEntryId` 是 Pi 会接着写的位置。

`studio-adapter-pi/host` 另外导出需要加载 SDK 的部分：`probePiHost`、`shadowContext`、`requestObserver`。加载约需一秒，只在用到时引入。

`studio-adapter-pi/runs` 导出 `piRuns`，Studio 运行一次尝试时用的宿主（[ADR-0052](../../docs/architecture/m4/adr/0052-runs.md)）。它也加载 SDK。会话不加载任何扩展、设置、MCP、提示或 `AGENTS.md`，工具只能经过关卡碰文件和运行命令；`bash` 是这里自己写的，不是 Pi 的（[ADR-0057](../../docs/architecture/m4/adr/0057-running-commands.md)）。它是唯一会写 Pi 会话的部分，只写自己新建的那一个。

## 模块（`src/`）

| 文件 | 内容 |
|---|---|
| `session/read.ts` | 取得文件字节，唯一接触磁盘的文件 |
| `session/lines.ts`、`json-scan.ts`、`entries.ts` | 逐行检查：编码、JSON、重复键、深度、条目字段 |
| `session/snapshot.ts` | 父子关系、分支、`cut` |
| `session/revision.ts`、`source.ts` | 追加与过期的判断；一个条目由谁写、有哪些部分、不能引用的有多大；引用与它在文件中的原始字节 |
| `sessions.ts` | `piSessions`：`studio-core` 记录和读取会话时用的接口 |
| `events.ts`、`live.ts` | 条目到事件与去重；实时帧只用于显示 |
| `capabilities.ts` | 各 SDK 版本的能力表，未知版本取最保守的值 |
| `host.ts`、`runs.ts` | 只有这两个文件引用 Pi SDK：前者读，后者运行 |
| `core.ts` | 唯一引用 studio-core 的文件 |

## 开发

```bash
npm test   # 在本目录；根目录的 npm test 也会运行这些测试
```

- `test/pi-host.test.mjs` 用真实 SDK 和本机假模型服务，名字以 `ACTUAL` 开头；其余测试只用合成数据。它用临时的家目录，连接其他机器会失败。
- `test/run.test.mjs` 启动真实的运行者进程，模型在 `test/support/model-server.mjs`；`plain-pi.mjs` 是没有 Studio 的 Pi，用来确认陷阱是真的。
- 升级 Pi 后 `capabilities.test.mjs` 会失败。先让 `ACTUAL` 测试在新版本上通过，再把版本加进 `capabilities.ts`。
- `src/` 不能引用任何 Node 模块，`test/boundary.test.mjs` 会检查。
