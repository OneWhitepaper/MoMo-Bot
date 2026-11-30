import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BillingAccountState, BillingUsagePage } from "../../packages/platform-contracts/src/index.ts";
import type { MomoPersonalConnection } from "../../shared/momo-account.ts";

const binary = process.argv[2];
if (!binary || !isAbsolute(binary)) throw new Error("Supply the absolute path to an accepted native gateway fixture binary.");
const binarySha256 = createHash("sha256").update(await readFile(binary)).digest("hex");
const home = await mkdtemp(join(tmpdir(), "momo-personal-account-home-"));
await mkdir(join(home, "data"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.OMB_DATA_DIR = join(home, "data");
process.env.OMB_DISABLE_MODEL_MANIFEST_FETCH = "1";

const { createManagementGatewayFixture } = await import("../platform-gateway/management-fixture.mjs");
const { createNewApiGateway } = await import("../../apps/platform/src/new-api-gateway.ts");
const { startRuntimePlatformFixture } = await import("../../apps/platform/test/runtime-fixture.ts");
const { createMomoAccountClient } = await import("../../electron/momo-account.mjs");
const { PersonalDesktopModels, personalDesktopInstanceId } = await import("../../server/personal-desktop-models.ts");
const { ProviderRegistry } = await import("../../server/harness/registry.ts");
const { OpenAICompatDriver } = await import("../../server/drivers/openai-compat.ts");

let native: Awaited<ReturnType<typeof createManagementGatewayFixture>> | undefined;
let platform: Awaited<ReturnType<typeof startRuntimePlatformFixture>> | undefined;
let client: ReturnType<typeof createMomoAccountClient> | undefined;
const registry = new ProviderRegistry([OpenAICompatDriver], { npmAvailable: () => false });
const models = new PersonalDesktopModels({ registry });
let record: unknown = null, connection: MomoPersonalConnection | null = null;
const email = "desktop-owner@example.test";
let fixtureFailure: unknown;
const cleanupFailures: unknown[] = [];

try {
  native = await createManagementGatewayFixture({ binary });
  const gateway = createNewApiGateway({ origin: native.managementOrigin, serviceCredential: native.serviceCredential });
  const f = platform = await startRuntimePlatformFixture({ managementGateway: gateway, gatewayRelayOrigin: native.relayOrigin });
  await f.recordEvidence({ event: "personal_gateway_started", binarySha256, gatewayEvidence: native.evidence, home });
  if (process.argv.includes("--interactive")) {
    const { runMomoAccountUi } = await import("../verify-momo-account.mjs");
    const desktop = await runMomoAccountUi({ platformOrigin: f.platformOrigin, relayOrigin: native.relayOrigin,
      takeOtp: (address: string) => f.takeOtp(address), fundWallet: (id: string) => native!.fundWallet(id), model: native.modelId,
      electronBinary: process.env.MOMO_FIXTURE_ELECTRON, interactive: true });
    await f.recordEvidence({ event: "personal_desktop_interactive_closed", desktop });
    await writeFile(join(f.evidenceDirectory, "result.json"), JSON.stringify({ mode: "interactive", outcome: "closed", binarySha256, gatewayEvidence: native.evidence, platformEvidence: f.evidenceDirectory, desktop }, null, 2), { mode: 0o600 });
    process.stdout.write(`Personal account interactive demo closed; evidence: ${f.evidenceDirectory}\n`);
  } else {
  client = createMomoAccountClient({ origin: f.platformOrigin, relayOrigin: native.relayOrigin,
    store: { read: async () => structuredClone(record), write: async value => { record = structuredClone(value); } },
    applyConnection: async value => { await models.apply(value); connection = value; },
    fetchImpl: async (url, init) => { const response = await fetch(url, init); await f.recordEvidence({ event: "personal_client_http", path: new URL(String(url)).pathname, status: response.status }); return response; },
  });
  const sent = await client.sendCode(email);
  assert.equal(sent.status, "email-sent", JSON.stringify(sent));
  const empty = await client.verify(f.takeOtp(email));
  assert.equal(empty.status, "signed-in", JSON.stringify(empty));
  assert.equal(empty.modelsReady, false);
  const account = empty.wallet!.account;
  const path = `/api/platform/v1/billing-accounts/${account.id}`;
  const headers = { authorization: `Bearer ${(record as { bearer: string }).bearer}` };
  await native.fundWallet(account.id);
  const signedIn = await client.refresh();
  assert.equal(signedIn.status, "signed-in", JSON.stringify(signedIn));
  assert.equal(signedIn.modelsReady, true, JSON.stringify(signedIn));
  assert.equal(signedIn.user?.email, email);
  assert.equal(signedIn.wallet?.account.id, account.id);
  assert.ok(signedIn.models.includes(native.modelId));
  assert.ok(connection);
  const capability = connection as MomoPersonalConnection;
  const instance = registry.get(personalDesktopInstanceId(capability));
  assert.ok(instance?.generateText);
  const before = signedIn.wallet!.quota!;
  assert.equal(await instance.generateText("synthetic request", { model: native.modelId }), "synthetic response");
  let wallet: BillingAccountState | undefined, usage: BillingUsagePage | undefined;
  for (let i = 0; i < 50; i++) {
    await delay(100);
    wallet = await (await f.request(path, { headers })).json() as BillingAccountState;
    usage = await (await f.request(`${path}/usage`, { headers })).json() as BillingUsagePage;
    if (usage.items.length && BigInt(wallet.quota!.used) > BigInt(before.used)) break;
  }
  assert.ok(wallet?.quota && BigInt(wallet.quota.remaining) < BigInt(before.remaining));
  assert.ok(usage?.items.some(item => item.model === native!.modelId && BigInt(item.quota) > 0n));
  const refreshed = await client.refresh();
  assert.equal(refreshed.modelsReady, true);
  assert.deepEqual(refreshed.wallet?.quota, wallet.quota);
  const publicState = JSON.stringify(refreshed);
  assert.equal(publicState.includes(capability.apiKey), false);
  const config = await readFile(join(home, "data", "config.json"), "utf8").catch(() => "");
  assert.equal(config.includes(capability.apiKey), false);
  await f.recordEvidence({ event: "personal_login_call_settlement_passed", userId: capability.userId, accountId: account.id,
    models: refreshed.models, quotaBefore: before, quotaAfter: refreshed.wallet!.quota, usage: usage!.items,
    credentialStorage: "in-memory test adapter; OS storage is not qualified" });
  const signedOut = await client.signOut();
  assert.equal(signedOut.status, "signed-out");
  assert.equal(signedOut.modelsReady, false);
  assert.equal(registry.get(instance.instanceId), null);
  assert.equal(record, null);
  await assert.rejects(() => instance.generateText!("synthetic request", { model: native!.modelId }), /unavailable/);
  const denied = await fetch(`${native.relayOrigin}/v1/chat/completions`, { method: "POST", redirect: "error",
    headers: { authorization: `Bearer ${capability.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: native.modelId, messages: [{ role: "user", content: "synthetic request" }], max_tokens: 32 }), signal: AbortSignal.timeout(10_000) });
  assert.equal(denied.status, 401);
  assert.equal(native.upstreamCalls().length, 1);
  await f.recordEvidence({ event: "personal_logout_revocation_passed", accountId: account.id, nativeKeyStatus: denied.status });
  let desktop;
  if (process.argv.includes("--ui")) {
    const { runMomoAccountUi } = await import("../verify-momo-account.mjs");
    desktop = await runMomoAccountUi({ platformOrigin: f.platformOrigin, relayOrigin: native.relayOrigin,
      takeOtp: (address: string) => f.takeOtp(address), fundWallet: (id: string) => native!.fundWallet(id), model: native.modelId,
      electronBinary: process.env.MOMO_FIXTURE_ELECTRON });
    await f.recordEvidence({ event: "personal_desktop_flow_passed", desktop });
  }
  await writeFile(join(f.evidenceDirectory, "result.json"), JSON.stringify({ passed: true, binarySha256, gatewayEvidence: native.evidence, platformEvidence: f.evidenceDirectory, models: refreshed.models, remaining: wallet.quota.remaining, used: wallet.quota.used, desktop }, null, 2), { mode: 0o600 });
  process.stdout.write(`Personal account flow passed; evidence: ${f.evidenceDirectory}\n`);
  }
} catch (error) {
  fixtureFailure = error;
} finally {
  for (const close of [() => client?.close(), () => models.close(), () => registry.disposeAll(), () => platform?.close(), () => native?.close(), () => rm(home, { recursive: true, force: true })]) {
    try { await close(); } catch (error) { cleanupFailures.push(error); }
  }
}
if (cleanupFailures.length) throw new AggregateError([...(fixtureFailure ? [fixtureFailure] : []), ...cleanupFailures], "Personal account fixture cleanup failed.");
if (fixtureFailure) throw fixtureFailure;
