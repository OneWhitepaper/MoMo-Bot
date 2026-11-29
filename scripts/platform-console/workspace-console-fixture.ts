import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { request as httpRequest } from "node:http";
import { createServer, request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { transaction } from "../../apps/platform/src/database.ts";
import { createOrganization } from "../../apps/platform/src/organizations.ts";
import type { RuntimeProbeTransport } from "../../apps/platform/src/runtime-probe-transport.ts";
import { bindWorkspaceRuntime, databaseTime, replaceWorkspaceEntitlementSource, setWorkspaceMember } from "../../apps/platform/src/workspace-access.ts";
import { replaceDesiredSettings, readDesiredSettings } from "../../apps/platform/src/runtime-settings.ts";
import { createWorkspace } from "../../apps/platform/src/workspaces.ts";
import type { createFixtureDatabase } from "../../apps/platform/test/fixture.ts";
import { runFixturePlatformOperator } from "../../apps/platform/test/platform-operator-fixture.ts";
import { consoleProbePath, consoleProbeRedeemPath } from "../../packages/platform-contracts/src/workspace-console-probe.ts";
import { appendUsage } from "../../server/usage-ledger.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { verificationServerArgs, verificationServerEnvironment } from "../control-omb.ts";

const execute = promisify(execFile);
const api = "/api/platform/v1";
const users = { owner: 'workspace-owner@example.test', member: 'workspace-member@example.test', other: 'workspace-other@example.test' };
type Pool = Awaited<ReturnType<typeof createFixtureDatabase>>['pool'];
type Context = { repo: string; home: string; evidence: string; platformOrigin: string; consoleOrigin: string; pool: Pool; operatorDatabase?: string;
  registerProbeOrigin: (origin: string, ca: Buffer) => void; signal: AbortSignal; cleanup: Array<() => Promise<unknown>> };

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function stopServer(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function seedUser(pool: Pool, email: string, name: string, verified = false) {
  const id = randomUUID();
  await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt")
    VALUES ($1,$2,$3,$4,clock_timestamp(),clock_timestamp())`, [id, name, email, verified]);
  return id;
}

function forward(input: IncomingMessage, output: ServerResponse, target: URL, host = target.host) {
  const proxy = httpRequest({ hostname: "127.0.0.1", port: Number(target.port), method: input.method, path: input.url,
    headers: { ...input.headers, host }, timeout: 5_000 }, response => {
    output.writeHead(response.statusCode ?? 502, response.headers);
    response.once("error", () => output.destroy());
    response.pipe(output);
  });
  proxy.on("timeout", () => proxy.destroy());
  proxy.on("error", () => {
    if (output.headersSent) output.destroy(); else output.writeHead(502).end();
  });
  output.on("close", () => { if (!output.writableFinished) proxy.destroy(); });
  input.on("error", () => proxy.destroy());
  input.pipe(proxy);
}

export function workspaceFixtureProbeTransport(destinations: ReadonlyMap<string, Buffer>): RuntimeProbeTransport {
  return async (origin, input, signal) => {
    const ca = destinations.get(origin);
    const target = new URL(origin);
    if (!ca || target.origin !== origin || target.protocol !== 'https:' || target.hostname !== '127.0.0.1' || !target.port) throw new Error('Unknown fixture runtime');
    return await new Promise<Response>((resolve, reject) => {
      const body = JSON.stringify(input);
      const outgoing = httpsRequest(new URL(consoleProbePath, target), { method: 'POST', ca, signal, agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, response => {
        if (!response.statusCode || response.statusCode >= 300 && response.statusCode < 400) {
          response.resume(); reject(new Error('Unexpected fixture runtime response')); return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) if (typeof value === 'string') headers.set(name, value);
        resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status: response.statusCode, headers }));
      });
      outgoing.once('error', reject).end(body);
    });
  };
}

const currentMonth = new Date().toISOString().slice(0, 7);
async function seedUsage(data: string, label: 'alpha' | 'beta', late = false) {
  const shared = { at: `${currentMonth}-01T00:00:00.000Z`, botId: 'PRIVATE_FIXTURE_BOT', botName: 'PRIVATE_FIXTURE_NAME', threadId: 'PRIVATE_FIXTURE_THREAD',
    instanceId: 'fixture-instance', driverKind: 'openrouter', input: 1_000_000, output: 1_000_000, cachedInput: 100_000, trigger: { kind: 'user', email: 'private-fixture@example.test' } as const };
  if (late) return appendUsage(data, { ...shared, model: 'z-late-usage-fixture', costUsd: 7 });
  if (label === 'beta') return appendUsage(data, { ...shared, model: 'beta-exclusive-fixture', costUsd: 12 });
  for (const [model, costUsd, costSource] of [['vendor/model', 0.25, 'reported'], ['alpha-estimated-fixture', 0.125, 'estimated'], [' =fixture-formula', null, undefined]] as const) {
    assert.equal(await appendUsage(data, { ...shared, model, costUsd, costSource }), true);
  }
  for (let index = 0; index < 49; index++) {
    assert.equal(await appendUsage(data, { ...shared, input: 0, output: 0, cachedInput: 0, model: `detail-${String(index).padStart(2, '0')}`, costUsd: null }), true);
  }
  return true;
}

export async function startWorkspaceConsoleFixture(context: Context) {
  const { home, evidence, pool, signal, cleanup } = context;
  const owner = await seedUser(pool, users.owner, '甲方组织所有者');
  const member = await seedUser(pool, users.member, '甲方工作区成员');
  const other = await seedUser(pool, users.other, '乙方组织所有者');
  const alternate = await createOrganization(pool, owner, '备用验证组织');
  const alpha = await createOrganization(pool, owner, '甲方验证组织');
  const beta = await createOrganization(pool, other, '乙方验证组织');
  const a = await createWorkspace(pool, owner, { organizationId: alpha.id, name: '甲方工作区', slug: 'workspace-fixture-a' });
  const restricted = await createWorkspace(pool, owner, { organizationId: alpha.id, name: '成员未获授权的工作区', slug: 'workspace-fixture-restricted' });
  const b = await createWorkspace(pool, other, { organizationId: beta.id, name: '乙方工作区', slug: 'workspace-fixture-b' });
  await pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [alpha.id, member]);
  await transaction(pool, db => setWorkspaceMember(db, { kind: 'user', userId: owner }, a.id, member, 'member'));
  const operator = { kind: 'operator', id: 'workspace-console-fixture' } as const;
  const operationAccounts = context.operatorDatabase ? {
    operator: 'platform-operator@example.test', colleague: 'platform-colleague@example.test', admin: 'workspace-admin@example.test',
  } : undefined;
  let operatorDirectory: { operatorId: string; colleagueId: string; databaseFile: string; unboundWorkspaceId: string } | undefined;
  if (context.operatorDatabase && operationAccounts) {
    const endpoint = new URL(context.operatorDatabase);
    assert.equal(endpoint.hostname, '127.0.0.1');
    assert.equal(endpoint.pathname, '/momo_fixture');
    assert.equal(endpoint.username, 'momo_fixture');
    const [operatorId, colleagueId, adminId] = await Promise.all([
      seedUser(pool, operationAccounts.operator, '平台运营验证账号', true),
      seedUser(pool, operationAccounts.colleague, '平台运营另一账号', true),
      seedUser(pool, operationAccounts.admin, '甲方组织管理员'),
    ]);
    const databaseFile = join(home, 'operator-console-db');
    await writeFile(databaseFile, `${context.operatorDatabase}\n`, { mode: 0o600, flag: 'wx' });
    for (const id of [operatorId, colleagueId]) assert.equal((await runFixturePlatformOperator(home, databaseFile, 'grant', id)).changed, true);
    await pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'admin')", [alpha.id, adminId]);
    const unbound = await createWorkspace(pool, owner, { organizationId: alpha.id, name: '未绑定工作区', slug: 'workspace-fixture-unbound' });
    await transaction(pool, async db => {
      for (const workspace of [a, b]) {
        await replaceDesiredSettings(db, workspace.id, 0, { brand: null,
          budgets: { monthlyUsd: workspace.id === a.id ? 23 : 31, warnAtPercent: 75 },
          billing: { currency: 'CNY', prices: { 'vendor/model': { inputPerMillion: 2, outputPerMillion: 3 } } },
        }, operator);
      }
    });
    operatorDirectory = { operatorId, colleagueId, databaseFile, unboundWorkspaceId: unbound.id };
  }
  const key = join(home, 'workspace-fixture.key'), certificate = join(home, 'workspace-fixture.crt');
  await execute("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext",
    "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", certificate], { timeout: 10_000, signal });
  const tls = { key: await readFile(key), cert: await readFile(certificate) };
  let paused = false;
  let alphaToken: string | undefined;
  let blockedPolls = 0;
  let calls = 0;
  let redeems = 0;
  let runtimeProbeEnabled = true;
  let laterRow = false;
  const approvedMachineRoutes = new Map([[`${api}/runtime/self`, 'GET'], [`${api}/runtime/self/applied`, 'POST'], [consoleProbeRedeemPath, 'POST']]);
  const platformTls = (target: URL) => createServer(tls, (input, output) => {
    if (!input.url || approvedMachineRoutes.get(input.url) !== input.method) { output.writeHead(404).end(); return; }
    if (paused && input.headers.authorization === `Bearer ${alphaToken}` && input.url !== consoleProbeRedeemPath) { blockedPolls++; output.writeHead(503).end(); return; }
    if (input.url === consoleProbeRedeemPath) redeems++;
    forward(input, output, target);
  });
  const sharedPlatformTls = platformTls(new URL(context.consoleOrigin));
  const separatePlatformTls = platformTls(new URL(context.platformOrigin));
  cleanup.push(() => stopServer(sharedPlatformTls), () => stopServer(separatePlatformTls));
  const [sharedPlatformOrigin, separatePlatformOrigin] = await Promise.all([listen(sharedPlatformTls), listen(separatePlatformTls)]);

  async function startRuntime(workspace: typeof a, label: 'alpha' | 'beta') {
    const data = join(home, label);
    await mkdir(join(data, 'tmp'), { recursive: true });
    assert.equal(await seedUsage(data, label), true);
    const port = await freePortBlock([0, 1]);
    const runtimeTarget = new URL(`http://127.0.0.1:${port}`);
    const runtime = createServer(tls, (input, output) => {
      const probe = input.method === 'POST' && input.url === consoleProbePath;
      if (!probe && (input.method !== 'GET' || !['/', '/api/brand'].includes(input.url ?? ''))) { output.writeHead(404).end(); return; }
      if (probe) {
        if (!runtimeProbeEnabled) { output.writeHead(503).end(); return; }
        calls++;
      }
      if (input.headers.host !== originHost) { output.writeHead(400).end(); return; }
      forward(input, output, runtimeTarget, originHost);
    });
    const origin = await listen(runtime);
    const originHost = new URL(origin).host;
    cleanup.push(() => stopServer(runtime));
    context.registerProbeOrigin(origin, tls.cert);
    const binding = await transaction(pool, async db => {
      const next = await bindWorkspaceRuntime(db, operator, workspace.id, origin);
      const marked = await db.query(`UPDATE momo_workspaces w SET status = 'running'
        WHERE w.id = $1 AND w.slug = $2 AND w.status = 'registered' AND EXISTS (
          SELECT 1 FROM momo_runtime_bindings b WHERE b.workspace_id = w.id AND b.id = $3 AND b.origin = $4 AND b.revoked_at IS NULL
        )`, [workspace.id, workspace.slug, next.bindingId, origin]);
      assert.equal(marked.rowCount, 1);
      const now = await databaseTime(db);
      await replaceWorkspaceEntitlementSource(db, { workspaceId: workspace.id, sourceKind: 'direct_operator', previousSourceId: null,
        nextSource: { id: workspace.id, grants: (['branding', 'budgets', 'pricing'] as const).map(feature => ({ feature, expiresAt: new Date(now.getTime() + 3_600_000) })) }, actor: operator, now });
      return next;
    });
    if (label === 'alpha') alphaToken = binding.token;
    const tokenFile = join(data, 'binding-token');
    await writeFile(tokenFile, `${binding.token}\n`, { mode: 0o600 });
    await writeFile(join(data, 'config.json'), JSON.stringify({ language: 'en', features: { smartSetupChoices: false }, instances: { claude: {
      driver: 'claudeAgent', displayName: 'Verification fixture', config: { cli: join(context.repo, 'server/testing/fake-claude-cli.ts') },
    } } }), { mode: 0o600 });
    const staticDirectory = join(data, 'static');
    await mkdir(staticDirectory);
    await writeFile(join(staticDirectory, 'index.html'), '<!doctype html><html><head><title>MoMo bot</title><link rel="icon" href="/momo-bot.png" /></head><body><main id="root"></main></body></html>');
    const env = { ...verificationServerEnvironment({}, data, port), MOMO_PLATFORM_ORIGIN: label === 'alpha' ? sharedPlatformOrigin : separatePlatformOrigin, MOMO_PUBLIC_ORIGIN: origin,
      MOMO_WORKSPACE_SLUG: workspace.slug, MOMO_WORKSPACE_ID: workspace.id, MOMO_WORKSPACE_MEMBERSHIP: 'portal', MOMO_RUNTIME_BINDING_ID: binding.bindingId,
      MOMO_RUNTIME_TOKEN_FILE: tokenFile, NODE_EXTRA_CA_CERTS: certificate, OMB_LOOPBACK_TRUST: 'owner', OMB_STATIC_DIR: staticDirectory, OMB_ENTERPRISE_DIR: join(data, 'missing-enterprise') };
    const child = spawn(process.execPath, verificationServerArgs(env), { cwd: context.repo, env, stdio: ['ignore', 'ignore', 'ignore'] });
    let spawnError: Error | undefined;
    child.once('error', error => { spawnError = error; });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    cleanup.push(async () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        if (!await Promise.race([closed.then(() => true), delay(5_000, false, { ref: false })])) child.kill('SIGKILL');
      }
      await closed;
    });
    const deadline = Date.now() + 35_000;
    let ready = false;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (spawnError || child.exitCode !== null || child.signalCode !== null) throw spawnError ?? new Error(`${label} runtime exited before the initial settings receipt`);
      const result = await pool.query(`SELECT 1 FROM momo_runtime_applied_settings WHERE binding_id = $1`, [binding.bindingId]);
      if (result.rowCount) { ready = true; break; }
      await delay(200, undefined, { signal });
    }
    assert.ok(ready, `${label} runtime did not confirm its initial settings`);
    return { origin, workspaceId: workspace.id, organizationId: workspace.organizationId, displayName: workspace.name };
  }
  const results = await Promise.allSettled([startRuntime(a, 'alpha'), startRuntime(b, 'beta')]);
  const failed = results.find(item => item.status === 'rejected');
  if (failed) throw failed.reason;
  const [alphaRuntime, betaRuntime] = results.map(item => item.status === 'fulfilled' ? item.value : undefined);
  assert.ok(alphaRuntime && betaRuntime);
  const controlsId = randomUUID();
  const controls = createServer(tls, async (input, output) => {
    output.setHeader('cache-control', 'no-store');
    const action = input.url?.startsWith(`/${controlsId}/`) ? input.url.slice(controlsId.length + 2) : '';
    try {
      if (input.method === 'POST' && action === 'revoke-operator' && operatorDirectory) {
        const { operatorId, databaseFile } = operatorDirectory;
        await runFixturePlatformOperator(home, databaseFile, 'revoke', operatorId);
        output.writeHead(204).end();
      } else if (input.method === 'POST' && action === 'remove-beta-branding' && operatorDirectory) {
        await transaction(pool, async db => {
          const now = await databaseTime(db);
          await replaceWorkspaceEntitlementSource(db, { workspaceId: b.id, sourceKind: 'direct_operator', previousSourceId: b.id,
            nextSource: { id: b.id, grants: (['budgets','pricing'] as const).map(feature => ({ feature, expiresAt: new Date(now.getTime() + 3_600_000) })) }, actor: operator, now });
        });
        output.writeHead(204).end();
      } else if (input.method === 'GET' && action === 'desired' && operatorDirectory) {
        const snapshots = await Promise.all([readDesiredSettings(pool, a.id), readDesiredSettings(pool, b.id)]);
        output.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(snapshots.map(({ revision, value }) => ({ revision,
          brand: value.brand ? { name: value.brand.name, accent: value.brand.accent ?? null } : null, budgets: value.budgets, billing: value.billing }))));
      } else if (input.method === 'POST' && ['usage-offline', 'usage-online'].includes(action)) {
        runtimeProbeEnabled = action === 'usage-online';
        output.writeHead(204).end();
      } else if (input.method === 'POST' && action === 'usage-append' && !laterRow) {
        laterRow = true;
        assert.equal(await seedUsage(join(home, 'alpha'), 'alpha', true), true);
        output.writeHead(204).end();
      } else if (input.method === 'POST' && ['pause', 'release'].includes(action)) {
        paused = action === 'pause';
        output.writeHead(204).end();
      } else if (input.method === 'GET' && ['alpha-brand', 'beta-brand', 'alpha-html', 'beta-html'].includes(action)) {
        const html = action.endsWith('-html');
        const endpoint = new URL(html ? '/' : '/api/brand', action.startsWith('beta-') ? betaRuntime.origin : alphaRuntime.origin);
        const result = await new Promise<{ status: number; content: Buffer }>((resolve, reject) => {
          const request = httpsRequest(endpoint, { ca: tls.cert, timeout: 5_000 }, response => {
            const chunks: Buffer[] = [];
            response.on('data', chunk => chunks.push(chunk));
            response.once('error', reject);
            response.once('end', () => resolve({ status: response.statusCode ?? 502, content: Buffer.concat(chunks) }));
          });
          request.on('timeout', () => request.destroy(new Error('Fixture runtime read timed out')));
          request.once('error', reject).end();
        });
        output.writeHead(result.status, { 'content-type': html ? 'text/plain' : 'application/json' }).end(result.content);
      } else if (input.method === 'GET' && action === 'status') {
        output.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ paused, blockedPolls, calls, redeems }));
      } else output.writeHead(404).end();
    } catch { if (!output.headersSent) output.writeHead(502); output.end(); }
  });
  const controlOrigin = await listen(controls);
  cleanup.push(() => stopServer(controls));
  const publicCert = join(evidence, 'workspace-fixture.crt');
  await writeFile(publicCert, tls.cert, { mode: 0o600 });
  return { users, alpha: alphaRuntime, beta: betaRuntime, alternate: { id: alternate.id, name: alternate.name }, forbiddenWorkspaceId: restricted.id,
    controlUrl: `${controlOrigin}/${controlsId}`, certificate: publicCert, usageMonth: currentMonth,
    ...(operatorDirectory && operationAccounts ? { operations: { users: operationAccounts, operatorId: operatorDirectory.operatorId, colleagueId: operatorDirectory.colleagueId,
      unboundWorkspaceId: operatorDirectory.unboundWorkspaceId, alphaOrganizationId: alpha.id, betaOrganizationId: beta.id, names: { alpha: alpha.name, beta: beta.name,
        alphaWorkspace: a.name, betaWorkspace: b.name } } } : {}) };
}
