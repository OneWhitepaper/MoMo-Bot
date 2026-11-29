import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fixtureAccountWorkspace, startRuntimePlatformFixture, workspaceOperator } from "./runtime-fixture.ts";
import { readDesiredSettings } from "../src/runtime-settings.ts";

test("operator settings command uses a bounded explicit file and revision-safe writes", { timeout: 60_000 }, async t => {
  const fixture = await startRuntimePlatformFixture();
  t.after(() => fixture.close());
  const operator = await workspaceOperator(fixture);
  t.after(() => operator.close());
  const owner = await fixture.login("operator-settings@example.test");
  const workspace = await fixtureAccountWorkspace(fixture, owner.cookie, "Operator settings");
  const file = join(operator.home, "settings.json");
  const value = { brand: { name: "Operator workspace" }, budgets: { monthlyUsd: 7 }, billing: {} };
  await writeFile(file, JSON.stringify({ expectedRevision: 0, value }));
  const first = await operator.run("settings", workspace.id, "--file", file);
  assert.deepEqual(JSON.parse(first.stdout), { workspaceId: workspace.id, settingsRevision: 1 });
  assert.deepEqual((await readDesiredSettings(fixture.pool, workspace.id)).value, value);
  assert.deepEqual(JSON.parse((await operator.run("settings", workspace.id, "--file", file)).stdout), JSON.parse(first.stdout));
  await writeFile(file, JSON.stringify({ expectedRevision: 0, value: { ...value, budgets: { monthlyUsd: 8 } } }));
  await assert.rejects(operator.run("settings", workspace.id, "--file", file), error => error instanceof Error && error.message.includes("settings_revision_conflict"));
  await writeFile(file, JSON.stringify({ expectedRevision: 1, value: { ...value, modelToken: "SYNTHETIC_SECRET_MUST_NOT_ECHO" } }));
  await assert.rejects(operator.run("settings", workspace.id, "--file", file), error => {
    assert(error instanceof Error);
    assert(!error.message.includes("SYNTHETIC_SECRET_MUST_NOT_ECHO"));
    return true;
  });
  await writeFile(file, " ".repeat(512 * 1024 + 1));
  await assert.rejects(operator.run("settings", workspace.id, "--file", file));
  assert.equal((await readDesiredSettings(fixture.pool, workspace.id)).revision, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS count FROM momo_audit_events WHERE action='workspace.settings_changed' AND resource_id=$1", [workspace.id])).rows[0].count, 1);
});
