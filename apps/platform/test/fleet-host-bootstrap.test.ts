import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createFleetEmptyBootstrap } from "../../../server/fleet-empty-bootstrap.ts";
import { parseFleetRegistryV2 } from "../../../server/fleet-registry.ts";
import { createFixtureDatabase } from "./fixture.ts";

const cli = fileURLToPath(new URL("../scripts/fleet-host.ts", import.meta.url));
const exec = promisify(execFile);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const credential = /^momo_fleet_host_[A-Za-z0-9_-]{43}\n$/u;

test("Fleet host bootstrap creates, rotates and revokes only the selected credential in PostgreSQL", { timeout: 75_000 }, async t => {
  await stat(cli);
  const home = await realpath(await mkdtemp(join(tmpdir(), "momo-fleet-host-bootstrap-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const f = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 });
  t.after(() => f.close());
  t.diagnostic(`owned PostgreSQL fixture ${f.containerId}`);
  const database = join(home, "database-url");
  await writeFile(database, `${f.databaseUrl}\n`, { mode: 0o600 });
  const genesis = parseFleetRegistryV2(createFleetEmptyBootstrap({ domain: "fleet.example.test", nextPort: 8810, nextUid: 50_000 }).registry);
  const { hostId, generation, domain } = genesis;
  const otherId = randomUUID();
  const issue = join(home, "enrolled");
  const identity = ["--host-id", hostId, "--generation", generation];
  const enrollment = [...identity, "--name", "Fixture Fleet", "--domain", domain, "--architecture", "arm64"];
  const commands = (command: string, args: string[], databasePath = database, preload?: string) => exec(process.execPath,
    [...(preload ? ["--import", preload] : []), cli, command, "--database-url-file", databasePath, ...args],
    { env: { PATH: process.env.PATH, HOME: home, TMPDIR: home }, timeout: 12_000 });
  const preload = async (name: string, source: string) => {
    const path = join(home, `${name}.mjs`);
    await writeFile(path, source, { mode: 0o600 });
    return path;
  };
  const denied = async (promise: ReturnType<typeof commands>, reason: RegExp) => {
    let failure: { code: number; stdout: string; stderr: string } | undefined;
    try { await promise; } catch (error) { failure = error as typeof failure; }
    assert.ok(failure, "expected Fleet command to refuse");
    assert.equal(failure.code, 1);
    assert.equal(failure.stdout, "");
    assert.match(failure.stderr, reason);
    assert.equal(failure.stderr.includes(f.databaseUrl), false);
    assert.doesNotMatch(failure.stderr, /momo_fleet_host_[A-Za-z0-9_-]{43}/u);
    return failure.stderr;
  };
  const state = async () => (await f.pool.query(`SELECT id,generation,name,domain,architecture,registry_revision::integer,
    credential_hash,credential_revision,last_seen_at,revoked_at FROM momo_fleet_hosts WHERE id=$1`, [hostId])).rows[0];
  const audit = async () => (await f.pool.query(`SELECT action,operator_id,organization_id,actor_user_id FROM momo_audit_events
    WHERE resource_id=$1 ORDER BY created_at,id`, [hostId])).rows;

  await chmod(database, 0o644);
  await denied(commands("enroll", [...enrollment, "--token-file", issue]), /private database URL file/u);
  await chmod(database, 0o600);
  const dbLink = join(home, "database-link");
  await symlink(database, dbLink);
  await denied(commands("enroll", [...enrollment, "--token-file", issue], dbLink), /private database URL file/u);
  await denied(commands("enroll", [...enrollment, "--generation", randomUUID(), "--token-file", issue]), /arguments/u);
  await denied(commands("enroll", [...enrollment, "--token-file", issue, "--registry-revision", "19"]), /arguments/u);
  await denied(commands("enroll", [...enrollment, "--token-file", "token"]), /token file/u);
  const publicDir = join(home, "public");
  await mkdir(publicDir, { mode: 0o755 });
  await denied(commands("enroll", [...enrollment, "--token-file", join(publicDir, "output")]), /private directory/u);
  const unsafeAncestor = join(home, "unsafe-ancestor"), nested = join(unsafeAncestor, "private");
  await mkdir(unsafeAncestor); await chmod(unsafeAncestor, 0o777);
  await mkdir(nested, { mode: 0o700 });
  await denied(commands("enroll", [...enrollment, "--token-file", join(nested, "output")]), /private directory/u);
  await writeFile(issue, "leave unchanged", { mode: 0o600 });
  await denied(commands("enroll", [...enrollment, "--token-file", issue]), /already exists/u);
  assert.equal(await readFile(issue, "utf8"), "leave unchanged");
  await rm(issue);
  const parentLink = join(home, "output-parent-link");
  await symlink(home, parentLink);
  await denied(commands("enroll", [...enrollment, "--token-file", join(parentLink, "output")]), /private directory/u);
  await symlink(database, issue);
  await denied(commands("enroll", [...enrollment, "--token-file", issue]), /already exists/u);
  await rm(issue);
  await link(database, issue);
  await denied(commands("enroll", [...enrollment, "--token-file", issue]), /private database URL file/u);
  await rm(issue);
  assert.equal(await state(), undefined);
  assert.deepEqual(await audit(), []);

  await t.test("rolls back and cleans the privately owned token when the parent close fails", async () => {
    const failed = join(home, "failed-on-close");
    const fault = await preload("reject-parent-close", `
      import fs from "node:fs/promises";
      import { constants } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const open = fs.open;
      fs.open = async (path, flags, ...rest) => {
        const handle = await open(path, flags, ...rest);
        if (path !== ${JSON.stringify(home)} || !(flags & constants.O_DIRECTORY)) return handle;
        const close = handle.close.bind(handle);
        handle.close = async () => { await close(); throw new Error("Injected close failure"); };
        return handle;
      };
      syncBuiltinESMExports();
    `);
    await denied(commands("enroll", [...enrollment, "--token-file", failed], database, fault), /bootstrap failed/u);
    assert.equal(await state(), undefined);
    assert.deepEqual(await audit(), []);
    await assert.rejects(stat(failed), { code: "ENOENT" });
  });

  await t.test("reports a private token file whose identity could not be confirmed before rollback", async () => {
    const failed = join(home, "failed-on-stat");
    const fault = await preload("reject-token-stat", `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const open = fs.open;
      fs.open = async (path, flags, ...rest) => {
        const handle = await open(path, flags, ...rest);
        if (path === ${JSON.stringify(failed)}) handle.stat = async () => { throw new Error("Injected token stat failure"); };
        return handle;
      };
      syncBuiltinESMExports();
    `);
    await denied(commands("enroll", [...enrollment, "--token-file", failed], database, fault), /token file cleanup is unconfirmed/u);
    assert.equal(await state(), undefined);
    assert.deepEqual(await audit(), []);
    assert.equal((await stat(failed)).mode & 0o777, 0o600);
    assert.equal(await readFile(failed, "utf8"), "");
  });

  const enrolled = await commands("enroll", [...enrollment, "--token-file", issue]);
  assert.deepEqual(JSON.parse(enrolled.stdout), { hostId, generation, credentialRevision: 1, changed: true });
  assert.equal(enrolled.stderr, "");
  const first = await readFile(issue, "utf8");
  assert.match(first, credential);
  assert.equal(Buffer.from(first.trim().slice("momo_fleet_host_".length), "base64url").length, 32);
  assert.equal((await stat(issue)).mode & 0o777, 0o600);
  assert.deepEqual(await state(), { id: hostId, generation, name: "Fixture Fleet", domain: "fleet.example.test", architecture: "arm64", registry_revision: 1,
    credential_hash: digest(first.trim()), credential_revision: 1, last_seen_at: null, revoked_at: null });
  const duplicate = join(home, "duplicate");
  await denied(commands("enroll", [...enrollment, "--token-file", duplicate]), /already enrolled/u);
  await assert.rejects(stat(duplicate), { code: "ENOENT" });
  await f.pool.query(`INSERT INTO momo_fleet_hosts (id,generation,name,domain,architecture,credential_hash)
    VALUES($1,$2,'Other Fleet','other.example.test','x64',$3)`, [otherId, randomUUID(), digest(randomUUID())]);
  const otherBefore = (await f.pool.query("SELECT * FROM momo_fleet_hosts WHERE id=$1", [otherId])).rows[0];

  const early = join(home, "early");
  const current = [...identity, "--credential-revision", "1"];
  await denied(commands("rotate", [...current, "--token-file", issue]), /already exists/u);
  await denied(commands("rotate", ["--host-id", hostId, "--generation", randomUUID(), "--credential-revision", "1", "--token-file", early]), /no longer matches/u);
  await assert.rejects(stat(early), { code: "ENOENT" });
  assert.equal((await state()).credential_hash, digest(first.trim()));
  const beforeCommit = join(home, "uncertain-before-commit");
  const dropCommitResponse = (timing: "before" | "after") => preload(`drop-commit-${timing}`, `
    import { Client } from ${JSON.stringify(import.meta.resolve("pg"))};
    const query = Client.prototype.query;
    Client.prototype.query = function (text, ...args) {
      if (text !== "COMMIT") return query.call(this, text, ...args);
      return query.call(this, ${JSON.stringify(timing === "before" ? "ROLLBACK" : "COMMIT")}, ...args).then(() => {
        throw new Error("Injected missing COMMIT result");
      });
    };
  `);
  await t.test("retains the private token and reports every recovery check after an unknown commit", async () => {
    const fault = await dropCommitResponse("before");
    const advice = await denied(commands("rotate", [...current, "--token-file", beforeCommit], database, fault), /commit is unconfirmed/u);
    for (const check of [/host ID/u, /generation/u, /credential revision \(2\)/u, /not revoked/u, /SHA-256/u, /without its trailing newline/u, /stored credential hash/u]) {
      assert.match(advice, check);
    }
    assert.equal((await stat(beforeCommit)).mode & 0o777, 0o600);
    assert.equal((await state()).credential_revision, 1);
    assert.equal((await state()).credential_hash, digest(first.trim()));
  });
  const left = join(home, "rotate-a"), right = join(home, "rotate-b");
  const rotations = await Promise.allSettled([left, right].map(path => commands("rotate", [...current, "--token-file", path])));
  const winner = rotations.findIndex(result => result.status === "fulfilled");
  assert.notEqual(winner, -1);
  assert.equal(rotations.filter(result => result.status === "fulfilled").length, 1);
  const result = rotations[winner];
  assert.equal(result.status, "fulfilled");
  assert.deepEqual(JSON.parse(result.value.stdout), { hostId, generation, credentialRevision: 2, changed: true });
  const token = await readFile([left, right][winner], "utf8");
  assert.match(token, credential);
  assert.notEqual(token, first);
  assert.equal((await state()).credential_hash, digest(token.trim()));
  await assert.rejects(stat([left, right][1 - winner]), { code: "ENOENT" });
  await denied(commands("revoke", current), /no longer matches/u);
  const revisionTwo = [...identity, "--credential-revision", "2"];
  await t.test("distinguishes a different rotation at the same revision from a committed token with no acknowledgement", async () => {
    assert.notEqual(digest((await readFile(beforeCommit, "utf8")).trim()), (await state()).credential_hash);
    const afterCommit = join(home, "uncertain-after-commit"), fault = await dropCommitResponse("after");
    const advice = await denied(commands("rotate", [...revisionTwo, "--token-file", afterCommit], database, fault), /commit is unconfirmed/u);
    assert.match(advice, /credential revision \(3\)/u);
    assert.equal((await stat(afterCommit)).mode & 0o777, 0o600);
    assert.equal((await state()).credential_revision, 3);
    assert.equal((await state()).credential_hash, digest((await readFile(afterCommit, "utf8")).trim()));
  });
  const rotated = [...identity, "--credential-revision", "3"];
  const revoked = await commands("revoke", rotated);
  assert.deepEqual(JSON.parse(revoked.stdout), { hostId, generation, credentialRevision: 3, changed: true });
  assert.ok((await state()).revoked_at instanceof Date);
  assert.deepEqual(JSON.parse((await commands("revoke", rotated)).stdout), { hostId, generation, credentialRevision: 3, changed: false });
  await denied(commands("rotate", [...rotated, "--token-file", early]), /revoked/u);
  await assert.rejects(stat(early), { code: "ENOENT" });
  assert.deepEqual((await f.pool.query("SELECT * FROM momo_fleet_hosts WHERE id=$1", [otherId])).rows[0], otherBefore);
  assert.deepEqual((await audit()).map(row => row.action), ["fleet.host_enrolled", "fleet.host_credential_rotated", "fleet.host_credential_rotated", "fleet.host_revoked"]);
  assert.ok((await audit()).every(row => row.operator_id === `uid:${process.getuid?.()}` && row.organization_id === null && row.actor_user_id === null));
  for (const table of ["assignments", "jobs", "outbox", "events"]) assert.equal((await f.pool.query(`SELECT 1 FROM momo_fleet_${table}`)).rowCount, 0);
});
