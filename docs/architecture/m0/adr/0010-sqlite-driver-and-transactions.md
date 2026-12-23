# M0-ADR-0010 SQLite 驱动、连接与事务

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；最低 Node 22.22.3（SQLite 3.51.3），另测 25.8.2（SQLite 3.54.1），macOS。初次验证用的是当时的最低版本 22.19.0（SQLite 3.50.4）

## 问题

选定 SQLite 驱动，并定下每个连接必须满足的条件，以及抢占任务、隔离旧写者和发送事件的写法。

## 来源

规范第 4.3、8.3、19、20、23.1 节；[Node 的 sqlite 文档](https://nodejs.org/docs/latest-v25.x/api/sqlite.html)；[SQLite WAL 文档](https://www.sqlite.org/wal.html)；`packages/studio-core/src/storage/`。

## 决策

### 驱动

1. 用 Node 自带的 `node:sqlite`，不增加依赖，没有原生模块的 ABI 问题。
2. 只有 `driver.ts` 认识它，边界测试强制这一点。换驱动只需另写一个 `SqlDriver`（打开、执行、查询、备份）。
3. 打开数据库时才加载 SQLite。只引用协议或存储模块不会加载它，Node 22 也就不打印 ExperimentalWarning。
4. 稳定性：Node 22 中是实验功能，25.7 起是候选版（Stability 1.2），都不是正式稳定。

### 已知缺陷：WAL reset

SQLite 3.51.3 以前的版本有一个罕见的竞争：两个连接同时写入和做 checkpoint 时，可能损坏 WAL 数据库。3.44.6 和 3.50.7 也已修复。**Node 22.22.3 以前的 22、全部 23 和 24.0 至 24.14 受影响**，22.22.3 和 25.8.2 不受影响。官方没有给出配置上的规避办法，只建议升级。

- 用户已决定把最低版本提高到 **Node 22.22.3**，它是 Node 22 中第一个自带已修复 SQLite 的版本。
- 只看 Node 版本不够：23 和 24.0 至 24.14 满足“不低于 22.22.3”，但仍有缺陷。所以看 SQLite 自己的版本。`probeStorage()` 返回 `walResetBug`；它为真时，`openDatabase` 和 `migrateDatabase` 拒绝 `authoritative` 数据库，返回 `UNSUPPORTED_CAPABILITY`（`sqlite.walReset`），只读打开也拒绝，也不会创建文件。
- `rebuildable` 数据库仍可使用，损坏后可以重建。`backupDatabase` 和 `restoreDatabase` 没有加这项检查，好让用户在旧版本上也能把数据取出来。
- SQLite 官方称它罕见，不属于紧急问题。
- 各 Node 版本自带的 SQLite（主管核对了 Node 的发布标签）：

  | Node | SQLite | 是否修复 |
  |---|---|---|
  | 22.20.0 至 22.22.0 | 3.50.4 | 否 |
  | 22.22.1、22.22.2 | 3.51.2 | 否 |
  | 22.22.3 | 3.51.3 | 是，Node 22 中的第一个 |
  | 24.14.0 | 3.51.2 | 否 |
  | 24.15.0 | 3.51.3 | 是 |

- 使用 Node 24 时，要 24.15.0 或更高。

### 连接

1. 每个连接都设置并读回：外键开启、busy timeout、`recursive_triggers`、`secure_delete`；可写连接另有 WAL 和 `synchronous = FULL`。读回的值不对就返回 `UNSUPPORTED_CAPABILITY`。
   - 没有 `recursive_triggers`，`REPLACE` 删除旧行时不触发删除触发器。
2. 需要 SQLite 不低于 3.50.4（测过的最低版本），并且有 FTS5；权威数据库另见上一节。
3. 文件系统拒绝 WAL 时报 `storage.wal`，不退回其他模式。退回后读写互相阻塞，使用者却看不出来。
4. 路径必须是绝对路径。SQLite 会把 `file:` 和 `:memory:` 当作别的意思。
5. 打开时先确认文件是我们的（`application_id`），再做任何修改。不存在、为空、或只剩 `-wal` 的数据库都报错，不当成新库。
6. 驱动会悄悄改变的参数一律拒绝：含 NUL 的文本（读回时被截断）、孤立代理项、NaN、超出安全范围的整数。
7. SQLite 的原始报错含表名和值，只放在 `cause`。

错误码不新增。`SOURCE_UNAVAILABLE` 的 `reason` 增加 `busy`（可重试）和 `storageFull`。

### 事务

1. 只能通过 `read(fn)` 和 `transaction(fn)` 访问。写事务用 `BEGIN IMMEDIATE`。读取期间打开 `query_only` 并读回，由 SQLite 拒绝写入，结束后总是回滚并恢复；恢复不了就关闭连接。
2. 句柄只能运行关于行的语句，按开头的词放行：写句柄为 `SELECT`、`INSERT`、`UPDATE`、`DELETE`、`REPLACE`、`WITH`、`VALUES`，读句柄为 `SELECT`、`WITH`、`VALUES`。`COMMIT` 会结束事务，`PRAGMA` 会改变设置，建表和改表属于迁移，都拒绝。重建索引时的 `populate` 用同样的句柄。目前不支持 savepoint。
3. `run`、`get`、`all` 每次只接受一条语句，`?` 的个数必须与参数相同。SQLite 只执行第一条而不提示，缺少的参数当作 NULL。
4. 写事务提交前，做一次与打开时相同的迁移历史检查。任何事务都不能留下自己的程序打不开的数据库。
5. 事务内必须同步。返回 Promise 会回滚并报错，避免在事务里等网络或模型。
6. 句柄随事务失效。SQLite 有时会自行结束事务，之后的语句会逐条提交，所以每条语句前都检查。
7. 每次事务先核对数据库版本。别的进程升级之后，旧进程立即停止读写。
8. COMMIT 出错时，锁冲突和约束错误表示没有提交；其他错误返回 `UNKNOWN`，因为重新打开后可能发现已经提交。

### 抢占、fence 与 outbox（验证用 schema）

1. 用一条 `UPDATE … WHERE state_version = ?` 抢占，看影响行数，不先读后写。
2. fence 计数存在工作区一行里，不从 attempts 推算，所以删除 attempts 也不会倒退。
3. 状态、fence、attempt 与 outbox 在同一事务中，任何一步失败全部撤销。
4. 迟到的报告只记录，不改状态。
5. outbox 至少送达一次。接收方在同一事务里记下事件 ID 和效果，重复到达只生效一次。同一事件 ID 内容不同时报 `IDENTITY_CONFLICT`。**不保证恰好一次。**

`storage/proof/` 是验证用 schema，不对外导出，其他模块不能引用。

## 候选

| 方案 | 放弃的原因 |
|---|---|
| better-sqlite3 | 成熟稳定，但是原生模块，换 Node 版本要重新编译。它是首选的替代品 |
| WASM 版 SQLite | 没有 ABI 问题，但多进程加锁与 WAL 需要另写文件层 |
| 每次调用命令行 `sqlite3` | 依赖用户机器上的版本，也无法保持事务 |
| WAL 不可用时退回 DELETE 模式 | 见“连接”第 3 条 |

## 后果

- 数据库必须放在本地磁盘。SQLite 只在自己发现时才拒绝 WAL；网络盘如果谎称支持，我们查不出来。
- 语句里只能用 `?` 作参数，不能用 `?1` 或 `:name`。查询计划和 `PRAGMA` 不能通过句柄取得；没有副作用的设置可用 `SELECT * FROM pragma_…` 读取。
- 粗测：语句检查首次约 7 微秒，之后按 SQL 文本缓存，低于 0.1 微秒；提交前的历史检查约 60 至 70 微秒（只有一条迁移时）。
- macOS 上没有开启 `fullfsync`，断电时最后几次提交是否保住没有验证。

## 验证

`test/storage-connection.test.mjs`、`test/storage-transaction.test.mjs`，两个 Node 版本都通过。并发和强制结束用的是真实的独立进程。

NOT RUN：真实网络盘、断电、真实写满的磁盘（用页数上限模拟）、Linux、Windows；WAL reset 缺陷没有复现。

## 何时重审

`node:sqlite` 改变 API 或转为稳定；最低 Node 版本改变；需要 Windows；出现无法解释的数据库损坏；写入量让同步接口明显阻塞主线程。
