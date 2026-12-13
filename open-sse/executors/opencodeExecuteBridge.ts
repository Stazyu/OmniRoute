/**
 * Response-side execute/CALL_TOOL bridge for OpenCode v2 free-tier models,
 * ported from 9routerx (`internal/proxy/executor/opencode_execute_bridge.go`).
 *
 * The OpenCode v2 free-tier gate only accepts the CLI's built-in tool
 * declarations, so caller tools travel in the system prompt with instructions
 * to invoke them via the declared `execute` tool using:
 *   `{"code":"CALL_TOOL <tool-name> <json-arguments>"}`
 *
 * This bridge rewrites those `execute` calls back into plain tool calls with
 * the caller's own tool name and arguments — for both non-streaming JSON and
 * streaming SSE responses — while leaving genuine Code Mode `execute` calls
 * untouched.
 */

const CALL_TOOL_PREFIX = "CALL_TOOL ";

export interface ParsedCallTool {
  readonly tool: string;
  readonly args: string;
}

/**
 * Parse `CALL_TOOL <tool-name> <json-arguments>` from an `execute` call's
 * `code` argument. Returns `null` for genuine Code Mode scripts or invalid JSON.
 */
export function parseOpencodeCallTool(code: string): ParsedCallTool | null {
  const trimmed = code.trim();
  if (!trimmed.startsWith(CALL_TOOL_PREFIX)) return null;
  let rest = trimmed.slice(CALL_TOOL_PREFIX.length).trim();
  rest = rest.replace(/^`+|`+$/g, "").trim();
  const sep = rest.search(/[ \t]/);
  if (sep < 0) return null;
  const tool = rest.slice(0, sep).replace(/^`+|`+$/g, "");
  const args = rest.slice(sep + 1).trim();
  if (!tool || !args) return null;
  try {
    JSON.parse(args);
  } catch {
    return null;
  }
  return { tool, args };
}

function extractExecuteCode(rawArguments: string): string {
  try {
    const parsed = JSON.parse(rawArguments) as { code?: unknown };
    return typeof parsed?.code === "string" ? parsed.code : "";
  } catch {
    return "";
  }
}

function rewriteToolCallIfExecute(call: unknown): boolean {
  if (!call || typeof call !== "object") return false;
  const fn = (call as Record<string, unknown>).function as Record<string, unknown> | undefined;
  if (!fn || fn.name !== "execute" || typeof fn.arguments !== "string") return false;
  const parsed = parseOpencodeCallTool(extractExecuteCode(fn.arguments));
  if (!parsed) return false;
  fn.name = parsed.tool;
  fn.arguments = parsed.args;
  return true;
}

function rewriteChoiceToolCalls(choice: unknown): boolean {
  if (!choice || typeof choice !== "object") return false;
  const message = (choice as Record<string, unknown>).message;
  if (!message || typeof message !== "object") return false;
  const toolCalls = (message as Record<string, unknown>).tool_calls;
  if (!Array.isArray(toolCalls)) return false;
  let changed = false;
  for (const call of toolCalls) {
    if (rewriteToolCallIfExecute(call)) changed = true;
  }
  return changed;
}

/**
 * Rewrite `execute/CALL_TOOL` tool calls in a non-streaming Chat Completions
 * JSON string. Returns the input untouched when nothing matches.
 */
export function bridgeOpencodeExecuteToolCallsJson(data: string): string {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(data) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return data;
    obj = parsed as Record<string, unknown>;
  } catch {
    return data;
  }

  const choices = obj.choices;
  if (!Array.isArray(choices)) return data;

  let changed = false;
  for (const choice of choices) {
    if (rewriteChoiceToolCalls(choice)) changed = true;
  }

  return changed ? JSON.stringify(obj) : data;
}

interface PendingExecuteCall {
  choiceIndex: number;
  callIndex: number;
  id: string;
  argumentsText: string;
  rawLines: string[];
  model?: string;
  chunkId?: string;
}

function pendingKey(choiceIndex: number, callIndex: number): number {
  return choiceIndex * 10000 + callIndex;
}

function parseSseDataLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return null;
  return trimmed.slice(5).trim();
}

function emitRewrittenEntry(entry: PendingExecuteCall): string[] {
  if (entry.choiceIndex < 0) return entry.rawLines;
  const parsed = parseOpencodeCallTool(extractExecuteCode(entry.argumentsText));
  if (!parsed) return entry.rawLines;

  const chunk: Record<string, unknown> = {
    object: "chat.completion.chunk",
    choices: [
      {
        index: entry.choiceIndex,
        delta: {
          tool_calls: [
            {
              index: entry.callIndex,
              ...(entry.id ? { id: entry.id } : {}),
              type: "function",
              function: {
                name: parsed.tool,
                arguments: parsed.args,
              },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  };
  if (entry.chunkId) chunk.id = entry.chunkId;
  if (entry.model) chunk.model = entry.model;
  return [`data: ${JSON.stringify(chunk)}\n`];
}

function flushAllPending(pending: Map<number, PendingExecuteCall>): string[] {
  if (pending.size === 0) return [];
  const callKeys: number[] = [];
  const finishKeys: number[] = [];
  for (const key of pending.keys()) {
    if (key < 0) finishKeys.push(key);
    else callKeys.push(key);
  }
  callKeys.sort((a, b) => a - b);
  finishKeys.sort((a, b) => b - a);

  const out: string[] = [];
  for (const key of callKeys) {
    const entry = pending.get(key);
    if (entry) out.push(...emitRewrittenEntry(entry));
  }
  for (const key of finishKeys) {
    const entry = pending.get(key);
    if (entry) out.push(...entry.rawLines);
  }
  pending.clear();
  return out;
}

interface SseToolCallFragment {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface SseChoiceLike {
  index?: number;
  finish_reason?: string | null;
  delta?: { tool_calls?: SseToolCallFragment[] };
}

interface SseChunkLike {
  id?: string;
  model?: string;
  choices?: SseChoiceLike[];
}

function createPendingExecuteEntry(
  chunk: SseChunkLike,
  choiceIndex: number,
  callIndex: number,
  frag: SseToolCallFragment
): PendingExecuteCall {
  return {
    choiceIndex,
    callIndex,
    id: typeof frag.id === "string" ? frag.id : "",
    argumentsText: "",
    rawLines: [],
    chunkId: typeof chunk.id === "string" ? chunk.id : undefined,
    model: typeof chunk.model === "string" ? chunk.model : undefined,
  };
}

function appendFragmentToEntry(
  entry: PendingExecuteCall,
  frag: SseToolCallFragment,
  line: string
): void {
  if (typeof frag.id === "string" && frag.id && !entry.id) entry.id = frag.id;
  if (typeof frag.function?.arguments === "string") entry.argumentsText += frag.function.arguments;
  entry.rawLines.push(line);
}

function handleToolCallFragment(
  chunk: SseChunkLike,
  choice: SseChoiceLike,
  frag: SseToolCallFragment,
  line: string,
  pending: Map<number, PendingExecuteCall>,
  immediate: string[]
): boolean {
  const choiceIndex = typeof choice.index === "number" ? choice.index : 0;
  const callIndex = typeof frag.index === "number" ? frag.index : 0;
  const key = pendingKey(choiceIndex, callIndex);

  if (frag.function?.name === "execute") {
    pending.set(key, createPendingExecuteEntry(chunk, choiceIndex, callIndex, frag));
  }

  const entry = pending.get(key);
  if (!entry) return false;

  const fragName = frag.function?.name ?? "";
  if (fragName !== "" && fragName !== "execute") {
    immediate.push(...entry.rawLines);
    pending.delete(key);
    return false;
  }

  appendFragmentToEntry(entry, frag, line);
  return true;
}

function handleSseChoice(
  chunk: SseChunkLike,
  choice: SseChoiceLike,
  ci: number,
  line: string,
  pending: Map<number, PendingExecuteCall>,
  immediate: string[]
): boolean {
  const toolCalls = choice.delta?.tool_calls;
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    if (choice.finish_reason !== undefined && choice.finish_reason !== null && pending.size > 0) {
      const key = -1 - ci;
      pending.set(key, {
        choiceIndex: key,
        callIndex: 0,
        id: "",
        argumentsText: "",
        rawLines: [line],
      });
      return true;
    }
    return false;
  }

  let held = false;
  for (const frag of toolCalls) {
    if (handleToolCallFragment(chunk, choice, frag, line, pending, immediate)) held = true;
  }
  return held;
}

function parseSseChunk(payload: string): SseChunkLike | null {
  try {
    const parsed = JSON.parse(payload) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as SseChunkLike)
      : null;
  } catch {
    return null;
  }
}

function processSseLine(line: string, pending: Map<number, PendingExecuteCall>): string[] {
  const payload = parseSseDataLine(line);
  if (payload === null) return [line];
  if (payload === "[DONE]") return [...flushAllPending(pending), line];

  const chunk = parseSseChunk(payload);
  const choices = Array.isArray(chunk?.choices) ? chunk.choices : [];
  if (!chunk || choices.length === 0) return [line];

  const immediate: string[] = [];
  let hold = false;
  for (let ci = 0; ci < choices.length; ci++) {
    if (handleSseChoice(chunk, choices[ci], ci, line, pending, immediate)) hold = true;
  }

  if (!hold) immediate.push(line);
  return immediate;
}

/**
 * Create a TransformStream rewriting `execute/CALL_TOOL` tool calls in an
 * OpenAI Chat Completions SSE byte stream.
 */
export function createOpencodeExecuteBridgeTransform(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const pending = new Map<number, PendingExecuteCall>();
  let lineBuf = "";

  const enqueueLines = (
    lines: string[],
    controller: TransformStreamDefaultController<Uint8Array>
  ) => {
    for (const outLine of lines) {
      if (outLine.length > 0) controller.enqueue(encoder.encode(outLine));
    }
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      lineBuf += decoder.decode(chunk, { stream: true });
      let idx = lineBuf.indexOf("\n");
      while (idx >= 0) {
        const line = lineBuf.slice(0, idx + 1);
        lineBuf = lineBuf.slice(idx + 1);
        enqueueLines(processSseLine(line, pending), controller);
        idx = lineBuf.indexOf("\n");
      }
    },
    flush(controller) {
      lineBuf += decoder.decode();
      if (lineBuf.length > 0) {
        enqueueLines(processSseLine(lineBuf, pending), controller);
        lineBuf = "";
      }
      enqueueLines(flushAllPending(pending), controller);
    },
  });
}

/**
 * Wrap a successful OpenCode free-tier Chat Completions Response to rewrite
 * `execute/CALL_TOOL` calls back into the caller's tool names.
 *
 * Non-ok responses, missing bodies, and non-Chat wire formats (Responses API,
 * Claude Messages) pass through untouched.
 */
export function applyOpencodeExecuteBridge(
  response: Response,
  requestFormat: string | null
): Response {
  if (!response.ok || !response.body) return response;
  if (requestFormat === "openai-responses" || requestFormat === "claude") return response;

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    const bridged = response.body.pipeThrough(createOpencodeExecuteBridgeTransform());
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(bridged, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (contentType.includes("application/json")) {
    const upstream = response;
    let drained = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (drained) {
            controller.close();
            return;
          }
          drained = true;
          try {
            const raw = await upstream.text();
            const rewritten = bridgeOpencodeExecuteToolCallsJson(raw);
            controller.enqueue(new TextEncoder().encode(rewritten));
          } catch (err) {
            controller.error(err);
            return;
          }
          controller.close();
        },
        cancel(reason) {
          if (!drained && !upstream.bodyUsed && upstream.body && !upstream.body.locked) {
            void upstream.body.cancel(reason);
          }
        },
      },
      { highWaterMark: 0 }
    );
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  return response;
}
