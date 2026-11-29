import { appendFile, chmod, mkdtemp, mkdir, open, rename, symlink, writeFile } from "node:fs/promises";
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { appendUsage, type UsageRow } from "../usage-ledger.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createWorkspaceUsageReports, type WorkspaceUsageAuthority } from "./workspace-usage-report.ts";
import { scanWorkspaceUsage } from "./workspace-usage-ledger.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await removeTempDir(root); });
const scope = { workspaceId: "d8524a51-c189-484d-bef7-a22e6de5d277", bindingId: "34793908-0716-44b7-b027-10b4029ef025", actorId: "fixture-user" };
const start = Date.parse("2026-11-22T10:00:00Z"), month = "2026-11";
const sample = (patch: Partial<UsageRow> = {}): UsageRow => ({
  at: "2026-11-21T12:00:00.000Z", botId: "PRIVATE_BOT", botName: "PRIVATE_NAME", threadId: "PRIVATE_THREAD", instanceId: "PRIVATE_INSTANCE",
  driverKind: "fixture", model: "priced", input: 8, output: 4, cachedInput: 6, costUsd: 0.25,
  trigger: { kind: "user", email: "PRIVATE_EMAIL" }, turnId: "PRIVATE_TRACE", section: "PRIVATE_SECTION", ...patch,
});
async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "momo-workspace-report-")); roots.push(dataDir);
  let time = start;
  let authority: WorkspaceUsageAuthority | null = { ...scope, currency: "USD", appliedSettingsRevision: 7, pricingSync: "fresh",
    prices: { priced: { inputPerMillion: 10, outputPerMillion: 30, cachedInputPerMillion: 2 } } };
  const reports = createWorkspaceUsageReports({ dataDir, current: () => authority, now: () => time });
  return { dataDir, reports, capture: () => reports.capture({ scope, month }),
    time: (next: number) => { time = next; }, authority: (next: WorkspaceUsageAuthority | null) => { authority = next; },
    book: (patch: Partial<UsageRow> = {}) => appendUsage(dataDir, sample(patch)),
  };
}

it("reports booked cost sources and exact selling estimates without tenant identities", async () => {
  const f = await fixture();
  await f.book(); await f.book({ model: "unpriced", costSource: "estimated", costUsd: 0.125 }); await f.book({ model: "unknown", costUsd: null });
  const report = await f.capture();
  expect(report).toMatchObject({ source: "runtime_ledger", month, appliedSettingsRevision: 7, pricingSync: "fresh", rowCount: 3, nextAfter: null,
    totals: { turns: "3", input: "24", output: "12", cachedInput: "18", reportedUsd: "0.25", estimatedUsd: "0.125", knownCostUsd: "0.375", unknownCostTurns: "1", billableEstimate: "0.000152", unknownPriceTurns: "2" } });
  expect(report.rows.find(row => row.model === "priced")?.billableEstimate).toBe("0.000152");
  const csv = f.reports.csv({ scope, month, snapshotId: report.snapshotId }).csv;
  expect(JSON.stringify(report) + csv).not.toContain("PRIVATE_");
  expect(csv.split("\n")[0]).toBe("day,driver,model,turns,input_tokens,output_tokens,cached_input_tokens,reported_cost_usd,estimated_cost_usd,known_cost_usd,unknown_cost_turns,billable_estimate,billable_usd,selling_currency,unknown_price_turns,pricing_sync,as_of_utc");
});

it("flushes pending bookings and distinguishes zero from unavailable cost and prices", async () => {
  const f = await fixture();
  f.authority({ ...scope, currency: "USD", appliedSettingsRevision: 1, pricingSync: "fresh", prices: { priced: { inputPerMillion: 0, outputPerMillion: 0 } } });
  const booking = f.book({ costUsd: 0 });
  const report = await f.capture();
  expect(await booking).toBe(true);
  expect(report.totals).toMatchObject({ turns: "1", reportedUsd: "0", estimatedUsd: null, knownCostUsd: "0", billableEstimate: "0", unknownPriceTurns: "0" });
});

it("uses driver/model before model before default and clamps cached tokens for pricing", async () => {
  const f = await fixture();
  f.authority({ ...scope, currency: "CNY", appliedSettingsRevision: 8, pricingSync: "retained", prices: {
    "fixture/priced": { inputPerMillion: 1, outputPerMillion: 2, cachedInputPerMillion: 0.5 },
    priced: { inputPerMillion: 10, outputPerMillion: 20 }, default: { inputPerMillion: 100, outputPerMillion: 200 },
  } });
  await f.book({ cachedInput: 99 }); await f.book({ driverKind: "other" }); await f.book({ model: "default-model" });
  const report = await f.capture();
  expect(report.rows.find(row => row.driver === "fixture" && row.model === "priced")?.billableEstimate).toBe("0.000012");
  expect(report.rows.find(row => row.driver === "other")?.billableEstimate).toBe("0.00016");
  expect(report.rows.find(row => row.model === "default-model")?.billableEstimate).toBe("0.0016");
  expect(report.sellingCurrency).toBe("CNY");
  const csv = f.reports.csv({ scope, month, snapshotId: report.snapshotId }).csv;
  expect(csv).toContain(",0.000012,,CNY,");
});

it("aggregates decimal costs without float accumulation or exponent-form wire values", async () => {
  const f = await fixture();
  await f.book({ costUsd: 0.1 }); await f.book({ costUsd: 0.2 }); await f.book({ costUsd: 1e-7 });
  expect((await f.capture()).totals.reportedUsd).toBe("0.3000001");
});

it("pins pages and exports while subsequent rows and pricing change", async () => {
  const f = await fixture();
  for (let i = 0; i < 63; i++) await f.book({ model: `model-${i.toString().padStart(2, "0")}` });
  const first = await f.capture();
  expect(first.rows).toHaveLength(50); expect(first.nextAfter).toBe(50);
  await f.book({ model: "a-new-row" });
  f.authority({ ...scope, currency: "EUR", appliedSettingsRevision: 10, pricingSync: "fresh", prices: { default: { inputPerMillion: 2, outputPerMillion: 3 } } });
  const second = f.reports.page({ scope, month, snapshotId: first.snapshotId, after: 50 });
  expect(second.rows).toHaveLength(13); expect(second.nextAfter).toBeNull();
  expect(f.reports.page({ scope, month, snapshotId: first.snapshotId, after: 63 })).toMatchObject({ rows: [], nextAfter: null, rowCount: 63 });
  expect(second).toMatchObject({ rowCount: 63, appliedSettingsRevision: 7, sellingCurrency: "USD", totals: { turns: "63", billableEstimate: null } });
  const csv = f.reports.csv({ scope, month, snapshotId: first.snapshotId }).csv;
  expect(csv.trimEnd().split("\n")).toHaveLength(64);
  const refreshed = await f.capture();
  expect(refreshed).toMatchObject({ rowCount: 64, sellingCurrency: "EUR", appliedSettingsRevision: 10 });
});

it("refuses changed bindings, other actors, expired snapshots and missing live authority", async () => {
  const f = await fixture(); await f.book(); const report = await f.capture();
  const request = { scope, month, snapshotId: report.snapshotId };
  expect(() => f.reports.csv({ ...request, scope: { ...scope, actorId: "other" } })).toThrow(expect.objectContaining({ status: 410 }));
  f.time(start + 300_000);
  expect(() => f.reports.csv(request)).toThrow(expect.objectContaining({ code: "runtime_usage_snapshot_expired" }));
  f.time(start); const fresh = await f.capture();
  f.authority(null);
  expect(() => f.reports.csv({ ...request, snapshotId: fresh.snapshotId })).toThrow(expect.objectContaining({ status: 503 }));
  f.authority({ ...scope, bindingId: "110b0a46-eb15-40d3-a14a-be3c913e2538", prices: null, currency: "USD", appliedSettingsRevision: null, pricingSync: "unset" });
  expect(() => f.reports.csv({ ...request, snapshotId: fresh.snapshotId })).toThrow(expect.objectContaining({ status: 410 }));
});

it("returns a complete empty month but rejects malformed booked data", async () => {
  const f = await fixture();
  expect(await f.capture()).toMatchObject({ rowCount: 0, totals: { turns: "0", knownCostUsd: null, billableEstimate: null } });
  await mkdir(join(f.dataDir, "usage"));
  await writeFile(join(f.dataDir, "usage", `${month}.jsonl`), "{bad json}\n");
  await expect(f.capture()).rejects.toMatchObject({ code: "runtime_usage_unavailable", status: 503 });
});

it("neutralizes whitespace-prefixed CSV formula labels and keeps Unicode and quotes", async () => {
  const f = await fixture(); await f.book({ model: "  =1+1,\"猫咪\"" }); await f.book({ model: "\t公式" });
  const report = await f.capture(), csv = f.reports.csv({ scope, month, snapshotId: report.snapshotId }).csv;
  expect(csv).toContain('"\'  =1+1,""猫咪"""');
  expect(csv).toContain("'\t公式");
});

it("accepts exactly the current and prior eleven UTC months and rejects malformed cursors", async () => {
  const f = await fixture();
  expect((await f.reports.capture({ scope, month: "2025-12" })).month).toBe("2025-12");
  for (const invalid of ["2025-11", "2026-12", "2026-00", "2026-13", "2026-1", "../usage"]) {
    await expect(f.reports.capture({ scope, month: invalid })).rejects.toMatchObject({ status: 400 });
  }
  const report = await f.capture();
  for (const after of [0, -1, 0.5, 51, Number.NaN]) expect(() => f.reports.page({ scope, month, snapshotId: report.snapshotId, after })).toThrow(expect.objectContaining({ status: 400 }));
});

it.each(["root", "directory", "file"])("refuses a symlink at the %s ledger boundary", async where => {
  const f = await fixture(); await f.book();
  const path = where === "root" ? f.dataDir : where === "directory" ? join(f.dataDir, "usage") : join(f.dataDir, "usage", `${month}.jsonl`);
  const moved = `${path}-original`;
  await rename(path, moved);
  if (where === "root") roots.push(moved);
  await symlink(moved, path);
  await expect(f.capture()).rejects.toMatchObject({ code: "runtime_usage_unavailable" });
});

it("treats permission failure and a directory posing as a ledger as unavailable, not empty", async () => {
  const f = await fixture(); await mkdir(join(f.dataDir, "usage", `${month}.jsonl`), { recursive: true });
  await expect(f.capture()).rejects.toMatchObject({ status: 503 });
  const other = await fixture(); await other.book();
  const file = join(other.dataDir, "usage", `${month}.jsonl`);
  await chmod(file, 0);
  try { await expect(other.capture()).rejects.toMatchObject({ status: 503 }); }
  finally { await chmod(file, 0o600); }
});

it.each([
  ["unfinished last line", JSON.stringify(sample())],
  ["empty row", "\n"],
  ["oversized label", JSON.stringify(sample({ model: "猫".repeat(256) })) + "\n"],
  ["unsafe token count", JSON.stringify(sample({ input: Number.MAX_SAFE_INTEGER + 1 })) + "\n"],
  ["different UTC month", JSON.stringify(sample({ at: "2026-10-31T12:00:00.000Z" })) + "\n"],
  ["invalid calendar", JSON.stringify(sample({ at: "2026-11-31T12:00:00.000Z" })) + "\n"],
  ["invalid UTF-8", Buffer.from([123, 0xff, 125, 10])],
])("rejects %s without producing partial totals", async (_name, content) => {
  const f = await fixture(); await f.book();
  await appendFile(join(f.dataDir, "usage", `${month}.jsonl`), content);
  await expect(f.capture()).rejects.toMatchObject({ status: 503 });
});

it("enforces ledger byte, row, line and grouped-row ceilings", async () => {
  const f = await fixture(); await f.book(); const file = join(f.dataDir, "usage", `${month}.jsonl`);
  const handle = await open(file, "r+"); await handle.truncate(32 * 1024 * 1024 + 1); await handle.close();
  await expect(f.capture()).rejects.toMatchObject({ status: 422 });
  await writeFile(file, JSON.stringify(sample({ botName: "x".repeat(128 * 1024) })) + "\n");
  await expect(f.capture()).rejects.toMatchObject({ status: 422 });
  await writeFile(file, Array.from({ length: 5_001 }, (_, index) => JSON.stringify(sample({ model: `group-${index}` })) + "\n").join(""));
  await expect(f.capture()).rejects.toMatchObject({ status: 422 });
  const minimal = { at: "2026-11-21T12:00:00.000Z", botId: "b", driverKind: "d", model: "m", input: 0, output: 0, costUsd: null, trigger: { kind: "owner" } };
  await writeFile(file, (JSON.stringify(minimal) + "\n").repeat(100_001));
  await expect(f.capture()).rejects.toMatchObject({ status: 422 });
});

it("bounds retained snapshots and simultaneous scans, with capacity recovered at expiry", async () => {
  const f = await fixture(); await f.book();
  const first = f.capture(), second = f.capture();
  await expect(f.capture()).rejects.toMatchObject({ status: 429 });
  await Promise.all([first, second]); await f.capture(); await f.capture();
  await expect(f.capture()).rejects.toMatchObject({ status: 429 });
  f.time(start + 300_000);
  expect((await f.capture()).rowCount).toBe(1);
});

it("does not materialize a cancelled read and does not expose mutable cached rows", async () => {
  const f = await fixture(); await f.book();
  const controller = new AbortController();
  const pending = f.reports.capture({ scope, month, signal: controller.signal }); controller.abort();
  await expect(pending).rejects.toMatchObject({ status: 503 });
  const report = await f.capture(), request = { scope, month, snapshotId: report.snapshotId };
  report.rows[0]!.model = "caller-changed"; report.totals.turns = "999";
  const csv = f.reports.csv(request).csv;
  expect(csv).not.toContain("caller-changed"); expect(csv).toContain(",priced,1,");
});

it("pins the pre-append bytes and detects replacement during a scan", async () => {
  const f = await fixture(); await f.book(); const file = join(f.dataDir, "usage", `${month}.jsonl`);
  let count = 0;
  await scanWorkspaceUsage({ dataDir: f.dataDir, month, visit: () => { count++; appendFileSync(file, JSON.stringify(sample()) + "\n"); } });
  expect(count).toBe(1); expect((await f.capture()).totals.turns).toBe("2");
  let replaced = false;
  await expect(scanWorkspaceUsage({ dataDir: f.dataDir, month, visit: () => {
    if (!replaced) { replaced = true; renameSync(file, `${file}-old`); writeFileSync(file, JSON.stringify(sample()) + "\n"); }
  } })).rejects.toMatchObject({ status: 503 });
});

it("caps UTF-8 page responses and whole CSV materialization", async () => {
  const f = await fixture(); await f.book(); const file = join(f.dataDir, "usage", `${month}.jsonl`);
  const label = "🟣".repeat(240);
  const rows = (count: number) => Array.from({ length: count }, (_, index) => JSON.stringify(sample({ driverKind: label, model: `${label}${index}` })) + "\n").join("");
  await writeFile(file, rows(60));
  const first = await f.capture();
  expect(first.rows.length).toBeLessThan(50); expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(64 * 1024);
  const collected = [...first.rows];
  let after = first.nextAfter;
  while (after !== null) {
    const page = f.reports.page({ scope, month, snapshotId: first.snapshotId, after });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(64 * 1024);
    collected.push(...page.rows); after = page.nextAfter;
  }
  expect(collected).toHaveLength(60); expect(new Set(collected.map(row => row.model)).size).toBe(60);
  await writeFile(file, rows(1_100));
  await expect(f.capture()).rejects.toMatchObject({ status: 422 });
});
