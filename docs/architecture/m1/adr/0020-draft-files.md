# M1-ADR-0020 草稿的文件规则

- 状态：Accepted（主管审计，2026-12-24）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M1；schemaVersion 1

## 问题

规范第 7.1 节说发布工具从 `resource.yaml` 算出完整清单，但没有说：哪些文件进入树，`.git`、`.env` 这类文件怎么办，读取途中文件变了怎么办，每种资源的入口怎么检查。

## 来源

规范第 5.2、5.3、7.1、7.2 节；[M0-ADR-0006](../../m0/adr/0006-canonical-form-and-digests.md)、[0007](../../m0/adr/0007-safe-paths-and-strict-decoding.md)；`packages/studio-core/src/registry/draft-files.ts`、`draft.ts`。

## 决策

### 草稿清单

1. `resource.yaml` 就是一份 `ResourceManifest`，唯一的放宽是 `treeDigest` 可以不写。用现有 schema 检查，没有第二套。
2. 写了 `treeDigest` 就必须与算出的一致，否则拒绝。
3. 根目录的 `resource.yaml` 不进入树。它的含义已在清单中；放进去会让 YAML 的格式和注释改变摘要，写在里面的 `treeDigest` 也永远对不上。子目录中的同名文件是普通内容。
4. 输出的清单中，当作集合的列表已按摘要的顺序排好，所以清单的规范化字节的 SHA-256 就是 `revisionDigest`。

### 哪些文件进入树

| 文件 | 处理 | 规则名 |
|---|---|---|
| 普通文件，含 `.gitignore` 等点开头的 | 进入 | — |
| 空目录，含只剩下被排除文件的目录 | 记为目录条目，并警告：Git 不保存空目录 | `tree.emptyDirectory` |
| `.git`、`.hg`、`.svn`（文件或目录） | 排除并列出，不看里面 | `exclude.versionControl` |
| `.DS_Store`、`._*`、`Thumbs.db`、`desktop.ini` | 排除并列出 | `exclude.systemFile` |
| `.studio` | 排除并列出 | `exclude.studioState` |
| 根目录的 `resource.yaml` | 排除并列出 | `exclude.manifestSource` |
| 可能是密钥的文件 | **拒绝整个草稿** | `secret.fileName`、`secret.privateKey` |
| 符号链接、硬链接、管道、套接字、设备 | 拒绝 | `file.symlink`、`file.hardLink`、`file.special` |
| 带 setuid、setgid、sticky 的文件 | 拒绝 | `file.specialMode` |
| 路径不安全、大小写或 Unicode 冲突 | 拒绝，规则同 M0-ADR-0007 | `path.*` |

- 被排除的文件从不影响摘要，每一个都在结果的 `exclusions` 中。
- 密钥按名字判断：`.env` 及 `.env.*`（`.example`、`.sample`、`.template` 除外）、`.envrc`、`id_rsa` 一类、`.npmrc`、`.netrc`、`.ssh/`、`.aws/`、`*.p12` 等。另外查所有内容，包括 `resource.yaml`，出现 PEM 或 PGP 私钥开头就拒绝。
- 可执行位取文件所有者的执行位，其他权限位不记录。

### 限制

默认：20,000 个文件和目录，32 层，单个文件 1 GiB，合计 4 GiB，`resource.yaml` 1 MiB。调用方可以另设。先看大小再读内容。

### 读取

1. 只读，不跟随链接。文件用 `withFileInsideRoot` 打开，并打开 `refuseHardLinks`。
2. 先列出全部文件的状态（设备、inode、模式、链接数、大小、mtime、ctime），再逐个读，最后重新列一遍。前后有任何不同就返回 `PLAN_STALE`（`changed=files`，可重试），不返回结果。读取途中文件被换成链接或多出一个硬链接也是这个错误，重试后才列出 `file.symlink` 或 `file.hardLink`。所以得到的树在某一时刻确实整体存在过。
3. 有文件在 20 毫秒内刚改过时，先等 20 毫秒再列。有的文件系统 ctime 精度只有几毫秒，不等就可能看不出紧接着的修改。
4. 文件分块读取，内存不随文件大小增长。

### 按类型检查

只查规范表中写明的文件名：

| 类型 | 要求 |
|---|---|
| skill、bundle、workflow | 有一个入口是 `SKILL.md`、`bundle.yaml`、`workflow.yaml` |
| template | 有一个入口是 `template.yaml`，并且有 `files/` 目录 |
| knowledge | 至少一个入口，都指向文件 |
| asset | 至少一个入口，可以指向目录 |

入口的键名不检查，规范只有示例。不解析这些文件的内容，它们还没有 schema。

### 结果

所有问题一次给出：路径、规则名，`resource.yaml` 的问题另有字段位置或行列。警告与问题分开。未知许可、声明了许可但没有写明内容，都是警告。

结果中的路径只是草稿内的相对路径，可能含任意字符，显示前必须转义。公开的 `StudioError` 只有规则名，没有路径。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 密钥文件 | 排除并列出 | 列表容易被忽略；包可能正依赖这个文件，发布后才发现缺少 |
| 空目录 | 排除 | 模板可能需要它，丢掉就不符合实际文件 |
| 排除规则 | 读 `.gitignore`，或新设忽略文件 | 摘要会取决于另一个文件的语义；现在没有需要 |
| 读取途中有变化 | 自动重读 | 编辑器或构建程序可能一直在写；由调用方决定 |
| 一致性 | 先复制一份再读 | 复制过程同样会遇到变化，还要多占一倍空间 |

## 后果

- 误报时没有开关，只能改名、移走或删掉文件，例如真的需要发布 `.npmrc` 的模板。
- 私钥以外，只有带固定开头的访问令牌会被发现（[M5-ADR-0071](../../m5/adr/0071-what-stops-and-what-warns.md)，2026-12-27 加上）；别的密钥不会。
- 用 Git 克隆的草稿少了空目录，摘要会不同，所以有警告。
- 读取途中只改了扩展属性（例如 Spotlight）也会改变 ctime，会要求重试。

## 验证

`packages/studio-core/test/registry-draft.test.mjs`。金标由 `test/fixtures/registry/golden.py` 算出，不引用本包代码。只在 macOS 上运行。非 UTF-8 文件名的规则（`path.notUtf8`）在 macOS 上无法建出这种文件，**没有测试**。

通过内存映射修改文件时，ctime 可能延迟更新，两次列表看不出来。发布时存入的字节会重新核对摘要，所以不会存错，但校验结果可能混合了两个时刻。

## 何时重审

规范定下入口键名或 `template.yaml` 等文件的 schema；出现误报；支持 Windows。
