import { expect, it, vi } from "vitest";
const rootFile = vi.hoisted(() => vi.fn());
vi.mock("./fleet-provision-assets.ts", () => ({ readFleetProvisionRootFile: rootFile }));
import { parseFleetProvisionRequest, readFleetProvisionRequest } from "./fleet-provision-request.ts";

const claimId = "a0eb0066-d741-4012-a5e9-dd212c79544a";
const canonical = JSON.stringify({ schemaVersion: 1, claimId }) + "\n";

it("accepts only a canonical bounded claim UUID request", () => {
  expect(parseFleetProvisionRequest(Buffer.from(canonical))).toEqual({ schemaVersion: 1, claimId });
  for (const input of [canonical.trim(), canonical + "\n", canonical.replace(claimId, claimId.toUpperCase()),
    canonical.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
    JSON.stringify({ schemaVersion: 1, claimId, grant: {} }) + "\n", "x".repeat(257), '{"schemaVersion":1,"claimId":"not-a-uuid"}\n']) {
    expect(() => parseFleetProvisionRequest(Buffer.from(input))).toThrow(expect.objectContaining({ code: "invalid_request" }));
  }
  expect(() => parseFleetProvisionRequest(Buffer.from([0xff]))).toThrow();
});

it("reads only the fixed root-owned 0400 request and treats only absence as idle", async () => {
  rootFile.mockResolvedValueOnce(Buffer.from(canonical));
  await expect(readFleetProvisionRequest()).resolves.toEqual({ schemaVersion: 1, claimId });
  expect(rootFile).toHaveBeenLastCalledWith("/etc/momo-fleet-bootstrap/provision.json", 256, [0o400n]);
  rootFile.mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOENT" }));
  await expect(readFleetProvisionRequest()).resolves.toBeNull();
  for (const code of ["ELOOP", "EACCES", "EINVAL"]) {
    rootFile.mockRejectedValueOnce(Object.assign(new Error(), { code }));
    await expect(readFleetProvisionRequest()).rejects.toMatchObject({ code: "invalid_request" });
  }
  await expect((readFleetProvisionRequest as (...args: unknown[]) => unknown)("/tmp/request")).rejects.toMatchObject({ code: "invalid_request" });
});
