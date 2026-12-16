import { test } from "node:test";
import assert from "node:assert/strict";
import { HarnessError } from "../dist/index.js";
import {
  runTurn,
  type TurnPort,
} from "../dist/session/turn-runner.js";

type TestEvent = { ev: string; session_id: string; [key: string]: unknown };

function event(ev: string, fields: Record<string, unknown> = {}): TestEvent {
  return { ev, session_id: "s1", ...fields };
}

function scriptedStream(events: TestEvent[], options: { returnError?: unknown } = {}) {
  const state = { pulls: 0, returns: 0 };
  const stream: AsyncIterableIterator<any> = {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      state.pulls += 1;
      const value = events[state.pulls - 1];
      if (value === undefined) return { value: undefined, done: true };
      return { value, done: false };
    },
    async return() {
      state.returns += 1;
      if (options.returnError !== undefined) throw options.returnError;
      return { value: undefined, done: true };
    },
  };
  return { stream, state };
}

function recordedPort(
  stream: AsyncIterableIterator<any>,
  failures: { send?: unknown; approve?: unknown } = {},
) {
  const calls = {
    order: [] as string[],
    eventsSessions: [] as string[],
    sends: [] as Array<{ sessionId: string; content: string; images: unknown[] }>,
    approvals: [] as Array<{ sessionId: string; requestId: string }>,
  };
  const port: TurnPort = {
    events(sessionId) {
      calls.order.push("events");
      calls.eventsSessions.push(sessionId);
      return stream;
    },
    async sendMessage(sessionId, content, images) {
      calls.order.push("send");
      calls.sends.push({ sessionId, content, images });
      if (failures.send !== undefined) throw failures.send;
    },
    async approvePermission(sessionId, requestId) {
      calls.order.push("approve");
      calls.approvals.push({ sessionId, requestId });
      if (failures.approve !== undefined) throw failures.approve;
    },
  };
  return { port, calls };
}

test("turn runner collects a framed turn, ignores unknown events, and closes the stream once", async () => {
  const events = [
    event("text_delta", { message_id: "a", text: "你" }),
    event("text_delta", { message_id: "a", text: "好" }),
    event("text_done", { message_id: "a" }),
    event("text_delta", { message_id: "b", text: "在" }),
    event("text_replace", { message_id: "b", text: "在吗" }),
    event("text_done", { message_id: "b" }),
    event("text_replace", { message_id: "a", text: "您好" }),
    event("reasoning_delta", { text: "think" }),
    event("future_event", { text: "ignored" }),
    event("tool_done", { call_id: "c1", name: "bash", output: "ok" }),
    event("token_usage", { input: 10, output: 4, cache_read_input: 2 }),
    event("turn_stopped", { reason: "limit_reached", message: "cap" }),
    event("turn_done"),
    event("text_delta", { text: "late" }),
  ];
  const { stream, state } = scriptedStream(events);
  const { port, calls } = recordedPort(stream);
  const observed: string[] = [];

  const result = await runTurn(
    port,
    { sessionId: "s1", content: "hi" },
    { onEvent: (seen) => observed.push(seen.ev) },
  );

  assert.equal(result.text, "您好" + "在吗");
  assert.equal(result.finalText, "在吗");
  assert.deepEqual(result.messages, [
    { messageId: "a", text: "您好" },
    { messageId: "b", text: "在吗" },
  ]);
  assert.equal(result.reasoning, "think");
  assert.deepEqual(result.toolCalls, [
    { callId: "c1", name: "bash", output: "ok", error: undefined },
  ]);
  assert.deepEqual(result.usage, { input: 10, output: 4, cacheReadInput: 2 });
  assert.equal(result.stopReason, "limit_reached");
  assert.equal(result.stopMessage, "cap");
  assert.deepEqual(observed, events.slice(0, -1).map((item) => item.ev));
  assert.deepEqual(calls.order, ["events", "send"]);
  assert.deepEqual(calls.eventsSessions, ["s1"]);
  assert.deepEqual(calls.sends, [{ sessionId: "s1", content: "hi", images: [] }]);
  assert.equal(state.pulls, events.length - 1);
  assert.equal(state.returns, 1);
});

test("turn runner keeps anonymous message separators and legacy whole-turn fallback", async () => {
  const framed = scriptedStream([
    event("text_delta", { text: "甲" }),
    event("text_done"),
    event("text_delta", { text: "乙" }),
    event("turn_done"),
  ]);
  const framedResult = await runTurn(
    recordedPort(framed.stream).port,
    { sessionId: "s1", content: "hi" },
  );

  assert.equal(framedResult.text, "甲乙");
  assert.equal(framedResult.finalText, "甲");
  assert.deepEqual(framedResult.messages, [{ text: "甲" }]);

  const legacy = scriptedStream([
    event("text_delta", { text: "legacy" }),
    event("tool_done", { call_id: "c1", name: "bash", output: "ok" }),
  ]);
  const legacyResult = await runTurn(
    recordedPort(legacy.stream).port,
    { sessionId: "s1", content: "hi" },
  );

  assert.equal(legacyResult.text, "legacy");
  assert.equal(legacyResult.finalText, "legacy");
  assert.deepEqual(legacyResult.messages, []);
  assert.equal(legacy.state.returns, 1);
});

test("turn runner approves permissions after onEvent only when autoApprove is enabled", async () => {
  const events = [
    event("permission_request", { request_id: "p1" }),
    event("text_delta", { text: "x" }),
    event("turn_done"),
  ];

  const manualStream = scriptedStream(events);
  const manual = recordedPort(manualStream.stream);
  const manualResult = await runTurn(
    manual.port,
    { sessionId: "s1", content: "hi" },
  );
  assert.equal(manualResult.text, "x");
  assert.deepEqual(manual.calls.approvals, []);

  const autoStream = scriptedStream(events);
  const auto = recordedPort(autoStream.stream);
  const observed: string[] = [];
  const autoResult = await runTurn(
    auto.port,
    { sessionId: "s1", content: "hi" },
    {
      autoApprove: true,
      onEvent: (seen) => {
        observed.push(seen.ev);
        if (seen.ev === "permission_request") auto.calls.order.push("observed-permission");
      },
    },
  );

  assert.equal(autoResult.text, "x");
  assert.deepEqual(auto.calls.approvals, [{ sessionId: "s1", requestId: "p1" }]);
  assert.deepEqual(auto.calls.order, ["events", "send", "observed-permission", "approve"]);
  assert.deepEqual(observed, ["permission_request", "text_delta", "turn_done"]);
  assert.equal(autoStream.state.returns, 1);
});

test("turn runner closes the subscription and preserves the send error", async () => {
  const sendFailure = new Error("send failed");
  const { stream, state } = scriptedStream([event("text_delta", { text: "no" })]);
  const { port, calls } = recordedPort(stream, { send: sendFailure });

  await assert.rejects(
    () => runTurn(port, { sessionId: "s1", content: "hi" }),
    (error: unknown) => error === sendFailure,
  );
  assert.deepEqual(calls.order, ["events", "send"]);
  assert.equal(state.pulls, 0);
  assert.equal(state.returns, 1);

  const closeFailure = new Error("close failed");
  const broken = scriptedStream([], { returnError: closeFailure });
  const brokenPort = recordedPort(broken.stream, { send: sendFailure });
  await assert.rejects(
    () => runTurn(brokenPort.port, { sessionId: "s1", content: "hi" }),
    (error: unknown) => error === sendFailure,
  );
  assert.equal(broken.state.returns, 1);
});

test("turn runner propagates approval failure and closes without reading further events", async () => {
  const approveFailure = new Error("denied");
  const { stream, state } = scriptedStream([
    event("permission_request", { request_id: "p1" }),
    event("turn_done"),
  ]);
  const { port, calls } = recordedPort(stream, { approve: approveFailure });

  await assert.rejects(
    () =>
      runTurn(
        port,
        { sessionId: "s1", content: "hi" },
        { autoApprove: true },
      ),
    (error: unknown) => error === approveFailure,
  );
  assert.deepEqual(calls.approvals, [{ sessionId: "s1", requestId: "p1" }]);
  assert.equal(state.pulls, 1);
  assert.equal(state.returns, 1);
});

test("turn runner maps error events and closes before stopping", async () => {
  const { stream, state } = scriptedStream([
    event("text_delta", { text: "partial" }),
    event("error", { code: "busy", message: "duplicate turn" }),
    event("turn_done"),
  ]);
  const observed: string[] = [];
  await assert.rejects(
    () =>
      runTurn(
        recordedPort(stream).port,
        { sessionId: "s1", content: "hi" },
        { onEvent: (seen) => observed.push(seen.ev) },
      ),
    (error: unknown) => {
      assert.ok(error instanceof HarnessError);
      assert.equal(error.code, "busy");
      assert.equal(error.message, "busy: duplicate turn");
      return true;
    },
  );
  assert.deepEqual(observed, ["text_delta", "error"]);
  assert.equal(state.pulls, 2);
  assert.equal(state.returns, 1);

  const defaults = scriptedStream([event("error")]);
  await assert.rejects(
    () =>
      runTurn(
        recordedPort(defaults.stream).port,
        { sessionId: "s1", content: "hi" },
      ),
    (error: unknown) => {
      assert.ok(error instanceof HarnessError);
      assert.equal(error.code, "internal");
      assert.equal(error.message, "internal: harness 错误");
      return true;
    },
  );
  assert.equal(defaults.state.returns, 1);

  const broken = scriptedStream(
    [event("error", { code: "busy", message: "duplicate turn" })],
    { returnError: new Error("close failed") },
  );
  await assert.rejects(
    () =>
      runTurn(
        recordedPort(broken.stream).port,
        { sessionId: "s1", content: "hi" },
      ),
    (error: unknown) => {
      assert.ok(error instanceof HarnessError);
      assert.equal(error.code, "busy");
      return true;
    },
  );
  assert.equal(broken.state.returns, 1);
});
