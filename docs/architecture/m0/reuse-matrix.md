# ST-002 复用矩阵

日期：2026-12-23，提交 `56b6f5b3`。依据是源码与测试，不是 README。
“复用”指直接调用；“改造”指借用做法、在 Studio 内另写；“不用”指不进入 Studio。

## 1. Pi 与 Pi Web

| 组件 | 决定 | 用什么 | 原因与限制 |
|---|---|---|---|
| SDK `parseSessionEntries`、`SessionManager.inMemory`、`getBranch` | 复用（Pi adapter） | 解析与分支计算 | 不写文件。须自查不完整末行，M0 只接受 v3（见 ADR-0002） |
| `lib/session-reader.ts:openSessionManager` | 不用 | — | 会改写部分文件，见 `host-capabilities.md` 第 2 节 |
| `lib/session-reader.ts:buildSessionContext` | 不用 | — | 为界面展示而设，带分页和裁剪；Studio 需要原始条目 |
| `lib/agent-event-stream.ts` 与 events 路由 | 不用于入库 | 仅供将来界面实时显示 | 没有事件 ID，会丢 delta，订阅会启动会话 |
| `lib/rpc-manager.ts:startRpcSession` | M0 不用 | M3 再评估 | 会写原生会话；Studio 不重写 Pi 的循环 |
| Pi 扩展钩子 | M0 不用 | M3 的观察与工具策略 | 上下文类钩子出错即放行，见第 5 节 |
| `lib/worktree.ts` | M2 时复用 | 列出、创建、删除 | 缺基准提交、租约与 fence，由 Studio Workspace 层补 |
| `lib/project-trust.ts` | 复用结论，不复用语义 | 读取信任状态 | 信任不等于授权，不能映射成 Grant |
| `lib/path-security.ts` | 改造 | 已存在路径的真实路径检查思路 | 缺 NUL、保留名、NFC、大小写撞名检查，ST-003C 另写 |
| `lib/atomic-file.ts:writePrivateFileAtomicSync` | 改造 | 临时文件、刷盘、改名 | core 不能引用 `@/lib`；CAS 还需“目标已存在时不覆盖” |
| `lib/key-serializer.ts:serializeByKey` | 改造 | 按键串行 | 只在进程内有效，不能代替数据库 CAS |
| `lib/session-ui-state.ts` | 改造 | 文件锁、revision、损坏时另存 | 做法合适，数据属于侧边栏 |
| `lib/project-identity.ts:projectIdentityKey` | 只作线索 | 提示可能的项目对应关系 | 由路径得出，不是稳定 ID |
| `lib/workspace-settings.ts`、`workspace-memory.ts` | 不用 | — | 这里的 workspace 是文件夹偏好，与 Studio Workspace 同名不同义 |

## 2. Pi Book Atlas

| 组件 | 决定 | 原因与限制 |
|---|---|---|
| 知识库数据（书、节点、标签、关系、来源） | 经 adapter 引用，Atlas 是权威 | Studio 只存引用，不复制图 |
| `core/pack.ts:exportPack` | 复用，首选读取方式 | 有格式标识与版本号；导出须由持有锁的进程执行 |
| `core/store.ts:applyPatch` | 复用，将来写回 Atlas 的唯一入口 | 已有版本检查、幂等、引用校验 |
| `core/store.ts:AtlasStore.open` | adapter 不直接调用 | 会取锁并恢复；在 Pi Web 进程内应共用已打开的实例 |
| `core/storage.ts:commit/recover` | 改造（M2 参考） | 重做日志可借鉴；没有写前摘要检查、路径校验、回滚与冲突状态，不能直接当 Materializer |
| `core/search.ts:tokenize` | 作为 ST-004A 对照 | 中文单字加双字切分，全内存；用来比较 FTS5 中文检索 |
| `core/frontmatter.ts` | 不用 | 规范化 BOM 与换行，破坏字节偏移；没有深度与别名限制 |
| `core/store.ts:hashPayload` | 不用 | 不是 RFC 8785 JCS |
| `core/conversations.ts:ConversationLog` | 不用 | 自动记录对话，含主机名与目录；摘要截短为 16 位十六进制 |
| ID 与 schema（`book-`、snake_case） | 只在 adapter 映射 | 与 Studio 的前缀、UUID、lowerCamelCase 不同 |
| `components/atlas/*` 画布与布局 | M5 再评估 | M0 不做界面 |

## 3. 第三方依赖

| 依赖 | 决定 | 原因 |
|---|---|---|
| typebox 1.3.27 | 复用 | 唯一 schema 来源的首选；自带 `typebox/compile`，先验证它，再决定要不要 AJV |
| semver 7.8.5 | 复用 | 范围语义与 ST-005 金标 |
| js-yaml 5.4.3 | 改造使用 | 实测 `JSON_SCHEMA` 拒绝重复键和自定义 tag，但**接受 alias**。`parseEvents` 会给出 alias 事件，可先扫描再加载；深度与体积上限需自己加 |
| proper-lockfile 4.1.2 | 暂不用 | 数据库锁不需要；M2 文件事务再定 |
| `node:sqlite` | ST-004A 首选候选 | 无原生模块 ABI 问题；FTS5、WAL、备份与 Node 22.19 都待测 |
| ajv、yaml | 不引入 | 仅嵌套存在；现有依赖先行 |
| Rust PubGrub 0.4.0 | 复用 | 作为独立程序运行，只处理编号；许可 MPL-2.0（[ADR-0014](adr/0014-rust-pubgrub-solver.md)） |
| XState、Graphology、React Flow、fast-check | 不引入 | M0 没有用到 |
| ContextScope | 只参考设计 | 没有代码。其文档用 UTF-16 偏移，Studio 用 UTF-8 字节，不能直接互换 |
