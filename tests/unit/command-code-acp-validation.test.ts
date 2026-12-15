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
  await import("../../open-sse/executors/commandCode/acpClient.ts");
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
