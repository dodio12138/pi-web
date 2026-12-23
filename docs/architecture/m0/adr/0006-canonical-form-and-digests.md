# M0-ADR-0006 规范化与摘要

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；schemaVersion 1

## 问题

需要定下 JSON 如何规范化、四种摘要各覆盖什么，以及哪些变化不应影响摘要。

## 来源

规范第 5.2、9.1 节；RFC 8785 第 3.2 节与附录 B；`canonical.ts`、`digest.ts`。

## 决策

1. JSON 按 RFC 8785 规范化。遇到不是 JSON 的值一律报错：NaN、Infinity、`undefined`、函数、BigInt、孤立代理项、稀疏数组、Date 等类实例、访问器、不可枚举属性、符号键。嵌套上限 256 层。
2. 所有排序都用 UTF-16 码元顺序，与 RFC 8785 的键序相同，全协议只有一种顺序。
3. 摘要文本都是 `sha256:<64 位小写十六进制>`。TS 中是互不兼容的类型；运行时靠所在字段区分。

| 摘要 | 覆盖内容 |
|---|---|
| Blob | 原始字节 |
| Tree | `{schemaVersion, entries}`，条目按路径排序 |
| Revision | 整个 ResourceManifest，含未知扩展 |
| Lock | 下面白名单中的字段 |

4. Tree 条目：文件有 `path`、`blobDigest`、`sizeBytes`、`executable`；其他权限位不记录。空目录只有需要保留时才写目录条目；有内容的目录不能再写，否则同一棵树会有两个摘要。
5. Revision 中当作集合的列表先排序：`tags`、`dependencies`、`permissionsRequested`、环境的多值、`sourceFiles`、`derivedFrom`。`authors` 保留顺序，因为署名先后有含义。版本范围按原文计入，不改写成等价形式。
6. Lock 白名单：
   - 锁：`schemaVersion projectId inputDigest resolverVersion resolutionEnvironment instances roots`
   - 实例：`instanceId libraryId resourceId version revisionDigest dependencies`
   - 边：`targetInstanceId range type feature`
   - 根：`bindingId instanceId`

   白名单之外的内容（自身摘要、时间、主机路径）不影响摘要。读取锁文件时，未知字段仍会被拒绝。schema 新增字段而白名单没改时，测试失败。
7. `instanceId` 是 `{libraryId, resourceId, version, revisionDigest, namespace}` 规范化后的摘要，M0 的 `namespace` 是 `projectId`。
8. 摘要只标识内容，不是签名，也不是读取许可。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| Lock 字段 | 列出要排除的字段 | 新增的临时字段会悄悄进入摘要 |
| 树的顺序 | 按 UTF-8 字节 | 与 JCS 键序不同，实现者要记两种规则 |
| 区分摘要种类 | 文本加种类前缀 | 与规范第 5.1 节的格式不符 |

## 后果

其他语言的实现必须按 UTF-16 码元排序，不能用默认的字节序。

## 验证

`test/digest.test.mjs`：RFC 8785 的样例、键序和附录 B 全部数值；四种摘要与包外用 Python 算出的金标一致；重排不变、逐字段修改必变。RFC 数据为手工录入，用网页读取工具（由小模型比对）与 RFC 原文核对过，没有逐字节自动比对。没有跑作者公布的一亿个数值测试集。

## 何时重审

需要保留更多文件属性；同一项目要装同一资源的多个版本。
