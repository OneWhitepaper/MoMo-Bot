import { randomBytes } from "node:crypto";
import type { RuntimePricingSync, RuntimeUsagePage, RuntimeUsageRow, RuntimeUsageTotals } from "../../packages/platform-contracts/src/workspace-usage.ts";
import { parseRuntimeSettings } from "../../packages/platform-contracts/src/runtime-settings.ts";
import { priceFor, type PriceList } from "../prices.ts";
import { costSourceOf, flushUsageLedger, type UsageRow } from "../usage-ledger.ts";
import { scanWorkspaceUsage, usageInvalid, usageTooLarge, usageUnavailable, validUsageMonth, WorkspaceUsageError } from "./workspace-usage-ledger.ts";

export interface WorkspaceUsageScope { workspaceId: string; bindingId: string; actorId: string }
export interface WorkspaceUsageAuthority {
  workspaceId: string;
  bindingId: string;
  prices: PriceList | null;
  currency: string;
  appliedSettingsRevision: number | null;
  pricingSync: RuntimePricingSync;
}
export interface WorkspaceUsageRequest { scope: WorkspaceUsageScope; month: string; signal?: AbortSignal }
export interface WorkspaceUsageSnapshotRequest extends WorkspaceUsageRequest { snapshotId: string }

interface DecimalAmount { coefficient: bigint; scale: number }
interface Counters {
  turns: bigint; input: bigint; output: bigint; cachedInput: bigint; unknownCostTurns: bigint; unknownPriceTurns: bigint;
  reportedUsd: DecimalAmount | null; estimatedUsd: DecimalAmount | null; billableEstimate: DecimalAmount | null;
}
interface Snapshot {
  scope: WorkspaceUsageScope; createdAt: number; page: RuntimeUsagePage; csv: string;
}
const expired = () => new WorkspaceUsageError(410, "runtime_usage_snapshot_expired");
const busy = () => new WorkspaceUsageError(429, "runtime_usage_busy");
const sameBinding = (a: WorkspaceUsageScope | WorkspaceUsageAuthority, b: WorkspaceUsageScope | WorkspaceUsageAuthority) => a.workspaceId === b.workspaceId && a.bindingId === b.bindingId;

function decimal(value: number): DecimalAmount {
  const [mantissa, exponent = "0"] = String(value).split("e"), [whole, fraction = ""] = mantissa!.split(".");
  const scale = fraction.length - Number(exponent), coefficient = BigInt(whole! + fraction);
  return scale < 0 ? { coefficient: coefficient * 10n ** BigInt(-scale), scale: 0 } : { coefficient, scale };
}
function plus(a: DecimalAmount | null, b: DecimalAmount | null): DecimalAmount | null {
  if (!a) return b; if (!b) return a;
  const scale = Math.max(a.scale, b.scale);
  return { coefficient: a.coefficient * 10n ** BigInt(scale - a.scale) + b.coefficient * 10n ** BigInt(scale - b.scale), scale };
}
function amountString(value: DecimalAmount | null): string | null {
  if (!value) return null;
  if (value.coefficient === 0n) return "0";
  const digits = value.coefficient.toString().padStart(value.scale + 1, "0");
  return value.scale ? `${digits.slice(0, -value.scale)}.${digits.slice(-value.scale)}`.replace(/0+$/u, "").replace(/\.$/u, "") : digits;
}
function sellingAmount(row: UsageRow, prices: PriceList | null): DecimalAmount | null {
  const price = prices && priceFor(row, prices);
  if (!price) return null;
  const cached = Math.min(row.cachedInput ?? 0, row.input);
  const charge = (tokens: number, rate: number): DecimalAmount => {
    const value = decimal(rate); return { coefficient: value.coefficient * BigInt(tokens), scale: value.scale + 6 };
  };
  return plus(plus(charge(row.input - cached, price.inputPerMillion), charge(cached, price.cachedInputPerMillion ?? price.inputPerMillion)), charge(row.output, price.outputPerMillion));
}
const counters = (): Counters => ({ turns: 0n, input: 0n, output: 0n, cachedInput: 0n, unknownCostTurns: 0n, unknownPriceTurns: 0n, reportedUsd: null, estimatedUsd: null, billableEstimate: null });
function accumulate(group: Counters, row: UsageRow, selling: DecimalAmount | null): void {
  group.turns++; group.input += BigInt(row.input); group.output += BigInt(row.output); group.cachedInput += BigInt(row.cachedInput ?? 0);
  const source = costSourceOf(row);
  if (source === "reported") group.reportedUsd = plus(group.reportedUsd, decimal(row.costUsd!));
  else if (source === "estimated") group.estimatedUsd = plus(group.estimatedUsd, decimal(row.costUsd!));
  else group.unknownCostTurns++;
  if (selling) group.billableEstimate = plus(group.billableEstimate, selling);
  else group.unknownPriceTurns++;
}
function totals(group: Counters): RuntimeUsageTotals {
  return { turns: String(group.turns), input: String(group.input), output: String(group.output), cachedInput: String(group.cachedInput),
    unknownCostTurns: String(group.unknownCostTurns), unknownPriceTurns: String(group.unknownPriceTurns),
    reportedUsd: amountString(group.reportedUsd), estimatedUsd: amountString(group.estimatedUsd),
    knownCostUsd: amountString(plus(group.reportedUsd, group.estimatedUsd)), billableEstimate: amountString(group.billableEstimate) };
}
function csvCell(value: string | null): string {
  if (value === null) return "";
  let start = 0;
  while (start < value.length && (value.charCodeAt(start) <= 31 || value[start]!.trim() === "")) start++;
  const safe = /^[=+\-@]/u.test(value.slice(start)) || ["\t", "\r", "\n"].includes(value[0] ?? "") ? "'" + value : value;
  return /[",\r\n]/u.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}
function csvFor(page: RuntimeUsagePage): string {
  const lines = ["day,driver,model,turns,input_tokens,output_tokens,cached_input_tokens,reported_cost_usd,estimated_cost_usd,known_cost_usd,unknown_cost_turns,billable_estimate,billable_usd,selling_currency,unknown_price_turns,pricing_sync,as_of_utc"];
  let size = Buffer.byteLength(lines[0]!) + 1;
  for (const row of page.rows) {
    const line = [row.day, row.driver, row.model, row.turns, row.input, row.output, row.cachedInput,
      row.reportedUsd, row.estimatedUsd, row.knownCostUsd, row.unknownCostTurns, row.billableEstimate,
      page.sellingCurrency === "USD" ? row.billableEstimate : null, page.sellingCurrency, row.unknownPriceTurns, page.pricingSync, page.asOf].map(csvCell).join(",");
    size += Buffer.byteLength(line) + 1;
    if (size > 2 * 1024 * 1024) throw usageTooLarge();
    lines.push(line);
  }
  return lines.join("\n") + "\n";
}
function slicePage(snapshot: Snapshot, after: number): RuntimeUsagePage {
  const result: RuntimeUsagePage = { ...snapshot.page, rows: [], nextAfter: null };
  for (let i = after; i < Math.min(after + 50, result.rowCount); i++) {
    result.rows.push(snapshot.page.rows[i]!);
    result.nextAfter = i + 1 < result.rowCount ? i + 1 : null;
    if (Buffer.byteLength(JSON.stringify(result)) > 60 * 1024) {
      result.rows.pop(); result.nextAfter = i; break;
    }
  }
  if (after < result.rowCount && result.rows.length === 0) throw usageTooLarge();
  return structuredClone(result);
}

export function createWorkspaceUsageReports(options: {
  dataDir: string; current: () => WorkspaceUsageAuthority | null; now?: () => number;
}) {
  const { dataDir, current, now = Date.now } = options;
  const snapshots = new Map<string, Snapshot>();
  let scans = 0, epoch = 0;
  function clear() { snapshots.clear(); epoch++; }
  function authorize(input: WorkspaceUsageRequest): WorkspaceUsageAuthority {
    if (input.signal?.aborted) throw usageUnavailable();
    const authority = current();
    if (!authority) { clear(); throw usageUnavailable(); }
    for (const [key, value] of snapshots) if (now() - value.createdAt >= 300_000 || !sameBinding(value.scope, authority)) snapshots.delete(key);
    if (!sameBinding(input.scope, authority)) throw expired();
    if (!validUsageMonth(input.month, now()) || !input.scope.actorId || input.scope.actorId.length > 256) throw usageInvalid();
    return authority;
  }
  function stored(input: WorkspaceUsageSnapshotRequest): Snapshot {
    authorize(input);
    const value = snapshots.get(input.snapshotId);
    if (!value || value.scope.actorId !== input.scope.actorId || !sameBinding(value.scope, input.scope) || value.page.month !== input.month) throw expired();
    return value;
  }
  return {
    async capture(input: WorkspaceUsageRequest): Promise<RuntimeUsagePage> {
      authorize(input);
      if (scans >= 2 || snapshots.size + scans >= 4) throw busy();
      const startedEpoch = epoch;
      scans++;
      try {
        await flushUsageLedger(dataDir);
        const authority = structuredClone(authorize(input)), createdAt = now();
        const policy = parseRuntimeSettings({ brand: null, budgets: {}, billing: { currency: authority.currency, ...(authority.prices ? { prices: authority.prices } : {}) } }).billing;
        const prices = policy.prices ?? null, combined = counters();
        const groups = new Map<string, { day: string; driver: string; model: string; counts: Counters }>();
        await scanWorkspaceUsage({ dataDir, month: input.month, signal: input.signal, visit: row => {
          const day = row.at.slice(0, 10), key = JSON.stringify([day, row.driverKind, row.model]);
          let group = groups.get(key);
          if (!group) {
            if (groups.size >= 5_000) throw usageTooLarge();
            group = { day, driver: row.driverKind, model: row.model, counts: counters() }; groups.set(key, group);
          }
          const selling = sellingAmount(row, prices);
          accumulate(group.counts, row, selling); accumulate(combined, row, selling);
        } });
        authorize(input);
        if (startedEpoch !== epoch) throw usageUnavailable();
        const rows: RuntimeUsageRow[] = [...groups.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
          .map(([, { counts, ...identity }]) => ({ ...identity, ...totals(counts) }));
        const snapshotId = randomBytes(32).toString("base64url");
        const page: RuntimeUsagePage = { source: "runtime_ledger", month: input.month, asOf: new Date(createdAt).toISOString(), snapshotId,
          appliedSettingsRevision: authority.appliedSettingsRevision, pricingSync: authority.pricingSync, sellingCurrency: policy.currency ?? "USD",
          totals: totals(combined), rowCount: rows.length, rows, nextAfter: null };
        const snapshot: Snapshot = { scope: { ...input.scope }, createdAt, page, csv: csvFor(page) };
        const first = slicePage(snapshot, 0);
        snapshots.set(snapshotId, snapshot);
        return first;
      } catch (error) { throw error instanceof WorkspaceUsageError ? error : usageUnavailable(); }
      finally { scans--; }
    },
    page(input: WorkspaceUsageSnapshotRequest & { after: number }): RuntimeUsagePage {
      const snapshot = stored(input);
      if (!Number.isSafeInteger(input.after) || input.after <= 0 || input.after > snapshot.page.rowCount) throw usageInvalid();
      return slicePage(snapshot, input.after);
    },
    csv(input: WorkspaceUsageSnapshotRequest): { snapshotId: string; month: string; asOf: string; csv: string } {
      const { page, csv } = stored(input);
      return { snapshotId: page.snapshotId, month: page.month, asOf: page.asOf, csv };
    },
    clear,
  };
}
