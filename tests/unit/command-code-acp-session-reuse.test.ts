import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

const { parseCommandCodeAcpRequest } =
  await import("../../open-sse/executors/commandCode/acpPrompt.ts");
const {
  __setCommandCodeAcpSseKeepaliveMsForTesting,
  executeCommandCodeViaAcp,
} = await import("../../open-sse/executors/commandCode/acpExecutor.ts");
const { estimateInputTokens } =
  await import("../../open-sse/utils/usageEstimation.ts");
const { startCommandCodeMcpBridge } =
  await import("../../open-sse/services/commandCodeAcpMcpBridge.ts");
const {
  matchesIdleFollowUpSession,
  matchesPausedToolSession,
  normalizeMultiStepAcpUsage,
} = await import("../../open-sse/services/commandCodeAcpSession.ts");
const {
  __setCommandCodeAcpRunnerForTesting,
  __setCommandCodeAcpSpawnForTesting,
  runCommandCodeAcpTurn,
  shutdownCommandCodeAcpPool,
} = await import("../../open-sse/services/commandCodeAcpClient.ts");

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
  emitter.pid = 999998;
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
  __setCommandCodeAcpSseKeepaliveMsForTesting(null);
  __setCommandCodeAcpRunnerForTesting(null);
  __setCommandCodeAcpSpawnForTesting(null);
  await shutdownCommandCodeAcpPool();
});

test.after(async () => {
  __setCommandCodeAcpSseKeepaliveMsForTesting(null);
  __setCommandCodeAcpRunnerForTesting(null);
  __setCommandCodeAcpSpawnForTesting(null);
  await shutdownCommandCodeAcpPool();
});

// ── 1. Continuation parsing & session matching ───────────────────────────────

test("parseCommandCodeAcpRequest produces matching toolResume and followUpResume hashes for OpenAI, Claude, and Responses", () => {
  const tools = [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }];
  const t1 = parseCommandCodeAcpRequest("deepseek/deepseek-v4.1-flash", {
    messages: [
      { role: "system", content: "Stay concise." },
      { role: "user", content: "Inspect repo" },
    ],
    tools,
  });
  assert.equal(t1.continuation.toolResume, null);
  assert.equal(t1.continuation.followUpResume, null);

  // OpenAI Chat tool-result continuation
  const t2 = parseCommandCodeAcpRequest("deepseek/deepseek-v4.1-flash", {
    messages: [
      { role: "system", content: "Stay concise." },
      { role: "user", content: "Inspect repo" },
      {
        role: "assistant",
        content: "Running ls",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"cmd":"ls"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "src\nREADME.md" },
    ],
    tools,
  });
  assert.ok(t2.continuation.toolResume);
  assert.equal(t2.continuation.toolResume.beforeAssistantTurnIndex, t1.continuation.turnCount);
  assert.equal(t2.continuation.toolResume.beforeAssistantPrefixHash, t1.continuation.fullHash);
  assert.deepEqual(t2.continuation.toolResume.results, [
    { toolCallId: "call_1", text: "src\nREADME.md", images: undefined },
  ]);

  // Follow-up text turn after final assistant reply
  const t3 = parseCommandCodeAcpRequest("deepseek/deepseek-v4.1-flash", {
    messages: [
      { role: "system", content: "Stay concise." },
      { role: "user", content: "Inspect repo" },
      {
        role: "assistant",
        content: "Running ls",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"cmd":"ls"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "src\nREADME.md" },
      { role: "assistant", content: "Repo has src and README.md." },
      { role: "user", content: "Read README.md" },
    ],
    tools,
  });
  assert.equal(t3.continuation.toolResume, null);
  assert.ok(t3.continuation.followUpResume);
  assert.equal(t3.continuation.followUpResume.beforeAssistantTurnIndex, t2.continuation.turnCount);
  assert.equal(t3.continuation.followUpResume.beforeAssistantPrefixHash, t2.continuation.fullHash);
  assert.equal(t3.continuation.followUpResume.assistantText, "Repo has src and README.md.");
  assert.deepEqual(t3.continuation.followUpResume.deltaPrompt, [
    { type: "text", text: "User: Read README.md" },
  ]);

  // Anthropic Messages tool_result continuation
  const claudeT1 = parseCommandCodeAcpRequest("claude-sonnet-4-6", {
    system: "System",
    messages: [{ role: "user", content: [{ type: "text", text: "Ping" }] }],
    tools: [{ name: "ping", input_schema: { type: "object" } }],
  });
  const claudeT2 = parseCommandCodeAcpRequest("claude-sonnet-4-6", {
    system: "System",
    messages: [
      { role: "user", content: [{ type: "text", text: "Ping" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "ping", input: {} }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_1", content: "pong", is_error: true }],
      },
    ],
    tools: [{ name: "ping", input_schema: { type: "object" } }],
  });
  assert.ok(claudeT2.continuation.toolResume);
  assert.equal(claudeT2.continuation.toolResume.beforeAssistantPrefixHash, claudeT1.continuation.fullHash);
  assert.equal(claudeT2.continuation.toolResume.results[0].toolCallId, "tu_1");
  assert.equal(claudeT2.continuation.toolResume.results[0].isError, true);

  // Anthropic user message mixing tool_result + extra user text does NOT claim pure toolResume
  const claudeMixed = parseCommandCodeAcpRequest("claude-sonnet-4-6", {
    system: "System",
    messages: [
      { role: "user", content: [{ type: "text", text: "Ping" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "ping", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "pong" },
          { type: "text", text: "Also stop after this." },
        ],
      },
    ],
    tools: [{ name: "ping", input_schema: { type: "object" } }],
  });
  assert.equal(claudeMixed.continuation.toolResume, null);

  // OpenAI Responses API multi-function_call continuation
  const respT1 = parseCommandCodeAcpRequest("gpt-5.4", {
    instructions: "Rules",
    input: [{ role: "user", content: [{ type: "input_text", text: "Go" }] }],
    tools: [{ type: "function", name: "calc", parameters: { type: "object" } }],
  });
  const respT2 = parseCommandCodeAcpRequest("gpt-5.4", {
    instructions: "Rules",
    input: [
      { role: "user", content: [{ type: "input_text", text: "Go" }] },
      { type: "function_call", call_id: "fc_1", name: "calc", arguments: '{"x":1}' },
      { type: "function_call", call_id: "fc_2", name: "calc", arguments: '{"x":2}' },
      { type: "function_call_output", call_id: "fc_1", output: "10" },
      { type: "function_call_output", call_id: "fc_2", output: "20" },
    ],
    tools: [{ type: "function", name: "calc", parameters: { type: "object" } }],
  });
  assert.ok(respT2.continuation.toolResume);
  assert.equal(respT2.continuation.toolResume.beforeAssistantTurnIndex, respT1.continuation.turnCount);
  assert.equal(respT2.continuation.toolResume.beforeAssistantPrefixHash, respT1.continuation.fullHash);
  assert.deepEqual(
    respT2.continuation.toolResume.results.map((r) => [r.toolCallId, r.text]),
    [
      ["fc_1", "10"],
      ["fc_2", "20"],
    ]
  );
});

test("matchesPausedToolSession and matchesIdleFollowUpSession reject edited history, model/effort changes, or missing tool IDs", () => {
  const identity = {
    model: "deepseek/deepseek-v4.1-flash",
    effort: "high" as const,
    configHash: "cfg_1",
    committedInputTurnCount: 1,
    lastInputHash: "hash_1",
    expectedToolCallIds: ["call_a", "call_b"],
    lastAssistantText: "Final answer",
    lastAssistantReasoning: "",
  };

  const validToolReq = {
    model: "deepseek/deepseek-v4.1-flash",
    effort: "high" as const,
    continuation: {
      configHash: "cfg_1",
      turnCount: 4,
      fullHash: "hash_4",
      toolResume: {
        beforeAssistantTurnIndex: 1,
        beforeAssistantPrefixHash: "hash_1",
        results: [
          { toolCallId: "call_a", text: "A" },
          { toolCallId: "call_b", text: "B" },
        ],
      },
      followUpResume: null,
    },
  };
  assert.equal(matchesPausedToolSession(identity, validToolReq), true);
  assert.equal(
    matchesPausedToolSession(identity, { ...validToolReq, model: "deepseek/deepseek-v4-pro" }),
    false
  );
  assert.equal(
    matchesPausedToolSession(identity, { ...validToolReq, effort: "low" }),
    false
  );
  assert.equal(
    matchesPausedToolSession(identity, {
      ...validToolReq,
      continuation: {
        ...validToolReq.continuation,
        toolResume: {
          ...validToolReq.continuation.toolResume,
          results: [{ toolCallId: "call_a", text: "A" }],
        },
      },
    }),
    false
  );

  const validFollowUp = {
    model: "deepseek/deepseek-v4.1-flash",
    effort: "high" as const,
    continuation: {
      configHash: "cfg_1",
      turnCount: 3,
      fullHash: "hash_3",
      toolResume: null,
      followUpResume: {
        beforeAssistantTurnIndex: 1,
        beforeAssistantPrefixHash: "hash_1",
        assistantText: "Final answer",
        deltaPrompt: [{ type: "text" as const, text: "User: Next" }],
      },
    },
  };
  assert.equal(matchesIdleFollowUpSession(identity, validFollowUp), true);
  assert.equal(
    matchesIdleFollowUpSession(identity, {
      ...validFollowUp,
      continuation: {
        ...validFollowUp.continuation,
        followUpResume: {
          ...validFollowUp.continuation.followUpResume,
          assistantText: "Edited assistant text",
        },
      },
    }),
    false
  );
});

test("normalizeMultiStepAcpUsage leaves single-step usage untouched and scales multi-step usage to context window size", () => {
  const single = { inputTokens: 25000, outputTokens: 120, cachedReadTokens: 24800, totalTokens: 25120 };
  assert.deepEqual(normalizeMultiStepAcpUsage(single, 1, 25000), single);

  // 3 LLM steps inside one held session/prompt (cumulative 75,500 input, 74,800 cached; last step used 25,250)
  const scaled = normalizeMultiStepAcpUsage(
    { inputTokens: 75500, outputTokens: 210, cachedReadTokens: 74800, totalTokens: 75710 },
    3,
    25250
  );
  assert.ok(scaled);
  assert.equal(scaled.inputTokens, 25250);
  assert.equal(scaled.outputTokens, 210);
  assert.equal(scaled.totalTokens, 25460);
  assert.ok((scaled.cachedReadTokens ?? 0) >= 25000 && (scaled.cachedReadTokens ?? 0) <= 25250);
});

// ── 2. Pausable MCP bridge ───────────────────────────────────────────────────

test("startCommandCodeMcpBridge in pause mode holds tools/call open until supplyToolResults and serves sequential second call immediately", async () => {
  const ids = ["call_first", "call_second"];
  let nextIdx = 0;
  let handoffCalls: Array<{ id: string; name: string }> = [];
  let resolveHandoff!: () => void;
  const handoffDone = new Promise<void>((resolve) => {
    resolveHandoff = resolve;
  });

  const bridge = await startCommandCodeMcpBridge({
    tools: [
      { name: "bash", inputSchema: { type: "object" } },
      { name: "read", inputSchema: { type: "object" } },
    ],
    pauseOnToolCall: true,
    handoffDebounceMs: 15,
    resolveToolCallId: () => ids[nextIdx++] ?? null,
    onToolCallsReady: (calls) => {
      handoffCalls = calls.map((c) => ({ id: c.id, name: c.name }));
      resolveHandoff();
    },
  });

  try {
    // 1. First HTTP tools/call pauses (does not settle until supplyToolResults)
    let firstSettled = false;
    const firstFetch = fetch(bridge.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "bash", arguments: { command: "ls" } },
      }),
    }).then(async (res) => {
      firstSettled = true;
      return (await res.json()) as { result: { content: Array<{ type: string; text?: string }>; isError?: boolean } };
    });

    await handoffDone;
    assert.equal(firstSettled, false, "paused HTTP tools/call must stay open until client supplies results");
    assert.deepEqual(handoffCalls, [{ id: "call_first", name: "bash" }]);

    // 2. Supply results for BOTH sequential calls at once
    bridge.supplyToolResults(
      new Map([
        ["call_first", { text: "src/\npackage.json" }],
        ["call_second", { text: "file-content", isError: true }],
      ])
    );

    const firstJson = await firstFetch;
    assert.equal(firstSettled, true);
    assert.equal(firstJson.result.content[0].text, "src/\npackage.json");

    // 3. Second sequential tools/call resolves immediately from pre-supplied map without pausing
    const secondRes = await fetch(bridge.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "read", arguments: { path: "README.md" } },
      }),
    });
    const secondJson = (await secondRes.json()) as {
      result: { content: Array<{ type: string; text?: string }>; isError?: boolean };
    };
    assert.equal(secondJson.result.content[0].text, "file-content");
    assert.equal(secondJson.result.isError, true);
  } finally {
    await bridge.close();
  }
});

// ── 3. End-to-end sticky ACP session reuse & paused multi-tool loop ──────────

test("runCommandCodeAcpTurn reuses one ACP session across a sequential 2-tool batch, final answer, and follow-up user turn", async () => {
  let sessionNewCount = 0;
  let cancelCount = 0;
  let promptCallCount = 0;
  const promptTexts: string[] = [];
  const toolResultsObservedByCmdc: Array<{ tool: string; text: string }> = [];
  let mcpUrl = "";

  __setCommandCodeAcpSpawnForTesting(() =>
    createFakeAcpChild((msg, child) => {
      const method = String(msg.method || "");
      const id = msg.id;

      if (method === "initialize") {
        child.send({ jsonrpc: "2.0", id, result: { agentInfo: { version: "1.96.2" } } });
        return;
      }
      if (method === "session/new") {
        sessionNewCount += 1;
        const params = msg.params as { mcpServers?: Array<{ url?: string }> };
        mcpUrl = params.mcpServers?.[0]?.url || "";
        child.send({
          jsonrpc: "2.0",
          id,
          result: {
            sessionId: `sticky-sess-${sessionNewCount}`,
            modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] },
            models: { currentModelId: "deepseek/deepseek-v4.1-flash" },
          },
        });
        return;
      }
      if (method === "session/cancel") {
        cancelCount += 1;
        return;
      }
      if (method === "session/close") {
        child.send({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (method === "session/prompt") {
        promptCallCount += 1;
        const params = msg.params as { sessionId: string; prompt: Array<{ type: string; text?: string }> };
        const text = params.prompt.find((b) => b.type === "text")?.text || "";
        promptTexts.push(text);

        if (promptCallCount === 1) {
          // Simulate cmdc emitting TWO queued tool_calls then running them sequentially via HTTP MCP.
          void (async () => {
            child.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Need 2 tools." } },
              },
            });
            child.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "call_seq_1",
                  title: "mcp__client_tools__bash",
                  rawInput: { command: "ls" },
                },
              },
            });
            child.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "call_seq_2",
                  title: "mcp__client_tools__read",
                  rawInput: { path: "TODO.md" },
                },
              },
            });

            // Sequential call 1 -> pauses until Turn 2 supplies results
            const r1 = await fetch(mcpUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 101,
                method: "tools/call",
                params: { name: "bash", arguments: { command: "ls" } },
              }),
            });
            const j1 = (await r1.json()) as { result: { content: Array<{ text: string }> } };
            toolResultsObservedByCmdc.push({ tool: "bash", text: j1.result.content[0].text });

            // Sequential call 2 -> answered immediately from suppliedResults
            const r2 = await fetch(mcpUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 102,
                method: "tools/call",
                params: { name: "read", arguments: { path: "TODO.md" } },
              }),
            });
            const j2 = (await r2.json()) as { result: { content: Array<{ text: string }> } };
            toolResultsObservedByCmdc.push({ tool: "read", text: j2.result.content[0].text });

            // Model finishes Turn 2 inside the SAME session/prompt
            child.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Export is missing." } },
              },
            });
            child.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: { sessionUpdate: "usage_update", used: 25200 },
              },
            });
            child.send({
              jsonrpc: "2.0",
              id,
              result: {
                stopReason: "end_turn",
                usage: { inputTokens: 50400, outputTokens: 80, cachedReadTokens: 49900, totalTokens: 50480 },
              },
            });
          })();
          return;
        }

        // Second session/prompt (follow-up text turn on SAME session!)
        child.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Sure, let's build it." } },
          },
        });
        child.send({
          jsonrpc: "2.0",
          id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 25250, outputTokens: 15, cachedReadTokens: 25100, totalTokens: 25265 },
          },
        });
      }
    })
  );

  const tools = [
    { type: "function", function: { name: "bash", parameters: { type: "object" } } },
    { type: "function", function: { name: "read", parameters: { type: "object" } } },
  ];

  // Turn 1: Cold start -> returns BOTH sequential tool calls
  const req1 = parseCommandCodeAcpRequest("deepseek/deepseek-v4.1-flash", {
    messages: [
      { role: "system", content: "Be helpful." },
      { role: "user", content: "Check export feature" },
    ],
    tools,
  });
  const res1 = await runCommandCodeAcpTurn({
    model: req1.wireModel,
    prompt: req1.prompt,
    tools: req1.tools,
    continuation: req1.continuation,
  });
  assert.equal(res1.stopReason, "tool_calls");
  assert.equal(res1.reasoning, "Need 2 tools.");
  assert.deepEqual(
    res1.toolCalls.map((c) => [c.id, c.name]),
    [
      ["call_seq_1", "bash"],
      ["call_seq_2", "read"],
    ]
  );

  // Turn 2: Supply BOTH tool results -> resumes SAME paused session without session/new or session/cancel!
  const req2 = parseCommandCodeAcpRequest("deepseek/deepseek-v4.1-flash", {
    messages: [
      { role: "system", content: "Be helpful." },
      { role: "user", content: "Check export feature" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_seq_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } },
          { id: "call_seq_2", type: "function", function: { name: "read", arguments: '{"path":"TODO.md"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_seq_1", content: "src/" },
      { role: "tool", tool_call_id: "call_seq_2", content: "- [ ] Export" },
    ],
    tools,
  });
  const res2 = await runCommandCodeAcpTurn({
    model: req2.wireModel,
    prompt: req2.prompt,
    tools: req2.tools,
    continuation: req2.continuation,
  });
  assert.equal(res2.stopReason, "end_turn");
  assert.equal(res2.text, "Export is missing.");
  assert.deepEqual(toolResultsObservedByCmdc, [
    { tool: "bash", text: "src/" },
    { tool: "read", text: "- [ ] Export" },
  ]);
  // Multi-step usage normalized to exact last-step context window size (25,200 instead of 50,400)
  assert.equal(res2.usage?.inputTokens, 25200);
  assert.equal(res2.usage?.cachedReadTokens, 24950);

  // Turn 3: Follow-up user message -> reuses SAME idle session with delta-only prompt!
  const req3 = parseCommandCodeAcpRequest("deepseek/deepseek-v4.1-flash", {
    messages: [
      { role: "system", content: "Be helpful." },
      { role: "user", content: "Check export feature" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_seq_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } },
          { id: "call_seq_2", type: "function", function: { name: "read", arguments: '{"path":"TODO.md"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_seq_1", content: "src/" },
      { role: "tool", tool_call_id: "call_seq_2", content: "- [ ] Export" },
      { role: "assistant", content: "Export is missing." },
      { role: "user", content: "Can you build it?" },
    ],
    tools,
  });
  const res3 = await runCommandCodeAcpTurn({
    model: req3.wireModel,
    prompt: req3.prompt,
    tools: req3.tools,
    continuation: req3.continuation,
  });
  assert.equal(res3.text, "Sure, let's build it.");
  assert.equal(res3.usage?.inputTokens, 25250);
  assert.equal(res3.usage?.cachedReadTokens, 25100);

  // All 3 turns stayed inside ONE ACP session with ZERO cancellations!
  assert.equal(sessionNewCount, 1);
  assert.equal(cancelCount, 0);
  assert.equal(promptCallCount, 2);
  assert.equal(promptTexts[1], "User: Can you build it?");

  // Turn 4: Editing history invalidates prefix hash -> cleanly opens a fresh session/new
  const reqEdited = parseCommandCodeAcpRequest("deepseek/deepseek-v4.1-flash", {
    messages: [
      { role: "system", content: "Be helpful." },
      { role: "user", content: "Different edited question" },
    ],
    tools,
  });
  await runCommandCodeAcpTurn({
    model: reqEdited.wireModel,
    prompt: reqEdited.prompt,
    tools: reqEdited.tools,
    continuation: reqEdited.continuation,
  });
  assert.equal(sessionNewCount, 2);
});

test("executeCommandCodeViaAcp preserves prompt messages in transformedBody so fallback input token estimates grow across turns", async () => {
  __setCommandCodeAcpRunnerForTesting(async () => ({
    text: "",
    reasoning: "",
    toolCalls: [{ id: "call_1", name: "bash", arguments: { command: "ls" } }],
    stopReason: "tool_calls",
  }));

  const tools = [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }];
  const shortRes = await executeCommandCodeViaAcp({
    model: "deepseek/deepseek-v4.1-flash",
    stream: false,
    body: {
      model: "deepseek/deepseek-v4.1-flash",
      messages: [{ role: "user", content: "hi" }],
      tools,
    },
  });
  const longRes = await executeCommandCodeViaAcp({
    model: "deepseek/deepseek-v4.1-flash",
    stream: false,
    body: {
      model: "deepseek/deepseek-v4.1-flash",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }],
        },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: "alpha beta gamma delta epsilon ".repeat(400),
        },
      ],
      tools,
    },
  });

  const shortEst = estimateInputTokens(shortRes.transformedBody);
  const longEst = estimateInputTokens(longRes.transformedBody);
  assert.ok(
    longEst > shortEst + 1000,
    `expected transformedBody estimate to grow with conversation history (short=${shortEst}, long=${longEst})`
  );
});

test("executeCommandCodeViaAcp emits mid-stream SSE keepalive frames during silent tool-buffering gaps", async () => {
  __setCommandCodeAcpSseKeepaliveMsForTesting(20);
  __setCommandCodeAcpRunnerForTesting(async (input) => {
    input.onThought?.("Preparing large tool payload...");
    await new Promise((resolve) => setTimeout(resolve, 65));
    return {
      text: "",
      reasoning: "Preparing large tool payload...",
      toolCalls: [{ id: "call_big", name: "write", arguments: { path: "a.ts", content: "x" } }],
      stopReason: "tool_calls",
    };
  });

  const openAiRes = await executeCommandCodeViaAcp({
    model: "deepseek/deepseek-v4.1-flash",
    stream: true,
    body: {
      model: "deepseek/deepseek-v4.1-flash",
      messages: [{ role: "user", content: "Write file" }],
      tools: [{ type: "function", function: { name: "write", parameters: { type: "object" } } }],
    },
  });
  const openAiText = await openAiRes.response.text();
  assert.ok(openAiText.includes(": keepalive\n\n"), "expected OpenAI SSE keepalive comment during silent gap");
  assert.ok(openAiText.includes('"finish_reason":"tool_calls"'));

  const claudeRes = await executeCommandCodeViaAcp({
    model: "claude-sonnet-4-6",
    stream: true,
    body: {
      model: "claude-sonnet-4-6",
      messages: [{ role: "user", content: "Write file" }],
      tools: [{ name: "write", input_schema: { type: "object" } }],
    },
  });
  const claudeText = await claudeRes.response.text();
  assert.ok(
    claudeText.includes('event: ping\ndata: {"type":"ping"}\n\n'),
    "expected Claude SSE ping keepalive during silent gap"
  );
  assert.ok(claudeText.includes('"stop_reason":"tool_use"'));
});
