# M4-ADR-0047 任务和 `execution.sqlite`

- 状态：Accepted（主管审计，2026-12-26）
- 日期：2026-12-26
- 适用版本：Studio V1.0 / M4；schemaVersion 1；`execution.sqlite` 第 1 版

## 问题

人要写下一件事：做什么、在哪里改、怎样算做完、先要等什么。要定下：这些存在哪里，每次修改怎样留下，验收的命令怎样写才能让人看清自己同意了什么，谁能看和改，以及删除和恢复旧备份时会怎样。状态和依赖见 [ADR-0048](0048-states-and-dependencies.md)。

## 来源

规范第 5、6、14、19、21 至 23 节，验收 T01、RT04、C08、O01；[M0-ADR-0007](../../m0/adr/0007-safe-paths-and-strict-decoding.md)、[0010](../../m0/adr/0010-sqlite-driver-and-transactions.md)、[0011](../../m0/adr/0011-migrations-backup-and-rebuild.md)；[M2-ADR-0032](../../m2/adr/0032-conflict-choices.md)；[M3-ADR-0038](../../m3/adr/0038-sessions-in-studio.md)、[0039](../../m3/adr/0039-deletion-and-backups.md)、[0041](../../m3/adr/0041-notes-and-search.md)；[UI-ADR-0045](../../ui/adr/0045-notes-in-the-view.md)；`packages/studio-core/src/execution/`、`src/protocol/task.ts`、`src/storage/kept-database.ts`、`kept-copies.ts`。

## 决策

### 数据库

`.studio/db/execution.sqlite`，`authoritative`，第一次写下任务时才建立。损坏、为空、版本不同都是写明文件名的错误，不当作没有任务。

| 现在的表 | 内容 |
|---|---|
| `tasks` | ID、项目、建立时间、状态、`state_version` |
| `task_revisions` | 每一版的内容、时间、由谁写。只增加 |
| `task_edges` | 每一版依赖哪些任务 |

规范第 23.1 节的其余表由用到它们的任务用迁移加入。它们需要的已经在这里：尝试指向 `(task_id, revision)`，认领比较 `state_version`，工作区和任务用 `(project_id, task_id)` 保证同一个项目。不先建空表：没有代码用过的约束多半是错的，改它又要一次迁移。

打开、建立、与删除日志对齐、备份、恢复和升级，与 `context.sqlite` 用同一份代码。它从 `context/` 移到 `storage/kept-database.ts` 和 `kept-copies.ts`，会话的行为和测试都没有变。

### 一件任务

1. 属于一个项目，不能换。项目自己和 Studio 的主人（必须写明 `null`）能看能改，由 `taskFor` 一处决定。别的项目的、删掉的、不存在的，都是同一个 `NOT_FOUND_OR_DENIED`。项目之间的授权不打开任务。
2. 依赖里写了这个项目没有的任务，三种情形也是同一个回答，只多说是第几条。
3. 每次修改给出全部内容，写成新的一版，旧的都在。没有变化就不写。
4. 每次修改都要说明看到的是第几版；已经有了新的一版就拒绝，在写事务里核对。
5. 只有人能写，`by` 只收 `human`，数据库也只收这个值。与 UI-ADR-0045 一样，这是声明，不是证明：能运行这条命令的程序都能这样说。

### 文件

`task create` 和 `task revise` 只有一种输入：一个 YAML 文件（JSON 也行），按 `protocol/task.ts` 检查，错误给出位置和规则。`task show --yaml` 打印现在这一版，改完再交回去。

| 字段 | 规则 |
|---|---|
| `title`、`objective` | 必须有，不能是空白 |
| `allowedChanges` | 可以改哪里。`src/main.gd` 是一个文件，`src/dig/` 是这个目录下的全部，`./` 是整个项目。没有通配符。写法与 M2-ADR-0032 的选择相同 |
| `inputs` | 需要的项目文件。别的任务的产出用依赖表示 |
| `criteria` | 见下 |
| `dependencies` | 见 ADR-0048 |
| `limits` | `attempts`、`minutes`、`tokens`，三个一起写。是全部尝试合计，等人的时间不算 |
| `priority` | `high`、`normal`（默认）、`low` |

所有路径都是 M0-ADR-0007 的安全路径，任何一级都不能是 `.git`、`.studio`、别的版本控制目录，或通常放密钥的文件名（与发布资源时用的同一张表）。现在没有例外的办法。`./` 和目录也不包括它们，由以后执行拦截的一方照这一条判断。

### 怎样算做完

| `kind` | 内容 | 算通过 |
|---|---|---|
| `command` | `run`：程序和参数的列表；`timeoutSeconds`；可选的 `directory` | 在时限内以 0 结束 |
| `file` | `path` | 有这个文件 |
| `manual` | 只有说明 | 人说通过 |

1. 命令是列表，不经过 shell，所以没有引号和展开要猜。写成一段文字会被拒绝。要用 shell，就把 `sh`、`-c` 写出来，人看得见。
2. 预览列出每一个参数、目录和时限，从不截短；看不见的字符转义。自由文字每行前面有 `|`，不能冒充 Studio 自己的话。
3. 这里只记录，不运行。ST-405 才运行。
4. 每一条都必须通过。它们各有一个人写的短名（`criterionId`），只在这件任务里唯一。

### 删除和旧备份

1. `task delete` 只给主人用，永久删掉它的每一版。机制与 ADR-0039 相同：先写日志，再删数据库，最后 `VACUUM`，`.studio/` 下的文件里都不再有它的文字。
2. 日志在 `.studio/local/tasks/`，只有 ID 和时间。每次读写前都先对齐，所以恢复旧备份、手动换回旧文件，都带不回删掉的任务。日志不见了是错误，确实找不回来时用 `task new-log`。
3. 依赖它的任务仍写着它的 ID，显示“已删除”，等人修改。删除之前会列出它们。
4. **恢复旧备份，其余的都回到那时**：后来的修改没有了，后来取消的又是没取消的样子。预览逐个列出会失去和会变旧的。现在没有东西在运行，这只影响记录；ST-402 有了认领以后要另外处理（M0-ADR-0011）。

### 错误

报错里没有任务的文字，也没有文件里的值。掉了缩进的一行会被当成键，所以只有像字段名的键才显示，其余写成 `?`。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 输入 | 命令行选项，或两种都要 | 几条验收和参数列表写不清；两种就要两份说明 |
| 修改 | 只给出改动的部分 | 看不出这一版到底是什么 |
| 命令 | 一段 shell 文字 | 人看到的和实际运行的可能不同 |
| 验收 | 按类型写成不同的结构 | 一处写错，错误会把每种类型的字段都列一遍 |
| 路径 | glob | 规则各家不同；`*` 本来就不是安全路径 |
| 删除 | 只在数据库里删 | 旧备份会带回来 |
| 删除 | 与会话共用一份日志 | 一份丢了，两边都不能用 |
| 被依赖时删除 | 拒绝 | 人要删的往往是私人内容；等待已经写明 |

## 后果

- **人同意的是命令，不是它启动的东西。** `npm test` 运行的是那时的 `package.json` 写的内容，而它可能在 `allowedChanges` 里。ST-405 运行检查时要处理。
- `allowedChanges` 现在只是记录，没有东西在拦。
- 任务的文字在 `execution.sqlite`、它的备份和人自己写的文件里。删除不动后两种。
- 状态只记现在的，不记每一步是什么时候走的。
- 每条命令读一遍这个项目的全部任务。测量见 [status.md](../status.md)。
- 新建时如果结果是 `UNKNOWN`，再做一次可能写出两件，先用 `task list` 看一眼。

## 验证

`packages/studio-core/test/task-content.test.mjs`、`execution-tasks.test.mjs`、`execution-access.test.mjs`、`execution-durability.test.mjs`；`context-*.test.mjs` 证明移动代码没有改变会话。结果见 [status.md](../status.md)。断电、真实写满磁盘、网络盘、Linux、Windows：NOT RUN。

## 何时重审

Agent 也能提出任务；从 Pi Web 里使用（同一进程里的锁，见 ADR-0038）；费用要按钱算；需要允许某个密钥文件；任务要跨项目。
