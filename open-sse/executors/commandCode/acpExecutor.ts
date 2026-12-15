/**
 * Executor adapter that bridges `CommandCodeExecutor.execute()` onto `cmdc acp`
 * and formats the reply into the exact upstream wire protocol OmniRoute's
 * response translator expects (`openai`, `claude`, or `openai-responses`),
 * both streaming (SSE) and non-streaming (JSON).
 */
import { randomUUID } from "node:crypto";

import { buildErrorBody } from "../../utils/error.ts";
import {
  classifyCommandCodeAcpError,
  runCommandCodeAcpTurn,
  type CommandCodeAcpTurnResult,
  type CommandCodeAcpUsage,
} from "../../services/commandCodeAcpClient.ts";
import type { CapturedCommandCodeToolCall } from "../../services/commandCodeAcpMcpBridge.ts";
import { parseCommandCodeAcpRequest, type CommandCodeAcpWireFormat } from "./acpPrompt.ts";
export { resolveCommandCodeTransport } from "../../services/commandCodeTransport.ts";

const encoder = new TextEncoder();
const DEFAULT_SSE_KEEPALIVE_MS = 10_000;
const SSE_COMMENT_KEEPALIVE = encoder.encode(": keepalive\n\n");
const CLAUDE_PING_KEEPALIVE = encoder.encode('event: ping\ndata: {"type":"ping"}\n\n');

let sseKeepaliveMsOverrideForTesting: number | null = null;

export function __setCommandCodeAcpSseKeepaliveMsForTesting(ms: number | null): void {
  sseKeepaliveMsOverrideForTesting = ms;
}

interface MidStreamKeepalive {
  touch: () => void;
  stop: () => void;
}

/**
 * Emit periodic SSE keepalive frames during silent mid-stream gaps (e.g. while
 * `cmdc acp` buffers a large tool-call JSON payload before emitting `tool_call`).
 * Resets on every real chunk so active streaming sends zero extra frames.
 */
function createMidStreamKeepalive(
  frame: Uint8Array,
  emit: (bytes: Uint8Array) => void,
  signal: AbortSignal
): MidStreamKeepalive {
  const intervalMs = sseKeepaliveMsOverrideForTesting ?? DEFAULT_SSE_KEEPALIVE_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = signal.aborted;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", stop);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  if (!stopped) {
    signal.addEventListener("abort", stop, { once: true });
  }

  const schedule = () => {
    if (stopped || intervalMs <= 0) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      emit(frame);
      schedule();
    }, intervalMs);
    timer.unref?.();
  };

  return {
    touch: () => {
      if (!stopped) schedule();
    },
    stop,
  };
}

export interface CommandCodeAcpExecuteInput {
  model: string;
  body: unknown;
  stream: boolean;
  apiKey?: string;
  signal?: AbortSignal | null;
}

export interface CommandCodeAcpExecuteResult {
  response: Response;
  url: string;
  headers: Record<string, string>;
  transformedBody: unknown;
}

function acpErrorResponse(error: unknown): Response {
  const classified = classifyCommandCodeAcpError(error);
  const body = buildErrorBody(classified.status, classified.message, undefined, {
    code: classified.code,
  });
  return new Response(JSON.stringify(body), {
    status: classified.status,
    headers: { "Content-Type": "application/json" },
  });
}

function sseData(payload: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

function sseNamedEvent(event: string, payload: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function mapOpenAiUsage(usage?: CommandCodeAcpUsage): Record<string, unknown> | undefined {
  if (!usage) return undefined;
  const promptTokens = usage.inputTokens ?? 0;
  const completionTokens = usage.outputTokens ?? 0;
  const totalTokens = usage.totalTokens ?? promptTokens + completionTokens;
  const details: Record<string, number> = {};
  if (typeof usage.cachedReadTokens === "number") details.cached_tokens = usage.cachedReadTokens;
  if (typeof usage.cachedWriteTokens === "number" && usage.cachedWriteTokens > 0) {
    details.cache_creation_tokens = usage.cachedWriteTokens;
  }
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    ...(Object.keys(details).length > 0 ? { prompt_tokens_details: details } : {}),
    ...(typeof usage.cachedReadTokens === "number"
      ? { cache_read_input_tokens: usage.cachedReadTokens }
      : {}),
    ...(typeof usage.cachedWriteTokens === "number" && usage.cachedWriteTokens > 0
      ? { cache_creation_input_tokens: usage.cachedWriteTokens }
      : {}),
  };
}

function mapClaudeUsage(usage?: CommandCodeAcpUsage): Record<string, number> {
  const input = usage?.inputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  const result: Record<string, number> = {
    input_tokens: input,
    output_tokens: output,
  };
  if (typeof usage?.cachedReadTokens === "number" && usage.cachedReadTokens > 0) {
    result.cache_read_input_tokens = usage.cachedReadTokens;
  }
  if (typeof usage?.cachedWriteTokens === "number" && usage.cachedWriteTokens > 0) {
    result.cache_creation_input_tokens = usage.cachedWriteTokens;
  }
  return result;
}

function mapResponsesUsage(usage?: CommandCodeAcpUsage): Record<string, unknown> | undefined {
  if (!usage) return undefined;
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  const totalTokens = usage.totalTokens ?? inputTokens + outputTokens;
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    ...(typeof usage.cachedReadTokens === "number"
      ? { input_tokens_details: { cached_tokens: usage.cachedReadTokens } }
      : {}),
  };
}

function formatOpenAiToolCalls(toolCalls: CapturedCommandCodeToolCall[]) {
  return toolCalls.map((call) => ({
    id: call.id,
    type: "function",
    function: {
      name: call.name,
      arguments: JSON.stringify(call.arguments ?? {}),
    },
  }));
}

function buildOpenAiJson(model: string, result: CommandCodeAcpTurnResult): Record<string, unknown> {
  const hasTools = result.toolCalls.length > 0;
  const content = !result.text && result.reasoning && !hasTools ? result.reasoning : result.text;
  const message: Record<string, unknown> = {
    role: "assistant",
    content: hasTools && !content ? null : content,
  };
  if (result.reasoning) message.reasoning_content = result.reasoning;
  if (hasTools) message.tool_calls = formatOpenAiToolCalls(result.toolCalls);

  const usage = mapOpenAiUsage(result.usage);
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: hasTools ? "tool_calls" : "stop",
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

function buildClaudeJson(model: string, result: CommandCodeAcpTurnResult): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [];
  if (result.reasoning) {
    content.push({ type: "thinking", thinking: result.reasoning });
  }
  if (result.text) {
    content.push({ type: "text", text: result.text });
  }
  for (const call of result.toolCalls) {
    content.push({
      type: "tool_use",
      id: call.id,
      name: call.name,
      input: call.arguments ?? {},
    });
  }
  if (content.length === 0) {
    content.push({ type: "text", text: "" });
  }
  return {
    id: `msg_${randomUUID().replace(/-/g, "")}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: result.toolCalls.length > 0 ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: mapClaudeUsage(result.usage),
  };
}

function buildResponsesJson(
  model: string,
  result: CommandCodeAcpTurnResult
): Record<string, unknown> {
  const output: Array<Record<string, unknown>> = [];
  if (result.reasoning) {
    output.push({
      id: `rs_${randomUUID().replace(/-/g, "")}`,
      type: "reasoning",
      summary: [{ type: "summary_text", text: result.reasoning }],
    });
  }
  if (result.text || result.toolCalls.length === 0) {
    output.push({
      id: `msg_${randomUUID().replace(/-/g, "")}`,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: result.text, annotations: [] }],
    });
  }
  for (const call of result.toolCalls) {
    output.push({
      id: `fc_${randomUUID().replace(/-/g, "")}`,
      type: "function_call",
      status: "completed",
      call_id: call.id,
      name: call.name,
      arguments: JSON.stringify(call.arguments ?? {}),
    });
  }
  const usage = mapResponsesUsage(result.usage);
  return {
    id: `resp_${randomUUID().replace(/-/g, "")}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model,
    output,
    ...(usage ? { usage } : {}),
  };
}

function buildJsonResponse(
  wireFormat: CommandCodeAcpWireFormat,
  model: string,
  result: CommandCodeAcpTurnResult
): Response {
  const payload =
    wireFormat === "claude"
      ? buildClaudeJson(model, result)
      : wireFormat === "openai-responses"
        ? buildResponsesJson(model, result)
        : buildOpenAiJson(model, result);

  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function createOpenAiSseResponse(
  model: string,
  run: (callbacks: {
    onThought: (text: string) => void;
    onText: (text: string) => void;
    signal: AbortSignal;
  }) => Promise<CommandCodeAcpTurnResult>,
  parentSignal?: AbortSignal | null
): Promise<Response> {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const streamAbort = new AbortController();
  const onParentAbort = () => streamAbort.abort();
  if (parentSignal?.aborted) streamAbort.abort();
  else parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
    sseData({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });

  let resolveReady!: () => void;
  let rejectReady!: (err: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  let started = false;
  let sentRole = false;
  let sentText = false;
  let closed = false;
  let keepalive: MidStreamKeepalive | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (bytes: Uint8Array) => {
        if (closed || streamAbort.signal.aborted) return;
        controller.enqueue(bytes);
      };
      keepalive = createMidStreamKeepalive(SSE_COMMENT_KEEPALIVE, enqueue, streamAbort.signal);
      const ensureRole = () => {
        if (closed || streamAbort.signal.aborted) return;
        if (!sentRole) {
          sentRole = true;
          enqueue(chunk({ role: "assistant" }));
        }
        if (!started) {
          started = true;
          resolveReady();
        }
        keepalive?.touch();
      };

      run({
        signal: streamAbort.signal,
        onThought: (text) => {
          if (!text || closed || streamAbort.signal.aborted) return;
          ensureRole();
          enqueue(chunk({ reasoning_content: text }));
        },
        onText: (text) => {
          if (!text || closed || streamAbort.signal.aborted) return;
          ensureRole();
          sentText = true;
          enqueue(chunk({ content: text }));
        },
      })
        .then((result) => {
          keepalive?.stop();
          if (closed || streamAbort.signal.aborted) return;
          ensureRole();
          keepalive?.stop();
          const hasTools = result.toolCalls.length > 0;
          if (!sentText && result.reasoning && !hasTools) {
            enqueue(chunk({ content: result.reasoning }));
          }
          if (hasTools) {
            formatOpenAiToolCalls(result.toolCalls).forEach((toolCall, index) => {
              enqueue(chunk({ tool_calls: [{ index, ...toolCall }] }));
            });
          }
          enqueue(chunk({}, hasTools ? "tool_calls" : "stop"));
          const usage = mapOpenAiUsage(result.usage);
          if (usage) {
            enqueue(
              sseData({
                id,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [],
                usage,
              })
            );
          }
          enqueue(encoder.encode("data: [DONE]\n\n"));
          closed = true;
          controller.close();
        })
        .catch((error) => {
          keepalive?.stop();
          if (closed) return;
          closed = true;
          if (!started) {
            rejectReady(error);
            try {
              controller.close();
            } catch {
              /* ignore */
            }
            return;
          }
          controller.error(classifyCommandCodeAcpError(error));
        })
        .finally(() => {
          keepalive?.stop();
          parentSignal?.removeEventListener("abort", onParentAbort);
        });
    },
    cancel() {
      closed = true;
      keepalive?.stop();
      streamAbort.abort();
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  });

  await ready;
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
}

async function createClaudeSseResponse(
  model: string,
  run: (callbacks: {
    onThought: (text: string) => void;
    onText: (text: string) => void;
    signal: AbortSignal;
  }) => Promise<CommandCodeAcpTurnResult>,
  parentSignal?: AbortSignal | null
): Promise<Response> {
  const messageId = `msg_${randomUUID().replace(/-/g, "")}`;
  const streamAbort = new AbortController();
  const onParentAbort = () => streamAbort.abort();
  if (parentSignal?.aborted) streamAbort.abort();
  else parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  let resolveReady!: () => void;
  let rejectReady!: (err: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  let started = false;
  let closed = false;
  let blockIndex = -1;
  let activeBlock: "thinking" | "text" | null = null;
  let keepalive: MidStreamKeepalive | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (bytes: Uint8Array) => {
        if (closed || streamAbort.signal.aborted) return;
        controller.enqueue(bytes);
      };
      keepalive = createMidStreamKeepalive(CLAUDE_PING_KEEPALIVE, enqueue, streamAbort.signal);
      const ensureStart = () => {
        if (started || closed || streamAbort.signal.aborted) return;
        started = true;
        enqueue(
          sseNamedEvent("message_start", {
            type: "message_start",
            message: {
              id: messageId,
              type: "message",
              role: "assistant",
              model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          })
        );
        resolveReady();
        keepalive?.touch();
      };

      const closeActiveBlock = () => {
        if (!activeBlock) return;
        enqueue(
          sseNamedEvent("content_block_stop", {
            type: "content_block_stop",
            index: blockIndex,
          })
        );
        activeBlock = null;
      };

      const openBlock = (kind: "thinking" | "text") => {
        if (activeBlock === kind) return;
        closeActiveBlock();
        blockIndex += 1;
        activeBlock = kind;
        enqueue(
          sseNamedEvent("content_block_start", {
            type: "content_block_start",
            index: blockIndex,
            content_block:
              kind === "thinking" ? { type: "thinking", thinking: "" } : { type: "text", text: "" },
          })
        );
      };

      run({
        signal: streamAbort.signal,
        onThought: (text) => {
          if (!text || closed || streamAbort.signal.aborted) return;
          ensureStart();
          keepalive?.touch();
          openBlock("thinking");
          enqueue(
            sseNamedEvent("content_block_delta", {
              type: "content_block_delta",
              index: blockIndex,
              delta: { type: "thinking_delta", thinking: text },
            })
          );
        },
        onText: (text) => {
          if (!text || closed || streamAbort.signal.aborted) return;
          ensureStart();
          keepalive?.touch();
          openBlock("text");
          enqueue(
            sseNamedEvent("content_block_delta", {
              type: "content_block_delta",
              index: blockIndex,
              delta: { type: "text_delta", text },
            })
          );
        },
      })
        .then((result) => {
          keepalive?.stop();
          if (closed || streamAbort.signal.aborted) return;
          ensureStart();
          keepalive?.stop();
          closeActiveBlock();
          for (const call of result.toolCalls) {
            blockIndex += 1;
            enqueue(
              sseNamedEvent("content_block_start", {
                type: "content_block_start",
                index: blockIndex,
                content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
              })
            );
            enqueue(
              sseNamedEvent("content_block_delta", {
                type: "content_block_delta",
                index: blockIndex,
                delta: {
                  type: "input_json_delta",
                  partial_json: JSON.stringify(call.arguments ?? {}),
                },
              })
            );
            enqueue(
              sseNamedEvent("content_block_stop", {
                type: "content_block_stop",
                index: blockIndex,
              })
            );
          }
          enqueue(
            sseNamedEvent("message_delta", {
              type: "message_delta",
              delta: {
                stop_reason: result.toolCalls.length > 0 ? "tool_use" : "end_turn",
                stop_sequence: null,
              },
              usage: mapClaudeUsage(result.usage),
            })
          );
          enqueue(sseNamedEvent("message_stop", { type: "message_stop" }));
          closed = true;
          controller.close();
        })
        .catch((error) => {
          keepalive?.stop();
          if (closed) return;
          closed = true;
          if (!started) {
            rejectReady(error);
            try {
              controller.close();
            } catch {
              /* ignore */
            }
            return;
          }
          controller.error(classifyCommandCodeAcpError(error));
        })
        .finally(() => {
          keepalive?.stop();
          parentSignal?.removeEventListener("abort", onParentAbort);
        });
    },
    cancel() {
      closed = true;
      keepalive?.stop();
      streamAbort.abort();
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  });

  await ready;
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
}

async function createResponsesSseResponse(
  model: string,
  run: (callbacks: {
    onThought: (text: string) => void;
    onText: (text: string) => void;
    signal: AbortSignal;
  }) => Promise<CommandCodeAcpTurnResult>,
  parentSignal?: AbortSignal | null
): Promise<Response> {
  const responseId = `resp_${randomUUID().replace(/-/g, "")}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const messageItemId = `msg_${randomUUID().replace(/-/g, "")}`;
  const streamAbort = new AbortController();
  const onParentAbort = () => streamAbort.abort();
  if (parentSignal?.aborted) streamAbort.abort();
  else parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  let resolveReady!: () => void;
  let rejectReady!: (err: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  let started = false;
  let closed = false;
  let openedMessage = false;
  let keepalive: MidStreamKeepalive | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (bytes: Uint8Array) => {
        if (closed || streamAbort.signal.aborted) return;
        controller.enqueue(bytes);
      };
      keepalive = createMidStreamKeepalive(SSE_COMMENT_KEEPALIVE, enqueue, streamAbort.signal);
      const ensureStart = () => {
        if (started || closed || streamAbort.signal.aborted) return;
        started = true;
        enqueue(
          sseNamedEvent("response.created", {
            type: "response.created",
            response: {
              id: responseId,
              object: "response",
              created_at: createdAt,
              status: "in_progress",
              model,
              output: [],
            },
          })
        );
        resolveReady();
        keepalive?.touch();
      };

      const ensureMessage = () => {
        if (openedMessage) return;
        openedMessage = true;
        enqueue(
          sseNamedEvent("response.output_item.added", {
            type: "response.output_item.added",
            output_index: 0,
            item: {
              id: messageItemId,
              type: "message",
              status: "in_progress",
              role: "assistant",
              content: [],
            },
          })
        );
      };

      run({
        signal: streamAbort.signal,
        onThought: (text) => {
          if (!text || closed || streamAbort.signal.aborted) return;
          ensureStart();
          keepalive?.touch();
          enqueue(
            sseNamedEvent("response.reasoning_summary_text.delta", {
              type: "response.reasoning_summary_text.delta",
              delta: text,
            })
          );
        },
        onText: (text) => {
          if (!text || closed || streamAbort.signal.aborted) return;
          ensureStart();
          keepalive?.touch();
          ensureMessage();
          enqueue(
            sseNamedEvent("response.output_text.delta", {
              type: "response.output_text.delta",
              item_id: messageItemId,
              output_index: 0,
              content_index: 0,
              delta: text,
            })
          );
        },
      })
        .then((result) => {
          keepalive?.stop();
          if (closed || streamAbort.signal.aborted) return;
          ensureStart();
          keepalive?.stop();
          const finalPayload = buildResponsesJson(model, result);
          finalPayload.id = responseId;
          finalPayload.created_at = createdAt;
          enqueue(
            sseNamedEvent("response.completed", {
              type: "response.completed",
              response: finalPayload,
            })
          );
          closed = true;
          controller.close();
        })
        .catch((error) => {
          keepalive?.stop();
          if (closed) return;
          closed = true;
          if (!started) {
            rejectReady(error);
            try {
              controller.close();
            } catch {
              /* ignore */
            }
            return;
          }
          controller.error(classifyCommandCodeAcpError(error));
        })
        .finally(() => {
          keepalive?.stop();
          parentSignal?.removeEventListener("abort", onParentAbort);
        });
    },
    cancel() {
      closed = true;
      keepalive?.stop();
      streamAbort.abort();
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  });

  await ready;
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
}

/**
 * Drive one Command Code completion over local `cmdc acp` and return a standard
 * executor `{ response, url, headers, transformedBody }` result.
 */
export async function executeCommandCodeViaAcp(
  input: CommandCodeAcpExecuteInput
): Promise<CommandCodeAcpExecuteResult> {
  const parsed = parseCommandCodeAcpRequest(input.model, input.body);
  const url = `cmdc-acp://${parsed.wireModel}`;
  const headers: Record<string, string> = {};
  const baseBody =
    input.body && typeof input.body === "object" && !Array.isArray(input.body)
      ? (input.body as Record<string, unknown>)
      : {};
  const transformedBody = {
    ...baseBody,
    transport: "acp",
    model: parsed.wireModel,
    wireFormat: parsed.wireFormat,
    effort: parsed.effort,
    toolCount: parsed.tools.length,
  };

  const runTurn = (callbacks?: {
    onThought?: (text: string) => void;
    onText?: (text: string) => void;
    signal?: AbortSignal;
  }) =>
    runCommandCodeAcpTurn({
      model: parsed.wireModel,
      prompt: parsed.prompt,
      tools: parsed.tools,
      apiKey: input.apiKey,
      effort: parsed.effort,
      continuation: parsed.continuation,
      signal: callbacks?.signal ?? input.signal ?? undefined,
      onThought: callbacks?.onThought,
      onText: callbacks?.onText,
    });

  try {
    if (input.stream) {
      const response =
        parsed.wireFormat === "claude"
          ? await createClaudeSseResponse(parsed.wireModel, (cb) => runTurn(cb), input.signal)
          : parsed.wireFormat === "openai-responses"
            ? await createResponsesSseResponse(parsed.wireModel, (cb) => runTurn(cb), input.signal)
            : await createOpenAiSseResponse(parsed.wireModel, (cb) => runTurn(cb), input.signal);
      return { response, url, headers, transformedBody };
    }

    const result = await runTurn();
    return {
      response: buildJsonResponse(parsed.wireFormat, parsed.wireModel, result),
      url,
      headers,
      transformedBody,
    };
  } catch (error) {
    return {
      response: acpErrorResponse(error),
      url,
      headers,
      transformedBody,
    };
  }
}
