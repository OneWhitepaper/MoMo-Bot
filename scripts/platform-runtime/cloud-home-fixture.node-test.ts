import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cloudSanitizeLog, validateCloudHomeManifest, verifyCloudFixtureInputs } from "./cloud-home-fixture.ts";

test("retained runtime logs keep only known prompt markers and redact every transport value", () => {
  const raw = `[omb-turn] bot=fixture text="private\\nfixture details" images=0\n[omb-turn] bot=fixture text="fixture-hello" images=0\nkey=mch_${"a".repeat(43)} key=mchm_${"b".repeat(43)} cookie=fixture-cookie #code=fixture-pair`;
  const log = cloudSanitizeLog(raw, ["fixture-cookie"]);
  assert.equal(log.includes("private"), false); assert.equal(log.includes("fixture details"), false);
  assert.equal(log.includes("fixture-cookie"), false); assert.equal(log.includes("fixture-pair"), false);
  assert.equal(log.includes("mch_"), false); assert.equal(log.includes("mchm_"), false); assert.ok(log.includes('text="fixture-hello"'));
});

test("Cloud acceptance rejects missing and substituted native executables before creating evidence", async t => {
  const root = await mkdtemp(join(tmpdir(), "momo-cloud-input-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, "substitute"); await writeFile(binary, "fixture");
  await assert.rejects(verifyCloudFixtureInputs({ gatewayBinary: "relative", evidenceDirectory: join(root, "evidence") }));
  await assert.rejects(verifyCloudFixtureInputs({ gatewayBinary: binary, evidenceDirectory: join(root, "evidence") }), /digest/);
  const link = join(root, "linked"); await symlink(root, link);
  await assert.rejects(verifyCloudFixtureInputs({ gatewayBinary: binary, evidenceDirectory: join(link, "evidence") }), /symlink/);
  await mkdir(join(root, "existing"));
  await assert.rejects(verifyCloudFixtureInputs({ gatewayBinary: binary, evidenceDirectory: join(root, "existing") }), /new directory/);
});

test("browser manifests reject live or mixed-authority destinations and embedded credentials", () => {
  const valid = { version: 1, fixtureKind: "momo.cloud-home", owner: "11111111-1111-4111-8111-111111111111", pid: 123,
    evidenceDirectory: "/tmp/momo-cloud-fixture-test", privateDirectory: "/tmp/momo-cloud-private-test", gatewaySha256: "42a08219aeaabaa297e455adb9138383a778e16fa21ec610956da384562b3203",
    consoleOrigin: "https://console.homes.example.test:12345", platformOrigin: "https://127.0.0.1:12345", controlOrigin: "http://127.0.0.1:12346",
    homeOrigin: "https://home.homes.example.test:12345", teamOrigin: "https://team.homes.example.test:12345", caFile: "/tmp/momo-cloud-private-test/ca.pem", active: true };
  assert.deepEqual(validateCloudHomeManifest(valid), valid);
  for (const bad of [{ ...valid, platformOrigin: "https://live.example.com" }, { ...valid, consoleOrigin: "https://console.evil.test:12345" },
    { ...valid, homeOrigin: "https://home.homes.example.test:12347" }, { ...valid, controlOrigin: "http://localhost:12346" }, { ...valid, active: false },
    { ...valid, token: `mch_${"a".repeat(43)}` }]) assert.throws(() => validateCloudHomeManifest(bad));
});
