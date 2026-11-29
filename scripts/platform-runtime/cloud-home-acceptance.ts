import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { cloudPublic, cloudUntil, type CloudModelRelay, type CloudHomeFixture } from "./cloud-home-fixture.ts";
import { threadTitlePrompt } from "../../server/thread-title.ts";
import { stageWorkspaceBackup, stagedWorkspaceData } from "../../server/workspace-backup.ts";
import { runCloudRecovery } from "./cloud-home-recovery.ts";
import { launchVerificationServer } from "../control-omb.ts";
import { handleToolCall } from "../mcp-server.ts";
import { prepareCloudLinux, type CloudBrowserRoleReport } from "./cloud-home-linux.ts";
import { createInvitation, acceptInvitation } from "../../apps/platform/src/invitations.ts";
import { listBillingAccounts } from "../../apps/platform/src/billing-accounts.ts";
import { changeMember } from "../../apps/platform/src/organizations.ts";
import { rotateCloudHome, revokeCloudHome } from "../../apps/platform/src/cloud-home-machines.ts";
// @ts-expect-error Protocol fixtures also execute as plain JavaScript in the pinned native release container.
import { payload, events, readResult, nextToolTurn, observeRequest, cacheUsage, markers } from "../platform-gateway/upstream.mjs";

const execute = promisify(execFile), root = fileURLToPath(new URL("../../", import.meta.url));
const paths = { messages: "/anthropic/v1/messages", responses: "/openai/v1/responses", chat: "/openrouter/v1/chat/completions" } as const;
const nativePaths = { messages: "/v1/messages", responses: "/v1/responses", chat: "/v1/chat/completions" } as const;
const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
type Fixture = Omit<CloudHomeFixture, "runAcceptance">;
type Home = Fixture["home"];
type Account = Fixture["owner"];
type Protocol = keyof typeof paths;
type LinuxRole = Home["role"];
type RuntimeProvider = "openrouter" | "openai" | "anthropic";
const runtimeProtocols = { openrouter: "chat", openai: "responses", anthropic: "messages" } as const;
type LinuxBackup = Awaited<ReturnType<typeof packagedBackup>>;
type PackagedConversation = { provider: RuntimeProvider; taskId: string };
type LinuxBoundary = { protocol?: string; shell?: { safe: boolean; secretsFd: boolean; networkNamespace: string }; modelTransportInShell?: boolean;
  mcp?: Array<{ status: string; boundary?: { modelTransportInEnvironment: boolean } }> };

async function pair(f: Fixture, home: Home, account: Account) {
  await f.writeEvidence("progress.json", { phase: "pair", home: home.role, account: account.email });
  const response = await cloudUntil(async () => { const result = await f.accountRequest(`/api/platform/v1/cloud-homes/${home.machineId}/pairing`, json({}, { cookie: account.cookie })); return result.status === 503 ? false : result; }, "protected pairing readiness", 15_000);
  assert.equal(response.status, 200, "Protected account pairing"); const grant = await response.json(); assert.equal(grant.origin, home.publicOrigin);
  const exchanged = await home.call("/api/auth/pair", json({ code: grant.code, label: "Cloud acceptance", source: "fixture" })); assert.equal(exchanged.status, 200);
  const session = await exchanged.json(); assert.ok(session.token); f.secrets.push(session.token);
  const sessionFile = join(f.privateDirectory, `${home.role}-${account.userId}.session`); await writeFile(sessionFile, session.token, { mode: 0o600 });
  return { token: session.token as string, sessionFile, grant, session: session.session };
}
async function lease(_f: Fixture, home: Home) { return cloudUntil(async () => { const next = await home.self(); return next.models.status === "ready" ? next : false; }, `${home.role} ready lease`, 25_000); }
async function model(f: Fixture, home: Home, protocol: Protocol, token: string, body: unknown, signal?: AbortSignal) {
  return f.accountRequest(`/api/cloud/momo/v1/gateway/${home.machineId}${paths[protocol]}`, { ...json(body, { authorization: `Bearer ${token}`, ...(protocol === "messages" ? { "anthropic-version": "2023-06-01" } : {}) }), signal });
}
const ids = (response: Response) => { const native = response.headers.get("x-oneapi-request-id"), momo = response.headers.get("x-momo-request-id"); assert.match(native ?? "", /^[A-Za-z0-9_-]+$/u); assert.match(momo ?? "", /^[0-9a-f-]{36}$/u); return { native: native!, momo: momo! }; };
async function rows(f: Fixture, home: Home) { return (await f.gateway.listUsage(home.accountId, { limit: 100 })).items; }
async function row(f: Fixture, home: Home, requestId: string) { return cloudUntil(async () => (await rows(f, home)).find(value => value.requestId === requestId) ?? false, "native settlement"); }
async function wallet(f: Fixture, home: Home) { return { wallet: await f.gateway.readAccount(home.accountId), rows: await rows(f, home) }; }
async function nativeSuite(f: Fixture, home: Home, other: Home) {
  const before = await wallet(f, home), otherBefore = await wallet(f, other), outcomes: Record<string, unknown>[] = [];
  let current = await lease(f, home);
  for (const protocol of Object.keys(paths) as Protocol[]) {
    const path = nativePaths[protocol], make = (options = {}) => payload(path, { stream: true, ...options });
    const marked = (marker: string) => ({ ...make(), [protocol === "responses" ? "input" : "messages"]: [{ role: "user", content: marker }] });
    async function complete(body: Record<string, unknown>, label: string, withTools = false, paused = false) {
      await f.writeEvidence("progress.json", { phase: "native", home: home.role, protocol, label });
      const attempts = f.native.upstreamCalls().length, response = await model(f, home, protocol, current.models.token, body); assert.equal(response.status, 200, label);
      const requestIds = ids(response), reader = response.body!.getReader(), first = await reader.read(); assert.ok(first.value?.length);
      if (paused) { assert.equal(f.native.upstreamCalls().at(-1)?.finished, false); assert.equal(f.native.releasePausedStreams(), 1); }
      let text = new TextDecoder().decode(first.value); for (;;) { const part = await reader.read(); if (part.done) break; text += new TextDecoder().decode(part.value); }
      assert.ok(events(text).length > 1); readResult(path, text, true, withTools);
      const observed = f.native.upstreamCalls().at(-1)!; assert.equal(observed.path, path); assert.deepEqual(observed.semantic, observeRequest(path, body));
      const usage = await row(f, home, requestIds.native); assert.ok(BigInt(usage.quota) > 0n);
      outcomes.push({ protocol, label, ids: requestIds, quota: usage.quota, promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, attempts: f.native.upstreamCalls().length - attempts, semantic: observed.semantic });
      return { text, usage, requestIds };
    }
    const initialCalls = f.native.upstreamCalls().length;
    await complete(make(), "no-failover"); assert.equal(f.native.upstreamCalls().length - initialCalls, 1);
    await complete(make({ long: true }), "long-context");
    let toolBody = make({ tools: true });
    for (let index = 0; index < 2; index++) { const reply = await complete(toolBody, `tool-call-${index + 1}`, true); toolBody = { ...toolBody, ...nextToolTurn(path, toolBody, reply.text, `synthetic tool output ${index + 1}`) }; }
    delete toolBody.tools; await complete(toolBody, "tool-results");
    assert.equal(cacheUsage(path, (await complete(marked(markers.cache), "cache")).text), 4);
    await complete(marked(markers.pause), "continuous-stream", false, true);
    const cancel = new AbortController(), response = await model(f, home, protocol, current.models.token, marked(markers.cancel), cancel.signal);
    assert.equal(response.status, 200); const requestIds = ids(response), reader = response.body!.getReader(); assert.ok((await reader.read()).value?.length);
    const cancelAt = performance.now(); await reader.cancel(); cancel.abort();
    await cloudUntil(async () => f.native.upstreamCalls().at(-1)?.closed === true, "upstream socket cancellation", 5000);
    assert.equal(f.native.upstreamCalls().at(-1)?.finished, false); const partial = await row(f, home, requestIds.native); assert.ok(BigInt(partial.quota) > 0n);
    outcomes.push({ protocol, label: "cancel", ids: requestIds, upstreamClosed: true, closeMs: Math.round(performance.now() - cancelAt), partialDebit: partial.quota });
    await f.native.setNativeFailover(true);
    try {
      const start = f.native.upstreamCalls().length; const answer = await complete(marked(markers.failover), "native-channel-failover");
      assert.deepEqual(f.native.upstreamCalls().slice(start).map(value => ({ channel: value.channel, status: value.status })), [{ channel: "primary", status: 503 }, { channel: "backup", status: 200 }]);
      assert.equal((await rows(f, home)).filter(value => value.requestId === answer.requestIds.native).length, 1);
    } finally { await f.native.setNativeFailover(false); }
    current = await lease(f, home);
  }
  const after = await wallet(f, home), otherAfter = await wallet(f, other);
  const newRows = after.rows.filter(value => !before.rows.some(prior => prior.requestId === value.requestId));
  const debit = newRows.reduce((sum, value) => sum + BigInt(value.quota), 0n);
  assert.equal(BigInt(before.wallet.quota) - BigInt(after.wallet.quota), debit); assert.ok(debit > 0n); assert.deepEqual(otherAfter, otherBefore);
  await f.writeEvidence(`${home.role}-protocol-results.json`, outcomes);
  return { role: home.role, outcomes: outcomes.length, debit: debit.toString(), settledRequests: newRows.length, unaffectedWalletUnchanged: true };
}

async function packagedBackup(f: Fixture, home: Home, runtimePid: number, token: string, conversations: readonly PackagedConversation[]) {
  const headers = { authorization: `Bearer ${token}` };
  const assertRuntime = async () => {
    const response = await home.call("/api/health", { headers });
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.equal(health.pid, runtimePid, `${home.role} backup must use the packaged runtime`);
    assert.equal(health.static, true);
  };
  await assertRuntime();
  const password = `fixture-${randomBytes(18).toString("hex")}`;
  const exported = await home.call("/api/workspace-backup/export", json({ password }, headers));
  assert.equal(exported.status, 200);
  const backup = await exported.json();
  assert.match(backup.id, /^[0-9a-f-]{36}$/u);
  const downloaded = await home.call(`/api/workspace-backup/download/${backup.id}`, { headers });
  assert.equal(downloaded.status, 200);
  const archive = join(f.privateDirectory, `${home.role}-packaged.ombbackup`), encrypted = Buffer.from(await downloaded.arrayBuffer());
  await writeFile(archive, encrypted, { mode: 0o600 });
  await assertRuntime();
  const restore = join(f.privateDirectory, `${home.role}-backup-inspection`); await mkdir(restore, { mode: 0o700 });
  const staged = await stageWorkspaceBackup(restore, archive, { password });
  assert.ok(staged.summary.bots >= 3 && staged.summary.messages >= 6, "Packaged backup must include the fixture conversations");
  let inspectedFiles = 0;
  async function inspect(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await inspect(path);
      else if (entry.isFile()) {
        const data = await readFile(path);
        for (const secret of f.secrets) assert.equal(data.includes(Buffer.from(secret)), false, "Cloud credential reached data backup");
        cloudPublic(data.toString("latin1")); inspectedFiles++;
      } else assert.fail("Unexpected backup filesystem entry");
    }
  }
  const stagedData = stagedWorkspaceData(restore, staged.id).data;
  await inspect(stagedData);
  assert.ok(inspectedFiles > 0);
  const db = new DatabaseSync(join(stagedData, "messages.db"), { readOnly: true });
  try {
    const messages = db.prepare("SELECT role, text FROM messages WHERE thread_id = ?");
    for (const { provider, taskId } of conversations) {
      const rows = messages.all(taskId);
      assert.ok(rows.some(row => row.role === "user" && row.text === markers.pause), `${provider} backup user message missing`);
      assert.ok(rows.some(row => row.role === "bot" && typeof row.text === "string" && row.text.includes(markers.reply)), `${provider} backup model reply missing`);
    }
  } finally { db.close(); }
  const evidence = { role: home.role, runtimePid, archiveSha256: createHash("sha256").update(encrypted).digest("hex"),
    archiveBytes: encrypted.length, decryptedInPrivateFixture: true, inspectedFiles, messages: staged.summary.messages, conversations, transportSecrets: false };
  await f.writeEvidence(`${home.role}-linux-backup.json`, evidence);
  return evidence;
}

export async function runCloudHomeAcceptance(f: Fixture) {
  const diagnosticDelivery = process.env.MOMO_CLOUD_DIAGNOSTIC_DELIVERY === "1";
  assert.ok(!(diagnosticDelivery && process.env.MOMO_CLOUD_DIAGNOSTIC_CORE === "1"));
  await f.writeEvidence("progress.json", { phase: "start" });
  const checkpoints: Record<string, unknown> = {}, revocations: Record<string, unknown>[] = [];
  const browserReports: Partial<Record<LinuxRole, CloudBrowserRoleReport>> = {}, backups: Partial<Record<LinuxRole, LinuxBackup>> = {};
  const linuxCases: Array<{ role: string; provider: string; passed: boolean; error?: string }> = [];
  const requirements: Record<string, string[]> = {
    "H-Personal": ["protectedPairing", "offlineRestart"], "H-Team": ["memberWallet", "memberRemoval"],
    "H-Isolation": ["isolation", "extendedIsolation", "independentProvider"], "H-Native": ["native", "runtimeChatAndResponses"],
    "H-Rotation": ["rotation"], "H-Outage": ["workerRecovery", "outage", "offlineRestart"],
    "H-Delivery": ["backup", "linuxThreeProviders", "linuxToolBoundary", "browser"],
  };
  const matrix = () => Object.fromEntries(Object.entries(requirements).map(([cell, keys]) => [cell, { passed: keys.every(key => Boolean(checkpoints[key])), missing: keys.filter(key => !checkpoints[key]) }]));
  let reachedEnd = false;
  try {
  let ownerHome = await pair(f, f.home, f.owner), ownerTeam = await pair(f, f.team, f.owner), memberTeam = await pair(f, f.team, f.member);
  assert.deepEqual(ownerHome.session.scopes, ["admin", "client"]); assert.deepEqual(ownerTeam.session.scopes, ["admin", "client"]); assert.deepEqual(memberTeam.session.scopes, ["client"]);
  for (const [account, home] of [[f.member, f.home], [f.outsider, f.team]] as const) assert.equal((await f.accountRequest(`/api/platform/v1/cloud-homes/${home.machineId}/pairing`, json({}, { cookie: account.cookie }))).status, 404);
  assert.equal((await f.home.call("/api/config")).status, 403);
  checkpoints.protectedPairing = { homeOwner: true, teamOwner: true, teamMember: true, outsiderDenied: true, unauthenticatedLoopbackDenied: true };
  const expiredPairResponse = await f.accountRequest(`/api/platform/v1/cloud-homes/${f.home.machineId}/pairing`, json({}, { cookie: f.owner.cookie })); assert.equal(expiredPairResponse.status, 200);
  const expiredPair = await expiredPairResponse.json();
  const initial = await lease(f, f.home), supplierCount = f.native.upstreamCalls().length;
  for (const identity of [{ ...f.home.identity, machineId: f.team.machineId }, { ...f.home.identity, publicOrigin: f.team.publicOrigin }, { ...f.home.identity, role: "team", teamId: "different" }])
    assert.equal((await f.accountRequest("/api/cloud/momo/v1/self", json(identity, { authorization: `Bearer ${f.home.machineToken}` }))).status, 403);
  for (const token of [f.home.machineToken, ownerHome.token, (await lease(f, f.team)).models.token])
    assert.equal((await model(f, f.home, "chat", token, payload(nativePaths.chat))).status, 401);
  assert.equal((await model(f, f.home, "chat", initial.models.token, { ...payload(nativePaths.chat), model: "unassigned-fixture-model" })).status, 403);
  assert.notEqual((await f.home.call("/api/auth/pair", json({ code: ownerHome.grant.code }))).status, 200);
  assert.equal(f.native.upstreamCalls().length, supplierCount);
  checkpoints.isolation = { machine: true, origin: true, role: true, purpose: true, sibling: true, forbiddenModel: true, codeReplay: true, noSupplier: true };
  const linux = process.env.MOMO_CLOUD_DIAGNOSTIC_CORE === "1" ? null : await prepareCloudLinux(f);
  if (!diagnosticDelivery) {
    const protocolResults = [await nativeSuite(f, f.home, f.team), await nativeSuite(f, f.team, f.home)];
    await f.writeEvidence("wallet-deltas.json", protocolResults); checkpoints.native = protocolResults;
  }

  const lookupFile = join(f.privateDirectory, "lookup.mjs");
  await writeFile(lookupFile, "import dns from 'node:dns';import{syncBuiltinESMExports}from'node:module';const original=dns.lookup;dns.lookup=function(host,...args){return original.call(this,/^(home|team|console)\\.homes\\.example\\.test$/.test(host)?'127.0.0.1':host,...args)};syncBuiltinESMExports();\n", { mode: 0o600 });
  const cliRecords: unknown[] = [], runtimeBots: Array<{ role: string; id: string }> = [];
  async function cli(home: Home, session: typeof ownerHome, args: string[]) {
    const result = await execute(process.execPath, ["--import", lookupFile, "--experimental-strip-types", join(root, "scripts/control-omb.ts"), ...args, "--url", home.publicOrigin, "--token-file", session.sessionFile], {
      cwd: root, timeout: 60_000, maxBuffer: 2 * 1024 * 1024, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: f.privateDirectory, NODE_EXTRA_CA_CERTS: f.manifest.caFile },
    });
    cloudPublic(result.stdout); const value = JSON.parse(result.stdout); cliRecords.push({ home: home.role, args, result: value }); await f.writeEvidence("runtime-cli-results.json", cliRecords); return value;
  }
  async function runtimeConversations(home: Home, session: typeof ownerHome, providers: readonly RuntimeProvider[], observeHop?: (provider: RuntimeProvider, relay: CloudModelRelay) => Promise<void>) {
    const packaged = Boolean(observeHop), conversations: PackagedConversation[] = [];
    await cloudUntil(async () => { const response = await home.call("/api/config", { headers: { authorization: `Bearer ${session.token}` } }); return response.ok && (await response.json()).cloudModels === "ready"; }, "runtime provider readiness", 15_000);
    await cli(home, session, ["doctor"]); await cli(home, session, ["models"]);
    for (const provider of providers) {
      await f.writeEvidence("progress.json", { phase: "runtime-conversation", home: home.role, provider, linux: packaged });
      const created = await cli(home, session, ["new-bot", "--name", `Cloud ${home.role} ${provider}`]);
      const bot = created.bot.id as string;
      const taskId = created.bot.activeTaskId as string;
      assert.match(taskId, /^[0-9a-f-]{36}$/u);
      if (packaged) {
        const title = `Cloud ${home.role} ${provider} verification`;
        const named = await handleToolCall("rename_task", { target_type: "bot", target_id: bot, task_id: taskId, title }, async (path, init = {}) => {
          const headers = new Headers(init.headers);
          headers.set("authorization", `Bearer ${session.token}`);
          headers.set("content-type", "application/json");
          const response = await home.call(path, { ...init, headers });
          assert.equal(response.status, 200);
          return response.json();
        }, f.signal);
        assert.partialDeepStrictEqual(named, { success: true, task: { taskId, title } });
      }
      if (!packaged) runtimeBots.push({ role: home.role, id: bot });
      await cli(home, session, ["set-model", "--bot", bot, "--instance", `cloud-supplied.${home.bindingId}.${provider}`, "--model", provider === "anthropic" ? "claude-3-5-sonnet-20241022" : "gpt-4o"]);
      const callCount = f.native.upstreamCalls().length, beforeWallet = await wallet(f, home);
      const sibling = home.role === "home" ? f.team : f.home, beforeSibling = packaged ? await wallet(f, sibling) : null;
      const protocol = runtimeProtocols[provider], path = `/api/cloud/momo/v1/gateway/${home.machineId}${paths[protocol]}`;
      assert.equal(f.activeModelRelays(path).length, 0);
      const text = packaged ? markers.pause : "fixture-hello";
      const titlePromptHash = createHash("sha256").update(threadTitlePrompt(text)).digest("hex");
      const nativeCalls = () => f.native.upstreamCalls().slice(callCount);
      try {
        const sent = await cli(home, session, ["send", "--bot", bot, "--text", text, "--task", taskId]);
        assert.equal(sent.success, true);
        assert.equal(sent.botId, bot);
        assert.equal(sent.taskId, taskId);
        const conversation = ["--bot", bot, "--task", taskId];
        let observed: CloudModelRelay | undefined;
        if (observeHop) {
          try {
            observed = await cloudUntil(async () => {
              const active = f.activeModelRelays(path), native = nativeCalls();
              assert.ok(active.length <= 1, "More than one active model relay for the fixture case");
              assert.ok(native.length <= 1, "More than one native request for the named Linux conversation");
              return active.length === 1 && native.length === 1 && native[0].path === nativePaths[protocol] && native[0].status === 200 && native[0].stream && !native[0].finished && !native[0].closed ? active[0] : false;
            }, "unique paused native model stream", 20_000, f.signal);
            await observeHop(provider, observed);
            assert.deepEqual(f.activeModelRelays(path), [observed], "TLS stream must remain open throughout the transport proof");
          } finally {
            const released = f.native.releasePausedStreams();
            if (observed) assert.equal(released, 1);
          }
        }
        assert.equal((await cli(home, session, ["wait", ...conversation, "--timeout", "40"])).status, "settled");
        const messages = await cli(home, session, ["messages", ...conversation]);
        assert.ok(messages.messages.some((value: { role: string; text?: string }) => value.role === "bot" && value.text?.includes(markers.reply)), "Runtime answer must come from the actual native relay");
        assert.ok(nativeCalls().length > 0);
        if (observed) await row(f, home, observed.nativeRequestId);
        const afterWallet = await wallet(f, home), newRows = afterWallet.rows.filter(value => !beforeWallet.rows.some(prior => prior.requestId === value.requestId));
        assert.ok(newRows.length > 0); assert.equal(BigInt(beforeWallet.wallet.quota) - BigInt(afterWallet.wallet.quota), newRows.reduce((sum, value) => sum + BigInt(value.quota), 0n));
        if (observed) {
          const finalCalls = nativeCalls();
          assert.equal(finalCalls.length, 1);
          assert.equal(finalCalls[0].finished, true);
          assert.deepEqual(newRows.map(value => value.requestId), [observed.nativeRequestId]);
          assert.ok(BigInt(newRows[0].quota) > 0n);
          assert.deepEqual(await wallet(f, sibling), beforeSibling);
          await f.writeEvidence(`${home.role}-${provider}-linux-settlement.json`, { ...observed, debit: newRows[0].quota, unaffectedWalletUnchanged: true });
          conversations.push({ provider, taskId });
        }
      } finally {
        await f.writeEvidence(`${home.role}-${provider}-${packaged ? "linux" : "source"}-native-requests.json`, nativeCalls().map(({ path, stream, status, finished, closed, semantic }) => ({
          path, stream, status, finished, closed,
          firstMessageTitleRequest: !stream && path === nativePaths.chat && semantic.turns.some(turn => turn.role === "user" && turn.blocks.some(block => block.kind === "text" && block.value?.sha256 === titlePromptHash)),
        })));
      }
    }
    return conversations;
  }
  if (!diagnosticDelivery) for (const [home, session] of [[f.home, ownerHome], [f.team, ownerTeam]] as const) await runtimeConversations(home, session, ["openrouter", "openai"]);
  for (const home of linux ? [f.home, f.team] : []) {
    assert.ok(linux);
    await f.writeEvidence("progress.json", { phase: "linux-packaged", role: home.role });
    const packaged = await linux.startRuntime(home);
    try {
      const session = await pair(f, home, f.owner);
      browserReports[home.role] = await linux.browser(home.role, packaged.ready.pid);
      const conversations: PackagedConversation[] = [];
      for (const provider of ["openrouter", "openai", "anthropic"] as const) {
        try {
          conversations.push(...await runtimeConversations(home, session, [provider], packaged.observeHop));
          linuxCases.push({ role: home.role, provider, passed: true });
        }
        catch (error) { linuxCases.push({ role: home.role, provider, passed: false, error: String(error) }); }
        await f.writeEvidence("linux-conversations.json", linuxCases);
      }
      backups[home.role] = await packagedBackup(f, home, packaged.ready.pid, session.token, conversations);
    }
    finally { await packaged.stop(); }
  }
  await f.writeEvidence("runtime-cli-results.json", cliRecords); checkpoints.runtimeChatAndResponses = !diagnosticDelivery; checkpoints.linuxThreeProviders = linuxCases.length === 6 && linuxCases.every(value => value.passed);
  checkpoints.browser = Boolean(browserReports.home && browserReports.team);
  checkpoints.backup = Boolean(backups.home && backups.team);
  const linuxBoundaries = await Promise.all(["home", "team"].map(async role => {
    const probes = await readFile(join(f.evidence, `${role}-linux-probes.json`), "utf8").then(value => JSON.parse(value)).catch(() => []);
    const runtimeProcess = await readFile(join(f.evidence, `${role}-linux-process.json`), "utf8").then(value => JSON.parse(value)).catch(() => null);
    return ["messages", "responses"].every(protocol => probes.some((item: { result: LinuxBoundary }) => {
      const result = item.result;
      return result.protocol === protocol && result.shell?.safe === true && result.shell.secretsFd === false && result.modelTransportInShell === false
        && result.shell.networkNamespace !== runtimeProcess?.runtimeNetworkNamespace && (protocol !== "responses" || result.mcp?.some(value => value.status === "ready" && value.boundary?.modelTransportInEnvironment === false));
    }));
  }));
  checkpoints.linuxToolBoundary = linuxBoundaries.every(Boolean);
  ownerHome = await pair(f, f.home, f.owner); ownerTeam = await pair(f, f.team, f.owner); memberTeam = await pair(f, f.team, f.member);

  if (diagnosticDelivery) {
    assert.ok(matrix()["H-Delivery"].passed, "Delivery diagnostic remains unqualified; inspect protocol-results.json");
    return;
  }

  const personalAccount = (await listBillingAccounts(f.pool, f.member.userId)).find(value => value.kind === "personal");
  assert.ok(personalAccount); const memberWallet = await f.gateway.createAccount(randomUUID(), personalAccount.id);
  await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [personalAccount.id, memberWallet.walletId]); await f.native.fundWallet(personalAccount.id, "1000000");
  const memberPersonalBefore = { wallet: await f.gateway.readAccount(personalAccount.id), usage: await f.gateway.listUsage(personalAccount.id) };
  assert.equal((await f.team.call("/api/config", { ...json({ defaultModelSelection: { instanceId: `cloud-supplied.${f.team.bindingId}.openrouter`, model: "gpt-4o" } }, { authorization: `Bearer ${ownerTeam.token}` }), method: "PATCH" })).status, 200);
  const memberBotResponse = await f.team.call("/api/bots", json({ name: "Member fixture bot" }, { authorization: `Bearer ${memberTeam.token}` })); assert.equal(memberBotResponse.status, 201);
  const memberBot = await memberBotResponse.json(); const memberBotId = memberBot.bot?.id ?? memberBot.id;
  const memberBefore = await wallet(f, f.team);
  assert.equal((await f.team.call(`/api/bots/${memberBotId}/messages`, json({ text: "fixture-member" }, { authorization: `Bearer ${memberTeam.token}` }))).status, 202);
  await cloudUntil(async () => BigInt((await f.gateway.readAccount(f.team.accountId)).quota) < BigInt(memberBefore.wallet.quota), "member organization debit", 45_000);
  assert.deepEqual({ wallet: await f.gateway.readAccount(personalAccount.id), usage: await f.gateway.listUsage(personalAccount.id) }, memberPersonalBefore);
  checkpoints.memberWallet = { organizationDebited: true, personalWalletUnchanged: true };

  async function invalidateMember(session: typeof memberTeam, nextRole: "member" | null, label: string) {
    const currentTeam = await lease(f, f.team), silent = await f.team.call("/api/events", { headers: { authorization: `Bearer ${session.token}` } }); assert.equal(silent.status, 200);
    const silentReader = silent.body!.getReader(); let closed = false; const readerDone = (async () => { try { while (!(await silentReader.read()).done) {} } catch {} closed = true; })();
    const load = new AbortController(), stream = await model(f, f.team, "chat", currentTeam.models.token, { ...payload(nativePaths.chat, { stream: true }), messages: [{ role: "user", content: markers.pause }] }, load.signal);
    assert.equal(stream.status, 200); const activeReader = stream.body!.getReader(); assert.ok((await activeReader.read()).value?.length); assert.equal(f.native.upstreamCalls().at(-1)?.finished, false);
    const removedAt = performance.now(); await changeMember(f.pool, f.owner.userId, f.organizationId, f.member.userId, nextRole);
    const count = f.native.upstreamCalls().length;
    assert.equal((await model(f, f.team, "chat", currentTeam.models.token, payload(nativePaths.chat))).status, 401); assert.equal(f.native.upstreamCalls().length, count);
    await activeReader.cancel(); load.abort();
    await cloudUntil(async () => closed && (await f.team.call("/api/auth/session", { headers: { authorization: `Bearer ${session.token}` } })).status === 401, `${label} session and silent SSE`, 16_000); await readerDone;
    revocations.push({ event: label, activeNativeStreamAtCommit: true, modelDeniedImmediately: true, noSupplier: true, silentSseClosed: true, sessionClosedMs: Math.round(performance.now() - removedAt) });
    await lease(f, f.team); assert.equal((await f.team.call("/api/auth/session", { headers: { authorization: `Bearer ${ownerTeam.token}` } })).status, 200);
  }
  async function inviteMember(role: "admin" | "member") {
    let token = "";
    await createInvitation(f.pool, f.owner.userId, f.organizationId, { email: f.member.email, role }, f.manifest.consoleOrigin, async mail => {
      assert.equal(mail.to, f.member.email); const match = mail.text.match(/https:\/\/[^\s]+/u); assert.ok(match); token = new URL(match[0]).searchParams.get("token") ?? "";
    });
    assert.ok(token); await acceptInvitation(f.pool, f.member.userId, f.member.email, token); await lease(f, f.team); await delay(10_500);
    return pair(f, f.team, f.member);
  }
  await invalidateMember(memberTeam, null, "member-removed");
  const readded = await inviteMember("admin"); assert.deepEqual(readded.session.scopes, ["admin", "client"]);
  assert.equal((await f.team.call("/api/auth/session", { headers: { authorization: `Bearer ${memberTeam.token}` } })).status, 401);
  await invalidateMember(readded, "member", "member-demoted");
  const demoted = await pair(f, f.team, f.member); assert.deepEqual(demoted.session.scopes, ["client"]);
  await invalidateMember(demoted, null, "demoted-member-removed");
  const freshMember = await inviteMember("member"); assert.deepEqual(freshMember.session.scopes, ["client"]);
  for (const prior of [memberTeam, readded, demoted]) assert.equal((await f.team.call("/api/auth/session", { headers: { authorization: `Bearer ${prior.token}` } })).status, 401);
  checkpoints.memberRemoval = { removal: true, demotion: true, removeReadd: true, staleSessionNeverResurrected: true };

  await cloudUntil(async () => Date.now() > expiredPair.expiresAt, "unused pairing grant expiry", 60_000);
  const isolationCalls = f.native.upstreamCalls().length;
  assert.notEqual((await f.home.call("/api/auth/pair", json({ code: expiredPair.code }))).status, 200);
  assert.equal((await f.accountRequest("/api/cloud/momo/v1/self", json({ ...f.team.identity, teamId: "wrong-team" }, { authorization: `Bearer ${f.team.machineToken}` }))).status, 403);
  const isolationBot = runtimeBots.find(value => value.role === "home")!;
  for (const selection of [{ instanceId: "codex", model: "omb-managed-openai::gpt-4o" }, { instanceId: "opencode", model: "omb-managed-openrouter/gpt-4o" }]) {
    const response = await f.home.call(`/api/bots/${isolationBot.id}/model`, { ...json(selection, { authorization: `Bearer ${ownerHome.token}` }), method: "PATCH" });
    assert.equal(response.status, 400); const refusal = await response.json(); assert.match(refusal.error, /model|instance|provider/iu);
  }
  const inactiveToken = (await lease(f, f.home)).models.token;
  await f.pauseWorker();
  try {
    await f.pool.query("DELETE FROM momo_gateway_bindings WHERE account_id=$1", [f.home.accountId]);
    assert.equal((await f.home.self()).models.status, "wallet_inactive");
    assert.equal((await model(f, f.home, "chat", inactiveToken, payload(nativePaths.chat))).status, 401);
  } finally {
    await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [f.home.accountId, f.home.walletId]); f.resumeWorker();
  }
  assert.equal(f.native.upstreamCalls().length, isolationCalls); await lease(f, f.home);
  checkpoints.extendedIsolation = { teamIdentity: true, expiredPair: true, inactiveWallet: true, hostedAliases: true, obsoleteHostedEnvironmentIgnored: true, noSupplier: true };

  checkpoints.workerRecovery = await runCloudRecovery(f);
  const local = await launchVerificationServer({ FAKE_CLAUDE_REPLIES: JSON.stringify(["standalone-fixture-answer"]) }); f.registerCleanup(() => local.close()); f.trackProcess(local.info.pid);
  const localCli = async (args: string[]) => JSON.parse((await execute(process.execPath, ["--experimental-strip-types", join(root, "scripts/control-omb.ts"), ...args, "--url", local.info.url], { env: { PATH: dirname(process.execPath), HOME: f.privateDirectory }, timeout: 60_000 })).stdout);
  const localBot = (await localCli(["new-bot", "--name", "Standalone outage control"])).bot.id;
  const localModel = (await localCli(["models"])).instances.find((value: { instanceId: string }) => value.instanceId === "claude")?.models.default;
  assert.ok(typeof localModel === "string" && localModel.length > 0); await localCli(["set-model", "--bot", localBot, "--instance", "claude", "--model", localModel]);
  const outageLease = await lease(f, f.home), outageAt = performance.now();
  await f.writeEvidence("progress.json", { phase: "live-lease-expiry" });
  f.setPlatformDown(true);
  await cloudUntil(async () => {
    const response = await f.home.call("/api/config", { headers: { authorization: `Bearer ${ownerHome.token}` } });
    return response.status === 401 || response.status === 200 && (await response.json()).cloudModels !== "ready";
  }, "actual live model lease expiry", 75_000);
  const expiryMs = Math.round(performance.now() - outageAt); assert.ok(expiryMs >= 40_000 && expiryMs <= 75_000);
  const noCalls = f.native.upstreamCalls().length;
  await localCli(["send", "--bot", localBot, "--text", "fixture-offline-control"]); assert.equal((await localCli(["wait", "--bot", localBot, "--timeout", "40"])).status, "settled");
  assert.ok((await localCli(["messages", "--bot", localBot])).messages.some((value: { role: string; text?: string }) => value.role === "bot" && value.text?.includes("standalone-fixture-answer")));
  assert.equal(f.native.upstreamCalls().length, noCalls);
  checkpoints.independentProvider = { explicitModelSelection: localModel, standaloneConversation: true, cloudSupplierUnused: true };
  f.setPlatformDown(false); await lease(f, f.home); await delay(10_500);
  f.setRelayDown(true);
  assert.equal((await model(f, f.home, "chat", (await lease(f, f.home)).models.token, payload(nativePaths.chat))).status, 503);
  assert.equal(f.native.upstreamCalls().length, noCalls); f.setRelayDown(false);
  const resumedModel = await model(f, f.home, "chat", outageLease.models.token, payload(nativePaths.chat)); assert.equal(resumedModel.status, 200); await resumedModel.text();
  checkpoints.outage = { observedLiveExpiryMs: expiryMs, relayUnavailable: true, noSupplierRetry: true, localConversationUnaffected: true };
  await local.close();

  const retained = JSON.parse(await readFile(join(f.home.dataDirectory, "bots.json"), "utf8")).map((value: { id: string; name: string; modelSelection: unknown }) => ({ id: value.id, name: value.name, modelSelection: value.modelSelection }));
  f.setPlatformDown(true); await f.home.stop(); await f.home.start();
  assert.deepEqual(JSON.parse(await readFile(join(f.home.dataDirectory, "bots.json"), "utf8")).map((value: { id: string; name: string; modelSelection: unknown }) => ({ id: value.id, name: value.name, modelSelection: value.modelSelection })), retained);
  const restartResponse = await f.home.call("/api/config", { headers: { authorization: `Bearer ${ownerHome.token}` } });
  if (restartResponse.status === 200) assert.notEqual((await restartResponse.json()).cloudModels, "ready"); else assert.equal(restartResponse.status, 401);
  f.setPlatformDown(false); await lease(f, f.home); await delay(10_500); const restarted = await pair(f, f.home, f.owner);
  assert.equal((await f.home.call("/api/config", { headers: { authorization: `Bearer ${restarted.token}` } })).status, 200);
  for (const bot of runtimeBots.filter(value => value.role === "home")) assert.ok((await cli(f.home, restarted, ["messages", "--bot", bot.id])).messages.some((value: { role: string; text?: string }) => value.role === "user" && value.text === "fixture-hello"));
  checkpoints.offlineRestart = { dataPreserved: true, offlineModelGrant: false, revalidated: true };

  const oldHome = await lease(f, f.home), oldMachine = f.home.machineToken, teamBeforeRotation = await wallet(f, f.team);
  const oldNativeKeys = (await f.gateway.listKeys(f.home.accountId, { limit: 100 })).items.filter(value => value.status === "active").map(value => value.keyId); assert.equal(oldNativeKeys.length, 1);
  const pendingPair = await f.accountRequest(`/api/platform/v1/cloud-homes/${f.home.machineId}/pairing`, json({}, { cookie: f.owner.cookie })); assert.equal(pendingPair.status, 200); const pendingGrant = await pendingPair.json();
  const nextMachine = `mch_${randomBytes(32).toString("base64url")}`; f.secrets.push(nextMachine);
  await rotateCloudHome(f.pool, { machineId: f.home.machineId, expectedGeneration: oldHome.generation, machineToken: nextMachine, bootstrapSecret: f.home.bootstrapSecret }, f.runtimeKey);
  assert.equal((await f.accountRequest("/api/cloud/momo/v1/self", json(f.home.identity, { authorization: `Bearer ${oldMachine}` }))).status, 401);
  assert.equal((await model(f, f.home, "responses", oldHome.models.token, payload(nativePaths.responses))).status, 401);
  await cloudUntil(async () => (await f.home.call("/api/auth/session", { headers: { authorization: `Bearer ${restarted.token}` } })).status === 401, "old session fenced", 16_000);
  assert.notEqual((await f.home.call("/api/auth/pair", json({ code: pendingGrant.code }))).status, 200);
  try { await cloudUntil(async () => { const keys = (await f.gateway.listKeys(f.home.accountId, { limit: 100 })).items;
    assert.ok(keys.filter(value => value.status === "active").length <= 1, "Old and replacement native credentials overlap");
    return oldNativeKeys.every(id => keys.find(value => value.keyId === id)?.status === "revoked");
  }, "old native key revocation", 20_000); }
  catch (error) {
    await f.writeEvidence("rotation-failure.json", { keys: (await f.gateway.listKeys(f.home.accountId, { limit: 100 })).items,
      credentials: (await f.pool.query("SELECT id,status,gateway_key_id,cloud_home_generation,cloud_home_model_epoch FROM momo_runtime_credentials WHERE cloud_home_binding_id=$1", [f.home.bindingId])).rows,
      jobs: (await f.pool.query("SELECT j.kind,j.attempts,j.completed_at,j.next_attempt_at,j.last_error,j.lease_until FROM momo_runtime_jobs j JOIN momo_runtime_credentials c ON c.id=j.credential_id WHERE c.cloud_home_binding_id=$1", [f.home.bindingId])).rows });
    throw error;
  }
  await f.home.stop(); f.home.replaceMachineToken(nextMachine); await f.home.start();
  const replacement = await lease(f, f.home); assert.equal(replacement.generation, oldHome.generation + 1); assert.notEqual(replacement.models.token, oldHome.models.token);
  assert.equal((await f.gateway.listKeys(f.home.accountId, { limit: 100 })).items.filter(value => value.status === "active").length, 1);
  await runtimeConversations(f.home, await pair(f, f.home, f.owner), ["openrouter"]);
  assert.deepEqual(await wallet(f, f.team), teamBeforeRotation);
  const rotatedKeys = (await f.gateway.listKeys(f.home.accountId, { limit: 100 })).items;
  await f.writeEvidence("rotation-results.json", { oldGeneration: oldHome.generation, generation: replacement.generation, oldNativeKeys,
    keys: rotatedKeys.map(({ keyId, status }) => ({ keyId, status })), otherWalletUnchanged: true,
    jobs: (await f.pool.query("SELECT j.kind,j.completed_at,j.next_attempt_at FROM momo_runtime_jobs j JOIN momo_runtime_credentials c ON c.id=j.credential_id WHERE c.cloud_home_binding_id=$1 ORDER BY j.next_attempt_at", [f.home.bindingId])).rows });
  checkpoints.rotation = { oldMachineDenied: true, oldModelDenied: true, oldPairDenied: true, oldNativeRevoked: true, replacementRuntime: true, oneActiveNativeKey: true, otherWalletUnchanged: true };
  await revokeCloudHome(f.pool, { machineId: f.home.machineId, expectedGeneration: oldHome.generation + 1 });
  assert.equal((await model(f, f.home, "chat", replacement.models.token, payload(nativePaths.chat))).status, 401);
  await cloudUntil(async () => (await f.gateway.listKeys(f.home.accountId, { limit: 100 })).items.every(value => value.status === "revoked"), "final machine native revoke", 20_000);
  reachedEnd = true;
  assert.ok(Object.values(matrix()).every(value => value.passed), "Cloud acceptance remains incomplete; required matrix cells are listed in protocol-results.json");
  } finally {
    await f.writeEvidence("revocation-timing.json", revocations);
    const cells = matrix();
    await f.writeEvidence("protocol-results.json", { checkpoints, cells, browser: browserReports, backups, linux: linuxCases, reachedEnd,
      diagnosticCoreOnly: process.env.MOMO_CLOUD_DIAGNOSTIC_CORE === "1", diagnosticDeliveryOnly: diagnosticDelivery, complete: false, cleanupPending: true,
      missing: Object.entries(cells).flatMap(([cell, value]) => value.missing.map(item => `${cell}: ${item}`)) });
  }
}
