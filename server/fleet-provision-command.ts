import { createHash } from "node:crypto";
import { types } from "node:util";
import { encodeFleetRegistration } from "../packages/platform-contracts/src/fleet-registration.ts";
import { assertDomain } from "./fleet.ts";
import { createFleetCommandIdentity, type FleetHostCommand } from "./fleet-journal.ts";
import { fleetPlatformGrantSchema, fleetPlatformSeedDeliverySchema } from "./fleet-platform-client.ts";

export interface FleetProvisionHostIdentity { hostId: string; generation: string; domain: string }
export type FleetProvisionCommand = Extract<FleetHostCommand, { action: "provision" }>;

function invalid(): never { throw new Error("Invalid Fleet provision context"); }

function owned(input: unknown): unknown {
  const seen = new Set<object>();
  let nodes = 0;
  const copy = (value: unknown, depth: number): unknown => {
    if (++nodes > 10000 || depth > 20) invalid();
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
    if (!value || typeof value !== "object" || types.isProxy(value) || seen.has(value)) invalid();
    const prototype = Object.getPrototypeOf(value), array = Array.isArray(value);
    if (prototype !== (array ? Array.prototype : Object.prototype) && (array || prototype !== null)) invalid();
    seen.add(value);
    const result: unknown[] | Record<string, unknown> = array ? [] : Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === "length") continue;
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !field?.enumerable || !("value" in field)) invalid();
      (result as Record<string, unknown>)[key] = copy(field.value, depth + 1);
    }
    if (array && (Object.keys(result).length !== (value as unknown[]).length || (result as unknown[]).length !== (value as unknown[]).length)) invalid();
    seen.delete(value);
    return result;
  };
  return copy(input, 0);
}

/** Public provisioning metadata prevents drift; this digest authenticates neither the runtime token nor completed installation. */
export function createFleetProvisionCommand(grantInput: unknown, seedInput: unknown, expectedHost: FleetProvisionHostIdentity): FleetProvisionCommand {
  try {
    const host = owned(expectedHost) as FleetProvisionHostIdentity;
    if (Object.keys(host).length !== 3 || typeof host.domain !== "string" || host.domain !== host.domain.toLowerCase()) invalid();
    assertDomain(host.domain);
    const grant = fleetPlatformGrantSchema.parse(owned(grantInput)), seed = fleetPlatformSeedDeliverySchema.parse(owned(seedInput));
    const encoded = encodeFleetRegistration(grant.input), provision = seed.provision;
    if (!encoded || encoded.digest !== grant.inputDigest || encoded.input.action !== "provision" || !encoded.input.release
      || encoded.input.hostId !== host.hostId || grant.generation !== host.generation || encoded.input.workspaceIds[0] !== provision.workspaceId
      || provision.publicOrigin !== `https://${provision.workspaceSlug}.${host.domain}` || provision.createdAt >= seed.expiresAt || seed.expiresAt > grant.expiresAt) invalid();
    const metadata = JSON.stringify({ bindingId: provision.bindingId, workspaceId: provision.workspaceId, workspaceSlug: provision.workspaceSlug,
      publicOrigin: provision.publicOrigin, credentialRef: provision.credentialRef, revision: provision.revision, createdAt: provision.createdAt });
    const seedSha256 = createHash("sha256").update("momo.fleet.provisioning.v1\n").update(metadata).digest("hex");
    return createFleetCommandIdentity({ version: 1, kind: "remote", action: "provision", operationId: grant.jobId, hostId: host.hostId,
      generation: host.generation, expectedRevision: encoded.input.expectedRevision, workspaceIds: encoded.input.workspaceIds,
      release: encoded.input.release, workspaceSlug: provision.workspaceSlug, createdAt: provision.createdAt,
      seedRef: provision.credentialRef, seedSha256 }).command as FleetProvisionCommand;
  } catch { invalid(); }
}
