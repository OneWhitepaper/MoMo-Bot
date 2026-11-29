import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { qualifyNpmRuntime } from "./npm-runtime-fixture.ts";

test("the locally packed and installed MoMo CLI preserves chat, budget refusal and brand across restart", { timeout: 240_000 }, async () => {
  const result = await qualifyNpmRuntime(resolve("release/npm"));
  assert.equal(result.status, "passed");
  assert.equal(result.chatCompleted, true);
  assert.equal(result.budgetRefusedBeforeAndAfterRestart, true);
  assert.equal(result.cleanupConfirmed, true);
});
