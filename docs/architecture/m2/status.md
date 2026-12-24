# Studio M2 状态

更新：2026-12-24。分支 `feat/studio-m0`。ST-200 基于 `6249a12b`。M1 的记录见 [m1/status.md](../m1/status.md)。
“PASS”表示主管已独立审计并验收，“待审计”表示只有执行者自测。

## 任务

| Task | 状态 | 文件 | 测试命令与 exit code | 证据/风险 | 下一步 |
|---|---|---|---|---|---|
| ST-200 从目录生成草稿 | PASS | [ADR-0028](adr/0028-new-drafts.md)；`packages/studio-core/src/registry/new-draft.ts`、`draft.ts`、`studio.ts`、`scripts/studio-cli.mjs` | `test/registry-new-draft.test.mjs`、`registry-cli`；结果见下 | 严格解码会拒绝 Pi 接受的一些 SKILL.md 开头，真实 Skill 中还没有遇到 | ST-201 |
| ST-201 求解程序与版本范围 | 未开始 | — | NOT RUN | M0 的 ST-005 已有求解程序和语义 | ST-200 通过之后 |
| ST-202 锁与模式 | 未开始 | — | NOT RUN | — | ST-201 |
| ST-203 预览与应用 | 未开始 | — | NOT RUN | 替项目逐个打开文件较慢，见 [M1 验收](../m1/acceptance.md) | ST-202 |
| ST-204 冲突、日志与恢复 | 未开始 | — | NOT RUN | — | ST-203 |
| ST-205 工作树、快照与导出 | 未开始 | — | NOT RUN | — | ST-204 |

ST-200 不在规范中，由用户于 2026-12-24 同意增加；其余五项来自规范第 28 节。

### ST-200 的运行结果

执行者自测。macOS Intel，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`，机器负载约 100 至 570（来自其他程序）。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| `node --experimental-strip-types --test --test-concurrency=4 "packages/studio-core/test/*.test.mjs"` | 25.8.2、22.22.3 | 0 | 各 375 项全部通过，0 跳过；282 秒、238 秒 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | **2** | 只有 `.next/` 中 4 个已知的旧错误，源码没有错误 |
| `npm run lint` | 25.8.2 | 0 | 无警告、无错误 |

- 新增 13 项测试：`registry-new-draft` 11 项，`registry-cli` 2 项。
- 逐一破坏实现 10 处，全部被测试发现。
- 与 Pi 的读法对比：4,000 个随机的 SKILL.md 中，611 个生成了草稿，采用的名称、说明和许可都与 Pi 读到的相同（已说明原因而没有采用的字段除外）；235 个 Pi 能读而这里不接受，都说明了原因；其余两边都读不到说明。脚本没有入库。
- 改动的原有测试：`registry-cli` 的错误命令列表增加了 10 种新写法；`registry-worker.mjs` 增加 `create`。没有放宽或删除。
- 对已有源码的改动：`draft.ts` 导出 `MAIN_ENTRY` 和 `parseDraftManifest`（后者也接受文字），`studio.ts` 导出 `alreadyThere`。协议 schema 没有改动。
- 真实 Skill、根目录全量测试、`studio-adapter-pi` 见下面的审计。Linux、Windows、断电、真实写满磁盘：NOT RUN。

### ST-200 的审计

主管通读全部新代码，另写脚本攻击，不用执行者的测试，在 Node 25.8.2 上运行：

| 攻击 | 检查数 | 结果 |
|---|---|---|
| 1,000 个随机的 SKILL.md 开头，与 Pi 自己的读取函数逐字比较 | 4,109 | 采用的值没有一处不同，没有改动别的文件，没有泄露路径 |
| 已有文件、类型、入口、链接、只读目录、短名、许可、恶意文字、错误命令、三个进程抢建 8 次 | 188 | 正确 |
| 110 个真实 Skill 的副本：生成、校验、发布、再检索（经用户同意，在仓库外） | 543 | 108 个不加选项就成功，都能搜到；另外 2 个的开头不是合法的 YAML，Pi 也读不了，命令指出了行列 |

另选 8 处破坏实现，全部被测试发现。

修正一处：短名会丢掉带重音的字母，`Crème` 变成 `cr-me`。现在先去掉重音，得到 `creme`。

根目录全量测试（机器负载从约 680 降到约 40，来自其他程序）：

| Node | 总数 | 通过 | 失败 | 跳过 |
|---|---|---|---|---|
| 25.8.2 | 5103 | 5099 | 1 | 3 |
| 22.22.3 | 5103 | 5100 | 0 | 3 |

失败的是 `lib/plantuml.test.mjs`（已知，与本机 zlib 版本有关）。`tsc` 只有 4 个已知的旧错误，lint 无警告。

## 规范中的矛盾

编号接续 [M1 的列表](../m1/status.md#规范中的矛盾)。

| ID | 矛盾 | 处理 |
|---|---|---|
| C-45 | 第 24 节的命令只有校验和发布，第 7.3 节从 Draft 开始，都没有说草稿和它的 ID 从哪里来 | ADR-0028：增加 `resource create` |
| C-46 | 第 7.1 节的 `license.expression` 看起来是许可表达式，Agent Skills 的 `license` 却可以是任意文字 | ADR-0028：照抄原文，不解释 |
| C-47 | 第 7.1 节的来源要写明 `libraryId`，没有说新库的 ID 由谁产生 | ADR-0028：`source approve new` 产生并打印 |

## 恢复入口

先核对 `git status`、分支与 HEAD，再看上面的任务表。
