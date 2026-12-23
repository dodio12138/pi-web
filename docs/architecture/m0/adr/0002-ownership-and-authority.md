# M0-ADR-0002 数据归属与权威来源

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；Pi Web 0.15.0；Pi SDK 1.5.0；Pi Book Atlas 0.1.0

## 问题

Pi 会话、Atlas 知识库、Git 和 Studio 会描述同一批内容。每类数据只能有一个权威，Studio 不能复制 Atlas 的图，也不能成为原生会话的第二个来源。

## 来源

- 规范第 4.3、15、30 章；`Architecture_Decisions.md` 009、018。
- `sdk/session-manager.js:loadEntriesFromFile`、`packages/pi-book-atlas/src/core/store.ts:AtlasStore`、`lib/project-identity.ts:projectIdentityKey`。
- 实测见 `host-capabilities.md` 第 2、3、9 节。

## 归属

| 数据 | 权威 | Studio 可以存 | Studio 不可以 |
|---|---|---|---|
| Pi 会话与分支 | 原生 JSONL，由 Pi 写 | 会话 ID、条目 ID、原始字节摘要、字节区间、可重建索引 | 写入、迁移、补换行 |
| 会话界面状态（置顶、归档） | Pi Web | 不存 | 读作项目归属 |
| 知识图 | Atlas 库 | 对象 ID、revision、内容摘要 | 复制节点和关系、直接改文件 |
| 代码历史 | Git | 提交与 tree ID | 另建版本历史 |
| 项目信任 | Pi 的 `trust.json` | 读取时的状态 | 当作 Studio 授权 |
| Studio/Project 意图、锁、发布记录、授权、任务 | Studio（M1 以后） | 全部 | 写进 Pi 设置或会话 |
| 全文与向量索引 | 派生数据 | 可删可重建 | 当作唯一副本 |
| 密钥 | 系统钥匙串或 Pi 的认证存储 | 只存引用 | 存明文 |

## 候选

| 问题 | 采用 | 放弃的主要方案 |
|---|---|---|
| 读会话 | adapter 读取字节，用公开解析器解析 | 调用 `openSessionManager`：会改写无换行、旧版和空文件 |
| 事件身份 | 会话 ID + 持久化条目 ID | SSE 帧：没有 ID，重连会重复，delta 会丢 |
| Atlas | 保存引用，读取用导出包或宿主已打开的实例 | 导入成 Studio 图：两份数据会不一致，也违反任务边界 |
| 项目归属 | 用户确认的显式映射，否则为“未归类” | 按路径或名称自动归并：移动目录会错，同名会混 |

## 决策

1. 分支引用由会话 ID 与叶子条目 ID 组成。Studio 的 `branchId` 是自己分配的 ID，映射到这一组合。
2. 导入时记录整个文件的 SHA-256。之后文件变长且前缀摘要一致，视为追加；前缀变化则标为来源过期，不自动重写引用。
3. M0 只接受 v3 会话，其他版本返回 `UNSUPPORTED_VERSION`，不迁移。v1 没有条目 ID，迁移时随机生成；v2 已有 ID，但没有 fixture 验证，先一并拒绝。
4. adapter 逐行校验，不依赖 SDK 解析器报错（它会静默跳过坏行）。末行不完整的会话标为 `incomplete`，只使用完整条目；中间行损坏、`parentId` 缺失、重复条目 ID 或父链成环时，受影响的分支返回 `INTEGRITY_FAILED`，不返回截断的历史。
5. 不自动导入历史，只处理用户选中的会话。
6. 关闭或卸载 Studio 后，Pi 会话、Atlas 库和 Git 仓库都能照常使用。

补充（Proposed，待审计）：分支命名改用第一个条目，并改为自行解析，见 [ADR-0016](0016-read-only-session-import.md)。

## 后果

- 引用的内容可能已被用户删除或修改，界面要能显示“来源不可用”。
- 找不到显式映射的会话不会自动出现在项目中，需要用户操作一次。
- Studio 备份不包含 Pi 会话与 Atlas 库，必须在备份说明里写明。

## 验证

- 已有证据：分支隔离、打开会写文件、自行解析不写文件、v1 ID 不稳定（P-H01、P-H01b、探针 3）。
- 待补：ST-006 用正式 fixture 断言导入前后文件字节与修改时间不变，并覆盖追加、前缀变化、不完整末行、中间行损坏和断开的父链。Atlas 引用映射尚未实现或测试。

## 何时重审

SDK 提供真正的只读打开；SSE 增加事件 ID；Atlas 增加字节级来源或只读接口。
