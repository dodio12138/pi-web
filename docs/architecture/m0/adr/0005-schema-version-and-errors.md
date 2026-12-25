# M0-ADR-0005 版本、扩展与错误

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；schemaVersion 1

## 问题

需要定下遇到其他 schema 版本和未知扩展时怎么办，并把规范各节的错误名合成一套（C-04）。

## 来源

规范第 5.1、5.4、9.3、20、23.2、24 节；M0-ADR-0003；`version.ts`、`document.ts`、`errors.ts`。

## 决策

### 版本

先看版本，再看字段，所以新版本文档报“版本不支持”，而不是报它的新字段。

| 情况 | 读取 | 写回或执行 |
|---|---|---|
| 当前版本 | 可以 | 可以 |
| 旧版本，有迁移器 | 只在内存中得到迁移后的副本 | 先给用户看计划并确认 |
| 旧版本，没有迁移器 | 只能显示原文 | 不可以 |
| 新版本 | 只能显示原文 | 不可以 |
| 不是正整数 | 不可以，`INVALID_SCHEMA` | 不可以 |

第 3、4 行返回 `UNSUPPORTED_VERSION`。版本 1 是第一版，所以目前没有迁移器，代码里也只有判定规则。

### 扩展

1. 扩展名必须带命名空间：`org.example.tool` 或 `org.example.tool/notes`。
2. 扩展值中 `critical` 是保留成员，只能是布尔值。`critical: true` 且读取方不认识时返回 `UNSUPPORTED_CAPABILITY`。
3. 其他未知扩展原样保留，计入摘要，不参与任何行为。
4. 按规范第 7.1 节，只有 ResourceManifest 有 `extensions`。

### 错误

1. 错误是按 `code` 区分的联合类型，每个 code 有自己的公开 `details`。
2. 公开内容只有 code、说明、details、`redactedRefs` 和 `retryable`。校验问题只给位置和规则名，不回显原值。原始异常放在 `cause`，不进入 `toJSON()`。
3. `redactedRefs` 只说明隐去了什么、为什么；可带一个随机句柄，用来对应本地日志。
4. `NOT_FOUND_OR_DENIED` 的 details 必须为空，不透露对象是否存在。
5. 没有声明 `retryable` 表示没人保证重试安全。
6. 以下六种必须分开：`UNKNOWN`、`UNSUPPORTED_CAPABILITY`/`UNSUPPORTED_VERSION`、`UNSATISFIABLE`、`SOURCE_INCOMPLETE`、`PLAN_INVALID`、`CANCELLED`。求解超时是 `CANCELLED`（`reason=timeout`），读取来源超时是 `SOURCE_INCOMPLETE`。

规范中出现的全部名字：

| 规范中的名字 | 出处（节） | 采用的 code | 保留在 details 中的信息 | 说明 |
|---|---|---|---|---|
| `INVALID_SCHEMA` | 5.4 | `INVALID_SCHEMA` | — | 原样采用 |
| `UNSUPPORTED_VERSION` | 5.4 | `UNSUPPORTED_VERSION` | — | 原样采用 |
| `SOURCE_UNAVAILABLE` | 5.4 | `SOURCE_UNAVAILABLE` | — | 原样采用 |
| `METADATA_INCOMPLETE` | 5.4 | `SOURCE_INCOMPLETE` | `reason=metadata` | 元数据没读全，与来源没读全是同一结论：不能下判断 |
| `NOT_FOUND_OR_DENIED` | 5.4 | `NOT_FOUND_OR_DENIED` | — | 原样采用 |
| `IDENTITY_CONFLICT` | 5.4, 8.1, 9.3 | `IDENTITY_CONFLICT` | — | 原样采用 |
| `UNSATISFIABLE` | 5.4 | `UNSATISFIABLE` | — | 原样采用 |
| `PLAN_INVALID` | 5.4 | `PLAN_INVALID` | — | 原样采用 |
| `BUDGET_EXCEEDED` | 5.4 | `BUDGET_EXCEEDED` | — | 原样采用 |
| `PERMISSION_DENIED` | 5.4 | `PERMISSION_DENIED` | — | 原样采用 |
| `PLAN_STALE` | 5.4, 9.3 | `PLAN_STALE` | — | 原样采用。只有计划的摘要时没有 `changed`，见 [M2-ADR-0031](../../m2/adr/0031-projection-and-apply.md) |
| `DIRTY_CONFLICT` | 5.4 | `DIRTY_CONFLICT` | — | 原样采用 |
| `INTEGRITY_FAILED` | 5.4 | `INTEGRITY_FAILED` | — | 原样采用 |
| `RECOVERY_REQUIRED` | 5.4, 10.3 | `RECOVERY_REQUIRED` | — | 原样采用。`issues` 可以列出文件，见 [M2-ADR-0030](../../m2/adr/0030-file-transactions.md) |
| `RECONCILIATION_REQUIRED` | 5.4 | `RECONCILIATION_REQUIRED` | — | 原样采用 |
| `CANCELLED` | 5.4, 9.3, 29 | `CANCELLED` | — | 原样采用 |
| `UNSUPPORTED_CAPABILITY` | 5.4 | `UNSUPPORTED_CAPABILITY` | — | 原样采用 |
| `UNKNOWN` | 5.4 | `UNKNOWN` | — | 结果未知，绝不当作成功 |
| `IMMUTABLE_RELEASE` | 8.3 | `IDENTITY_CONFLICT` | `reason=immutableRelease` | 改写已发布版本就是同一身份对应不同内容 |
| `VERSION_UNSAT` | 9.3 | `UNSATISFIABLE` | `reason=version` | 无解的一种原因 |
| `ENVIRONMENT_UNSAT` | 9.3 | `UNSATISFIABLE` | `reason=environment` | 无解的一种原因 |
| `SOURCE_INCOMPLETE` | 9.2, 9.3 | `SOURCE_INCOMPLETE` | — | 第 5.4 节漏列，保留 |
| `MISSING_BLOB` | 9.3 | `SOURCE_UNAVAILABLE` | `reason=missingBlob` | 内容取不到，不是摘要不符 |
| `INVALID_MANIFEST` | 9.3 | `INVALID_SCHEMA` | `documentType` | 由 `documentType` 说明是哪种文档 |
| `CYCLE_UNSUPPORTED` | 9.3 | `UNSUPPORTED_CAPABILITY` | `capability=dependency.cycle` | 是“不支持”，不是“无解” |
| `UNSUPPORTED_CONSTRAINT` | 9.3 | `UNSUPPORTED_CAPABILITY` | `capability=dependency.conflict` | 是“不支持”，不是“无解” |
| `MOUNT_COLLISION` | 9.3 | `PLAN_INVALID` | `rule=mount.collision` | 计划自相矛盾 |
| `POLICY_DENIED` | 9.3 | `PERMISSION_DENIED` | `reason=policy` | 拒绝的一种原因 |
| `NEEDS_RECONCILIATION` | 20 | `RECONCILIATION_REQUIRED` | — | 同一状态的另一种写法 |
| `RESYNC_REQUIRED` | 24 | `RESYNC_REQUIRED` | — | 含义独立，保留 |
| `UNSAT` | 9.3, 29 | `UNSATISFIABLE` | — | 测试矩阵中的简写 |
| `INCOMPLETE` | 29 | `SOURCE_INCOMPLETE` | — | 测试矩阵中的简写 |

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 标记关键扩展 | 顶层加 `criticalExtensions` 列表 | 给规范的接口多加一个核心字段，列表还可能与扩展不同步 |
| 错误名 | 每个名字各留一个 code | 同一含义有多个 code，调用方容易漏判 |
| 取消与超时 | 归入 `UNKNOWN` | 取消是确定的结果 |

## 后果

- 作者若把 `critical` 用作别的含义，文档会被拒绝。这是有意的。
- 以后的模块不能自造 code；新增要改联合类型和本表。

## 验证

`test/protocol.test.mjs`：版本、扩展、公开内容，以及“规范全文中的错误名、代码中的表、本 ADR 的表三者一致”。

## 何时重审

出现 schemaVersion 2；规范新增错误名。
