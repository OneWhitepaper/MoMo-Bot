import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readRechargeSupportConfig } from "../src/recharge-config.ts";

test("support configuration requires its own private credential and keeps operations independent from checkout", async t => {
  const home = await mkdtemp(join(tmpdir(), "momo-recharge-config-")); t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, "operations"), alias = join(home, "alias");
  const receipts = { origin: "https://recharge.example.test", serviceCredential: randomBytes(32).toString("base64url") };
  const credential = randomBytes(32).toString("base64url");
  await writeFile(file, `${credential}\n`, { mode: 0o600 });
  const env = { MOMO_PLATFORM_RECHARGE_OPERATIONS: "1", MOMO_RECHARGE_OPERATIONS_CREDENTIAL_FILE: file };
  assert.equal(readRechargeSupportConfig({}, undefined, []), undefined);
  assert.equal(readRechargeSupportConfig({ ...env, MOMO_PLATFORM_RECHARGE_OPERATIONS: "0" }, undefined, []), undefined);
  assert.throws(() => readRechargeSupportConfig(env, undefined, []));
  assert.deepEqual(readRechargeSupportConfig(env, receipts, []), { origin: receipts.origin, serviceCredential: credential });
  assert.throws(() => readRechargeSupportConfig(env, receipts, [credential]));
  assert.throws(() => readRechargeSupportConfig(env, { ...receipts, serviceCredential: credential }, []));
  assert.throws(() => readRechargeSupportConfig({ ...env, MOMO_PLATFORM_RECHARGE_OPERATIONS: "true" }, receipts, []));
  await chmod(file, 0o644); assert.throws(() => readRechargeSupportConfig(env, receipts, []));
  await chmod(file, 0o600); await symlink(file, alias);
  assert.throws(() => readRechargeSupportConfig({ ...env, MOMO_RECHARGE_OPERATIONS_CREDENTIAL_FILE: alias }, receipts, []));
  await writeFile(file, credential + "\n\n"); assert.throws(() => readRechargeSupportConfig(env, receipts, []));
});
