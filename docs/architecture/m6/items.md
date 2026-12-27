# 44 项必测

[规范第 29 节](../Studio_Architecture_V1.0.md#29-验收标准测试矩阵)的 44 项，一项一项核对。2026-12-27，ST-605，写在 `e566f217` 上。每一项都打开了测试，看它真正断言什么，没有照抄以前的记录。

| 结果 | 几项 |
|---|---|
| 满足 | 32 |
| 满足，有写明的限制 | 12 |
| 已关闭 | 0 |
| 不满足 | 0 |

- **满足**：要求的每一部分都有测试。“没有测”里写的不是它要求的。
- **满足，有写明的限制**：要求的一部分没有做、做法不同，或只在说明的范围内成立。用户同意过的写编号。
- **已关闭**：没有这个功能，也没有东西假装有。没有一项整项是这样；`contextApply`、`strictExecution` 在 C06 里。

怎样读：没有写文件夹的测试在 `packages/studio-core/test/`。〔求解〕要有求解程序，`npm test` 里会跳过，在 CI 的 `solver` 里跑，那里不允许跳过。〔可能跳过〕在有的机器上跳过，原因写在“没有测”里。`e2e/` 和 `scripts/demo.mjs` 后面是文件里的原话，不是测试的名字；`e2e/` 只在 Linux 的 Chromium 里跑。`test/items.test.mjs` 检查这一页：44 项都在，每个名字真的有，没有一个被跳过而没有写。

每一项都没有测的：真实的断电、网络盘、Windows（Studio 在那里直接拒绝工作）、真实的 Studio。除了 M4 时的一件小任务，没有用过真实的模型。

## 协议

### P01 schema 的版本和未知的关键字段

要求：旧的和新的主版本、未知的关键字段，合法的通过，非法的拒绝；能诊断；不覆盖旧数据。
结果：**满足**

- 合法的通过：`protocol.test.mjs` → `M0-P01: every document type accepts its valid fixture`
- 新的主版本先因为版本被拒绝：`protocol.test.mjs` → `M0-P01: a newer major is refused for its version, before its unknown fields`；`registry-draft.test.mjs` → `P01: a newer schema and an unknown critical extension are told apart from mistakes`
- 旧的只在有迁移时能读：`protocol.test.mjs` → `M0-P01: older majors are readable only when a migrator exists`
- 未知的字段和关键扩展：`protocol.test.mjs` → `M0-P01: an unknown field is refused at every level, except inside free-form data`；`protocol.test.mjs` → `M0-P01: ordinary unknown extensions are kept untouched; critical ones are refused unless known`
- 说出在哪里：`registry-draft.test.mjs` → `P01: all problems are reported together, each with its place`
- 不覆盖：`storage-connection.test.mjs` → `M0-DB01: opening never creates, and never touches a file that is not ours`；`storage-migration.test.mjs` → `M0-DB02: a changed, missing or invented past migration is refused, by every way in`；`backup-restoring.test.mjs` → `ST-601, P01: a backup of an older version is brought to this one, and that of a newer version is refused before anything is written`
- 以前真正写出的 Studio：`old-studios.test.mjs` → `ST-603, P01, O01: a Studio of m5 is sound today, all that it said then is still so, and what is in it goes on`；`old-databases.test.mjs` → `ST-603, O01: the databases of st-401 are upgraded as the doctor says, and all that it said then is still so`

没有测：文件的主版本到现在只有 1，所以没有真正的旧文件要迁移；试过的是数据库。

### P02 摘要

要求：文件的次序、平台、中文都不影响：同样的字节同样的摘要；改了字节、路径或有关的权限位，`treeDigest` 就变。
结果：**满足**

- 规范写法和别处算出的金标：`digest.test.mjs` → `M0-P02: RFC 8785 sample object, byte for byte`；`digest.test.mjs` → `M0-P02: digests equal values computed outside this package`；`registry-draft.test.mjs` → `P02: the digests are those computed outside this package`
- 次序和写法不影响，中文文件名在内：`registry-draft.test.mjs` → `P02: neither the order of creation nor how the YAML is written changes a digest`
- 字节、路径、执行位影响：`digest.test.mjs` → `M0-P03: entry order does not matter; path, bytes and the executable bit do`；`registry-draft.test.mjs` → `P02: one byte, a path or the executable bit does change them`

没有测：跨平台是同一组金标在 macOS 和 Linux 上各算一次。Windows 没有。

### P03 路径

要求：越界、大小写和 Unicode、链接、文件和目录相撞：拒绝，不读写外面的文件。
结果：**满足**

- 路径的文字：`path.test.mjs` → `M0-P04: unsafe or unportable paths are refused with a reason`；`path.test.mjs` → `M0-P04: names a file system may merge collide`
- 链接，不管在哪一级：`path.test.mjs` → `M0-P04: symlinks below the root are refused, wherever they are and lead`；`registry-draft.test.mjs` → `P03: links, devices and unportable names are refused, and nothing outside is read`；`registry-disk-store.test.mjs` → `P03: a link at any level above the objects is refused, and nothing is written through it`
- 途中被换掉：`registry-draft.test.mjs` → `P03: a folder swapped for a link just while it is listed does not lend its names`；`gate.test.mjs` → `ST-403: a folder that is swapped for a link between two steps does not lead out`
- 放进项目时：`project-plan.test.mjs` → `ST-203: files that cannot all be there are refused, whatever is there now`
- 别人给的导出和备份：`project-export.test.mjs` → `W03, P03: whatever is damaged or forged in an export is refused before anything is written`；`backup-restoring.test.mjs` → `ST-601, P01, P03: nothing in a list is believed: paths, numbers, versions, and databases that are none`
- 别人准备的项目，让 Git 或 SQLite 代它去碰外面的文件：`execution-trees.test.mjs` → `ST-605, P03: a filter is refused whatever its name is, also one that Git writes as if there were none, and files are written through none`；`project-lock.test.mjs` → `ST-605, P03: a lock that Studio did not make is never opened: what lies beside it could have SQLite remove any file`

没有测：较旧的 SQLite 上重试过那份锁文件（现在不打开它）。大小写分得开的磁盘只在 Linux 上（`registry-draft` 的 `P03: names that differ only by case…` 在 macOS 上看不出）。

## 资源库

### R01 同一版本再发布

要求：同样的内容幂等，摘要相同；不同的内容是冲突；不覆盖。
结果：**满足**

- 相同：`registry-publish.test.mjs` → `R01: the same content again gives the same record back, unchanged`；`registry-disk-publish.test.mjs` → `R01: a release published to the disk is read by another process, and publishing again changes nothing`
- 不同：`registry-publish.test.mjs` → `R01: other content under a published version is refused and changes nothing`
- 几个进程同时：`registry-publish.test.mjs` → `R01: processes publishing the same content at once agree on one record`；`registry-publish.test.mjs` → `R01: processes publishing different content under one version: one wins, the others conflict`
- 从画面来的：`registry-keep.test.mjs` → `ST-505, A01: the same request finds what it did, whatever has become of the project since; the same version with anything else is refused`

没有测：无。

### R02 中断和重建

要求：目录或索引中断、删掉索引重建：发布和撤销都能再现；损坏的 blob 报错。
结果：**满足**

- 发布在每一步被强制结束：`registry-publish.test.mjs` → `R02: a publish killed at any step leaves no record or a complete one, and a restart finishes it`；`registry-disk-publish.test.mjs` → `R02: a publish killed at any step ends, after a restart, with one record and all of its content`
- 撤销被中断，或丢了一半：`registry-lifecycle.test.mjs` → `O02: a change of state that is interrupted anywhere happened or did not`；`registry-lifecycle.test.mjs` → `R02: a revocation that lost its event is an error, not a published release`
- 索引缺了、坏了、重建到一半：`registry-index.test.mjs` → `R02: an index that is missing, damaged or of another kind comes back with the same rows`；`registry-index.test.mjs` → `R02: a rebuild that is killed leaves the old index, or none, and the next one gives the same rows`
- 损坏的内容：`registry-index.test.mjs` → `R02: --verify names every release whose content is missing or damaged; the index itself needs only manifests`；`registry-disk-store.test.mjs` → `R02: every kind of damage is noticed, healed by putting again, and kept as evidence`

没有测：最后一条状态（撤销除外）的文件整个丢了，只有和备份比才看得出（M1-ADR-0025）。

### R03 两个项目用同一个素材

要求：A、B 引用同一个素材，A 派生或修改：B 和 CAS 不变，私有授权有效。
结果：**满足，有写明的限制**

- 内容只存一份，A 改自己的拷贝：`two-projects.test.mjs` → `R03: A changes its own copy of a shared asset, and B's stays as it is`
- A 更新，B 整个文件夹不变：`project-apply.test.mjs` → `S03, R03: two repositories, from bound resources to their files, an update of one, a resource less, a clone and an older commit`〔求解〕
- 私有的只有得到授权的能用：`two-projects.test.mjs` → `R03, R04: the same needs resolve for A and fail for B, which learns nothing, and B's lock outlives A's copy`〔求解〕
- 连成一次：`packages/studio-core/scripts/demo.mjs` → `both have the same pictures, and the store holds them once`

限制：没有“派生”命令。测试里是人拷贝草稿、自己写 `derivedFrom`；从画面把改过的文件放进资源库得到的是新资源，不写它从哪一个来。
没有测：同上。

### R04 授权、镜像、许可

要求：撤回授权、镜像的 ID 冲突、不明的许可：禁止越权和不当的分发；不静默合并。
结果：**满足**

- 默认没有，撤回立即生效：`registry-access.test.mjs` → `R04: another project's library is read only while a grant says so, by the one it was given to`；`registry-access.test.mjs` → `R04: a grant that ends while something is read ends it for what is read, too`；`registry-access.test.mjs` → `R04: what is hidden and what is not there get the same answer, whatever its state`
- 只有批准过的来源能发布：`registry-publish.test.mjs` → `R04: only an approved source can publish, and only to its library`；`registry-sources.test.mjs` → `R04: an approval withdrawn while a release or an event is being written stops it`
- 别处来的同一版本内容不同，不合并也不替换：`project-export.test.mjs` → `W03, R04: an import never replaces what is here, never widens who can read it, and adds nothing in the name of a source that publishes here`
- 许可不明的不转给别人：`project-export.test.mjs` → `W03, R04: what may not be passed on stays out and is listed, and a person's word counts only where the license leaves it open`
- 远程来源没有，也不能批准：`registry-sources.test.mjs` → `R04: a source keeps its library, and remote sources cannot be approved`

没有测：远程镜像（没有这个功能，C-44）；“别处来的”只有导出的文件夹。

## 求解

### S01 约束

要求：多级约束、semver、预发布、pinned：求解的结果和独立的校验满足全部输入。
结果：**满足**

- 多级和预发布：`resolver.test.mjs` → `S01: several levels, a prerelease passed over, the highest versions that go together`〔求解〕；`resolver.test.mjs` → `M0-S02: a prerelease is chosen only where a range names it, and only when nothing stable will do`〔求解〕
- 范围的含义：`resolver.test.mjs` → `M0-S02: ranges mean what node-semver's documentation says, and only this side reads them`
- pinned：`resolver.test.mjs` → `S01: a pinned binding keeps its release until its own request changes`〔求解〕
- 与穷举的办法比较：`resolver.test.mjs` → `random catalogs: the answer is the one that trying everything gives, and every explanation is true and minimal`〔求解〕
- 独立的校验能发现错误的解：`resolver-verify.test.mjs` → `every kind of planted mistake is found, and has the right error`；`resolver-process.test.mjs` → `a solution that is wrong does not get past the verifier`

没有测：“无解”在运行时没有第二次检查，只由穷举的测试保证（M0 时已接受）。

### S02 同样的输入

要求：输入相同、候选乱序、冷热缓存：锁的规范摘要相同。
结果：**满足**

- 乱序，每个字节相同：`resolver.test.mjs` → `S02: the order of any list and of any key changes no byte of the answer`〔求解〕
- 锁写出来的字节：`project-plan.test.mjs` → `ST-203: a lock is written as the same bytes for the same lock, and reads back`
- 缓存：`project-selection.test.mjs` → `a catalog that is kept is read anew after every change, and a trial that nobody wants any more ends`〔求解〕

没有测：求解本身不留缓存，没有冷热可比。唯一留着的是挑资源时读到的目录（C-149），测的是它不会过时。

### S03 两个项目两个版本

要求：A、B 分别锁 v1、v2，A 更新：A 的改动看得到，B 的锁和放进去的文件不变。
结果：**满足**

- 锁：`project-resolve.test.mjs` → `S03: A and B lock different versions, and updating A shows its change and leaves B and both directories alone`〔求解〕
- 文件，逐字节：`project-apply.test.mjs` → `S03, R03: two repositories, from bound resources to their files, an update of one, a resource less, a clone and an older commit`〔求解〕
- 从命令行走一遍：`packages/studio-core/scripts/demo.mjs` → `Harbour is updated, and island stays as it is, byte for byte`
- 画面上：`e2e/studio-guide.mjs` → `A new version for the one. The other stays as it is, and can be told to stay so.`

没有测：无。

### S04 没有答案的三种情形

要求：没有交集、分页失败、取消，分别是 UNSAT、INCOMPLETE、CANCELLED。
结果：**满足**

- 从磁盘到命令行，几种各不相同：`project-resolve.test.mjs` → `S04: no common version is certain, and says why; a library that cannot be read, a stop and a broken solver are open questions`〔求解〕
- 没有读完时先说没有读完：`resolver.test.mjs` → `M0-S03, S04: a library that was not read completely is SOURCE_INCOMPLETE before anything is solved`
- 步数用完不说成无解：`resolver.test.mjs` → `M0-S03, S04: any step budget gives the full answer or CANCELLED, never a false 'no solution'`〔求解〕
- 人取消，程序真的结束：`resolver-process.test.mjs` → `time out and abort end the program, even one that does not want to end`
- 画面上分得开：`components/studio/selection.test.mjs` → `S04: impossible, not to be had, no solver and not known are told apart, and none of them can be added`

没有测：真的分页。来源只有本机的，不分页；求解一侧用标着“分页没有完”的目录测过（上面第 2 条）。

### S05 环、冲突、可选

要求：环、没有实现的 conflict 和 optional：拒绝不支持的能力；打开的 optional 闭包完整。
结果：**满足**

- 环带着路径拒绝，有别的版本就用别的：`resolver.test.mjs` → `M0-S03, S05: a cycle is refused with its path, but another version without one is found`〔求解〕
- optional：`resolver.test.mjs` → `M0-S03, S05: an optional dependency counts exactly while a binding switches its feature on`〔求解〕；`project-selection.test.mjs` → `S05: what is optional is offered, and comes along once its feature is switched on`〔求解〕
- conflict：`resolver.test.mjs` → `M0-S03, S05: a conflict is kept by another version or by absence, from either side`〔求解〕

没有测：“拒绝没有实现的 conflict、optional”没有对象，两样都做了（C-13）。

### S06 过时的计划和撤销

要求：过时的计划、撤销以后冻结恢复：拒绝旧计划，不自动换版本。
结果：**满足**

- 预览以后变了七样东西，每一样都拒绝：`project-apply.test.mjs` → `S06: whatever happens between the preview and the apply, nothing is done that was not shown`〔求解〕
- 撤销以后：`project-resolve.test.mjs` → `S06: after a revocation frozen fails and changes nothing, and a pinned binding is not moved`〔求解〕；`resolver.test.mjs` → `S06: frozen returns the lock or an error, never another version, and needs no solver`

没有测：无。

## 放进项目

### M01 没有动过的更新，没有跟踪的同名文件

要求：受管而没有改过的更新；没有跟踪的不覆盖。
结果：**满足**

- 每一种组合：`project-plan.test.mjs` → `M01, M02: every row of the comparison, for a file's bytes and for whether it is executable`
- 在磁盘上，与模型比较：`project-apply.test.mjs` → `ST-203: random bindings, mounts, versions, edits and deletions on a real disk, one apply after the other, against a model of names and texts`〔求解〕
- 组合包里的：`project-bundle.test.mjs` → `ST-606, M01, S05: a bundle brings its assets and templates to where they are of use, and takes along what is its own when it goes`〔求解〕

没有测：无。

### M02 冲突

要求：三方冲突、二进制的修改：冲突判断正确，文件不静默丢失。
结果：**满足，有写明的限制**

- 说出原因，停下全部：`project-apply.test.mjs` → `M02: a conflict is shown with its reason and stops everything, on the command line as well`〔求解〕；`project-plan.test.mjs` → `M02: all conflicts are named together, and so is a new name that an old file's still stands in the way of`
- 每一种选择：`project-choices.test.mjs` → `M02: every cell of the table, for a file that Studio put there, one that it did not, one of a template, and one that is no longer wanted`；`project-choices.test.mjs` → `M02, S06: files kept, replaced and put beside on the command line, then a later version, an unbound asset and a clone`〔求解〕
- 被换下的留着：`project-choices.test.mjs` → `M03: killed at any step, an old file is in the project, or it is replaced and the very same file is in its other place`
- 画面上：`e2e/studio.mjs` → `An update, two files that are the person's, and one more that changes behind the preview.`

限制：文本也不合并，和二进制一样只有保留、替换、另存（C-63，用户决定）。
没有测：同上。

### M03 在每个边界强制结束

要求：暂存、提交的各个边界强制结束：重启以后是旧的或新的一致状态，否则说要恢复；不破坏外面的编辑。
结果：**满足，有写明的限制**

- 每一步，恢复途中的每一步：`project-changes.test.mjs` → `M03: killed at any step, and again at any step of the recovery, a project is as before or as wanted`；`project-changes.test.mjs` → `M03: a process killed at a step leaves what the test above assumes, blocks nobody, and the next change does the rest`
- 真的命令：`project-apply.test.mjs` → `M03: the command killed at telling moments, and then the same command again, ends as if it had never been stopped`〔求解〕
- 别人在任何一步写的都在：`project-changes.test.mjs` → `M03: what somebody else writes at any step of a change stays, and an error names it`；`project-changes.test.mjs` → `M03: what somebody else writes after a kill, or at any step of the recovery, stays; once it is out of the way the rest is done`
- 停在一半的，体检说得出，不是 Studio 建的锁文件也是：`doctor-projects.test.mjs` → `ST-602, M03: each damage in a project's folder is found and put right by what stands there`〔求解〕

限制：替换或删除之前会再看一眼；编辑器恰好在这一眼和改名之间保存的内容会丢（C-54）。Node 没有办法消除它。
没有测：断电。强制结束的是进程。

### M04 换锁、换分支、离线

要求：运行中换锁、Git checkout、离线缺内容：固定的那一代保持；不一致和缺失明确失败。
结果：**满足，有写明的限制**

- 任务有自己的工作树和锁，别处换锁不影响它：`project-places.test.mjs` → `M04: two worktrees with different locks, neither of which changes a byte of the other, and an update that Git merges`〔求解〕；`execution-trees.test.mjs` → `ST-402, W02, M04: the resources of the lock are in the work tree as in the project, and an attempt that cannot have them does not begin`
- 锁不是放进去的那一个，就不检查：`checks.test.mjs` → `ST-405, T04: what Studio put there is said and is not in the result, and another lock than the one whose resources are there cannot be checked`
- 开着的对话：`app/api/studio/skills.test.mjs` → `a chat keeps its Skills until it is reloaded, and the answer to an apply says when that matters`〔求解〕
- 换到旧的提交再回来：`project-apply.test.mjs` → `S03, R03: two repositories, from bound resources to their files, an update of one, a resource less, a clone and an older commit`〔求解〕
- 缺内容：`project-apply.test.mjs` → `M04, O02: content that is missing or damaged in the store stops an apply before the project is touched`〔求解〕

限制：平常的对话只留得住一代（UI-ADR-0037）。更新一次以后旧的 Skill 还能读；再应用一次，旧文件夹就没有了，而对话的提示里仍写着它，要点“重新加载会话”。任务不受影响。
没有测：同上。

## 工作区和导出

### W01 两次尝试写同一处

要求：两次尝试写同一路径、旧租约失联：只有一个写者；旧进程没有结束就不抢写；fence 有效。
结果：**满足**

- 只有一个：`execution-claims.test.mjs` → `ST-402, T02: of many processes that claim at once, one gets the task, and nothing is set aside twice`
- 时间不证明什么，只有证据才算结束：`attempt-rules.test.mjs` → `ST-402, W01: only what proves it counts as gone, and time proves nothing`；`execution-recovery.test.mjs` → `ST-402, W01, RT02: a process that is gone proves nothing about its children; a person says so, or the computer was started anew`
- fence：`execution-claims.test.mjs` → `ST-402, T02, W01: only the fence that counts is heard; whatever comes later is kept and changes nothing`
- 停不下来的不说成停了：`execution-stopping.test.mjs` → `ST-403, W01: one that does not listen is ended, what it left over too, and what cannot be known is not said to have stopped`
- 换回旧的数据库：`execution-recovery.test.mjs` → `ST-402, O01, W01: an older database in the middle of an attempt neither starts it again nor writes over its work`

没有测：真的重启电脑（用改写开机 ID 模拟）。一个清掉环境变量、进程组和文件夹的子进程看不见，写在 ADR-0051，上面第 4 条测的就是这一点。

### W02 没有提交的改动

要求：有改动、有没跟踪的文件时的快照：准确记录范围，恢复不了的写明。
结果：**满足**

- 每一类都列出名字，人的文件夹不变：`execution-trees.test.mjs` → `ST-402, W02: an attempt starts from the commit, and what of the person's folder it does not have is named and not touched`
- 命令行开始以前就说：`execution-claims.test.mjs` → `ST-402, W02: the command line says what an attempt would not have, whose word is needed, and how an Agent gets to work`
- 模型也知道：`handoff.test.mjs` → `ST-403, T05: every fact is in it, and changes its digest`

没有测：没有提交的内容只记名字，不存（C-106），所以没有恢复可测。

### W03 导出和恢复

要求：导出再恢复，许可限制、缺内容或 LFS、秘密：完整的包摘要一致；限制和缺失写明；没有未授权的数据。
结果：**满足，有写明的限制**

- 到空的 Studio，逐字节相同：`project-export.test.mjs` → `W03: a project goes to an empty Studio by Git and an export, on the command line, and is the same there to the byte`
- 许可：`project-export.test.mjs` → `W03: what a license says about passing on, or does not`；`project-export.test.mjs` → `W03, R04: what may not be passed on stays out and is listed, and a person's word counts only where the license leaves it open`
- 缺内容：`project-export.test.mjs` → `W03, O02: nothing is exported from a lock that does not hold, a revoked release, lost content, or over something that is there`
- 本机的信息、别的项目、授权都不在里面：`project-export.test.mjs` → `W03: an export says nothing about the machine, its other projects, grants or reasons`
- 秘密和 LFS 指针进不了资源：`registry-keep.test.mjs` → `ST-505: a key keeps a file out and is never repeated, a folder of this machine is only pointed at`
- 连成一次：`packages/studio-core/scripts/demo.mjs` → `Harbour goes to an empty Studio elsewhere, by Git and an export, and is put together there from its lock without a solver`

限制：导出只有锁里的资源；项目自己的文件由 Git 带走，命令这样写明（C-64）。项目自己的 LFS 对象、子模块和没有提交的改动它不检查，也不列。没有固定开头的密码认不出，只提醒。
没有测：真实的 LFS。

## 运行

### RT01 真实的 Pi 和以前的对话

要求：真实的 Pi 会话和 RPC 能力、旧的历史：原生的不受影响；能力经过验证，否则关闭。
结果：**满足，有写明的限制**

- 真的 Pi 写的会话：`packages/studio-adapter-pi/test/pi-host.test.mjs` → `ACTUAL: a session Pi has just written is imported, quoted and recorded turn by turn`；`packages/studio-adapter-pi/test/sdk-parity.test.mjs` → `M0-H01: a compaction keeps the full history here and shows what the model still sees`
- 能力由版本决定，别的版本取最保守的：`packages/studio-adapter-pi/test/capabilities.test.mjs` → `M0-G02: the installed SDK is the proven one, and claims no more than reading history`；`packages/studio-adapter-pi/test/capabilities.test.mjs` → `M0-G02: any other version gets the most cautious values`
- 什么都不写：`packages/studio-adapter-pi/test/read-only.test.mjs` → `M0-H01: no operation changes a session file or its directory (writable)`；`app/api/studio/session.test.mjs` → `no session file and nothing of Pi's is written, and the server loads none of this work`
- 关掉 Studio 以后，以前的和有过 Studio 的对话照常打开：`e2e/studio-walk.mjs` → `Off again. A chat of Studio's time and one that Pi wrote by itself open as ever, without a byte or a button more.`

限制：只读会话格式第 3 版。更旧的整份拒绝，说明原因；Pi 打开过一次就会变成第 3 版。
没有测：真实用户的旧对话。以前的都是测试写的。

### RT02 断线、取消、崩溃

要求：增量重连重复、取消、进程崩溃：去重、有序号，写明没有写完或被中断，确认停止。
结果：**满足**

- 断开再连：`packages/studio-adapter-pi/test/pi-host.test.mjs` → `ACTUAL M0-H02: a dropped and reopened Pi Web stream repeats frames without IDs, and events still come once`
- 去重和序号：`execution-runs.test.mjs` → `ST-403, RT02: events that are told twice, late or in any order are there once, and what was used does not change`；`context-events.test.mjs` → `ST-301, RT02: everything once, then only what is new, and the session file stays as it was`
- 写到一半的：`context-events.test.mjs` → `ST-301: a cut-off last line, damaged lines, and an entry that an append made unreadable`
- 取消：`execution-stopping.test.mjs` → `ST-403, RT02: stopped at any moment, from another process and twice, there is one result, and nothing works on after it is said`；`commands-ledger.test.mjs` → `ST-404, RT02: stopped at any moment, a command that does not listen ends with its children, and one that waits is never run`
- 崩溃：`execution-stopping.test.mjs` → `ST-403, RT02, W01: killed at any step, nothing runs again by itself, the ledger holds what was sent, and a person decides`

没有测：平时与 Pi 的对话的取消不归 Studio 管（C-06）。

### RT03 审批

要求：审批的参数被改、重复使用、撤销：拒绝，只用一次，旧的 `actionDigest` 不能执行。
结果：**满足**

- 每一样都改一遍：`commands-ledger.test.mjs` → `ST-404, RT03: a yes is for this very operation, attempt, revision, fence and policy, and used up by one`
- 同时回答、同时开始：`commands-ledger.test.mjs` → `ST-404, RT03: of two processes that answer, and two that begin, one does`
- 从问到收回：`commands.test.mjs` → `ST-404, RT03: a check runs at once, all else waits for a yes to exactly what is shown, once or for the run, and a no is a no`
- 真的 Pi：`packages/studio-adapter-pi/test/run.test.mjs` → `ACTUAL ST-404, RT03: Pi runs a check at once, waits for a person before anything else, and neither the command nor the model gets a key`
- 只有页面能回答，没有说的不算同意：`app/api/studio/tasks.test.mjs` → `ST-407, RT03: only the page may ask, and nothing that is not said is taken for a yes`；`components/studio/studio-tasks.test.mjs` → `ST-407, RT03: a question shows all of its command, and nothing can be pressed before it has stood there for a moment`
- 看到的就是要运行的，藏着的和形近的字符都看得出：`lib/studio-seen.test.mjs` → `ST-605: every character that hides or turns others round is told, and an emoji of several is one`；`components/studio/studio-tasks.test.mjs` → `ST-605, P03: a check says what it runs, beside its description when that says something else`

没有测：真实的模型请求批准。另有“这次运行都可以”，是人另外选的，随时能收回（C-117）。

### RT04 工具注入、私有范围、秘密

要求：工具注入、私有的范围、日志里的秘密：不提升权限，不泄漏；Trusted Local 说明限制。
结果：**满足，有写明的限制**

- 模型用每种工具试每种路径：`packages/studio-adapter-pi/test/run.test.mjs` → `ACTUAL ST-403, RT04: a model that tries every tool with every path gets reasons, and nothing leaves or changes`
- 项目文件夹里的设置不起作用：`packages/studio-adapter-pi/test/run.test.mjs` → `ACTUAL ST-403, RT04: neither the project's folder nor the person's own Pi switches anything on, trusted or not`
- 仓库自己的设置不会被运行：`execution-trees.test.mjs` → `ST-605, P03: a filter is refused whatever its name is, also one that Git writes as if there were none, and files are written through none`；`commands.test.mjs` → `ST-404, P03, W02: whatever a command makes of the work tree and the repository, Studio runs none of it, reads nothing by it and loses nothing`
- 文字不能冒充指令：`handoff.test.mjs` → `ST-403, RT04: neither a name nor a text can break out of its place`
- 看不到的只有一种回答：`context-access.test.mjs` → `ST-302, RT04, C08: whoever may not see a session gets one answer, whatever there is`；`execution-access.test.mjs` → `ST-401, RT04: whoever may not see a task gets one answer, whatever there is`
- 日志和错误：`lib/studio-context.test.mjs` → `the log says where an unforeseen error happened, and none of the words that it repeats`；`context-durability.test.mjs` → `ST-301: errors hold no path, whatever goes wrong with the Studio's own files`；`lib/studio-tasks.test.mjs` → `ST-407: many questions have one process, which has nothing of Pi Web's own secrets and goes when nobody asks`
- 开始以前写明不是沙箱：`packages/studio-adapter-pi/test/run.test.mjs` → `ACTUAL ST-403, RT02: the command line shows, starts and stops a run, whose session is Pi's own`

限制：不是沙箱。放行的命令，和检查时运行的模型写的代码，都有用户自己的全部权限；这台电脑上的任何程序都能冒充“人按的”。“这不是沙箱”这句话只有命令行说；画面上说的是“检查会用你的权限运行 Pi 写的代码”。
没有测：怀恶意的模型用放行的检查命令绕开关卡。那是做得到的。两次安全检查以后仍没有人读过的：对话计划的算法、把文件放进资源库、求解器；几个画面只搜过有没有危险的写法。“没有找到”不等于没有（[status.md](status.md) 的“第二次安全检查”）。

## 对话

### C01 引用原文

要求：中英文的片段、来源变过：准确回到原文；旧的片段能追踪，或标为无效。
结果：**满足**

- 中文、emoji、组合字符：`spans.test.mjs` → `M0-P07: Chinese, emoji and combining text is quoted exactly`；`packages/studio-adapter-pi/test/source.test.mjs` → `M0-P07: a quote names the decoded text, and its raw bytes in the file decode to it`
- 每个节点都准确：`context-graph.test.mjs` → `ST-303, C01: the spans of the nodes are exact, and nothing that was only said is more than proposed`
- 来源变了：`context-events.test.mjs` → `ST-301, C01: text and spans come from the file, checked, and never from the database`；`context-notes.test.mjs` → `ST-303, C01: a note stands on exact words, and says so when they cannot be checked any more`

没有测：摘要、思考和工具的参数不能引用，所以没有它们的片段。

### C02 分支

要求：分支的分叉点、以后的和旁边分支的消息：不注入看不见的。
结果：**满足**

- 随机的会话，与简单的模型比较：`context-graph.test.mjs` → `ST-303, C02: random sessions give what a simple model says of each branch, and nothing of another one`
- 计划只到那一条：`context-plan.test.mjs` → `ST-304, C02, C07: one branch up to a cut is planned from the file, and nothing is written or asked for`；`context-replay.test.mjs` → `ST-305, C02: at every entry the plan is what it would have been before anything later was written`
- 标注也算：`context-outline.test.mjs` → `ST-304b: notes up to an entry are as they were for it: what a later one says does not count`

没有测：无。

### C03 决定和冲突

要求：决定和方案冲突、supersedes：不伪造确认，有来源，旧的状态能审计。
结果：**满足**

- 只有人能确认：`context-notes.test.mjs` → `ST-303, C01, C03: nobody but a person writes, and no span or value that is not right gets in`
- 被谁取代，冲突的并排：`context-notes.test.mjs` → `ST-303, C03: what is superseded says by what, and what contradicts stays side by side`；`context-plan.test.mjs` → `ST-304: notes come with what they stand on, outdated ones do not, and of a conflict nobody picks a side`
- 画面上：`app/api/studio/session.test.mjs` → `a person decides, changes, takes the place of and deletes, and each answer has the view with it`

没有测：没有写标注的冲突和旧决定，程序不去猜，也看不出来（[replay.md](../m3/replay.md)）。人永久删除一条标注以后，它不再能审计（C-92）。

### C04 锁定和排除

要求：lock、exclude 加上派生的摘要和撤回：不静默违反，不经派生泄漏，越权的锁拒绝。
结果：**满足，有写明的限制**

- 由它得出的都不在，矛盾时说出来：`context-plan.test.mjs` → `ST-304, C04: what is excluded is in nothing that was made from it, and a lock against that is said`
- 随机的会话和指令，独立检查：`context-plan.test.mjs` → `ST-304, C04, C05: whatever the session, its notes and the directives are, the checks hold and the answer is the same again`；`context-replay.test.mjs` → `ST-305, C02, C04, C05: no plan of the corpus or of a random session breaks a hard gate`
- 越权的：`context-access.test.mjs` → `ST-302, RT04, C08: whoever may not see a session gets one answer, whatever there is`；`context-access.test.mjs` → `ST-303, RT04: a session that is taken out while its file is read is not handed over`

限制：这是试算，Pi 照旧会发送排除的内容，画面和命令行都写明（C-86）。助手后来自己重复了排除的内容，查不出来。
没有测：同上。

### C05 预算

要求：固定的开销、预算过小、工具调用成组：硬约束冲突写明；不拆开协议。
结果：**满足**

- 开销，差多少：`context-plan.test.mjs` → `ST-304, C05: the room is what is left beside instructions, answer and margin, and what is not known is said`
- 工具成组：`context-plan.test.mjs` → `ST-304, C05: a call and all of its results stay together, and an open one is not taken for finished`
- 与试遍所有组合的办法比较：`context-plan.test.mjs` → `ST-304: tiny sessions are planned as trying every set there is would do it`
- 画面上：`components/studio/StudioContext.test.mjs` → `too little room says how much is missing, and what does not go together leads to it`

没有测：无。

### C06 不知道的 Token，不能替换的宿主

要求：Token 数不知道、宿主只能追加：写明是估算；strict replace、exclude 不可用。
结果：**满足**

- 估算是一个范围，服务商数的另外放：`context-plan.test.mjs` → `ST-304, C06: tokens are a range whose upper end holds for every script, and what a provider counted is kept apart`；`components/studio/StudioContext.test.mjs` → `the room says that it is a trial, once, and shows numbers that look estimated`
- **已关闭的两样**，怎样设置都打不开：`packages/studio-adapter-pi/test/capabilities.test.mjs` → `M0-G02: contextApply and strictExecution stay off whatever is requested`；`access.test.mjs` → `feature flags: the two locked flags cannot be turned on by any combination`
- 为什么关闭：`packages/studio-adapter-pi/test/pi-host.test.mjs` → `ACTUAL M0-H03: why contextInjection is none — a failing handler lets the whole history out`

没有测：没有用真正的分词器核对。像 base64 的长字母串，上限可能偏低。

### C07 影子和 Pi 自己的压缩

要求：影子加上原生压缩：不改真实的提示和存储，不多发模型请求。
结果：**满足**

- 不写也不联网：`context-plan.test.mjs` → `ST-304, C02, C07: one branch up to a cut is planned from the file, and nothing is written or asked for`
- 观察者开着时，Pi 的请求逐字节相同：`packages/studio-adapter-pi/test/pi-host.test.mjs` → `ACTUAL M0-H03: with the observer on, Pi sends the same requests, byte for byte, and no more`
- 压缩以后 Pi 会发送什么，与 SDK 自己的函数逐条相同：`packages/studio-adapter-pi/test/sdk-parity.test.mjs` → `ST-304: beside a plan stands what Pi itself would send, entry by entry`
- 从命令行走一遍，数过请求：`packages/studio-core/scripts/demo.mjs` → `the chat is untouched, and no model was asked`

没有测：视图开着、同时与 Pi 对话，比较发出的请求。视图在另一个进程里只读文件，没有接触 Pi 的途径。

### C08 隔离和删除

要求：两个项目相似的事实、删除、恢复备份：没有授权的检索为零；墓碑防止复活。
结果：**满足，有写明的限制**

- 相似的两个对话：`context-sessions.test.mjs` → `ST-301, C08: two projects with alike sessions: neither reads, nor learns of, the other's`；`context-search.test.mjs` → `ST-303, C08: a cursor or a session that is taken away in between shows nothing that is not there to see`
- 删除到每一个文件：`context-notes.test.mjs` → `ST-303, C08: deleting a session or a note reaches every file, and no older database brings it back`；`execution-durability.test.mjs` → `ST-401, C08: a deleted task is in no file below .studio, and no older database brings it back`
- 恢复：`context-copies.test.mjs` → `ST-302, C08: whatever is done and restored in whatever order, a project reads only what is in it by the last word`；`backup-restoring.test.mjs` → `ST-601, C08: what was deleted, revoked or withdrawn since stays so while the Studio is still there, and comes back when nobody can tell`

限制：墓碑在 Studio 自己里面。Studio 整个丢了，从备份恢复到空的磁盘上，备份以后删除的会回来；恢复时写明。人自己存的旧备份里仍然有（C-77）。
没有测：同上。

### C09 重放和基线

要求：同样的预算、同样的语料，给出指标和错误的例子，不夸大 byte 和 token。
结果：**满足**

- 结果可以重做：`context-replay.test.mjs` → `ST-305, C09: the recorded plans come out the same, here and in another process that takes everything in another order`
- 简单的办法守同样的规则，数字的算法：`context-replay.test.mjs` → `ST-305: the simple ways choose as the manifest says, and keep to the same rules`；`context-replay.test.mjs` → `ST-305: the figures count what is there, over what was asked, and nothing is N/A`
- 指标、每一个失败的例子、说明不了什么：[replay.md](../m3/replay.md)

没有测：真实的对话、模型答得对不对、费用。规范第 18 节的办法里只比了四种（C-88）。

## 任务

### T01 依赖

要求：任务的环、上游没有接受：拒绝环；`blocked` 正确。
结果：**满足**

- 环：`execution-tasks.test.mjs` → `ST-401, T01: a circle is refused and names its tasks`；`execution-durability.test.mjs` → `ST-401, T01: two processes that close a circle from both sides, or revise the same revision, do not both succeed`
- 等着：`execution-tasks.test.mjs` → `ST-401, T01: a released task waits for those it depends on, and hears what happens to them`；`task-rules.test.mjs` → `ST-401, T01: a released task is blocked until everything it needs is accepted, and says by what`
- 随机的次序：`execution-tasks.test.mjs` → `ST-401, T01: whatever is done in whatever order, states and order are what a simple model says`

没有测：无。

### T02 同时认领、迟到、预算

要求：同时认领、过时的尝试、争预算：认领和预算是原子的；旧的回报不改变现在。
结果：**满足**

- 同时：`execution-claims.test.mjs` → `ST-402, T02: of many processes that claim at once, one gets the task, and nothing is set aside twice`
- 预算：`attempt-rules.test.mjs` → `ST-402, T02: however attempts end, no more is given out than the limits allow, and one that is not known does not starve the rest`；`execution-claims.test.mjs` → `ST-402, T02: whatever is done in whatever order, states, limits and fences are what a simple model says`
- 迟到的：`execution-claims.test.mjs` → `ST-402, T02, W01: only the fence that counts is heard; whatever comes later is kept and changes nothing`
- 途中强制结束：`execution-recovery.test.mjs` → `ST-402, T02, W01: killed at any step of claiming or removing, everything is there or nothing, and reconciling does the rest once`

没有测：Token 到了限额就不再发请求，但最后一次回答可以超出，开始前写明最多多少。

### T03 重试、结果不明、等审批

要求：工作流重试、结果不明、等审批：幂等，或先核对；不自动重复对外的操作。
结果：**满足**

- 一再强制结束，不问第二次、不查第二次：`workflow-processes.test.mjs` → `ST-406, T03: killed again and again, at another step each time, the next driver goes on, and no model is asked twice and no check run twice`
- 什么时候才再试：`workflows.test.mjs` → `ST-406, T03: another attempt only after a fault of the model, as often as was agreed, later each time; and otherwise only when a person says so, for one`
- 不明的要人看：`workflows.test.mjs` → `ST-406, T03, W01: what nobody saw end needs a look, and is not done again, neither by itself nor by an older database`；`commands-ledger.test.mjs` → `ST-404, RT02, W01: killed at any step from the question to the end, what is written down is no more than what is known, and nothing runs twice`
- 等审批：`commands.test.mjs` → `ST-404: a person has a day for an answer, in which no minute counts; then the run ends, and says why`

没有测：真的等几个小时（用拨快的时钟模拟）。

### T04 验收

要求：测试失败或跳过，条件或合并后的内容变了：没有假的接受；收据失效；重新验证。
结果：**满足，有写明的限制**

- 只有自己结束、及时、退出码为 0 才算通过：`checks.test.mjs` → `ST-405, T04: a check passes only with 0, by itself and in time; whatever else happens is written down as it was`
- 每个条件都要对最后那份结果和现在的约定通过，80 步随机的次序与模型比较：`review.test.mjs` → `ST-405, T04: whatever is done in whatever order, a task is accepted only with a pass of every criterion for the very last result and the contract of now`
- 最后一刻冒出来的：`review.test.mjs` → `ST-405, T04: each thing that is in the way keeps a result from being accepted, also when it comes up at the very last moment`
- 内容变过就不检查，检查自己改了文件就不算：`checks.test.mjs` → `ST-405, T04: what is not the result any more is not checked, and a check that changes the files says so and is the last one`
- 合并后是不是检查过的那些文件：`review.test.mjs` → `ST-405: what merging would give is what Git then does, and looking at it touches nothing`

限制：**没有运行的条件**不算通过；但一条命令以 0 结束时，Studio 看不出里面跳过了几项测试，每次都这样写明（C-124）。合并后与检查过的不是同一份内容时只写明，要人自己再跑一次检查，Studio 不自动跑。
没有测：同上。

### T05 留下结果，交给下一次

要求：把结果放进资源库、交接：引用准确，人看过，私有的信息不回流。
结果：**满足，有写明的限制**

- 只有接受过的，写明是哪一次：`kept-files.test.mjs` → `ST-505, T05: something is kept of an accepted result as it was accepted, and says which one it was`；`app/api/studio/library.test.mjs` → `ACTUAL ST-505, T05: of an accepted result the files are kept as they were accepted`
- 发布的就是人看到的：`registry-keep.test.mjs` → `ST-505: what is published is what was shown: another content of a file is found out, another file does not come along, and one that was left out may change`
- 交接的每一样都在，也都算进摘要：`handoff.test.mjs` → `ST-403, T05: every fact is in it, and changes its digest`；`review.test.mjs` → `ST-405, T05: the next attempt is told what the person said, as theirs, and goes on from the result or begins anew, as they chose`
- 密钥挡住：`registry-keep.test.mjs` → `ST-505: a key keeps a file out and is never repeated, a folder of this machine is only pointed at`

限制：只挡得住有固定开头的密钥和私钥。样子像密码的、本机的路径和用户名只提醒（C-145）；人名、商业内容认不出，靠人看。
没有测：同上。

## 接口、画面、运维

### A01 幂等、过时、事件流

要求：幂等键带不同的内容、旧的 If-Match、SSE：409；cursor 稳定；按范围过滤。
结果：**满足，有写明的限制**

- 同一个请求再来一次，内容不同：`pages.test.mjs` → `ACTUAL ST-407, A01: a request that is sent twice is done once, with another content refused, and one that changed nothing can be sent again`；`app/api/studio/tasks.test.mjs` → `ACTUAL ST-407, A01, U02: from a sentence to an accepted result, and every decision is made once`
- 页面没有听到回答：`components/studio/studio-tasks.test.mjs` → `ACTUAL ST-407, A01: a decision without an answer is sent again as it was, also by the page after a reload; a refusal is not`
- 过时的预览：`app/api/studio/plan.test.mjs` → `two applies at once are one, and an apply that died is shown, taken back, and done again`〔求解〕
- 范围：`app/api/studio/projects.test.mjs` → `ACTUAL ST-501, A01: what is counted for each project is what it shows itself, and no project is told of another`；`all-projects.test.mjs` → `ST-501, A01, RT04: whatever an attempt has started is told of no project`
- 检索的 cursor：`context-search.test.mjs` → `ST-303, C08: a cursor or a session that is taken away in between shows nothing that is not there to see`

限制：没有 SSE，所以没有事件流的 cursor；页面隔几秒问一次。没有 `If-Match` 和 `Idempotency-Key` 两个头，版本、摘要和请求的编号写在请求里，结果同样是 409（C-91、C-138）。
没有测：同上。

### U01 三栏

要求：调整、折叠、窗口、键盘：尺寸可变，对话可读，没有固定栏宽的障碍。
结果：**满足**

- 宽度的界限，给对话留的：`lib/panel-layout.test.mjs` → `reserves chat space while split panels are visible`
- 拖动、键盘、复位、记住：`hooks/useResizablePanel.test.mjs` → `without persistClamp a drag saves where it ends, and a resize during it leaves it alone`；`hooks/useResizablePanel.test.mjs` → `without persistClamp keys and a reset are the user's choice and are saved`
- 最窄时什么都不被切掉；默认宽度时对话至少 380 像素：`e2e/studio-first.mjs` → `As narrow as the panel can be drawn, by keyboard: nothing of any view is cut off, and the chat stays wide enough to read.`
- 盖住对话时自己让开：`e2e/studio-first.mjs` → `Drawn out, or in a narrow window, the panel lies over the chat. What is to be seen there makes room for itself.`；`components/studio/first-steps.test.mjs` → `ST-502, U01: what the page takes for a covered chat is what the style covers`
- 刷新以后还在：`components/studio/studio-tab.test.mjs` → `ST-502: a tab that was opened before there was a folder is there again after a reload`

没有测：Safari、Firefox、桌面版、真实的手机、读屏软件。没有人试用过。

### U02 界面对应真实的服务

要求：拼图的依赖、审批、diff、失败：画面对应真实的服务，没有假的按钮。
结果：**满足**

- 依赖：`app/api/studio/select.test.mjs` → `U02: what comes along is seen before anything is written, all are added at once, and the preview goes on from there`〔求解〕；`e2e/studio-select.mjs` → `Two that never go together: said, marked, and not to be added.`
- 审批：`e2e/studio-tasks.mjs` → `A question, seen without opening anything; the page goes away in the middle of it.`
- diff：`e2e/studio-walk.mjs` → `Its question, also after a reload; the result, a judgement, and the person's own merge.`
- 失败：`components/studio/studio-tasks.test.mjs` → `ST-407, U02: checks say what is known of them, and only what can be done has a button`；`components/studio/studio-view.test.mjs` → `an error is in the reader's words by its rule, reason or code, with Studio's own where they say more`
- 没有假的按钮：`components/studio/first-steps.test.mjs` → `ST-502: no update and no reload is offered that would be refused`；`e2e/studio-walk.mjs` → `At each step the page itself has to`
- 组合包、模板、工作流：`e2e/studio-bundles.mjs` → `Without the harbour: the next version, and the project gets it as any other.`；`e2e/studio-workflows.mjs` → `One after the other, and each says how it stands. The one that waits for another begins with nobody's help but that of the acceptance.`

没有测：在画面上按「停下」、「再试一次」和改到一半的「恢复」，只有接口和引擎的测试。“没有假的按钮”是逐个看过（M5）加上测试走过的路，不是每个按钮在每种情形都按过。

### U03 对话的视图

要求：Context 的操作、Token 估算、不可用的能力：原文能定位；实际的和影子的分清楚。
结果：**满足**

- 到原文：`e2e/studio.mjs` → `One press leads to the words, and to what they are made of.`；`e2e/studio-first.mjs` → `Drawn out, or in a narrow window, the panel lies over the chat. What is to be seen there makes room for itself.`
- 试着锁定、排除、改预算，一步撤销：`e2e/studio.mjs` → `Less room, typed. What was tried is undone in one step.`；`app/api/studio/session.test.mjs` → `what is tried changes the plan of this answer and nothing else`
- 写明是试算，数字看得出是估算：`components/studio/StudioContext.test.mjs` → `the room says that it is a trial, once, and shows numbers that look estimated`
- 与 Pi 不同的：`components/studio/context-view.test.mjs` → `what differs from Pi, and in which direction`

没有测：只在上面 U01 写的浏览器里。

### O01 升级、备份、重建

要求：迁移、备份恢复、重建目录：完整性、外键、摘要检查通过；旧数据保留。
结果：**满足**

- 整个 Studio 备份、丢掉、恢复，逐项相同：`backup-drill.test.mjs` → `ST-601, O01: back up, lose the folder, put it back, compare all that can be read, and go on`
- 别人同时在写：`backup-making.test.mjs` → `ST-601, O01: while others publish, revoke, write and delete, nothing in a backup leads to something that is not in it`
- 每个文件坏一位都发现：`backup-restoring.test.mjs` → `ST-601, O01: each file of a backup changed by one bit: it is found, nothing comes back without a word, and with it all the rest does`
- 升级，每一步强制结束：`old-databases.test.mjs` → `ST-603, O01: the upgrade of the tasks of st-401, killed at any step, has changed nothing or all, and is done again`；`storage-migration.test.mjs` → `M0-DB02: an authoritative database is not migrated without a verified backup`
- 外键：`storage-connection.test.mjs` → `M0-DB01: foreign keys hold on every connection; WAL and the busy timeout are really set`；`storage-migration.test.mjs` → `M0-DB02: a failed migration leaves nothing, whichever step fails and however`
- 完整性和摘要：`storage-backup.test.mjs` → `M0-DB02: a database that is itself broken gives no backup`；`storage-backup.test.mjs` → `M0-DB02: a truncated or altered backup is refused, wherever the damage is`
- 重建：`storage-migration.test.mjs` → `O01: a damaged index is moved aside and rebuilt, once, by any number of processes`

没有测：真实的 U 盘和网络盘。

### O02 磁盘满、损坏、断网

要求：磁盘满、CAS 损坏、断网、异常的事件：明确失败，数据一致，能恢复。
结果：**满足**

- 每一步注入失败：`registry-disk-store.test.mjs` → `O02: whichever step the disk fails at, the error says so, nothing wrong is left and the next put works`；`project-changes.test.mjs` → `O02: a step that fails is taken back at once, and an error says which of the two states it is`；`backup-making.test.mjs` → `ST-601, O02: whichever step fails, there is no backup and no rest of one, the Studio is as it was, and the reason is said`
- 真的写满、只读、拔掉的磁盘：`full-disk.test.mjs` → `ST-602, O02: a full disk of the Studio costs nothing but what was being done`〔可能跳过〕；`full-disk-project.test.mjs` → `ST-602, O02: a full disk of the project, and one that is read-only or gone, cost nothing but what was being done`〔可能跳过〕；`lib/studio-full-disk.test.mjs` → `ST-602, O02: Studio's processes begin on a full disk, say so, and work again when there is room`〔可能跳过〕
- 损坏：`doctor.test.mjs` → `ST-602, O02, R02: a sound Studio is one line, also while others write, and no look leaves a trace. Each damage is found by its name, all else goes on, and doing what stands there puts it right or says what is lost`；`doctor-repairs.test.mjs` → `ST-602: what the store has lost comes back from a backup, and nothing else: shown first, not from another Studio, and not what is damaged there, too`
- 断网，也就是模型的地址没有人应：`packages/studio-adapter-pi/test/run.test.mjs` → `ACTUAL ST-605, O02: without a way to the model a run ends and says so, keeps what it had, and is tried again once there is one`（这次补的）
- 服务器出错、回答断在中间：`packages/studio-adapter-pi/test/run.test.mjs` → `ACTUAL ST-403: every request is counted, also a repeated one and a summary; a server that fails is said to have failed`
- 异常的事件：`context-events.test.mjs` → `ST-301: odd IDs and values survive storage, and no entry can keep a session out`；`packages/studio-adapter-pi/test/events.test.mjs` → `ST-006: damage records what is certain, and says what an append made uncertain`

没有测：断电。三项用真磁盘的测试在不能自己挂磁盘的 Linux 上跳过（要 root 或 CI）；GitHub 上和 macOS 上都运行。除了模型，Studio 不联网，没有别的网可断。

## 关键 gate

规范表格下面的那一段，一句一句。

| 规范说的 | 现在 |
|---|---|
| 确定性测试 mismatch 为 0 | 是 |
| 跨范围的泄漏为 0，限于测试覆盖的 | 是，不等于没有漏洞。哪些函数和命令要查，从导出的名字和命令表里数，漏一个就失败 |
| 必要的条件跳过却接受为 0 | 是，对条件；一条命令里面跳过的测试看不出（T04） |
| 受控的路径上，没有批准的危险操作为 0 | 是 |
| 适用的强制结束都恢复或明确阻断 | 是，对进程；断电没有试 |
| 两个项目的主流程可以重现 | 是，`npm run demo`，CI 每次都跑 |
| 性能：500 个资源、2,000 个发布、1 万个节点，记录硬件、p50/p95、内存 | 有一次记录，见 [status.md](status.md) 的 ST-605。规范没有给目标数，这里也不定 |
| 界面不被长的求解或索引堵住，有进度，能取消 | **只有一部分**，见下 |
| 固定 seed，保存失败的 seed | 固定在 `test/fixtures/seed.json`；失败时印在日志里，不另存文件 |
| 交付报告有命令、退出码、证据、没测的 | [acceptance.md](acceptance.md) |

证明：

- 确定性：`resolver.test.mjs` → `S02: the order of any list and of any key changes no byte of the answer`〔求解〕；`context-replay.test.mjs` → `ST-305, C09: the recorded plans come out the same, here and in another process that takes everything in another order`
- 泄漏：`context-access.test.mjs` → `ST-302: no function and no command is missing from the table`；`execution-access.test.mjs` → `ST-401: no function and no command is missing from the table`
- 没有批准的：`command-rules.test.mjs` → `ST-404: of many made-up commands none runs without a yes, but for the very checks`
- 堵住：求解是另外的进程，对话、任务、备份、体检也各有自己的进程，能取消：`lib/studio-context.test.mjs` → `when the page goes away it ends, also one that has not begun; and two run at once, no more`；`app/api/studio/select.test.mjs` → `a trial ends with its request, and adding does not`〔求解〕；`lib/studio-backup-job.test.mjs` → `ST-601: one at a time, with how far it is, and its end stays until the person has seen it`

没有证明的：资源库的检索、预览和应用就在 Pi Web 的服务进程里算，没有进度，应用不能取消；没有测试量过它们让别的请求等多久。
