import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { MomoPersonalConnection } from "../shared/momo-account.ts";
import { DATA_DIR, saveConfig } from "./config.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";
import { PersonalDesktopModels, parsePersonalDesktopConnection, personalDesktopInstanceId } from "./personal-desktop-models.ts";

const managers: PersonalDesktopModels[] = [], registries: ProviderRegistry[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.close()));
  await Promise.all(registries.splice(0).map(registry => registry.disposeAll()));
  vi.useRealTimers(); vi.restoreAllMocks();
});
function connection(overrides: Partial<MomoPersonalConnection> = {}): MomoPersonalConnection {
  return { origin: "https://momo.example.test", relayOrigin: "https://models.example.test", userId: "11111111-1111-4111-8111-111111111111",
    accountId: "22222222-2222-4222-8222-222222222222", keyId: "33333333-3333-4333-8333-333333333333", email: "owner@example.test",
    apiKey: `sk-${"x".repeat(48)}`, expiresAt: Date.now() + 60_000, models: ["gpt-fixture", "momo/model-two"], ...overrides };
}
async function setup(options: { now?: () => number; beforeReplace?: (ids: string[]) => Promise<void>; afterReplace?: (ids: string[]) => void } = {}) {
  const fake = makeFakeDriver({ kind: "openai-compat" });
  const registry = new ProviderRegistry([fake.driver], { npmAvailable: () => false }); registries.push(registry);
  await registry.load({ personal: { driver: "openai-compat" }, "company.fixture.openrouter": { driver: "openai-compat" } });
  const manager = new PersonalDesktopModels({ registry, ...options }); managers.push(manager);
  return { registry, manager, fake };
}

it("adds a scoped personal catalog without persisting its credential or replacing other providers", async () => {
  const { manager, registry, fake } = await setup(), value = connection();
  saveConfig({ instances: { personal: { driver: "openai-compat" } } }, { replaceInstances: true });
  const configFile = join(DATA_DIR, "config.json"), saved = readFileSync(configFile, "utf8");
  const personal = registry.get("personal"), company = registry.get("company.fixture.openrouter");
  await manager.apply(value);
  const id = personalDesktopInstanceId(value), instance = registry.get(id)!;
  expect(id).toMatch(/^momo\.personal\.[a-f0-9]{24}\.openai-compat$/);
  expect(instance.displayName).toBe("MoMo bot");
  expect(instance.models).toEqual({ default: "gpt-fixture", options: [{ id: "gpt-fixture", label: "gpt-fixture" }, { id: "momo/model-two", label: "momo/model-two" }] });
  expect(fake.decodedConfigs.at(-1)).toEqual({ url: "https://models.example.test/v1", apiKeyEnv: "MOMO_PERSONAL_API_KEY", model: "gpt-fixture", managedModels: value.models, provider: "" });
  expect(manager.info(id)).toEqual({ email: "owner@example.test", accountId: value.accountId });
  expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true, billing: "metered", account: { email: value.email, method: "api-key" } });
  expect(JSON.stringify(await registry.describe())).not.toContain(value.apiKey);
  expect(readFileSync(configFile, "utf8")).toBe(saved);
  expect(registry.get("personal")).toBe(personal); expect(registry.get("company.fixture.openrouter")).toBe(company);
  expect(instance.startAuthentication).toBeUndefined(); expect(instance.signOut).toBeUndefined();
});

it.each([
  { origin: "http://public.example.test" }, { origin: "https://momo.example.test/path" }, { origin: "https://person:secret@momo.example.test" },
  { relayOrigin: "http://127.0.0.2:8803" }, { relayOrigin: "http://localhost.evil.test:8803" }, { relayOrigin: "https://models.example.test/?key=secret" },
  { userId: "user" }, { accountId: "account" }, { keyId: "key" }, { email: "invalid" }, { apiKey: "account-session-cookie" },
  { models: ["gpt::injected"] }, { models: ["model?secret"] }, { models: [] }, { models: Array.from({ length: 51 }, (_, i) => `model-${i}`) },
  { expiresAt: 1 }, { accountSession: "must-never-enter-runtime" },
])("rejects malformed or overpowered connection input %j", value => {
  expect(() => parsePersonalDesktopConnection({ ...connection(), ...value })).toThrow();
});

it("accepts exact loopback fixture origins and keeps identity stable across key renewal", () => {
  const value = parsePersonalDesktopConnection(connection({ origin: "http://127.0.0.1:3001", relayOrigin: "http://[::1]:8803", models: ["gpt-fixture", "gpt-fixture"] }))!;
  expect(value.models).toEqual(["gpt-fixture"]);
  const renewed = { ...value, email: "changed@example.test", keyId: randomUUID(), apiKey: `sk-${"y".repeat(48)}` };
  expect(personalDesktopInstanceId(value)).toBe(personalDesktopInstanceId(renewed));
  expect(personalDesktopInstanceId(value)).not.toBe(personalDesktopInstanceId({ ...value, userId: randomUUID() }));
  expect(personalDesktopInstanceId(value)).not.toBe(personalDesktopInstanceId({ ...value, accountId: randomUUID() }));
  expect(personalDesktopInstanceId(value)).not.toBe(personalDesktopInstanceId({ ...value, origin: "https://another.example.test" }));
});

it("fences an old adapter synchronously while logout waits for turn cleanup", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let holdCleanup = false;
  const { manager, registry } = await setup({ beforeReplace: async () => { if (holdCleanup) await held; } }), value = connection();
  await manager.apply(value);
  const instance = registry.get(personalDesktopInstanceId(value))!;
  await expect(instance.adapter.sendTurn({ threadId: "fixture-turn", text: "synthetic", model: "not-authorized" })).rejects.toThrow(/not enabled/);
  await expect(instance.adapter.sendTurn({ threadId: "fixture-turn", text: "synthetic", model: "gpt-fixture" })).resolves.toEqual({ turnId: "fake-turn" });
  holdCleanup = true;
  const clearing = manager.apply(null);
  await expect(instance.adapter.sendTurn({ threadId: "fixture-turn", text: "synthetic", model: "gpt-fixture" })).rejects.toThrow(/unavailable/);
  expect(await instance.snapshot()).toMatchObject({ state: "unavailable", authenticated: false });
  release(); await clearing;
  expect(registry.get(instance.instanceId)).toBeNull();
  expect(registry.instances().map(instance => instance.instanceId)).toEqual(["personal", "company.fixture.openrouter"]);
});

it("keeps an identical grant loaded but expires it at the renewed deadline", async () => {
  vi.useFakeTimers();
  const { manager, registry } = await setup(), value = connection({ expiresAt: Date.now() + 100 });
  await manager.apply(value);
  const id = personalDesktopInstanceId(value), instance = registry.get(id);
  await manager.apply({ ...value, expiresAt: value.expiresAt + 100 });
  expect(registry.get(id)).toBe(instance);
  await vi.advanceTimersByTimeAsync(100); expect(registry.get(id)).toBe(instance);
  await vi.advanceTimersByTimeAsync(100);
  expect(registry.get(id)).toBeNull();
  await expect(instance!.adapter.sendTurn({ threadId: "expired", text: "synthetic", model: "gpt-fixture" })).rejects.toThrow(/unavailable/);
  expect(registry.get("personal")).not.toBeNull(); expect(registry.get("company.fixture.openrouter")).not.toBeNull();
});

it("does not revive a delayed old account after a concurrent switch or logout", async () => {
  const { manager, registry, fake } = await setup();
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), creating = new Promise<void>(resolve => { entered = resolve; });
  const create = fake.driver.create;
  fake.driver.create = async input => { if (input.instanceId.startsWith("momo.personal.")) { entered(); await held; } return create(input); };
  const first = connection(), next = connection({ userId: randomUUID(), accountId: randomUUID() });
  const applying = manager.apply(first); const rejected = applying.catch(() => {});
  await creating;
  const switching = manager.apply(next), loggedOut = manager.apply(null);
  const settled = Promise.allSettled([applying, switching, loggedOut]);
  release(); await rejected; await settled;
  expect(registry.get(personalDesktopInstanceId(first))).toBeNull(); expect(registry.get(personalDesktopInstanceId(next))).toBeNull();
  expect(registry.instances().map(instance => instance.instanceId)).toEqual(["personal", "company.fixture.openrouter"]);
});

it("fences the previous credential when the same account receives a changed model grant", async () => {
  const { manager, registry } = await setup(), value = connection();
  await manager.apply(value);
  const id = personalDesktopInstanceId(value), old = registry.get(id)!;
  const replacing = manager.apply({ ...value, apiKey: `sk-${"z".repeat(48)}`, models: ["replacement-model"] });
  await expect(old.adapter.sendTurn({ threadId: "retired-key", text: "synthetic", model: "gpt-fixture" })).rejects.toThrow(/unavailable/);
  await replacing;
  const fresh = registry.get(id)!; expect(fresh).not.toBe(old);
  await expect(fresh.adapter.sendTurn({ threadId: "new-key", text: "synthetic", model: "gpt-fixture" })).rejects.toThrow(/not enabled/);
  await expect(fresh.adapter.sendTurn({ threadId: "new-key", text: "synthetic", model: "replacement-model" })).resolves.toEqual({ turnId: "fake-turn" });
});

it("rejects a shadow provider and leaves an existing same-id provider untouched", async () => {
  const { manager, registry, fake } = await setup(), value = connection(), id = personalDesktopInstanceId(connection());
  await registry.load({ [id]: { driver: "openai-compat" } });
  const existing = registry.get(id);
  await expect(manager.apply(value)).rejects.toThrow(/conflict/);
  expect(registry.get(id)).toBe(existing); expect(manager.owns(id)).toBe(false);
  await registry.dispose(id);
  fake.driver.create = async () => { throw new Error("fixture driver unavailable"); };
  await expect(manager.apply(value)).rejects.toThrow(/unavailable/);
  expect(registry.get(id)).toBeNull();
  expect(registry.entries().some(entry => entry.instanceId === id)).toBe(false);
});

it("guards helper generation and aborts its in-flight request at logout", async () => {
  const { manager, registry, fake } = await setup(), value = connection();
  const create = fake.driver.create;
  let signal: AbortSignal | undefined;
  fake.driver.create = async input => ({ ...await create(input), generateText: async (_text, options) => { signal = options?.signal; return "synthetic helper"; } });
  await manager.apply(value);
  const instance = registry.get(personalDesktopInstanceId(value))!;
  await expect(instance.generateText!("title", { model: "not-authorized" })).rejects.toThrow(/not enabled/);
  await expect(instance.generateText!("title", { model: "gpt-fixture" })).resolves.toBe("synthetic helper");
  const clearing = manager.apply(null);
  expect(signal?.aborted).toBe(true);
  await expect(instance.generateText!("title", { model: "gpt-fixture" })).rejects.toThrow(/unavailable/);
  await clearing;
});
