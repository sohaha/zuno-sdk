/**
 * 启动私有 zuno 实例。
 *
 * `ZunoClient.connect()` 附着到机器上已在运行的 zuno——这对自动化
 * *你自己的* zuno 的工具（编辑器插件、仪表盘）是合适的，对其他场景
 * 则不然。把 zuno 嵌入为 agent 引擎的应用需要自己的实例：自己的会话、
 * 自己的状态，以及不会意外干扰用户正在进行的会话。
 *
 * `launch()` 提供一个实例。它在专用的 `ZUNO_HOME` 和运行时目录下
 * 启动私有 daemon 和 bridge，并在 `close()` 时将其关闭。
 */

import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { HarnessError } from "../utils/harness-error.js"
import { ensureZunoBinary, platformBinaryPackage } from "./binary-installer.js"
import {
  readDaemonPidSync,
  removeInstanceHome,
  stopInstanceDaemon,
  waitForDaemonPid,
} from "./instance-runtime.js"

// 测试按名字从这里导入生命周期原语；拆分后保留 re-export。
export { removeInstanceHome, readDaemonPidSync, stopInstanceDaemon, waitForDaemonPid }

/**
 * 继承登录态时从用户的 zuno home 继承的文件。
 *
 * 有意*不*包含：`auth-refresh-state.json` 和 `auth-validation.json`，
 * 它们是历史认证失败的派生记录。复制它们会把另一个 zuno 的坏日子带进来，
 * 过期的 `rejected_refresh_fingerprint` 会让新实例即使拿着可用的凭据
 * 也拒绝尝试刷新。
 */
const CREDENTIAL_FILES = [
  "auth.json",
  "openai-auth.json",
  "antigravity_oauth.json",
  "gemini_oauth.json",
  "google_oauth.json",
  "google_credentials.json",
]

/**
 * 可选继承的用户配置文件。
 * 默认不复制：config.toml 可能包含不适合临时实例的本机配置。
 * 显式开启 inheritConfig 时才复制。
 */
const CONFIG_CREDENTIAL_FILE = "config.toml"

/**
 * socket 路径上是否已经有活着的监听者。
 *
 * 只做一次 connect：能连上就是活的（哪怕对方随后就关），ECONNREFUSED /
 * ENOENT 就是残留。这里不能用 stat 判断，socket 文件在进程死后依然存在。
 */
function hasLiveListener(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath)
    const done = (alive: boolean) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(alive)
    }
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
    socket.setTimeout(500, () => done(false))
  })
}

/**
 * bridge 单实例锁的路径，与 Rust 侧 `api_socket.with_extension("lock")` 对齐。
 */
function lockPathOf(socketPath: string): string {
  const cut = socketPath.lastIndexOf(".")
  return cut === -1 ? `${socketPath}.lock` : `${socketPath.slice(0, cut)}.lock`
}

/**
 * 锁文件里没有 pid 时（老 bridge），等多久再认定监听者是自己的子进程。
 *
 * 抢锁失败的一方在 flock 之前就退出了，而赢家要到拿到锁之后才 bind，
 * 所以「socket 上有监听者」出现时，输家通常已经退出。这个窗口留够一次
 * 慢启动的余量即可；有 pid 的锁文件走不到这里。
 */
const LEGACY_OWNER_SETTLE_MS = 300

/**
 * 抢锁失败的 bridge 退出后，给赢家 bind 留的落地窗口。
 *
 * 输家先于赢家 bind 退出，两者相差几毫秒到几百毫秒（慢盘上更久）。这段
 * 时间里的「socket 上还没人监听」不能当成启动失败。
 */
const ATTACH_AFTER_EXIT_MS = 3000

/**
 * 必须与用户的 home *共享*而非复制的凭据。
 *
 * OAuth refresh token 会轮转：兑换一次就会签发新的并使旧的失效。
 * 两个 home 各持同一 token 的副本就会互相打架，后刷新的那个会被登出。
 * 副本自己也会过期，因为它持有的 access token 几小时就失效，而实例
 * 可能运行数天。共享文件让一组凭据只保留一份轮转记录，这也正是
 * token 本身所假设的。
 */
const SHARED_FILES = new Set(CREDENTIAL_FILES)

/**
 * zuno 查找*其他*工具凭据的位置，相对于 `$HOME`。
 *
 * zuno 可以复用已有 CLI 的 OAuth 存储来登录，因此大量真实用户根本没有
 * 可用的 `~/.zuno/auth.json`：可用的凭据在 `~/.claude/` 或
 * `~/.config/github-copilot/` 下的文件里。在 `ZUNO_HOME` 下这些查找
 * 被沙箱化到 `$ZUNO_HOME/external/`，所以只继承 `auth.json` 的实例
 * 会悄无声息地没有凭据，在第一个回合就失败。链接这些可识别的凭据文件
 * 让继承名副其实，又不会整个暴露任一目录。
 */
/**
 * zuno 自己的配置目录，相对于平台配置根目录。
 *
 * `app_config_dir()` 是 provider env 文件所在处（`anthropic.env`、
 * zuno 订阅用的 `n.env`），`ZUNO_HOME` 会把它重定向到
 * `$ZUNO_HOME/config/zuno`。它很容易被漏掉，因为它根本不在 `~/.zuno`
 * 之下；而漏掉它不是小问题：在一台可用凭据是 zuno 订阅的机器上，
 * `auth.json` 里只有一个过期的 OAuth token，实例继承的恰好是那个
 * 不可用的凭据，而可用的一个都没拿到。
 */
const APP_CONFIG_DIRNAME = "zuno"

const EXTERNAL_CREDENTIAL_FILES = [
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".gemini/oauth_creds.json",
  ".cursor/auth.json",
  ".config/cursor/auth.json",
  "AppData/Roaming/Cursor/auth.json",
  ".config/Cursor/User/globalStorage/state.vscdb",
  ".config/cursor/User/globalStorage/state.vscdb",
  "Library/Application Support/Cursor/User/globalStorage/state.vscdb",
  "Library/Application Support/cursor/User/globalStorage/state.vscdb",
  "AppData/Roaming/Cursor/User/globalStorage/state.vscdb",
  "AppData/Roaming/cursor/User/globalStorage/state.vscdb",
  ".config/github-copilot/hosts.json",
  ".config/github-copilot/apps.json",
  ".copilot/config.json",
  ".hermes/auth.json",
  ".pi/agent/auth.json",
  ".zpi/agent/auth.json",
  ".openclaw/agent/auth.json",
  ".openclaw/credentials/oauth.json",
  ".local/share/opencode/auth.json",
]

/** 确保实例根目录下的某个目录不含符号链接层级。 */
function ensureInstanceDirectory(root: string, relative: string): string {
  if (path.isAbsolute(relative) || relative.split(/[\\/]+/u).includes("..")) {
    throw new HarnessError("invalid_instance_home", `实例路径不安全：${relative}`)
  }

  let current = root
  for (const part of relative.split(/[\\/]+/u).filter(Boolean)) {
    current = path.join(current, part)
    try {
      const stats = fs.lstatSync(current)
      if (stats.isSymbolicLink()) {
        // 迁移旧版 SDK 链接了整个凭据目录的 home。unlinkSync 只移除链接
        // 本身，绝不会动到它的目标。
        fs.unlinkSync(current)
        fs.mkdirSync(current, { mode: 0o700 })
      } else if (!stats.isDirectory()) {
        throw new HarnessError(
          "invalid_instance_home",
          `实例凭据路径不是目录：${current}`,
        )
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      fs.mkdirSync(current, { mode: 0o700 })
    }
  }
  return current
}

/** 把实例内的一个相对路径替换为指向单个凭据文件的链接。 */
function linkCredentialFile(source: string, root: string, relative: string): boolean {
  let sourceStats
  try {
    sourceStats = fs.statSync(source)
  } catch {
    return false
  }
  if (!sourceStats.isFile()) return false

  const parent = ensureInstanceDirectory(root, path.dirname(relative))
  const destination = path.join(parent, path.basename(relative))
  try {
    fs.unlinkSync(destination)
  } catch {
    // 不存在，这是常见情况。
  }
  fs.symlinkSync(source, destination)
  return true
}

export type WakeMode = "internal" | "external"

import { filesystemPolicyWire } from "../protocol/filesystem-policy.js"

/** 命令执行沙盒网络策略。 */
export type BashSandboxNetwork = "allow_all" | "off" | "allowlist"

/** 命令执行沙盒配置（默认关闭）。 */
export interface BashSandboxOptions {
  /** `off`（默认）不启用；`enforce` 启用并在后端不可用时 fail-closed。 */
  mode?: "off" | "enforce"
  /** 网络策略。 */
  network?: BashSandboxNetwork
  /** `network="allowlist"` 时允许的域名（支持 `example.com` / `.example.com` / `*.example.com`）。 */
  allowDomains?: string[]
}

export interface LaunchOptions {
  /** daemon 只读目录上限，优先于 env 中的策略，空列表拒绝全部。 */
  filesystem?: import("../protocol/filesystem-policy.js").FilesystemPolicy
  /**
   * 存放实例状态（会话、日志、凭据）的目录。
   *
   * 默认为新建的临时目录，`close()` 时移除。
   * 传固定路径可跨运行保留会话。
   */
  zunoHome?: string
  /** 此实例中创建的会话的工作目录。 */
  workingDir?: string
  /**
   * 与实例共享用户的 provider 登录态。默认 `true`。
   *
   * 没有凭据的新实例无法访问任何模型，所以默认是可用的那个。
   * 但这也意味着嵌入的应用会消耗用户的 provider 配额，
   * 传 `false` 可空启动并自行提供凭据。
   */
  inheritLogins?: boolean
  /**
   * 复制用户 `~/.zuno/config.toml` 到实例 home。默认 `false`。
   *
   * `config.toml` 可能包含本机路径、代理或其他不适合临时实例的配置，
   * 因此默认不复制；需要复用用户配置时显式开启。
   */
  inheritConfig?: boolean
  /** zuno 二进制路径。默认为 npm 自带的运行时，其次是 `PATH` 上的 `zuno`。 */
  binary?: string
  /**
   * 启动前是否检查并下载最新版 zuno。默认 `"never"`。
   *
   * `"latest"` 会比对 `latest.json` 与本地缓存版本，不同则下载替换后再启动。
   * 仅影响 SDK 管理的缓存二进制；显式 `binary` 或 `ZUNO_BINARY` 不受影响。
   * 私有实例仍以 `--no-update` 启动，不会在运行中途自行换二进制。
   */
  binaryUpdate?: "never" | "latest"
  /**
   * 未显式配置 binary 时，是否优先使用 PATH 上可用的全局 zuno。
   * 默认 `false`；开启后优先使用系统全局 zuno。显式 `binary` 或 `ZUNO_BINARY` 仍保持最高优先级。
   */
  preferGlobalBinary?: boolean
  /** 传给实例的额外环境变量。 */
  env?: Record<string, string>
  /**
   * 此实例中新建会话默认使用的模型 id（或 `[<前缀>:]<模型>` 规格）。
   * 透传为实例的 `ZUNO_MODEL`；单个 `createSession({ model })` 优先。
   */
  model?: string
  /**
   * 派生 swarm worker 的默认模型，除非每次派生时单独覆盖。
   * 用 `inherit` 表示沿用协调者的模型和鉴权路由。此设置优先于
   * `env.ZUNO_SWARM_MODEL`。
   */
  swarmModel?: string
  /**
   * bash 命令执行沙盒（默认关闭）。会映射到 `ZUNO_BASH_SANDBOX*` 环境变量。
   * 显式 `env` 中的同名变量优先级更高。
   */
  bashSandbox?: BashSandboxOptions
  /**
   * 由谁执行自主唤醒请求。此运维级设置优先于 `env.ZUNO_WAKE_MODE`。
   */
  wakeMode?: WakeMode
  /** 等待 socket 出现的毫秒数。默认 30000。 */
  startupTimeoutMs?: number
  /** 把实例的 stderr 转发到本进程。默认 false。 */
  inheritStderr?: boolean
  /**
   * `close()` 移除临时实例 home 的毫秒数。
   *
   * 关闭前已启动的后台工作可能在 daemon 被要求停止后仍写入数秒，
   * 在删除之后又重建目录。默认 30000；调用方宁可泄漏也不想等可以调低。
   */
  cleanupTimeoutMs?: number
}

/** 一个运行中的私有 zuno 实例。 */
export interface LaunchedInstance {
  /** 要连接的 API socket 路径。 */
  socketPath: string
  /** 实例的 `ZUNO_HOME`。 */
  zunoHome: string
  /** 停止实例并清理它创建的一切。 */
  shutdown(): Promise<void>
}

/** 本进程启动的实例：`process` 一定在，`shutdown()` 会停掉它。 */
export interface OwnedInstance extends LaunchedInstance {
  kind: "owned"
  process: ChildProcess
}

/**
 * 附着到既有实例：bridge 不是本进程启动的，也不归本进程管。
 *
 * `shutdown()` 是空操作：同一个 home 上的其他会话还在用它。
 */
export interface AttachedInstance extends LaunchedInstance {
  kind: "attached"
}

export type Instance = OwnedInstance | AttachedInstance

/** 解析用户真实的 zuno home，忽略实例级覆盖。 */
export function userZunoHome(): string {
  return process.env.ZUNO_HOME ?? path.join(os.homedir(), ".zuno")
}

/** 用户的 zuno 配置目录，与 `storage::app_config_dir` 对应。 */
export function userAppConfigDir(): string {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", APP_CONFIG_DIRNAME)
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming")
    return path.join(appData, APP_CONFIG_DIRNAME)
  }
  const xdg = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config")
  return path.join(xdg, APP_CONFIG_DIRNAME)
}

/**
 * 把用户的 provider 登录态交给启动的实例。
 *
 * 凭据文件用符号链接共享，token 轮转才能保持一致（见 {@link SHARED_FILES}）；
 * 其他文件复制，让实例可以修改自己的配置而不动用户的。副本仅属主可访问。
 *
 * 返回实际继承到的名字列表，让调用方能区分"什么都没继承"和"继承到了东西"。
 */
export function inheritCredentials(fromHome: string, toHome: string, inheritConfig = false): string[] {
  fs.mkdirSync(toHome, { recursive: true, mode: 0o700 })
  const toStats = fs.lstatSync(toHome)
  if (toStats.isSymbolicLink() || !toStats.isDirectory()) {
    throw new HarnessError(
      "invalid_instance_home",
      `实例 home 必须是真实目录，不能是链接或文件：${toHome}`,
    )
  }
  if (
    fs.existsSync(fromHome) &&
    fs.realpathSync(fromHome) === fs.realpathSync(toHome)
  ) {
    throw new HarnessError(
      "invalid_instance_home",
      "实例 home 必须与用户的 zuno home 不同",
    )
  }

  const inherited: string[] = []
  for (const name of CREDENTIAL_FILES) {
    const source = path.join(fromHome, name)
    if (!fs.existsSync(source)) continue
    const destination = path.join(toHome, name)
    if (SHARED_FILES.has(name)) {
      // 复用的 `zunoHome` 里已有这些链接，而 symlinkSync 遇到 EEXIST
      // 会抛错而不是替换。重新链接还能修正上一次运行留下的过期链接，
      // 所以选择替换而不是跳过。
      linkCredentialFile(source, toHome, name)
    } else {
      fs.copyFileSync(source, destination)
      fs.chmodSync(destination, 0o600)
    }
    inherited.push(name)
  }

  if (inheritConfig) {
    const source = path.join(fromHome, CONFIG_CREDENTIAL_FILE)
    if (fs.existsSync(source)) {
      const destination = path.join(toHome, CONFIG_CREDENTIAL_FILE)
      fs.copyFileSync(source, destination)
      fs.chmodSync(destination, 0o600)
      inherited.push(CONFIG_CREDENTIAL_FILE)
    }
  }

  // zuno 的 provider env 文件在它的平台配置目录里，`ZUNO_HOME` 会把它
  // 移到 `$ZUNO_HOME/config/zuno`。只链接 env 文件：缓存和用量数据
  // 不是凭据，必须保持实例私有。最重要的是永远不要链接目录本身——
  // 有缺陷的递归清理可能顺着目录链接删掉用户的文件；文件链接最多
  // 只能删掉实例侧的那一个路径。
  const userConfig = userAppConfigDir()
  try {
    for (const entry of fs.readdirSync(userConfig, { withFileTypes: true })) {
      if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith(".env")) continue
      const relative = `config/${APP_CONFIG_DIRNAME}/${entry.name}`
      if (linkCredentialFile(path.join(userConfig, entry.name), toHome, relative)) {
        inherited.push(relative)
      }
    }
  } catch {
    // 没有应用配置目录是全新安装的正常状态。
  }

  // 其他 CLI 的凭据存储，zuno 直接读取它们，`ZUNO_HOME` 会把它们
  // 重定向到 `$ZUNO_HOME/external/`。只共享确切的凭据文件。链接整个
  // 目录会同时暴露转录记录、配置和这些工具未来新增的任何内容。
  for (const relative of EXTERNAL_CREDENTIAL_FILES) {
    const source = path.join(os.homedir(), relative)
    const instanceRelative = path.join("external", relative)
    if (linkCredentialFile(source, toHome, instanceRelative)) {
      inherited.push(`external/${relative}`)
    }
  }

  // OpenClaw 当前的存储是按 agent 划分的。枚举一层 agent ID，
  // 然后只链接它的加载器认得的两个凭据文件名。
  const openclawAgents = path.join(os.homedir(), ".openclaw", "agents")
  try {
    for (const agent of fs.readdirSync(openclawAgents, { withFileTypes: true })) {
      if (!agent.isDirectory()) continue
      for (const name of ["auth-profiles.json", "auth.json"]) {
        const relative = path.join(".openclaw", "agents", agent.name, "agent", name)
        if (
          linkCredentialFile(
            path.join(os.homedir(), relative),
            toHome,
            path.join("external", relative),
          )
        ) {
          inherited.push(`external/${relative}`)
        }
      }
    }
  } catch {
    // OpenClaw 是可选的。
  }
  return inherited
}

export async function waitForDaemonPidForTest(
  zunoHome: string,
  runtimeDir: string,
  timeoutMs?: number,
): Promise<number | undefined> {
  return waitForDaemonPid(zunoHome, runtimeDir, timeoutMs)
}

export function removeInstanceHomeForTest(home: string): void {
  removeInstanceHome(home)
}

/**
 * 启动私有 zuno 实例，待其 API socket 开始接受连接后返回。
 */
export async function launchInstance(options: LaunchOptions = {}): Promise<Instance> {
  const binary = options.binary ?? (await ensureZunoBinary({
    binaryUpdate: options.binaryUpdate,
    preferGlobalBinary: options.preferGlobalBinary,
  }))
  const ephemeral = options.zunoHome === undefined
  const zunoHome =
    options.zunoHome ??
    fs.mkdtempSync(path.join(os.tmpdir(), "zuno-sdk-instance-"))
  fs.mkdirSync(zunoHome, { recursive: true, mode: 0o700 })

  // 运行时目录放 socket。把它放在实例 home 内部正是实例"私有"的原因：
  // daemon 把 socket 绑在这里而不是共享的 $XDG_RUNTIME_DIR，启动的实例
  // 和用户自己的 zuno 就不可能冲突或互相发现。
  const runtimeDir = path.join(zunoHome, "run")
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
  const socketPath = path.join(runtimeDir, "zuno-api.sock")

  // 复用的 `zunoHome` 里可能还留着上一次运行的 socket 文件。启动循环
  // 等的是 API socket *出现*，残留的 socket 会让 launch() 对着一个
  // 没人监听的路径立即返回，然后第一个请求就以 ECONNREFUSED 失败。
  //
  // 但**不能在这里删**：探测和 unlink 之间有窗口，并发启动时另一个
  // launch 可能刚好在这个窗口里 bind 成功，删掉它会让那个 bridge 的
  // 客户端全部失联（实测：两个 bridge 同时监听同一个路径，客户端随机
  // 连上不同代，daemon 往无人读取的连接写历史，30s 写超时后断连）。
  //
  // 清理交给 bridge 自己做：它在 flock 内先拿锁再 unlink，那个顺序是
  // 原子的。这里只负责判断“已有实例就附着”。
  if (await hasLiveListener(socketPath)) {
    return {
      socketPath,
      zunoHome,
      kind: "attached",
      // 不杀 bridge：它可能是别的会话正在用的那个。
      shutdown: async () => {},
    }
  }

  if (options.inheritLogins ?? true) {
    inheritCredentials(userZunoHome(), zunoHome, options.inheritConfig ?? false)
  }

  const child = spawn(
    binary,
    ["--no-update", "api-bridge", "--api-socket", socketPath],
    {
      cwd: options.workingDir ?? process.cwd(),
      env: {
        ...process.env,
        ZUNO_HOME: zunoHome,
        ZUNO_RUNTIME_DIR: runtimeDir,
        ZUNO_API_SOCKET: socketPath,
        ZUNO_SOCKET: path.join(runtimeDir, "zuno.sock"),
        // 私有子进程必须保持在启动它的二进制版本上。
        ZUNO_NO_AUTO_UPDATE: "1",
        ...options.env,
        ...(options.model === undefined || options.model.trim() === ""
          ? {}
          : { ZUNO_MODEL: options.model }),
        ...(options.filesystem === undefined ? {} : {
          ZUNO_FILESYSTEM_POLICY: JSON.stringify(filesystemPolicyWire(options.filesystem)),
        }),
        ...(options.swarmModel === undefined
          ? {}
          : { ZUNO_SWARM_MODEL: options.swarmModel }),
        ...(options.wakeMode === undefined ? {} : { ZUNO_WAKE_MODE: options.wakeMode }),
        ...(options.bashSandbox?.mode === undefined
          ? {}
          : { ZUNO_BASH_SANDBOX: options.bashSandbox.mode }),
        ...(options.bashSandbox?.network === undefined
          ? {}
          : { ZUNO_BASH_SANDBOX_NET: options.bashSandbox.network }),
        ...(options.bashSandbox?.allowDomains && options.bashSandbox.allowDomains.length > 0
          ? { ZUNO_BASH_SANDBOX_ALLOW_DOMAINS: options.bashSandbox.allowDomains.join(",") }
          : {}),
      },
      stdio: ["ignore", "ignore", options.inheritStderr ? "inherit" : "pipe"],
      detached: false,
    },
  )

  // 保留 stderr 的末尾：启动失败时原因就在里面，只有一句"超时"会把
  // 调用方引向错误的方向。
  let stderr = ""
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000)
  })

  let exited: { code: number | null; signal: string | null } | undefined
  child.once("exit", (code, signal) => {
    exited = { code, signal }
  })

  // spawn 失败（zuno 未安装，这是最常见的首次运行问题）会在子进程上
  // 发出 "error"。Node 把没有监听者的 "error" 当作 child_process 深处
  // 抛出的致命异常，没有这段代码调用方根本捕获不到：进程带着一条
  // 裸 ENOENT 栈死掉，而不是被告知去安装 zuno。
  let spawnError: NodeJS.ErrnoException | undefined
  child.once("error", (error: NodeJS.ErrnoException) => {
    spawnError = error
    exited = { code: null, signal: null }
  })


  const shutdown = async (): Promise<void> => {
    // 从未启动成功的 spawn 没有 daemon 可停、也没什么可等。在这里跑
    // 完整的 shutdown 会把整个时间预算花在和一个不存在的 daemon 通信上，
    // 而本该负责清理的错误路径反而把实例 home 留了下来。
    if (spawnError) {
      if (ephemeral) removeInstanceHome(zunoHome)
      return
    }

    // 先停 daemon，*再*停 bridge，顺序不能反。
    //
    // 实例的 daemon 是 bridge 拉起的独立进程，杀掉 bridge 并不能停掉它：
    // 它会继续运行、继续往实例 home 写会话和缓存，活得比 close() 还久。
    // 要通过它自己的 socket 请它停止，而 daemon 一旦开始关闭，那个
    // socket 就消失了，所以如果在 bridge 死掉之后才做这件事，就会撞上
    // `server stop` 报"no running server found"的窗口，daemon 就此泄漏。
    await stopInstanceDaemon(zunoHome, runtimeDir)

    if (exited === undefined) {
      child.kill("SIGTERM")
      // 给它一点时间自行收场，再上强手段。
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL")
          resolve()
        }, 3000)
        timer.unref?.()
        child.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }

    if (ephemeral) {
      // 即使 daemon 已被要求停止，它先前启动的工作也可能在第一次删除
      // 之后才落盘：会话搜索索引器要写一个几 MB 的文件，那个写入几秒后
      // 才完成，会在一次成功的删除之后重建目录。所以删一次、看到为空
      // 什么都证明不了。要求 home 在一个安定窗口内保持不存在，并且
      // 重试足够久以耗过一次缓慢的刷写。
      const deadline = Date.now() + (options.cleanupTimeoutMs ?? 30_000)
      while (Date.now() < deadline) {
        removeInstanceHome(zunoHome)
        await new Promise((resolve) => setTimeout(resolve, 250))
        if (fs.existsSync(zunoHome)) continue
        await new Promise((resolve) => setTimeout(resolve, 750))
        if (!fs.existsSync(zunoHome)) return
      }
      // 超时了。泄漏一个临时目录远比 close() 永不返回问题小，
      // 但不应该悄无声息。
      if (fs.existsSync(zunoHome)) {
        process.emitWarning(
          `zuno 实例 home 仍有写入，无法移除：${zunoHome}`,
        )
      }
    }
  }

  // 消费方崩溃、或者干脆忘了 close()，否则 daemon 会永远跑下去：
  // 嵌入 zuno 的服务每重启一次就累积一个实例，每个都占着一个临时
  // 目录和一条模型连接。Node 在正常退出和未捕获异常后都会运行 "exit"
  // 处理器，除 SIGKILL 之外都能覆盖。
  const reapOnExit = () => {
    try {
      if (exited === undefined) child.kill("SIGTERM")
    } catch {
      // 已经退出了。
    }
    // daemon 调了 setsid()，自己是会话组长，任何瞄着 bridge 的信号都
    // 到不了它。只杀 bridge 正是这个处理器要防的泄漏。
    const pid = readDaemonPidSync(zunoHome, runtimeDir)
    if (pid !== undefined) {
      // 用 SIGKILL 而不是 SIGTERM：exit 处理器不能 await，没机会等
      // 优雅关闭；被 SIGTERM 的 daemon 在本进程消失时可能还在刷写，
      // 把下面正要删除的目录又建回来。
      try {
        // 负 pid：daemon 是进程组组长，辅助子进程一起带走。
        process.kill(-pid, "SIGKILL")
      } catch {
        try {
          process.kill(pid, "SIGKILL")
        } catch {
          // 已经退出了。
        }
      }
    }

    // 把 home 也删掉。只回收 daemon 的话每次崩溃还是会留下一个临时
    // 目录，对会重启的服务来说只是换了一种资源的无界增长。
    if (ephemeral) {
      try {
        removeInstanceHome(zunoHome)
      } catch {
        // 尽力而为：exit 处理器绝不能抛异常。
      }
    }
  }
  process.once("exit", reapOnExit)

  // 附着到 socket 上活着的那个实例。
  //
  // 不杀 bridge、不删 home、不停 daemon：它可能是别的会话正在用的那个。
  const attach = (): Instance => {
    process.removeListener("exit", reapOnExit)
    return {
      socketPath,
      zunoHome,
      kind: "attached",
      // 不杀 bridge：它可能是别的会话正在用的那个。
      shutdown: async () => {},
    }
  }

  // 有人在这条 socket 上服务吗？有就说明实例已经可用，不管它是不是我们起的。
  const attachIfServing = async (): Promise<Instance | undefined> =>
    (await hasLiveListener(socketPath)) ? attach() : undefined

  /**
   * 子进程退出后，等它那个落地窗口再决定附着还是失败。
   *
   * 抢锁失败的输家是先退出的那个，赢家要到拿到锁之后才 bind。两者的先后
   * 不固定，在慢盘上可能差出几百毫秒：只探一次会把「赢家还没 bind」当
   * 「没人服务」，进而走失败路径去停别人的 daemon。
   *
   * 退出码 0 是抢锁失败的那个信号（bridge 打印一行后正常退出），按满窗口
   * 等；其它退出码当成真故障，只给一次探测（别人的 bridge 可能已经起来了）。
   */
  const attachAfterExit = async (code: number | null): Promise<Instance | undefined> => {
    const until = Date.now() + (code === 0 ? ATTACH_AFTER_EXIT_MS : 0)
    for (;;) {
      const serving = await attachIfServing()
      if (serving) return serving
      if (Date.now() >= until) return undefined
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  // 谁在监听这条 socket？
  //
  // bridge 拿到 flock 后会把 pid 写进锁文件，所以这里能直接读出持有者。
  // 只按「子进程还活着」判断不够：并发启动时赢家 bind 和输家退出只差几
  // 毫秒，认错了会在 shutdown 时停掉别人的 daemon。
  const ownerPidOf = (): number | undefined => {
    try {
      const pid = Number.parseInt(fs.readFileSync(lockPathOf(socketPath), "utf8").trim(), 10)
      return Number.isFinite(pid) && pid > 0 ? pid : undefined
    } catch {
      // 老 bridge 不写 pid（锁文件可能是空的）：交给下面的兜底判断。
      return undefined
    }
  }

  // 实例在别人手里吗？锁文件写着另一个进程的 pid，就说明这个 home 上的
  // bridge 与 daemon 不归本进程，失败路径不能去停它。
  const ownedByOther = (): boolean => {
    const owner = ownerPidOf()
    return owner !== undefined && owner !== child.pid
  }

  /**
   * 启动失败时要停掉的东西：只有本进程拉起的那份。
   *
   * `shutdown()` 里的 `stopInstanceDaemon` 按 home 里的 daemon pid 发信号，
   * 不区分谁起的。失败路径上直接调它，会把别人的 daemon 连同别人的会话
   * 一起停掉——这正是本次要消灭的那类抖动。
   */
  const stopOwnedOnly = async (): Promise<void> => {
    process.removeListener("exit", reapOnExit)
    if (ownedByOther()) return
    await shutdown()
  }

  const owned = (): Instance => ({
    socketPath,
    zunoHome,
    kind: "owned",
    process: child,
    shutdown: async () => {
      process.removeListener("exit", reapOnExit)
      await shutdown()
    },
  })

  const deadline = Date.now() + (options.startupTimeoutMs ?? 30_000)
  while (Date.now() < deadline) {
    if (spawnError) {
      // 子进程根本没起来，但并发启动的另一个 bridge 可能已经接手了这个
      // home：那也算实例可用，附着即可，不该报错。
      const serving = await attachIfServing()
      if (serving) return serving
      await stopOwnedOnly()
      const binaryName = binary
      throw new HarnessError(
        "zuno_not_found",
        spawnError.code === "ENOENT"
          ? `无法运行 \`${binaryName}\`：zuno 未安装。` +
          "SDK 会在首次使用时自动下载，你也可以从 " +
          "https://cnb.cool/zls_nmtx/sohaha/zuno 安装，或用 `binary` 传入完整路径。"
          : `无法运行 \`${binaryName}\`：${spawnError.message}`,
      )
    }
    if (exited) {
      // 抢锁失败是这个分支最常见的来由：bridge 发现另一个 bridge 持有
      // flock 时会打印一行然后以 0 退出。这时实例是好的，只是不归我们。
      //
      // 这里必须附着而不是失败：走失败路径会把 **别人的 daemon 停掉**，
      // 同一个 home 上的所有会话跟着断线；上层拿到的还是一句「启动失败」，
      // 于是再去杀桥重建，把一次并发启动放大成一次拆机。
      const serving = await attachAfterExit(exited.code)
      if (serving) return serving
      await stopOwnedOnly()
      throw new HarnessError(
        "startup_failed",
        `zuno 在启动过程中退出（code ${exited.code}，signal ${exited.signal}）` +
        (stderr ? `:\n${stderr.trim()}` : ""),
      )
    }
    if (fs.existsSync(socketPath)) {
      // socket 文件存在不等于启动成功：残留的 socket 文件（上一个 bridge
      // 被 SIGKILL 后留下的）也会让这里为真，而它上面没人监听。必须真的
      // 能连上才算数，否则 launch() 会对着一个死路径返回，第一个请求
      // 就以 ECONNREFUSED 失败。
      if (await hasLiveListener(socketPath)) {
        // 监听者不一定是这条子进程：并发启动时赢家先 bind，输家几毫秒后
        // 才以 0 退出。锁文件写明持有者是谁，按它判断，别猜。
        const owner = ownerPidOf()
        if (owner !== undefined) return owner === child.pid ? owned() : attach()
        // 老 bridge 不写 pid。抢锁失败的一方是在 flock 之前就退出的，
        // 所以给主子进程一个落地窗口：还活着就说明它是持有者。
        await new Promise((resolve) => setTimeout(resolve, LEGACY_OWNER_SETTLE_MS))
        if (exited) return attach()
        return owned()
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  await stopOwnedOnly()
  throw new HarnessError(
    "startup_timeout",
    `zuno 在启动超时时间内没有在 ${socketPath} 创建 API socket` +
    (stderr ? `:\n${stderr.trim()}` : ""),
  )
}
