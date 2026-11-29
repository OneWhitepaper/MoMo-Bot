export type FleetOwnedWorkerMessage = { type: "ready" } | { type: "drained" }
  | { type: "refused"; reason: "retirement_required" | "worker_unavailable" };

export function fleetOwnedWorkerMessage(value: unknown): FleetOwnedWorkerMessage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>, keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === "type" && (record.type === "ready" || record.type === "drained")) return { type: record.type };
  if (keys.length === 2 && keys.includes("type") && keys.includes("reason") && record.type === "refused"
    && (record.reason === "retirement_required" || record.reason === "worker_unavailable")) return { type: "refused", reason: record.reason };
  return null;
}

export function fleetOwnedWorkerShutdown(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === 1 && Object.hasOwn(value, "type") && (value as Record<string, unknown>).type === "shutdown";
}
