# studio-core

Studio 的协议与存储：schema、ID、摘要、安全路径、严格解码、来源引用，SQLite 数据库的打开、迁移、备份和检索，依赖求解，新建 Studio 和项目，资源草稿的生成、校验与发布、发布的状态、本机的可信来源和资源的检索，项目之间按授权的读取，以及项目的绑定、解析，把选定的资源放进项目（先预览，再照预览应用），和把它们带到另一个 Studio，用户归入项目的会话和它们的事件，以及项目的任务和对它们的尝试。不认识任何宿主，不访问网络。

M2 已完成。Pi Web 通过 `app/api/studio/` 使用它，默认关闭，还没有界面，见 [ADR-0035](../../docs/architecture/ui/adr/0035-studio-in-pi-web.md)。设计理由见 `docs/architecture/m0/adr/` 的 0004 至 0015、`docs/architecture/m1/adr/`、`m2/adr/`、`m3/adr/` 和 `m4/adr/`。与 Pi 相接的部分在 [studio-adapter-pi](../studio-adapter-pi/README.md)。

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
| `studio.ts` | `studio.yaml` |
| `task.ts` | 一件任务的文件 |
| `workflow.ts` | 工作流的步骤和顺序的文件 |
| `file-names.ts` | 不属于项目内容的文件名：版本控制、系统、`.studio`，以及通常放密钥的 |
| `manifest.ts`、`project.ts`、`lock.ts` | 资源与发布、项目与锁、闭包检查 |
| `scope.ts`、`access.ts`、`events.ts` | 作用域与授权、事件 |
| `host.ts` | 宿主能力的结构与最保守的默认值 |
| `session.ts` | 宿主的 adapter 要给出的会话接口，只有类型 |
| `run.ts` | 宿主怎样运行一次尝试，以及它得到的关卡，只有类型 |
| `text-size.ts` | 一段文字有多少，按字符的种类 |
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
| `migrate.ts` | 新建、升级、重建索引，换成另一份内容 |
| `backup.ts`、`files.ts` | 备份、恢复、不覆盖地写文件、边写边核对摘要、逐级建目录并刷盘 |
| `look.ts` | 看一个数据库而不在旁边留下任何文件；照原样拷一份 |
| `room.ts` | 磁盘还有没有地方：SQLite 和 Git 有时只说出错 |
| `kept-database.ts`、`kept-copies.ts` | 不能重建的数据库：读写前与“删过什么”的日志对齐；备份、恢复、升级。会话和任务共用 |
| `search-text.ts` | 中文切分、安全的查询、含符号的词的核对，不用索引时在原文里找位置 |
| `errors.ts` | SQLite 结果码到 `StudioError` |
| `proof/` | **M0 验证用 schema**，不导出，不是正式数据库 |

## 依赖求解（`src/resolver/`）

单独的入口。约束由 `packages/studio-solver` 的 Rust 程序求解，这里准备候选、运行程序、核对结果。

```ts
import { processSolver, resolveProject } from "studio-core/resolver";

const solver = processSolver({ command: "/绝对路径/studio-solver" });
const result = await resolveProject({ schemaVersion: 1, snapshot, manifest, lock, mode: { type: "install" } }, { solver, signal });
if (result.status === "resolved") result.lock;  // 草案，还没有写入任何地方
else result.error, result.explanation;          // 可公开的错误；无解时说明是哪些根和范围
```

模式：`install`、`update`（指定 binding）、`updateAll`、`remove`、`frozen`。`frozen` 只核对，不需要求解程序。

| 文件 | 内容 |
|---|---|
| `types.ts` | 请求、快照、策略、结果 |
| `input.ts` | 读取请求、核对摘要、计算输入摘要 |
| `domain.ts` | 候选、偏好顺序、约束；求解一侧唯一使用 node-semver 的地方 |
| `wire.ts`、`process.ts` | 与求解程序的协议；启动程序（唯一可用 `child_process` 的文件） |
| `draft.ts` | 锁草案、差异、提示、无解的解释 |
| `verify.ts` | 独立校验器，不引用求解一侧的代码 |
| `resolve.ts` | 从请求到结果 |

## 草稿与发布（`src/registry/`）

单独的入口。草稿是一个目录：`resource.yaml` 加上文件。

```ts
import {
  approveSource, changeLifecycle, createDraft, createProject, grantRead, initStudio, openDiskStore, openRelease, previewPublish, publishDraft, readCatalogSnapshot, rebuildRegistryIndex, revokeGrant, searchRegistry, validateDraft,
} from "studio-core/registry";

await initStudio({ path: studioRoot, name });            // studio.yaml 和 library/；已有时报错

const made = await createDraft({ directory, libraryId }); // 只新增 resource.yaml；kind、entry、name、slug、description 可另给
if (!made.created) made.missing;                         // 目录里没有写明、必须给出的；此时什么都没写

const report = await validateDraft(directory);           // 只读；所有问题一次给出
if (report.ok) report.draft;                             // 完整清单、树、revisionDigest
else report.problems;                                    // [{ path, rule, pointer?, line?, column? }]

await approveSource({ studioRoot, sourceId, libraryId, allow: ["publish", "lifecycle"] }); // 默认谁也不能发布
await previewPublish({ draft, studioRoot, sourceId });   // 不写任何东西；outcome：new、identical、conflict
const store = openDiskStore(studioRoot);                 // 第一次写入时才建目录
await publishDraft({ draft, studioRoot, sourceId, store }); // 内容先存，记录最后写；失败后可以直接重来

await changeLifecycle({ studioRoot, sourceId, release: { libraryId, resourceId, version }, state: "yanked", reason });
const { snapshot, problems } = await readCatalogSnapshot({ studioRoot, store, policy, projectId: null }); // 交给 studio-core/resolver

const found = await searchRegistry({ studioRoot, store, libraries, text: "状态机" }); // 每个资源一条；没有 text 就全部列出
if (found.problems.length > 0) { /* 有的内容读不到，可能还有没列出的 */ }
await rebuildRegistryIndex({ studioRoot, store, verify: true }); // 另外读回每个文件

const { project: { projectId } } = await createProject({ studioRoot, root, name }); // 在已有目录里只写 project.yaml
await approveSource({ studioRoot, sourceId, libraryId, projectId, allow: ["publish"] }); // 有 projectId：这个项目的私有库
const { grant } = await grantRead({ studioRoot, readerId, ownerId: projectId, expiresAt }); // 让另一个项目读它；expiresAt 可省略
await revokeGrant({ studioRoot, grantId: grant.grantId });

await searchRegistry({ studioRoot, store, projectId, text });             // 只含这个项目现在能读的库
await readCatalogSnapshot({ studioRoot, store, policy, projectId });      // 同上
const release = await openRelease({ studioRoot, store, projectId, release: { libraryId, resourceId, version } });
release.manifest; release.tree;
for await (const chunk of release.read("SKILL.md")) { /* 每个文件都重新检查授权 */ }

const { releases, permit } = await openReleases({ studioRoot, store, projectId, releases: [{ libraryId, resourceId, version }] });
const readFile = await permit();                          // 对全部发布一起检查一次；之后读文件不再检查
for await (const chunk of readFile(0, "SKILL.md")) { /* 第 0 个发布的文件 */ }
await permit();                                           // 使用读到的内容之前再检查一次
```

- 谁可以做什么只看 `<studioRoot>/.studio/local/sources/`，调用方无法担保。`allow` 是全部许可，不是追加；`withdrawSource` 撤回。
- 状态有 `published`、`deprecated`、`yanked`、`archived`、`revoked`。`revoked` 不能恢复，重新发布也不行。
- `problems` 不为空时，有关的库在快照中标为不完整，解析器会拒绝，不会改选别的版本。
- 撤回来源后，它的发布不再被新选中，已有的锁照常可用。要停用已有的内容，用 `revoked`。
- `store` 是 `ContentStore`。`openDiskStore` 把内容存在 `<studioRoot>/.studio/store`；测试用的内存实现不导出。
- 检索从不用过时的索引回答：先与磁盘上的日志核对，不同就先重建。`libraries` 是要看的库，没有给项目时必须写，空的就没有结果。
- 库或者共享，或者属于一个项目，第一次批准时就定下，不能改变。项目能读共享的库、自己的库，以及现在有授权的项目的库。
- **替项目读取时只用 `searchRegistry`、`readCatalogSnapshot`、`openRelease`、`openReleases`，并给出 `projectId`。** 后三个必须写明 `projectId`，`null` 才是 Studio 的主人，漏写会报错；`searchRegistry` 不给时，必须写明 `libraries`。看不到的和不存在的返回同一个错误。
- 索引是 `<studioRoot>/.studio/db/registry-index.sqlite`，可以随时删除。它只用于检索，不会让发布、快照或解析变快。
- 重新发布同一草稿会修复损坏或丢失的内容，坏文件移到 `.studio/store/quarantine/`。
- **`store.read` 不检查授权**，拿到 `store` 就能读全部内容。以同一用户身份运行的程序也能直接读这些文件，这里不是沙箱。
- **`store.read` 和 `release.read` 正常结束之前，已给出的分块没有核对过**，不要提前使用。
- 还没有 GC：`incoming/` 的残留、`quarantine/` 和 `.studio/db/` 中损坏的旧索引（`*.damaged-*`）都不会自动清理。
- 结果中的路径可能含控制字符，显示前要转义。

| 文件 | 内容 |
|---|---|
| `draft-files.ts` | 列出并读取草稿的文件：排除、拒绝、限制、读取途中的变化 |
| `draft.ts` | 从 `resource.yaml` 和文件得到完整清单 |
| `new-draft.ts` | 从目录写明的内容生成 `resource.yaml` |
| `keep.ts` | 项目里的文件不写 `resource.yaml` 就成为发布：先看一遍，再发布看到的 |
| `text-scan.ts` | 在草稿的文件里找密钥、本机路径和用户名，只说在哪一行 |
| `content-store.ts` | 内容库的端口，存入、读回核对与修复 |
| `disk-store.ts` | 磁盘上的内容库 |
| `numbered-log.ts` | 只增不减的编号日志，发布、状态、来源、项目和授权共用 |
| `catalog.ts` | `.studio/catalog/releases/` 中的发布记录 |
| `lifecycle.ts` | `.studio/catalog/events/` 中的状态变化、撤销标记 |
| `sources.ts` | `.studio/local/sources/` 中的可信来源，库归谁 |
| `projects.ts` | `.studio/local/projects/` 中登记的项目，新建 `project.yaml` |
| `grants.ts` | `.studio/local/grants/` 中项目之间的授权；`readableLibraries` 决定项目能读哪些库 |
| `release-reader.ts` | 按授权打开一个或许多发布，读它们的清单、树和文件 |
| `publish.ts` | 预览与发布 |
| `import-release.ts` | 把在别的 Studio 发布的加入目录 |
| `snapshot.ts` | 从磁盘得到解析器用的快照；日志现在的状态 |
| `registry-index.ts` | 索引：重建、核对、检索；registry 中唯一使用数据库的文件 |
| `studio.ts` | 新建 Studio，读取 `studio.yaml` |

## 项目（`src/project/`）

单独的入口。项目想要什么写在 `project.yaml`，选定了什么写在 `project.lock.yaml`，放进了哪些文件记在 `.studio/`。

```ts
import {
  addSelection, adoptProject, applyChanges, applyPlan, bindResource, createProjectFrom, exportProject, importProject, locateProject, previewApply, previewExport, previewImport, previewResolution, publishBundle, readAppliedSkills, readProjectFiles, readProjectOverview, recoverChanges, recoverProject, tryBundle, trySelection, unbindResource, withProjectLock,
} from "studio-core/project";

const { project, manifest, lock } = await readProjectFiles(studioRoot, projectId); // lock 为 null 表示还没有；损坏的锁会报错

const located = await locateProject({ studioRoot, directory });     // state："none" | "otherStudio" | "unregistered" | "elsewhere" | "ready"
await readProjectOverview({ studioRoot, store, projectId, directory }); // 每个绑定锁定的和最好的版本、许可是否不明，有没有被中断的改动；不求解，不写
const change = await bindResource({ studioRoot, store, projectId, target: { libraryId, resourceId } }); // 只预览；apply: true 才写
if (change.status === "refused") change.yaml;                     // 不能安全地改，由人放进 project.yaml
await unbindResource({ studioRoot, projectId, target, apply: true }); // 资源已经读不到时也能用
const selection = { studioRoot, store, projectId, solver, selected: [{ target }, { target: asset, mountPath: "assets/hero" }] };
const trial = await trySelection(selection);                      // 几个一起选会怎样：chosen、along（带上什么、谁需要）、offered（没带的可选依赖）、refused；什么都不写
if (trial.digest) await addSelection({ ...selection, digest: trial.digest }); // 一次全部绑定；与试的时候不同就是 PLAN_STALE
const bundle = await tryBundle({ studioRoot, store, projectId, solver, bundle: null, selected: [{ target }, { target: asset }] }); // 几样存成一个会是什么：parts（每样的范围）、refused；不看项目已有的
await createProjectFrom({ studioRoot, store, root, name, template }); // 新项目，从一开始就绑定这个模板；文件要等应用

const options = { studioRoot, store, projectId, mode: { type: "install" }, solver };
const { result, slugs, releases, problems, plan } = await previewApply(options); // 什么都不写；只要解析结果时用 previewResolution
if (result.status === "resolved") result.lock;                    // 草案，此时 plan 不为 null
plan.operations; plan.takenOver; plan.conflicts; plan.notes;      // 会改哪些文件；conflicts 不为空时不能应用
await applyPlan({ ...options, planDigest: plan.digest });         // 重新计算，与预览不同就是 PLAN_STALE；status："applied" | "unchanged"
const choices = { keep: ["assets/hero.png"], replace: ["assets/ui/"], beside: [] }; // 对冲突的选择，预览和应用都要给；结果在 plan.decisions，应用后 replaced 是旧文件所在的目录
await recoverProject({ studioRoot, projectId });                  // 处理被中断的改动；applyPlan 开始时也会做
await previewApply({ ...options, at: worktree });                 // 项目在另一个目录里的文件，例如 Git 工作树；绑定、应用、恢复和导出也一样，每次都要写

await withProjectLock(root, (writer) => applyChanges(writer, [      // 全部做完，或和原来一样
  { path: "assets/hero.png", expected: null, next: { digest, sizeBytes, executable: false, read } }, // expected：现在应有的内容；null 是没有文件
  { path: "assets/old.png", expected: oldDigest, next: null },     // 删除；加上 oldFileTo 就移到 .studio/replaced/ 之下
], { removableDirectories: ["assets/pack"] }));                    // 被这次删空时可以一起删掉的目录
const { resolution, plan: exported } = await exportProject({ studioRoot, store, projectId, target, include: [{ libraryId, resourceId }] }); // previewExport 不写；锁不成立时 plan 为 null，原因在 resolution.result
exported.content.isComplete; exported.content.leftOut;            // 没有放进去的发布和原因
const { status, releases: taken } = await importProject({ studioRoot, store, directory: target }); // previewImport 做同样的检查，不写；status："imported" | "unchanged"
await adoptProject({ studioRoot, root, apply: true });            // 让别的 Studio 的项目改属这里；不加 apply 只预览

await withProjectLock(root, recoverChanges);                       // { status: "nothing" | "undone" | "finished" }；applyChanges 开始时也会做
```

- 改 `project.yaml` 时只替换 `bindings` 那一段，其余每个字节不变。那一段里有注释或别的写法时不改，返回 `refused`。
- 已经绑定的资源再绑定一次，只改给出的内容，`bindingId` 不变。`features` 给出的就是全部。
- 策略只有内置的 `default-project`：请求权限和未知许可都不会挡住解析，只会显示出来。
- 素材的文件归 Studio，以后更新和删除；人改过的不动，报告冲突。模板的文件只放一次，之后归项目。其余资源在 `.studio/resources/`，给 Agent 读，路径见 `active-generation.json`。
- 有一个冲突没有处理，就什么都不做。可以自己移走那个文件，也可以逐个选择：`keep` 留下，以后归人；`replace` 换成 Studio 的；`beside` 留下，新的写在旁边，名为 `<名称>.studio-new<.扩展名>`。以 `/` 结尾的路径指目录之下的每个冲突。选择指的不是冲突就报错。不做文本合并。
- 被 `replace` 换掉的文件在项目的 `.studio/replaced/<时间>-<编号>/` 之下，Studio 从不删除。要交还保留过的文件，对它自己的路径用 `replace`。
- 内容库缺少或损坏内容时，应用在改动项目之前停下。用 `registry rebuild --verify` 查出是哪些，再发布一次同样的草稿就能修复。
- 读取 `.studio/resources/` 之前应当先预览一次：没有要做的，目录才与锁一致。
- Godot 在素材旁边生成的 `.import` 文件不归 Studio，解除素材后会留下。
- 一个项目同时只有一个写者，`bind` 和 `unbind` 写 `project.yaml` 时也是。别人占用超过 5 秒就返回 `SOURCE_UNAVAILABLE`（`busy`）。
- `DIRTY_CONFLICT` 列出与 `expected` 不符的文件，什么都没改。`RECOVERY_REQUIRED` 列出被中断的改动撤不回的文件：把它们移到别处，再做一次。
- 替换和删除之前会再看一次文件，但编辑器恰好在那一瞬间保存的内容会丢失。
- `at` 指的目录必须有这个项目的 `project.yaml`。它不改变登记的位置，也不会被记住；项目能读什么，在每个目录都相同。
- 项目的 `.studio/` 在第一次写入时建立，Git 看不到它。改动途中不要删它，旧文件在里面。

| 文件 | 内容 |
|---|---|
| `files.ts` | 项目的文件在哪个目录；读 `project.yaml` 和锁，核对 ID |
| `manifest-edit.ts` | 替换 `bindings` 的文字，核对，一步写入 |
| `bindings.ts` | 绑定与解除：装配方式、默认范围 |
| `policy.ts` | `policyRef` 指的策略 |
| `write-lock.ts` | 项目的写锁；建立 `.studio/`；唯一使用数据库的文件 |
| `file-changes.ts` | 一次改动许多文件：检查、暂存、逐项改动 |
| `change-journal.ts` | 改动的日志和暂存目录，撤回与收尾 |
| `overview.ts` | 一个目录对这个 Studio 来说是什么，项目的概况；给界面用 |
| `applied-skills.ts` | 项目应用好的 Skill 的目录，逐个核对过；给读取它们的程序用 |
| `resolution.ts` | 从磁盘到解析结果 |
| `plan.ts` | 由锁得出项目需要的文件，与现有的比较；纯函数 |
| `records.ts` | `projection.json` 和 `active-generation.json` |
| `choices.ts` | 对冲突的选择：读取、查找、旁边的名字 |
| `resource-directories.ts` | `.studio/resources/` 中的目录：建立、核对、清理 |
| `apply.ts` | 预览与应用 |
| `export-format.ts` | `export.json` 的结构与规则，许可是否允许转给别人 |
| `export.ts`、`import.ts` | 导出锁中的发布；检查一份导出并加入这里的目录 |
| `adopt.ts` | 改写 `project.yaml` 中的 `studioId` |

## 会话（`src/context/`）

单独的入口。哪个会话属于哪个项目，记录了它的哪些事件，用户在上面写了什么标注。存在 `.studio/db/context.sqlite`，不能重建，要备份。会话的正文不在里面，每次从会话文件读。

```ts
import {
  addNote, assignSession, backupContext, deleteNote, deleteSession, findSession, listSessions, planContext, readEntryNodes, readEntryText, readGraph, readNotes, readOutline, readRecorded, readSpanText, recordSession, removeSession, restoreContext, reviseNote, searchSessions, upgradeContext,
} from "studio-core/context";
import { piSessions } from "studio-adapter-pi";

const options = { studioRoot, host: piSessions };
const { status, sessionId } = await assignSession({ ...options, path, projectId, apply: true }); // 不加 apply 只预览；status："new" | "resumed" | "moved" | "unchanged" | "conflict"
await recordSession({ ...options, sessionId, apply: true });      // 只写新的；status："recorded" | "unchanged" | "stale"
await listSessions({ ...options, projectId });                    // 每个会话现在的 state
await readRecorded({ studioRoot, projectId, sessionId, branchId }); // 分支和事件；有 branchId 时只有这个分支看得到的
await readEntryText({ ...options, projectId, sessionId, entryId }); // 与记录的摘要核对；readSpanText 读一个 SourceSpan
await readGraph({ ...options, projectId, sessionId, branchId });  // 这个分支的节点和关系，现算，不保存
await findSession({ ...options, projectId, hostSessionId });      // 这个项目现在有没有这个 Pi 会话；没有是 null，不说它在哪里
await readOutline({ ...options, projectId, sessionId, entryId }); // 到这一条为止每个条目一行，不切分文字；readEntryNodes 只给出一条的节点
const { noteId } = await addNote({ ...options, projectId, sessionId, by: "human", on: { nodeId }, change: { text, state: "confirmed" }, apply: true }); // on 也可以是 { span }
await reviseNote({ studioRoot, projectId, noteId, by: "human", change: { followUp: true }, apply: true }); // 新的一版，旧的还在；可加 expected：当时看到的是第几版，不同就拒绝
await readNotes({ ...options, projectId, sessionId, branchId });  // 每条标注和它的原文；source："current" | "changed" | "unavailable"
await planContext({ ...options, projectId, sessionId, branchId, directives: [{ id: nodeId, mode: "lock" }], budget: { window } }); // 会放进什么、省略什么、为什么；只是计划，不保存
await deleteNote({ studioRoot, noteId, by: "human", apply: true }); // 永久删除，与 deleteSession 一样
await searchSessions({ ...options, projectId, query, limit, cursor, signal }); // 会话的正文和标注；还有 sessionId、branchId
await removeSession({ studioRoot, sessionId, apply: true });      // 项目从此读不到，记录还在
await deleteSession({ studioRoot, sessionId, apply: true });      // 永久删除这份记录，恢复旧备份也不会回来；会话文件不动
await backupContext({ studioRoot, to });                          // to：.studio/ 以外的新文件
await restoreContext({ studioRoot, backup, replaced, apply: true }); // replaced：新文件，放被换下来的数据库
await upgradeContext({ studioRoot, to, apply: true });            // 旧版本的数据库：先备份到 to 目录，再升级
```

- `projectId` 必须写明，`null` 是 Studio 的主人。别的项目的会话和不存在的返回同一个错误，项目之间的授权也打不开。
- 会话文件移动过，从新位置再 `assignSession` 一次。
- `stale` 是已记录的部分变了：什么都不写。用 `restart: true` 归入一次，就按现在的文件开始新的记录，旧的原样关闭。
- 拿出和删除另外记在 `.studio/local/sessions/`。每次读写之前都先与它对齐，所以换回旧的数据库也读不到已经收回的内容。它损坏或不见时，会话全部报错；确实找不回来，用 `beginNewLog`。
- 节点只说确定的：助手写的最多是 `proposal`、`proposed`。已经决定的，只由人用标注说（[ADR-0040](../../docs/architecture/m3/adr/0040-graph-of-a-session.md)、[0041](../../docs/architecture/m3/adr/0041-notes-and-search.md)）。
- `listSessions` 的 `path` 和 `assignSession` 的 `folder` 是本机路径，不要交给别人。

| 文件 | 内容 |
|---|---|
| `database.ts` | 数据库的定义、建立和打开；读写之前与 `closings.ts` 的日志对齐 |
| `closings.ts` | `.studio/local/sessions/`：哪些会话被拿出、被删除，哪些标注被删除 |
| `copies.ts` | 备份、恢复、升级 |
| `sessions.ts` | 归入、拿出、删除、列出；`sessionFor` 决定谁能读 |
| `events.ts` | 记录，读回分支、事件和正文 |
| `markdown.ts` | 把一段 Markdown 切成块，给出位置，不丢字 |
| `graph.ts` | 一条分支的节点和关系 |
| `notes.ts` | 用户的标注：写、改、删、取代与冲突 |
| `search.ts` | 在看得到的会话和标注里检索 |
| `plan.ts`、`plan-verify.ts` | 影子编译：给定预算会放进和省略的内容；独立的检查（[ADR-0042](../../docs/architecture/m3/adr/0042-shadow-compiler.md)） |
| `tokens.ts` | 估算 Token |

## 任务（`src/execution/`）

单独的入口。人写下的任务：做什么、可以改哪里、怎样算做完、依赖什么。存在 `.studio/db/execution.sqlite`，不能重建，要备份。放行的任务可以认领，得到自己的 Git 工作树。`startRun` 让 Pi 在里面工作，它要运行的命令先过策略，多数要问人。做完以后，Studio 把改动固定成一份结果，自己运行检查，由人接受或退回。它从不合并。

```ts
import {
  backupTasks, cancelTask, createTask, deleteTask, listTasks, orderTasks, readTask, readTaskFile, releaseTask, restoreTasks, reviseTask, taskFileOf, upgradeTasks,
} from "studio-core/execution";

const task = await readTaskFile("task.yaml");
const { taskId } = await createTask({ studioRoot, projectId, by: "human", task, apply: true }); // 不加 apply 只预览
const at = { studioRoot, projectId, taskId, by: "human", apply: true };
await reviseTask({ ...at, revision: 1, task });                   // revision：当时看到的是第几版，不同就拒绝；task 是全部内容。成环时 status 是 "refused"，见 cycle
const { status, lacks, waitsFor } = await releaseTask({ ...at, revision: 2 }); // 人同意照这样做；"refused" 时 lacks 说缺什么
await orderTasks({ studioRoot, projectId });                      // { ready, later }
await readTask({ studioRoot, projectId, taskId });                // 现在的内容、每一版、在等什么、谁依赖它
await cancelTask({ ...at, revision: 2 });
await deleteTask({ studioRoot, taskId, by: "human", revision: 2, apply: true }); // 永久删除，恢复旧备份也不会回来
```

任务的文件（除 `schemaVersion`、`title` 和 `objective` 以外都可以先不写，放行之前要有 `allowedChanges`、`criteria` 和 `limits`）：

```yaml
schemaVersion: 1
title: 挖掘模块
priority: high                  # high、normal（默认）、low
objective: |
  玩家能挖开一格土。已有的存档照常能读。
inputs: [docs/dig.md]           # 需要的项目文件
allowedChanges:                 # 以 / 结尾是目录下的全部，否则是一个文件；./ 是整个项目。没有通配符
  - src/dig/
  - scenes/main.tscn
criteria:                       # 每一条都要通过
  - criterionId: tests          # 自己起的短名：小写字母、数字、-
    kind: command
    description: 测试通过
    run: [npm, test, --, dig]   # 程序和每个参数，不经过 shell
    directory: game             # 可以不写，就是项目根目录
    timeoutSeconds: 600
  - criterionId: scene
    kind: file
    description: 场景在
    path: scenes/dig.tscn
  - criterionId: feel
    kind: manual                # 由人说通过
    description: 挖起来不拖沓
dependencies:
  - taskId: task_…              # 同一个项目的任务
    type: requires              # 它验收以后才能开始
  - taskId: task_…
    type: consumes              # 还要有它的一种产物：patch、fileTree，有命令条件时还有 testReport；其余的会一直等
    artifactKind: patch      # patch、fileTree、testReport、decision、build、document
limits: { attempts: 3, minutes: 60, tokens: 500000 } # 全部尝试合计
```

- `projectId` 必须写明，`null` 是 Studio 的主人。别的项目的任务和不存在的返回同一个错误。
- `by` 是声明，不是证明。
- `blocked` 不存，由依赖现算（[ADR-0048](../../docs/architecture/m4/adr/0048-states-and-dependencies.md)）。
- 目标、输入、范围、验收条件或依赖变了，任务回到 `draft`，要重新放行。
- 删除另外记在 `.studio/local/tasks/`，每次读写之前先与它对齐。它不见时，任务全部报错；确实找不回来，用 `beginNewTaskLog`。

### 尝试

```ts
import { claimTask, endAttempt, giveUpAttempt, listAttempts, readAttempt, reconcileAttempts, removeAttemptTree, renewLease, startAttempt } from "studio-core/execution";

const at = { studioRoot, store, projectId, by: "human", apply: true };       // store：用来应用项目的资源
const { status, why, basis, attempt } = await claimTask({ ...at, taskId, revision: 2 }); // 不写 taskId 就取下一件；basis 列出没有带过去的文件
await readAttempt({ studioRoot, projectId, attemptId });                     // 现在怎样，和开始时的快照
await giveUpAttempt({ ...at, attemptId, processesGone: true });              // processesGone：人担保没有进程还在写
await reconcileAttempts({ studioRoot, store, apply: true });                 // 崩溃、重启或恢复旧备份之后
await removeAttemptTree({ ...at, attemptId });                               // 里面有别处没有的东西就拒绝，除非 discard

// 一次运行。host 由宿主的 adapter 给出，例如 studio-adapter-pi/runs 的 piRuns
await previewRun({ ...at, attemptId, host, model: "<提供方>/<模型>" });       // 会告诉模型的全部文字、限额；不问模型，不写任何东西
await startRun({ ...at, attemptId, host, model, runner });                   // 启动 scripts/studio-run.mjs，自己的进程；开始了就返回
await readRun({ studioRoot, projectId, attemptId });                         // 事件、用量、会话在哪里、怎样结束
await stopAttempt({ ...at, attemptId });                                     // 不管从哪里启动的；看过以后才说已经停下

// 命令的审批。列表只读数据库，可以反复问；画面上要用 shownText 显示原文，它让看不见和相像的字符都看得出
const [asked] = await listApprovals({ studioRoot, projectId });              // 等人回答的
await answerApproval({ ...at, operationId: asked.operationId, digest: asked.digest, answer: "once" }); // 或 "run"、"no"；digest：人看到的那一个
await takeBackApproval({ ...at, operationId });                              // 收回 "run"

// 给运行者用；runAttempt 从头到尾做完。返回 "late" 时尝试已经不归它，要马上停下
const run = await startAttempt({ studioRoot, attemptId, fence });            // 做任何事之前；run.env 要传给它启动的每个进程
await renewLease({ studioRoot, attemptId, fence });                          // LEASE_SECONDS 之内
await endAttempt({ studioRoot, attemptId, fence, outcome: "failed", used: { minutes: 12, tokens: null } }); // null：不知道
```

- 一个项目同时只有一次会写的尝试（`WRITERS_PER_PROJECT`）。
- 依赖的任务接受了、但工作还没合并进开始的提交时，`claimTask` 返回 `unmerged`，除非写明 `unmerged: true`。
- 租约过期不证明进程已经结束。不能证明时是 `quarantined`，要人决定（[ADR-0051](../../docs/architecture/m4/adr/0051-leases-and-reconciling.md)）。
- 工作树不是沙箱。它在 `<仓库>-worktrees/` 里，与人的仓库共用对象和分支。
- 与任务的检查命令逐字节相同的命令直接运行，其余都问人（[ADR-0056](../../docs/architecture/m4/adr/0056-operations-and-approvals.md)）。检查命令运行的是模型写的代码，所以审批防误操作，不防存心绕过。
- 需要 Git 2.40 或更高。不运行仓库的 hook、文件监视程序和 filter；LFS 的文件只有指针。

### 结果、检查和决定

```ts
import { acceptResult, checkResult, collectResult, judgeCriterion, previewMerge, readChanges, readReview, sendBack, takeUpResult } from "studio-core/execution";

const at = { studioRoot, projectId, attemptId, by: "human", apply: true };   // 不加 apply 只预览
const { result, why, content } = await collectResult(at);                    // 把工作树里现在的文件做成一个提交；why: "problems" 时 content.problems 说是哪些文件
const { digest } = result;                                                   // 以后每一步都带上人看到的那份
await readChanges({ studioRoot, projectId, attemptId, path });               // 改动和 diff，要先看的排在前；path：只要这一个文件
await checkResult({ ...at, digest, criteria: ["tests"], signal });           // 在工作树里运行检查，先证明它就是这份结果；不写 criteria 就是所有还没通过的
await judgeCriterion({ ...at, digest, criterionId: "feel", isPassed: true, note });
await readReview({ studioRoot, projectId, attemptId });                      // 每条条件怎样，还差什么，以前的决定；只读数据库
await acceptResult({ ...at, revision, digest });                             // 全部通过、没有不允许的改动才行；"refused" 时看 obstacles
await sendBack({ ...at, revision, digest, note: "…", goesOn: true });        // note 原样交给下一次尝试；goesOn：从这份结果接着做
await takeUpResult({ ...at, revision, digest });                             // 改了约定、重新放行以后，不再试一次，拿原来的结果来看
await previewMerge({ studioRoot, projectId, attemptId });                    // 合并会得到什么，和给人运行的命令。不合并
```

- 只有 Studio 自己运行、自己结束、退出码是 0 的检查才算通过。它不说明有没有跳过测试（[ADR-0060](../../docs/architecture/m4/adr/0060-checks-and-receipts.md)）。
- 检查在尝试自己的工作树里运行，被 Git 忽略的文件也在那里，收据会列出来。
- 结果由 `refs/studio/<尝试 ID>/` 留住，删除工作树不影响它，删除任务才会放开（[ADR-0059](../../docs/architecture/m4/adr/0059-results.md)、[ADR-0062](../../docs/architecture/m4/adr/0062-deciding.md)）。
- 结果不会自己变成资源。

### 工作流

把放行的任务一件件做到等人看：Pi 做，Studio 固定结果、运行检查，然后停下。接受、合并、推送都由人来（[ADR-0064](../../docs/architecture/m4/adr/0064-workflows.md)）。

```ts
import { cancelWorkflow, continueWorkflow, listWorkflows, pauseWorkflow, readWorkflow, readWorkflowFile, startWorkflow } from "studio-core/execution";

const at = { studioRoot, store, projectId, by: "human" };
const options = { ...at, host, model: "<提供方>/<模型>", retries: 1, driver };     // driver：scripts/studio-workflow.mjs。不写 tasks 就是全部放行的
const { why, digest, tasks, first } = await startWorkflow(options);                // 预览：每件任务、命令、最多用多少，第一件从哪里开始
const { workflow, driving } = await startWorkflow({ ...options, digest, apply: true }); // 写下来，启动推动它的进程；其间有变化就拒绝
const { workflowId } = workflow;
await listWorkflows({ studioRoot, projectId });                                    // 每一步停在哪里、等什么；只读数据库，可以反复问。null：所有项目
await readWorkflow({ studioRoot, projectId, workflowId });                         // 另外看一次推动的进程还在不在
await continueWorkflow({ ...at, workflowId, driver, again: [taskId], apply: true }); // 人做完自己的部分、暂停或崩溃以后；again：再试恰好一次，要花钱
await pauseWorkflow({ ...at, workflowId, apply: true });                           // 不开始新的，正在运行的照常
await cancelWorkflow({ ...at, workflowId, apply: true });                          // "unconfirmed"：不能确认都停了，见 open 和 isDriven，再做一次
```

要别的顺序时写一个文件。每件任务做一次、最多检查一次、最后由人看；没有条件、循环和命令：

```yaml
schemaVersion: 1
steps:
  - { stepId: dig, kind: agentTask, task: dig }                                    # task 是这个文件里的名字，开始时用 --task dig=task_… 说是哪一件
  - { stepId: dig-tests, kind: verification, task: dig, dependsOn: [dig] }
  - { stepId: dig-look, kind: humanReview, task: dig, dependsOn: [dig-tests] }
```

- 只有模型或它的服务器出错才会自己再试，最多 `retries` 次。其余的结束都等人（[ADR-0065](../../docs/architecture/m4/adr/0065-where-a-workflow-stands.md)）。
- 等人时没有进程，也没有租约；所以人做完以后要 `continue`（[ADR-0066](../../docs/architecture/m4/adr/0066-driving-a-workflow.md)）。
- 任务有了新的一版，在这个工作流里就停下，要另外开始一个。

几件任务连同先后可以存进资源库，别的项目从它得到草稿（[ADR-0079](../../docs/architecture/m6/adr/0079-several-tasks-and-workflows.md)）。资源里是上面的 `workflow.yaml`，和每件任务一个 `tasks/<名字>.yaml`：

```ts
import { draftTaskSet, lookAtTaskSet, openTaskSet, publishTaskSet } from "studio-core/execution";

const own = { paths: [home, root], user };                                         // 这台机器自己的，不能存进去
const look = await lookAtTaskSet({ studioRoot, store, projectId, tasks: [taskId], own }); // 只看：先后、outside（等着选中以外的）、problems（不能存）、remarks、last
await publishTaskSet({ studioRoot, store, projectId, tasks: [taskId], own, resource: null, resourceId, words: { name, description, version }, tree: look.tree, basis: look.basis }); // 正是看到的那些，否则 PLAN_STALE；可以再发一次
const release = { libraryId, resourceId, version };
const { tasks: held, made } = await openTaskSet({ studioRoot, store, projectId, release }); // 全部查过才给出来；made：这个项目已有的几组草稿
await draftTaskSet({ studioRoot, store, projectId, release, by: "human", apply: true });   // 全部或一件也没有；不放行，不开始
```

命令行是 `workflow keep <任务>…` 和 `workflow use <库 ID>/<资源 ID>@<版本>`，都要项目和 Studio，先看，加 `--apply` 才写。

| 文件 | 内容 |
|---|---|
| `attempts.ts` | 认领、列出、放弃、删除工作树，运行者的三种报告 |
| `attempt-records.ts` | 尝试在数据库里的每一步；`attemptFor` 决定谁能看 |
| `attempt-rules.ts` | 限额怎样分，凭什么说进程已经结束；纯函数 |
| `steps.ts` | outbox 里要在数据库以外做的事，快照 |
| `git.ts` | 怎样运行 Git，一个仓库能不能有工作树，命令前后仓库有什么不同（[ADR-0058](../../docs/architecture/m4/adr/0058-after-a-command.md)） |
| `own-place.ts` | 数据库写的工作树位置，是不是 Studio 自己会选的那个 |
| `work-tree.ts` | 工作树的建立、检查和删除，里面有什么是别处没有的 |
| `runs.ts` | 运行的预览、启动、读取和停止，运行者写下的每一步（[ADR-0052](../../docs/architecture/m4/adr/0052-runs.md)） |
| `runner.ts` | 运行者：从取得租约到最后一句话，限额，听人的停止 |
| `gate.ts`、`gate-rules.ts` | 关卡：哪类操作、哪个文件可以，按真正指向的地方判断（[ADR-0053](../../docs/architecture/m4/adr/0053-the-gate.md)） |
| `command-rules.ts` | 一条命令作为数据，策略，允许、问人还是拒绝，怎样显示；纯函数（[ADR-0056](../../docs/architecture/m4/adr/0056-operations-and-approvals.md)） |
| `operations.ts` | 命令在数据库里的每一步：问、回答、用掉、结束 |
| `commands.ts` | 运行者怎样等人、启动和结束命令，查看留下了什么（[ADR-0057](../../docs/architecture/m4/adr/0057-running-commands.md)） |
| `search.ts` | 给模型用的搜索，模式可以中途打断 |
| `handoff.ts` | 告诉模型的全部文字；纯函数，有版本（[ADR-0054](../../docs/architecture/m4/adr/0054-handoff.md)） |
| `content.ts` | 工作树里究竟有什么，逐个文件读，不信尝试的索引（[ADR-0059](../../docs/architecture/m4/adr/0059-results.md)） |
| `kept-files.ts` | 可以留进资源库的文件：项目文件夹里的，或一个已接受的结果里的，以及 Git 知道的 |
| `results.ts`、`result-records.ts` | 做结果、显示改动；结果在数据库和仓库里怎样保存 |
| `change-rules.ts` | 哪些改动要先看；纯函数（[ADR-0061](../../docs/architecture/m4/adr/0061-what-to-look-at.md)） |
| `checks.ts`、`receipts.ts` | 运行检查；收据，哪一张现在算数（[ADR-0060](../../docs/architecture/m4/adr/0060-checks-and-receipts.md)） |
| `review.ts` | 接受、退回、重新拿来看（[ADR-0062](../../docs/architecture/m4/adr/0062-deciding.md)） |
| `merging.ts` | 合并前预览（[ADR-0063](../../docs/architecture/m4/adr/0063-merge-preview.md)） |
| `task-deletion.ts` | 永久删除任务，放开它的提交 |
| `processes.ts` | 这台机器上有哪些进程，哪些与一次尝试有关，怎样结束它们 |
| `programs.ts` | 唯一启动程序的文件 |
| `reconcile.ts` | 中断之后的核对 |
| `database.ts` | 数据库的定义，怎样与 `deletions.ts` 的日志对齐 |
| `deletions.ts` | `.studio/local/tasks/`：哪些任务被删除 |
| `task-content.ts` | 读写任务的文件，统一的写法，哪些字段是约定 |
| `task-rules.ts` | 状态的表、缺什么、等什么、环、顺序；纯函数 |
| `tasks.ts` | 建立、修改、放行、取消、读取；`taskFor` 决定谁能看和改 |
| `task-sets.ts` | 几件任务作为工作流资源：存、读、生成草稿；`registry/` 唯一给 `execution/` 用全部功能的地方 |
| `copies.ts` | 备份、恢复、升级 |

## 整个 Studio（`src/backup/`）

```ts
import { backupStudio, findBackups, lookAtBackup, restoreStudio } from "studio-core/backup";

const { folder, problems, leftOut } = await backupStudio({ studioRoot, to, signal, onProgress }); // to：任何磁盘上已有的文件夹，在里面新建一个
const { losses, knowsSince } = await lookAtBackup({ backup: folder, beside });                     // 读完全部内容；beside：现在用的 Studio
await restoreStudio({ backup: folder, to: newFolder, beside, isPartly: losses.length > 0 });       // to：还没有的，或空的文件夹
```

备份时别人可以照常写。它是完整的，要看清单的最后一行；没有做完的 `findBackups()` 不列。项目的文件、Pi 的会话和任务的工作树不在里面。恢复不改动已有的任何 Studio。理由见 [M6-ADR-0077](../../docs/architecture/m6/adr/0077-the-whole-studio.md)。

| 文件 | 内容 |
|---|---|
| `inventory.ts` | 什么在备份里、按什么次序，路径认不认识 |
| `list.ts`、`content.ts` | 清单和内容的格式，读写与核对 |
| `check.ts` | 每个发布缺不缺东西；坏了几个文件等于少了什么 |
| `backup.ts`、`restore.ts` | 备份；查看、恢复，接过那以后删除和撤销的 |
| `places.ts`、`record.ts` | 选的文件夹行不行、空间；备份到了哪里的记录 |

`restoreLost({ backup, studioRoot, apply })`（`lost.ts`）只把现在的 Studio 丢了或坏了的发布内容和记录放回去，备份以后写的不动，不是记过摘要的那一份时要先看 `adds`，再给 `digest`；`withDatabaseOf({ backup, name }, work)` 从整个的备份里取出一个数据库。磁盘满了或只读时也能备份，`isNoted` 说 Studio 自己有没有记下。

## 好不好（`src/doctor/`）

```ts
import { commandLine, examineStudio } from "studio-core/doctor";

const { findings, counts, backup } = await examineStudio({ studioRoot, verify, solver, signal, onProgress }); // 只读，什么都不写；别人可以照常写
for (const { rule, severity, name, commands } of findings) commands.map((words) => commandLine(words));      // 每条发现和能粘贴的命令
```

`studioRoot` 可以坏成任何样子。`severity`：`broken` 坏了，`look` 要人处理，`note` 没有害处。要在自己的进程里运行：它会关掉项目锁文件的句柄（见上面的写锁）。理由见 [M6-ADR-0080](../../docs/architecture/m6/adr/0080-is-the-studio-sound.md)。

| 文件 | 内容 |
|---|---|
| `findings.ts` | 有哪几种发现、多严重；命令怎样写成一行 |
| `library.ts`、`databases.ts`、`projects.ts` | 记录和发布；数据库、索引和尝试；项目的文件夹 |
| `remedies.ts` | 上次备份里还有什么；几处共用的办法；没有人用的名字 |
| `doctor.ts` | 按次序看完，每处看两次；磁盘和程序 |

## 命令行

每条命令自己会说明：做什么、怎么写、每个选项是什么、会不会写东西、一个例子。加上 `--help`（或 `-h`）什么都不会运行：

```bash
npm run --silent studio -- --help                # 全部命令，各一行
npm run --silent studio -- project --help        # 一组
npm run --silent studio -- project bind --help   # 一条
```

只有一张表：`scripts/studio-cli.mjs` 里的 `COMMANDS`。写法（`forms`）就是规则，`scripts/command-line.mjs` 从它读命令、列清单、写说明。写错时会说最接近的名字，退出码 2。不看代码的人用的说明是 [docs/studio.md](../../docs/studio.md)。

从一个 Skill 目录到发布，ID 都由命令打印，不用自己编：

```bash
npm run --silent studio -- init --name <名称> --path <根目录>
npm run --silent studio -- source approve new --allow publish,lifecycle --studio <根目录>   # 打印来源 ID 和库 ID
npm run --silent studio -- resource create <Skill 目录> --library <库 ID>                   # 写 resource.yaml 并校验；缺什么会说明
npm run --silent studio -- resource publish <Skill 目录> --studio <根目录> --source <来源 ID>
```

`resource create` 用目录里写明的内容：主入口文件决定类型，名称、说明和许可取自 SKILL.md 开头。没有写明的不猜，会列出要加的选项。已有 `resource.yaml` 时不改。版本、许可、权限和依赖要自己再看一遍。

已经在项目里的文件不必先做成草稿。`resource keep` 先显示会发布什么，照着加上摘要才发布，项目里什么都不写：

```bash
npm run --silent studio -- resource keep <路径>… --project <项目 ID> --studio <根目录>                      # 显示文件、挡着的、缺的，打印摘要
npm run --silent studio -- resource keep <路径>… --project <项目 ID> --studio <根目录> --digest <摘要> --apply
```

加 `--attempt <尝试 ID>` 取的是已接受的结果里的文件，不是文件夹里现在的。`--kind template` 把这些文件做成模板，新项目从它们开始；`resource bundle` 把几样资源存成一个组合包，同样先看再发布。同一处再来一次就是新版本。画面上的“放进资源库”做同样的事。

从发布好的 Skill 到放进项目：

```bash
npm run --silent studio -- project create --root <项目目录> --name <名称> --studio <根目录>        # 打印项目 ID
npm run --silent studio -- registry search <文字> --project <项目 ID> --studio <根目录>           # 打印 <库 ID>/<资源 ID>
npm run --silent studio -- project bind <项目 ID> <库 ID>/<资源 ID> --studio <根目录> --apply     # 不加 --apply 只预览
npm run --silent studio -- resolve <项目 ID> --preview --studio <根目录>                           # 列出会改的文件，打印计划的摘要
npm run --silent studio -- apply <项目 ID> --digest <计划的摘要> --studio <根目录>                  # 照预览做；其间有变化就停下
```

有冲突时，预览和应用都加上选择，预览会打印完整的命令：

```bash
npm run --silent studio -- resolve <项目 ID> --preview --studio <根目录> --keep src/main.gd --replace assets/ui/ --beside assets/hero.png
```

刚克隆的项目先用 `project register` 登记，再预览和应用一次，都加 `--mode frozen`：补齐锁中有而这里没有的，不改变任何版本。换分支或删掉 `.studio/` 之后也一样。

同一个项目的 Git 工作树不用登记，每条命令加上 `--at`，就按那个目录里的锁装配：

```bash
git worktree add ../game-next -b next                                                                          # 在项目目录里
npm run --silent studio -- resolve <项目 ID> --preview --mode frozen --at <工作树> --studio <根目录>
npm run --silent studio -- apply <项目 ID> --digest <计划的摘要> --mode frozen --at <工作树> --studio <根目录>
```

两个工作树互不影响，可以同时应用。`git worktree remove` 会一起删除那里的 `.studio/`，包括 `.studio/replaced/` 中被换下的文件，而且不提醒。

把项目带到另一台机器或另一个 Studio，不需要网络。项目的文件和锁由 Git 带走，导出只含锁中的发布：

```bash
npm run --silent studio -- project export <项目 ID> --to <新目录> --studio <原来的根目录> --preview   # 先看哪些放得进去；去掉 --preview 才写
npm run --silent studio -- project import <目录> --studio <新的根目录>                               # 可以是刚用 init 建好的；加 --preview 只检查
npm run --silent studio -- project register --root <克隆的目录> --adopt --studio <新的根目录>         # 显示 project.yaml 会改的那一行；加 --apply 才改写并登记
npm run --silent studio -- resolve <项目 ID> --preview --mode frozen --studio <新的根目录>
```

许可禁止转发的发布不会放进导出；没有说清楚的默认也不放，你确认可以转发的，用 `--include <库 ID>/<资源 ID>` 逐个加入。缺了什么，导出和导入时都会写明 `INCOMPLETE`。摘要只能发现损坏，不能证明是谁给的：只导入你信任的人给的。导入的来源在这里不能发布；要继续发布那个库，用 `source approve <库 ID> --allow publish` 另批准一个来源。

`resolve` 和 `apply` 要用求解程序：先在 `packages/studio-solver` 运行 `cargo build --locked --release`，或用 `STUDIO_SOLVER_PATH` 指定。没有它时只有 `--mode frozen` 可用。

全部命令：

```bash
npm run --silent studio -- init --name <名称> --path <目录>
npm run --silent studio -- project create --root <已有目录> --name <名称> --studio <根目录>     # 打印项目的 ID
npm run --silent studio -- project register --root <目录> --studio <根目录>                    # 已有 project.yaml，例如刚克隆的
npm run --silent studio -- project list --studio <根目录>                                      # 项目、名字、在不在，和授权
npm run --silent studio -- project grant <读者的项目 ID> --reads <对方的项目 ID> [--expires 2030-01-31T00:00:00Z] --studio <根目录>
npm run --silent studio -- project revoke <授权 ID> --studio <根目录>
npm run --silent studio -- project bind <项目 ID> <库 ID>/<资源 ID> --studio <根目录> [--range <范围>] [--pin | --no-pin] [--feature <名称>]… [--mount <路径>] [--apply]
npm run --silent studio -- project select <项目 ID> <库 ID>/<资源 ID>… --studio <根目录> [--into <库 ID>/<资源 ID>=<目录>]… [--feature <库 ID>/<资源 ID>=<名称>]… [--digest <摘要> --apply]   # 几个一起选：带上什么、哪里不合；加 --apply 一次全部绑定
npm run --silent studio -- project unbind <项目 ID> <库 ID>/<资源 ID> --studio <根目录> [--apply]
npm run --silent studio -- project recover <项目 ID> --studio <根目录>                          # 撤回或收尾被中断的改动
npm run --silent studio -- project register --root <目录> --adopt --studio <根目录> [--apply]    # 别的 Studio 的项目
npm run --silent studio -- project export <项目 ID> --to <新目录> --studio <根目录> [--include <库 ID>/<资源 ID>]… [--preview]
npm run --silent studio -- project import <目录> --studio <根目录> [--preview]
npm run --silent studio -- resolve <项目 ID> --preview --studio <根目录> [--mode install|update|update-all|frozen] [--target <库 ID>/<资源 ID>]… [--keep <路径>]… [--replace <路径>]… [--beside <路径>]…   # --target 只用于 update，必须有
npm run --silent studio -- apply <项目 ID> --digest <计划的摘要> --studio <根目录> [--mode …] [--target …]… [--keep …]… [--replace …]… [--beside …]…   # 选项与预览时相同
npm run --silent studio -- resource keep <路径>… --project <项目 ID> --studio <根目录> [--at <目录>] [--attempt <尝试 ID>] [--new | --target <库 ID>/<资源 ID>] [--kind skill|knowledge|asset|template] [--entry <路径>] [--name <名称>] [--slug <slug>] [--description <说明>] [--license <许可>] [--version <版本>] [--also <路径>]… [--leave-out <路径>]… [--keep-folder | --drop-folder] [--digest <摘要> --apply]
npm run --silent studio -- resource bundle <库 ID>/<资源 ID>… --project <项目 ID> --studio <根目录> [--at <目录>] [--target <库 ID>/<资源 ID>] [--name <名称>] [--description <说明>] [--version <版本>] [--feature <库 ID>/<资源 ID>=<名称>]… [--digest <摘要> --apply]   # 几样存成一个组合包；--target：它的新版本
npm run --silent studio -- resource create <目录> --library <库 ID> [--kind <类型>] [--entry <路径>] [--name <名称>] [--slug <slug>] [--description <说明>]
npm run --silent studio -- resource validate <目录>
npm run --silent studio -- source approve <库 ID，新库写 new> --allow publish,lifecycle --studio <根目录> [--project <项目 ID>]   # 打印来源和库的 ID
npm run --silent studio -- source list --studio <根目录>
npm run --silent studio -- source withdraw <来源 ID> --studio <根目录>
npm run --silent studio -- resource publish <目录> --studio <根目录> --source <来源 ID>         # 加 --preview 只看结果
npm run --silent studio -- resource lifecycle <库 ID>/<资源 ID>@<版本> yanked --studio <根目录> --source <来源 ID> [--reason <文字>]
npm run --silent studio -- registry search [<文字>] --studio <根目录> [--kind <类型>] [--library <库 ID>] [--project <项目 ID>] [--all]
npm run --silent studio -- registry show <库 ID>/<资源 ID>@<版本> --studio <根目录> [--project <项目 ID>]
npm run --silent studio -- registry rebuild [--verify] --studio <根目录>
npm run --silent studio -- session assign <会话文件> --project <项目 ID> --studio <根目录> [--restart] [--apply]   # 打印会话的 ID；移动过的文件和换项目也用它
npm run --silent studio -- session record <会话 ID> --studio <根目录> [--apply]                     # 只记录新的
npm run --silent studio -- session list --studio <根目录> [--project <项目 ID>]
npm run --silent studio -- session show <会话 ID> --studio <根目录> [--project <项目 ID>] [--branch <分支 ID>]
npm run --silent studio -- session text <会话 ID> <条目 ID> --studio <根目录> [--project <项目 ID>]
npm run --silent studio -- session remove <会话 ID> --studio <根目录> [--apply]
npm run --silent studio -- session delete <会话 ID> --studio <根目录> [--apply]                     # 永久删除记录
npm run --silent studio -- session graph <会话> --branch <分支> --studio <根目录>             # 节点和它们的 ID
npm run --silent studio -- session note <会话> --node <节点> --text <文字> --follow-up --studio <根目录> --apply
npm run --silent studio -- session notes <会话> --studio <根目录>
npm run --silent studio -- session plan <会话> --branch <分支> --budget <Token 数> --studio <根目录> [--lock <节点>] [--exclude <节点>]   # 只看，不发送
npm run --silent studio -- session search <文字> --project <项目 ID> --studio <根目录>
npm run --silent studio -- backup --to <文件夹> --studio <根目录>          # 整个 Studio
npm run --silent studio -- restore <备份> [--studio <现在用的>] [--to <新文件夹>] [--partly] [--apply]
npm run --silent studio -- restore <备份> --lost --studio <根目录> [--digest <摘要>] [--apply]      # 只放回丢了的、坏了的内容和记录
npm run --silent studio -- doctor --studio <根目录> [--verify]             # 整个 Studio 好不好、怎么办；只读。退出码 0 好的，1 有要做的，3 有看不了的
npm run --silent studio -- session backup --to <新文件> --studio <根目录>
npm run --silent studio -- session restore <备份> --replaced <新文件> --studio <根目录> [--apply]   # --replaced：放被换下来的数据库
npm run --silent studio -- session upgrade --to <目录> --studio <根目录> [--apply]
npm run --silent studio -- session new-log --studio <根目录> [--apply]                             # 只在 .studio/local/sessions 丢失时用
```

任务和尝试。认领只建工作树；`task run` 才让 Pi 在里面工作，用付费模型会花钱。它可以直接运行验收条件里的命令，别的命令等人回答（[ADR-0047](../../docs/architecture/m4/adr/0047-tasks.md)、[ADR-0049](../../docs/architecture/m4/adr/0049-claims-and-limits.md)、[ADR-0052](../../docs/architecture/m4/adr/0052-runs.md)）：

```bash
npm run --silent studio -- task create --from <文件> --project <项目 ID> --studio <根目录> [--apply]   # 列出全部内容，包括每个命令；打印任务的 ID
npm run --silent studio -- task show <任务 ID> --studio <根目录> [--project <项目 ID>] [--yaml]        # --yaml：现在这一版的文件，改完交给 revise
npm run --silent studio -- task revise <任务 ID> --from <文件> --revision <看到的版本> --studio <根目录> [--project <项目 ID>] [--apply]
npm run --silent studio -- task ready <任务 ID> --revision <看到的版本> --studio <根目录> [--project <项目 ID>] [--apply]    # 放行
npm run --silent studio -- task cancel <任务 ID> --revision <看到的版本> --studio <根目录> [--project <项目 ID>] [--apply]
npm run --silent studio -- task delete <任务 ID> --revision <看到的版本> --studio <根目录> [--apply]   # 永久删除
npm run --silent studio -- task list --studio <根目录> [--project <项目 ID>]
npm run --silent studio -- task order --project <项目 ID> --studio <根目录>                          # 现在能开始的，和各自在等什么
npm run --silent studio -- task claim --project <项目 ID> --studio <根目录> [--commit <提交>] [--unmerged] [--apply]   # 下一件；先列出没有带过去的文件
npm run --silent studio -- task claim <任务 ID> --revision <看到的版本> --studio <根目录> [--project <项目 ID>] [--commit <提交>] [--unmerged] [--apply]
npm run --silent studio -- task attempts --studio <根目录> [--project <项目 ID>]                       # 正在进行的和以前的，工作树在哪里
npm run --silent studio -- task attempt <尝试 ID> --studio <根目录> [--project <项目 ID>]              # 从什么开始，什么没有记录
npm run --silent studio -- task run <尝试 ID> --model <提供方>/<模型> --studio <根目录> [--project <项目 ID>] [--apply]   # 先列出会告诉 Pi 的全部文字；加 --apply 才开始，命令结束后它继续
npm run --silent studio -- task show-run <尝试 ID> --studio <根目录> [--project <项目 ID>]             # 发生了什么，用了多少，会话在哪里
npm run --silent studio -- task approvals --studio <根目录> [--project <项目 ID>]                       # 哪些命令在等回答
npm run --silent studio -- task approval <操作 ID> --studio <根目录> [--project <项目 ID>]              # 一条命令的全部，和怎样回答
npm run --silent studio -- task answer <操作 ID> --digest <摘要> (--yes | --yes-for-run | --no) --studio <根目录> [--note <给 Pi 的一句话>] [--project <项目 ID>] [--apply]
npm run --silent studio -- task take-back <操作 ID> --studio <根目录> [--project <项目 ID>] [--apply]    # 收回 --yes-for-run
npm run --silent studio -- task stop <尝试 ID> --studio <根目录> [--project <项目 ID>] [--apply]
npm run --silent studio -- task collect <尝试 ID> --studio <根目录> [--project <项目 ID>] [--apply]      # 把做好的固定成一份结果，打印它的摘要
npm run --silent studio -- task changes <尝试 ID> --studio <根目录> [--project <项目 ID>] [--file <路径>]
npm run --silent studio -- task check <尝试 ID> --digest <摘要> --studio <根目录> [--criterion <短名>]... [--project <项目 ID>] [--apply]   # 先列出命令；加 --apply 才运行
npm run --silent studio -- task judge <尝试 ID> --digest <摘要> --criterion <短名> (--passed | --failed) --studio <根目录> [--note <文字>] [--project <项目 ID>] [--apply]
npm run --silent studio -- task review <尝试 ID> --studio <根目录> [--criterion <短名>] [--project <项目 ID>]   # 还差什么；--criterion：这一条的每张收据和输出
npm run --silent studio -- task accept <尝试 ID> --revision <看到的版本> --digest <摘要> --studio <根目录> [--project <项目 ID>] [--apply]
npm run --silent studio -- task send-back <尝试 ID> --revision <看到的版本> --note <要改什么> --studio <根目录> [--digest <摘要>] [--go-on] [--project <项目 ID>] [--apply]
npm run --silent studio -- task take-up <尝试 ID> --revision <看到的版本> --digest <摘要> --studio <根目录> [--project <项目 ID>] [--apply]
npm run --silent studio -- task merge-preview <尝试 ID> --studio <根目录> [--project <项目 ID>]          # 合得上吗，和给你运行的 Git 命令
npm run --silent studio -- task give-up <尝试 ID> --studio <根目录> [--project <项目 ID>] [--processes-gone] [--apply]
npm run --silent studio -- task reconcile --studio <根目录> [--apply]                                  # 崩溃、重启或恢复旧备份之后
npm run --silent studio -- task remove-tree <尝试 ID> --studio <根目录> [--discard] [--apply]
npm run --silent studio -- task backup --to <新文件> --studio <根目录>
npm run --silent studio -- task restore <备份> --replaced <新文件> --studio <根目录> [--apply]
npm run --silent studio -- task upgrade --to <目录> --studio <根目录> [--apply]
npm run --silent studio -- task new-log --studio <根目录> [--apply]                                 # 只在 .studio/local/tasks 丢失时用
```

都可以加 `--json`。`project bind`、`select`、`unbind`、`recover`、`export`、`resolve` 和 `apply` 都可以加 `--at <目录>`，用那个目录里的项目文件，而不是登记的位置。相对路径从本目录算起。`--studio` 必须是用 `init` 建好的目录，也就是里面有 `studio.yaml`。检索默认只看 `published` 和 `deprecated`，`--all` 看全部状态。`revoked` 不能恢复，必须另加 `--irreversible`；别的状态不能加。改变已有来源的许可，用 `source approve` 加 `--source`。

`source approve` 加 `--project`，库就是这个项目私有的，否则所有项目共享，以后不能改。`registry search` 和 `registry show` 加 `--project`，看到的就是这个项目能看到的；不加时看到全部。

`project bind` 不写 `--range` 时，用 `^` 加上现在会选的最好版本。`asset` 必须有 `--mount`，也就是它在项目中的目录；`template` 可以有；其他类型不能有。

| 退出码 | 含义 |
|---|---|
| 0 | 完成，或本来就是这样；草稿有效，发布会成功；解析成功，而且可以应用 |
| 1 | 草稿无效，目录里的信息不够生成草稿，或与已有的内容冲突，例如内容不同、发布已撤销、已经是 Studio 或项目、已有 `resource.yaml`；已证明解析不了，或锁与项目不符；`project.yaml` 不能由命令修改；项目的文件有冲突，对冲突的选择不合适，或 `mount` 放不下；导出的目标已经存在，或 `--include` 不合适；会话文件接不上已经记录的内容；任务的文件无效，还不能放行，依赖成环，这一步不允许，或已经有了新的一版；现在不能认领，仓库不能有工作树，尝试不能放弃或运行，或工作树里还有别处没有的东西；`task check` 有没通过的，`task collect` 做不成结果，`task accept` 不能接受，`task merge-preview` 有冲突 |
| 2 | 命令写错 |
| 3 | 没有许可，或得不到完整的结论；输出说明原因，例如目录不存在、记录损坏、功能不支持。检索和重建时有内容读不到也是 3，读到的照常打印。来源不完整、没有求解程序时，能不能解析还不知道，也是 3。`apply` 发现与预览不同，或项目有没结束的改动，也是 3。导出的目录损坏或不合规则也是 3；不完整的导出是 0。`task reconcile` 还有要人决定、没做完或看不了的，也是 3；`task run` 没有开始，`task stop` 不能确认已经停下，或 `task check` 没有全部运行完，也是 3 |

## 开发

```bash
npm test          # 在本目录；根目录的 npm test 也会运行这些测试
npm run test:solver  # 构建 Rust 求解程序，运行全部求解测试，不允许跳过；需要 cargo，可用 CARGO=<路径> 指定
node --experimental-strip-types scripts/resolver-random.mjs [个数] [种子]  # 更多随机对照，默认约一分钟
node --experimental-strip-types scripts/resolver-measure.mjs               # 规模测量
node --no-warnings --experimental-strip-types scripts/context-replay.mjs   # 重算语料的计划，与记录的比较；compare --all 与简单的办法比较；--corpus test/fixtures/replay-2 换成第二组
node --no-warnings --experimental-strip-types scripts/old-studios.mjs [阶段]        # 用当时的代码重做 test/fixtures/old；back [阶段]：让当时的程序再打开现在的程序用过的
node scripts/clean-checkout.mjs  # 只用 git 会收录的文件，在临时目录里跑两个包的测试
npm run generate  # 改了 schema 后更新 protocol.v1.schema.json
```

- 源码由 Node 直接运行，只能用可擦除的 TypeScript 语法。
- 包内引用写 `#protocol/<文件>.ts` 、`#storage/<文件>.ts`、`#resolver/<文件>.ts`、`#registry/<文件>.ts`、`#project/<文件>.ts`、`#context/<文件>.ts`、`#execution/<文件>.ts` 或 `#backup/<文件>.ts`，后七种只能在自己的目录里用，例外只有这些：backup 可以用 registry、context 和 execution 的全部，以及 `#storage/index.ts` 和 `#storage/files.ts`；registry 可以用 `#storage/files.ts` 和 `#resolver/types.ts`，`registry-index.ts` 可以用 `#storage/index.ts`；project 可以用 registry、`#storage/files.ts`，以及 resolver 中除 `process.ts`、`index.ts` 以外的文件，其中 `write-lock.ts` 可以用 `#storage/index.ts`；context 可以用 `#storage/files.ts` 和 `#storage/search-text.ts`，以及 registry 的 `projects.ts`、`studio.ts` 和 `numbered-log.ts`，其中 `database.ts` 和 `copies.ts` 可以用 `#storage/index.ts`；execution 可以用 `#storage/files.ts` 和同样三个 registry 文件，其中 `database.ts` 和 `copies.ts` 可以用 `#storage/index.ts`，`git.ts`、`work-tree.ts` 和 `steps.ts` 可以用 project 的 `apply.ts`、`files.ts` 和 `records.ts`，`attempts.ts`、`reconcile.ts`、`results.ts`、`checks.ts` 和 `task-deletion.ts` 可以用它的 `write-lock.ts`，`results.ts` 还可以用它的 `files.ts`，`runs.ts` 可以用它的 `applied-skills.ts`。此外只能引用 Node 内置模块、typebox、semver、js-yaml；`test/boundary.test.mjs` 会检查。
- 没有构建求解程序时，需要它的测试会跳过并写明原因。
- `test/fixtures/ranges.json` 是按 node-semver 文档手写的，不要用程序的输出去更新它。
- 随机测试的种子在 `test/fixtures/seed.json`，失败时会打印；用 `STUDIO_TEST_SEED=<数>` 换一个。
- `test/fixtures/sqlite/` 中检索语料的预期结果先于测量写定，不要按结果去改它。
- `test/fixtures/canonical/digests.json` 是在包外算出的金标，不要用本包的输出去更新它。`test/fixtures/registry/golden.json` 也是，由同目录的 `golden.py` 生成。
- `test/fixtures/replay/` 和 `replay-2/`（[ADR-0046](../../docs/architecture/m3/adr/0046-choosing-with-little-room.md)）的约定各写在自己的 `manifest.yaml`，先于比较写定；改了语料或约定，都要在它的 `changes` 里写原因。`plans.json` 由脚本记录。
- `test/fixtures/old/` 是以前各阶段的程序真正写出的 Studio（[M6-ADR-0082](../../docs/architecture/m6/adr/0082-studios-of-then.md)）。测试失败时不要重做它，那说明现在的程序读不对别人手里的数据。怎样换回以前的程序，见[退回以前的程序](../../docs/architecture/m6/going-back.md)。
- 新的 `ContentStore` 要通过 `test/support/content-store-contract.mjs`。
