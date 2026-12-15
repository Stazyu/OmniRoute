/**
 * Stdio ACP client and worker pool for the official Command Code CLI (`cmdc acp`).
 *
 * Manages warm `cmdc acp` child processes in an isolated shared workspace and
 * multiplexes sticky ACP sessions per account (`authKey`) so multi-turn chats
 * and coding-agent tool loops reuse the same `sessionId` / `threadId`, preserving
 * upstream prompt KV-cache hits (~95-99%) across turns.
 *
 * Security invariants:
 *   - Spawns `cmdc` with `shell: false` (no shell interpolation).
 *   - Declares `fs: { readTextFile: false, writeTextFile: false }` and `terminal: false`.
 *   - Runs in an empty deterministic workspace outside any repository with
 *     `.commandcode/settings.json` denying all built-in host shell/file/web tools.
 *   - Uses `plan` mode when the request has no client tools (blocks shell & edits).
 *   - When client tools are declared, exposes them via an ephemeral loopback HTTP MCP
 *     bridge (`client_tools`), permits ONLY `mcp__client_tools__*` in
 *     `session/request_permission`, and rejects every other tool permission request.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { getRegisteredDataDir } from "../utils/registeredDataDir.ts";
import {
  extractBridgedToolName,
  startCommandCodeMcpBridge,
  type CapturedCommandCodeToolCall,
  type CommandCodeBridgeTool,
  type CommandCodeMcpBridgeHandle,
  type CommandCodeMcpToolResult,
} from "./commandCodeAcpMcpBridge.ts";
import {
  COMMAND_CODE_ACP_SPAWN_ARGS,
  COMMAND_CODE_BUILTIN_TOOL_DENY_RULES,
  CommandCodeAcpError,
  buildLockedDownCmdcSettings,
  claimQueuedToolCall,
  classifyCommandCodeAcpError,
  ensureStableWorkspaceDir,
  matchesIdleFollowUpSession,
  matchesPausedToolSession,
  normalizeMultiStepAcpUsage,
  readAcpUsage,
  writeCmdcSettingsFile,
  type CommandCodeAcpContinuation,
  type CommandCodeAcpEffort,
  type CommandCodeAcpPromptBlock,
  type CommandCodeAcpSessionIdentity,
  type CommandCodeAcpUsage,
  type QueuedToolCallEntry,
} from "./commandCodeAcpSession.ts";
import {
  resolveCommandCodeCliBinary,
  resolveCommandCodeCliVersion,
} from "./commandCodeTransport.ts";

export {
  COMMAND_CODE_ACP_SPAWN_ARGS,
  COMMAND_CODE_BUILTIN_TOOL_DENY_RULES,
  CommandCodeAcpError,
  buildLockedDownCmdcSettings,
  classifyCommandCodeAcpError,
};

export type {
  CommandCodeAcpContinuation,
  CommandCodeAcpEffort,
  CommandCodeAcpPromptBlock,
  CommandCodeAcpUsage,
};

const execFileAsync = promisify(execFile);

const ACP_PROTOCOL_VERSION = 1;
const ACP_LINE_LIMIT = 64 * 1024 * 1024;
const STDERR_TAIL_LIMIT = 16 * 1024;
const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_TURN_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_POOL_SIZE = 4;
const MAX_SESSIONS_PER_WORKER = 8;
const DEFAULT_MCP_TOOL_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_MCP_OUTPUT_TOKENS = 200_000;

type JsonRecord = Record<string, unknown>;

export interface CommandCodeAcpTurnInput {
  model: string;
  prompt: CommandCodeAcpPromptBlock[];
  tools: CommandCodeBridgeTool[];
  apiKey?: string;
  effort?: CommandCodeAcpEffort;
  continuation?: CommandCodeAcpContinuation;
  signal?: AbortSignal;
  timeoutMs?: number;
  onThought?: (text: string) => void;
  onText?: (text: string) => void;
}

export interface CommandCodeAcpTurnResult {
  text: string;
  reasoning: string;
  toolCalls: CapturedCommandCodeToolCall[];
  stopReason: string;
  usage?: CommandCodeAcpUsage;
}

export interface CommandCodeAcpHealthResult {
  valid: boolean;
  error: string | null;
  version?: string | null;
  modelCount?: number;
}

export type CommandCodeAcpSpawnChild = Pick<
  ChildProcess,
  "stdin" | "stdout" | "stderr" | "pid" | "kill" | "on" | "once"
>;

export type CommandCodeAcpSpawnFn = (
  binary: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv }
) => CommandCodeAcpSpawnChild;

export type CommandCodeAcpTurnRunner = (
  input: CommandCodeAcpTurnInput
) => Promise<CommandCodeAcpTurnResult>;

export type CommandCodeAcpHealthProbe = (options?: {
  timeoutMs?: number;
  apiKey?: string;
}) => Promise<CommandCodeAcpHealthResult>;

let spawnOverrideForTesting: CommandCodeAcpSpawnFn | null = null;
let runnerOverrideForTesting: CommandCodeAcpTurnRunner | null = null;
let healthProbeOverrideForTesting: CommandCodeAcpHealthProbe | null = null;

export function __setCommandCodeAcpSpawnForTesting(fn: CommandCodeAcpSpawnFn | null): void {
  spawnOverrideForTesting = fn;
}

export function __setCommandCodeAcpRunnerForTesting(fn: CommandCodeAcpTurnRunner | null): void {
  runnerOverrideForTesting = fn;
}

export function __setCommandCodeAcpHealthProbeForTesting(
  fn: CommandCodeAcpHealthProbe | null
): void {
  healthProbeOverrideForTesting = fn;
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function configuredMs(envName: string, fallback: number): number {
  const raw = process.env[envName]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

let installedVersionTag: string | null = null;
let installedVersionBin: string | null = null;
let installingVersionPromise: Promise<string | null> | null = null;

function runtimeInstallDir(): string {
  const base =
    getRegisteredDataDir() ||
    process.env.DATA_DIR?.trim() ||
    path.join(os.homedir(), ".omniroute");
  return path.join(base, "cmdc-cli");
}

function installedBinaryPath(installDir: string): string {
  const binName = process.platform === "win32" ? "cmdc.cmd" : "cmdc";
  return path.join(installDir, "node_modules", ".bin", binName);
}

/**
 * Resolve the `cmdc` binary to spawn. When `COMMAND_CODE_CLI_PATH` is unset and
 * `COMMAND_CODE_CLI_VERSION` is set (e.g. `latest` or `1.97.0`), installs that
 * version once per process into `$DATA_DIR/cmdc-cli` (no shell interpolation).
 */
async function ensureCommandCodeCliBinary(timeoutMs: number): Promise<string> {
  const explicitPath = process.env.COMMAND_CODE_CLI_PATH?.trim();
  if (explicitPath) return explicitPath;

  const requestedVersion = resolveCommandCodeCliVersion();
  if (!requestedVersion || spawnOverrideForTesting) {
    return resolveCommandCodeCliBinary();
  }

  if (
    installedVersionTag === requestedVersion &&
    installedVersionBin &&
    fs.existsSync(installedVersionBin)
  ) {
    return installedVersionBin;
  }

  if (!installingVersionPromise) {
    installingVersionPromise = (async () => {
      const installDir = runtimeInstallDir();
      await fs.promises.mkdir(installDir, { recursive: true });
      const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
      const npmArgs = [
        "install",
        "--prefix",
        installDir,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        `command-code@${requestedVersion}`,
      ];
      if (process.platform === "win32") {
        await execFileAsync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", npmBin, ...npmArgs], {
          timeout: Math.max(timeoutMs, 120_000),
          windowsHide: true,
        });
      } else {
        await execFileAsync(npmBin, npmArgs, {
          timeout: Math.max(timeoutMs, 120_000),
          windowsHide: true,
        });
      }
      const binPath = installedBinaryPath(installDir);
      if (!fs.existsSync(binPath)) return null;
      installedVersionTag = requestedVersion;
      installedVersionBin = binPath;
      return binPath;
    })()
      .catch(() => null)
      .finally(() => {
        installingVersionPromise = null;
      });
  }

  const resolved = await installingVersionPromise;
  return resolved || resolveCommandCodeCliBinary();
}

function authKeyForApiKey(apiKey?: string): string {
  const trimmed = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!trimmed) return "host";
  return crypto.createHash("sha256").update(trimmed).digest("hex");
}

function spawnCmdcChild(
  binary: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv }
): CommandCodeAcpSpawnChild {
  if (spawnOverrideForTesting) {
    return spawnOverrideForTesting(binary, args, options);
  }
  const env = options.env ?? process.env;
  const isWinBatch = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary);
  if (isWinBatch) {
    const comSpec = process.env.ComSpec || "cmd.exe";
    return spawn(comSpec, ["/d", "/s", "/c", binary, ...args], {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
  }
  return spawn(binary, args, {
    cwd: options.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });
}

function forceKillTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {
        /* best effort cleanup */
      });
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* ignore */
  }
}

interface PendingRpc {
  method: string;
  resolve: (result: JsonRecord | null) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ActiveStepState {
  text: string;
  reasoning: string;
  queuedToolCalls: QueuedToolCallEntry[];
  continuation: CommandCodeAcpContinuation;
  onThought?: (text: string) => void;
  onText?: (text: string) => void;
  resolve: (result: CommandCodeAcpTurnResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
}

interface AcpManagedSession extends CommandCodeAcpSessionIdentity {
  sessionId: string;
  allowMcpTools: boolean;
  allowedToolNames: Set<string>;
  bridge: CommandCodeMcpBridgeHandle | null;
  state: "busy" | "awaiting_tools" | "idle" | "closed";
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  activeStep: ActiveStepState | null;
  /** Unclaimed queued calls from the currently paused batch (for sequential MCP execution). */
  pendingBatchQueue: QueuedToolCallEntry[];
  stepsInCurrentPrompt: number;
  lastContextUsed: number | undefined;
  promptInFlight: boolean;
}

class CommandCodeAcpWorker {
  private child: CommandCodeAcpSpawnChild | null = null;
  private workspace: string | null = null;
  private isolatedHome: string | null = null;
  private childClosed: Promise<void> | null = null;
  private nextId = 0;
  private buffer = "";
  private stderrTail = "";
  private dead = false;
  private deadError: Error | null = null;
  private disposed = false;
  private activeProbes = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly sessions = new Map<string, AcpManagedSession>();
  private readonly pending = new Map<number, PendingRpc>();
  private readonly onDispose: (worker: CommandCodeAcpWorker) => void;
  readonly authKey: string;
  private readonly apiKey: string | undefined;
  lastActivityAt = Date.now();
  version: string | null = null;

  constructor(
    authKey: string,
    apiKey: string | undefined,
    onDispose: (worker: CommandCodeAcpWorker) => void
  ) {
    this.authKey = authKey;
    this.apiKey = apiKey;
    this.onDispose = onDispose;
  }

  get isDead(): boolean {
    return this.dead || this.disposed;
  }

  get isIdle(): boolean {
    return !this.isDead && this.sessions.size === 0 && this.activeProbes === 0;
  }

  get hasBusyWork(): boolean {
    if (this.activeProbes > 0) return true;
    for (const session of this.sessions.values()) {
      if (session.state === "busy") return true;
    }
    return false;
  }

  private clearWorkerIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private refreshWorkerIdleTimer(): void {
    this.clearWorkerIdleTimer();
    if (this.dead || this.disposed) return;
    if (this.sessions.size > 0 || this.activeProbes > 0) return;
    const idleMs = configuredMs("COMMAND_CODE_ACP_IDLE_MS", DEFAULT_IDLE_TIMEOUT_MS);
    this.idleTimer = setTimeout(() => {
      void this.dispose();
    }, idleMs);
    this.idleTimer.unref?.();
  }

  private scheduleSessionIdleTimer(session: AcpManagedSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (session.state === "closed" || this.dead || this.disposed) return;
    const idleMs = configuredMs("COMMAND_CODE_ACP_IDLE_MS", DEFAULT_IDLE_TIMEOUT_MS);
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      void this.closeSession(session.sessionId);
    }, idleMs);
    session.idleTimer.unref?.();
  }

  async start(
    timeoutMs = configuredMs("COMMAND_CODE_ACP_START_TIMEOUT_MS", DEFAULT_START_TIMEOUT_MS)
  ): Promise<void> {
    const workspace = await ensureStableWorkspaceDir();
    this.workspace = workspace;
    const binary = await ensureCommandCodeCliBinary(timeoutMs);

    const idleMs = configuredMs("COMMAND_CODE_ACP_IDLE_MS", DEFAULT_IDLE_TIMEOUT_MS);
    const mcpToolTimeoutMs = Math.max(idleMs + 60_000, DEFAULT_MCP_TOOL_TIMEOUT_MS);
    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      MCP_TOOL_TIMEOUT: String(mcpToolTimeoutMs),
      MAX_MCP_OUTPUT_TOKENS: String(DEFAULT_MAX_MCP_OUTPUT_TOKENS),
    };

    if (this.apiKey) {
      const isolatedHome = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), "omniroute-cmdc-home-")
      );
      this.isolatedHome = isolatedHome;
      await writeCmdcSettingsFile(isolatedHome);
      spawnEnv.HOME = isolatedHome;
      spawnEnv.USERPROFILE = isolatedHome;
      spawnEnv.COMMAND_CODE_API_KEY = this.apiKey;
    }

    let child: CommandCodeAcpSpawnChild;
    try {
      child = spawnCmdcChild(binary, [...COMMAND_CODE_ACP_SPAWN_ARGS], {
        cwd: workspace,
        env: spawnEnv,
      });
    } catch (error) {
      const classified = classifyCommandCodeAcpError(error);
      this.markDead(classified);
      await this.cleanupWorkspace();
      throw classified;
    }

    this.child = child;
    this.childClosed = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      child.once("exit", () => resolve());
    });

    child.on("error", (error: Error) => this.markDead(classifyCommandCodeAcpError(error)));
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.dead) return;
      const tail = this.stderrTail.trim();
      this.markDead(
        classifyCommandCodeAcpError(
          new Error(
            `cmdc acp exited (code=${code} signal=${signal})${tail ? `: ${tail.slice(-500)}` : ""}`
          )
        )
      );
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });
    child.stdin?.on("error", () => {
      /* close/error handler owns worker death */
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onStdoutData(chunk));

    try {
      const init = await this.request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "omniroute", version: "1.0.0" },
        },
        timeoutMs
      );
      const agentInfo = isRecord(init?.agentInfo) ? init.agentInfo : {};
      this.version = typeof agentInfo.version === "string" ? agentInfo.version : null;
      this.refreshWorkerIdleTimer();
    } catch (error) {
      await this.dispose();
      throw classifyCommandCodeAcpError(error);
    }
  }

  private writeJson(payload: JsonRecord): void {
    try {
      if (this.child?.stdin && this.child.stdin.writable !== false) {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      }
    } catch {
      /* close handler surfaces death */
    }
  }

  private request(method: string, params: JsonRecord, timeoutMs: number): Promise<JsonRecord | null> {
    if (this.dead) {
      return Promise.reject(
        this.deadError || new CommandCodeAcpError("cmdc ACP worker is closed", 502, "acp_closed")
      );
    }
    const id = ++this.nextId;
    return new Promise<JsonRecord | null>((resolve, reject) => {
      const entry: PendingRpc = { method, resolve, reject, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(
            new CommandCodeAcpError(
              `cmdc ACP ${method} timed out after ${timeoutMs}ms`,
              504,
              "acp_timeout"
            )
          );
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      this.writeJson({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: JsonRecord): void {
    if (!this.dead) {
      this.writeJson({ jsonrpc: "2.0", method, params });
    }
  }

  private onStdoutData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > ACP_LINE_LIMIT) {
      this.buffer = "";
      this.markDead(
        new CommandCodeAcpError("cmdc emitted an ACP line larger than 64 MiB", 502, "acp_protocol")
      );
      return;
    }

    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl === -1) break;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;
      this.handleMessage(parsed);
    }
  }

  private handleMessage(msg: JsonRecord): void {
    const hasMethod = typeof msg.method === "string";
    const hasId = typeof msg.id === "number" || typeof msg.id === "string";

    if (!hasMethod && typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error !== undefined) {
        const detail = isRecord(msg.error)
          ? String(msg.error.message ?? JSON.stringify(msg.error))
          : String(msg.error);
        entry.reject(classifyCommandCodeAcpError(new Error(`cmdc ${entry.method} failed: ${detail}`)));
      } else {
        entry.resolve(isRecord(msg.result) ? msg.result : null);
      }
      return;
    }

    if (hasMethod && !hasId) {
      if (msg.method === "session/update" && isRecord(msg.params)) {
        this.handleSessionUpdate(msg.params);
      }
      return;
    }

    if (hasMethod && hasId) {
      this.handleAgentRequest(
        msg.id as number | string,
        msg.method as string,
        isRecord(msg.params) ? msg.params : {}
      );
    }
  }

  private resolveSessionForEvent(sessionId: unknown): AcpManagedSession | null {
    if (typeof sessionId === "string" && sessionId) {
      return this.sessions.get(sessionId) ?? null;
    }
    if (this.sessions.size === 1) {
      return this.sessions.values().next().value ?? null;
    }
    return null;
  }

  private handleSessionUpdate(params: JsonRecord): void {
    const session = this.resolveSessionForEvent(params.sessionId);
    if (!session) return;
    const update = isRecord(params.update) ? params.update : null;
    if (!update) return;

    const kind = update.sessionUpdate;
    if (kind === "usage_update") {
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
        session.lastContextUsed = update.used;
      }
      return;
    }

    const step = session.activeStep;
    if (!step) return;

    if (kind === "tool_call") {
      const bareName = extractBridgedToolName(update);
      const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId.trim() : "";
      if (
        bareName &&
        toolCallId &&
        session.allowMcpTools &&
        session.allowedToolNames.has(bareName) &&
        !step.queuedToolCalls.some((entry) => entry.id === toolCallId)
      ) {
        step.queuedToolCalls.push({
          id: toolCallId,
          name: bareName,
          arguments: isRecord(update.rawInput) ? update.rawInput : {},
          claimed: false,
        });
      }
      return;
    }

    const content = isRecord(update.content) ? update.content : null;
    const text =
      content && content.type === "text" && typeof content.text === "string" ? content.text : "";
    if (!text) return;

    if (kind === "agent_thought_chunk") {
      step.reasoning += text;
      step.onThought?.(text);
    } else if (kind === "agent_message_chunk") {
      step.text += text;
      step.onText?.(text);
    }
  }

  private handleAgentRequest(id: number | string, method: string, params: JsonRecord): void {
    if (method !== "session/request_permission") {
      this.writeJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unsupported client method: ${method}` },
      });
      return;
    }

    const options = Array.isArray(params.options) ? params.options.filter(isRecord) : [];
    const allowOpt = options.find((opt) => opt.kind === "allow_once" || opt.optionId === "allow_once");
    const rejectOpt = options.find((opt) => opt.kind === "reject_once" || opt.optionId === "reject_once");
    const bridgedName = extractBridgedToolName(params.toolCall);
    const session = this.resolveSessionForEvent(params.sessionId);

    const permitted =
      Boolean(session?.allowMcpTools) &&
      bridgedName.length > 0 &&
      Boolean(session?.allowedToolNames.has(bridgedName));

    const outcome =
      permitted && allowOpt && typeof allowOpt.optionId === "string"
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : rejectOpt && typeof rejectOpt.optionId === "string"
          ? { outcome: "selected", optionId: rejectOpt.optionId }
          : { outcome: "cancelled" };

    this.writeJson({ jsonrpc: "2.0", id, result: { outcome } });
  }

  private async createConfiguredSession(
    input: CommandCodeAcpTurnInput,
    bridge: CommandCodeMcpBridgeHandle | null,
    setupTimeoutMs: number
  ): Promise<string> {
    const mcpServers = bridge
      ? [{ type: "http", name: bridge.serverName, url: bridge.url, headers: [] }]
      : [];
    const created = await this.request(
      "session/new",
      { cwd: this.workspace || os.tmpdir(), mcpServers },
      setupTimeoutMs
    );
    const sessionId =
      isRecord(created) && typeof created.sessionId === "string" ? created.sessionId : null;
    if (!sessionId) {
      throw new CommandCodeAcpError("cmdc session/new returned no sessionId", 502, "acp_protocol");
    }

    try {
      if (input.tools.length === 0) {
        const modes = isRecord(created?.modes) ? created.modes : null;
        const availableModes = Array.isArray(modes?.availableModes)
          ? modes.availableModes.filter(isRecord)
          : [];
        if (availableModes.some((mode) => mode.id === "plan")) {
          await this.request("session/set_mode", { sessionId, modeId: "plan" }, setupTimeoutMs);
        }
      }

      const modelsInfo = isRecord(created?.models) ? created.models : null;
      const currentModelId =
        typeof modelsInfo?.currentModelId === "string" ? modelsInfo.currentModelId : "";
      if (input.model && input.model !== currentModelId) {
        await this.request("session/set_model", { sessionId, modelId: input.model }, setupTimeoutMs);
      }

      if (input.effort) {
        const configOptions = Array.isArray(created?.configOptions)
          ? created.configOptions.filter(isRecord)
          : [];
        const effortConfig = configOptions.find((opt) => opt.id === "effort");
        const effortValues = Array.isArray(effortConfig?.options)
          ? effortConfig.options
              .filter(isRecord)
              .map((opt) => (typeof opt.value === "string" ? opt.value : ""))
          : [];
        if (effortConfig && (effortValues.length === 0 || effortValues.includes(input.effort))) {
          await this.request(
            "session/set_config_option",
            { sessionId, configId: "effort", value: input.effort },
            setupTimeoutMs
          );
        }
      }

      return sessionId;
    } catch (error) {
      if (!this.dead) {
        await this.request("session/close", { sessionId }, DEFAULT_CLOSE_TIMEOUT_MS).catch(() => {
          void this.dispose();
        });
      }
      throw error;
    }
  }

  private findMatchingPausedSession(input: CommandCodeAcpTurnInput): AcpManagedSession | null {
    for (const session of this.sessions.values()) {
      if (
        session.state === "awaiting_tools" &&
        matchesPausedToolSession(session, {
          model: input.model,
          effort: input.effort,
          continuation: input.continuation,
        })
      ) {
        return session;
      }
    }
    return null;
  }

  private findMatchingIdleSession(input: CommandCodeAcpTurnInput): AcpManagedSession | null {
    for (const session of this.sessions.values()) {
      if (
        session.state === "idle" &&
        matchesIdleFollowUpSession(session, {
          model: input.model,
          effort: input.effort,
          continuation: input.continuation,
        })
      ) {
        return session;
      }
    }
    return null;
  }

  private async evictSessionIfFull(): Promise<void> {
    if (this.sessions.size < MAX_SESSIONS_PER_WORKER) return;
    let candidate: AcpManagedSession | null = null;
    for (const targetState of ["idle", "awaiting_tools"] as const) {
      for (const session of this.sessions.values()) {
        if (session.state === targetState && (!candidate || session.lastUsedAt < candidate.lastUsedAt)) {
          candidate = session;
        }
      }
      if (candidate) break;
    }
    if (candidate) {
      await this.closeSession(candidate.sessionId);
    }
  }

  private detachStep(session: AcpManagedSession, step: ActiveStepState): boolean {
    if (step.settled) return false;
    step.settled = true;
    if (step.timer) {
      clearTimeout(step.timer);
      step.timer = null;
    }
    if (session.activeStep === step) {
      session.activeStep = null;
    }
    return true;
  }

  private resolveStep(
    session: AcpManagedSession,
    step: ActiveStepState,
    result: CommandCodeAcpTurnResult
  ): void {
    if (this.detachStep(session, step)) {
      step.resolve(result);
    }
  }

  private rejectStep(session: AcpManagedSession, step: ActiveStepState, error: Error): void {
    if (this.detachStep(session, step)) {
      step.reject(error);
    }
  }

  private createStep(
    session: AcpManagedSession,
    input: CommandCodeAcpTurnInput,
    continuation: CommandCodeAcpContinuation,
    turnTimeoutMs: number
  ): { step: ActiveStepState; promise: Promise<CommandCodeAcpTurnResult>; cleanup: () => void } {
    let resolveStep!: (result: CommandCodeAcpTurnResult) => void;
    let rejectStep!: (error: Error) => void;
    const promise = new Promise<CommandCodeAcpTurnResult>((resolve, reject) => {
      resolveStep = resolve;
      rejectStep = reject;
    });

    const step: ActiveStepState = {
      text: "",
      reasoning: "",
      queuedToolCalls: [],
      continuation,
      onThought: input.onThought,
      onText: input.onText,
      resolve: resolveStep,
      reject: rejectStep,
      timer: null,
      settled: false,
    };

    if (turnTimeoutMs > 0) {
      step.timer = setTimeout(() => {
        this.rejectStep(
          session,
          step,
          new CommandCodeAcpError(
            `cmdc ACP session/prompt timed out after ${turnTimeoutMs}ms`,
            504,
            "acp_timeout"
          )
        );
        void this.closeSession(session.sessionId);
      }, turnTimeoutMs);
      step.timer.unref?.();
    }

    const onAbort = () => {
      this.rejectStep(
        session,
        step,
        new CommandCodeAcpError("Client cancelled the request.", 499, "request_cancelled")
      );
      void this.closeSession(session.sessionId);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    session.activeStep = step;
    session.state = "busy";
    session.lastUsedAt = Date.now();
    this.lastActivityAt = Date.now();

    return {
      step,
      promise,
      cleanup: () => {
        input.signal?.removeEventListener("abort", onAbort);
      },
    };
  }

  private attachPromptLifecycle(
    session: AcpManagedSession,
    promptPromise: Promise<JsonRecord | null>
  ): void {
    session.promptInFlight = true;
    promptPromise
      .then((promptResult) => {
        session.promptInFlight = false;
        if (session.state === "closed") return;

        const step = session.activeStep;
        if (!step) {
          void this.closeSession(session.sessionId);
          return;
        }

        const rawStopReason =
          isRecord(promptResult) && typeof promptResult.stopReason === "string"
            ? promptResult.stopReason
            : "end_turn";
        if (rawStopReason === "cancelled") {
          this.rejectStep(
            session,
            step,
            new CommandCodeAcpError("Command Code ACP turn was cancelled.", 502, "acp_cancelled")
          );
          void this.closeSession(session.sessionId);
          return;
        }

        const usage = normalizeMultiStepAcpUsage(
          readAcpUsage(promptResult),
          session.stepsInCurrentPrompt + 1,
          session.lastContextUsed
        );

        session.committedInputTurnCount = step.continuation.turnCount;
        session.lastInputHash = step.continuation.fullHash;
        session.lastAssistantText = step.text;
        session.lastAssistantReasoning = step.reasoning;
        session.expectedToolCallIds = [];
        session.pendingBatchQueue = [];
        session.stepsInCurrentPrompt = 0;
        session.lastContextUsed = undefined;
        session.state = "idle";
        session.lastUsedAt = Date.now();
        this.lastActivityAt = Date.now();
        this.scheduleSessionIdleTimer(session);

        this.resolveStep(session, step, {
          text: step.text,
          reasoning: step.reasoning,
          toolCalls: [],
          stopReason: rawStopReason,
          usage,
        });
      })
      .catch((error) => {
        session.promptInFlight = false;
        const step = session.activeStep;
        if (step) {
          this.rejectStep(session, step, classifyCommandCodeAcpError(error));
        }
        void this.closeSession(session.sessionId);
      });
  }

  private handlePausedBridgeToolCalls(
    session: AcpManagedSession,
    arrivedCalls: CapturedCommandCodeToolCall[]
  ): void {
    const step = session.activeStep;
    if (!step || step.settled || session.state === "closed") return;

    const batch: CapturedCommandCodeToolCall[] = [];
    const seenIds = new Set<string>();
    for (const queued of step.queuedToolCalls) {
      seenIds.add(queued.id);
      batch.push({ id: queued.id, name: queued.name, arguments: { ...queued.arguments } });
    }
    for (const arrived of arrivedCalls) {
      if (!seenIds.has(arrived.id)) {
        seenIds.add(arrived.id);
        batch.push({ id: arrived.id, name: arrived.name, arguments: { ...arrived.arguments } });
      }
    }

    session.pendingBatchQueue = step.queuedToolCalls.filter((entry) => !entry.claimed);
    session.expectedToolCallIds = batch.map((call) => call.id);
    session.committedInputTurnCount = step.continuation.turnCount;
    session.lastInputHash = step.continuation.fullHash;
    session.stepsInCurrentPrompt += 1;
    session.state = "awaiting_tools";
    session.lastUsedAt = Date.now();
    this.lastActivityAt = Date.now();
    this.scheduleSessionIdleTimer(session);

    this.resolveStep(session, step, {
      text: step.text,
      reasoning: step.reasoning,
      toolCalls: batch,
      stopReason: "tool_calls",
    });
  }

  private async openPersistentSession(
    input: CommandCodeAcpTurnInput,
    continuation: CommandCodeAcpContinuation,
    setupTimeoutMs: number
  ): Promise<AcpManagedSession> {
    await this.evictSessionIfFull();
    this.clearWorkerIdleTimer();

    let sessionRef: AcpManagedSession | null = null;
    let bridge: CommandCodeMcpBridgeHandle | null = null;

    if (input.tools.length > 0) {
      bridge = await startCommandCodeMcpBridge({
        tools: input.tools,
        pauseOnToolCall: true,
        resolveToolCallId: (name, args) => {
          if (!sessionRef) return null;
          const fromPending = claimQueuedToolCall(sessionRef.pendingBatchQueue, name, args);
          if (fromPending) return fromPending.id;
          if (sessionRef.activeStep) {
            const fromActive = claimQueuedToolCall(sessionRef.activeStep.queuedToolCalls, name, args);
            if (fromActive) return fromActive.id;
          }
          return null;
        },
        onToolCallsReady: (calls) => {
          if (sessionRef) {
            this.handlePausedBridgeToolCalls(sessionRef, calls);
          }
        },
      });
    }

    try {
      const sessionId = await this.createConfiguredSession(input, bridge, setupTimeoutMs);
      const session: AcpManagedSession = {
        sessionId,
        model: input.model,
        effort: input.effort,
        configHash: continuation.configHash,
        committedInputTurnCount: 0,
        lastInputHash: "",
        expectedToolCallIds: [],
        lastAssistantText: "",
        lastAssistantReasoning: "",
        allowMcpTools: input.tools.length > 0,
        allowedToolNames: new Set(input.tools.map((tool) => tool.name)),
        bridge,
        state: "busy",
        lastUsedAt: Date.now(),
        idleTimer: null,
        activeStep: null,
        pendingBatchQueue: [],
        stepsInCurrentPrompt: 0,
        lastContextUsed: undefined,
        promptInFlight: false,
      };
      sessionRef = session;
      this.sessions.set(sessionId, session);
      return session;
    } catch (error) {
      if (bridge) {
        await bridge.close().catch(() => undefined);
      }
      this.refreshWorkerIdleTimer();
      throw classifyCommandCodeAcpError(error);
    }
  }

  async runPersistentTurn(
    input: CommandCodeAcpTurnInput,
    continuation: CommandCodeAcpContinuation
  ): Promise<CommandCodeAcpTurnResult> {
    if (input.signal?.aborted) {
      throw new CommandCodeAcpError("Client cancelled the request.", 499, "request_cancelled");
    }

    const setupTimeoutMs = configuredMs("COMMAND_CODE_ACP_START_TIMEOUT_MS", DEFAULT_START_TIMEOUT_MS);
    const turnTimeoutMs =
      input.timeoutMs ?? configuredMs("COMMAND_CODE_ACP_TURN_TIMEOUT_MS", DEFAULT_TURN_TIMEOUT_MS);

    // 1. Resume paused tool-call session if caller supplies matching tool results.
    const paused = this.findMatchingPausedSession(input);
    if (paused && continuation.toolResume && paused.bridge) {
      if (paused.idleTimer) {
        clearTimeout(paused.idleTimer);
        paused.idleTimer = null;
      }
      const { promise, cleanup } = this.createStep(paused, input, continuation, turnTimeoutMs);
      const resultsMap = new Map<string, CommandCodeMcpToolResult>();
      for (const entry of continuation.toolResume.results) {
        resultsMap.set(entry.toolCallId, {
          text: entry.text,
          images: entry.images,
          isError: entry.isError,
        });
      }
      paused.bridge.supplyToolResults(resultsMap);
      try {
        return await promise;
      } finally {
        cleanup();
      }
    }

    // 2. Reuse idle session on a follow-up user turn (delta prompt only).
    const idleSession = this.findMatchingIdleSession(input);
    if (idleSession && continuation.followUpResume) {
      if (idleSession.idleTimer) {
        clearTimeout(idleSession.idleTimer);
        idleSession.idleTimer = null;
      }
      idleSession.bridge?.clearSuppliedResults();
      idleSession.pendingBatchQueue = [];
      idleSession.stepsInCurrentPrompt = 0;
      idleSession.lastContextUsed = undefined;

      const { promise, cleanup } = this.createStep(idleSession, input, continuation, turnTimeoutMs);
      const promptPromise = this.request(
        "session/prompt",
        { sessionId: idleSession.sessionId, prompt: continuation.followUpResume.deltaPrompt },
        0
      );
      this.attachPromptLifecycle(idleSession, promptPromise);
      try {
        return await promise;
      } finally {
        cleanup();
      }
    }

    // 3. Cold start: open a fresh sticky ACP session with the full rendered prompt.
    const session = await this.openPersistentSession(input, continuation, setupTimeoutMs);
    const { promise, cleanup } = this.createStep(session, input, continuation, turnTimeoutMs);
    const promptPromise = this.request(
      "session/prompt",
      { sessionId: session.sessionId, prompt: input.prompt },
      0
    );
    this.attachPromptLifecycle(session, promptPromise);
    try {
      return await promise;
    } finally {
      cleanup();
    }
  }

  /**
   * Backwards-compatible stateless single-turn execution used when no
   * `continuation` metadata is supplied (e.g. direct low-level callers/tests).
   */
  async runStatelessTurn(input: CommandCodeAcpTurnInput): Promise<CommandCodeAcpTurnResult> {
    if (input.signal?.aborted) {
      throw new CommandCodeAcpError("Client cancelled the request.", 499, "request_cancelled");
    }

    const setupTimeoutMs = configuredMs("COMMAND_CODE_ACP_START_TIMEOUT_MS", DEFAULT_START_TIMEOUT_MS);
    const turnTimeoutMs =
      input.timeoutMs ?? configuredMs("COMMAND_CODE_ACP_TURN_TIMEOUT_MS", DEFAULT_TURN_TIMEOUT_MS);

    let bridge: CommandCodeMcpBridgeHandle | null = null;
    let sessionId: string | null = null;
    let cancelledForHandoff = false;

    const triggerCancel = () => {
      if (sessionId) this.notify("session/cancel", { sessionId });
    };
    const onAbort = () => triggerCancel();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    this.clearWorkerIdleTimer();

    try {
      if (input.tools.length > 0) {
        bridge = await startCommandCodeMcpBridge({
          tools: input.tools,
          pauseOnToolCall: false,
          onToolCallsReady: () => {
            cancelledForHandoff = true;
            triggerCancel();
          },
        });
      }

      sessionId = await this.createConfiguredSession(input, bridge, setupTimeoutMs);
      const step: ActiveStepState = {
        text: "",
        reasoning: "",
        queuedToolCalls: [],
        continuation: {
          configHash: "",
          turnCount: 0,
          fullHash: "",
          toolResume: null,
          followUpResume: null,
        },
        onThought: input.onThought,
        onText: input.onText,
        resolve: () => undefined,
        reject: () => undefined,
        timer: null,
        settled: false,
      };
      this.sessions.set(sessionId, {
        sessionId,
        model: input.model,
        effort: input.effort,
        configHash: "",
        committedInputTurnCount: 0,
        lastInputHash: "",
        expectedToolCallIds: [],
        lastAssistantText: "",
        lastAssistantReasoning: "",
        allowMcpTools: input.tools.length > 0,
        allowedToolNames: new Set(input.tools.map((tool) => tool.name)),
        bridge,
        state: "busy",
        lastUsedAt: Date.now(),
        idleTimer: null,
        activeStep: step,
        pendingBatchQueue: [],
        stepsInCurrentPrompt: 0,
        lastContextUsed: undefined,
        promptInFlight: true,
      });

      const promptResult = await this.request(
        "session/prompt",
        { sessionId, prompt: input.prompt },
        turnTimeoutMs
      );
      if (input.signal?.aborted) {
        throw new CommandCodeAcpError("Client cancelled the request.", 499, "request_cancelled");
      }

      const toolCalls = bridge ? bridge.getCapturedCalls() : [];
      const rawStopReason =
        isRecord(promptResult) && typeof promptResult.stopReason === "string"
          ? promptResult.stopReason
          : "end_turn";
      if (rawStopReason === "cancelled" && !cancelledForHandoff && toolCalls.length === 0) {
        throw new CommandCodeAcpError("Command Code ACP turn was cancelled.", 502, "acp_cancelled");
      }

      return {
        text: step.text,
        reasoning: step.reasoning,
        toolCalls,
        stopReason: toolCalls.length > 0 ? "tool_calls" : rawStopReason,
        usage: readAcpUsage(promptResult),
      };
    } catch (error) {
      throw classifyCommandCodeAcpError(error);
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      if (sessionId) this.sessions.delete(sessionId);
      if (bridge) await bridge.close().catch(() => undefined);
      if (sessionId && !this.dead) {
        await this.request("session/close", { sessionId }, DEFAULT_CLOSE_TIMEOUT_MS).catch(() => {
          void this.dispose();
        });
      }
      this.lastActivityAt = Date.now();
      this.refreshWorkerIdleTimer();
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    session.state = "closed";
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (session.activeStep && !session.activeStep.settled) {
      this.rejectStep(
        session,
        session.activeStep,
        new CommandCodeAcpError("Command Code ACP session closed", 502, "acp_closed")
      );
    }
    if (session.promptInFlight && !this.dead) {
      this.notify("session/cancel", { sessionId });
    }
    if (session.bridge) {
      await session.bridge.close().catch(() => undefined);
      session.bridge = null;
    }
    if (!this.dead) {
      await this.request("session/close", { sessionId }, DEFAULT_CLOSE_TIMEOUT_MS).catch(() => undefined);
    }
    this.refreshWorkerIdleTimer();
  }

  async probeHealth(timeoutMs: number): Promise<CommandCodeAcpHealthResult> {
    this.activeProbes += 1;
    this.clearWorkerIdleTimer();
    let sessionId: string | null = null;
    try {
      const session = await this.request(
        "session/new",
        { cwd: this.workspace || os.tmpdir(), mcpServers: [] },
        timeoutMs
      );
      sessionId =
        isRecord(session) && typeof session.sessionId === "string" ? session.sessionId : null;
      const modelsInfo = isRecord(session?.models) ? session.models : null;
      const available = Array.isArray(modelsInfo?.availableModels) ? modelsInfo.availableModels : [];
      if (!sessionId) {
        return { valid: false, error: "Command Code CLI did not open an ACP session." };
      }
      return { valid: true, error: null, version: this.version, modelCount: available.length };
    } catch (error) {
      return { valid: false, error: classifyCommandCodeAcpError(error).message };
    } finally {
      if (sessionId && !this.dead) {
        await this.request("session/close", { sessionId }, DEFAULT_CLOSE_TIMEOUT_MS).catch(() => {
          void this.dispose();
        });
      }
      this.activeProbes = Math.max(0, this.activeProbes - 1);
      this.lastActivityAt = Date.now();
      this.refreshWorkerIdleTimer();
    }
  }

  private markDead(error: Error): void {
    if (this.dead) return;
    this.dead = true;
    this.deadError = error;
    this.clearWorkerIdleTimer();
    for (const session of this.sessions.values()) {
      session.state = "closed";
      if (session.idleTimer) {
        clearTimeout(session.idleTimer);
        session.idleTimer = null;
      }
      if (session.activeStep && !session.activeStep.settled) {
        this.rejectStep(session, session.activeStep, error);
      }
      if (session.bridge) {
        void session.bridge.close().catch(() => undefined);
        session.bridge = null;
      }
    }
    this.sessions.clear();
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.clearWorkerIdleTimer();
    const bridges: CommandCodeMcpBridgeHandle[] = [];
    for (const session of this.sessions.values()) {
      if (session.bridge) {
        bridges.push(session.bridge);
        session.bridge = null;
      }
    }
    this.markDead(new CommandCodeAcpError("Command Code ACP worker disposed", 502, "acp_closed"));
    this.onDispose(this);

    if (bridges.length > 0) {
      await Promise.all(bridges.map((bridge) => bridge.close().catch(() => undefined)));
    }

    const child = this.child;
    if (child) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      if (this.childClosed) {
        let exited = false;
        await Promise.race([
          this.childClosed.then(() => {
            exited = true;
          }),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 500);
            t.unref?.();
          }),
        ]);
        if (!exited) {
          forceKillTree(child.pid);
          await Promise.race([
            this.childClosed,
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 1000);
              t.unref?.();
            }),
          ]);
        }
      }
    }
    await this.cleanupWorkspace();
  }

  private async cleanupWorkspace(): Promise<void> {
    this.workspace = null;
    const homeDir = this.isolatedHome;
    this.isolatedHome = null;
    if (!homeDir) return;
    await fs.promises
      .rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      .catch(() => undefined);
  }
}

const workers = new Set<CommandCodeAcpWorker>();
const startingWorkers = new Map<string, Promise<CommandCodeAcpWorker>>();

async function acquireWorker(options?: {
  timeoutMs?: number;
  apiKey?: string;
}): Promise<CommandCodeAcpWorker> {
  const trimmedKey =
    typeof options?.apiKey === "string" ? options.apiKey.trim() || undefined : undefined;
  const authKey = authKeyForApiKey(trimmedKey);

  for (const worker of workers) {
    if (!worker.isDead && worker.authKey === authKey) {
      return worker;
    }
  }

  const inflight = startingWorkers.get(authKey);
  if (inflight) {
    const existing = await inflight;
    if (!existing.isDead) return existing;
  }

  const maxPoolSize = configuredMs("COMMAND_CODE_ACP_MAX_WORKERS", DEFAULT_MAX_POOL_SIZE);
  if (workers.size >= maxPoolSize) {
    let evictCandidate: CommandCodeAcpWorker | null = null;
    for (const worker of workers) {
      if (worker.isIdle) {
        evictCandidate = worker;
        break;
      }
    }
    if (!evictCandidate) {
      for (const worker of workers) {
        if (!worker.hasBusyWork) {
          if (!evictCandidate || worker.lastActivityAt < evictCandidate.lastActivityAt) {
            evictCandidate = worker;
          }
        }
      }
    }
    if (evictCandidate) {
      workers.delete(evictCandidate);
      void evictCandidate.dispose();
    }
  }

  const startPromise = (async () => {
    const worker = new CommandCodeAcpWorker(authKey, trimmedKey, (disposed) => {
      workers.delete(disposed);
    });
    await worker.start(options?.timeoutMs);
    if (!worker.isDead) {
      workers.add(worker);
    }
    return worker;
  })();

  startingWorkers.set(authKey, startPromise);
  try {
    return await startPromise;
  } finally {
    if (startingWorkers.get(authKey) === startPromise) {
      startingWorkers.delete(authKey);
    }
  }
}

/**
 * Execute one completion turn through `cmdc acp`.
 *
 * When `input.continuation` is provided, reuses matching sticky ACP sessions
 * across paused MCP tool handoffs and follow-up user turns to preserve upstream
 * prompt KV-cache hits. Without `continuation`, runs a stateless single turn.
 */
export async function runCommandCodeAcpTurn(
  input: CommandCodeAcpTurnInput
): Promise<CommandCodeAcpTurnResult> {
  if (runnerOverrideForTesting) {
    return runnerOverrideForTesting(input);
  }
  const worker = await acquireWorker({ apiKey: input.apiKey });
  if (input.continuation) {
    return worker.runPersistentTurn(input, input.continuation);
  }
  return worker.runStatelessTurn(input);
}

/**
 * Lightweight health check for `cmdc acp` (spawns/reuses a worker and verifies
 * `initialize` + `session/new` + `session/close`).
 */
export async function probeCommandCodeAcpHealth(options?: {
  timeoutMs?: number;
  apiKey?: string;
}): Promise<CommandCodeAcpHealthResult> {
  if (healthProbeOverrideForTesting) {
    return healthProbeOverrideForTesting(options);
  }
  const timeoutMs = options?.timeoutMs ?? 20_000;
  let worker: CommandCodeAcpWorker;
  try {
    worker = await acquireWorker({ timeoutMs, apiKey: options?.apiKey });
  } catch (error) {
    return { valid: false, error: classifyCommandCodeAcpError(error).message };
  }
  return worker.probeHealth(timeoutMs);
}

/**
 * Dispose all pooled `cmdc acp` workers and active sticky sessions
 * (used in test teardown and process shutdown).
 */
export async function shutdownCommandCodeAcpPool(): Promise<void> {
  startingWorkers.clear();
  const active = [...workers];
  workers.clear();
  await Promise.all(active.map((worker) => worker.dispose()));
}
