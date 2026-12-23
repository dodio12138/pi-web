# M0-ADR-0013 dependencies 表的主键

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；解决 C-05

## 问题

规范第 8.3 节的主键是 `dependency_id`，第 23.1 节是 `releaseId + ord`。

## 来源

规范第 5.2、8.3、23.1 节；M0-ADR-0006 第 5 条；`proof/registry.ts`。

## 决策

主键是 `(from_revision, ord)`。

1. 依赖写在 revision 的内容里，由 `revisionDigest` 确定，所以属于 revision，不属于发布记录。
2. `ord` 是依赖按规范化形式排序后的位置，与计算 `revisionDigest` 时的顺序相同，不是清单中的书写顺序。
3. `target_resource_key` 不设外键，因为目标来源可能还没读取；另建索引，用来查询“谁依赖它”。

## 候选

| 方案 | 放弃的原因 |
|---|---|
| `dependency_id` | 依赖没有自己的 ID。随机生成的话，每次重建索引都不同 |
| `releaseId + ord` | 索引可能先读到 revision，后读到发布记录；`ord` 也没有定义顺序 |
| `from_revision + 目标` | 同一目标可以合法地有两条约束 |

## 后果

依赖没有可长期引用的 ID。要指明某条依赖，用 revision 摘要加内容。规范第 8.3、23.1 节应在下次修订时统一。

## 验证

`test/storage-search.test.mjs` 的 C-05 一项：同一目标多条约束、清单顺序颠倒、重建两次，得到相同的行。

## 何时重审

依赖需要独立的生命周期或批注。
