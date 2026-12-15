import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cc-acp-val-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const { createProviderSchema, validateProviderApiKeySchema } =
  await import("../../src/shared/validation/schemas.ts");
const { validateCommandCodeProvider, validateProviderApiKey } =
  await import("../../src/lib/providers/validation.ts");
const { testCommandCodeAcpConnection } =
  await import("../../src/app/api/providers/[id]/test/commandCodeAcpHealth.ts");
const { buildInferenceEnvCredentials } = await import("../../src/lib/providers/envApiKey.ts");
const { __setCommandCodeAcpHealthProbeForTesting } =
  await import("../../open-sse/services/commandCodeAcpClient.ts");
const { isValidCommandCodeCliVersion, resolveCommandCodeCliVersion } =
  await import("../../open-sse/services/commandCodeTransport.ts");
const core = await import("../../src/lib/db/core.ts");

const previousTransportEnv = process.env.COMMAND_CODE_CLI_TRANSPORT;

test.afterEach(() => {
  __setCommandCodeAcpHealthProbeForTesting(null);
  if (previousTransportEnv === undefined) delete process.env.COMMAND_CODE_CLI_TRANSPORT;
  else process.env.COMMAND_CODE_CLI_TRANSPORT = previousTransportEnv;
});

test.after(() => {
  __setCommandCodeAcpHealthProbeForTesting(null);
  if (previousTransportEnv === undefined) delete process.env.COMMAND_CODE_CLI_TRANSPORT;
  else process.env.COMMAND_CODE_CLI_TRANSPORT = previousTransportEnv;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("createProviderSchema allows command-code ACP connections without an API key", () => {
  const acpNoKey = createProviderSchema.safeParse({
    provider: "command-code",
    name: "Command Code Go (ACP)",
    providerSpecificData: { transport: "acp" },
  });
  assert.equal(acpNoKey.success, true);

  const httpNoKey = createProviderSchema.safeParse({
    provider: "command-code",
    name: "Command Code HTTP",
    providerSpecificData: { transport: "http" },
  });
  assert.equal(httpNoKey.success, false);

  const badTransport = createProviderSchema.safeParse({
    provider: "command-code",
    apiKey: "cc_key",
    providerSpecificData: { transport: "ssh" },
  });
  assert.equal(badTransport.success, false);
});

test("validateProviderApiKeySchema accepts transport http or acp and rejects invalid values", () => {
  assert.equal(
    validateProviderApiKeySchema.safeParse({ provider: "command-code", transport: "acp" }).success,
    true
  );
  assert.equal(
    validateProviderApiKeySchema.safeParse({ provider: "command-code", transport: "http" }).success,
    true
  );
  assert.equal(
    validateProviderApiKeySchema.safeParse({ provider: "command-code", transport: "stdio" })
      .success,
    false
  );
});

test("validateCommandCodeProvider and validateProviderApiKey probe ACP locally and block remote spawns", async () => {
  let probeCalls = 0;
  __setCommandCodeAcpHealthProbeForTesting(async () => {
    probeCalls += 1;
    return { valid: true, error: null, version: "1.96.2", modelCount: 115 };
  });

  // Remote caller must never trigger local CLI spawn (S-01).
  const remoteRes = await validateProviderApiKey({
    provider: "command-code",
    apiKey: "",
    providerSpecificData: { transport: "acp" },
    allowLocalSpawn: false,
  });
  assert.equal(remoteRes.valid, false);
  assert.match(remoteRes.error || "", /local caller/i);
  assert.equal(probeCalls, 0);

  // Local caller succeeds without an API key.
  const localRes = await validateProviderApiKey({
    provider: "command-code",
    apiKey: "",
    providerSpecificData: { transport: "acp" },
    allowLocalSpawn: true,
  });
  assert.deepEqual(localRes, { valid: true, error: null, method: "command_code_acp" });
  assert.equal(probeCalls, 1);

  // Failed probe surfaces the actionable CLI error.
  __setCommandCodeAcpHealthProbeForTesting(async () => ({
    valid: false,
    error: "Command Code CLI is not authenticated. Run `cmdc login` on this host.",
  }));
  const failed = await validateCommandCodeProvider({
    apiKey: "",
    providerSpecificData: { transport: "acp" },
    allowLocalSpawn: true,
  });
  assert.equal(failed.valid, false);
  assert.match(failed.error || "", /cmdc login/i);
});

test("testCommandCodeAcpConnection skips non-ACP connections, guards remote callers, and probes local ACP", async () => {
  const ignored = await testCommandCodeAcpConnection({
    id: "c1",
    provider: "command-code",
    providerSpecificData: { transport: "http" },
  });
  assert.equal(ignored, null);

  let probeCalls = 0;
  __setCommandCodeAcpHealthProbeForTesting(async () => {
    probeCalls += 1;
    return { valid: true, error: null, version: "1.96.2", modelCount: 115 };
  });

  const remote = await testCommandCodeAcpConnection(
    { id: "c2", provider: "command-code", providerSpecificData: { transport: "acp" } },
    { allowLocalSpawn: false }
  );
  assert.ok(remote);
  assert.equal(remote.valid, false);
  assert.equal(remote.skipped, true);
  assert.equal(probeCalls, 0);

  const local = await testCommandCodeAcpConnection(
    { id: "c2", provider: "command-code", providerSpecificData: { transport: "acp" } },
    { allowLocalSpawn: true }
  );
  assert.ok(local);
  assert.equal(local.valid, true);
  assert.equal(local.error, null);
  assert.equal(probeCalls, 1);
});

test("buildInferenceEnvCredentials exposes headless command-code ACP when COMMAND_CODE_CLI_TRANSPORT=acp", () => {
  delete process.env.COMMAND_CODE_CLI_TRANSPORT;
  assert.equal(buildInferenceEnvCredentials("command-code"), null);

  process.env.COMMAND_CODE_CLI_TRANSPORT = "acp";
  const creds = buildInferenceEnvCredentials("cmd");
  assert.ok(creds);
  assert.equal(creds.provider, "command-code");
  assert.equal(creds.connectionId, "env:COMMAND_CODE_CLI_TRANSPORT");
  assert.deepEqual(creds.providerSpecificData, { transport: "acp" });

  // Respects forcedConnectionId / excludedConnectionIds.
  assert.equal(
    buildInferenceEnvCredentials("command-code", {
      excludedConnectionIds: ["env:COMMAND_CODE_CLI_TRANSPORT"],
    }),
    null
  );
});

test("validateCommandCodeProvider and testCommandCodeAcpConnection forward Dashboard apiKey to ACP health probe", async () => {
  const seenKeys: Array<string | undefined> = [];
  __setCommandCodeAcpHealthProbeForTesting(async (opts) => {
    seenKeys.push(opts?.apiKey);
    return { valid: true, error: null, version: "1.96.2", modelCount: 115 };
  });

  const valRes = await validateCommandCodeProvider({
    apiKey: "cc_go_dashboard_key",
    providerSpecificData: { transport: "acp" },
    allowLocalSpawn: true,
  });
  assert.equal(valRes.valid, true);

  const testRes = await testCommandCodeAcpConnection(
    {
      id: "conn-1",
      provider: "command-code",
      apiKey: "cc_go_connection_key",
      providerSpecificData: { transport: "acp" },
    },
    { allowLocalSpawn: true }
  );
  assert.equal(testRes?.valid, true);
  assert.deepEqual(seenKeys, ["cc_go_dashboard_key", "cc_go_connection_key"]);
});

test("resolveCommandCodeCliVersion validates latest, next, and semver tags while rejecting unsafe input", () => {
  assert.equal(resolveCommandCodeCliVersion({}), null);
  assert.equal(resolveCommandCodeCliVersion({ COMMAND_CODE_CLI_VERSION: "latest" }), "latest");
  assert.equal(resolveCommandCodeCliVersion({ COMMAND_CODE_CLI_VERSION: "next" }), "next");
  assert.equal(resolveCommandCodeCliVersion({ COMMAND_CODE_CLI_VERSION: "1.96.2" }), "1.96.2");
  assert.equal(
    resolveCommandCodeCliVersion({ COMMAND_CODE_CLI_VERSION: "1.97.0-beta.1" }),
    "1.97.0-beta.1"
  );
  assert.equal(isValidCommandCodeCliVersion("1.96.2; rm -rf /"), false);
  assert.equal(
    resolveCommandCodeCliVersion({ COMMAND_CODE_CLI_VERSION: "file:../evil" }),
    null
  );
});

test("Dockerfile opt-in OMNIROUTE_INSTALL_CMDC defaults to latest with env override and fork-ci-ghcr enables it", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const dockerfile = fs.readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");
  const forkCi = fs.readFileSync(
    path.join(repoRoot, ".github/workflows/fork-ci-ghcr.yml"),
    "utf8"
  );
  assert.match(dockerfile, /ARG OMNIROUTE_INSTALL_CMDC=0/);
  assert.match(dockerfile, /ARG OMNIROUTE_CMDC_VERSION=latest/);
  assert.match(
    dockerfile,
    /npm install -g --ignore-scripts --no-audit --no-fund "command-code@\$\{OMNIROUTE_CMDC_VERSION\}"/
  );
  assert.match(dockerfile, /\/home\/node\/\.commandcode/);
  assert.match(forkCi, /OMNIROUTE_INSTALL_CMDC=1/);
  assert.match(forkCi, /OMNIROUTE_CMDC_VERSION=/);
});

test("COMMAND_CODE_CLI_TRANSPORT toggles Go-plan key validation between HTTP /v1/generate and ACP", async () => {
  const prevFetch = globalThis.fetch;
  const httpUrls: string[] = [];
  let acpProbeCalls = 0;

  __setCommandCodeAcpHealthProbeForTesting(async () => {
    acpProbeCalls += 1;
    return { valid: true, error: null, version: "1.96.2", modelCount: 115 };
  });

  globalThis.fetch = async (url) => {
    const urlStr = String(url);
    httpUrls.push(urlStr);
    if (urlStr.includes("/provider/v1/chat/completions")) {
      return new Response(JSON.stringify({ error: { code: "upgrade_required" } }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (urlStr.includes("/v1/generate")) {
      return new Response("ok", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  try {
    process.env.COMMAND_CODE_CLI_TRANSPORT = "http";
    const httpValidation = await validateCommandCodeProvider({ apiKey: "cc_go_plan_key" });
    assert.deepEqual(httpValidation, {
      valid: true,
      error: null,
      method: "command_code_generate",
    });
    assert.equal(acpProbeCalls, 0);
    assert.equal(httpUrls.length, 2);
    assert.ok(httpUrls[1].includes("/v1/generate"));

    httpUrls.length = 0;
    process.env.COMMAND_CODE_CLI_TRANSPORT = "acp";
    const acpValidation = await validateCommandCodeProvider({
      apiKey: "cc_go_plan_key",
      allowLocalSpawn: true,
    });
    assert.deepEqual(acpValidation, {
      valid: true,
      error: null,
      method: "command_code_acp",
    });
    assert.equal(acpProbeCalls, 1);
    assert.equal(httpUrls.length, 0);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
