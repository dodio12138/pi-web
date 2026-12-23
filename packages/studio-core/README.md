# studio-core

Studio 的协议层：schema、ID、摘要、安全路径、严格解码、来源引用。不认识任何宿主，不读配置，不访问网络。

M0 阶段，还没有接入 Pi Web。设计理由见 `docs/architecture/m0/adr/` 的 0004 至 0009。

## 用法

```ts
// 仓库没有启用 workspaces，应用内用 "@/packages/studio-core/src/index.ts"。
import { parseYamlDocument, assertLockClosure, lockDigest, StudioError } from "studio-core";

const lock = parseYamlDocument("ProjectLock", bytes); // 版本、结构、规则
assertLockClosure(lock, manifest);                    // 闭包完整
lockDigest(lock);                                     // sha256:…
```

出错时抛 `StudioError`。给外部看的内容只用 `error.toPublic()`；`error.cause` 只进本地日志。

## 模块（`src/protocol/`）

| 文件 | 内容 |
|---|---|
| `document.ts` | 读取任何协议文档的入口 |
| `decode.ts` | 严格 YAML / JSON |
| `canonical.ts`、`digest.ts` | RFC 8785 与四种摘要 |
| `ids.ts`、`version.ts`、`errors.ts`、`flags.ts` | ID 前缀、schema 版本、错误码、功能开关 |
| `path.ts`、`fs-path.ts` | 路径文本检查、真实目录检查 |
| `spans.ts` | SourceSpan |
| `manifest.ts`、`project.ts`、`lock.ts` | 资源与发布、项目与锁、闭包检查 |
| `scope.ts`、`access.ts`、`events.ts` | 作用域与授权、事件 |
| `schema/` | 公共字段与生成的 JSON Schema |

## 开发

```bash
npm test          # 在本目录；根目录的 npm test 也会运行这些测试
npm run generate  # 改了 schema 后更新 protocol.v1.schema.json
```

- 源码由 Node 直接运行，只能用可擦除的 TypeScript 语法。
- 包内引用写 `#protocol/<文件>.ts`。只能引用 Node 内置模块、typebox、semver、js-yaml；`test/boundary.test.mjs` 会检查。
- `test/fixtures/canonical/digests.json` 是在包外算出的金标，不要用本包的输出去更新它。
