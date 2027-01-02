# M6-ADR-0084 别人准备的项目和工作流

- 状态：Accepted
- 日期：2026-12-27
- 适用版本：Studio V1.0 / M6，ST-605；命令规则第 2 版，后来第 3 版（`COMMAND_POLICY`）；数据库和其他格式没有变

## 问题

没有参与开发的审查者证明：开始一个任务会运行 `.git/config` 里写着的程序；项目里带来的锁文件可以让较旧的 SQLite 删掉别处的文件；一个很长的检查命令能让任务的进程停住；别人写的文字在任务页上能藏住字符，检查那一行写的不一定是它运行的。

## 来源

规范第 11、14、23 节，验收 P03；[M2-ADR-0030](../../m2/adr/0030-file-transactions.md)、[M4-ADR-0050](../../m4/adr/0050-work-trees-and-snapshots.md)、[0056](../../m4/adr/0056-operations-and-approvals.md)、[0058](../../m4/adr/0058-after-a-command.md)、[0068](../../m4/adr/0068-a-process-for-tasks.md)。

## 决策

### Git

写文件的那一步自己也清空所有 filter，不靠前面的拒绝。拒绝照旧，但不再拿名字拼表达式：读出设置里有哪些 filter，逐字比较。Git 把“没有 filter”也写成 `set`、`unset`、`unspecified`；设置里真有叫这些名字的 filter 时分不清，就拒绝。

设置里能指定的程序，和每一处为什么不会运行：

| 程序 | 哪些命令会碰到 | 怎样挡住 |
|---|---|---|
| hook 文件夹、文件监视 | 全部 | 每次都带 `core.hooksPath=/dev/null`、`core.fsmonitor=false` |
| 写在设置里的 hook（较新的 Git） | 建和删工作树、`reset`、`branch -D`、`update-ref`、`read-tree`、`update-index` | 每次都带 `hook.<事件>.enabled=false`，三种事件。这台机器的 Git 2.50 没有这种 hook，按 Git 的文档写 |
| filter | `status`、`reset`、`update-index`、`checkout-index`、`merge-tree` | `withoutFilters()`；`reset` 是这次补上的。其余命令不转换文件 |
| textconv、外部 diff | `diff-tree -p`、`diff --no-index` | `--no-textconv --no-ext-diff`。只列名字的 `diff-tree` 不用它们 |
| 合并程序 | `merge-tree` | 每一个都换成 `false`，算冲突 |
| 签名程序 | `commit-tree` | `--no-gpg-sign`；不用会验证签名的 `log`、`show` |
| ssh、凭据、`ext::`、远程助手、缺的对象去下载 | 没有联网的命令 | `GIT_ALLOW_PROTOCOL=none`、`GIT_NO_LAZY_FETCH=1`、`GIT_TERMINAL_PROMPT=0` |
| 分页、编辑器、别名 | 没有 | 输出不是终端；没有要编辑的；别名盖不住 Git 自己的命令 |

找 hook 文件夹的那一次 `rev-parse` 不带第一行的设置，它不读索引，也不运行什么。人自己粘贴的 `git merge` 不在内。

### 锁文件

Studio 的锁是空文件，旁边从来没有别的。所以打开以前先看：不是空的，或旁边有 `-journal`、`-wal`、`-shm`，就不打开。给人一句话：这不是 Studio 做的，看一看，移走。不替人移，也不删。`isLocked()` 对这样的文件答“没有人拿着”，因为拿锁的人也会先被拒绝。两个正常的写者互不影响：它们都不会留下旁边的文件。项目的文件夹里没有别的数据库会被打开。

### 命令

1. 找标记的表达式不再有“中间随便什么”。先找前一个词，再在同一条命令里找后一个，两边都只往前走一遍。认出来的和以前一样，用 40 万条随机命令比过。表达式换了写法，所以规则是第 2 版。
2. 任务的检查命令和模型的一样，最长 16 KB，在读和保存任务的地方拒绝。**已经存着的更长的照样能看、能运行**，下次修改时才要改短；做成工作流以后，别的项目不能用。
3. **规则第 3 版（2027-01-02）：** Godot 自己的 `res://`、`user://`、`uid://` 不再算联网，否则约定好的检查每次都要问。只认这三个完整的词，前面是开头、空白或 `=`、`(`、`,`、`[`；前面是别的，就可能是另一种地址的结尾，仍算联网。同一条命令里有真的地址，照样算。交接里“每次会问人”的那句话跟着变，所以交接是第 4 版。已经开始的运行用它开始时的那一套；旧的收据、回答和运行各自记着当时的摘要，不重算。
4. 看工作流和别的提问一样有时限。发布没有：那是人的决定。

### 文字

别人可能写过的文字，到页面以前都经过 `seen()`。任务的回答里有两份：`words` 给人看，`content` 给表单，否则保存时会把编号写进去。命令和它的文件夹用更严的 `shownText()`，形近的字母也看得出。几个字符组成的 emoji 保持原样。

检查那一行：描述和命令说的不是一回事时，两样都写。在表单里改了命令，旧的描述就不留。

## 候选

| 放弃的方案 | 原因 |
|---|---|
| 把别人的锁文件移到一边，自己接着做 | 项目里的东西是人的；而且这种情况本来就该让人知道 |
| 限制选项的个数，让原来的表达式不会太慢 | 多写几个选项就躲过去 |
| 存着的长命令在升级时拒绝 | 会让人已有的任务打不开 |

## 后果

- 设置里真有名叫 `unspecified` 的 filter 时，这个仓库的任务都不能开始。
- 体检不提别人的锁文件，应用和开始任务时才说。
- 对话视图里模型说的话和对话本身一样显示，没有经过 `seen()`。

## 验证

`execution-trees.test.mjs`、`project-lock.test.mjs`、`command-rules.test.mjs`、`task-content.test.mjs`；`lib/studio-seen.test.mjs`、`lib/studio-tasks.test.mjs`；`app/api/studio/workflow.test.mjs`；`components/studio/` 的 `studio-tasks`、`task-form`、`task-choice`。设置里的 hook 要在较新的 Git 上才真的试到。

## 何时重审

Git 多了能写在设置里的程序；多了一处打开项目里的文件当数据库的地方；`COMMAND_POLICY` 的表达式再改。
