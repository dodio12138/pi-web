# M1-ADR-0022 内容库的端口

- 状态：Accepted（主管审计，2026-12-24）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M1

## 问题

ST-101 要先存内容再写记录，但磁盘上的内容库属于 ST-102。需要定下两者之间的接口，并保证内容库出错时不会留下无效的发布。

## 来源

规范第 4.1、5.2 节第 6 条、8.1 节；`packages/studio-core/src/registry/content-store.ts`。

## 决策

```ts
interface ContentStore {
  has(ref: ContentRef): Promise<boolean>;
  put(ref: ContentRef, content: AsyncIterable<Uint8Array>): Promise<void>;
  read(ref: ContentRef | ContentLookup): AsyncIterable<Uint8Array>;
}
// ContentRef：kind（blob、tree、manifest）、digest、sizeBytes
// ContentLookup：kind、digest、maxBytes
```

1. 三类内容各有自己的空间，与规范的 `blobs/`、`trees/`、`manifests/` 对应。树和清单存规范化后的字节，它们的 SHA-256 就是 `treeDigest` 和 `revisionDigest`。
2. `put` 自己核对字节和长度。不符，或数据来源中途出错，都不能留下任何可见的内容；来源的错误要原样传出。重复存入同样的内容算成功。`put` 成功表示已经落盘。
3. 发布者不只相信内容库：
   - 读草稿时再算一次摘要，与校验时不同就返回 `PLAN_STALE`；
   - 写记录之前，把树、清单和全部文件读回来重新计算。`has` 只用来决定要不要存；读回时发现损坏，就再存一次、再核对一次。
4. 发布记录只有清单的摘要，没有大小，所以 `read` 也接受 `ContentLookup`（ST-103 增加）：只按摘要核对，超过 `maxBytes` 返回 `BUDGET_EXCEEDED`（`content.bytes`）。
5. 错误：没有内容是 `SOURCE_UNAVAILABLE`（`missingBlob`），内容损坏是 `INTEGRITY_FAILED`，空间不足是 `SOURCE_UNAVAILABLE`（`storageFull`）。
6. 合约测试是可重用的函数 `test/support/content-store-contract.mjs`，ST-102 用真正的内容库运行它。内存实现只在 `test/support/`，不导出。

## 候选

| 问题 | 放弃的方案 | 原因 |
|---|---|---|
| 确认内容已存 | 只问 `has` | 发现不了丢失、损坏或说谎的内容库 |
| `put` 的输入 | 给文件路径 | 内容库会自己打开文件，绕过安全路径检查 |
| 接口 | 现在就加删除、列举、保留 | GC 不在 ST-101 范围内 |

## 后果

- 每次发布都要把内容完整读回一遍，大素材会慢一倍左右。先保证正确。
- 已有但损坏的内容，重新发布时会从草稿再存一次，见 [M1-ADR-0023](0023-disk-content-store.md)。修不好才失败。
- `has` 为 true 表示可以跳过 `put`，所以内容必须与 `put` 之后一样持久。
- `read` 的分块在正常结束之前没有核对过。
- `read` 不检查授权。规范第 5.2 节要求按授权的引用读取，由外层的 `openRelease` 做到，见 [M1-ADR-0027](0027-projects-and-reading.md)。
- 合约测试无法检查 `put` 是否真的刷盘，磁盘实现另有测试。

## 验证

`packages/studio-core/test/registry-store.test.mjs`（内存实现通过合约）；`registry-publish.test.mjs` 中 10 种不可靠的内容库都不会产生发布记录。

## 何时重审

需要远程内容库或断点续传。
