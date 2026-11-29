import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { RechargeReadGatewayConfig } from "./recharge-read-gateway.ts";

export type RechargeReceiptConfig = Pick<RechargeReadGatewayConfig, "origin" | "serviceCredential">;

const invalid = () => new Error("Invalid recharge receipts configuration.");

export function loadRechargeCredential(path: string): string {
  if (!isAbsolute(path)) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const raw = Buffer.alloc(45);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || (before.mode & 0o7777n) !== 0o600n || before.size < 43n || before.size > 44n) throw invalid();
    let length = 0;
    while (length < raw.length) {
      const count = readSync(fd, raw, length, raw.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (BigInt(length) !== before.size || before.size !== after.size || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs ||
        (length === 44 && raw[43] !== 10)) throw invalid();
    const value = raw.toString("latin1", 0, 43);
    if (!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value)) throw invalid();
    return value;
  } finally {
    raw.fill(0);
    closeSync(fd);
  }
}

export function readRechargeReceiptConfig(env: NodeJS.ProcessEnv, { otherOrigins, otherCredentials }: {
  otherOrigins: ReadonlyArray<string | undefined>; otherCredentials: ReadonlyArray<string | null | undefined>;
}): RechargeReceiptConfig | undefined {
  const enabled = env.MOMO_PLATFORM_RECHARGE_RECEIPTS;
  if (!enabled || enabled === "0") return undefined;
  const origin = env.MOMO_RECHARGE_ORIGIN, file = env.MOMO_RECHARGE_CLIENT_CREDENTIAL_FILE;
  if (enabled !== "1" || !origin || !file || otherOrigins.includes(origin)) throw invalid();
  const url = URL.parse(origin);
  if (!url || url.protocol !== "https:" || url.origin !== origin || url.username || url.password) throw invalid();
  try {
    const serviceCredential = loadRechargeCredential(file);
    if (otherCredentials.includes(serviceCredential)) throw invalid();
    return { origin, serviceCredential };
  } catch { throw invalid(); }
}
