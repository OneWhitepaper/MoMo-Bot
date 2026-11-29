import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { fleetClaimPath, fleetEventsPath, fleetHostToken } from "../../../packages/platform-contracts/src/fleet.ts";
import { fleetSeedInput, fleetSeedJobId } from "../../../packages/platform-contracts/src/fleet-seeds.ts";
import { fleetPendingObservationInputSchema, fleetPendingObservationJobId } from "../../../packages/platform-contracts/src/fleet-pending-observation.ts";
import { PlatformError } from "./errors.ts";
import { fleetDispatchTransaction } from "./fleet-dispatch-database.ts";
import { claimFleetJob, recordFleetReceipt, type FleetHostIdentity } from "./fleet-dispatch.ts";
import { operatorUuid } from "./operator-pagination.ts";
import { deliverFleetSeed } from "./fleet-seeds.ts";
import { recordFleetPendingObservation } from "./fleet-pending-observation.ts";

type FleetDispatchPath = typeof fleetClaimPath | typeof fleetEventsPath | `/api/platform/v1/internal/fleet/jobs/${string}/seed`
  | `/api/platform/v1/internal/fleet/jobs/${string}/pending-observation`;
const claimInput = z.strictObject({ claimId: operatorUuid });

export function isFleetDispatchPath(path: string): path is FleetDispatchPath {
  return path === fleetClaimPath || path === fleetEventsPath || fleetSeedJobId(path) !== undefined || fleetPendingObservationJobId(path) !== undefined;
}

export function fleetDispatchBodyLimit(path: FleetDispatchPath): number {
  return path === fleetClaimPath ? 1_024 : path === fleetEventsPath ? 65_536 : 2_048;
}

export const fleetHostRequired = () => new PlatformError(401, "fleet_host_required", "请使用有效的 Fleet 主机凭据。");

async function authenticateFleetHost(request: Request, pool: Pool): Promise<FleetHostIdentity> {
  if (request.headers.has("cookie") || request.headers.has("origin")) throw fleetHostRequired();
  const token = /^Bearer (.+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token || !fleetHostToken.test(token)) throw fleetHostRequired();
  const digest = createHash("sha256").update(token).digest("hex");
  const { rows: [host] } = await fleetDispatchTransaction(pool, db => db.query<FleetHostIdentity>(`SELECT id,generation,
    credential_revision AS "credentialRevision" FROM momo_fleet_hosts WHERE credential_hash=$1 AND revoked_at IS NULL`, [digest]));
  if (!host) throw fleetHostRequired();
  return host;
}

export async function fleetDispatchRoute(request: Request, path: FleetDispatchPath, pool: Pool, enabled: boolean,
  jsonBody: (request: Request) => Promise<unknown>, secretKey?: Uint8Array): Promise<Response> {
  if (request.method !== "POST") throw new PlatformError(404, "not_found", "接口不存在。");
  if (!enabled) throw new PlatformError(503, "fleet_dispatch_unavailable", "Fleet 主机派发暂不可用。");
  try {
    const host = await authenticateFleetHost(request, pool);
    const input = await jsonBody(request);
    const observationJobId = fleetPendingObservationJobId(path);
    if (observationJobId) {
      const observation = fleetPendingObservationInputSchema.parse(input);
      if (observation.sourceOperationId !== observationJobId) throw new PlatformError(400, "invalid_pending_observation", "待恢复观测与原任务不匹配。");
      const result = await recordFleetPendingObservation(pool, host, observation);
      if (result.status === "blocked" && result.reason === "identity_conflict") await authenticateFleetHost(request, pool);
      return Response.json(result, { headers: { "cache-control": "no-store" } });
    }
    const seedJobId = fleetSeedJobId(path);
    if (seedJobId) {
      if (!secretKey) throw new PlatformError(503, "fleet_seed_unavailable", "Fleet 安装凭据暂不可用。");
      return Response.json(await deliverFleetSeed(pool, seedJobId, host, fleetSeedInput.parse(input), secretKey), { headers: { "cache-control": "no-store" } });
    }
    const result = path === fleetClaimPath
      ? await claimFleetJob(pool, host, claimInput.parse(input).claimId)
      : await recordFleetReceipt(pool, host, input);
    if (result.status === "blocked" && result.reason === "identity_conflict") await authenticateFleetHost(request, pool);
    if (result.status === "blocked" && result.reason === "invalid_fleet_receipt") {
      throw new PlatformError(400, "invalid_fleet_receipt", "Fleet 回执格式无效。");
    }
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "55P03" || code === "57014") {
      throw new PlatformError(503, "fleet_dispatch_busy", "Fleet 派发暂时繁忙。请使用相同标识重试。");
    }
    throw error;
  }
}
