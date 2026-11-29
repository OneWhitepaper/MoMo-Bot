import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { consoleProbeRedeemPath } from "../../../packages/platform-contracts/src/workspace-console-probe.ts";
import { fixtureJson } from "./runtime-fixture.ts";
import { workspaceUsageFixture as fixture } from "./workspace-usage-fixture.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test("platform usage routes page and export a scoped frozen runtime report", { timeout: 75_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  for (let i = 0; i < 63; i++) await f.book(`synthetic-${String(i).padStart(2, "0")}`);
  const first = await f.get(); assert.equal(first.status, 200); const page = await first.json();
  assert.equal(page.rowCount, 63); assert.equal(page.rows.length, 50); assert.equal(page.nextAfter, 50);
  assert.equal(page.totals.reportedUsd, "7.875"); assert.equal(page.totals.billableEstimate, "0.00315");
  assert.ok(!JSON.stringify(page).includes("PRIVATE_")); assert.deepEqual(Object.keys(page).sort(), ["appliedSettingsRevision", "asOf", "month", "nextAfter", "pricingSync", "rowCount", "rows", "sellingCurrency", "snapshotId", "source", "totals"]);
  await f.book("new-row");
  const next = await f.get(`month=${f.month}&snapshot=${page.snapshotId}&after=50`); assert.equal(next.status, 200); assert.equal((await next.json()).rows.length, 13);
  const end = await f.get(`month=${f.month}&snapshot=${page.snapshotId}&after=63`); assert.equal(end.status, 200); assert.deepEqual((await end.json()).rows, []);
  const csv = await f.get(`month=${f.month}&snapshot=${page.snapshotId}`, true); assert.equal(csv.status, 200);
  assert.equal(csv.headers.get("content-disposition"), `attachment; filename="momo-runtime-usage-${f.month}.csv"`);
  assert.equal((await csv.text()).trimEnd().split("\n").length, 64); assert.equal(csv.headers.get("x-momo-probe-nonce"), null);
  assert.equal((await f.get(`month=${f.month}`, false, f.ownerB.cookie)).status, 404);
  assert.equal((await f.get(`month=${f.month}`, false, f.ownerA.cookie, f.other.id)).status, 404);
  const calls = f.calls();
  for (const query of [`month=${f.month}&month=${f.month}`, `month=${f.month}&after=0`, `month=${f.month}&snapshot=${page.snapshotId}`, `month=${f.month}&snapshot=${page.snapshotId}&after=1.5`, `month=${f.month}&extra=1`]) assert.equal((await f.get(query)).status, 400);
  assert.equal(f.calls(), calls);
  const machineUrl = `${f.platformOrigin}${consoleProbeRedeemPath}`;
  const forged: Record<string, string>[] = [{ authorization: "Bearer account-token" }, { authorization: `Bearer ${f.binding.token}`, cookie: f.ownerA.cookie }, { authorization: `Bearer ${f.binding.token}`, origin: f.platformOrigin }];
  for (const headers of forged) {
    assert.equal((await fetch(machineUrl, fixtureJson({ version: 1, ticket: "A".repeat(43), nonce: "A".repeat(43) }, headers))).status, 401);
  }
});

test("platform discards a valid runtime response when the initiating member loses authority", { timeout: 75_000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); await f.book("fixture-model");
  let arrived!: () => void, resume!: () => void;
  const reached = new Promise<void>(resolve => { arrived = resolve; }), hold = new Promise<void>(resolve => { resume = resolve; });
  f.beforeReply(async () => { arrived(); await hold; });
  const pending = f.get();
  try {
    await Promise.race([reached, pending.then(response => { assert.equal(response.status, 200, "read route must reach the runtime before releasing its reply"); })]);
    await f.pool.query("DELETE FROM momo_memberships WHERE organization_id=$1 AND user_id=$2", [f.workspace.organizationId, f.ownerA.userId]);
  } finally { resume(); }
  const response = await pending; assert.equal(response.status, 404); assert.ok(!(await response.text()).includes("fixture-model"));
});

test("platform sanitizes malformed runtime responses and does not download an error as CSV", { timeout: 75_000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); await f.book("fixture-model");
  const missing = await f.get(`month=${f.month}&snapshot=${"A".repeat(43)}`, true);
  assert.equal(missing.status, 410); assert.equal(missing.headers.get("content-disposition"), null);
  f.corrupt(); const response = await f.get(); assert.equal(response.status, 503); assert.ok(!(await response.text()).includes("PRIVATE_UPSTREAM_BODY"));
});

test("platform treats an infrastructure failure before ticket redemption as unavailable", { timeout: 75_000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); await f.book("fixture-model");
  const initial = await f.get(); assert.equal(initial.status, 200);
  const { snapshotId } = await initial.json();
  f.beforeRuntime(async response => { response.writeHead(503).end("PRIVATE_UPSTREAM_BODY"); });
  for (const response of [await f.get(), await f.get(`month=${f.month}&snapshot=${snapshotId}`, true)]) {
    assert.equal(response.status, 503);
    assert.equal(response.headers.has("content-disposition"), false);
    assert.equal((await response.json()).error.code, "runtime_usage_unavailable");
  }
});

test("disconnecting a CSV requester closes the waiting runtime connection", { timeout: 75_000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); await f.book("fixture-model");
  const initial = await f.get(); assert.equal(initial.status, 200);
  const { snapshotId } = await initial.json(), query = `month=${f.month}&snapshot=${snapshotId}`;
  const arrived = deferred<void>(), disconnected = deferred<boolean>(), resume = deferred<void>();
  f.beforeRuntime(async response => {
    response.once("close", () => disconnected.resolve(!response.writableFinished));
    arrived.resolve(); await resume.promise;
  });
  const request = httpRequest(`${f.platformOrigin}/api/platform/v1/workspaces/${f.workspace.id}/runtime-usage.csv?${query}`,
    { headers: { cookie: f.ownerA.cookie } });
  const premature = new Promise<never>((_, reject) => {
    request.once("response", response => { response.resume(); reject(new Error(`CSV completed before the runtime paused: HTTP ${response.statusCode}`)); });
    request.once("error", reject);
  });
  const timer = new AbortController();
  const failAfter = (ms: number, message: string) => delay(ms, undefined, { ref: false, signal: timer.signal }).then(() => { throw new Error(message); });
  try {
    request.end();
    await Promise.race([arrived.promise, premature, failAfter(3_000, "CSV request did not reach the isolated runtime")]);
    request.destroy();
    assert.equal(await Promise.race([disconnected.promise, failAfter(2_000, "Runtime connection was not cancelled when the requester disconnected")]), true);
  } finally { request.destroy(); timer.abort(); f.beforeRuntime(); resume.resolve(); }
  const retried = await f.get(query, true);
  assert.equal(retried.status, 200); assert.match(await retried.text(), /fixture-model/u); assert.equal(f.calls(), 3);
});
