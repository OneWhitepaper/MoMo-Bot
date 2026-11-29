import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recoverIngressFixture, runIngressFixture } from "./ingress-fixture.ts";

describe("ingress fixture input boundaries", () => {
  it("refuses an unqualified binary before contacting a daemon or allocating a container", async () => {
    const directory = await mkdtemp(join(tmpdir(), "momo-ingress-rejection-"));
    try {
      const binary = join(directory, "unqualified-caddy");
      await writeFile(binary, "synthetic unqualified executable", { mode: 0o500 });
      await expect(runIngressFixture({ caddyBinary: binary, dockerPath: "/not-an-executable", dockerEndpoint: "unix:///not-a-daemon.sock", opensslPath: "/not-openssl" }))
        .rejects.toThrow("Expected the qualified Caddy");
      await expect(runIngressFixture({ caddyBinary: binary, dockerPath: "/not-an-executable", dockerEndpoint: "tcp://outside.test:2375", opensslPath: "/not-openssl" }))
        .rejects.toThrow();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("refuses recovery without an existing owned private allocation record", async () => {
    const directory = await mkdtemp(join(tmpdir(), "momo-ingress-recovery-rejection-"));
    try { await expect(recoverIngressFixture(directory)).rejects.toThrow(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
});
