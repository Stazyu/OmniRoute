/**
 * Shared continuation types, workspace/settings lockdown, error classification,
 * session-matching helpers, and multi-step usage normalization for sticky
 * `cmdc acp` sessions.
 *
 * Keeping this pure (non-spawning) logic in its own leaf module keeps
 * `commandCodeAcpClient.ts` focused on stdio JSON-RPC and worker lifecycle while
 * enabling direct unit testing of session matching and usage scaling.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CommandCodeMcpToolResult } from "./commandCodeAcpMcpBridge.ts";

export type CommandCodeAcpEffort = "default" | "off" | "low" | "high" | "max";

export type CommandCodeAcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string };

export interface CommandCodeAcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  totalTokens?: number;
}

export interface CommandCodeAcpToolResultEntry extends CommandCodeMcpToolResult {
  toolCallId: string;
}

export interface CommandCodeAcpToolResume {
  /** Turn count immediately before the trailing assistant tool-call block. */
  beforeAssistantTurnIndex: number;
  /** Prefix hash immediately before the trailing assistant tool-call block. */
  beforeAssistantPrefixHash: string;
  /** Tool results supplied by the caller for that assistant tool-call block. */
  results: CommandCodeAcpToolResultEntry[];
}

export interface CommandCodeAcpFollowUpResume {
  /** Turn count immediately before the trailing completed assistant turn. */
  beforeAssistantTurnIndex: number;
  /** Prefix hash immediately before that completed assistant turn. */
  beforeAssistantPrefixHash: string;
  /** Trimmed assistant text observed by the client (used to detect history edits). */
  assistantText: string;
  /** ACP prompt blocks representing ONLY the new user turn(s) after the assistant reply. */
  deltaPrompt: CommandCodeAcpPromptBlock[];
}

export interface CommandCodeAcpContinuation {
  /** Hash of static session configuration (system instructions + tool schemas + directive). */
  configHash: string;
  /** Total normalized conversation turns in this request. */
  turnCount: number;
  /** Canonical prefix hash covering all `turnCount` turns in this request. */
  fullHash: string;
  /** Present when the request ends with tool result(s) for an immediately preceding assistant tool-call turn. */
  toolResume: CommandCodeAcpToolResume | null;
  /** Present when the request appends new user turn(s) after a completed assistant text turn. */
  followUpResume: CommandCodeAcpFollowUpResume | null;
}

export interface CommandCodeAcpSessionIdentity {
  model: string;
  effort: CommandCodeAcpEffort | undefined;
  configHash: string;
  committedInputTurnCount: number;
  lastInputHash: string;
  expectedToolCallIds: string[];
  lastAssistantText: string;
  lastAssistantReasoning: string;
}

export interface QueuedToolCallEntry {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  claimed: boolean;
}

/**
 * Built-in `cmdc` tools denied in `.commandcode/settings.json` so proxied
 * requests never execute shell or file tools inside the OmniRoute host/container
 * instead of invoking the caller's bridged `mcp__client_tools__*` functions.
 */
export const COMMAND_CODE_BUILTIN_TOOL_DENY_RULES = [
  "Bash",
  "Bash(*)",
  "Shell",
  "Shell(*)",
  "Read",
  "Read(*)",
  "Edit",
  "Edit(*)",
  "Write",
  "Write(*)",
  "Glob",
  "Glob(*)",
  "Grep",
  "Grep(*)",
  "WebFetch",
  "WebFetch(*)",
  "WebSearch",
  "WebSearch(*)",
  "NotebookEdit",
  "Agent",
  "Task",
] as const;

/**
 * Fixed argv passed when spawning `cmdc acp`:
 *   - `--no-plugins --safe-mode --no-auto-update`: avoid unrelated plugin/update side effects.
 *   - `--config on-demand-tool-descriptions=false`: keep bridged `mcp__client_tools__*`
 *     schemas immediately visible to the model instead of deferred behind tool search.
 *   - `--config taste-learning=false`: keep proxied API completions stateless.
 */
export const COMMAND_CODE_ACP_SPAWN_ARGS = [
  "--no-plugins",
  "--safe-mode",
  "--no-auto-update",
  "--config",
  "on-demand-tool-descriptions=false",
  "--config",
  "taste-learning=false",
  "acp",
] as const;

export function buildLockedDownCmdcSettings(): Record<string, unknown> {
  return {
    permissions: {
      defaultMode: "default",
      deny: [...COMMAND_CODE_BUILTIN_TOOL_DENY_RULES],
    },
    "on-demand-tool-descriptions": false,
    "taste-learning": false,
  };
}

export async function writeCmdcSettingsFile(baseDir: string): Promise<void> {
  const settingsDir = path.join(baseDir, ".commandcode");
  await fs.promises.mkdir(settingsDir, { recursive: true });
  await fs.promises.writeFile(
    path.join(settingsDir, "settings.json"),
    `${JSON.stringify(buildLockedDownCmdcSettings(), null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 }
  );
}

/**
 * Deterministic empty workspace directory outside any project repo so `cmdc`'s
 * base system prompt keeps a stable `cwd` path across workers (preserving prompt
 * cache hits) while enforcing `.commandcode/settings.json` built-in tool deny rules.
 */
export async function ensureStableWorkspaceDir(): Promise<string> {
  const workspace = path.join(os.tmpdir(), "omniroute-cmdc-acp-workspace");
  await fs.promises.mkdir(workspace, { recursive: true });
  await writeCmdcSettingsFile(workspace);
  return workspace;
}

export class CommandCodeAcpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "CommandCodeAcpError";
    this.status = status;
    this.code = code;
  }
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function classifyCommandCodeAcpError(error: unknown): CommandCodeAcpError {
  if (error instanceof CommandCodeAcpError) return error;
  const errObj = isRecord(error) ? error : {};
  const errCode = typeof errObj.code === "string" ? errObj.code : "";
  const message =
    error instanceof Error
      ? error.message
      : typeof errObj.message === "string"
        ? errObj.message
        : String(error || "Command Code ACP request failed");

  if (errCode === "ENOENT" || /\bENOENT\b|not found|not recognized/i.test(message)) {
    return new CommandCodeAcpError(
      "Command Code CLI (cmdc) was not found. Install it and run `cmdc login`, or set transport to http.",
      503,
      "cli_not_found"
    );
  }
  if (
    /not authenticated|unauthenticated|unauthorized|not logged in|login required|sign in|401/i.test(
      message
    )
  ) {
    return new CommandCodeAcpError(
      "Command Code CLI is not authenticated. Run `cmdc login` on this host.",
      401,
      "cli_auth_required"
    );
  }
  if (/rate limit|quota|too many requests|429/i.test(message)) {
    return new CommandCodeAcpError(message, 429, "rate_limit_exceeded");
  }
  if (/unknown model|invalid model|model.*not found|unsupported model/i.test(message)) {
    return new CommandCodeAcpError(message, 400, "model_not_found");
  }
  if (/timed out|timeout/i.test(message)) {
    return new CommandCodeAcpError(message, 504, "acp_timeout");
  }
  if (/aborted|cancelled by client/i.test(message)) {
    return new CommandCodeAcpError("Client cancelled the request.", 499, "request_cancelled");
  }
  return new CommandCodeAcpError(message, 502, "acp_error");
}

export function readAcpUsage(result: JsonRecord | null): CommandCodeAcpUsage | undefined {
  const usageSource = isRecord(result?.usage)
    ? result.usage
    : isRecord(result?._meta) && isRecord(result._meta.usage)
      ? result._meta.usage
      : null;
  if (!usageSource) return undefined;

  const usage: CommandCodeAcpUsage = {};
  for (const key of [
    "inputTokens",
    "outputTokens",
    "cachedReadTokens",
    "cachedWriteTokens",
    "totalTokens",
  ] as const) {
    const val = usageSource[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      usage[key] = val;
    }
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

export function claimQueuedToolCall(
  queue: QueuedToolCallEntry[],
  name: string,
  args: Record<string, unknown>
): QueuedToolCallEntry | null {
  const argsJson = JSON.stringify(args);
  const exact = queue.find(
    (entry) => !entry.claimed && entry.name === name && JSON.stringify(entry.arguments) === argsJson
  );
  if (exact) {
    exact.claimed = true;
    exact.arguments = args;
    return exact;
  }
  const byName = queue.find((entry) => !entry.claimed && entry.name === name);
  if (byName) {
    byName.claimed = true;
    byName.arguments = args;
    return byName;
  }
  return null;
}

/**
 * Return `true` when an incoming request's `toolResume` exactly matches a
 * paused `awaiting_tools` ACP session.
 */
export function matchesPausedToolSession(
  session: CommandCodeAcpSessionIdentity,
  request: {
    model: string;
    effort: CommandCodeAcpEffort | undefined;
    continuation?: CommandCodeAcpContinuation;
  }
): boolean {
  const continuation = request.continuation;
  const toolResume = continuation?.toolResume;
  if (!continuation || !toolResume) return false;
  if (session.expectedToolCallIds.length === 0) return false;
  if (session.model !== request.model) return false;
  if (session.effort !== request.effort) return false;
  if (session.configHash !== continuation.configHash) return false;
  if (session.committedInputTurnCount !== toolResume.beforeAssistantTurnIndex) return false;
  if (session.lastInputHash !== toolResume.beforeAssistantPrefixHash) return false;

  const suppliedIds = new Set(toolResume.results.map((entry) => entry.toolCallId));
  return session.expectedToolCallIds.every((id) => suppliedIds.has(id));
}

/**
 * Return `true` when an incoming request's `followUpResume` cleanly extends an
 * `idle` ACP session without modifying earlier turns or assistant text.
 */
export function matchesIdleFollowUpSession(
  session: CommandCodeAcpSessionIdentity,
  request: {
    model: string;
    effort: CommandCodeAcpEffort | undefined;
    continuation?: CommandCodeAcpContinuation;
  }
): boolean {
  const continuation = request.continuation;
  const followUp = continuation?.followUpResume;
  if (!continuation || !followUp || followUp.deltaPrompt.length === 0) return false;
  if (session.model !== request.model) return false;
  if (session.effort !== request.effort) return false;
  if (session.configHash !== continuation.configHash) return false;
  if (session.committedInputTurnCount !== followUp.beforeAssistantTurnIndex) return false;
  if (session.lastInputHash !== followUp.beforeAssistantPrefixHash) return false;

  const observed = followUp.assistantText.trim();
  const expectedText = session.lastAssistantText.trim();
  const expectedReasoning = session.lastAssistantReasoning.trim();
  if (expectedText.length > 0) {
    return observed === expectedText;
  }
  if (expectedReasoning.length > 0) {
    return observed === "" || observed === expectedReasoning;
  }
  return observed === "";
}

/**
 * Normalize `cmdc`'s `session/prompt` cumulative usage when a single held
 * `session/prompt` spanned multiple LLM steps across paused MCP tool handoffs.
 *
 * Without normalization, `promptResult.usage.inputTokens` sums every step's
 * input tokens (e.g. 5 tool calls × 30k context = 150k), causing clients to
 * misread the context window and trigger premature compaction. When `cmdc`
 * reports `usage_update.used` (the exact final-step context size), we use it
 * as `inputTokens` and scale cached read/write counters proportionally so
 * `cachedReadTokens + cachedWriteTokens <= inputTokens`.
 */
export function normalizeMultiStepAcpUsage(
  rawUsage: CommandCodeAcpUsage | undefined,
  stepsInPrompt: number,
  lastContextUsed?: number
): CommandCodeAcpUsage | undefined {
  if (!rawUsage) return undefined;
  if (stepsInPrompt <= 1) return rawUsage;

  const rawInput = rawUsage.inputTokens ?? 0;
  const rawOutput = rawUsage.outputTokens ?? 0;
  if (rawInput <= 0) return rawUsage;

  const stepInput =
    typeof lastContextUsed === "number" &&
    Number.isFinite(lastContextUsed) &&
    lastContextUsed > 0 &&
    lastContextUsed <= rawInput
      ? Math.round(lastContextUsed)
      : Math.max(1, Math.round(rawInput / stepsInPrompt));

  const ratio = stepInput / rawInput;
  const normalized: CommandCodeAcpUsage = {
    inputTokens: stepInput,
    outputTokens: rawOutput,
    totalTokens: stepInput + rawOutput,
  };

  if (typeof rawUsage.cachedReadTokens === "number") {
    normalized.cachedReadTokens = Math.min(stepInput, Math.round(rawUsage.cachedReadTokens * ratio));
  }
  if (typeof rawUsage.cachedWriteTokens === "number") {
    const remaining = Math.max(0, stepInput - (normalized.cachedReadTokens ?? 0));
    normalized.cachedWriteTokens = Math.min(
      remaining,
      Math.round(rawUsage.cachedWriteTokens * ratio)
    );
  }

  return normalized;
}
