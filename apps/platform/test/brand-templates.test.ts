import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { transaction, migrate } from "../src/database.ts";
import { readDesiredSettings, replaceDesiredSettings } from "../src/runtime-settings.ts";
import { bindWorkspaceRuntime, databaseTime, replaceWorkspaceEntitlementSource } from "../src/workspace-access.ts";
import { operatorFixture } from "./operator-console-fixture.ts";
import { fixtureJson, startRuntimePlatformFixture } from "./runtime-fixture.ts";
import { runFixturePlatformOperator } from "./platform-operator-fixture.ts";

const base = "/operations/brand-templates";
async function body(response: Response, status = 200, code?: string) {
  assert.equal(response.status, status, await response.clone().text());
  assert.match(response.headers.get("cache-control") ?? "", /no-store/u);
  const data = await response.json();
  if (code) assert.equal(data.error.code, code);
  return data;
}

async function fixture() {
  const f = await operatorFixture();
  const post = (path: string, value: unknown, actor = f.operator) => f.request(`/api/platform/v1${path}`, fixtureJson(value, { cookie: actor.cookie }));
  const grant = async (features = ["branding", "budgets", "pricing"] as const) => transaction(f.pool, async db => {
    const now = await databaseTime(db);
    await replaceWorkspaceEntitlementSource(db, { workspaceId: f.alpha.id, sourceKind: "direct_operator", actor: { kind: "operator", id: f.operator.userId }, now,
      previousSourceId: null, nextSource: { id: f.alpha.id, grants: features.map(feature => ({ feature, expiresAt: new Date(now.getTime() + 3_600_000) })) } });
  });
  return { ...f, post, grant };
}

test("brand template revisions and durable receipts remain immutable across replay, archive and restart", { timeout: 75_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const create = { requestId: randomUUID(), label: " Studio ", brand: { name: " Studio ", accent: "#8855AA" } };
  await body(await f.post(base, create, f.owner), 403);
  const made = await body(await f.post(base, create), 201);
  assert.deepEqual(Object.keys(made).sort(), ["outcome", "requestId", "scope", "settingsRevision", "templateId", "templateRevision", "workspaceId"]);
  assert.equal(made.outcome, "created"); assert.equal(made.templateRevision, 1);
  assert.deepEqual(await body(await f.post(base, create), 201), made);
  await body(await f.post(base, { ...create, label: "Changed" }), 409, "operation_conflict");
  const id = made.templateId;
  const detail = await body(await f.get(`${base}/${id}/revisions/1`));
  assert.deepEqual(detail.brand, { name: "Studio", accent: "#8855AA" });
  assert.equal(detail.label, "Studio"); assert.equal(detail.archived, false);
  const revise = { requestId: randomUUID(), expectedHeadRevision: 1, label: "Studio next", brand: { name: "Studio next" } };
  const outcomes = await Promise.all([f.post(`${base}/${id}/revisions`, revise), f.post(`${base}/${id}/revisions`, { ...revise, requestId: randomUUID() })]);
  assert.deepEqual(outcomes.map(r => r.status).sort(), [200, 409]);
  await body(outcomes.find(r => r.status === 409)!, 409, "template_revision_conflict");
  const revisions = await body(await f.get(`${base}/${id}/revisions?limit=1`));
  assert.equal(revisions.items[0].revision, 2);
  assert.equal((await body(await f.get(`${base}/${id}/revisions?limit=1&cursor=${revisions.nextCursor}`))).items[0].revision, 1);
  const archived = await body(await f.post(`${base}/${id}/archive`, { requestId: randomUUID(), expectedHeadRevision: 2 }));
  assert.equal(archived.outcome, "archived");
  assert.equal((await body(await f.post(`${base}/${id}/archive`, { requestId: randomUUID(), expectedHeadRevision: 2 }))).outcome, "already_archived");
  assert.deepEqual(await body(await f.get(`${base}/${id}/revisions/1`)), { ...detail, archived: true });
  await body(await f.post(`${base}/${id}/revisions`, { ...revise, requestId: randomUUID(), expectedHeadRevision: 2 }), 409, "template_archived");
  const state = await f.pool.query("SELECT action,count(*)::int AS count FROM momo_audit_events WHERE action LIKE 'brand_template.%' GROUP BY action ORDER BY action");
  assert.deepEqual(state.rows, [{ action: "brand_template.archived", count: 1 }, { action: "brand_template.created", count: 1 }, { action: "brand_template.revised", count: 1 }]);
  const receiptPath = `/operations/brand-template-operations/${create.requestId}?scope=brand-template.create`;
  assert.deepEqual(await body(await f.get(receiptPath)), made);
  await body(await f.get(receiptPath, f.owner), 403);
  await migrate(f.pool);
  assert.deepEqual(await body(await f.get(receiptPath)), made);
  assert.deepEqual(await body(await f.post(base, create), 201), made);
  await f.changeOperator(f.operator.userId, false);
  await body(await f.get(receiptPath), 403);
  await body(await f.post(base, create), 403);
});

test("applying a template updates only one authorized ready workspace with revision conflicts and live feature checks", { timeout: 75_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const created = await body(await f.post(base, { requestId: randomUUID(), label: "Applied brand", brand: { name: "Applied brand" } }), 201);
  const path = `/operations/workspaces/${f.alpha.id}/brand-template-applications`;
  const input = { requestId: randomUUID(), templateId: created.templateId, templateRevision: 1, expectedSettingsRevision: 1 };
  await body(await f.post(path, input), 409, "workspace_not_ready");
  await f.grant();
  const binding = await transaction(f.pool, async db => {
    const result = await bindWorkspaceRuntime(db, { kind: "operator", id: f.operator.userId }, f.alpha.id, "https://fixture-brand.example.test");
    await db.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [f.alpha.id]);
    await replaceDesiredSettings(db, f.alpha.id, 0, { budgets: { monthlyUsd: 42 }, billing: { currency: "CNY", prices: { default: { inputPerMillion: 2, outputPerMillion: 3 } } } }, { kind: "operator", id: f.operator.userId });
    return result;
  });
  assert.ok(binding.bindingId);
  const before = await readDesiredSettings(f.pool, f.alpha.id), otherBefore = await readDesiredSettings(f.pool, f.beta.id);
  const target = await body(await f.get(`/operations/workspaces/${f.alpha.id}/brand-template-target`));
  assert.equal(target.brandingAllowed, true); assert.equal(target.settingsRevision, 1);
  assert.equal(target.sync.state, "awaiting_runtime");
  const results = await Promise.all([f.post(path, input), f.post(path, { ...input, requestId: randomUUID() })]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const saved = await body(results.find(r => r.status === 200)!);
  await body(results.find(r => r.status === 409)!, 409, "settings_revision_conflict");
  const after = await readDesiredSettings(f.pool, f.alpha.id);
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(after.value.budgets, before.value.budgets); assert.deepEqual(after.value.billing, before.value.billing);
  assert.deepEqual(await readDesiredSettings(f.pool, f.beta.id), otherBefore);
  assert.equal(saved.settingsRevision, 2); assert.equal(saved.outcome, "desired_saved");
  const unchanged = await body(await f.post(path, { ...input, requestId: randomUUID(), expectedSettingsRevision: 2 }));
  assert.equal(unchanged.outcome, "unchanged"); assert.equal(unchanged.settingsRevision, 2);
  await body(await f.post(path.replace(f.alpha.id, f.beta.id), { ...input, requestId: saved.requestId }), 409, "operation_conflict");
  await f.pool.query("UPDATE momo_product_entitlements SET revoked_at=clock_timestamp() WHERE workspace_id=$1 AND feature='branding'", [f.alpha.id]);
  await body(await f.post(path, { ...input, requestId: randomUUID(), expectedSettingsRevision: 2 }), 403, "feature_unavailable");
  assert.deepEqual(await body(await f.post(path, { ...input, requestId: saved.requestId })), saved);
  assert.deepEqual(await readDesiredSettings(f.pool, f.alpha.id), after);
  await f.post(`${base}/${created.templateId}/archive`, { requestId: randomUUID(), expectedHeadRevision: 1 });
  assert.deepEqual(await body(await f.post(path, { ...input, requestId: saved.requestId })), saved);
  await body(await f.post(path, { ...input, requestId: randomUUID(), expectedSettingsRevision: 2 }), 409, "template_archived");
});

function rawSize(origin: string, path: string, size: number, chunked = false) {
  return new Promise<number>((resolve, reject) => {
    const request = httpRequest(origin, { path, method: "POST", headers: { "content-type": "application/json", ...(chunked ? {} : { "content-length": size }) } }, response => {
      response.resume(); response.once("end", () => { resolve(response.statusCode!); request.destroy(); });
    });
    request.once("error", reject).setTimeout(4_000, () => request.destroy(new Error("Body limit fixture timed out")));
    if (!chunked) request.flushHeaders();
    else { request.write(Buffer.alloc(300_000)); request.end(Buffer.alloc(size - 300_000)); }
  });
}

test("template envelopes, image assets and exact request body limits reject malformed writes", { timeout: 60_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const input = { requestId: randomUUID(), label: "Images", brand: { name: "Images" } };
  const url = `${f.platformOrigin}/api/platform/v1${base}`;
  await body(await fetch(url, fixtureJson(input, { cookie: f.operator.cookie })), 403, "origin_required");
  await body(await fetch(url, { ...fixtureJson(input, { cookie: f.operator.cookie, origin: f.platformOrigin }), headers: { cookie: f.operator.cookie, origin: f.platformOrigin, "content-type": "text/plain" } }), 415, "json_required");
  for (const invalid of [{ ...input, extra: true }, { ...input, brand: null }, { ...input, brand: { name: "Images", inline: "<svg/>" } },
    ...["<svg/>", "data:text/html,%3Csvg%3E", "data:image/png;base64,broken", "data:image/svg+xml,<svg/>", "https://user:pass@example.test/a.png", "https://example.test\\a.png", "https://example.test/\nsecret", "javascript:alert(1)"].map(logo => ({ ...input, brand: { name: "Images", logo } }))]) {
    await body(await f.post(base, invalid), 400, "invalid_request");
  }
  const inline = (size: number) => "data:image/svg+xml," + "a".repeat(size - "data:image/svg+xml,".length);
  const valid = { ...input, brand: { name: "Images", logo: inline(300_000), favicon: inline(120_000) } };
  const saved = await body(await f.post(base, valid), 201);
  assert.equal((await body(await f.get(`${base}/${saved.templateId}/revisions/1`))).brand.logo.length, 300_000);
  const listing = await body(await f.get(base));
  assert.equal(listing.items[0].id, saved.templateId); assert.ok(!JSON.stringify(listing).includes("data:image"));
  const paths = [`/api/platform/v1${base}`, `/api/platform/v1${base}/${saved.templateId}/revisions`];
  for (const path of paths) {
    assert.equal(await rawSize(f.platformOrigin, path, 524_289), 413);
    assert.equal(await rawSize(f.platformOrigin, path, 524_289, true), 413);
    assert.equal(await rawSize(f.platformOrigin, path + "?ignored", 65_537), 413);
  }
  assert.equal(await rawSize(f.platformOrigin, paths[0].replace("brand-templates", "%62rand-templates"), 65_537), 413);
  await body(await f.get(`/operations/brand-template-operations/${input.requestId}?scope=software-plans`), 400);
  assert.equal((await f.pool.query("SELECT count(*)::int AS count FROM momo_brand_template_heads")).rows[0].count, 1);
  await assert.rejects(f.pool.query("UPDATE momo_brand_template_revisions SET label='forbidden' WHERE template_id=$1", [saved.templateId]), { code: "23514" });
});

test("operator CLI uses a verified account bearer and the same recoverable HTTP operation", { timeout: 60_000 }, async t => {
  const f = await startRuntimePlatformFixture(); t.after(() => f.close());
  const home = await mkdtemp(join(tmpdir(), "momo-brand-cli-")); t.after(() => rm(home, { recursive: true, force: true }));
  const email = "directory-operator@example.test";
  assert.equal((await f.request("/api/auth/email-otp/send-verification-otp", fixtureJson({ email, type: "sign-in" }))).status, 200);
  const signed = await f.request("/api/auth/sign-in/email-otp", fixtureJson({ email, otp: f.takeOtp(email) }));
  assert.equal(signed.status, 200);
  const bearer = signed.headers.get("set-auth-token"); assert.ok(bearer);
  const { user } = await signed.json();
  const cookie = signed.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
  const connection = f.pool.options.connectionString;
  if (!connection || new URL(connection).hostname !== "127.0.0.1") throw new Error("Expected fixture database.");
  const databaseFile = join(home, "database-url");
  await writeFile(databaseFile, connection, { mode: 0o600 });
  await runFixturePlatformOperator(home, databaseFile, "grant", user.id);
  const tokenFile = join(home, "account-token"), inputFile = join(home, "input.json");
  await writeFile(tokenFile, bearer, { mode: 0o600 });
  const input = { requestId: randomUUID(), label: "CLI brand", brand: { name: "CLI brand" } };
  const receipt = await body(await f.request(`/api/platform/v1${base}`, fixtureJson(input, { cookie })), 201);
  await writeFile(inputFile, JSON.stringify({ operation: "create", body: input }), { mode: 0o600 });
  const cli = fileURLToPath(new URL("../scripts/brand-templates.ts", import.meta.url));
  const run = () => promisify(execFile)(process.execPath, ["--experimental-strip-types", cli, "--origin", f.platformOrigin, "--input", inputFile, "--token-file", tokenFile],
    { env: { PATH: process.env.PATH, HOME: home }, timeout: 20_000 });
  assert.deepEqual(JSON.parse((await run()).stdout), receipt);
  await writeFile(inputFile, JSON.stringify({ operation: "receipt", requestId: input.requestId, scope: "brand-template.create" }));
  assert.deepEqual(JSON.parse((await run()).stdout), receipt);
  assert.equal((await f.pool.query("SELECT count(*)::int AS count FROM momo_audit_events WHERE action='brand_template.created' AND resource_id=$1", [input.requestId])).rows[0].count, 1);
  await chmod(tokenFile, 0o644);
  await assert.rejects(run(), error => { assert.ok(error instanceof Error); assert.ok(!error.message.includes(bearer)); return true; });
  await chmod(tokenFile, 0o600);
  await runFixturePlatformOperator(home, databaseFile, "revoke", user.id);
  await assert.rejects(run(), error => { assert.ok(error instanceof Error); assert.match(error.message, /http_403/u); assert.ok(!error.message.includes(bearer)); return true; });
});
