import { describe, expect, it } from "vitest";
import type { FleetRegistryRelease } from "./fleet-registry.ts";
import { planFleetReleaseSelection } from "./fleet-release-selection.ts";

function release(version: string, sha256: string): FleetRegistryRelease {
  return { version, sourceCommit: "e".repeat(40), buildId: "momo-arm64-build", architecture: "arm64",
    url: `https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v${version}/momobot-${version}-linux-arm64.tar.gz`,
    sha256, bytes: 32, dataSchema: 1, readableSchemas: [1] };
}

const previousRelease = release("1.2.2", "a".repeat(64));
const selectedRelease = release("1.2.3-rc.1+private", "b".repeat(64));
const input = { slug: "alpha", architecture: "arm64", previousRelease, selectedRelease } as const;

function command(row: FleetRegistryRelease, slug: string) {
  const directory = `/opt/momo/releases/${row.version}-${row.sha256}`;
  return `[Service]\nExecStart=\nExecStart=${directory}/runtime/node ${directory}/payload/node_modules/momobot/cli.js serve --port \${OMB_PORT} --data-dir \${OMB_DATA_DIR} --public-url \${OMB_PUBLIC_URL} --label ${slug} --no-pair\n`;
}

describe("Fleet workspace release selection", () => {
  it("pins the previous and desired executable to a single literal systemd instance", () => {
    const alpha = planFleetReleaseSelection(input);
    const beta = planFleetReleaseSelection({ ...input, slug: "beta" });
    expect(alpha.path).toBe("/etc/systemd/system/openmausbot@alpha.service.d/90-momo-release.conf");
    expect(beta.path).toBe("/etc/systemd/system/openmausbot@beta.service.d/90-momo-release.conf");
    expect(alpha.previousContent).toBe(command(previousRelease, "alpha"));
    expect(alpha.selectedContent).toBe(command(selectedRelease, "alpha"));
    expect(beta.selectedContent).toBe(command(selectedRelease, "beta"));
    expect(alpha.observe(Buffer.from(beta.selectedContent))).toBe("conflict");
  });

  it("reconciles only exact bytes from this plan and refuses missing or changed selection", () => {
    const selected = planFleetReleaseSelection(input);
    expect(selected.observe(Buffer.from(selected.previousContent))).toBe("previous");
    expect(selected.observe(Buffer.from(selected.selectedContent))).toBe("selected");
    for (const other of [null, "", selected.previousContent.trimEnd(), `\ufeff${selected.selectedContent}`,
      selected.selectedContent.replaceAll("\n", "\r\n"), selected.selectedContent.replace("runtime/node", "runtime/unknown")]) {
      expect(selected.observe(other === null ? null : Buffer.from(other))).toBe("conflict");
    }
  });

  it("can distinguish an already identical selection from a changed or absent file", () => {
    const selected = planFleetReleaseSelection({ ...input, selectedRelease: { ...previousRelease } });
    expect(selected.previousContent).toBe(selected.selectedContent);
    expect(selected.observe(Buffer.from(selected.previousContent))).toBe("unchanged");
    expect(selected.observe(null)).toBe("conflict");
    expect(() => planFleetReleaseSelection({ ...input, selectedRelease: { ...previousRelease, buildId: "different-build" } }))
      .toThrow("Fleet release slot has conflicting metadata");
  });

  it.each(["../alpha", "alpha/right", "alpha.service", "alpha\nExecStart=/bin/tool", "alpha\n", "alpha%I", "αlpha", "A"]) (
    "refuses an invalid instance name %j", slug => {
      expect(() => planFleetReleaseSelection({ ...input, slug })).toThrow("Invalid Fleet workspace slug");
    });

  it("refuses releases outside the architecture and immutable MoMo address contract", () => {
    for (const row of [{ ...selectedRelease, architecture: "x64" }, { ...selectedRelease, url: "https://example.test/elsewhere.tgz" },
      { ...selectedRelease, version: "1.2.3\nExecStart=/bin/tool" }, { ...selectedRelease, sha256: "f".repeat(63) }]) {
      expect(() => planFleetReleaseSelection({ ...input, selectedRelease: row })).toThrow();
      expect(() => planFleetReleaseSelection({ ...input, previousRelease: row })).toThrow();
    }
  });
});
