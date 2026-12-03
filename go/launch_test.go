package zuno

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestLaunchModelReachesRuntimeAndOverridesEnv(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("capture shell fixture")
	}
	dir := t.TempDir()
	binary := filepath.Join(dir, "capture-env")
	captured := filepath.Join(dir, "model.txt")
	if err := os.WriteFile(binary, []byte("#!/bin/sh\nprintf '%s' \"$ZUNO_MODEL\" > \"$CAPTURE_PATH\"\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	no := false
	_, err := Launch(context.Background(), LaunchOptions{
		Binary:         binary,
		ZunoHome:       filepath.Join(dir, "instance"),
		InheritLogins:  &no,
		StartupTimeout: 2 * time.Second,
		Env:            map[string]string{"CAPTURE_PATH": captured, "ZUNO_MODEL": "unwanted-model"},
		Model:          "openai:gpt-6",
	})
	if err == nil {
		t.Fatal("capture runtime should exit")
	}
	got, err := os.ReadFile(captured)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "openai:gpt-6" {
		t.Fatalf("ZUNO_MODEL = %q, want openai:gpt-6", got)
	}
}
