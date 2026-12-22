# Studio M0 — 工程基线、协议与验证性 PoC

状态：计划，未实现。先阅读 [Studio Architecture V1.0](Studio_Architecture_V1.0.md)、[决策记录](Architecture_Decisions.md) 与仓库 AGENTS.md。M0 不开发完整 Studio，不上线插件，不改变原生 Agent 行为。目的不是写大量接口，而是证明底层契约及复用路线可行、可以持续交接。

## 1. 实际仓库基线（同步时的只读观察）

- 仓库 dodio12138/pi-web；默认定制分支 custom；main 仅跟随上游；本次同步前基线 540f0190f763dfa30487a9c3f15b7c3a49712619。
- package.json：Pi Web 0.15.0，Node >=22.19.0，Next 16.4.4，React 19，TypeScript 5，npm；八个 @earendil-works/pi-* 依赖精确锁为 1.5.0。已有 typebox 1.3.27、semver 7.8.5、js-yaml、proper-lockfile。**先复用现有依赖**；版本不是未来运行状态的保证。
- 原生浏览读取 ~/.pi/agent/sessions/，lib/session-reader.ts 对接 SDK SessionManager；lib/rpc-manager.ts 进程内创建 AgentSession。app/api/sessions/[id]/context/route.ts 分页读取 leaf，app/api/agent/[id]/events/route.ts SSE；worktrees API / Git diff、project-trust、web-auth、session-ui-state 已存在。
- [ContextScope 设计](../contextscope.zh-CN.md) 与 [Pi Book Atlas](../../packages/pi-book-atlas/README.md) 已在仓库。后者 README 声明核心、扩展、画板和导出已完成：需实测，不当成 Studio core 已实现。Atlas 的带来源节点、补丁、幂等、文件 journal、导出可借鉴或通过 adapter 复用；其 snake_case、书籍分类等领域协议不直接冒充 Studio lowerCamelCase 协议。
- [FORK.md](../../FORK.md) 与 [CONTRIBUTING.md](../../CONTRIBUTING.md) 明确上游定位：不接受独立平台、调度器、任意插件槽、定制 prompt/compaction；Studio 是用户 fork 中独立可关闭模块/包，不往上游 main 提交。优先 Pi 通用扩展；绝不 patch node_modules、SDK 私有方法。
- AGENTS.md 指定 dev port 30141、Turbopack、不要运行 next build during dev，使用 npm test、node_modules/.bin/tsc --noEmit、npm run lint；精确 pin Pi packages；新增 UI 字符串必须翻译 en/zh-CN/zh-TW。开始时重读完整主题规范，不从本摘要替代它。

## 2. 任务 DAG

ST-001 → ST-002 → ST-003A/B/C/D → ST-004A/B；ST-005、ST-006 在 ST-002 后可独立 PoC；ST-007 在全部完成后收口。每个任务有自己的测试/证据和完成定义。使用实际仓库路径；建议仅 packages/studio-core、docs/architecture/m0 及最小 package/test 配置，若仓库 monorepo 约定不同先写 ADR。

| ID | 优先级 | 目标与交付物 | 验收标准 |
|---|---|---|---|
| ST-001A | P0 | 基线审计：git status、分支、HEAD、运行环境、锁文件、已有目录/主题规范、已有测试命令；写 m0/repo-baseline.md | Repo facts 绑定 commit/path/symbol；记录已有失败，不修改用户代码或 session |
| ST-001B | P0 | Capability inventory：读取 SessionManager 分支、compaction、事件、工具权限、取消、worktree、Atlas、ContextScope，写 m0/host-capabilities.md | 按 observed/contract-confirmed/runtime-tested/unsupported/unknown 分类；至少可读 history/branch 与 SSE smoke 有 fixture 证据；没有真实 hook 不标 exact/replace/enforce |
| ST-002 | P0 | 边界 ADR、package 布局、依赖图、ownership map、MVP feature flags、现有组件 reuse matrix | Studio core 不 import Next/React/Pi SDK；adapter 映射原生模型；原生 path 不变；无重复 Atlas 图/原生 session authority |
| ST-003A | P0 | 单一 schema source、ID/type/version/error contract、TS 类型，生成 JSON Schema/fixtures（按 V1 §5–7、9） | schemaVersion=1；未知 critical/major 拒绝；正式 ID 格式；不接受短示例 ID 作为生产；error code 稳定、extensions 命名空间；schema/runtime 一致 |
| ST-003B | P0 | JCS canonical serialization + SHA256、Tree/Blob/Revision/Lock digest 类型及规则 | RFC 8785 测试向量，UTF-8/Unicode、键排序、数字边界、非法值；乱序 tree/lock 的稳定摘要；变化必影响对应 digest；不拿 hash 当 ACL |
| ST-003C | P0 | 安全相对路径、严格 YAML 解码、SourceSpan byte offset 基础 | 拒绝重复 key、tag、alias/深度/体积超限、绝对/盘符/UNC、..、NUL、保留名、大小写/NFC 撞名、目录前缀、symlink；Unicode span 不截断；真实 fs 逃逸测试在临时目录；未知平台情况 fail closed |
| ST-003D | P0 | ResourceManifest/ReleaseRecord/ExactReleaseRef/DependencySpec、ProjectManifest/Binding/ProjectLock、Scope/Grant、common event envelope schema 与 fixtures | 两 Project 使用同一 Resource 不同版本；schema 区分身份/发布/内容/实例；dependent closure fixture 明确；未知 permission 不自动允许；不存在 hardcode 示例 |
| ST-004A | P0 | SQLite 驱动 PoC、迁移框架（可删的 index vs authoritative DB）、FK/WAL/busy、备份恢复、transaction & outbox fixture | 实际运行，证明 FTS5 查询、中文检索基线、FK、WAL 并发、CAS 更新、rollback、在线备份/restore integrity_check；无 Node ABI 假设；不访问真实用户 DB |
| ST-004B | P0 | 测试/CI 接入现有 npm test、tsc/lint；fixture 生成、种子记录、文档检查 | 原有测试不新增失败；新增测试真的被 runner 发现；不运行 next build；可由 clean checkout 重跑；无密钥/绝对个人路径 |
| ST-005 | P0 | Solver feasibility PoC：node-semver -> Rust PubGrub（有限候选域、JSON port），独立 verifier；若不能直接采用，写带测试的替代 ADR | 多根冲突可解释；锁保留、预发布、optional 开关、环境限制、确定性；同输入重排结果一致；conflict/cycle 未支持明确拒绝；来源不完整、取消不伪装 UNSAT |
| ST-006 | P0 | Pi Adapter parity PoC：synthetic JSONL/真实临时 session（用户授权时）→ read-only import/branch cut/event mapping，mock 与 actual smoke 分列 | 不写原生 JSONL，不创建浏览会话，不触发模型额外调用；祖先 cutoff 正确、SSE dedup、中文 source span 精确；没有凭据写 NOT RUN；未确认上下文替换/工具强制时 disabled |
| ST-007 | P0 | 汇总 DOR/M0 gate：m0/status.md、m0/test-report.md、m0/acceptance.md、ADR（可更新）、ST-101+ backlog | 所有适用必测项 pass；每个 NOT RUN 有明确原因与下一步；未通过关键能力必须阻断对应阶段或禁用；停在 M0，等用户确认推进 |

## 3. 具体协议工程合同

建议初始目录（映射到实际 package 约定）：

```text
packages/studio-core/
  src/protocol/
    schema/  ids.ts  canonical.ts  path.ts  errors.ts
    manifest.ts  lock.ts  scope.ts  events.ts  spans.ts
  test/
    fixtures/{valid,invalid,canonical,solver,session,sqlite}/
    protocol.test.mjs  digest.test.mjs  path.test.mjs
  README.md
docs/architecture/m0/
  repo-baseline.md host-capabilities.md reuse-matrix.md
  test-report.md acceptance.md status.md
  adr/
```

模块名是建议，不代表已创建。可以将 PoC 放 tests/experiments，不把实验依赖放生产热路径。schema source TypeBox（已存在）或单个 JSON Schema 定义；不得维护两套手写等价 schema。新增 AJV、Rust CLI、DB driver 要证明必要并确认锁定版本；能使用 Node 内置 SQLite 时先测试 Node 22.19 真实能力与 API 稳定性；不能支持则单一驱动 ADR。写 TS 核心前先对照现有 typebox 用法。

必须在 M0 ADR 中消除 V1 的开放问题：
- ID 前缀的唯一权威列表（studio_ vs 示例 stu_ 明确选一；示例短 ID 不合法）；ResourceKey 的序列化形式及 digest typed brand。
- Tree canonical 排序、Unicode casefold 策略、空目录/mode、跨平台 fixtures；Lock digest 去除何字段写明确白名单；SourceSpan sourceRevision/quoteHash 结构统一 §5/§15。
- 所有 error code 从 §5 与具体章节收敛成 discriminated union，可公开 details/redactedRefs 单独 schema。UNKNOWN/unsupported/UNSAT/invalid-plan 区分。
- Schema migration policy，旧/未来 major 的只读/拒绝行为；未知普通 extensions 可保留但不得参与执行。
- Skill/Workflow 版本与运行 profile、policy、secret ref 不混；Scope/Grant policy 默认拒绝；inheritance 不代表授权。
- CAS index 不是 authority、运行 DB 不是缓存，cross-db/文件提交不声称 ACID。

## 4. Golden fixtures 与验证矩阵

| 测试 ID | 输入 | 必须断言 |
|---|---|---|
| M0-P01 | 新旧 major、未知字段、未知关键扩展、非法 ID | 规范支持/拒绝一致且有错误码 |
| M0-P02 | 中文、emoji、组合音标、空值、数值边界、重排 keys | JCS expected SHA256 一致，非法 NaN/Infinity/重复 key 拒绝 |
| M0-P03 | 树条目重排、文件路径/mode/字节修改 | 仅语义相同保持 hash；冲突路径拒绝 |
| M0-P04 | ../、C:、UNC、NUL、CON、a与A、NFC/NFD、文件/目录前缀、symlink | 不读取/写入根外；合法普通路径通过 |
| M0-P05 | YAML alias bomb、custom tag、duplicate key、过大/过深 | fail closed，测试耗时有界 |
| M0-P06 | 同 library 资源 v1/v2，不同 library 同 slug | ID 不混、锁定 exact release digest、A/B 独立 |
| M0-P07 | 中文/emoji UTF-8 SourceSpan、错误 offset、错误 hash | 正确摘录；非法字节边界与过期来源拒绝 |
| M0-DB01 | 连接并发、FK、CAS stateVersion、事务错误 | 只有一个 claim，rollback 完整 |
| M0-DB02 | FTS5、修订 migration、backup/restore | integrity_check/foreign_key_check 通过；中文实际检索结果记录、无泄漏 |
| M0-S01 | A ^1.0 与 B ^2.0 对同 resource 无交集 | 可解释冲突，不返回假解 |
| M0-S02 | A/B 分别锁 1.x/2.x，输入乱序、旧 lock 优先、预发布 | 各自稳定独立；与 node-semver 金标一致 |
| M0-S03 | optional 开/关、conflict、环、来源不完整、取消 | 显式支持或拒绝；不把不完整当 UNSAT |
| M0-H01 | Session parent、两个 sibling branches、fork cutoff、compaction | 只见当前祖先且保留 source map；读取不改文件 |
| M0-H02 | 重复与断线 SSE、取消能力、仅 append capability | 去重、明确未知/unsupported；不得伪造真实执行 |
| M0-H03 | shadow 编译、native prompt 观察 | 不额外发模型请求/写原生 session；strict apply disabled |
| M0-REG | npm test、tsc、lint、已有 custom/Atlas fixture | 基线对比；没有新回归；不能把 NOT RUN 写成通过 |

性能 fixture 先固定硬件、Node/OS、样本集、tokenizer/统计方法；建议随后 500 resources/2,000 releases/10k nodes 的 benchmark，不把 M0 设计目标称实测。真实工具/模型测试须显式授权；全部 PoC 只用临时目录、synthetic fixtures 或用户提供非敏感 session 副本。

## 5. M0 不做什么

不建设生产 Registry/Materializer、完整 resolver service、Task scheduler、重写 Pi loop、UI 三栏、向量库、远程源、严格 sandbox、自动 compaction 替换、原生会话迁移、模型训练；不建空壳 API 冒充功能。PoC 不调用付费模型，默认不下载不可信依赖。真实修改正文需 git diff 预览，禁止未经确认的破坏性操作、push、release 与 main 合并；使用从 custom 派生的开发分支实现，不自动发布。

## 6. 最终交接

在 status.md 逐项记录 ID / 状态 / commit / 文件 / 实际命令 exit code / evidence / blocker / next step。若基线有既有失败，保留复现日志、说明如何证明没有新回归，不把旧问题隐藏。M0 gate 的判断须由开发者可复现，不由 Agent 自评通过。下一阶段只允许 ST-101..105，在用户认可 M0 结论后启动。禁止无证据地修改 V1 范围或回头重新造已完成接口。

