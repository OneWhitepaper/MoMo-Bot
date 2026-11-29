import { vi, expect, it } from "vitest";
import { existingInstalledRecords } from "./existing-authority.ts";

const state = vi.hoisted(() => {
  const installation = { format: "momo.fleet.systemd-install", version: 1, installationId: "11111111-1111-4111-8111-111111111111",
    pins: { node: "a".repeat(64) }, hostId: "22222222-2222-4222-8222-222222222222", generation: "33333333-3333-4333-8333-333333333333",
    registrySha256: "b".repeat(64), bootstrapSha256: "c".repeat(64), ancestry: Array.from({ length: 10 }, () => "1:2:16832:0:0") };
  return { installation, journal: Buffer.from(JSON.stringify({ phase: "committed", installation }) + "\n") };
});
vi.mock("./authority.ts", () => ({
  systemdRead: (path: string) => path === "/etc/openmausbot/fleet-install.json" ? Buffer.from(JSON.stringify(state.installation) + "\n") : state.journal,
  systemdRecord: () => JSON.parse(state.journal.toString()),
  systemdPins: () => state.installation.pins,
  systemdAncestry: () => state.installation.ancestry,
  systemdFail: () => { throw new Error("installation_unavailable"); },
}));

it("compares the immutable install journal with the original exact byte encoding", () => {
  expect(existingInstalledRecords()).toEqual(state.installation);
  state.journal = Buffer.from(JSON.stringify({ installation: state.installation, phase: "committed" }) + "\n");
  expect(() => existingInstalledRecords()).toThrow();
});
