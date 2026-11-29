import { expect, it } from "vitest";
import { canonicalFleetJSON } from "../packages/platform-contracts/src/fleet-command-fingerprint.ts";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import { createFleetProvisionSourceContext, hashFleetProvisionRuntimeToken, parseFleetProvisionSourceContext, reconstructFleetProvisionSourceCommand } from "./fleet-source-context.ts";
import { fleetSourceContextFixture } from "./testing/fleet-source-context-fixture.ts";

function built() {
  const f = fleetSourceContextFixture();
  const context = createFleetProvisionSourceContext(f.grant, f.seed, f.host, f.command);
  return { ...f, context, bytes: Buffer.from(canonicalFleetJSON(context) + "\n") };
}

it("retains the original public grant and token commitment without retaining a token", () => {
  const f = built();
  expect(f.context).toEqual({ schemaVersion: 2, ...f.host, operationId: f.grant.jobId, claimId: f.grant.claimId, inputDigest: f.grant.inputDigest,
    credentialRevision: 3, registration: f.registration.input, seedMetadata: f.seed.provision, commandDigest: createFleetCommandIdentity(f.command).inputSha256,
    runtimeTokenSha256: "d6a5ed736eceb2bf9b7ca535225a180adaaa6add5351a14b03ed0251aedee4b1" });
  expect(reconstructFleetProvisionSourceCommand(f.context)).toEqual(f.command);
  expect(parseFleetProvisionSourceContext(f.bytes)).toEqual(f.context);
  expect(f.bytes.includes(f.seed.token)).toBe(false);
  for (const name of ["expiresAt", "token", "status"]) expect(f.bytes.toString()).not.toContain('"' + name + '"');
  expect(f.grant.inputDigest).not.toBe(createFleetCommandIdentity(f.command).inputSha256);
  const changed = createFleetProvisionSourceContext(f.grant, { ...f.seed, token: "momo_runtime_" + Buffer.alloc(32, 8).toString("base64url") }, f.host, f.command);
  expect(changed).not.toEqual(f.context);
  expect(reconstructFleetProvisionSourceCommand(changed)).toEqual(f.command);
});

it("refuses missing authenticated credential revision without a legacy default", () => {
  const f = fleetSourceContextFixture(), legacy: Record<string, unknown> = { ...f.grant };
  delete legacy.credentialRevision;
  for (const grant of [legacy, ...[undefined, null, 0, -1, 1.5, 2147483648].map(credentialRevision => ({ ...f.grant, credentialRevision }))]) {
    expect(() => createFleetProvisionSourceContext(grant, f.seed, f.host, f.command)).toThrow();
  }
});

it("rejects registration, command, seed and host drift before projecting public context", () => {
  const f = fleetSourceContextFixture();
  for (const grant of [{ ...f.grant, inputDigest: "0".repeat(64) }, { ...f.grant, generation: f.grant.claimId },
    { ...f.grant, input: { ...f.grant.input, expectedRevision: 2 } }, { ...f.grant, token: "synthetic-host-bearer" }]) {
    expect(() => createFleetProvisionSourceContext(grant, f.seed, f.host, f.command)).toThrow();
  }
  for (const command of [{ ...f.command, operationId: f.grant.claimId }, { ...f.command, seedSha256: "0".repeat(64) },
    { ...f.command, seedRef: f.grant.claimId }, { ...f.command, createdAt: "2026-11-23T05:00:01.000Z" }]) {
    expect(() => createFleetProvisionSourceContext(f.grant, f.seed, f.host, command)).toThrow();
  }
  for (const provision of [{ ...f.seed.provision, revision: 2 }, { ...f.seed.provision, publicOrigin: "https://alpha.attacker.test" },
    { ...f.seed.provision, workspaceId: f.grant.claimId }, { ...f.seed.provision, workspaceSlug: "beta" }]) {
    expect(() => createFleetProvisionSourceContext(f.grant, { ...f.seed, provision }, f.host, f.command)).toThrow();
  }
});

it("accepts only bounded canonical versioned bytes with exact registration and public seed bindings", () => {
  const f = built(), text = f.bytes.toString(), value = JSON.parse(text);
  const invalid = [text.trimEnd(), text + "\n", "\ufeff" + text, " " + text, JSON.stringify({ schemaVersion: 2, ...value }) + "\n", "x".repeat(32769),
    text.replace('"schemaVersion":2', '"schemaVersion":3'), text.replace('"schemaVersion":2', '"schemaVersion":2,"schemaVersion":2'),
    canonicalFleetJSON({ ...value, token: f.seed.token }) + "\n", canonicalFleetJSON({ ...value, credentialRevision: undefined }) + "\n",
    canonicalFleetJSON({ ...value, operationId: "../foreign" }) + "\n", canonicalFleetJSON({ ...value, commandDigest: "0".repeat(64) }) + "\n",
    canonicalFleetJSON({ ...value, inputDigest: "0".repeat(64) }) + "\n", canonicalFleetJSON({ ...value, seedMetadata: { ...value.seedMetadata, token: f.seed.token } }) + "\n",
    canonicalFleetJSON({ ...value, seedMetadata: { ...value.seedMetadata, revision: 2 } }) + "\n"];
  for (const bytes of invalid) expect(() => parseFleetProvisionSourceContext(Buffer.from(bytes))).toThrow();
  expect(() => parseFleetProvisionSourceContext(Buffer.from([0xff]))).toThrow();
});

it("keeps legacy public contexts readable but requires a canonical commitment for version 2", () => {
  const f = built(), legacy: Record<string, unknown> = { ...f.context, schemaVersion: 1 };
  delete legacy.runtimeTokenSha256;
  expect(parseFleetProvisionSourceContext(Buffer.from(canonicalFleetJSON(legacy) + "\n"))).toEqual(legacy);
  expect(reconstructFleetProvisionSourceCommand(legacy)).toEqual(f.command);
  for (const runtimeTokenSha256 of [undefined, null, "A".repeat(64), "a".repeat(63), f.seed.token])
    expect(() => parseFleetProvisionSourceContext(Buffer.from(canonicalFleetJSON({ ...f.context, runtimeTokenSha256 }) + "\n"))).toThrow();
  expect(() => parseFleetProvisionSourceContext(Buffer.from(canonicalFleetJSON({ ...legacy, runtimeTokenSha256: "a".repeat(64) }) + "\n"))).toThrow();
});

it("commits only to exact canonical runtime-token file bytes", () => {
  const f = fleetSourceContextFixture(), bytes = Buffer.from(f.seed.token + "\n");
  expect(hashFleetProvisionRuntimeToken(bytes)).toBe("d6a5ed736eceb2bf9b7ca535225a180adaaa6add5351a14b03ed0251aedee4b1");
  for (const value of [Buffer.from(f.seed.token), Buffer.from(f.seed.token + "\n\n"), Buffer.from(f.seed.token + "\r\n"),
    Buffer.from("momo_runtime_" + "B".repeat(43) + "\n"), Buffer.alloc(57, 0xff)])
    expect(() => hashFleetProvisionRuntimeToken(value)).toThrow("Fleet source context unavailable");
});

it("does not evaluate hostile grant or command data and uses fixed safe errors", () => {
  const f = fleetSourceContextFixture(); let calls = 0;
  const trap = () => { calls++; throw new Error(f.seed.token); };
  for (const input of [new Proxy(f.grant, { getPrototypeOf: trap }), { ...f.grant, get inputDigest() { return trap(); } }]) {
    expect(() => createFleetProvisionSourceContext(input, f.seed, f.host, f.command)).toThrow("Fleet source context unavailable");
  }
  expect(calls).toBe(0);
});
