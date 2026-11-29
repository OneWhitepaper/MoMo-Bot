import { chmod, mkdir, mkdtemp, rm, symlink, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ingressServicesSnapshot } from "./ingress-services-snapshot.ts";
import { recoverIngressServices, runIngressServices } from "./ingress-services-fixture.ts";

async function inScratch(action: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "momo-ingress-services-test-"));
  try { await action(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

describe("TLS deployment fixture input boundaries", () => {
  it("hashes payload content and qualified internal links without following them twice", async () => {
    await inScratch(async directory => {
      const stage = join(directory, "stage");
      await mkdir(join(stage, "lib"), { recursive: true });
      const payload = join(stage, "lib", "entry.mjs");
      await writeFile(payload, "export const current = 1;\n");
      await symlink("lib/entry.mjs", join(stage, "entry"));
      const before = await ingressServicesSnapshot(stage);
      expect(before.entries).toHaveLength(3);
      expect(before.entries.find(item => item.path === "entry")).toEqual({ kind: "symlink", path: "entry", target: "lib/entry.mjs" });
      await writeFile(payload, "export const current = 2;\n");
      expect((await ingressServicesSnapshot(stage)).sha256).not.toBe(before.sha256);
    });
  });

  it("rejects exterior links and private checkout directory names before copying them", async () => {
    await inScratch(async directory => {
      const stage = join(directory, "stage"), outside = join(directory, "outside");
      await mkdir(stage);
      await writeFile(outside, "synthetic outside canary");
      const escape = join(stage, "escape");
      await symlink("../outside", escape);
      await expect(ingressServicesSnapshot(stage)).rejects.toThrow("link escapes");
      await rm(escape);
      await mkdir(join(stage, "enterprise"));
      await expect(ingressServicesSnapshot(stage)).rejects.toThrow("private or invalid snapshot path");
      await rm(join(stage, "enterprise"), { recursive: true });
      await writeFile(join(stage, ".env.production"), "synthetic fixture only");
      await expect(ingressServicesSnapshot(stage)).rejects.toThrow("private or invalid snapshot path");
    });
  });

  it("rejects a mutable image/ref, a non-Unix daemon and an unqualified edge binary", async () => {
    await inScratch(async directory => {
      const caddyBinary = join(directory, "not-caddy");
      await writeFile(caddyBinary, "not an executable");
      const options = { platformImage: `sha256:${"0".repeat(64)}`, dockerEndpoint: "unix:///not-a-daemon.sock", caddyBinary, dockerPath: "/none", opensslPath: "/none" };
      await expect(runIngressServices({ ...options, platformImage: "platform:latest" })).rejects.toThrow();
      await expect(runIngressServices({ ...options, dockerEndpoint: "tcp://invalid.example.test:2375" })).rejects.toThrow();
      await expect(runIngressServices(options)).rejects.toThrow("qualified Caddy");
      await chmod(directory, 0o755);
      await expect(recoverIngressServices(directory)).rejects.toThrow();
    });
  });
});
