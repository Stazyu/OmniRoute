/**
 * Stdio ACP client and worker pool for the official Command Code CLI (`cmdc acp`).
 *
 * Manages warm `cmdc acp` child processes in isolated throwaway workspaces and runs
 * each completion in a fresh ACP session (`session/new` -> `session/set_model` ->
 * `session/set_config_option` -> `session/prompt` -> `session/close`).
 *
 * Security invariants:
 *   - Spawns `cmdc` with `shell: false` (no shell interpolation).
 *   - Declares `fs: { readTextFile: false, writeTextFile: false }` and `terminal: false`.
 *   - Runs in an empty per-worker temporary `cwd` outside any repository.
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
} from "./commandCodeAcpMcpBridge.ts";
import {
  resolveCommandCodeCliBinary,
  resolveCommandCodeCliVersion,
} from "./commandCodeTransport.ts";

const execFileAsync = promisify(execFile);

export type CommandCodeAcpEffort = "default" | "off" | "low" | "high" | "max";

export type CommandCodeAcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string };

const ACP_PROTOCOL_VERSION = 1;
const ACP_LINE_LIMIT = 64 * 1024 * 1024;
const STDERR_TAIL_LIMIT = 16 * 1024;
const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_TURN_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_POOL_SIZE = 4;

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

async function writeCmdcSettingsFile(baseDir: string): Promise<void> {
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
async function ensureStableWorkspaceDir(): Promise<string> {
  const workspace = path.join(os.tmpdir(), "omniroute-cmdc-acp-workspace");
  await fs.promises.mkdir(workspace, { recursive: true });
  await writeCmdcSettingsFile(workspace);
  return workspace;
}

type JsonRecord = Record<string, unknown>;

export interface CommandCodeAcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  totalTokens?: number;
}

export interface CommandCodeAcpTurnInput {
  model: string;
  prompt: CommandCodeAcpPromptBlock[];
  tools: CommandCodeBridgeTool[];
  apiKey?: string;
  effort?: CommandCodeAcpEffort;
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

function readUsage(result: JsonRecord | null): CommandCodeAcpUsage | undefined {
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

interface PendingRpc {
  method: string;
  resolve: (result: JsonRecord | null) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ActiveTurnState {
  sessionId: string;
  allowMcpTools: boolean;
  allowedToolNames: Set<string>;
  text: string;
  reasoning: string;
  onThought?: (text: string) => void;
  onText?: (text: string) => void;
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
  private busy = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeTurn: ActiveTurnState | null = null;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly onDispose: (worker: CommandCodeAcpWorker) => void;
  readonly authKey: string;
  private readonly apiKey: string | undefined;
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

  get isAvailable(): boolean {
    return !this.busy && !this.dead && !this.disposed;
  }

  get isDead(): boolean {
    return this.dead || this.disposed;
  }

  reserve(): void {
    this.busy = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  release(): void {
    this.busy = false;
    this.activeTurn = null;
    if (this.dead || this.disposed) return;
    const idleMs = configuredMs("COMMAND_CODE_ACP_IDLE_MS", DEFAULT_IDLE_TIMEOUT_MS);
    this.idleTimer = setTimeout(() => {
      void this.dispose();
    }, idleMs);
    this.idleTimer.unref?.();
  }

  async start(
    timeoutMs = configuredMs("COMMAND_CODE_ACP_START_TIMEOUT_MS", DEFAULT_START_TIMEOUT_MS)
  ): Promise<void> {
    const workspace = await ensureStableWorkspaceDir();
    this.workspace = workspace;
    const binary = await ensureCommandCodeCliBinary(timeoutMs);

    let spawnEnv: NodeJS.ProcessEnv | undefined;
    if (this.apiKey) {
      // Keep per-connection Dashboard credentials isolated in child process memory
      // (never written to disk) and prevent leaking or reading the host ~/.commandcode.
      const isolatedHome = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), "omniroute-cmdc-home-")
      );
      this.isolatedHome = isolatedHome;
      await writeCmdcSettingsFile(isolatedHome);
      spawnEnv = {
        ...process.env,
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        COMMAND_CODE_API_KEY: this.apiKey,
      };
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
      this.handleAgentRequest(msg.id as number | string, msg.method as string, isRecord(msg.params) ? msg.params : {});
    }
  }

  private handleSessionUpdate(params: JsonRecord): void {
    const turn = this.activeTurn;
    if (!turn) return;
    if (typeof params.sessionId === "string" && params.sessionId !== turn.sessionId) return;
    const update = isRecord(params.update) ? params.update : null;
    if (!update) return;

    const kind = update.sessionUpdate;
    const content = isRecord(update.content) ? update.content : null;
    const text = content && content.type === "text" && typeof content.text === "string" ? content.text : "";
    if (!text) return;

    if (kind === "agent_thought_chunk") {
      turn.reasoning += text;
      turn.onThought?.(text);
    } else if (kind === "agent_message_chunk") {
      turn.text += text;
      turn.onText?.(text);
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
    const turn = this.activeTurn;

    const permitted =
      Boolean(turn?.allowMcpTools) &&
      bridgedName.length > 0 &&
      Boolean(turn?.allowedToolNames.has(bridgedName));

    const outcome =
      permitted && allowOpt && typeof allowOpt.optionId === "string"
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : rejectOpt && typeof rejectOpt.optionId === "string"
          ? { outcome: "selected", optionId: rejectOpt.optionId }
          : { outcome: "cancelled" };

    this.writeJson({ jsonrpc: "2.0", id, result: { outcome } });
  }

  async runTurn(input: CommandCodeAcpTurnInput): Promise<CommandCodeAcpTurnResult> {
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
      if (sessionId) {
        this.notify("session/cancel", { sessionId });
      }
    };

    const onAbort = () => {
      triggerCancel();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (input.tools.length > 0) {
        bridge = await startCommandCodeMcpBridge({
          tools: input.tools,
          onToolCallsReady: () => {
            cancelledForHandoff = true;
            triggerCancel();
          },
        });
      }

      const mcpServers = bridge
        ? [{ type: "http", name: bridge.serverName, url: bridge.url, headers: [] }]
        : [];

      const session = await this.request(
        "session/new",
        { cwd: this.workspace || os.tmpdir(), mcpServers },
        setupTimeoutMs
      );
      sessionId = isRecord(session) && typeof session.sessionId === "string" ? session.sessionId : null;
      if (!sessionId) {
        throw new CommandCodeAcpError("cmdc session/new returned no sessionId", 502, "acp_protocol");
      }

      // Lock down built-in shell & file tools when the caller declared no tools.
      if (input.tools.length === 0) {
        const modes = isRecord(session?.modes) ? session.modes : null;
        const availableModes = Array.isArray(modes?.availableModes)
          ? modes.availableModes.filter(isRecord)
          : [];
        if (availableModes.some((mode) => mode.id === "plan")) {
          await this.request("session/set_mode", { sessionId, modeId: "plan" }, setupTimeoutMs);
        }
      }

      // Select requested wire model when it differs from the session default.
      const modelsInfo = isRecord(session?.models) ? session.models : null;
      const currentModelId =
        typeof modelsInfo?.currentModelId === "string" ? modelsInfo.currentModelId : "";
      if (input.model && input.model !== currentModelId) {
        await this.request("session/set_model", { sessionId, modelId: input.model }, setupTimeoutMs);
      }

      // Apply reasoning effort if requested and advertised by `cmdc`.
      if (input.effort) {
        const configOptions = Array.isArray(session?.configOptions)
          ? session.configOptions.filter(isRecord)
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

      const turnState: ActiveTurnState = {
        sessionId,
        allowMcpTools: input.tools.length > 0,
        allowedToolNames: new Set(input.tools.map((tool) => tool.name)),
        text: "",
        reasoning: "",
        onThought: input.onThought,
        onText: input.onText,
      };
      this.activeTurn = turnState;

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
        text: turnState.text,
        reasoning: turnState.reasoning,
        toolCalls,
        stopReason: toolCalls.length > 0 ? "tool_calls" : rawStopReason,
        usage: readUsage(promptResult),
      };
    } catch (error) {
      throw classifyCommandCodeAcpError(error);
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      this.activeTurn = null;
      if (bridge) {
        await bridge.close().catch(() => undefined);
      }
      if (sessionId && !this.dead) {
        try {
          await this.request("session/close", { sessionId }, DEFAULT_CLOSE_TIMEOUT_MS);
        } catch {
          void this.dispose();
        }
      }
    }
  }

  async probeHealth(timeoutMs: number): Promise<CommandCodeAcpHealthResult> {
    let sessionId: string | null = null;
    try {
      const session = await this.request(
        "session/new",
        { cwd: this.workspace || os.tmpdir(), mcpServers: [] },
        timeoutMs
      );
      sessionId = isRecord(session) && typeof session.sessionId === "string" ? session.sessionId : null;
      const modelsInfo = isRecord(session?.models) ? session.models : null;
      const available = Array.isArray(modelsInfo?.availableModels) ? modelsInfo.availableModels : [];
      if (!sessionId) {
        return { valid: false, error: "Command Code CLI did not open an ACP session." };
      }
      return {
        valid: true,
        error: null,
        version: this.version,
        modelCount: available.length,
      };
    } catch (error) {
      const classified = classifyCommandCodeAcpError(error);
      return { valid: false, error: classified.message };
    } finally {
      if (sessionId && !this.dead) {
        await this.request("session/close", { sessionId }, DEFAULT_CLOSE_TIMEOUT_MS).catch(() => {
          void this.dispose();
        });
      }
    }
  }

  private markDead(error: Error): void {
    if (this.dead) return;
    this.dead = true;
    this.deadError = error;
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.markDead(new CommandCodeAcpError("Command Code ACP worker disposed", 502, "acp_closed"));
    this.onDispose(this);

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
    // Keep the shared stable workspace directory intact for sibling workers;
    // remove only the per-worker isolated home directory.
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

async function acquireWorker(options?: {
  timeoutMs?: number;
  apiKey?: string;
}): Promise<CommandCodeAcpWorker> {
  const trimmedKey = typeof options?.apiKey === "string" ? options.apiKey.trim() || undefined : undefined;
  const authKey = authKeyForApiKey(trimmedKey);

  for (const worker of workers) {
    if (worker.isAvailable && worker.authKey === authKey) {
      worker.reserve();
      return worker;
    }
  }

  const maxPoolSize = configuredMs("COMMAND_CODE_ACP_MAX_WORKERS", DEFAULT_MAX_POOL_SIZE);
  if (workers.size >= maxPoolSize) {
    // Evict one idle worker from another account if pool is full.
    for (const worker of workers) {
      if (worker.isAvailable) {
        workers.delete(worker);
        void worker.dispose();
        break;
      }
    }
  }

  const worker = new CommandCodeAcpWorker(authKey, trimmedKey, (disposed) => {
    workers.delete(disposed);
  });
  worker.reserve();
  await worker.start(options?.timeoutMs);
  if (workers.size < maxPoolSize) {
    workers.add(worker);
  }
  return worker;
}

/**
 * Execute one completion turn through `cmdc acp`.
 */
export async function runCommandCodeAcpTurn(
  input: CommandCodeAcpTurnInput
): Promise<CommandCodeAcpTurnResult> {
  if (runnerOverrideForTesting) {
    return runnerOverrideForTesting(input);
  }
  const worker = await acquireWorker({ apiKey: input.apiKey });
  const pooled = workers.has(worker);
  try {
    return await worker.runTurn(input);
  } finally {
    if (pooled && !worker.isDead) {
      worker.release();
    } else {
      await worker.dispose();
    }
  }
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
    const classified = classifyCommandCodeAcpError(error);
    return { valid: false, error: classified.message };
  }
  const pooled = workers.has(worker);
  try {
    return await worker.probeHealth(timeoutMs);
  } finally {
    if (pooled && !worker.isDead) {
      worker.release();
    } else {
      await worker.dispose();
    }
  }
}

/**
 * Dispose all pooled `cmdc acp` workers (used in test teardown and process shutdown).
 */
export async function shutdownCommandCodeAcpPool(): Promise<void> {
  const active = [...workers];
  workers.clear();
  await Promise.all(active.map((worker) => worker.dispose()));
}
