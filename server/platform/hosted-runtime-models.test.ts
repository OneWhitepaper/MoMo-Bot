import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { RuntimeSnapshot } from "../../packages/platform-contracts/src/runtime-snapshot.ts";
import { changedInstanceIds, engineLaunches } from "../config.ts";
import type { AnyProviderDriver } from "../contracts.ts";
import { OpenAICompatDriver } from "../drivers/openai-compat.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { createJobSlots } from "../job-slots.ts";
import { createSideJobs } from "../side-jobs.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { createHostedRuntimeModels } from "./hosted-runtime-models.ts";

const roots: string[] = [];
const registries: ProviderRegistry[] = [];
afterEach(async () => { for (const registry of registries.splice(0)) await registry.disposeAll(); for (const path of roots.splice(0)) await removeTempDir(path); });
const model = { catalog: { anthropic: [], openai: [], openrouter: ["fixture/model"] }, token: `omb_workspace_${"A".repeat(43)}` };
const initial: Pick<RuntimeSnapshot, "models" | "features"> = { models: model, features: ["managedModels"] };

function setup(drivers: readonly AnyProviderDriver[] = [OpenAICompatDriver]) {
  const dataDirectory = mkdtempSync(join(tmpdir(), "momo-model-policy-")); roots.push(dataDirectory);
  const registry = new ProviderRegistry(drivers, { npmAvailable: () => false }); registries.push(registry);
  let live: typeof initial | null = null;
  let swaps = 0;
  let waiting: Promise<void> | undefined;
  const modelState = createHostedRuntimeModels({ dataDirectory, adminOrigin: "https://platform.example.test", workspace: "acme", env: {},
    snapshot: () => live,
    instance: id => registry.get(id),
    replace: async before => {
      swaps++;
      if (waiting) await waiting;
      const configs = modelState.policy.configs();
      const changed = changedInstanceIds(engineLaunches(before), engineLaunches(configs));
      for (const id of changed) if (!Object.hasOwn(configs, id)) await registry.dispose(id);
      await registry.load(Object.fromEntries(changed.filter(id => Object.hasOwn(configs, id)).map(id => [id, configs[id]])), modelState.policy.decorate);
    },
  });
  return { modelState, registry, live: (value: typeof initial | null) => { live = value; }, swaps: () => swaps, barrier: (value: Promise<void>) => { waiting = value; } };
}

it("only permits turns when a matching live snapshot and a usable installed instance agree", async () => {
  const { modelState, registry, live, swaps } = setup();
  expect(modelState.ready()).toBe(false);
  expect(modelState.policy.allows({ instanceId: "opencode", model: "fixture/model" })).toBe(false);
  await modelState.prepare(initial);
  expect(modelState.ready()).toBe(false);
  live(initial);
  expect(modelState.ready()).toBe(true);
  expect(modelState.policy.allows({ instanceId: "opencode", model: "fixture/model" })).toBe(true);
  expect(modelState.policy.select()).toEqual({ instanceId: "opencode", model: "fixture/model" });
  await modelState.prepare(initial);
  expect(swaps()).toBe(1);
  const adapter = registry.get("opencode")!.adapter;
  live(null);
  expect(modelState.ready()).toBe(false);
  await expect(adapter.sendTurn({ model: "fixture/model" } as Parameters<typeof adapter.sendTurn>[0])).rejects.toThrow("No company models");
  await modelState.prepare(null);
  expect(registry.instances()).toHaveLength(0);
});

it("blocks old and new selections throughout a policy replacement", async () => {
  const { modelState, live, barrier, swaps } = setup();
  await modelState.prepare(initial); live(initial);
  let release!: () => void;
  barrier(new Promise<void>(resolve => { release = resolve; }));
  const next = { ...initial, models: { ...model, catalog: { ...model.catalog, openrouter: ["fixture/other"] } } };
  const replacing = modelState.prepare(next);
  expect(modelState.ready()).toBe(false);
  expect(modelState.policy.allows({ instanceId: "opencode", model: "fixture/model" })).toBe(false);
  release(); await replacing;
  expect(modelState.ready()).toBe(false);
  live(next);
  expect(modelState.ready()).toBe(true);
  expect(modelState.policy.allows({ instanceId: "opencode", model: "fixture/model" })).toBe(false);
  expect(modelState.policy.allows({ instanceId: "opencode", model: "fixture/other" })).toBe(true);
  expect(swaps()).toBe(2);
});

it("treats all-shadow and missing-grant policies as unconfigured", async () => {
  const { modelState, live } = setup([]);
  await modelState.prepare(initial); live(initial);
  expect(modelState.ready()).toBe(false);
  expect(modelState.policy.allows({ instanceId: "opencode", model: "fixture/model" })).toBe(false);
  const without = { ...initial, features: [] };
  live(without); await modelState.prepare(without);
  expect(modelState.policy.configs()).toEqual({});
});

const turn = { threadId: "fixture-thread", text: "Fixture turn", model: "fixture/model" };

it("only dispatches through the instance bearing the current credential, even for the same model", async () => {
  const fake = makeFakeDriver({ kind: "openai-compat" });
  const { modelState, registry, live } = setup([fake.driver]);
  await modelState.prepare(initial); live(initial);
  const old = registry.get("opencode")!;
  const next = { ...initial, models: { ...model, token: `omb_workspace_${"B".repeat(42)}A` } };
  await modelState.prepare(next); live(next);
  expect(registry.get("opencode")).not.toBe(old);
  await expect(registry.get("opencode")!.adapter.sendTurn(turn)).resolves.toEqual({ turnId: "fake-turn" });
  await expect(old.adapter.sendTurn(turn)).rejects.toThrow("No company models");
  await expect(old.snapshot()).resolves.toMatchObject({ authenticated: false });
});

it("keeps an unchanged instance usable when a different provider's catalog changes", async () => {
  const { modelState, registry, live } = setup([makeFakeDriver({ kind: "openai-compat" }).driver, makeFakeDriver({ kind: "codex" }).driver]);
  const first = { ...initial, models: { ...model, catalog: { ...model.catalog, openai: ["fixture-first"] } } };
  await modelState.prepare(first); live(first);
  const unchanged = registry.get("opencode")!, oldCodex = registry.get("codex")!;
  const next = { ...first, models: { ...model, catalog: { ...model.catalog, openai: ["fixture-second"] } } };
  await modelState.prepare(next); live(next);
  expect(registry.get("opencode")).toBe(unchanged);
  expect(registry.get("codex")).not.toBe(oldCodex);
  await expect(unchanged.adapter.sendTurn(turn)).resolves.toEqual({ turnId: "fake-turn" });
});

it("refuses a queued side job that retained the instance past lease expiry and disposal", async () => {
  const fake = makeFakeDriver({ kind: "openai-compat" });
  const create = fake.driver.create;
  const generateText = vi.fn(async () => "Fixture job");
  const { modelState, registry, live } = setup([{ ...fake.driver, create: async input => ({ ...await create(input), generateText }) }]);
  await modelState.prepare(initial); live(initial);
  const slots = createJobSlots(1);
  let release!: () => void;
  const blocker = slots.run(() => new Promise<void>(resolve => { release = resolve; }));
  await Promise.resolve();
  const jobs = createSideJobs({ slots, instance: id => registry.get(id),
    bot: () => ({ id: "fixture-bot", name: "Fixture", threadId: turn.threadId, modelSelection: { instanceId: "opencode", model: turn.model } }),
    refusal: () => modelState.ready() ? undefined : "Lease not active", helper: () => null,
    smallModels: { refused: () => new Set(), remember() {} }, assertWithinBudget() {}, book() {}, modelAllowed: modelState.policy.allows });
  const job = jobs.text("setup-suggestions", "fixture-bot")!;
  const queued = job.generateText("Fixture prompt");
  try {
    expect(slots.waiting).toBe(1);
    live(null); await modelState.prepare(null);
    expect(registry.get("opencode")).toBeNull();
    release();
    await expect(queued).rejects.toThrow("No company models");
    expect(generateText).not.toHaveBeenCalled();
  } finally { release(); await blocker; await queued.catch(() => {}); }
});

it("cancels a running background request when its provider is retired", async () => {
  const fake = makeFakeDriver({ kind: "openai-compat" });
  const create = fake.driver.create;
  let delegatedSignal: AbortSignal | undefined;
  const { modelState, registry, live } = setup([{ ...fake.driver, create: async input => ({ ...await create(input),
    generateText: async (_prompt, options) => {
      const signal = options!.signal!;
      delegatedSignal = signal;
      return new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  }) }]);
  await modelState.prepare(initial); live(initial);
  const caller = new AbortController();
  const running = registry.get("opencode")!.generateText!("Fixture prompt", { model: turn.model, signal: caller.signal });
  const settled = running.catch(() => {});
  try {
    expect(delegatedSignal?.aborted).toBe(false);
    live(null); await modelState.prepare(null);
    expect(delegatedSignal?.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    await expect(running).rejects.toThrow("No company models");
  } finally { caller.abort(); await settled; }
});
