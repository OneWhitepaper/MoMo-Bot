import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { usageTotals } from "../../server/usage-caps.ts";
import { readUsage } from "../../server/usage-ledger.ts";

const cli = fileURLToPath(new URL("./migrate.ts", import.meta.url));
const marker = ".momo-migration-root.json";
const sourceId = "11111111-1111-4111-8111-111111111111";
const targetId = "22222222-2222-4222-8222-222222222222";
const month = "2026-11";
const usagePath = `usage/${month}.jsonl`;
const row = {
  at: `${month}-02T12:00:00.000Z`, botId: "fixture-bot", botName: "Fixture", threadId: "fixture-thread",
  instanceId: "fixture-engine", driverKind: "codex", model: "fixture-model", input: 100, output: 25,
  costUsd: 4, trigger: { kind: "owner", email: "ledger-fixture@example.test" },
};

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "momo-migration-validation-")));
  t.after(() => rmSync(root, { recursive: true }));
  const source = join(root, "source"), target = join(root, "target");
  const mapping = join(root, "mapping.json"), report = join(root, "report.json");
  for (const [directory, id] of [[source, sourceId], [target, targetId]] as const) {
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, marker), JSON.stringify({ version: 1, id }), { mode: 0o600 });
  }
  mkdirSync(join(source, "usage"), { mode: 0o700 });
  writeFileSync(mapping, JSON.stringify({ version: 1, operationId: "33333333-3333-4333-8333-333333333333", sourceId, targetId,
    mode: "local", limits: { maxFiles: 16, maxFileBytes: 1_000_000, maxTotalBytes: 2_000_000 } }), { mode: 0o600 });
  const write = (path: string, contents: string | Buffer) => writeFileSync(join(source, path), contents, { mode: 0o600 });
  const run = (status: number) => {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", cli, "--source", source, "--target", target, "--mapping-file", mapping, "--report-file", report], {
      cwd: root, env: { HOME: root, USERPROFILE: root, TMPDIR: root, OMB_DATA_DIR: root }, encoding: "utf8", timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.deepEqual(readdirSync(target), [marker]);
    const contents = readFileSync(report, "utf8");
    assert.doesNotMatch(contents + result.stdout + result.stderr, /ledger-fixture|fixture-thread|Fixture brand/);
    return JSON.parse(contents);
  };
  return { source, write, run };
}

test("accepts valid runtime configuration and complete usage records across a read boundary", t => {
  const f = fixture(t);
  f.write("config.json", '\ufeff{"budgets":{"monthlyUsd":12}}');
  f.write("brand.json", '{"name":"Fixture brand"}');
  f.write("usage/alerts.json", '{"month":"2026-11","monthlyUsd":12,"warn":true}');
  const nameOffset = Buffer.byteLength(JSON.stringify({ ...row, botName: "猫" }).split("猫")[0]!);
  const first = { ...row, botName: `${"a".repeat(65_536 - nameOffset - 1)}猫` };
  const second = { ...row, at: `${month}-02T13:00:00.000Z`, costUsd: 2, cachedInput: 10 };
  f.write(usagePath, `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
  const plan = f.run(0);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.entries.map((entry: { path: string }) => entry.path), ["brand.json", "config.json", usagePath, "usage/alerts.json"]);
  const now = new Date(`${month}-02T14:00:00.000Z`);
  assert.deepEqual(readUsage(f.source, { from: new Date(`${month}-01T00:00:00.000Z`), to: now }), [first, second]);
  assert.deepEqual(usageTotals(f.source, now).server.month, { usd: 6, tokens: 240 });
});

test("rejects BOM-prefixed files whose runtime readers do not strip the BOM", t => {
  const f = fixture(t);
  f.write("config.json", '\ufeff{"budgets":{"monthlyUsd":12}}');
  f.write("brand.json", '\ufeff{"name":"Fixture brand"}');
  f.write("usage/alerts.json", '\ufeff{"month":"2026-11","monthlyUsd":12,"warn":true}');
  assert.deepEqual(f.run(2).conflicts, [
    { path: "brand.json", code: "invalid_settings" },
    { path: "usage/alerts.json", code: "invalid_settings" },
  ]);
});

const invalidRows = [
  { name: "malformed JSON", contents: `${JSON.stringify(row)}\n{"trigger":\n`, code: "invalid_usage_row" },
  { name: "missing runtime fields", contents: `${JSON.stringify({ costUsd: 4, trigger: row.trigger })}\n`, code: "invalid_usage_row" },
  { name: "impossible UTC date", contents: `${JSON.stringify({ ...row, at: `${month}-31T12:00:00.000Z` })}\n`, code: "invalid_usage_row" },
  { name: "row in the wrong UTC month", contents: `${JSON.stringify({ ...row, at: "2026-12-01T00:00:00.000Z" })}\n`, code: "usage_month_mismatch" },
  { name: "missing final newline", contents: JSON.stringify(row), code: "unterminated_usage_row" },
  { name: "invalid UTF-8", contents: Buffer.from(`${JSON.stringify({ ...row, botName: "猫" }).replace("猫", "ÿ")}\n`, "latin1"), code: "invalid_usage_row" },
];
for (const { name, contents, code } of invalidRows) {
  test(`rejects ${name} in monthly usage`, t => {
    const f = fixture(t);
    f.write(usagePath, contents);
    assert.deepEqual(f.run(2).conflicts, [{ path: usagePath, code }]);
  });
}
