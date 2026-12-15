/**
 * Per-turn loopback HTTP MCP bridge for Command Code ACP (`cmdc acp`).
 *
 * `cmdc acp` natively supports `mcpServers: [{ type: "http", name, url, headers }]`
 * in `session/new`. When a `/v1/chat/completions` (or Messages / Responses) caller
 * declares function tools, we start an ephemeral loopback HTTP MCP server bound to
 * `127.0.0.1:0` behind a random path token and expose those client tools to `cmdc`.
 *
 * When the model invokes one or more of our bridged tools:
 *   1. `tools/call` captures each tool call (`name`, `arguments`, synthetic `id`),
 *   2. answers with an empty tool result so `cmdc` does not retry it as a broken server,
 *   3. triggers a short debounced handoff callback so sibling parallel tool calls in
 *      the same turn are all collected before the ACP client sends `session/cancel`.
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

export interface CommandCodeMcpBridgeHandle {
  serverName: string;
  url: string;
  getCapturedCalls: () => CapturedCommandCodeToolCall[];
  close: () => Promise<void>;
}

type JsonRecord = Record<string, unknown>;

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
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Start a per-turn loopback HTTP MCP bridge exposing `tools` to `cmdc acp`.
 */
export async function startCommandCodeMcpBridge(options: {
  tools: CommandCodeBridgeTool[];
  onToolCallsReady: () => void;
  handoffDebounceMs?: number;
}): Promise<CommandCodeMcpBridgeHandle> {
  const token = crypto.randomBytes(24).toString("hex");
  const expectedPath = `/${token}`;
  const captured: CapturedCommandCodeToolCall[] = [];
  const debounceMs = options.handoffDebounceMs ?? DEFAULT_HANDOFF_DEBOUNCE_MS;
  let handoffTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const scheduleHandoff = () => {
    if (closed) return;
    if (handoffTimer) clearTimeout(handoffTimer);
    handoffTimer = setTimeout(() => {
      handoffTimer = null;
      if (!closed) options.onToolCallsReady();
    }, debounceMs);
    handoffTimer.unref?.();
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
          captured.push({
            id: `call_${crypto.randomBytes(12).toString("hex")}`,
            name: bareName,
            arguments: args,
          });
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
    close: async () => {
      if (closed) return;
      closed = true;
      if (handoffTimer) {
        clearTimeout(handoffTimer);
        handoffTimer = null;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
