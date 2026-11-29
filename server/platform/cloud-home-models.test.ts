import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudHomeModelSnapshot } from "../../packages/platform-contracts/src/cloud-home.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { cloudModelSelectionPinned, createCloudHomeModelSource } from "./cloud-home-models.ts";
import type { CloudHomeConfig } from "./runtime-config.ts";

const binding = "11111111-1111-4111-8111-111111111111";
const id = `cloud-supplied.${binding}.openrouter`;
const machineToken = `mch_${"a".repeat(42)}A`;
const modelToken = `mchm_${"b".repeat(42)}A`;
const config = { machineId: "fixture-cloud", role: "home", publicOrigin: "https://home.example.test", enrollment: {
  ready: true, platformOrigin: "https://platform.example.test", machineToken,
} } as CloudHomeConfig;
const turn = { threadId: "fixture-turn", text: "fixture", model: "fixture/model" };
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); vi.useRealTimers(); });
const defer = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

function setup(patch: Partial<Parameters<typeof createCloudHomeModelSource>[0]> = {}) {
  let now = 1_000;
  const dataDirectory = mkdtempSync(join(tmpdir(), "momo-cloud-models-")); cleanup.push(() => removeTempDir(dataDirectory));
  const fake = makeFakeDriver({ kind: "openai-compat" });
  const registry = new ProviderRegistry([fake.driver], { npmAvailable: () => false }); cleanup.push(() => registry.disposeAll());
  let lease: CloudHomeModelSnapshot = { version: 1, bindingId: binding, machineId: config.machineId, role: "home", publicOrigin: config.publicOrigin,
    teamId: null, generation: 1, accessEpoch: 1, modelEpoch: 1, issuedAt: now, expiresAt: now + 60_000,
    models: { status: "ready", catalog: { anthropic: [], openai: [], openrouter: [turn.model] }, token: modelToken, tokenExpiresAt: now + 1_200_000 } };
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(lease));
  const beforeReplace = vi.fn(async () => {}), afterReplace = vi.fn(() => {}), acceptMembership = vi.fn(async () => true), invalidateMembership = vi.fn();
  const source = createCloudHomeModelSource({ config, registry, dataDirectory, fetchImpl, beforeReplace, afterReplace, acceptMembership, invalidateMembership, now: () => now, ...patch });
  cleanup.push(() => source.close());
  return { source, registry, fake, dataDirectory, fetchImpl, beforeReplace, afterReplace, acceptMembership, invalidateMembership,
    lease: () => lease, update: (value: Partial<CloudHomeModelSnapshot>) => { lease = { ...lease, ...value }; }, now: (value: number) => { now = value; } };
}

describe("Cloud supplied model leases", () => {
  it("preserves missing selections across an enrolled restart without treating existing personal instances as supplied", () => {
    expect(cloudModelSelectionPinned(true, false, false)).toBe(true);
    expect(cloudModelSelectionPinned(true, true, true)).toBe(true);
    expect(cloudModelSelectionPinned(true, false, true)).toBe(false);
    expect(cloudModelSelectionPinned(false, false, false)).toBe(false);
  });
  it("refuses transport use when the runtime cannot isolate a supplied provider's credential", async () => {
    const s = setup({ providerReady: () => false }); await s.source.refresh();
    expect(s.source.status()).toBe("unavailable"); expect(s.source.allows({ instanceId: id, model: turn.model })).toBe(false);
    await expect(s.registry.get(id)!.adapter.sendTurn(turn)).rejects.toThrow("Cloud model");
  });

  it("renews export-only identity without retaining or installing the offered model bearer", async () => {
    const s = setup({ modelsEnabled: false }); await s.source.refresh();
    expect(s.acceptMembership).toHaveBeenCalledWith(expect.objectContaining({ models: { status: "unconfigured" } }));
    expect(JSON.stringify(s.acceptMembership.mock.calls)).not.toContain(modelToken);
    expect(s.source.configs()).toEqual({}); expect(s.registry.instances()).toHaveLength(0); expect(s.source.status()).toBe("unconfigured");
    s.fetchImpl.mockResolvedValueOnce(new Response(null, { status: 403 })); await s.source.refresh();
    expect(s.invalidateMembership).toHaveBeenCalledWith("revoked"); expect(s.source.status()).toBe("unavailable");
  });
  it("authorizes membership before publishing providers and uses only the fixed machine gateway", async () => {
    const gate = defer<boolean>(); const s = setup({ acceptMembership: () => gate.promise });
    const refreshing = s.source.refresh(); await vi.waitFor(() => expect(s.fetchImpl).toHaveBeenCalledTimes(1));
    expect(s.source.status()).not.toBe("ready"); expect(s.registry.get(id)).toBeNull();
    gate.resolve(true); await refreshing;
    expect(s.source.status()).toBe("ready"); expect(s.source.allows({ instanceId: id, model: turn.model })).toBe(true);
    expect(s.source.allows({ instanceId: id, model: "other" })).toBe(false);
    expect(s.fetchImpl).toHaveBeenCalledWith("https://platform.example.test/api/cloud/momo/v1/self", expect.objectContaining({ redirect: "error", method: "POST", body: JSON.stringify({ machineId: config.machineId, role: "home", publicOrigin: config.publicOrigin, teamId: null }) }));
    expect(s.source.configs()[id].config).toMatchObject({ url: "https://platform.example.test/api/cloud/momo/v1/gateway/fixture-cloud/openrouter/v1" });
    const instance = s.registry.get(id)!;
    expect(instance.startAuthentication).toBeUndefined();
    await expect(instance.adapter.sendTurn(turn)).resolves.toEqual({ turnId: "fake-turn" });
    await expect(instance.adapter.sendTurn({ ...turn, model: "other" })).rejects.toThrow("Cloud model");
  });

  it("renews the same catalog and bearer without replacing a provider", async () => {
    const s = setup(); await s.source.refresh(); const first = s.registry.get(id);
    s.now(11_000); s.update({ issuedAt: 11_000, expiresAt: 71_000 }); await s.source.refresh();
    expect(s.registry.get(id)).toBe(first); expect(s.beforeReplace).toHaveBeenCalledTimes(1);
    expect(s.acceptMembership).toHaveBeenCalledTimes(2);
  });

  it("preserves separate personal providers and refuses a same-ID customer collision", async () => {
    const s = setup(); await s.registry.load({ personal: { driver: "openai-compat" }, [id]: { driver: "openai-compat" } });
    const original = s.registry.get(id), personal = s.registry.get("personal");
    await s.source.refresh(); expect(s.source.status()).toBe("unavailable");
    expect(s.registry.get(id)).toBe(original); expect(s.registry.get("personal")).toBe(personal); expect(s.source.owns(id)).toBe(false);
    expect(s.source.allows({ instanceId: id, model: turn.model })).toBe(false);
  });

  it("fences a live instance before asynchronous teardown and never resurrects after close", async () => {
    const s = setup(); await s.source.refresh(); const old = s.registry.get(id)!;
    const gate = defer<void>(); s.beforeReplace.mockImplementationOnce(() => gate.promise);
    s.fetchImpl.mockResolvedValueOnce(new Response(null, { status: 403 })); const pending = s.source.refresh();
    await vi.waitFor(() => expect(s.invalidateMembership).toHaveBeenCalledWith("revoked"));
    await expect(old.adapter.sendTurn(turn)).rejects.toThrow("Cloud model");
    const closing = s.source.close(); gate.resolve(); await pending; await closing;
    expect(s.registry.get(id)).toBeNull(); expect(s.source.owns(id)).toBe(true); expect(s.source.status()).not.toBe("ready");
  });

  it("keeps a valid model lease during transient outage, then expires and disposes it", async () => {
    vi.useFakeTimers(); const s = setup(); await s.source.refresh(); const old = s.registry.get(id)!;
    s.fetchImpl.mockRejectedValueOnce(new Error("fixture network")); await s.source.refresh(); expect(s.source.status()).toBe("ready");
    s.now(61_001); await vi.advanceTimersByTimeAsync(60_001);
    expect(s.source.status()).toBe("expired"); expect(s.invalidateMembership).toHaveBeenCalledWith("expired"); expect(s.registry.get(id)).toBeNull();
    await expect(old.adapter.sendTurn(turn)).rejects.toThrow("Cloud model");
  });

  it("does not activate a provider when expiry wins against membership or load", async () => {
    vi.useFakeTimers(); const gate = defer<boolean>(); const s = setup({ acceptMembership: () => gate.promise });
    const pending = s.source.refresh(); await vi.advanceTimersByTimeAsync(1);
    s.now(61_001); await vi.advanceTimersByTimeAsync(60_001); gate.resolve(true); await pending;
    expect(s.source.status()).toBe("expired"); expect(s.registry.instances()).toHaveLength(0);
  });

  it.each([{ role: "team" }, { bindingId: "bad" }, { generation: 0 }, { expiresAt: 61_001 }, { modelEpoch: 0 }, { publicOrigin: "https://other.example.test" }])("refuses invalid lease %j without installing", async patch => {
    const s = setup(); s.update(patch as Partial<CloudHomeModelSnapshot>); await s.source.refresh();
    expect(s.source.status()).toBe("unavailable"); expect(s.registry.instances()).toHaveLength(0); expect(s.invalidateMembership).toHaveBeenCalledWith("revoked");
  });

  it("checks membership for non-ready identity leases and refuses a failed sweep", async () => {
    const s = setup(); s.update({ models: { status: "wallet_inactive" } }); await s.source.refresh();
    expect(s.acceptMembership).toHaveBeenCalledTimes(1); expect(s.source.status()).toBe("wallet_inactive");
    s.update({ models: { status: "ready", catalog: { anthropic: [], openai: [], openrouter: [turn.model] }, token: modelToken, tokenExpiresAt: 1_201_000 } });
    s.acceptMembership.mockResolvedValueOnce(false); await s.source.refresh(); expect(s.source.status()).toBe("unavailable"); expect(s.registry.instances()).toHaveLength(0);
  });

  it("uses one refresh and never starts without complete enrollment", async () => {
    const gate = defer<Response>(); const s = setup(); s.fetchImpl.mockReturnValueOnce(gate.promise);
    const a = s.source.refresh(), b = s.source.refresh(); expect(s.fetchImpl).toHaveBeenCalledTimes(1);
    gate.resolve(Response.json(s.lease())); await Promise.all([a, b]); expect(s.beforeReplace).toHaveBeenCalledTimes(1);
    const incomplete = setup({ config: { ...config, enrollment: { ready: false } } }); await incomplete.source.refresh(); incomplete.source.start();
    expect(incomplete.fetchImpl).not.toHaveBeenCalled(); expect(incomplete.source.status()).toBe("unavailable");
  });

  it("refuses provider storage symlinks", async () => {
    const s = setup(); symlinkSync(tmpdir(), join(s.dataDirectory, "providers")); await s.source.refresh();
    expect(s.source.status()).toBe("unavailable"); expect(s.registry.instances()).toHaveLength(0);
  });

  it("replaces catalog generations and rejects an older response without restoring old access", async () => {
    const s = setup(); await s.source.refresh(); const old = s.registry.get(id)!;
    s.update({ modelEpoch: 2, models: { ...s.lease().models, status: "ready", catalog: { anthropic: [], openai: [], openrouter: ["fixture/next"] }, token: modelToken, tokenExpiresAt: 1_201_000 } });
    await s.source.refresh(); expect(s.registry.get(id)).not.toBe(old);
    expect(s.source.allows({ instanceId: id, model: "fixture/next" })).toBe(true);
    await expect(old.adapter.sendTurn(turn)).rejects.toThrow("Cloud model");
    s.update({ modelEpoch: 1 }); await s.source.refresh(); expect(s.source.status()).toBe("unavailable"); expect(s.registry.get(id)).toBeNull();
  });

  it("removes an instance that finishes loading after expiry", async () => {
    vi.useFakeTimers(); const gate = defer<void>(); const s = setup();
    const create = s.fake.driver.create;
    s.fake.driver.create = async input => { await gate.promise; return create(input); };
    const pending = s.source.refresh(); await vi.advanceTimersByTimeAsync(1);
    s.now(61_001); await vi.advanceTimersByTimeAsync(60_001); gate.resolve(); await pending;
    expect(s.source.status()).toBe("expired"); expect(s.registry.get(id)).toBeNull(); expect(s.fake.disposed).toContain(id);
  });

  it.each([new Response(" ".repeat(32_769), { headers: { "content-type": "application/json" } }), new Response("bad", { headers: { "content-type": "application/json" } }), Response.json({})])("rejects an invalid bounded reply %#", async response => {
    const s = setup(); s.fetchImpl.mockResolvedValueOnce(response); await s.source.refresh(); expect(s.source.status()).toBe("unavailable"); expect(s.registry.get(id)).toBeNull();
  });

  it("does not prolong an old lease while membership renewal is still pending", async () => {
    vi.useFakeTimers(); const s = setup(); await s.source.refresh(); const old = s.registry.get(id)!;
    const gate = defer<boolean>(); s.acceptMembership.mockReturnValueOnce(gate.promise);
    s.now(51_000); s.update({ issuedAt: 51_000, expiresAt: 111_000 });
    const pending = s.source.refresh(); await vi.advanceTimersByTimeAsync(1); s.now(61_001); await vi.advanceTimersByTimeAsync(10_001);
    await expect(old.adapter.sendTurn(turn)).rejects.toThrow("Cloud model");
    gate.resolve(true); await pending; expect(s.source.status()).toBe("expired"); expect(s.registry.get(id)).toBeNull();
  });

  it("discards a late background result even when its driver ignored cancellation", async () => {
    const s = setup(), gate = defer<string>(), create = s.fake.driver.create;
    s.fake.driver.create = async input => ({ ...await create(input), generateText: () => gate.promise });
    await s.source.refresh(); const instance = s.registry.get(id)!;
    const pending = instance.generateText!("fixture", { model: turn.model });
    s.fetchImpl.mockResolvedValueOnce(new Response(null, { status: 403 })); await s.source.refresh();
    gate.resolve("late fixture"); await expect(pending).rejects.toThrow("Cloud model");
  });

  it("retires an expired process before a renewal when the event loop has not run its timer yet", async () => {
    const s = setup(); await s.source.refresh(); const old = s.registry.get(id)!;
    s.now(70_000); s.update({ issuedAt: 70_000, expiresAt: 130_000 }); await s.source.refresh();
    expect(s.invalidateMembership).toHaveBeenCalledWith("expired"); expect(s.registry.get(id)).not.toBe(old);
    expect(s.source.status()).toBe("ready"); await expect(old.adapter.sendTurn(turn)).rejects.toThrow("Cloud model");
  });
});
