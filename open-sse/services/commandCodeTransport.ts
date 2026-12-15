/**
 * Transport resolver for Command Code (`http` vs opt-in local `acp` via `cmdc acp`).
 *
 * HTTP (`/provider/v1/*` with `/v1/generate` CLI fallback on 403/404 for Go plans)
 * remains the default for all Command Code connections. Opting in to `acp` drives
 * the operator's locally installed and authenticated `cmdc` CLI over stdio ACP —
 * giving Go plan users a choice between direct HTTP and local ACP via env or
 * per-connection configuration.
 *
 * Precedence:
 *   1. Connection `providerSpecificData.transport` (`"acp"` or `"http"`) wins when stated.
 *   2. Deployment-wide env var `COMMAND_CODE_CLI_TRANSPORT` (`"acp"` or `"http"`).
 *   3. Otherwise `"http"`.
 */

export type CommandCodeTransport = "http" | "acp";

const COMMAND_CODE_PROVIDER_IDS = new Set(["command-code", "cmd"]);

export type CommandCodeConnectionLike =
  | {
      provider?: unknown;
      providerSpecificData?: unknown;
    }
  | null
  | undefined;

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Explicit per-connection transport from `providerSpecificData.transport`,
 * or `null` when omitted. Only an exact `"acp"` opts in; any other string means `"http"`.
 */
export function commandCodeTransportOf(settings: unknown): CommandCodeTransport | null {
  const stated = recordOf(settings)?.transport;
  if (typeof stated !== "string") return null;
  return stated.trim().toLowerCase() === "acp" ? "acp" : "http";
}

/**
 * Resolve which transport a Command Code request should use.
 */
export function resolveCommandCodeTransport(
  credentials: { providerSpecificData?: unknown } | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): CommandCodeTransport {
  const stated = commandCodeTransportOf(credentials?.providerSpecificData);
  if (stated) return stated;
  return /^acp$/i.test((env.COMMAND_CODE_CLI_TRANSPORT || "").trim()) ? "acp" : "http";
}

/**
 * True when a connection belongs to Command Code and resolves to the `acp` transport.
 */
export function isCommandCodeAcpConnection(
  connection: CommandCodeConnectionLike,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const provider = connection?.provider;
  if (typeof provider !== "string" || !COMMAND_CODE_PROVIDER_IDS.has(provider.trim().toLowerCase())) {
    return false;
  }
  return (
    resolveCommandCodeTransport({ providerSpecificData: connection?.providerSpecificData }, env) ===
    "acp"
  );
}

const VALID_CLI_VERSION_RE = /^(?:latest|next|[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}(?:-[a-zA-Z0-9.-]{1,32})?)$/;

/**
 * Resolve the executable name/path for the Command Code CLI (`cmdc`).
 */
export function resolveCommandCodeCliBinary(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.COMMAND_CODE_CLI_PATH?.trim();
  return override && override.length > 0 ? override : "cmdc";
}

/**
 * Validate a runtime `command-code` npm version/tag override (`latest`, `next`, or semver).
 */
export function isValidCommandCodeCliVersion(value: string): boolean {
  return VALID_CLI_VERSION_RE.test(value.trim());
}

/**
 * Optional runtime version/tag override (`COMMAND_CODE_CLI_VERSION`), or `null` when unset/invalid.
 */
export function resolveCommandCodeCliVersion(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.COMMAND_CODE_CLI_VERSION?.trim();
  if (!raw || !isValidCommandCodeCliVersion(raw)) return null;
  return raw;
}
