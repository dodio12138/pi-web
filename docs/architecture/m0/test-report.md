# M0 测试报告

日期：2026-12-23。代码提交 `7b9decaa`，分支 `feat/studio-m0`，起点 `56b6f5b3`。由主管运行，不是执行者自测。
结论：16 个验收编号全部通过，没有新回归。只在一台 macOS Intel 上验证过。

## 环境

macOS 15.7.3，Intel i9-9980HK，32 GB。Node 22.22.3（最低版本，SQLite 3.51.3）与 25.8.2（SQLite 3.54.1）；Rust 1.100.1；Pi SDK 1.5.0。
每次使用新的临时 `HOME`，取消 `NODE_USE_SYSTEM_CA`。没有读真实会话，没有真实凭据，没有请求真实模型，没有运行 `next build`。

## 命令与结果

| 命令 | Node | 退出码 | 结果 |
|---|---|---|---|
| 根目录全量测试（`npm test` 的同一组文件，并发 6） | 25.8.2 | 0 | 3691 项：3690 通过，0 失败，1 跳过；271 秒 |
| 同上 | 22.22.3 | 0 | 3691 项：3690 通过，0 失败，1 跳过；267 秒 |
| `node_modules/.bin/tsc --noEmit --incremental false` | 25.8.2 | 0 | 无输出 |
| `npm run lint` | 25.8.2 | 0 | 无警告、无错误 |
| `node packages/studio-core/scripts/clean-checkout.mjs` | 25.8.2、22.22.3 | 0 | 各 276 项：256 通过，20 跳过（干净副本里没有求解程序） |
| `npm run test:solver`（在 `packages/studio-core`） | 22.22.3 | 0 | fmt、clippy、构建通过；Rust 7 项、求解 39 项通过，0 跳过 |
| 两个 Studio 包的测试，`STUDIO_REQUIRE_SOLVER=1` | 25.8.2 | 0 | 276 项全部通过，0 跳过 |

前四行同时运行，用的是提交前的工作树；提交时只再改了文档。后三行在提交之后运行。日志在仓库外的临时目录，不随仓库保存；重跑以上命令即可复现。

**回归对比：** 基线 3415 项（3414 通过、1 跳过）；现在 3691 项，多出的正是两个 Studio 包的 276 项。跳过的那一项在基线中就跳过。Atlas 的测试包含在内。

## 验收编号

“项数”是标题带该编号的测试，一项可以对应多个编号。

| 编号 | 项数 | 结果 | 所在文件 |
|---|---|---|---|
| M0-P01 版本与 ID | 6 | 通过 | `protocol.test.mjs` 等 |
| M0-P02 规范化与摘要 | 9 | 通过 | `digest.test.mjs`、`decode.test.mjs` |
| M0-P03 文件树摘要 | 2 | 通过 | `digest.test.mjs` |
| M0-P04 安全路径 | 9 | 通过 | `path.test.mjs` |
| M0-P05 YAML 攻击 | 5 | 通过 | `decode.test.mjs` |
| M0-P06 同名与多版本 | 3 | 通过 | `lock.test.mjs` 等 |
| M0-P07 原文引用 | 10 | 通过 | `spans.test.mjs`、adapter 的 `source.test.mjs` |
| M0-DB01 事务与并发 | 24 | 通过 | `storage-connection`、`storage-transaction` |
| M0-DB02 检索、迁移、备份 | 27 | 通过 | `storage-migration`、`storage-backup`、`storage-search` |
| M0-S01 冲突解释 | 1 | 通过 | `resolver.test.mjs`；另有 4 项用规范第 29 节的编号 S01 |
| M0-S02 锁与预发布 | 5 | 通过 | `resolver.test.mjs` |
| M0-S03 可选、冲突、环、不完整、取消 | 6 | 通过 | `resolver.test.mjs` |
| M0-H01 分支与截断点 | 7 | 通过 | adapter 的 `import.test.mjs`、`sdk-parity.test.mjs` |
| M0-H02 SSE 与能力 | 1 | 通过 | adapter 的 `pi-host.test.mjs`；事件与能力另见 `events`、`capabilities` |
| M0-H03 观察与 shadow | 2 | 通过 | adapter 的 `pi-host.test.mjs` |
| M0-REG 回归与文档 | 4 | 通过 | `boundary`、`docs`，以及上面的全量对比 |

## 模拟与真实

| 类别 | 内容 | 结果 |
|---|---|---|
| 合成数据 | 协议、存储、求解、会话导入 | 通过 |
| 真实程序 | SQLite 文件与强制结束进程、Rust 求解程序、Pi SDK 1.5.0 加本机假模型服务 | 通过 |
| 真实模型、凭据、会话 | — | NOT RUN（任务禁止） |

## 主管的独立检查

检查程序由主管另写，不使用执行者的检查代码，放在仓库外。

| 对象 | 方法 | 结果 |
|---|---|---|
| 协议 | 自选反例 | 发现 3 处问题，已修正并复验 |
| 存储 | 绕过句柄限制；14 次随机 `SIGKILL` | 发现 4 处问题：3 处已修正并复验，1 处记为已知误报（`C++`、`C#`） |
| 求解 | 自写穷举，对照 4,541 次求解、11,034 次锁校验 | 0 不一致 |
| 会话 | 随机损坏文件，38 万次读取分支；3,917 次引用；边写边读约 780 次 | 0 错误 |

会话检查的脚本最初有两处错误（填充越界、把一个表情符号拆成两半写入），修正后才得到上面的结果。

## 出现过的失败

| 失败 | 判断 |
|---|---|
| `lib/model-runtime.integration.test.mjs` 一项，Node 25，高负载时一次 | 本次没有改动相关代码；单独跑 3 次和主管的全量复跑都通过。可能是 200 毫秒时限太紧，未证实 |
| `lib/session-membership.integration.test.mjs` 清理目录时 `ENOTEMPTY`，一次 | 未再出现，原因未证实 |

## NOT RUN

| 项目 | 原因 | 下一步 |
|---|---|---|
| Linux | 没有环境 | 推送后由 CI 运行；M1 开始前完成 |
| Windows、Apple 芯片 | 没有环境 | 定下平台清单后加 CI；Windows 的安全路径检查目前直接返回不支持 |
| 求解程序的平台包 | 按决定不在 M0 构建 | M1 接入界面之前 |
| 真实模型；`openai-completions` 以外的协议；自动压缩 | 需要授权或凭据 | M3 之前，由用户授权 |
| 断电、网络盘、真实写满磁盘 | 没有条件 | 正式存放用户数据之前评估 |
| 10,000 节点的性能测试 | 计划列为后续建议 | 有真实规模的目录时 |
