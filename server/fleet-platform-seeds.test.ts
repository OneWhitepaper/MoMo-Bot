import { describe, expect, it, vi } from "vitest";
import { createFleetPlatformClient, FleetPlatformError } from "./fleet-platform-client.ts";

const origin = "https://platform.example";
const hostToken = `momo_fleet_host_${Buffer.alloc(32, 7).toString("base64url")}`;
const runtimeToken = `momo_runtime_${Buffer.alloc(32, 19).toString("base64url")}`;
const jobId = "91b45c18-79bb-4a06-8519-aa0116319eff";
const claimId = "41fdafdf-9e8c-47cb-a81c-332ccf20d02b";
const workspaceId = "b78af925-26e7-4384-bce5-991b8d9d5c20";
const bindingId = "85277fd2-d2c2-441e-8a49-eb27919bb76e";
const credentialRef = "00f9e9f0-222d-4d3c-a966-c434be894031";
const delivery = { claimId, inputDigest: "a".repeat(64), workspaceId };
const acknowledgement = { ...delivery, credentialRef, bindingId };
const provision = { bindingId, workspaceId, workspaceSlug: "alpha", publicOrigin: "https://alpha.fleet.example",
  credentialRef, revision: 7, createdAt: "2026-11-23T01:02:03.004Z" };
const delivered = { status: "delivered", provision, token: runtimeToken, expiresAt: "2026-11-23T11:00:00.000Z" };
const acknowledged = { status: "acknowledged", credentialRef };

function fixture(response: () => Response | Promise<Response>) {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    requests.push({ url: String(url), init });
    return response();
  });
  return { requests, client: createFleetPlatformClient({ platformOrigin: origin, token: hostToken, fetchImpl }) };
}

describe("Fleet host runtime seed delivery", () => {
  it("delivers only for the exact job and preserves UUID separately from slug", async () => {
    const f = fixture(() => Response.json(delivered));
    await expect(f.client.deliverSeed(jobId, delivery)).resolves.toEqual(delivered);
    expect(f.requests).toHaveLength(1);
    const { url, init } = f.requests[0];
    expect(url).toBe(`${origin}/api/platform/v1/internal/fleet/jobs/${jobId}/seed`);
    expect(init).toMatchObject({ method: "POST", redirect: "manual", credentials: "omit", cache: "no-store",
      body: JSON.stringify({ ...delivery, kind: "deliver" }) });
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({ accept: "application/json", authorization: `Bearer ${hostToken}`,
      "content-type": "application/json" });
    expect(init?.body).not.toContain(runtimeToken);
  });

  it("replays identical delivery and installation acknowledgements after response loss", async () => {
    let fail = true;
    const f = fixture(() => {
      if (fail) { fail = false; throw new Error(`private transport detail ${runtimeToken}`); }
      return Response.json(delivered);
    });
    await expect(f.client.deliverSeed(jobId, delivery)).rejects.toMatchObject({ code: "transport_failed", retryable: true });
    await expect(f.client.deliverSeed(jobId, { workspaceId, inputDigest: delivery.inputDigest, claimId })).resolves.toEqual(delivered);
    expect(f.requests[0].init?.body).toBe(f.requests[1].init?.body);
    const a = fixture(() => Response.json(acknowledged));
    await expect(a.client.acknowledgeSeed(jobId, acknowledgement)).resolves.toEqual(acknowledged);
    await expect(a.client.acknowledgeSeed(jobId, { bindingId, credentialRef, workspaceId, inputDigest: delivery.inputDigest, claimId })).resolves.toEqual(acknowledged);
    expect(a.requests[0].init?.body).toBe(a.requests[1].init?.body);
    expect(a.requests[0].init?.body).toBe(JSON.stringify({ ...acknowledgement, kind: "ack" }));
  });

  it("rejects malformed job and credential-bearing input before making a request", async () => {
    const f = fixture(() => Response.json(delivered));
    for (const bad of [jobId.toUpperCase(), `${jobId}/seed`, "../claim", "", `${jobId}?x`]) {
      await expect(f.client.deliverSeed(bad, delivery)).rejects.toMatchObject({ code: "invalid_request", retryable: false });
    }
    await expect(f.client.deliverSeed(jobId, { ...delivery, token: runtimeToken })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(f.client.deliverSeed(jobId, { ...delivery, kind: "ack" })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(f.client.acknowledgeSeed(jobId, { ...acknowledgement, bindingId: "alpha" })).rejects.toMatchObject({ code: "invalid_request" });
    expect(f.requests).toHaveLength(0);
  });

  it.each([
    { ...delivered, provision: { ...provision, workspaceId: bindingId } },
    { ...delivered, provision: { ...provision, workspaceSlug: "../alpha" } },
    { ...delivered, provision: { ...provision, publicOrigin: "https://alpha.fleet.example/path" } },
    { ...delivered, provision: { ...provision, publicOrigin: "http://alpha.fleet.example" } },
    { ...delivered, provision: { ...provision, publicOrigin: "https://name:secret@alpha.fleet.example" } },
    { ...delivered, provision: { ...provision, revision: 0 } },
    { ...delivered, provision: { ...provision, createdAt: "2026-02-30T01:02:03.004Z" } },
    { ...delivered, provision: { ...provision, createdAt: "2026-11-23T01:02:03Z" } },
    { ...delivered, token: hostToken },
    { ...delivered, token: "momo_runtime_" + "x".repeat(43) },
    { ...delivered, path: "/etc/private" },
    { ...delivered, provision: { ...provision, token: runtimeToken } },
    acknowledged,
  ])("refuses a cross-workspace or malformed delivery without exposing secrets", async response => {
    const f = fixture(() => Response.json(response));
    const error = await f.client.deliverSeed(jobId, delivery).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(FleetPlatformError);
    expect(error).toMatchObject({ code: "invalid_response", retryable: false });
    expect(JSON.stringify(error)).not.toContain(runtimeToken);
    expect((error as Error).message).not.toContain(runtimeToken);
  });

  it("refuses an acknowledgement for a different secret or a response that redelivers it", async () => {
    for (const response of [{ ...acknowledged, credentialRef: bindingId }, { ...acknowledged, token: runtimeToken }, delivered]) {
      const f = fixture(() => Response.json(response));
      await expect(f.client.acknowledgeSeed(jobId, acknowledgement)).rejects.toMatchObject({ code: "invalid_response", retryable: false });
    }
  });

  it("keeps a consumed seed closed and refuses redirects without following them", async () => {
    for (const [status, code] of [[409, "http_failed"], [307, "redirect_rejected"]] as const) {
      const f = fixture(() => new Response(runtimeToken, { status, headers: { location: "https://other.example/private" } }));
      await expect(f.client.deliverSeed(jobId, delivery)).rejects.toMatchObject({ code, retryable: false });
      expect(f.requests).toHaveLength(1);
    }
  });
});
