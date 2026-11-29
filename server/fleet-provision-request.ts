import { z } from "zod";
import { readFleetProvisionRootFile } from "./fleet-provision-assets.ts";

const request = z.strictObject({ schemaVersion: z.literal(1), claimId: z.uuid().refine(value => value === value.toLowerCase()) });
const invalid = () => Object.assign(new Error("Fleet provision request unavailable"), { code: "invalid_request" });

export function parseFleetProvisionRequest(bytes: Buffer) {
  try {
    if (bytes.length > 256) throw invalid();
    const value = request.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    if (!bytes.equals(Buffer.from(JSON.stringify(value) + "\n"))) throw invalid();
    return Object.freeze(value);
  } catch { throw invalid(); }
}

export async function readFleetProvisionRequest() {
  if (arguments.length) throw invalid();
  try { return parseFleetProvisionRequest(await readFleetProvisionRootFile("/etc/momo-fleet-bootstrap/provision.json", 256, [0o400n])); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw invalid(); }
}
