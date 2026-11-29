import { describe, expect, it } from "vitest";
import { encodeFleetRegistration } from "../packages/platform-contracts/src/fleet-registration.ts";
import { createFleetProvisionCommand } from "./fleet-provision-command.ts";
import { renderFleetProvisionAssets } from "./fleet-provision-assets.ts";

const host = { hostId: "b54251fe-9e90-4a29-93cc-8e4ab3ae029c", generation: "512f04c6-79a4-458a-b1ab-2689b3212b9e", domain: "fleet.example" };
const workspaceId = "805d7512-a19f-4ce9-8175-dd2414862311";
const release = { version: "0.1.174", sourceCommit: "a".repeat(40), buildId: "linux-arm64-test", architecture: "arm64" as const,
  url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v0.1.174/momobot-0.1.174-linux-arm64.tar.gz", sha256: "b".repeat(64), bytes: 111, dataSchema: 1, readableSchemas: [1] };
const input = { requestId: "8df8a96d-c8d7-42bb-8485-0e75d9979284", hostId: host.hostId, action: "provision" as const, workspaceIds: [workspaceId], expectedRevision: 1, release };
const grant = { status: "claimed" as const, claimId: "49be024c-c17e-4073-8a2f-f8bd883b551d", jobId: "4be5a028-0773-4087-886a-2ba37a9354aa", generation: host.generation,
  inputDigest: encodeFleetRegistration(input)!.digest, input, expiresAt: "2026-11-23T05:01:00.000Z" };
const seed = { status: "delivered" as const, provision: { bindingId: "68c74764-de8e-4245-ad11-3a0c5ddc53b3", workspaceId, workspaceSlug: "alpha", publicOrigin: "https://alpha.fleet.example",
  credentialRef: "b3100776-545f-4e12-90df-13dfbf4ddd2a", revision: 1, createdAt: "2026-11-23T05:00:00.000Z" }, token: "momo_runtime_" + "A".repeat(43), expiresAt: "2026-11-23T05:00:30.000Z" };
const reservation = { workspaceId, slug: "alpha", unixUser: "omb-alpha", uid: 42000, gid: 42000, home: "/var/lib/openmausbot/alpha", dataDir: "/var/lib/openmausbot/alpha/.openmausbot", port: 8810, webhookPort: 8811 };

function render() { return renderFleetProvisionAssets({ command: createFleetProvisionCommand(grant, seed, host), seed, reservation, platformOrigin: "https://platform.example" }); }

describe("Fleet cold provision assets", () => {
  it("keeps credential out of root environment, launch command and closed route", () => {
    const assets = render();
    expect(assets.runtimeToken).toBe(seed.token + "\n");
    expect(assets.environment).toContain("MOMO_RUNTIME_TOKEN_FILE=/var/lib/openmausbot/alpha/.momo/runtime-token\n");
    expect(assets.environment).toContain(`MOMO_RUNTIME_BINDING_ID=${seed.provision.bindingId}\n`);
    expect(assets.environment).toContain("MOMO_WORKSPACE_MEMBERSHIP=portal\n");
    expect(assets.selection).toContain(`/opt/momo/releases/0.1.174-${release.sha256}/runtime/node`);
    expect(assets.site).toContain('respond "This workspace is not available." 503');
    expect([assets.environment, assets.selection, assets.site, assets.unit].join("\n")).not.toContain(seed.token);
    expect(assets.unit).toContain("ExecStart=/usr/bin/false\n");
    expect(assets.unit).not.toContain("WantedBy=");
  });

  it("refuses drift between the held reservation, command, seed and fixed Fleet paths", () => {
    const command = createFleetProvisionCommand(grant, seed, host);
    for (const changed of [{ slug: "beta" }, { uid: 0 }, { gid: 42001 }, { home: "/tmp/alpha" }, { port: 8811 }, { workspaceId: host.hostId }]) {
      expect(() => renderFleetProvisionAssets({ command, seed, reservation: { ...reservation, ...changed }, platformOrigin: "https://platform.example" })).toThrow("Invalid Fleet provision assets");
    }
    expect(() => renderFleetProvisionAssets({ command, seed: { ...seed, provision: { ...seed.provision, bindingId: host.hostId } }, reservation, platformOrigin: "https://platform.example" })).toThrow();
    expect(() => renderFleetProvisionAssets({ command, seed, reservation, platformOrigin: "https://platform.example/path" })).toThrow();
  });
});
