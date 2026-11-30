import { afterEach, expect, it, vi } from "vitest";
import type { MomoPersonalConnection } from "../../shared/momo-account.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { personalDesktopInstanceId } from "../personal-desktop-models.ts";
import { Store } from "../store.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { HeldSecrets } from "../vault-store.ts";
import { createPersonalDesktopModelsHost, type PersonalDesktopParentPort } from "./personal-desktop-models.ts";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });
const connection = (): MomoPersonalConnection => ({ origin: "https://momo.example.test", relayOrigin: "https://models.example.test",
  userId: "11111111-1111-4111-8111-111111111111", accountId: "22222222-2222-4222-8222-222222222222", keyId: "33333333-3333-4333-8333-333333333333",
  email: "owner@example.test", apiKey: `sk-${"y".repeat(48)}`, models: ["gpt-fixture"], expiresAt: Date.now() + 60_000 });
class Parent implements PersonalDesktopParentPort {
  private listener?: (event: { data?: unknown }) => void;
  readonly answers: Array<{ type: string; requestId: string; ok: boolean }> = [];
  on(_event: "message", listener: (event: { data?: unknown }) => void) { this.listener = listener; }
  off(_event: "message", listener: (event: { data?: unknown }) => void) { if (this.listener === listener) this.listener = undefined; }
  postMessage(message: { type: string; requestId: string; ok: boolean }) { this.answers.push(message); }
  send(data: unknown) { this.listener?.({ data }); }
}
async function setup(started = Promise.resolve()) {
  const fake = makeFakeDriver({ kind: "openai-compat" }), registry = new ProviderRegistry([fake.driver], { npmAvailable: () => false });
  closers.push(() => registry.disposeAll());
  await registry.load({ personal: { driver: "openai-compat" } });
  const store = new Store(() => ({ instanceId: "personal", model: "personal-model" })), parent = new Parent();
  const held = new HeldSecrets({ version: 0, secretValues: () => [] }), revoked = new Set<string>(), changed = new Set<string>(), published: string[][] = [];
  const host = createPersonalDesktopModelsHost({ parent, started, registry, store: () => store, changing: () => changed,
    remember: value => held.remember(value, "password"), revoke: ids => { for (const id of ids) revoked.add(id); },
    beforeReplace: async ids => { for (const id of ids) changed.add(id); }, afterReplace: ids => { published.push(ids); } });
  closers.push(() => host.close());
  return { host, registry, fake, store, parent, held, revoked, changed, published };
}

it("acknowledges only after startup and the real registry has completed loading the private model capability", async () => {
  let ready!: () => void, release!: () => void, creating!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; }), heldCreate = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { creating = resolve; });
  const { parent, registry, fake, held } = await setup(started), value = connection(), id = personalDesktopInstanceId(value);
  const create = fake.driver.create;
  fake.driver.create = async input => { creating(); await heldCreate; return create(input); };
  parent.send({ type: "momobot:personal-models", requestId: "connect", connection: value });
  await Promise.resolve(); expect(parent.answers).toEqual([]); expect(registry.get(id)).toBeNull();
  expect(held.scrub(`echo ${value.apiKey}`)).not.toContain(value.apiKey);
  ready(); await entered; expect(parent.answers).toEqual([]);
  release();
  await vi.waitFor(() => expect(parent.answers).toEqual([{ type: "momobot:personal-models-result", requestId: "connect", ok: true }]));
  expect(registry.get(id)?.models.default).toBe("gpt-fixture");
  expect(JSON.stringify(parent.answers)).not.toContain(value.apiKey);
});

it("clears only the outgoing account's capabilities and task cursors while preserving explicit model selections", async () => {
  const { parent, registry, store, revoked, changed, published } = await setup(), value = connection(), id = personalDesktopInstanceId(value);
  parent.send({ type: "momobot:personal-models", requestId: "connect", connection: value });
  await vi.waitFor(() => expect(parent.answers).toHaveLength(1));
  const own = store.createBot({ modelSelection: { instanceId: id, model: "gpt-fixture" } }, { seedMessages: false });
  const other = store.createBot({ modelSelection: { instanceId: "personal", model: "personal-model" } }, { seedMessages: false });
  for (const bot of [own, other]) store.patchTask(bot.id, bot.threadId, { resumeCursors: { "openai-compat": "cursor" }, lastInstanceId: bot.modelSelection.instanceId, lastContextModel: bot.modelSelection.model, appliedCompactionId: "compaction" });
  parent.send({ type: "momobot:personal-models", requestId: "logout", connection: null });
  await vi.waitFor(() => expect(parent.answers).toHaveLength(2));
  expect(parent.answers[1]).toEqual({ type: "momobot:personal-models-result", requestId: "logout", ok: true });
  expect(revoked.has(id)).toBe(true); expect(changed.has(id)).toBe(false);
  expect(store.taskByThread(own.id, own.threadId)).toMatchObject({ resumeCursors: {}, rewound: true });
  expect(store.taskByThread(own.id, own.threadId)?.lastInstanceId).toBeUndefined();
  expect(store.taskByThread(other.id, other.threadId)?.resumeCursors).toEqual({ "openai-compat": "cursor" });
  expect(own.modelSelection).toEqual({ instanceId: id, model: "gpt-fixture" });
  expect(other.modelSelection).toEqual({ instanceId: "personal", model: "personal-model" });
  expect(registry.get("personal")).not.toBeNull(); expect(published.at(-1)).toEqual([]);
});

it("returns a secret-free failure for invalid authority and ignores unrelated messages", async () => {
  const { parent, registry } = await setup(), value = connection();
  parent.send({ type: "renderer-request", requestId: "wrong-channel", connection: value });
  parent.send({ type: "momobot:personal-models", requestId: "bad", connection: { ...value, accountSession: "private-account-cookie" } });
  await vi.waitFor(() => expect(parent.answers).toEqual([{ type: "momobot:personal-models-result", requestId: "bad", ok: false }]));
  expect(registry.instances().map(instance => instance.instanceId)).toEqual(["personal"]);
  expect(JSON.stringify(parent.answers)).not.toContain("private-account-cookie");
});

it("does not accept a queued grant after the host has closed", async () => {
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const { parent, registry, host } = await setup(started), value = connection();
  parent.send({ type: "momobot:personal-models", requestId: "pending", connection: value });
  await host.close(); ready();
  await vi.waitFor(() => expect(parent.answers).toEqual([{ type: "momobot:personal-models-result", requestId: "pending", ok: false }]));
  parent.send({ type: "momobot:personal-models", requestId: "late", connection: value });
  expect(registry.instances().map(instance => instance.instanceId)).toEqual(["personal"]);
  expect(parent.answers).toHaveLength(1);
});
