import { randomUUID } from "node:crypto";
import { types } from "node:util";
import { FLEET_PORT_STRIDE } from "./fleet.ts";
import { serializeFleetBootstrap, type FleetBootstrap } from "./fleet-bootstrap.ts";
import { parseFleetRegistryV2, type FleetRegistryV2 } from "./fleet-registry.ts";

const requestFields = ["domain", "nextPort", "nextUid"] as const;

function invalid(): never {
  throw new Error("Invalid empty Fleet bootstrap request");
}

function request(input: unknown): Pick<FleetRegistryV2, typeof requestFields[number]> {
  if (!input || typeof input !== "object" || types.isProxy(input)) invalid();
  const prototype = Object.getPrototypeOf(input);
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(input).length !== requestFields.length) invalid();
  const [domain, nextPort, nextUid] = requestFields.map((key): unknown => {
    const property = Object.getOwnPropertyDescriptor(input, key);
    if (!property?.enumerable || !("value" in property)) invalid();
    return property.value;
  });
  if (typeof domain !== "string" || domain.length > 253 || domain.trim() !== domain || domain !== domain.toLowerCase() ||
    typeof nextPort !== "number" || !Number.isSafeInteger(nextPort) || nextPort < 1024 || nextPort > 65536 - FLEET_PORT_STRIDE ||
    typeof nextUid !== "number" || !Number.isSafeInteger(nextUid) || nextUid < 1000 || nextUid > 4294967294) invalid();
  return { domain, nextPort, nextUid };
}

/** Builds initial registry and envelope bytes for the storage owner; it does not authorize or publish them. */
export function createFleetEmptyBootstrap(input: unknown): Readonly<{ registry: string; prepared: string; committed: string }> {
  const selection = request(input);
  const registry = JSON.stringify({
    version: 2, revision: 1, hostId: randomUUID(), generation: randomUUID(), recoveryRequiredJobId: null,
    ...selection, workspaces: {}, tombstones: [],
  } satisfies FleetRegistryV2) + "\n";
  try { parseFleetRegistryV2(registry); } catch { invalid(); }
  const envelope = {
    format: "openmausbot.fleet.bootstrap", version: 1, bootstrapId: randomUUID(),
    origin: { kind: "empty" }, genesis: Buffer.from(registry),
  } satisfies Omit<FleetBootstrap, "phase">;
  const prepared = serializeFleetBootstrap({ ...envelope, phase: "prepared" });
  const committed = serializeFleetBootstrap({ ...envelope, phase: "committed" });
  return Object.freeze({ registry, prepared, committed });
}
