# 开源 AI Agent 生态与 Pi Web Studio 竞争力调研报告

调研日期：2026 年 12 月 23 日｜研究对象：Pi Web Studio Architecture V1.0 / ContextScope

本次调研不只是比较市面上不同 Agent 软件的功能，而是从产品定位、系统架构、上下文工程、资源管理、技术复用、市场竞争和科研价值等方面，分析你的项目是否有独立发展的价值，以及哪些模块值得继续投入开发。

以你的 `dodio12138/pi-web` 仓库 `custom` 分支的架构规划为研究基准，重点考察 Studio、Project、Workspace、Resource Registry、ContextScope 和 Agent Runtime 之间的关系。

## 01. 执行摘要

目前开源 Agent 生态正在从单纯的 Agent 开发，转向 Agent Harness Engineering（智能体运行框架工程）。

2026 年一篇针对 11 种 Agent Harness 的源码研究，将其拆分为执行循环、工具系统、上下文管理、安全控制、任务编排和扩展接口等子系统，并指出 Agent Harness 正在从工具向平台演进。

这意味着你选择的技术方向符合行业发展趋势，但同时也意味着竞争正在迅速加剧。

### 核心调研结论

- **Agent 基础设施不值得大量重复开发**：Pi、DeepSeek Harness、OpenCode 等已经形成相对成熟的生态。
- **Studio 的组织管理并不是市场空白**：Paperclip 等项目已经覆盖组织、任务、预算、资源共享、权限和跨 Agent 调度。
- **ContextScope 是最值得重点投入的模块**：特别是图结构上下文、信息精度控制、推理输入调试和上下文对照实验。
- **具备产品与科研双重发展路线**：产品侧是 Agent Workspace IDE，科研侧是可观测、可干预的上下文控制系统。

我的总体判断是：**Studio 应当成为 ContextScope 的应用载体，而 ContextScope 应当成为 Studio 的核心竞争力。**

如果反过来，优先建设一个功能庞大的通用 Agent 平台，项目很可能陷入与成熟开源软件的同质化竞争。

## 02. 开源 Agent 市场与技术生态

### 2.1 近期热门项目

以下为 2026 年 12 月公开资料中的 GitHub Stars 快照，主要反映社区关注程度，而非实际用户规模。

| 项目 | Stars（k） |
|---|---:|
| OpenClaw | 395.5 |
| ECC | 325.9 |
| DeepSeek Harness | 298.1 |
| Hermes Agent | 275 |
| OpenCode | 234.9 |
| CC Switch | 162.8 |
| Pi | 127.9 |
| Paperclip | 123.7 |
| DeerFlow | 86.7 |
| herdr | 56.1 |
| Serena | 32.4 |

数据来自 12 月 1—23 日的不同时间快照，并非同一时刻的实时排名。

### 2.2 Agent 生态的七个技术层级

现在不能简单地将所有 Agent 项目放在一起比较，因为它们解决的问题并不相同。

| 层级 | 代表项目 | 功能 |
|---|---|---|
| L7 · Agent 组织治理 | Paperclip | 组织、角色、权限、预算、目标 |
| L6 · Agent 工作空间 | Orca / Eigent / Studio | 项目、文件、任务、人机协作 |
| L5 · 上下文与知识管理 | Letta / Hindsight / ContextScope | 记忆、知识、上下文调度 |
| L4 · Agent 应用 | OpenClaw / Hermes / OpenHands | 自主执行、长期任务、个人助手 |
| L3 · Agent Harness | Pi / DSH / OpenCode | 执行循环、会话、工具调用 |
| L2 · 能力与工具协议 | MCP / Skills / ACP | 工具连接、能力扩展、客户端通信 |
| L1 · 基础模型 | GPT / Claude / DeepSeek / Qwen | 推理与生成能力 |

你的项目应当主要占据 L5 和 L6，部分延伸到 L7，而不是重新建设 L1—L4。

## 03. 核心竞争项目深度分析

### 3.1 DeepSeek Harness：底层架构竞争与合作对象

[GitHub 源码](https://github.com/deepseek-ai/deepseek-harness)

DeepSeek Harness 的设计理念是 Everything is a Plugin，将 Agent 的能力通过插件机制组织起来。

它的 ACP 模块支持外部程序创建和恢复会话、配置模型、连接 MCP、提交任务、取消执行以及接收语义化事件。但目前其 ACP 接口并不支持所有原生会话能力，例如分支、完整历史回放等。

| 对比维度 | DeepSeek Harness | 你的 Studio |
|---|---|---|
| 核心抽象 | Plugin | Resource / Project |
| Agent 执行 | 原生执行引擎 | Runtime Adapter |
| 扩展方式 | 插件系统 | 资源系统与适配器 |
| 会话管理 | Harness 管理 | Studio 与 Runtime 协作 |
| 上下文控制 | Harness 内部机制 | 独立 Context Engine |
| 主要用户 | Agent 开发者 | Agent 用户与研究人员 |

**值得复用的技术：**插件生命周期、事件系统、ACP 接口、模块化运行时。

**需要注意的问题：**ACP 可以帮助你统一 Agent 的执行接口，但不能假定它能够统一控制所有 Agent 的实际模型输入。

因此，Runtime Adapter 最好区分普通执行能力与深度上下文控制能力。

### 3.2 Paperclip：Studio 最直接的竞争对手

[GitHub 源码](https://github.com/paperclipai/paperclip)

Paperclip 是本次调研中需要特别重视的项目。它已经不只是一个多 Agent 调度器，而是逐渐形成完整的 Agent 工作管理平台。

```mermaid
graph TD
 A[Company / Goals] --> B[Organization] & C[Projects] & D[Governance]
 B & C & D --> E[Tasks / Heartbeat / Budget]
 E --> F[Pi / Codex / Hermes / OpenClaw]
```

Paperclip 已公开支持的能力包括：

- 跨 Runtime 的 Agent 接入、组织层级和任务分配。
- 项目、目标、任务依赖和执行锁。
- Token 与成本预算、审批和审计。
- Git worktree 与隔离工作空间。
- 共享 Skills、技能测试及版本恢复。
- 组织配置导入导出、结构化数据记录和工作成果管理。

这些功能与 Studio 的规划有明显重合。

| Paperclip | 你的规划 |
|---|---|
| Company | Studio |
| Project | Project |
| Execution Workspace | Workspace |
| Agent Adapter | Runtime Adapter |
| Skill Studio | Resource Registry |
| Heartbeat | 任务调度 |
| Run History | Run |
| 组织级预算 | 资源与 Token 预算 |

但它的主要目标是组织管理和任务交付，你的潜在优势则是模型输入层面的上下文干预。

例如，Paperclip 可以管理一个 Agent 执行了什么任务，而 ContextScope 应进一步回答：这个 Agent 执行任务时究竟获得了哪些知识，哪些信息被压缩或排除，这些选择是否影响了执行结果。

**竞争策略：**不要在 V1.0 阶段重复建设完整的组织管理系统。可以考虑未来让 ContextScope 成为 Paperclip 等平台能够接入的独立组件。

### 3.3 DeerFlow 2.x：此前被低估的综合型竞争对手

[GitHub 源码](https://github.com/bytedance/deer-flow)

字节跳动的 DeerFlow 2.0 已经从早期的 Deep Research 框架转向通用 SuperAgent Harness。其 2.1 版本进一步扩展了项目空间、会话分支、引用会话、可插拔记忆和可验证执行等功能。

它尤其值得你关注，因为它同时涉及工作空间、Agent 执行、上下文工程和多 Agent 协作。

DeerFlow 已经通过子 Agent 上下文隔离、摘要压缩和文件系统外部记忆来控制长任务的上下文开销，并提供多种沙箱后端。

| 维度 | DeerFlow | 你的 Studio |
|---|---|---|
| 长期任务执行 | 已有 | 依赖 Runtime |
| 多 Agent 协作 | 已有 | 后续规划 |
| 项目空间 | 已有 | 核心设计 |
| 会话分支 | 已有 | 复用 Pi 并扩展 |
| 上下文压缩 | 已有 | 计划支持策略实验 |
| 外部记忆 | 已有 | 图结构知识管理 |
| 手动节点精度控制 | 本次未确认 | 核心规划 |
| 跨 Harness 上下文调试 | 本次未确认 | 核心规划 |

DeerFlow 的存在进一步说明，项目管理、会话分支和外部记忆已经开始成为通用 Agent 平台的基础能力。

### 3.4 Hermes Agent：持续学习与经验积累

[GitHub 源码](https://github.com/NousResearch/hermes-agent)

Hermes 的重点是让 Agent 在持续执行任务的过程中积累经验。它提供跨会话记忆检索、自动创建和更新 Skills、子 Agent、定时任务以及多种执行环境。

```mermaid
graph LR
 A[执行任务] --> B[提取经验] --> C[更新 Skills] --> D[加载能力] --> A
```

Hermes 的经验积累主要发生在 Agent 自身。你的项目可以将这种经验进一步提升为 Studio 或 Project 所拥有的公共资源。

例如，一个 Agent 自动生成了 Godot 开发 Skill，Studio 可以对其进行审核、测试、版本化，并允许其他项目共享。

这比让每个 Agent 单独维护一套重复的经验更加适合长期工程项目。

### 3.5 OpenClaw：个人 Agent 操作环境

[GitHub 源码](https://github.com/openclaw/openclaw)

OpenClaw 的工作空间采用文件系统作为重要的信息载体。

| 文件 | 用途 |
|---|---|
| AGENTS.md | 工作规则 |
| SOUL.md | 行为与人格 |
| USER.md | 用户信息 |
| IDENTITY.md | Agent 身份 |
| TOOLS.md | 工具约定 |
| MEMORY.md | 长期记忆 |
| memory/ | 历史记忆 |
| skills/ | 工作能力 |

其工作空间、配置、会话和凭据采用不同的存储边界，并支持沙箱隔离。需要注意，普通工作目录本身并不构成安全沙箱。

你的项目可以借鉴这种可读、可迁移的文件结构，但不必将所有知识都绑定到 Agent 身份。

OpenClaw 的典型使用方式是拥有一个长期服务于用户的 Agent；你的典型使用方式应该是拥有一个长期存在的项目，而不同 Agent 可以进入其中工作。

### 3.6 Letta：ContextScope 最直接的技术竞争者

[GitHub 源码](https://github.com/letta-ai/letta)

Letta 的技术发展已经超越早期 MemGPT 的记忆分页概念。

目前公开文档中包含：

- 可编辑的 Memory Blocks。
- Git 支持的 Memory Filesystem。
- 可视化记忆图与版本差异。
- 跨会话共享记忆。
- 专门用于召回、反思和整理记忆的子 Agent。
- 自主调整系统提示词与持久化知识。

这些能力与 ContextScope 存在直接重合。

Letta 的 [Context Constitution](https://github.com/letta-ai/context-constitution) 是你尤其应该研究的文档。它系统讨论了 Agent 如何管理有限的 Token 空间，并将信息存储、学习和上下文管理视为持续演化过程。

因此，单纯的上下文可视化、记忆版本控制和分层存储，已经不足以成为 ContextScope 的独有创新。

真正可以进一步研究的是：**用户与 Agent 共同控制上下文的编译过程，以及这种控制对任务结果产生的可测量影响。**

### 3.7 Hindsight：图结构知识与召回算法竞争者

[GitHub 源码](https://github.com/hindsightai/hindsight)

Hindsight 将记忆操作划分为 Retain、Recall 和 Reflect 三类，并通过事实提取、实体关系、时间关系及图结构进行记忆组织。

它的召回机制结合了语义检索、BM25、图遍历和时间排序。

| 操作 | Hindsight | ContextScope 对应设计 |
|---|---|---|
| Retain | 提取并保存记忆 | 图节点生成 |
| Recall | 多策略召回 | 扩散激活与节点选择 |
| Reflect | 基于记忆综合推理 | 图节点反思与更新 |
| Knowledge Graph | 实体及关系网络 | Context Graph |
| Observations | 整合多个事实 | L1 / L2 压缩表示 |

这意味着你的扩散激活召回算法不能仅凭采用图结构就宣称具有创新性。

你需要通过实验说明，相比 Hindsight 这类已有系统，你的图节点精度选择和上下文预算分配是否能取得更好的效果。

## 04. 全市场竞争项目清单

除上述七个重点项目，还建议将以下软件纳入后续源码审计范围。

| 项目 | 分类 | 主要能力 | 定位 |
|---|---|---|---|
| [Pi](https://github.com/earendil-works/pi) | Harness | Agent SDK、事件接口 | 底层复用 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | Harness | 插件架构、ACP | 底层复用 |
| [OpenCode](https://github.com/anomalyco/opencode) | Harness | 编程 Agent、客户端 | 产品参考 |
| [Deep Agents](https://github.com/langchain-ai/deepagents) | Harness | 上下文卸载、子 Agent | 技术参考 |
| [Goose](https://github.com/block/goose) | Harness | 桌面 Agent、MCP | 产品参考 |
| [OpenClaw](https://github.com/openclaw/openclaw) | 自主 Agent | 个人助手、持久化工作空间 | 间接竞争 |
| [Hermes](https://github.com/NousResearch/hermes-agent) | 自主 Agent | 持续学习、Skill 生成 | 技术参考 |
| [DeerFlow](https://github.com/bytedance/deer-flow) | 自主 Agent | 长期任务、项目、沙箱 | 直接竞争 |
| [OpenHands](https://github.com/OpenHands/OpenHands) | 自主 Agent | 软件工程、上下文压缩 | 直接竞争 |
| [Paperclip](https://github.com/paperclipai/paperclip) | 工作台 | 组织治理、任务与预算 | 直接竞争 |
| [Eigent](https://github.com/eigent-ai/eigent) | 工作台 | 桌面多 Agent 协作 | 产品参考 |
| [herdr](https://github.com/herdrdev/herdr) | 工作台 | Agent 终端与运行环境 | 技术参考 |
| [Open WebUI](https://github.com/open-webui/open-webui) | 工作台 | 通用 AI 交互与知识库 | 间接竞争 |
| [AnythingLLM](https://github.com/Mintplex-Labs/anything-llm) | 工作台 | 本地知识空间 | 间接竞争 |
| [Letta](https://github.com/letta-ai/letta) | 上下文 | 持久化记忆、MemFS | 核心竞争 |
| [Hindsight](https://github.com/hindsightai/hindsight) | 上下文 | 知识图谱、记忆召回 | 核心竞争 |
| [Serena](https://github.com/oraios/serena) | 上下文 | 代码语义检索与编辑 | 技术参考 |
| [Graphiti](https://github.com/getzep/graphiti) | 上下文 | 时序知识图谱 | 技术参考 |
| [Mem0](https://github.com/mem0ai/mem0) | 上下文 | Agent 记忆基础设施 | 技术参考 |
| [ECC](https://github.com/affaan-m/ECC) | 扩展生态 | Harness 优化、Skills | 资源参考 |
| [CC Switch](https://github.com/farion1231/cc-switch) | 扩展生态 | 跨 Agent 配置管理 | 资源参考 |
| [LangGraph](https://github.com/langchain-ai/langgraph) | 编排框架 | 状态图与工作流 | 底层参考 |
| [AutoGen](https://github.com/microsoft/autogen) | 编排框架 | 多 Agent 通信 | 底层参考 |
| [CrewAI](https://github.com/crewAIInc/crewAI) | 编排框架 | 角色化任务协作 | 底层参考 |

其中部分项目仅完成了定位层面的初步筛选，不能将这份清单视为 24 个项目均已完成源码级验证。

## 05. 核心功能竞争矩阵

为了避免将尚未实现的规划与成熟软件的实际功能直接等同，采用以下标记：✓ 公开资料确认；~ 部分覆盖；? 尚未确认；P 你的规划。

| 功能 | Pi | OpenClaw | Hermes | Paperclip | DeerFlow | Letta | Hindsight | Studio |
|---|---|---|---|---|---|---|---|---|
| Agent 执行 | ✓ | ✓ | ✓ | ~ | ✓ | ✓ | ? | P |
| 项目管理 | ~ | ~ | ~ | ✓ | ✓ | ~ | ? | P |
| 跨 Runtime | ? | ~ | ? | ✓ | ? | ? | ~ | P |
| 持久化记忆 | ~ | ✓ | ✓ | ~ | ✓ | ✓ | ✓ | P |
| 共享知识 | ? | ~ | ~ | ✓ | ~ | ✓ | ✓ | P |
| 会话分支 | ✓ | ? | ? | ? | ✓ | ~ | ? | P |
| 上下文压缩 | ✓ | ✓ | ✓ | ? | ✓ | ✓ | ~ | P |
| 记忆图谱 | ? | ? | ? | ? | ? | ✓ | ✓ | P |
| 图节点精度控制 | ? | ? | ? | ? | ? | ? | ? | P |
| 自动 Skill 学习 | ? | ~ | ✓ | ~ | ~ | ~ | ? | P |
| Skill 版本管理 | ~ | ~ | ~ | ✓ | ? | ✓ | ? | P |
| 资源依赖解析 | ? | ? | ? | ? | ? | ? | ? | P |
| 成本与 Token 统计 | ✓ | ~ | ~ | ✓ | ~ | ~ | ? | P |
| 上下文策略实验 | ? | ? | ? | ~ | ? | ~ | ~ | P |
| 组织与权限治理 | ? | ~ | ~ | ✓ | ✓ | ? | ~ | P |
| 本地文件系统 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ~ | P |

初步定性矩阵。尚未确认不等于项目不具备该功能；Studio 列为目标架构，而非已交付能力。

从矩阵可以看出，绝大部分通用功能已经有成熟的参考实现。真正值得投入的是目前没有充分证据表明已被主流平台完整覆盖的组合能力：

**项目级上下文图 + 多精度表示 + 显式预算调度 + 人机共同干预 + 可复现的上下文实验。**

## 06. ContextScope 的技术创新性研究

这一部分比产品功能比较更重要，因为它决定了你是否能够从普通开源软件开发进一步走向具有科研价值的系统设计。

### 6.1 已有上下文管理技术

| 技术路线 | 代表项目或研究 | 主要机制 |
|---|---|---|
| 滑动窗口 | 通用 Harness | 保留最近消息 |
| 递归摘要 | Pi、Letta | 压缩早期会话 |
| 事件视图压缩 | OpenHands | 原始事件与推理视图分离 |
| 外部记忆 | MemGPT、Letta | 按需加载知识 |
| 向量检索 | Mem0 等 | 语义相关性召回 |
| 图结构召回 | Hindsight、Graphiti | 实体关系与图遍历 |
| Token 级压缩 | LLMLingua | 细粒度提示词压缩 |
| 信息冗余剪枝 | Selective Context | 移除低信息量内容 |
| 子 Agent 隔离 | DeerFlow | 按任务分配局部上下文 |
| 推理可观测性 | Phoenix 等 | 请求、工具与 Token 追踪 |
| 图节点多精度调度 | ContextScope 规划 | 节点选择、精度控制与预算优化 |

OpenHands 已经通过事件日志和 View 实现了完整历史与模型输入的分离，并提供可组合的压缩策略。

微软的 LLMLingua 和 Selective Context 等研究也早已探索预算控制、Token 压缩和冗余信息剪枝。

因此，你不应该把“压缩上下文”本身作为主要科研创新点。

### 6.2 建议将 ContextScope 定义为 Context Compiler

我建议在你现有的 Context Engine 架构上，进一步引入 **Context Compiler（上下文编译器）** 的概念。

```mermaid
graph TD
 A[项目文件] & B[历史会话] & C[工具结果] --> D[Context IR]
 D --> E[Graph Construction]
 E --> F[Context Optimizer]
 F --> G[Context Compiler]
 G --> H[Runtime Adapter]
 H --> I[LLM Request]
 I -->|执行结果与评价反馈| F
```

传统编译器将高级语言转换为机器可以执行的代码。

Context Compiler 则将项目中的知识、目标、约束、历史事件和工具定义，转换为特定模型可以处理的上下文序列。

| 传统编译器 | Context Compiler |
|---|---|
| 源代码 | 项目知识与历史事件 |
| AST / IR | Context Graph / Context IR |
| 优化 Pass | 召回、压缩、去重 |
| 寄存器分配 | Token 预算分配 |
| Target Architecture | 模型与 Runtime |
| 编译产物 | Context Snapshot |
| Debugger | ContextScope UI |
| Profiler | Context Evaluation |

这种类比能够帮助你将现有零散的功能统一到一个清晰的系统模型中。

### 6.3 多精度上下文的实际价值

假设一个项目已经积累了 86,000 Tokens 的知识，而当前任务只有 24,000 Tokens 的知识预算。

普通的上下文管理可能会选择截断、整体摘要或者 RAG Top-K 检索。

你的 ContextScope 则可以对不同知识节点采用不同的信息精度。

| 节点 | L0 完整原文 | L1 摘要 | L2 结构化事实 | L3 索引 | 不加载 | 默认等级 |
|---|---:|---:|---:|---:|---:|---|
| 项目需求 | 12000 | 2400 | 600 | 100 | 0 | L0 |
| 核心架构 | 18000 | 3600 | 900 | 120 | 0 | L1 |
| 历史技术决策 | 8000 | 1600 | 400 | 80 | 0 | L1 |
| 旧版代码 | 24000 | 4800 | 1200 | 150 | 0 | L3 |
| 测试与错误记录 | 14000 | 2800 | 700 | 100 | 0 | L1 |
| 参考文献 | 10000 | 2000 | 500 | 80 | 0 | L2 |

数据为演示假设，并非实测结果。预算范围 8000—64000，步长 1000。

这里真正需要解决的问题不是如何尽可能减少 Token，而是：

**如何在有限 Token 预算下，最大化对当前任务有价值的信息。**

而且还要保留系统提示词、工具定义、当前用户消息以及模型输出所需的空间，不能把整个 Context Window 都分配给项目知识。

## 07. 从控制论角度建立数学模型

结合你的研究背景，我认为可以将 ContextScope 定义为一个带有资源约束的信息控制系统。

### 7.1 上下文优化问题

设项目知识图为：

$$G=(V,E)$$

每个节点 $v_i$ 拥有多种信息表示：

$$v_i=\{r_i^0,r_i^1,r_i^2,r_i^3\}$$

每种表示对应不同的 Token 开销和信息保真度。

定义：

- $x_{i,l}$：是否选择节点 $i$ 的第 $l$ 级表示。
- $c_{i,l}$：该表示的 Token 开销。
- $u_{i,l}(q)$：该表示对于当前任务 $q$ 的预期效用。
- $w_{ij}$：节点之间的依赖或语义关联。
- $B$：可用上下文预算。

可以将基础优化目标定义为：

$$\max_x\left[\sum_{i,l}u_{i,l}(q)x_{i,l}+\beta R_G(x)-\lambda D(x)\right]$$

其中 $R_G(x)$ 表示图关系带来的联合信息价值，$D(x)$ 表示冗余或信息失真惩罚。

满足：

$$\sum_{i,l}c_{i,l}x_{i,l}\leq B$$

$$\sum_l x_{i,l}\leq1$$

这个问题可以视为带有图依赖关系的多选择背包优化问题。

前期可以采用启发式算法、贪心算法和图遍历，后期再研究整数规划、学习型调度器或者强化学习。

### 7.2 扩散激活机制

你之前规划的扩散激活可以作为节点相关性估计的一种方法。

设初始任务激活向量为 $s$，归一化图传播矩阵为 $P$，则：

$$a_{t+1}=(1-\alpha)s+\alpha Pa_t$$

其中 $\alpha$ 控制激活值在图上的传播强度。

```mermaid
graph TD
 A[当前任务] --- B[项目需求] & C[架构设计]
 B --- D[历史讨论] & E[代码实现]
 C --- E & F[测试记录]
 D --- G[参考文献]
 E --- F & G
 F --- G
```

模拟参数：默认 α=0.6，范围 0—0.95，步长 0.05，迭代 50 次。

扩散激活本身属于已有的算法思想。你的潜在研究贡献是将它与信息精度、任务效用、Token 预算和执行反馈相结合。

### 7.3 闭环上下文控制

```mermaid
graph TD
 A[Task Reference：用户目标与任务约束] --> B[Context Controller：选择、压缩、分配信息]
 B --> C[Agent / LLM：推理与行动决策]
 C --> D[Environment：代码、工具、外部世界]
 D --> E[Evaluator：任务成功率、错误、成本]
 E -->|Feedback| B
 D -. 状态观测 .-> B
```

从这个角度看，你不是在直接控制 LLM 的内部参数，而是在控制 LLM 的信息输入条件，并通过执行结果调整下一次输入。

可以将研究方向称为：

**Feedback-driven Context Engineering（反馈驱动的上下文工程）**

这是一种建议的研究表述，不代表该术语或方向此前没有其他研究。

## 08. 建议的系统架构调整

### 8.1 Studio Architecture V1.1

在不推翻你已有 V1.0 规划的情况下，我建议将系统进一步划分为四个相对独立的平面。

| 平面 | 模块 |
|---|---|
| Interaction Plane · 交互平面 | Chat、Context Graph、Project UI |
| Control Plane · 控制平面 | Context Compiler、Context Optimizer、Context Policy、Context Evaluator |
| Data Plane · 数据平面 | Studio / Project、Resource Registry、Context Graph Store、Event / Snapshot Store |
| Execution Plane · 执行平面 | Pi Adapter、DSH Adapter、ACP Adapter |

### 8.2 Runtime Adapter 不应该采用最低公共能力设计

不同 Agent Harness 对上下文的开放程度存在差异。如果强制所有 Runtime 提供完全相同的能力，会导致接口设计不切实际。

建议增加 Capability Negotiation（能力协商）。

```typescript
interface RuntimeCapabilities {
  session: boolean;
  branching: boolean;
  eventStream: boolean;
  contextInspection: boolean;
  contextInjection: boolean;
  contextReplacement: boolean;
  compactionOverride: boolean;
  requestInterception: boolean;
  tokenAccounting: boolean;
}
```

进一步划分三个适配等级：

| 等级 | 能力 | 适用场景 |
|---|---|---|
| Tier 1 | 执行、会话、事件 | 通用 ACP / CLI Agent |
| Tier 2 | 上下文检查与注入 | 支持扩展的 Harness |
| Tier 3 | 完整上下文替换与压缩接管 | 深度集成 Runtime |

Pi 应优先成为 Tier 3 的目标实现。DSH 则先通过其公开接口验证实际可控范围，再决定适配等级。

### 8.3 上下文数据模型

建议将原始事件、知识节点和实际推理输入分开存储。

```typescript
interface ContextNode {
  id: string;
  type: ContextNodeType;
  sourceRefs: SourceRef[];
  representations: Representation[];
  dependencies: string[];
  version: number;
  confidence: number;
  createdAt: string;
  updatedAt: string;
}

interface Representation {
  level: 0 | 1 | 2 | 3;
  contentRef: string;
  tokenCount: number;
  sourceVersion: number;
  compressionMethod?: string;
}

interface ContextSnapshot {
  id: string;
  projectId: string;
  sessionId: string;
  runtimeId: string;
  modelId: string;
  policyVersion: string;
  selectedNodes: NodeSelection[];
  inputTokenCount: number;
  requestHash: string;
  createdAt: string;
}
```

需要特别强调：Context Snapshot 应尽可能记录实际发送给模型服务的请求，而不只是 UI 中显示的上下文图。

否则，Runtime 后续注入的系统提示词、Skills、工具定义和自动摘要可能使用户看到的内容与实际请求不一致。对于模型服务内部不可见的处理过程，也应明确标记为不可观测，而不是宣称能够完整获取模型内部上下文。

## 09. 开源组件复用建议

你的项目目前最重要的开发原则仍然应该是：只开发形成差异化的模块。

| 模块 | 候选项目 | 建议 |
|---|---|---|
| Agent Loop | Pi | 直接复用 |
| LLM Provider | Pi AI SDK | 直接复用 |
| Agent 通信 | ACP | 标准化接入 |
| 工具协议 | MCP | 标准化接入 |
| Skills | Agent Skills 标准 | 兼容 |
| 会话分支 | Pi Session Manager | 扩展 |
| Git worktree | 现有 Pi Web 实现 | 保留 |
| 上下文事件日志 | OpenHands | 参考架构 |
| 压缩策略 | OpenHands、LLMLingua | 适配及对照实验 |
| 记忆文件系统 | Letta MemFS | 参考设计 |
| 图结构召回 | Hindsight、Graphiti | 对照实验 |
| 图谱界面 | React Flow / Cytoscape.js | 优先复用 |
| 全文检索 | SQLite FTS5 | 优先复用 |
| 内容寻址 | SHA-256 / CAS | 简化实现 |
| 依赖解析 | PubGrub | 后期集成 |
| Agent 可观测性 | OpenTelemetry / Phoenix | 兼容 |
| Context Compiler | ContextScope | 核心自研 |
| Context Optimizer | ContextScope | 核心自研 |
| Context Graph 数据模型 | ContextScope | 核心自研 |
| Context Evaluation | ContextScope | 核心自研 |

值得补充的是，[Arize Phoenix](https://github.com/Arize-ai/phoenix) 等可观测性工具已经能够检查模型调用、系统提示词、检索结果、Token 开销和执行轨迹。

所以你的 ContextScope 不能只做到查看 Prompt 和 Token。它需要进一步提供对上下文的主动修改、分支、编译和对照执行。

实际引入第三方源码前，应逐项检查许可证、版本兼容性及维护状态。这里给出的是候选组件，不代表已经完成集成可行性验证。

## 10. 市场定位与目标用户

### 10.1 不同用户群体的需求

| 用户类型 | 主要需求 | 与 Studio 的匹配度 |
|---|---|---|
| 普通个人用户 | 日常助手、自动化 | 较低 |
| 软件工程师 | 长期开发、代码知识 | 很高 |
| AI Agent 开发者 | Harness 调试、工具控制 | 很高 |
| AI 研究人员 | 上下文实验、算法验证 | 很高 |
| 独立开发者 | 多项目、资源复用 | 很高 |
| 内容创作者 | 素材与项目知识 | 中等 |
| 企业管理者 | 组织治理、权限、成本 | 中等 |
| 机器人研究人员 | 任务状态、信息控制 | 很高 |

我建议首批用户定位为 **AI Agent 开发者、软件工程师和研究人员**，而不是试图同时服务所有人。

### 10.2 市场竞争定位图

原图横轴为上下文可控性与实验能力，纵轴为系统级工作环境（上）至单一 Agent / 组件（下）。主观产品定位示意图，Studio 和 ContextScope 为预期发展位置，并非当前能力排名。

| 项目 | 原图 X | 原图 Y |
|---|---:|---:|
| Paperclip | 90 | 55 |
| DeerFlow | 168 | 91 |
| Orca | 80 | 115 |
| OpenClaw | 125 | 155 |
| Hermes | 180 | 190 |
| Pi | 65 | 248 |
| DSH | 128 | 260 |
| Letta | 272 | 168 |
| Hindsight | 280 | 235 |
| OpenHands | 205 | 125 |
| Studio | 305 | 65 |
| ContextScope | 305 | 115 |

### 10.3 SWOT 分析

| S · 优势 | W · 劣势 |
|---|---|
| 上下文工程方向明确 | 系统架构复杂 |
| 可复用 Pi 生态 | 开发资源有限 |
| 项目级资源组织 | 实际性能尚未验证 |
| 具备科研拓展空间 | 依赖底层 Harness 接口 |

| O · 机会 | T · 威胁 |
|---|---|
| Agent 长期任务增长 | 成熟项目快速迭代 |
| 上下文调试需求 | Letta 等技术重合 |
| 跨 Runtime 标准化 | 模型上下文持续扩大 |
| 信息控制算法研究 | 产品使用门槛过高 |

模型上下文窗口持续扩大并不会完全消除 ContextScope 的价值，但会降低单纯依靠 Token 节省形成的竞争优势。

因此，更长期的卖点应该是信息质量、知识来源、任务相关性、可控性和可复现性。

## 11. 科研验证方案

如果你未来希望将这个项目用于博士研究或论文发表，我建议从开发初期就设计实验接口。

### 11.1 研究假设

| 编号 | 研究假设 |
|---|---|
| H1 | 相同 Token 预算下，图结构召回优于普通语义 Top-K |
| H2 | 多精度节点选择优于统一精度压缩 |
| H3 | 保留知识依赖关系可以减少长期任务中的约束遗忘 |
| H4 | 执行反馈可以改善后续上下文调度 |
| H5 | 人类干预上下文能够降低复杂任务中的严重错误 |
| H6 | 上下文快照能够提高 Agent 实验的可复现性 |

这些都是待验证假设，而不是已有结论。

### 11.2 实验分组

| 分组 | 方法 | 说明 |
|---|---|---|
| Baseline A | 完整上下文 | 不进行压缩，作为信息完整性参考 |
| Baseline B | 滑动窗口 | 仅保留最近消息 |
| Baseline C | 递归摘要 | 模拟常见 Harness 的自动压缩 |
| Baseline D | RAG Top-K | 基于语义相关性的知识召回 |
| Baseline E | 图结构召回 | 图遍历但不采用多精度控制 |
| Baseline F | Token 级压缩 | 参考 LLMLingua 类算法 |
| Proposed | ContextScope | 图结构、多精度、预算优化、反馈控制 |

所有实验尽可能使用相同模型、工具、初始项目状态和任务集合，并重复运行以降低模型随机性带来的影响。

### 11.3 评价指标

| 指标 | 评价目的 |
|---|---|
| Task Success Rate | 任务是否完成 |
| Constraint Retention | 是否遗忘用户约束 |
| Input Tokens | 上下文开销 |
| Total Tokens | 整体执行开销 |
| Cost per Successful Task | 单次成功任务成本 |
| Recall Precision | 召回信息准确性 |
| Recall Coverage | 必要知识覆盖程度 |
| Context Faithfulness | 压缩后的信息保真度 |
| Recovery Rate | 错误后的恢复能力 |
| Human Intervention Cost | 人工干预时间 |
| Compilation Latency | 上下文组装耗时 |

### 11.4 建议的实验任务

可以采用 SWE-bench 类软件工程任务、LongMemEval 类长期记忆任务，再补充真实的长期项目开发任务。

你的三国战略游戏项目就适合作为内部测试场景：它包含大量长期积累的机制、约束、架构决策和相互依赖的设计内容。

例如，让 Agent 修改行政系统时，检查它是否仍然遵循之前制定的不完整信息机制、命令延迟机制和人物权限模型，而不是仅依据当前会话重新设计。

### 11.5 理想的实验结果呈现方式

任务成功率与上下文预算关系。以下为预期研究图形的模拟数据，不是实际测试结果。

| 方法 | 4k | 8k | 16k | 32k | 64k |
|---|---:|---:|---:|---:|---:|
| 滑动窗口 | 25% | 40% | 54% | 66% | 76% |
| 递归摘要 | 34% | 49% | 66% | 75% | 82% |
| RAG | 41% | 57% | 71% | 81% | 86% |
| ContextScope 假设曲线 | 51% | 68% | 80% | 87% | 90% |

如果最终能够证明，在较低的 Token 预算下，你的方法仍然能够维持较高的任务成功率，并降低约束遗忘，那么 ContextScope 就不仅是一个软件功能，而是一个具有可验证贡献的研究系统。

## 12. 建议开发路线图

考虑到你目前已经确定 Studio Architecture V1.0 和 M0 任务，我不建议现在直接推翻架构，而是重新调整实现优先级。

### 建议的 24 周研发路线

假设以个人开发为主，时间为初步估算。

| 阶段 | 起始周 | 结束周 |
|---|---:|---:|
| M0 架构审计 | 0 | 2 |
| M1 上下文观测 | 2 | 5 |
| M2 图谱交互 | 4 | 8 |
| M3 编译与压缩 | 7 | 12 |
| M4 图调度算法 | 11 | 16 |
| M5 实验系统 | 14 | 20 |
| M6 Studio 资源 | 17 | 22 |
| M7 DSH 适配 | 21 | 24 |

### 各阶段验收目标

| 阶段 | 主要交付物 | 验收标准 |
|---|---|---|
| M0 | 架构审计 | 确认 Pi 扩展接口和可复用模块 |
| M1 | Context Inspector | 捕获并展示实际模型请求 |
| M2 | Context Graph UI | 支持节点、分支、追问、选择 |
| M3 | Context Compiler | 支持节点组装、压缩、快照 |
| M4 | Context Optimizer | 支持图召回和多精度预算分配 |
| M5 | Context Lab | 支持对照实验与指标导出 |
| M6 | Studio Resource | 项目资源共享与版本管理 |
| M7 | Runtime Adapter | 验证第二种 Harness 的接入 |

### 功能开发优先级

| 功能 | 优先级 / 10 |
|---|---:|
| 实际模型请求观测 | 10 |
| 上下文节点选择与恢复 | 10 |
| Context Graph 可视化 | 9 |
| 多精度上下文编译 | 9 |
| 快照与对照实验 | 9 |
| 图结构召回算法 | 8 |
| 项目资源版本管理 | 7 |
| 第二 Runtime 接入 | 6 |
| 自动 Skill 学习 | 5 |
| 完整 PubGrub 依赖系统 | 4 |
| 多 Agent 组织治理 | 3 |
| 云端多人协作 | 2 |

根据当前竞争格局给出的主观研发优先级。

## 13. 风险分析

| 风险 | 影响 | 建议措施 |
|---|---|---|
| 平台过度设计 | 很高 | 先完成 ContextScope 闭环 |
| Runtime 接口限制 | 很高 | 能力协商、分级适配 |
| 上下文图谱质量低 | 高 | 保留来源、置信度和人工修正 |
| 摘要导致事实丢失 | 高 | 原始数据不可变、允许恢复 |
| 图谱生成成本过高 | 高 | 增量构建、按需生成 |
| 用户操作过于复杂 | 高 | 默认自动模式、高级手动模式 |
| 竞品快速复制功能 | 高 | 建立算法和评估体系 |
| 上下文污染与注入 | 高 | 信任分级、来源标记、权限隔离 |
| 实验不可复现 | 高 | 固定版本、记录请求与环境状态 |
| 依赖开源项目变更 | 中高 | 独立适配层、版本锁定 |

其中一个容易被忽略的风险是：上下文优化系统本身可能消耗大量 Token。

例如为了压缩 10,000 Tokens 的历史记录，又调用模型进行节点提取、关系分析、摘要生成和效用估计，最终额外消耗了更多 Token。

因此，评价时必须统计**上下文管理系统自身的计算开销**，而不能只统计最终发送给主模型的输入长度。

## 14. 最终产品结构建议

我建议将你的软件长期划分为三个产品模块，但前期仍在 Pi Web 中统一开发。

### Studio

Agent Workspace IDE

面向长期项目的人机协作环境，负责项目、资源、工作空间、任务和 Agent 管理。

### ContextScope

Context Engineering & Debugging

负责上下文可视化、信息选择、图结构管理、压缩、编译和模型输入干预。

### ContextLab

Context Engineering Research Platform

负责策略对照、算法实验、Token 分析、任务评价和实验复现。

其中 ContextLab 是本次调研新增的建议模块名称，并不是你原有架构中已经确定的独立产品。

这样的模块划分允许未来形成不同的发展路线：

| 模块 | 产品价值 | 科研价值 |
|---|---|---|
| Studio | 高 | 中 |
| ContextScope | 很高 | 很高 |
| ContextLab | 专业用户较高 | 很高 |

## 15. 综合竞争力评估

项目潜力评估：基于规划的主观评估，不代表已实现能力。

| 维度 | 评分 / 10 |
|---|---:|
| 技术方向与行业趋势 | 9 |
| 系统架构差异化 | 8 |
| 上下文工程研究潜力 | 9 |
| 开源组件复用空间 | 9 |
| 产品独立存在价值 | 8 |
| 当前技术壁垒 | 4 |
| 个人开发可行性 | 6 |
| 商业化明确程度 | 5 |
| 长期发展潜力 | 8 |

## 16. 重点参考资料

- [Harness Engineering: Anatomy, Architecture, and Evolution of Coding Agents](https://arxiv.org/abs/2609.00006)：Agent Harness 系统架构及多个主流项目的源码研究。
- [Letta Context Constitution](https://github.com/letta-ai/context-constitution)：上下文架构、Token-space Learning、记忆控制原则。
- [Paperclip](https://github.com/paperclipai/paperclip)：组织治理、项目管理、资源共享、跨 Agent 执行。
- [DeerFlow Architecture](https://github.com/bytedance/deer-flow)：综合型 Agent Harness、工作空间、沙箱与记忆。
- [OpenHands Condenser](https://github.com/OpenHands/software-agent-sdk/tree/main/openhands-sdk/openhands/sdk/context/condenser)：事件日志、上下文视图与压缩策略。
- [Hindsight Memory Architecture](https://github.com/hindsightai/hindsight)：图结构记忆、事实提取、召回机制。
- [LLMLingua](https://arxiv.org/abs/2310.05736)：提示词压缩、预算控制与推理效率。
- [Selective Context](https://arxiv.org/abs/2310.06201)：上下文冗余识别及信息剪枝。

## 17. 最终结论

经过这次调研，我对你项目的定位会比之前更加收敛。

你没有必要开发另一个 OpenClaw，也没有必要开发另一个 Paperclip，更没有必要重新实现一个 Pi 或 DeepSeek Harness。

你真正值得做的是建立一个介于 **人类、项目知识和 Agent 推理之间的信息控制层**。

现有 Agent 生态主要在解决四个问题：

- Pi、DSH：Agent 如何运行。
- Hermes、OpenClaw：Agent 如何持续工作。
- Paperclip、DeerFlow：Agent 如何组织和完成任务。
- Letta、Hindsight：Agent 如何记忆和学习。

而你的项目可以重点解决第五个问题：

**Agent 在进行某一次具体推理时，应该获得哪些信息，以什么精度获得这些信息，以及如何验证这些信息选择是否正确。**

这与控制论、信息论、知识图谱、资源调度和大语言模型研究都存在结合空间。

我建议将项目的长期技术愿景定义为：

> **A human-controllable, graph-based context engineering environment for long-horizon AI agents.**
>
> 面向长期任务智能体的、人类可控的图结构上下文工程环境。

短期以 Pi Web 插件和 ContextScope 工作台形成可用产品，中期形成独立 Context Engine，长期再发展为支持多种 Agent Runtime 的上下文控制基础设施。

**调研局限：**本报告主要依据近期公开项目资料、技术文档、部分公开源码及你此前的 V1.0 架构规划。尚未对你的 `custom` 分支进行逐文件审计，也未对全部竞品进行安装、运行和统一基准测试。报告中的评分、路线图、模拟图表及 V1.1 架构属于分析建议，不应视为实测数据或已经确定的开发需求。

---

整理说明：本文为上一轮报告的 Markdown 转录版，保留主要正文、全部章节、表格及公式；部分界面图形改为 Mermaid 或表格，部分图形和界面标签未逐字转录，聊天内引用标记未能原样导出，部分参考链接使用项目仓库主页。原报告中的市场数据与参考资料未在本次转录中重新核验。