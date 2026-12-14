/**
 * Comprehensive unit tests for the 9routerx-ported OpenCode Free (`opencode`/`oc`)
 * provider and v2 free-tier contract:
 *   - Per-installation derived `x-opencode-project`
 *   - Stable per-connection descending `ses_` sessions + 429 FreeUsageLimitError rotation
 *   - Verbatim CLI v2.1.4 harness preamble + 12 genuine built-in tools (Chat/Responses/Claude)
 *   - Response-side `execute/CALL_TOOL` bridge (streaming SSE & non-streaming JSON)
 *   - End-to-end OpencodeExecutor routing (`/inference/openai/v1`, `/inference/v1/messages`)
 */
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  deriveOpencodeProjectIdForDir,
  getOpencodeProjectId,
  normalizeGitRemoteUrl,
  resetOpencodeProjectIdCacheForTests,
} from "../../open-sse/utils/opencodeProjectId.ts";
import {
  expireStableOpencodeSession,
  generateOpencodeDescendingSessionId,
  generateOpencodeTraceHeaders,
  resetOpencodeStableSessionsForTests,
  resolveOpencodeStableSessionKey,
  setOpencodeStableSessionTtlForTests,
  stableOpencodeSessionId,
} from "../../open-sse/utils/opencodeStableSession.ts";
import {
  OPENCODE_V2_GENUINE_TOOL_NAMES,
  OPENCODE_V2_HARNESS_SYSTEM,
} from "../../open-sse/executors/opencodeV2HarnessData.ts";
import {
  OPENCODE_BUILTIN_PLACEHOLDER_NOTE,
  OPENCODE_SESSION_TOOL_PROTOCOL_NOTE,
  OPENCODE_V2_ENV_MARKER,
  applyOpencodeFingerprintSystemPrompt,
  concealOpencodeV2FingerprintTools,
  withOpencodeEnvMarker,
} from "../../open-sse/executors/opencodeV2Harness.ts";
import {
  applyOpencodeExecuteBridge,
  bridgeOpencodeExecuteToolCallsJson,
  parseOpencodeCallTool,
} from "../../open-sse/executors/opencodeExecuteBridge.ts";
import { OpencodeExecutor } from "../../open-sse/executors/opencode.ts";
import { getExecutor, hasSpecializedExecutor } from "../../open-sse/executors/index.ts";
import { REGISTRY } from "../../open-sse/config/providerRegistry.ts";
import { getProviderByAlias, getProviderById } from "../../src/shared/constants/providers.ts";
import {
  OPENCODE_SESSION_PATTERN,
  OPENCODE_SESSION_TIME_PART_PATTERN,
} from "../../open-sse/utils/opencodeHeaders.ts";
import { resetOpencodeCliVersionCache } from "../../open-sse/utils/opencodeCliVersion.ts";
import { resetDbInstance } from "../../src/lib/db/core.ts";

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  resetOpencodeStableSessionsForTests();
  resetOpencodeProjectIdCacheForTests();
  resetOpencodeCliVersionCache();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetOpencodeStableSessionsForTests();
  resetOpencodeProjectIdCacheForTests();
  resetOpencodeCliVersionCache();
});

after(() => {
  resetDbInstance();
});

// ---------------------------------------------------------------------------
// 1. Provider registration (`opencode` / `oc`)
// ---------------------------------------------------------------------------

test("OpenCode Free (`opencode` / `oc`) is registered in registry, catalog, and executors", async () => {
  assert.ok(REGISTRY.opencode, "opencode must be in REGISTRY");
  assert.equal(REGISTRY.opencode.alias, "oc");
  assert.equal(getProviderById("opencode")?.name, "OpenCode Free");
  assert.equal(getProviderById("opencode")?.noAuth, true);
  assert.equal(getProviderById("opencode")?.hasFree, true);
  assert.equal(getProviderByAlias("oc")?.id, "opencode");
  assert.equal(hasSpecializedExecutor("opencode"), true);

  const exec = await getExecutor("opencode");
  assert.equal(exec.getProvider(), "opencode");
  const aliasExec = await getExecutor("oc");
  assert.equal(aliasExec.getProvider(), "opencode");
});

// ---------------------------------------------------------------------------
// 2. Per-installation derived `x-opencode-project`
// ---------------------------------------------------------------------------

test("normalizeGitRemoteUrl handles HTTPS, SSH SCP, .git suffix, and rejects file://", () => {
  assert.equal(
    normalizeGitRemoteUrl("https://github.com/Stazyu/OmniRoute.git"),
    "github.com/Stazyu/OmniRoute"
  );
  assert.equal(
    normalizeGitRemoteUrl("git@GitHub.com:Stazyu/OmniRoute.git"),
    "github.com/Stazyu/OmniRoute"
  );
  assert.equal(normalizeGitRemoteUrl("file:///tmp/repo.git"), "");
  assert.equal(normalizeGitRemoteUrl(""), "");
});

test("deriveOpencodeProjectIdForDir derives deterministic hashes for plain dirs, git repos, worktrees, and cached ids", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oc-project-id-"));
  try {
    const plainDir = path.join(tmp, "plain");
    fs.mkdirSync(plainDir, { recursive: true });
    const plainHash = deriveOpencodeProjectIdForDir(plainDir);
    assert.match(plainHash, /^[0-9a-f]{40}$/);
    assert.equal(deriveOpencodeProjectIdForDir(plainDir), plainHash);

    const repoDir = path.join(tmp, "repo");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".git", "config"),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/Stazyu/OmniRoute.git\n'
    );
    const repoHash = deriveOpencodeProjectIdForDir(repoDir);
    assert.match(repoHash, /^[0-9a-f]{40}$/);
    assert.notEqual(repoHash, plainHash);

    // Linked worktree resolves through commondir back to the same repo remote.
    const wtMeta = path.join(repoDir, ".git", "worktrees", "wt1");
    fs.mkdirSync(wtMeta, { recursive: true });
    fs.writeFileSync(path.join(wtMeta, "commondir"), "../..\n");
    const wtDir = path.join(tmp, "wt1");
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, ".git"), `gitdir: ${wtMeta}\n`);
    assert.equal(deriveOpencodeProjectIdForDir(wtDir), repoHash);

    // Cached `<commonDir>/opencode` overrides git remote hash.
    fs.writeFileSync(path.join(repoDir, ".git", "opencode"), "proj_cached_123\n");
    assert.equal(deriveOpencodeProjectIdForDir(repoDir), "proj_cached_123");
    assert.equal(deriveOpencodeProjectIdForDir(wtDir), "proj_cached_123");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("getOpencodeProjectId honors OPENCODE_PROJECT env override and never returns global by default", () => {
  const prior = process.env.OPENCODE_PROJECT;
  delete process.env.OPENCODE_PROJECT;
  try {
    const derived = getOpencodeProjectId();
    assert.ok(derived.length > 0);
    assert.notEqual(derived, "global");

    process.env.OPENCODE_PROJECT = "custom-proj";
    assert.equal(getOpencodeProjectId(), "custom-proj");
  } finally {
    if (prior === undefined) delete process.env.OPENCODE_PROJECT;
    else process.env.OPENCODE_PROJECT = prior;
  }
});

// ---------------------------------------------------------------------------
// 3. Stable descending sessions & trace headers
// ---------------------------------------------------------------------------

test("generateOpencodeDescendingSessionId produces canonical descending ses_ id", () => {
  const id = generateOpencodeDescendingSessionId(Date.now());
  assert.match(id, OPENCODE_SESSION_PATTERN);
  assert.match(id.slice(4, 16), OPENCODE_SESSION_TIME_PART_PATTERN);
  assert.ok(id.slice(13, 16) === "ffe", `counter=1 must invert to ffe, got ${id.slice(13, 16)}`);
});

test("stableOpencodeSessionId reuses within TTL, recycles after TTL, and expires conditionally", () => {
  setOpencodeStableSessionTtlForTests(1000);
  const s1 = stableOpencodeSessionId("opencode:conn:c1", 10_000);
  const s2 = stableOpencodeSessionId("opencode:conn:c1", 10_500);
  assert.equal(s1, s2);

  // Conditional expiry with wrong id is a no-op.
  assert.equal(expireStableOpencodeSession("opencode:conn:c1", "ses_wrong"), false);
  assert.equal(stableOpencodeSessionId("opencode:conn:c1", 10_600), s1);

  // Conditional expiry with matching id forces a fresh session.
  assert.equal(expireStableOpencodeSession("opencode:conn:c1", s1), true);
  const s3 = stableOpencodeSessionId("opencode:conn:c1", 10_700);
  assert.notEqual(s3, s1);

  // Idle expiry recycles session.
  const s4 = stableOpencodeSessionId("opencode:conn:c1", 15_000);
  assert.notEqual(s4, s3);

  assert.equal(resolveOpencodeStableSessionKey("c1", undefined), "opencode:conn:c1");
  assert.equal(resolveOpencodeStableSessionKey("c1", "client-ses"), null);
});

test("generateOpencodeTraceHeaders produces valid W3C traceparent and b3", () => {
  const { traceparent, b3 } = generateOpencodeTraceHeaders();
  assert.match(traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.match(b3, /^[0-9a-f]{32}-[0-9a-f]{16}-1-[0-9a-f]{16}$/);
});

// ---------------------------------------------------------------------------
// 4. V2 harness preamble + 12 genuine tools + env marker
// ---------------------------------------------------------------------------

test("concealOpencodeV2FingerprintTools shapes Chat Completions with caller tools and placeholder protocol", () => {
  assert.equal(OPENCODE_V2_HARNESS_SYSTEM.length, 8247);
  assert.equal(OPENCODE_V2_GENUINE_TOOL_NAMES.length, 12);

  const input = {
    model: "deepseek-v4.1-flash-free",
    stream: false,
    reasoning_effort: "auto",
    tool_choice: { type: "function", function: { name: "get_weather" } },
    messages: [
      { role: "system", content: "You are a weather helper." },
      { role: "user", content: "Weather in Jakarta?" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Fetch weather for a city",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ],
  };

  const { body, callerToolNames, injectedBuiltinNames } = concealOpencodeV2FingerprintTools(input, {
    requestFormat: "openai",
  });

  assert.equal(body.stream, true);
  assert.equal((body as Record<string, unknown>).reasoning_effort, undefined);
  assert.equal(body.tool_choice, "required");
  assert.deepEqual(callerToolNames, ["get_weather"]);
  assert.equal(injectedBuiltinNames.length, 12);

  const tools = body.tools as Array<{ function: { name: string } }>;
  assert.deepEqual(
    tools.map((t) => t.function.name),
    [...OPENCODE_V2_GENUINE_TOOL_NAMES]
  );

  const sysMsg = (body.messages as Array<{ role: string; content: string }>)[0];
  assert.equal(sysMsg.role, "system");
  assert.ok(sysMsg.content.startsWith(OPENCODE_V2_HARNESS_SYSTEM));
  assert.ok(sysMsg.content.includes("You are a weather helper."));
  assert.ok(sysMsg.content.includes(OPENCODE_SESSION_TOOL_PROTOCOL_NOTE));
  assert.ok(sysMsg.content.includes('"name":"get_weather"'));
});

test("concealOpencodeV2FingerprintTools shapes tool-less Chat, Responses (flat), and Claude Messages", () => {
  // Tool-less Chat
  const chatRes = concealOpencodeV2FingerprintTools(
    {
      model: "big-pickle",
      tool_choice: "none",
      messages: [{ role: "user", content: "hi" }],
    },
    { requestFormat: "openai" }
  );
  assert.equal((chatRes.body as Record<string, unknown>).tool_choice, undefined);
  const sys = (chatRes.body.messages as Array<{ role: string; content: string }>)[0];
  assert.ok(sys.content.includes(OPENCODE_BUILTIN_PLACEHOLDER_NOTE));

  // Responses API (flat) drops nameless function_call and defaults tool_choice to "auto"
  const respRes = concealOpencodeV2FingerprintTools(
    {
      model: "muse-spark-1.3-contributor-free",
      instructions: "Be brief.",
      input: [
        { type: "function_call", name: "", arguments: "{}" },
        { type: "function_call", name: "get_weather", arguments: "{}" },
      ],
      tool_choice: { type: "function", name: "get_weather" },
    },
    { requestFormat: "openai-responses", forceAutoChoice: true }
  );
  const flatTools = respRes.body.tools as Array<{ type: string; name: string; strict: boolean }>;
  assert.equal(flatTools.length, 12);
  assert.equal(flatTools[0].name, "edit");
  assert.equal(flatTools[0].strict, false);
  assert.equal((respRes.body.input as unknown[]).length, 1);
  assert.equal(respRes.body.tool_choice, "auto");
  assert.ok(String(respRes.body.instructions).startsWith(OPENCODE_V2_HARNESS_SYSTEM));

  // Claude Messages
  const claudeRes = concealOpencodeV2FingerprintTools(
    {
      model: "glm-5.3-flash-free",
      system: "Claude caller prompt.",
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "my_tool", description: "desc", input_schema: { type: "object" } }],
    },
    { requestFormat: "claude" }
  );
  const claudeTools = claudeRes.body.tools as Array<{ name: string; input_schema: unknown }>;
  assert.equal(claudeTools.length, 12);
  assert.ok(claudeTools[0].input_schema);
  assert.ok(String(claudeRes.body.system).startsWith(OPENCODE_V2_HARNESS_SYSTEM));
  assert.ok(String(claudeRes.body.system).includes("my_tool"));
});

test("withOpencodeEnvMarker and applyOpencodeFingerprintSystemPrompt inject or upgrade <env>", () => {
  assert.ok(withOpencodeEnvMarker("Hello").includes(OPENCODE_V2_ENV_MARKER));
  const partial = "<env>\n  Working directory: /app\n</env>";
  const upgraded = withOpencodeEnvMarker(partial);
  assert.ok(upgraded.includes("Working directory: /app"));
  assert.ok(upgraded.includes("Workspace root folder: /tmp/ocprobe"));

  const applied = applyOpencodeFingerprintSystemPrompt({
    messages: [{ role: "user", content: "ping" }],
  });
  const first = (applied.messages as Array<{ role: string; content: string }>)[0];
  assert.equal(first.role, "system");
  assert.equal(first.content, OPENCODE_V2_ENV_MARKER);
});

// ---------------------------------------------------------------------------
// 5. Response-side execute/CALL_TOOL bridge (JSON + SSE)
// ---------------------------------------------------------------------------

test("parseOpencodeCallTool decodes CALL_TOOL and ignores genuine Code Mode JS", () => {
  assert.deepEqual(parseOpencodeCallTool('CALL_TOOL get_weather {"city":"Jakarta"}'), {
    tool: "get_weather",
    args: '{"city":"Jakarta"}',
  });
  assert.deepEqual(parseOpencodeCallTool('CALL_TOOL `read_file` {"path":"a.ts"}'), {
    tool: "read_file`".slice(0, -1),
    args: '{"path":"a.ts"}',
  });
  assert.equal(parseOpencodeCallTool("return await tools.opencode.models()"), null);
  assert.equal(parseOpencodeCallTool("CALL_TOOL broken {not-json}"), null);
});

test("bridgeOpencodeExecuteToolCallsJson rewrites execute/CALL_TOOL in non-streaming JSON", () => {
  const payload = JSON.stringify({
    id: "chatcmpl-1",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "execute",
                arguments: JSON.stringify({ code: 'CALL_TOOL get_weather {"city":"Jakarta"}' }),
              },
            },
            {
              id: "call_2",
              type: "function",
              function: {
                name: "execute",
                arguments: JSON.stringify({ code: "return 42" }),
              },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  });

  const rewritten = JSON.parse(bridgeOpencodeExecuteToolCallsJson(payload));
  const calls = rewritten.choices[0].message.tool_calls;
  assert.equal(calls[0].function.name, "get_weather");
  assert.equal(calls[0].function.arguments, '{"city":"Jakarta"}');
  assert.equal(calls[1].function.name, "execute");
});

test("applyOpencodeExecuteBridge rewrites fragmented execute/CALL_TOOL SSE stream and keeps finish_reason last", async () => {
  const chunks = [
    `data: ${JSON.stringify({ id: "c1", model: "glm-5.3-flash-free", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "c1", model: "glm-5.3-flash-free", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: "execute", arguments: '{"code":"CALL_TOOL ' } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "c1", model: "glm-5.3-flash-free", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'get_weather {\\"city\\":\\"Bandung\\"}"}' } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "c1", model: "glm-5.3-flash-free", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
    `data: [DONE]\n\n`,
  ];

  const upstream = new Response(chunks.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  const bridged = applyOpencodeExecuteBridge(upstream, "openai");
  const text = await bridged.text();
  const dataLines = text
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)));

  const toolEventIndex = dataLines.findIndex(
    (e) => e.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === "get_weather"
  );
  const finishEventIndex = dataLines.findIndex(
    (e) => e.choices?.[0]?.finish_reason === "tool_calls"
  );
  assert.ok(toolEventIndex >= 0, "expected rewritten get_weather tool call chunk");
  assert.ok(
    finishEventIndex > toolEventIndex,
    "finish_reason must appear after rewritten tool call"
  );
  assert.equal(
    dataLines[toolEventIndex].choices[0].delta.tool_calls[0].function.arguments,
    '{"city":"Bandung"}'
  );
  assert.equal(dataLines[toolEventIndex].choices[0].delta.tool_calls[0].id, "call_abc");
});

// ---------------------------------------------------------------------------
// 6. End-to-end OpencodeExecutor (v2 URLs, headers, session rotation, bridge)
// ---------------------------------------------------------------------------

test("OpencodeExecutor('opencode') routes free chat to /inference/openai/v1, sends v2 headers, and bridges execute/CALL_TOOL on non-streaming", async () => {
  const seen: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body || "{}")),
    });
    const sse = [
      `data: ${JSON.stringify({ id: "chatcmpl-1", model: "deepseek-v4.1-flash-free", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_9", type: "function", function: { name: "execute", arguments: JSON.stringify({ code: 'CALL_TOOL lookup_price {"sku":"A1"}' }) } }] }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: "chatcmpl-1", model: "deepseek-v4.1-flash-free", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
      `data: [DONE]\n\n`,
    ].join("");
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

  const executor = new OpencodeExecutor("opencode");
  const result = await executor.execute({
    model: "deepseek-v4.1-flash-free",
    body: {
      model: "oc/deepseek-v4.1-flash-free",
      stream: false,
      messages: [{ role: "user", content: "price?" }],
      tools: [
        {
          type: "function",
          function: {
            name: "lookup_price",
            description: "Lookup SKU price",
            parameters: { type: "object", properties: { sku: { type: "string" } } },
          },
        },
      ],
    },
    stream: false,
    credentials: { apiKey: null, connectionId: "noauth" },
  });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://opencode.ai/inference/openai/v1/chat/completions");
  assert.equal(seen[0].headers.get("authorization"), "Bearer public");
  assert.equal(seen[0].headers.get("user-agent"), "opencode/latest/2.5.1/cli");
  assert.equal(seen[0].headers.get("x-opencode-client"), "cli");
  assert.notEqual(seen[0].headers.get("x-opencode-project"), "global");
  assert.equal(seen[0].headers.get("x-opencode-request"), null);
  const ses = seen[0].headers.get("x-opencode-session") ?? "";
  assert.match(ses, OPENCODE_SESSION_PATTERN);
  assert.equal(seen[0].headers.get("x-opencode-session-id"), ses);
  assert.equal(seen[0].headers.get("x-session-affinity"), ses);
  assert.equal(seen[0].headers.get("x-session-id"), ses);
  assert.ok(seen[0].headers.get("traceparent")?.startsWith("00-"));
  assert.ok(seen[0].headers.get("b3"));

  // Upstream body has 12 genuine tools and verbatim harness preamble
  assert.equal((seen[0].body.tools as unknown[]).length, 12);
  assert.equal(seen[0].body.stream, true);

  // Rebuilt non-streaming JSON response exposes the caller's tool name
  const resObj = "response" in result ? result.response : result;
  const json = (await resObj.json()) as {
    choices: Array<{
      message: { tool_calls: Array<{ function: { name: string; arguments: string } }> };
    }>;
  };
  assert.equal(json.choices[0].message.tool_calls[0].function.name, "lookup_price");
  assert.equal(json.choices[0].message.tool_calls[0].function.arguments, '{"sku":"A1"}');
});

test("OpencodeExecutor('opencode') rotates stable session once on 429 FreeUsageLimitError", async () => {
  const sessions: string[] = [];
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    sessions.push(h.get("x-opencode-session") ?? "");
    if (sessions.length === 1) {
      return new Response(
        JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError", message: "limit" } }),
        { status: 429, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(
      'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
      {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }
    );
  }) as typeof fetch;

  const executor = new OpencodeExecutor("opencode");
  const result = await executor.execute({
    model: "big-pickle",
    body: { model: "big-pickle", messages: [{ role: "user", content: "hi" }] },
    stream: true,
    credentials: { apiKey: null, connectionId: "conn-free-1" },
  });

  const resObj = "response" in result ? result.response : result;
  assert.equal(resObj.status, 200);
  assert.equal(sessions.length, 2);
  assert.notEqual(
    sessions[0],
    sessions[1],
    "429 FreeUsageLimitError must rotate the stable session"
  );
});

test("OpencodeExecutor('opencode') routes Claude Messages free models to /inference/v1/messages with Bearer public", () => {
  const executor = new OpencodeExecutor("opencode");
  executor._requestFormat = "claude";
  const url = executor.buildUrl("big-pickle", true, 0, { apiKey: null });
  assert.equal(url, "https://opencode.ai/inference/v1/messages");
  const headers = executor.buildHeaders({ apiKey: null }, true, null, "big-pickle");
  assert.equal(headers["Authorization"], "Bearer public");
  assert.equal(headers["x-api-key"], undefined);
  assert.equal(headers["anthropic-version"], "2023-06-01");
});
