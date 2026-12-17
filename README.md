# zuno-sdk

## 只读目录权限

创建会话可传 `filesystem` 与 daemon 上限求交，进一步收紧权限，显式空目录列表拒绝全部读取。启动私有实例可设置 daemon 上限。配置策略后只有只读访问，不支持 `write_roots` 或其他未知字段。所有根目录必须为绝对路径。
SDK 在带策略创建前检查 `filesystem_policy` 能力，旧运行时不支持则报错，不会静默忽略。bridge 仅在 daemon 明确支持后宣告该能力。
私有实例将策略写为 `ZUNO_FILESYSTEM_POLICY={"read_roots":[]}`，显式选项优先于额外环境变量。父子 fork/transfer 的有效策略由 daemon 保留，不能扩大 daemon 上限。
受限会话暂不支持 bridge 的 `read_file`、`find_files`、`search_text`、`file_status` 直连文件接口，会返回 `unsupported`。请改用 daemon 的受限文件工具。

面向 zuno harness API（协议 v1）的 SDK 集合，用于在应用中连接、驱动 zuno 会话并消费事件流。

本目录包含两个独立语言包：

| 语言 | 目录 | 包/模块 |
| --- | --- | --- |
| TypeScript / Node.js | [`typescript/`](./typescript/) | `@sohaha/zuno-sdk` |
| Go | [`go/`](./go/) | `github.com/sohaha/zuno-sdk-go` |

## 创建会话时替换基础身份提示词

`systemPrompt`（Go：`SystemPrompt`，协议：`system_prompt`）替换基础身份层（默认身份提示词）。替换后仍会按会话能力门控继续注入 `AGENTS.md`、技能目录/已激活技能、记忆、room/LSP 等模块。省略则沿用默认身份层。

```ts
const session = await client.createSession({ systemPrompt: "你是项目维护者。" });
```

```go
prompt := "你是项目维护者。"
session, err := client.CreateSession(ctx, zuno.CreateSessionOptions{SystemPrompt: &prompt})
```

## 创建会话时读取父目录 AGENTS.md

`parentAgentsMD`（Go：`ParentAgentsMD`，协议：`parent_agents_md`）让新会话额外读取工作目录父级目录的 `AGENTS.md`。向上查找只走到最近的 `.git` 目录（含该目录），所以单仓（monorepo）里嵌套的子项目能拿到仓库根的工作约定，而仓库之外的 `AGENTS.md` 不会被带进来。父目录约定排在项目自身约定之前，并与 `~/AGENTS.md` 按真实路径去重。

```ts
const session = await client.createSession({ workingDir: "/repo/crates/api", parentAgentsMD: true });
```

```go
session, err := client.CreateSession(ctx, zuno.CreateSessionOptions{
    WorkingDir:     "/repo/crates/api",
    ParentAgentsMD: true,
})
```

该选项是会话级创建期覆盖，不写全局配置，会随会话持久化以便恢复。省略或传 `false` 时保持原有行为，只读取工作目录自身的 `AGENTS.md`。运行时未声明 `parent_agents_md` 能力时 SDK 返回 `unsupported`，不会发送创建请求。

## 接入方式

- **嵌入私有实例（推荐）**：启动独立的 zuno 实例，拥有独立状态、会话与连接生命周期，适合集成到应用中。
  - TypeScript：`ZunoClient.launch(...)`
  - Go：`zuno.LaunchAndConnect(...)`
- **连接已运行的 zuno**：附着到本机已有 bridge，共享其活跃会话，适合插件或状态面板等场景。使用前先启动：

```bash
zuno api-bridge
```

## 快速开始

### TypeScript

```bash
npm install @sohaha/zuno-sdk
```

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

详见 [`typescript/README.md`](./typescript/README.md)。

### Go

```bash
go get github.com/sohaha/zuno-sdk-go
```

```go
client, err := zuno.LaunchAndConnect(ctx, zuno.LaunchOptions{
    WorkingDir: ".",
}, zuno.ConnectOptions{ClientName: "my-app/1.0"})
if err != nil {
    // handle error
}
defer client.Close()

session, _ := client.CreateSession(ctx, zuno.CreateSessionOptions{WorkingDir: "."})
turn, _ := client.Run(ctx, session.SessionID, "src/ 目录下有哪些文件？",
    zuno.RunOptions{AutoApprove: true})
fmt.Println(turn.FinalText)
```

详见 [`go/README.md`](./go/README.md)。

## 命令执行沙盒

启动私有实例时可开启可选的 OS 级命令执行沙盒，限制 agent 生成的 shell 命令：写操作仅限工作目录/临时目录，拒绝读取 `~/.ssh`、`~/.aws`、`~/.gnupg` 等敏感目录，并可限制网络。默认关闭（`off`），行为与历史一致。

| 选项 | TypeScript | Go | 说明 |
| --- | --- | --- | --- |
| 模式 | `bashSandbox.mode` | `BashSandbox.Mode` | `off`（默认）不启用；`enforce` 启用，后端不可用或策略非法时报错不执行（fail-closed） |
| 网络 | `bashSandbox.network` | `BashSandbox.Network` | `allow_all`（默认）不限制；`off` 完全断网；`allowlist` 仅允许 `allowDomains` 中的域名 |
| 域名 | `bashSandbox.allowDomains` | `BashSandbox.AllowDomains` | `network = allowlist` 时必填，支持 `example.com`、`.example.com`、`*.example.com`，匹配忽略端口 |

SDK 会把选项映射为 `ZUNO_BASH_SANDBOX`、`ZUNO_BASH_SANDBOX_NET`、`ZUNO_BASH_SANDBOX_ALLOW_DOMAINS` 环境变量；显式传入的 `env` / `Env` 中同名变量优先。平台支持：macOS（sandbox-exec）、Linux（landlock + seccomp）、Windows（AppContainer + Job Object）；Windows 下 `network = allowlist` 仍 fail-closed。

该选项只对 SDK 启动的私有实例生效；`connect` 到已有 zuno 时需在目标 zuno 的 `config.toml` 或环境变量里配置。

```ts
const client = await ZunoClient.launch({
  bashSandbox: {
    mode: "enforce",
    network: "allowlist",
    allowDomains: ["github.com", "crates.io"],
  },
});
```

```go
client, err := zuno.LaunchAndConnect(ctx, zuno.LaunchOptions{
	BashSandbox: &zuno.BashSandboxOptions{
		Mode:         "enforce",
		Network:      zuno.BashSandboxNetworkAllowlist,
		AllowDomains: []string{"github.com", "crates.io"},
	},
}, zuno.ConnectOptions{})
```

## 说明

- SDK 可按需下载并缓存对应平台的 zuno 运行时，也支持指定本地可执行文件或使用 `PATH` 中的 `zuno`。
- 私有实例默认可继承用户的 provider 登录态；如需隔离，请按各语言 SDK 的选项关闭继承并自行提供凭据。
- 各语言包的详细 API、事件与示例请分别参考对应子目录 README。
