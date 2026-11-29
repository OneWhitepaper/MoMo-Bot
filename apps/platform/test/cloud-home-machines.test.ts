import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, link, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Pool } from "pg";
import { test } from "node:test";
import { registerCloudHome, rotateCloudHome, revokeCloudHome, cloudHomeStatus, setCloudHomeAssignment, clearCloudHomeAssignment } from "../src/cloud-home-machines.ts";
import { changeMember, createOrganization } from "../src/organizations.ts";
import { acceptInvitation, createInvitation } from "../src/invitations.ts";
import { createFixtureDatabase, createMailbox } from "./fixture.ts";
import { migrate } from "../src/database.ts";

const execute = promisify(execFile);

const zone = "homes.example.test";
const options = { zone };
const token = () => "mch_" + randomBytes(32).toString("base64url");
const assignment = { catalog: { anthropic: [], openai: ["fixture-model"], openrouter: [] }, credentialQuota: "500", credentialTtlSeconds: 300 };
const gateway = { async listModels() { return { items: [{ id: "fixture-model" }], nextCursor: null }; } };
const code = (expected: string) => (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === expected);

async function fixture() {
  const f = await createFixtureDatabase();
  try {
    const owner = randomUUID(), member = randomUUID();
    for (const id of [owner, member]) await f.pool.query('INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$1,$2,true,now(),now())', [id, `${id}@example.test`]);
    const org = await createOrganization(f.pool, owner, "Cloud fixture");
    const other = await createOrganization(f.pool, member, "Other fixture");
    await f.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [org.id, member]);
    return { ...f, owner, member, org, other, key: randomBytes(32) };
  } catch (error) { await f.close(); throw error; }
}

test("Cloud registration binds immutable owner, origin, secret and wallet with a durable revoke tombstone", { timeout: 120_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const home = { role: "home" as const, ownerUserId: f.owner, machineId: "fixture-home", publicOrigin: `https://home.${zone}`, machineToken: token(), bootstrapSecret: randomBytes(32).toString("base64url") };
  const first = await registerCloudHome(f.pool, home, f.key, options);
  assert.equal(first.generation, 1);
  assert.deepEqual(await registerCloudHome(f.pool, home, f.key, options), first);
  assert.equal((await f.pool.query("SELECT * FROM momo_cloud_homes")).rowCount, 1);
  assert.equal((await f.pool.query("SELECT * FROM momo_billing_accounts WHERE owner_user_id=$1", [f.owner])).rowCount, 1);
  assert.equal((await f.pool.query("SELECT * FROM momo_gateway_bindings")).rowCount, 0);
  for (const change of [{ ownerUserId: f.member }, { machineToken: token() }, { bootstrapSecret: "different-secret-value-long-enough" }, { publicOrigin: `https://other.${zone}` }]) {
    await assert.rejects(registerCloudHome(f.pool, { ...home, ...change }, f.key, options));
  }
  await assert.rejects(registerCloudHome(f.pool, home, randomBytes(32), options));
  for (const change of [{ organizationId: f.org.id }, { publicOrigin: `https://home.${zone}.evil.test` }, { publicOrigin: `https://home.${zone}/` }, { purpose: "workspace" }]) {
    await assert.rejects(registerCloudHome(f.pool, { ...home, ...change }, f.key, options));
  }
  await assert.rejects(registerCloudHome(f.pool, { ...home, machineId: "other-home", machineToken: token() }, f.key, options));
  const rotated = { machineId: home.machineId, expectedGeneration: 1, machineToken: token(), bootstrapSecret: home.bootstrapSecret };
  assert.equal((await rotateCloudHome(f.pool, rotated, f.key)).generation, 2);
  assert.equal((await rotateCloudHome(f.pool, rotated, f.key)).generation, 2);
  await assert.rejects(revokeCloudHome(f.pool, { machineId: home.machineId, expectedGeneration: 1 }), code("cloud_home_changed"));
  assert.equal((await revokeCloudHome(f.pool, { machineId: home.machineId, expectedGeneration: 2 })).state, "revoked");
  await assert.rejects(registerCloudHome(f.pool, home, f.key, options));
  const stored = JSON.stringify((await f.pool.query("SELECT * FROM momo_cloud_homes")).rows);
  assert.ok(!stored.includes(home.machineToken) && !stored.includes(home.bootstrapSecret));
});

test("Cloud assignments and member remove, role change and re-add fence only their organization", { timeout: 120_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const registrations = [
    { role: "home" as const, ownerUserId: f.owner, machineId: "personal-home" },
    { role: "team" as const, organizationId: f.org.id, teamId: "team-fixture", machineId: "team-home" },
    { role: "team" as const, organizationId: f.other.id, teamId: "team-other", machineId: "other-home" },
  ];
  for (const home of registrations) await registerCloudHome(f.pool, { ...home, publicOrigin: `https://${home.machineId}.${zone}`, machineToken: token(), bootstrapSecret: randomBytes(32).toString("base64url") }, f.key, options);
  await assert.rejects(registerCloudHome(f.pool, { ...registrations[1], organizationId: randomUUID(), machineId: "missing-org", publicOrigin: `https://missing.${zone}`, machineToken: token(), bootstrapSecret: randomBytes(32).toString("base64url") }, f.key, options));
  const input = { machineId: "team-home", expectedGeneration: 1, expectedModelEpoch: 1, assignment };
  await assert.rejects(setCloudHomeAssignment(f.pool, input, gateway), code("cloud_home_wallet_unavailable"));
  await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) SELECT id,'1' FROM momo_billing_accounts WHERE organization_id=$1", [f.org.id]);
  await assert.rejects(setCloudHomeAssignment(f.pool, input, { async listModels() { return { items: [], nextCursor: null }; } }), code("cloud_home_model_unavailable"));
  await setCloudHomeAssignment(f.pool, input, gateway);
  await assert.rejects(setCloudHomeAssignment(f.pool, input, gateway), code("cloud_home_changed"));
  const machine = (await f.pool.query("SELECT * FROM momo_cloud_homes WHERE machine_id='team-home'")).rows[0];
  const credentialId = randomUUID();
  await f.pool.query(`INSERT INTO momo_runtime_credentials(id,account_id,organization_id,cloud_home_binding_id,cloud_home_generation,cloud_home_model_epoch,assignment_revision,authorization_version,operation_id,expires_at,status)
    VALUES ($1,$2,NULL,$3,1,2,1,1,$4,now()+interval '1 hour','pending')`, [credentialId, machine.billing_account_id, machine.binding_id, randomUUID()]);
  await changeMember(f.pool, f.owner, f.org.id, f.member, "admin");
  assert.equal((await cloudHomeStatus(f.pool, { machineId: "team-home" })).modelEpoch, 3);
  assert.equal((await f.pool.query("SELECT status FROM momo_runtime_credentials WHERE id=$1", [credentialId])).rows[0].status, "revoking");
  assert.equal((await f.pool.query("SELECT * FROM momo_runtime_jobs WHERE credential_id=$1", [credentialId])).rowCount, 1);
  await changeMember(f.pool, f.owner, f.org.id, f.member, null);
  const mailbox = createMailbox();
  await createInvitation(f.pool, f.owner, f.org.id, { email: `${f.member}@example.test`, role: "member" }, "https://console.example.test", mailbox.sendMail);
  const invite = mailbox.messages[0].text.match(/token=([^\s]+)/)![1];
  await acceptInvitation(f.pool, f.member, `${f.member}@example.test`, invite);
  assert.equal((await cloudHomeStatus(f.pool, { machineId: "team-home" })).modelEpoch, 5);
  for (const machineId of ["personal-home", "other-home"]) assert.equal((await cloudHomeStatus(f.pool, { machineId })).modelEpoch, 1);
  await clearCloudHomeAssignment(f.pool, { machineId: "team-home", expectedGeneration: 1, expectedModelEpoch: 5 });
  assert.equal((await cloudHomeStatus(f.pool, { machineId: "team-home" })).models, "unconfigured");
  await setCloudHomeAssignment(f.pool, { ...input, expectedModelEpoch: 6 }, gateway);
  assert.equal((await f.pool.query("SELECT revision FROM momo_cloud_home_assignments")).rows[0].revision, 3);
});

test("operator CLI uses private regular files and prints only the public status", { timeout: 120_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const directory = await mkdtemp(join(tmpdir(),"momo-cloud-cli-")); t.after(() => rm(directory,{ recursive: true,force: true }));
  const dbFile = join(directory,"database"), inputFile = join(directory,"input"), keyFile = join(directory,"key");
  const input = { role: "home",ownerUserId:f.owner,machineId:"cli-home",publicOrigin:`https://cli.${zone}`,machineToken:token(),bootstrapSecret:randomBytes(32).toString("base64url") };
  await writeFile(dbFile,f.databaseUrl,{mode:0o600});
  await writeFile(inputFile,JSON.stringify(input),{mode:0o600});
  await writeFile(keyFile,f.key.toString("base64url"),{mode:0o600});
  const run = (command: string,file = inputFile) => execute(process.execPath,["--experimental-strip-types","scripts/cloud-home.ts",command,"--database-url-file",dbFile,"--input",file],{
    cwd:new URL("..",import.meta.url),env:{PATH:process.env.PATH,MOMO_PLATFORM_CLOUD_HOME_ZONE:zone,MOMO_PLATFORM_RUNTIME_KEY_FILE:keyFile},timeout:15_000,
  });
  const result = await run("register");
  assert.equal(JSON.parse(result.stdout).machineId,input.machineId);
  for (const secret of [input.machineToken,input.bootstrapSecret,f.databaseUrl,f.key.toString("base64url")]) assert.ok(!result.stdout.includes(secret));
  await chmod(inputFile,0o644);
  await assert.rejects(run("register"));
  await chmod(inputFile,0o600);
  const symlinkPath = join(directory,"link"); await symlink(inputFile,symlinkPath);
  await assert.rejects(run("register",symlinkPath));
  const hardlink = join(directory,"hardlink");
  await link(inputFile,hardlink);
  await assert.rejects(run("register"));
  await unlink(hardlink);
  await writeFile(inputFile,JSON.stringify({machineId:input.machineId}));
  const status = JSON.parse((await run("status")).stdout);
  assert.equal(status.modelEpoch,1);
});

test("0011 upgrades an already-migrated database while preserving tenant constraints and checksums", { timeout: 120_000 }, async t => {
  const f = await createFixtureDatabase(); t.after(() => f.close());
  await f.pool.query("CREATE SCHEMA cloud_upgrade");
  const pool = new Pool({connectionString:f.databaseUrl,options:"-c search_path=cloud_upgrade"}); t.after(() => pool.end());
  await pool.query("CREATE TABLE momo_schema_migrations(version text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())");
  const directory = new URL("../migrations/",import.meta.url);
  for (const file of (await readdir(directory)).filter(file => /^\d{4}_[a-z0-9_]+\.sql$/.test(file) && !file.startsWith("0011_")).sort()) {
    const sql = await readFile(new URL(file,directory),"utf8");
    await pool.query(sql);
    await pool.query("INSERT INTO momo_schema_migrations(version,checksum) VALUES ($1,$2)",[file,createHash("sha256").update(sql).digest("hex")]);
  }
  const owner=randomUUID(),org=randomUUID(),account=randomUUID(),workspace=randomUUID(),binding=randomUUID(),device=randomUUID();
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$1,$2,true,now(),now())',[owner,`${owner}@example.test`]);
  await pool.query("INSERT INTO momo_organizations(id,name) VALUES ($1,'Upgrade')",[org]);
  await pool.query("INSERT INTO momo_billing_accounts(id,organization_id) VALUES ($1,$2)",[account,org]);
  await pool.query("INSERT INTO momo_workspaces(id,organization_id,name,slug) VALUES ($1,$2,'Upgrade','upgrade-fixture')",[workspace,org]);
  await pool.query("INSERT INTO momo_runtime_bindings(id,workspace_id,organization_id,origin,token_hash) VALUES ($1,$2,$3,'https://upgrade.example.test',$4)",[binding,workspace,org,randomBytes(32).toString("hex")]);
  await pool.query("INSERT INTO momo_desktop_devices(id,organization_id,user_id,platform,name,credential_hash,credential_expires_at,authorization_version) VALUES ($1,$2,$3,'darwin','Fixture',$4,now()+interval '1 hour',1)",[device,org,owner,randomBytes(32).toString("hex")]);
  for (const desktop of [true,false]) await pool.query(`INSERT INTO momo_runtime_credentials(id,account_id,organization_id,device_id,binding_id,assignment_revision,authorization_version,operation_id,expires_at,status,authority_expires_at)
    VALUES ($1,$2,$3,$4,$5,1,1,$6,now()+interval '1 hour','pending',$7)`,[randomUUID(),account,org,desktop?device:null,desktop?null:binding,randomUUID(),desktop?null:new Date(Date.now()+3600_000)]);
  const before = (await pool.query("SELECT * FROM momo_runtime_credentials ORDER BY id")).rows;
  const checksums = (await pool.query("SELECT version,checksum FROM momo_schema_migrations ORDER BY version")).rows;
  await migrate(pool); await migrate(pool);
  const after = (await pool.query("SELECT * FROM momo_runtime_credentials ORDER BY id")).rows;
  assert.deepEqual(after.map(({cloud_home_binding_id:binding,cloud_home_generation:generation,cloud_home_model_epoch:epoch,...row}) => { assert.equal(binding,null); assert.equal(generation,null); assert.equal(epoch,null); return row; }),before);
  assert.deepEqual((await pool.query("SELECT version,checksum FROM momo_schema_migrations WHERE version NOT LIKE '0011_%' ORDER BY version")).rows,checksums);
  assert.equal((await pool.query("SELECT * FROM momo_schema_migrations WHERE version='0011_cloud_home.sql'")).rowCount,1);
  await assert.rejects(pool.query("UPDATE momo_runtime_credentials SET organization_id=NULL WHERE device_id=$1",[device]),code("23514"));
  await assert.rejects(pool.query("UPDATE momo_runtime_credentials SET organization_id=$1 WHERE device_id=$2",[randomUUID(),device]),code("23503"));
});

test("personal credential revocation has no organization predicate and persists across a fresh process", { timeout: 120_000 }, async t => {
  const f=await fixture(); t.after(() => f.close());
  const home={role:"home",ownerUserId:f.owner,machineId:"personal-revoke",publicOrigin:`https://personal.${zone}`,machineToken:token(),bootstrapSecret:randomBytes(32).toString("base64url")};
  await registerCloudHome(f.pool,home,f.key,options);
  const row=(await f.pool.query("SELECT * FROM momo_cloud_homes WHERE machine_id=$1",[home.machineId])).rows[0];
  const credential=randomUUID();
  const insert=(accountId:string) => f.pool.query(`INSERT INTO momo_runtime_credentials(id,account_id,organization_id,cloud_home_binding_id,cloud_home_generation,cloud_home_model_epoch,assignment_revision,authorization_version,operation_id,expires_at,status)
    VALUES ($1,$2,NULL,$3,1,1,1,1,$4,now()+interval '1 hour','pending')`,[credential,accountId,row.binding_id,randomUUID()]);
  const otherAccount=(await f.pool.query("SELECT id FROM momo_billing_accounts WHERE organization_id=$1",[f.other.id])).rows[0].id;
  await assert.rejects(insert(otherAccount),code("23503"));
  await insert(row.billing_account_id);
  await f.pool.query(`INSERT INTO momo_model_bearers(id,purpose,organization_id,cloud_home_binding_id,cloud_home_generation,cloud_home_model_epoch,assignment_revision,credential_id,token_hash,sealed_value,expires_at)
    VALUES ($1,'cloud_home_gateway',NULL,$2,1,1,1,$3,$4,'fixture-sealed',now()+interval '1 hour')`,[randomUUID(),row.binding_id,credential,randomBytes(32).toString("hex")]);
  await revokeCloudHome(f.pool,{machineId:home.machineId,expectedGeneration:1});
  assert.equal((await f.pool.query("SELECT * FROM momo_model_bearers WHERE cloud_home_binding_id=$1 AND revoked_at IS NULL",[row.binding_id])).rowCount,0);
  const result=await execute(process.execPath,["--experimental-strip-types","--input-type=module","-e",`import {Pool} from 'pg';const p=new Pool({connectionString:process.env.CLOUD_FIXTURE_DATABASE});try{const r=await p.query("SELECT c.status,j.kind,j.completed_at FROM momo_runtime_credentials c JOIN momo_runtime_jobs j ON j.credential_id=c.id WHERE c.id=$1",[process.env.CLOUD_FIXTURE_CREDENTIAL]);process.stdout.write(JSON.stringify(r.rows));}finally{await p.end();}`],{
    cwd:new URL("..",import.meta.url),env:{PATH:process.env.PATH,CLOUD_FIXTURE_DATABASE:f.databaseUrl,CLOUD_FIXTURE_CREDENTIAL:credential},timeout:10_000,
  });
  assert.deepEqual(JSON.parse(result.stdout),[{status:"revoking",kind:"revoke",completed_at:null}]);
});

test("wallet catalog fetch releases transaction locks and stale assignment results cannot overwrite membership changes", { timeout: 120_000 }, async t => {
  const f=await fixture(); t.after(() => f.close());
  await registerCloudHome(f.pool,{role:"team",organizationId:f.org.id,teamId:"race-team",machineId:"race-home",publicOrigin:`https://race.${zone}`,machineToken:token(),bootstrapSecret:randomBytes(32).toString("base64url")},f.key,options);
  await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) SELECT id,'1' FROM momo_billing_accounts WHERE organization_id=$1",[f.org.id]);
  await assert.rejects(setCloudHomeAssignment(f.pool,{machineId:"race-home",expectedGeneration:1,expectedModelEpoch:1,assignment},{async listModels(){
    await changeMember(f.pool,f.owner,f.org.id,f.member,"admin");
    return {items:[{id:"fixture-model"}],nextCursor:null};
  }}),code("cloud_home_changed"));
  assert.equal((await f.pool.query("SELECT * FROM momo_cloud_home_assignments")).rowCount,0);
});

test("concurrent personal registrations return the same binding without duplicate accounts or audit", { timeout: 120_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const home = { role: "home", ownerUserId: f.owner, machineId: "concurrent-home", publicOrigin: `https://concurrent.${zone}`, machineToken: token(), bootstrapSecret: randomBytes(32).toString("base64url") };
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => registerCloudHome(f.pool, home, f.key, options)));
  assert.equal(results.filter(result => result.status === "rejected").length, 0);
  assert.equal(new Set(results.map(result => JSON.stringify(result.status === "fulfilled" ? result.value : null))).size, 1);
  assert.equal((await f.pool.query("SELECT * FROM momo_cloud_homes WHERE machine_id=$1", [home.machineId])).rowCount, 1);
  assert.equal((await f.pool.query("SELECT * FROM momo_billing_accounts WHERE owner_user_id=$1", [f.owner])).rowCount, 1);
  assert.equal((await f.pool.query("SELECT * FROM momo_cloud_home_audit WHERE event='registered'")).rowCount, 1);
});

test("operator revocation remains possible after a personal owner loses verified identity", { timeout: 120_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const home = { role: "home", ownerUserId: f.owner, machineId: "unverified-home", publicOrigin: `https://unverified.${zone}`, machineToken: token(), bootstrapSecret: randomBytes(32).toString("base64url") };
  await registerCloudHome(f.pool, home, f.key, options);
  await f.pool.query('UPDATE "user" SET "emailVerified"=false WHERE id=$1', [f.owner]);
  await assert.rejects(rotateCloudHome(f.pool, { machineId: home.machineId, expectedGeneration: 1, machineToken: token(), bootstrapSecret: home.bootstrapSecret }, f.key));
  const revoked = await revokeCloudHome(f.pool, { machineId: home.machineId, expectedGeneration: 1 });
  assert.equal(revoked.state, "revoked");
  assert.equal(revoked.generation, 2);
  assert.equal((await f.pool.query("SELECT * FROM momo_cloud_home_audit WHERE event='revoked'")).rowCount, 1);
});
