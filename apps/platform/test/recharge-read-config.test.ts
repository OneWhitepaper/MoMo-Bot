import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readConfig } from "../src/config.ts";

const secret = () => randomBytes(32).toString("base64url");
const base = {
  MOMO_PLATFORM_AUTH_SECRET: secret(), MOMO_PLATFORM_DATABASE_URL: "postgresql://fixture.invalid/unused",
  MOMO_PLATFORM_SMTP_URL: "smtp://127.0.0.1:1", MOMO_PLATFORM_EMAIL_FROM: "fixture@example.test",
};

test("receipt reads require explicit opt-in; disabled startup never accesses the mounted credential", () => {
  const dormant = { ...base, MOMO_RECHARGE_ORIGIN: "https://receipts.example.test", MOMO_RECHARGE_CLIENT_CREDENTIAL_FILE: "never-open-relative" };
  assert.equal(readConfig(base).rechargeReceipts, undefined);
  assert.equal(readConfig(dormant).rechargeReceipts, undefined);
  assert.equal(readConfig({ ...dormant, MOMO_PLATFORM_RECHARGE_RECEIPTS: "0" }).rechargeReceipts, undefined);
  assert.throws(() => readConfig({ ...base, MOMO_PLATFORM_RECHARGE_RECEIPTS: "true" }), /recharge receipts/i);
  assert.throws(() => readConfig({ ...base, MOMO_PLATFORM_RECHARGE_RECEIPTS: "1" }), /recharge receipts/i);
});

test("opt-in accepts an exact HTTPS listener and its own canonical private credential", t => {
  const directory = mkdtempSync(join(tmpdir(), "momo-recharge-config-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, "client"), symlink = join(directory, "link");
  const client = secret();
  writeFileSync(path, `${client}\n`, { mode: 0o600 });
  symlinkSync(path, symlink);
  const env = { ...base, MOMO_PLATFORM_RECHARGE_RECEIPTS: "1", MOMO_RECHARGE_ORIGIN: "https://receipts.example.test:9443", MOMO_RECHARGE_CLIENT_CREDENTIAL_FILE: path };
  const receiptConfig = readConfig(env).rechargeReceipts;
  assert.equal(receiptConfig?.origin, env.MOMO_RECHARGE_ORIGIN);
  assert.ok(receiptConfig?.serviceCredential === client);
  for (const origin of ["http://127.0.0.1:9000", "https://receipts.example.test/", "https://u@receipts.example.test", "https://receipts.example.test?x", "https://receipts.example.test#x"]) {
    assert.throws(() => readConfig({ ...env, MOMO_RECHARGE_ORIGIN: origin }), /recharge receipts/i);
  }
  assert.throws(() => readConfig({ ...env, MOMO_PLATFORM_GATEWAY_ORIGIN: env.MOMO_RECHARGE_ORIGIN, MOMO_PLATFORM_GATEWAY_CREDENTIAL: secret() }), /recharge receipts/i);
  for (const file of [symlink, directory, join(directory, "missing"), "relative"]) {
    assert.throws(() => readConfig({ ...env, MOMO_RECHARGE_CLIENT_CREDENTIAL_FILE: file }), { message: "Invalid recharge receipts configuration." });
  }
  const publicFile = join(directory, "public");
  writeFileSync(publicFile, client, { mode: 0o644 });
  assert.throws(() => readConfig({ ...env, MOMO_RECHARGE_CLIENT_CREDENTIAL_FILE: publicFile }), /recharge receipts/i);
  assert.throws(() => readConfig({ ...env, MOMO_PLATFORM_RUNTIME_KEY: client }), /recharge receipts/i);
  assert.throws(() => readConfig({ ...env, MOMO_PLATFORM_AUTH_SECRET: client }), /recharge receipts/i);
  for (const value of ["malformed-do-not-report", `${client}\n\n`, `${client}=`, Buffer.concat([Buffer.from(client.slice(0, -1)), Buffer.from([0x80 | client.charCodeAt(client.length - 1)])])]) {
    writeFileSync(path, value);
    assert.throws(() => readConfig(env), { message: "Invalid recharge receipts configuration." });
  }
});
