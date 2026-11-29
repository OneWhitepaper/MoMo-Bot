import { randomUUID } from "node:crypto";
import { z } from "zod";
import { encodeFleetRegistration, fleetCommandFromRegistration, fleetJobUuid } from "../packages/platform-contracts/src/fleet-registration.ts";
import { createFleetCommandIdentity, type FleetCommandIdentity } from "./fleet-journal.ts";
import { parseFleetJournalRecord } from "./fleet-journal-record.ts";
import { fleetPlatformGrantSchema, fleetPlatformReceiptSchema, type FleetPlatformReceipt, type createFleetPlatformClient } from "./fleet-platform-client.ts";

const progressLimit = 10_000;
const identitySchema = z.strictObject({ hostId: fleetJobUuid, generation: fleetJobUuid });
const active = z.strictObject({ stage: z.literal("leased"), grant: fleetPlatformGrantSchema, attempted: z.boolean(),
  checkpointsSent: z.number().int().min(0).max(progressLimit), pendingReceipt: fleetPlatformReceiptSchema.nullable(),
  terminal: z.enum(["succeeded", "uncertain"]).nullable() });
const checkpointSchema = z.strictObject({ version: z.literal(1), ...identitySchema.shape,
  sequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), pending: z.discriminatedUnion("stage", [
    z.strictObject({ stage: z.literal("claim"), claimId: fleetJobUuid }), active,
  ]).nullable() });
type ConnectorCheckpoint = z.infer<typeof checkpointSchema>;
type FleetIdentity = z.infer<typeof identitySchema>;
type FleetGrant = z.infer<typeof fleetPlatformGrantSchema>;

export interface FleetConnectorStore {
  read(): Promise<unknown | null>;
  write(value: unknown): Promise<void>;
}

export interface FleetJournalBridge {
  activeOperation(): Promise<string | null>;
  read(operationId: string): Promise<string | null>;
  /** Accept only the exact grant and persist the command identity before performing any host effect. */
  submit(input: FleetCommandIdentity & { claimId: string; registrationDigest: string; expiresAt: string }): Promise<void>;
}

interface ConnectorOptions {
  identity: FleetIdentity;
  store: FleetConnectorStore;
  journal: FleetJournalBridge;
  platform: Pick<ReturnType<typeof createFleetPlatformClient>, "claim" | "sendReceipt">;
  now?: () => number;
}

type ConnectorStep = "empty" | "claim_blocked" | "journal_busy" | "leased" | "submitted" | "lease_expired" | "seed_required" | "acceptance_unknown"
  | "waiting_for_journal" | "receipt_sent" | "receipt_blocked" | "waiting_for_finalization" | "waiting_for_reconciliation";

function refuse(): never { throw new Error("Fleet connector checkpoint or journal identity is invalid."); }

/** Start at sequence zero only for a newly enrolled host generation. A missing checkpoint is not an enrollment. */
export function initialFleetConnectorCheckpoint(identity: FleetIdentity): ConnectorCheckpoint {
  return { version: 1, ...identitySchema.parse(identity), sequence: 0, pending: null };
}

function commandFor(identity: FleetIdentity, grant: FleetGrant): FleetCommandIdentity | null {
  const registration = encodeFleetRegistration(grant.input);
  if (!registration || grant.generation !== identity.generation || registration.digest !== grant.inputDigest || registration.input.hostId !== identity.hostId
    || !fleetJobUuid.safeParse(grant.claimId).success) refuse();
  const command = fleetCommandFromRegistration(registration.input, grant.jobId, identity.generation);
  try { return command ? createFleetCommandIdentity(command) : null; } catch { return refuse(); }
}

function checkedReceipt(checkpoint: ConnectorCheckpoint, held: z.infer<typeof active>, command: FleetCommandIdentity | null) {
  const { pendingReceipt: receipt, grant } = held;
  if (held.checkpointsSent > checkpoint.sequence || (held.terminal && (!held.attempted || receipt))) refuse();
  if (!receipt) return;
  if (!held.attempted || !command || command.command.kind !== "remote"
    || receipt.jobId !== grant.jobId || receipt.claimId !== grant.claimId || receipt.inputDigest !== grant.inputDigest
    || receipt.commandDigest !== command.inputSha256 || receipt.sequence !== checkpoint.sequence + 1
    || (receipt.workspaceId !== null && !command.command.workspaceIds.includes(receipt.workspaceId))) refuse();
}

function journalRecord(raw: string, command: FleetCommandIdentity) {
  const record = parseFleetJournalRecord(raw);
  if (record.command.operationId !== command.command.operationId || record.inputSha256 !== command.inputSha256) refuse();
  return record;
}

export function createFleetConnector({ identity: rawIdentity, store, journal, platform, now = Date.now }: ConnectorOptions) {
  const identity = identitySchema.parse(rawIdentity);
  let stepping = false;
  const persist = (value: ConnectorCheckpoint) => store.write(value);

  async function step(): Promise<ConnectorStep> {
    const found = checkpointSchema.safeParse(await store.read());
    if (!found.success || found.data.hostId !== identity.hostId || found.data.generation !== identity.generation) refuse();
    let checkpoint = found.data;
    let held = checkpoint.pending;
    if (!held || held.stage === "claim") {
      if (await journal.activeOperation() !== null) return "journal_busy";
      if (!held) {
        held = { stage: "claim", claimId: randomUUID() };
        checkpoint = { ...checkpoint, pending: held };
        await persist(checkpoint);
      }
      const grant = await platform.claim(held.claimId);
      if (grant.status === "empty" || grant.status === "blocked" && grant.reason !== "host_busy") {
        await persist({ ...checkpoint, pending: null });
        return grant.status === "empty" ? "empty" : "claim_blocked";
      }
      if (grant.status !== "claimed") return grant.status === "finalization_required" ? "waiting_for_finalization"
        : grant.status === "reconciliation_required" ? "waiting_for_reconciliation" : "claim_blocked";
      if (grant.claimId !== held.claimId) refuse();
      commandFor(identity, grant);
      await persist({ ...checkpoint, pending: { stage: "leased", grant, attempted: false, checkpointsSent: 0, pendingReceipt: null, terminal: null } });
      return "leased";
    }

    const { grant } = held;
    const command = commandFor(identity, grant);
    checkedReceipt(checkpoint, held, command);
    if (held.terminal) return held.terminal === "succeeded" ? "waiting_for_finalization" : "waiting_for_reconciliation";
    if (!command) return "seed_required";
    const send = async (receipt: FleetPlatformReceipt, lease: z.infer<typeof active>): Promise<ConnectorStep> => {
      const result = await platform.sendReceipt(receipt);
      if (result.status === "blocked") return "receipt_blocked";
      if (result.sequence !== receipt.sequence) refuse();
      await persist({ ...checkpoint, sequence: receipt.sequence, pending: { ...lease, pendingReceipt: null,
        checkpointsSent: lease.checkpointsSent + (receipt.kind === "progress" ? 1 : 0), terminal: receipt.kind === "progress" ? null : receipt.kind } });
      return "receipt_sent";
    };
    if (held.pendingReceipt) return send(held.pendingReceipt, held);

    const activeOperation = await journal.activeOperation();
    if (activeOperation !== null && activeOperation !== grant.jobId) return "journal_busy";
    const raw = await journal.read(grant.jobId);
    if (raw === null) {
      if (held.attempted || activeOperation !== null) return "acceptance_unknown";
      const expires = Date.parse(grant.expiresAt);
      const validLease = () => { const time = now(); return Number.isFinite(time) && time < expires; };
      if (!validLease()) return "lease_expired";
      await persist({ ...checkpoint, pending: { ...held, attempted: true } });
      if (!validLease()) return "lease_expired";
      await journal.submit({ ...command, claimId: grant.claimId, registrationDigest: grant.inputDigest, expiresAt: grant.expiresAt });
      return "submitted";
    }
    if (!held.attempted) refuse();
    const record = journalRecord(raw, command);
    if (record.checkpoints.length < held.checkpointsSent) refuse();
    const fields = { jobId: grant.jobId, claimId: grant.claimId, inputDigest: grant.inputDigest, commandDigest: record.inputSha256,
      sequence: checkpoint.sequence + 1 };
    const next = record.checkpoints[held.checkpointsSent];
    let receipt: FleetPlatformReceipt;
    if (next && next.outcome !== "unknown" && next.outcome !== "failed") {
      receipt = { ...fields, kind: "progress", workspaceId: next.workspaceId };
    } else if (record.status === "succeeded" && record.checkpoints.length > 0) {
      receipt = { ...fields, kind: "succeeded", workspaceId: null };
    } else if (["succeeded", "failed", "recovering", "cancelled"].includes(record.status)) {
      receipt = { ...fields, kind: "uncertain", workspaceId: next?.workspaceId ?? null, errorCode: record.errorCode ?? "operator_required" };
    } else {
      return "waiting_for_journal";
    }
    if (!Number.isSafeInteger(receipt.sequence)) refuse();
    await persist({ ...checkpoint, pending: { ...held, pendingReceipt: receipt } });
    return send(receipt, held);
  }

  return { async step(): Promise<ConnectorStep> {
    if (stepping) return "journal_busy";
    stepping = true;
    try { return await step(); } finally { stepping = false; }
  } };
}
