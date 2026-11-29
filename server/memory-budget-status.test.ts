import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { CAPTURE_MARKER } from "./memory-capture.ts";
import { createMemoryUpkeep, MODEL_TIMEOUT_MS, type UpkeepDeps, type UpkeepEngine } from "./memory-upkeep.ts";
import { closeMessageDb } from "./message-db.ts";
import "./server-line-packs.ts";
import { assertWithinBudget, resetSpendCacheForTests } from "./spend.ts";
import { appendUsage } from "./usage-ledger.ts";
import { ensureWorkspace, readMemoryText, workspaceDir, writeMemoryFile, writeMemoryTopic, WORKSPACES_DIR } from "./workspace.ts";
import { join } from "node:path";

const now = new Date("2026-09-25T12:00:00.000Z");
const bot = { id: "budget-status", name: "Budget status" };
const turns = [{ person: "The synthetic project codename is Cedar.", bot: "Noted." }];
const notes = Array.from({ length: 5 }, (_, i) => `- 2026-09-01 · Synthetic project note ${i}\n`).join("");

async function spentLimit() {
  expect(await appendUsage(DATA_DIR, { at: now.toISOString(), botId: bot.id, botName: bot.name, threadId: "synthetic-cost", instanceId: "synthetic", driverKind: "openai-compat",
    model: "synthetic-model", input: 30, output: 5, costUsd: 0.01, costSource: "reported", trigger: { kind: "owner" } })).toBe(true);
  const guard = () => assertWithinBudget({ budgets: { monthlyUsd: 0.01 } }, DATA_DIR, now, true);
  expect(guard).toThrow(expect.objectContaining({ code: "spend_cap" }));
  return guard;
}

function upkeep(engine: UpkeepEngine, options: Partial<UpkeepDeps> = {}) {
  return createMemoryUpkeep({ bots: () => [bot], bot: id => id === bot.id ? bot : undefined, engine: () => engine, busy: () => false,
    addToAboutMe: () => 0, sourceLabel: () => "synthetic conversation", quietMs: () => 1_000, tidyHour: () => 3, now: () => now, ...options });
}

beforeEach(() => {
  closeMessageDb(); rmSync(DATA_DIR, { recursive: true, force: true }); rmSync(WORKSPACES_DIR, { recursive: true, force: true }); resetSpendCacheForTests();
  ensureWorkspace(bot.id);
});
afterEach(() => vi.useRealTimers());

describe("memory model refusal status", () => {
  it.each(["en", "zh"])("reports a real budget refusal without calling it a timeout (%s)", async language => {
    const guard = await spentLimit();
    const report = await upkeep({ generateText: async () => { guard(); return "[]"; } }, { language: () => language }).capture({ botId: bot.id, threadId: "conversation", turns });
    expect(report.added).toBe(0);
    expect(report.note).toMatch(language === "zh" ? /用量上限/ : /spend limit/i);
    expect(report.note).not.toMatch(/timed? out|answer|超时/i);
    expect(readMemoryText(join(workspaceDir(bot.id), "MEMORY.md"))).not.toContain("Cedar");
  });

  it("retains an organization budget refusal while cleaning expired notes and duplicates", async () => {
    const guard = await spentLimit();
    writeMemoryFile(bot.id, "- 2026-09-01 · Synthetic project note\n- 2026-09-01 · Synthetic project note\n- 2026-09-01 · Old appointment · until 2026-09-02\n");
    const report = await upkeep({ generateText: async () => { guard(); return "{}"; } }).tidy(bot.id);
    expect(report).toMatchObject({ expired: 1, duplicates: 1, contradictionsChecked: false });
    expect(report.note).toMatch(/spend limit/i);
    expect(report.note).not.toMatch(/time|answer/i);
  });

  it("keeps the budget cause when the contradiction helper is refused", async () => {
    const guard = await spentLimit();
    writeMemoryFile(bot.id, notes);
    const report = await upkeep({ generateText: async prompt => { if (prompt.includes("ORGANIZE step")) return '{"moves":[]}'; guard(); return '{"pairs":[]}'; } }).tidy(bot.id);
    expect(report.contradictionsChecked).toBe(false);
    expect(report.note).toMatch(/spend limit/i);
    expect(report.note).not.toMatch(/time|answer/i);
  });

  it("identifies a deferred topic check as budget limited", async () => {
    const guard = await spentLimit();
    writeMemoryFile(bot.id, "");
    writeMemoryTopic(bot.id, "project.md", "# Project\n- 2026-09-01 · Synthetic project phase one\n- 2026-09-02 · Synthetic project phase two\n");
    const report = await upkeep({ generateText: async () => { guard(); return '{"pairs":[]}'; } }).tidy(bot.id);
    expect(report).toMatchObject({ topicChecks: 1, topicsDeferred: 1, contradictionsChecked: false });
    expect(report.note).toMatch(/spend limit/i);
    expect(report.note).not.toMatch(/time|answer/i);
  });

  it("reports a dream budget refusal before retaining any learned fact", async () => {
    const guard = await spentLimit();
    const report = await upkeep({ generateText: async () => { guard(); return "{}"; } }, {
      conversations: () => ["one", "two"].map(threadId => ({ threadId, lines: [{ by: "person", text: "The synthetic project is ready." }] })),
    }).dream(bot.id);
    expect(report.learned).toEqual([]); expect(report.note).toMatch(/spend limit/i); expect(report.note).not.toMatch(/time|answer/i);
  });

  it("reserves timeout status for an actual expired model call", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = upkeep({ generateText: async () => new Promise<string>(() => {}) }).capture({ botId: bot.id, threadId: "conversation", turns });
    await vi.advanceTimersByTimeAsync(MODEL_TIMEOUT_MS);
    const report = await pending;
    expect(report.note).toMatch(/timed out/i); expect(report.note).not.toMatch(/spend limit/i);
  });

  it("does not label a provider failure as a timeout or leak its error text", async () => {
    const report = await upkeep({ generateText: async prompt => { expect(prompt).toContain(CAPTURE_MARKER); throw new Error("503 with private upstream response"); } }).capture({ botId: bot.id, threadId: "conversation", turns });
    expect(report.note).toMatch(/could not answer/i); expect(report.note).not.toMatch(/time|spend limit|private upstream/i);
  });

  it("does not infer a spend refusal from provider error wording", async () => {
    const report = await upkeep({ generateText: async () => { throw new Error("Provider failed with spend limit in its response"); } }).capture({ botId: bot.id, threadId: "conversation", turns });
    expect(report.note).toMatch(/could not answer/i); expect(report.note).not.toMatch(/time|spend limit/i);
  });

  it("reports a provider's explicit timeout without labeling it a budget refusal", async () => {
    const report = await upkeep({ generateText: async () => { throw new DOMException("private timeout detail", "TimeoutError"); } }).capture({ botId: bot.id, threadId: "conversation", turns });
    expect(report.note).toMatch(/timed out/i); expect(report.note).not.toMatch(/spend limit|private/i);
  });
});
