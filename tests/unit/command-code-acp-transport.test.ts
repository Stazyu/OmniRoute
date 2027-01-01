import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cc-acp-transport-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const { CommandCodeExecutor } = await import("../../open-sse/executors/commandCode.ts");
const {
  commandCodeTransportOf,
  isCommandCodeAcpConnection,
  resolveCommandCodeTransport,
} = await import("../../open-sse/services/commandCodeTransport.ts");
const {
  mapCommandCodeAcpEffort,
  parseCommandCodeAcpRequest,
} = await import("../../open-sse/executors/commandCode/acpPrompt.ts");
const {
  extractBridgedToolName,
  startCommandCodeMcpBridge,
} = await import("../../open-sse/services/commandCodeAcpMcpBridge.ts");
const {
  COMMAND_CODE_ACP_SPAWN_ARGS,
  COMMAND_CODE_BUILTIN_TOOL_DENY_RULES,
  CommandCodeAcpError,
  __setCommandCodeAcpRunnerForTesting,
  __setCommandCodeAcpSpawnForTesting,
  classifyCommandCodeAcpError,
  runCommandCodeAcpTurn,
  shutdownCommandCodeAcpPool,
} = await import("../../open-sse/services/commandCodeAcpClient.ts");
const core = await import("../../src/lib/db/core.ts");

const SAMPLE_PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

type RpcMessage = Record<string, unknown>;

interface FakeAcpChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  pid: number;
  kill: () => boolean;
  send: (msg: RpcMessage) => void;
  received: RpcMessage[];
}

function createFakeAcpChild(
  onMessage: (msg: RpcMessage, child: FakeAcpChild) => void
): FakeAcpChild {
  const emitter = new EventEmitter() as FakeAcpChild;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const received: RpcMessage[] = [];
  let buf = "";

  emitter.stdin = stdin;
  emitter.stdout = stdout;
  emitter.stderr = stderr;
  emitter.pid = 999999;
  emitter.received = received;
  emitter.send = (msg: RpcMessage) => {
    stdout.write(`${JSON.stringify(msg)}\n`);
  };
  emitter.kill = () => {
    setImmediate(() => {
      emitter.emit("exit", 0, null);
      emitter.emit("close", 0, null);
    });
    return true;
  };

  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const parsed = JSON.parse(line) as RpcMessage;
      received.push(parsed);
      onMessage(parsed, emitter);
    }
  });

  return emitter;
}

test.afterEach(async () => {
  __setCommandCodeAcpRunnerForTesting(null);
  __setCommandCodeAcpSpawnForTesting(null);
  await shutdownCommandCodeAcpPool();
});

test.after(async () => {
  __setCommandCodeAcpRunnerForTesting(null);
  __setCommandCodeAcpSpawnForTesting(null);
  await shutdownCommandCodeAcpPool();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── 1. Transport resolution ──────────────────────────────────────────────────

test("resolveCommandCodeTransport defaults to http and honors connection > env precedence", () => {
  assert.equal(resolveCommandCodeTransport(null, {}), "http");
  assert.equal(resolveCommandCodeTransport({}, { COMMAND_CODE_CLI_TRANSPORT: "acp" }), "acp");
  assert.equal(resolveCommandCodeTransport({}, { COMMAND_CODE_CLI_TRANSPORT: "ACP" }), "acp");
  assert.equal(resolveCommandCodeTransport({}, { COMMAND_CODE_CLI_TRANSPORT: "typo" }), "http");

  // Per-connection transport overrides deployment env in both directions.
  assert.equal(
    resolveCommandCodeTransport(
      { providerSpecificData: { transport: "http" } },
      { COMMAND_CODE_CLI_TRANSPORT: "acp" }
    ),
    "http"
  );
  assert.equal(
    resolveCommandCodeTransport({ providerSpecificData: { transport: "acp" } }, {}),
    "acp"
  );
  assert.equal(commandCodeTransportOf({ transport: "acp" }), "acp");
  assert.equal(commandCodeTransportOf({ transport: "http" }), "http");
  assert.equal(commandCodeTransportOf({}), null);
});

test("isCommandCodeAcpConnection matches command-code and cmd alias only", () => {
  assert.equal(
    isCommandCodeAcpConnection({
      provider: "command-code",
      providerSpecificData: { transport: "acp" },
    }),
    true
  );
  assert.equal(
    isCommandCodeAcpConnection({
      provider: "cmd",
      providerSpecificData: { transport: "acp" },
    }),
    true
  );
  assert.equal(
    isCommandCodeAcpConnection({
      provider: "openai",
      providerSpecificData: { transport: "acp" },
    }),
    false
  );
});

// ── 2. Prompt rendering & normalization ──────────────────────────────────────

test("parseCommandCodeAcpRequest normalizes OpenAI Chat messages, images, tools, and effort", () => {
  const parsed = parseCommandCodeAcpRequest("cmd/deepseek/deepseek-v4.1-flash", {
    model: "cmd/deepseek/deepseek-v4.1-flash",
    reasoning_effort: "xhigh",
    messages: [
      { role: "system", content: "Be concise." },
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this screenshot?" },
          { type: "image_url", image_url: { url: SAMPLE_PNG_DATA_URI } },
        ],
      },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "lookup_doc",
          description: "Search docs",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      },
    ],
    tool_choice: { type: "function", function: { name: "lookup_doc" } },
  });

  assert.equal(parsed.wireModel, "deepseek/deepseek-v4.1-flash");
  assert.equal(parsed.wireFormat, "openai");
  assert.equal(parsed.effort, "max");
  assert.equal(parsed.tools.length, 1);
  assert.equal(parsed.tools[0].name, "lookup_doc");
  assert.deepEqual(parsed.requiredToolNames, ["lookup_doc"]);

  const textBlock = parsed.prompt.find((p) => p.type === "text");
  const imageBlock = parsed.prompt.find((p) => p.type === "image");
  assert.ok(textBlock && textBlock.type === "text");
  assert.match(textBlock.text, /Be concise\./);
  assert.match(textBlock.text, /What is in this screenshot\?/);
  assert.match(textBlock.text, /`lookup_doc`/);
  assert.ok(imageBlock && imageBlock.type === "image");
  assert.equal(imageBlock.mimeType, "image/png");
  assert.ok(imageBlock.data.startsWith("iVBORw0KGgo"));
});

test("parseCommandCodeAcpRequest detects Claude and Responses wire formats", () => {
  const claude = parseCommandCodeAcpRequest("claude-sonnet-4-6", {
    system: "System rule",
    messages: [{ role: "user", content: [{ type: "text", text: "Hi Claude" }] }],
    tools: [{ name: "ping", description: "Ping host", input_schema: { type: "object" } }],
    tool_choice: { type: "none" },
    thinking: { type: "disabled" },
  });
  assert.equal(claude.wireFormat, "claude");
  assert.equal(claude.tools.length, 0);
  assert.equal(claude.effort, "off");

  const responses = parseCommandCodeAcpRequest("gpt-5.4", {
    instructions: "Follow rules",
    input: [
      { role: "user", content: [{ type: "input_text", text: "Check" }] },
      { type: "function_call", call_id: "c1", name: "calc", arguments: '{"a":1}' },
      { type: "function_call_output", call_id: "c1", output: "2" },
    ],
    reasoning: { effort: "minimal" },
  });
  assert.equal(responses.wireFormat, "openai-responses");
  assert.equal(responses.effort, "low");
  const promptText = responses.prompt[0];
  assert.equal(promptText.type, "text");
  if (promptText.type === "text") {
    assert.match(promptText.text, /Follow rules/);
    assert.match(promptText.text, /calc\(\{"a":1\}\)/);
    assert.match(promptText.text, /tool \(c1\)/i);
  }
  assert.equal(mapCommandCodeAcpEffort({ reasoning_effort: "none" }), "off");
  assert.equal(mapCommandCodeAcpEffort({ reasoning_effort: "medium" }), "default");
});

test("parseCommandCodeAcpRequest lists explicit mcp__client_tools__ names and keeps an append-only prefix across turns", () => {
  const tools = [
    { type: "function", function: { name: "bash", parameters: { type: "object" } } },
    { type: "function", function: { name: "read", parameters: { type: "object" } } },
  ];
  const turn1 = parseCommandCodeAcpRequest("deepseek/deepseek-v4.1-flash", {
    messages: [
      { role: "system", content: "Project root is c:/Users/dev/app." },
      { role: "user", content: "Find export feature" },
    ],
    tools,
  });
  const turn2 = parseCommandCodeAcpRequest("deepseek/deepseek-v4.1-flash", {
    messages: [
      { role: "system", content: "Project root is c:/Users/dev/app." },
      { role: "user", content: "Find export feature" },
      {
        role: "assistant",
        content: "Checking",
        tool_calls: [{ id: "tc1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }],
      },
      { role: "tool", tool_call_id: "tc1", content: "src/\npackage.json" },
    ],
    tools,
  });

  const t1 = turn1.prompt[0];
  const t2 = turn2.prompt[0];
  assert.equal(t1.type, "text");
  assert.equal(t2.type, "text");
  if (t1.type === "text" && t2.type === "text") {
    assert.match(t1.text, /mcp__client_tools__bash, mcp__client_tools__read/);
    assert.match(t1.text, /MUST NEVER be called/);
    assert.ok(
      t2.text.startsWith(t1.text),
      "Turn 1 prompt must remain an exact prefix of Turn 2 for prompt caching"
    );
  }
});

// ── 3. Loopback HTTP MCP bridge ──────────────────────────────────────────────

test("startCommandCodeMcpBridge guards its token path and captures parallel tool calls", async () => {
  let handoffCount = 0;
  let resolveHandoff!: () => void;
  const handoffDone = new Promise<void>((resolve) => {
    resolveHandoff = resolve;
  });

  const bridge = await startCommandCodeMcpBridge({
    tools: [
      { name: "get_weather", description: "Weather", inputSchema: { type: "object" } },
      { name: "get_time", description: "Time", inputSchema: { type: "object" } },
    ],
    handoffDebounceMs: 25,
    onToolCallsReady: () => {
      handoffCount += 1;
      resolveHandoff();
    },
  });

  try {
    const parsedUrl = new URL(bridge.url);
    const badPathRes = await fetch(`http://127.0.0.1:${parsedUrl.port}/wrong-token`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(badPathRes.status, 404);

    const initRes = await fetch(bridge.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } };
    assert.equal(initJson.result.serverInfo.name, "client_tools");

    const listRes = await fetch(bridge.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(
      listJson.result.tools.map((t) => t.name),
      ["get_weather", "get_time"]
    );

    // Parallel tool calls within debounce window both get captured before a single handoff.
    await Promise.all([
      fetch(bridge.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_weather", arguments: { city: "Tokyo" } },
        }),
      }),
      fetch(bridge.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "get_time", arguments: { city: "Tokyo" } },
        }),
      }),
    ]);

    await handoffDone;
    assert.equal(handoffCount, 1);
    const calls = bridge.getCapturedCalls();
    assert.equal(calls.length, 2);
    assert.deepEqual(
      calls.map((c) => c.name).sort(),
      ["get_time", "get_weather"]
    );
    assert.equal(
      extractBridgedToolName({ title: "mcp__client_tools__get_weather" }),
      "get_weather"
    );
    assert.equal(extractBridgedToolName({ title: "Shell: rm -rf /" }), "");
  } finally {
    await bridge.close();
  }
});

// ── 4. ACP stdio client lifecycle, security lockdown, pooling & tool handoff ─

test("runCommandCodeAcpTurn enforces plan mode without tools, streams chunks, and pools worker", async () => {
  let spawnCount = 0;
  let sessionCounter = 0;
  const methodsSeen: string[] = [];

  __setCommandCodeAcpSpawnForTesting(() => {
    spawnCount += 1;
    return createFakeAcpChild((msg, child) => {
      const method = String(msg.method || "");
      methodsSeen.push(method);
      const id = msg.id;
      if (method === "initialize") {
        child.send({
          jsonrpc: "2.0",
          id,
          result: { agentInfo: { name: "Command Code", version: "1.96.2" } },
        });
      } else if (method === "session/new") {
        sessionCounter += 1;
        child.send({
          jsonrpc: "2.0",
          id,
          result: {
            sessionId: `sess-${sessionCounter}`,
            modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] },
            models: {
              currentModelId: "deepseek/deepseek-v4-pro",
              availableModels: [
                { modelId: "deepseek/deepseek-v4-pro" },
                { modelId: "deepseek/deepseek-v4.1-flash" },
              ],
            },
            configOptions: [
              { id: "effort", options: [{ value: "default" }, { value: "low" }, { value: "high" }] },
            ],
          },
        });
      } else if (
        method === "session/set_mode" ||
        method === "session/set_model" ||
        method === "session/set_config_option" ||
        method === "session/close"
      ) {
        child.send({ jsonrpc: "2.0", id, result: {} });
      } else if (method === "session/prompt") {
        const sid = (msg.params as Record<string, unknown>).sessionId;
        child.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking." } },
          },
        });
        child.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
          },
        });
        child.send({
          jsonrpc: "2.0",
          id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 100, outputTokens: 5, cachedReadTokens: 40, totalTokens: 105 },
          },
        });
      }
    });
  });

  const thoughts: string[] = [];
  const texts: string[] = [];
  const first = await runCommandCodeAcpTurn({
    model: "deepseek/deepseek-v4.1-flash",
    prompt: [{ type: "text", text: "Say OK" }],
    tools: [],
    effort: "high",
    onThought: (t) => thoughts.push(t),
    onText: (t) => texts.push(t),
  });

  assert.equal(first.text, "OK");
  assert.equal(first.reasoning, "Thinking.");
  assert.deepEqual(thoughts, ["Thinking."]);
  assert.deepEqual(texts, ["OK"]);
  assert.equal(first.usage?.cachedReadTokens, 40);
  assert.ok(methodsSeen.includes("session/set_mode"));
  assert.ok(methodsSeen.includes("session/set_model"));
  assert.ok(methodsSeen.includes("session/set_config_option"));
  assert.ok(methodsSeen.includes("session/close"));

  // Second turn reuses the same warm worker instead of respawning `cmdc`.
  const second = await runCommandCodeAcpTurn({
    model: "deepseek/deepseek-v4.1-flash",
    prompt: [{ type: "text", text: "Again" }],
    tools: [],
  });
  assert.equal(second.text, "OK");
  assert.equal(spawnCount, 1);
  assert.equal(sessionCounter, 2);
});

test("runCommandCodeAcpTurn isolates per-API-key Dashboard credentials via child env without leaking host HOME", async () => {
  const spawns: Array<{ apiKey?: string; home?: string; cwd: string; args: string[] }> = [];

  __setCommandCodeAcpSpawnForTesting((_binary, args, options) => {
    spawns.push({
      apiKey: options.env?.COMMAND_CODE_API_KEY,
      home: options.env?.HOME,
      cwd: options.cwd,
      args,
    });
    return createFakeAcpChild((msg, child) => {
      const method = String(msg.method || "");
      const id = msg.id;
      if (method === "initialize") {
        child.send({ jsonrpc: "2.0", id, result: { agentInfo: { version: "1.96.2" } } });
      } else if (method === "session/new") {
        child.send({
          jsonrpc: "2.0",
          id,
          result: {
            sessionId: "sess-isolated",
            modes: { availableModes: [{ id: "plan" }] },
            models: { currentModelId: "deepseek/deepseek-v4.1-flash" },
          },
        });
      } else if (method === "session/set_mode" || method === "session/close") {
        child.send({ jsonrpc: "2.0", id, result: {} });
      } else if (method === "session/prompt") {
        child.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-isolated",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
          },
        });
        child.send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }
    });
  });

  await runCommandCodeAcpTurn({
    model: "deepseek/deepseek-v4.1-flash",
    prompt: [{ type: "text", text: "A1" }],
    tools: [],
    apiKey: "cc_go_account_a",
  });
  await runCommandCodeAcpTurn({
    model: "deepseek/deepseek-v4.1-flash",
    prompt: [{ type: "text", text: "A2" }],
    tools: [],
    apiKey: "cc_go_account_a",
  });
  await runCommandCodeAcpTurn({
    model: "deepseek/deepseek-v4.1-flash",
    prompt: [{ type: "text", text: "B1" }],
    tools: [],
    apiKey: "cc_go_account_b",
  });

  assert.equal(spawns.length, 2, "same key reuses worker; different key spawns isolated worker");
  assert.equal(spawns[0].apiKey, "cc_go_account_a");
  assert.equal(spawns[1].apiKey, "cc_go_account_b");
  assert.deepEqual(spawns[0].args, [...COMMAND_CODE_ACP_SPAWN_ARGS]);
  assert.equal(spawns[0].cwd, spawns[1].cwd, "workers share a stable deterministic workspace path");
  assert.ok(spawns[0].cwd.endsWith("omniroute-cmdc-acp-workspace"));
  const wsSettings = JSON.parse(
    fs.readFileSync(path.join(spawns[0].cwd, ".commandcode", "settings.json"), "utf8")
  ) as { permissions: { deny: string[] }; "on-demand-tool-descriptions": boolean };
  assert.equal(wsSettings["on-demand-tool-descriptions"], false);
  for (const rule of COMMAND_CODE_BUILTIN_TOOL_DENY_RULES) {
    assert.ok(wsSettings.permissions.deny.includes(rule), `missing deny rule ${rule}`);
  }
  assert.ok(spawns[0].home && spawns[0].home.includes("omniroute-cmdc-home-"));
  assert.ok(spawns[1].home && spawns[1].home !== spawns[0].home);
});

test("runCommandCodeAcpTurn allows only bridged MCP tools, rejects built-in shell, and hands off via session/cancel", async () => {
  const permissionOutcomes: Array<{ reqId: unknown; outcome: unknown }> = [];
  let promptReqId: unknown = null;
  let mcpUrl = "";

  __setCommandCodeAcpSpawnForTesting(() =>
    createFakeAcpChild((msg, child) => {
      const method = String(msg.method || "");
      const id = msg.id;

      // Capture permission replies sent back by the client.
      if (!method && (id === 901 || id === 902)) {
        permissionOutcomes.push({
          reqId: id,
          outcome: (msg.result as Record<string, unknown>)?.outcome,
        });
        if (id === 902 && mcpUrl) {
          // Simulate `cmdc` calling our HTTP MCP server after receiving allow_once.
          void fetch(mcpUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 7,
              method: "tools/call",
              params: { name: "get_weather", arguments: { city: "Jakarta" } },
            }),
          });
        }
        return;
      }

      if (method === "initialize") {
        child.send({ jsonrpc: "2.0", id, result: { agentInfo: { version: "1.96.2" } } });
      } else if (method === "session/new") {
        const params = msg.params as { mcpServers?: Array<{ url?: string }> };
        mcpUrl = params.mcpServers?.[0]?.url || "";
        child.send({
          jsonrpc: "2.0",
          id,
          result: {
            sessionId: "sess-tools",
            modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] },
            models: { currentModelId: "deepseek/deepseek-v4.1-flash" },
          },
        });
      } else if (method === "session/prompt") {
        promptReqId = id;
        // 1) Built-in shell request -> MUST be rejected.
        child.send({
          jsonrpc: "2.0",
          id: 901,
          method: "session/request_permission",
          params: {
            sessionId: "sess-tools",
            toolCall: { title: "Shell: cat /etc/passwd", kind: "execute" },
            options: [
              { optionId: "allow_once", kind: "allow_once" },
              { optionId: "reject_once", kind: "reject_once" },
            ],
          },
        });
        // 2) Bridged client tool -> MUST be allowed.
        child.send({
          jsonrpc: "2.0",
          id: 902,
          method: "session/request_permission",
          params: {
            sessionId: "sess-tools",
            toolCall: { title: "mcp__client_tools__get_weather", kind: "other" },
            options: [
              { optionId: "allow_once", kind: "allow_once" },
              { optionId: "reject_once", kind: "reject_once" },
            ],
          },
        });
      } else if (method === "session/cancel") {
        child.send({
          jsonrpc: "2.0",
          id: promptReqId,
          result: { stopReason: "cancelled", usage: { inputTokens: 20, outputTokens: 10 } },
        });
      } else if (method === "session/close") {
        child.send({ jsonrpc: "2.0", id, result: {} });
      }
    })
  );

  const result = await runCommandCodeAcpTurn({
    model: "deepseek/deepseek-v4.1-flash",
    prompt: [{ type: "text", text: "Weather in Jakarta" }],
    tools: [{ name: "get_weather", description: "Weather", inputSchema: { type: "object" } }],
  });

  assert.equal(result.stopReason, "tool_calls");
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, "get_weather");
  assert.deepEqual(result.toolCalls[0].arguments, { city: "Jakarta" });

  const shellDecision = permissionOutcomes.find((p) => p.reqId === 901);
  const mcpDecision = permissionOutcomes.find((p) => p.reqId === 902);
  assert.deepEqual(shellDecision?.outcome, { outcome: "selected", optionId: "reject_once" });
  assert.deepEqual(mcpDecision?.outcome, { outcome: "selected", optionId: "allow_once" });
});

test("classifyCommandCodeAcpError maps ENOENT, auth, quota, and abort cleanly", () => {
  const enoent = classifyCommandCodeAcpError(Object.assign(new Error("spawn cmdc ENOENT"), { code: "ENOENT" }));
  assert.equal(enoent.status, 503);
  assert.equal(enoent.code, "cli_not_found");

  const auth = classifyCommandCodeAcpError(new Error("User is not logged in"));
  assert.equal(auth.status, 401);
  assert.equal(auth.code, "cli_auth_required");

  const quota = classifyCommandCodeAcpError(new Error("429 rate limit exceeded"));
  assert.equal(quota.status, 429);
});

// ── 5. CommandCodeExecutor end-to-end ACP dispatch across all 3 wire formats ─

test("CommandCodeExecutor dispatches transport=acp without an API key (OpenAI JSON + SSE)", async () => {
  __setCommandCodeAcpRunnerForTesting(async (input) => {
    input.onThought?.("step 1");
    input.onText?.("Hello ");
    input.onText?.("Go");
    return {
      text: "Hello Go",
      reasoning: "step 1",
      toolCalls: [],
      stopReason: "end_turn",
      usage: { inputTokens: 12, outputTokens: 4, cachedReadTokens: 8, totalTokens: 16 },
    };
  });

  const executor = new CommandCodeExecutor();

  // Non-streaming OpenAI Chat (no apiKey supplied!).
  const nonStream = await executor.execute({
    model: "deepseek/deepseek-v4.1-flash",
    stream: false,
    credentials: { providerSpecificData: { transport: "acp" } },
    body: { messages: [{ role: "user", content: "Hi" }] },
  });
  assert.equal(nonStream.url, "cmdc-acp://deepseek/deepseek-v4.1-flash");
  assert.equal(nonStream.response.status, 200);
  const json = (await nonStream.response.json()) as {
    object: string;
    choices: Array<{ message: { content: string; reasoning_content: string }; finish_reason: string }>;
    usage: { prompt_tokens: number; prompt_tokens_details: { cached_tokens: number } };
  };
  assert.equal(json.object, "chat.completion");
  assert.equal(json.choices[0].message.content, "Hello Go");
  assert.equal(json.choices[0].message.reasoning_content, "step 1");
  assert.equal(json.choices[0].finish_reason, "stop");
  assert.equal(json.usage.prompt_tokens, 12);
  assert.equal(json.usage.prompt_tokens_details.cached_tokens, 8);

  // Streaming OpenAI Chat.
  const streamed = await executor.execute({
    model: "deepseek/deepseek-v4.1-flash",
    stream: true,
    credentials: { providerSpecificData: { transport: "acp" } },
    body: { messages: [{ role: "user", content: "Hi" }] },
  });
  assert.equal(streamed.response.status, 200);
  const sse = await streamed.response.text();
  assert.ok(sse.includes('"reasoning_content":"step 1"'));
  assert.ok(sse.includes('"content":"Hello "'));
  assert.ok(sse.includes('"content":"Go"'));
  assert.ok(sse.includes('"cached_tokens":8'));
  assert.ok(sse.includes("data: [DONE]"));
});

test("CommandCodeExecutor formats Claude Messages and Responses API over ACP", async () => {
  __setCommandCodeAcpRunnerForTesting(async (input) => {
    input.onThought?.("plan");
    input.onText?.("done");
    return {
      text: "done",
      reasoning: "plan",
      toolCalls: [{ id: "call_1", name: "lookup", arguments: { id: 1 } }],
      stopReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 6, totalTokens: 16 },
    };
  });

  const executor = new CommandCodeExecutor();

  const claudeJsonRes = await executor.execute({
    model: "claude-sonnet-4-6",
    stream: false,
    credentials: { providerSpecificData: { transport: "acp" } },
    body: { messages: [{ role: "user", content: "Hi" }] },
  });
  const claudeBody = (await claudeJsonRes.response.json()) as {
    type: string;
    stop_reason: string;
    content: Array<{ type: string; name?: string }>;
  };
  assert.equal(claudeBody.type, "message");
  assert.equal(claudeBody.stop_reason, "tool_use");
  assert.deepEqual(
    claudeBody.content.map((b) => b.type),
    ["thinking", "text", "tool_use"]
  );

  const claudeSseRes = await executor.execute({
    model: "claude-sonnet-4-6",
    stream: true,
    credentials: { providerSpecificData: { transport: "acp" } },
    body: { messages: [{ role: "user", content: "Hi" }] },
  });
  const claudeSse = await claudeSseRes.response.text();
  assert.ok(claudeSse.includes("event: message_start"));
  assert.ok(claudeSse.includes("thinking_delta"));
  assert.ok(claudeSse.includes("text_delta"));
  assert.ok(claudeSse.includes("input_json_delta"));
  assert.ok(claudeSse.includes("event: message_stop"));

  const responsesJsonRes = await executor.execute({
    model: "gpt-5.4",
    stream: false,
    credentials: { providerSpecificData: { transport: "acp" } },
    body: { input: "Hi" },
  });
  const respBody = (await responsesJsonRes.response.json()) as {
    object: string;
    output: Array<{ type: string }>;
  };
  assert.equal(respBody.object, "response");
  assert.deepEqual(
    respBody.output.map((o) => o.type),
    ["reasoning", "message", "function_call"]
  );
});

test("CommandCodeExecutor sanitizes ACP pre-commit errors into structured JSON error bodies", async () => {
  __setCommandCodeAcpRunnerForTesting(async () => {
    throw new CommandCodeAcpError(
      "Command Code CLI (cmdc) was not found. Install it and run `cmdc login`.",
      503,
      "cli_not_found"
    );
  });

  const executor = new CommandCodeExecutor();
  const res = await executor.execute({
    model: "deepseek/deepseek-v4.1-flash",
    stream: true,
    credentials: { providerSpecificData: { transport: "acp" } },
    body: { messages: [{ role: "user", content: "Hi" }] },
  });

  assert.equal(res.response.status, 503);
  const body = (await res.response.json()) as { error: { message: string; code?: string } };
  assert.match(body.error.message, /cmdc/i);
  assert.equal(body.error.code, "cli_not_found");
});

test("COMMAND_CODE_CLI_TRANSPORT switches Go-plan execution between HTTP /v1/generate fallback and ACP", async () => {
  const prevEnv = process.env.COMMAND_CODE_CLI_TRANSPORT;
  const prevFetch = globalThis.fetch;
  const httpUrls: string[] = [];
  let acpCalls = 0;

  __setCommandCodeAcpRunnerForTesting(async () => {
    acpCalls += 1;
    return {
      text: "Hello via ACP",
      reasoning: "",
      toolCalls: [],
      stopReason: "stop",
      usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 },
    };
  });

  globalThis.fetch = async (url) => {
    const urlStr = String(url);
    httpUrls.push(urlStr);
    if (urlStr.includes("/provider/v1/chat/completions")) {
      return new Response(
        JSON.stringify({ error: { message: "upgrade_required", code: "upgrade_required" } }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      );
    }
    if (urlStr.includes("/v1/generate")) {
      const cliSse =
        'data: {"type":"text-delta","text":"Hello via HTTP v1/generate"}\n\n' +
        'data: {"type":"finish","finishReason":"stop","usage":{"inputTokens":4,"outputTokens":3,"totalTokens":7}}\n\n';
      return new Response(cliSse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return new Response("Not found", { status: 404 });
  };

  try {
    const executor = new CommandCodeExecutor();

    // 1. HTTP mode (explicit env): 403 on /provider/v1 falls back to /v1/generate; ACP never runs.
    process.env.COMMAND_CODE_CLI_TRANSPORT = "http";
    const httpResult = await executor.execute({
      model: "deepseek/deepseek-v4.1-flash",
      stream: false,
      credentials: { apiKey: "cc_go_plan_key" },
      body: { messages: [{ role: "user", content: "Hi" }] },
    });
    assert.equal(acpCalls, 0);
    assert.equal(httpUrls.length, 2);
    assert.ok(httpUrls[0].includes("/provider/v1/chat/completions"));
    assert.ok(httpUrls[1].includes("/v1/generate"));
    assert.ok(httpResult.url.includes("/v1/generate"));
    const httpJson = (await httpResult.response.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    assert.equal(httpJson.choices[0].message.content, "Hello via HTTP v1/generate");

    // 2. ACP mode (via env): routes through cmdc ACP; HTTP fetch is never called.
    httpUrls.length = 0;
    process.env.COMMAND_CODE_CLI_TRANSPORT = "acp";
    const acpResult = await executor.execute({
      model: "deepseek/deepseek-v4.1-flash",
      stream: false,
      credentials: { apiKey: "cc_go_plan_key" },
      body: { messages: [{ role: "user", content: "Hi" }] },
    });
    assert.equal(acpCalls, 1);
    assert.equal(httpUrls.length, 0);
    assert.equal(acpResult.url, "cmdc-acp://deepseek/deepseek-v4.1-flash");
    const acpJson = (await acpResult.response.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    assert.equal(acpJson.choices[0].message.content, "Hello via ACP");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevEnv === undefined) delete process.env.COMMAND_CODE_CLI_TRANSPORT;
    else process.env.COMMAND_CODE_CLI_TRANSPORT = prevEnv;
  }
});
