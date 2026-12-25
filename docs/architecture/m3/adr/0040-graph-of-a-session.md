# M3-ADR-0040 会话的节点和关系

- 状态：Accepted（主管审计 2026-12-25）
- 日期：2026-12-25
- 适用版本：Studio V1.0 / M3；schemaVersion 1；节点规则第 1 版；Pi SDK 1.11.0，会话格式 v3

## 问题

要让用户在很久以后找回某个方向的原文，先要知道一段会话由哪些部分组成、彼此什么关系，而且不调用模型。要定下：怎样切分，节点的 ID 怎样在文件变长以后不变，类型和状态最多能说到哪一步，结果要不要保存。

## 来源

规范第 5.3、15、16.2 节，验收 C01、C02、C03；[M0-ADR-0008](../../m0/adr/0008-source-span.md)、[0016](../../m0/adr/0016-read-only-session-import.md) 至 [0018](../../m0/adr/0018-session-events.md)；[ADR-0038](0038-sessions-in-studio.md)；`packages/studio-core/src/context/graph.ts`、`markdown.ts`，`packages/studio-adapter-pi/src/session/source.ts`。

## 决策

### 不保存

`readGraph` 每次从会话文件算出一条分支的图。`graphOf` 是纯函数：同样的历史得到逐字节相同的结果，没有时间和随机数。数据库里因此没有正文，也没有要跟着删除的索引。

### 节点

1. 每个条目一个节点：`message`、`toolResult`、`summary`，适配器不认识的是 `unknown`。只改设置的条目（模型、名称、标签等）没有节点。
2. 用户和助手的文字按 Markdown 的块切开：`section`（标题和它下面的内容）、`heading`、`item`（下级条目在上级里面）、`paragraph`、`code`、`table`、`quote`、`rule`。工具的输出和扩展放进来的文字不切，是一个 `text`。
3. 切分按 CommonMark 决定块在哪里结束的规则，逐行进行。仓库里的 `remark` 能给出位置，但它是 `studio-core` 的新依赖。独占一行的 `$$` 之间是公式，与聊天里一样。引用是一整块。嵌套超过 32 层的条目留作文字。
4. **不会丢字**：除空白外，每个字符恰好在一个没有下级的块里。条目的符号算在它的第一段里。
5. 有文字的节点带准确的 `SourceSpan`。只有一段文字的条目，整条也可以引用。
6. 思考、图片、工具参数、用户自己运行的命令和摘要只写种类，不引用内容。摘要的正文目前没有 span 能指到（M0-ADR-0008）；这一条没有改。

### ID

`node<规则版本>:<会话记录>:<条目>:<块>:<起止字节>:<形状>`

它写的就是节点在哪里，所以会话变长时不变，从 ID 也能直接找到那一条，不用算整张图。改了切分规则，就改规则版本。它不是 Studio 的随机 ID（M0-ADR-0004），使用者把它当作整体，不要拆开。

### 类型和状态只说确定的

| 内容 | `kind` | `state` |
|---|---|---|
| 助手写的段落、条目、代码等 | `proposal` | `proposed` |
| 工具的结果 | `toolEvidence` | 无 |
| 压缩和分支的摘要 | `summary` | `proposed` |
| 用户的话，章节、标题、消息本身，工具调用，扩展放进来的 | 无 | 无 |

`proposal` 在这里的意思是“助手提出来的，还没有人同意”。文字里写着“决定”“必须”“confirmed”不改变任何东西。规则永远不给出 `decision`、`requirement`、`fact`、`confirmed`，这些只能由人标注（[ADR-0041](0041-notes-and-search.md)）。

### 关系

| 类型 | 含义 | `origin` |
|---|---|---|
| `contains` | 消息与它的部分，标题与下面的内容，条目与下级 | `deterministic` |
| `follows` | 一个条目接在哪一个后面 | `explicit` |
| `answers` | 工具结果与它的调用，按调用 ID | `explicit` |
| `derivedFrom` | 摘要与它换掉的条目和上一份摘要 | `deterministic` |

1. 没有 `inferred`。
2. 分支从哪里离开，就是 `follows` 两端的 `branchId` 不同的那一条，不另设类型。
3. 图只含这条分支看得到的历史。别的分支连数量都不出现，也不说某处有人离开过。
4. 被摘要换掉的，按 Pi 自己的规则算：只看最新一份摘要，`firstKeptEntryId` 不在前面时什么都不保留。每个条目只算进第一份换掉它的摘要，所以边数随条目数增长。扩展写的摘要也一样算，因为它同样换掉了那些内容。
5. 工具调用和它的所有结果有同一个 `group`，就是调用节点的 ID。调用的 `outcome` 是 `unfinished`、`completed` 或 `failed`，只按这条分支看得到的结果。这是会话变长时节点唯一会变的字段。

### 核对

读之前先核对已记录部分的摘要。变过就是 `INTEGRITY_FAILED`，不给出半张图。读完再问一次权限。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 切分 | `remark` | 新依赖；它自己有一处与 CommonMark 不符，见“验证” |
| 节点的 ID | 随机 ID，保存对应关系 | 要保存，文件变长时还要对上 |
| 节点的 ID | 内容的摘要 | 同样的话说两遍就相撞 |
| 助手的话 | 按“决定”“建议”等词分类 | 是猜测，而且会把建议变成决定 |
| 用户的话 | 一律当作 `requirement` | 提问和闲聊也是用户的话 |
| 保存 | 把图存进可重建的库 | 正文有了第二份，要跟着每次删除；速度见 status.md |

## 后果

- “1、”“（一）”开头的行和“1.方向”（没有空格）不是 Markdown 的列表，仍在同一段里。用户可以直接引用其中的文字。
- 以用户名义写入的消息都算 `human`，包括由程序或上级 Agent 发出的。会话文件里分不出来。
- 含孤立代理项的文字没有 span，是一个没有原文的 `text` 节点。
- 同一条消息里的几个工具调用是几个组。有的供应商要求一条消息的调用和结果一起保留，ST-304 要沿 `contains` 看。
- `context_edit`（Pi 对某条内容的改写或去除）没有节点，图不说明模型当时看到的是改写后的内容。

## 验证

`packages/studio-core/test/context-graph.test.mjs`，`packages/studio-adapter-pi/test/source.test.mjs`、`sdk-parity.test.mjs`（换掉的内容与 SDK 的 `buildContextEntries` 一致）。另在仓库之外用 `remark-parse` 和 `remark-gfm` 比较了 50 万段随机文字，约一半因含缩进代码或同一行里的多个条目符号而没有比较，其余不同之处都是同一种：前面有过段落时，它不承认同一行里第二个空的条目符号。结果和测量见 [status.md](../status.md)。

## 何时重审

改变切分规则；要引用摘要或工具参数；第二个宿主；界面打开大会话时等得太久。
