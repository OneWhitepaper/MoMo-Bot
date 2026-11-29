import { parseFleetRegistryV2 } from "./fleet-registry.ts";

function invalid(): never { throw new Error("Invalid fleet fence input"); }

function parameters(input: unknown): { registryRaw: string; caddyUid: number } {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid();
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const keys = Reflect.ownKeys(input);
  if (keys.length !== 2 || !keys.includes("registryRaw") || !keys.includes("caddyUid")) invalid();
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
    if (!descriptor.enumerable || !("value" in descriptor)) invalid();
  }
  const { registryRaw, caddyUid } = input as Record<string, unknown>;
  if (typeof registryRaw !== "string" || typeof caddyUid !== "number" || !Number.isSafeInteger(caddyUid) || caddyUid < 1 || caddyUid > 4294967294) invalid();
  return { registryRaw, caddyUid };
}

/** Caddy's UID must come from the privileged host account lookup, never a tenant or platform request. */
export function createFleetFenceRules(input: unknown): string {
  const { registryRaw, caddyUid } = parameters(input);
  const registry = parseFleetRegistryV2(registryRaw);
  const active = Object.values(registry.workspaces).map((workspace) => workspace.reservation);
  const tombstones = registry.tombstones.map((tombstone) => tombstone.reservation);
  const purgedUids = new Set(tombstones.map((reservation) => reservation.uid));
  const purgedPorts = new Set(tombstones.flatMap((reservation) => [reservation.port, reservation.webhookPort]));
  if ([...active, ...tombstones].some((reservation) => reservation.uid === caddyUid)) invalid();
  if (active.some((reservation) => purgedUids.has(reservation.uid) || purgedPorts.has(reservation.port) || purgedPorts.has(reservation.webhookPort))) invalid();
  const lines = ["add table inet openmausbot", "flush table inet openmausbot", "table inet openmausbot {",
    "\tchain output {", "\t\ttype filter hook output priority 0; policy accept;"];
  for (const reservation of active) {
    const allowed = [0, caddyUid, reservation.uid].sort((a, b) => a - b).join(", ");
    lines.push(`\t\toifname "lo" tcp dport { ${reservation.port}, ${reservation.webhookPort} } meta skuid != { ${allowed} } reject with tcp reset`);
  }
  lines.push("\t}", "}", "");
  return lines.join("\n");
}
