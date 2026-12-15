/**
 * Connection health test for Command Code connections using the local `cmdc acp` transport.
 *
 * Mirrors `agyAcpHealth.ts`: a Command Code ACP connection relies on the host's
 * authenticated `cmdc` CLI rather than a Provider API key, so probing
 * `/provider/v1/chat/completions` would fail with 403 on Go plans or require an
 * unnecessary API key. Instead we run a bounded local ACP handshake probe while
 * respecting the S-01 `allowLocalSpawn` gate for remote callers.
 */
import { probeCommandCodeAcpHealth } from "@omniroute/open-sse/services/commandCodeAcpClient.ts";
import { isCommandCodeAcpConnection } from "@omniroute/open-sse/services/commandCodeTransport.ts";
import { makeDiagnosis } from "./codexAppServerHealth";

const ACP_PROBE_TIMEOUT_MS = 20_000;

type CommandCodeAcpHealth = {
  valid: boolean;
  error: string | null;
  refreshed: boolean;
  diagnosis: ReturnType<typeof makeDiagnosis>;
  latencyMs?: number;
  skipped?: boolean;
};

/**
 * Test a Command Code ACP connection, or return `null` when the connection uses HTTP.
 */
export async function testCommandCodeAcpConnection(
  connection: {
    id?: unknown;
    provider?: unknown;
    apiKey?: unknown;
    providerSpecificData?: unknown;
  },
  options: { allowLocalSpawn?: boolean } = {}
): Promise<CommandCodeAcpHealth | null> {
  if (!isCommandCodeAcpConnection(connection)) return null;

  if (options.allowLocalSpawn === false) {
    return {
      valid: false,
      skipped: true,
      error:
        "Command Code ACP probe requires a local caller; this connection is served by the local cmdc CLI.",
      refreshed: false,
      diagnosis: makeDiagnosis(
        "runtime_error",
        "local",
        "Command Code ACP probe was skipped because the caller is not local",
        "command_code_acp_probe_needs_local_caller"
      ),
      latencyMs: 0,
    };
  }

  const startedAt = Date.now();
  const apiKey = typeof connection.apiKey === "string" ? connection.apiKey : undefined;
  const probe = await probeCommandCodeAcpHealth({ timeoutMs: ACP_PROBE_TIMEOUT_MS, apiKey });
  const latencyMs = Date.now() - startedAt;

  if (probe.valid) {
    return {
      valid: true,
      error: null,
      refreshed: false,
      diagnosis: makeDiagnosis("ok", "local", null, null),
      latencyMs,
    };
  }

  const error =
    probe.error ||
    "Command Code CLI (cmdc) ACP probe failed. Install `cmdc` and run `cmdc login`.";
  return {
    valid: false,
    error,
    refreshed: false,
    diagnosis: makeDiagnosis("runtime_error", "local", error, "command_code_acp_unavailable"),
    latencyMs,
  };
}
