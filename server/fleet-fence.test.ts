import { describe, expect, it } from "vitest";
import { createFleetFenceRules } from "./fleet-fence.ts";
import type { FleetRegistryV2, FleetRegistryWorkspace } from "./fleet-registry.ts";

const at = "2026-11-23T00:00:00.000Z";
const id = (n: number) => `${n}1111111-1111-4111-8111-111111111111`;
const workspace = (slug: string, n: number, status: FleetRegistryWorkspace["status"] = "running"): FleetRegistryWorkspace => ({
  slug, host: `${slug}.example.test`, port: 18970 + 10 * n, webhookPort: 18971 + 10 * n,
  status, createdAt: at, accountCreated: false,
  reservation: { workspaceId: id(n), slug, unixUser: `omb-${slug}`, uid: 18100 + n, gid: 18100 + n,
    home: `/var/lib/openmausbot/${slug}`, dataDir: `/var/lib/openmausbot/${slug}/.openmausbot`,
    port: 18970 + 10 * n, webhookPort: 18971 + 10 * n },
  currentRelease: null, previousRelease: null, activeJobId: null,
});
function registry(): FleetRegistryV2 {
  return { version: 2, revision: 1, hostId: id(7), generation: id(8), recoveryRequiredJobId: null,
    domain: "example.test", nextPort: 19000, nextUid: 18200,
    workspaces: { beta: workspace("beta", 2), alpha: workspace("alpha", 1) }, tombstones: [] };
}
const render = (source = registry(), caddyUid: unknown = 997) => createFleetFenceRules({ registryRaw: JSON.stringify(source), caddyUid });
const expected = [
  "add table inet openmausbot",
  "flush table inet openmausbot",
  "table inet openmausbot {",
  "\tchain output {",
  "\t\ttype filter hook output priority 0; policy accept;",
  "\t\toifname \"lo\" tcp dport { 18980, 18981 } meta skuid != { 0, 997, 18101 } reject with tcp reset",
  "\t\toifname \"lo\" tcp dport { 18990, 18991 } meta skuid != { 0, 997, 18102 } reject with tcp reset",
  "\t}", "}", "",
].join("\n");

describe("numeric Fleet loopback fence", () => {
  it("allows only root, trusted Caddy and the reserved numeric UID on each pair", () => {
    expect(render()).toBe(expected);
  });

  it.each(["running", "suspended", "provisioning", "error", "retained"] as const)("protects the complete reservation while %s even before account creation", (status) => {
    const source = registry();
    source.workspaces.alpha!.status = status;
    expect(render(source)).toBe(expected);
  });

  it("does not activate purged tombstone ports", () => {
    const source = registry();
    source.tombstones.push({ reservation: workspace("purged", 3).reservation, purgedAt: at, jobId: id(9) });
    expect(render(source)).toBe(expected);
    source.workspaces = {};
    expect(render(source)).not.toContain("reject");
    expect(render(source)).toContain("flush table inet openmausbot");
  });

  it("renders the same bytes independently of input order, whitespace and allowed UID ordering", () => {
    const source = registry();
    source.workspaces = { alpha: source.workspaces.alpha!, beta: source.workspaces.beta! };
    const raw = JSON.stringify(source, null, 2);
    expect(createFleetFenceRules({ caddyUid: 997, registryRaw: raw })).toBe(expected);
    expect(render(source, 19000)).toContain("meta skuid != { 0, 18101, 19000 }");
    expect(JSON.stringify(source, null, 2)).toBe(raw);
  });

  it.each([0, -1, 4294967295, 1.1, NaN, Infinity, "997", "caddy", "997; flush ruleset", null, {}])("rejects untrusted numeric Caddy UID input %j", (caddyUid) => {
    expect(() => render(registry(), caddyUid)).toThrow();
  });

  it("rejects Caddy identities shared by active or purged tenants", () => {
    expect(() => render(registry(), 18101)).toThrow();
    const source = registry();
    source.tombstones.push({ reservation: workspace("purged", 3).reservation, purgedAt: at, jobId: id(9) });
    expect(() => render(source, 18103)).toThrow();
  });

  it.each<[string, (source: FleetRegistryV2) => void]>([
    ["zero UID", (source) => { source.workspaces.alpha!.reservation.uid = 0; }],
    ["duplicate UID", (source) => { source.workspaces.beta!.reservation.uid = 18101; }],
    ["duplicate port across API and webhook", (source) => { source.workspaces.beta!.port = source.workspaces.beta!.reservation.port = 18981; }],
    ["same API and webhook", (source) => { source.workspaces.alpha!.webhookPort = source.workspaces.alpha!.reservation.webhookPort = 18980; }],
    ["port outside TCP range", (source) => { source.workspaces.alpha!.port = source.workspaces.alpha!.reservation.port = 65536; }],
    ["caller home", (source) => { source.workspaces.alpha!.reservation.home = "/tmp/tenant"; }],
    ["caller data directory", (source) => { source.workspaces.alpha!.reservation.dataDir = "/tmp/tenant"; }],
    ["shell username", (source) => { source.workspaces.alpha!.reservation.unixUser = "root; flush ruleset"; }],
    ["reused purged UID", (source) => { const reservation = workspace("purged", 3).reservation; reservation.uid = 18101; source.tombstones.push({ reservation, purgedAt: at, jobId: id(9) }); }],
    ["reused purged port", (source) => { const reservation = workspace("purged", 3).reservation; reservation.webhookPort = 18980; source.tombstones.push({ reservation, purgedAt: at, jobId: id(9) }); }],
  ])("rejects %s before emitting rules", (_, mutate) => {
    const source = registry();
    mutate(source);
    expect(() => render(source)).toThrow();
  });

  it("rejects malformed registry bytes and duplicate JSON keys", () => {
    for (const registryRaw of ["", "{}", "null", "[]", JSON.stringify(registry()).replace('"version":2', '"version":2,"version":2')]) {
      expect(() => createFleetFenceRules({ registryRaw, caddyUid: 997 })).toThrow();
    }
  });

  it("rejects extra paths, shell text, accessors and custom input objects without executing accessors", () => {
    const valid = { registryRaw: JSON.stringify(registry()), caddyUid: 997 };
    let accessed = false;
    const getter = { ...valid };
    Object.defineProperty(getter, "caddyUid", { enumerable: true, get() { accessed = true; return 997; } });
    const hidden = { ...valid };
    Object.defineProperty(hidden, "registryRaw", { enumerable: false, value: valid.registryRaw });
    for (const input of [null, [], {}, valid.registryRaw, { ...valid, path: "/etc/nftables.conf" },
      { ...valid, shell: "nft flush ruleset" }, { ...valid, [Symbol("path")]: "/etc/nftables.conf" },
      Object.assign(Object.create(valid), valid), getter, hidden, { ...valid, registryRaw: registry() }]) {
      expect(() => createFleetFenceRules(input)).toThrow();
    }
    expect(accessed).toBe(false);
  });
});
