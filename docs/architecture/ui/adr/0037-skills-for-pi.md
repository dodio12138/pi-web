# UI-ADR-0037 Pi 读取应用好的 Skill

- 状态：Accepted（主管审计，2026-12-25）
- 日期：2026-12-25
- 适用版本：Studio V1.0 / M2 之后的小界面，第三步；schemaVersion 1

## 问题

应用好的 Skill 在项目的 `.studio/resources/` 里，Pi 不看那里，所以到现在为止装了也没有用。要定下：谁把它们交给 Pi，在什么时候，交之前核对什么，不可信的项目怎么办，应用之后已经打开的会话怎么办。另外补上 [ADR-0035](0035-studio-in-pi-web.md) 留下的一处：Agent 的 `read` 等工具能让写锁提前放开。

## 来源

规范第 10.3、13、14 节；ADR-0035、[0036](0036-studio-tab.md)；[M2-ADR-0030](../../m2/adr/0030-file-transactions.md)、[0031](../../m2/adr/0031-projection-and-apply.md)、[0034](../../m2/adr/0034-worktrees.md)；Pi 的扩展事件 `resources_discover`、`tool_call`；`lib/studio-session.ts`、`lib/studio-skills.ts`、`packages/studio-core/src/project/applied-skills.ts`。

## 决策

### 交哪些

`readAppliedSkills` 按 `active-generation.json` 逐个看，绑定的和跟着来的依赖一样，只要 `skill` 一种。一个 Skill 交出去之前：

1. 记录中的实例必须在现在的 `project.lock.yaml` 里，目录名必须就是那个发布的目录名。两个文件都是项目的，只能指出发布，不能说内容是什么。
2. 项目现在仍然可以读这个发布：撤回了授权或撤销了发布，就不交。
3. 整个目录与 Studio 内容库中的树比较，每个字节都算（ADR-0031 第 3 条）。

不符合的留在外面，其余照常。原因有五种：`notLocked`、`notAllowed`、`missing`、`damaged`、`unreadable`。

### 怎样交给 Pi

Pi Web 给会话加一个自己的内联扩展 `pi-web-studio`，回答 Pi 的 `resources_discover`，给出这些目录。

1. Pi 在每次会话开始和每次重新加载时都会问，所以新建、恢复、分叉和重新加载的会话读到的都是那一刻已应用的，不需要另写重新加载的代码。
2. 这些路径排在最后。用户自己的同名 Skill 优先，Pi 自己的诊断会说明。
3. `disable-model-invocation` 等都由 Pi 处理。系统提示词只因 Pi 自己的 Skill 列表而变。
4. 只聊天的会话没有。旁聊与普通会话一样，取它开始那一刻的。子 Agent 先按自己的规则：`load_skills: false` 就没有；`skills:` 列出名称时，在同一份列表里按名称找。
5. 设置里的 Skill 列表和还没有会话时的 `/skill:` 菜单也有它们，由 `loadSkillsWithInstallInfo` 用 `additionalSkillPaths` 加入，在“path”一组，路径说明来自哪里。文件只读，所以那里的开关回答已有的“只读”。

### 信任

与 `.pi/skills` 用同一个判断，即 `getProjectTrustStatus().trusted`：

| 项目 | 结果 |
|---|---|
| 被拒绝 | 没有 |
| 有 `.pi/` 等需要决定的内容，还没有决定 | 没有，与它的 `.pi/skills` 相同 |
| 没有这类内容，也没有决定 | 有。Pi 认为这样的文件夹不需要决定，也不会问；如果扣下，用户没有地方可以允许 |
| 被信任 | 有 |

子 Agent 用它主会话的决定。Skill 的内容仍是不可信的数据（规范第 14 节）：它请求的权限不因此得到。

### 从不妨碍会话开始

1. 关着时只读一次设置文件，不加载 Studio 的代码。开着而文件夹里没有 `active-generation.json`，也到此为止。
2. 任何错误都变成“没有 Studio 的 Skill”和页面上的一条提示，不会抛出。提示与扩展在启动时的提示走同一条路，晚到的页面也看得到。不是这个 Studio 的项目，就什么都不说。
3. 最多 10 秒，之后不等，也说出来。

耗时（这台机器，负载约 4，三次以上）：

| 内容 | 用时 | 事件循环最长停顿 |
|---|---|---|
| 50 个 Skill，每个 11 个文件 | 0.53 至 0.57 秒 | 29 毫秒 |
| 1 个 180 MB 的 Skill | 0.67 至 0.71 秒 | 10 毫秒 |
| 两者一起 | **1.13 至 1.15 秒** | 47 毫秒 |

两者一起略超过一秒。没有因此少查；若以后嫌慢，见“何时重审”。

### 应用之后

`apply` 的回答多一个 `areSkillsChanged`：有 Skill 的目录是这次新做的，或有 Skill 被去掉。标签页据此说一次“新对话会使用更新后的 Skill”，带着已有的“重新加载会话”。只改了素材时不说。

**已经打开的会话不变，直到重新加载。** 应用一次之后，它知道的旧目录还在（ADR-0031 保留前一代）。再应用一次，旧目录就没有了：系统提示词里仍写着那个路径，模型去读会得到“没有这个文件”，`/skill:` 也一样。重新加载即可。

### 写锁的文件

同一个扩展用 `tool_call` 拦住 `read`、`edit` 和 `write` 打开 `.studio/write-lock.sqlite`，`lib/subagent-input.ts` 拦住子 Agent 的 `input_files`。Pi 自带的工具中只有这些在本进程里打开文件：`bash`、`powershell`、`grep` 和 `find` 启动别的程序，`ls` 只读名称。

- 路径由 Pi 自己的 `read` 来认（弯引号、`~`、`file://` 等写法），再解开链接，用 `isStudioLockFile` 按 inode 判断。
- 代码模式的脚本调用工具也经过 `tool_call`。
- 工具的参数、说明和其他结果都不变。Studio 关着时也拦，因为它不需要 Studio 的代码。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 交给 Pi | 会话开始时传 `additionalSkillPaths` | Pi 只在建立时收下它；重新加载要更新，就得在两处加代码，并依赖 Pi 留着同一个数组 |
| 交给 Pi | 在 `.pi/skills` 里放链接 | 改动项目的文件，Git 会看到；还会让文件夹变成需要信任 |
| 核对 | 只看有没有，或只看大小和时间 | 人手改过看不出来 |
| 锁与记录不符 | 仍然交出已应用的旧版本 | 换了分支之后，锁说的才是这个分支要的；提示说了怎样做 |
| 没有决定的文件夹 | 一律不给 | 用户没有地方可以允许 |
| 写锁文件 | 换掉 `read`、`edit`、`write` 的文件操作 | 要重新注册三个工具，会改变 Pi 找路径的方式 |

## 后果

- **第三方扩展的工具如果自己打开那个文件，拦不住。** 名字也叫 `read`、`edit` 或 `write` 而且参数叫 `path` 的除外。
- 给锁文件另起一个硬链接，再从那里读，也拦不住。只有故意才会这样。
- 核对与 Pi 读 `SKILL.md` 之间、与模型以后读其他文件之间，内容仍可能被改。核对说的是会话开始的那一刻。
- 已经打开的会话不会因为撤回授权而失去 Skill。
- `SKILL.md` 没有 `name` 时，Pi 用目录名，也就是带版本和摘要的那个，并且会警告。没有 `description` 就不加载。
- 每次打开设置里的 Skill 列表或点开一个，都重新核对一遍。
- 隔离在新工作树里的子 Agent 没有这些 Skill，因为 Git 不带 `.studio/`。
- 会话开在项目的子目录里就没有，与 ADR-0035 相同。
- 以 root 运行时，只读的文件也能写，设置里的开关会改坏那个目录；下次就不加载，并提示。

## 验证

`packages/studio-core/test/project-skills.test.mjs`；`app/api/studio/skills.test.mjs` 用真实的会话和一个假的模型；`off.test.mjs`；`lib/studio-lock-file.test.mjs`；`components/studio/StudioPanel.test.mjs`；`e2e/studio.mjs`。结果见 [status.md](../status.md)。Windows、Linux、真实的模型：NOT RUN。

## 何时重审

- Skill 多到核对明显拖慢开始：在进程内记住每个目录上次核对时的列表（inode、大小、`ctime`），没有变就不再读内容。程序不能改写 `ctime`，但这比逐字节弱，要另行决定。
- 从锁这一边堵住那个文件，就不用在每个工具前面拦：例如拿到锁之后把文件改为不可读，下一个写者先改回来。没有试过。
- M3 的运行要固定某一代；知识或模板也要交给 Agent。
