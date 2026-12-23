# M0-ADR-0001 包与 adapter 边界

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；Pi Web 0.15.0；Pi SDK 1.5.0

## 问题

规范第 23.2、27 章画了十几个包，M0 计划只提 `packages/studio-core`。仓库没有 npm workspaces，现有唯一的包由应用直接引用源码。需要定下包的数量、宿主代码放在哪里、谁能引用谁。

## 来源

- 提交 `56b6f5b3`；`package.json`（无 `workspaces`，测试 glob 含 `packages/**/test/*.test.mjs`）；`tsconfig.json` 的 include；`app/api/atlas/route.ts` 的引用方式。
- 规范第 2.1、23.2、27 章；`M0_Development_Plan.md` 第 2、3 节；`FORK.md`；`CONTRIBUTING.md`。

## 候选

| 方案 | 取舍 |
|---|---|
| A. 一个 core 包，adapter 各自成包 | 边界即目录，可用测试检查；不改仓库结构。**采用** |
| B. 按规范一次建十几个包 | M0 只有协议代码，多数会是空壳，且要引入 workspaces |
| C. 全部放进 `lib/studio/` | 最省事，但容易引用 `@/lib`、Next 与 SDK，core 难以独立 |

## 决策

```text
packages/studio-core/           协议、纯逻辑、存储端口；不认识宿主
packages/studio-adapter-pi/     只读导入 Pi 会话（ST-006 建立）
packages/studio-adapter-atlas/  Atlas 引用映射（需要时才建）
lib/studio/、app/api/studio/    Pi Web 接线（M1 以后，M0 不建）
```

依赖只能向 core：

```text
app / components → lib/studio → studio-adapter-* → studio-core
```

1. `studio-core` 禁止引用 `next`、`react`、任何 `@earendil-works/*`、`@/` 别名、`pi-book-atlas` 和 adapter。允许 Node 内置模块与已批准的依赖（目前 typebox、semver、js-yaml）。
2. 规范中的模块先作为 `studio-core/src/` 下的目录，有代码时才建。模块之间沿用规范第 27 章的方向，`protocol` 不引用其他模块。
3. 端口接口在 core 定义，宿主特有字段留在 adapter，不进 core 签名。
4. adapter 只用 SDK 的公开导出，不用 `lib/pi-sdk-internals.ts`，不改 `node_modules`。
5. 测试放在各包 `test/` 的第一层；更深的目录不会被现有 glob 发现。
6. Studio 只留在 fork，不向上游提交。
7. M0 的 ADR 放在 `docs/architecture/m0/adr/`，用 `M0-ADR-` 编号。`docs/adr/` 已被上游编号占用。

## 后果

- 新包自动进入 `tsc` 和 `eslint .`，现有配置不用改。
- 各模块在 M0 不能单独发版，目前也没有这个需要。
- core 需要自己的原子写入与路径检查，与 `lib/` 有少量重复，换来独立性。

## 验证

- 现在：core 尚未建立，边界**没有运行证据**。
- ST-004B 增加边界测试：扫描 `packages/studio-core/src` 的静态与动态引用，遇到禁用项即失败，并用一个故意违规的 fixture 证明测试有效。

## 何时重审

某个模块需要单独发布或独立进程；仓库启用 workspaces；core 超出单个包便于维护的规模。
