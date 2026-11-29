import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { openFleetProvisionPlatform } from "./fleet-provision-platform.ts";

it("trusts the configured CA only for the platform client and keeps hostname verification", async () => {
  const directory = await mkdtemp(join(tmpdir(), "momo-provision-transport-"));
  const token = "momo_fleet_host_" + "A".repeat(43), claimId = "49be024c-c17e-4073-8a2f-f8bd883b551d";
  let requests = 0;
  const createCertificate = async (name: string, san: string) => {
    await promisify(execFile)("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=MoMo synthetic transport", "-addext", "subjectAltName=" + san,
      "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", join(directory, name + "-key.pem"), "-out", join(directory, name + "-cert.pem")]);
    return { key: await readFile(join(directory, name + "-key.pem")), cert: await readFile(join(directory, name + "-cert.pem"), "utf8") };
  };
  const resources: ReturnType<typeof openFleetProvisionPlatform>[] = [];
  const servers: ReturnType<typeof createServer>[] = [];
  try {
    for (const [name, san, success] of [["accepted", "IP:127.0.0.1", true], ["wrong-host", "DNS:unrelated.example.test", false]] as const) {
      const certificate = await createCertificate(name, san);
      const server = createServer(certificate, (req, res) => {
        requests++; expect(req.headers.authorization).toBe("Bearer " + token);
        res.writeHead(200, { "content-type": "application/json" }).end('{"status":"empty"}');
      });
      servers.push(server);
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address(); if (!address || typeof address === "string") throw new Error("listener missing");
      const origin = "https://127.0.0.1:" + address.port;
      const transport = openFleetProvisionPlatform({ platformOrigin: origin, token, caCertificate: certificate.cert }, new AbortController().signal);
      resources.push(transport);
      if (success) {
        await expect(transport.client.claim(claimId)).resolves.toEqual({ status: "empty" });
        const untrusted = openFleetProvisionPlatform({ platformOrigin: origin, token }, new AbortController().signal); resources.push(untrusted);
        await expect(untrusted.client.claim(claimId)).rejects.toMatchObject({ code: "transport_failed" });
      } else await expect(transport.client.claim(claimId)).rejects.toMatchObject({ code: "transport_failed" });
    }
    expect(requests).toBe(1);
  } finally {
    resources.forEach(resource => resource.close());
    await Promise.all(servers.map(server => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); })));
    await rm(directory, { recursive: true });
  }
});

async function withHttpsPlatform(handler: RequestListener, verify: (configuration: Parameters<typeof openFleetProvisionPlatform>[0]) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "momo-provision-status-"));
  let server: ReturnType<typeof createServer> | undefined;
  try {
    await promisify(execFile)("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=MoMo synthetic status",
      "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem")]);
    const caCertificate = await readFile(join(directory, "cert.pem"), "utf8");
    server = createServer({ key: await readFile(join(directory, "key.pem")), cert: caCertificate }, handler);
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("listener missing");
    await verify({ platformOrigin: "https://127.0.0.1:" + address.port, token: "momo_fleet_host_" + "A".repeat(43), caCertificate });
  } finally {
    if (server) await new Promise<void>(resolve => { server!.close(() => resolve()); server!.closeAllConnections(); });
    await rm(directory, { recursive: true });
  }
}

it.each([
  [204, "http_failed", false],
  [205, "http_failed", false],
  [304, "redirect_rejected", false],
  [600, "transport_failed", true],
] as const)("keeps the client process alive after HTTPS status %d", async (status, code, retryable) => {
  const jobId = "91b45c18-79bb-4a06-8519-aa0116319eff", workspaceId = "b78af925-26e7-4384-bce5-991b8d9d5c20";
  const seed = { status: "delivered", provision: { bindingId: "85277fd2-d2c2-441e-8a49-eb27919bb76e", workspaceId, workspaceSlug: "alpha",
    publicOrigin: "https://alpha.fleet.example", credentialRef: "00f9e9f0-222d-4d3c-a966-c434be894031", revision: 7, createdAt: "2026-11-23T01:02:03.004Z" },
  token: "momo_runtime_" + Buffer.alloc(32, 19).toString("base64url"), expiresAt: "2026-11-23T11:00:00.000Z" };
  const paths: string[] = [];
  await withHttpsPlatform((req, res) => {
    paths.push(req.url!);
    res.writeHead(paths.length === 1 ? status : 200, { "content-type": "application/json" })
      .end(JSON.stringify(paths.length === 3 ? seed : { status: "empty" }));
  }, async configuration => {
    const script = `
      import { openFleetProvisionPlatform } from ${JSON.stringify(new URL("./fleet-provision-platform.ts", import.meta.url).href)};
      const transport = openFleetProvisionPlatform(JSON.parse(process.argv[1]), new AbortController().signal);
      const claimId = "49be024c-c17e-4073-8a2f-f8bd883b551d";
      try {
        const failure = await transport.client.claim(claimId).then(() => null, error => ({ code: error.code, retryable: error.retryable }));
        const subsequent = await transport.client.claim(claimId);
        const seed = await transport.client.deliverSeed(${JSON.stringify(jobId)}, { claimId, inputDigest: "a".repeat(64), workspaceId: ${JSON.stringify(workspaceId)} });
        process.stdout.write(JSON.stringify({ failure, subsequent, seed }));
      } finally { transport.close(); }
    `;
    const result = await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script, JSON.stringify(configuration)], { timeout: 10_000 });
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ failure: { code, retryable }, subsequent: { status: "empty" }, seed });
    expect(paths).toEqual(["/api/platform/v1/internal/fleet/claim", "/api/platform/v1/internal/fleet/claim", `/api/platform/v1/internal/fleet/jobs/${jobId}/seed`]);
  });
});

it.each(["headers", "body"] as const)("cancels the held HTTPS transport lifetime while waiting for %s", async stage => {
  let markRequested!: () => void;
  const requested = new Promise<void>(resolve => { markRequested = resolve; });
  await withHttpsPlatform((_req, res) => {
    if (stage === "body") res.writeHead(200, { "content-type": "application/json" }).write('{"status":');
    markRequested();
  }, async configuration => {
    const lifetime = new AbortController();
    const transport = openFleetProvisionPlatform(configuration, lifetime.signal);
    try {
      const result = expect(transport.client.claim("49be024c-c17e-4073-8a2f-f8bd883b551d")).rejects.toMatchObject({ code: "transport_failed", retryable: true });
      await requested;
      lifetime.abort();
      await result;
      await expect(transport.client.claim("49be024c-c17e-4073-8a2f-f8bd883b551d")).rejects.toMatchObject({ code: "transport_failed", retryable: true });
    } finally { transport.close(); }
  });
});
