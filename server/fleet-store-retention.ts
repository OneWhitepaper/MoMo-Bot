import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { serializeFleetJournalRecord, transitionFleetJournal } from "./fleet-journal-record.ts";
import { planFleetRetention } from "./fleet-lifecycle.ts";
import { createPreparedFleetPublication, parseFleetPublication, serializeFleetPublication } from "./fleet-publication.ts";

export function finalizeFleetStoreRetention(baseRegistry: Buffer, publication: Buffer) {
  const current = parseFleetPublication(publication);
  if (current.publication.phase !== "claimed" || current.record.command.kind !== "remote" || current.record.command.action !== "retain") {
    throw new Error("Fleet retention publication is not claimed");
  }
  const baseText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(baseRegistry);
  const prepared = createPreparedFleetPublication(baseText, current.record.command);
  if (!isDeepStrictEqual(current.publication.base, prepared.envelope.publication.base)
    || !isDeepStrictEqual(current.publication.claim, prepared.envelope.publication.claim)) throw new Error("Fleet retention publication does not match its base");
  const plan = planFleetRetention(baseText, current.record.command);
  const ready = plan.observe(serializeFleetJournalRecord(current.record), null);
  if (ready.decision.kind !== "ready_to_finalize") throw new Error("Fleet retention postconditions are incomplete");
  const record = transitionFleetJournal(current.record, "succeeded", null);
  const completed = plan.observe(serializeFleetJournalRecord(record), ready.progress);
  const registry = prepared.claim.registry;
  registry.revision++;
  registry.recoveryRequiredJobId = null;
  registry.workspaces[plan.reservation.slug]!.activeJobId = null;
  registry.workspaces[plan.reservation.slug]!.status = "retained";
  const finalRegistry = Buffer.from(JSON.stringify(registry));
  plan.assertCompleted(finalRegistry.toString(), completed.progress);
  const final = { revision: registry.revision, sha256: createHash("sha256").update(finalRegistry).digest("hex") };
  const finalizing = Buffer.from(serializeFleetPublication({ ...current, record,
    publication: { ...current.publication, phase: "finalizing", final, outcome: "succeeded" } }));
  const committed = Buffer.from(serializeFleetPublication({ ...parseFleetPublication(finalizing),
    publication: { ...parseFleetPublication(finalizing).publication, phase: "committed" } }));
  return { finalizing, finalRegistry, committed };
}
