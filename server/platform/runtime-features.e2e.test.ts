import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, type VerificationServer } from "../../scripts/control-omb.ts";
import { PRODUCT_NAME } from "../../shared/product-brand.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { readHandoffs } from "../testing/handoff-rows.ts";
import { launchRestartableServer } from "../testing/restartable-server.ts";
import { openSse } from "../testing/sse.ts";
import type { UsageSummary } from "../usage-ledger.ts";

let fixtures: VerificationServer[] = [];
let paths: string[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async (fixture) => {
    await fixture.close();
    console.info(JSON.stringify({ ...fixture.info, fixtureRemoved: !existsSync(fixture.info.dataDir) }));
  }));
  await Promise.all(paths.splice(0).map(removeTempDir));
});

async function launch(scripted = false) {
  const root = mkdtempSync(join(tmpdir(), "momo-runtime-web-"));
  paths.push(root);
  const staticDir = join(root, "dist");
  mkdirSync(staticDir);
  writeFileSync(join(staticDir, "index.html"), readFileSync(new URL("../../index.html", import.meta.url), "utf8"));
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted }, [], undefined, staticDir);
  fixtures.push(fixture);
  const api = (path: string, init?: RequestInit) => fetch(`${fixture.info.url}${path}`, init);
  const control = (args: string[]) => runControlOmb([...args, "--url", fixture.info.url]);
  return { ...fixture, api, control };
}

const publicHost = { headers: { "x-forwarded-host": "workspace.example.test", "x-forwarded-proto": "https" } };
const json = (body: unknown, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("standalone runtime features through an isolated server", () => {
  it("refreshes the public brand and HTML per workspace, safely falling back", async () => {
    const [a, b] = [await launch(), await launch()];
    const file = join(a.info.dataDir, "brand.json");
    for (const target of [a, b]) {
      expect(await (await target.api("/api/brand", publicHost)).json()).toMatchObject({ source: "default", brand: { name: PRODUCT_NAME } });
      expect(await (await target.api("/pair", publicHost)).text()).toContain(`<title>${PRODUCT_NAME}</title>`);
    }
    writeFileSync(file, JSON.stringify({ name: "Acme & <Ops>", favicon: "https://static.example.test/cat.png" }));
    expect(await (await a.api("/api/brand", publicHost)).json()).toMatchObject({ source: "file", brand: { name: "Acme & <Ops>" } });
    expect(await (await a.api("/pair", publicHost)).text()).toContain("<title>Acme &amp; &lt;Ops&gt;</title>");
    expect(await (await a.api("/api/capabilities")).json()).toMatchObject({ features: { branding: { available: true, active: true } } });
    expect(await (await b.api("/api/brand", publicHost)).json()).toMatchObject({ source: "default", brand: { name: PRODUCT_NAME } });
    writeFileSync(file, JSON.stringify({ name: "Acme refreshed" }));
    expect(await (await a.api("/", publicHost)).text()).toContain("<title>Acme refreshed</title>");
    writeFileSync(file, JSON.stringify({ name: "invalid", accent: "red" }));
    expect(await (await a.api("/api/brand", publicHost)).json()).toMatchObject({ source: "default", brand: { name: PRODUCT_NAME } });
    expect(await (await a.api("/pair", publicHost)).text()).toContain(`<title>${PRODUCT_NAME}</title>`);
    expect(await (await a.api("/api/capabilities")).json()).toMatchObject({ features: { branding: { available: true, active: false } } });
    console.info(JSON.stringify({ brandEvidence: { a: a.info.url, b: b.info.url, default: PRODUCT_NAME, refreshed: "Acme refreshed", invalid: PRODUCT_NAME } }));
  }, 100_000);

  it("exposes product support without granting member write access, and prices reported turns by driver and model", async () => {
    const session = await launch(), { api, control } = session;
    const before = await (await api("/api/capabilities")).json();
    expect(before).toEqual({ mode: "local", source: "local", revision: 0, features: {
      branding: { available: true, active: false, reason: "unconfigured" }, budgets: { available: true, active: false, reason: "unconfigured" },
      pricing: { available: true, active: false, reason: "unconfigured" }, hostedAccess: { available: false, active: false, reason: "unavailable" },
      managedModels: { available: false, active: false, reason: "unavailable" }, fleet: { available: false, active: false, reason: "unavailable" },
    } });
    expect(await (await api("/api/edition")).json()).toEqual({ edition: "oss", features: [] });
    expect((await api("/api/health/hosted")).status).toBe(503);
    expect((await api("/api/fleet")).status).toBe(503);
    expect((await api("/api/capabilities", publicHost)).status).toBe(403);
    const { code } = await (await api("/api/auth/pairing", json({ scopes: ["client"] }))).json() as { code: string };
    const { token } = await (await api("/api/auth/pair", json({ code }))).json() as { token: string };
    const auth = { authorization: `Bearer ${token}` };
    expect(await (await api("/api/capabilities", { headers: auth })).json()).toEqual(before);
    const budgetChange = json({ budgets: { monthlyUsd: 0.015, warnAtPercent: 50 } }, "PUT");
    expect((await api("/api/config", { ...budgetChange, headers: { ...budgetChange.headers, ...auth } })).status).toBe(403);
    expect((await api("/api/config", budgetChange)).status).toBe(200);
    const { bot } = await control(["new-bot", "--name", "=Pricing fixture"]) as { bot: { id: string; threadId: string } };
    const waits: unknown[] = [];
    for (const text of ["first paid turn", "second paid turn"]) {
      expect((await api(`/api/bots/${bot.id}/messages`, json({ text }))).status).toBe(202);
      waits.push(await control(["wait", "--bot", bot.id, "--timeout", "30"]));
      expect(waits.at(-1)).toMatchObject({ status: "settled" });
    }
    const messages = await control(["messages", "--bot", bot.id, "--limit", "12"]);
    const denied = await api(`/api/bots/${bot.id}/messages`, json({ text: "blocked turn" }));
    expect(denied.status).toBe(409);
    const refusal = await denied.json();
    expect(refusal).toMatchObject({ code: "spend_cap" });
    const baseline = await (await api("/api/usage?groupBy=model")).json() as UsageSummary;
    expect(baseline.total.billableUsd).toBeNull();
    expect(baseline.groups).toHaveLength(1);
    const group = baseline.groups[0]!;
    const driverModel = group.key.slice("model:".length);
    expect(driverModel).toBe(`claudeAgent/${group.label}`);
    const rates = { inputPerMillion: 2, outputPerMillion: 4, cachedInputPerMillion: 1 };
    expect((await api("/api/config", json({ billing: { currency: "USD", prices: { [driverModel]: rates,
      [group.label]: { inputPerMillion: 90, outputPerMillion: 90 }, default: { inputPerMillion: 99, outputPerMillion: 99 } } } }, "PUT"))).status).toBe(200);
    const after = await (await api("/api/capabilities")).json();
    expect(after).toMatchObject({ features: { budgets: { active: true }, pricing: { active: true } } });
    expect(await (await api("/api/config")).json()).toMatchObject({ runtimeCapabilities: after });
    const priced = await (await api("/api/usage?groupBy=model")).json() as UsageSummary & { budget: unknown };
    expect(priced.budget).toMatchObject({ monthlyUsd: 0.015, exceeded: true, spentUsd: 0.02 });
    const { input, output, cachedInput } = priced.total;
    expect(cachedInput).toBeGreaterThan(0);
    const expected = (2 * (input - cachedInput) + cachedInput + 4 * output) / 1_000_000;
    expect(priced.total.billableUsd).toBeCloseTo(expected, 9);
    expect(priced.groups[0]?.billableUsd).toBeCloseTo(expected, 9);
    const csv = await (await api("/api/usage.csv")).text();
    expect(csv.split("\n")[0]).toContain("billable_usd");
    expect(csv).toContain("'=Pricing fixture");
    console.info(JSON.stringify({ budgetEvidence: { waits, messages, refusal, total: priced.total, csv } }));
  }, 140_000);

  it("refuses a queued direct teammate request when the recipient's in-flight turn reaches the cap", async () => {
    const { api, control, info } = await launch(true);
    const { bots } = await (await api("/api/bots")).json() as { bots: Array<{ id: string; chiefOfStaff?: boolean }> };
    for (const bot of bots.filter((bot) => bot.chiefOfStaff)) {
      expect((await api(`/api/bots/${bot.id}`, json({ chiefOfStaff: false }, "PATCH"))).status).toBe(200);
    }
    const { bot: sender } = await control(["new-bot", "--name", "Cap sender", "--section", "Engineering"]) as { bot: { id: string } };
    const { bot: receiver } = await control(["new-bot", "--name", "Cap receiver", "--section", "Engineering"]) as { bot: { id: string } };
    const monthlyUsd = 0.0001;
    expect((await api("/api/config", json({ threads: { maxConcurrentPerBot: 1 }, budgets: { monthlyUsd } }, "PUT"))).status).toBe(200);
    const gateFile = join(info.dataDir, "release-receiver");
    const readyFile = join(info.dataDir, "receiver-started");
    writeFileSync(join(info.dataDir, "room-plan.json"), JSON.stringify({
      [receiver.id]: { turns: [{ gateFile, readyFile, reply: "In-flight work settled" }] },
      [sender.id]: { turns: [{ steps: [{ arguments: { bot_ids: [receiver.id], thread: "new", reply: "none",
        message: "Check the fixture report", request_key: "check-fixture" } }], reply: "Sent the report check" }] },
    }));
    const handoff = () => readHandoffs(info.dataDir).find((node) => node.botId === receiver.id && node.parentId);
    try {
      await control(["send", "--bot", receiver.id, "--text", "Finish the in-flight work"]);
      await expect.poll(() => existsSync(readyFile), { timeout: 20_000 }).toBe(true);
      await control(["send", "--bot", sender.id, "--text", "Hand off the report check"]);
      await expect.poll(() => handoff()?.status, { timeout: 15_000 }).toBe("queued");
      const senderWait = await control(["wait", "--bot", sender.id, "--timeout", "30"]);
      expect(senderWait).toMatchObject({ status: "settled" });
      const admitted = await (await api("/api/usage")).json() as { budget: { spentUsd: number } };
      expect(admitted).toMatchObject({ total: { turns: 1 }, budget: { monthlyUsd, exceeded: false } });
      expect(admitted.budget.spentUsd).toBeGreaterThan(0);
      writeFileSync(gateFile, "go");
      const receiverWait = await control(["wait", "--bot", receiver.id, "--timeout", "30"]);
      expect(receiverWait).toMatchObject({ status: "settled" });
      await expect.poll(handoff, { timeout: 15_000 }).toMatchObject({
        status: "failed", result: expect.stringMatching(/monthly spend limit/i),
      });
      const capped = await (await api("/api/usage")).json();
      expect(capped).toMatchObject({ total: { turns: 2 }, budget: { monthlyUsd, exceeded: true } });
      const senderMessages = await control(["messages", "--bot", sender.id, "--limit", "10"]);
      const receiverMessages = await control(["messages", "--bot", receiver.id, "--limit", "10"]);
      console.info(JSON.stringify({ handoffEvidence: { senderWait, receiverWait, senderMessages, receiverMessages, handoff: handoff(), admitted, capped } }));
    } finally {
      writeFileSync(gateFile, "go");
    }
  }, 100_000);

  it("refuses a scheduled turn and a webhook at the persisted cap across a process restart", async () => {
    const fixture = await launchRestartableServer();
    const api = (path: string, init?: RequestInit) => fetch(`${fixture.url}${path}`, init);
    const control = (args: string[]) => runControlOmb([...args, "--url", fixture.url]);
    const spendFrames = (frames: any[]) => frames.filter((frame) => frame.kind === "notify" && frame.notification?.kind === "spend");
    try {
      const { bot } = await control(["new-bot", "--name", "Automation cap fixture"]) as { bot: { id: string } };
      expect((await api("/api/config", json({ budgets: { monthlyUsd: 0.015, warnAtPercent: 50 } }, "PUT"))).status).toBe(200);
      const stream = await openSse(`${fixture.url}/api/events`);
      const waits: unknown[] = [];
      try {
        for (const text of ["one", "two"]) {
          expect((await api(`/api/bots/${bot.id}/messages`, json({ text }))).status).toBe(202);
          waits.push(await control(["wait", "--bot", bot.id, "--timeout", "30"]));
          expect(waits.at(-1)).toMatchObject({ status: "settled" });
        }
        await stream.until((frame) => frame.kind === "notify" && frame.notification?.title === "Monthly spend limit reached", 15_000);
        expect(spendFrames(stream.frames)).toHaveLength(2);
      } finally { stream.close(); }
      const alertsFile = join(fixture.dataDir, "usage", "alerts.json");
      const alertBytes = readFileSync(alertsFile, "utf8");
      expect(JSON.parse(alertBytes)).toMatchObject({ monthlyUsd: 0.015, warn: true, cap: true });

      await fixture.stop();
      await fixture.start();
      const resumed = await (await api("/api/usage")).json();
      expect(resumed).toMatchObject({ budget: { monthlyUsd: 0.015, spentUsd: 0.02, exceeded: true }, total: { turns: 2 } });
      const afterRestart = await openSse(`${fixture.url}/api/events`);
      try {
        const created = await api("/api/routines", json({ name: "Capped schedule", prompt: "Never dispatch this", botId: bot.id,
          schedule: { type: "once", at: Date.now() + 1_500 } }));
        expect(created.status).toBe(201);
        const { routine } = await created.json() as { routine: { id: string } };
        const hook = await api("/api/webhooks", json({ name: "Capped inbound", prompt: "Never dispatch this either", botId: bot.id }));
        expect(hook.status).toBe(201);
        const { credential } = await hook.json() as { credential: { url: string } };
        expect(new URL(credential.url).origin).toBe(fixture.hooksUrl);
        const hookResult = await fetch(credential.url, json({ fixture: true }));
        const hookBody = await hookResult.json();
        const scheduled = async () => {
          const { runs } = await (await api("/api/routines")).json() as { runs: Array<{ routineId: string; status: string; error?: string }> };
          return runs.find((run) => run.routineId === routine.id);
        };
        await expect.poll(scheduled, { timeout: 15_000 }).toMatchObject({ triggerSource: "schedule", status: "failed", error: expect.stringContaining("monthly spend limit") });
        expect(await (await api("/api/usage")).json()).toMatchObject({ total: { turns: 2 } });
        expect(readFileSync(alertsFile, "utf8")).toBe(alertBytes);
        expect(spendFrames(afterRestart.frames)).toEqual([]);
        console.info(JSON.stringify({ restartEvidence: { url: fixture.url, logPath: fixture.logPath, waits, alert: JSON.parse(alertBytes), resumed, scheduled: await scheduled(), webhook: { status: hookResult.status, body: hookBody } } }));
        expect(hookResult.status).toBe(409);
        expect(hookBody).toMatchObject({ code: "spend_cap" });
      } finally { afterRestart.close(); }
    } finally {
      await fixture.close();
      console.info(JSON.stringify({ url: fixture.url, logPath: fixture.logPath, fixtureRemoved: !existsSync(fixture.dataDir) }));
    }
  }, 90_000);
});
