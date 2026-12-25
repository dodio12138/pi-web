# M1-ADR-0021 发布顺序与目录布局

- 状态：Accepted（主管审计，2026-12-24）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M1；schemaVersion 1

## 问题

规范第 8.1 节要求按 ResourceKey 加写锁，排他创建发布记录，中断后能恢复。Node 没有进程退出就自动释放的文件锁。还要定下记录放在哪里，以及类型、slug 变化时怎么办。

## 来源

规范第 4.1、4.3、7.1、8.1、8.3 节；[M0-ADR-0010](../../m0/adr/0010-sqlite-driver-and-transactions.md)；`packages/studio-core/src/registry/catalog.ts`、`publish.ts`；`src/storage/files.ts`。

## 决策

### 布局

```text
.studio/catalog/releases/<libraryId>/<resourceId>/00000001.json
                                                  00000002.json
                                                  00000001.revoked.json
```

每个资源一个目录，每次发布一个文件，按发布顺序从 1 编号，不留空号。`.revoked.json` 是撤销标记，发布的状态另存在 `events/`，见 [M1-ADR-0025](0025-lifecycle-and-snapshot.md)。发布记录的内容：

| 字段 | 内容 |
|---|---|
| `schemaVersion`、`sequence` | 版本；编号，与文件名相同 |
| `record` | 协议中的 `ReleaseRecord`，没有改动 |
| `kind`、`slug` | 从清单抄来，这样不读内容库也能检查。清单仍是权威 |
| `stateOnImport` | 只有从别的 Studio 导入、而且当时不是 `published` 的才有，见 [M2-ADR-0033](../../m2/adr/0033-portable-export.md) |
| `entryDigest` | 以上内容规范化后的摘要，用来发现“仍像一条记录”的损坏 |

### 用编号代替锁

1. 读出该资源的全部记录，按它们判断：新发布、已发布、冲突。
2. 写临时文件，刷盘，再用硬链接放到下一个编号。链接从不覆盖，所以只有一个进程能得到这个编号。
3. 没抢到就重新读、重新判断。因此每条记录都与它之前的**全部**记录核对过，效果与按 ResourceKey 加锁相同，而且没有锁会遗留。

### 发布顺序

1. 校验草稿；来源必须在本机获准向草稿的库发布，否则 `PERMISSION_DENIED`（`policy`），见 [M1-ADR-0024](0024-approved-sources.md)。
2. 有冲突就停下，此时什么都没写。
3. 存入文件、树、清单，再全部读回核对（[M1-ADR-0022](0022-content-store-port.md)）。
4. 写发布记录：最后一步之前再查一次来源的批准，然后刷新目录。

| 情况 | 结果 |
|---|---|
| 同版本、同摘要 | 返回原有记录和现在的状态，不改动，也不看是不是同一个来源发布的；丢失的内容会补存 |
| 同版本、不同摘要 | `IDENTITY_CONFLICT`（`releaseDigest`） |
| 类型与以前的发布不同 | `IDENTITY_CONFLICT`（`duplicateId`）。项目按类型使用资源，换类型应当是新资源 |
| slug 与上次发布不同 | 允许，警告 `slug.changed` |
| 同库另一资源最近一次发布用同一 slug | 允许，警告 `slug.shared` |
| 比已有版本低的版本 | 允许 |

### 中断与损坏

1. 任何一步中断，要么没有记录，要么有一条完整的。重新发布即可，没有单独的恢复步骤。
2. 临时文件名含编号，如 `.00000002.json.tmp-<uuid>`，从不当作记录。编号已被占用的临时文件不可能再变成记录，下次发布成功时删除；编号仍空着的可能属于正在运行的进程，不删。预览只提示 `catalog.unfinishedPublish`。
3. 记录缺号、无法解析、摘要不符、位置不对、版本重复，或目录中有不认识的文件：`INTEGRITY_FAILED`（`corruptRecord`），该资源不能发布。更新版本的程序写的记录是 `UNSUPPORTED_VERSION`。都不会当作“没有发布”。
4. 记录已可见但目录刷盘失败：返回 `UNKNOWN`（可重试）。重新发布时会先刷盘再答复。
5. 别的资源损坏不妨碍发布，只警告 `slug.notChecked`。

### 预览与命令行

预览做同样的判断，不写任何东西，也不保存计划记录。没有给出来源时警告 `source.notChecked`。

`resource publish` 必须带 `--source`，内容存进磁盘内容库（[M1-ADR-0023](0023-disk-content-store.md)）。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 并发 | 锁文件加进程号 | 强制结束后会遗留；进程号会被重用，判断过期不可靠 |
| 并发 | 借 SQLite 的文件锁 | 可行，但为了锁多出一个数据库文件 |
| 文件名 | 用版本号 | 预发布标识区分大小写，macOS 会合并 `rc` 与 `RC`；版本可长达 256 字符；也无法保证类型不变 |
| 目录 | 一个资源一个文件，每次重写 | 重写就可能丢掉已有记录 |
| 同名 slug | 拒绝 | 规范说 slug 不是身份；要全库加锁才能保证；改名后旧名归谁也说不清 |

## 后果

- 查一个版本要读该资源的全部记录；检查同名 slug 要看同库的每个资源。发布从不读索引（[M1-ADR-0026](0026-registry-index.md)），所以索引不会让发布变快。
- 删掉最后一条记录无法发现，除非它有状态事件；中间的可以。
- 两份目录各自发布后再合并，编号会相撞。目前没有合并功能，Git 会报冲突。
- 索引没有规范中的 `UNIQUE(library_id, slug)`，检索会列出全部同名的资源。以后若能用 slug 指定一个资源，遇到多个结果时要报错。
- registry 可以引用 `#storage/files.ts`；只有索引 `registry-index.ts` 可以引用数据库；另可引用 `#resolver/types.ts`（[M1-ADR-0025](0025-lifecycle-and-snapshot.md)）。边界测试会检查。

## 验证

`packages/studio-core/test/registry-publish.test.mjs`：4 个进程同时发布（相同内容、不同内容、不同版本和类型）；在 14 个步骤用 SIGKILL 结束后重新发布；写入、刷盘、链接失败；各种损坏。只在 macOS 的 APFS 上运行。断电、网络盘、真实写满磁盘：NOT RUN。

## 何时重审

需要合并两份目录；单个资源有上千个发布。
