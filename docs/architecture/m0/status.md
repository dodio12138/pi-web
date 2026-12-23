# Studio M0 状态

更新：2026-12-23。分支 `feat/studio-m0`，基于 `56b6f5b3`。第一批（ST-001A、ST-001B、ST-002）已提交为 `76624f89`。第二批（ST-003A 至 D）经一次退回修正后通过主管审计。
第三批（ST-004A、ST-004B）经审计退回四处，修正后通过复审：主管在 Node 25.8.2 与 22.19.0 上各重跑全量（3563 项、3562 通过、1 跳过），`tsc` 与 lint 退出码 0，另以仓库外脚本做了绕过句柄限制和随机强制结束的测试。
PASS 表示主管已对照源码和日志审计；RUNNING 表示由执行者自测。第一批审计重跑了会话历史与 SSE 两组测试（149/149），另补充一项实测：会话中间行损坏会让祖先静默消失。全量基线采用执行者的日志，未重跑。第二批审计退回三处（非纯数字写法的大整数、硬链接、双向控制符），修正后主管在 Node 25.8.2 与 22.19.0 上各重跑全量测试：均为 3494 项、3493 通过、1 跳过；`tsc` 与 lint 退出码 0。

## 任务

| Task | 状态 | 提交/文件 | 测试命令与 exit code | 证据/风险 | 下一步 |
|---|---|---|---|---|---|
| ST-001A | PASS（主管审计） | 本批提交；[repo-baseline.md](repo-baseline.md) | `npm test` 0（3414 通过、1 跳过）；`tsc --noEmit` 0；`npm run lint` 0 | 使用临时 `HOME`；只在 Node 25.8.2 上测过 | 已完成 |
| ST-001B | PASS（主管审计） | 本批提交；[host-capabilities.md](host-capabilities.md) | 8 组现有测试均为 0（357 项通过）；3 个探针脚本均为 0 | 探针未入库；结论只对 Pi 1.5.0 成立 | 已完成 |
| ST-002 | PASS（主管审计） | 本批提交；[ADR-0001](adr/0001-package-and-adapter-boundary.md)、[0002](adr/0002-ownership-and-authority.md)、[0003](adr/0003-feature-flags.md)、[reuse-matrix.md](reuse-matrix.md) | 无代码，NOT RUN | ADR 均为 Accepted；边界测试已在第二批加入（`packages/studio-core/test/boundary.test.mjs`） | 已完成 |
| ST-003A | PASS（主管审计） | 本批提交；[ADR-0004](adr/0004-schema-source-and-ids.md)、[0005](adr/0005-schema-version-and-errors.md)；`packages/studio-core/` | `test/protocol.test.mjs`、`access.test.mjs`（开关）、`boundary.test.mjs`；命令与结果见下 | 迁移只有判定规则，没有迁移器；包内引用用 `#protocol/*.ts`，原因见 ADR-0004 | 已完成 |
| ST-003B | PASS（主管审计） | 本批提交；[ADR-0006](adr/0006-canonical-form-and-digests.md) | `test/digest.test.mjs`；命令与结果见下 | RFC 8785 样例与附录 B 全部通过，摘要与包外 Python 金标一致；没有跑一亿数值测试集 | 已完成 |
| ST-003C | PASS（主管审计） | 本批提交；[ADR-0007](adr/0007-safe-paths-and-strict-decoding.md)、[0008](adr/0008-source-span.md) | `test/path.test.mjs`、`decode.test.mjs`、`spans.test.mjs`；命令与结果见下 | 只在 macOS 上运行；Linux NOT RUN，Windows 直接返回不支持；检查与写入之间的时间差留给 M2；硬链接默认可读，M1 导入须打开 `refuseHardLinks` | 已完成 |
| ST-003D | PASS（主管审计） | 本批提交；[ADR-0009](adr/0009-resources-locks-scopes-events.md) | `test/lock.test.mjs`、`access.test.mjs`、`protocol.test.mjs`；命令与结果见下 | 事件必须有 `runId` 和 `projectId`，未归类会话尚无法表示（ST-006） | 已完成 |
| ST-004A | PASS（主管审计） | 本批提交；[ADR-0010](adr/0010-sqlite-driver-and-transactions.md)、[0011](adr/0011-migrations-backup-and-rebuild.md)、[0012](adr/0012-chinese-full-text-search.md)、[0013](adr/0013-dependency-primary-key.md)；`packages/studio-core/src/storage/` | `test/storage-connection.test.mjs`、`storage-migration`、`storage-transaction`、`storage-backup`、`storage-search`；命令与结果见“第三批” | Node 22.19.0 自带的 SQLite 有罕见的 WAL 损坏缺陷；只在 macOS 上运行；断电、网络盘、真实写满磁盘 NOT RUN | 已完成 |
| ST-004B | PASS（主管审计） | 本批提交；`test/docs.test.mjs`、`test/boundary.test.mjs`、`scripts/clean-checkout.mjs`、`test/fixtures/seed.json` | 干净副本中 `node scripts/clean-checkout.mjs`：两个 Node 版本均为 0 | `ci.yml` 未改；它在 Node 22.19.0 上运行根目录 `npm test`，已包含新测试；推送 `custom` 仍不触发 CI；Linux NOT RUN | 已完成 |
| ST-005 | TODO | — | NOT RUN | 没有 Rust 工具链，安装需用户同意 | 可在 ST-002 后开始 |
| ST-006 | TODO | — | NOT RUN | 须把探针断言写成正式 fixture | 可在 ST-002 后开始 |
| ST-007 | TODO | — | NOT RUN | — | 其余任务全部完成后 |

### 第二批的运行结果

Node 25.8.2，macOS，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`。下表是审计修正之后的结果；根目录测试、`tsc`、lint 同时运行。

| 命令 | 退出码 | 结果 |
|---|---|---|
| `npm test`（在 `packages/studio-core`） | 0 | 79 项全部通过 |
| `npm test`（根目录） | 0 | 3494 项：3493 通过，0 失败，1 跳过；比基线多出的正是这 79 项 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 0 | 无输出 |
| `npm run lint` | 0 | 无警告、无错误 |

审计修正（回归测试在修正前均失败）：

| 问题 | 修正 | 测试 |
|---|---|---|
| `9007199254740993.0`、`…e0`、`90071992547409930e-1` 等写法的整数被悄悄改变 | 按读出的数值判断，超出安全范围一律拒绝，与写法无关 | `decode.test.mjs` |
| 根目录内的硬链接可读到根外文件，且没有说明 | 默认允许；`refuseHardLinks` 可拒绝，M1 导入不可信包时必须打开 | `path.test.mjs` |
| 路径接受双向文本控制符 | 拒绝；ZWJ、ZWNJ 仍合法 | `path.test.mjs` |

修正后第一次同时运行没有通过：`tsc` 报 `1n` 字面量不可用（已改）；`HOME` 路径含 `..` 使一项测试失败（运行方式的问题）；`lib/session-membership.integration.test.mjs` 在删除临时目录时报 `ENOTEMPTY`。最后一项在随后的全量运行和三次单独运行中都通过，疑为负载下的清理竞争，原因未确认，没有改动该测试。

Node 22.19.0：主管用临时目录中的官方版本（校验和已核对）重跑通过，见上。Linux、Windows：NOT RUN。

### 第三批的运行结果

macOS，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`。两次全量测试、`tsc`、lint 同时运行，测试并发为 7。下表是审计修正之后的结果。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| 根目录全量测试（`npm test` 的同一组文件） | 22.19.0 | 0 | 3563 项：3562 通过，0 失败，1 跳过；221 秒 |
| 根目录全量测试（同上） | 25.8.2 | 0 | 3563 项：3562 通过，0 失败，1 跳过；223 秒 |
| `node packages/studio-core/scripts/clean-checkout.mjs` | 22.19.0、25.8.2 | 0 | 各 148 项全部通过 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | 0 | 无输出 |
| `npm run lint` | 25.8.2 | 0 | 无警告、无错误 |

- 新增 69 项测试，都在 `packages/studio-core/test/`。随机测试的种子是 20261223。
- 逐一破坏实现中的 29 处规则，27 处立即被测试发现；另外 2 处（抢占时不比较 `stateVersion`、备份仍是 WAL 模式）原先没有被发现，补充断言后已能发现。
- 审计修正后又破坏 15 处新规则，14 处立即被发现；“只读模式无法关闭时关闭连接”没有，补充断言后已能发现。原有的 28 处重跑仍能发现，第 29 处（历史校验和）改了写法，算在新的 15 处里。
- 两个 Node 版本的行为差别：SQLite 版本不同；Node 22 会打印 ExperimentalWarning；WAL 缺陷只影响 22.19.0。检索结果相同。

审计修正：

| 问题 | 修正 | 测试 |
|---|---|---|
| 句柄能运行 `COMMIT`、`PRAGMA`，使回滚失效、读取时写入，甚至让数据库打不开 | 句柄按开头的词放行，只能操作行，`populate` 相同；读取期间由 SQLite 的 `query_only` 拒绝写入；写事务提交前检查迁移历史 | `storage-transaction.test.mjs` |
| 一次传入多条语句时，只执行第一条而不提示 | 只接受一条；参数个数不符也拒绝 | `storage-connection.test.mjs` |
| 迁移可以删改自己的历史并提交 | 迁移和重建提交前，做与打开时相同的历史检查 | `storage-migration.test.mjs` |
| 查 `C++`、`C#` 会返回所有含单独 `c` 的文档 | 不改分词，记为已知误报；M1 对候选原文逐字核对（ADR-0012 决策第 6 条） | `storage-search.test.mjs` 固定现状 |

## 待决问题

| ID | 当前状态 | 已知 | 还缺 |
|---|---|---|---|
| Q-01 schema、YAML、ID、摘要、SourceSpan | 已决 | ADR-0004 至 0008（Accepted），已有实现、金标与反例 | — |
| Q-02 SQLite | 已决 | 用 `node:sqlite`；两个 Node 版本都实测了 WAL、并发、迁移、备份恢复和中文检索（ADR-0010 至 0012） | 最低 Node 版本（见“需要决定”第 5 条）；Linux、网络盘、断电 |
| Q-03 求解器 | 未决 | semver 可用；没有 Rust | ST-005 |
| Q-04 Pi 钩子、来源 ID、取消、请求观察 | 大部分已答 | 见 [host-capabilities.md](host-capabilities.md) 第 2 至 8 节 | 其他模型协议、自动压缩、Pi 新版本；ST-006 正式 fixture |
| Q-05 Atlas 复用与归属 | 方案已接受 | Atlas 保持权威，Studio 只存引用（ADR-0002） | 映射的实现与测试 |
| Q-06 项目与会话的稳定身份 | 方案已接受 | 现有 `projectKey` 由路径得出；改用显式映射，否则未归类（ADR-0002） | 映射的存储格式（M1） |
| Q-07 平台与隔离 | 部分 | 本机 macOS Intel；宿主只能算 Trusted Local；安全路径检查只对 macOS、Linux 开放（ADR-0007） | Linux、Windows；沙箱属后续阶段 |
| Q-08 性能与研究对照 | 未决 | 有一组小型中文检索对照（22 篇、54 个查询）和一次索引大小的粗测（ADR-0012），都不是性能基线 | 规范建议的 500 资源、2,000 发布、10,000 节点测试；ST-005、006 的 fixture |

## 规范与代码、规范内部的矛盾

这里记录矛盾；“处理”是负责解决的任务或已提出的方案。

| ID | 矛盾 | 处理 |
|---|---|---|
| C-01 | 规范 ID 前缀为 `studio_`，示例写 `stu_levy`；正式 ID 要 UUID，示例是短 ID | ADR-0004：用 `studio_`，`stu_` 与短 ID 无效 |
| C-02 | 第 5.3 节的 Span 用 `sourceVersion` 加 `quoteHash`，第 15 章接口用 `sourceRevision` 且没有 `quoteHash` | ADR-0008：合为一种结构 |
| C-03 | ContextScope 文档用 UTF-16 偏移，规范用 UTF-8 字节，Atlas 只定位到消息 | ADR-0008：统一用解码后文本的 UTF-8 字节，并提供 UTF-16 转换；Atlas 映射留给 ST-006 |
| C-04 | 错误码与状态名不一致：第 5.4 节 `UNSATISFIABLE`、`RECONCILIATION_REQUIRED`，第 9.3 节 `VERSION_UNSAT`，第 20 章 `NEEDS_RECONCILIATION` | ADR-0005：全部名字对应到一张表 |
| C-05 | `dependencies` 表的主键在第 8.3 节是 `dependency_id`，在第 23.1 节是 `releaseId + ord` | ADR-0013：用 `(from_revision, ord)`，`ord` 按规范化顺序 |
| C-06 | 第 13.1 节假设有 `hostEventId` 且可续传，Pi Web 的 SSE 两者都没有 | ST-006；ADR-0002 已提方案 |
| C-07 | `HostCapabilities` 每项只有一个值，实际能力随会话类型、扩展与请求种类变化 | ST-006 或修订规范 |
| C-08 | 要求只读导入，而宿主现有的打开与订阅路径都可能写文件 | ST-006；ADR-0002 已提方案 |
| C-09 | 规范的多包布局与计划的单包不一致 | ADR-0001 已提方案 |
| C-10 | 规范把 ADR 放 `docs/adr`，计划放 `m0/adr`；前者已被上游编号占用 | ADR-0001 已提方案 |
| C-11 | 计划以 Node 22.19 为准，本机只有 25.8.2 | 用户已同意；22.19.0 放在仓库外的临时目录 |

## 需要用户或主管决定

1. ADR-0001 至 0003 已由主管接受，M0 验收时由用户最终确认；ADR-0010 至 0013 待主管审计。
2. 是否允许下载 Node 22.19（影响 ST-004A）：用户已同意，已下载。
3. Rust：主管暂定不安装，ST-005 采用 TypeScript 完整求解加独立校验器，并写替代 ADR；用户可在 ST-005 开始前改变。
4. 上游：主管暂定 M0 期间不合并，结论只适用于 Pi 1.5.0；用户可改变。
5. 最低 Node 版本，请用户在 M0 验收时决定：建议在 M1 存放权威数据之前提高到 **22.22.3**，它是 Node 22 中第一个自带已修复 SQLite（3.51.3）的版本；使用 24 时为 24.15.0。22.19.0 自带的 3.50.4 有罕见的 WAL 损坏缺陷，SQLite 官方不视为紧急问题（ADR-0010）。这会改动 `package.json` 与 CI。M0 不受影响。
6. CI 触发：建议在 `ci.yml` 的 `push.branches` 中加入 `custom`。未改动。

## 恢复入口

先核对 `git status`、分支与 HEAD，再看本表第一个未通过的任务。之后是 ST-005 与 ST-006。
