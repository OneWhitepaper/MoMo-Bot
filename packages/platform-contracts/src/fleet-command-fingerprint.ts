import { createHash } from "node:crypto";

export function canonicalFleetJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalFleetJSON).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalFleetJSON(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function fleetCommandDigest(command: object): string {
  return createHash("sha256").update("momo.fleet.command.v1\n").update(canonicalFleetJSON(command)).digest("hex");
}
