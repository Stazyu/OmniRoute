/**
 * Per-installation OpenCode project id (`x-opencode-project`), ported from
 * 9routerx (`internal/proxy/opencode_project.go`).
 *
 * The OpenCode free-tier gate accounts quota per `x-opencode-project`: the
 * literal `"global"` bucket is shared across every gateway client and exhausts
 * first (429 FreeUsageLimitError). Deriving the id from the installation's
 * DATA_DIR (or git origin remote when inside a checkout) mirrors OpenCode CLI's
 * `Project.resolve`.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let cachedProjectId: string | null = null;

function sha1Hex(input: string): string {
  return createHash("sha1").update(input, "utf8").digest("hex");
}

function directoryProjectId(dir: string): string {
  return sha1Hex(`directory:${dir}`);
}

const REMOTE_ORIGIN_RE = /^\[remote "origin"\][^\[]*?^\s*url\s*=\s*(.+)$/m;
const SCP_LIKE_REMOTE_RE = /^([^@/:]+@)?([^/:]+):(.+)$/;

/**
 * Normalize a git remote URL to `<lower-host>/<path>` without leading/trailing
 * slashes or `.git` suffix (returning `""` for `file:` or unparseable URLs).
 */
export function normalizeGitRemoteUrl(raw: string): string {
  const input = raw.trim();
  if (!input) return "";

  let host = "";
  let remotePath = "";

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input) || input.startsWith("file:")) {
    try {
      const parsed = new URL(input);
      if (parsed.protocol === "file:") return "";
      host = parsed.hostname;
      remotePath = parsed.pathname;
    } catch {
      return "";
    }
  } else {
    const match = SCP_LIKE_REMOTE_RE.exec(input);
    if (!match) return "";
    host = match[2] ?? "";
    remotePath = match[3] ?? "";
  }

  let cleaned = remotePath.replace(/^\/+/, "").replace(/\/+$/, "");
  if (cleaned.endsWith(".git")) cleaned = cleaned.slice(0, -4);
  cleaned = cleaned.replace(/\/+$/, "");
  if (!host || !cleaned) return "";
  return `${host.toLowerCase()}/${cleaned}`;
}

function extractOriginRemoteUrl(configText: string): string {
  const match = REMOTE_ORIGIN_RE.exec(configText);
  return match?.[1]?.trim() ?? "";
}

function readCachedGitProjectId(commonDir: string): string {
  try {
    const raw = fs.readFileSync(path.join(commonDir, "opencode"), "utf8").trim();
    if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return "";
    return raw;
  } catch {
    return "";
  }
}

function resolveGitCommonDir(markerPath: string): string {
  try {
    const line = fs.readFileSync(markerPath, "utf8").trim();
    if (!line.startsWith("gitdir:")) return path.dirname(markerPath);
    const rawGitDir = line.slice("gitdir:".length).trim();
    if (!rawGitDir) return path.dirname(markerPath);
    const gitDir = path.isAbsolute(rawGitDir)
      ? path.resolve(rawGitDir)
      : path.resolve(path.dirname(markerPath), rawGitDir);
    try {
      const rel = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
      if (rel) {
        return path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(gitDir, rel);
      }
    } catch {
      // No commondir pointer: gitDir itself is the common dir.
    }
    return gitDir;
  } catch {
    return path.dirname(markerPath);
  }
}

function resolveGitProjectId(startDir: string): string {
  let dir = startDir;
  for (let depth = 0; depth < 64; depth++) {
    const marker = path.join(dir, ".git");
    try {
      const stat = fs.statSync(marker);
      const commonDir = stat.isDirectory() ? marker : resolveGitCommonDir(marker);
      const cached = readCachedGitProjectId(commonDir);
      if (cached) return cached;
      try {
        const configText = fs.readFileSync(path.join(commonDir, "config"), "utf8");
        const normalized = normalizeGitRemoteUrl(extractOriginRemoteUrl(configText));
        if (normalized) return sha1Hex(`git-remote:${normalized}`);
      } catch {
        // No readable config; fall through to repo root directory hash.
      }
      return directoryProjectId(dir);
    } catch {
      // No .git marker at this level.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return "";
    dir = parent;
  }
  return "";
}

/** Derive the OpenCode project id for `dir`, matching OpenCode CLI's `Project.resolve`. */
export function deriveOpencodeProjectIdForDir(dir: string): string {
  let resolved = path.resolve(dir);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // Non-existent or unreadable directory still hashes its absolute path deterministically.
  }
  return resolveGitProjectId(resolved) || directoryProjectId(resolved);
}

function resolveDataDirForProject(): string {
  const configured = (process.env.DATA_DIR || "").trim();
  if (configured) return configured;
  try {
    const home = os.homedir();
    if (home) return path.join(home, ".omniroute");
  } catch {
    // Fall back to cwd when home is unavailable.
  }
  return process.cwd();
}

/**
 * Return the per-installation `x-opencode-project` header value.
 * Respects `OPENCODE_PROJECT` override when set; otherwise computed once per
 * process from `DATA_DIR`.
 */
export function getOpencodeProjectId(): string {
  const override = (process.env.OPENCODE_PROJECT || "").trim();
  if (override) return override;
  if (!cachedProjectId) {
    cachedProjectId = deriveOpencodeProjectIdForDir(resolveDataDirForProject());
  }
  return cachedProjectId;
}

/** Test seam: clear the cached installation project id. */
export function resetOpencodeProjectIdCacheForTests(): void {
  cachedProjectId = null;
}
