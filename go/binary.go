package zuno

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/sohaha/zlsgo/zfile"
	"github.com/sohaha/zlsgo/zhttp"
	"github.com/sohaha/zlsgo/zutil"
)

// 二进制下载与 scripts/install.sh 同源：取 `$BASE_URL/latest.json`，
// 按 Rust target triple 下载 `zuno-v<version>-<target>.zip`，
// 解压出 zuno 缓存到 `~/.zuno/sdk/<platform>-<arch>/`。
// ZUNO_RELEASE_BASE 可覆盖基地址，ZUNO_VERSION 可锁定版本。

// targetTriple 是发布资产命名用的 Rust target triple。
var targetTriple = map[string]string{
	"linux-x64":     "x86_64-unknown-linux-gnu",
	"linux-arm64":   "aarch64-unknown-linux-gnu",
	"darwin-x64":    "x86_64-apple-darwin",
	"darwin-arm64":  "aarch64-apple-darwin",
	"windows-x64":   "x86_64-pc-windows-msvc",
	"windows-arm64": "aarch64-pc-windows-msvc",
}

// ReleaseTarget 返回本机对应的 Rust target triple。
func ReleaseTarget() string {
	return targetTriple[platformKey(runtime.GOOS, runtime.GOARCH)]
}

func platformKey(goos, arch string) string {
	switch arch {
	case "amd64":
		arch = "x64"
	case "arm64":
		arch = "arm64"
	default:
		return goos + "-" + arch
	}
	return goos + "-" + arch
}

func binaryName() string {
	if runtime.GOOS == "windows" {
		return "zuno.exe"
	}
	return "zuno"
}

func cachedBinaryPath() string {
	return filepath.Join(cachedDir(), binaryName())
}

// cachedDir 是缓存的平台目录，与安装器同源：`~/.zuno/sdk/<platform>-<arch>/`。
func cachedDir() string {
	home := UserZunoHome()
	return filepath.Join(home, "sdk", platformKey(runtime.GOOS, runtime.GOARCH))
}

// CachedZunoBinary 返回已下载缓存的 zuno 路径（可执行且 sidecar 齐全才返回）。
//
// 校验完整而不是只看可执行位：部分平台的发布包是「shell wrapper + zuno.bin」
// 双文件，历史上只装 wrapper 的缓存永远能通过可执行位检查，却一启动就报
// `exec: .../zuno.bin: no such file or directory`。这种残缺缓存必须回退到重新下载。
func CachedZunoBinary() string {
	p := cachedBinaryPath()
	if err := BinaryUsable(p); err != nil {
		return ""
	}
	return p
}

// BinaryUsable 校验一个候选 zuno 是否真的能启动。
//
// 只有两种失败会被判为不可用：不可执行，或 wrapper 引用了缺失的 zuno.bin。
// 校验刻意宽松——不解析 ELF/Mach-O 头，也不执行二进制；缓存命中是热路径，
// 这里只排除已知的残缺形状，其余交给真正的启动流程报错。
func BinaryUsable(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("not a regular file")
	}
	if info.Size() == 0 || info.Mode()&0o111 == 0 {
		return fmt.Errorf("not executable")
	}
	// 只有小体积文件才可能是 wrapper；真二进制动辄上百 MB，读尾巴没意义。
	if info.Size() >= 64*1024 {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	head := make([]byte, 512)
	n, _ := f.Read(head)
	_ = f.Close()
	if n == 0 || !strings.HasPrefix(string(head[:n]), "#!") {
		return nil
	}
	if !strings.Contains(string(head[:n]), "zuno.bin") {
		return nil
	}
	sidecar := filepath.Join(filepath.Dir(path), "zuno.bin")
	sideInfo, err := os.Stat(sidecar)
	if err != nil {
		return fmt.Errorf("wrapper requires missing sidecar %s", sidecar)
	}
	if !sideInfo.Mode().IsRegular() || sideInfo.Mode()&0o111 == 0 {
		return fmt.Errorf("sidecar %s is not executable", sidecar)
	}
	return nil
}

// EnsureBinaryOptions controls binary resolution.
type EnsureBinaryOptions struct {
	BinaryUpdate BinaryUpdatePolicy
	// PreferGlobalBinary controls whether a usable zuno from PATH is preferred
	// over the SDK-downloaded cache when no explicit binary is configured.
	// Default false. Enable it to prefer an already-installed global zuno.
	// Explicit ZUNO_BINARY always wins.
	PreferGlobalBinary bool
}

func (o EnsureBinaryOptions) preferGlobalBinary() bool {
	return o.PreferGlobalBinary
}

// EnsureZunoBinary 确保 zuno 可用，必要时下载。
// 顺序：ZUNO_BINARY → 下载缓存 → PATH → 发布服务器。
func EnsureZunoBinary(ctx context.Context) (string, error) {
	return EnsureZunoBinaryWithOptions(ctx, EnsureBinaryOptions{})
}

// EnsureZunoBinaryWithOptions resolves a usable zuno binary. When
// BinaryUpdateLatest is requested, it checks latest.json and replaces a stale
// cached binary before launch. Explicit ZUNO_BINARY is never replaced.
func EnsureZunoBinaryWithOptions(ctx context.Context, options EnsureBinaryOptions) (string, error) {
	if options.BinaryUpdate == BinaryUpdateLatest {
		return ensureLatestZunoBinary(ctx, options)
	}
	if v := zutil.Getenv("ZUNO_BINARY"); v != "" {
		if err := BinaryUsable(v); err != nil {
			return "", newError("download_failed", "ZUNO_BINARY 不可用："+err.Error())
		}
		return v, nil
	}
	if options.preferGlobalBinary() {
		if path := usableGlobalBinary(); path != "" {
			return path, nil
		}
		if cached := CachedZunoBinary(); cached != "" {
			return cached, nil
		}
	} else {
		if cached := CachedZunoBinary(); cached != "" {
			return cached, nil
		}
		if path := usableGlobalBinary(); path != "" {
			return path, nil
		}
	}
	return downloadBinary(ctx)
}

func usableGlobalBinary() string {
	path, err := exec.LookPath(binaryName())
	if err != nil {
		return ""
	}
	if BinaryUsable(path) != nil {
		return ""
	}
	return path
}

// 发布源基地址，按优先级排序：GitHub Releases 优先，releases.73zls.com
// 为静默回退（访问不了 github.com 的机器仍能更新）。
const (
	githubReleasesBase = "https://github.com/seekwe/automatic/releases/download/zuno-releases"
	r2ReleasesBase     = "https://releases.73zls.com/zuno"
)

// releasesBases 返回发布源基地址列表。ZUNO_RELEASE_BASE 设置时独占
// （测试与自定义镜像），否则 GitHub 优先、R2 回退。
func releasesBases() []string {
	if base := strings.TrimRight(zutil.Getenv("ZUNO_RELEASE_BASE"), "/"); base != "" {
		return []string{base}
	}
	return []string{githubReleasesBase, r2ReleasesBase}
}

type releaseManifest struct {
	Version string `json:"version"`
	Assets  []struct {
		Target string `json:"target"`
		Name   string `json:"name"`
		URL    string `json:"url"`
	} `json:"assets"`
}

func fetchManifest(ctx context.Context, url string) (*releaseManifest, error) {
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, wrapError("download_failed", "无法获取发布清单 "+url, err)
		}
		res, err := zhttp.Get(url)
		if err == nil && res.StatusCode() == 200 {
			var manifest releaseManifest
			if err := res.ToJSON(&manifest); err != nil {
				return nil, wrapError("download_failed", "发布清单解析失败", err)
			}
			return &manifest, nil
		}
		if err != nil {
			lastErr = wrapError("download_failed", "无法获取发布清单 "+url, err)
		} else {
			lastErr = newError("download_failed", fmt.Sprintf("无法获取发布清单 %s：HTTP %d", url, res.StatusCode()))
		}
		if attempt < 2 && isRetryableDownloadError(lastErr) {
			if err := sleepWithContext(ctx, backoffDelay(attempt)); err != nil {
				return nil, wrapError("download_failed", "无法获取发布清单 "+url, err)
			}
			continue
		}
		break
	}
	return nil, lastErr
}

func isRetryableDownloadError(err error) bool {
	if err == nil {
		return false
	}
	var ne net.Error
	if errors.As(err, &ne) {
		return true
	}
	msg := strings.ToLower(err.Error())
	for _, s := range []string{"timeout", "temporarily unavailable", "connection reset", "connection refused", "response body closed", "eof", "broken pipe", "http2", "stream error", "tls handshake", "503", "502", "504", "429"} {
		if strings.Contains(msg, s) {
			return true
		}
	}
	return false
}

func backoffDelay(attempt int) time.Duration {
	d := 250 * time.Millisecond
	for i := 0; i < attempt; i++ {
		d *= 2
	}
	if d > 2*time.Second {
		d = 2 * time.Second
	}
	return d
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func cachedBinaryVersion() string {
	data, err := os.ReadFile(filepath.Join(cachedDir(), "version.txt"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func ensureLatestZunoBinary(ctx context.Context, options EnsureBinaryOptions) (string, error) {
	if v := zutil.Getenv("ZUNO_BINARY"); v != "" {
		if err := BinaryUsable(v); err != nil {
			return "", newError("download_failed", "ZUNO_BINARY 不可用："+err.Error())
		}
		return v, nil
	}
	target := ReleaseTarget()
	if target == "" {
		if options.preferGlobalBinary() {
			if path := usableGlobalBinary(); path != "" {
				return path, nil
			}
		}
		if cached := CachedZunoBinary(); cached != "" {
			return cached, nil
		}
		return downloadBinary(ctx)
	}
	manifest, manifestBase, err := fetchLatestManifest(ctx)
	if err != nil {
		if options.preferGlobalBinary() {
			if path := usableGlobalBinary(); path != "" {
				return path, nil
			}
		}
		if cached := CachedZunoBinary(); cached != "" {
			return cached, nil
		}
		if path := usableGlobalBinary(); path != "" {
			return path, nil
		}
		return "", err
	}
	asset, version, err := selectManifestAsset(manifest, target)
	if err != nil {
		return "", err
	}
	if cached := CachedZunoBinary(); cached != "" && cachedBinaryVersion() == version {
		return cached, nil
	}
	if options.preferGlobalBinary() {
		if path := usableGlobalBinary(); path != "" {
			return path, nil
		}
	}
	bin, dlErr := downloadBinaryResolved(ctx, manifest, manifestBase, asset, version)
	if dlErr == nil {
		return bin, nil
	}
	if cached := CachedZunoBinary(); cached != "" {
		return cached, nil
	}
	if path := usableGlobalBinary(); path != "" {
		return path, nil
	}
	return "", dlErr
}

func fetchLatestManifest(ctx context.Context) (*releaseManifest, string, error) {
	bases := releasesBases()
	var lastErr error
	for _, base := range bases {
		manifest, err := fetchManifest(ctx, base+"/latest.json")
		if err == nil {
			return manifest, base, nil
		}
		lastErr = err
	}
	return nil, "", lastErr
}

func selectManifestAsset(manifest *releaseManifest, target string) (struct {
	Target string `json:"target"`
	Name   string `json:"name"`
	URL    string `json:"url"`
}, string, error) {
	version := manifest.Version
	if pinned := strings.TrimPrefix(zutil.Getenv("ZUNO_VERSION"), "v"); pinned != "" {
		version = pinned
	}
	for _, asset := range manifest.Assets {
		if asset.Target == target && (zutil.Getenv("ZUNO_VERSION") == "" || strings.Contains(asset.Name, "-v"+version+"-")) {
			return asset, version, nil
		}
	}
	return struct {
		Target string `json:"target"`
		Name   string `json:"name"`
		URL    string `json:"url"`
	}{}, "", newError("download_failed", "latest.json 中没有 "+target+" 的发布资产（版本 "+manifest.Version+"）")
}

func downloadBinary(ctx context.Context) (string, error) {
	target := ReleaseTarget()
	if target == "" {
		return "", newError("download_failed", "不支持的平台："+runtime.GOOS+"-"+runtime.GOARCH)
	}
	manifest, manifestBase, err := fetchLatestManifest(ctx)
	if err != nil {
		return "", err
	}
	asset, version, err := selectManifestAsset(manifest, target)
	if err != nil {
		return "", err
	}
	return downloadBinaryResolved(ctx, manifest, manifestBase, asset, version)
}

func downloadBinaryResolved(ctx context.Context, manifest *releaseManifest, manifestBase string, asset struct {
	Target string `json:"target"`
	Name   string `json:"name"`
	URL    string `json:"url"`
}, version string) (string, error) {
	_ = manifest
	assetName := asset.Name
	if assetName == "" {
		assetName = "zuno-v" + version + "-" + asset.Target + ".zip"
	}
	url := asset.URL
	if url == "" {
		url = manifestBase + "/" + assetName
	}

	// 下载到临时目录，解压出二进制，再放到仅当前用户可读的缓存目录。
	tmpDir, err := os.MkdirTemp("", "zuno-sdk-download-")
	if err != nil {
		return "", wrapError("download_failed", "无法创建临时目录", err)
	}
	defer os.RemoveAll(tmpDir)
	zipPath := filepath.Join(tmpDir, "zuno.zip")

	// 按 URL 轮询并对瞬时网络错误重试。
	urls := []string{url}
	for _, base := range releasesBases() {
		fallback := base + "/" + assetName
		if fallback != url {
			urls = append(urls, fallback)
		}
	}
	var lastErr error
	downloaded := false
	for ui, u := range urls {
		for attempt := 0; attempt < 3; attempt++ {
			if err := ctx.Err(); err != nil {
				return "", wrapError("download_failed", "无法下载 "+u, err)
			}
			res, err := zhttp.Get(u)
			if err == nil && res.StatusCode() == 200 {
				if err := res.ToFile(zipPath); err != nil {
					lastErr = wrapError("download_failed", "无法保存下载内容", err)
					if attempt < 2 {
						_ = os.Remove(zipPath)
						if err := sleepWithContext(ctx, backoffDelay(attempt)); err != nil {
							return "", wrapError("download_failed", "无法下载 "+u, err)
						}
						continue
					}
					break
				}
				url = u
				downloaded = true
				break
			}
			if err != nil {
				lastErr = wrapError("download_failed", "无法下载 "+u, err)
			} else {
				lastErr = newError("download_failed", fmt.Sprintf("无法下载 %s：HTTP %d", u, res.StatusCode()))
			}
			if attempt < 2 && isRetryableDownloadError(lastErr) {
				if err := sleepWithContext(ctx, backoffDelay(attempt)); err != nil {
					return "", wrapError("download_failed", "无法下载 "+u, err)
				}
				continue
			}
			break
		}
		if downloaded {
			break
		}
		// 当前 base 不可用，尝试下一个 base（静默回退）。
		_ = ui
	}
	if !downloaded {
		if lastErr == nil {
			lastErr = newError("download_failed", "无法下载 "+url)
		}
		return "", lastErr
	}

	extractDir := filepath.Join(tmpDir, "extract")
	if err := extractZunoArchive(zipPath, extractDir); err != nil {
		return "", err
	}

	destDir := cachedDir()
	if err := installZunoArchive(extractDir, destDir); err != nil {
		return "", err
	}
	// 记录缓存版本，与 TS 端一致；失败不影响使用，排障时能看到装的是哪一版。
	if err := os.WriteFile(filepath.Join(destDir, "version.txt"), []byte(version+"\n"), 0o600); err != nil {
		fmt.Fprintf(os.Stderr, "zuno-sdk: 无法记录缓存版本: %v\n", err)
	}
	dest := cachedBinaryPath()
	if err := BinaryUsable(dest); err != nil {
		return "", newError("download_failed",
			"安装后的 "+binaryName()+" 不可用："+err.Error())
	}
	return dest, nil
}

// installZunoArchive 把解压目录里的**全部**文件安装进缓存目录。
//
// 只搬主二进制是历史 bug 的根源：linux-x64 的发布包是
// 「zuno（shell wrapper）+ zuno.bin（真二进制）」双文件，wrapper 靠
// `exec "$self_dir/zuno.bin"` 启动。只装 wrapper 会让缓存看起来可用
// （可执行位存在），运行时才报找不到 sidecar。
func installZunoArchive(srcDir, destDir string) error {
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return wrapError("download_failed", "无法创建缓存目录", err)
	}
	entries, err := os.ReadDir(srcDir)
	if err != nil {
		return wrapError("download_failed", "无法读取解压目录", err)
	}
	installed := false
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		src := filepath.Join(srcDir, name)
		if err := copyExecutable(src, filepath.Join(destDir, name)); err != nil {
			return wrapError("download_failed", "无法安装 "+name, err)
		}
		installed = true
	}
	if !installed {
		return newError("download_failed", "解压目录为空，无法安装")
	}
	return nil
}

// extractZunoArchive 把发布包里全部顶层文件解压到 destDir。
//
// 发布包只带主二进制时只解一个；部分平台（如 linux-x64）还会带 sidecar（zuno.bin、
// vendored OpenSSL 等），全部一并解出，否则主二进制的 wrapper 会因找不到 sidecar
// 而无法运行。
func extractZunoArchive(zipPath, destDir string) error {
	reader, err := zip.OpenReader(zipPath)
	if err != nil {
		return wrapError("download_failed", "下载的发布包不是有效的 zip", err)
	}
	defer reader.Close()
	found := false
	for _, file := range reader.File {
		name := filepath.Base(file.Name)
		if file.FileInfo().IsDir() || name == "" {
			continue
		}
		found = true
		if err := os.MkdirAll(destDir, 0o755); err != nil {
			return wrapError("download_failed", "无法创建解压目录", err)
		}
		src, err := file.Open()
		if err != nil {
			return wrapError("download_failed", "无法读取 zip 条目 "+name, err)
		}
		dst, err := os.OpenFile(filepath.Join(destDir, name), os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o755)
		if err != nil {
			src.Close()
			return wrapError("download_failed", "无法写出 "+name, err)
		}
		_, copyErr := io.Copy(dst, src)
		closeErr := dst.Close()
		src.Close()
		if copyErr != nil {
			return wrapError("download_failed", "解压 "+name+" 失败", copyErr)
		}
		if closeErr != nil {
			return wrapError("download_failed", "关闭 "+name+" 失败", closeErr)
		}
	}
	if !found {
		return newError("download_failed", "发布包里没有可解压的文件")
	}
	return nil
}

func copyExecutable(source, destination string) error {
	if !zfile.FileExist(source) {
		return newError("download_failed", "解压结果缺少 "+source)
	}
	data, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	_ = os.Remove(destination)
	return os.WriteFile(destination, data, 0o755)
}
