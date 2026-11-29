import { expect, it } from "vitest";
import { parseFleetRecoveryRequest } from "./fleet-recovery-request.ts";

it("requires a canonical recovery intent tied to the observed source and a distinct recovery job", () => {
  const request = { schemaVersion: 1, sourceOperationId: "00000000-1111-4111-8111-000000000001", sourceObservationSha256: "a".repeat(64),
    jobId: "00000000-1111-4111-8111-000000000002", claimId: "00000000-1111-4111-8111-000000000003" };
  const encode = (input: unknown) => Buffer.from(JSON.stringify(input) + "\n");
  expect(parseFleetRecoveryRequest(encode(request))).toEqual(request);
  for (const bad of [{ ...request, jobId: request.sourceOperationId }, { ...request, token: "unused" }, { schemaVersion: 1, claimId: request.claimId }]) expect(() => parseFleetRecoveryRequest(encode(bad))).toThrow();
  expect(() => parseFleetRecoveryRequest(Buffer.from(JSON.stringify(request)))).toThrow();
});
