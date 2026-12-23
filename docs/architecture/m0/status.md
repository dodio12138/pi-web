# Studio M0 状态

更新：2026-12-23。分支 `feat/studio-m0`，基于 `56b6f5b3`。第一批（ST-001A、ST-001B、ST-002）已提交为 `76624f89`。第二批（ST-003A 至 D）经一次退回修正后通过主管审计。
第三批（ST-004A、ST-004B）经审计退回四处，修正后通过复审：主管在 Node 25.8.2 与 22.19.0 上各重跑全量（3563 项、3562 通过、1 跳过），`tsc` 与 lint 退出码 0，另以仓库外脚本做了绕过句柄限制和随机强制结束的测试。第四批（ST-005）通过审计：主管在 Node 25.8.2 与 22.22.3 上各重跑全量（3604 项、3603 通过、1 跳过），`tsc`、lint 与 `npm run test:solver`（39 通过、0 跳过）退出码 0；另用仓库外自写的穷举程序对照 4,541 次求解和 11,034 次锁校验，没有不一致。第五批（ST-006）通过审计：主管在 Node 25.8.2 与 22.22.3 上各重跑全量（3691 项、3690 通过、1 跳过），`tsc` 与 lint 退出码 0；另用仓库外自写的程序随机损坏会话文件，在 38 万次读取分支中历史要么与原来一致、要么报错，引用、事件去重、边写边读也没有发现错误。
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
| ST-003D | PASS（主管审计） | 本批提交；[ADR-0009](adr/0009-resources-locks-scopes-events.md) | `test/lock.test.mjs`、`access.test.mjs`、`protocol.test.mjs`；命令与结果见下 | 事件的 `runId`、`projectId` 后来改为可选，见 ADR-0018 | 已完成 |
| ST-004A | PASS（主管审计） | 本批提交；[ADR-0010](adr/0010-sqlite-driver-and-transactions.md)、[0011](adr/0011-migrations-backup-and-rebuild.md)、[0012](adr/0012-chinese-full-text-search.md)、[0013](adr/0013-dependency-primary-key.md)；`packages/studio-core/src/storage/` | `test/storage-connection.test.mjs`、`storage-migration`、`storage-transaction`、`storage-backup`、`storage-search`；命令与结果见“第三批” | Node 22.19.0 自带的 SQLite 有罕见的 WAL 损坏缺陷；只在 macOS 上运行；断电、网络盘、真实写满磁盘 NOT RUN | 已完成 |
| ST-004B | PASS（主管审计） | 本批提交；`test/docs.test.mjs`、`test/boundary.test.mjs`、`scripts/clean-checkout.mjs`、`test/fixtures/seed.json` | 干净副本中 `node scripts/clean-checkout.mjs`：两个 Node 版本均为 0 | `ci.yml` 未改；它在 Node 22.19.0 上运行根目录 `npm test`，已包含新测试；推送 `custom` 仍不触发 CI；Linux NOT RUN | 已完成 |
| ST-005 | PASS（主管审计） | 本批提交；[ADR-0014](adr/0014-rust-pubgrub-solver.md)、[0015](adr/0015-resolver-semantics.md)；`packages/studio-solver/`、`packages/studio-core/src/resolver/` | `npm run test:solver`（在 `packages/studio-core`）；命令与结果见“第四批” | 直接采用 Rust PubGrub 0.4.0；没有预编译程序，分发方式已定为 npm 可选依赖包，尚未构建；挂载冲突未检查；Linux、Windows NOT RUN | 已完成 |
| ST-006 | PASS（主管审计） | 本批提交；[ADR-0016](adr/0016-read-only-session-import.md)、[0017](adr/0017-session-source-references.md)、[0018](adr/0018-session-events.md)、[0019](adr/0019-host-capabilities-and-observation.md)；`packages/studio-adapter-pi/`，`packages/studio-core/` 的 `events.ts`、`host.ts` | 命令与结果见“第五批” | 改了事件协议（`runId`、`projectId`、`branchId` 可选）；写入方停在改写中途时无法察觉；只对 Pi 1.5.0 成立 | 已完成 |
| ST-007 | PASS（用户 2026-12-23 接受） | 含本行的提交；[test-report.md](test-report.md)、[acceptance.md](acceptance.md) | 全量测试（两个 Node）、`tsc`、lint、干净副本、`test:solver` 均为 0 | 16 个验收编号全部通过；Linux、Windows、真实模型 NOT RUN | 合并上游，之后是 ST-101 |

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

### 第四批的运行结果

macOS，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`。最低 Node 已由主管提高到 22.22.3。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| 根目录全量测试（`npm test` 的同一组文件，并发 7） | 22.22.3 | 0 | 3604 项：3603 通过，0 失败，1 跳过；286 秒 |
| 根目录全量测试（同上） | 25.8.2 | 0 | 3604 项：3603 通过，0 失败，1 跳过；291 秒 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | 0 | 无输出 |
| `npm run lint` | 25.8.2 | 0 | 无警告、无错误 |
| `npm run test:solver`（fmt、clippy、`cargo test`、构建、求解测试） | 22.22.3、25.8.2 | 0 | Rust 7 项通过；求解测试 39 项通过，0 跳过 |
| `node packages/studio-core/scripts/clean-checkout.mjs`（没有求解程序） | 22.22.3、25.8.2 | 0 | 各 189 项：169 通过，20 跳过 |

前四行同时运行，当时求解程序已构建；cargo 的构建没有与它们同时进行。

- 新增 41 项测试：求解 24 项、校验器 5 项、求解程序的失败 10 项，另有边界 1 项、WAL 缺陷 1 项；文档检查的范围也包括了 `packages/studio-solver/`。随机测试的种子是 20261223。
- 没有求解程序时，其中 20 项跳过并写明原因，其余照常运行。
- 与穷举对照：

  | 范围 | 种子 | 场景 | 对照次数 | 不一致 |
  |---|---|---|---|---|
  | TypeScript 加 Rust，全部模式，含“一个库没读完”和乱序重跑 | 1 至 5000 | 5,000 | 13,799 | 0 |
  | 同上 | 20261223 起 | 1,500 | 4,050 | 0 |
  | 只有 Rust，编号形式的小问题 | 7 | 300,000 | 300,000 | 0 |

  每次对照比较：有没有解、选中的每个版本、阻碍的规则、解释是否成立且最小、输入乱序后结果的字节。第一、三行在最终代码上运行。
- 过程中发现并修正：只有被排除的发布才需要、而且没读完的库，曾被说成“没有匹配的版本”，错误码因此是 `UNSATISFIABLE`。现在报真正的原因，不对没读完的库下结论。
- 逐一破坏实现：TypeScript 45 处，最初 9 处没有被发现，其中 7 处补充测试后已能发现；剩下 2 处不影响结果（更新目标同时被保留、解释中同层条目的先后）。Rust 15 处，14 处被发现；剩下 1 处（不去掉根到达不了的包）是多一层保险，没有找到会触发它的输入。

### 第五批的运行结果

macOS，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`。没有读真实会话，没有真实凭据。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| 根目录全量测试（并发 7） | 22.22.3 | 0 | 3691 项：3690 通过，0 失败，1 跳过；283 秒 |
| 根目录全量测试，与上一行、`tsc`、lint 同时运行 | 25.8.2 | **1** | 3691 项：3689 通过，**1 失败**，1 跳过；见下 |
| 根目录全量测试，同一份代码单独重跑 | 25.8.2 | 0 | 3691 项：3690 通过，0 失败，1 跳过；148 秒 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | 0 | 无输出 |
| `node_modules/.bin/eslint .` | 25.8.2 | 0 | 无警告、无错误 |
| `node packages/studio-core/scripts/clean-checkout.mjs`（两个包） | 22.22.3、25.8.2 | 0 | 各 276 项：256 通过，20 跳过（没有求解程序） |

- 失败的一项是 `lib/model-runtime.integration.test.mjs` 的“a build stuck in an extension factory…”，本批没有改动它和它测试的代码。它给扩展 200 毫秒加载时间，当时系统负载很高，推测是没加载完就删了文件；原因未证实。单独运行该文件 3 次都通过。
- 之前一次全量在 Node 22 上卡住，是本批测试自己的缺陷：写入线程停在 `Atomics.wait`，`terminate()` 没能结束它。已改为线程自行退出，两个版本在负载下各重跑 12 次，均通过。
- 逐一破坏实现 33 处，31 处立即被发现；另外 2 处（损坏的子条目是否占用分支、是否读两遍）补充测试后已能发现。

**模拟与真实分开**

| 类别 | 内容 | 结果 |
|---|---|---|
| 合成数据 | 导入、损坏、只读、引用、事件、能力表；与 SDK 自己写出的随机会话对照 | 通过 |
| 真实 Pi SDK 1.5.0，本机假模型服务 | `pi-host.test.mjs` 的 8 项 `ACTUAL`：导入刚写出的会话、SSE 断开重连、观察器开关前后请求逐字节相同、P-H03 至 P-H07 | 通过 |
| 真实模型、真实凭据、真实会话 | — | NOT RUN，任务禁止 |
| `openai-completions` 以外的协议、自动压缩、Linux、Windows | — | NOT RUN |

## 待决问题

| ID | 当前状态 | 已知 | 还缺 |
|---|---|---|---|
| Q-01 schema、YAML、ID、摘要、SourceSpan | 已决 | ADR-0004 至 0008（Accepted），已有实现、金标与反例 | — |
| Q-02 SQLite | 已决 | 用 `node:sqlite`；两个 Node 版本都实测了 WAL、并发、迁移、备份恢复和中文检索（ADR-0010 至 0012）；最低版本已定为 22.22.3，有 WAL 缺陷的 SQLite 拒绝权威数据库 | Linux、网络盘、断电 |
| Q-03 求解器 | 已决，含分发方式 | Rust PubGrub 0.4.0 能正确表示全部约束，含 conflict 和环；结果与穷举一致（ADR-0014、0015） | 用户已决定用各平台的 npm 可选依赖包分发，在 M1 接入界面之前实现（ADR-0014）；待定：平台清单、包名的 npm scope；Linux、Windows |
| Q-04 Pi 钩子、来源 ID、取消、请求观察 | 大部分已答 | 见 [host-capabilities.md](host-capabilities.md) 第 2 至 8 节 | 其他模型协议、自动压缩、Pi 新版本。探针断言已成为正式测试（ST-006） |
| Q-05 Atlas 复用与归属 | 方案已接受 | Atlas 保持权威，Studio 只存引用（ADR-0002） | 映射的实现与测试 |
| Q-06 项目与会话的稳定身份 | 方案已接受 | 现有 `projectKey` 由路径得出；改用显式映射，否则未归类（ADR-0002） | 映射的存储格式（M1）；未归类的会话现在可以表示（ADR-0018） |
| Q-07 平台与隔离 | 部分 | 本机 macOS Intel；宿主只能算 Trusted Local；安全路径检查只对 macOS、Linux 开放（ADR-0007） | Linux、Windows；沙箱属后续阶段 |
| Q-08 性能与研究对照 | 部分 | 500 资源、2,000 发布的求解约 0.6 秒，一半以上在准备和校验（ADR-0015）；一组小型中文检索对照和一次索引大小的粗测（ADR-0012）。都不是性能基线 | 10,000 节点测试；真实目录；ST-006 的 fixture |

## 规范与代码、规范内部的矛盾

这里记录矛盾；“处理”是负责解决的任务或已提出的方案。

| ID | 矛盾 | 处理 |
|---|---|---|
| C-01 | 规范 ID 前缀为 `studio_`，示例写 `stu_levy`；正式 ID 要 UUID，示例是短 ID | ADR-0004：用 `studio_`，`stu_` 与短 ID 无效 |
| C-02 | 第 5.3 节的 Span 用 `sourceVersion` 加 `quoteHash`，第 15 章接口用 `sourceRevision` 且没有 `quoteHash` | ADR-0008：合为一种结构 |
| C-03 | ContextScope 文档用 UTF-16 偏移，规范用 UTF-8 字节，Atlas 只定位到消息 | ADR-0008：统一用解码后文本的 UTF-8 字节，并提供 UTF-16 转换；会话部分已由 ADR-0017 实现，Atlas 映射仍未做 |
| C-04 | 错误码与状态名不一致：第 5.4 节 `UNSATISFIABLE`、`RECONCILIATION_REQUIRED`，第 9.3 节 `VERSION_UNSAT`，第 20 章 `NEEDS_RECONCILIATION` | ADR-0005：全部名字对应到一张表 |
| C-05 | `dependencies` 表的主键在第 8.3 节是 `dependency_id`，在第 23.1 节是 `releaseId + ord` | ADR-0013：用 `(from_revision, ord)`，`ord` 按规范化顺序 |
| C-06 | 第 13.1 节假设有 `hostEventId` 且可续传，Pi Web 的 SSE 两者都没有 | ADR-0018：事件只来自会话文件，SSE 只作重新读取的信号 |
| C-07 | `HostCapabilities` 每项只有一个值，实际能力随会话类型、扩展与请求种类变化 | ADR-0019：取各种情形中最保守的值，并附原因 |
| C-08 | 要求只读导入，而宿主现有的打开与订阅路径都可能写文件 | ADR-0016：自己读字节，不用宿主的打开与订阅 |
| C-09 | 规范的多包布局与计划的单包不一致 | ADR-0001 已提方案 |
| C-10 | 规范把 ADR 放 `docs/adr`，计划放 `m0/adr`；前者已被上游编号占用 | ADR-0001 已提方案 |
| C-11 | 计划以 Node 22.19 为准，本机只有 25.8.2 | 用户已同意；22.19.0 放在仓库外的临时目录 |
| C-12 | 第 7.3 节的生命周期没有 `yanked`，依赖管理通常需要“不再新选，但已锁定的可继续用” | ADR-0015：快照支持 `yanked`，与 `archived` 同样处理；`revoked` 一律不可用 |
| C-13 | 第 9.3 节说支持 optional，conflict 能证明就支持；第 29 节 S05 写成“拒绝未支持能力” | ADR-0015：optional 和 conflict 都支持；只有环在没有其他解时拒绝 |
| C-14 | 第 9.3 节第 5 步先求解再查环，照做会在有无环版本时也报错，而同一步又要求不能误报 | ADR-0015：把找到的环排除后继续求解 |
| C-15 | 发布的 `environment` 与项目的 `environment` 怎样比较没有定义 | ADR-0015：相等，或完整 SemVer 落在范围内；缺少变量就是不符合 |
| C-16 | 第 9.2 节要求“筛掉预发布”，而范围以 node-semver 为准，`^1.0.0-rc.1` 会匹配预发布 | ADR-0015：是否匹配由 node-semver 决定，匹配后稳定版优先 |
| C-17 | `feature` 可以写在任何依赖上，但规范只说明它对 optional 的作用 | ADR-0015：对 required 和 conflict 不起作用 |
| C-18 | 第 13.1 节要求事件必有 `runId`、`projectId`，而宿主自己的历史没有 Studio 运行，未归类会话没有项目 | ADR-0018：改为可选；`run.*`、`tool.approved` 仍必须有 `runId` |
| C-19 | ADR-0002 把 `branchId` 对应到叶子条目，而叶子随每次追加改变 | ADR-0016：分支以第一个条目命名，叶子只用来指定一段历史 |
| C-20 | ADR-0002 说用公开解析器，又要求发现它静默跳过的行 | ADR-0016：自行逐行解析 |
| C-21 | 第 13.1 节有 `tool.requested`，Pi 的工具调用只是助手消息的一部分，没有自己的条目 ID | ADR-0018：不产生该事件 |

## 需要用户或主管决定

1. ADR-0001 至 0003 已由主管接受，M0 验收时由用户最终确认；ADR-0010 至 0013 已通过审计；ADR-0014 至 0019 已通过审计。
2. 是否允许下载 Node 22.19（影响 ST-004A）：用户已同意，已下载。
3. Rust：用户已同意，直接采用 Rust PubGrub（ADR-0014）。分发方式用户已决定：每个平台一个 npm 可选依赖包，在 M1 接入界面之前实现，现在不构建。**仍待决定**：支持哪些平台，包名用哪个 npm scope。
4. 上游：用户已同意合并。已并入 `c1c21b8d`（Pi Web 0.24.1，Pi 1.11.0），宿主能力已在新版本上重新认证，见“上游合并”。
5. 最低 Node 版本：用户已同意提高到 **22.22.3**，已改动（`a96c69e1`）。23 和 24.0 至 24.14 虽然更高，仍有 WAL 缺陷，权威数据库会被拒绝（ADR-0010）。
6. CI：建议在 `ci.yml` 的 `push.branches` 中加入 `custom`；另加一个任务，安装 Rust 后在 `packages/studio-core` 运行 `npm run test:solver`，否则 CI 会跳过需要求解程序的测试。用户已同意，两项都已改；触发分支另含 `feat/**`。

## 上游合并

2026-12-23 并入上游 `c1c21b8d`（459 个提交）：Pi Web 0.15.0 → 0.24.1，Next 16.4.4 → 16.5.1，Pi 1.5.0 → 1.11.0。28 个文件有冲突。需要取舍的几处：

| 位置 | 处理 |
|---|---|
| `POST /api/sessions/[id]/fork` 的 `{ cwd }` | 上游用它把会话搬离已不存在的目录，目录仍在时拒绝；本 fork 用它“在其他目录继续”。两者都保留，后者另带 `continue: true` |
| `npm test` | 上游的清单没有 `packages/**`，已补回，否则 Atlas 与 Studio 的测试会静默不跑 |
| 最低 Node 版本 | 上游为 22.19.0，保持 22.22.3 |
| 上游已收的流式代码改动 | 用上游版本，去掉重复的实现与测试；折叠功能保留，行号改用上游的写法 |
| 工作区与知识库入口 | 移到上游新拆出的 `hooks/useCustomProjectPath.ts` |
| 韩、俄、阿拉伯语 | 上游新增的语言，补上本 fork 的 37 条文案；译文未经母语者校对 |

验证（macOS Intel）：

| 检查 | 结果 |
|---|---|
| 全量测试，Node 22.22.3 | 4919 项，4916 通过，0 失败，3 跳过 |
| 全量测试，Node 25.8.2 | 4919 项，4914 通过，2 失败，3 跳过 |
| `tsc`、lint、`npm run test:solver` | 通过 |
| 隔离环境中的页面实测（合成会话） | 代码折叠、会话菜单、知识图谱标签开关、未设工作区的提示、设置页、像素皮肤、fork 接口两种含义，均正常 |

Node 25 的两项失败都是未改动的上游测试：

- `lib/plantuml.test.mjs` 写死了 zlib 1.3 的压缩结果，本机这份 Node 25 用 zlib 1.2.12。压缩结果能正确还原，功能不受影响。
- `lib/mcp-test.test.mjs` 的一项要求子进程在 0.6 秒内启动。满负载时失败一次，前一轮通过，随后单独运行 6 次全过。

推送后，GitHub Actions 在 Linux（ubuntu-latest，Node 22.22.3）上运行提交 `ci: run on custom and feature branches…`，[运行 51429032607](https://github.com/dodio12138/pi-web/actions/runs/51429032607) 三项全部通过：

| 任务 | 结果 |
|---|---|
| lint、`tsc`、全量测试 | 4919 项，4894 通过，0 失败，25 跳过（多数需要求解程序，由下一项运行） |
| `npm run test:solver`，Rust 1.100.1 | 39 项通过，0 跳过 |
| `next build` 与 e2e | 通过 |

NOT RUN：Windows、Apple 芯片、桌面应用打包、真实模型。

## 恢复入口

M0 已由用户接受，见 [acceptance.md](acceptance.md)。上游已合并，Pi 能力已在 1.11.0 上重新认证。用户已同意开始 M1，从 ST-101 起。先核对 `git status`、分支与 HEAD。
