/**
 * Stable per-connection OpenCode descending sessions and trace headers, ported
 * from 9routerx (`internal/proxy/opencode.go` + `executor/opencode_session.go`).
 *
 * The OpenCode free tier accounts quota per upstream session: minting a fresh
 * `x-opencode-session` on every request burns through the budget and triggers
 * `429 FreeUsageLimitError`. When a client supplies no session of its own, we
 * reuse one canonical descending `ses_` session per connection (30-minute idle
 * TTL, bounded map) and rotate it conditionally on `429 FreeUsageLimitError`.
 */
import { randomBytes } from "node:crypto";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const OPENCODE_SESSION_MASK_48 = 0xffffffffffffn;
const DEFAULT_STABLE_SESSION_TTL_MS = 30 * 60 * 1000;
const STABLE_SESSION_LIMIT = 1024;

interface StableSessionEntry {
  id: string;
  lastUsed: number;
}

let stableSessionTtlMs = DEFAULT_STABLE_SESSION_TTL_MS;
const stableSessions = new Map<string, StableSessionEntry>();

function randomBase62(length: number): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += BASE62[bytes[i] % 62];
  }
  return out;
}

/**
 * Render the 12-hex descending prefix: low 48 bits of `~(timeMs * 0x1000 + counter)`.
 * Counter is pinned to 1 (low 12 bits `0xffe`, inside the gate's `0xfc0-0xfff` window).
 */
export function descendingSessionTimeHex(timeMs: number, counter = 1): string {
  const current = BigInt(Math.max(0, Math.floor(timeMs))) * 0x1000n + BigInt(counter);
  const inverted = ~current & OPENCODE_SESSION_MASK_48;
  return inverted.toString(16).padStart(12, "0");
}

/** Generate a fresh canonical OpenCode descending session id (30 chars). */
export function generateOpencodeDescendingSessionId(nowMs: number = Date.now()): string {
  return `ses_${descendingSessionTimeHex(nowMs, 1)}${randomBase62(14)}`;
}

/** Generate W3C `traceparent` and `b3` trace headers matching OpenCode CLI. */
export function generateOpencodeTraceHeaders(): { traceparent: string; b3: string } {
  const traceId = randomBytes(16).toString("hex");
  const spanId = randomBytes(8).toString("hex");
  const parentSpanId = randomBytes(8).toString("hex");
  return {
    traceparent: `00-${traceId}-${spanId}-01`,
    b3: `${traceId}-${spanId}-1-${parentSpanId}`,
  };
}

/**
 * Resolve the stable-session cache key for a free-lane request that carried no
 * client-supplied session id. Returns `null` when the client supplied its own
 * session (client sessions are never rotated by the router).
 */
export function resolveOpencodeStableSessionKey(
  connectionId: string | null | undefined,
  clientSessionId: string | null | undefined
): string | null {
  if (clientSessionId && clientSessionId.trim() !== "") return null;
  const conn = typeof connectionId === "string" ? connectionId.trim() : "";
  return conn ? `opencode:conn:${conn}` : "opencode:default";
}

/** Return (or lazily mint) one long-lived canonical descending session per key. */
export function stableOpencodeSessionId(key: string, nowMs: number = Date.now()): string {
  const effectiveKey = key || "opencode:default";
  const existing = stableSessions.get(effectiveKey);
  if (existing && nowMs - existing.lastUsed < stableSessionTtlMs) {
    existing.lastUsed = nowMs;
    return existing.id;
  }

  const id = generateOpencodeDescendingSessionId(nowMs);
  if (stableSessions.has(effectiveKey)) {
    stableSessions.delete(effectiveKey);
  }
  stableSessions.set(effectiveKey, { id, lastUsed: nowMs });

  while (stableSessions.size > STABLE_SESSION_LIMIT) {
    const oldestKey = stableSessions.keys().next().value;
    if (oldestKey === undefined) break;
    stableSessions.delete(oldestKey);
  }
  return id;
}

/**
 * Retire the stable session for `key` ONLY while it still holds `expectedId`,
 * so a rotation that loses a race never discards a freshly rotated session.
 */
export function expireStableOpencodeSession(key: string, expectedId: string): boolean {
  const existing = stableSessions.get(key);
  if (!existing || existing.id !== expectedId) return false;
  stableSessions.delete(key);
  return true;
}

/** Test seam: clear all cached stable sessions and restore default TTL. */
export function resetOpencodeStableSessionsForTests(): void {
  stableSessions.clear();
  stableSessionTtlMs = DEFAULT_STABLE_SESSION_TTL_MS;
}

/** Test seam: override idle TTL in milliseconds. */
export function setOpencodeStableSessionTtlForTests(ttlMs: number): void {
  stableSessionTtlMs = ttlMs;
}
