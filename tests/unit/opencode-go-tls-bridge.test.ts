/**
 * Unit and end-to-end loopback tests for the OpenCode Go stealth TLS sidecar
 * (`open-sse/native/opencode-go-tls`, `open-sse/utils/opencodeGoTlsClient.ts`,
 * `open-sse/utils/opencodeGoFetch.ts`, and `scripts/build/build-opencode-go-tls.mjs`).
 */
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import {
  OpencodeGoBridgeError,
  setOpencodeGoBinaryPathForTest,
  setOpencodeGoBridgeForTest,
  stopOpencodeGoBridgeForTest,
  type OpencodeGoTargetMeta,
} from "../../open-sse/utils/opencodeGoTlsClient.ts";
import { opencodeGoFetch, shouldUseOpencodeGoTls } from "../../open-sse/utils/opencodeGoFetch.ts";
import { runWithDirectFetchContext } from "../../open-sse/utils/proxyFetch.ts";
import {
  buildOpencodeGoTlsNative,
  resolveOpencodeGoTlsPaths,
} from "../../scripts/build/build-opencode-go-tls.mjs";

const priorPlain = process.env.OPENCODE_PLAIN_HTTP;
const priorGoTls = process.env.OPENCODE_GO_TLS;
const priorRelay = process.env.OPENCODE_FREE_TIER_RELAY_URL;

afterEach(async () => {
  setOpencodeGoBridgeForTest(null);
  setOpencodeGoBinaryPathForTest(undefined);
  if (priorPlain === undefined) delete process.env.OPENCODE_PLAIN_HTTP;
  else process.env.OPENCODE_PLAIN_HTTP = priorPlain;
  if (priorGoTls === undefined) delete process.env.OPENCODE_GO_TLS;
  else process.env.OPENCODE_GO_TLS = priorGoTls;
  if (priorRelay === undefined) delete process.env.OPENCODE_FREE_TIER_RELAY_URL;
  else process.env.OPENCODE_FREE_TIER_RELAY_URL = priorRelay;
  await stopOpencodeGoBridgeForTest();
});

after(async () => {
  await stopOpencodeGoBridgeForTest();
});

test("shouldUseOpencodeGoTls gates on HTTPS, env flags, relay absence, and test-runner guard", () => {
  const mockBridge = { send: async () => new Response("ok") };

  assert.equal(shouldUseOpencodeGoTls("http://127.0.0.1:8080/v1", mockBridge), false);
  assert.equal(
    shouldUseOpencodeGoTls("https://opencode.ai/inference/openai/v1/chat/completions", mockBridge),
    true
  );

  // Under node:test with no explicit override, auto-discovery stays off so fetch stubs work.
  assert.equal(
    shouldUseOpencodeGoTls("https://opencode.ai/inference/openai/v1/chat/completions"),
    false
  );

  process.env.OPENCODE_PLAIN_HTTP = "1";
  assert.equal(
    shouldUseOpencodeGoTls("https://opencode.ai/inference/openai/v1/chat/completions", mockBridge),
    false
  );
  delete process.env.OPENCODE_PLAIN_HTTP;

  process.env.OPENCODE_GO_TLS = "0";
  assert.equal(
    shouldUseOpencodeGoTls("https://opencode.ai/inference/openai/v1/chat/completions", mockBridge),
    false
  );
  delete process.env.OPENCODE_GO_TLS;

  process.env.OPENCODE_FREE_TIER_RELAY_URL = "http://127.0.0.1:20199";
  assert.equal(
    shouldUseOpencodeGoTls("https://opencode.ai/inference/openai/v1/chat/completions", mockBridge),
    false
  );
});

test("opencodeGoFetch dispatches through bridgeOverride and falls back on isBridgeUnavailable", async () => {
  const captured: Array<{ meta: OpencodeGoTargetMeta; bodyText: string }> = [];
  let fallbackCalls = 0;

  const resp = await runWithDirectFetchContext(() =>
    opencodeGoFetch(
      "https://opencode.ai/inference/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "opencode/latest/2.5.1/cli",
        },
        body: '{"model":"big-pickle"}',
      },
      {
        fallbackFetch: async () => {
          fallbackCalls++;
          return new Response("fallback");
        },
        bridgeOverride: {
          async send(meta, body) {
            captured.push({ meta, bodyText: body ? Buffer.from(body).toString("utf8") : "" });
            return new Response("via-go-bridge", { status: 200 });
          },
        },
      }
    )
  );

  assert.equal(await resp.text(), "via-go-bridge");
  assert.equal(fallbackCalls, 0);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].meta.method, "POST");
  assert.equal(captured[0].bodyText, '{"model":"big-pickle"}');
  assert.equal(captured[0].meta.proxyUrl, undefined);

  // Bridge unavailable falls back transparently.
  const fallbackResp = await runWithDirectFetchContext(() =>
    opencodeGoFetch(
      "https://opencode.ai/inference/openai/v1/chat/completions",
      { method: "POST", body: "{}" },
      {
        fallbackFetch: async () => {
          fallbackCalls++;
          return new Response("fallback-ok", { status: 200 });
        },
        bridgeOverride: {
          async send() {
            throw new OpencodeGoBridgeError("down", {
              code: "ECONNREFUSED",
              isBridgeUnavailable: true,
            });
          },
        },
      }
    )
  );
  assert.equal(await fallbackResp.text(), "fallback-ok");
  assert.equal(fallbackCalls, 1);
});

test("buildOpencodeGoTlsNative resolves platform paths and skips gracefully when Go is absent", () => {
  const winPaths = resolveOpencodeGoTlsPaths("/repo", "win32");
  assert.ok(
    winPaths.outputPath.endsWith(path.join("opencode-go-tls", "build", "opencode-go-tls.exe"))
  );
  const linuxPaths = resolveOpencodeGoTlsPaths("/repo", "linux");
  assert.ok(
    linuxPaths.outputPath.endsWith(path.join("opencode-go-tls", "build", "opencode-go-tls"))
  );

  const skipped = buildOpencodeGoTlsNative(process.cwd(), { goBinary: null });
  assert.equal(skipped.built, false);
  assert.match(skipped.reason ?? "", /go toolchain not found/);
});

test("compiled opencode-go-tls sidecar binary streams SSE from a loopback HTTP upstream", async (t) => {
  const { outputPath } = resolveOpencodeGoTlsPaths(process.cwd());
  if (!fs.existsSync(outputPath)) {
    t.skip("opencode-go-tls sidecar binary not built in this environment");
    return;
  }

  let receivedUA = "";
  let receivedTrace = "";
  const upstream = http.createServer((req, res) => {
    receivedUA = String(req.headers["user-agent"] || "");
    receivedTrace = String(req.headers["traceparent"] || "");
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"ok":true}\n\n');
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen) =>
    upstream.listen(0, "127.0.0.1", () => resolveListen())
  );
  const port = (upstream.address() as { port: number }).port;

  try {
    setOpencodeGoBinaryPathForTest(outputPath);
    const { sendViaOpencodeGoBridge } = await import("../../open-sse/utils/opencodeGoTlsClient.ts");
    const response = await sendViaOpencodeGoBridge(
      {
        url: `http://127.0.0.1:${port}/inference/openai/v1/chat/completions`,
        method: "POST",
        headers: [
          ["Content-Type", "application/json"],
          ["Authorization", "Bearer public"],
          ["User-Agent", "opencode/latest/2.5.1/cli"],
        ],
      },
      Buffer.from('{"stream":true}', "utf8")
    );
    assert.ok(response, "expected live sidecar response");
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes('data: {"ok":true}'));
    assert.ok(body.includes("data: [DONE]"));
    assert.equal(receivedUA, "opencode/latest/2.5.1/cli");
    assert.match(receivedTrace, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  } finally {
    await new Promise<void>((resolveClose) => upstream.close(() => resolveClose()));
  }
});
