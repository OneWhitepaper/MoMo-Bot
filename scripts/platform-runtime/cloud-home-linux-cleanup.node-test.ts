import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { assertCloudLinuxRemoteAbsence, assertCloudLinuxRootRemoval, assertCloudLinuxTunnelRemoval, requireCloudLinuxTunnelAnchor } from "./cloud-home-linux-cleanup.ts";

const owner = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";

test("an unstarted tunnel needs no remote process receipt", () => {
  assert.equal(requireCloudLinuxTunnelAnchor(false, undefined), null);
});

test("a started tunnel requires its observed safe process identity before root removal", () => {
  assert.equal(requireCloudLinuxTunnelAnchor(true, 12345), 12345);
  for (const anchor of [undefined, null, 0, 1, -1, 1.5, "12345", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => requireCloudLinuxTunnelAnchor(true, anchor), /anchor was not observed/);
  }
  assert.throws(() => requireCloudLinuxTunnelAnchor(false, 12345), /anchor was not observed/);
});

test("remote absence is bound to the exact fixture and process", () => {
  assert.doesNotThrow(() => assertCloudLinuxRemoteAbsence({ owner, pid: 12345, absent: true }, owner, 12345));
  for (const receipt of [null, [], {}, { owner, pid: 12345 }, { owner, pid: 12345, absent: false },
    { owner: other, pid: 12345, absent: true }, { owner, pid: 12346, absent: true }, { owner, pid: "12345", absent: true },
    { owner, pid: 12345, absent: true, unexpected: true }]) {
    assert.throws(() => assertCloudLinuxRemoteAbsence(receipt, owner, 12345), /process absence receipt is invalid/);
  }
  assert.throws(() => assertCloudLinuxRemoteAbsence({ owner, pid: 1, absent: true }, owner, 1), /process absence receipt is invalid/);
});

test("root removal accepts only both true postconditions for this owner", () => {
  assert.doesNotThrow(() => assertCloudLinuxRootRemoval({ owner, guestRemoved: true, rootControlRemoved: true }, owner));
  for (const receipt of [null, [], {}, { owner, guestRemoved: true }, { owner, rootControlRemoved: true },
    { owner, guestRemoved: false, rootControlRemoved: true }, { owner, guestRemoved: true, rootControlRemoved: false },
    { owner, guestRemoved: "true", rootControlRemoved: true }, { owner: other, guestRemoved: true, rootControlRemoved: true },
    { owner, guestRemoved: true, rootControlRemoved: true, unexpected: true }]) {
    assert.throws(() => assertCloudLinuxRootRemoval(receipt, owner), /root removal receipt is invalid/);
  }
});

test("cleanup receipt validation refuses getters and inherited fields without evaluating them", () => {
  let evaluated = false;
  const accessor = { owner, rootControlRemoved: true, get guestRemoved() { evaluated = true; return true; } };
  assert.throws(() => assertCloudLinuxRootRemoval(accessor, owner), /root removal receipt is invalid/);
  assert.equal(evaluated, false);
  assert.throws(() => assertCloudLinuxRootRemoval(Object.create({ owner, rootControlRemoved: true, guestRemoved: true }), owner), /root removal receipt is invalid/);
  assert.throws(() => assertCloudLinuxRemoteAbsence({ owner, pid: 12345, absent: true }, "wrong-owner", 12345), /process absence receipt is invalid/);
});

test("tunnel cleanup binds the original readiness and every session/listener/descriptor observation", () => {
  const original = JSON.stringify({ owner, anchor: { pid: 12345 }, lifetime: { version: 1 } });
  const input = { owner, pid: 12345, readinessSha256: createHash("sha256").update(original).digest("hex"),
    absent: true, sessionAbsent: true, descriptorsAbsent: true, listenersAbsent: true, complete: true };
  assert.doesNotThrow(() => assertCloudLinuxTunnelRemoval(input, owner, 12345, original));
  for (const key of ["absent", "sessionAbsent", "descriptorsAbsent", "listenersAbsent", "complete"] as const) {
    assert.throws(() => assertCloudLinuxTunnelRemoval({ ...input, [key]: false }, owner, 12345, original), /lifetime receipt is invalid/);
  }
  for (const value of [{ owner, pid: 12345, absent: true }, { ...input, owner: other }, { ...input, pid: 12346 },
    { ...input, readinessSha256: "0".repeat(64) }, { ...input, unexpected: true }]) {
    assert.throws(() => assertCloudLinuxTunnelRemoval(value, owner, 12345, original), /lifetime receipt is invalid/);
  }
  assert.throws(() => assertCloudLinuxTunnelRemoval(input, owner, 12345, original + " "), /lifetime receipt is invalid/);
  assert.throws(() => assertCloudLinuxRemoteAbsence(input, owner, 12345), /process absence receipt is invalid/);
  let evaluated = false;
  const accessor = { ...input, get complete() { evaluated = true; return true; } };
  assert.throws(() => assertCloudLinuxTunnelRemoval(accessor, owner, 12345, original), /lifetime receipt is invalid/);
  assert.equal(evaluated, false);
});
