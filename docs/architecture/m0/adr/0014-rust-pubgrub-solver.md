# M0-ADR-0014 用 Rust PubGrub 求解，作为独立程序运行

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；pubgrub 0.4.0，macOS Intel
- 相关：语义见 [M0-ADR-0015](0015-resolver-semantics.md)

## 问题

规范第 9.3 节推荐 Rust PubGrub，但要求先证明编码正确。需要定下用不用它、怎样接到 TypeScript，以及没有 Rust 的用户怎么办。

## 来源

规范第 9.2、9.3 节；计划 ST-005；用户同意安装 Rust；[pubgrub 0.4.0](https://docs.rs/pubgrub/0.4.0/pubgrub/) 的文档与源码；`packages/studio-solver/`、`packages/studio-core/src/resolver/`。

## 决策

### 采用

1. 直接采用 `pubgrub` 0.4.0，不另写求解器。仓库里没有第二套求解代码；穷举搜索只在测试里。
2. 新 crate `packages/studio-solver`，直接依赖只有 pubgrub 0.4.0、serde 1.0.230、serde_json 1.0.157，版本精确固定，`Cargo.lock` 入库。需要 Rust 1.92。
3. 许可：pubgrub、version-ranges 是 MPL-2.0，priority-queue 是 LGPL-3.0 或 MPL-2.0（按 MPL-2.0 使用），其余直接依赖是 MIT 或 Apache-2.0。MPL 只约束它自己的文件：分发程序时要附许可，并说明这些 crate 的源码在哪里。我们没有修改它们。

### 分工

| 一侧 | 负责 | 不做 |
|---|---|---|
| TypeScript | 读取请求、核对摘要、用 node-semver 判断版本和范围、排好候选顺序、写锁草案、独立校验 | 搜索 |
| Rust | 在编号之间求解、选最优、找最小解释 | 解析版本和范围；读文件、网络、时钟、环境变量 |

传给 Rust 的只有数字和规则种类，没有版本文本。两边不可能对同一范围有不同理解。

### 约束怎样写给 PubGrub

| 约束 | 写法 |
|---|---|
| 根 binding | 合成根依赖“binding”，后者再依赖目标，解释时能指出是哪个 binding |
| required、已启用的 optional | 候选依赖目标的允许集合 |
| conflict | 目标多一个“缺席”版本，它没有依赖；允许集合是补集加“缺席” |
| 环境、策略不允许的候选 | 标为不可用，原因是规则编号 |
| 环 | 求出解后检查；有环就加一条“环上至少一个成员要换”，再求解 |

- PubGrub 不能表示包约束自己。依赖自己由我们判断：版本不在范围内就是无解，在范围内是一个成员的环。
- PubGrub 不保证结果最优。每个偏好都是一次单独的提问：“加上这个限制还有解吗”。结果只取决于约束，与搜索顺序无关。
- 推导树给出的原因足够但不一定最少。我们逐个去掉再问，直到每一条都必要。

### 进程

1. 每次求解启动一个进程：不经过 shell，不查 `PATH`，不传环境变量。请求走标准输入，回答走标准输出。
2. 输入、输出和时间都有上限。超时或取消时用 `SIGKILL` 结束。
3. 回答必须是严格 JSON，字段不多不少，编号都在本次请求的范围内。协议版本不同时单独报错。
4. 有解的回答还要通过独立校验器，才会变成锁草案。
5. 程序本身的失败都有自己的结果，不会变成“无解”：

| 情况 | code | `solverFailure` |
|---|---|---|
| 没有安装、不能执行 | `UNSUPPORTED_CAPABILITY`（`resolver.solver`） | `missing` |
| 崩溃、非零退出 | `UNKNOWN` | `crashed` |
| 回答不合格式 | `UNKNOWN` | `invalidAnswer` |
| 解没有通过校验 | `UNKNOWN` | `unverified` |
| 程序不接受请求 | `UNKNOWN` | `rejectedRequest` |
| 协议版本不同 | `UNSUPPORTED_VERSION`（`SolverAnswer`） | `protocol` |
| 输入、输出过大 | `BUDGET_EXCEEDED` | `inputTooLarge`、`outputTooLarge` |
| 超时；用户取消 | `CANCELLED`（`timeout`；`requested`） | `timeout`、`aborted` |

### 分发（用户已决定：A）

npm 用户多半没有 Rust。M0 只从源码构建，没有发布任何程序。

| 方案 | 好处 | 代价 |
|---|---|---|
| A. 每个平台一个 npm 可选依赖包，内含编译好的程序 | 用户无感；`npm install` 只下载自己的平台；本机构建约 0.8 MB | CI 要为每个平台构建和发布；没有覆盖的平台不能求解 |
| B. 编译成 WASM，在 worker 里运行 | 一份文件用于所有平台，不启动进程 | 没有试过；现在靠 1 GiB 的线程栈避免溢出，WASM 要另想办法；取消要靠结束 worker |
| C. 安装时从源码编译 | 不用发布程序 | 用户必须装 Rust |
| D. 第一次使用时下载 | 包最小 | 离线不可用；要自己做校验和更新 |

**采用 A**（用户 2026-12-23 决定），在 M1 接入界面之前实现；M0 只记录决定，没有构建或发布任何平台包。

- 主包用 `optionalDependencies` 列出各平台包，版本精确固定；平台包用 `os`、`cpu`（Linux 另加 `libc`）限定，只含程序、许可和 MPL 源码位置，没有安装脚本。
- 平台包缺失时不影响安装和其他功能：`frozen` 恢复仍可用，其他模式报 `resolver.solver`。B 可以作为没有覆盖的平台的后备，`SolverPort` 只有一个方法，换成 B 不影响其他代码。
- 待定：平台清单，以及包名所用的 npm scope。现在的主包名 `@agegr/pi-web` 属于上游，从 fork 发布要用自己有权限的 scope。
- 每次发布到 npm 都要用户确认。

## 候选

| 方案 | 放弃的原因 |
|---|---|
| 自己用 TypeScript 写求解器 | 要自己证明完备和不会指数爆炸；用户已选定 Rust |
| npm 的 `pubgrub-ts` 0.1.0、`@cordisjs/solvent` 0.1.0 | 刚发布或几乎没人用，没有可依据的可靠性 |
| `logic-solver`（MiniSat） | 2016 年后没有更新；SAT 的失败原因不容易说明 |
| 解释范围也放到 Rust | 规范禁止两边各自解释 |
| 常驻服务或原生模块 | 求解是一次性的纯计算；原生模块有 ABI 问题，崩溃会带走宿主 |

## 后果

- 完整测试需要 Rust。普通 `npm test` 在没有程序时跳过需要它的测试并写明原因；`packages/studio-core` 的 `npm run test:solver` 会构建程序，不允许跳过。
- “无解”的结论来自 pubgrub，运行时没有第二个求解器复核。它的依据是与穷举的对照测试。

## 验证

- `cargo test`：4,000 个随机小问题与穷举逐一对照，比较有没有解、最优解、失败原因、解释是否最小。另以种子 7 跑过 300,000 个。
- `test/resolver.test.mjs`、`test/resolver-process.test.mjs`；随机对照的数量见 [status.md](../status.md) “第四批”。
- 规模测量见 M0-ADR-0015。

没有证明：Linux、Windows、Apple 芯片（NOT RUN）；预编译程序的发布与安装；WASM；取消只在步骤之间检查，单次传播很长时靠超时结束进程。

## 何时重审

pubgrub 出新版本；平台包覆盖不了需要的平台；需要同一资源多版本并存；测量显示启动进程太慢。
