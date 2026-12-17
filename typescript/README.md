# @sohaha/zuno-sdk

## 只读目录权限

```ts
const instance = await ZunoClient.launch({
  filesystem: { readRoots: ["/workspace/reference"] },
});
const session = await instance.createSession({
  filesystem: { readRoots: [] }, // 显式拒绝全部读取
});
```

创建策略与 daemon 上限求交，`filesystem` 省略时继承 daemon 上限，配置后只允许读取绝对目录，不能配置写目录。启动选项优先于 `env.ZUNO_FILESYSTEM_POLICY`，创建策略不能扩大 daemon 上限。创建前必须协商 `filesystem_policy` 能力，旧运行时会明确报错。fork/transfer 保留策略。受限会话的 bridge 直连文件 API 暂返回 `unsupported`，不会退回 cwd 校验绕过策略。

zuno harness API（协议 v1）的 TypeScript SDK，用于在 Node.js 应用中连接、驱动 zuno 会话并消费事件流。

## 安装

```bash
npm install @sohaha/zuno-sdk
```

预览版用 `preview` 标签安装：`npm install @sohaha/zuno-sdk@preview`。

## 运行要求

- Node.js 20+
- 支持 macOS、Linux、Windows；SDK 会在首次使用时按需下载并缓存对应的 zuno 运行时（`~/.zuno/sdk/`）
- 也可通过 `binary` 指定本地可执行文件，或使用 `PATH` 中的 `zuno`

## 快速开始

### 嵌入私有实例（推荐）

```ts
import { ZunoClient } from "@sohaha/zuno-sdk";

const client = await ZunoClient.launch({ workingDir: process.cwd() });
const session = await client.createSession(process.cwd());
const turn = await client.run(session.session_id, "src/ 目录下有哪些文件？", {
  autoApprove: true,
});

console.log(turn.text);
await client.close();
```

### 连接已运行的 zuno

需要先启动 bridge：

```bash
zuno api-bridge
```

```ts
import { ZunoClient } from "@sohaha/zuno-sdk";

const client = await ZunoClient.connect();
const session = await client.createSession(process.cwd());
const turn = await client.run(session.session_id, "hello");
console.log(turn.text);
client.close();
```

## 命令执行沙盒

`launch()` 启动私有实例时可开启可选的 OS 级命令执行沙盒，限制 agent 生成的 shell 命令：写操作仅限工作目录/临时目录，拒绝读取 `~/.ssh`、`~/.aws`、`~/.gnupg` 等敏感目录，并可限制网络。默认关闭。

```ts
const client = await ZunoClient.launch({
  bashSandbox: {
    mode: "enforce",
    network: "allowlist",
    allowDomains: ["github.com", "crates.io", "*.rust-lang.org"],
  },
});
```

- `mode`：`off`（默认）不启用；`enforce` 启用，后端不可用或策略非法时报错不执行（fail-closed）。
- `network`：`allow_all`（默认）不限制；`off` 完全断网；`allowlist` 仅允许通过本地代理访问 `allowDomains` 中的域名。
- `allowDomains`：`network = "allowlist"` 时必填；支持 `example.com`、`.example.com`、`*.example.com`，匹配忽略端口。

选项会映射为 `ZUNO_BASH_SANDBOX`、`ZUNO_BASH_SANDBOX_NET`、`ZUNO_BASH_SANDBOX_ALLOW_DOMAINS` 环境变量，显式 `env` 中的同名变量优先级更高。支持 macOS、Linux、Windows；Windows 下 `network = "allowlist"` 仍 fail-closed。只对 `launch()` 启动的私有实例生效，`connect()` 场景需在目标 zuno 的配置里启用。

## 事件流

```ts
await client.sendMessage(session.session_id, "hello");

for await (const event of client.events(session.session_id)) {
  if (event.ev === "text_delta") process.stdout.write(event.text);
  if (event.ev === "permission_request") {
    await client.respondToPermission(session.session_id, event.request_id, "allow");
  }
  if (event.ev === "turn_done") break;
}
```

## 常用能力

- **会话**：`createSession` / `listSessions` / `attachSession` / `deleteSession` / `renameSession`
  - `createSession({ systemPrompt: "你是项目维护者。" })` 替换基础身份层；`AGENTS.md`、技能目录/已激活技能、记忆、room/LSP 等模块仍按会话能力门控注入。
  - `createSession({ parentAgentsMD: true })` 额外读取工作目录父级（向上到最近的 `.git` 目录）的 `AGENTS.md`，方便单仓里的子项目拿到仓库根约定；会话级创建期覆盖，默认 `false`。旧运行时未声明 `parent_agents_md` 能力时返回 `unsupported`。
- **消息与回合**：`sendMessage` / `run` / `runStructured` / `cancel` / `softInterrupt`
- **模型与运行时**：`listModels` / `setModel` / `getRuntimeInfo` / `setReasoningEffort`
- **工具控制**：`configureTools` / `listTools`，支持按会话启用内建工具与注册自定义工具回调
- **文件与历史**：`readFile` / `findFiles` / `searchText` / `getHistory` / `peekSession` / `rewind`

## 结构化输出

```ts
const result = await client.runStructured<{ summary: string }>(
  session.session_id,
  "总结当前改动",
  {
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["summary"],
      properties: { summary: { type: "string" } },
    },
  },
);

console.log(result.data.summary);
```

## 错误码

所有失败都抛 `HarnessError`，`error.code` 是稳定的字符串常量。SDK 侧产生的码：

| 码 | 含义 |
| --- | --- |
| `busy` | 同一会话已有同类型请求在进行中（例如重复配置工具） |
| `connect_failed` | 无法建立到 harness 的连接（socket 不存在或被拒绝） |
| `disconnected` | 连接已关闭，或写入失败 |
| `handshake_failed` | 握手回复不符合协议 |
| `invalid_instance_home` | `zunoHome` 指向不安全或不可用的路径 |
| `invalid_request` | 调用参数不合法（例如 `maxRetries` 为负数） |
| `invalid_option` | 选项不合法，例如 `basePrompt` 为空白或与 `systemPrompt` 同时设置 |
| `startup_failed` | 私有实例启动失败或提前退出 |
| `startup_timeout` | 等待私有实例就绪超时 |
| `structured_output_invalid` | 结构化输出不是合法 JSON |
| `structured_schema_invalid` | 结构化输出不符合给定 JSON Schema |
| `unexpected_reply` | 收到的帧与期望类型不符 |
| `unknown_request` | 运行时不认识该请求（通常是协议或运行时版本过旧） |
| `unsupported` | 当前运行时或平台不支持该能力 |
| `zuno_not_found` | 找不到可用的 zuno 可执行文件 |

harness 服务端返回的码（`crates/zuno-harness-api` 的 `ErrorCode`）：

| 码 | 含义 |
| --- | --- |
| `invalid_request` | 请求载荷不合法 |
| `internal` | 服务端内部错误 |
| `unknown_session` | 会话 ID 不存在或已归档 |
| `unknown_request` | 服务端不认识该请求 |
| `unsupported_version` | 协议版本不受支持 |
| `dependency_unreachable` | 依赖的 daemon 未在监听（启动或重装） |
| `dependency_timeout` | 依赖 daemon 接受连接但未完成握手（重试或重启） |
| `unknown` | 前向兼容兜底，客户端应静默跳过 |

## 说明

- `launch()` 启动私有实例，`close()` 会停止该实例；`connect()` 连接本机已有 bridge。
- 私有实例默认继承用户的 provider 登录态；可通过 `inheritLogins: false` 关闭。跨运行保留会话可指定 `zunoHome`。
- 会话级工具配置为内存态：在重连、重启、恢复或 fork 后，发起新回合前需重新配置。
