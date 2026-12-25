# Studio 小界面的状态

更新：2026-12-25。分支 `feat/studio-m0`。第一步基于 `c9e17a8d`，第三步基于 `6db971e9`。M2 的记录见 [m2/status.md](../m2/status.md)。
“PASS”表示主管已独立审计并验收，“待审计”表示只有执行者自测。

用户 2026-12-25 决定在 M3 之前做这个界面，分三步。规范第 28 节没有它，编号 UI-1 至 UI-3 是这里起的。

## 任务

| Task | 状态 | 文件 | 测试命令与 exit code | 证据/风险 | 下一步 |
|---|---|---|---|---|---|
| UI-1 开关和接口 | PASS | [ADR-0035](adr/0035-studio-in-pi-web.md)；`app/api/studio/`，`lib/studio-*.ts`，`packages/studio-core/src/project/overview.ts` | `app/api/studio/*.test.mjs`、`lib/studio-*.test.mjs`、`project-overview.test.mjs`；结果见下 | Agent 的 `read` 工具能让写锁提前放开，UI-3 已处理 | UI-2 |
| UI-2 界面：资源、绑定、预览、应用 | PASS | [ADR-0036](adr/0036-studio-tab.md)；`components/studio/`，`e2e/studio.mjs` | `components/studio/*.test.mjs`、`e2e/studio.mjs`；结果见下 | 每次回到窗口都要一次预览，已应用的文件多时要几秒 | 主管审计 |
| UI-3 Pi 读取应用好的 Skill | PASS | [ADR-0037](adr/0037-skills-for-pi.md)；`lib/studio-session.ts`，`lib/studio-skills.ts`，`packages/studio-core/src/project/applied-skills.ts` | `app/api/studio/skills.test.mjs`、`project-skills.test.mjs`、`lib/studio-lock-file.test.mjs`、`e2e/studio.mjs`；结果见下 | 50 个 Skill 加一个 180 MB 的，每次开始多 1.15 秒；第三方扩展的工具仍能碰写锁文件 | 主管审计 |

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

### UI-2 的运行结果

执行者自测。macOS Intel，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`。浏览器是 Playwright 的 Chromium 无界面版（1260；仓库的 Playwright 对应 1259，本机没有）。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| `components/`、`app/api/studio/`、`app/*.test.mjs`、`lib/studio*`、`lib/i18n/`、`lib/agent-docs`、`lib/atlas-settings`、`studio-core` 的全部测试 | 25.8.2、22.22.3 | 0、0 | 各 1487 项，全部通过，0 跳过；25.8.2 的那次之后又改了文字方向和几处测试，受影响的 101 项重跑通过 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | **2** | 只有 `.next/` 中 4 个已知的旧错误 |
| `npm run lint` | 25.8.2 | 0 | 1 个已知的警告 |
| `npm run build`（在仓库外的副本里） | 25.8.2 | 0 | |
| `node e2e/studio.mjs`（在仓库外的副本里） | 25.8.2 | 0 | `next dev` 和 `E2E_SERVER_MODE=start` 都通过 |

- 逐一破坏实现 20 处。有 3 处起初没有被发现（移除的行不计入数字、多问一次预览、“更新”只比较是否不同），补了测试后都能发现。
- 改动的原有测试：`registry-index`、`registry-cli`、`project-plan` 的期望值各多一个新字段；`AppShell.top-bar-title` 的标签从 6 个变为 7 个，并加上新的宽度；`routes`、`plan` 各多一条断言。没有放宽的。
- 顶栏实测（英文）：Atlas 按钮 69 像素，Studio 按钮 77 像素。原来估计的 950 正好，不变；Studio 打开时是 1030。
- 截图 1440、900、375 宽，浅色、深色和高对比，英文、中文、阿拉伯文，另有强制从右到左的一组。没有覆盖每个状态与每种组合：主要画面有 8 种组合，其余状态有 4 种。
- 看截图改掉的：数字与列表行数对不上；每行的“还没应用”太抢眼；选中的冲突按钮与“应用”一样重；阿拉伯文句子以英文名称开头时语序颠倒；手机上冲突的按钮挤在一起；写错文件夹时的报错看不懂。
- 真实浏览器里发现并修正的：保存失败后焦点离开输入框；移除后的一行在预览到达时消失；取消输入后焦点丢失。

NOT RUN：CI 上的新步骤，`e2e/run.mjs`，仓库全量测试，真实的手机和 Safari、Firefox，读屏软件，Linux，Windows。没有人试用过。

### UI-2 的审计

主管读了接线、应用的状态和核心的改动，看了各种宽度和深浅色的截图，再用真实的浏览器（Chromium，编译后的服务器）走了一遍，10 项核对全部正确：用户 108 个真实 Skill 的副本（仓库外），从不是项目开始，搜索、看详情、加入 3 个、预览、应用；两个标签页同时应用同一个项目，只装一次，两边都正确收尾；应用时切到另一个项目，那个项目没有被碰；别处改了绑定，回到窗口就看得到；页面没有报错。

修正一处设计：两个列表原来每行标出“许可不明”。真实数据中 110 个 Skill 有 96 个没写许可，满屏警告等于没有。现在只在详情和预览中说一次，为它给索引加的一次迁移也一并撤掉。修正后重新编译并走完了上面的流程。

根目录全量测试 5345 项：Node 22.22.3 通过 5342、0 失败、3 跳过；Node 25.8.2 通过 5340、失败 2、3 跳过。失败的是已知的 `lib/plantuml.test.mjs`，和高负载时超时的 `lib/mcp-test.test.mjs` 1 项，后者单独重跑 3 次都通过。CI 新增的端到端步骤、Safari、Firefox、真实手机、屏幕朗读：NOT RUN，也还没有别人用过。

### UI-3 的运行结果

执行者自测。macOS Intel，临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`，机器负载约 4 至 11。

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| `lib/` 中的 `rpc-manager`、`subagent`、`side`、`skill`、`studio`、`startup`、`builtin`、`mcp-read-only`、`project-trust`、`project-command`、`chat-only`、`pi-packages`、`agent-docs`、`i18n`，`app/api/` 中的 `studio`、`skills`、`agent`，`components/` 中的 `studio`、`AppShell`、`Skills`，`studio-core` 的全部测试 | 25.8.2、22.22.3 | 0、0 | 各 1361 项，1360 通过，1 跳过；344 秒、353 秒 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | **2** | 只有 `.next/` 中 4 个已知的旧错误 |
| `npm run lint` | 25.8.2 | 0 | 1 个已知的警告 |
| `node e2e/studio.mjs`（在仓库外的副本里，`next dev`） | 25.8.2 | 0 | 新增：应用一个 Skill，看到提示，重新加载，会话有了 `/skill:` 命令 |

- 新增 14 项测试，约 20 秒：`skills.test.mjs` 9 项，`project-skills.test.mjs` 4 项，`studio-lock-file.test.mjs` 1 项；另有 `StudioPanel.test.mjs` 1 项。
- 逐一破坏实现 21 处。起初有 2 处没有被发现：记录指向项目里另一份相同的内容，补了断言后能发现；应用之后立刻忘记那条提示，只有 `e2e/studio.mjs` 能发现，已实际验证。
- 改动的原有测试：`off.test.mjs` 多了会话和 Skill 列表的一段；`studio-lock-file.test.mjs` 的一个辅助函数多了参数；`StudioPanel.test.mjs` 的公共属性多了两个；`e2e/studio.mjs` 多了一段，它的样例 Skill 换成有 `name` 和 `description` 的。没有放宽的。
- 真实的浏览器（Chromium，`next dev`，一个把系统提示词中的 Skill 列表原样回答的假模型）：应用之后，打开着的会话仍回答没有；按提示里的按钮重新加载后有了；`/skill:` 菜单在旧会话和新会话的输入框里都有，发出后带着正文；设置里能看到来自哪个路径，开关回答“只读”；改动目录之后，新会话说明没有加载和原因。页面没有报错。
- 耗时见 ADR-0037。

NOT RUN：仓库全量测试，`next build`，`e2e/run.mjs`，CI，真实的模型，`grep` 和 `find` 工具碰写锁文件（它们启动别的程序，要先下载），Linux，Windows。

### UI-3 的审计

主管通读全部新代码和对上游文件的改动，用 Pi Web 自己的会话代码和假的模型另写脚本：

| 攻击 | 结果 |
|---|---|
| 45 秒里不停换版本应用（48 次），同时启动或重新载入会话 133 次 | 没有一次启动失败；提示中的说明与目录的版本始终一致；1 次恰好碰上文件正在改，那次没有载入，并给出提示；安静下来后照常载入 |
| 用户 30 个真实 Skill 的副本（经同意，在仓库外） | 全部出现在系统提示和 `/skill:` 命令中，Pi 没有诊断；连同首次载入代码，会话启动 3.3 秒；关掉 Studio 后一个都没有 |

产品代码没有要修正的。

根目录全量测试 5360 项：Node 22.22.3 通过 5357、0 失败、3 跳过；Node 25.8.2 通过 5356、失败 1、3 跳过，失败的是已知的 `lib/plantuml.test.mjs`。`tsc` 只有 4 个已知的旧错误，lint 只有 1 条来自上游测试工具的警告。

### 小界面的结论

三步都已完成。没有验证的：真实的模型、Windows、Safari、Firefox、真实手机、屏幕朗读，也还没有别人用过。求解程序仍要自己编译。

经用户同意推送 `37b14770` 后，[Linux CI 51805622942](https://github.com/dodio12138/pi-web/actions/runs/51805622942) 的三个任务一次通过，取代上面各步中 Linux 与 CI 的 NOT RUN：

| 任务 | 结果 |
|---|---|
| `checks` | 5360 项：通过 5292、0 失败、68 跳过，其中 63 项因为这里没有求解程序 |
| `solver` | 需要求解程序的测试文件全部运行：核心 93 项、`app/api/studio` 12 项，0 失败、0 跳过 |
| `e2e` | `next build`、原有的端到端测试、编译求解程序、`e2e/studio.mjs`（Chromium，正式构建）都通过 |

## 规范中的矛盾

编号接续 [M2 的列表](../m2/status.md#规范中的矛盾)。

| ID | 矛盾 | 处理 |
|---|---|---|
| C-71 | 第 30.5 节把 `studioCore` 和 `resourceAssembly` 分成两个开关，现在的界面只有装配这一件事 | ADR-0035：一个 `enabled` 代表两者，其余的仍然没有 |

## 恢复入口

先核对 `git status`、分支与 HEAD，再看上面的任务表。
