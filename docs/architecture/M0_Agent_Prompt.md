# M0 Agent 启动提示词（Claude Code / Codex）

目标仓库：dodio12138/pi-web，custom 定制分支。先从 custom 建隔离开发分支（不改 main），保持用户未提交的文件。将以下提示词作为启动任务；它是可执行工程任务说明，不是授权修改任意文件或发布到外部。

---

你是 Studio Architecture V1.0 的实现 Agent。本轮只完成 M0。使用仓库现有 npm / TypeScript / Next / Pi 技术栈，不重写宿主。先读取：

1. 根目录 AGENTS.md、FORK.md、CONTRIBUTING.md、package.json 和锁文件；读取 AGENTS.md 指向的相关 docs/agents 主题规范。
2. docs/architecture/Studio_Architecture_V1.0.md（完整 32 章）、M0_Development_Plan.md、Architecture_Decisions.md、Studio_Implementation_Status.md。
3. docs/contextscope.zh-CN.md、packages/pi-book-atlas/README.md 及其实际相关实现。

**先报告现状和计划**：当前分支与 HEAD、git status、基线命令、当前 Host capability、可复用组件、任务 DAG、拟改文件和风险。以实际代码为准，不把文档声明当运行证据。不得读取无关私人会话或 secrets。用户有未提交的同文件改动、需不可逆操作或协议矛盾无法安全解决时先暂停询问。

**实施顺序**：

- ST-001A/B：审查 session reader、RPC、SSE、session branch/compaction、worktrees、project trust、Atlas。能力记录 observed / contract-confirmed / runtime-tested / unsupported / unknown；检查实际包 version。不要 patch SDK 私有方法、node_modules、原始 JSONL、扩展协议。
- ST-002：在 docs/architecture/m0/adr 中说明 package 及 adapter 边界、复用矩阵、权威存储、批准的 MVP feature flags。上游 main 保持原样，原生 Pi 行为不变。
- ST-003A–D：建立真正可运行的协议模块与 fixtures；统一 schema source、ID、JCS+SHA256、安全 path/YAML、UTF-8 SourceSpan、Resource/Release/Lock/Scope/event envelope。消除计划中的待决协议冲突并以 ADR 记录；不要用短示例 ID 当生产 ID。运行负例和金标断言。
- ST-004A/B：用临时 DB 验证 WAL、FK、FTS5、事务 CAS、在线 backup/restore 及 migration。以当前项目测试 runner 接入新增测试，核查它们确实被执行。SQLite 驱动或新依赖必须有 PoC 与 license/版本依据。
- ST-005：SemVer + PubGrub JSON 端口和独立 verifier 的 PoC；测试解、冲突、预发布、可选、pinned、乱序确定性、unsupported、cancelled、source incomplete；不可实现完整的部分留 Future 且明确报错。不得以贪心选最新版作为正确 solver。
- ST-006：用 synthetic session fixture 证明只读 branch cutoff、event dedup、source span；如有真实临时 host 能力则运行只读 integration，否则记 NOT RUN。绝不额外发送模型请求或修改 native prompt/compaction。使用最小可关闭 adapter；无法强制 tool permission 或 replace context 就禁用。
- ST-007：运行 npm test（现有 runner）、node_modules/.bin/tsc --noEmit、npm run lint、相关专项测试。依 AGENTS.md **不运行 next build during dev**，不碰现有 dev server，若需 dev smoke 先检查 30141/健康进程。记录命令、exit code、实际数目、日志位置、失败/未测、系统环境、commit。输出 m0/status.md、test-report.md、acceptance.md 与最新 ADR，停在 M0 gate，交付给用户审阅。

每个子任务以小型可验证改动完成。仅实现当前阶段，严禁顺手造全部模块、静态 UI、改产品架构或删测试。不要以 shell cwd/提示词等价安全沙箱；不要让同一 Agent 自己降低验收标准。公开 repo 不包含实际用户原文、绝对私人路径、API key、密钥、其他项目私有资料。未经用户明确授权不 push、发 PR、合并 main、release、部署或迁移真实数据。若 CI/真实 Host 缺环境或凭据，明确 NOT RUN 与可重复操作，不捏造通过或性能收益。

最终报告：
- 文件与协议变化、ADR 编号、当前分支/commit；
- ST-xxx 状态表，列出所有未决项、风险、证据；
- 已跑测试及真实结果、未测项；
- M0 gate 是否满足及其理由；
- M1 的最小下一单元（ST-101），不要直接开始 M1。

---

## 每次重启后的继续提示词

读取 docs/architecture/Studio_Architecture_V1.0.md、M0_Development_Plan.md、Architecture_Decisions.md、Studio_Implementation_Status.md、最新 docs/architecture/m0/status.md/ADR 及根目录 AGENTS.md。先核对 git status、分支、commit 与真实测试记录；如已改变先重新验证。找到首个未验收的 ST-xxx，只在其范围内做最小闭环。保留已有成功成果，不重复造轮子，不凭历史总结确认成功，不修改既有用户改动。每个任务完成后更新证据与下一入口；到 M0 gate 停止，获得用户明确同意才进入 M1。

## 交接摘要结构

用可审计的决策摘要，不记录模型私有推理。每个重要决定包含：问题、已核实事实（commit/path/symbol）、可选方案、决策、理由/取舍、限制、试验或验收证据、何时重新审查。完成任务用真实状态和 checkpoint 记录，未完成用具体下一命令/文件/测试描述。不要将过程中的所有聊天复制进仓库。
