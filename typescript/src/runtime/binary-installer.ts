import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { HarnessError } from "../utils/harness-error.js";

const require = createRequire(import.meta.url);

/**
 * 二进制下载与 scripts/install.sh 同源：取 `$BASE_URL/latest.json`，
 * 按 Rust target triple 下载 `zuno-v<version>-<target>.zip`，
 * 解压出 `zuno` 缓存到 `~/.zuno/sdk/<platform>-<arch>/`。
 * `ZUNO_RELEASE_BASE` 可覆盖基地址，`ZUNO_VERSION` 可锁定版本。
 */

const TARGET_MAP: Record<string, string> = {
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
};

const GITHUB_RELEASES_BASE =
  "https://github.com/seekwe/automatic/releases/download/zuno-releases";
const R2_RELEASES_BASE = "https://releases.73zls.com/zuno";

/**
 * 发布源基地址，按优先级排序。`ZUNO_RELEASE_BASE` 设置时独占（测试与
 * 自定义镜像）；否则 GitHub Releases 优先，`releases.73zls.com` 为
 * 静默回退（访问不了 github.com 的机器仍能更新）。
 */
function releaseBases(): string[] {
  const custom = process.env.ZUNO_RELEASE_BASE?.replace(/\/+$/, "");
  if (custom) return [custom];
  return [GITHUB_RELEASES_BASE, R2_RELEASES_BASE];
}

interface ManifestAsset {
  target: string;
  name: string;
  url?: string;
}

interface Manifest {
  version: string;
  assets: ManifestAsset[];
}

/** 本机对应的 Rust target triple（发布资产命名用）。 */
export function releaseTarget(
  platform = process.platform,
  arch = process.arch,
): string | undefined {
  return TARGET_MAP[`${platform}-${arch}`];
}

/** 旧的 npm 平台包名（诊断与兼容查找用）。 */
export function platformBinaryPackage(
  platform = process.platform,
  arch = process.arch,
): string | undefined {
  return TARGET_MAP[`${platform}-${arch}`]
    ? `@sohaha/zuno-${platform}-${arch}`
    : undefined;
}

function binaryName(platform = process.platform): string {
  return platform === "win32" ? "zuno.exe" : "zuno";
}

function targetDir(platform = process.platform, arch = process.arch): string {
  const home = process.env.ZUNO_HOME ?? path.join(os.homedir(), ".zuno");
  return path.join(home, "sdk", `${platform}-${arch}`);
}

function cachedBinary(): string | undefined {
  const p = path.join(targetDir(), binaryName());
  return zunoBinaryUsable(p) ? p : undefined;
}

/**
 * 校验候选 zuno 是否真的能启动。
 *
 * 部分平台（linux-x64）的发布包是「shell wrapper + zuno.bin」双文件，wrapper 靠
 * `exec "$self_dir/zuno.bin"` 启动。历史上只装 wrapper 的缓存也能通过 X_OK 检查，
 * 却一启动就报找不到 sidecar；这种残缺缓存必须让位于重新下载。
 */
export function zunoBinaryUsable(p: string): boolean {
  try {
    const info = fs.statSync(p);
    if (!info.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    if (info.size >= 64 * 1024) return true;
    const head = fs.readFileSync(p, { encoding: "utf8", flag: "r" }).slice(0, 512);
    if (!head.startsWith("#!") || !head.includes("zuno.bin")) return true;
    const sidecar = path.join(path.dirname(p), "zuno.bin");
    const sideInfo = fs.statSync(sidecar);
    if (!sideInfo.isFile()) return false;
    fs.accessSync(sidecar, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 旧的 npm 平台包查找，仅为兼容保留。 */
function legacyBundledBinary(): string | undefined {
  const pkg = platformBinaryPackage();
  if (!pkg) return undefined;
  try {
    const p = path.join(
      path.dirname(require.resolve(`${pkg}/package.json`)),
      "bin",
      binaryName(),
    );
    return zunoBinaryUsable(p) ? p : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "MODULE_NOT_FOUND" || code === "ENOENT" || code === "EACCES") {
      return undefined;
    }
    throw error;
  }
}

/** 同步解析已存在的 zuno：旧 npm 包 → 下载缓存。 */
export function bundledZunoBinary(): string | undefined {
  return legacyBundledBinary() ?? cachedBinary();
}

/**
 * 确保 zuno 可用，必要时下载。
 * 顺序：`ZUNO_BINARY` → 下载缓存 → 旧 npm 包 → 发布服务器。
 *
 * `binaryUpdate: "latest"` 时，跳过 `ZUNO_BINARY`/旧 npm 包短路，
 * 检查发布清单版本与本地缓存是否一致，不一致则下载替换。
 */
export interface EnsureBinaryOptions {
  binaryUpdate?: BinaryUpdatePolicy;
  /**
   * When no explicit binary is configured, prefer a usable `zuno` from PATH
   * over the SDK cache. Default: false. Enable explicitly to prefer an
   * already-installed global zuno. `ZUNO_BINARY` always wins.
   */
  preferGlobalBinary?: boolean;
}

function preferGlobalBinary(options: EnsureBinaryOptions): boolean {
  return options.preferGlobalBinary === true;
}

function usableGlobalBinary(): string | undefined {
  const name = binaryName();
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const p = path.join(dir, name);
    if (zunoBinaryUsable(p)) return p;
  }
  return undefined;
}

export async function ensureZunoBinary(
  options: EnsureBinaryOptions = {},
): Promise<string> {
  if (options.binaryUpdate === "latest") {
    return ensureLatestBinary(options);
  }
  if (process.env.ZUNO_BINARY) return process.env.ZUNO_BINARY;
  if (preferGlobalBinary(options)) {
    return (
      usableGlobalBinary() ??
      cachedBinary() ??
      legacyBundledBinary() ??
      (await downloadBinary())
    );
  }
  return (
    cachedBinary() ??
    usableGlobalBinary() ??
    legacyBundledBinary() ??
    (await downloadBinary())
  );
}

async function ensureLatestBinary(options: EnsureBinaryOptions): Promise<string> {
  if (process.env.ZUNO_BINARY) return process.env.ZUNO_BINARY;
  if (preferGlobalBinary(options)) {
    const global = usableGlobalBinary();
    if (global) return global;
  }
  const target = releaseTarget();
  if (!target) {
    return (
      cachedBinary() ??
      legacyBundledBinary() ??
      usableGlobalBinary() ??
      (await downloadBinary())
    );
  }
  try {
    const { manifest, manifestBase } = await fetchLatestManifest();
    const pinned = process.env.ZUNO_VERSION?.replace(/^v/, "");
    const asset = (manifest.assets ?? []).find(
      (a) => a.target === target && (!pinned || a.name.includes(`-v${pinned}-`)),
    );
    if (!asset) {
      throw new HarnessError(
        "download_failed",
        `latest.json 中没有 ${target} 的发布资产（版本 ${manifest.version}）`,
      );
    }
    const current = cachedBinaryVersion();
    const desired = pinned ?? manifest.version;
    const existing = cachedBinary() ?? legacyBundledBinary();
    if (existing && current === desired) return existing;
    return await downloadBinary({ manifest, manifestBase, asset, version: desired });
  } catch (error) {
    const fallback = cachedBinary() ?? legacyBundledBinary() ?? usableGlobalBinary();
    if (fallback) return fallback;
    throw error;
  }
}

async function fetchLatestManifest(): Promise<{ manifest: Manifest; manifestBase: string }> {
  const bases = releaseBases();
  let lastError: unknown;
  for (const base of bases) {
    try {
      return { manifest: await fetchJson(`${base}/latest.json`), manifestBase: base };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isRetryableDownloadError(error: unknown): boolean {
  const msg = ((error as Error)?.message ?? String(error)).toLowerCase();
  return [
    "timeout",
    "temporarily unavailable",
    "connection reset",
    "connection refused",
    "response body closed",
    "eof",
    "socket hang up",
    "http2",
    "stream error",
    "tls handshake",
    "fetch failed",
    "network",
    "aborted",
  ].some((s) => msg.includes(s));
}

async function fetchJson(url: string): Promise<Manifest> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (response.ok) {
        return (await response.json()) as Manifest;
      }
      const err = new HarnessError(
        "download_failed",
        `无法获取发布清单 ${url}：HTTP ${response.status} ${response.statusText}`,
      );
      lastError = err;
      const retryable = [429, 502, 503, 504].includes(response.status);
      if (attempt < 2 && retryable) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
      throw err;
    } catch (error) {
      lastError = error;
      if (attempt < 2 && isRetryableDownloadError(error)) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
      if (error instanceof HarnessError) throw error;
      throw new HarnessError("download_failed", `无法获取发布清单 ${url}：${(error as Error).message}`);
    }
  }
  throw lastError instanceof Error ? lastError : new HarnessError("download_failed", `无法获取发布清单 ${url}`);
}

/** 最小 zip 解压：解析中央目录，解压所有顶层文件（store/deflate）。 */
function extractZip(zipPath: string, outDir: string): void {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new HarnessError("download_failed", "下载的发布包不是有效的 zip");
  }
  let off = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < buf.readUInt16LE(eocd + 10); i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const size = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const end = off + 46 + nameLen + buf.readUInt16LE(off + 30) + buf.readUInt16LE(off + 32);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    const local = buf.readUInt32LE(off + 42);
    off = end;
    if (name.includes("/") || buf.readUInt32LE(local) !== 0x04034b50) continue;
    const dataOff =
      local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataOff, dataOff + size);
    const data = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw) : null;
    if (data) fs.writeFileSync(path.join(outDir, name), data);
  }
}

/** 从发布服务器下载本平台的 zuno 二进制。 */
async function downloadBinary(resolved?: {
  manifest: Manifest;
  manifestBase: string;
  asset: ManifestAsset;
  version?: string;
}): Promise<string> {
  const key = `${process.platform}-${process.arch}`;
  const target = releaseTarget();
  if (!target) {
    throw new HarnessError("download_failed", `不支持的平台组合 ${key}`);
  }

  let manifest: Manifest;
  let manifestBase: string;
  let asset: ManifestAsset;
  if (resolved) {
    ({ manifest, manifestBase, asset } = resolved);
  } else {
    const fetched = await fetchLatestManifest();
    manifest = fetched.manifest;
    manifestBase = fetched.manifestBase;
    const pinned = process.env.ZUNO_VERSION?.replace(/^v/, "");
    const found = (manifest.assets ?? []).find(
      (a) => a.target === target && (!pinned || a.name.includes(`-v${pinned}-`)),
    );
    if (!found) {
      throw new HarnessError(
        "download_failed",
        `latest.json 中没有 ${target} 的发布资产（版本 ${manifest.version}）`,
      );
    }
    asset = found;
  }

  const dir = targetDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const zipPath = path.join(dir, `.download.${process.pid}.zip`);
  const primaryUrl = asset.url ?? `${manifestBase}/${asset.name}`;

  const response = await fetchWithFallback(
    [primaryUrl, ...releaseBases().filter((b) => b !== manifestBase).map((b) => `${b}/${asset.name}`)],
  );
  fs.writeFileSync(zipPath, Buffer.from(await response.arrayBuffer()));

  try {
    extractZip(zipPath, dir);
  } finally {
    fs.rmSync(zipPath, { force: true });
  }

  const bin = path.join(dir, binaryName());
  if (!fs.existsSync(bin)) {
    throw new HarnessError(
      "download_failed",
      `下载的压缩包中缺少预期的二进制文件：${binaryName()}`,
    );
  }
  if (process.platform !== "win32") {
    for (const name of [binaryName(), `${binaryName()}.bin`]) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
    }
  }
  try {
    fs.writeFileSync(path.join(dir, "version.txt"), `${resolved?.version ?? manifest.version}\n`);
  } catch {
    // 版本记录失败不影响使用。
  }
  return bin;
}

/** 依次尝试下载 URL 列表，返回首个成功的响应（静默回退 + 瞬时错误重试）。 */
async function fetchWithFallback(urls: string[]): Promise<Response> {
  let lastError: unknown;
  for (const url of urls) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(300_000),
        });
        if (response.ok) return response;
        lastError = new HarnessError(
          "download_failed",
          `无法下载 ${url}：HTTP ${response.status} ${response.statusText}`,
        );
        const retryable = [429, 502, 503, 504].includes(response.status);
        if (attempt < 2 && retryable) {
          await sleep(250 * 2 ** attempt);
          continue;
        }
        break;
      } catch (error) {
        lastError = new HarnessError(
          "download_failed",
          `无法下载 ${url}：${(error as Error).message}`,
        );
        if (attempt < 2 && isRetryableDownloadError(error)) {
          await sleep(250 * 2 ** attempt);
          continue;
        }
        break;
      }
    }
  }
  throw lastError;
}

export type BinaryUpdatePolicy = "never" | "latest";

/** 缓存二进制的版本字符串（没有缓存时返回 `undefined`）。 */
export function cachedBinaryVersion(): string | undefined {
  try {
    return fs.readFileSync(path.join(targetDir(), "version.txt"), "utf8").trim();
  } catch {
    return undefined;
  }
}

/** 发布清单 URL（诊断用；具体资产 URL 由清单决定）。 */
export function binaryDownloadUrl(
  platform = process.platform,
  arch = process.arch,
): string | undefined {
  return releaseTarget(platform, arch)
    ? `${releaseBases()[0]}/latest.json`
    : undefined;
}
