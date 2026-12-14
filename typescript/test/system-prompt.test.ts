import { test } from "node:test";
import assert from "node:assert/strict";
import { ZunoClient, type CreateSessionOptions } from "../dist/index.js";
import { startMockHarness } from "./mock-harness.ts";

const cases: { name: string; options?: string | CreateSessionOptions; prompt?: string; workingDir?: string }[] = [
  { name: "provided", options: { workingDir: "/project", systemPrompt: "Review precisely.\nKeep Unicode: λ" }, prompt: "Review precisely.\nKeep Unicode: λ", workingDir: "/project" },
  { name: "empty", options: { systemPrompt: "" }, prompt: "" },
  { name: "omitted", options: { workingDir: "/project" }, workingDir: "/project" },
  { name: "undefined", options: { systemPrompt: undefined } },
  { name: "default options", options: {} },
  { name: "no arguments" },
  { name: "legacy working directory", options: "/legacy", workingDir: "/legacy" },
];

for (const { name, options, prompt, workingDir } of cases) {
  test(`createSession system prompt wire behavior: ${name}`, async (t) => {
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
    assert.equal((await client.createSession(options)).session_id, "created");
    assert.equal(requests.length, 1);
    const wire = requests[0];
    assert.equal(wire.req, "create_session");
    assert.equal(wire.working_dir, workingDir);
    assert.equal(wire.system_prompt, prompt);
    assert.equal(Object.hasOwn(wire, "base_prompt"), false);
    assert.equal(Object.hasOwn(wire, "system_prompt"), prompt !== undefined);
    assert.equal(Object.hasOwn(wire, "systemPrompt"), false);
  });
}

for (const supported of [false, true]) {
  test(`createSession base_prompt capability: ${supported}`, async (t) => {
    const requests: any[] = [];
    const server = await startMockHarness({
      capabilities: supported ? ["sessions", "base_prompt"] : ["sessions"],
      onRequest(req, send) {
        requests.push(req);
        send({ v: 1, reply_to: req.id, ev: "attached", session: { session_id: "created" } });
      },
    });
    t.after(() => server.close());
    const client = await ZunoClient.connect({ socketPath: server.socketPath });
    t.after(() => client.close());
    const basePrompt = "  审阅代码。\nλ\n";
    for (const options of [{ basePrompt: "" }, { basePrompt: " \t\n" }, { basePrompt, systemPrompt: "" }]) {
      await assert.rejects(client.createSession(options), { code: "invalid_option" });
    }
    if (!supported) {
      await assert.rejects(client.createSession({ basePrompt }), { code: "unsupported" });
      assert.equal(requests.length, 0);
      return;
    }
    await client.createSession({ basePrompt });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].base_prompt, basePrompt);
    assert.equal(Object.hasOwn(requests[0], "system_prompt"), false);
    assert.equal(Object.hasOwn(requests[0], "basePrompt"), false);
  });
}

test("createSession forwards provider channel and builtin-skill switches", async (t) => {
  const requests: any[] = [];
  const server = await startMockHarness({
    capabilities: ["runtime_commands"],
    onRequest(req, send) {
      requests.push(req);
      if (req.req === "runtime_command") {
        send({
          v: 1,
          reply_to: req.id,
          ev: "runtime_command_result",
          session_id: req.session_id,
          command: req.command,
          data: null,
          message: "ok",
        });
        return;
      }
      send({ v: 1, reply_to: req.id, ev: "attached", session: { session_id: "created" } });
    },
  });
  t.after(() => server.close());
  const client = await ZunoClient.connect({ socketPath: server.socketPath });
  t.after(() => client.close());

  await client.createSession({
    providerChannel: {
      channel_type: "anthropic-compatible",
      base_url: "https://llm.example.com/v1",
      api_key: "sk-test",
      default_model: "test-model",
    },
    disableBuiltinSkills: true,
    disableGlobalSkills: true,
  });
  assert.equal(requests.length, 1);
  const wire = requests[0];
  assert.equal(wire.provider_channel.base_url, "https://llm.example.com/v1");
  assert.equal(wire.provider_channel.channel_type, "anthropic-compatible");
  assert.equal(wire.provider_channel.api_key, "sk-test");
  assert.equal(wire.provider_channel.default_model, "test-model");
  assert.equal(wire.disable_builtin_skills, true);
  assert.equal(wire.disable_global_skills, true);

  // 三态模式随创建请求透传，且优先于兼容布尔 `disableGlobalSkills`。
  requests.length = 0;
  await client.createSession({
    disableGlobalSkills: true,
    globalSkillsMode: "zuno-home-only",
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].global_skills_mode, "zuno-home-only");
  assert.equal(Object.hasOwn(requests[0], "disable_global_skills"), false);

  await client.setGlobalSkillsMode("created", "off");
  const modeRequest = requests.at(-1);
  assert.equal(modeRequest.req, "runtime_command");
  assert.equal(modeRequest.command, "set_global_agents_skills");
  assert.deepEqual(modeRequest.args, ["off"]);

  // 缺省时不携带这两个字段，保持与 Rust SDK 一致的线上形状。
  requests.length = 0;
  await client.createSession({});
  assert.equal(requests.length, 1);
  assert.equal(Object.hasOwn(requests[0], "provider_channel"), false);
  assert.equal(Object.hasOwn(requests[0], "disable_builtin_skills"), false);
  assert.equal(Object.hasOwn(requests[0], "disable_global_skills"), false);
});

for (const supported of [false, true]) {
  test(`createSession parent_agents_md capability: ${supported}`, async (t) => {
    const requests: any[] = [];
    const server = await startMockHarness({
      capabilities: supported ? ["sessions", "parent_agents_md"] : ["sessions"],
      onRequest(req, send) {
        requests.push(req);
        send({ v: 1, reply_to: req.id, ev: "attached", session: { session_id: "created" } });
      },
    });
    t.after(() => server.close());
    const client = await ZunoClient.connect({ socketPath: server.socketPath });
    t.after(() => client.close());
    if (!supported) {
      await assert.rejects(client.createSession({ parentAgentsMD: true }), { code: "unsupported" });
      assert.equal(requests.length, 0);
      return;
    }
    await client.createSession({ parentAgentsMD: true });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].parent_agents_md, true);
    assert.equal(Object.hasOwn(requests[0], "parentAgentsMD"), false);

    // 缺省或显式 false 时不携带字段，保持旧运行时的线上形状。
    requests.length = 0;
    await client.createSession({ parentAgentsMD: false });
    await client.createSession({});
    assert.equal(requests.length, 2);
    for (const wire of requests) {
      assert.equal(Object.hasOwn(wire, "parent_agents_md"), false);
    }
  });
}
