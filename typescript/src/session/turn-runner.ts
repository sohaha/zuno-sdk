/**
 * 单回合深 module：订阅、发送、权限应答、事件累积与终止处理。
 *
 * `ZunoClient.run()` 只负责把客户端接线为 `TurnPort`。测试用脚本化事件流
 * 和调用记录驱动同一个 interface，不需要 socket 或 mock harness。
 */

import type { ApiEvent, ImageAttachment, TurnStopReason } from "../protocol/harness-protocol.js";
import { HarnessError } from "../utils/harness-error.js";

export interface TurnPort {
  events(sessionId: string): AsyncIterableIterator<ApiEvent>;
  sendMessage(sessionId: string, content: string, images: ImageAttachment[]): Promise<void>;
  approvePermission(sessionId: string, requestId: string): Promise<void>;
}

export interface TurnRequest {
  sessionId: string;
  content: string;
  images?: ImageAttachment[];
}

export interface TurnRunOptions {
  onEvent?: (event: ApiEvent) => void;
  autoApprove?: boolean;
}

export interface TurnResult {
  /** 自然完成时不存在。失败仍会在 onEvent 之后抛出。 */
  stopReason?: TurnStopReason;
  stopMessage?: string;
  /** 回合内全部助手文本 delta，包括过程叙述。 */
  text: string;
  /** 最后一条已完成的助手消息；旧版 bridge 上为整回合文本。 */
  finalText: string;
  /** 已完成的文本消息。bridge 不支持分帧时为空。 */
  messages: AssistantTextMessage[];
  reasoning: string;
  toolCalls: Array<{ callId: string; name: string; output: string; error?: string }>;
  usage?: { input: number; output: number; cacheReadInput?: number };
}

export interface AssistantTextMessage {
  /** 流内关联 id，不是持久化的历史消息 id。 */
  messageId?: string;
  text: string;
}

class TurnCollector {
  private readonly result: TurnResult = {
    text: "",
    finalText: "",
    messages: [],
    reasoning: "",
    toolCalls: [],
    usage: undefined,
  };
  private readonly parts: AssistantTextMessage[] = [];
  private readonly messagesById = new Map<string, AssistantTextMessage>();
  private readonly completed = new Set<AssistantTextMessage>();

  feed(event: ApiEvent): void {
    switch (event.ev) {
      case "text_delta":
        this.result.text += event.text;
        this.messageFor(event.message_id).text += event.text;
        break;
      case "text_replace":
        this.messageFor(event.message_id).text = event.text;
        this.result.text = this.parts.map((message) => message.text).join("");
        break;
      case "text_done": {
        const key = event.message_id ?? "";
        const message = this.messagesById.get(key);
        if (message) this.completed.add(message);
        // 无 id 的分帧仍会分隔连续的消息。带 key 的消息保留可寻址
        // 能力，供完成之后的权威更正使用。
        if (event.message_id === undefined) this.messagesById.delete(key);
        break;
      }
      case "reasoning_delta":
        this.result.reasoning += event.text;
        break;
      case "tool_done":
        this.result.toolCalls.push({
          callId: event.call_id,
          name: event.name,
          output: event.output,
          error: event.error,
        });
        break;
      case "token_usage":
        this.result.usage = {
          input: event.input,
          output: event.output,
          cacheReadInput: event.cache_read_input,
        };
        break;
      case "turn_stopped":
        this.result.stopReason = event.reason;
        this.result.stopMessage = event.message;
        break;
    }
  }

  finish(): TurnResult {
    this.result.messages = this.parts.filter(
      (message) => this.completed.has(message) && message.text.length > 0,
    );
    // 旧版 bridge 没有 text_done。不要根据推理或工具调用猜边界：
    // 保持历史上的整回合结果。
    this.result.finalText = this.result.messages.at(-1)?.text ?? this.result.text;
    return this.result;
  }

  private messageFor(id?: string): AssistantTextMessage {
    const key = id ?? "";
    let message = this.messagesById.get(key);
    if (!message) {
      message = { text: "", ...(id === undefined ? {} : { messageId: id }) };
      this.messagesById.set(key, message);
      this.parts.push(message);
    }
    return message;
  }
}

export async function runTurn(
  port: TurnPort,
  request: TurnRequest,
  options: TurnRunOptions = {},
): Promise<TurnResult> {
  const stream = port.events(request.sessionId);
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await stream.return?.(undefined as never);
  };

  let failed = false;
  try {
    await port.sendMessage(request.sessionId, request.content, request.images ?? []);
    const collector = new TurnCollector();
    while (true) {
      const next = await stream.next();
      if (next.done) return collector.finish();
      const event = next.value;
      options.onEvent?.(event);
      switch (event.ev) {
        // 这里没有任何强转：事件联合按 `ev` 收窄。这正是把未知类型的
        // 兜底成员挡在 `ApiEvent` 之外的目的，也是让被改名的协议字段
        // 无法通过编译的原因。
        case "permission_request":
          if (options.autoApprove) {
            await port.approvePermission(request.sessionId, event.request_id);
          }
          break;
        case "turn_done":
          return collector.finish();
        case "error":
          throw new HarnessError(event.code ?? "internal", event.message ?? "harness 错误");
        default:
          collector.feed(event);
          break;
      }
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await close();
    } catch (closeError) {
      // 主流程已失败时保留原错误，与 AsyncIteratorClose 的语义一致。
      if (!failed) throw closeError;
    }
  }
}
