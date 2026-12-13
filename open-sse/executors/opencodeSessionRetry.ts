/**
 * Free-tier session rotation and direct-egress refusal replay for OpenCode,
 * ported from 9routerx (`internal/proxy/executor/opencode_retry.go` +
 * `internal/proxy/executor/opencode_session.go`).
 */
import type { ExecutorLog } from "./base.ts";
import { isOpencodeFreeTierRefusal } from "./opencodeGeoBlock.ts";
import {
  expireStableOpencodeSession,
  stableOpencodeSessionId,
} from "../utils/opencodeStableSession.ts";

const FREE_USAGE_LIMIT_TOKEN = "FreeUsageLimitError";

/** Whether an upstream response is a 429 FreeUsageLimitError. */
export function isOpencodeFreeUsageLimit(status: number, bodyText: string | null): boolean {
  return (
    status === 429 && typeof bodyText === "string" && bodyText.includes(FREE_USAGE_LIMIT_TOKEN)
  );
}

/**
 * Whether a model on the Responses lane requires `tool_choice: "auto"` instead
 * of an explicit forced function choice (matches 9routerx `isOpenCodeAutoToolChoiceModel`).
 */
export function isOpencodeAutoToolChoiceModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  return lower.startsWith("muse-spark") || lower.startsWith("grok-");
}

export interface StableSessionReplayState {
  readonly stableKey: string | null | undefined;
  readonly sessionId: string | undefined;
}

export interface ReplayResponseLike {
  readonly response: Response;
}

/**
 * When a gated free-tier request using a router-owned stable session receives
 * `429 FreeUsageLimitError`, retire that session, mint a fresh one, and replay
 * the dispatch once. If the replayed attempt also returns `429 FreeUsageLimitError`,
 * retire the newly minted session so the next request starts clean.
 */
export async function maybeRotateOpencodeFreeSession<T extends ReplayResponseLike>(
  first: T,
  state: StableSessionReplayState,
  replay: (freshSessionId: string) => Promise<T>,
  log?: ExecutorLog | null,
  cid = ""
): Promise<T> {
  if (!state.stableKey || !state.sessionId || first.response.status !== 429) {
    return first;
  }
  let bodyText: string | null = null;
  try {
    bodyText = await first.response.clone().text();
  } catch {
    return first;
  }
  if (!isOpencodeFreeUsageLimit(first.response.status, bodyText)) {
    return first;
  }

  log?.warn?.(
    "OPENCODE",
    `${cid}free session budget spent (429 FreeUsageLimitError), rotating session and replaying once`
  );
  expireStableOpencodeSession(state.stableKey, state.sessionId);
  const freshSession = stableOpencodeSessionId(state.stableKey);
  if (freshSession === state.sessionId) {
    return first;
  }

  const second = await replay(freshSession);
  if (second.response.status === 429) {
    let replayBody: string | null = null;
    try {
      replayBody = await second.response.clone().text();
    } catch {
      replayBody = null;
    }
    if (isOpencodeFreeUsageLimit(second.response.status, replayBody)) {
      expireStableOpencodeSession(state.stableKey, freshSession);
    }
  }
  return second;
}

/**
 * When a proxied gated free-tier request receives `403 FreeTierError`, replay
 * once over direct egress (bypassing the ambient proxy), returning the original
 * refusal if the direct replay fails or is also refused.
 */
export async function maybeRetryOpencodeRefusalDirect<T extends ReplayResponseLike>(
  first: T,
  hasAmbientProxy: boolean,
  replayDirect: () => Promise<T>,
  log?: ExecutorLog | null,
  cid = ""
): Promise<T> {
  if (!hasAmbientProxy || first.response.status !== 403) return first;
  let bodyText: string | null = null;
  try {
    bodyText = await first.response.clone().text();
  } catch {
    return first;
  }
  if (!isOpencodeFreeTierRefusal(first.response.status, bodyText)) return first;

  log?.warn?.(
    "OPENCODE",
    `${cid}proxied free-tier request refused (403 FreeTierError), retrying once via direct egress`
  );
  try {
    const direct = await replayDirect();
    if (direct.response.status === 403 || direct.response.status === 429) {
      let directBody: string | null = null;
      try {
        directBody = await direct.response.clone().text();
      } catch {
        directBody = null;
      }
      if (
        isOpencodeFreeTierRefusal(direct.response.status, directBody) ||
        isOpencodeFreeUsageLimit(direct.response.status, directBody)
      ) {
        return first;
      }
    }
    return direct;
  } catch {
    return first;
  }
}
