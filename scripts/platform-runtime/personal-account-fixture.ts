import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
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
const username = "momo_fixture";
const password = randomBytes(24).toString("base64url");
const replacementPassword = randomBytes(24).toString("base64url");
let fixtureFailure: unknown;
const cleanupFailures: unknown[] = [];

try {
  native = await createManagementGatewayFixture({ binary, identity: true });
  const gateway = createNewApiGateway({ origin: native.managementOrigin, relayOrigin: native.relayOrigin, serviceCredential: native.serviceCredential });
  let consoleOrigin: string | undefined;
  if (process.argv.includes("--console")) {
    const reservation = createServer();
    await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
    consoleOrigin = `http://127.0.0.1:${(reservation.address() as { port: number }).port}`;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  }
  const f = platform = await startRuntimePlatformFixture({ managementGateway: gateway, gatewayRelayOrigin: native.relayOrigin, consoleOrigin });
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
  const sent = await client.sendPasswordCode(email, "register");
  assert.equal(sent.status, "email-sent", JSON.stringify(sent));
  const registrationCode = f.takeOtp(email);
  const empty = await client.register({ email, username, password, code: registrationCode });
  assert.equal(empty.status, "signed-in", JSON.stringify(empty));
  assert.equal(empty.modelsReady, false);
  assert.equal(empty.problem, "insufficient-quota");
  assert.equal(empty.user?.name, username);
  await f.pool.query('UPDATE "user" SET name = $2 WHERE id = $1', [empty.user!.id, ""]);
  const legacyNameRefreshed = await client.refresh();
  assert.equal(legacyNameRefreshed.user?.name, username);
  assert.equal(legacyNameRefreshed.user?.id, empty.user!.id);
  assert.equal(legacyNameRefreshed.wallet?.account.id, empty.wallet!.account.id);
  assert.equal((await f.pool.query('SELECT name FROM "user" WHERE id = $1', [empty.user!.id])).rows[0].name, "");
  await f.recordEvidence({ event: "legacy_empty_name_refreshed_from_native_username", unchangedIdentityAndWallet: true });
  const replayedRegistration = await f.request("/api/auth/momo-password/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, username, password, otp: registrationCode }) });
  assert.equal(replayedRegistration.status, 400, "Successful registration must consume its email proof");
  const account = empty.wallet!.account;
  const path = `/api/platform/v1/billing-accounts/${account.id}`;
  const headers = { authorization: `Bearer ${(record as { bearer: string }).bearer}` };
  const nativeLogin = async (secret: string, identifier = email) => {
    const response = await fetch(`${native!.relayOrigin}/api/user/login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: identifier, password: secret }), redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200);
    return await response.json() as { success: boolean; data?: { access_token: string; user: { id: number; email: string; username: string; display_name: string; quota: number } } };
  };
  const identityResponse = await fetch(`${native.managementOrigin}/internal/momo/v1/accounts/${account.id}/identity`, {
    headers: { authorization: `Bearer ${native.serviceCredential}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  assert.equal(identityResponse.status, 200);
  const nativeIdentity = await identityResponse.json() as { wallet_id: string; email: string; username: string };
  const nativeSignedIn = await nativeLogin(password);
  assert.equal(nativeSignedIn.success, true);
  assert.equal(String(nativeSignedIn.data!.user.id), nativeIdentity.wallet_id);
  assert.equal(nativeSignedIn.data!.user.email, email);
  assert.equal(nativeIdentity.username, username);
  assert.equal(nativeSignedIn.data!.user.username, username);
  assert.equal(nativeSignedIn.data!.user.display_name, username);
  const byUsername = await nativeLogin(password, username);
  assert.equal(byUsername.success, true);
  assert.equal(byUsername.data!.user.id, nativeSignedIn.data!.user.id);
  assert.equal(nativeSignedIn.data!.user.quota, 0);
  await native.fundWallet(account.id);
  const signedIn = await client.refresh();
  assert.equal(signedIn.status, "signed-in", JSON.stringify(signedIn));
  assert.equal(signedIn.modelsReady, true, JSON.stringify(signedIn));
  assert.equal(signedIn.user?.email, email);
  assert.equal(signedIn.wallet?.account.id, account.id);
  assert.ok(signedIn.models.includes(native.modelId));
  assert.ok(connection);
  const capability = connection as MomoPersonalConnection;
  const repairedUsername = "RepairedFixture";
  const renamed = await client.renameUsername(repairedUsername, password);
  assert.equal(renamed.status, "signed-in", JSON.stringify(renamed));
  assert.equal(renamed.user?.name, repairedUsername);
  assert.equal(renamed.user?.id, signedIn.user?.id);
  assert.equal(renamed.wallet?.account.id, account.id);
  assert.deepEqual(renamed.wallet?.quota, signedIn.wallet?.quota);
  assert.deepEqual(connection, capability, "Renaming must preserve the existing model credential");
  const renamedNative = await nativeLogin(password, repairedUsername);
  assert.equal(renamedNative.success, true);
  assert.equal(renamedNative.data!.user.id, nativeSignedIn.data!.user.id);
  assert.equal(renamedNative.data!.user.display_name, repairedUsername);
  assert.equal((await nativeLogin(password, username)).success, false, "Old username must not remain a login alias");
  const previousNativeSession = await fetch(`${native.relayOrigin}/api/user/self`, {
    headers: { authorization: `Bearer ${nativeSignedIn.data!.access_token}` }, signal: AbortSignal.timeout(10_000),
  });
  assert.equal(previousNativeSession.status, 200, "Renaming must not revoke existing native sessions");
  const renamedPlatformSession = await f.request("/api/platform/v1/session", { headers });
  assert.equal((await renamedPlatformSession.json() as { user: { name: string } }).user.name, repairedUsername);
  assert.equal((await f.pool.query('SELECT name FROM "user" WHERE id = $1', [signedIn.user!.id])).rows[0].name, repairedUsername);
  await f.recordEvidence({ event: "personal_username_repair_synced", sameUserAndWallet: true, modelCredentialPreserved: true, nativeSessionPreserved: true });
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
  const passwordSignedIn = await client.signIn(email, password);
  assert.equal(passwordSignedIn.status, "signed-in");
  assert.equal(passwordSignedIn.wallet?.account.id, account.id);
  assert.deepEqual(passwordSignedIn.wallet?.quota, wallet.quota);
  assert.equal(JSON.stringify(record).includes(password), false);
  const resetCapability = connection as MomoPersonalConnection | null;
  assert.ok(resetCapability);
  const oldDesktopBearer = (record as { bearer: string }).bearer;
  const platformPasswordSession = await f.request("/api/auth/momo-password/sign-in", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }),
  });
  assert.equal(platformPasswordSession.status, 200);
  const oldBearer = platformPasswordSession.headers.get("set-auth-token");
  assert.ok(oldBearer);
  const resetSent = await f.request("/api/auth/momo-password/send-code", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, purpose: "reset" }) });
  assert.equal(resetSent.status, 200);
  const resetCode = f.takeOtp(email);
  const reset = await f.request("/api/auth/momo-password/reset", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: replacementPassword, otp: resetCode }) });
  assert.equal(reset.status, 200);
  const replayedReset = await f.request("/api/auth/momo-password/reset", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: replacementPassword, otp: resetCode }) });
  assert.equal(replayedReset.status, 400, "Successful password reset must consume its email proof");
  const oldPlatformSession = await f.request("/api/platform/v1/session", { headers: { authorization: `Bearer ${oldBearer}` } });
  assert.equal(oldPlatformSession.status, 401);
  const oldDesktopSession = await f.request("/api/platform/v1/session", { headers: { authorization: `Bearer ${oldDesktopBearer}` } });
  assert.equal(oldDesktopSession.status, 401);
  const resetKeyDenied = await fetch(`${native.relayOrigin}/v1/chat/completions`, { method: "POST", redirect: "error",
    headers: { authorization: `Bearer ${resetCapability.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: native.modelId, messages: [{ role: "user", content: "synthetic request" }], max_tokens: 32 }), signal: AbortSignal.timeout(10_000) });
  assert.equal(resetKeyDenied.status, 401);
  const expiredDesktop = await client.refresh();
  assert.equal(expiredDesktop.modelsReady, false);
  assert.equal(connection, null);
  assert.equal((await nativeLogin(password)).success, false);
  const nativeResetLogin = await nativeLogin(replacementPassword);
  assert.equal(nativeResetLogin.success, true);
  assert.equal(String(nativeResetLogin.data!.user.id), nativeIdentity.wallet_id);
  assert.equal(String(nativeResetLogin.data!.user.quota), wallet.quota.remaining);
  const afterReset = await client.signIn(email, replacementPassword);
  assert.equal(afterReset.status, "signed-in", JSON.stringify(afterReset));
  assert.equal(afterReset.wallet?.account.id, account.id);
  assert.deepEqual(afterReset.wallet?.quota, wallet.quota);
  const revokedNative = await fetch(`${native.relayOrigin}/api/user/self`, {
    headers: { authorization: `Bearer ${nativeSignedIn.data!.access_token}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  assert.equal(revokedNative.status, 401);
  await client.signOut();
  await f.recordEvidence({ event: "personal_password_identity_reset_passed", nativeUserId: nativeIdentity.wallet_id, email,
    sameNativeWallet: true, passwordPersisted: false, oldPlatformSessionStatus: oldPlatformSession.status, oldNativeSessionStatus: revokedNative.status,
    oldDesktopSessionStatus: oldDesktopSession.status, oldDesktopKeyStatus: resetKeyDenied.status, desktopPasswordRecovery: afterReset.modelsReady });
  let consoleResult;
  if (consoleOrigin) {
    const { runPasswordConsole } = await import("../platform-console/password-browser-fixture.mjs");
    consoleResult = await runPasswordConsole({ platformOrigin: f.platformOrigin, consoleOrigin, email, password: replacementPassword,
      accountId: account.id, remaining: wallet.quota.remaining, takeOtp: f.takeOtp, evidenceDirectory: f.evidenceDirectory });
    await f.recordEvidence({ event: "personal_console_password_flow_passed", consoleResult });
  }
  let desktop;
  if (process.argv.includes("--ui")) {
    const { runMomoAccountUi } = await import("../verify-momo-account.mjs");
    desktop = await runMomoAccountUi({ platformOrigin: f.platformOrigin, relayOrigin: native.relayOrigin,
      takeOtp: (address: string) => f.takeOtp(address), fundWallet: (id: string) => native!.fundWallet(id), model: native.modelId,
      electronBinary: process.env.MOMO_FIXTURE_ELECTRON });
    await f.recordEvidence({ event: "personal_desktop_flow_passed", desktop });
  }
  await writeFile(join(f.evidenceDirectory, "result.json"), JSON.stringify({ passed: true, binarySha256, gatewayEvidence: native.evidence, platformEvidence: f.evidenceDirectory, models: refreshed.models, remaining: wallet.quota.remaining, used: wallet.quota.used, desktop, console: consoleResult }, null, 2), { mode: 0o600 });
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
