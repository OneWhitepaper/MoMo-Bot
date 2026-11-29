import assert from "node:assert/strict";
import { test } from "node:test";
import * as fixture from "./fleet-store-readonly-fixture.ts";

function verifyPrimitiveProbe(...input: Parameters<typeof fixture.verifyPrimitiveProbe>) {
  assert.equal(typeof fixture.verifyPrimitiveProbe, "function", "Primitive evidence validator is missing");
  return fixture.verifyPrimitiveProbe(...input);
}

const targets = [
  { role: "lock", dev: "42", ino: "99" },
  { role: "registry", dev: "41", ino: "96" },
  { role: "bootstrap", dev: "42", ino: "97" },
  { role: "jobs", dev: "42", ino: "98" },
] as const;
const ready = JSON.stringify({ fleetFixture: "procfd-open-ready" });
const attempt = (dev: string, ino: string) => JSON.stringify({ fleetFixture: "procfd-open", dev, ino });
const lock = attempt("42", "99");
const busy = JSON.stringify({ status: "unavailable", reason: "host_busy" });
const healthy = JSON.stringify({ status: "observed", bootstrap: "committed", content: "closed" });

test("primitive refusals require an active trace with no data-open attempt", () => {
  assert.deepEqual(verifyPrimitiveProbe({ stdout: busy, boundaries: [ready, lock] }, targets, "host_busy"), { result: { status: "unavailable", reason: "host_busy" }, readOpenTargets: [] });
  assert.throws(() => verifyPrimitiveProbe({ stdout: busy, boundaries: [] }, targets, "host_busy"), /trace did not start/u);
  assert.throws(() => verifyPrimitiveProbe({ stdout: busy, boundaries: [ready] }, targets, "host_busy"), /did not observe the known lock file/u);
  assert.throws(() => verifyPrimitiveProbe({ stdout: busy, boundaries: [ready, lock, attempt("41", "96")] }, targets, "host_busy"), /attempted a selected data open/u);
  assert.throws(() => verifyPrimitiveProbe({ stdout: busy, boundaries: [ready, lock] }, targets, "unsafe_store"));
});

test("the control must observe both committed files on their exact device and inode", () => {
  assert.deepEqual(verifyPrimitiveProbe({ stdout: healthy, boundaries: [ready, lock, attempt("41", "96"), attempt("42", "97"), attempt("41", "96")] }, targets, "committed").readOpenTargets, ["registry", "bootstrap", "registry"]);
  assert.throws(() => verifyPrimitiveProbe({ stdout: healthy, boundaries: [ready, lock, attempt("41", "96")] }, targets, "committed"), /control did not observe/u);
  assert.throws(() => verifyPrimitiveProbe({ stdout: healthy, boundaries: [ready, lock, attempt("41", "96"), attempt("41", "97")] }, targets, "committed"), /unexpected target/u);
  assert.throws(() => verifyPrimitiveProbe({ stdout: healthy, boundaries: [ready, lock, attempt("41", "96"), attempt("42", "97"), attempt("42", "98")] }, targets, "committed"), /unexpected data open/u);
});
