import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFleetRuntimeHealth } from "./fleet-runtime-health.ts";

const identity = { workspaceId: "11111111-1111-4111-8111-111111111111", workspaceSlug: "alpha", bindingId: "22222222-2222-4222-8222-222222222222" };
const release = { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "candidate-2", artifactSha256: "c".repeat(64) };

function fixture(run: (f: { directory: string; path: string; token: string; write(value: unknown): void }) => void) {
  const directory = mkdtempSync(join(tmpdir(), "momo-fleet-runtime-health-")), path = join(directory, "health.json");
  const token = `momo_fleet_health_${randomBytes(32).toString("base64url")}`;
  const write = (value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o400 });
  try { write({ version: 1, ...identity, release, token }); run({ directory, path, token, write }); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

describe("Fleet runtime diagnostic identity", () => {
  it("discloses only the exact bound identity for its dedicated bearer", () => {
    fixture(f => {
      const health = createFleetRuntimeHealth({ MOMO_FLEET_HEALTH_FILE: f.path }, identity);
      expect(health(`Bearer ${f.token}`)).toEqual({ ...identity, release });
      expect(health(undefined)).toBeNull();
      expect(health(`Bearer ${f.token.slice(0, -1)}${f.token.endsWith("A") ? "E" : "A"}`)).toBeNull();
      expect(health(`bearer ${f.token}`)).toBeNull();
      expect(health(`Bearer ${f.token} `)).toBeNull();
      const first = health(`Bearer ${f.token}`)!;
      first.release.buildId = "changed";
      expect(health(`Bearer ${f.token}`)?.release.buildId).toBe(release.buildId);
    });
  });

  it("requires a real runtime binding and all three matching identifiers", () => {
    fixture(f => {
      for (const binding of [null, { ...identity, workspaceId: identity.bindingId }, { ...identity, workspaceSlug: "beta" }, { ...identity, bindingId: identity.workspaceId }]) {
        expect(createFleetRuntimeHealth({ MOMO_FLEET_HEALTH_FILE: f.path }, binding)(`Bearer ${f.token}`)).toBeNull();
      }
      expect(createFleetRuntimeHealth({}, identity)(`Bearer ${f.token}`)).toBeNull();
      expect(createFleetRuntimeHealth({ MOMO_FLEET_HEALTH_FILE: "relative.json" }, identity)(`Bearer ${f.token}`)).toBeNull();
    });
  });

  it.each(["public", "symlink", "hardlink", "missing"])("refuses an unsafe diagnostic file: %s", mode => {
    fixture(f => {
      let path = f.path;
      if (mode === "public") chmodSync(path, 0o644);
      if (mode === "symlink") { path = join(f.directory, "alias"); symlinkSync(f.path, path); }
      if (mode === "hardlink") linkSync(path, join(f.directory, "alias"));
      if (mode === "missing") path = join(f.directory, "absent");
      expect(createFleetRuntimeHealth({ MOMO_FLEET_HEALTH_FILE: path }, identity)(`Bearer ${f.token}`)).toBeNull();
    });
  });

  it.each([
    { extra: true }, { version: 2 }, { release: { ...release, extra: true } }, { release: { ...release, artifactSha256: "c".repeat(63) } },
    { release: { ...release, version: "latest" } }, { token: "momo_runtime_" + "A".repeat(43) },
  ])("refuses invalid diagnostic metadata %#", amendment => {
    fixture(f => {
      chmodSync(f.path, 0o600);
      f.write({ version: 1, ...identity, release, token: f.token, ...amendment });
      expect(createFleetRuntimeHealth({ MOMO_FLEET_HEALTH_FILE: f.path }, identity)(`Bearer ${f.token}`)).toBeNull();
    });
  });
});
