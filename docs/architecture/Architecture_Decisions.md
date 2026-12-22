# Studio Architecture — 设计依据、决策与开放问题

状态：V1.0 决策摘要，M0 验证前。主规范：[Studio Architecture V1.0](Studio_Architecture_V1.0.md)。这里保存**人和开发 Agent 可共同复核的技术决策**，不是模型内部思考记录，不重复所有聊天。决策的来源、理由、替代方案、后果、验证条件比对话原文更耐用。可将条目拆为独立 ADR，变更时标记 superseded 并链接新 ADR，禁止覆盖历史。

| ADR | 已选择的方向 | 替代方案 / 不采用原因 | 后果与验证 |
|---|---|---|---|
| 001 | Filesystem-first; catalog/CAS + SQLite | 单 DB/SaaS：削弱普通目录可移植性；全文件：不适合运行事务 | 明确 authority；SQLite backup、跨介质 journal 要实测 |
| 002 | Identity / Release / Revision / Instance 分开 | 路径、slug、版本作为 ID 会在移动/更新/同名时混淆 | schema golden、同版本异摘要冲突、稳定 ResourceKey |
| 003 | manifest 意图 + 精确 lock；发布不可变 | 自动追 latest、直接复制 Skill：项目不可复现 | frozen install、计划 stale、A/B 升级不互扰 |
| 004 | Resource/Context/Task/Workflow 各有图 | 统一一张万能“关系图”：语义与权限混乱 | 单独边类型、环规则、scope、生命周期 |
| 005 | node-semver + PubGrub PoC、纯解析接口 | 贪心逐包最新版不保证全局约束；直接 Nix/包管理平台过重 | M0 金标/独立 verifier；不支持 conflict 编码就拒绝 |
| 006 | 静态 CAS，独立受管投影 copy/reflink | 可写硬链接修改共享原物料；直接 symlink 可能越界 | digest 检查、路径与 journal、copy fallback |
| 007 | Git worktree 复用，非安全沙箱 | 每任务复制完整 repo 昂贵；把 cwd 当安全边界错误 | 租约、实际进程停止、明确 Trusted Local；strict sandbox Future |
| 008 | Task 属 Project，Attempt 绑定 Workspace | 将 Task 等同 session/workspace：重试和多 Agent 难管理 | 状态版本/独立证据；多次尝试不丢历史 |
| 009 | 原生 session 只读事实源，ContextScope 独立衍生索引 | 直接改 JSONL、替换 native compaction：兼容破坏 | Host probe、shadow/replay，无 replace hook 就禁用 |
| 010 | P/R/I 三维独立；hard lock/exclude 先处理 | 只依时间、sim score 或任意图扩散会错过关键约束 | 基线对照、来源/状态/预算验证；效果尚未证明 |
| 011 | 验收绑定 exact subject 与 criteria | Agent 声称通过、自动更改测试标准不可信 | 真正 verifier evidence、criteria 改变须重测 |
| 012 | 本地 SQLite/outbox/XState 适配，DurableBackend 预留 | 先启 Redis/K8s/Temporal 集群：MVP 过重 | DB 事务/重试/幂等；外部效果 unknown 时 reconcile |
| 013 | workflow/bundle 是 Resource；policy/profile/secrets 独立 | 普通 Skill 可自带权限/密钥危险 | resource request 与 actual grant 分开、SecretRef |
| 014 | 默认拒绝，可信 gateway 实际检查 | UI 隐藏按钮或 prompt “不能做” 不构成授权 | 按能力开放，不伪称同账户任意代码隔离 |
| 015 | 原生 Git 源码与引擎不由 Studio 接管 | 自研 VCS/引擎偏离目标、增加迁移风险 | 薄/完整 export、冻结恢复，移除 Studio 原项目仍可用 |
| 016 | 冻结 run 输入；跨项目记忆显式发布 | 所有 Agent 共享可变全局历史容易泄漏、污染 | scope grants/compiled snapshot、derived ACL、promotion 审阅 |
| 017 | Pi Web custom 分支独立模块/包、优先原生 Pi extension | 推上游 main 或改变 Pi 通用扩展语义违反项目定位 | 对照 FORK.md、AGENTS.md、CONTRIBUTING.md；新 core 不依赖宿主 UI |
| 018 | 优先评估 Pi Book Atlas 复用为知识适配器 | 复制一套图、来源、journal 和导出浪费；直接把 Atlas schema 当 Studio 规范耦合领域 | M0 对照真实源码和测试；adapter 规范跨域映射，保留 Atlas 权威，私有库不自动导入 |

## 证据分级与现有资料

- **文档基线**：主规范 §2.1/§4–§6/§27–§32，明确 proposed contracts，未实现。
- **仓库只读确认**：同步前 custom HEAD 540f0190f763dfa30487a9c3f15b7c3a49712619；AGENTS.md、FORK.md、README.md、package.json、CONTRIBUTING.md、docs/contextscope.zh-CN.md、packages/pi-book-atlas/README.md。观察到 Pi 1.5.0 pins、既有 session reader/branch/RPC/SSE/worktree、Atlas 扩展和画板。README 声称的完成状态不等于本次实际测试。
- **研究证据**：ContextScope 旧研究 synthetic byte-proxy，不是 token 或真实模型质量证明。其实际最新 commit、数据集、模型及许可在研究阶段核实。保留研究数据、脚本、实验 manifest、结论和反例，不把所有草稿当确定决策。
- **未验证**：宿主实际 provider request/compaction hook、tool interception、DB driver FTS5/backup 支持、PubGrub bridge、真实权限边界、压缩效果及性能。M0 仅做实测/PoC。
- **决策来源**：用户提出 Studio/Project 两层、可复用资产/知识/Skill、创建项目预加载拼图、上下文操作图、简洁可调三栏、复用开源、可交接给 CC/Codex。主规范有完整取舍与参考链接。

## 决策待办（M0 必须澄清）

| ID | 待决点 | 主要证据或 gate |
|---|---|---|
| Q-01 | schema source 与生成格式、strict YAML、ID prefix、canonical digest 白名单、SourceSpan | ST-003A–D 金标及 ADR |
| Q-02 | SQLite driver、版本、实际 FTS5 中文分词及 backup、DB migration 位置 | ST-004A PoC |
| Q-03 | solver 进程协议、npm SemVer 到有限候选、conflict/cycle 范围 | ST-005 金标及 verifier |
| Q-04 | Pi hook 支持程度、原生 branch/source id、取消/权限，能否观察实际请求 | ST-001B/ST-006 |
| Q-05 | Atlas 可复用模块与映射（知识、来源、检索、事务、图 UI、导出），数据 owner | ST-002/ST-006 |
| Q-06 | 现有 project/workspace/Session grouping 的稳定身份与迁移 | ST-001/ST-002，不默认导入全历史 |
| Q-07 | 目标宿主平台、本地模式、未来严格隔离/远程的能力差异 | M0 OS/runtime evidence，Future capability gate |
| Q-08 | 性能 baseline 与 ContextScope 研究对照 | ST-004/005/006 fixture；后续 CS0–2，先定义实验阈值 |

## 长期保存什么

保留：目标/非目标；规范版本 + commit；ADR（问题、事实来源、选项、取舍、后果、重新审查条件）；可复现测试/benchmark scripts、数据集版本、负例和原始脱敏结果；Task 状态、actual commands/exit codes、artifact hashes/source refs；明确未回答的问题、风险、下一动作。对于 user discussion 可保留经过用户授权的设计要求和必要原文 source span，Project 私有数据独立，不随公有 repo 推送。

不要保存：模型私有逐步推理、无关聊天、推测被误当事实、Secrets/访问 token、其他项目私有内容、真实用户机器的敏感路径。独立 ADR 可替代冗长的解释过程，且可独立修订/分支/检索。这也是 ContextScope 应支持的 **decision + evidence + unresolved question** 模型。

## ADR 更新模板

- ID / 状态（Proposed / Accepted / Superseded / Rejected）/ 日期 / 适用版本
- 问题及约束
- 来源（commit/path/symbol/测试命令/报告）
- 候选与必要取舍
- 最终决策及简明理由
- 后果（技术债、当前限制、权限/迁移）
- 验证方式、实际证据及待补验证
- Revisit trigger / 替代 ADR

