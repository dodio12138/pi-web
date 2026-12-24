# Studio M1 状态

更新：2026-12-24。分支 `feat/studio-m0`，基于 `01131108`。M0 的记录见 [m0/status.md](../m0/status.md)。
“PASS”表示主管已独立审计并验收，“待审计”表示只有执行者自测。

## 任务

| Task | 状态 | 文件 | 测试命令与 exit code | 证据/风险 | 下一步 |
|---|---|---|---|---|---|
| ST-101 | PASS | [ADR-0020](adr/0020-draft-files.md)、[0021](adr/0021-publish-and-catalog.md)、[0022](adr/0022-content-store-port.md)；`packages/studio-core/src/registry/`、`scripts/studio.mjs`、`studio-cli.mjs` | `test/registry-draft.test.mjs`、`registry-publish`、`registry-store`、`registry-cli`；结果见下 | 没有长期保存内容的库，所以命令行只能校验和预览；只在 macOS 上运行 | ST-102 |
| ST-102 | 未开始 | — | — | 用 `test/support/content-store-contract.mjs` 验收；另需测试刷盘与崩溃 | — |
| ST-103 | 未开始 | — | — | `source` 目前由调用方担保，没有可信来源配置 | — |
| ST-104 | 未开始 | — | — | 不能照抄 `UNIQUE(library_id, slug)`，见 C-22 | — |
| ST-105 | 未开始 | — | — | 内容库的 `read` 不检查授权 | — |

### ST-101 的验收编号

| ID | 覆盖 | 没有覆盖 |
|---|---|---|
| P01 | 六种类型的有效草稿，每条拒绝规则，新版本 schema，未知关键扩展 | — |
| P02 | 包外金标；创建顺序与 YAML 写法不影响摘要；字节、路径、执行位影响摘要 | Linux 上的对照 |
| P03 | 链接、设备、碰撞、保留名、限制；读取途中的 14 种变化；目录被换成链接 | 非 UTF-8 文件名（macOS 建不出来） |
| R01 | 相同内容幂等，不同内容冲突，多进程同时发布 | — |
| R02（部分） | 14 个步骤强制结束后重来；损坏的记录报错 | 索引重建、撤销（ST-103、104） |
| R04（部分） | 其他库的草稿被拒绝；未知许可有警告 | 撤销授权、镜像（ST-103、105） |
| O02（部分） | 写入、刷盘、链接失败；不可靠的内容库 | 真实写满磁盘、断电、断网 |

### ST-101 的运行结果

macOS Intel，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`。当时机器负载约 400 至 600（有别的重任务，另有一次重复启动的 `tsc` 与 lint 重叠），所以时间偏长。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| `node --experimental-strip-types --test "packages/studio-core/test/*.test.mjs"` | 25.8.2 | 0 | 247 项全部通过，0 跳过 |
| 同上 | 22.22.3 | 0 | 247 项全部通过，0 跳过 |
| `node --experimental-strip-types --test "packages/studio-adapter-pi/test/*.test.mjs"` | 25.8.2 | 0 | 85 项全部通过 |
| 同上 | 22.22.3 | 0 | 85 项全部通过 |
| 只跑新增的 `registry-*.test.mjs` | 25.8.2、22.22.3 | 0 | 各 55 项全部通过；分别 49 秒、38 秒 |
| `node packages/studio-core/scripts/clean-checkout.mjs`（没有求解程序） | 25.8.2 | 0 | 332 项：312 通过，20 跳过 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | **2** | 只有 `.next/` 中 4 个已知的旧错误（`cache-miss-notices`），源码没有错误 |
| `npm run lint` | 25.8.2 | 0 | 无警告、无错误 |

- 全量测试见下面的审计。Linux、Windows：NOT RUN。
- 逐一破坏实现 47 处，42 处立即被发现。另外 5 处中，3 处（发布时遇到硬链接、记录放错位置、没有刷新上级目录）补充测试后已能发现；剩下 2 处（打开文件时、读完文件时各核对一次状态）单独去掉时，由读完后的第二次列表发现，属于多一层保险。
- “最近 20 毫秒内改过就等一下”没有测试：APFS 的 ctime 是纳秒精度，造不出需要它的情形。
- 原有测试没有放宽。`boundary.test.mjs` 增加了 registry 的规则和 `package.json` 中的新映射；`test/support/databases.mjs` 的 `startWorker`、`race` 多了一个可选参数。
- 对已有源码的改动：`digest.ts` 把摘要覆盖的清单单独导出为 `revisionDigestInput`，摘要不变；`storage/files.ts` 导出原有的 `sync`。协议 schema 没有改动。

### ST-101 的审计

主管另写脚本攻击，不用执行者的测试，在 Node 25.8.2 上运行：

| 攻击 | 结果 |
|---|---|
| 40 个随机草稿，用 Python 另算两种摘要 | 全部一致 |
| 5 个进程抢发 4 个版本，每版两种内容；其中 2 个在随机时刻强制结束，共 3 轮（前两轮确实结束了 2 个，第三轮它们先跑完了） | 每个版本只有一条记录，所有答复与记录一致 |
| 另一进程不停改写 30 个文件、把目录换成链接，持续 12 秒 | 没有混合的树，没有读到草稿外的内容 |
| 密钥、YAML、链接、管道、权限、目录逃逸、记录逐位损坏、命令行泄露，共 62 项 | 全部正确 |

发现并修正一处：读取途中文件被换成链接或多出硬链接时返回 `PERMISSION_DENIED`，与 ADR-0020 不符，调用方会误以为不能重试。现在统一为 `PLAN_STALE`，4 处新测试的期望随之改正，仍然拒绝。

修正后的根目录全量测试（机器负载 190 至 400，来自其他程序）：

| Node | 总数 | 通过 | 失败 | 跳过 |
|---|---|---|---|---|
| 25.8.2 | 4975 | 4967 | 4 项测试（报告列出 5 行，含子测试） | 3 |
| 22.22.3 | 4975 | 4971 | 1 | 3 |

失败都在未改动的上游测试中，Studio 的测试全部通过：

- `lib/plantuml.test.mjs`：已知，与本机 zlib 版本有关，每次都失败。
- `lib/pi-web-cli-commands`、`project-command-env`：单独重跑两次，第一次失败，第二次通过，都有时限。
- `lib/session-membership.integration`：单独重跑时有时超时；未改动的 `01131108` 在同样负载下也同样超时，两边随后都通过。
- `lib/mcp-host`（Node 22）：单独重跑两次都通过。

`tsc` 只有 `.next/` 中 4 个已知的旧错误，lint 通过。

## 规范中的矛盾

编号接续 [M0 的列表](../m0/status.md#规范与代码规范内部的矛盾)。

| ID | 矛盾 | 处理 |
|---|---|---|
| C-22 | 第 8.3 节的 `resources` 表要求 `UNIQUE(library_id, slug)`，第 5.1 节说 slug 只用于展示，不是身份 | ADR-0021：允许同名并警告。ST-104 建索引时去掉这个约束 |
| C-23 | 第 8.1 节要求按 ResourceKey 的写锁和恢复日志，Node 没有进程结束就释放的文件锁 | ADR-0021：用排他编号达到同样的效果，不需要恢复日志 |
| C-24 | 第 7.1 节的入口表只给文件名，没有入口的键名；“文件清单”“manifest”没有格式 | ADR-0020：只查写明的文件名，键名不限 |
| C-25 | 第 5.2 节说空目录“仅当需要保留时”才记录，草稿却没有办法说明需要保留 | ADR-0020：全部记录，并警告 |
| C-26 | 第 4.1 节有 `catalog/resources/`，没有说明存什么；第 4.3 节说身份的权威是目录和 CAS 清单 | ADR-0021：不建这个目录，类型和 slug 随发布记录保存 |
| C-27 | 第 8.3 节一个资源只有一个 `kind`，第 7.1 节没有说类型能否改变 | ADR-0021：不能改变 |
| C-28 | 第 24 节的示例用 `--preview` 发布，却没有说明预览怎样知道 Studio 根目录 | 命令行增加必填的 `--studio`，`studio init` 之后再重审 |

## 需要用户决定

1. 疑似密钥的文件一律拒绝，误报时只能改名或移走。是否需要一个明确的放行方式。

## 恢复入口

先核对 `git status`、分支与 HEAD，再看上面的任务表。下一步是 ST-102。
