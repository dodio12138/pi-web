# ST-001A 仓库基线

日期：2026-12-23。对应提交 `56b6f5b3522025679b16f642fea4d9a236e4e5fc`，分支 `feat/studio-m0`。
结论：`npm test`、`tsc --noEmit`、`npm run lint` 三项全部退出码 0，没有既有失败。

## 1. Git 状态

| 项 | 值 | 取得方式 |
|---|---|---|
| 工作树 | 开始时干净 | `git status --short` |
| `custom` | 与 `feat/studio-m0` 起点同为 `56b6f5b3` | `git rev-parse` |
| 与规范同步前基线 `540f0190` 的差异 | 只多 `docs/architecture/` 下 5 个文档，源码未变 | `git diff --name-only 540f0190 HEAD` |
| 上游差距 | `custom` 比本地引用 `upstream/main`（`c1c21b8d`）少 459 个提交、多 27 个；分叉点 `6d9b7434` | `git rev-list --count`，本次没有 fetch |

上游此时是 Pi Web 0.24.1、Pi 包 1.11.0、Next 16.5.1。合并不在 M0 范围，风险见第 6 节。

## 2. 环境

| 项 | 值 |
|---|---|
| 系统与硬件 | macOS 15.7.3，Intel i9-9980HK，16 逻辑核，32 GB |
| Node / npm | 25.8.2 / 11.11.1；`package.json` 要求 `>=22.19.0` |
| Node 22 | 本机没有找到，**所有结果都没有在 22.19 上验证** |
| `node:sqlite` | 可加载，`backup` 是函数，SQLite 3.54.1（只查了版本，能力测试属于 ST-004A） |
| Rust | `cargo`、`rustc` 未安装，影响 ST-005 |
| 端口 30141 | 没有监听；本次没有启动或停止任何服务 |

## 3. 依赖

锁文件 `package-lock.json`：lockfileVersion 3，SHA-256 `6b2dd61a52362a2d0b531fa0ba7d96f890e4f9a30d144d63f8576fba2157ddae`。

| 包 | 安装版本 | 许可证 | 备注 |
|---|---|---|---|
| 8 个 `@earendil-works/pi-*` | 1.5.0 | MIT | `package.json` 精确锁定 |
| next / react / typescript | 16.4.4 / 19.2.4 / 5.9.3 | MIT / MIT / Apache-2.0 | |
| typebox | 1.3.27 | MIT | 含 `typebox/compile` |
| semver | 7.8.5 | ISC | |
| js-yaml | 5.4.3 | MIT | 声明为 `^5.2.3` |
| proper-lockfile | 4.1.2 | MIT | |
| jiti | 2.7.0 | MIT | 现有测试用它加载 TS |
| ajv | 顶层没有 | — | 6.14.0 嵌在 eslint 依赖里，不能当作可用依赖 |
| yaml | 顶层没有 | — | 2.9.0 嵌在 `pi-coding-agent` 里，同上 |
| fast-check、xstate、graphology、@xyflow | 没有 | — | 规范第 27 章提到，尚未引入 |

`npm ls` 报告两个 extraneous 包：`@emnapi/runtime`、`@img/sharp-wasm32`。本次没有处理。

## 4. 目录与约定

- 目录：`app/`（路由）、`components/`、`hooks/`、`lib/`（服务端与共享逻辑）、`packages/`（目前只有 `pi-book-atlas`）、`docs/agents/`（各主题约定）、`docs/adr/`（上游编号 0001–0007）、`e2e/`、`demo/`（独立 Next 项目）。
- `package.json` 没有 `workspaces`。应用用 `@/packages/pi-book-atlas/src/...` 直接引用源码，见 `app/api/atlas/route.ts`。
- `tsconfig.json` 的 include 是 `**/*.ts`，排除 `node_modules` 与 `demo`；`eslint .` 同样覆盖 `packages/`。新包会自动进入类型检查和 lint。
- npm 发布的 `files` 只含构建产物，不含 `packages/`。
- 端口 30141，开发用 Turbopack，开发期间不运行 `next build`。Pi 包必须精确锁定，由 `lib/pi-packages.test.mjs` 检查。
- `CONTRIBUTING.md` 把独立平台、调度器列为上游范围之外；`FORK.md` 规定 `custom` 放自己的改动。Studio 只留在 fork 里。
- `.github/workflows/ci.yml` 用 Node 22.19.0，但只在推送 `main` 或开 PR 时触发，直接推 `custom` 或 `feat/*` 不会跑。

## 5. 基线结果

依次运行，没有并行。日志在仓库外的 `scratchpad/baseline/`。

| 命令 | 退出码 | 耗时 | 结果 |
|---|---|---|---|
| `npm test` | 0 | 98 s | 3415 项：3414 通过，0 失败，1 跳过 |
| `node_modules/.bin/tsc --noEmit` | 0 | 5 s（增量） | 无输出 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 0 | 26 s | 无输出，用来排除旧增量缓存的影响 |
| `npm run lint` | 0 | 46 s | 无警告、无错误 |

- 唯一跳过的是 `allows a Windows junction after its target is explicitly allowed`，只适用于 Windows。
- runner 覆盖 394 个 `*.test.mjs`：app 37、components 70、hooks 22、lib 254、packages 10、public 1。
- 三项运行后工作树都没有变化。

**运行条件与默认不同**：`HOME` 指向临时目录（内有合成 Git 身份），并取消了 `NODE_USE_SYSTEM_CA`。原因是部分测试没有设置 `PI_CODING_AGENT_DIR`，会用到真实的 `~/.pi`。
逐个检查了 322 个没有提到该变量的测试文件，有两个会在 `HOME` 下建 `.pi`：

- `lib/model-discovery.test.mjs` 写出 `.pi/agent/auth.json`（内容为 2 字节）。
- `lib/rpc-manager-widgets.test.mjs` 建出目录，没有文件。

其余 72 个文件提到了该变量，没有逐个检查。以后跑全量测试建议沿用临时 `HOME`。

NOT RUN：`npm run test:e2e`、`npm run test:terminal`（需要构建或启动服务）；`next build`（任务禁止）；Node 22.19 下的任何命令（本机没有）。

## 6. 风险

| 风险 | 影响 | 建议 |
|---|---|---|
| 落后上游 459 个提交，Pi 1.5.0 对 1.11.0 | `host-capabilities.md` 的结论只对 1.5.0 成立 | 合并后重跑其中列出的命令与探针，再信任能力表 |
| 只在 Node 25 上测过 | `node:sqlite` 与 TS 直接运行的行为可能与 22.19 不同 | ST-004 前准备 Node 22.19，或以开 PR 的方式跑 CI |
| 没有 Rust | ST-005 的 PubGrub 子进程无法构建 | 安装工具链需用户同意，否则写替代 ADR |
| `custom` 推送不触发 CI | 回归只能靠本地发现 | ST-004B 决定是否加触发分支 |
