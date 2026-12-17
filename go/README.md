# zuno-sdk-go

## 只读目录权限

```go
client, err := zuno.LaunchAndConnect(ctx, zuno.LaunchOptions{
    Filesystem: &zuno.FilesystemPolicy{ReadRoots: []string{"/workspace/reference"}},
}, zuno.ConnectOptions{})
if err != nil { panic(err) }
defer client.Close()
session, err := client.CreateSession(ctx, zuno.CreateSessionOptions{
    Filesystem: &zuno.FilesystemPolicy{ReadRoots: []string{}}, // 拒绝全部读取
})
```

创建策略与 daemon 上限求交，`Filesystem == nil` 继承 daemon 上限，非 nil 的空 `ReadRoots` 拒绝全部读取（包括结构体零值）。配置后仅只读，不支持写目录。根目录必须为绝对路径。启动选项优先于 `Env["ZUNO_FILESYSTEM_POLICY"]`，创建前要求 `filesystem_policy` 能力，旧运行时明确报错。fork/transfer 保留策略。受限会话的 bridge 直连文件 API 暂返回 `unsupported`，不会退回 cwd 校验。

zuno harness API（协议 v1）的 Go SDK，用于在 Go 应用中连接、驱动 zuno 会话并消费事件流。

## 父目录 AGENTS.md

`ParentAgentsMD: true` 让新会话额外读取工作目录父级（向上到最近的 `.git` 目录）的 `AGENTS.md`，适合单仓里的子项目继承仓库根约定。它是会话级创建期覆盖，默认 `false`（只读当前目录）；旧运行时未宣告 `parent_agents_md` 能力时返回 `CodeUnsupported`。

## 安装

```bash
go get github.com/sohaha/zuno-sdk-go
```

## 运行要求

- Go 1.24+
- 支持 macOS、Linux、Windows；SDK 会在首次使用时按需下载并缓存对应的 zuno 运行时（`~/.zuno/sdk/`）
- 也可通过 `LaunchOptions.Binary` 指定本地可执行文件，或使用 `PATH` 中的 `zuno`

## 快速开始

### 嵌入私有实例（推荐）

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

### 连接已运行的 zuno

需要先启动 bridge：

```bash
zuno api-bridge
```

```go
client, err := zuno.Connect(ctx, zuno.ConnectOptions{})
if err != nil {
    // handle error
}
defer client.Close()
```

可通过 `ZUNO_API_SOCKET` 覆盖 API socket 路径。

## 命令执行沙盒

`LaunchAndConnect` / `Launch` 启动私有实例时可开启可选的 OS 级命令执行沙盒，限制 agent 生成的 shell 命令：写操作仅限工作目录/临时目录，拒绝读取 `~/.ssh`、`~/.aws`、`~/.gnupg` 等敏感目录，并可限制网络。默认关闭。

```go
client, err := zuno.LaunchAndConnect(ctx, zuno.LaunchOptions{
    BashSandbox: &zuno.BashSandboxOptions{
        Mode:         "enforce",
        Network:      zuno.BashSandboxNetworkAllowlist,
        AllowDomains: []string{"github.com", "crates.io", "*.rust-lang.org"},
    },
}, zuno.ConnectOptions{})
```

- `Mode`：`"off"`（默认）不启用；`"enforce"` 启用，后端不可用或策略非法时报错不执行（fail-closed）。
- `Network`：`BashSandboxNetworkAllowAll`（默认）不限制；`BashSandboxNetworkOff` 完全断网；`BashSandboxNetworkAllowlist` 仅允许通过本地代理访问 `AllowDomains` 中的域名。
- `AllowDomains`：`Network` 为 `allowlist` 时必填；支持 `example.com`、`.example.com`、`*.example.com`，匹配忽略端口。

选项会映射为 `ZUNO_BASH_SANDBOX`、`ZUNO_BASH_SANDBOX_NET`、`ZUNO_BASH_SANDBOX_ALLOW_DOMAINS` 环境变量，显式 `Env` 中的同名变量优先级更高。支持 macOS、Linux、Windows；Windows 下 `network = "allowlist"` 仍 fail-closed。只对私有实例生效，`Connect` 场景需在目标 zuno 的配置里启用。

## 事件流

```go
sub := client.SubscribeSession(session.SessionID)
defer sub.Close()

for {
    event, ok := sub.Next(ctx)
    if !ok {
        break
    }
    switch event.Kind {
    case "text_delta":
        fmt.Print(event.Str("text"))
    }
}
```

## 会话工具

```go
err := client.ConfigureTools(ctx, session.SessionID, zuno.SessionToolsOptions{
    Enabled: &[]string{"read", "agentgrep"},
    Custom: []zuno.Tool{{
        Name:        "lookup_ticket",
        Description: "在应用的工单库中查询工单",
        Parameters: map[string]any{
            "type": "object",
            "properties": map[string]any{
                "id": map[string]any{"type": "string"},
            },
            "required": []string{"id"},
        },
        Execute: func(ctx zuno.ToolContext, input map[string]any) (zuno.ToolResult, error) {
            return zuno.ToolResult{Output: "工单详情"}, nil
        },
    }},
})
```

## 结构化输出

```go
schema := map[string]any{
    "type": "object",
    "properties": map[string]any{
        "summary": map[string]any{"type": "string"},
    },
    "required": []string{"summary"},
}

res, err := zuno.RunStructured[map[string]any](ctx, client, session.SessionID, "总结改动",
    zuno.RunStructuredOptions{Schema: schema})
if err != nil {
    // handle error
}
fmt.Println(res.Data)
```

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `ZUNO_API_SOCKET` | 覆盖 harness API socket 路径 |
| `ZUNO_RUNTIME_DIR` | 覆盖运行时目录 |
| `ZUNO_HOME` | 用户 zuno home |
| `ZUNO_BINARY` | 指定 zuno 可执行文件 |
| `ZUNO_RELEASE_BASE` | 覆盖发布服务器基地址 |
| `ZUNO_VERSION` | 锁定下载的版本 |
| `ZUNO_BASH_SANDBOX` | 命令执行沙盒模式（`off` / `enforce`），等价于 `BashSandbox.Mode` |
| `ZUNO_BASH_SANDBOX_NET` | 沙盒网络策略（`allow_all` / `off` / `allowlist`），等价于 `BashSandbox.Network` |
| `ZUNO_BASH_SANDBOX_ALLOW_DOMAINS` | 逗号分隔的域名列表，`allowlist` 模式必填 |

## 开发

```bash
go test ./...
```
