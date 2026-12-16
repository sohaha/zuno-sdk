package zuno

import (
	"context"
	"strings"
)

// RunOptions 描述 Run 的参数。
type RunOptions struct {
	// Images 是给消息附加的图片。
	Images []ImageAttachment
	// OnEvent 收到每个流事件时回调（在回合结束前同步调用）。
	OnEvent func(event Event)
	// AutoApprove 自动应答权限请求。
	//
	// 仅在服务端声明 permissions 能力时才有意义；
	// 否则不会发出任何权限请求，此选项为空操作。
	AutoApprove bool
}

// turnStream 是回合订阅需要的最小事件流。
type turnStream interface {
	Next(ctx context.Context) (Event, bool)
	Close()
}

// turnPort 是回合深 module 的本地接缝。生产 adapter 包装 Client；
// 测试 adapter 提供脚本化事件流与调用记录。
type turnPort struct {
	subscribe func(sessionID string) turnStream
	send      func(ctx context.Context, sessionID, content string, images []ImageAttachment) error
	approve   func(ctx context.Context, sessionID, requestID string) error
	debugf    func(format string, args ...any)
}

type turnRequest struct {
	SessionID string
	Content   string
	Images    []ImageAttachment
}

// turnCollector 是私有归约器：只累积结果，不处理副作用与终止。
type turnCollector struct {
	result       *TurnResult
	parts        []*AssistantTextMessage
	messagesByID map[string]*AssistantTextMessage
	completed    map[*AssistantTextMessage]bool
}

func newTurnCollector() *turnCollector {
	return &turnCollector{
		result: &TurnResult{
			Messages:  []AssistantTextMessage{},
			Reasoning: "",
			ToolCalls: []ToolCallResult{},
		},
		messagesByID: map[string]*AssistantTextMessage{},
		completed:    map[*AssistantTextMessage]bool{},
	}
}

func (tc *turnCollector) messageFor(id string) *AssistantTextMessage {
	message, ok := tc.messagesByID[id]
	if !ok {
		message = &AssistantTextMessage{MessageID: id}
		tc.messagesByID[id] = message
		tc.parts = append(tc.parts, message)
	}
	return message
}

func (tc *turnCollector) feed(event Event) {
	switch event.Kind {
	case "text_delta":
		tc.result.Text += event.Str("text")
		tc.messageFor(event.Str("message_id")).Text += event.Str("text")
	case "text_replace":
		tc.messageFor(event.Str("message_id")).Text = event.Str("text")
		var combined strings.Builder
		for _, message := range tc.parts {
			combined.WriteString(message.Text)
		}
		tc.result.Text = combined.String()
	case "text_done":
		key := event.Str("message_id")
		if message, ok := tc.messagesByID[key]; ok {
			tc.completed[message] = true
			// 无 id 的分帧仍会分隔连续的消息。带 key 的消息保留可寻址
			// 能力，供完成之后的权威更正使用。
			if key == "" {
				delete(tc.messagesByID, key)
			}
		}
	case "reasoning_delta":
		tc.result.Reasoning += event.Str("text")
	case "tool_done":
		tc.result.ToolCalls = append(tc.result.ToolCalls, ToolCallResult{
			CallID: event.Str("call_id"),
			Name:   event.Str("name"),
			Output: event.Str("output"),
			Error:  event.Str("error"),
		})
	case "token_usage":
		tc.result.Usage = &TurnUsage{
			Input:          event.Int("input"),
			Output:         event.Int("output"),
			CacheReadInput: event.Int("cache_read_input"),
		}
	case "turn_stopped":
		tc.result.StopReason = event.Str("reason")
		tc.result.StopMessage = event.Str("message")
	}
}

func (tc *turnCollector) finish() *TurnResult {
	messages := []AssistantTextMessage{}
	for _, message := range tc.parts {
		if tc.completed[message] && message.Text != "" {
			messages = append(messages, *message)
		}
	}
	tc.result.Messages = messages
	// 旧版 bridge 没有 text_done。不要根据推理或工具调用猜边界：
	// 保持历史上的整回合结果。
	if len(messages) > 0 {
		tc.result.FinalText = messages[len(messages)-1].Text
	} else {
		tc.result.FinalText = tc.result.Text
	}
	return tc.result
}

// Run 发送一条消息并收集助手回复，直到回合结束。
//
// 脚本用的便捷路径：一次调用进，一个回合的文本和工具调用出。
// Text 包含回合内所有叙述。只要最后一条分帧助手消息用 FinalText。
// 流式消费方应改用 SubscribeSession。
func (c *Client) Run(ctx context.Context, sessionID, content string, options RunOptions) (*TurnResult, error) {
	return runTurn(ctx, c.turnPort(), turnRequest{
		SessionID: sessionID,
		Content:   content,
		Images:    options.Images,
	}, options)
}

func (c *Client) turnPort() turnPort {
	return turnPort{
		subscribe: func(sessionID string) turnStream {
			return c.SubscribeSession(sessionID)
		},
		send: func(ctx context.Context, sessionID, content string, images []ImageAttachment) error {
			waitAccept := true
			return c.SendMessage(ctx, sessionID, content, SendMessageOptions{
				Images:        images,
				WaitForAccept: &waitAccept,
			})
		},
		approve: func(ctx context.Context, sessionID, requestID string) error {
			return c.RespondToPermission(ctx, sessionID, requestID, PermissionAllow)
		},
		debugf: c.debugf,
	}
}

func runTurn(ctx context.Context, port turnPort, request turnRequest, options RunOptions) (*TurnResult, error) {
	debugf := func(format string, args ...any) {
		if port.debugf != nil {
			port.debugf(format, args...)
		}
	}
	debugf("Run start: session=%s content=%q images=%d auto_approve=%v", request.SessionID, truncateDebug(request.Content, 4000), len(request.Images), options.AutoApprove)
	stream := port.subscribe(request.SessionID)
	defer stream.Close()

	if err := port.send(ctx, request.SessionID, request.Content, request.Images); err != nil {
		debugf("Run send error: session=%s err=%v", request.SessionID, err)
		return nil, err
	}

	collector := newTurnCollector()
	for {
		event, ok := stream.Next(ctx)
		if !ok {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return collector.finish(), nil
		}
		if options.OnEvent != nil {
			options.OnEvent(event)
		}
		switch event.Kind {
		case "permission_request":
			if options.AutoApprove {
				if err := port.approve(ctx, request.SessionID, event.Str("request_id")); err != nil {
					return nil, err
				}
			}
		case "turn_done":
			out := collector.finish()
			debugf("Run done: session=%s final_len=%d tool_calls=%d usage=%v stop_reason=%s", request.SessionID, len(out.FinalText), len(out.ToolCalls), out.Usage, out.StopReason)
			debugf("Run final_text: session=%s text=%q", request.SessionID, truncateDebug(out.FinalText, 8000))
			return out, nil
		case "error":
			err := newError(event.Str("code"), event.Str("message"))
			debugf("Run error event: session=%s err=%v", request.SessionID, err)
			return nil, err
		default:
			collector.feed(event)
		}
	}
}
