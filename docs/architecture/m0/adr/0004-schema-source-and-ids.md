# M0-ADR-0004 唯一 schema 来源与 ID

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；schemaVersion 1

## 问题

规范要求类型、JSON Schema 和运行时检查出自同一处（第 23.2 节），并要求统一 ID 前缀。规范第 5.1 节写 `studio_`，第 9.1 节示例用 `stu_` 开头的短 ID（C-01）。

## 来源

规范第 5.1、7.1、23.2 节；typebox 1.3.27 的 `Type`、`typebox/compile`、`typebox/schema`；`packages/studio-core/src/protocol/`。

## 决策

1. TypeBox 是唯一来源。TS 类型用 `Static` 推导；`protocol.v1.schema.json` 由脚本生成并提交，与源码不一致时测试失败。
2. JSON Schema 表达不了的检查（安全路径、SemVer、真实日期、跨字段规则）写在同一个 schema 定义上，并以 `x-studio-rules` 列在生成文件里。其他语言的实现除 schema 外还必须补上这些检查。
3. 每个对象都拒绝未知字段。只有 `extensions` 的值和事件 `payload` 是自由数据。
4. ID 是 `<前缀>_<UUID>`，UUID 为小写 v4 或 v7。前缀只列在 `ids.ts:ID_PREFIXES`：
   - 规范已有：`studio lib res prj bind task attempt ws ses branch run act art snap gen op`。
   - 本 ADR 补充：`rel`（发布记录）、`src`（来源）、`scope`、`grant`、`evt`（事件）。规范要求这些 ID，但没有给前缀。[M3-ADR-0041](../../m3/adr/0041-notes-and-search.md) 增加 `note`（标注）。
5. `studio_` 有效，`stu_` 无效。`act_` 定为操作者（人或 Agent）；规范没有解释它，操作另有 `op_`。
6. ResourceKey 的文本形式是 `libraryId/resourceId`。
7. 锁内的 `instanceId` 不是随机 ID，而是内容摘要，见 M0-ADR-0006。
8. 包内引用写成 `#protocol/ids.ts`，由 `package.json` 的 `imports` 映射。扩展名照样写出，Node 可直接运行。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 校验器 | 引入 AJV | `typebox/compile` 已够用；`typebox/schema` 能独立读取生成的 JSON，可作对照 |
| ID | 接受短 ID 或大写 UUID | 同一对象会有多种写法，短 ID 会相撞 |
| 包内引用 | 相对路径加 `.ts` | 根 `tsconfig.json` 没有 `allowImportingTsExtensions`，`tsc` 报 TS5097；改它超出本批范围 |

## 后果

- 新增 ID 种类必须改前缀表。
- `#protocol/*.ts` 的写法已由主管接受，`tsconfig.json` 保持不变。

## 验证

`test/protocol.test.mjs`（生成文件过期、生成文件与运行时对照、ID 正反例）、`test/types-check.ts`（由 `tsc` 检查类型互斥）、`test/boundary.test.mjs`。

## 何时重审

出现第二种语言的实现；规范为 `act_` 给出别的含义；TypeBox 大版本升级。
