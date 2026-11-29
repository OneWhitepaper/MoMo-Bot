import { expect, it } from "vitest";
import { openFleetSystemdInstallation } from "./installation.ts";

it("rejects caller supplied installation authority", async () => {
  await expect((openFleetSystemdInstallation as (...args: unknown[]) => unknown)({ root: "/tmp", retired: true }))
    .rejects.toThrow("arguments_not_supported");
});
it("refuses a development importer before opening the systemd manager", async () => {
  await expect(openFleetSystemdInstallation()).rejects.toThrow("installation_unavailable");
});
