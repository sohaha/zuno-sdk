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

	bin, err := EnsureZunoBinaryWithOptions(context.Background(), EnsureBinaryOptions{BinaryUpdate: BinaryUpdateLatest, PreferGlobalBinary: false})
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

	bin, err := EnsureZunoBinaryWithOptions(context.Background(), EnsureBinaryOptions{BinaryUpdate: BinaryUpdateLatest, PreferGlobalBinary: false})
	if err != nil { t.Fatalf("EnsureZunoBinaryWithOptions: %v", err) }
	if bin != binPath { t.Fatalf("bin=%q want %q", bin, binPath) }
	if hits != 1 { t.Fatalf("hits=%d", hits) }
}

func TestEnsureZunoBinaryLatestPrefersGlobalWhenEnabled(t *testing.T) {
	if runtime.GOOS == "windows" { t.Skip("path executable semantics differ on windows") }
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	cache := filepath.Join(home, "sdk", platformKey(runtime.GOOS, runtime.GOARCH))
	if err := os.MkdirAll(cache, 0o755); err != nil { t.Fatal(err) }
	cacheBin := filepath.Join(cache, binaryName())
	data := make([]byte, 128*1024)
	data[0] = 0x7f
	if err := os.WriteFile(cacheBin, data, 0o755); err != nil { t.Fatal(err) }
	if err := os.WriteFile(filepath.Join(cache, "version.txt"), []byte("1.0.0\n"), 0o600); err != nil { t.Fatal(err) }
	bindir := filepath.Join(tmp, "bin")
	if err := os.MkdirAll(bindir, 0o755); err != nil { t.Fatal(err) }
	globalBin := filepath.Join(bindir, binaryName())
	if err := os.WriteFile(globalBin, data, 0o755); err != nil { t.Fatal(err) }
	manifestHits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		manifestHits++
		w.WriteHeader(404)
	}))
	defer srv.Close()
	t.Setenv("ZUNO_HOME", home)
	t.Setenv("ZUNO_RELEASE_BASE", srv.URL)
	t.Setenv("ZUNO_BINARY", "")
	t.Setenv("ZUNO_VERSION", "")
	t.Setenv("PATH", bindir)
	bin, err := EnsureZunoBinaryWithOptions(context.Background(), EnsureBinaryOptions{BinaryUpdate: BinaryUpdateLatest, PreferGlobalBinary: true})
	if err != nil { t.Fatalf("EnsureZunoBinaryWithOptions: %v", err) }
	if bin != globalBin { t.Fatalf("bin=%q want global %q", bin, globalBin) }
	_ = manifestHits
}

func TestEnsureZunoBinaryUsesCacheByDefaultWhenGlobalExists(t *testing.T) {
	if runtime.GOOS == "windows" { t.Skip("path executable semantics differ on windows") }
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	cache := filepath.Join(home, "sdk", platformKey(runtime.GOOS, runtime.GOARCH))
	if err := os.MkdirAll(cache, 0o755); err != nil { t.Fatal(err) }
	cacheBin := filepath.Join(cache, binaryName())
	data := make([]byte, 128*1024)
	data[0] = 0x7f
	if err := os.WriteFile(cacheBin, data, 0o755); err != nil { t.Fatal(err) }
	bindir := filepath.Join(tmp, "bin")
	if err := os.MkdirAll(bindir, 0o755); err != nil { t.Fatal(err) }
	globalBin := filepath.Join(bindir, binaryName())
	if err := os.WriteFile(globalBin, data, 0o755); err != nil { t.Fatal(err) }
	t.Setenv("ZUNO_HOME", home)
	t.Setenv("ZUNO_BINARY", "")
	t.Setenv("PATH", bindir+string(os.PathListSeparator)+os.Getenv("PATH"))

	bin, err := EnsureZunoBinaryWithOptions(context.Background(), EnsureBinaryOptions{})
	if err != nil { t.Fatalf("EnsureZunoBinaryWithOptions: %v", err) }
	if bin != cacheBin { t.Fatalf("bin=%q want cache %q (default should not prefer global)", bin, cacheBin) }
}

func TestEnsureZunoBinaryCanPreferGlobalOverCache(t *testing.T) {
	if runtime.GOOS == "windows" { t.Skip("path executable semantics differ on windows") }
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	cache := filepath.Join(home, "sdk", platformKey(runtime.GOOS, runtime.GOARCH))
	if err := os.MkdirAll(cache, 0o755); err != nil { t.Fatal(err) }
	cacheBin := filepath.Join(cache, binaryName())
	data := make([]byte, 128*1024)
	data[0] = 0x7f
	if err := os.WriteFile(cacheBin, data, 0o755); err != nil { t.Fatal(err) }
	bindir := filepath.Join(tmp, "bin")
	if err := os.MkdirAll(bindir, 0o755); err != nil { t.Fatal(err) }
	globalBin := filepath.Join(bindir, binaryName())
	if err := os.WriteFile(globalBin, data, 0o755); err != nil { t.Fatal(err) }
	t.Setenv("ZUNO_HOME", home)
	t.Setenv("ZUNO_BINARY", "")
	t.Setenv("PATH", bindir+string(os.PathListSeparator)+os.Getenv("PATH"))
	bin, err := EnsureZunoBinaryWithOptions(context.Background(), EnsureBinaryOptions{PreferGlobalBinary: true})
	if err != nil { t.Fatalf("EnsureZunoBinaryWithOptions: %v", err) }
	if bin != globalBin { t.Fatalf("bin=%q want global %q", bin, globalBin) }
}

func TestEnsureZunoBinaryExplicitEnvWinsOverGlobal(t *testing.T) {
	if runtime.GOOS == "windows" { t.Skip("path executable semantics differ on windows") }
	tmp := t.TempDir()
	bindir := filepath.Join(tmp, "bin")
	if err := os.MkdirAll(bindir, 0o755); err != nil { t.Fatal(err) }
	data := make([]byte, 128*1024)
	data[0] = 0x7f
	globalBin := filepath.Join(bindir, binaryName())
	if err := os.WriteFile(globalBin, data, 0o755); err != nil { t.Fatal(err) }
	explicit := filepath.Join(tmp, "explicit-"+binaryName())
	if err := os.WriteFile(explicit, data, 0o755); err != nil { t.Fatal(err) }
	t.Setenv("ZUNO_BINARY", explicit)
	t.Setenv("PATH", bindir+string(os.PathListSeparator)+os.Getenv("PATH"))
	bin, err := EnsureZunoBinaryWithOptions(context.Background(), EnsureBinaryOptions{})
	if err != nil { t.Fatalf("EnsureZunoBinaryWithOptions: %v", err) }
	if bin != explicit { t.Fatalf("bin=%q want explicit %q", bin, explicit) }
}

func TestDownloadBinaryRetriesTransientFailure(t *testing.T) {
	if runtime.GOOS == "windows" { t.Skip("zip executable semantics differ on windows") }
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	zipPath := filepath.Join(tmp, "zuno.zip")
	writeZipBinary(t, zipPath)
	zipBytes, _ := os.ReadFile(zipPath)
	var manifestHits, zipHits int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/latest.json" {
			manifestHits++
			if manifestHits == 1 {
				w.WriteHeader(502)
				return
			}
			target := ReleaseTarget()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"9.9.9","assets":[{"target":"` + target + `","name":"zuno.zip","url":"http://` + r.Host + `/zuno.zip"}]}`))
			return
		}
		if r.URL.Path == "/zuno.zip" {
			zipHits++
			if zipHits == 1 {
				w.WriteHeader(503)
				return
			}
			_, _ = w.Write(zipBytes)
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()
	t.Setenv("ZUNO_HOME", home)
	t.Setenv("ZUNO_RELEASE_BASE", srv.URL)
	t.Setenv("ZUNO_BINARY", "")
	t.Setenv("ZUNO_VERSION", "")
	t.Setenv("PATH", "") // no global binary

	bin, err := EnsureZunoBinaryWithOptions(context.Background(), EnsureBinaryOptions{PreferGlobalBinary: false})
	if err != nil { t.Fatalf("EnsureZunoBinaryWithOptions: %v", err) }
	if bin == "" { t.Fatal("empty bin") }
	if manifestHits < 2 { t.Fatalf("manifestHits=%d", manifestHits) }
	if zipHits < 2 { t.Fatalf("zipHits=%d", zipHits) }
}
