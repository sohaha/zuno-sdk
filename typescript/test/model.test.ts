import { test } from "node:test";
import assert from "node:assert/strict";
import { ZunoClient } from "../dist/index.js";
import { startMockHarness } from "./mock-harness.ts";

test("createSession forwards the requested model on the create_session frame", async (t) => {
  const requests: any[] = [];
  const server = await startMockHarness({
    onRequest(req, send) {
      requests.push(req);
      send({ v: 1, reply_to: req.id, ev: "attached", session: { session_id: "created" } });
    },
  });
  t.after(() => server.close());
  const client = await ZunoClient.connect({ socketPath: server.socketPath });
  t.after(() => client.close());

  await client.createSession({ model: "claude-opus-5" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].req, "create_session");
  assert.equal(requests[0].model, "claude-opus-5");

  requests.length = 0;
  await client.createSession({});
  assert.equal(requests.length, 1);
  assert.equal(Object.hasOwn(requests[0], "model"), false);
});
