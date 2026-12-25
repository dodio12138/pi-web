# M2-ADR-0029 项目的绑定与解析预览

- 状态：Accepted（主管审计，2026-12-24）
- 日期：2026-12-24
- 适用版本：Studio V1.0 / M2；schemaVersion 1

## 问题

解析器和磁盘上的目录都有了，但没有命令把资源写进 `project.yaml`，也没有代码把项目、锁和目录放在一起读。要定下：怎样改人手写的 `project.yaml` 而不丢东西，版本范围和装配方式从哪里来，`policyRef` 现在指什么，预览的每种结果用什么退出码。

锁和文件不在这里写：规范第 10.3 节要求文件就位之后才提交锁，见 [ADR-0031](0031-projection-and-apply.md)。

## 来源

规范第 4.2、4.3、9、10.1、10.3、24 节，验收 S01 至 S06；[M0-ADR-0014](../../m0/adr/0014-rust-pubgrub-solver.md)、[0015](../../m0/adr/0015-resolver-semantics.md)；[M1-ADR-0025](../../m1/adr/0025-lifecycle-and-snapshot.md)、[0027](../../m1/adr/0027-projects-and-reading.md)；`packages/studio-core/src/project/`。

## 决策

### 新的一层 `src/project/`

可以用 protocol、registry、resolver 和 `#storage/files.ts`，它们不能反过来用它。它不能引用 `#resolver/process.ts` 和 `index.ts`，所以启动不了程序，求解程序由调用方给。

### 读一个项目

1. 项目必须已登记，`project.yaml` 中的项目 ID 和 Studio ID 都要相符。目录不在了，或那里现在是另一个项目，返回 `NOT_FOUND_OR_DENIED`，并提示重新登记。
2. 只有完全没有 `project.lock.yaml` 时才算没有锁。损坏、是链接或目录、自相矛盾、属于别的项目，都是错误。
3. 锁与清单是否相符、版本是否可用，只由解析器判断。

### 绑定

| 内容 | 来自 |
|---|---|
| 资源的类型、版本 | 这个项目自己的快照。看不到的和不存在的文字相同 |
| `range` | `--range`；没有时用 `^` 加上现在会选的最好版本 |
| `mount` | 类型：`asset` 是 `managed-asset`，必须有 `--mount`；`template` 是 `seed`，`--mount` 可省略；其余是 `agent-only`，不能有 `--mount` |
| `features`、`updateMode` | `--feature`（给出的就是全部）、`--pin`；没有时是空和 `manual` |

1. “现在会选的版本”由解析器的同一段代码给出：状态、项目的环境、策略、扩展都算，顺序也相同。一个都没有，或给出的范围一个都不匹配，返回 `UNSATISFIABLE`，并列出有哪些版本、为什么不行。
2. 已经绑定时保留 `bindingId`，只改选项写明的内容。
3. 同一资源绑定了几次，`bind` 和 `unbind` 都停下，列出 ID，由人来改。
4. 库读不完整时 `bind` 返回 `SOURCE_INCOMPLETE`，因为说不出有哪些版本。`unbind` 不看目录，资源已经读不到时也能用。
5. 不加 `--apply` 只显示变化，什么都不写。

### 改写 `project.yaml`

只替换 `bindings` 这一段文字，其余每个字节不变，包括注释和换行。

1. 原来的这一段必须与本程序会写的一字不差（空的就是 `bindings: []`），否则其中可能有注释或人选的写法，替换会丢掉。
2. 写之前把新的全文严格解码，与想要的清单比较。不同就不写。所以替换可以很简单，是否正确由这一步保证。
3. 上面任何一条不满足，返回 `DIRTY_CONFLICT`，什么都不改，并打印全部绑定的 YAML，由人放进去。
4. 写入是一步替换：临时文件、刷盘、改名，权限位不变。改名之前再读一遍，字节不是当初读到的就返回 `PLAN_STALE`。核对和改名都在项目的写锁之内（[ADR-0030](0030-file-transactions.md)），别的 Studio 进程不会插进来。

### 策略

`default-project` 内置：可以请求任何已知的权限，接受未知许可，不支持任何扩展。其他名称返回 `UNSUPPORTED_CAPABILITY`，还没有策略文件。

这样宽松，是因为**解析不授予任何东西**：权限要到 M3 由网关逐次给出；未知许可禁止的是转给别人，那由导出时的 W03（ST-205）限制，不是在自己的项目里用。预览会逐个写明未知许可和请求的权限。扩展没有实现，所以声称支持就是错的。

### 预览

`studio resolve <项目> --preview` 读项目、锁、快照和策略，交给已有的 `resolveProject`，不另作判断，也不写任何东西。解析成功后还列出会改动的文件，见 [ADR-0031](0031-projection-and-apply.md)。`--mode` 有 `install`、`update`（要 `--target`）、`update-all`、`frozen`。`remove` 就是先 `unbind` 再 `install`。

项目看不到的资源没有名称，只有它自己的文件或它能读的清单中写着的 ID。`frozen` 不求解，失败时用校验器的发现说明锁中哪个资源、哪个版本、为什么不能用（`lockProblems`）。预览是否过时由计划的摘要判断（ADR-0031），不用 JSON 中的 `inputs`。

| 退出码 | 结果 | code |
|---|---|---|
| 0 | 解析成功，文件没有冲突 | — |
| 1 | 已证明不行 | `UNSATISFIABLE`、`PERMISSION_DENIED`（策略）、`UNSUPPORTED_CAPABILITY`（扩展、环） |
| 1 | 锁不合适，或请求与清单矛盾；`bind`、`unbind` 不能照办 | `PLAN_INVALID`、`PLAN_STALE`（锁对应以前的清单）、`IDENTITY_CONFLICT`；`DIRTY_CONFLICT`，文件有冲突时也是（ADR-0031） |
| 2 | 命令写错 | — |
| 3 | 没有答案 | `SOURCE_INCOMPLETE`、`SOURCE_UNAVAILABLE`、`CANCELLED`、`BUDGET_EXCEEDED`、`UNKNOWN`；没有求解程序；没有这个项目，或看不到这个资源；文件损坏；不认识的策略；写之前 `project.yaml` 变了（`PLAN_STALE`，再做一次即可） |

求解程序本身失败一律是 3。脚本用 `STUDIO_SOLVER_PATH`，没有时用 `packages/studio-solver` 中构建的程序。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 改写 YAML | 解码后整个重写 | 丢掉注释和写法 |
| 改写 YAML | 用保留注释的 YAML 库 | 多一个依赖，还是要核对结果 |
| 默认范围 | 只看状态，不看环境和策略 | 会写出一个解析不了的范围；又多一处判断 |
| 两个进程同时写 | 写着进程号的锁文件 | 进程被强制结束后会留下。ST-203 起用项目的写锁，见 [ADR-0030](0030-file-transactions.md) |

## 后果

- **核对与改名之间，对编辑器还有极短的空隙。** 它恰好在这时保存，改动会丢失。文件系统没有“内容相同才替换”的操作。反过来，编辑器里已打开的旧内容，保存时会盖掉这里写的。两个 Studio 进程之间的空隙已由写锁消除（ST-203）。
- 改名换掉的是文件本身：扩展属性和 ACL 不保留，另一个硬链接仍是旧内容，只读的文件也会被替换。
- 规范第 9.1 节示例的写法（花括号、带引号的范围）不能由命令修改，会打印 YAML。照样放进去之后就可以了。
- 写入途中被强制结束，会留下 `.project.yaml.tmp-<uuid>`，要自己删除。
- 环境要手动写进 `project.yaml`。只剩环境不合的版本时，`bind` 会说明，写好环境再绑定。

## 验证

`packages/studio-core/test/project-files.test.mjs`、`project-manifest-edit.test.mjs`、`project-bindings.test.mjs`、`project-resolve.test.mjs`：随机的 `project.yaml` 改了再改回，字节相同；每种拒绝；写入的每一步失败和强制结束；读和写之间的改动；S03、S04、S06，以及授权之前、期间和之后。Linux、Windows、断电、真实写满磁盘：NOT RUN。

## 何时重审

有策略文件；常有人因为手写的格式而不能用命令。
