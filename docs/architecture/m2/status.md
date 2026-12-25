# Studio M2 状态

更新：2026-12-25。分支 `feat/studio-m0`。ST-200 基于 `6249a12b`，ST-202 基于 `c563a3ec`，ST-203 基于 `7b02fb1b`，它的第二部分基于 `aa92ef78`，ST-204 基于 `10ad76e8`，ST-205 第一部分基于 `0a3b01f1`，第二部分基于 `514d6d43`。M1 的记录见 [m1/status.md](../m1/status.md)。
“PASS”表示主管已独立审计并验收，“待审计”表示只有执行者自测。

## 任务

| Task | 状态 | 文件 | 测试命令与 exit code | 证据/风险 | 下一步 |
|---|---|---|---|---|---|
| ST-200 从目录生成草稿 | PASS | [ADR-0028](adr/0028-new-drafts.md)；`packages/studio-core/src/registry/new-draft.ts`、`draft.ts`、`studio.ts`、`scripts/studio-cli.mjs` | `test/registry-new-draft.test.mjs`、`registry-cli`；结果见下 | 严格解码会拒绝 Pi 接受的一些 SKILL.md 开头，真实 Skill 中还没有遇到 | ST-201 |
| ST-201 求解程序与版本范围 | PASS（M0 的 ST-005） | [M0-ADR-0014](../m0/adr/0014-rust-pubgrub-solver.md)、[0015](../m0/adr/0015-resolver-semantics.md) | 没有重做；对应的测试见下 | — | — |
| ST-202 锁与模式 | PASS | [ADR-0029](adr/0029-project-resolution.md)；`packages/studio-core/src/project/`、`scripts/studio-cli.mjs` | `test/project-files.test.mjs`、`project-manifest-edit`、`project-bindings`、`project-resolve`；结果见下 | 核对与改名之间，编辑器恰好这时保存的改动会丢 | ST-203 |
| ST-203（一）写锁、文件改动的事务与恢复 | PASS | [ADR-0030](adr/0030-file-transactions.md)；`packages/studio-core/src/project/` 的 `write-lock.ts`、`file-changes.ts`、`change-journal.ts` | `test/project-changes.test.mjs`、`project-lock`；结果见下 | 替换和删除之前仍有极短的空隙；每个文件要多次检查路径，几千个文件时较慢 | ST-203（二） |
| ST-203（二）由锁得出要改的文件，预览与应用 | PASS | [ADR-0031](adr/0031-projection-and-apply.md)；`packages/studio-core/src/project/` 的 `plan.ts`、`apply.ts`、`records.ts`、`resource-directories.ts`，`src/registry/release-reader.ts`，`scripts/studio-cli.mjs` | `test/project-plan.test.mjs`、`project-apply`；结果见下 | 发布之间把文件变成目录或只改大小写，更新时会报告冲突；大素材第一次应用较慢 | 审计，然后 ST-204 |
| ST-204 冲突时的选择 | PASS | [ADR-0032](adr/0032-conflict-choices.md)；`packages/studio-core/src/project/` 的 `choices.ts`、`plan.ts`、`apply.ts`、`file-changes.ts`、`change-journal.ts`，`scripts/studio-cli.mjs` | `test/project-choices.test.mjs`、`project-plan`、`project-apply`；结果见下 | 克隆后保留过的文件要再选一次；`.studio/replaced/` 不会自动清理 | 审计，然后 ST-205 |
| ST-205（一）导出项目的资源，离线恢复 | PASS | [ADR-0033](adr/0033-portable-export.md)；`packages/studio-core/src/project/` 的 `export-format.ts`、`export.ts`、`import.ts`、`adopt.ts`，`src/registry/import-release.ts`、`sources.ts`，`scripts/studio-cli.mjs` | `test/project-export.test.mjs`、`registry-cli`；结果见下 | 摘要不是签名，自相一致的假导出只能靠人判断；许可的文字不解释 | 审计 |
| ST-205（二）同一个项目的几个工作树 | PASS | [ADR-0034](adr/0034-worktrees.md)；`packages/studio-core/src/project/files.ts`、`apply.ts`、`bindings.ts`、`export.ts`、`resolution.ts`，`scripts/studio-cli.mjs` | `test/project-places.test.mjs`、`registry-cli`；结果见下 | 忘了写 `--at` 就作用于登记的位置；删除工作树会一起删除它的 `.studio/` | 审计；快照与写租约（W01、W02）是否移到 M4 由用户决定 |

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

### ST-201 与验收编号的对应

规范第 28 节的“求解 PoC、范围一致”由 M0 的 ST-005 完成。这里只核对每一行都有写明编号的测试，都在 `packages/studio-core/test/` 中：

| ID | 测试 | 没有覆盖 |
|---|---|---|
| S01 | `resolver.test.mjs` 中名称以 `S01:` 开头的 4 项（多级约束与预发布、无解的依赖、pinned、环境）；`random catalogs: …` 把答案与穷举对照，独立校验器在每次求解后运行 | — |
| S02 | `resolver.test.mjs` 的 `S02: the order of any list and of any key changes no byte of the answer` | 冷、热缓存：解析器在两次运行之间什么都不保存，没有可比的对象 |
| S04 | `resolver.test.mjs` 中名称含 `S04` 的 2 项（没有读完、步数用完）；从磁盘到命令行：`project-resolve.test.mjs` 的 `S04: …`（ST-202 新增） | M0 的“无交集”测试写的是 `M0-S01`，不是 S04；用户取消的测试在 `resolver-process.test.mjs`，没有编号 |
| S05 | `resolver.test.mjs` 中名称含 `S05` 的 3 项（optional、conflict、环） | conflict 已支持，所以没有“拒绝 conflict”的测试（C-13） |

S03 和 S06 见 ST-202 和 [ST-203 第二部分](#st-203-第二部分的运行结果)。

### ST-202 的运行结果

执行者自测。macOS Intel，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`，机器负载约 75 至 840（来自其他程序）。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| `node --experimental-strip-types --test --test-concurrency=4 "packages/studio-core/test/*.test.mjs"` | 25.8.2、22.22.3 | 0 | 各 399 项全部通过，0 跳过；292 秒、227 秒 |
| 只跑新增的 `project-*.test.mjs` | 25.8.2 | 0 | 23 项全部通过；27 秒 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | **2** | 只有 `.next/` 中 4 个已知的旧错误，源码没有错误 |
| `npm run lint` | 25.8.2 | 0 | 无警告、无错误 |

- 新增 24 项测试：`project-files` 4 项，`project-manifest-edit` 6 项，`project-bindings` 6 项，`project-resolve` 7 项，`boundary` 1 项。
- 逐一破坏实现 18 处，17 处立即被发现；剩下 1 处（改名之后刷盘失败却不报告）补了断言后也能发现。
- 另用脚本试了 38,333 个随机的绑定（奇怪的路径和范围）：每个都能写进去，再取出来字节不变。脚本没有入库。
- 改动的原有测试：`boundary` 增加 project 的规则和映射，`registry-cli` 的错误命令列表增加 22 种写法、“不是 Studio”的列表增加 3 个命令。测试工具 `disk-steps.mjs`、`logs.mjs`、`registry-worker.mjs`、`solver.mjs` 增加了 YAML 临时文件、改名、`unbind`，以及与脚本共用的程序路径。没有放宽或删除。
- 对已有源码的改动：`storage/files.ts` 增加 `replaceFile`；`resolver/domain.ts` 增加 `newChoices`；`resolver/resolve.ts` 中 `frozen` 因来源不完整而失败时，也列出是哪些库；`registry/projects.ts` 导出文件名、默认策略名和 Studio 的核对。协议 schema 没有改动。
- 根目录全量测试、`studio-adapter-pi`、真实 Skill 见下面的审计。Linux、Windows、断电、真实写满磁盘：NOT RUN。

### ST-202 的审计

主管通读全部新代码，另写脚本攻击，不用执行者的测试，在 Node 25.8.2 上运行：

| 攻击 | 检查数 | 结果 |
|---|---|---|
| 磁盘上的随机目录、两个项目、共享与私有库、授权与撤回，135 次解析，与只看脚本自己记录的穷举对照 | 642 | 版本全部一致；没有写入任何东西，没有给出看不到的内容 |
| 120 份像人写的 `project.yaml`（注释、CRLF、BOM、各种写法和键序）绑定与解除 | 891 | `bindings` 以外逐字节不变，或者整个不动 |
| 四个进程反复同时绑定，另有一处不停读取 15,412 次 | 15,433 | 没有读到半个文件；18 次要求重做，没有丢失改动 |
| 默认范围与装配方式、看不到与不存在的答复、15 种损坏的锁、撤销与撤下、换掉的 `project.yaml`、错误命令 | 144 | 正确 |

另选 10 处破坏实现，全部被测试发现。

修正一处：`frozen` 失败时只说“Permission denied”，不说是锁中哪个资源。规范要求冲突可解释，现在逐条列出资源、版本和原因（`lockProblems`）。

留给 ST-203：`--mount .git/x` 这样的路径现在能写进 `project.yaml`，装配时必须拒绝 `.git`、`.studio` 和项目自己的清单与锁。

**用真实内容试用**（经用户同意，在仓库外用副本）：108 个真实 Skill 的 Studio 和一个临时 Git 项目，绑定 4 个，解析，撤销其中一个后 `frozen` 指出是哪个。每条命令约 2 秒，`project.yaml` 中的注释都在。

根目录全量测试（修正之后，机器负载从约 335 降到约 43，来自其他程序）：

| Node | 总数 | 通过 | 失败 | 跳过 |
|---|---|---|---|---|
| 25.8.2 | 5127 | 5123 | 1 | 3 |
| 22.22.3 | 5127 | 5124 | 0 | 3 |

失败的是 `lib/plantuml.test.mjs`（已知，与本机 zlib 版本有关）。`tsc` 只有 4 个已知的旧错误，lint 无警告。

### ST-203 第一部分的运行结果

执行者自测。macOS Intel，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`，机器负载约 20 至 460（来自其他程序）。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| `node --experimental-strip-types --test --test-concurrency=4 "packages/studio-core/test/*.test.mjs"` | 25.8.2、22.22.3 | 0 | 各 427 项全部通过，0 跳过；323 秒、226 秒 |
| 只跑新增的 `project-changes.test.mjs`、`project-lock.test.mjs`（全量之后又删去了重复的停止点） | 25.8.2、22.22.3 | 0 | 各 28 项全部通过；62 秒、46 秒（负载约 170） |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | **2** | 只有 `.next/` 中 4 个已知的旧错误，源码没有错误 |
| `npm run lint` | 25.8.2 | 0 | 无警告、无错误 |

- 新增 28 项测试：`project-changes` 20 项，`project-lock` 8 项。随机测试另用 8 个种子跑过，每个 70 轮。
- 逐一破坏实现 18 处：15 处立即被发现；其余 3 处（最后一次看文件之后又被保存，两处；保留的不是被替换的那个文件）补了测试后也能发现。
- 测试发现并修正的一处：别人恰好在这时建了同名目录，改动会以“磁盘出错”结束，现在照常继续。
- 在 macOS 的 exFAT 磁盘映像上手动试过：写锁可用，改动文件在动手之前就被拒绝。项目中另外挂载一个 exFAT 目录时，随即撤回。
- 速度（负载约 20 至 110）：200 个小文件，新建 7.7 秒，替换 8.7 秒，删除 4.3 秒，大部分是刷盘；1,000 个，不刷盘，新建 6 秒，替换 13 秒，删除 15 秒，再做一次（什么都不用改）5 秒，大部分是检查路径。
- 改动的原有测试：`project-bindings`、`project-manifest-edit` 先建好项目的 `.studio/`，后者的步骤列表多了锁的一次刷盘；`boundary` 允许 `project/write-lock.ts` 使用 `#storage/index.ts`。测试工具 `disk-steps.mjs`、`registry-worker.mjs` 增加了 `unlink`、操作的名字和 `change`、`hold`。没有放宽或删除。
- 对已有源码的改动：`registry/disk-store.ts` 中边写边核对的写入和两个小函数移到 `storage/files.ts`，行为不变；`registry/draft-files.ts` 导出 `fileState`；`manifest-edit.ts` 在写锁之内写入。**协议**：`RECOVERY_REQUIRED` 的 `details` 增加可选的 `issues`，JSON Schema 已重新生成。
- 根目录全量测试、`studio-adapter-pi` 见下面的审计。Linux、Windows、断电、真实写满磁盘、网络盘：NOT RUN。

### ST-203 第一部分的审计

主管通读全部新代码，另写脚本攻击，不用执行者的测试，在 Node 25.8.2 上运行。每次之后比对整棵目录树，包括内容、权限位、inode 和修改时间，只允许全旧或全新：

| 攻击 | 次数 | 结果 |
|---|---|---|
| 随机项目与清单，在任意一次文件系统调用时“死机”，恢复途中再死机，其间别人改文件 | 1,383 | 全部回到全旧或全新 |
| 在任意一次调用之前，别人替换、就地改写、删除、换成目录、改权限、移走上级目录或把它换成链接 | 299 | 别人的内容都在；项目以外没有被写 |
| 用 `SIGKILL` 结束真实进程，恢复途中也反复结束 | 32 | 同上 |
| 五个进程争着更新同一个项目，每 60 至 310 毫秒随机结束一个 | 74 | 每次接手时 12 个文件都属于同一个版本，版本从不倒退 |

另选 8 处破坏实现，全部被测试发现。

修正一处：新建文件时，最后看一眼与放到位之间隔着一次改名。上级目录恰好在这时被换成链接，新文件会落到项目以外。现在先改名再看，中间没有别的步骤；余下的空隙写在 ADR-0030。

测得刷盘一个小文件约 23 毫秒，并行不会更快，所以上千个文件的素材要几十秒。第二部分决定哪些文件值得逐个刷盘。

根目录全量测试（机器负载约 80 至 500，来自其他程序）：

| Node | 总数 | 通过 | 失败 | 取消 | 跳过 |
|---|---|---|---|---|---|
| 25.8.2 | 5155 | 5146 | 5 | 1 | 3 |
| 22.22.3 | 5155 | 5152 | 0 | 0 | 3 |

失败的都是未改动的上游测试：`lib/plantuml.test.mjs`（已知，与本机 zlib 版本有关）；`lib/mcp-test.test.mjs` 2 项、`lib/pi-web-cli-commands.test.mjs` 1 项、`lib/session-membership.integration.test.mjs` 1 项失败和 1 项取消，都是高负载时超时，单独重跑 3 次都通过。`tsc` 只有 4 个已知的旧错误，lint 无警告。

### ST-203 第二部分的运行结果

执行者自测。macOS Intel，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`，机器负载约 13 至 71（来自其他程序）。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| `node --experimental-strip-types --test --test-concurrency=4 "packages/studio-core/test/*.test.mjs"` | 25.8.2、22.22.3 | 0 | 各 447 项全部通过，0 跳过；190 秒、152 秒 |
| 只跑新增的 `project-plan.test.mjs`、`project-apply.test.mjs` | 25.8.2 | 0 | 19 项全部通过；55 秒（负载约 14 至 39） |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | **2** | 只有 `.next/` 中 4 个已知的旧错误，源码没有错误 |
| `npm run lint` | 25.8.2 | 0 | 无警告、无错误 |

各验收编号的覆盖。没有写明编号的测试不算在内，测试都在 `packages/studio-core/test/` 中：

| ID | 覆盖 | 没有覆盖 |
|---|---|---|
| S03 | `project-apply`：A 更新时，B 的整个目录逐字节不变，包括 `.studio/` | — |
| S06 | `project-apply`：预览之后改素材、改 `project.yaml`、改锁、撤回授权、有新发布、撤销发布，每种都拒绝，什么都没变；`frozen` 同样 | — |
| R03 | `project-apply`：A 更新共享的素材，B 和共享的内容不变 | A 派生自己的一份在 M1 的 `two-projects` |
| M01 | `project-plan`、`project-apply`：没人改过的素材更新；没有收据的同名文件是冲突 | — |
| M02 | 冲突全部列出，文件不变 | 选择见 ST-204；不做合并（C-63） |
| M03 | `project-apply`：真实进程在建立资源目录、改到一半、写锁之前和之后被强制结束，再运行同一条命令，结果与没有中断相同；其间别人的改动都在。每一步的中断在第一部分 | 断电：NOT RUN |
| M04 | 换到旧提交再换回、克隆、删掉 `.studio/` 之后用 `frozen` 恢复；内容库缺少或损坏内容时，改动之前就停下 | 运行中固定某一代，等 M3 |
| O02 | 内容库和两份记录的损坏 | 真实写满磁盘：NOT RUN |

- 新增 20 项测试：`project-plan` 10 项，`project-apply` 9 项，`registry-access` 1 项。随机测试另用 8 个种子跑过。
- 另用脚本让一次更新在全部 63 个会改变磁盘的步骤前分别中断，再运行同一条命令，每次结果都与没有中断相同；umask 为 `077` 时抽查 8 个，也相同。脚本没有入库。
- 逐一破坏实现 17 处：15 处立即被发现。其余 2 处：一处是多余的判断，已从代码中删去，再破坏剩下的那个就能发现；另一处（收据自相矛盾却照用）补了测试后也能发现。
- 自测中发现并修正：应用中途失败时，已就位的新资源目录会留下，现在一并删除；资源目录的核对一开始要求有 `resource.yaml`，每次都会判为损坏。
- 速度见 [ADR-0031](adr/0031-projection-and-apply.md)：读 227 个文件从 4.9 秒降到 0.5 秒。
- 改动的原有测试：`project-resolve` 有 4 处逐字比较整段输出，现在预览多了关于文件的部分，比较之前先去掉它；`registry-cli` 的错误命令列表增加 13 种写法，“不是 Studio”的列表增加 2 个命令。测试工具 `registry-worker.mjs` 增加 `command`。没有放宽或删除。
- 对已有源码的改动：`registry/release-reader.ts` 增加 `openReleases`，`openRelease` 改为用它；`registry/numbered-log.ts` 中读取带摘要的记录的部分提出来共用；`registry/draft-files.ts` 可以读没有 `resource.yaml` 的目录；`storage/files.ts` 的写入可以不刷盘；`project/file-changes.ts` 增加第一项改动之前的检查和对可执行位的要求。**协议**：`PLAN_STALE` 的 `changed` 改为可选，JSON Schema 已重新生成。
- 根目录全量测试、`studio-adapter-pi`、真实 Skill 见下面的审计。Linux、Windows、断电、真实写满磁盘、网络盘：NOT RUN。

### ST-203 第二部分的审计

主管通读新的计划、应用、记录、资源目录和读取代码，另写脚本攻击，不用执行者的测试，在 Node 25.8.2 上运行：

| 攻击 | 结果 |
|---|---|
| 随机的项目：绑定、解除、换版本、人手改动、删除和新增文件、丢掉 `.studio/`，再预览和应用。脚本按两张表自己记账，逐文件比较 | 1,703 项核对，全部一致；有冲突时列全而且什么都没改；摘要不对时不应用；再应用一次什么都不变 |
| 用 `SIGKILL` 结束真实的 `apply`，55 次中 45 次正在改文件，然后恢复或直接再应用 | 恢复后是原来的样子；再应用后与没有中断相同 |

另选 7 处破坏实现，全部被测试发现。产品代码没有要修正的。

执行者有一处与任务说明不同，主管同意：锁里已有的模板算已经应用过。只看收据的话，每次克隆都会把改过的模板文件报成冲突。

**用真实内容试用**（经用户同意，在仓库外用副本）：3 个真实 Skill（其中一个约 180 MB）装进临时 Git 项目，应用 7 秒，没有变化时预览 4.6 秒；Git 只看到 `project.yaml` 和 `project.lock.yaml`；克隆后用 `frozen` 恢复，内容逐字节相同。

根目录全量测试（机器负载约 15 至 50，来自其他程序）：

| Node | 总数 | 通过 | 失败 | 跳过 |
|---|---|---|---|---|
| 25.8.2 | 5175 | 5171 | 1 | 3 |
| 22.22.3 | 5175 | 5172 | 0 | 3 |

失败的是 `lib/plantuml.test.mjs`（已知，与本机 zlib 版本有关）。`tsc` 只有 4 个已知的旧错误，lint 无警告。

### ST-204 的运行结果

执行者自测。macOS Intel，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`，机器负载约 5 至 20。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| `node --experimental-strip-types --test --test-concurrency=4 "packages/studio-core/test/*.test.mjs"` | 25.8.2、22.22.3 | 0 | 各 459 项全部通过，0 跳过；122 秒、118 秒 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | **2** | 只有 `.next/` 中 4 个已知的旧错误，源码没有错误 |
| `npm run lint` | 25.8.2 | 0 | 1 个已知的警告（`react-hook-shim.mjs`），无错误 |

- 新增 12 项测试，都在 `project-choices`，约 16 秒。随机的模型加上了选择，另用 7 个种子跑过。
- 逐一破坏实现 20 处：16 处立即被发现。其余 4 处：两处补了断言后也能发现（旧文件的第二个名字取自项目而不是暂存目录；日志中允许删除 `.studio/replaced/` 的目录）；一处是多余的检查，已删去；一处不影响行为（日志里旧文件的权限位，撤回时按 inode 认）。
- 自测中发现并修正：对不再需要的文件用 `--beside`，会对同一个选择报两个错误；`.studio/replaced/…/.studio/projection.json` 这样的去处要到写日志时才被拒绝。
- 改动的原有测试：`project-apply` 的 M02 多了一行怎样选择的提示，随机测试加上选择并从 8 步增加到 14 步；`project-plan` 的随机测试加上选择和一个名字，从 60 轮增加到 100 轮；`project-changes` 的损坏日志增加 2 种；`registry-cli` 的错误命令列表增加 6 种写法。没有放宽或删除。
- 协议 schema 没有改动。改动的日志多了一个可选的字段 `isOldFile`，旧日志照样能读。
- 根目录全量测试、`studio-adapter-pi` 见下面的审计。真实 Skill、Linux、Windows、断电、真实写满磁盘、网络盘：NOT RUN。

### ST-204 的审计

主管通读全部改动，另写脚本攻击，不用执行者的测试，在 Node 25.8.2 上运行：

| 攻击 | 次数 | 结果 |
|---|---|---|
| 随机手改、随机选择、换版本、交还、解除；命令取自预览打印的原文，交给真正的 zsh 和 bash 执行，路径含空格、引号、`$`、反引号和中文 | 770 项核对 | 人写过的内容没有一份丢失；留下的文件以后不再被动；同一命令重复执行没有变化 |
| 重跑 ST-203 的死机模拟，其中一半带有要留下的旧文件 | 2,206 | 全旧或全新；旧文件与替换同时出现，或都没有 |
| 重跑别人干扰的模拟 | 1,794 | 别人的内容都在；2 次新文件落到被换成链接的上级目录里，是 ADR-0030 写明的空隙，没有覆盖任何东西 |
| 重跑不带选择的随机项目 | 678 项核对 | 全部一致 |

另选 6 处破坏实现，全部被测试发现。产品代码没有要修正的。

根目录全量测试（已含上游 0.25.0，机器负载约 5 至 15）：

| Node | 总数 | 通过 | 失败 | 跳过 |
|---|---|---|---|---|
| 25.8.2 | 5284 | 5280 | 1 | 3 |
| 22.22.3 | 5284 | 5281 | 0 | 3 |

失败的是 `lib/plantuml.test.mjs`（已知，与本机 zlib 版本有关）。`tsc` 只有 4 个已知的旧错误，lint 只有 1 条来自上游测试工具的警告。

### ST-205 第一部分的运行结果

执行者自测。macOS Intel，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`，机器负载约 3 至 38（来自其他程序）。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| `node --experimental-strip-types --test --test-concurrency=4 "packages/studio-core/test/*.test.mjs"` | 25.8.2、22.22.3 | 0 | 各 470 项全部通过，0 跳过；223 秒、224 秒 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | **2** | 只有 `.next/` 中 4 个已知的旧错误，源码没有错误 |
| `npm run lint` | 25.8.2 | 0 | 1 个已知的警告（`react-hook-shim.mjs`），无错误 |

| ID | 覆盖（都在 `packages/studio-core/test/project-export.test.mjs`） | 没有覆盖 |
|---|---|---|
| W03 | 命令行上从一个 Studio 导出，Git 克隆，在空的 Studio 导入、改属、用 `frozen` 恢复，资源逐字节相同，再导出也相同；每种许可；缺少的都列出；没有本机路径、别的项目和授权 | LFS 对象和没有提交的改动不在导出里，由 Git 负责，命令不检查；秘密只由发布时的规则和文件名、私钥的检查挡住 |
| R04 | 许可不明的默认不导出，禁止转发的放回去也会被拒绝；同一版本内容不同时全部不导入；撤回授权后不能导出；不改变库归谁 | 授权的其他部分在 M1 的 `registry-access` |
| P03 | 导出中的链接、硬链接、越界路径、大小写相撞、`.git`、密钥文件名 | — |
| O02 | 内容库缺内容时不留下导出；导入时文件在检查后被改 | 真实写满磁盘：NOT RUN |

- 新增 11 项测试，都在 `project-export`，不需要求解程序，单独运行约 30 秒，负载 20 以上时 50 至 65 秒（目标约 20 秒，没有达到，一半用在逐步中断上）。
- 逐一破坏实现 22 处：20 处立即被发现。其余 2 处：一处是多余的判断，已删去；另一处（改写 `studioId` 之后不核对）补了测试后也能发现。
- 另用脚本跑了 36 个随机的锁（许可、状态、归属随机），与脚本自己的判断全部一致；随机翻转导出中的一位 900 次，每次都被拒绝，什么都没写。脚本没有入库。
- 自测中发现并修正：多出一个文件时只说“太大”，现在说出是哪个文件；这里有某个库的发布、却没有任何来源批准过它时，导入可能把私有的变成共享，现在拒绝。
- 改动的原有测试：`registry-cli` 的错误命令列表增加 12 种写法，“不是 Studio”的列表增加 3 个命令。没有放宽或删除。
- 对已有源码的改动：`registry/catalog.ts` 的记录多了可选的 `stateOnImport`，`lifecycle.ts` 从它开始；`content-store.ts` 把存入并核对的部分提出来（`storeAll`），读取函数只要求能读；`disk-store.ts` 导出对象的相对路径；`draft.ts`、`draft-files.ts` 导出发布时的规则；`sources.ts` 增加导入时的批准；`project/apply.ts` 导出 `openLocked`。协议 schema 没有改动。
- `studio-adapter-pi` 的 85 项全部通过（25.8.2）。根目录全量测试见下面的审计。真实 Skill、Linux、Windows、断电、真实写满磁盘、网络盘、上万个文件：NOT RUN。

### ST-205 第一部分的审计

主管通读全部新代码，另写脚本攻击，不用执行者的测试，在 Node 25.8.2 上运行，259 项核对全部正确：

| 攻击 | 结果 |
|---|---|
| 五种许可、一个依赖、一个私有库，导出后在空 Studio 中导入、改归属、`frozen` 应用 | 该留下的留下并说明；恢复的文件逐字节相同；私有库对那里的其他项目仍不可见；从那里再导出，结果相同 |
| 在导出的全部字节中查找本机路径、用户名、主机名、别的项目、没有导出的内容、撤下的原因 | 一样都没有 |
| 33 种损坏和伪造，其中 23 种重新算好了摘要 | 全部拒绝，什么都没写，不泄露路径 |
| 完整但内容不同的包；这里是共享而那里是私有的库 | 冲突，什么都没写 |
| 导入途中用 `SIGKILL` 结束 52 次 | 看得见的发布都是完整的；再导入一次就补全 |

另选 7 处破坏实现，全部被测试发现。

修正一处：导入包与清单不符时，原来说“目录中的记录损坏”，会让人以为自己的 Studio 坏了。

根目录全量测试（机器负载约 6 至 15）：

| Node | 总数 | 通过 | 失败 | 跳过 |
|---|---|---|---|---|
| 25.8.2 | 5295 | 5291 | 1 | 3 |
| 22.22.3 | 5295 | 5292 | 0 | 3 |

失败的是 `lib/plantuml.test.mjs`（已知，与本机 zlib 版本有关）。`tsc` 只有 4 个已知的旧错误，lint 只有 1 条来自上游测试工具的警告。

### ST-205 第二部分的运行结果

执行者自测。macOS Intel，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`，机器负载约 6 至 18。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| `node --experimental-strip-types --test --test-concurrency=4 "packages/studio-core/test/*.test.mjs"` | 25.8.2、22.22.3 | 0 | 各 474 项全部通过，0 跳过；206 秒、193 秒 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | **2** | 只有 `.next/` 中 4 个已知的旧错误，源码没有错误 |
| `npm run lint` | 25.8.2 | 0 | 1 个已知的警告（`react-hook-shim.mjs`），无错误 |

| ID | 覆盖（都在 `packages/studio-core/test/project-places.test.mjs`） | 没有覆盖 |
|---|---|---|
| M04 | 两个工作树各按自己分支的锁应用，互相逐字节不变；一个分支的更新合并过来，再用 `frozen` | 运行中固定某一代，等 M3 |
| M03 | 一个工作树的应用停在中途并被强制结束，另一个照常应用，恢复时互不影响 | 断电：NOT RUN |
| R04 | 撤回授权后，在另一个目录里同样不能解析、应用、绑定和导出 | — |
| W01、W02 | — | 没有做：写租约和快照属于 Agent 的运行，建议移到 M4，等用户决定 |

- 新增 4 项测试，单独运行约 9 至 12 秒。
- 逐一破坏实现 13 处，全部被测试发现。
- 另用脚本试过两个分支都改了绑定和锁的合并：Git 报冲突，预览拒绝；两个文件都取一边，再绑定另一边的资源，就能照常应用。脚本没有入库。
- 核对过登记的位置还在哪里使用：项目的文件都经过 `readManifestFile` 或 `placeToChange`；其余只有 `project list`、登记和 `--adopt` 的显示。
- 改动的原有测试：`registry-cli` 的错误命令列表增加 5 种写法。没有放宽或删除。
- 协议 schema 没有改动。
- 全量运行之后只删去测试中一个没有用到的变量，单独重跑了 `project-places`。根目录全量测试、`studio-adapter-pi`、真实 Skill、Linux、Windows、网络盘：NOT RUN。

### ST-205 第二部分的审计

主管通读全部改动，另写脚本攻击，在 Node 25.8.2 上运行，100 项核对全部正确：四个目录（登记的、旁边的、嵌在项目里的、就在素材挂载目录之下的）随机更新 12 次，其余三个逐字节不变；三个进程从登记的位置和 `--at` 同时应用同一个目录，共 6 轮；四种不对的目录，每条命令都拒绝，什么都不写。

根目录全量测试（机器负载约 10 至 25）：

| Node | 总数 | 通过 | 失败 | 跳过 |
|---|---|---|---|---|
| 25.8.2 | 5299 | 5295 | 1 | 3 |
| 22.22.3 | 5299 | 5296 | 0 | 3 |

失败的是 `lib/plantuml.test.mjs`（已知，与本机 zlib 版本有关）。`tsc` 只有 4 个已知的旧错误，lint 只有 1 条来自上游测试工具的警告。

### Linux CI

ST-200 至 ST-203 推送后（`8bb13c1e`，Node 22.22.3，运行 51697648410）全部成功：根目录测试 5175 项中 5129 通过、0 失败、46 跳过，端到端测试也通过。跳过的 46 项中，41 项要用求解程序，由求解任务运行；另外 5 项只适用于 Windows、PowerShell 或不区分大小写的磁盘。求解任务 70 项全部通过、0 跳过，与六个文件的总数一致。M2 新增的测试文件逐项核对过，没有漏跑。上面各节“NOT RUN”中的 Linux 以这里为准；主管的攻击脚本没有在 Linux 上运行。

M2 全部推送后（`c9e17a8d`，运行 51722256071）也全部成功：根目录测试 5299 项中 5248 通过、0 失败、51 跳过（46 项由求解任务运行，5 项不适用于 Linux）；求解任务 86 项全部通过；端到端测试通过，其中包含合并后的上游 0.25.0。

### 合并上游 0.25.0

2026-12-25 合并上游 39 个提交（到 `167d493f`），与 Studio 的代码没有重叠，依赖没有变。冲突两处：`ChatInput.tsx` 的按钮保留本分支的配色并采用上游的尺寸，`MermaidBlock.tsx` 只是注释。另有两处 Git 没有报告：两种代码折叠用了同一个样式名，逐行折叠改名为 `markdown-code-line-fold`；上游要求工具栏的文字能收起，Atlas 按钮照做，收起的宽度从 879 放宽到 950 像素（多出的约 71 像素是估算，没有在浏览器里量）。

全量测试 5272 项：Node 22 失败 1 项，Node 25 失败 3 项。工具栏那项已修好并重跑相关的 77 项；`lib/plantuml.test.mjs` 已知；`lib/mcp-host.test.mjs` 1 项只在高负载时失败，单独重跑 3 次通过。端到端测试要等推送后由 CI 运行。

## 规范中的矛盾

编号接续 [M1 的列表](../m1/status.md#规范中的矛盾)。

| ID | 矛盾 | 处理 |
|---|---|---|
| C-45 | 第 24 节的命令只有校验和发布，第 7.3 节从 Draft 开始，都没有说草稿和它的 ID 从哪里来 | ADR-0028：增加 `resource create` |
| C-46 | 第 7.1 节的 `license.expression` 看起来是许可表达式，Agent Skills 的 `license` 却可以是任意文字 | ADR-0028：照抄原文，不解释 |
| C-47 | 第 7.1 节的来源要写明 `libraryId`，没有说新库的 ID 由谁产生 | ADR-0028：`source approve new` 产生并打印 |
| C-48 | 第 24 节的 `bind` 只有 `--range`，第 9.1 节的 binding 还要 `features`、`updateMode`、`mount`，没有说没写时怎么办 | ADR-0029：装配方式由类型决定，范围取现在会选的最好版本，其余用选项 |
| C-49 | 第 9.1 节示例的 `project.yaml` 用花括号和带引号的范围，第 24 节又要求命令能改它 | ADR-0029：只改自己会写的格式，否则不动，打印 YAML |
| C-50 | 第 9.1 节的 `policyRef: default-project` 没有说允许什么，第 9.3 节第 2 步要按策略检查权限和许可 | ADR-0029：内置一份宽松的，因为解析不授予任何东西 |
| C-51 | 第 9.3 节的模式是 `update --target`、`update --all`、`remove`，第 24 节是 `--mode install` | ADR-0029：`--mode update` 加 `--target`，`--mode update-all`；`remove` 是 `unbind` 之后 `install` |
| C-52 | 第 28 节把日志与恢复放在 ST-204，应用放在 ST-203。没有恢复的应用中断后会留下改了一半的项目 | 恢复移到 ST-203 第一部分，ST-204 只留冲突时的选择 |
| C-53 | 第 4.2 节要求本地的 `.studio` 默认被 Git 忽略，又不许自动改用户的 `.gitignore` | ADR-0030：在 `.studio/` 里面放一个写着 `*` 的 `.gitignore` |
| C-54 | 第 10.3 节第 3 步要求用相对目录的操作避免检查与使用之间的空隙，Node 没有这类操作 | ADR-0030：新建用不会覆盖的硬链接，没有空隙；替换和删除之前紧接着再看一次，剩下的空隙写明 |
| C-55 | 第 10.3 节第 5 步的 `RECOVERY_REQUIRED` 要由人修复，M0-ADR-0005 却没有给它任何公开内容，说不出是哪些文件 | ADR-0030：增加可选的 `issues`，与 `DIRTY_CONFLICT` 相同 |
| C-56 | 第 10.3 节第 1 步要确认没有 Agent 持有这些路径的写租约，而 Agent 的租约到 M3 才有 | ADR-0030：现在只有 Studio 进程之间的写锁 |
| C-57 | 第 10.3 节第 4 步为每一代建立一个不可变的目录，第 4.2 节有 `.studio/generations/`。照做的话，每次更新都要复制全部资源 | ADR-0031：每个发布一个目录，放在 `.studio/resources/`；一代只是一份清单 |
| C-58 | 第 24 节的 `apply --plan <id>` 要保存计划，第 9.3 节第 7 步又要求应用之前重新核对全部输入 | ADR-0031：不保存，重新计算，只比较摘要 |
| C-59 | 第 24 节另有 `restore --frozen`，与 `resolve --mode frozen` 是同一件事 | ADR-0031：恢复就是 `--mode frozen` 的预览和应用 |
| C-60 | 第 10.2 节规定 `seed` 首次装配时目标存在就是冲突。但收据不随 Git 走，克隆之后每个改过的模板文件都会成为冲突 | ADR-0031：锁里已有这个绑定，就算应用过，文件一律不动；内容相同的只补收据 |
| C-61 | 第 9.3 节第 6 步由校验器检查路径与挂载冲突，但解析器看不到文件 | ADR-0031：由计划检查，`PLAN_INVALID` 加 `mount.collision` |
| C-62 | M0-ADR-0005 的 `PLAN_STALE` 必须说明哪一样变了，只有摘要时说不出来 | ADR-0031：`changed` 改为可选 |
| C-63 | 第 10.2 节允许对文本做三方合并，二进制可以保留、替换、另存或重新建资源 | 用户于 2026-12-25 决定不做合并。ADR-0032：文本和二进制一样，只有保留、替换、另存 |
| C-64 | 第 12 节的 portable 导出包括配置和可选的项目源码，第 4.3 节又说代码历史只归 Git | ADR-0033：只含锁中的发布，源码由 Git 带走；thin 导出就是 Git 里的锁 |
| C-65 | 第 7.1 节的许可可以是 `declared` 而没有条款，`redistribution` 也可以不写或写 `unknown`，第 12 节只说不许重分发的要排除 | ADR-0033：有条款而没有提到转发的可以放，说不清楚的默认不放，由人逐个确认 |
| C-66 | 第 3.1 节第 9 项要在空的 Studio 打开项目，而 `project.yaml` 写着原来的 `studioId`，登记时必须相符 | ADR-0033：保留检查，另加 `project register --adopt` |
| C-67 | 第 8.1 节的发布权限由本机的来源配置决定，第 12 节的恢复没有说导入的发布属于哪个来源 | ADR-0033：保留原来的来源 ID，批准它但不许发布 |
| C-68 | 第 12 节默认排除其他项目的信息，第 7.1 节的 `provenance` 却写着来源项目的 ID，而清单不能改 | ADR-0033：照原样带走，预览中指出 |
| C-69 | 第 3.1 节第 5 项要按分支的锁装配每个工作树，M1-ADR-0027 却只为一个项目记一个位置 | ADR-0034：不多记，每条命令用 `--at` 写明 |
| C-70 | 第 28 节把工作树和快照放在 ST-205，第 11 节的快照和写租约却要引用任务的尝试、运行时和上下文，这些到 M3、M4 才有 | ADR-0034：ST-205 只做工作树，其余建议移到 M4，等用户决定 |

## 恢复入口

先核对 `git status`、分支与 HEAD，再看上面的任务表。
