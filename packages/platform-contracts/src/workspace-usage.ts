export type RuntimePricingSync = "fresh" | "retained" | "unset";

export interface RuntimeUsageRow {
  day: string;
  driver: string;
  model: string;
  turns: string;
  input: string;
  output: string;
  cachedInput: string;
  reportedUsd: string | null;
  estimatedUsd: string | null;
  unknownCostTurns: string;
  knownCostUsd: string | null;
  billableEstimate: string | null;
  unknownPriceTurns: string;
}

export type RuntimeUsageTotals = Omit<RuntimeUsageRow, "day" | "driver" | "model">;

export interface RuntimeUsagePage {
  source: "runtime_ledger";
  month: string;
  asOf: string;
  snapshotId: string;
  appliedSettingsRevision: number | null;
  pricingSync: RuntimePricingSync;
  sellingCurrency: string;
  totals: RuntimeUsageTotals;
  rowCount: number;
  rows: RuntimeUsageRow[];
  nextAfter: number | null;
}
import { z } from "zod";


const count = z.string().max(30).regex(/^(?:0|[1-9]\d*)$/u);
const amount = z.string().max(700).regex(/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/u).nullable();
const label = z.string().max(510).refine(value => [...value].length <= 255);
const totalFields = { turns: count, input: count, output: count, cachedInput: count, reportedUsd: amount,
  estimatedUsd: amount, unknownCostTurns: count, knownCostUsd: amount, billableEstimate: amount, unknownPriceTurns: count };

export const runtimeUsagePageSchema = z.strictObject({
  source: z.literal("runtime_ledger"), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/u),
  asOf: z.iso.datetime(), snapshotId: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u),
  appliedSettingsRevision: z.number().int().nonnegative().nullable(), pricingSync: z.enum(["fresh", "retained", "unset"]),
  sellingCurrency: z.string().regex(/^[A-Z]{3}$/u), totals: z.strictObject(totalFields), rowCount: z.number().int().min(0).max(5_000),
  rows: z.array(z.strictObject({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u), driver: label, model: label, ...totalFields })).max(50),
  nextAfter: z.number().int().positive().max(5_000).nullable(),
});
