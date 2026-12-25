# UI-ADR-0035 Studio 接入 Pi Web 的服务端

- 状态：Accepted（主管审计，2026-12-25）
- 日期：2026-12-25
- 适用版本：Studio V1.0 / M2 之后的小界面，第一步；schemaVersion 1

## 问题

M0 到 M2 的功能只能在命令行上用。用户 2026-12-25 决定在 M3 之前做一个小界面，分三步：服务端、界面、让 Pi 读取应用好的 Skill。这里只定第一步：开关放在哪里，关着时怎样保证和以前一样，浏览器能要求什么、不能要求什么，一次要几十秒的应用怎样不受页面影响。

## 来源

规范第 16、24、30.5 节；[M0-ADR-0003](../../m0/adr/0003-feature-flags.md)；[M2-ADR-0029](../../m2/adr/0029-project-resolution.md) 至 [0032](../../m2/adr/0032-conflict-choices.md)、[0034](../../m2/adr/0034-worktrees.md)；`docs/agents/files-and-access.md`；`lib/studio-*.ts`、`app/api/studio/`。

## 决策

### 开关

Pi Web 自己的文件 `pi-web-studio.json`，与它的其他文件一起放在 agent 目录，不写进 Pi 的 `settings.json`：

```json
{ "schemaVersion": 1, "enabled": true, "studioRoot": "<目录>", "solverPath": "<可以没有>" }
```

1. 没有这个文件就是关。损坏、字段不认识或版本更新，是错误，每个接口都这样回答，不当作关，也不覆盖。
2. `enabled` 同时是 ADR-0003 的 `studioCore` 和 `resourceAssembly`。现在的功能就是装配资源，只开前一个没有东西可看，所以只有一个开关。其余五个开关仍然没有做。
3. **关着时，Studio 的代码不加载，什么文件都不建，除设置以外的接口一律 404。** 代码只由 `lib/studio-service.ts` 用动态 `import()` 引入。在关着时选择或新建目录会加载它，因为要确认那是一个 Studio。
4. 选择目录、打开开关之前都先读 `studio.yaml`。关掉不检查任何东西，所以目录不见了也能关。

### 接口

`app/api/studio/` 之下，每个只读取请求、调用 `studio-core` 的一个函数、转换结果：

| 接口 | 内容 |
|---|---|
| `GET`、`PUT settings` | 上面的文件；`create: { name }` 新建 Studio；求解程序是否找到 |
| `GET project?cwd=` | `none`、`otherStudio`、`unregistered`、`elsewhere`、`ready`。后两种还有绑定、锁定的版本、现在会新选的最好版本、许可是否不明、有没有被中断的改动 |
| `POST project` | `action`：`create`、`register`、`recover` |
| `GET resources`、`GET resources/<库>/<资源>/<版本>` | 按这个项目能看到的；`&file=` 给出一个文本文件，最多 256 KiB |
| `POST bind`、`unbind` | 必须写 `apply`，不写是 400 |
| `POST preview`、`apply` | 与命令行的 `--json` 相同，另有每个发布的许可和请求的权限 |

1. **`elsewhere`** 是登记在别处的同一个项目，例如 Git 工作树。它与 `ready` 一样能用，因为每个接口都把 `cwd` 作为 ADR-0034 的 `at` 传下去，从不改用登记的位置：那个目录可能不在允许的范围内。
2. 读一个项目的概况是 `studio-core` 的新函数 `locateProject` 和 `readProjectOverview`。“会新选的最好版本”用解析器自己的判断，不另写一份。

### 谁能要求什么

1. 每个接口都检查 `isApiRequestAllowed`，写入还要 JSON；网页密码由 `proxy.ts` 管。
2. `cwd` 用文件树写入时的同一个检查（`resolveManagedDirectory`）：在允许的目录内，链接解开之后也在，没有 `..`，不在 `.git` 里。之后只用解开链接的路径。
3. Studio 的位置只来自设置，请求里没有这个字段。除设置以外，任何回答都不含本机路径；`register` 只说以前是否登记在别处，不说在哪里。
4. 设置里的 `solverPath` 是服务器会运行的程序。能写它的人本来就能用 Pi Web 的终端，没有多给什么。

### 错误

`{ "error": { code, message, details } }`，就是 `toPublic()` 的内容。状态码只由 `lib/studio-http.ts` 中的一张表决定：

| 状态码 | 错误码 |
|---|---|
| 400、415 | 请求本身不对（`INVALID_SCHEMA`） |
| 403 | `PERMISSION_DENIED`，包括不允许的目录和跨站请求 |
| 404 | `NOT_FOUND_OR_DENIED`：关着、看不到、不存在 |
| 409 | `PLAN_STALE`、`DIRTY_CONFLICT`、`IDENTITY_CONFLICT`、`RECOVERY_REQUIRED`，以及写锁被占用（`SOURCE_UNAVAILABLE` 的 `busy`） |
| 422 | 内容不成立：`INVALID_SCHEMA`、`UNSATISFIABLE`、`PLAN_INVALID`、`SOURCE_INCOMPLETE` 等；**预览没有解析成功一律是 422**，不论错误码，并带着解释 |
| 500 | 损坏（`INTEGRITY_FAILED`）；没有预料到的错误，原文只进服务器日志 |
| 503 | Studio 的目录不在；其他来源不可用 |

`bind`、`unbind` 不能改写时是 409，另有 `change.yaml` 供人放进去。预览有文件冲突仍是 200，冲突在计划里。

### 应用不依赖页面

`apply` 不把请求的取消信号传给 `studio-core`，所以页面关掉之后照常做完。没有收到回答的页面把同样的请求再发一次：做完了就回答 `unchanged`，还在做就等 5 秒后回答 409。服务器进程结束则按 ADR-0030 恢复，`isInterrupted` 会说出来。

### 写锁的文件

ADR-0030 说明，持有写锁的进程自己打开再关闭 `.studio/write-lock.sqlite`，锁就会丢。现在持有锁的就是 Pi Web。`lib/studio-lock-file.ts` 认出这个文件，下面四处拒绝它：文件接口的全部读取（查看、下载、监视等）、HTML 预览、文本编辑、Git 差异。按 inode 比较，所以换大小写或经过链接也认得出。目录照常可以列出，`.studio/` 里的其他文件照常可以看。

检索不打开它：文件检索只读名称，会话检索只读会话。Git 状态统计新文件行数时跳过空文件，而它总是空的。

### 求解程序

设置中的 `solverPath`，没有时用 `STUDIO_SOLVER_PATH`，再没有时用这份代码中构建的。写明的那个找不到时不换用别的。找不到时设置接口说明，`frozen` 仍然可用。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 接口 | 启动命令行，读它的 JSON | 每次多一个进程；发布的包里没有源码可运行 |
| 开关 | 两个开关 | 用户分不清，中间状态没有用处 |
| 应用 | 后台任务加进度接口 | 要保存任务并决定何时丢掉；同一请求可以重发，已经够用 |
| 登记在别处 | 自动改为登记这里 | 每打开一个工作树就会互相抢 |
| 写锁文件 | 拒绝整个 `.studio/` | 被换下的文件和 Skill 都在里面，人要能看 |
| 失败的预览 | 按错误码给状态 | 策略不允许某个发布会变成 403，与不许访问分不清 |

## 后果

- Pi 的 `read`、`edit`、`write` 和子 Agent 的 `input_files` 也在这个进程里，第三步起也拦住了（[ADR-0037](0037-skills-for-pi.md)）。**第三方扩展自己打开这个文件的，拦不住：** 恰好在应用途中，锁会提前放开；同一进程内的写者仍然互斥，只有另一个 Studio 进程能进来。
- 上传、改名和删除不打开这个文件，但能换掉或去掉它，与 ADR-0030 写明的手动删除 `.studio/` 相同。
- 发布到 npm 的包有打包好的 Studio 代码，没有求解程序，所以在那里除 `frozen` 以外都要自己写 `solverPath`。
- 项目必须就是会话的目录。会话开在项目的子目录里，会回答 `none`。
- `project.yaml` 读不了时，`recover` 也会拒绝，要先修好它（ADR-0034）。命令行不写 `--at` 时没有这个限制。
- 每次请求都重新读目录和设置，没有缓存。

## 验证

`app/api/studio/off.test.mjs`、`routes.test.mjs`、`plan.test.mjs`，`lib/studio-settings.test.mjs`、`studio-lock-file.test.mjs`，`packages/studio-core/test/project-overview.test.mjs`。`plan.test.mjs` 需要求解程序，由 CI 的求解任务运行。`next dev` 和 `next build --webpack` 的运行结果见 [status.md](../status.md)。Windows：NOT RUN。

## 何时重审

求解程序有了平台安装包；应用需要显示进度。
