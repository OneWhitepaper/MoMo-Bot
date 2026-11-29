import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runControlOmb, verificationServerEnvironment } from "../control-omb.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { inspectRuntimeArtifact } from "./artifact-check.ts";
import { startNpmFixtureProcess } from "./npm-runtime-process.ts";

const model = "momo-budget-fixture-model";
const prices = { inputPerMillion: 10, outputPerMillion: 20, cachedInputPerMillion: 1 };
const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function until<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 25_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(75);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

test("self-hosted BYOK counts reported and estimated cost, lets in-flight work settle, and refuses new calls across restart", { timeout: 150_000 }, async t => {
  const candidate = resolve(process.env.MOMO_VERIFY_BYOK_CANDIDATE ?? "release/npm"), entry = join(candidate, "dist-server/index.js");
  const inventory = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
  const data = await mkdtemp(join(tmpdir(), "momo-byok-budget-"));
  const key = `fixture-${randomUUID()}`, marker = randomUUID();
  const tokens = { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } };
  const replies = new Map<number, ServerResponse>(), calls: number[] = [], unexpected: string[] = [];
  let child: ReturnType<typeof startNpmFixtureProcess> | undefined;
  const stops: Array<{ pid: number | null; code: number | null; signal: string | null }> = [];
  async function stop() {
    if (!child) return;
    await child.finish(10_000);
    child.checkCapture();
    assert.ok(child.receipt.exitObserved && child.receipt.closed && !child.receipt.timedOut, "Runtime stop was not confirmed");
    assert.ok(child.receipt.pid && (child.receipt.code === 0 || child.receipt.signal === "SIGTERM"));
    assert.throws(() => process.kill(child!.receipt.pid!, 0), { code: "ESRCH" });
    stops.push({ pid: child.receipt.pid, code: child.receipt.code, signal: child.receipt.signal });
    child = undefined;
  }
  const provider = createServer(async (req, res) => {
    try {
      if (req.url === "/v1/models" && req.method === "GET") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] })); return; }
      if (req.url !== "/v1/chat/completions" || req.method !== "POST") { res.writeHead(404).end(); return; }
      let body = "";
      for await (const bytes of req) { body += bytes; if (body.length > 2_000_000) throw new Error("Oversized fixture request"); }
      const { messages, model: named } = JSON.parse(body);
      const content = JSON.stringify(messages?.findLast((message: { role: string }) => message.role === "user")?.content) ?? "";
      const turn = [1, 2, 3].find(id => content.includes(`${marker}/${id}`));
      if (req.headers.authorization !== `Bearer ${key}` || named !== model || !turn || replies.has(turn) || calls.includes(turn)) {
        unexpected.push("unexpected model request"); res.writeHead(400).end(); return;
      }
      calls.push(turn);
      replies.set(turn, res);
    } catch { unexpected.push("invalid fixture request"); res.writeHead(400).end(); }
  });
  const release = (id: number, cost?: number) => {
    const res = replies.get(id);
    assert.ok(res);
    const chunk = { model, choices: [{ index: 0, delta: { content: `Budget fixture reply ${id}.` }, finish_reason: "stop" }] };
    const usage = { choices: [], usage: { ...tokens, ...(cost === undefined ? {} : { cost }) } };
    res.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`);
    replies.delete(id);
  };
  t.after(async () => {
    for (const res of replies.values()) res.destroy();
    provider.closeAllConnections();
    if (provider.listening) await new Promise<void>((yes, no) => provider.close(err => err ? no(err) : yes()));
    await stop();
    await rm(data, { recursive: true });
    t.diagnostic(JSON.stringify({ tree: inventory.treeSha256, runtime: inventory.files.find(file => file.path === "dist-server/index.js")?.sha256, calls, stops, dataRemoved: data }));
    assert.deepEqual(unexpected, []);
  });
  await new Promise<void>((yes, no) => provider.once("error", no).listen(0, "127.0.0.1", yes));
  const address = provider.address(); assert.ok(address && typeof address !== "string");
  const port = await freePortBlock([0, 1]), origin = `http://127.0.0.1:${port}`;
  await mkdir(join(data, "tmp"));
  await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", features: { smartSetupChoices: false, autoRecall: false },
    budgets: { monthlyUsd: 0.018 }, billing: { currency: "USD", prices: { [model]: prices } },
    instances: { byok: { driver: "openai-compat", displayName: "My synthetic provider", config: { url: `http://127.0.0.1:${address.port}/v1`, key, model, tools: false } } } }), { mode: 0o600 });
  const env = { ...verificationServerEnvironment({}, data, port), MOMO_PUBLIC_ORIGIN: origin, OMB_ENTERPRISE_DIR: join(data, "absent-extensions") };
  const api = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, redirect: "error", signal: AbortSignal.timeout(3000) });
  const control = (args: string[]) => runControlOmb([...args, "--url", origin]);
  const start = async () => {
    child = startNpmFixtureProcess(process.execPath, [entry], data, env);
    await until(async () => {
      assert.ok(!child!.receipt.exitObserved, child!.tail(900));
      const res = await api("/api/health").catch(() => undefined);
      if (!res?.ok) return;
      const info = await res.json(); assert.equal(info.app, "openmausbot"); assert.equal(info.pid, child!.receipt.pid);
      return true;
    }, "owned packaged server");
    assert.equal((await (await api("/api/capabilities")).json()).mode, "selfHosted");
  };
  await start();
  const bots: string[] = [], threads = new Map<string, string>();
  for (const name of ["BYOK reported", "BYOK estimated"]) {
    const created = await api("/api/bots", json({ name })); assert.equal(created.status, 201);
    const { bot } = await created.json() as { bot: { id: string; threadId: string } };
    const titled = await api(`/api/bots/${bot.id}/tasks/${bot.threadId}`, json({ title: name }, "PATCH")); assert.equal(titled.status, 200);
    await control(["set-model", "--bot", bot.id, "--instance", "byok", "--model", model]); bots.push(bot.id); threads.set(bot.id, bot.threadId);
  }
  const startTurn = async (id: number, bot: string) => {
    assert.equal((await api(`/api/bots/${bot}/messages`, json({ text: `Return receipt ${marker}/${id}.` }))).status, 202);
    await until(async () => { assert.deepEqual(unexpected, []); return replies.has(id) || undefined; }, `provider to receive turn ${id}`);
  };
  const wait = async (id: number, bot: string) => {
    await until(async () => {
      const res = await api(`/api/threads/${threads.get(bot)}/messages?limit=20`); assert.equal(res.status, 200);
      const { messages } = await res.json() as { messages: Array<{ role: string; kind: string; text?: string }> };
      return messages.some(message => message.role === "bot" && message.kind === "text" && message.text === `Budget fixture reply ${id}.`) &&
        (await usage()).total.turns === id || undefined;
    }, `reply and ledger row for turn ${id}`);
  };
  const usage = async () => (await api("/api/usage")).json();
  const refused = async () => {
    const res = await api(`/api/bots/${bots[0]}/messages`, json({ text: "This request must not reach my provider" }));
    assert.equal(res.status, 409); assert.equal((await res.json()).code, "spend_cap"); assert.deepEqual(calls, [1, 2]);
  };
  await startTurn(1, bots[0]!); await startTurn(2, bots[1]!);
  assert.equal((await usage()).total.turns, 0);
  release(1, 0.018); await wait(1, bots[0]!);
  assert.equal((await usage()).budget.spentUsd, 0.018, "Provider-reported cost must take precedence over the cached-token rate estimate");
  await refused();
  release(2); await wait(2, bots[1]!);
  const snapshot = await usage();
  assert.equal(snapshot.total.turns, 2); assert.ok(Math.abs(snapshot.budget.spentUsd - 0.0228) < 1e-9);
  assert.ok(Math.abs(snapshot.total.estimatedUsd - 0.0048) < 1e-9); assert.equal(snapshot.budget.exceeded, true);
  const marks = await readFile(join(data, "usage/alerts.json")); assert.equal(JSON.parse(marks.toString()).cap, true);
  await stop(); await start(); await refused();
  assert.deepEqual((await usage()).budget, snapshot.budget); assert.deepEqual(await readFile(join(data, "usage/alerts.json")), marks);
  assert.equal((await api("/api/config", json({ budgets: { monthlyUsd: 0.1 } }, "PUT"))).status, 200);
  await startTurn(3, bots[0]!); release(3, 0); await wait(3, bots[0]!);
  const raised = await usage(); assert.equal(raised.total.turns, 3); assert.equal(raised.budget.exceeded, false);
  assert.equal(raised.budget.spentUsd, snapshot.budget.spentUsd); assert.deepEqual(calls, [1, 2, 3]);
  assert.equal(createHash("sha256").update(await readFile(entry)).digest("hex"), inventory.files.find(file => file.path === "dist-server/index.js")?.sha256);
  t.diagnostic(JSON.stringify({ cap: 0.018, otherInFlight: true, reported: 0.018, estimated: snapshot.total.estimatedUsd,
    spentAfterBoth: snapshot.budget.spentUsd, blocked: [409, 409], raised: raised.budget.monthlyUsd, afterReportedZero: raised.budget.spentUsd }));
});
