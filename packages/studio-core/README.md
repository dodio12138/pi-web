# studio-core

Studio 的协议与存储：schema、ID、摘要、安全路径、严格解码、来源引用，以及 SQLite 数据库的打开、迁移、备份和检索。不认识任何宿主，不读配置，不访问网络。

M0 阶段，还没有接入 Pi Web。设计理由见 `docs/architecture/m0/adr/` 的 0004 至 0013。

## 用法

```ts
// 仓库没有启用 workspaces，应用内用 "@/packages/studio-core/src/index.ts"。
import { parseYamlDocument, assertLockClosure, lockDigest, StudioError } from "studio-core";

const lock = parseYamlDocument("ProjectLock", bytes); // 版本、结构、规则
assertLockClosure(lock, manifest);                    // 闭包完整
lockDigest(lock);                                     // sha256:…
```

出错时抛 `StudioError`。给外部看的内容只用 `error.toPublic()`；`error.cause` 只进本地日志。

## 模块（`src/protocol/`）

| 文件 | 内容 |
|---|---|
| `document.ts` | 读取任何协议文档的入口 |
| `decode.ts` | 严格 YAML / JSON |
| `canonical.ts`、`digest.ts` | RFC 8785 与四种摘要 |
| `ids.ts`、`version.ts`、`errors.ts`、`flags.ts` | ID 前缀、schema 版本、错误码、功能开关 |
| `path.ts`、`fs-path.ts` | 路径文本检查、真实目录检查 |
| `spans.ts` | SourceSpan |
| `manifest.ts`、`project.ts`、`lock.ts` | 资源与发布、项目与锁、闭包检查 |
| `scope.ts`、`access.ts`、`events.ts` | 作用域与授权、事件 |
| `schema/` | 公共字段与生成的 JSON Schema |

## 存储（`src/storage/`）

单独的入口，协议部分不会带入数据库。

```ts
import { migrateDatabase, openDatabase, backupDatabase } from "studio-core/storage";

await migrateDatabase({ path, definition, create: true }); // 只在第一次使用时写 create
const db = openDatabase({ path, definition });
db.transaction((handle) => handle.run("UPDATE …", id));    // 全部成功或全部撤销；不能等待
await backupDatabase({ path, definition, target });        // target 必须不存在
```

句柄每次只运行一条关于行的语句，参数只用 `?`；`COMMIT`、`PRAGMA`、建表等一律拒绝。`db.read` 期间 SQLite 本身拒绝写入。

| 文件 | 内容 |
|---|---|
| `driver.ts` | 唯一认识 `node:sqlite` 的文件 |
| `connection.ts` | 打开时的检查、读写事务 |
| `definition.ts`、`sql-script.ts` | 数据库定义、迁移历史、迁移与句柄的 SQL 限制 |
| `migrate.ts` | 新建、升级、重建索引 |
| `backup.ts`、`files.ts` | 备份、恢复、不覆盖地写文件 |
| `search-text.ts` | 中文切分与安全的查询 |
| `errors.ts` | SQLite 结果码到 `StudioError` |
| `proof/` | **M0 验证用 schema**，不导出，不是正式数据库 |

## 开发

```bash
npm test          # 在本目录；根目录的 npm test 也会运行这些测试
node scripts/clean-checkout.mjs  # 只用 git 会收录的文件，在临时目录里跑测试
npm run generate  # 改了 schema 后更新 protocol.v1.schema.json
```

- 源码由 Node 直接运行，只能用可擦除的 TypeScript 语法。
- 包内引用写 `#protocol/<文件>.ts` 或 `#storage/<文件>.ts`，后者只能在 `storage/` 里用。此外只能引用 Node 内置模块、typebox、semver、js-yaml；`test/boundary.test.mjs` 会检查。
- 随机测试的种子在 `test/fixtures/seed.json`，失败时会打印；用 `STUDIO_TEST_SEED=<数>` 换一个。
- `test/fixtures/sqlite/` 中检索语料的预期结果先于测量写定，不要按结果去改它。
- `test/fixtures/canonical/digests.json` 是在包外算出的金标，不要用本包的输出去更新它。
