import { z } from "zod";
import { readFleetProvisionRootFile } from "./fleet-provision-assets.ts";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const intent = z.strictObject({ schemaVersion: z.literal(1), sourceOperationId: uuid, sourceObservationSha256: z.string().regex(/^[0-9a-f]{64}$/u), jobId: uuid, claimId: uuid })
  .refine(value => value.sourceOperationId !== value.jobId);
const invalid = () => Object.assign(new Error("Fleet recovery request unavailable"), { code: "invalid_request" });

export function parseFleetRecoveryRequest(bytes: Buffer) {
  try {
    if (bytes.length > 512) throw invalid();
    const result = intent.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    if (!bytes.equals(Buffer.from(JSON.stringify(result) + "\n"))) throw invalid();
    return Object.freeze(result);
  } catch { throw invalid(); }
}

export async function readFleetRecoveryRequest() {
  if (arguments.length) throw invalid();
  try { return parseFleetRecoveryRequest(await readFleetProvisionRootFile("/etc/momo-fleet-bootstrap/recovery.json", 512, [0o400n])); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw invalid(); }
}
