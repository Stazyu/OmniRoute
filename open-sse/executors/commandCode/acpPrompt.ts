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
 *   - `effort` mapped onto `cmdc`'s ACP `effort` config values (`default|off|low|high|max`).
 */
import { getModelTargetFormat } from "../../config/providerModels.ts";
import { isResponsesShapedBody } from "./responsesProjection.ts";
import { normalizeCommandCodeWireModel } from "./vision.ts";
import type { CommandCodeBridgeTool } from "./acpMcpBridge.ts";

export type CommandCodeAcpWireFormat = "openai" | "claude" | "openai-responses";

export type CommandCodeAcpEffort = "default" | "off" | "low" | "high" | "max";

export type CommandCodeAcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string };

export interface ParsedCommandCodeAcpRequest {
  wireModel: string;
  wireFormat: CommandCodeAcpWireFormat;
  prompt: CommandCodeAcpPromptBlock[];
  tools: CommandCodeBridgeTool[];
  requiredToolNames: string[] | null;
  effort?: CommandCodeAcpEffort;
}

type JsonRecord = Record<string, unknown>;

const IMAGE_MIME_RE = /^image\/[a-z0-9.+-]{1,40}$/i;

const PROXY_GUARD_NO_TOOLS =
  "You are answering a stateless API completion request. Answer directly from the conversation below. Do not run local shell commands or access workspace files.";

const PROXY_GUARD_WITH_TOOLS =
  "You are answering an API completion request. Do not use built-in workspace, shell, or file tools. Use only the provided client_tools MCP functions when a tool call is appropriate, or reply directly with text.";

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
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
}

function extractTextAndImagesFromContent(content: unknown): {
  text: string;
  images: Array<{ mimeType: string; data: string }>;
} {
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) {
    if (content === null || content === undefined) return { text: "", images: [] };
    return { text: JSON.stringify(content), images: [] };
  }

  const textParts: string[] = [];
  const images: Array<{ mimeType: string; data: string }> = [];

  for (const part of content) {
    if (typeof part === "string") {
      if (part) textParts.push(part);
      continue;
    }
    if (!isRecord(part)) continue;
    const type = asString(part.type);
    if (type === "text" || type === "input_text" || type === "output_text") {
      const t = asString(part.text);
      if (t) textParts.push(t);
    } else if (type === "image_url") {
      const rawUrl =
        typeof part.image_url === "string"
          ? part.image_url
          : isRecord(part.image_url)
            ? asString(part.image_url.url)
            : "";
      const parsed = parseImageDataUri(rawUrl);
      if (parsed) images.push(parsed);
      else if (rawUrl) textParts.push(`[Image URL: ${rawUrl}]`);
    } else if (type === "input_image") {
      const rawUrl = asString(part.image_url);
      const parsed = parseImageDataUri(rawUrl);
      if (parsed) images.push(parsed);
      else if (rawUrl) textParts.push(`[Image URL: ${rawUrl}]`);
    } else if (type === "image" && isRecord(part.source)) {
      if (part.source.type === "base64") {
        const mimeType = asString(part.source.media_type) || "image/png";
        const data = asString(part.source.data);
        if (data) images.push({ mimeType, data });
      } else if (part.source.type === "url" && asString(part.source.url)) {
        textParts.push(`[Image URL: ${asString(part.source.url)}]`);
      }
    } else if (type === "tool_use") {
      const name = asString(part.name) || "tool";
      const id = asString(part.id);
      const inputJson = JSON.stringify(part.input ?? {});
      textParts.push(`[Tool call${id ? ` ${id}` : ""}: ${name}(${inputJson})]`);
    } else if (type === "tool_result") {
      const id = asString(part.tool_use_id);
      const nested = extractTextAndImagesFromContent(part.content);
      images.push(...nested.images);
      textParts.push(`[Tool result${id ? ` for ${id}` : ""}]: ${nested.text}`);
    } else if (type === "thinking") {
      // Omit prior assistant thinking blocks to keep prompt focused.
    }
  }

  return { text: textParts.join("\n"), images };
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
            images: [],
          });
        } else if (type === "function_call_output") {
          const callId = asString(item.call_id);
          const output =
            typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
          turns.push({ role: "tool", toolCallId: callId || undefined, text: output, images: [] });
        } else {
          const role = asString(item.role) || "user";
          const extracted = extractTextAndImagesFromContent(item.content);
          if (role === "system" || role === "developer") {
            if (extracted.text.trim()) systemParts.push(extracted.text.trim());
          } else {
            const normalizedRole = role === "assistant" ? "assistant" : "user";
            turns.push({ role: normalizedRole, text: extracted.text, images: extracted.images });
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
      });
      continue;
    }

    if (role === "assistant") {
      const parts: string[] = [];
      if (extracted.text) parts.push(extracted.text);
      if (Array.isArray(msg.tool_calls)) {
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
      turns.push({ role: "assistant", text: parts.join("\n"), images: extracted.images });
      continue;
    }

    turns.push({ role: "user", text: extracted.text, images: extracted.images });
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

function buildPromptBlocks(options: {
  systemParts: string[];
  turns: NormalizedTurn[];
  hasTools: boolean;
  directive: string;
}): CommandCodeAcpPromptBlock[] {
  const { systemParts, turns, hasTools, directive } = options;
  const sections: string[] = [];
  const allImages: Array<{ mimeType: string; data: string }> = [];

  const guard = hasTools ? PROXY_GUARD_WITH_TOOLS : PROXY_GUARD_NO_TOOLS;
  const instructions = [guard, ...systemParts, directive].filter((s) => s.trim().length > 0);
  if (instructions.length > 0) {
    sections.push(
      `<external_system_instructions>\n${instructions.join("\n\n")}\n</external_system_instructions>`
    );
  }

  if (turns.length === 1 && turns[0].role === "user") {
    if (turns[0].text) sections.push(turns[0].text);
    allImages.push(...turns[0].images);
  } else if (turns.length > 0) {
    const history = turns.slice(0, -1);
    const current = turns[turns.length - 1];

    if (history.length > 0) {
      const historyLines = history.map((turn) => {
        allImages.push(...turn.images);
        const label = formatTurnLabel(turn);
        const body = turn.text || (turn.images.length > 0 ? "[attached image]" : "");
        return `${label}: ${body}`;
      });
      sections.push(`<conversation_history>\n${historyLines.join("\n\n")}\n</conversation_history>`);
    }

    allImages.push(...current.images);
    const currentLabel = formatTurnLabel(current);
    const currentText = current.text || (current.images.length > 0 ? "[attached image]" : "");
    sections.push(`<current_turn role="${currentLabel.toLowerCase()}">\n${currentText}\n</current_turn>`);
  }

  const prompt: CommandCodeAcpPromptBlock[] = [];
  const combinedText = sections.join("\n\n").trim();
  if (combinedText) {
    prompt.push({ type: "text", text: combinedText });
  }
  for (const image of allImages) {
    prompt.push({ type: "image", mimeType: image.mimeType, data: image.data });
  }
  if (prompt.length === 0) {
    prompt.push({ type: "text", text: "Hello" });
  }
  return prompt;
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
  const prompt = buildPromptBlocks({
    systemParts,
    turns,
    hasTools: tools.length > 0,
    directive,
  });

  return {
    wireModel,
    wireFormat,
    prompt,
    tools,
    requiredToolNames,
    effort: mapCommandCodeAcpEffort(record),
  };
}
