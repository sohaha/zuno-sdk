package zuno

import (
	"archive/zip"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func writeZipBinary(t *testing.T, path string) {
	t.Helper()
	f, err := os.Create(path)
	if err != nil { t.Fatal(err) }
	zw := zip.NewWriter(f)
	w, err := zw.Create(binaryName())
	if err != nil { t.Fatal(err) }
	content := make([]byte, 128*1024)
	content[0] = 0x7f
	if _, err := w.Write(content); err != nil { t.Fatal(err) }
	if err := zw.Close(); err != nil { t.Fatal(err) }
	if err := f.Close(); err != nil { t.Fatal(err) }
}

func TestEnsureZunoBinaryLatestDownloadsWhenCacheStale(t *testing.T) {
	if runtime.GOOS == "windows" { t.Skip("zip executable semantics differ on windows") }
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	cache := filepath.Join(home, "sdk", platformKey(runtime.GOOS, runtime.GOARCH))
	if err := os.MkdirAll(cache, 0o755); err != nil { t.Fatal(err) }
	old := filepath.Join(cache, binaryName())
	oldData := make([]byte, 128*1024)
	oldData[0] = 1
	if err := os.WriteFile(old, oldData, 0o755); err != nil { t.Fatal(err) }
	if err := os.WriteFile(filepath.Join(cache, "version.txt"), []byte("1.0.0\n"), 0o600); err != nil { t.Fatal(err) }

	zipPath := filepath.Join(tmp, "zuno.zip")
	writeZipBinary(t, zipPath)
	zipBytes, _ := os.ReadFile(zipPath)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/latest.json" {
			target := ReleaseTarget()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"1.2.3","assets":[{"target":"` + target + `","name":"zuno.zip","url":"http://` + r.Host + `/zuno.zip"}]}`))
			return
		}
		if r.URL.Path == "/zuno.zip" { _, _ = w.Write(zipBytes); return }
		w.WriteHeader(404)
	}))
	defer srv.Close()
	t.Setenv("ZUNO_HOME", home)
	t.Setenv("ZUNO_RELEASE_BASE", srv.URL)
	t.Setenv("ZUNO_BINARY", "")
	t.Setenv("ZUNO_VERSION", "")

	bin, err := EnsureZunoBinaryWithOptions(context.Background(), EnsureBinaryOptions{BinaryUpdate: BinaryUpdateLatest})
	if err != nil { t.Fatalf("EnsureZunoBinaryWithOptions: %v", err) }
	if bin != old { t.Fatalf("bin=%q want %q", bin, old) }
	v, err := os.ReadFile(filepath.Join(cache, "version.txt"))
	if err != nil { t.Fatal(err) }
	if strings.TrimSpace(string(v)) != "1.2.3" { t.Fatalf("version=%q", string(v)) }
}

func TestEnsureZunoBinaryLatestReusesMatchingCache(t *testing.T) {
	if runtime.GOOS == "windows" { t.Skip("zip executable semantics differ on windows") }
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	cache := filepath.Join(home, "sdk", platformKey(runtime.GOOS, runtime.GOARCH))
	if err := os.MkdirAll(cache, 0o755); err != nil { t.Fatal(err) }
	binPath := filepath.Join(cache, binaryName())
	data := make([]byte, 128*1024)
	data[0] = 0x7f
	if err := os.WriteFile(binPath, data, 0o755); err != nil { t.Fatal(err) }
	if err := os.WriteFile(filepath.Join(cache, "version.txt"), []byte("1.2.3\n"), 0o600); err != nil { t.Fatal(err) }
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		if r.URL.Path == "/latest.json" {
			target := ReleaseTarget()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"1.2.3","assets":[{"target":"` + target + `","name":"zuno.zip"}]}`))
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()
	t.Setenv("ZUNO_HOME", home)
	t.Setenv("ZUNO_RELEASE_BASE", srv.URL)
	t.Setenv("ZUNO_BINARY", "")
	t.Setenv("ZUNO_VERSION", "")

	bin, err := EnsureZunoBinaryWithOptions(context.Background(), EnsureBinaryOptions{BinaryUpdate: BinaryUpdateLatest})
	if err != nil { t.Fatalf("EnsureZunoBinaryWithOptions: %v", err) }
	if bin != binPath { t.Fatalf("bin=%q want %q", bin, binPath) }
	if hits != 1 { t.Fatalf("hits=%d", hits) }
}
