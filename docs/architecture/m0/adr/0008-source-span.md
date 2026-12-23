# M0-ADR-0008 SourceSpan

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；schemaVersion 1

## 问题

规范第 5.3 节用 `sourceVersion` 加 `quoteHash`，第 15 章用 `sourceRevision`、没有 `quoteHash`，并另有可选的 `eventId`、`blobDigest`（C-02）。两处都没有说清偏移数的是哪些字节。

## 来源

规范第 5.3、15.1 节；`host-capabilities.md` 第 2、3 节；M0-ADR-0002；`spans.ts`。

## 决策

只有一种结构：

```text
target          { kind: "blob" }
             或 { kind: "sessionText", sessionId, entryId, blockIndex }
sourceRevision  sha256，被计数的全部字节
startByte       UTF-8 字节，含
endByte         UTF-8 字节，不含
quoteHash       sha256，被选中的字节
locator?        给人看的提示，不用于定位
```

1. **偏移数的是哪些字节**
   - `blob`：blob 的原始字节，含 BOM。
   - `sessionText`：该条目中一个文本块**解码后**文本的 UTF-8 字节。会话 JSONL 中的文本带 JSON 转义，所以不使用文件的原始字节。
2. `sourceRevision` 就是上述字节的 SHA-256。对 blob 它等于 BlobDigest；对文本块，会话文件继续追加时它不变。
3. `entryId` 是宿主持久化的条目 ID。`blockIndex` 是块在 `content` 数组中的位置，非文本块也计数；`content` 是单个字符串时为 0。
4. 起止都必须落在字符边界上，“字符”指一个 Unicode 码点。组合音标和 emoji 序列可以从中间引用。
5. 区间不能为空。文本含孤立代理项时没有对应的 UTF-8，拒绝，不替换。
6. 读取时依次核对 `sourceRevision`、边界、`quoteHash`。前后两项不符返回 `INTEGRITY_FAILED`。
7. 提供 UTF-16 偏移到字节偏移的转换，供 ContextScope 使用（C-03 中属于本任务的部分）。

| 规范字段 | 去向 |
|---|---|
| 5.3 `sourceVersion`、15 `sourceRevision` | 合为 `sourceRevision` |
| 5.3 `quoteHash` | 保留，必填 |
| 15 `blobDigest` | 去掉，与 `sourceRevision` 相同 |
| 15 `eventId` | 去掉，由 `target` 中的会话与条目 ID 代替；到 Studio 事件的映射由 adapter 保存 |
| 15 `locator` | 保留 |

## 候选

| 放弃的方案 | 原因 |
|---|---|
| 数会话文件的原始字节 | 会指向转义后的文本，引文与用户看到的不同 |
| `sourceRevision` 用整个会话文件的摘要 | 每追加一条消息，旧引用就全部失效 |
| 边界用字素簇 | 结果随 Unicode 版本变化，跨语言不一致 |

## 后果

- 压缩摘要、思考块和工具参数目前不能作为 `sessionText` 引用，需要时扩展 `target`。
- `sessionText` 只证明文本没变。它属于哪条分支由 adapter 判断。

## 验证

`test/spans.test.mjs`。真实 JSONL 导入属于 ST-006，尚未做。

## 何时重审

ST-006 需要引用文本块以外的内容。
