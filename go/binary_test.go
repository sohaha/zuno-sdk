package zuno

import (
	"archive/zip"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// makeZip 在 dir 下写一个 zip，entries 是「文件名 → 内容」。
func makeZip(t *testing.T, dir string, entries map[string]string) string {
	t.Helper()
	path := filepath.Join(dir, "test.zip")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, body := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return path
}

// 回归：linux-x64 的发布包是「zuno wrapper + zuno.bin sidecar」双文件。
// 历史上 extractZunoBinary 只解主二进制，导致缓存里只剩 491 字节的 wrapper。
func TestExtractZunoArchiveKeepsSidecar(t *testing.T) {
	dir := t.TempDir()
	wrapper := "#!/usr/bin/env sh\nexec \"$self_dir/zuno.bin\" \"$@\"\n"
	zipPath := makeZip(t, dir, map[string]string{
		"zuno":     wrapper,
		"zuno.bin": "fake-real-binary",
	})

	out := filepath.Join(dir, "out")
	if err := extractZunoArchive(zipPath, out); err != nil {
		t.Fatalf("extractZunoArchive: %v", err)
	}
	for _, name := range []string{"zuno", "zuno.bin"} {
		info, err := os.Stat(filepath.Join(out, name))
		if err != nil {
			t.Fatalf("缺少 %s: %v", name, err)
		}
		if info.Mode()&0o111 == 0 {
			t.Fatalf("%s 不可执行: %v", name, info.Mode())
		}
	}
}

// 回归：安装阶段必须把 sidecar 一并放进缓存目录，而不是只搬主二进制。
func TestInstallZunoArchiveInstallsSidecar(t *testing.T) {
	dir := t.TempDir()
	wrapper := "#!/usr/bin/env sh\nexec \"$self_dir/zuno.bin\" \"$@\"\n"
	zipPath := makeZip(t, dir, map[string]string{
		"zuno":     wrapper,
		"zuno.bin": "fake-real-binary",
	})
	src := filepath.Join(dir, "extract")
	if err := extractZunoArchive(zipPath, src); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "cache")
	if err := installZunoArchive(src, dest); err != nil {
		t.Fatalf("installZunoArchive: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dest, "zuno.bin")); err != nil {
		t.Fatalf("缓存目录缺少 sidecar zuno.bin: %v", err)
	}
	if err := BinaryUsable(filepath.Join(dest, binaryName())); err != nil {
		t.Fatalf("安装后的主二进制应可用: %v", err)
	}
}

// 回归：只剩 wrapper 而没有 sidecar 的残缺缓存必须被判为不可用，
// 这样 EnsureZunoBinary 才会重新下载，而不是把一个一启动就报错的路径交给 Launch。
func TestBinaryUsableRejectsWrapperWithoutSidecar(t *testing.T) {
	dir := t.TempDir()
	wrapper := "#!/usr/bin/env sh\nexec \"$self_dir/zuno.bin\" \"$@\"\n"
	p := filepath.Join(dir, "zuno")
	if err := os.WriteFile(p, []byte(wrapper), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := BinaryUsable(p); err == nil {
		t.Fatal("wrapper 缺少 sidecar 时应判定为不可用")
	}
	// 补齐 sidecar 后应恢复可用。
	sidecar := filepath.Join(dir, "zuno.bin")
	if err := os.WriteFile(sidecar, []byte("fake-real-binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := BinaryUsable(p); err != nil {
		t.Fatalf("补齐 sidecar 后应可用: %v", err)
	}
}

// 回归：真二进制（体积大、非脚本）不因 sidecar 校验被误判。
func TestBinaryUsableAcceptLargeBinary(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "zuno")
	// 64KB 以上直接跳过内容检查。
	data := make([]byte, 128*1024)
	data[0] = 0x7f
	if err := os.WriteFile(p, data, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := BinaryUsable(p); err != nil {
		t.Fatalf("大体积二进制应可用: %v", err)
	}
	if runtime.GOOS != "windows" {
		// 去掉可执行位必须被拒绝。
		if err := os.Chmod(p, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := BinaryUsable(p); err == nil {
			t.Fatal("不可执行的文件应判定为不可用")
		}
	}
}

// 回归：缓存路径与平台目录一致性（安装与读取同源）。
func TestCachedBinaryPathUnderCachedDir(t *testing.T) {
	got := cachedBinaryPath()
	want := filepath.Join(cachedDir(), binaryName())
	if got != want {
		t.Fatalf("cachedBinaryPath=%q, 期望 %q", got, want)
	}
}
