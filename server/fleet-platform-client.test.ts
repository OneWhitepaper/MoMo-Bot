import { describe, expect, it, vi } from "vitest";
import { createFleetPlatformClient, FleetPlatformError, type FleetPlatformReceipt } from "./fleet-platform-client.ts";

const origin = "https://platform.example";
const token = `momo_fleet_host_${Buffer.alloc(32, 7).toString("base64url")}`;
const claimId = "41fdafdf-9e8c-47cb-a81c-332ccf20d02b";
const jobId = "91b45c18-79bb-4a06-8519-aa0116319eff";
const workspaceId = "b78af925-26e7-4384-bce5-991b8d9d5c20";
const progress = {
  kind: "progress", jobId, claimId, inputDigest: "a".repeat(64), commandDigest: "b".repeat(64), workspaceId, sequence: 7,
} satisfies FleetPlatformReceipt;
const confirmed = { status: "accepted", sequence: 7, replay: true };
const empty = { status: "empty" };

function fixture(handler: typeof fetch, timeoutMs?: number) {
  const request = vi.fn<typeof fetch>(handler);
  return { request, client: createFleetPlatformClient({ platformOrigin: origin, token, fetchImpl: request, timeoutMs }) };
}

function expectRequest(request: ReturnType<typeof fixture>["request"], path: string, body: string, index = 0) {
  const [url, init] = request.mock.calls[index]!;
  expect(String(url)).toBe(`${origin}/api/platform/v1/internal/fleet/${path}`);
  expect(init).toMatchObject({ method: "POST", redirect: "manual", cache: "no-store", credentials: "omit", body, signal: expect.any(AbortSignal) });
  expect(Object.fromEntries(new Headers(init?.headers))).toEqual({ accept: "application/json", authorization: `Bearer ${token}`, "content-type": "application/json" });
}

function discardableBody() {
  const cancel = vi.fn();
  return { cancel, stream: new ReadableStream<Uint8Array>({ cancel }) };
}

function deferred<T>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>(resolve => { settle = resolve; });
  return { promise, resolve: settle };
}

async function expectRequestFailure(result: Promise<unknown>, code: FleetPlatformError["code"], retryable: boolean) {
  const error = await result.catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(FleetPlatformError);
  expect(error).toMatchObject({ code, retryable });
  expect((error as Error).message).toBe("Fleet platform request failed.");
  expect((error as Error).cause).toBeUndefined();
}

describe("Fleet platform client", () => {
  it("posts only the claim ID to the exact origin and accepts the direct grant", async () => {
    const grant = { status: "claimed", claimId, jobId, generation: jobId, inputDigest: progress.inputDigest,
      input: { action: "suspend", workspaceIds: [workspaceId] }, expiresAt: "2026-11-23T11:00:00.000Z" };
    const { client, request } = fixture(async () => Response.json(grant));
    await expect(client.claim(claimId)).resolves.toEqual(grant);
    expectRequest(request, "claim", JSON.stringify({ claimId }));
  });

  it.each([
    empty, { status: "blocked", reason: "host_busy" }, { status: "reconciliation_required", jobId },
    { status: "finalization_required", jobId },
  ])("preserves the direct claim outcome $status", async outcome => {
    const { client } = fixture(async () => Response.json(outcome));
    await expect(client.claim(claimId)).resolves.toEqual(outcome);
  });

  it("posts the exact receipt shape and preserves a replay acknowledgement", async () => {
    const receipt = { ...progress, kind: "uncertain", errorCode: "effect_unknown" } satisfies FleetPlatformReceipt;
    const { client, request } = fixture(async () => Response.json(confirmed));
    await expect(client.sendReceipt(receipt)).resolves.toEqual(confirmed);
    expectRequest(request, "events", JSON.stringify(receipt));
  });

  it.each([
    "http://platform.example", "https://Platform.example", "https://platform.example:443", "https://platform.example/", "https://platform.example/path",
    "https://name:secret@platform.example", "https://@platform.example", "https://platform.example?", "https://platform.example#x", " https://platform.example", "bad URL",
  ])("rejects a noncanonical HTTPS origin: %s", platformOrigin => {
    expect(() => createFleetPlatformClient({ platformOrigin, token })).toThrow(/^Fleet platform configuration is invalid\.$/);
  });

  it("rejects the wrong credential type without exposing it", () => {
    expect(() => createFleetPlatformClient({ platformOrigin: origin, token: "momo_runtime_very_private" }))
      .toThrow(/^Fleet platform configuration is invalid\.$/);
  });

  it("rejects unrecognized receipt fields, incompatible receipt kinds, and invalid IDs before dialing", async () => {
    const { client, request } = fixture(async () => Response.json(confirmed));
    const withCredential = { ...progress, token };
    for (const candidate of [withCredential, { ...progress, sequence: 0 }, { ...progress, inputDigest: "A".repeat(64) },
      { ...progress, kind: "succeeded" as const }, { ...progress, errorCode: "effect_unknown" }]) {
      await expect(client.sendReceipt(candidate as FleetPlatformReceipt)).rejects.toMatchObject({ code: "invalid_request", retryable: false });
    }
    await expect(client.claim(claimId.toUpperCase())).rejects.toMatchObject({ code: "invalid_request", retryable: false });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([301, 307, 308])("rejects redirect %d without following it or reading its body", async status => {
    const { stream, cancel } = discardableBody();
    const { client, request } = fixture(async () => new Response(stream, { status, headers: { location: "https://elsewhere.example/other" } }));
    await expect(client.claim(claimId)).rejects.toMatchObject({ code: "redirect_rejected", retryable: false });
    expectRequest(request, "claim", JSON.stringify({ claimId }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([[400, false], [401, false], [403, false], [404, false], [408, true], [429, true], [502, true], [503, true]])
    ("returns only a generic failure for HTTP %i (retryable: %s)", async (status, retryable) => {
      const { client, request } = fixture(async () => new Response(`private server response ${token}`, { status }));
      await expectRequestFailure(client.claim(claimId), "http_failed", retryable);
      expect(request).toHaveBeenCalledTimes(1);
    });

  it("leaves replay to the caller and sends identical serialized bytes for the same receipt", async () => {
    const { client, request } = fixture(async () => {
      if (request.mock.calls.length === 1) throw new Error(`private lower-level failure ${token}`);
      return Response.json(confirmed);
    });
    await expectRequestFailure(client.sendReceipt(progress), "transport_failed", true);
    expect(request).toHaveBeenCalledTimes(1);
    const rehydrated = { sequence: progress.sequence, workspaceId, commandDigest: progress.commandDigest, inputDigest: progress.inputDigest,
      claimId, jobId, kind: "progress" as const };
    await expect(client.sendReceipt(rehydrated)).resolves.toEqual(confirmed);
    expectRequest(request, "events", JSON.stringify(progress), 0);
    expectRequest(request, "events", JSON.stringify(progress), 1);
  });

  it("rejects responses that do not bind to the submitted claim or receipt sequence", async () => {
    const { client } = fixture(async url => Response.json(String(url).endsWith("/claim")
      ? { status: "claimed", claimId: jobId, jobId, generation: jobId, inputDigest: progress.inputDigest, input: {}, expiresAt: "2026-11-23T11:00:00.000Z" }
      : { ...confirmed, sequence: 8 }));
    await expect(client.claim(claimId)).rejects.toMatchObject({ code: "invalid_response", retryable: false });
    await expect(client.sendReceipt(progress)).rejects.toMatchObject({ code: "invalid_response", retryable: false });
  });

  it.each([
    () => new Response('{"status":"empty"}'),
    () => new Response('{"status":', { headers: { "content-type": "application/json" } }),
    () => new Response(Uint8Array.of(0xff), { headers: { "content-type": "application/json" } }),
    () => Response.json({ data: empty }),
    () => Response.json({ ...empty, unexpected: true }),
  ])("rejects a wrong media type, malformed JSON, or an unexpected response shape", async response => {
    const { client } = fixture(async () => response());
    await expect(client.claim(claimId)).rejects.toMatchObject({ code: "invalid_response", retryable: false });
  });

  it("discards an oversized declared body before reading it", async () => {
    const { stream, cancel } = discardableBody();
    const { client } = fixture(async () => new Response(stream, { headers: { "content-type": "application/json", "content-length": "262145" } }));
    await expect(client.claim(claimId)).rejects.toMatchObject({ code: "invalid_response", retryable: false });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels an oversized stream without waiting for it to close", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array(128 * 1024));
      controller.enqueue(new Uint8Array(128 * 1024 + 1));
    }, cancel });
    const { client } = fixture(async () => new Response(stream, { headers: { "content-type": "application/json" } }));
    await expect(client.claim(claimId)).rejects.toMatchObject({ code: "invalid_response", retryable: false });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("ends the call even if the transport never resolves and disposes a late response", async () => {
    vi.useFakeTimers();
    try {
      const headers = deferred<Response>();
      const { client, request } = fixture(() => headers.promise, 40);
      const result = expect(client.claim(claimId)).rejects.toMatchObject({ code: "deadline_exceeded", retryable: true });
      await vi.advanceTimersByTimeAsync(40);
      await result;
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      const { stream, cancel } = discardableBody();
      headers.resolve(new Response(stream));
      await vi.advanceTimersByTimeAsync(0);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("checks elapsed time even when a fragmented stream stays ahead of the timer callback", async () => {
    let pulls = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => pulls * 10);
    try {
      const stream = new ReadableStream<Uint8Array>({ pull(controller) {
        if (++pulls >= 10) controller.close();
        else controller.enqueue(new Uint8Array(0));
      } });
      const { client } = fixture(async () => new Response(stream, { headers: { "content-type": "application/json" } }), 40);
      await expect(client.claim(claimId)).rejects.toMatchObject({ code: "deadline_exceeded", retryable: true });
      expect(pulls).toBeLessThan(10);
    } finally { now.mockRestore(); }
  });

  it("uses the same deadline for response headers and a stalled body", async () => {
    vi.useFakeTimers();
    try {
      const headers = deferred<Response>();
      const { client, request } = fixture(() => headers.promise, 40);
      const result = expect(client.claim(claimId)).rejects.toMatchObject({ code: "deadline_exceeded", retryable: true });
      await vi.advanceTimersByTimeAsync(30);
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('{"status":')); }, cancel });
      headers.resolve(new Response(stream, { headers: { "content-type": "application/json" } }));
      await vi.advanceTimersByTimeAsync(9);
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});
