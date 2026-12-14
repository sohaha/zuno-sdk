package zuno

import (
	"context"
	"errors"
	"testing"
)

func TestCreateSessionBasePrompt(t *testing.T) {
	h := newMockHarness(t)
	ctx := context.Background()
	client, err := Connect(ctx, ConnectOptions{SocketPath: socketPathOf(h)})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	prompt, empty, blank := "  审阅代码。\nλ\n", "", " \t\n"
	for _, tc := range []struct {
		opts CreateSessionOptions
		code string
	}{
		{CreateSessionOptions{BasePrompt: &empty}, CodeInvalidOption},
		{CreateSessionOptions{BasePrompt: &blank}, CodeInvalidOption},
		{CreateSessionOptions{BasePrompt: &prompt, SystemPrompt: &empty}, CodeInvalidOption},
		{CreateSessionOptions{BasePrompt: &prompt}, CodeUnsupported},
	} {
		_, err := client.CreateSession(ctx, tc.opts)
		var sdkErr *HarnessError
		if !errors.As(err, &sdkErr) || sdkErr.Code != tc.code {
			t.Fatalf("want %s, got %v", tc.code, err)
		}
	}
	if _, err := client.CreateSession(ctx, CreateSessionOptions{SystemPrompt: &empty}); err != nil {
		t.Fatal(err)
	}
	client.capabilities = append(client.capabilities, "base_prompt")
	if _, err := client.CreateSession(ctx, CreateSessionOptions{BasePrompt: &prompt}); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	var requests []map[string]any
	for _, req := range h.requests {
		if req["req"] == "create_session" {
			requests = append(requests, req)
		}
	}
	if len(requests) != 2 || requests[0]["system_prompt"] != empty || requests[1]["base_prompt"] != prompt {
		t.Fatalf("unexpected requests: %v", requests)
	}
	if _, ok := requests[0]["base_prompt"]; ok {
		t.Fatal("unexpected base_prompt")
	}
	if _, ok := requests[1]["system_prompt"]; ok {
		t.Fatal("unexpected system_prompt")
	}
}

func TestCreateSessionParentAgentsMD(t *testing.T) {
	h := newMockHarness(t)
	ctx := context.Background()
	client, err := Connect(ctx, ConnectOptions{SocketPath: socketPathOf(h)})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	_, err = client.CreateSession(ctx, CreateSessionOptions{ParentAgentsMD: true})
	var sdkErr *HarnessError
	if !errors.As(err, &sdkErr) || sdkErr.Code != CodeUnsupported {
		t.Fatalf("want %s, got %v", CodeUnsupported, err)
	}
	client.capabilities = append(client.capabilities, "parent_agents_md")
	if _, err := client.CreateSession(ctx, CreateSessionOptions{ParentAgentsMD: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := client.CreateSession(ctx, CreateSessionOptions{}); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	var requests []map[string]any
	for _, req := range h.requests {
		if req["req"] == "create_session" {
			requests = append(requests, req)
		}
	}
	if len(requests) != 2 || requests[0]["parent_agents_md"] != true {
		t.Fatalf("unexpected requests: %v", requests)
	}
	if _, ok := requests[1]["parent_agents_md"]; ok {
		t.Fatal("unexpected parent_agents_md on default options")
	}
}
