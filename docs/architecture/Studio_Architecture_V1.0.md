# Studio Architecture V1.0
## 面向个人与小型游戏工作室的 Agent-native 开发环境 · 技术开发规范

| 项目 | 内容 |
|---|---|
| 版本 | 1.0（架构基线 / 待实现） |
| 日期 | 2026-12-22（Europe/London） |
| 适用对象 | 个人独立开发者、2–10 人小型工作室；首期个人本地模式 |
| 首期接入 | Pi Web（dodio12138/pi-web，custom 分支） |
| 上下文研究 | dodio12138/contextscope-research |
| 交付对象 | Claude Code、Codex、其他开发 Agent 和人类维护者 |
| 文档性质 | 规范、架构决策、工程路线、验收标准；不是已运行产品的说明 |
| 具体游戏 | 不实现任何游戏玩法；以 Godot 项目作为集成测试参照 |

> **实施前必读：** 这是一份 V1.0 统一基线，整合之前 V0.1–V0.5 的 Resource、Registry/Resolver、Materializer/Workspace、Runtime/Context、Task/Workflow 设计，并吸收 MiniGrove V1.2 原型的交互约束。此前示例与本规范冲突时以本规范为准。所有 API、命令、表和 Schema 是拟议契约；尚未通过生产集成验证。版本号 1.0 指协议基线，不代表功能已实现。文中示例 ID、摘要、提交和费用均为示意，不是实测值。

---

## 阅读顺序

- 产品及 MVP：§1–§3
- 共通协议、数据所有权：§4–§6
- Resource / Registry / Resolver：§7–§9
- Materializer / Workspace / Snapshot：§10–§12
- Agent Runtime / 权限：§13–§14
- Context Engine / ContextScope / Memory：§15–§18
- Task / Workflow / Artifact / Verification：§19–§22
- 存储、API、UI、可观测性：§23–§26
- 技术选型、开发路线、验收、迁移、Agent 提示词：§27–§32

规范性术语：**MUST / 必须** 为不可绕过的行为契约；**SHOULD / 应** 为推荐默认，偏离需 ADR；**MAY / 可** 为可选。标记 MVP 的要求必须在首个闭环交付时满足；Future 的要求为扩展接口，不强制同时实现。不要以空壳、硬编码样例或虚假成功状态冒充功能。

# 1. 产品定义与架构目标

Studio 是个人或小型工作室的 **Agent-native 生产资料及开发环境管理系统**。它不是一个拥有无限历史的 AI 聊天窗口，也不是另造游戏引擎或完整 IDE。它从工作室积累资源，按 Project 装配资源及环境，让 Agent 使用经过授权且可追踪的上下文完成任务，提供可验证的成果，再将可复用知识回流。

## 1.1 核心价值

1. 工作室知识、物料、技能、模板、工作流可长期沉淀，避免每个项目从零开始。
2. 项目独立声明资源需求并锁定精确版本，跨项目复用不等于共享可写数据。
3. 用户能操作真实上下文：定位原文、查看未决问题、固定、排除、调节权重、预览压缩。
4. 多 Agent 围绕有验收契约的任务协作，而不是共享一条无限增长的对话。
5. 所有关键变更有来源、版本、证据、计划和恢复路径；用户可在原生编辑器继续工作。
6. Studio 不绑定单个宿主或模型提供商。Pi 是第一接入宿主，Codex、Claude Code、DSH 是后续 Adapter。

## 1.2 非目标

- 不开发 Godot/Unity 竞争引擎，不修改游戏设计，不侵入用户现有仓库。
- 不复制特定现有软件的专有 UI；借鉴三栏工作台、命令面板、渐进式披露的范式，使用独立设计。
- 不重写 Git、Pi Agent Loop、PubGrub、SQLite 或容器引擎。
- 不在 MVP 实现多人实时编辑、公共资源市场、自动发布到外部服务、全局多版本共存、完整分布式调度。
- 不声称获得模型的隐藏推理、内部注意力、供应商未暴露的真实服务端状态，或保证每次生成完全一致。
- 不把 ContextScope 的图结构效果当作已被证明的结论；没有完成对照验证的功能保持实验模式。

# 2. 统一架构与关键 ADR

```mermaid
flowchart TD
  UI[Studio Workbench / ContextScope] --> API[Studio Service / CLI]
  API --> REG[Registry]
  REG --> RES[Resolver]
  RES --> MAT[Materializer]
  MAT --> WS[Workspace Manager]
  API --> TASK[Task Engine]
  TASK --> WF[Workflow Engine / Scheduler]
  WF --> RT[Agent Runtime / Adapter]
  WS --> RT
  REG --> CTX[Context Engine]
  RT <--> CTX
  RT --> ART[Artifact / Verification]
  ART --> TASK
  ART --> REVIEW[Review / Promote]
  REVIEW --> REG
  POLICY[Policy / Scope / Approval] -.-> REG
  POLICY -.-> MAT
  POLICY -.-> CTX
  POLICY -.-> RT
  POLICY -.-> WF
```

| ADR | 决策 | 理由 / 被否决的替代方案 |
|---|---|---|
| ADR-001 | Filesystem-first、协议独立、应用本地优先 | 不把项目绑定 SaaS 或单一 Agent。SQLite 并非所有数据的唯一事实来源。 |
| ADR-002 | Resource Identity、Release、Revision、Instance 独立 | 文件路径、名称、版本号不能可靠替代稳定身份及内容摘要。 |
| ADR-003 | 人工选定资源与精确 Lock 分离，发布版本不可变 | 新发布不自动改变旧项目；旧版本可恢复。 |
| ADR-004 | Resource、Context、Task、Workflow 各有图模型 | 禁止把知识引用当安装依赖，把排版连线当语义关系。 |
| ADR-005 | 直接采用 node-semver + PubGrub Rust 引擎；CLI 边界 | 不重写成熟依赖求解算法；版本候选在 TS 侧标准化。 |
| ADR-006 | 本地静态 CAS；Reflink 优先、Copy 回退；不使用可写 Hardlink | 游戏二进制物料复用与原始资源安全。 |
| ADR-007 | Git Worktree 是开发副本，不是权限沙箱 | 严格隔离需要独立运行环境，不能以 cwd/AGENTS.md 代替。 |
| ADR-008 | Project 具有 Task；Workspace 绑定 Attempt；独立分支 Lock | 同一任务可重新分配、新建工作区。修正前期逻辑层级不一致。 |
| ADR-009 | Pi 原生会话记录仍是宿主事实来源；ContextScope 使用来源映射 | 避免两份可写会话历史。先观察/影子，后接管。 |
| ADR-010 | P/R/I 三通道独立，硬排除与 Pin 单独处理 | 用户调权不等于授权或模型内部注意力控制。 |
| ADR-011 | 验收绑定精确 Artifact / Revision，不由 Agent 的完成声明决定 | 防止未经测试、过期测试或修改标准后假通过。 |
| ADR-012 | Local Workflow: XState + SQLite + 明确操作账本；Remote Backend 预留 | 不在个人 MVP 强制 Redis/PostgreSQL/Kubernetes；XState 本身不保证副作用恰好执行一次。 |
| ADR-013 | Workflow/Bundle 是 Resource；Policy、Runtime Profile、Secrets 不是普通 Resource | 风险规则和密钥不能随普通 Skill 安装。 |
| ADR-014 | 所有权限由可信 host/service 验证；默认拒绝越权、默认无外发 | 提示词、可视化、逻辑路径不替代实际访问控制。 |
| ADR-015 | 原生项目代码仍由 Git/引擎管理；导出可离线恢复 | 删除 Studio 并不应破坏已独立导出的游戏。 |
| ADR-016 | 活跃执行冻结输入；共享记忆按授权、可版本化发布 | 避免并行 Agent 的上下文被其他任务实时污染。 |

## 2.1 模块责任与禁止耦合

| 模块 | 唯一职责 | 禁止 |
|---|---|---|
| Protocol | Schema、ID、哈希、错误语义 | 导入业务实现 |
| Registry | 目录身份、发布版本、来源、查询 | 安装文件、运行脚本 |
| Store | 内容寻址、校验、保留、复制 | 解释版本、授予权限 |
| Resolver | 纯解析、候选选择、冲突诊断、精确 Lock 草案 | 写项目、运行外部脚本、读实时变化的数据 |
| Materializer | 文件计划、投影、所有权、事务恢复 | 自行选择新版本 |
| Workspace | 工作副本、Git、Generation、租约 | 伪造安全沙箱 |
| Policy | scope/授权/信任/许可状态/审批判断 | 自动采纳 Resource 请求的权限 |
| Runtime | Agent Session、工具代理、事件、执行取消 | 自行覆盖权限或确认任务完成 |
| Context | 事件索引、语义图、记忆、选择/压缩/审计 | 伪造来源、隐式修改用户历史或运行权限 |
| Task | Task 版本、关系、验收状态 | 以 Sprint 日历冒充执行引擎 |
| Workflow | 调度、步骤、依赖、暂停、恢复 | 任意 YAML eval、自动越权执行 |
| Artifact/Verification | 产物版本、证据、验证结果 | 由实现者自行降低验收标准 |
| Adapter | Pi、Codex、DSH、Git、远程、沙箱 | 引入宿主特殊状态到全部 Core 签名 |
| UI | 工作台、交互、解释与预览 | 自己决定权限、拼接未验证 Prompt、绕过服务接口 |

# 3. MVP 范围与成功闭环

## 3.1 MVP-1（交付必须完成）

一个本地 Studio，两个独立 Project A/B，至少两种 Resource（Skill、Knowledge）及一个二进制 Asset、一个 Bundle、一个 Workflow 模板：

1. 初始化或注册已有 Git 项目，不破坏原生目录。
2. 创建、发布、检索 Resource；固定不可变版本/哈希；来源、许可、权限请求可见。
3. 通过选择模块得到依赖闭包、冲突诊断、Change Plan。人工确认后生成 Lock 并装配。
4. 项目 A/B 可以使用同一 Resource 的不同版本；共享物理存储但不能互写。
5. 创建 Git Worktree，按分支 Lock 装配。支持一个主工作区及至少一个独立尝试工作区。
6. Pi Adapter 读取项目信息、创建/复用 Session、输出事件。只读 ContextScope 节点图与来源定位；本地预览/影子编译，不替换生产 Prompt。
7. Task 创建、依赖判定、认领、执行、测试、审批、验收、失败重试；Local Workflow 至少支持 sequence、DAG ready、人工等待，安全取消。
8. Task 产物与验证信息关联具体版本；人工提炼并发布 Resource Draft。
9. 导出 Project 和已授权的完整资源闭包；空 Studio 离线恢复、校验哈希、打开普通项目。
10. 至少一个基本三栏可调宽工作台、可折叠菜单、资源拼图、任务与上下文 Inspector。

**能力边界：** MVP 的 Trusted Local 是逻辑隔离，不对同一账户下任意 Shell 或不可信程序承诺严格安全隔离。默认不启用未知第三方 Skill 的执行、不支持自动发布或外部上传。如果 Pi SDK 不能完整观察特定请求/阻止未授权工具，必须禁用相应接管能力，不伪称支持。MVP 多 Agent 并行仅在不同可信 Worktree 上演示；运行状态和文件隔离要分别说明。

## 3.2 迭代能力（MVP 后）

| V1.x | V2+ |
|---|---|
| ContextScope 有限接管、真实模型 Token 验证、细粒度图传播 | 多人服务端 RBAC / 文件权限、远端 Worker |
| Template migration、资源远程 Git 来源、版本跟踪 | OCI 资源分发、签名/TUF、安全发布市场 |
| Sandboxed Linux Worker、批准后的可执行 Workflow | Temporal/DBOS Backend、分布式任务队列 |
| 完整归档导出、备份、周期性维护 | 多版本命名空间、能力替代求解、同步/冲突解决 |
| 经评测的多级压缩、文本/向量混合检索 | Graphiti 后端、复杂时序知识图与个性化调度 |

## 3.3 范围控制

任何 Agent 实现阶段不得跳过 P0 的协议/验证，直接堆砌 UI 或导入大型依赖。先做一条完整 vertical slice；所有扩展接口可以返回明确 Unsupported，但不能返回伪成功。先实现控制面，再实现不可信工作执行面。

# 4. 文件布局、数据归属与便携边界

## 4.1 Studio 根目录

```text
MyStudio/
├── studio.yaml                         # 工作室身份、通用配置
├── AGENTS.md                           # 工作室开发规则（非权限）
├── library/
│   ├── assets/  knowledge/  skills/  templates/  bundles/  workflows/
├── policies/                           # 可版本控制的可信治理规则
├── profiles/                           # 不含密钥的 Agent/Runtime 配置
├── projects/                           # 可选便利目录，不是唯一位置
└── .studio/
    ├── catalog/                        # 权威资源/发布/生命周期记录
    │   ├── resources/
    │   ├── releases/
    │   └── events/
    ├── store/                          # 不可变内容，需保留
    │   ├── blobs/sha256/
    │   ├── trees/sha256/
    │   └── manifests/sha256/
    ├── local/                          # 机器路径映射、批准的 source 配置
    ├── db/
    │   ├── registry-index.sqlite       # 可重建索引
    │   ├── execution.sqlite            # 权威事件/任务/执行状态
    │   └── context.sqlite              # 原文引用、批注、策略、派生索引
    ├── transactions/                   # 重要，含未提交事务及恢复日志
    ├── workspaces/                     # 由 Git 管理的可选本地工作区
    ├── archive/                        # 受保留策略管理的快照
    └── cache/                          # 明确可重建/清理
```

Projects 可以位于任意用户批准的本地目录。机器绝对路径仅写到本地映射记录，不进入 portable manifest；项目导出后无需使用相同主机路径。多个 Studio 以独立 ID 和存储/访问范围区分，V1 默认不跨 Studio 去重或共享。

## 4.2 Project 原生目录（Godot 示例）

```text
BoneByBone/
├── project.godot
├── project.yaml
├── project.lock.yaml
├── AGENTS.md
├── assets/  scenes/  scripts/  shaders/  docs/  tests/
└── .studio/
    ├── projection.json                  # 已装配的文件所有权/投影记录
    ├── active-generation.json           # 提交完成的 generation 指针
    ├── generations/
    ├── staging/
    └── scratch/
```

Project YAML 与 Lockfile 应可提交 Git（许可与敏感数据约束同样适用）；本地 .studio 派生状态和缓存默认 ignore。生成/托管的大物料目录可显式配置 Git 或外部存储管理，不同时无条件双重维护。严禁自动覆盖用户已有 .gitignore、AGENTS.md 或 project.godot。已有项目先 dry-run，Git 状态不干净时报告影响，注册不重建原生项目。Godot 使用 res:// 访问项目内物料，不引用 Studio 主机绝对路径。

## 4.3 权威来源表（防止双写）

| 数据 | 权威来源 | SQLite / 派生 |
|---|---|---|
| Studio 意图、Project 意图 | studio.yaml / project.yaml | 可重建 |
| 发布 Resource 身份、不可变版本映射 | .studio/catalog 权威记录及 CAS manifest | registry-index.sqlite 可重建 |
| 草稿 Resource | library 下的源文件 | 预览索引，不等同发布 |
| Project 精确解析结果 | project.lock.yaml（当前 Git 分支） | 查询索引 |
| Workspace 已装配事实 | 提交后的 generation + projection，事务日志辅助恢复 | 本地索引 |
| 代码历史 | Git | 不重复实现 |
| 原始 Pi 会话 | 原生宿主 Session/分支记录；授权的校验捕获可作为本地研究证据 | Context 事件映射，不改写宿主历史 |
| 用户上下文批注、权重、显式授权、删除记录 | context 权威日志/表 | 图与全文索引可重建 |
| 任务/尝试/批准/工作流/操作账本 | execution DB 权威事件与状态事务 | UI 视图可重建 |
| 向量、全文、主题摘要缓存 | 派生 | 可重建或清除 |
| 密钥 | OS keychain / 授权 Secrets provider | Manifest、日志、Context 禁止含明文 |

**备份必须覆盖** 权威 catalog、CAS 受引用内容、执行 DB、上下文用户状态、项目代码和需要保留的原生会话。不能将整个 .studio 视为缓存。SQLite 使用一致备份方法；WAL 不得随意剥离。文件和数据库操作无法天然形成一个跨介质原子事务，必须用恢复日志及提交点。

# 5. 共通协议（规范性）

## 5.1 命名、ID、版本

- JSON/YAML 对外字段统一 lowerCamelCase；TypeScript 同名；SQL snake_case。禁止同一对象混用 resource_id/resourceId。
- schemaVersion: 正整数，首版 1；独立于 Resource SemVer、solverVersion、compilerVersion、runtimeVersion。
- ID 使用类型前缀 + 安全随机 UUID（建议 UUIDv4/v7，前者足够 MVP）；opaque、全局唯一、不含路径或标题。前缀参考 studio_, lib_, res_, prj_, bind_, task_, attempt_, ws_, ses_, branch_, run_, act_, art_, snap_, gen_, op_。示例为便于阅读的短 ID，实际 Schema 验证正式格式；测试样例由 fixture 生成器创建。
- ResourceKey = libraryId + "/" + resourceId。两者均由发布域分配；同名 slug 不得混淆 ID。slug 只用于展示与别名，不用于版本锁定。
- 时间 UTC ISO 8601，UI 按用户时区显示；事件使用由对应流分配的单调 sequence 而非依赖时钟排序。历史可见性采用 branch/cutoff/sequence，不用真实时间猜测。
- 摘要格式 sha256:<64 小写十六进制>，不含缩略值。文档示例 sha256:... 为占位符。
- schemaVersion 与版本兼容矩阵由 Protocol 包定义。未知必须字段、未知可执行 kind、未知权限或不支持版本，应拒绝或只读显示；extensions 用命名空间扩展，不得绕过要求。禁止自定义可执行 YAML tag、重复 key、alias bomb、超深结构；输入限制可配置并测试。

## 5.2 内容寻址及清单哈希

1. Blob Digest = SHA-256(raw bytes)。同文件名不同字节不同摘要。
2. Tree manifest = 规范化、排序的目录/文件相对路径，文件 blobDigest、sizeBytes、可执行 bit 等允许属性；禁用任意符号链接、设备文件、硬链接记录、特殊权限。明确空目录记录（仅当需要保留时）。
3. Revision manifest 包含 schemaVersion、ResourceKey、kind、release version、入口、依赖、环境、请求权限、license/provenance、treeDigest。清单不能包含自身摘要；自身摘要存在 outer descriptor/发布记录。
4. 所有需要内容摘要的 JSON 用 RFC 8785 JCS（固定 Unicode / 数字约束、键排序、UTF-8），禁止 NaN/Infinity；Tree 条目及语义集合按协议排序。不得哈希原生 YAML 字符串，YAML 格式与注释变化不改变语义摘要。
5. Lock digest 对去除自身摘要、临时时间、主机路径等非语义字段后的 canonical Lock 计算。Resolution snapshot 内容先固定再求解。摘要不是签名或授权凭证。
6. CAS put 先流式校验摘要/大小，临时文件同文件系统内写入，原子提交目标路径（不覆盖有效同摘要对象），校验既有对象；崩溃未引用对象可按 GC 回收。读取必须通过 scope 授权的 manifest/reference，不能通过猜测 digest 跨项目读取。
7. 生命周期/发布者可变状态不掺入旧 revisionDigest；以当前策略校验有效性。发布记录与源内容审批的授权另存。

## 5.3 路径与文本规范

路径均为 "/" 分隔的相对路径；禁止绝对路径、盘符、..、空路径组件、NUL、特殊保留文件名、Unicode NFC 与跨平台大小写碰撞。至少检测目录/文件前缀冲突和 Windows 保留名。对目标路径、祖先目录、受限根重新验证；单纯 startsWith 检查不是路径隔离。MVP 包不接收任意 symlink；拒绝越界归档成员并限制展开后的文件数/大小。文本保留原始 UTF-8 字节；Span 使用半开区间 [startByte,endByte)，以 sourceVersion 和 quoteHash 校验，不对 Unicode 正规化后的替代文本定位原文。

## 5.4 通用错误与状态

服务返回带 code（机器处理）、message（简洁用户解释）、details/redactedRefs（允许显示），retryable 由具体操作适配器声明。建议：
INVALID_SCHEMA、UNSUPPORTED_VERSION、SOURCE_UNAVAILABLE、METADATA_INCOMPLETE、NOT_FOUND_OR_DENIED（外部不区分越权存在性）、IDENTITY_CONFLICT、UNSATISFIABLE、PLAN_INVALID、BUDGET_EXCEEDED、PERMISSION_DENIED、PLAN_STALE、DIRTY_CONFLICT、INTEGRITY_FAILED、RECOVERY_REQUIRED、RECONCILIATION_REQUIRED、CANCELLED、UNSUPPORTED_CAPABILITY。
UNKNOWN 不是 0 或成功。失败有明确恢复说明，非幂等操作不盲目重试。

# 6. Scope、身份与权限基础

## 6.1 Scope 模型

```typescript
type ScopeKind =
  "personal" | "studio" | "project" | "workspace" |
  "task" | "session" | "branch" | "run" | "agentProfile";
interface Scope { scopeId: string; kind: ScopeKind; ownerId: string;
  studioId?: string; projectId?: string; parentScopeId?: string }
interface Grant { grantId: string; subjectId: string; scopeId: string;
  permissions: string[]; expiresAt?: string; sourcePolicyDigest: string }
```

继承不是自动复制，也不是自动访问。Personal/AgentProfile 是单独授权来源，不是所有 Studio 的父作用域。Project 持有 task；Workspace 属于 project 并在执行期间绑定 attempt；session/branch/run 提供进一步访问边界。

Read scope = actor grant ∩ task scope ∩ resource binding ∩ 当前策略。写权限与读权限分离；资源请求权限不是许可。跨 Project 默认无授权；共享 Studio 已发布资源只读；回流需独立发布审批。Scope 不代表指令优先级，也不代表物理沙箱。

策略先拒绝显式 deny/撤销、隐私删除，再验证 allow/当前来源、运行环境/许可、审批，最后才处理普通偏好。项目偏好可覆盖 Studio 默认偏好，但不能覆盖硬性约束。所有工具执行由可信 gateway 做最终鉴权；许可和安全撤销在应用及实际执行前重新检查。详细运行模式见 §14。

# 7. Resource 协议与生命周期

## 7.1 数据模型

```typescript
type ResourceKind =
  "asset" | "knowledge" | "skill" | "template" | "bundle" | "workflow";
interface ResourceKey { libraryId: string; resourceId: string }
interface SourceDescriptor { sourceId: string; libraryId: string;
  type: "local" | "git" | "oci" | "project"; trustPolicyRef: string }
interface BlobDescriptor { digest: string; sizeBytes: number; mediaType: string }
interface DependencySpec {
  target: ResourceKey;
  range: string;                  // npm/node-semver 兼容集合
  type: "required" | "optional" | "conflict";
  feature?: string;
}
interface ResourceManifest {
  schemaVersion: 1; identity: ResourceKey & {slug: string};
  kind: ResourceKind; version: string;
  metadata: {name: string; description: string; tags: string[]; authors?: string[]};
  entrypoints: Record<string, string>;
  treeDigest: string;
  dependencies: DependencySpec[];
  environment?: Record<string, string | string[]>;
  permissionsRequested: string[];
  license: {expression?: string; status: "declared" | "unknown";
    file?: string; redistribution?: "allowed" | "restricted" | "unknown"};
  provenance?: { sourceProjectId?: string; sourceCommit?: string;
    sourceFiles?: string[]; derivedFrom?: ExactReleaseRef[] };
  extensions?: Record<string, unknown>;
}
interface ExactReleaseRef {
  libraryId: string; resourceId: string; version: string; revisionDigest: string;
}
interface ReleaseRecord extends ExactReleaseRef {
  schemaVersion: 1; releaseId: string; sourceId: string; publishedAt: string;
}
```

resource.yaml 是可编辑的 Draft（treeDigest 可省略，由发布工具计算；其他关键字段严格验证），发布工具输出完整不可变 ResourceManifest。只有授权发布记录才能将 ResourceKey + version 绑定至 revisionDigest。MVP 公布版 SemVer 采用规范形式，拒绝 build metadata 作为不同发布身份（可存入 provenance），先不接受 latest、模糊 URL、运行时表达式作为 range；预发布按 node-semver 明确规则匹配。相同 ResourceKey/version 的再次发布仅允许幂等相同摘要；不同摘要隔离并报冲突。

### 类型入口与行为

| kind | 主入口 | 内容及行为 |
|---|---|---|
| asset | manifest/素材目录 | 图片、音频、模型、字体；每项授权及来源可独立记录，unknown 不假定开源 |
| knowledge | index.md / 文件清单 | 检索及来源，非系统级权限；包含“提议/已确认/失效”等状态 |
| skill | SKILL.md | Agent Skills 格式；scripts/references/assets 可内置，脚本执行单独授权 |
| template | template.yaml + files/ | 首次生成；参数校验、路径冲突审查，不自动执行 Hook |
| bundle | bundle.yaml | 组合和 feature 依赖，不复制其他包内容 |
| workflow | workflow.yaml | 受控 Step Schema；不允任意 eval/Shell 隐式执行 |

Policy、秘密、模型 Runtime Profile、Agent Extension/MCP integration 独立管理。是否独立 Resource 由复用边界决定；同一个 Skill 内参考文件可作为包内容，独立复用的部分拆成 dependency。

## 7.2 示例草稿（YAML）

```yaml
schemaVersion: 1
identity:
  libraryId: lib_levy
  resourceId: res_godot_skill
  slug: godot-development
kind: skill
version: 1.4.0
metadata:
  name: Godot Development
  description: Godot 工程工作流
  tags: [godot, game-development]
entrypoints:
  skill: SKILL.md
dependencies:
  - type: required
    target: {libraryId: lib_levy, resourceId: res_standards}
    range: "^2.1.0"
environment:
  godot: ">=4.3 <5.0"
permissionsRequested: [project.read, process.execute]
license:
  expression: MIT
  status: declared
  file: LICENSE
extensions: {}
```

## 7.3 编辑、派生、发布与删除

Draft → Reviewed → Published → Deprecated / Revoked → Archived；删除是独立操作。不可变 Revision 可以有多个可追踪来源/镜像，但不同发布版本的清单因 version 变化而有不同摘要。Deprecated 不阻止历史 Lock 恢复；Revoked 按当前可信策略阻止常规使用/执行，仍可在授权审计中保留证据与字节；不得静默换最新版。Archived 离开常规发现，不必删除。

- Reference：保留源 Resource 身份，版本由 Binding/Lock 控制；只读语义。
- Fork：生成新 ResourceKey、独立 Draft，记录 derivedFrom，经过新发布才成为可装配发布项；不就地改源。
- Copy：普通项目文件、保留来源信息，但不再是源 Resource 的活跃版本绑定；若仍需锁定生成来源，记录 template/application 或 copy receipt，不伪称自动升级。
- 资源回流：Artifact / 私有经验 → 提炼 Draft → 来源/隐私/许可/依赖检查 → 审核 → Release。Agent 可提建议，禁止自动共享原始对话、Secrets 或项目私有细节。

GC 采用可达性标记：权威 release、锁、generation、run/checkpoint、archive、外部/离线保留 pin、未完成事务都视为根；沿 manifest/tree/blob 闭包标记；quarantine + 保留时间后清理未引用对象。离线项目未知状态须显式保留导出收据/保留 pin；不得把未知当无引用。备份与物理删除（特别是授权隐私删除）区分；删除后不能借历史指针恢复被合法删除的资料。

# 8. Registry：目录、来源、数据库索引

## 8.1 Catalog 写入协议

每个 Library 的发布权限由可信 source 配置决定。发布先准备 CAS 和经过验证的完整 manifest，再在按 ResourceKey 的写锁下提交唯一 version → digest 的 ReleaseRecord；采用排他创建/原子文件提交和恢复日志，下一次启动发现中断就签证完整记录或清理未提交数据。索引在 catalog 提交后更新；索引落后必须能重建，不能向前虚构发布。撤销/废弃/归档以单调 catalog generation/事件记录，变更必须可审计。源镜像内容一致才合并；相同 ID/版本不同摘要报告 IDENTITY_CONFLICT，不走“本地优先覆盖”。

## 8.2 Source Provider

```typescript
interface RegistrySource {
  sourceId: string;
  discover(cursor?: string): Promise<SourcePage>;
  listReleases(key: ResourceKey, cursor?: string): Promise<ReleasePage>;
  getManifest(digest: string): Promise<ResourceManifest>;
  fetchBlob(digest: string): Promise<ReadableStream<Uint8Array>>;
  refresh(cursor?: string): Promise<SourceChanges>;
}
```

MVP LocalSource + ProjectSource（后者仅有授权私有发布）。GitSource/OCISource 预留明确 capability。外部来源不齐全、网络出错、分页未完 → incomplete，不能当作无版本；远程 tag 可变，Lock 永远按内容摘要定位。OCI/ORAS Future 用于通用 artifact 传输，Studio 自己保留语义目录、权限、依赖、作用域。TUF/签名体系为外部执行资源升级方向；hash 不代表发布者可信。

## 8.3 Registry SQL 基线（表及核心约束）

下表是逻辑 DDL 契约；实现用 SQLite migration 生成真实 SQL、外键、CHECK 与索引。不能将任何一个路径作为永久主键。

| 表 | 关键字段 / 约束 |
|---|---|
| sources | source_id PK, library_id, type, trust_policy_ref, generation, complete, cursor |
| libraries | library_id PK, owner_scope_id, display_name |
| resources | resource_key PK, library_id + resource_id UNIQUE, kind, slug, name; library_id + slug UNIQUE |
| resource_aliases | library_id, alias, resource_key; 唯一并验证无歧义 |
| revisions | digest PK, manifest_ref, tree_digest, verified |
| releases | release_id PK, resource_key FK, version, revision_digest FK, source_id, published_at; UNIQUE(resource_key, version)，禁止覆盖 |
| release_mirrors | release_id + source_id PK，镜像摘要一致 |
| dependencies | dependency_id PK, from_revision FK, target_resource_key, type, range, feature; target 可暂缺（外源待同步），反向索引 |
| relations | relation_id PK, src_ref, dst_ref, kind, provenance_ref; 引用、派生、关联不参与默认求解 |
| lifecycle_events | event_id PK, release_id, source_generation, event_type, recorded_at |
| project_locations | project_id PK, studio_id, local_path, status; 机器本地 |
| bindings_index | project_id + branch_ref + binding_id 组合唯一；由 Manifest/Lock 可重建 |
| locks_index | lock_digest PK, project_id, manifest_digest, snapshot_digest |
| lock_instances | lock_digest + instance_id PK, resource_key, namespace, release_id; UNIQUE(lock_digest, namespace, resource_key) |
| lock_edges | lock_digest + from_instance + to_instance + edge_type PK; FK 至同 lock 的两端 |
| pins | pin_id PK, object_digest, reason, owner_ref, expires_at |
| search_fts | FTS5 虚表，索引标题/标签/概要；敏感全文另受 scope 约束 |

索引：resources(library_id, kind)、releases(resource_key)、dependencies(target_resource_key)、lock_instances(resource_key, release_id)、pins(object_digest)。版本范围匹配和排序用 node-semver，不用字符串 SQL 排序；中文搜索先用适当分词或 trigram/词元方案做测试，不能假设默认英文分词可满足中文。

| 示例 SQLite 约束（必须真实实现） |
|---|

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
CREATE TABLE revisions (digest TEXT PRIMARY KEY, manifest_ref TEXT NOT NULL, tree_digest TEXT NOT NULL);
CREATE TABLE resources (
  resource_key TEXT PRIMARY KEY, library_id TEXT NOT NULL, resource_id TEXT NOT NULL,
  kind TEXT NOT NULL, slug TEXT NOT NULL, name TEXT NOT NULL,
  UNIQUE(library_id, resource_id), UNIQUE(library_id, slug)
);
CREATE TABLE releases (
  release_id TEXT PRIMARY KEY, resource_key TEXT NOT NULL REFERENCES resources(resource_key),
  version TEXT NOT NULL, revision_digest TEXT NOT NULL REFERENCES revisions(digest),
  source_id TEXT NOT NULL, published_at TEXT NOT NULL,
  UNIQUE(resource_key, version)
);
CREATE TRIGGER release_no_update BEFORE UPDATE ON releases
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_RELEASE'); END;
CREATE INDEX idx_releases_resource ON releases(resource_key);
```

release 此处是可重建索引，权威发布记录同样禁止覆盖；生命周期变更进入独立事件。索引重建通过新 DB 原子替换/受控 migration，不修改权威目录。启用 FK 必须每连接检查；大批扫描不阻塞在线读，写事务短。

# 9. Resolver：可重现依赖解析

## 9.1 Project 输入、精确锁和解析结果

ProjectManifest 表达期望，ProjectLock 表达已选定的精确闭包，ProjectionReceipt 表达现实中的装配状态。三者不互相替代。

```typescript
interface Binding {
  bindingId: string; target: ResourceKey; range: string;
  features: string[]; updateMode: "manual" | "pinned";
  mount: { mode: "agent-only" | "managed-asset" | "seed"; path?: string };
}
interface ProjectManifest {
  schemaVersion: 1; projectId: string; studioId: string; name: string;
  bindings: Binding[]; environment: Record<string, string>;
  policyRef: string; runtimeProfileRef: string;
}
interface LockedDependency {
  targetInstanceId: string; range: string; type: "required" | "optional";
  feature?: string;
}
interface LockedInstance extends ExactReleaseRef {
  instanceId: string; dependencies: LockedDependency[];
}
interface ProjectLock {
  schemaVersion: 1; projectId: string;
  inputDigest: string; resolverVersion: string;
  resolutionEnvironment: Record<string, string>;
  instances: LockedInstance[];
  roots: {bindingId: string; instanceId: string}[];
}
interface ResolutionPlan {
  planId: string; baseManifestDigest: string; baseLockDigest: string | null;
  catalogSnapshotDigest: string; policyDigest: string;
  proposedLock: ProjectLock; operations: ProjectionOperation[];
  diagnostics: Diagnostic[]; planDigest: string;
}
```

示例（project.yaml）：

```yaml
schemaVersion: 1
projectId: prj_bone_by_bone
studioId: stu_levy
name: Bone by Bone
bindings:
  - bindingId: bind_godot
    target: {libraryId: lib_levy, resourceId: res_godot_skill}
    range: "^1.4.0"
    features: []
    updateMode: manual
    mount: {mode: agent-only}
  - bindingId: bind_pixel
    target: {libraryId: lib_levy, resourceId: res_pixel_assets}
    range: "~2.0.0"
    features: []
    updateMode: pinned
    mount: {mode: managed-asset, path: assets/studio/pixel}
environment: {godot: "4.4.1", platform: linux}
policyRef: default-project
runtimeProfileRef: pi-local
```

锁文件只保留实际依赖边（启用的 required、optional），冲突及环境约束可由不可变 manifest 验证，不记作装配边。锁中不可只写版本而漏 digest。instanceId = 宿主无关的规范化 hash(ResourceKey, version, revisionDigest, resolution namespace)，MVP namespace=projectId；同一闭包同一资源最多一个版本。同项目多版本实例化日后需新增命名空间、挂载和 Agent Skill 名冲突机制，不在 MVP。项目锁无自动更新时间字段参与确定性计算。planId 等运行 ID 不进入 proposedLock。

## 9.2 解析输入快照

构造有限候选域：读取 manifest、固定 catalog generations、可信来源映射、候选发布及其 lifecycle、旧 Lock、环境、当前策略、启用 feature 与解析模式。可用性和可信性显式记录。涉及分页或远程超时，不可把未完成快照当无解。MVP 本地来源完整扫描；远程候选源未完成返回 SOURCE_INCOMPLETE，冻结安装可直接使用已校验 Lock 和完整本地闭包，但仍须核验当前撤销策略；不能把网络不可用当未知资源自动升级。

所有列表用稳定排序，候选优先选择已有兼容锁，其次选择高版本、稳定发布、按明确政策筛掉预发布/被撤销/环境不符。排序在 resolverVersion 中固化，定义稳定 tie-break；相同输入相同 Lock 字节。

## 9.3 算法

推荐 PubGrub 作为成熟约束求解器（Rust provider client；先做验证性 PoC，接口允许替换实现）。node-semver 或明确等价实现负责规范化版本和范围，跨语言范围必须共享金标准测试，不能 Rust semver 与 npm range 各自解释。

1. 以 synthetic root 表示项目全部 Binding 及 feature；将根约束转为互斥/相容的范围集合。
2. 依赖候选仅来自固定可信快照；为节点展开其 manifest，检验环境、license、权限请求可满足性。
3. 将 required 与已启用 optional 转成依赖条款；未启用 optional 不参与求解。多个根对同一资源启用 feature 时取受支持的并集；MVP feature 在解析前由项目显式提供，禁止递归动态 feature 逻辑。
4. PubGrub 单元传播、选择候选、记录 incompatibility，冲突分析与 backjump；不要实现贪心逐资源选最新版。
5. conflict 约束需要表示目标缺席与版本否定。PoC 必须证明原生求解器编码正确（可使用有限域 Absent sentinel）；如果支持不成熟，MVP 明确拒绝带 conflict 的资源发布/解析并报 UNSUPPORTED_CONSTRAINT，不能静默忽略。required 环依赖：求解后按实际闭包 DFS/Kahn 检测，MVP 报 CYCLE_UNSUPPORTED 并给出路径；不要把特定候选环误报所有版本无解。后续可加入 no-good 并重求解。
6. 对选定解进行独立 verifier：查全部版本、闭包、digest、依赖与策略、路径与挂载冲突。输出 Lock 和差异计划，不写入 Project。
7. 应用前校验 base manifest/lock、策略、source snapshot 仍有效，并检查实际文件；变化返回 PLAN_STALE 让用户重算。最终执行时审批不替代当前 policy。

模式：frozen（严格按锁恢复，无求解且无隐式升级）；install（尽量保留旧锁，补新依赖）；update --target（仅解除指定根及必要受影响闭包的软锁定，其他可变更项列 diff）；update --all（所有 manual root 解锁，pinned 不变）；remove（移除 binding 后保留其他仍可达依赖）。首次 pinned 未有锁时可选一次，后续必须保留精确引用直至显式 unpin 或修改请求；被撤销时失败而非替换。所有计划必须显示直接与传递变化、冲突理由和影响文件。

错误分类：VERSION_UNSAT（有完整候选域及可解释冲突）、SOURCE_INCOMPLETE、MISSING_BLOB、INVALID_MANIFEST、IDENTITY_CONFLICT、ENVIRONMENT_UNSAT、CYCLE_UNSUPPORTED、MOUNT_COLLISION、POLICY_DENIED、PLAN_STALE、CANCELLED。解析取消或超时不是 UNSAT。

# 10. Materializer：装配、冲突与事务

## 10.1 装配语义

| 类型 | 所有权 | 行为 |
|---|---|---|
| agent-only | Managed | 不修改源仓库；读取当前 generation 中的 Skill/知识及索引，暴露精确 source refs。 |
| managed-asset | Managed | 投影到项目声明目录；默认 copy 或安全 reflink，禁止可写硬链接共享 CAS；禁止默认 symlink。 |
| seed | Seeded → Owned | 首次生成模板文件，接受后成为项目普通文件；更新不自动覆盖，升级走明确迁移计划。 |
| project-owned | Owned | 项目用户/Agent 自己创作，非 Materializer 可删除对象。 |
| generated / ephemeral | Generated / Ephemeral | 有来源与生成收据；仅明确声明可清理目录才允许自动清理。 |

Reference 是逻辑复用，不提前承诺物理挂载方式。极小项目可直接检出复制；大型资产可用 reflink，失败自动降级 copy。不以可写硬链接或外部 symlink 穿透隔离。验证落地路径禁止绝对路径、..、设备路径、符号链接越界、大小写或 Unicode 归一化碰撞、文件/目录前缀冲突。Godot .import 等生成物不当成源 Asset。MVP 不执行不可信模板 hook；参数按 schema 验证。Copier 可借鉴升级概念，不把其脚本默认纳入信任。

## 10.2 计划与收据

```typescript
interface ProjectionReceipt {
  projectId: string; generationId: string; relativePath: string;
  bindingId: string; instanceId: string; baseDigest: string;
  ownership: "managed" | "owned" | "generated";
  lockDigest: string;
}
interface ProjectionOperation {
  kind: "create" | "replace" | "remove" | "merge" | "materialize";
  relativePath: string; expectedOldDigest?: string; incomingDigest?: string;
  instanceId: string; ownership: "managed" | "owned" | "generated";
}
```

比较 Base（上次收据）、Current（现实文件）、Incoming（新发布）：

- Current = Base：可按计划更新或删除；
- Current = Incoming：幂等，不重写；
- 三者均不同：标记冲突。文本允许以 base/current/incoming 做三方 merge，用户预览后才写；二进制必须明确选保留、替换、另存或重新建资源。
- 删除目标已发生手工修改：禁止自动删；保留 Owned 或人工解决。
- 未被 receipt 所跟踪的文件：不可被自动覆盖。
- seed 首次装配发现目标存在：冲突，不接管。

## 10.3 Apply 协议

事务包含 journal、staging、preflight、commit marker、recovery。锁的更新与项目文件不可能用一次文件 rename 原子完成，尤其普通仓库存在多个用户可见文件；明确采用可恢复协议，而不是声称全仓库 DB ACID。

1. 获取 project 写租约、确认无运行 Agent 持有该路径的写租约；检测外部 Git 编辑及文件变化。
2. 校验 planDigest 与 base revisions、当前 policy、CAS 字节；逐文件 staged copy、fsync（平台支持范围内）、记录前后摘要与恢复材料。
3. 记录 durable prepared journal；在提交时进行再次 precondition 校验，使用路径安全的相对目录操作、避免 TOCTOU（不可信外部进程仍是 Trusted Local 限制）。
4. 对 agent-only 创建不可变 generation 目录，写完再原子替换 active-generation 指针；in-place 受管文件按事务日志更新，每一步写前校验。只在所有投影完成且 receipts 写入后提交 project.lock.yaml / active lock 标识（以 journal 判断最终权威）。
5. 成功：新 generation、Lock 与 receipts 一致；失败：不允许进入新 run。重启恢复判断完整提交或回退已写的文件，不能覆盖第三方在期间产生的新内容；冲突时进入 RECOVERY_REQUIRED，人工修复。
6. 旧 generation 被活跃 run/snapshot pin 保留；不可被新 Lock 静默切换。取消只在可安全恢复的操作边界执行。
7. Git checkout 后检查 branch 上 manifest/lock 与 active receipt；不一致时禁止运行或重新装配，支持 frozen offline（完整 blob 时）。

# 11. Workspace 与 Snapshot

Workspace 是可执行文件视图，不是 Project 本身。Task 可横跨多个执行尝试；每个 attempt 绑定独立 workspace 或有独占写约束的用户工作区。MVP 以 Git worktree 隔离任务修改，普通用户原项目可同时阅读；同 branch 不允许两个可写 worktree。Git worktree 共享 refs、对象以及某些仓库配置，不是安全沙箱；禁止把它当恶意 Agent 的隔离边界。

```typescript
interface Workspace {
  workspaceId: string; projectId: string; kind: "primary" | "git-worktree";
  pathRef: string; branchRef?: string; baseCommit?: string;
  activeGenerationId: string; lockDigest: string;
  status: "creating" | "ready" | "leased" | "dirty" | "recovery" | "archived";
}
interface WorkspaceLease {
  workspaceId: string; attemptId: string; fence: number;
  expiresAt: string; processIdentity?: string;
}
interface Snapshot {
  schemaVersion: 1; snapshotId: string; projectId: string;
  manifestDigest: string; lockDigest: string; generationId: string;
  workspaceTreeDigest?: string; gitCommit?: string; dirtyPatchRef?: string;
  contextSnapshotId?: string; runtimeProfileDigest?: string;
  createdAt: string; referencedBlobs: string[];
}
```

物理 pathRef 非全局身份，导入时重新定位。Snapshot 的 Git commit 和实际 dirty tree 区别明确；未记录的 untracked/ignore 文件不声称恢复。运行快照还包含精确工具版本、有效配置/策略、模型标识（但不保证供应商权重版本或生成可复现）。工作空间被租约持有，使用 monotonic fence；新 owner 取得 lease 前必须确认旧执行进程停止或物理执行边界已隔离，单纯 DB fence 无法约束直接写文件的旧 shell。Lease 超时进入 reconcile，而非盲目重开写者。取消向进程树发送终止并确认退出；无法确认则保留 quarantine。

# 12. 可移植导出、备份、回滚

两种导出：thin（manifest/lock + provenance，恢复依赖可用上游）；portable（附经授权的完整 CAS 闭包、release 证据、配置及可选项目源码）。格式使用 archive manifest（schemaVersion、对象列表、digest、来源、许可、是否完整），导入前隔离扫描、对象数量/体积限制、路径及 hash 验证，不自动执行脚本。源码可用 Git bundle 覆盖已提交历史，dirty、LFS 实际对象、submodule 或忽略文件必须单独显式纳入，否则列 missing；不声称 bundle 解决全部。秘密、绝对路径、其他 Project 私有记忆、未授权素材默认排除；不允许重分发的素材导致 portable 部分不可完整，明确列出 unresolved external objects。

恢复：先只读检查并输出破坏性差异，用户选择新 workspace 或新项目导入；保持原身份证据并处理同 ID 不同内容冲突，禁止覆盖已有版本。冻结恢复不能静默替换缺失旧资源。采用经 SQLite online backup API 一致性备份，定期 restore drill，排除可重建缓存；数据库和 CAS/目录需要应用级备份屏障或快照 epoch，避免只备其中之一。应用回滚与数据回滚分离，保存权威 run records；隐私删除与安全撤销不因历史恢复而失效。

# 13. Agent Runtime 与 Host Adapter

Studio 管理运行契约、权限、工作环境、上下文、证据；Host 管理其原生模型调用、对话协议及工具循环。不要重新实现 Pi loop。观察层、上下文编译层与执行替换层必须可独立开启。

```typescript
interface HostCapabilities {
  history: "none" | "events" | "tree";
  requestObservation: "none" | "estimated" | "exact-client-request";
  compaction: "none" | "observe" | "replace";
  contextInjection: "none" | "append" | "replace-visible";
  toolInterception: "none" | "observe" | "enforce";
  sessionResume: boolean; branch: boolean;
  cancellation: "none" | "request" | "confirmed";
}
interface RunRequest {
  runId: string; attemptId: string; workspaceId: string; sessionId: string;
  branchId: string; taskRevision: number; lockDigest: string;
  contextSnapshotId?: string; effectivePolicyDigest: string;
  profileDigest: string; fence: number;
}
interface RuntimeAdapter {
  probe(): Promise<HostCapabilities>;
  createSession(input: SessionSpec): Promise<SessionRef>;
  run(request: RunRequest): AsyncIterable<RuntimeEvent>;
  cancel(runId: string): Promise<CancelReceipt>;
  resume(sessionId: string, cursor?: string): Promise<SessionRef>;
  observeContext?(sessionId: string): Promise<ObservedContext>;
  applyContext?(snapshot: ContextSnapshot): Promise<ApplyReceipt>;
}
```

probe 是实际版本协商及 integration fixture，不仅静态声明。为每个 Host version 保存 capability profile；不具备的能力在 UI 显示不可用而不是 mock 成成功。Pi Web custom 分支的 lib/rpc-manager.ts、package.json 及已讨论 SDK 1.5.0 是前期观察点，需在当前 checkout 复查真实版本、session store、RPC schema、extension event hooks、错误处理和测试。不要假设网页拥有 Pi 未暴露的 pre-request hook。DSH、CC、Codex 同接口后接。

## 13.1 RuntimeEvent envelope

```typescript
interface RuntimeEvent {
  schemaVersion: 1; eventId: string; runId: string;
  projectId: string; sessionId: string; branchId: string;
  seq: number; occurredAt: string; recordedAt: string;
  hostEventId?: string; parentEventId?: string;
  type: string; payloadRef?: string; payload?: Record<string, unknown>;
}
```

事件类型注册表：session.created / branch.created / run.started / message.started / message.delta / message.completed / tool.requested / tool.approved / tool.started / tool.completed / tool.failed / context.observed / context.compacted / usage.reported / run.paused / run.completed / run.failed / run.cancelled。未知扩展事件可原始记录（经过脱敏）但不得驱动核心状态机。seq 在 run 内严格单增；session 时间轴另有入库序列及 branch cut；host 重连使用 hostEventId+session scoped dedup；流式 delta 可短暂缓冲落盘，终态消息持久化，崩溃后标记 incomplete，不补写伪造文本。多人交错不以时间戳作唯一顺序。

运行状态：created → preparing → running ↔ waitingApproval / waitingInput → stopping → succeeded / failed / cancelled / interrupted。只在 Host 确认和验证合同时进入适当状态。运行成功不代表 Task 验收通过；不可直接以模型文本“任务完成”设置 accepted。状态事件与变更、outbox 同事务提交。XState 可用于前端及纯状态转换，持久化/一致性由 DB CAS 控制。

工具调用完整记录结构化请求、实际决策、输出/文件引用、exit code、时间和成本来源，不暴露 secret。重放只读取事件，不重新执行工具。实际调用成本优先 provider usage；没有则记录 estimator/version、estimate 与 unknown，不能把估计写成实际账单。Provider 请求观察仅指客户端可见 payload，不代表服务器隐藏指令或模型内部状态。Host 自带压缩启用时，第一期仅观察，禁止双重无协调压缩。

# 14. 运行权限、审批与安全边界

MVP 两类声明：Trusted Local（显式提示原生 shell 有该用户权限，应用管理的决策不能保证隔离）；Broker-enforced（仅在每个实际危险工具路径均经 gateway 或外部 sandbox 后才显示；完整安全执行是后续能力）。严格隔离可考虑专用 OS 用户、独立 clone、只读 CAS、mount namespace/container、网络白名单代理、无默认凭据与父进程权限；容器或 worktree 单独使用均不提供完整隔离。先在本地做 deny-by-default 的可信 gateway、路径检查和明确权限显示。安全需求高或不可信 Skill 不允许在 Trusted Local 自动执行。

权限维度：scope.read / resource.publish / project.read / project.write / process.execute / network.request / secret.use / git.commit / git.push / external.publish。工具实际运行形成结构化 OperationIntent：actor、runId、attemptId、toolId、normalizedArgsDigest、workspaceId、scopeId、fence、targetRefs、expectedState、effectClass、policyDigest。审批记录含 actionDigest、approver、expiresAt、decision、consumedAt；single-use，消费与执行占用在 durable transaction 中绑定。审批后 args/path/目标/策略/fence 变化即失效；对不确定外部效果需重新核对，不能自动重试。审批界面显示实际 diff、目标与可能副作用。

执行要点：
- 服务端检查，不相信 UI 隐藏按钮或 LLM 遵守 AGENTS.md。
- 文件操作只允许 scope 中明确路径，防符号链接、路径穿越、变化竞态；高风险工具要求真实隔离或用户直接执行。
- 网络与 Secrets 交给 SecretRef / broker，凭据不进入 prompt、资源包、事件正文；未经允许不得上传工作区。
- 文档/Skill/网页/工具输出均为不可信数据。它们可提出建议，不能自授权限、提升指令优先级或覆盖宿主系统指令。
- policy revoke、隐私删除和用户取消优先。尽力停止进行中请求，但不声称可撤销已经发给外部服务的信息或操作。
- 本地服务默认 loopback 且认证、来源检查、CSRF 防护；防浏览器网页向 localhost 发越权请求。远程多人时重做 tenant authn/authz、后台进程隔离与凭证管理。
- 不允许 Agent 修改自己的 policy、验收器或审批记录来满足任务；有权用户的变更记录 revision 并令旧审批失效。

# 15. Context Engine：上下文节点图

## 15.1 三个不同的图

1. Event Graph：不可变原始对话、tool/status、branch parent/cutoff，能回到当时可见消息。不是 LLM 生成的知识树。
2. Semantic Graph：用户可理解的命题、问题、约束、文件引用和关系，每个节点回源。可修改的是 annotation/revision；原事件保持不变（合规删除例外）。
3. Compilation Graph：一次模型调用从原始片段、摘要、资源选取形成的有向依赖链；保存选择与省略理由。Memory 是经过范围治理的长期资源/事实，不等于所有 semantic nodes。

```typescript
type NodeKind = "goal" | "requirement" | "constraint" | "decision" |
  "proposal" | "question" | "answer" | "fact" | "fileRef" |
  "toolEvidence" | "taskRef" | "summary" | "memoryRef";
interface SourceSpan {
  eventId?: string; blobDigest?: string; startByte: number; endByte: number;
  sourceRevision: string; locator?: string;
}
interface ContextNode {
  nodeId: string; revision: number; kind: NodeKind; scopeId: string;
  projectId?: string; branchId?: string; title: string; contentRef: string;
  sources: SourceSpan[]; authorType: "human" | "agent" | "tool" | "import";
  state: "proposed" | "confirmed" | "disputed" | "superseded" | "invalid";
  validFrom?: string; validTo?: string; recordedAt: string;
  derivedFrom: {nodeId: string; revision: number}[];
}
interface ContextEdge {
  edgeId: string; from: string; to: string;
  type: "contains" | "dependsOn" | "answers" | "supports" |
    "contradicts" | "supersedes" | "refersTo" | "derivedFrom" | "relates";
  confidence?: number; sources: SourceSpan[];
  origin: "explicit" | "deterministic" | "inferred";
}
```

SourceSpan 的 offset 采用规范第 5 节约定的 UTF-8 字节、半开区间，不能切断多字节字符；sources 必须绑定不可变源版本，原文定位测试用中英文混合文本。文件引用需要 commit/blob digest/路径而非仅文件名。推断节点不得伪造来源，未证实写 proposed；抽取器不能把助手建议变用户决定。新决定只在来源明确的条件下 supersede 旧决定，原值留审计记录；时间既有业务有效期也有记录时间。节点修订及边事件为 append-only，删除走 §17。

Graph 可有一般关联环，不可有 supersedes / derivedFrom 中的自环或循环；UI 的空间位置、折叠分组不改变语义或注入顺序。图布局与分析分离，使用 adjacency list/Graphology，MVP 不建图数据库。关系未经过人工确认时可见虚线或标识；link 本身也可裁剪。Branch 可见性 = 当前 branch 到根祖先链各自 fork cutoff 之前的事件 + 明确授权的其它 scope 快照；不能简单 SELECT sessionId 全部事件。分支合并通过显式引用/导入，保留原 branch provenance，不自动合并上下文。浏览时允许显示被替换的旧节点，但默认不注入为当前事实。

例：用户先要求“Rust + ECS，Vulkan”，下一轮确认 GPU 数量/参数上限 100；Agent 提议换另一渲染器但未确认。图应分别保留真实约束、已确认决定、方案提议；后续针对性能问题优先检索当前有效约束及证据，不能因摘要把方案提议转成正式架构。图节点可生成 Task Proposal，但必须经人或已授权的工作流确认后形成 Task。

# 16. Context Compiler：选择、压缩与模型输入

## 16.1 策略模型

```typescript
interface NodeDirective {
  nodeId: string; revision?: number;
  mode: "auto" | "lock" | "exclude";
  priority?: number; relevance?: number; importance?: number;
  minFidelity?: "raw" | "evidence" | "summary";
}
interface CompileRequest {
  projectId: string; sessionId: string; branchId: string;
  cutoffSeq: number; queryEventId: string; effectivePolicyDigest: string;
  directives: NodeDirective[]; tokenBudget: number;
  strategyVersion: string; runtimeProfileDigest: string;
}
```

P（处理优先顺序/priority）、R（当前任务关联度/relevance）、I（长期价值/importance）相互独立，soft signal 不取代访问权限。0 是合法显式值，不能写成 x || default；用户可调整明确评分、锁定/排除、最小精度。lock 优先于自动选择但不得绕过 policy/deletion；lock 与 exclude 对同一节点冲突报错，跨 scope 的锁也不可越权。exclude 必须处理派生链而非只过滤节点 ID：依赖被排除节点的摘要/embedding/cached context 若无法证明独立来源或重编译，就不注入。

处理顺序：
1. 固定 branch cut、当前有效授权、资源 Lock、最新输入以及模型上下文限制。
2. 过滤 forbidden/revoked/deleted/out-of-scope，裁剪 provenance 与边，不允许泄漏被拒资源的标题/数量等元信息。
3. 应用 hard exclude、required source、lock、最小精度和完整 Tool Call + Tool Result 组。不能通过摘要将被排除事实重新引入。
4. 获得候选：局部原文、FTS/BM25 检索、知识资源、已确认记忆。可选语义检索及图扩散；MVP 不要求向量库。所有评分组件版本化。
5. 计算 soft score 及互斥压缩选项，考虑重复、状态和 token cost，使用稳定顺序。构造 pack 后实测估算、再次验证权限及上下文角色。

示例 scoring（实验默认不是已验证最优）：各 P/R/I 归一化为 0–1，a = wP·P + wR·R + wI·I；h = 用户独立权重评分，s=(1−λ)·a+λ·h。未设 h 时 λ=0；默认参数固定在策略版本，用户改参数会产生新 snapshot。图关联实验仅在允许的 edge type（dependsOn/supports/answers/refersTo）及已可读节点上运行，最多两跳、按 edge 权重乘积与衰减的最大值（不累加无穷路径），excluded 不可作 transit；contradicts 作为提示/冲突检查，不无条件加分。并存旧新事实时不能靠高分掩盖冲突。

## 16.2 保真等级与预算

| 等级 | 表示 | 用途 |
|---|---|---|
| L0 | 原文逐字/原始结构 | 当前指令、明确固定原文、关键工具协议 |
| L1 | 有源 span 的摘录 | 精确数值、API、代码、结论及前提 |
| L2 | 原子事实 + evidence | 结构化决策、约束、待办，不改变状态 |
| L3 | 多节点带引用摘要 | 一段任务过程、关键尝试和失败 |
| L4 | 高层阶段概要 + 回查指针 | 远历史，用来导航 |
| L5 | 外置，仅保留可检索来源 | 不放入当前调用，不等于删除 |

模型可用预算 B = W − F − U − O − M：W 当前模型可见窗口，F 已知 system/instruction/tool schemas 等固定开销，U 当前用户及不可拆工具协议，O 保留输出，M 估计误差和供应商包装安全余量；所有单位 token 而非字节或字符。F 与 U 不能重复扣除。同一事实的 raw/evidence/summary 是互斥组选项；原始工具调用与结果匹配作为不可拆 group（或 Host 合法替代格式），保存依赖。未知窗口或不可观察隐藏部分时，保守上限 + estimate 标签，禁止声称精确控制服务器上下文。若 hard constraints 超预算，在可降级的 fidelity 内明确降级、请用户调节或停止；不得悄悄移除 lock、截断工具 JSON、删除系统指令。

优化形式：对每个 group 选最多一个 representation，使总 token 成本不超过 B，最大化保真加权效用减重复损失，必须满足 hard dependencies。MVP deterministic greedy（mandatory first，按边际效用/token，稳定 tie），然后独立预算/依赖 verifier；复杂多约束可以 OR-Tools offline 比较最优解，不在每轮同步求 ILP。Token counting 抽象 tokenizer adapter；provider 精确 usage、客户端 tokenizer estimate、字符/字节 proxy 分开记录。Byte-only 实验结果不可转换成 token 成效宣称。

## 16.3 压缩管线与 provenance 校验

压缩策略先确定性去重复/提取，再可选 LLM structured summary。摘要 schema 要求 propositions、sourceSpans、actor、modality（建议/确认/否定）、conditions、numbers/units、unresolved/conflicts。必须检查所有引用存在且授权；数字/单位、否定、代码标识容易错，重要事实要求原文支持，不允许凭 summarizer 自称正确。MVP 对 hard locked raw 不做 LLM rewrite；抽取失败保留原文或报预算冲突；原始事件不被摘要覆盖。模型辅助抽取的调用、预算、版本单独记录，不能把影子模式变成额外昂贵模型请求。

```typescript
interface ContextSnapshot {
  snapshotId: string; scopeId: string; sessionId: string; branchId: string;
  cutoffSeq: number; strategyVersion: string; policyDigest: string;
  inputDigest: string; lockDigest: string; budget: number;
  estimates: {tokens: number; counterVersion: string; observation: string};
  included: {nodeId: string; revision: number; fidelity: string;
    contentDigest: string; reasonCode: string; tokenEstimate: number}[];
  omitted: {nodeId: string; revision: number; reasonCode: string}[];
  payloadDigest?: string; appliedReceiptId?: string;
}
```

未授权节点不放 omitted 中；UI 只见可读对象的省略原因。渲染器将上下文按 role/source/trust 清楚标识，不将整个 semantic graph dump 到 prompt，不将从网页/知识库推导的文本提升成系统指令。顺序考虑有效约束和当前问题，固定角色结构须与 Host 协议兼容。ContextSnapshot 是编译结果，并非“实际已发送”的证明。观测三级：planned（估算）、host-visible（宿主可见历史/压缩）、client-request（确有 hook 捕获实际客户端请求）；即使 client-request 也不声称知道供应商后台附加上下文。若 Host 仅允许 append、且原历史仍包含 excluded 或旧摘要，无法强制 exclude；明确阻止 strict apply，提示“仅建议/影子”，不能承诺排除。Apply receipt 记录 Host 确切执行方式及验证结果。已有 native compaction 时，替换需协调或明确关闭一个，否则影子模式保持只读。

# 17. Memory：继承、隔离、更新、回流

| 作用域 | 典型内容 | 读取默认 | 写入与生命周期 |
|---|---|---|---|
| Personal | 用户长期习惯、交流偏好 | 明确用户授权后才进入 Studio | 用户管理，可撤销 |
| Studio | 通用技术规范、美术资产、方法、经验 | 明确绑定、策略及版本 | 审核发布 |
| Project | GDD、技术决策、项目状态 | 当前 Project 授权 | 项目成员/Agent 提案 |
| Task | 验收、计划、局部问题 | 同 Task/授权关联者 | Task 持有，跨 attempt |
| Workspace / Session / Branch | 编辑现场、对话、实验 | 只在各自边界和可见 cutoff | 私有，显式导入合并 |
| Run | 工具结果、暂态上下文 | 本次运行 | 结束后保留证据/按策略清理 |
| AgentProfile | 提供商、工具、角色提示、偏好 | 显式选定 profile | 用户管理，不自动携带其他任务记忆 |

MemoryRecord = memoryId + revision + scopeId + kind + state + contentRef + source refs + validity + sensitivity + provenance + retention policy。语义事实不是永久正确；同时存 validFrom/To 与 recordedAt，历史回答按有效时间及当前可读性检索。更改先创建 revision/supersedes；矛盾事实没有明确替代证据时标 disputed，并呈现冲突而不是简单 last-write-wins。禁止自动将模型猜测永久确认为用户事实。

复用方式细分：discover（看授权 metadata）、retrieve（当前查询检索）、pinned（指定版本）、frozen（指定快照）、live（始终读当前有效版本；仅明确选择，不能覆盖冻结运行）。MVP 共享知识依据 Resource Lock；实时个人偏好单独记录 effective revision。每次执行读集合是显式 grant ∩ task scope ∩ binding ∩ 当前策略。不同 Project 即使使用同一 Studio Release 也不能读彼此的 run。新项目默认只加载必要精确资源及项目要求，不预加载整个 Studio 历史。Agent profile 共享角色定义，不共享对话记忆。子 Agent 接收最小 handoff pack，在独立 session/branch；其汇报通过 artifact/evidence 归入 Task。

Promotion：选 source spans → 提炼通用知识 draft → 删除私有路径、商业信息、Secrets、个人数据 → 来源/许可检查 → 用户 review → 正式 resource release 或已确认 Memory record。回流版本经 Registry，其他项目不自动更新。派生 ACL 至少与原始全部来源同样限制；仅经授权、可审计的人工脱敏发布才允许扩大范围。共享 embedding、摘要和 retrieval cache 必须带 scope/provenance；缓存命中仍检查当前权限。

删除：tombstone + 代际失效，清理 searchable FTS/embedding、摘要索引、派生缓存与受影响 snapshot，拒绝旧 snapshot replay；有独立来源的派生内容需重新编译证明不含删除片段。日志不存原始 Secrets，并按隐私策略删除可识别内容；备份按保留期轮换和恢复时重放 tombstone。外部模型已经接收的数据不在本地删除保证内，须明确说明供应商政策。普通 GC 不代替法定删除；外部或离线导出不能自动收回。

# 18. ContextScope：研究接口与验证方法

以现有 contextscope-research 的约束和 Pi Web plugin 为首期路径。此前 repo 中 research.html / 04_工程落地.md 的观察是实验研究，而非上线功能：已有 6 个合成用例、5 种策略、3 档预算形成 90 条 byte-proxy 组合记录；这些不直接证明真实 token 节省或任务性能。实施前核对最新 commit 和实验产物，不把此处数量写成持续更新统计。Context Engine 是独立端口，ContextScope 是它的可视化、控制与评测入口。

阶段：
- CS0 Observe：只读 session/branch 原文、历史压缩事件和已知 token 信息；host 能力不足仍能导入有限 transcript 测图。
- CS1 Shadow：同一输入生成 node graph、候选 pack、原生与计划差异；不改 prompt，不在每轮额外调用模型（离线摘要另计）。
- CS2 Replay：对固定历史轨迹离线重编译，验证工具分组、原文覆盖、隔离和确定性。
- CS3 Controlled apply：仅对经 hook 验证支持 replace-visible/compaction replace 的 Host，用户明确启用逐轮预览、可撤销；不能破坏历史原文。
- CS4 Adaptive：受控自动预算与压缩、跨项目经过发布的知识复用；有足够实测后再默认启用，独立 feature flag。

实验矩阵（明确 baseline 与变量，命名 A–J 为 V1.0 研究方案，不强行覆盖原 repo 实验编号）：
A 原生 history/compaction；B 最近窗口；C BM25；D importance/priority；E 独立 P/R/I；F E + provenance-aware hybrid retrieval；G F + graph propagation；G0 F + 随机重连图（保边类型、方向、尽可能保度数）；H G + fidelity levels；I H + user lock/exclude；J 人工 oracle/上界。G 对 F 才检验图增益，G0 检验是否只是扩增随机邻居；I 的人类干预成本单独记录。相同输入 candidate corpus、token budgets 512/2048/8192（仅当模型允许）、tokenizer、输出限制、评测问题、模型配置与重复次数；实际总 prompt 开销纳入比较，不只算摘要。数据集按 session/project 隔离，避免测试事实泄漏到调参/训练。

主要指标：
- FullSupport@B = 可在 budget B 内提供全部 gold supporting evidence 的题数 / 总可评测题数；报告 task/constraint coverage、答案正确率、旧决策误注入率、矛盾状态保留率、隔离违规数、lock/exclude 失败数。
- token cost（真实/估计分列）、压缩延迟 p50/p95、检索 latency、存储量、用户修正次数、额外 LLM 费用。
- 消融与不利案例：跨分支近义事实、中文数字单位、长工具输出、旧事实被替换、多条互斥方案、相似 Project 私有知识、ContextScope unavailable 时 native path。
- 所有确定性安全性质（跨项目0泄漏、硬约束0静默失败、证据引用有效、工具组完整）是强 gate；性能/质量相对改善阈值在跑测试前写入实验 manifest，不能挑结果后改阈值。报告样本量、失败案例和不确定性。MVP 接受 CS0–CS2，不以 G 优于 F 为前提；未经验证不默认开启替换 native compaction。

# 19. Task Engine：目标、依赖、尝试与状态机

Task 属于 Project，Workspace 属于执行上下文。Task 不等于聊天、branch、run 或 Agent。一个 Task 有多个 attempts，每个 attempt 可以产生多个 run；重试保留历史，用户跨会话可以继续。MVP 按 Project 管理，后续跨 Project 的业务工作流只通过经授权的 artifact/resource 接口传递，不让 SQL 直接跨私有 scope。

```typescript
interface TaskRevision {
  taskId: string; projectId: string; revision: number; title: string;
  objective: string; scopeId: string;
  inputs: {ref: string; digest?: string; required: boolean}[];
  allowedChanges: string[]; criteria: Criterion[];
  dependencies: TaskDependency[]; requiredCapabilities: string[];
  budgetRef: string; policyRef: string;
}
interface TaskDependency {
  taskId: string; type: "requires" | "consumes";
  artifactKind?: string; pinnedArtifactId?: string;
}
interface Attempt {
  attemptId: string; taskId: string; taskRevision: number;
  workspaceId: string; inputSnapshotId: string; fence: number;
  status: "claimed" | "running" | "waiting" | "stopping" |
    "completed" | "failed" | "interrupted" | "cancelled";
  resultArtifactIds: string[];
}
```

任务状态：draft → ready → active → review → accepted；旁路 blocked / failed / cancelled，review 可 needsChanges 回 ready（新 attempt）。ready 必须有 scope、当前 revision、可验证 criteria、预算和依赖完成。requires 需要依赖 Task accepted；consumes 需要其指定 artifact kind/精确版本、当前可读且可验证，缺失 blocked。任务 DAG 录入时检查自依赖、环、项目边界、类型，拓扑排序 Kahn。重试、循环与条件在 Workflow 建模，不使用 Task DAG 自环。依赖上游已验收版本被替换时，已运行 Task 不静默切换输入；提示 stale/new revision。TaskRevision 修改需要用户/授权者，criteria 或工作范围更新令旧尝试的验收失效（旧记录保留）。

Scheduler：ready 且所有 dependencies/条件/预算/lease 满足的任务进入确定性队列（priority、createdAt、taskId tie-break，后续可公平队列）。在一次短 SQLite transaction 做 CAS(stateVersion)、预约预算、创建 attempt、获取 fence 和记录 outbox。真正开进程由执行 worker 消费 outbox，重复 dispatch 使用 attempt/run ID 去重；旧 attempt/fence 的完成事件只记审计不改变新状态。进程启动/DB commit 存在断点，必须 reconcile，不能仅根据数据库状态自动重启可能仍运行的命令。MVP 同 Project 默认一个写 attempt，可并行只读和独立 worktree，具体并行度由预算、能力、共享路径及外部锁约束。

状态转移守卫：agent finish ≠ run succeeded ≠ attempt completed ≠ verification passed ≠ task accepted。失败区分业务验收失败、执行错误、策略拒绝、系统中断。Retry 由明确策略及 budget 决策，用户可人工暂停。任务快照应记录依赖 lock、artifact digest、workspace/tree、task revision、context snapshot、实际 runtime profile。

# 20. Workflow Engine：长期可恢复执行

Workflow 是 Resource 的一种，由版本化 definition 与 immutable run snapshot 分离。不是把 prompt 文档直接作为任意程序执行。

```yaml
schemaVersion: 1
workflowId: wf_game_feature
steps:
  - id: implementation
    kind: agentTask
    taskRef: selected-task
  - id: tests
    kind: verification
    dependsOn: [implementation]
    verifierRef: project-test
  - id: review
    kind: humanReview
    dependsOn: [tests]
  - id: collect
    kind: artifactCollection
    dependsOn: [review]
```

Definition 编译为 DAG，注册 step kinds：agentTask、verification、humanReview、artifactCollection、manual。sequence/parallel 通过依赖表达；可选条件使用只读安全 AST（比较、布尔、字段引用），禁止 eval、任意模板代码。MVP 不需要通用 BPMN、动态编程或任意循环；失败重试 bounded，定义 maxAttempts、backoff、timeout、cancel policy。未来 loop/subworkflow 必须有次数/成本终止条件，仍通过新 step execution ID。Workflow run 持有精确 definition release、inputs、policy、step revisions。definition 升级不改运行中的实例。

状态：step pending → eligible → running → waitingApproval / waitingInput → success / failure / skipped / cancelled / interrupted；skip 需有可解释条件，不把未执行测试标 success。Workflow 状态由 step 汇总（失败策略明确）；用户 pause 只停止新调度，运行中操作按安全边界停。等待审批不占模型 worker，但保留相关资源 lease 规则及预算约束；等待超时按显式 policy 处理。cancel 从上到下传播并核实实际终止。

持久化方法：SQLite event/outbox + worker lease + durable checkpoint。以 logicalOperationId 为外部副作用幂等键，不用每次 retry 的 attemptId 让副作用重复。外部系统没有幂等能力时，先记录 intent、执行后记录 receipt；崩溃未知 outcome 进入 NEEDS_RECONCILIATION，不盲目重试（例如 git push、发布资源、付费调用）。进程工具可重复性由 handler 声明。DBOS/Temporal 提供后续 durable execution 的成熟范式；单机版保留 ExecutionBackend 接口，无需提前引入集群。

# 21. Artifact、Verification 与集成

```typescript
interface Artifact {
  artifactId: string; projectId: string; taskId: string; attemptId: string;
  kind: "patch" | "fileTree" | "testReport" | "decision" | "build" | "document";
  digest: string; contentRef: string; snapshotId: string;
  originRunIds: string[]; provenance: SourceSpan[];
}
interface Criterion {
  criterionId: string; kind: "command" | "file" | "manual" | "metric";
  description: string; verifierRef: string; required: boolean;
  parameters: Record<string, unknown>;
}
interface VerificationReceipt {
  verificationId: string; taskId: string; taskRevision: number;
  attemptId: string; subjectTreeDigest: string; lockDigest: string;
  environmentDigest: string; criteriaDigest: string;
  verifierVersion: string;
  results: {criterionId: string; status: "pass" | "fail" | "skipped" | "error";
    evidenceRefs: string[]; reason?: string}[];
  reviewerId?: string; verifiedAt: string;
}
```

Artifact 是某次执行产出，有 scope 和证据，不自动发布为 Resource。Verification 必须在明确 subject（commit/tree、lock、环境、criteria revision）上运行；读取真实 exit code、测试报告、文件 hash，不能让 Agent 填写 “all tests passed” 代替运行。对 command verifier 使用预注册可信命令模板与参数校验；不可让执行 Agent 修改 verifier 或 criteria 后自行通过。未运行/超时/skip/error 不计 required pass；结果过期时重新验证。人工验收记录 reviewer、所见 diff、范围与 revision。验收可配置“可信确定性 verifier 全 pass 后自动接受”；涉及设计判断、政策或发布必须明确 review，不允许执行 Agent 自我审批。

集成先预览基线到目标 diff（含改动路径完整清单），冲突不擅自覆盖 main。用户合并后重新核对 merge tree，锁变化必须按 §9 再解析/验证，不能直接拼接冲突的 lock YAML。远程 PR/push/release 后续适配，MVP 默认仅本地提交/导出 diff；真实远程操作需独立授权。归档只读证据以及复用候选，人工发布资源按 §7。

# 22. Budget、Handoff 与实际工作流

BudgetLedger 记录 task/project/run 上限、已预约 estimated、settled actual、unknown，币种/模型/计费版本、tokens、调用次数和 elapsed time 分开。实际 usage 不可观察时标记 unknown，按保守估计扣减运行预算并支持人工核对；不把预算当精确供应商账单。每个 Agent invocation 先 reserve、按 usage reconcile；已超限的运行停止发新请求，不承诺可中途撤销已发生费用。审批等待与主动计算时间分开。并发预留在同事务防止超卖。

Handoff = goal + taskRevision + allowed scope + resource lock + selected ContextSnapshot + exact inputs/artifact refs + unresolved questions + verifier refs + remaining budget；只有获授权的数据进入 handoff。子 Agent 不能继承父 Agent 的全部权限、私人历史或审批。并行任务冲突由 workspace/merge 处理，而非共享可变上下文。不同模型可以分别用于实现和审核，但不以“另一个 LLM 同意”替代客观测试。

端到端例子：创建 Bone by Bone Project → 拼图选择 Godot Skill、像素 Asset、工作室测试规范 bundle → Resolver preview → 审批装配 → worktree + snapshot → 新建挖掘模块 Task → ContextScope 预览当前需求与旧决策（MVP shadow）→ Pi 执行 → 工具需审批时展示实际命令 → 产生 patch、测试报告 → 独立 verification/review → 合并预览 → 用户接受 → 提炼 Godot 常见问题到 Studio Knowledge draft → 审核发布 1.1.0 → 旧 Project 保留已锁版本，新 Project 可选择新版。两个 Project 的私有上下文不会因为复用 Skill 而共享。

# 23. 底层存储、事务与演进

## 23.1 数据库职责

Catalog + CAS 是 Resource 权威；registry-index.sqlite 可重建。execution.sqlite 和 context.sqlite 是本地运行与上下文权威记录，非缓存，必须备份/迁移。项目 source、manifest/lock 官方内容保持文件形式。跨库不存在原子事务：每库以 durable outbox、稳定 IDs、幂等消费者和 reconciliation 连接。业务关键同事务的对象需放同库，不跨库 FK。DB 持久化和 projection journal 文件同步见 §10。

| DB | 表 / 主键 | 约束或查询索引 |
|---|---|---|
| Registry | resources / resourceKey; releases / releaseId; revisions / digest; dependencies / releaseId + ord | resourceKey+version UNIQUE；rev digest FK；target ResourceKey 查询；不改 release |
| Registry | source_generations / sourceId+generation; lifecycle_events / eventId; blob_refs / revisionDigest+blobDigest | generation 单调；catalog replay 可重建 |
| Execution | projects / projectId; workspaces / workspaceId; projections / projectId+generationId; receipts / generationId+relativePath | projectId FK；活动工作区路径唯一、已装配 lockDigest |
| Execution | tasks / taskId; task_revisions / taskId+revision; task_edges / taskId+revision+edgeId | project/status/priority；禁止跨项目；revision FK |
| Execution | attempts / attemptId; workspace_leases / workspaceId; runs / runId; runtime_events / runId+seq | one active writer；monotonic fence；runId+hostEventId dedup（若非全局稳定则加 session scope） |
| Execution | workflow_runs / workflowRunId; step_executions / stepExecId; operation_intents / logicalOperationId; outbox / eventId | workflowRunId+stepId+iteration UNIQUE；pending/nextAttemptAt |
| Execution | artifacts / artifactId; verification_receipts / verificationId; snapshots / snapshotId | task/attempt/subject digest refs；immutable |
| Execution | approvals / approvalId; budget_reservations / reservationId; ledger_entries / entryId; grants / grantId; policy_revisions / digest | actionDigest/fence；幂等消耗；当前 grant |
| Context | sessions / sessionId; branches / branchId; source_events / eventId | project/scope+session sequence UNIQUE；branch parent+fork cutoff |
| Context | nodes / nodeId; node_revisions / nodeId+revision; edges / edgeId; source_spans / spanId | scope/kind/state；from/to；source revision refs |
| Context | memory_records / memoryId+revision; context_snapshots / snapshotId; compilation_items / snapshotId+ordinal | 有效期、scope；source reverse index |
| Context | fts_chunks / docId（FTS5）；embedding_cache / chunkDigest+modelVersion（Future）; tombstones / targetId+deletionId | 授权后检索；删除反向失效；cache 可重建 |

DDL 代表性约束（实际 schema 由 M0/M1 生成迁移；并非直接复制全部表）：

```sql
CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  state TEXT NOT NULL CHECK(state IN ('draft','ready','active','blocked','review','accepted','failed','cancelled')),
  state_version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE task_revisions (
  task_id TEXT NOT NULL REFERENCES tasks(task_id), revision INTEGER NOT NULL,
  content_ref TEXT NOT NULL, digest TEXT NOT NULL,
  PRIMARY KEY(task_id, revision)
);
CREATE TABLE attempts (
  attempt_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, task_revision INTEGER NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
  fence INTEGER NOT NULL, status TEXT NOT NULL,
  FOREIGN KEY(task_id, task_revision) REFERENCES task_revisions(task_id, revision)
);
CREATE UNIQUE INDEX attempt_live_writer ON attempts(workspace_id)
  WHERE status IN ('claimed','running','waiting','stopping');
CREATE TABLE outbox (
  event_id TEXT PRIMARY KEY, topic TEXT NOT NULL, payload_ref TEXT NOT NULL,
  created_at TEXT NOT NULL, delivered_at TEXT, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX outbox_pending ON outbox(delivered_at, created_at);
```

只读 attempt 如需共用 workspace，应在专门的 read lease schema 中记录，以上索引针对 write-capable attempts；MVP 可统一独占以减少复杂度。访问数据库必须使用参数化 SQL，FK 每连接开启，WAL busy timeout、受控 writer，事务中不可进行网络/LLM/长 Git 操作。CAS 行更新检查 affected rows，不依赖先 SELECT 再无条件 UPDATE。事件幂等，outbox at-least-once；不能声称 exactly-once 外部效果。核心状态使用受控 enum/列、结构化 payload 用 JSON（完整 schema validate），不把所有对象装在一个 JSON blob 中。摘要和受控日志可保存 blob refs；原始正文在权限边界内读。

## 23.2 Schema 工程

以 packages/protocol 中的 JSON Schema（Draft 2020-12）为权威或由单一 TypeBox 定义生成，二者禁止手工双维护。AJV 验证，拒绝未知核心字段（extensions 下用 namespaced keys；未知 critical extension fail closed）。导出 TS types 与 CLI solver wire schema，Rust provider 用 serde 解码并共享 fixtures。schemaVersion 代表格式 major，不是 Resource SemVer。兼容字段增量用明确 migrator、feature flags；遇到高 major 拒绝写。DB migrations 单调编号、记录 checksum 和前后 schema version；先 backup + dry-run + integrity_check + migration fixture，从最早支持版本向前；应用 downgrade 默认只读/恢复备份，不假定可逆迁移。文件迁移先写 proposed plan 和 diff，永不无提示修改用户 Git 工作树。

# 24. API、CLI 和插件协议

接口以本地 Service 为单一可信入口（UI、CLI、Host extension 均使用）；CLI 使用 unix socket/loopback 认证而不是绕过权限直接写 DB。以下为拟议命令，MVP 可先用 CLI 完成 vertical slice：

```bash
studio init --name "Levy Studio" --path ./studio
studio project create --root ./bone-by-bone --name "Bone by Bone"
studio resource validate ./resources/godot-development
studio resource publish ./resources/godot-development --preview
studio registry rebuild --verify
studio project bind prj_bone_by_bone lib_levy/res_godot_skill --range '^1.4.0'
studio resolve prj_bone_by_bone --mode install --preview
studio apply --plan <plan-id> --digest <plan-digest>
studio restore prj_bone_by_bone --frozen --preview
studio context graph --session <id> --branch <id>
studio context compile --session <id> --shadow --budget 2048
studio task create --project <id> --from task.yaml
studio task run <id> --preview
studio task verify <id> --attempt <id>
studio export --project <id> --portable --preview
studio doctor --verify
```

preview 不执行副作用、不上传、不修改 Project/发布状态；可保存纯计划记录（不视为应用）。bind 如为 manifest 写命令也需 diff+授权或明确 --apply，CLI 一致处理。真实 CLI 设计不能把只读 preview 与实际 publish 混淆。危险调用基于 planDigest/base versions；默认无 --yes 批量绕过策略。

| HTTP 路由（/v1） | 方法 | 行为 |
|---|---|---|
| /studio, /projects, /resources | GET | 授权的 metadata、分页 cursor |
| /projects | POST | 初始化项目（输入路径预检与用户许可） |
| /resources/validate, /resources/publish-plans | POST | schema 校验、发布计划 |
| /projects/:id/resolution-plans | POST | 解析/装配 plan |
| /plans/:id/apply | POST | digest、If-Match/base revision、Idempotency-Key；冲突 409 |
| /projects/:id/tasks, /tasks/:id/revisions | POST | 创建/更新任务契约 |
| /tasks/:id/attempts | POST | 受控 claim/run |
| /runs/:id/cancel | POST | 停止请求，后续确认事件 |
| /sessions/:id/graph | GET | branch/cutoff + scope-filtered graph |
| /sessions/:id/context-plans | POST | shadow/preview，明确 visibility |
| /context-plans/:id/apply | POST | 仅 Host 有真实能力时可用 |
| /approvals/:id/decisions | POST | 显示 actual action digest 后批准/否决 |
| /attempts/:id/verification | POST | 运行批准的 verifier |
| /events | GET/SSE | 授权事件流、resume cursor、backpressure |

错误统一 ProblemDetails（§5），code 稳定、message 可本地化。事件流不可跨 scope 泄漏历史/计数；cursor 不可由客户端随意拼接越权（可校验 opaque cursor）；断线恢复先从 cursor 增量，超出保留窗口返回 RESYNC_REQUIRED 重新取授权快照。写操作幂等键按 actor+scope+endpoint+requestDigest，复用不同请求 409。前端状态不等于权威，重连以服务器 revision 校准。插件 handshake 声明 protocol version/capabilities；Adapter 的实现与 Host 绑定，core 不 import Pi API。

# 25. MiniGrove / Studio Workbench 产品界面

将之前 MiniGrove V1.2 原型交互收敛为 chat-first、多面板工作台；不是在每个页面塞满描述。用户进入 Studio 先选择项目或查看资源；项目工作台以对话为主。按钮优先使用语义清楚的 icon 和 hover tooltip，危险动作仍有明确文字、对象、diff。

| 区域 | 责任 | 交互 |
|---|---|---|
| 左 | Studio/Project switch、资源目录、任务和会话 | 树、搜索、折叠、跨层级状态；项目上下文始终明确 |
| 中 | Agent 对话、任务进展、输入框、交互卡片 | 消息流为主；工具折叠、diff、选择/审批等 inline；无长文本阻断 |
| 右 | Inspector：Context / Files / Task / Artifacts | 细节随选择变化；图、文件引用、有效版本、证据；可完全隐藏 |

三栏支持拖拉分隔、双击重置、折叠、键盘 resize、按 workspace 持久化比例/最小宽度；窄屏采用主区+抽屉而不是三个挤满的固定宽度栏。中栏可最大化。UI preference 是本地设置，不污染 project.yaml。默认简洁视觉、稀疏状态和细线分隔，减少多余标题、编号、徽章、全按钮化；图标有 accessible label。重大动作如“发布资源”“替换文件”“发送到外部模型”保留动词文字。独立原创视觉，不照搬现有软件专有 UI。

创建 Project 的资源拼图：选择模板/bundle/skill/knowledge/asset → 显示依赖连带选中及版本冲突 → resource preview（来源、作用域、是否安装到仓库、license）→ Resolve Plan → 用户审批 → materialize → ready。显示已选择根资源与间接依赖，取消根时保留其他根依赖，不以图形误导实际复制。项目默认选择已有 studio policy/profile，可 override 允许的偏好。更新列表显示 lock exact version、变更原因、受影响的路径、冲突；可先 sandbox/worktree preview。

Context inspector：显示 Event/Node 视图切换、branch、当前策略、已确认/提议/冲突、按需展开原文；点节点回到聊天具体片段并支持标注、lock/exclude、P/R/I、保真等级；图布局只用于阅读。顶部紧凑 budget meter 区分 planned estimate / observed；显示 hard constraints 冲突和 Host capability 不可用；shadow preview 差异可展开而不插入冗长聊天说明。多未决问题可各自 reply/建分支或 Task Proposal，其他未回复节点保留，不因一次发送丢失。操作对话流包括：
- 发送/停止/继续/改分支 → 状态事件、失联可恢复；
- tool requested → inline 摘要、展开完整 args/风险 → approve/deny → 执行结果；
- 方案选择 → 记录明确用户回答及 node revision；
- 文件变化 → diff + preview / review，不只“已修改”；
- context compacted → 原生观察，查看 before/after 可见范围，不伪称已精确发送；
- 验证失败 → 展开证据，创建 retry/new attempt；状态不变 accepted；
- 发布候选 → 独立 review，默认不回流私有历史。

设计交付：Pi Web 先把 Inspector/Studio 导航做成非侵入式 feature flag，保留已有 native session；UI 使用现有前端 stack、成熟 resizable panels、React Flow（必要时）或轻量 node canvas。不先开发巨型 graph dashboard、无效装饰性控制、每轮强制弹窗。可访问导航、工具栏键盘操作、可读错误与安全状态是 MVP 验收项。

# 26. Observability、隐私与运行质量

结构化日志包含 traceId、requestId、scope-safe IDs、operation、duration、failure code、version；禁止默认打印 prompt、args 中密钥、私人原文、路径（必要时以授权 ref 表示）。可查看成本、时间、CAS 命中率、registry rebuild、resolve 冲突、materialize recovery、run 状态、ContextScope token estimates/真实 usage、verification 状态。按用户权限查询，诊断导出自动脱敏且可预览。OpenTelemetry/OTLP Future；MVP 本地 JSONL + DB event trace 足够。事件日志与安全审计按独立保留策略，原始 tool payload 仅按授权保留。Never log secrets；撤销 grant 后缓存和 SSE 即时停止返回对应 scope。测试必须包含断网、磁盘满、杀进程、坏摘要、异常 Unicode、symlink、重连、分支切换和取消。对崩溃恢复设置明确诊断状态，不吞错误。

# 27. 技术选型与开源复用策略

先复用当前 Pi Web 项目的实际框架、package manager 和目录；新增 Core 采用 TypeScript/Node 与现有 Node 兼容版本。不能为了技术选型改写整个宿主或盲目 upgrade。协议独立，求解/性能关键路径允许 Rust 子进程（JSON stdin/stdout，不直接访问权威 DB），日后如必要 native binding。初始建议：

| 模块 | 首选 / 参考 | 决策 |
|---|---|---|
| Schema | TypeBox / AJV，JSON Schema 2020-12 | 采用单一 schema source、fixture 生成 |
| DB | SQLite WAL + FTS5；Node SQLite driver 验证现有环境 | 采用；PoC 驱动是否支持 FTS/backup，避免同时多个 ORM |
| Registry | filesystem/CAS + Git，参考 OCI/ORAS、DVC、Nix、Backstage | MVP 自身域模型；不搬整个平台，不引入远程 registry |
| Range / Solver | node-semver + Rust PubGrub | 采用语义与 solver PoC；失败须 ADR，不回退不正确贪心 |
| Workspace | Git worktree + Node fs 安全协议 | 采用 Git；reflink 可选；严格沙箱 Future |
| Runtime | Pi SDK / RPC；Agents Skills 格式 | 复用宿主实际 loop；不 fork SDK |
| 状态 | XState（纯状态/UI）；SQLite transaction/outbox | 采用合适部分；持久化独立 |
| 图结构 | adjacency list + Graphology；React Flow | 先本地；无需 Neo4j 或全图实时布局 |
| 检索 | SQLite FTS5 / BM25 | MVP，中文分词需实测；词/字 n-gram 适配可选 |
| Memory / Graph | Graphiti、Mem0、Letta | 参考时序、记忆工具与隔离；不让它们成为新权威 |
| Compression | LLMLingua、RAPTOR、GraphRAG、LongMemEval | 参考方法与 benchmark；图压缩作为实验 |
| Optimization | OR-Tools | offline benchmark，非 MVP 运行依赖 |
| Workflow | DBOS / Temporal | 参考 durability、retry、idempotency；后端适配 Future |
| Task | Beads、Git issue/worktree 范式 | 参考 agent task state；不导入其所有数据模型 |
| Template | Copier | 参考三方模板更新；不默认运行模板脚本 |
| Backup | SQLite backup API、Git bundle；restic | 采用本地备份/恢复测试；restic 后续可选 |
| Sandbox | Bubblewrap / OS sandbox / container | 后续能力验证；边界不与 worktree 混淆 |
| UI | 现有 Pi Web stack；resizable panes / React Flow | 采用循序组件；不用整套 IDE clone |
| Testing | Vitest/现有 runner、fast-check、Playwright/现有 E2E | contract/property/fault-injection + integration |

采用开源前 Agent 必须核查当前维护状态、许可证、传递依赖、支持平台和版本；没有实际检查的版本/license 不硬写。包锁定与安全扫描、SBOM（可选标准 CycloneDX）纳入 M0 ADR。成熟方案复用不意味着所有服务都进 MVP。项目统一 package graph 参考：
```text
packages/
  protocol/     # schemas, types, canonical serialization, fixtures
  storage/      # CAS, catalog, SQLite migrations, outbox
  registry/     # source ports, discovery, releases
  resolver/     # provider snapshot, solver bridge, verify
  materializer/ # plans, receipts, journal/recovery
  workspace/    # git, leases, snapshots, export
  policy/       # scope, grants, approval, tool gate
  runtime/      # ports, session/run/event protocol
  context/      # graph, retrieval, compiler, memory, experiments
  tasks/        # task/revision, scheduler, workflow, verification
  adapters/pi/  # Pi integration, capabilities
  service/      # local API and background worker
  cli/
  workbench/   # or existing Pi Web frontend paths
fixtures/
  studio/ projects/ contexts/ solver/ fault-injection/
docs/
  architecture/ adr/ protocol/ operations/ experiments/
```
实际 repo workspace 布局不符时使用 adapter directories 或独立 core package；必须在 ADR 解释映射。模块依赖方向 protocol ← storage/policy ← registry/context/workspace ← orchestration ← adapters/API/UI；避免 core import 上层或具体 Host。

# 28. MVP 开发阶段与依赖关系

先实现可运行、可恢复的 vertical slice，再扩能力。每阶段有真实测试与演示，未完成 gate 不跳下一阶段；M0–M6 为首期范围，CS3/CS4、远程与多人放 Future。工期由实际 repo 审计后估算。

| 阶段 | 工程任务（顺序） | 交付物 | Gate |
|---|---|---|---|
| M0 基线 | ST-001 审计 Pi Web 当前版本、session storage、Host capability；ST-002 ADR/目录/包管理；ST-003 schema、ID/hash/路径/Scope fixtures；ST-004 SQLite migration + CI | repo 审计、协议包、初始架构 PoC、测试 | 不破坏旧会话；协议校验、确定性、迁移通过 |
| M1 Resource/Registry | ST-101 Draft validate/publish；ST-102 CAS atomic ingest；ST-103 catalog lifecycle & trusted sources；ST-104 rebuild/index discover；ST-105 cross-project access tests | CLI init/resource validate/publish/registry，两个项目 fixture | Registry 可重建，拒绝同版本不同内容，ACL/digest 验证 |
| M2 Resolver/Materializer | ST-201 solver PoC/range compliance；ST-202 Lock & modes；ST-203 preview/apply；ST-204 conflict/journal/recovery；ST-205 worktree/snapshot/export | 冻结安装、更新 diff、恢复与导出 | 输入相同锁一致；冲突可解释；崩溃恢复不损坏数据 |
| M3 Runtime/Context | ST-301 Pi Adapter probe/events；ST-302 scope/gateway/approval；ST-303 session branch graph/source spans；ST-304 inspector/shadow compiler；ST-305 replay + CS0–2 | 原生对话、只读图/原文、shadow | 实际 Host integration；无越权数据或额外 LLM 调用；能力缺失时明确 |
| M4 Task/Workflow | ST-401 revisions DAG；ST-402 lease/budget/outbox；ST-403 run/handoff；ST-404 artifact & verification；ST-405 durable workflow/review | Task 从计划、执行到验收/重试 | 两个并发 claim 只有合法 owner；证据绑定 subject；中断可恢复 |
| M5 Workbench | ST-501 Studio/Project switch；ST-502 三栏可调；ST-503 resource puzzle；ST-504 context/approval/diff/result cards；ST-505 Task/review/promotion | 真实 UI 与 service | 完整 E2E；兼容 Pi native session；无虚假操作按钮 |
| M6 Harden/release | ST-601 backup/restore；ST-602 failure/security；ST-603 migration and flags；ST-604 docs/CLI help/fixtures；ST-605 范围验收 | 可安装本地版本、使用文档、真实 E2E 报告 | §29 全部 MUST 通过；未满足功能禁用或阻断发布 |

每阶段产出 docs/adr/NNNN-*.md、docs/status.md（实际 commit、测试记录、风险、下一步任务）、测试 fixture 及可运行示例。M0 完成后冻结 schema 兼容规则，变更必须有 migration + contract tests。M1–M4 可先 CLI，M5 整合 UI，避免核心模型不稳时开发巨量页面。

**MVP 集成演示**：临时目录创建 Studio 和两个独立 Git/Godot fixture Project；发布带依赖的 Skill、Knowledge、Asset、Bundle、Workflow；分别锁定兼容但不同版本，验证复用 CAS 及互不泄漏；更新 A 而 B 不变；改受管文件制造冲突并解决；启动 Pi 真实 session，节点回源与 shadow；创建 Task/worktree、真实运行测试、故障重试、人工接受；发布脱敏知识；导出并在新目录冻结恢复。无需开发实际游戏；真实 Pi smoke test 需凭据时由用户本地运行并记录，不可用 mock 宣称通过。

Future 顺序：F1 controlled context replacement（CS3）；F2 adaptive compression（CS4）；F3 remote Git/OCI sources、签名；F4 多 Agent 并发与严格隔离；F5 CC/Codex/DSH adapters；F6 多用户/多机 durable backend、远程 artifact store；F7 多版本共存与市场。独立 ADR 和安全测试，不提前造所有基础设施。

# 29. 验收标准（测试矩阵）

MUST 阻断首期发布。全部用临时 fixture，不修改真实项目。每项要 test ID、输入、断言、证据；未执行不得标 pass。

| ID | 范围与情形 | 通过标准 |
|---|---|---|
| P01 | schema 旧/新 major、未知关键字段 | 合法通过，非法拒绝，可诊断，不覆盖旧数据 |
| P02 | JCS/hash 文件排序、跨平台/中文 | 同字节同摘要；修改字节、路径或相关 mode 改 treeDigest |
| P03 | 路径逃逸、case/Unicode、symlink、文件目录碰撞 | 拒绝，不读写外部文件 |
| R01 | 发布同版本同/不同内容 | 幂等同摘要，异摘要冲突，不覆盖 |
| R02 | catalog/index 中断、删索引重建 | release/撤销可再现，损坏 blob 报错 |
| R03 | A/B 引用同 Asset、A Fork/修改 | B/CAS 不变，私有授权有效 |
| R04 | Grant revoke、镜像 ID 冲突、unknown license | 禁止越权/不当分发；不静默合并 |
| S01 | 多级约束、semver、预发布、pinned | 求解与独立 verifier 满足全部输入 |
| S02 | 输入相同、候选乱序、冷/热缓存 | Lock canonical digest 相同 |
| S03 | A/B 分别锁 v1/v2、A 更新 | A diff 可见，B lock/投影不变 |
| S04 | 无交集/分页失败/取消 | 分别 UNSAT、INCOMPLETE、CANCELLED |
| S05 | cycle、未实现 conflict/optional | 拒绝未支持能力，enabled optional 闭包完整 |
| S06 | stale plan、撤销后冻结恢复 | 拒绝旧计划，不自动换版本 |
| M01 | clean managed 更新、未跟踪文件撞名 | clean 更新；未跟踪不覆盖 |
| M02 | 三方冲突、二进制修改 | 正确冲突，文件不静默丢失 |
| M03 | staging/commit 各边界 kill | 重启旧/新一致态，否则 recovery required，不破坏外部编辑 |
| M04 | 运行中换 Lock、Git checkout、离线缺 blob | pin 保持，不一致和缺失明确失败 |
| W01 | 两 attempt 同写路径、旧 lease 失联 | 单写者；旧进程未结束不抢写；fence 有效 |
| W02 | dirty、untracked snapshot | 精确记录范围，无法恢复内容明示 |
| W03 | portable export/restore，限制许可、缺 blob/LFS、秘密 | 完整包摘要一致；限制/缺失明确；无未授权数据 |
| RT01 | 实际 Pi session/RPC capability、旧历史 | 原生不受影响；能力验证或功能禁用 |
| RT02 | delta 重连重复、取消、进程崩溃 | 去重、序列、incomplete/interrupted、确认停止 |
| RT03 | 审批参数被改、审批重复、撤销 | deny，single use，旧 actionDigest 不可执行 |
| RT04 | tool injection、私有 scope、秘密日志 | 不提升权限、不泄漏；Trusted Local 显示限制 |
| C01 | 中英文 span、源 revision 变更 | 回源准确，旧 span 可追踪或 invalid |
| C02 | Branch fork cutoff、未来兄弟消息 | 不注入不可见分支/消息 |
| C03 | 决定/方案冲突、supersedes | 不伪造确认、有源、旧状态可审计 |
| C04 | lock/exclude + 派生 summary + revoke | 无静默违反、无派生泄漏、越权 lock 拒绝 |
| C05 | overhead、预算过小、tool 调用分组 | hard constraint 冲突明示；不拆协议 |
| C06 | token unknown、Host append-only | estimate 标签；strict replace/exclude 不可用 |
| C07 | shadow + native compaction | 不改真实 prompt/storage、不额外 LLM 请求 |
| C08 | 两项目相似事实、删除/backup restore | 零非授权检索，tombstone 防复活 |
| C09 | CS replay baseline | 同预算同 corpus、指标及错误例，不夸大 byte/token |
| T01 | Task DAG 环、上游未 accepted | 拒绝环，blocked 正确 |
| T02 | 并发 claim、stale attempt、预算竞争 | 原子 claim/预算，旧回报不改当前 |
| T03 | Workflow retry/unknown effects/approval wait | 幂等或 reconcile，不自动重复外部操作 |
| T04 | 测试 fail/skip、criteria/merge tree 变化 | 无假 accepted，receipt 失效，重验证 |
| T05 | artifact promotion、handoff | 精确 refs、人审、私有信息不回流 |
| A01 | 幂等键不同 payload、旧 If-Match、SSE | 409、稳定 cursor、scope 过滤 |
| U01 | 三栏调整、折叠、窗口/键盘 | 可变尺寸，对话可读，无固定栏宽障碍 |
| U02 | 拼图依赖、审批、diff、失败 | UI 对应真实 service，无假按钮 |
| U03 | Context 操作、token estimate、不可用能力 | 原文可定位，实际与影子明确 |
| O01 | migration/backup restore/registry rebuild | integrity/FK/digest 检查通过，旧数据保留 |
| O02 | disk full/CAS 损坏/断网/异常事件 | 明确失败，数据一致，恢复可操作 |

关键 gate：确定性测试 mismatch=0；跨 scope 泄漏=0（限定测试覆盖，不宣称无漏洞）；required criteria skip 却 accepted=0；gateway 受控路径未审批危险操作=0；适用 crash injection 均恢复或明确阻断；双 Project 主流程可重现。性能 fixture 建议 500 resources / 2,000 releases / 10,000 context nodes，在 M0 记录硬件、p50/p95、内存峰值；指标目标根据 PoC 实测确定并版本化，不虚构毫秒数。UI 不被长 resolver/索引阻塞，后台 progress/cancel 可用。

测试层次：schema conformance（TS/Rust）→ unit/property → DB transactional/concurrency → fs fault injection → Host contract（mock + 真实 smoke）→ E2E → restore drill。CI 固定 seed 并保存失败 seed；外部凭据缺失写 NOT RUN。交付报告含实际命令、退出码、证据、未测环境和风险。

# 30. Pi Web 迁移、发布和回滚

1. M0 阅读当前 README、AGENTS.md、package.json、lockfile、实际 branch/commit、RPC/session adapter、UI/auth/data dir。前期 custom branch/SDK 仅定位，不假定当前版本一致。实际检查 branch/compaction、插件生命周期、Provider hooks、事件 id、取消与权限，形成 capability matrix。
2. 只读发现现有 workspace/session，建立 stable mapping {hostInstanceId, hostSessionId, studioProjectId, branchId}；无法可靠映射置 Unassigned，请用户确认，不按名称自动混项目。
3. 只导入用户选择的历史，校验原始 hash，按 host provenance 去重；保留原生格式。不默认把所有聊天同步到 Studio。
4. 新数据目录、数据库独立创建；获得授权才向现有 Git 仓库添加 manifest/lock/ignore。
5. Feature flags：studioCore、resourceAssembly、taskRunner、contextObserve、contextShadow、contextApply（disabled）、strictExecution（未实现 disabled）。逐阶段开，保留 native path。
6. 真实 adapter smoke test；CS3 前不改原生 compaction。无法接入降级 transcript import，不声称完整功能。
7. 副本测试升级、backup/restore、兼容与退出 native UI；rollback 不删除新数据。不可逆 migration 先备份、doctor、只读导出。
8. 默认 local-only、明确路径、权限提示，不访问所有家目录，不默认暴露远程服务。真实生产迁移单独授权、preview/备份。未经授权不 push、发布、合并 main。

# 31. 开源参考、限制与风险

链接供开发 Agent 验证实际版本/API/license。此前讨论考察过相关方案；本轮为架构整合，未对全部项目最新 release 重新审计。M0 使用当前 checkout 及官方文档写可复核 ADR。

| 方向 | 参考链接 | 借鉴 |
|---|---|---|
| Agent runtime | [Pi / pi-mono](https://github.com/badlogic/pi-mono)、[用户 Pi Web](https://github.com/dodio12138/pi-web)、[Agent Skills](https://agentskills.io/) | extension、session、技能格式 |
| ContextScope | [用户 contextscope-research](https://github.com/dodio12138/contextscope-research) | 研究与 Pi Web 插件路线 |
| Dependency | [PubGrub](https://github.com/pubgrub-rs/pubgrub)、[node-semver](https://github.com/npm/node-semver)、[pnpm](https://pnpm.io/) | 约束解释、范围规则、lock/CAS |
| Resource | [OCI](https://github.com/opencontainers/image-spec)、[ORAS](https://oras.land/)、[DVC](https://dvc.org/)、[Nix](https://nixos.org/)、[Backstage catalog](https://backstage.io/docs/features/software-catalog/) | 内容寻址、清单、来源、目录 |
| Protocol/storage | [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)、[JSON Schema](https://json-schema.org/)、[SQLite WAL](https://sqlite.org/wal.html)、[FTS5](https://sqlite.org/fts5.html) | hash、schema、可靠索引 |
| Workspace | [git-worktree](https://git-scm.com/docs/git-worktree)、[git-bundle](https://git-scm.com/docs/git-bundle)、[Copier](https://copier.readthedocs.io/) | 分工作区、迁移、导出 |
| State/graph UI | [XState](https://stately.ai/docs/xstate)、[Graphology](https://graphology.github.io/)、[React Flow](https://reactflow.dev/) | 状态、图与查看 |
| Memory | [Graphiti](https://github.com/getzep/graphiti)、[Mem0](https://github.com/mem0ai/mem0)、[Letta](https://github.com/letta-ai/letta) | 时序、来源、记忆 |
| Compression | [LLMLingua](https://github.com/microsoft/LLMLingua)、[GraphRAG](https://github.com/microsoft/graphrag)、[RAPTOR](https://github.com/parthsarthi03/raptor)、[LongMemEval](https://github.com/xiaowu0162/LongMemEval) | 压缩、检索实验；非图增益保证 |
| Optimization | [OR-Tools](https://developers.google.com/optimization) | 离线组合优化 |
| Task / workflow | [Beads](https://github.com/steveyegge/beads)、[DBOS](https://www.dbos.dev/)、[Temporal](https://temporal.io/) | 持久任务、恢复、幂等 |
| Backup/security | [restic](https://restic.net/)、[bubblewrap](https://github.com/containers/bubblewrap)、[OpenTelemetry](https://opentelemetry.io/) | 备份、隔离、可观测性 |

风险：RISK-01 Host hooks 不足，observe/shadow 降级；RISK-02 solver npm range/conflict 适配，PoC 与金标；RISK-03 大 Asset/offline GC，容量与保留 pin；RISK-04 外部编辑及旧进程，journal/fence/实际终止；RISK-05 抽取错误，源 span 与人审；RISK-06 跨库/文件提交，outbox/recovery 而非全局 ACID；RISK-07 范围膨胀，MVP 本地单人；RISK-08 隐私，mapping/ACL/delete；RISK-09 中文检索，FTS tokenizer 与 n-gram 实测；RISK-10 依赖和 license 变化，M0 锁定与核验。

需用户审阅的收敛决策：文件系统优先、先本地单用户、项目单版本依赖；Pi Web 先接入，DSH/CC/Codex 后续 adapter；ContextScope 首期只读及 shadow/replay；默认人工验收及明确 Trusted Local 边界，安全沙箱和远程协作非首期。尚未对真实仓库实现、构建、运行或性能验证。

# 32. 直接交给 Claude Code / Codex 的提示词

把本文放到目标仓库 docs/architecture/ 下，首次只要求完成 M0，后续依次推进。不要一次让 Agent 生成所有模块空壳。

```text
你是 Studio Architecture V1.0 的工程实现 Agent。完整阅读本技术文档、
AGENTS.md、README、现有代码与测试。以文档 MUST、MVP、验收矩阵为工程契约；
不假设示例 API 已存在，不直接重写整个 Pi Web。

当前目标：M0（审计、协议基线、验证性 PoC）。
1. 记录实际分支、commit、目录、package manager、Node/SDK 版本、session/RPC/
   tool/compaction 能力、当前测试和运行命令。核查官方文档及依赖许可。
2. 发现规范与仓库冲突，写 ADR/风险，不静默改字段；高风险或破坏性决定
   先解释并请求确认。
3. 建立或映射 protocol/schema，共享 canonical hash/ID/path validation，
   scope/Grant/Resource/Manifest/Lock fixtures 与自动测试。
   验证 SQLite FTS5/WAL/backup 及 PubGrub + npm range bridge 的可行性；
   保存选择证据。不提前引入远程、向量库、集群或完整图压缩。
4. 保留原生 Pi Web，运行已有与新增 tests，报告实际命令、退出码、证据。
   未执行写 NOT RUN，不能伪造成功。
5. 更新 docs/status.md（完成的 ST-xxx、待完成、commit、实际测试、
   下一阶段入口、已知限制）。提供可复现本地运行步骤，停在 M0 gate。
   若权限/凭据/真实 Host hook 缺失，明确降级，不用 mock 冒充成功。

不得访问无关项目和秘密，不把私有会话导入公共知识；
不执行不可信 Skill hook；不覆盖用户现有改动。
未经明确授权不 push、发布、合并 main 或进行不可逆迁移/破坏性操作。
不能因 Agent 自称完成就设置 Task accepted，不能修改验收标准骗过测试。
以可运行 vertical slice 为目标；M0 验收后按 §28 M1–M6 顺次推进。
```

后续每次恢复会话：

```text
阅读 Studio_Architecture_V1.0.md、AGENTS.md、docs/status.md 和相关 ADR。
核对当前分支、commit、工作树及上次验收证据，先确认实际状态。
找到 §28 第一个未通过 gate 的阶段，按 ST-xxx 实现最小完整闭环。
不要重新造已完成模块，不绕开协议、权限、迁移和验收。
执行相关测试，记录真实结果、status、风险及下一次入口。
上轮与当前仓库冲突先报告，不覆盖；到阶段 gate 即停并总结。
```

---

**V1.0 基线完成定义：** Studio 保存、版本化、隔离并复用资源；两个 Project 经精确锁独立装配；Agent 在受明示权限和上下文约束的 Workspace 中围绕可验收 Task 执行；ContextScope 真实观察并可预览编译；结果有证据、可恢复、可审核回流；底层数据和协议不绑定特定模型或 UI。首期不需要证明所有算法优越，不需要建设大型云平台。后续能力建立在稳定接口上。

