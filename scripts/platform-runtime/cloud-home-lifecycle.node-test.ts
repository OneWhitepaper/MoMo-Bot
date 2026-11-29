import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createCloudHomeLifecycle } from "./cloud-home-lifecycle.ts";

test("cancel before initialization does not touch fixture resources", async () => {
  const parent = new AbortController(), effects: string[] = [];
  const lifecycle = createCloudHomeLifecycle(parent.signal, async () => { effects.push("cleanup"); });
  const start = lifecycle.run(async () => { effects.push("initialization"); });
  parent.abort(new Error("user canceled"));
  await assert.rejects(start, /user canceled/);
  await lifecycle.close();
  assert.deepEqual(effects, ["cleanup"]);
});

test("cancel drains bootstrap and includes its late cleanup registration", async () => {
  const parent = new AbortController(), entered = Promise.withResolvers<void>(), bootstrapped = Promise.withResolvers<void>();
  const effects: string[] = [];
  const lifecycle = createCloudHomeLifecycle(parent.signal, async errors => { assert.deepEqual(errors, []); effects.push("receipt"); });
  lifecycle.registerCleanup(async () => { effects.push("fixture"); });
  const validation = lifecycle.run(async () => {
    entered.resolve();
    await bootstrapped.promise;
    effects.push("remote resource created");
    lifecycle.registerCleanup(async () => { effects.push("remote resource removed"); });
    lifecycle.signal.throwIfAborted();
    effects.push("next remote operation");
  });
  await entered.promise;
  parent.abort();
  const closing = lifecycle.close();
  await setImmediate();
  assert.deepEqual(effects, []);
  bootstrapped.resolve();
  await assert.rejects(validation, { name: "AbortError" });
  await closing;
  assert.deepEqual(effects, ["remote resource created", "remote resource removed", "fixture", "receipt"]);
});

test("close during runtime launch drains the proc receipt and acceptance finalizer once", async () => {
  const started = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>(), effects: string[] = [];
  const lifecycle = createCloudHomeLifecycle(undefined, async () => { effects.push("final receipt"); });
  const run = lifecycle.run(async () => {
    let running = false;
    lifecycle.registerCleanup(async () => { assert.ok(running); running = false; effects.push("runtime removed"); });
    try {
      started.resolve();
      await ready.promise;
      running = true;
      lifecycle.signal.throwIfAborted();
      effects.push("test traffic");
    } finally { effects.push("acceptance report"); }
  });
  await started.promise;
  const closing = lifecycle.close();
  assert.strictEqual(lifecycle.close(), closing);
  await assert.rejects(lifecycle.run(async () => { effects.push("second launch"); }), { name: "AbortError" });
  await setImmediate();
  assert.deepEqual(effects, []);
  ready.resolve();
  await assert.rejects(run, { name: "AbortError" });
  await closing;
  assert.deepEqual(effects, ["acceptance report", "runtime removed", "final receipt"]);
  assert.throws(() => lifecycle.registerCleanup(async () => {}), /cleanup registration closed/);
});

test("startup failure still drains in reverse and returns cleanup errors to the final receipt", async () => {
  const effects: string[] = [], incomplete = new Error("remote result unknown");
  const lifecycle = createCloudHomeLifecycle(undefined, async errors => {
    effects.push("record incomplete");
    assert.deepEqual(errors, [incomplete]);
    throw new AggregateError(errors, "cleanup incomplete");
  });
  lifecycle.registerCleanup(async () => { effects.push("local clean"); });
  await assert.rejects(lifecycle.run(async () => {
    lifecycle.registerCleanup(async () => { throw incomplete; });
    throw new Error("startup failed");
  }), /startup failed/);
  await assert.rejects(lifecycle.close(), /cleanup incomplete/);
  assert.deepEqual(effects, ["local clean", "record incomplete"]);
});
