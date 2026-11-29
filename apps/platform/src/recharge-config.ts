import { loadRechargeCredential, type RechargeReceiptConfig } from "./recharge-read-config.ts";

export interface RechargeCommerceConfig { checkoutOrigins: ReadonlyMap<string, string> }
const invalid = () => new Error("Invalid model recharge configuration.");

export function readRechargeCommerceConfig(env: NodeJS.ProcessEnv, receiptsEnabled: boolean): RechargeCommerceConfig | undefined {
  const enabled = env.MOMO_PLATFORM_MODEL_RECHARGE;
  if (enabled === undefined || enabled === "0") return;
  if (enabled !== "1" || !receiptsEnabled) throw invalid();
  try {
    const raw = env.MOMO_RECHARGE_CHECKOUT_ORIGINS;
    if (!raw || raw.length > 4096) throw invalid();
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries) || !entries.length || entries.length > 8) throw invalid();
    const origins = new Map<string, string>();
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2 || entry.some(value => typeof value !== "string" || value.length > 256 || !value.startsWith("https://") || URL.parse(value)?.origin !== value || /[\s;\p{Cc}]/u.test(value))) throw invalid();
      const [cashier, callback] = entry as [string, string];
      if (origins.has(cashier)) throw invalid();
      origins.set(cashier, callback);
    }
    return { checkoutOrigins: origins };
  } catch { throw invalid(); }
}

export function readRechargeSupportConfig(env: NodeJS.ProcessEnv, receipts: RechargeReceiptConfig | undefined, otherCredentials: ReadonlyArray<string | null | undefined>): RechargeReceiptConfig | undefined {
  const enabled = env.MOMO_PLATFORM_RECHARGE_OPERATIONS;
  if (enabled === undefined || enabled === "0") return;
  if (enabled !== "1" || !receipts || !env.MOMO_RECHARGE_OPERATIONS_CREDENTIAL_FILE) throw invalid();
  try {
    const serviceCredential = loadRechargeCredential(env.MOMO_RECHARGE_OPERATIONS_CREDENTIAL_FILE);
    if (serviceCredential === receipts.serviceCredential || otherCredentials.includes(serviceCredential)) throw invalid();
    return { origin: receipts.origin, serviceCredential };
  } catch { throw invalid(); }
}
