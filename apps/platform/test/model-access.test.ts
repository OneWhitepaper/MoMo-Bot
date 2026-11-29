import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { test } from "node:test";
import type { OrganizationSummary } from "@momo/platform-contracts";
import { readConfig } from "../src/config.ts";
import { hashRuntimeToken, listAssignedModels, requireAssignedModel, resolveModelSubject, validateModelAssignment } from "../src/model-access.ts";
import { sealRuntimeSecret, openRuntimeSecret } from "../src/runtime-secrets.ts";
import { startRuntimePlatformFixture } from "./runtime-fixture.ts";

const exec = promisify(execFile);
const assignment = { catalog: { anthropic: ["claude-fixture"], openai: ["gpt-fixture"], openrouter: ["router/fixture:free"] }, credentialQuota: "2147483647", credentialTtlSeconds: 300 };
const token = (prefix: string) => prefix + randomBytes(32).toString("base64url");
const errorCode = (code: string) => (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === code;

function jsonRequest(method: string, cookie: string, body?: unknown): RequestInit {
  return { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) };
}

test("operator assignments enforce clean provider lists, exact integer quotas and TTL bounds", () => {
  assert.deepEqual(validateModelAssignment(assignment), { ...assignment, revision: 1 });
  assert.equal(validateModelAssignment({ ...assignment, credentialQuota: "1", credentialTtlSeconds: 86400 }).credentialQuota, "1");
  for (const quota of [0, 1, "0", "01", "1.0", "1e3", "2147483648", "9007199254740993", " 1", "1\n", "+1"]) {
    assert.throws(() => validateModelAssignment({ ...assignment, credentialQuota: quota }));
  }
  for (const ttl of ["300", 299, 86401, 300.5]) assert.throws(() => validateModelAssignment({ ...assignment, credentialTtlSeconds: ttl }));
  assert.throws(() => validateModelAssignment({ ...assignment, catalog: { ...assignment.catalog, anthropic: ["duplicate", "duplicate"] } }));
  assert.throws(() => validateModelAssignment({ ...assignment, catalog: { ...assignment.catalog, openai: Array.from({ length: 49 }, (_, i) => `model-${i}`) } }));
  assert.throws(() => validateModelAssignment({ ...assignment, catalog: { ...assignment.catalog, openai: ["bad\nmodel"] } }));
  assert.throws(() => validateModelAssignment({ ...assignment, billingAccountId: randomUUID() }));
  const scoped = validateModelAssignment({ ...assignment, catalog: { ...assignment.catalog, openai: ["claude-fixture"] } });
  requireAssignedModel(scoped, "openai", "claude-fixture");
  assert.throws(() => requireAssignedModel(scoped, "openrouter", "claude-fixture"), errorCode("model_not_allowed"));
});

test("assigned model discovery cannot expand a wallet's available catalog", async () => {
  const account = randomUUID();
  const visited: Array<string | undefined> = [];
  const catalog = await listAssignedModels({ async listModels(accountId, page) {
    assert.equal(accountId, account);
    visited.push(page?.cursor);
    return page?.cursor === "page-2"
      ? { items: [{ id: "gpt-fixture" }], nextCursor: "page-2" }
      : { items: [{ id: "claude-fixture" }, { id: "unassigned" }], nextCursor: "page-2" };
  } }, account, validateModelAssignment(assignment));
  assert.deepEqual(visited, [undefined, "page-2"]);
  assert.deepEqual(catalog, { anthropic: ["claude-fixture"], openai: ["gpt-fixture"], openrouter: [] });
});

test("runtime config accepts an independent canonical 32-byte key only", () => {
  const key = randomBytes(32).toString("base64url");
  const env = { MOMO_PLATFORM_AUTH_SECRET: randomBytes(48).toString("base64url"), MOMO_PLATFORM_DATABASE_URL: "postgresql://fixture.invalid/unused", MOMO_PLATFORM_SMTP_URL: "smtp://127.0.0.1:1", MOMO_PLATFORM_EMAIL_FROM: "fixture@example.test" };
  assert.equal(readConfig(env).runtimeKey, undefined);
  assert.deepEqual(readConfig({ ...env, MOMO_PLATFORM_RUNTIME_KEY: key }).runtimeKey, Buffer.from(key, "base64url"));
  for (const invalid of [key + "=", key + "\n", randomBytes(31).toString("base64url")]) assert.throws(() => readConfig({ ...env, MOMO_PLATFORM_RUNTIME_KEY: invalid }), /runtime key/);
  assert.throws(() => readConfig({ ...env, MOMO_PLATFORM_AUTH_SECRET: key, MOMO_PLATFORM_RUNTIME_KEY: key }), /independent/);
  assert.throws(() => readConfig({ ...env, MOMO_PLATFORM_GATEWAY_ORIGIN: "http://127.0.0.1:1", MOMO_PLATFORM_GATEWAY_CREDENTIAL: key, MOMO_PLATFORM_RUNTIME_KEY: key }), /independent/);
});

test("runtime secret cannot move to another subject or context", () => {
  const key = randomBytes(32);
  const context = { version: 1 as const, purpose: "gateway", subjectId: "device-a", keyId: "7", operationId: "op-a", expiresAt: 1_800_000_000 };
  const sealed = sealRuntimeSecret(key, context, "sk-fixture-secret");
  assert.equal(openRuntimeSecret(key, context, sealed), "sk-fixture-secret");
  for (const changed of [{ subjectId: "device-b" }, { purpose: "desktop_gateway" }, { keyId: "8" }, { operationId: "op-b" }, { expiresAt: 1_800_000_001 }]) {
    assert.throws(() => openRuntimeSecret(key, { ...context, ...changed }, sealed));
  }
  assert.throws(() => openRuntimeSecret(randomBytes(32), context, sealed));
  assert.throws(() => openRuntimeSecret(key, context, `${sealed}a`));
  assert.equal(sealed.includes("sk-fixture-secret"), false);
  assert.notEqual(sealed, sealRuntimeSecret(key, context, "sk-fixture-secret"));
});

test("model access stays bound to tenant, purpose and live authorization in PostgreSQL", { timeout: 120_000 }, async t => {
  const signalListeners = () => [process.listeners("SIGINT"), process.listeners("SIGTERM")];
  const initialListeners = signalListeners();
  const fixture = await startRuntimePlatformFixture();
  t.after(async () => {
    const closing = fixture.close();
    assert.equal(closing, fixture.close());
    await closing;
    assert.deepEqual(signalListeners(), initialListeners);
  });
  const { pool } = fixture;
  const evidence = (event: string, attributes: Record<string, string> = {}) => appendFile(join(fixture.evidenceDirectory, "evidence.jsonl"), `${JSON.stringify({ event, ...attributes })}\n`);
  const expectSqlReject = async (name: string, query: Promise<unknown>, sqlState: string) => {
    await assert.rejects(query, errorCode(sqlState));
    await evidence(name, { sqlState });
  };
  const owner = await fixture.login("owner@example.test");
  const member = await fixture.login("member@example.test");
  const addOrg = async (name: string) => {
    const response = await fixture.request("/api/platform/v1/organizations", jsonRequest("POST", owner.cookie, { name }));
    assert.equal(response.status, 201);
    return (await response.json() as { organization: OrganizationSummary }).organization.id;
  };
  const org = await addOrg("Fixture organization");
  const otherOrg = await addOrg("Other fixture organization");
  const account = async (id: string) => (await pool.query<{ id: string }>("SELECT id FROM momo_billing_accounts WHERE organization_id = $1", [id])).rows[0].id;
  const accountId = await account(org);
  const otherAccountId = await account(otherOrg);
  const addMembership = async (role: "admin" | "member") => (await pool.query<{ authorization_version: number }>(
    "INSERT INTO momo_memberships (organization_id,user_id,role) VALUES ($1,$2,$3) RETURNING authorization_version", [org, member.userId, role],
  )).rows[0].authorization_version;
  const initialVersion = await addMembership("admin");
  const deviceId = randomUUID(), workspaceId = randomUUID(), bindingId = randomUUID();
  const desktop = token("omg_"), workspace = token("omb_workspace_"), confused = token("omg_"), device = token("omd_"), binding = token("momo_runtime_");
  const insertDevice = (id: string, secret: string, version: number) => pool.query(`INSERT INTO momo_desktop_devices
    (id,organization_id,user_id,name,platform,credential_hash,credential_expires_at,authorization_version)
    VALUES ($1,$2,$3,'Fixture device','linux',$4,now() + interval '1 hour',$5)`, [id, org, member.userId, hashRuntimeToken(secret), version]);
  await insertDevice(deviceId, device, initialVersion);
  const windowsDevice = (await pool.query(`INSERT INTO momo_desktop_devices
    (id,organization_id,user_id,name,platform,credential_hash,credential_expires_at,authorization_version)
    VALUES ($1,$2,$3,$4,'win32',$5,now() + interval '1 hour',$6) RETURNING name, platform`,
  [randomUUID(), otherOrg, owner.userId, "W".repeat(100), hashRuntimeToken(token("omd_")), initialVersion])).rows[0];
  assert.deepEqual(windowsDevice, { name: "W".repeat(100), platform: "win32" });
  await evidence("windows_wire_device_round_tripped");
  await pool.query("INSERT INTO momo_workspaces (id,organization_id,name,slug,status) VALUES ($1,$2,'Fixture space','fixture-space','running')", [workspaceId, otherOrg]);
  const bind = (id: string, origin: string, hash: string) => pool.query("INSERT INTO momo_runtime_bindings (id,workspace_id,organization_id,origin,token_hash) VALUES ($1,$2,$3,$4,$5)", [id, workspaceId, otherOrg, origin, hash]);
  await bind(bindingId, fixture.platformOrigin, hashRuntimeToken(binding));
  await expectSqlReject("duplicate_active_binding", bind(randomUUID(), fixture.platformOrigin, hashRuntimeToken(token("momo_runtime_"))), "23505");
  await expectSqlReject("inexact_binding_origin", bind(randomUUID(), "http://outside.example.test/path", hashRuntimeToken(token("momo_runtime_"))), "23514");
  const insertAssignment = (orgId: string, spaceId: string | null, catalog: typeof assignment.catalog, quota: string) => pool.query(`INSERT INTO momo_model_assignments
    (id,organization_id,workspace_id,catalog,credential_quota,credential_ttl_seconds) VALUES ($1,$2,$3,$4,$5,300)`, [randomUUID(), orgId, spaceId, catalog, quota]);
  await expectSqlReject("cross_tenant_workspace_assignment", insertAssignment(org, workspaceId, assignment.catalog, "1"), "23503");
  await expectSqlReject("duplicate_provider_model", insertAssignment(org, null, { ...assignment.catalog, anthropic: ["duplicate", "duplicate"] }, "1"), "23514");
  await expectSqlReject("fractional_quota", insertAssignment(org, null, assignment.catalog, "1.5"), "22P02");
  await expectSqlReject("quota_above_limit", insertAssignment(org, null, assignment.catalog, "2147483648"), "22003");
  const encryptionKey = randomBytes(32);
  const bearerExpiry = Math.trunc(Date.now() / 1000) + 3600;
  const storeBearer = (purpose: string, secret: string, organizationId: string, desktopId: string | null, workspaceBindingId: string | null, metadata?: { assignmentId?: string; credentialId?: string; revoked?: boolean }) => {
    const id = randomUUID();
    const context = { version: 1 as const, purpose, subjectId: desktopId ?? workspaceBindingId!, keyId: id, operationId: id, expiresAt: bearerExpiry };
    return pool.query(`INSERT INTO momo_model_bearers
      (id,purpose,organization_id,device_id,binding_id,token_hash,sealed_value,expires_at,authority_expires_at,authorization_version,assignment_id,assignment_revision,credential_id,revoked_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,to_timestamp($8),CASE WHEN $9::uuid IS NOT NULL THEN to_timestamp($8) END,
        CASE WHEN $9 IS NOT NULL THEN 1 END,$9,CASE WHEN $9 IS NOT NULL THEN 1 END,$10,CASE WHEN $11 THEN now() END)`,
    [id, purpose, organizationId, desktopId, workspaceBindingId, hashRuntimeToken(secret), sealRuntimeSecret(encryptionKey, context, secret), bearerExpiry, metadata?.assignmentId, metadata?.credentialId, metadata?.revoked ?? (purpose === "workspace_gateway" && !metadata)]);
  };
  await expectSqlReject("cross_tenant_desktop_bearer", storeBearer("desktop_gateway", desktop, otherOrg, deviceId, null), "23503");
  await expectSqlReject("cross_tenant_workspace_bearer", storeBearer("workspace_gateway", workspace, org, null, bindingId), "23503");
  await expectSqlReject("dual_subject_bearer", storeBearer("desktop_gateway", desktop, org, deviceId, bindingId), "23514");
  await storeBearer("desktop_gateway", desktop, org, deviceId, null);
  await expectSqlReject("workspace_bearer_requires_authority", storeBearer("workspace_gateway", workspace, otherOrg, null, bindingId, { revoked: false }), "23514");
  const persisted = (await pool.query<{ id: string; sealed_value: string }>("SELECT id, sealed_value FROM momo_model_bearers WHERE token_hash = $1", [hashRuntimeToken(desktop)])).rows[0];
  const context = { version: 1 as const, purpose: "desktop_gateway", subjectId: deviceId, keyId: persisted.id, operationId: persisted.id, expiresAt: bearerExpiry };
  assert.ok(openRuntimeSecret(encryptionKey, context, persisted.sealed_value) === desktop);
  assert.throws(() => openRuntimeSecret(encryptionKey, { ...context, subjectId: bindingId }, persisted.sealed_value));
  await evidence("stored_bearer_aad_checked", { deviceId, bindingId });
  const desktopRoute = { kind: "desktop" } as const;
  const workspaceRoute = { kind: "workspace", slug: "fixture-space" } as const;
  await assert.rejects(resolveModelSubject(pool, desktop, desktopRoute), errorCode("model_assignment_missing"));
  await assert.rejects(resolveModelSubject(pool, workspace, workspaceRoute), errorCode("invalid_model_bearer"));
  for (const wrong of [workspace, confused, device, binding, owner.cookie, `omg_${"A".repeat(42)}B`]) {
    await assert.rejects(resolveModelSubject(pool, wrong, desktopRoute), errorCode("invalid_model_bearer"));
  }
  await assert.rejects(resolveModelSubject(pool, workspace, { ...workspaceRoute, slug: "wrong-space" }), errorCode("invalid_model_bearer"));
  await assert.rejects(resolveModelSubject(pool, desktop, workspaceRoute), errorCode("invalid_model_bearer"));
  await evidence("purpose_slug_and_assignment_denials_checked");
  assert.equal((await fixture.request(`/api/platform/v1/organizations/${org}/model-assignment`, jsonRequest("PUT", owner.cookie, assignment))).status, 404);

  const cli = new URL("../scripts/model-access.ts", import.meta.url);
  const operatorDirectory = await mkdtemp(join(tmpdir(), "momo-runtime-operator-"));
  t.after(() => rm(operatorDirectory, { force: true, recursive: true }));
  const inputFile = join(operatorDirectory, "assignment.json");
  const urlFile = join(operatorDirectory, "database-url");
  const connection = pool.options as { connectionString?: string };
  assert.ok(connection.connectionString);
  await writeFile(inputFile, JSON.stringify(assignment), { mode: 0o600 });
  await writeFile(urlFile, connection.connectionString, { mode: 0o600 });
  try {
    const runOperator = async (target: "--organization" | "--workspace", id: string) => (await exec(process.execPath, ["--experimental-strip-types", cli.pathname, "set", target, id, "--file", inputFile, "--database-url-file", urlFile], { env: { PATH: process.env.PATH } })).stdout;
    assert.match(await runOperator("--organization", org), /"revision":1/);
    assert.match(await runOperator("--workspace", workspaceId), /"revision":1/);
    assert.equal((await pool.query("SELECT 1 FROM momo_audit_events WHERE action = 'model_assignment.set' AND actor_user_id IS NULL")).rowCount, 2);
    await assert.rejects(resolveModelSubject(pool, desktop, desktopRoute), errorCode("runtime_credential_pending"));
    const insertCredential = (id: string, orgId: string, wallet: string, desktopId: string | null, workspaceBindingId: string | null) => pool.query(`INSERT INTO momo_runtime_credentials
      (id,account_id,organization_id,device_id,binding_id,assignment_revision,operation_id,gateway_key_id,sealed_key,expires_at,status,authorization_version,authority_expires_at)
      VALUES ($1,$2,$3,$4,$5,1,$6,$7,'fixture-key-ciphertext',now() + interval '1 hour','ready',$8,CASE WHEN $5::uuid IS NOT NULL THEN now() + interval '1 hour' END)`, [id, wallet, orgId, desktopId, workspaceBindingId, randomUUID(), desktopId ? "7" : "8", desktopId ? initialVersion : 1]);
    const credentialId = randomUUID(), workspaceCredentialId = randomUUID();
    await expectSqlReject("cross_tenant_runtime_wallet", insertCredential(randomUUID(), org, otherAccountId, deviceId, null), "23503");
    await expectSqlReject("cross_tenant_runtime_device", insertCredential(randomUUID(), otherOrg, otherAccountId, deviceId, null), "23503");
    await expectSqlReject("dual_subject_runtime_credential", insertCredential(randomUUID(), org, accountId, deviceId, bindingId), "23514");
    await insertCredential(credentialId, org, accountId, deviceId, null);
    await insertCredential(workspaceCredentialId, otherOrg, otherAccountId, null, bindingId);
    const workspaceAssignment = (await pool.query<{ id: string }>("SELECT id FROM momo_model_assignments WHERE workspace_id=$1", [workspaceId])).rows[0].id;
    const metadata = { assignmentId: workspaceAssignment, credentialId: workspaceCredentialId };
    await storeBearer("workspace_gateway", workspace, otherOrg, null, bindingId, metadata);
    await storeBearer("workspace_gateway", confused, otherOrg, null, bindingId, { ...metadata, revoked: true });
    await pool.query("INSERT INTO momo_product_entitlement_sources(kind,id,workspace_id) VALUES ('direct_operator',$1,$1)", [workspaceId]);
    await pool.query(`INSERT INTO momo_product_entitlements(workspace_id,source_kind,source_id,feature,expires_at,operator_id)
      VALUES ($1,'direct_operator',$1,'managedModels',now()+interval '1 hour','fixture')`, [workspaceId]);
    await assert.rejects(resolveModelSubject(pool, desktop, desktopRoute), errorCode("runtime_credential_pending"));
    await pool.query("INSERT INTO momo_gateway_bindings (account_id, wallet_id) VALUES ($1,'11'), ($2,'12')", [accountId, otherAccountId]);
    const workspaceBearerId = (await pool.query<{ id: string }>("SELECT id FROM momo_model_bearers WHERE token_hash = $1", [hashRuntimeToken(workspace)])).rows[0].id;
    assert.deepEqual(await resolveModelSubject(pool, desktop, desktopRoute), { subject: { kind: "desktop", organizationId: org, deviceId, userId: member.userId }, billingAccountId: accountId, credentialId, bearerId: persisted.id, assignment: { ...assignment, revision: 1 } });
    assert.deepEqual(await resolveModelSubject(pool, workspace, workspaceRoute), { subject: { kind: "workspace", organizationId: otherOrg, workspaceId, bindingId }, billingAccountId: otherAccountId, credentialId: workspaceCredentialId, bearerId: workspaceBearerId, assignment: { ...assignment, revision: 1 } });
    const incompatibleModels = ["fixture::v1", "x".repeat(201), "gpt@fixture"];
    for (const model of incompatibleModels) {
      await writeFile(inputFile, JSON.stringify({ ...assignment, catalog: { ...assignment.catalog, openai: ["gpt-fixture", model] } }));
      await assert.rejects(runOperator("--organization", org), { code: 1 });
    }
    const wideCatalog = { ...assignment.catalog, openai: ["gpt-fixture", ...incompatibleModels] };
    await expectSqlReject("incompatible_desktop_catalog", pool.query(`UPDATE momo_model_assignments SET catalog = $2
      WHERE organization_id = $1 AND workspace_id IS NULL`, [org, wideCatalog]), "23514");
    assert.equal((await resolveModelSubject(pool, desktop, desktopRoute)).assignment.revision, 1);
    assert.equal((await pool.query("SELECT 1 FROM momo_runtime_jobs WHERE credential_id=$1", [credentialId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM momo_audit_events WHERE action = 'model_assignment.set'")).rowCount, 2);
    await writeFile(inputFile, JSON.stringify(assignment));
    async function checkPredicate(update: (value: Date | number) => Promise<unknown>, invalid: Date | number, valid: Date | number, code: string, event: string) {
      await update(invalid);
      await assert.rejects(resolveModelSubject(pool, desktop, desktopRoute), errorCode(code));
      await update(valid);
      assert.equal((await resolveModelSubject(pool, desktop, desktopRoute)).credentialId, credentialId);
      await evidence(event, { credentialId });
    }
    const expired = new Date(0), future = new Date(bearerExpiry * 1000);
    await checkPredicate(value => pool.query("UPDATE momo_model_bearers SET expires_at = $1 WHERE id = $2", [value, persisted.id]),
      expired, future, "invalid_model_bearer", "desktop_bearer_expiry_checked");
    await checkPredicate(value => pool.query("UPDATE momo_desktop_devices SET credential_expires_at = $1 WHERE id = $2", [value, deviceId]),
      expired, future, "invalid_model_bearer", "desktop_device_expiry_checked");
    await checkPredicate(value => pool.query("UPDATE momo_runtime_credentials SET expires_at = $1 WHERE id = $2", [value, credentialId]),
      expired, future, "runtime_credential_pending", "ready_key_expiry_checked");
    await checkPredicate(value => pool.query("UPDATE momo_model_assignments SET revision = $1 WHERE organization_id = $2 AND workspace_id IS NULL", [value, org]),
      2, 1, "runtime_credential_pending", "assignment_revision_predicate_checked");
    await evidence("subjects_authorized", { organizationId: org, otherOrganizationId: otherOrg, deviceId, workspaceId, bindingId, credentialId, workspaceCredentialId });
    await pool.query("UPDATE momo_workspaces SET status='suspended' WHERE id=$1", [workspaceId]);
    await assert.rejects(resolveModelSubject(pool, workspace, workspaceRoute), errorCode("invalid_model_bearer"));
    const memberPath = `/api/platform/v1/organizations/${org}/members/${member.userId}`;
    const changed = await fixture.request(memberPath, jsonRequest("PATCH", owner.cookie, { role: "member" }));
    assert.equal(changed.status, 204);
    await assert.rejects(resolveModelSubject(pool, desktop, desktopRoute), errorCode("invalid_model_bearer"));
    const state = await pool.query(`SELECT m.authorization_version, d.revoked_at IS NOT NULL AS device_revoked,
      b.revoked_at IS NOT NULL AS bearer_revoked, c.status, j.kind, j.attempts FROM momo_memberships m
      JOIN momo_desktop_devices d USING (organization_id,user_id) JOIN momo_model_bearers b ON b.device_id=d.id
      JOIN momo_runtime_credentials c ON c.device_id=d.id JOIN momo_runtime_jobs j ON j.credential_id=c.id
      WHERE d.id=$1`, [deviceId]);
    const [{ authorization_version: reducedVersion, ...revocation }] = state.rows;
    assert.ok(reducedVersion > initialVersion);
    assert.deepEqual(revocation, { device_revoked: true, bearer_revoked: true, status: "revoking", kind: "revoke", attempts: 0 });
    const secondDeviceId = randomUUID();
    const secondBearer = token("omg_");
    await insertDevice(secondDeviceId, token("omd_"), reducedVersion);
    await storeBearer("desktop_gateway", secondBearer, org, secondDeviceId, null);
    await pool.query(`INSERT INTO momo_runtime_credentials
      (id,account_id,organization_id,device_id,assignment_revision,operation_id,expires_at,status,authorization_version)
      VALUES ($1,$2,$3,$4,1,$5,now() + interval '1 hour','pending',$6)`, [randomUUID(), accountId, org, secondDeviceId, randomUUID(), reducedVersion]);
    await assert.rejects(resolveModelSubject(pool, secondBearer, desktopRoute), errorCode("runtime_credential_pending"));
    const removed = await fixture.request(memberPath, jsonRequest("DELETE", owner.cookie));
    assert.equal(removed.status, 204);
    assert.equal((await pool.query("SELECT 1 FROM momo_memberships WHERE organization_id=$1 AND user_id=$2", [org, member.userId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM momo_runtime_jobs WHERE credential_id=$1", [credentialId])).rowCount, 1);
    assert.equal((await pool.query(`SELECT 1 FROM momo_runtime_jobs j JOIN momo_runtime_credentials c ON c.id = j.credential_id
      WHERE c.device_id = $1 AND c.status = 'revoking' AND j.kind = 'revoke'`, [secondDeviceId])).rowCount, 1);
    await assert.rejects(resolveModelSubject(pool, secondBearer, desktopRoute), errorCode("invalid_model_bearer"));
    assert.ok(await addMembership("member") > reducedVersion);
    await assert.rejects(resolveModelSubject(pool, desktop, desktopRoute), errorCode("invalid_model_bearer"));
    await assert.rejects(resolveModelSubject(pool, secondBearer, desktopRoute), errorCode("invalid_model_bearer"));
    await evidence("rejoined_member_still_denied", { deviceId, secondDeviceId });
    await expectSqlReject("desktop_tombstone_retained", pool.query("DELETE FROM momo_desktop_devices WHERE id=$1", [deviceId]), "23503");
    await expectSqlReject("binding_tombstone_retained", pool.query("DELETE FROM momo_runtime_bindings WHERE id=$1", [bindingId]), "23503");
    await pool.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [workspaceId]);
    await writeFile(inputFile, JSON.stringify({ ...assignment, catalog: wideCatalog }));
    assert.match(await runOperator("--workspace", workspaceId), /"revision":2/);
    assert.deepEqual((await pool.query<{ catalog: typeof wideCatalog }>("SELECT catalog FROM momo_model_assignments WHERE workspace_id = $1", [workspaceId])).rows[0].catalog, wideCatalog);
    await evidence("workspace_catalog_keeps_native_ids", { workspaceId });
    await assert.rejects(resolveModelSubject(pool, workspace, workspaceRoute), errorCode("invalid_model_bearer"));
    assert.equal((await pool.query("SELECT 1 FROM momo_runtime_jobs WHERE credential_id=$1 AND kind='revoke'", [workspaceCredentialId])).rowCount, 1);
  } finally {
    await Promise.all([rm(inputFile, { force: true }), rm(urlFile, { force: true })]);
  }
});

interface OwnedContainer { id: string; name: string; owner: string }

for (const phase of ["startup", "listening"] as const) test(`runtime fixture removes its own PostgreSQL container when interrupted during ${phase}`, { timeout: 30_000 }, async t => {
  const docker = (await exec("which", ["docker"])).stdout.trim();
  const temp = await mkdtemp(join(tmpdir(), "momo-runtime-interrupt-"));
  const marker = join(temp, "container.json");
  t.after(() => rm(temp, { recursive: true, force: true }));
  await writeFile(join(temp, "docker"), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(docker)}, args, { encoding: 'utf8' });
if (args[0] === 'run' && result.status === 0) {
  const id = result.stdout.trim();
  const name = args[args.indexOf('--name') + 1];
  const owner = args.find(arg => arg.startsWith('momo.fixture.owner=')).slice('momo.fixture.owner='.length);
  writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ id, name, owner }));
  if (${phase === "startup"}) {
    const parent = process.ppid;
    setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 25);
    return;
  }
}
process.stdout.write(result.stdout ?? '');
process.stderr.write(result.stderr ?? '');
process.exitCode = result.status ?? 1;
`, { mode: 0o700 });
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
import { startRuntimePlatformFixture } from ${JSON.stringify(new URL("./runtime-fixture.ts", import.meta.url).href)};
try { await startRuntimePlatformFixture(); }
catch (error) { if (error.name !== 'AbortError') throw error; }
`], { env: { PATH: `${temp}:${process.env.PATH}`, TMPDIR: temp }, stdio: ["ignore", "pipe", "pipe"] });
  assert.ok(child.pid);
  const exited = once(child, "exit");
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  child.stderr.resume();
  let container: OwnedContainer | undefined;
  async function inspect(id: string) {
    try { return JSON.parse((await exec(docker, ["inspect", "--format", '{"id":{{json .Id}},"name":{{json .Name}},"owner":{{json (index .Config.Labels "momo.fixture.owner")}}}', id], { timeout: 5_000 })).stdout) as OwnedContainer; }
    catch (error) {
      if (typeof error === "object" && error !== null && "stderr" in error && /no such (object|container)/i.test(String(error.stderr))) return null;
      throw error;
    }
  }
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try { container = JSON.parse(await readFile(marker, "utf8")) as OwnedContainer; }
      catch (error) { if (!errorCode("ENOENT")(error)) throw error; }
      if (container && (phase === "startup" || output.includes("Runtime platform fixture http://127.0.0.1:"))) break;
      await delay(25);
    }
    assert.ok(container, "The Docker invocation must create the fixture container before interruption");
    const origin = output.match(/Runtime platform fixture (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (phase === "listening") assert.ok(origin);
    const fixtureContainer = container;
    const actual = await inspect(fixtureContainer.id);
    assert.deepEqual(actual, { ...fixtureContainer, name: `/${fixtureContainer.name}` });
    assert.equal(child.kill("SIGTERM"), true);
    const [code, signal] = await Promise.race([exited, delay(10_000, undefined, { ref: false }).then(() => { throw new Error("Interrupted runtime fixture did not exit"); })]);
    assert.equal(await inspect(fixtureContainer.id), null, `Interrupted fixture left container ${fixtureContainer.id}`);
    assert.deepEqual({ code, signal }, { code: 143, signal: null });
    if (origin) await assert.rejects(fetch(new URL("/healthz", origin), { signal: AbortSignal.timeout(2_000) }),
      error => error instanceof Error && errorCode("ECONNREFUSED")(error.cause));
    t.diagnostic(`SIGTERM during ${phase}: PID ${child.pid}, container ${fixtureContainer.id} confirmed absent${origin ? `, listener ${new URL(origin).port} closed` : ""}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    if (container) {
      const actual = await inspect(container.id);
      if (actual) {
        assert.deepEqual(actual, { ...container, name: `/${container.name}` });
        await exec(docker, ["rm", "--force", container.id], { timeout: 15_000 });
        assert.equal(await inspect(container.id), null);
      }
    }
  }
});
