# M0-ADR-0019 宿主能力报告与影子观察

- 状态：Accepted（主管审计 2026-12-23；M0 验收时由用户最终确认）
- 日期：2026-12-23
- 适用版本：Studio V1.0 / M0；Pi SDK 1.5.0；2026-12-23 起为 1.11.0，见“重审记录”
- 相关：[M0-ADR-0003](0003-feature-flags.md)、[host-capabilities.md](../host-capabilities.md)

## 问题

能力表只在文档里，程序不能用它做判断；升级 Pi 后也不会自动失效。

## 来源

规范第 13、15、29 节；`packages/studio-adapter-pi/src/capabilities.ts`、`host.ts`；`packages/studio-core/src/protocol/host.ts`。

## 决策

1. `HostCapabilities` 成为协议的一部分，八个字段都必填。默认值 `NO_HOST_CAPABILITIES` 全为“没有”。
2. adapter 只为实际跑过测试的 SDK 版本给出更高的值，按版本号精确匹配。其他版本、其他会话格式一律用默认值。
3. 报告的是**本 adapter** 的能力，不是 Pi 的上限。1.5.0 的值与 host-capabilities.md 第 10 节的“M0 值”相同：历史为 `tree`，压缩为 `observe`，可读分支，其余都没有。每个受限的值附带原因。
4. `contextApply`、`strictExecution` 由 studio-core 锁住，任何请求都打不开。工具拦截、上下文替换、压缩替换没有实现。

   | 禁用 | 原因 |
   |---|---|
   | 上下文替换 | 处理器出错时发送完整历史；后注册的扩展还能改写；压缩请求不经过钩子 |
   | 工具拦截 | 用户的 `!` 命令、终端、不加载扩展的会话都不经过它 |
   | 压缩替换 | 会写原生会话；出错时退回 Pi 自己的压缩 |

5. 影子只有两件事，都不请求模型：
   - `shadowContext`：从文件用 SDK 公开的 `buildSessionProjection` 算出下一次会带上的消息。
   - `requestObserver`：只用公开的 `before_provider_request`，只交出请求体的摘要和长度，不返回任何值，自身错误不影响请求。`contextShadow` 未生效时返回 `null`，不注册任何东西。
6. 即使有观察器，`requestObservation` 仍报 `none`：看不到压缩请求，也不能保证是最后一个处理器。

## 候选

| 放弃的方案 | 原因 |
|---|---|
| 按版本范围（`^1.5.0`）放行 | 小版本有没有改变行为，只有跑过测试才知道 |
| 启动时现场探测 | 会执行扩展钩子，且证明不了没有绕过路径 |
| 把请求正文交给监听者 | 对象可被修改，也会多一份敏感内容 |

## 后果

- 升级 Pi 后，能力全部降为“没有”，`capabilities.test.mjs` 失败，提醒重跑。
- 观察器写好了但没有接入运行中的 Pi Web。接入需要改 `lib/rpc-manager.ts`，属于 M1，须先由用户决定。

## 验证

`capabilities.test.mjs`；`pi-host.test.mjs`：观察器开与关时，三次请求（含一次工具调用）逐字节相同且数量相同，监听者抛错、拒绝或一直不完成时也一样；禁用各项的原因都有断言。只在 `openai-completions` 协议上实测。

## 重审记录

2026-12-23，合并上游后 Pi SDK 升到 1.11.0。能力表先按设计降为“没有”，测试失败；重跑全部测试后，把已证明的版本由 1.5.0 换成 1.11.0，能力值与决策都不变。1.5.0 不再列入，因为仓库里已没有可供测试的 1.5.0。证据见 host-capabilities.md 第 12 节。

## 何时重审

升级 Pi；SDK 提供出错即停止的钩子，或让压缩请求也经过钩子。
