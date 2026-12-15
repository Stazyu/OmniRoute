/**
 * Loopback HTTP MCP bridge for Command Code ACP (`cmdc acp`).
 *
 * `cmdc acp` natively supports `mcpServers: [{ type: "http", name, url, headers }]`
 * in `session/new`. When a `/v1/chat/completions` (or Messages / Responses) caller
 * declares function tools, we start an ephemeral loopback HTTP MCP server bound to
 * `127.0.0.1:0` behind a random path token and expose those client tools to `cmdc`.
 *
 * Two handoff modes are supported:
 *   - Stateless cancel mode (default when `pauseOnToolCall` is false):
 *       `tools/call` captures each tool call, replies with an empty result, and fires
 *       `onToolCallsReady()` so the ACP client cancels & closes the session.
 *   - Persistent pause mode (`pauseOnToolCall: true`):
 *       `tools/call` holds the HTTP response open on a deferred Promise until the
 *       caller's next HTTP request supplies matching tool results via
 *       `supplyToolResults()`. Once supplied, `cmdc` receives the real tool output
 *       and continues inside the same ACP session / `threadId`, preserving upstream
 *       prompt KV-cache hits across multi-turn tool loops.
 */
import crypto from "node:crypto";
import http from "node:http";

export const COMMAND_CODE_MCP_SERVER_NAME = "client_tools";
export const COMMAND_CODE_MCP_TOOL_PREFIX = `mcp__${COMMAND_CODE_MCP_SERVER_NAME}__`;
const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_HANDOFF_DEBOUNCE_MS = 35;

export interface CommandCodeBridgeTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface CapturedCommandCodeToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface CommandCodeMcpToolResult {
  text: string;
  images?: Array<{ mimeType: string; data: string }>;
  isError?: boolean;
}

export interface CommandCodeMcpBridgeHandle {
  serverName: string;
  url: string;
  getCapturedCalls: () => CapturedCommandCodeToolCall[];
  supplyToolResults: (resultsById: Map<string, CommandCodeMcpToolResult>) => void;
  clearSuppliedResults: () => void;
  abortPendingCalls: (reason?: string) => void;
  close: () => Promise<void>;
}

type JsonRecord = Record<string, unknown>;

interface PendingToolHttpCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rpcId: unknown;
  res: http.ServerResponse;
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Strip the `mcp__client_tools__` prefix `cmdc` uses in ACP tool call titles,
 * or return `""` when the title does not belong to our loopback MCP server.
 */
export function extractBridgedToolName(toolCall: unknown): string {
  if (!isRecord(toolCall)) return "";
  for (const field of [toolCall.title, toolCall.name, toolCall.toolName]) {
    if (typeof field !== "string") continue;
    const trimmed = field.trim();
    if (trimmed.startsWith(COMMAND_CODE_MCP_TOOL_PREFIX)) {
      return trimmed.slice(COMMAND_CODE_MCP_TOOL_PREFIX.length);
    }
  }
  return "";
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_MCP_BODY_BYTES) {
        reject(new Error("MCP request body exceeded limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function formatMcpToolResultPayload(result: CommandCodeMcpToolResult): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [];
  if (result.text.length > 0 || !result.images?.length) {
    content.push({ type: "text", text: result.text });
  }
  for (const image of result.images ?? []) {
    content.push({
      type: "image",
      data: image.data,
      mimeType: image.mimeType,
    });
  }
  return {
    content,
    ...(result.isError ? { isError: true } : {}),
  };
}

/**
 * Start a loopback HTTP MCP bridge exposing `tools` to `cmdc acp`.
 */
export async function startCommandCodeMcpBridge(options: {
  tools: CommandCodeBridgeTool[];
  onToolCallsReady: (calls: CapturedCommandCodeToolCall[]) => void;
  handoffDebounceMs?: number;
  pauseOnToolCall?: boolean;
  resolveToolCallId?: (name: string, args: Record<string, unknown>) => string | null;
}): Promise<CommandCodeMcpBridgeHandle> {
  const token = crypto.randomBytes(24).toString("hex");
  const expectedPath = `/${token}`;
  const captured: CapturedCommandCodeToolCall[] = [];
  const pauseOnToolCall = Boolean(options.pauseOnToolCall);
  const debounceMs = options.handoffDebounceMs ?? DEFAULT_HANDOFF_DEBOUNCE_MS;
  const pendingCalls = new Map<string, PendingToolHttpCall>();
  const suppliedResults = new Map<string, CommandCodeMcpToolResult>();
  let batchCaptured: CapturedCommandCodeToolCall[] = [];
  let handoffTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const flushHandoff = () => {
    handoffTimer = null;
    if (closed) return;
    const calls = batchCaptured.map((call) => ({ ...call }));
    batchCaptured = [];
    if (calls.length > 0) {
      options.onToolCallsReady(calls);
    }
  };

  const scheduleHandoff = () => {
    if (closed) return;
    if (handoffTimer) clearTimeout(handoffTimer);
    handoffTimer = setTimeout(flushHandoff, debounceMs);
    handoffTimer.unref?.();
  };

  const resolvePendingCall = (
    pending: PendingToolHttpCall,
    result: CommandCodeMcpToolResult
  ): void => {
    pendingCalls.delete(pending.id);
    sendJson(pending.res, 200, {
      jsonrpc: "2.0",
      id: pending.rpcId,
      result: formatMcpToolResultPayload(result),
    });
  };

  const abortPendingCalls = (reason = "MCP tool handoff aborted"): void => {
    if (handoffTimer) {
      clearTimeout(handoffTimer);
      handoffTimer = null;
    }
    batchCaptured = [];
    suppliedResults.clear();
    for (const pending of pendingCalls.values()) {
      sendJson(pending.res, 200, {
        jsonrpc: "2.0",
        id: pending.rpcId,
        result: {
          content: [{ type: "text", text: reason }],
          isError: true,
        },
      });
    }
    pendingCalls.clear();
  };

  const server = http.createServer((req, res) => {
    if (req.url !== expectedPath) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }

    readRequestBody(req)
      .then((raw) => {
        let parsed: unknown;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Invalid JSON" },
          });
          return;
        }

        if (!isRecord(parsed) || parsed.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }

        const id = parsed.id;
        const method = typeof parsed.method === "string" ? parsed.method : "";
        const params = isRecord(parsed.params) ? parsed.params : {};

        if (method === "initialize") {
          const protocolVersion =
            typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-03-26";
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: COMMAND_CODE_MCP_SERVER_NAME, version: "1.0.0" },
            },
          });
          return;
        }

        if (method === "tools/list") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              tools: options.tools.map((tool) => ({
                name: tool.name,
                description: tool.description || "",
                inputSchema: tool.inputSchema,
              })),
            },
          });
          return;
        }

        if (method === "tools/call") {
          const rawName = typeof params.name === "string" ? params.name : "";
          const bareName = rawName.startsWith(COMMAND_CODE_MCP_TOOL_PREFIX)
            ? rawName.slice(COMMAND_CODE_MCP_TOOL_PREFIX.length)
            : rawName;
          const args = isRecord(params.arguments) ? params.arguments : {};
          const resolvedId =
            options.resolveToolCallId?.(bareName, args) ||
            `call_${crypto.randomBytes(12).toString("hex")}`;

          if (pauseOnToolCall) {
            const preSupplied = suppliedResults.get(resolvedId);
            if (preSupplied !== undefined) {
              suppliedResults.delete(resolvedId);
              sendJson(res, 200, {
                jsonrpc: "2.0",
                id,
                result: formatMcpToolResultPayload(preSupplied),
              });
              return;
            }

            if (closed) {
              sendJson(res, 200, {
                jsonrpc: "2.0",
                id,
                result: { content: [{ type: "text", text: "MCP bridge closed" }], isError: true },
              });
              return;
            }

            const callRecord: CapturedCommandCodeToolCall = {
              id: resolvedId,
              name: bareName,
              arguments: args,
            };
            captured.push(callRecord);
            batchCaptured.push(callRecord);
            pendingCalls.set(resolvedId, {
              id: resolvedId,
              name: bareName,
              arguments: args,
              rpcId: id,
              res,
            });
            res.once("close", () => {
              const current = pendingCalls.get(resolvedId);
              if (current && current.res === res) {
                pendingCalls.delete(resolvedId);
              }
            });
            scheduleHandoff();
            return;
          }

          const callRecord: CapturedCommandCodeToolCall = {
            id: resolvedId,
            name: bareName,
            arguments: args,
          };
          captured.push(callRecord);
          batchCaptured.push(callRecord);
          scheduleHandoff();
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "" }] },
          });
          return;
        }

        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unsupported MCP method: ${method}` },
        });
      })
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(400);
          res.end();
        }
      });
  });

  // Disable Node's default 5-minute requestTimeout so long client tool executions
  // (e.g. build/test commands in a coding agent) never get cut off prematurely by http.Server.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Command Code MCP bridge failed to bind loopback port");
  }

  return {
    serverName: COMMAND_CODE_MCP_SERVER_NAME,
    url: `http://127.0.0.1:${address.port}${expectedPath}`,
    getCapturedCalls: () => captured.map((call) => ({ ...call })),
    supplyToolResults: (resultsById) => {
      if (closed) return;
      for (const [toolCallId, result] of resultsById.entries()) {
        const pending = pendingCalls.get(toolCallId);
        if (pending) {
          resolvePendingCall(pending, result);
        } else {
          suppliedResults.set(toolCallId, result);
        }
      }
    },
    clearSuppliedResults: () => {
      suppliedResults.clear();
    },
    abortPendingCalls,
    close: async () => {
      if (closed) return;
      closed = true;
      abortPendingCalls("MCP bridge closed");
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
