import {withDiagnosticJoin} from './fleet-diagnostic-join.ts';
import {requestDiagnosticLease} from './fleet-diagnostic-manager-protocol.ts';
import {diagnosticBootMillis} from './fleet-diagnostic-lease.ts';
import { continueHeldDiagnostic } from "./fleet-diagnostic-worker.ts";
import { encodeFleetRegistration } from "../packages/platform-contracts/src/fleet-registration.ts";
import { setTimeout as delay } from "node:timers/promises";
import { openFleetSystemdRecoveryWorkerSession } from "./fleet-systemd/existing-worker-session.ts";
import { openFleetProvisionPlatform } from "./fleet-provision-platform.ts";
import { readFleetProvisionPlatformConfiguration, verifyFleetProvisionRelease } from "./fleet-provision-assets.ts";
import { createFleetRecoveryCommand } from "./fleet-recovery-command.ts";
import { applyAndMeasureFleetStartupFence, measureExistingFleetStartupFence } from "./fleet-startup-fence.ts";
import { reconcileFleetRecoveryPrivateAssets, verifyFleetRecoveryPrivateAssets } from "./fleet-recovery-private-assets.ts";
import { readFleetRecoveryRequest } from "./fleet-recovery-request.ts";
import { reconstructFleetProvisionSourceCommand } from "./fleet-source-context.ts";

const unavailable = (code: string) => Object.assign(new Error("Fleet cold recovery unavailable"), { code });

export function openFleetRecoveryExecutor() {
  if (arguments.length || process.platform !== "linux" || process.geteuid?.() !== 0 || process.getegid?.() !== 0) throw unavailable("invalid_request");
  const held = openFleetSystemdRecoveryWorkerSession(), lifetime = new AbortController();
  let platform: ReturnType<typeof openFleetProvisionPlatform> | undefined, closing: Promise<void> | undefined;
  let expires = Infinity, bootExpires = Infinity;
  const check = () => {
    if (lifetime.signal.aborted) throw unavailable("cancelled");
    held.check();
    if (Date.now() >= expires || Number.isFinite(bootExpires) && diagnosticBootMillis()+10>=bootExpires) throw unavailable("lease_expired");
  };
  const step = async <T>(action: () => Promise<T>) => { check(); const result = await action(); check(); return result; };
  const recover = async () => {
    const { source, pending } = await step(() => held.adoptPending(check));
    const observation = pending.measure(), sourceId = source.operationId;
    const configured = await step(readFleetProvisionPlatformConfiguration);
    platform = openFleetProvisionPlatform(configured, lifetime.signal);
    const client = platform.client;
    const replay = await step(() => client.claim(source.claimId));
    if (replay.status !== "reconciliation_required" || replay.jobId !== sourceId) throw unavailable("source_lease_active");
    const accepted = await step(() => client.observePendingProvision(observation.input, source.credentialRevision));
    if (accepted.status !== "observed" || accepted.observationSha256 !== observation.observationSha256) throw unavailable("observation_refused");
    const deadline = Date.now() + 120000;
    let intent = await step(readFleetRecoveryRequest);
    while (!intent) {
      if (Date.now() >= deadline) throw unavailable("request_pending");
      await delay(200, undefined, { signal: lifetime.signal });
      intent = await step(readFleetRecoveryRequest);
    }
    if (intent.sourceOperationId !== sourceId || intent.sourceObservationSha256 !== observation.observationSha256) throw unavailable("source_conflict");
    const request = intent, diagnostic = held.purpose === "diagnostic" ? await step(() => requestDiagnosticLease(request.jobId,observation.observationSha256,check,lifetime.signal)) : undefined;
    if(diagnostic)bootExpires=diagnostic.bootExpires;
    const grant = diagnostic?.grant ?? await step(() => client.claim(request.claimId));
    const registration = grant.status === "claimed" ? encodeFleetRegistration(grant.input) : null;
    if (grant.status !== "claimed" || !registration || registration.digest !== grant.inputDigest || grant.jobId !== request.jobId || grant.credentialRevision !== source.credentialRevision
      || registration.input.action !== "recover" || registration.input.sourceOperationId !== sourceId || registration.input.sourceObservationSha256 !== observation.observationSha256
      || registration.input.hostId !== source.hostId || grant.generation !== source.generation || registration.input.expectedRevision !== 2
      || registration.input.workspaceIds.length !== 1 || registration.input.workspaceIds[0] !== observation.input.workspaceId) throw unavailable("grant_conflict");
    expires = Date.parse(grant.expiresAt);
    const { workspaceSlug, publicOrigin, createdAt, workspaceId } = source.seedMetadata;
    const seed = diagnostic?.seed ?? await step(() => client.deliverRecoverySeed(grant.jobId, { claimId: grant.claimId, inputDigest: grant.inputDigest, workspaceId,
      sourceOperationId: sourceId, sourceObservationSha256: observation.observationSha256 }, { hostId: source.hostId, generation: source.generation,
      credentialRevision: source.credentialRevision, sourceClaimId: source.claimId, sourceInputDigest: source.inputDigest, sourceCommandDigest: source.commandDigest,
      sourcePublicationSha256: observation.input.sourcePublicationSha256, leaseExpiresAt: grant.expiresAt, workspaceSlug, publicOrigin, createdAt }));
    expires = Math.min(expires, Date.parse(seed.expiresAt));
    check();
    const command = createFleetRecoveryCommand(grant, seed, source, observation.input, accepted);
    const release = reconstructFleetProvisionSourceCommand(source).release;
    await step(() => verifyFleetProvisionRelease(release));
    const child = pending.claimRecover(command, accepted), checkpoints = child.record.checkpoints;
    if (child.record.status !== "running" || checkpoints.some(entry => entry.outcome === "unknown")) throw unavailable("operator_required");
    const currentRegistry = () => { check(); const raw = pending.readRecoveryRegistry(command.operationId); check(); return raw; };
    const current = () => { currentRegistry(); };
    const checkpoint = (phase: "provision_private_assets" | "startup_fence", outcome: "started" | "confirmed" | "unknown") => {
      current();
      return pending.checkpointRecover(command.operationId, { sequence: (phase === "startup_fence" ? 2 : 0) + (outcome === "started" ? 1 : 2),
        phase, workspaceId, outcome, at: new Date().toISOString() });
    };
    const assets = { source, command, seed, reservation: pending.sourceReservation(), platformOrigin: configured.platformOrigin, signal: lifetime.signal, check: current };
    const verifyCompletedAssets = async () => {
      current();
      await verifyFleetRecoveryPrivateAssets(assets);
      current();
      await verifyFleetProvisionRelease(release);
      current();
    };
    if (checkpoints.length < 2) {
      if (!checkpoints.length) checkpoint("provision_private_assets", "started");
      try {
        await reconcileFleetRecoveryPrivateAssets(assets);
        checkpoint("provision_private_assets", "confirmed");
      } catch (error) {
        try { checkpoint("provision_private_assets", "unknown"); } catch { }
        throw error;
      }
    }
    await verifyCompletedAssets();
    const freshFence = checkpoints.length < 3;
    if (freshFence) checkpoint("startup_fence", "started");
    try {
      const fence = freshFence ? applyAndMeasureFleetStartupFence : measureExistingFleetStartupFence;
      await fence(currentRegistry(), lifetime.signal, current);
      current();
      await verifyCompletedAssets();
      if (checkpoints.length < 4) checkpoint("startup_fence", "confirmed");
    } catch (error) {
      if (checkpoints.length < 4) try { checkpoint("startup_fence", "unknown"); } catch { }
      throw error;
    }
    if (held.purpose === "diagnostic") {
      const transport = platform;
      return withDiagnosticJoin(() => continueHeldDiagnostic(assets, pending, expires), () => transport.close(), current);
    }
    return { status: "prepared", unitAssets: "staged", activationAllowed: false, operationId: command.operationId, workspaceId } as const;
  };
  let active: ReturnType<typeof recover> | undefined;
  return Object.freeze({ measure: held.measure,
    recoverRequested() {
      if (arguments.length || active || closing) throw unavailable("executor_unavailable");
      return active = recover();
    },
    close() {
      lifetime.abort();
      return closing ??= (async () => { try { await active; } catch { } finally { try { await platform?.close(); } finally { held.close(); } } })();
    },
  });
}
