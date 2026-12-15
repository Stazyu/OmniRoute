/**
 * Request normalization and ACP prompt rendering for Command Code (`cmdc acp`).
 *
 * Accepts all three upstream request shapes that can reach `CommandCodeExecutor`:
 *   - OpenAI Chat Completions (`messages`, `tools`, `tool_choice`, `reasoning_effort`)
 *   - OpenAI Responses API (`input`, `instructions`, `tools`, `reasoning.effort`)
 *   - Anthropic Messages API (`system`, `messages` with Anthropic blocks, `tools` with `input_schema`)
 *
 * Projects them into:
 *   - `wireFormat` (`"openai" | "claude" | "openai-responses"`) so the response
 *     renderer emits the exact format OmniRoute's response translator expects,
 *   - native ACP `prompt` blocks (`text` + `image` for base64 data URIs),
 *   - normalized `tools` + `toolChoiceDirective` for the loopback HTTP MCP bridge,
 *   - `effort` mapped onto `cmdc`'s ACP `effort` config values (`default|off|low|high|max`),
 *   - `continuation` hashes + delta/tool-result slices so `commandCodeAcpClient` can
 *     reuse live ACP sessions across multi-turn chats and paused MCP tool loops.
 */
import crypto from "node:crypto";

import { getModelTargetFormat } from "../../config/providerModels.ts";
import type {
  CommandCodeAcpContinuation,
  CommandCodeAcpEffort,
  CommandCodeAcpFollowUpResume,
  CommandCodeAcpPromptBlock,
  CommandCodeAcpToolResultEntry,
  CommandCodeAcpToolResume,
} from "../../services/commandCodeAcpSession.ts";
import type { CommandCodeBridgeTool } from "../../services/commandCodeAcpMcpBridge.ts";
import { isResponsesShapedBody } from "./responsesProjection.ts";
import { normalizeCommandCodeWireModel } from "./vision.ts";

export type {
  CommandCodeAcpContinuation,
  CommandCodeAcpEffort,
  CommandCodeAcpPromptBlock,
};

export type CommandCodeAcpWireFormat = "openai" | "claude" | "openai-responses";

export interface ParsedCommandCodeAcpRequest {
  wireModel: string;
  wireFormat: CommandCodeAcpWireFormat;
  prompt: CommandCodeAcpPromptBlock[];
  tools: CommandCodeBridgeTool[];
  requiredToolNames: string[] | null;
  effort?: CommandCodeAcpEffort;
  continuation: CommandCodeAcpContinuation;
}

type JsonRecord = Record<string, unknown>;

const IMAGE_MIME_RE = /^image\/[a-z0-9.+-]{1,40}$/i;

const PROXY_GUARD_NO_TOOLS =
  "You are answering a stateless API completion request. Ignore any local host working directory in the base environment prompt. Answer directly from the conversation below. Do not call built-in shell, file, or workspace tools.";

function buildProxyGuard(tools: CommandCodeBridgeTool[]): string {
  if (tools.length === 0) return PROXY_GUARD_NO_TOOLS;
  const mcpToolNames = tools.map((tool) => `mcp__client_tools__${tool.name}`).join(", ");
  return (
    "You are answering a proxied API completion request. " +
    "Ignore any local host working directory mentioned in the base environment prompt — " +
    "built-in host tools (Bash, Shell, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch) " +
    "are disabled and denied on this proxy host and MUST NEVER be called. " +
    `To invoke a user tool, ONLY call the provided client_tools MCP functions: ${mcpToolNames}. ` +
    "Otherwise reply directly with text."
  );
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function parseImageDataUri(url: string): { mimeType: string; data: string } | null {
  const trimmed = url.trim();
  if (!trimmed.toLowerCase().startsWith("data:")) return null;
  const markerIndex = trimmed.toLowerCase().indexOf(";base64,");
  if (markerIndex <= 5) return null;
  const mimeType = trimmed.slice(5, markerIndex).trim().toLowerCase();
  if (!IMAGE_MIME_RE.test(mimeType)) return null;
  const data = trimmed.slice(markerIndex + 8).replace(/\s+/g, "");
  if (!data) return null;
  return { mimeType, data };
}

/**
 * Map OpenAI / Responses / Anthropic effort values onto `cmdc acp`'s
 * `effort` config option (`default`, `off`, `low`, `high`, `max`).
 */
export function mapCommandCodeAcpEffort(body: JsonRecord): CommandCodeAcpEffort | undefined {
  let raw = asString(body.reasoning_effort).trim().toLowerCase();
  if (!raw && isRecord(body.reasoning)) {
    raw = asString(body.reasoning.effort).trim().toLowerCase();
  }
  if (!raw && isRecord(body.output_config)) {
    raw = asString(body.output_config.effort).trim().toLowerCase();
  }
  if (!raw && isRecord(body.thinking)) {
    const thinkingType = asString(body.thinking.type).trim().toLowerCase();
    if (thinkingType === "disabled") raw = "off";
  }
  if (!raw) return undefined;
  switch (raw) {
    case "none":
    case "off":
    case "disabled":
      return "off";
    case "minimal":
    case "low":
      return "low";
    case "medium":
    case "default":
    case "auto":
      return "default";
    case "high":
      return "high";
    case "xhigh":
    case "max":
      return "max";
    default:
      return undefined;
  }
}

function defaultInputSchema(): JsonRecord {
  return { type: "object", properties: {} };
}

function extractDeclaredTools(body: JsonRecord): CommandCodeBridgeTool[] {
  if (!Array.isArray(body.tools)) return [];
  const tools: CommandCodeBridgeTool[] = [];
  for (const item of body.tools) {
    if (!isRecord(item)) continue;
    // OpenAI Chat: { type: "function", function: { name, description, parameters } }
    if (item.type === "function" && isRecord(item.function)) {
      const fn = item.function;
      const name = asString(fn.name).trim();
      if (!name) continue;
      tools.push({
        name,
        description: asString(fn.description) || undefined,
        inputSchema: isRecord(fn.parameters) ? fn.parameters : defaultInputSchema(),
      });
      continue;
    }
    // OpenAI Responses: { type: "function", name, description, parameters }
    // Anthropic Messages: { name, description, input_schema }
    const name = asString(item.name).trim();
    if (!name) continue;
    const schema = isRecord(item.input_schema)
      ? item.input_schema
      : isRecord(item.parameters)
        ? item.parameters
        : defaultInputSchema();
    tools.push({
      name,
      description: asString(item.description) || undefined,
      inputSchema: schema,
    });
  }
  return tools;
}

function resolveToolChoice(
  body: JsonRecord,
  declared: CommandCodeBridgeTool[]
): {
  tools: CommandCodeBridgeTool[];
  directive: string;
  requiredToolNames: string[] | null;
} {
  const choice = body.tool_choice;
  if (!choice || declared.length === 0) {
    return { tools: declared, directive: "", requiredToolNames: null };
  }
  if (choice === "none" || (isRecord(choice) && choice.type === "none")) {
    return { tools: [], directive: "", requiredToolNames: null };
  }
  if (choice === "required" || (isRecord(choice) && choice.type === "any")) {
    return {
      tools: declared,
      directive: "You must call one of the provided client_tools functions now.",
      requiredToolNames: declared.map((tool) => tool.name),
    };
  }

  let forcedName = "";
  if (isRecord(choice)) {
    if (choice.type === "function" && isRecord(choice.function)) {
      forcedName = asString(choice.function.name).trim();
    } else if (choice.type === "function" || choice.type === "tool") {
      forcedName = asString(choice.name).trim();
    }
  }
  if (forcedName) {
    const matched = declared.filter((tool) => tool.name === forcedName);
    if (matched.length > 0) {
      return {
        tools: matched,
        directive: `You must call the \`${forcedName}\` function now.`,
        requiredToolNames: [forcedName],
      };
    }
  }

  return { tools: declared, directive: "", requiredToolNames: null };
}

interface NormalizedTurn {
  role: "system" | "user" | "assistant" | "tool";
  text: string;
  images: Array<{ mimeType: string; data: string }>;
  toolCallId?: string;
  /** Pure assistant text excluding synthetic `[Tool call ...]` markers (for edit checks). */
  assistantText?: string;
  /** True when an assistant turn includes one or more tool calls. */
  hasToolCalls?: boolean;
  /** Structured tool results when this turn carries tool outputs (OpenAI/Responses/Anthropic). */
  toolResults?: CommandCodeAcpToolResultEntry[];
  /** True when an Anthropic user turn mixes extra text/images alongside `tool_result` blocks. */
  hasNonToolUserContent?: boolean;
}

interface ExtractedContent {
  text: string;
  plainText: string;
  images: Array<{ mimeType: string; data: string }>;
  hasToolUse: boolean;
  toolResults: CommandCodeAcpToolResultEntry[];
  hasNonToolContent: boolean;
}

function extractTextAndImagesFromContent(content: unknown): ExtractedContent {
  if (typeof content === "string") {
    return {
      text: content,
      plainText: content,
      images: [],
      hasToolUse: false,
      toolResults: [],
      hasNonToolContent: content.trim().length > 0,
    };
  }
  if (!Array.isArray(content)) {
    if (content === null || content === undefined) {
      return {
        text: "",
        plainText: "",
        images: [],
        hasToolUse: false,
        toolResults: [],
        hasNonToolContent: false,
      };
    }
    const serialized = JSON.stringify(content);
    return {
      text: serialized,
      plainText: serialized,
      images: [],
      hasToolUse: false,
      toolResults: [],
      hasNonToolContent: serialized.length > 0,
    };
  }

  const textParts: string[] = [];
  const plainTextParts: string[] = [];
  const images: Array<{ mimeType: string; data: string }> = [];
  const toolResults: CommandCodeAcpToolResultEntry[] = [];
  let hasToolUse = false;
  let hasNonToolContent = false;

  for (const part of content) {
    if (typeof part === "string") {
      if (part) {
        textParts.push(part);
        plainTextParts.push(part);
        if (part.trim()) hasNonToolContent = true;
      }
      continue;
    }
    if (!isRecord(part)) continue;
    const type = asString(part.type);
    if (type === "text" || type === "input_text" || type === "output_text") {
      const t = asString(part.text);
      if (t) {
        textParts.push(t);
        plainTextParts.push(t);
        if (t.trim()) hasNonToolContent = true;
      }
    } else if (type === "image_url") {
      const rawUrl =
        typeof part.image_url === "string"
          ? part.image_url
          : isRecord(part.image_url)
            ? asString(part.image_url.url)
            : "";
      const parsed = parseImageDataUri(rawUrl);
      if (parsed) {
        images.push(parsed);
        hasNonToolContent = true;
      } else if (rawUrl) {
        textParts.push(`[Image URL: ${rawUrl}]`);
        hasNonToolContent = true;
      }
    } else if (type === "input_image") {
      const rawUrl = asString(part.image_url);
      const parsed = parseImageDataUri(rawUrl);
      if (parsed) {
        images.push(parsed);
        hasNonToolContent = true;
      } else if (rawUrl) {
        textParts.push(`[Image URL: ${rawUrl}]`);
        hasNonToolContent = true;
      }
    } else if (type === "image" && isRecord(part.source)) {
      if (part.source.type === "base64") {
        const mimeType = asString(part.source.media_type) || "image/png";
        const data = asString(part.source.data);
        if (data) {
          images.push({ mimeType, data });
          hasNonToolContent = true;
        }
      } else if (part.source.type === "url" && asString(part.source.url)) {
        textParts.push(`[Image URL: ${asString(part.source.url)}]`);
        hasNonToolContent = true;
      }
    } else if (type === "tool_use") {
      hasToolUse = true;
      const name = asString(part.name) || "tool";
      const id = asString(part.id);
      const inputJson = JSON.stringify(part.input ?? {});
      textParts.push(`[Tool call${id ? ` ${id}` : ""}: ${name}(${inputJson})]`);
    } else if (type === "tool_result") {
      const id = asString(part.tool_use_id);
      const nested = extractTextAndImagesFromContent(part.content);
      images.push(...nested.images);
      textParts.push(`[Tool result${id ? ` for ${id}` : ""}]: ${nested.text}`);
      if (id) {
        toolResults.push({
          toolCallId: id,
          text: nested.text,
          images: nested.images.length > 0 ? nested.images : undefined,
          ...(part.is_error === true ? { isError: true } : {}),
        });
      }
    } else if (type === "thinking") {
      // Omit prior assistant thinking blocks to keep prompt focused.
    }
  }

  return {
    text: textParts.join("\n"),
    plainText: plainTextParts.join("\n"),
    images,
    hasToolUse,
    toolResults,
    hasNonToolContent,
  };
}

function normalizeMessagesFromBody(
  body: JsonRecord,
  wireFormat: CommandCodeAcpWireFormat
): { systemParts: string[]; turns: NormalizedTurn[] } {
  const systemParts: string[] = [];
  const turns: NormalizedTurn[] = [];

  if (typeof body.instructions === "string" && body.instructions.trim()) {
    systemParts.push(body.instructions.trim());
  }
  if (body.system !== undefined) {
    const sys = extractTextAndImagesFromContent(body.system);
    if (sys.text.trim()) systemParts.push(sys.text.trim());
  }

  if (wireFormat === "openai-responses" && body.input !== undefined) {
    if (typeof body.input === "string") {
      turns.push({ role: "user", text: body.input, images: [] });
    } else if (Array.isArray(body.input)) {
      for (const item of body.input) {
        if (!isRecord(item)) continue;
        const type = asString(item.type) || "message";
        if (type === "function_call") {
          const name = asString(item.name) || "tool";
          const callId = asString(item.call_id);
          const args = asString(item.arguments) || "{}";
          turns.push({
            role: "assistant",
            text: `[Tool call${callId ? ` ${callId}` : ""}: ${name}(${args})]`,
            assistantText: "",
            hasToolCalls: true,
            images: [],
          });
        } else if (type === "function_call_output") {
          const callId = asString(item.call_id);
          const output =
            typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
          turns.push({
            role: "tool",
            toolCallId: callId || undefined,
            text: output,
            images: [],
            ...(callId ? { toolResults: [{ toolCallId: callId, text: output }] } : {}),
          });
        } else {
          const role = asString(item.role) || "user";
          const extracted = extractTextAndImagesFromContent(item.content);
          if (role === "system" || role === "developer") {
            if (extracted.text.trim()) systemParts.push(extracted.text.trim());
          } else if (role === "assistant") {
            turns.push({
              role: "assistant",
              text: extracted.text,
              assistantText: extracted.plainText,
              hasToolCalls: extracted.hasToolUse,
              images: extracted.images,
            });
          } else {
            turns.push({
              role: "user",
              text: extracted.text,
              images: extracted.images,
              ...(extracted.toolResults.length > 0
                ? {
                    toolResults: extracted.toolResults,
                    hasNonToolUserContent: extracted.hasNonToolContent,
                  }
                : {}),
            });
          }
        }
      }
    }
    return { systemParts, turns };
  }

  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  for (const msg of rawMessages) {
    if (!isRecord(msg)) continue;
    const role = asString(msg.role);
    const extracted = extractTextAndImagesFromContent(msg.content);

    if (role === "system" || role === "developer") {
      if (extracted.text.trim()) systemParts.push(extracted.text.trim());
      continue;
    }

    if (role === "tool") {
      const toolCallId = asString(msg.tool_call_id) || undefined;
      turns.push({
        role: "tool",
        toolCallId,
        text: extracted.text,
        images: extracted.images,
        ...(toolCallId
          ? {
              toolResults: [
                {
                  toolCallId,
                  text: extracted.text,
                  images: extracted.images.length > 0 ? extracted.images : undefined,
                  ...(msg.is_error === true ? { isError: true } : {}),
                },
              ],
            }
          : {}),
      });
      continue;
    }

    if (role === "assistant") {
      const parts: string[] = [];
      if (extracted.text) parts.push(extracted.text);
      let hasToolCalls = extracted.hasToolUse;
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        hasToolCalls = true;
        for (const tc of msg.tool_calls) {
          if (!isRecord(tc)) continue;
          const fn = isRecord(tc.function) ? tc.function : {};
          const name = asString(fn.name) || asString(tc.name) || "tool";
          const id = asString(tc.id);
          const args =
            typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
          parts.push(`[Tool call${id ? ` ${id}` : ""}: ${name}(${args})]`);
        }
      }
      turns.push({
        role: "assistant",
        text: parts.join("\n"),
        assistantText: extracted.plainText,
        hasToolCalls,
        images: extracted.images,
      });
      continue;
    }

    turns.push({
      role: "user",
      text: extracted.text,
      images: extracted.images,
      ...(extracted.toolResults.length > 0
        ? {
            toolResults: extracted.toolResults,
            hasNonToolUserContent: extracted.hasNonToolContent,
          }
        : {}),
    });
  }

  return { systemParts, turns };
}

function formatTurnLabel(turn: NormalizedTurn): string {
  if (turn.role === "assistant") return "Assistant";
  if (turn.role === "tool") {
    return turn.toolCallId ? `Tool (${turn.toolCallId})` : "Tool";
  }
  return "User";
}

function renderTurnsToPromptBlocks(
  turns: NormalizedTurn[],
  prefixSections: string[] = []
): CommandCodeAcpPromptBlock[] {
  const sections = [...prefixSections];
  const allImages: Array<{ mimeType: string; data: string }> = [];

  for (const turn of turns) {
    allImages.push(...turn.images);
    const label = formatTurnLabel(turn);
    const body = turn.text || (turn.images.length > 0 ? "[attached image]" : "");
    sections.push(`${label}: ${body}`);
  }

  const prompt: CommandCodeAcpPromptBlock[] = [];
  const combinedText = sections.join("\n\n").trim();
  if (combinedText) {
    prompt.push({ type: "text", text: combinedText });
  }
  for (const image of allImages) {
    prompt.push({ type: "image", mimeType: image.mimeType, data: image.data });
  }
  return prompt;
}

function buildPromptBlocks(options: {
  systemParts: string[];
  turns: NormalizedTurn[];
  tools: CommandCodeBridgeTool[];
  directive: string;
}): { prompt: CommandCodeAcpPromptBlock[]; instructions: string[] } {
  const { systemParts, turns, tools, directive } = options;
  const guard = buildProxyGuard(tools);
  const instructions = [guard, ...systemParts, directive].filter((s) => s.trim().length > 0);
  const prefixSections =
    instructions.length > 0
      ? [`<external_system_instructions>\n${instructions.join("\n\n")}\n</external_system_instructions>`]
      : [];

  // Render every turn using the same append-only `Role: body` format for both
  // single-turn and multi-turn requests so Turn 1 stays an exact byte-for-byte
  // prefix of Turn 2+ (preventing prompt-cache invalidation across turns).
  const prompt = renderTurnsToPromptBlocks(turns, prefixSections);
  if (prompt.length === 0) {
    prompt.push({ type: "text", text: "Hello" });
  }
  return { prompt, instructions };
}

function canonicalTurnHashInput(turn: NormalizedTurn): string {
  return JSON.stringify({
    role: turn.role,
    text: turn.text,
    toolCallId: turn.toolCallId ?? null,
    images: turn.images.map((img) => ({ mimeType: img.mimeType, hash: sha256(img.data) })),
  });
}

function isPureToolResultTurn(turn: NormalizedTurn): boolean {
  if (!turn.toolResults || turn.toolResults.length === 0) return false;
  if (turn.role === "tool") return true;
  if (turn.role === "user" && !turn.hasNonToolUserContent) return true;
  return false;
}

function buildContinuation(options: {
  instructions: string[];
  tools: CommandCodeBridgeTool[];
  turns: NormalizedTurn[];
}): CommandCodeAcpContinuation {
  const { instructions, tools, turns } = options;
  const configHash = sha256(
    JSON.stringify({
      instructions,
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
      })),
    })
  );

  const prefixHashes: string[] = [configHash];
  for (let i = 0; i < turns.length; i++) {
    prefixHashes.push(sha256(`${prefixHashes[i]}\0${canonicalTurnHashInput(turns[i])}`));
  }

  let toolResume: CommandCodeAcpToolResume | null = null;
  let toolResultsStart = turns.length;
  while (toolResultsStart > 0 && isPureToolResultTurn(turns[toolResultsStart - 1])) {
    toolResultsStart -= 1;
  }
  if (toolResultsStart < turns.length && toolResultsStart > 0) {
    let assistantStart = toolResultsStart;
    let sawAssistantToolCalls = false;
    while (assistantStart > 0 && turns[assistantStart - 1].role === "assistant") {
      assistantStart -= 1;
      if (turns[assistantStart].hasToolCalls) {
        sawAssistantToolCalls = true;
      }
    }
    if (sawAssistantToolCalls && assistantStart < toolResultsStart) {
      const results: CommandCodeAcpToolResultEntry[] = [];
      for (let i = toolResultsStart; i < turns.length; i++) {
        if (turns[i].toolResults) {
          results.push(...turns[i].toolResults);
        }
      }
      if (results.length > 0) {
        toolResume = {
          beforeAssistantTurnIndex: assistantStart,
          beforeAssistantPrefixHash: prefixHashes[assistantStart],
          results,
        };
      }
    }
  }

  let followUpResume: CommandCodeAcpFollowUpResume | null = null;
  if (!toolResume && turns.length >= 2) {
    let newUserStart = turns.length;
    while (
      newUserStart > 0 &&
      turns[newUserStart - 1].role === "user" &&
      (!turns[newUserStart - 1].toolResults || turns[newUserStart - 1].toolResults.length === 0)
    ) {
      newUserStart -= 1;
    }
    if (newUserStart < turns.length && newUserStart > 0) {
      const prevAssistant = turns[newUserStart - 1];
      if (prevAssistant.role === "assistant" && !prevAssistant.hasToolCalls) {
        const deltaPrompt = renderTurnsToPromptBlocks(turns.slice(newUserStart));
        if (deltaPrompt.length > 0) {
          followUpResume = {
            beforeAssistantTurnIndex: newUserStart - 1,
            beforeAssistantPrefixHash: prefixHashes[newUserStart - 1],
            assistantText: (prevAssistant.assistantText ?? prevAssistant.text).trim(),
            deltaPrompt,
          };
        }
      }
    }
  }

  return {
    configHash,
    turnCount: turns.length,
    fullHash: prefixHashes[turns.length],
    toolResume,
    followUpResume,
  };
}

/**
 * Normalize an incoming `CommandCodeExecutor.execute()` payload into a self-contained
 * ACP turn descriptor.
 */
export function parseCommandCodeAcpRequest(
  model: string,
  body: unknown
): ParsedCommandCodeAcpRequest {
  const record = isRecord(body) ? body : {};
  const bodyModel = typeof record.model === "string" && record.model.trim() ? record.model : model;
  const wireModel = normalizeCommandCodeWireModel(bodyModel || model);

  let wireFormat: CommandCodeAcpWireFormat = "openai";
  if (getModelTargetFormat("command-code", wireModel) === "claude") {
    wireFormat = "claude";
  } else if (isResponsesShapedBody(record)) {
    wireFormat = "openai-responses";
  }

  const declared = extractDeclaredTools(record);
  const { tools, directive, requiredToolNames } = resolveToolChoice(record, declared);
  const { systemParts, turns } = normalizeMessagesFromBody(record, wireFormat);
  const { prompt, instructions } = buildPromptBlocks({
    systemParts,
    turns,
    tools,
    directive,
  });
  const continuation = buildContinuation({
    instructions,
    tools,
    turns,
  });

  return {
    wireModel,
    wireFormat,
    prompt,
    tools,
    requiredToolNames,
    effort: mapCommandCodeAcpEffort(record),
    continuation,
  };
}
