# M2-ADR-0028 从目录生成草稿

- 状态：Accepted（主管审计，2026-12-24）
- 日期：2026-12-24
- 适用版本：Studio V1.0 / M2；schemaVersion 1

## 问题

M1 用真实 Skill 试用时，最麻烦的是手写 `resource.yaml` 和其中的 ID。要定下：哪些内容可以从目录得到，哪些必须问人，SKILL.md 的开头读不懂时怎么办。

## 来源

规范第 7.1 至 7.3 节；[M0-ADR-0007](../../m0/adr/0007-safe-paths-and-strict-decoding.md)；[M1-ADR-0020](../../m1/adr/0020-draft-files.md)、[0024](../../m1/adr/0024-approved-sources.md)；Pi 1.11.0 的 `dist/utils/frontmatter.js`；`packages/studio-core/src/registry/new-draft.ts`。

## 决策

**用目录写明的，问目录没有写的，不编造。** 选项优先于目录。

| 字段 | 来自 |
|---|---|
| `resourceId` | 新建 |
| `kind` | 根目录中的 `SKILL.md`、`template.yaml`、`bundle.yaml`、`workflow.yaml`；一个都没有或多于一个时要 `--kind` |
| `entrypoints` | 该类型的主入口，键名用类型名；`knowledge` 用已有的 `index.md`；否则要 `--entry` |
| `metadata.name` | SKILL.md 开头的 `name`，没有就用目录名 |
| `metadata.description` | SKILL.md 开头的 `description`，没有就要 `--description` |
| `slug` | 由名称得到，去掉重音（`Crème` 得到 `creme`）；得不到就由目录名得到（例如中文名称），再得不到就要 `--slug` |
| `version` | `1.0.0` |
| `license` | SKILL.md 开头的 `license` 原文；根目录恰好有一个 LICENSE、LICENCE 或 COPYING（可带 `.md`、`.txt`）时写上文件名。两样都没有就是 `unknown` |
| `tags`、`dependencies`、`permissionsRequested` | 空 |

1. 只新增 `resource.yaml`，一步到位，写入前按草稿的规则读回一遍。缺少的内容一次列全，此时不写任何东西。
2. 已有 `resource.yaml` 时一律是 `DIRTY_CONFLICT`，链接、目录、损坏的文件也一样。它的身份可能已在使用，所以没有强制覆盖的选项。
3. 写完之后命令行运行 `validateDraft`。入口在不在、文件能不能发布，只由它判断。校验中断时，输出仍说明文件已经写好。
4. 许可只抄原文，不解释，也不打开许可文件。
5. 不需要 Studio：草稿发布之前不属于任何 Studio。库的 ID 由 `source approve new` 产生。

### SKILL.md 的开头

开头从哪里到哪里，与 Pi 相同，因为加载 Skill 的是 Pi：去掉 BOM，换行统一，文件以 `---` 开始，到下一个以 `---` 开始的行为止。中间的内容用 `decodeYaml` 严格解码。读不懂就当作没有写，说明规则名和在 SKILL.md 中的行列；只有某个字段不合适时，只丢掉这个字段。

Pi 接受、这里不接受的：

- 不加引号、不同 YAML 程序会读成不同值的内容，例如 `2026-01-01`、`no`、`1:30`、空值。**任何字段**出现都算，包括这里不用的字段。
- 锚点、别名、标签、合并键，不是文字的键，`__proto__`，超出安全范围的整数。
- 开头不是有效的 UTF-8；SKILL.md 超过 1 MiB。
- 名称或许可超过 256 个字符，说明超过 4096 个字符，只含空白的字段。

SKILL.md 是链接、有第二个硬链接或没有权限读时，整个命令停止，不写任何东西。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 解码 | 用 Pi 的读法，或放宽 `decodeYaml` | 核心不依赖 Pi；同一段文字会有两种读法 |
| 解码失败 | 逐行找出 `name:` 和 `description:` | 又多一种读法，会得到 Pi 看不到的值 |
| 许可 | 从许可文件认出 MIT 等 | 认错了就是替作者作出许可声明 |
| 说明 | 取正文第一段 | 那是猜的，而检索正靠它 |

## 后果

- 一个不相干的日期没有加引号，也要自己写 `--description`。改好 SKILL.md 再运行更好。试过的 110 个真实 Skill 都没有遇到。
- 两个进程同时处理一个目录时，只有一个写成；它随后校验，可能看到另一个的临时文件，返回 `PLAN_STALE`（退出码 3），再校验一次即可。
- 写入途中被强制结束，会留下 `.resource.yaml.tmp-<uuid>`。它会出现在校验列出的文件里，要自己删除。
- 重做只能先删掉 `resource.yaml`，得到的是另一个资源。

## 验证

`packages/studio-core/test/registry-new-draft.test.mjs`、`registry-cli.test.mjs`：每个字段和每种拒绝，目录中其他文件不变，两个进程同时生成，恶意文字，从 `init` 到检索的完整流程。另用随机内容和 110 个真实 Skill 与 Pi 的读法对比，没有出现取值不同的情况。

## 何时重审

常见的 Skill 经常因为严格解码而要手写说明；规范定下入口键名；需要一次处理许多目录。
