# Studio 小界面的状态

更新：2026-12-25。分支 `feat/studio-m0`。第一步基于 `c9e17a8d`。M2 的记录见 [m2/status.md](../m2/status.md)。
“PASS”表示主管已独立审计并验收，“待审计”表示只有执行者自测。

用户 2026-12-25 决定在 M3 之前做这个界面，分三步。规范第 28 节没有它，编号 UI-1 至 UI-3 是这里起的。

## 任务

| Task | 状态 | 文件 | 测试命令与 exit code | 证据/风险 | 下一步 |
|---|---|---|---|---|---|
| UI-1 开关和接口 | PASS | [ADR-0035](adr/0035-studio-in-pi-web.md)；`app/api/studio/`，`lib/studio-*.ts`，`packages/studio-core/src/project/overview.ts` | `app/api/studio/*.test.mjs`、`lib/studio-*.test.mjs`、`project-overview.test.mjs`；结果见下 | Agent 的 `read` 工具能让写锁提前放开，见 ADR-0035，留给 UI-3 | UI-2 |
| UI-2 界面：资源、绑定、预览、应用 | NOT RUN | — | — | — | 先给用户看方案 |
| UI-3 Pi 读取应用好的 Skill | NOT RUN | — | — | — | 依赖 UI-2 |

### UI-1 的运行结果

执行者自测。macOS Intel，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`，机器负载约 4 至 20。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| `studio-core` 的全部测试，以及 `app/`、`lib/` 中受影响的（文件、预览、Git、编辑、工作树、登录、`agent-docs`、Studio 自己的） | 25.8.2、22.22.3 | 1、0 | 各 733 项，0 跳过；201 秒、184 秒。25.8.2 失败 1 项：运行时这份文件还没有写，文档链接的检查找不到它。写好后单独重跑通过 |
| 只跑新增的测试 | 25.8.2、22.22.3 | 0 | 19 项全部通过；各 21 秒 |
| `npm run test:solver`（在仓库外的副本里） | 25.8.2 | 0 | 88 项和 3 项，全部通过，0 跳过 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | **2** | 只有 `.next/` 中 4 个已知的旧错误，源码没有错误 |
| `npm run lint` | 25.8.2 | 0 | 1 个已知的警告（`react-hook-shim.mjs`），无错误 |

- 新增 19 项测试。需要求解程序的 3 项在没有它时跳过，由 CI 的求解任务运行：`test-solver.mjs` 现在也找 `app/api/studio/` 中的测试。
- 逐一破坏实现 28 处，全部被测试发现。
- 改动的原有测试：没有。
- 自测中发现并修正：两个请求同时改设置，一个会把另一个刚选的目录改回去；日志读不懂的中断，概况会整个报错，现在 `isInterrupted` 为真。
- 对已有源码的改动：`app/api/files/[...path]/route.ts`、`lib/html-preview.ts`、`lib/text-edit-write.ts`、`lib/git-changes.ts` 各加一处写锁文件的判断；`studio-core` 只增加 `overview.ts` 和它的导出。

**真实的服务器**（在仓库外的副本里，各有自己的 agent 目录）：`next dev`（Turbopack）和 `next build --webpack` 之后的 `next start` 都能用。同一个脚本从关着开始，新建 Studio 和项目、绑定、预览、应用一个 Skill 和一个 1,000 个文件的素材，再关掉。各跑两次：

| 检查 | `next start` | `next dev` |
|---|---|---|
| 关着时加载的 Studio 代码 | 没有；打开后才加载它的 chunk | 没有 |
| 关着时建立的文件 | 没有，agent 目录也没有 | 没有 |
| 预览 1,000 个文件 | 0.4、0.6 秒 | 0.4、0.6 秒 |
| 应用 1,000 个文件，5 秒后页面断开 | 照常做完，约 30 秒（断开时还在暂存） | 照常做完，约 28 秒 |
| 其间事件循环最长的一次停顿 | 55、40 毫秒 | 108、114 毫秒，不算编译用的进程 |
| 同一个应用再发一次 | `unchanged`，2.2、2.9 秒 | `unchanged`，1.6、1.8 秒 |

停顿由服务器进程中的 `monitorEventLoopDelay` 测得，每 200 毫秒取一次最大值。脚本没有入库。

端到端测试、Linux、Windows、断电、真实写满磁盘：NOT RUN。

### UI-1 的审计

主管通读全部新代码，另写脚本，在仓库外的副本里对真实的 `next dev` 攻击，135 项核对全部正确：关着时除设置外都是 404，也不建文件；别的网站、别的主机名和不是 JSON 的请求被拒；13 种不该碰的 `cwd`（没有打开过的、链接、相对路径、系统目录、Studio 自己的目录）全部被拒，也没有写到外面；看不到的资源不出现名称；两个应用同时发，一个做完，另一个是 200 或 409；页面在 1.2 秒后断开，应用照常做完；服务器在改文件时被 `SIGKILL` 结束 3 次，重启后都能恢复再做完；设置文件损坏时报错，不被覆盖。

根目录全量测试 5318 项：Node 22.22.3 通过 5315、0 失败、3 跳过；Node 25.8.2 通过 5314、失败 1、3 跳过。失败的是已知的 `lib/plantuml.test.mjs`。

## 规范中的矛盾

编号接续 [M2 的列表](../m2/status.md#规范中的矛盾)。

| ID | 矛盾 | 处理 |
|---|---|---|
| C-71 | 第 30.5 节把 `studioCore` 和 `resourceAssembly` 分成两个开关，现在的界面只有装配这一件事 | ADR-0035：一个 `enabled` 代表两者，其余的仍然没有 |

## 恢复入口

先核对 `git status`、分支与 HEAD，再看上面的任务表。
