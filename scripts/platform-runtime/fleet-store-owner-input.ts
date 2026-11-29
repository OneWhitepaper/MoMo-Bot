import { randomUUID } from "node:crypto";
import { serializeFleetBootstrap } from "../../server/fleet-bootstrap.ts";
import { createFleetEmptyBootstrap } from "../../server/fleet-empty-bootstrap.ts";
import { inspectFleetRegistryImport } from "../../server/fleet-registry.ts";

export function fleetOwnerFixtureInput(empty = false) {
  if (empty) {
    const vectors = createFleetEmptyBootstrap({ domain: "fleet.example.test", nextUid: 50_000, nextPort: 9_120 });
    return { current: Buffer.from(vectors.registry), bootstrap: Buffer.from(vectors.committed), jobs: [], command: null };
  }
  const workspaceId = randomUUID(), hostId = randomUUID(), generation = randomUUID();
  const original = Buffer.from(JSON.stringify({ version: 1, domain: "fleet.example.test", nextPort: 9_120,
    workspaces: { alpha: { slug: "alpha", host: "alpha.fleet.example.test", port: 9_100, webhookPort: 9_101,
      status: "running", createdAt: "2026-11-23T00:00:00.000Z" }, beta: { slug: "beta", host: "beta.fleet.example.test", port: 9_102, webhookPort: 9_103,
      status: "running", createdAt: "2026-11-23T00:00:00.000Z" } } }));
  const imported = inspectFleetRegistryImport({ raw: original.toString(), hostId, generation, workspaceIds: { alpha: workspaceId, beta: randomUUID() },
    accounts: [{ name: "omb-alpha", uid: 49_999, gid: 49_999, home: "/var/lib/openmausbot/alpha" },
      { name: "omb-beta", uid: 49_998, gid: 49_998, home: "/var/lib/openmausbot/beta" }], nextUid: 50_000 });
  if (imported.status !== "ready") throw new Error("Invalid synthetic Fleet owner input");
  const current = Buffer.from(JSON.stringify(imported.registry));
  const bootstrap = Buffer.from(serializeFleetBootstrap({ format: "openmausbot.fleet.bootstrap", version: 1,
    bootstrapId: randomUUID(), phase: "committed", origin: { kind: "legacy-v1", original }, genesis: current }));
  const command = { version: 1, operationId: randomUUID(), hostId, generation, expectedRevision: 1,
    kind: "remote", action: "suspend", workspaceIds: [workspaceId] };
  return { current, bootstrap, jobs: [], command };
}
