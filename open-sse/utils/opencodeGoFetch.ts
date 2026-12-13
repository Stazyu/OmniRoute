import {
  OpencodeGoBridgeError,
  hasExplicitOpencodeGoBinaryOverrideForTest,
  hasOpencodeGoBridge,
  sendViaOpencodeGoBridge,
  type OpencodeGoBridgeLike,
  type OpencodeGoTargetMeta,
} from "./opencodeGoTlsClient.ts";
import { sanitizeHeaderValues } from "./headerSanitize.ts";
import { isRelayType } from "./proxyDispatcher.ts";
import {
  getActiveProxyContext,
  isDirectFetchContext,
  resolveProxyForRequest,
} from "./proxyFetch.ts";

const SUPPORTED_GO_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);

export type OpencodeFetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface OpencodeGoFetchOptions {
  fallbackFetch: OpencodeFetchLike;
  bridgeOverride?: OpencodeGoBridgeLike | null;
}

function isGoSupportedProxyUrl(proxyUrl: string): boolean {
  try {
    const parsed = new URL(proxyUrl);
    return SUPPORTED_GO_PROXY_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

function isOpencodeGoTlsDisabled(): boolean {
  const plain = (process.env.OPENCODE_PLAIN_HTTP || "").trim().toLowerCase();
  if (plain === "1" || plain === "true") return true;
  const goTls = (process.env.OPENCODE_GO_TLS || "").trim().toLowerCase();
  return goTls === "0" || goTls === "false" || goTls === "off";
}

function isRelayConfigured(): boolean {
  return Boolean((process.env.OPENCODE_FREE_TIER_RELAY_URL || "").trim());
}

function isOpencodeGoTlsForceEnabled(): boolean {
  const goTls = (process.env.OPENCODE_GO_TLS || "").trim().toLowerCase();
  return goTls === "1" || goTls === "true" || goTls === "on";
}

function isUnderTestRunner(): boolean {
  return Boolean(
    process.env.NODE_TEST_CONTEXT || process.env.VITEST || process.env.NODE_ENV === "test"
  );
}

/**
 * Whether a gated OpenCode free-tier request should dial through the Go stealth
 * TLS sidecar (Bun/BoringSSL ClientHello + H2 + header order).
 *
 * Skips when:
 * - targeting a non-HTTPS URL (local mock servers / unit tests),
 * - an external Bun relay is configured (OPENCODE_FREE_TIER_RELAY_URL),
 * - OPENCODE_PLAIN_HTTP=1 or OPENCODE_GO_TLS=0,
 * - running under a test runner unless explicitly opted in via bridgeOverride,
 *   setOpencodeGoBinaryPathForTest, or OPENCODE_GO_TLS=1 (so unit tests that
 *   stub globalThis.fetch never dial live upstream through a local binary),
 * - no Go sidecar binary (or test bridge override) is available.
 */
export function shouldUseOpencodeGoTls(
  url: string,
  bridgeOverride?: OpencodeGoBridgeLike | null
): boolean {
  if (!url.startsWith("https://")) return false;
  if (isOpencodeGoTlsDisabled() || isRelayConfigured()) return false;
  if (
    isUnderTestRunner() &&
    !bridgeOverride &&
    !hasExplicitOpencodeGoBinaryOverrideForTest() &&
    !isOpencodeGoTlsForceEnabled()
  ) {
    return false;
  }
  return Boolean(bridgeOverride || hasOpencodeGoBridge());
}

function collectHeaderPairs(cleanHeaders: HeadersInit): [string, string][] {
  const rawPairs: [string, string][] = [];
  if (cleanHeaders instanceof Headers) {
    cleanHeaders.forEach((value, key) => {
      rawPairs.push([key, value]);
    });
  } else if (Array.isArray(cleanHeaders)) {
    for (const entry of cleanHeaders) {
      if (Array.isArray(entry) && entry.length >= 2) {
        rawPairs.push([String(entry[0]), String(entry[1])]);
      }
    }
  } else if (typeof cleanHeaders === "object") {
    for (const [key, value] of Object.entries(cleanHeaders)) {
      if (value !== undefined) rawPairs.push([key, String(value)]);
    }
  }
  return rawPairs;
}

async function serializeBody(body: BodyInit | null | undefined): Promise<{
  bytes: Uint8Array | null;
  supported: boolean;
}> {
  if (body === undefined || body === null) return { bytes: null, supported: true };
  if (typeof body === "string") return { bytes: Buffer.from(body, "utf8"), supported: true };
  if (body instanceof ArrayBuffer) return { bytes: new Uint8Array(body), supported: true };
  if (ArrayBuffer.isView(body)) {
    return {
      bytes: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      supported: true,
    };
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return { bytes: new Uint8Array(await body.arrayBuffer()), supported: true };
  }
  return { bytes: null, supported: false };
}

function resolveGoProxyUrl(targetUrl: string): { proxyUrl?: string; unsupported: boolean } {
  if (isDirectFetchContext()) return { unsupported: false };
  const active = getActiveProxyContext() as { type?: string } | undefined;
  if (active && typeof active === "object" && isRelayType(active.type)) {
    return { unsupported: true };
  }
  try {
    const resolved = resolveProxyForRequest(targetUrl);
    if (!resolved?.proxyUrl) return { unsupported: false };
    if (!isGoSupportedProxyUrl(resolved.proxyUrl)) return { unsupported: true };
    return { proxyUrl: resolved.proxyUrl, unsupported: false };
  } catch {
    return { unsupported: false };
  }
}

/**
 * Dispatch an OpenCode free-tier request via the Go Bun/BoringSSL stealth TLS
 * sidecar when eligible, falling back transparently to `fallbackFetch`.
 */
export async function opencodeGoFetch(
  url: string,
  init: RequestInit,
  options: OpencodeGoFetchOptions
): Promise<Response> {
  if (!shouldUseOpencodeGoTls(url, options.bridgeOverride)) {
    return options.fallbackFetch(url, init);
  }
  const proxyInfo = resolveGoProxyUrl(url);
  if (proxyInfo.unsupported) {
    return options.fallbackFetch(url, init);
  }
  const serialized = await serializeBody(init.body);
  if (!serialized.supported) {
    return options.fallbackFetch(url, init);
  }

  const headers = init.headers ? collectHeaderPairs(sanitizeHeaderValues(init.headers)) : [];
  const meta: OpencodeGoTargetMeta = {
    url,
    method: (init.method || "POST").toUpperCase(),
    headers,
    ...(proxyInfo.proxyUrl ? { proxyUrl: proxyInfo.proxyUrl } : {}),
  };

  try {
    const response = options.bridgeOverride
      ? await options.bridgeOverride.send(meta, serialized.bytes, init.signal)
      : await sendViaOpencodeGoBridge(meta, serialized.bytes, init.signal);
    if (response) return response;
    return options.fallbackFetch(url, init);
  } catch (err) {
    if (err instanceof OpencodeGoBridgeError && err.isBridgeUnavailable) {
      return options.fallbackFetch(url, init);
    }
    throw err;
  }
}
