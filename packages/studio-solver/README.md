# studio-solver

Studio 的依赖求解程序：从标准输入读一个 JSON 请求，向标准输出写一个 JSON 回答，然后退出。约束求解用 [pubgrub](https://github.com/pubgrub-rs/pubgrub) 0.4.0。

它不读文件，不访问网络，不看时钟和环境变量，也不认识版本号。请求里只有候选的编号，版本和范围由 `packages/studio-core/src/resolver/` 用 node-semver 解释。理由见 [M0-ADR-0014](../../docs/architecture/m0/adr/0014-rust-pubgrub-solver.md) 和 [0015](../../docs/architecture/m0/adr/0015-resolver-semantics.md)。

| 文件 | 内容 |
|---|---|
| `src/wire.rs` | 请求与回答的格式、协议版本；另一半在 studio-core 的 `resolver/wire.ts` |
| `src/problem.rs` | 检查请求，建立索引 |
| `src/engine.rs` | 约束怎样写给 PubGrub；环的排除；步数预算 |
| `src/solve.rs` | 按偏好逐个确定最优候选；失败原因和最小解释 |
| `src/set.rs` | 候选集合 |

## 开发

需要 Rust 1.92 以上。

```bash
cargo build --release --locked   # 得到 target/release/studio-solver
cargo test --release --locked    # 含 4,000 个随机小问题与穷举对照
STUDIO_SOLVER_CASES=300000 STUDIO_SOLVER_SEED=7 cargo test --release --test random
```

在 `packages/studio-core` 里运行 `npm run test:solver`，会检查格式和 clippy、构建程序，并运行全部求解测试，不允许跳过。

改了请求或回答的格式，两边的协议版本要一起加一。
