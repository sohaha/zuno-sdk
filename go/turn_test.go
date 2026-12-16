package zuno

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func turnTestEvent(kind string, fields map[string]any) Event {
	rawFields := map[string]any{"ev": kind, "session_id": "s1"}
	for key, value := range fields {
		rawFields[key] = value
	}
	raw, err := json.Marshal(rawFields)
	if err != nil {
		panic(err)
	}
	return Event{Kind: kind, SessionID: "s1", raw: raw}
}

type scriptedTurnStream struct {
	events []Event
	index  int
	pulls  int
	closes int
}

func (s *scriptedTurnStream) Next(context.Context) (Event, bool) {
	s.pulls++
	if s.index >= len(s.events) {
		return Event{}, false
	}
	event := s.events[s.index]
	s.index++
	return event, true
}

func (s *scriptedTurnStream) Close() { s.closes++ }

type recordedTurnSend struct {
	sessionID string
	content   string
	images    []ImageAttachment
}

type recordedTurnApproval struct {
	sessionID string
	requestID string
}

type recordedTurn struct {
	stream           *scriptedTurnStream
	subscribeSession string
	order            []string
	sends            []recordedTurnSend
	approvals        []recordedTurnApproval
	sendErr          error
	approveErr       error
	logs             []string
}

func newRecordedTurn(events []Event) *recordedTurn {
	return &recordedTurn{stream: &scriptedTurnStream{events: events}}
}

func (r *recordedTurn) port() turnPort {
	return turnPort{
		subscribe: func(sessionID string) turnStream {
			r.order = append(r.order, "subscribe")
			r.subscribeSession = sessionID
			return r.stream
		},
		send: func(_ context.Context, sessionID, content string, images []ImageAttachment) error {
			r.order = append(r.order, "send")
			r.sends = append(r.sends, recordedTurnSend{
				sessionID: sessionID,
				content:   content,
				images:    images,
			})
			return r.sendErr
		},
		approve: func(_ context.Context, sessionID, requestID string) error {
			r.order = append(r.order, "approve")
			r.approvals = append(r.approvals, recordedTurnApproval{
				sessionID: sessionID,
				requestID: requestID,
			})
			return r.approveErr
		},
		debugf: func(format string, args ...any) {
			r.logs = append(r.logs, fmt.Sprintf(format, args...))
		},
	}
}

func TestRunTurnCollectsFramedTurnAndIgnoresUnknownEvents(t *testing.T) {
	events := []Event{
		turnTestEvent("text_delta", map[string]any{"message_id": "a", "text": "你"}),
		turnTestEvent("text_delta", map[string]any{"message_id": "a", "text": "好"}),
		turnTestEvent("text_done", map[string]any{"message_id": "a"}),
		turnTestEvent("text_delta", map[string]any{"message_id": "b", "text": "在"}),
		turnTestEvent("text_replace", map[string]any{"message_id": "b", "text": "在吗"}),
		turnTestEvent("text_done", map[string]any{"message_id": "b"}),
		turnTestEvent("text_replace", map[string]any{"message_id": "a", "text": "您好"}),
		turnTestEvent("reasoning_delta", map[string]any{"text": "think"}),
		turnTestEvent("future_event", map[string]any{"text": "ignored"}),
		turnTestEvent("tool_done", map[string]any{"call_id": "c1", "name": "bash", "output": "ok"}),
		turnTestEvent("token_usage", map[string]any{"input": 10, "output": 4, "cache_read_input": 2}),
		turnTestEvent("turn_stopped", map[string]any{"reason": "limit_reached", "message": "cap"}),
		turnTestEvent("turn_done", nil),
		turnTestEvent("text_delta", map[string]any{"text": "late"}),
	}
	recorded := newRecordedTurn(events)
	var observed []string
	result, err := runTurn(
		context.Background(),
		recorded.port(),
		turnRequest{SessionID: "s1", Content: "hi"},
		RunOptions{OnEvent: func(event Event) { observed = append(observed, event.Kind) }},
	)
	if err != nil {
		t.Fatalf("runTurn 失败: %v", err)
	}

	if want := "您好" + "在吗"; result.Text != want {
		t.Fatalf("Text 错误: 期望 %q，得到 %q", want, result.Text)
	}
	if result.FinalText != "在吗" {
		t.Fatalf("FinalText 错误: %q", result.FinalText)
	}
	wantMessages := []AssistantTextMessage{
		{MessageID: "a", Text: "您好"},
		{MessageID: "b", Text: "在吗"},
	}
	if !reflect.DeepEqual(result.Messages, wantMessages) {
		t.Fatalf("Messages 错误: %+v", result.Messages)
	}
	if result.Reasoning != "think" {
		t.Fatalf("Reasoning 错误: %q", result.Reasoning)
	}
	wantCalls := []ToolCallResult{{CallID: "c1", Name: "bash", Output: "ok"}}
	if !reflect.DeepEqual(result.ToolCalls, wantCalls) {
		t.Fatalf("ToolCalls 错误: %+v", result.ToolCalls)
	}
	wantUsage := &TurnUsage{Input: 10, Output: 4, CacheReadInput: 2}
	if !reflect.DeepEqual(result.Usage, wantUsage) {
		t.Fatalf("Usage 错误: %+v", result.Usage)
	}
	if result.StopReason != "limit_reached" || result.StopMessage != "cap" {
		t.Fatalf("停止原因错误: %q %q", result.StopReason, result.StopMessage)
	}

	wantObserved := []string{
		"text_delta", "text_delta", "text_done", "text_delta",
		"text_replace", "text_done", "text_replace", "reasoning_delta",
		"future_event", "tool_done", "token_usage", "turn_stopped", "turn_done",
	}
	if !reflect.DeepEqual(observed, wantObserved) {
		t.Fatalf("OnEvent 顺序错误: %v", observed)
	}
	if !reflect.DeepEqual(recorded.order, []string{"subscribe", "send"}) {
		t.Fatalf("调用顺序错误: %v", recorded.order)
	}
	if recorded.subscribeSession != "s1" {
		t.Fatalf("订阅会话错误: %q", recorded.subscribeSession)
	}
	wantSends := []recordedTurnSend{{sessionID: "s1", content: "hi"}}
	if !reflect.DeepEqual(recorded.sends, wantSends) {
		t.Fatalf("发送记录错误: %+v", recorded.sends)
	}
	if recorded.stream.pulls != len(events)-1 || recorded.stream.closes != 1 {
		t.Fatalf("流读数/关闭错误: pulls=%d closes=%d", recorded.stream.pulls, recorded.stream.closes)
	}
	if len(recorded.logs) < 2 || !strings.HasPrefix(recorded.logs[0], "Run start: session=s1") {
		t.Fatalf("缺少开始日志: %v", recorded.logs)
	}
	foundDone := false
	for _, line := range recorded.logs {
		if strings.Contains(line, "Run done: session=s1") {
			foundDone = true
		}
	}
	if !foundDone {
		t.Fatalf("缺少结束日志: %v", recorded.logs)
	}
}

func TestRunTurnKeepsAnonymousSeparatorsAndLegacyFallback(t *testing.T) {
	framed := newRecordedTurn([]Event{
		turnTestEvent("text_delta", map[string]any{"text": "甲"}),
		turnTestEvent("text_done", nil),
		turnTestEvent("text_delta", map[string]any{"text": "乙"}),
		turnTestEvent("turn_done", nil),
	})
	framedResult, err := runTurn(
		context.Background(),
		framed.port(),
		turnRequest{SessionID: "s1", Content: "hi"},
		RunOptions{},
	)
	if err != nil {
		t.Fatalf("runTurn 失败: %v", err)
	}
	if framedResult.Text != "甲乙" || framedResult.FinalText != "甲" {
		t.Fatalf("匿名消息结果错误: text=%q final=%q", framedResult.Text, framedResult.FinalText)
	}
	wantFramed := []AssistantTextMessage{{Text: "甲"}}
	if !reflect.DeepEqual(framedResult.Messages, wantFramed) {
		t.Fatalf("匿名消息列表错误: %+v", framedResult.Messages)
	}

	legacy := newRecordedTurn([]Event{
		turnTestEvent("text_delta", map[string]any{"text": "legacy"}),
		turnTestEvent("tool_done", map[string]any{"call_id": "c1", "name": "bash", "output": "ok"}),
	})
	legacyResult, err := runTurn(
		context.Background(),
		legacy.port(),
		turnRequest{SessionID: "s1", Content: "hi"},
		RunOptions{},
	)
	if err != nil {
		t.Fatalf("runTurn 旧版流失败: %v", err)
	}
	if legacyResult.Text != "legacy" || legacyResult.FinalText != "legacy" {
		t.Fatalf("旧版回退错误: text=%q final=%q", legacyResult.Text, legacyResult.FinalText)
	}
	if len(legacyResult.Messages) != 0 {
		t.Fatalf("旧版流不应有分帧消息: %+v", legacyResult.Messages)
	}
	if legacy.stream.closes != 1 {
		t.Fatalf("自然结束也应关闭订阅: closes=%d", legacy.stream.closes)
	}
}

func TestRunTurnApprovesPermissionsOnlyWhenAutoApproveEnabled(t *testing.T) {
	events := []Event{
		turnTestEvent("permission_request", map[string]any{"request_id": "p1"}),
		turnTestEvent("text_delta", map[string]any{"text": "x"}),
		turnTestEvent("turn_done", nil),
	}

	manual := newRecordedTurn(events)
	manualResult, err := runTurn(
		context.Background(),
		manual.port(),
		turnRequest{SessionID: "s1", Content: "hi"},
		RunOptions{},
	)
	if err != nil {
		t.Fatalf("runTurn 失败: %v", err)
	}
	if manualResult.Text != "x" || len(manual.approvals) != 0 {
		t.Fatalf("手动模式不应批准权限: text=%q approvals=%+v", manualResult.Text, manual.approvals)
	}

	auto := newRecordedTurn(events)
	var observed []string
	autoResult, err := runTurn(
		context.Background(),
		auto.port(),
		turnRequest{SessionID: "s1", Content: "hi"},
		RunOptions{
			AutoApprove: true,
			OnEvent: func(event Event) {
				observed = append(observed, event.Kind)
				if event.Kind == "permission_request" {
					auto.order = append(auto.order, "observed-permission")
				}
			},
		},
	)
	if err != nil {
		t.Fatalf("runTurn 自动批准失败: %v", err)
	}
	if autoResult.Text != "x" {
		t.Fatalf("Text 错误: %q", autoResult.Text)
	}
	wantApprovals := []recordedTurnApproval{{sessionID: "s1", requestID: "p1"}}
	if !reflect.DeepEqual(auto.approvals, wantApprovals) {
		t.Fatalf("权限批准记录错误: %+v", auto.approvals)
	}
	if !reflect.DeepEqual(auto.order, []string{"subscribe", "send", "observed-permission", "approve"}) {
		t.Fatalf("OnEvent 与批准顺序错误: %v", auto.order)
	}
	if !reflect.DeepEqual(observed, []string{"permission_request", "text_delta", "turn_done"}) {
		t.Fatalf("OnEvent 列表错误: %v", observed)
	}
	if auto.stream.closes != 1 {
		t.Fatalf("流关闭次数错误: %d", auto.stream.closes)
	}
}

func TestRunTurnClosesSubscriptionAndPreservesSendError(t *testing.T) {
	sendFailure := errors.New("send failed")
	recorded := newRecordedTurn([]Event{
		turnTestEvent("text_delta", map[string]any{"text": "no"}),
	})
	recorded.sendErr = sendFailure

	result, err := runTurn(
		context.Background(),
		recorded.port(),
		turnRequest{SessionID: "s1", Content: "hi"},
		RunOptions{},
	)
	if result != nil || err != sendFailure {
		t.Fatalf("应返回原发送错误: result=%v err=%v", result, err)
	}
	if !reflect.DeepEqual(recorded.order, []string{"subscribe", "send"}) {
		t.Fatalf("调用顺序错误: %v", recorded.order)
	}
	if recorded.stream.pulls != 0 || recorded.stream.closes != 1 {
		t.Fatalf("发送失败后的流状态错误: pulls=%d closes=%d", recorded.stream.pulls, recorded.stream.closes)
	}
}

func TestRunTurnPropagatesApprovalFailureAndStopsReading(t *testing.T) {
	approveFailure := errors.New("denied")
	recorded := newRecordedTurn([]Event{
		turnTestEvent("permission_request", map[string]any{"request_id": "p1"}),
		turnTestEvent("turn_done", nil),
	})
	recorded.approveErr = approveFailure

	result, err := runTurn(
		context.Background(),
		recorded.port(),
		turnRequest{SessionID: "s1", Content: "hi"},
		RunOptions{AutoApprove: true},
	)
	if result != nil || err != approveFailure {
		t.Fatalf("应返回权限应答错误: result=%v err=%v", result, err)
	}
	wantApprovals := []recordedTurnApproval{{sessionID: "s1", requestID: "p1"}}
	if !reflect.DeepEqual(recorded.approvals, wantApprovals) {
		t.Fatalf("权限批准记录错误: %+v", recorded.approvals)
	}
	if recorded.stream.pulls != 1 || recorded.stream.closes != 1 {
		t.Fatalf("批准失败后的流状态错误: pulls=%d closes=%d", recorded.stream.pulls, recorded.stream.closes)
	}
}

func TestRunTurnMapsErrorEventsAndClosesStream(t *testing.T) {
	recorded := newRecordedTurn([]Event{
		turnTestEvent("text_delta", map[string]any{"text": "partial"}),
		turnTestEvent("error", map[string]any{"code": "busy", "message": "duplicate turn"}),
		turnTestEvent("turn_done", nil),
	})
	var observed []string
	result, err := runTurn(
		context.Background(),
		recorded.port(),
		turnRequest{SessionID: "s1", Content: "hi"},
		RunOptions{OnEvent: func(event Event) { observed = append(observed, event.Kind) }},
	)
	if result != nil {
		t.Fatalf("error 事件不应返回结果: %+v", result)
	}
	var harnessErr *HarnessError
	if !errors.As(err, &harnessErr) {
		t.Fatalf("期望 HarnessError，得到 %T %v", err, err)
	}
	if harnessErr.Code != "busy" || harnessErr.Message != "duplicate turn" {
		t.Fatalf("HarnessError 内容错误: %+v", harnessErr)
	}
	if !reflect.DeepEqual(observed, []string{"text_delta", "error"}) {
		t.Fatalf("OnEvent 列表错误: %v", observed)
	}
	if recorded.stream.pulls != 2 || recorded.stream.closes != 1 {
		t.Fatalf("error 后的流状态错误: pulls=%d closes=%d", recorded.stream.pulls, recorded.stream.closes)
	}

	defaults := newRecordedTurn([]Event{turnTestEvent("error", nil)})
	result, err = runTurn(
		context.Background(),
		defaults.port(),
		turnRequest{SessionID: "s1", Content: "hi"},
		RunOptions{},
	)
	if result != nil {
		t.Fatalf("默认 error 不应返回结果: %+v", result)
	}
	harnessErr = nil
	if !errors.As(err, &harnessErr) {
		t.Fatalf("期望 HarnessError，得到 %T %v", err, err)
	}
	if harnessErr.Code != "" || harnessErr.Message != "" {
		t.Fatalf("默认错误应保持空字段: %+v", harnessErr)
	}
	if defaults.stream.closes != 1 {
		t.Fatalf("默认 error 后应关闭订阅: closes=%d", defaults.stream.closes)
	}
}

func TestRunTurnReturnsContextErrorWhenStreamEndsAfterCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	recorded := newRecordedTurn(nil)

	result, err := runTurn(
		ctx,
		recorded.port(),
		turnRequest{SessionID: "s1", Content: "hi"},
		RunOptions{},
	)
	if result != nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("应返回 context.Canceled: result=%v err=%v", result, err)
	}
	if recorded.stream.closes != 1 {
		t.Fatalf("取消后应关闭订阅: closes=%d", recorded.stream.closes)
	}
}
