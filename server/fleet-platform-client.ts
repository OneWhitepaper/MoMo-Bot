import { z } from "zod";
import { fleetClaimPath, fleetEventsPath, fleetHostToken } from "../packages/platform-contracts/src/fleet.ts";
import { fleetSeedInput } from "../packages/platform-contracts/src/fleet-seeds.ts";
import { fleetJobUuid } from "../packages/platform-contracts/src/fleet-registration.ts";
import { encodeFleetPendingObservation, fleetPendingObservationResultSchema, type FleetPendingObservationResult } from "../packages/platform-contracts/src/fleet-pending-observation.ts";
import { copyFleetRecoverySeedData, encodeFleetRecoverySeedMetadata, fleetRecoverySeedDeliverySchema, fleetRecoverySeedExpectationSchema,
  fleetRecoverySeedInputSchema, type FleetRecoverySeedDelivery, type FleetRecoverySeedExpectation } from "../packages/platform-contracts/src/fleet-recovery-seed.ts";

const claimUuid = z.uuid().refine(value => value === value.toLowerCase());
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const positiveInteger = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const receiptFields = {
  jobId: uuid, claimId: claimUuid, inputDigest: digest, commandDigest: digest, workspaceId: uuid.nullable(), sequence: positiveInteger,
};
export const fleetPlatformReceiptSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("progress"), ...receiptFields }),
  z.strictObject({ kind: z.literal("succeeded"), ...receiptFields, workspaceId: z.null() }),
  z.strictObject({ kind: z.literal("uncertain"), ...receiptFields, errorCode: z.enum(["host_busy", "host_offline", "identity_conflict",
    "health_failed", "artifact_invalid", "operator_required", "backup_restore_required", "execution_failed", "effect_unknown", "input_conflict"]) }),
]);
export type FleetPlatformReceipt = z.infer<typeof fleetPlatformReceiptSchema>;

const blocked = z.strictObject({ status: z.literal("blocked"), reason: z.enum([
  "identity_conflict", "host_busy", "operator_required", "queue_changed", "fleet_revision_conflict", "fleet_assignment_conflict",
  "fleet_lifecycle_conflict", "fleet_release_architecture", "fleet_recovery_required", "fleet_source_conflict", "fleet_receipt_conflict",
]) });
export const fleetPlatformGrantSchema = z.strictObject({ status: z.literal("claimed"), claimId: claimUuid, jobId: uuid, generation: uuid, inputDigest: digest,
  credentialRevision: z.number().int().min(1).max(2_147_483_647).optional(),
  input: z.custom<Record<string, unknown>>(value => value !== null && typeof value === "object" && !Array.isArray(value)),
  expiresAt: z.iso.datetime({ precision: 3 }) });
const claimResponse = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("empty") }),
  z.strictObject({ status: z.literal("reconciliation_required"), jobId: uuid }),
  z.strictObject({ status: z.literal("finalization_required"), jobId: uuid }),
  blocked,
  fleetPlatformGrantSchema,
]);
const receiptResponse = z.discriminatedUnion("status", [blocked,
  z.strictObject({ status: z.literal("accepted"), sequence: positiveInteger, replay: z.boolean() }),
]);
const seedDeliveryInput = fleetSeedInput.options[0].omit({ kind: true });
const seedAckInput = fleetSeedInput.options[1].omit({ kind: true });
const recoverySeedInput = fleetRecoverySeedInputSchema.omit({ kind: true });
export const fleetPlatformSeedDeliverySchema = z.strictObject({
  status: z.literal("delivered"),
  provision: z.strictObject({ bindingId: fleetJobUuid, workspaceId: fleetJobUuid, workspaceSlug: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/u),
    publicOrigin: z.string().refine(value => parseOrigin(value) !== null), credentialRef: fleetJobUuid, revision: positiveInteger,
    createdAt: z.iso.datetime({ precision: 3 }).refine(value => new Date(value).toISOString() === value) }),
  token: z.string().regex(/^momo_runtime_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u),
  expiresAt: z.iso.datetime({ precision: 3 }),
});
const seedAckResponse = z.strictObject({ status: z.literal("acknowledged"), credentialRef: fleetJobUuid });

export type FleetPlatformSeedDelivery = z.infer<typeof fleetPlatformSeedDeliverySchema>;
export type FleetPlatformSeedAcknowledgement = z.infer<typeof seedAckResponse>;

export type FleetPlatformClaim = z.infer<typeof claimResponse>;
export type FleetPlatformReceiptResult = z.infer<typeof receiptResponse>;

type FailureCode = "invalid_request" | "invalid_response" | "redirect_rejected" | "http_failed" | "transport_failed" | "deadline_exceeded";

/** `retryable` permits the coordinator to replay the same durable request; it says nothing about whether the first request took effect. */
export class FleetPlatformError extends Error {
  readonly code: FailureCode;
  readonly retryable: boolean;

  constructor(code: FailureCode, retryable = false) {
    super("Fleet platform request failed.");
    this.name = "FleetPlatformError";
    this.code = code;
    this.retryable = retryable;
  }
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const transientStatus = new Set([408, 429, 500, 502, 503, 504]);

type FleetPlatformOptions = {
  platformOrigin: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

function parseOrigin(input: string): URL | null {
  if (typeof input !== "string" || input.length > 300) return null;
  try {
    const url = new URL(input);
    return url.protocol === "https:" && url.origin === input ? url : null;
  } catch { return null; }
}

function discard(body: Response["body"]) {
  if (body && !body.locked) void body.cancel().catch(() => {});
}

async function readJson(response: Response, signal: AbortSignal, checkDeadline: () => void): Promise<unknown> {
  const length = response.headers.get("content-length");
  if ((length !== null && (!/^\d+$/u.test(length) || Number(length) > MAX_RESPONSE_BYTES))
    || !/^application\/json(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "")) throw new FleetPlatformError("invalid_response");
  const reader = response.body?.getReader();
  if (!reader) throw new FleetPlatformError("invalid_response");
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      checkDeadline();
      let next: Awaited<ReturnType<typeof reader.read>>;
      try { next = await reader.read(); }
      catch { throw new FleetPlatformError("transport_failed", true); }
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new FleetPlatformError("invalid_response");
      if (next.value.byteLength > 0) chunks.push(next.value);
    }
    checkDeadline();
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { throw new FleetPlatformError("invalid_response"); }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

export function createFleetPlatformClient({ platformOrigin, token, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }: FleetPlatformOptions) {
  const origin = parseOrigin(platformOrigin);
  if (!origin || typeof token !== "string" || !fleetHostToken.test(token) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error("Fleet platform configuration is invalid.");
  }
  async function exchange<T>(path: string, body: string, accept: (value: unknown) => T): Promise<T> {
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = performance.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new FleetPlatformError("deadline_exceeded", true);
    const expired = () => signal.aborted || performance.now() >= deadline;
    const checkDeadline = () => { if (expired()) throw timeout; };
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(timeout); controller.abort(); }, timeoutMs);
    });
    const request = async () => {
      const endpoint = new URL(path, platformOrigin).href;
      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: "POST", redirect: "manual", credentials: "omit", cache: "no-store", signal,
          headers: { accept: "application/json", authorization: `Bearer ${token}`, "content-type": "application/json" }, body,
        });
      } catch { throw new FleetPlatformError("transport_failed", true); }
      try {
        checkDeadline();
        if (response.redirected || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)
          || (response.url !== "" && response.url !== endpoint)) throw new FleetPlatformError("redirect_rejected");
        if (response.status !== 200) throw new FleetPlatformError("http_failed", transientStatus.has(response.status));
        return accept(await readJson(response, signal, checkDeadline));
      } finally { discard(response.body); }
    };
    try {
      const result = await Promise.race([timedOut, request()]);
      checkDeadline();
      return result;
    } catch (error) {
      checkDeadline();
      if (error instanceof FleetPlatformError) throw error;
      throw new FleetPlatformError("invalid_response");
    } finally {
      clearTimeout(timer);
      if (expired() && !signal.aborted) controller.abort();
    }
  }

  return {
    async deliverRecoverySeed(jobId: string, input: unknown, expected: FleetRecoverySeedExpectation): Promise<FleetRecoverySeedDelivery> {
      let request: z.infer<typeof recoverySeedInput>, identity: FleetRecoverySeedExpectation;
      try { request = recoverySeedInput.parse(copyFleetRecoverySeedData(input)); identity = fleetRecoverySeedExpectationSchema.parse(copyFleetRecoverySeedData(expected)); }
      catch { throw new FleetPlatformError("invalid_request"); }
      if (!fleetJobUuid.safeParse(jobId).success) throw new FleetPlatformError("invalid_request");
      return exchange(`/api/platform/v1/internal/fleet/jobs/${jobId}/seed`, JSON.stringify({ ...request, kind: "recover_deliver" }), value => {
        const outcome = fleetRecoverySeedDeliverySchema.safeParse(value);
        if (!outcome.success) throw new FleetPlatformError("invalid_response");
        const encoded = encodeFleetRecoverySeedMetadata(outcome.data.metadata), metadata = outcome.data.metadata;
        if (!encoded || encoded.digest !== outcome.data.materialSha256 || metadata.jobId !== jobId || metadata.claimId !== request.claimId
          || metadata.inputDigest !== request.inputDigest || metadata.provision.workspaceId !== request.workspaceId
          || metadata.sourceOperationId !== request.sourceOperationId || metadata.sourceObservationSha256 !== request.sourceObservationSha256
          || metadata.hostId !== identity.hostId || metadata.generation !== identity.generation || metadata.credentialRevision !== identity.credentialRevision
          || metadata.sourceClaimId !== identity.sourceClaimId || metadata.sourceInputDigest !== identity.sourceInputDigest
          || metadata.sourceCommandDigest !== identity.sourceCommandDigest || metadata.sourcePublicationSha256 !== identity.sourcePublicationSha256
          || metadata.provision.workspaceSlug !== identity.workspaceSlug || metadata.provision.publicOrigin !== identity.publicOrigin
          || metadata.provision.createdAt !== identity.createdAt || outcome.data.expiresAt <= identity.createdAt
          || outcome.data.expiresAt > identity.leaseExpiresAt) throw new FleetPlatformError("invalid_response");
        return outcome.data;
      });
    },
    async observePendingProvision(input: unknown, credentialRevision: number): Promise<FleetPendingObservationResult> {
      const encoded = encodeFleetPendingObservation(input, credentialRevision);
      if (!encoded) throw new FleetPlatformError("invalid_request");
      return exchange(`/api/platform/v1/internal/fleet/jobs/${encoded.input.sourceOperationId}/pending-observation`, JSON.stringify(encoded.input), value => {
        const outcome = fleetPendingObservationResultSchema.safeParse(value);
        if (!outcome.success || (outcome.data.status === "observed" && (outcome.data.observationSha256 !== encoded.digest
          || outcome.data.claim.revision !== encoded.input.claim.revision || outcome.data.claim.sha256 !== encoded.input.claim.sha256))) {
          throw new FleetPlatformError("invalid_response");
        }
        return outcome.data;
      });
    },
    async claim(claimId: string): Promise<FleetPlatformClaim> {
      if (!claimUuid.safeParse(claimId).success) throw new FleetPlatformError("invalid_request");
      return exchange(fleetClaimPath, JSON.stringify({ claimId }), value => {
        const outcome = claimResponse.safeParse(value);
        if (!outcome.success || (outcome.data.status === "claimed" && outcome.data.claimId !== claimId)) {
          throw new FleetPlatformError("invalid_response");
        }
        return outcome.data;
      });
    },
    async sendReceipt(receipt: FleetPlatformReceipt): Promise<FleetPlatformReceiptResult> {
      const parsed = fleetPlatformReceiptSchema.safeParse(receipt);
      if (!parsed.success) throw new FleetPlatformError("invalid_request");
      return exchange(fleetEventsPath, JSON.stringify(parsed.data), value => {
        const outcome = receiptResponse.safeParse(value);
        if (!outcome.success || (outcome.data.status === "accepted" && outcome.data.sequence !== parsed.data.sequence)) {
          throw new FleetPlatformError("invalid_response");
        }
        return outcome.data;
      });
    },
    async deliverSeed(jobId: string, input: unknown): Promise<FleetPlatformSeedDelivery> {
      const parsed = seedDeliveryInput.safeParse(input);
      if (!fleetJobUuid.safeParse(jobId).success || !parsed.success) throw new FleetPlatformError("invalid_request");
      return exchange(`/api/platform/v1/internal/fleet/jobs/${jobId}/seed`, JSON.stringify({ ...parsed.data, kind: "deliver" }), value => {
        const outcome = fleetPlatformSeedDeliverySchema.safeParse(value);
        if (!outcome.success || outcome.data.provision.workspaceId !== parsed.data.workspaceId) throw new FleetPlatformError("invalid_response");
        return outcome.data;
      });
    },
    async acknowledgeSeed(jobId: string, input: unknown): Promise<FleetPlatformSeedAcknowledgement> {
      const parsed = seedAckInput.safeParse(input);
      if (!fleetJobUuid.safeParse(jobId).success || !parsed.success) throw new FleetPlatformError("invalid_request");
      return exchange(`/api/platform/v1/internal/fleet/jobs/${jobId}/seed`, JSON.stringify({ ...parsed.data, kind: "ack" }), value => {
        const outcome = seedAckResponse.safeParse(value);
        if (!outcome.success || outcome.data.credentialRef !== parsed.data.credentialRef) throw new FleetPlatformError("invalid_response");
        return outcome.data;
      });
    },
  };
}
