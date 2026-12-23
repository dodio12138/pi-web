# Studio M0 状态

更新：2026-12-23。分支 `feat/studio-m0`，基于 `56b6f5b3`。本批只做 ST-001A、ST-001B、ST-002，只新增 `docs/architecture/m0/` 下的文档。
PASS 表示主管已对照源码和日志审计。首批审计重跑了会话历史与 SSE 两组测试（149/149），另补充一项实测：会话中间行损坏会让祖先静默消失。全量基线采用执行者的日志，未重跑。

## 任务

| Task | 状态 | 提交/文件 | 测试命令与 exit code | 证据/风险 | 下一步 |
|---|---|---|---|---|---|
| ST-001A | PASS（主管审计） | 本批提交；[repo-baseline.md](repo-baseline.md) | `npm test` 0（3414 通过、1 跳过）；`tsc --noEmit` 0；`npm run lint` 0 | 使用临时 `HOME`；只在 Node 25.8.2 上测过 | 已完成 |
| ST-001B | PASS（主管审计） | 本批提交；[host-capabilities.md](host-capabilities.md) | 8 组现有测试均为 0（357 项通过）；3 个探针脚本均为 0 | 探针未入库；结论只对 Pi 1.5.0 成立 | 已完成 |
| ST-002 | PASS（主管审计） | 本批提交；[ADR-0001](adr/0001-package-and-adapter-boundary.md)、[0002](adr/0002-ownership-and-authority.md)、[0003](adr/0003-feature-flags.md)、[reuse-matrix.md](reuse-matrix.md) | 无代码，NOT RUN | ADR 均为 Accepted；边界测试待 ST-004B | 已完成 |
| ST-003A | TODO | — | NOT RUN | 需先处理下方矛盾 C-01 至 C-05 | ST-002 通过后开始 |
| ST-003B | TODO | — | NOT RUN | — | 依赖 ST-003A |
| ST-003C | TODO | — | NOT RUN | js-yaml 接受 alias，须先扫描 | 依赖 ST-003A |
| ST-003D | TODO | — | NOT RUN | — | 依赖 ST-003A |
| ST-004A | TODO | — | NOT RUN | 需要 Node 22.19 对照 | 依赖 ST-003 |
| ST-004B | TODO | — | NOT RUN | 推送 `custom` 不触发 CI | 依赖 ST-003 |
| ST-005 | TODO | — | NOT RUN | 没有 Rust 工具链，安装需用户同意 | 可在 ST-002 后开始 |
| ST-006 | TODO | — | NOT RUN | 须把探针断言写成正式 fixture | 可在 ST-002 后开始 |
| ST-007 | TODO | — | NOT RUN | — | 其余任务全部完成后 |

## 待决问题

| ID | 当前状态 | 已知 | 还缺 |
|---|---|---|---|
| Q-01 schema、YAML、ID、摘要、SourceSpan | 未决 | typebox 可用；js-yaml 实测拒绝重复键与自定义 tag、接受 alias | ST-003 的 ADR 与金标 |
| Q-02 SQLite | 未决 | `node:sqlite` 可加载，SQLite 3.54.1，有 `backup` | FTS5 中文、WAL、恢复、Node 22.19（ST-004A） |
| Q-03 求解器 | 未决 | semver 可用；没有 Rust | ST-005 |
| Q-04 Pi 钩子、来源 ID、取消、请求观察 | 大部分已答 | 见 [host-capabilities.md](host-capabilities.md) 第 2 至 8 节 | 其他模型协议、自动压缩、Pi 新版本；ST-006 正式 fixture |
| Q-05 Atlas 复用与归属 | 方案已接受 | Atlas 保持权威，Studio 只存引用（ADR-0002） | 映射的实现与测试 |
| Q-06 项目与会话的稳定身份 | 方案已接受 | 现有 `projectKey` 由路径得出；改用显式映射，否则未归类（ADR-0002） | 映射的存储格式（M1） |
| Q-07 平台与隔离 | 部分 | 本机 macOS Intel；宿主只能算 Trusted Local | Linux、Windows；沙箱属后续阶段 |
| Q-08 性能与研究对照 | 未决 | 没有数据；测试耗时不是性能基线 | ST-004、005、006 的 fixture |

## 规范与代码、规范内部的矛盾

这里只记录，尚未决定；“处理”是负责解决的任务。

| ID | 矛盾 | 处理 |
|---|---|---|
| C-01 | 规范 ID 前缀为 `studio_`，示例写 `stu_levy`；正式 ID 要 UUID，示例是短 ID | ST-003A |
| C-02 | 第 5.3 节的 Span 用 `sourceVersion` 加 `quoteHash`，第 15 章接口用 `sourceRevision` 且没有 `quoteHash` | ST-003C |
| C-03 | ContextScope 文档用 UTF-16 偏移，规范用 UTF-8 字节，Atlas 只定位到消息 | ST-003C、ST-006 |
| C-04 | 错误码与状态名不一致：第 5.4 节 `UNSATISFIABLE`、`RECONCILIATION_REQUIRED`，第 9.3 节 `VERSION_UNSAT`，第 20 章 `NEEDS_RECONCILIATION` | ST-003A |
| C-05 | `dependencies` 表的主键在第 8.3 节是 `dependency_id`，在第 23.1 节是 `releaseId + ord` | ST-004A |
| C-06 | 第 13.1 节假设有 `hostEventId` 且可续传，Pi Web 的 SSE 两者都没有 | ST-006；ADR-0002 已提方案 |
| C-07 | `HostCapabilities` 每项只有一个值，实际能力随会话类型、扩展与请求种类变化 | ST-006 或修订规范 |
| C-08 | 要求只读导入，而宿主现有的打开与订阅路径都可能写文件 | ST-006；ADR-0002 已提方案 |
| C-09 | 规范的多包布局与计划的单包不一致 | ADR-0001 已提方案 |
| C-10 | 规范把 ADR 放 `docs/adr`，计划放 `m0/adr`；前者已被上游编号占用 | ADR-0001 已提方案 |
| C-11 | 计划以 Node 22.19 为准，本机只有 25.8.2 | 需用户决定是否安装 |

## 需要用户或主管决定

1. 三份 ADR 已由主管接受，M0 验收时由用户最终确认。
2. 是否允许下载 Node 22.19（影响 ST-004A）：待用户决定。
3. Rust：主管暂定不安装，ST-005 采用 TypeScript 完整求解加独立校验器，并写替代 ADR；用户可在 ST-005 开始前改变。
4. 上游：主管暂定 M0 期间不合并，结论只适用于 Pi 1.5.0；用户可改变。

## 恢复入口

先核对 `git status`、分支与 HEAD，再看本表第一个未通过的任务。当前从 ST-003A 开始。
