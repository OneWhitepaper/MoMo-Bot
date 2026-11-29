import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { freePortBlock } from "../../server/testing/ports.ts";
import { runControlOmb, verificationServerEnvironment } from "../control-omb.ts";
import { inspectRuntimeArtifact } from "./artifact-check.ts";
import { startNpmFixtureProcess } from "./npm-runtime-process.ts";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const model = "momo-restore-fixture";
type Side = "source" | "destination";

async function poll<T>(read: () => Promise<T | undefined>, label: string) {
  const until = Date.now() + 20_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(60);
  } while (Date.now() < until);
  throw new Error(`Timed out waiting for ${label}`);
}

function workspace(side: Side, base: string, port: number, entry: string) {
  const home = join(base, `${side}-home`), data = join(base, `${side}-data`), origin = `http://127.0.0.1:${port}`;
  const exits: number[] = [];
  let child: ReturnType<typeof startNpmFixtureProcess> | undefined;
  const fetchAt = (route: string, init?: RequestInit) => fetch(origin + route, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
  return { data, origin, exits,
    async prepare(config: object, brand: object) {
      await mkdir(join(home, "tmp"), { recursive: true, mode: 0o700 });
      await mkdir(data, { mode: 0o700 });
      for (const [file, content] of [["config.json", config], ["brand.json", brand]] as const) await writeFile(join(data, file), JSON.stringify(content), { mode: 0o600 });
    },
    async start() {
      assert.equal(child, undefined);
      child = startNpmFixtureProcess(process.execPath, [entry], home, { ...verificationServerEnvironment({}, home, port), OMB_DATA_DIR: data, MOMO_PUBLIC_ORIGIN: origin, OMB_ENTERPRISE_DIR: join(home, "absent-extensions") });
      await poll(async () => {
        assert.ok(!child!.receipt.exitObserved, child!.tail(1000));
        const res = await fetchAt("/api/health").catch(() => undefined);
        if (!res?.ok) return;
        const info = await res.json(); assert.equal(info.app, "openmausbot"); assert.equal(info.pid, child!.receipt.pid);
        return true;
      }, `${side} packaged runtime`);
    },
    async stop() {
      if (!child) return;
      await child.finish(10_000); child.checkCapture();
      assert.ok(child.receipt.closed && child.receipt.exitObserved && !child.receipt.timedOut);
      assert.ok(child.receipt.pid && (child.receipt.code === 0 || child.receipt.signal === "SIGTERM"));
      const pid = child.receipt.pid; assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      exits.push(pid); child = undefined;
    },
    async api(route: string, expected = 200, init?: RequestInit) {
      const res = await fetchAt(route, init);
      assert.equal(res.status, expected, `Unexpected ${side} status at ${route}`); return res;
    },
  };
}

test("packaged workspace backup restores the ledger, budget, brand and chat, then uses the destination model connection", { timeout: 140_000 }, async t => {
  const candidate = resolve(process.env.MOMO_VERIFY_RESTORE_CANDIDATE ?? "release/npm");
  const inventory = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
  const pinned = process.env.MOMO_VERIFY_RESTORE_TREE;
  if (pinned) assert.equal(inventory.treeSha256, pinned, "Unexpected package tree");
  const entry = join(candidate, "dist-server/index.js"), base = await realpath(await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "momo-r5w-")));
  const identities = { source: randomUUID(), destination: randomUUID() }, tag = randomUUID(), password = randomUUID();
  const calls: Side[] = [], unexpected: string[] = [];
  const provider = createServer(async (req, res) => {
    try {
      const side = (Object.keys(identities) as Side[]).find(name => req.url?.startsWith(`/${name}/v1/`));
      if (!side) { res.writeHead(404).end(); return; }
      if (req.url === `/${side}/v1/models` && req.method === "GET") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] })); return; }
      assert.equal(req.method, "POST"); assert.equal(req.url, `/${side}/v1/chat/completions`);
      assert.ok(req.headers.authorization === `Bearer ${identities[side]}`, "Wrong fixture connection");
      let body = ""; for await (const chunk of req) { body += chunk; assert.ok(body.length <= 2_000_000); }
      const prompt = JSON.parse(body); assert.equal(prompt.model, model);
      assert.ok(JSON.stringify(prompt.messages.findLast((m: { role: string }) => m.role === "user").content).includes(`request ${side} ${tag}`));
      assert.deepEqual(calls, side === "source" ? [] : ["source"]); calls.push(side);
      const chunk = { model, choices: [{ index: 0, delta: { content: `receipt ${side} ${tag}` }, finish_reason: "stop" }] };
      const usage = { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, cost: side === "source" ? 0.02 : 0.03 } };
      res.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`);
    } catch { unexpected.push("unexpected provider request"); res.writeHead(400).end(); }
  });
  const workspaces: ReturnType<typeof workspace>[] = [];
  t.after(async () => {
    const failures: unknown[] = [];
    for (const instance of workspaces) try { await instance.stop(); } catch (error) { failures.push(error); }
    if (provider.listening) {
      const closed = new Promise<void>((yes, no) => provider.close(error => error ? no(error) : yes()));
      provider.closeAllConnections(); await closed;
    }
    assert.equal(failures.length, 0, `Runtime cleanup unconfirmed; retained ${base}`);
    await rm(base, { recursive: true }); await assert.rejects(access(base), { code: "ENOENT" });
    t.diagnostic(JSON.stringify({ tree: inventory.treeSha256, exits: workspaces.flatMap(w => w.exits), calls, removed: base }));
    assert.deepEqual(unexpected, []);
  });
  await new Promise<void>((yes, no) => provider.once("error", no).listen(0, "127.0.0.1", yes));
  const address = provider.address(); assert.ok(address && typeof address !== "string");
  const port = await freePortBlock([0, 1, 2, 3]);
  const source = workspace("source", base, port, entry), target = workspace("destination", base, port + 2, entry); workspaces.push(source, target);
  const sourceBrand = { name: "MoMo Restore A", accent: "#9366cc" }, destBrand = { name: "MoMo Restore B", accent: "#336699" };
  for (const [name, w, brand] of [["source", source, sourceBrand], ["destination", target, destBrand]] as const) {
    const src = name === "source";
    await w.prepare({ language: "en", features: { smartSetupChoices: false, autoRecall: false }, budgets: { monthlyUsd: src ? 0.02 : 7 },
      billing: { currency: "USD", prices: { default: { inputPerMillion: src ? 2 : 20, outputPerMillion: src ? 4 : 40 } } },
      instances: { fixture: { driver: "openai-compat", displayName: name, config: { url: `http://127.0.0.1:${address.port}/${name}/v1`, key: identities[name], model, tools: false } } } }, brand);
    await w.start();
  }
  const assertBrand = async (w: typeof source, name: string) => { const data = await (await w.api("/api/brand")).json(); assert.equal(data.brand.name, name); };
  await assertBrand(source, sourceBrand.name); await assertBrand(target, destBrand.name);
  const { bot } = await (await source.api("/api/bots", 201, json({ name: "Archive chat" }))).json();
  await source.api(`/api/bots/${bot.id}/tasks/${bot.threadId}`, 200, json({ title: "Archive chat" }, "PATCH"));
  await runControlOmb(["set-model", "--bot", bot.id, "--instance", "fixture", "--model", model, "--url", source.origin]);
  const destBot = (await (await target.api("/api/bots", 201, json({ name: "Previous destination" }))).json()).bot;
  const outgoing = `/api/bots/${bot.id}/messages`, history = `/api/threads/${bot.threadId}/messages?limit=40`;
  const usage = async (w: typeof source) => (await w.api("/api/usage")).json();
  const send = async (w: typeof source, side: Side, turns: number) => {
    await w.api(outgoing, 202, json({ text: `request ${side} ${tag}` }));
    return poll(async () => {
      assert.deepEqual(unexpected, []); const report = await usage(w);
      const { messages } = await (await w.api(history)).json();
      return report.total.turns === turns && messages.some((m: { role: string; text?: string }) => m.role === "bot" && m.text === `receipt ${side} ${tag}`) ? report : undefined;
    }, `${side} reply and settled ledger`);
  };
  const refuse = async (w: typeof source) => assert.equal((await (await w.api(outgoing, 409, json({ text: "blocked before model call" }))).json()).code, "spend_cap");
  const first = await send(source, "source", 1); assert.equal(first.budget.spentUsd, 0.02); assert.equal(first.total.costUsd, 0.02); assert.equal(first.budget.exceeded, true);
  assert.ok(Math.abs(first.total.billableUsd - 0.00028) < 1e-12); await refuse(source);
  assert.equal((await usage(target)).budget.monthlyUsd, 7);
  const oldChat = (await (await source.api(history)).json()).messages.filter((m: { role: string; text?: string }) => (m.role === "user" && m.text === `request source ${tag}`) || (m.role === "bot" && m.text === `receipt source ${tag}`));
  assert.equal(oldChat.length, 2);
  const firstCsv = await (await source.api("/api/usage.csv")).text();
  const alerts = await readFile(join(source.data, "usage/alerts.json")); assert.equal(JSON.parse(alerts.toString()).cap, true);
  const backup = "/api/workspace-backup";
  const archive = await (await source.api(`${backup}/export`, 200, json({ password }))).json();
  const bytes = await (await source.api(`${backup}/download/${archive.id}`)).arrayBuffer(); assert.equal(bytes.byteLength, archive.bytes);
  const uploaded = await (await target.api(`${backup}/upload`, 200, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: bytes })).json();
  const preview = await (await target.api(`${backup}/preview`, 200, json({ id: uploaded.id, password }))).json();
  await assertBrand(target, destBrand.name);
  const staged = JSON.parse(await readFile(join(target.data, ".backups", preview.id, "staged/data/config.json"), "utf8")); assert.ok(!Object.hasOwn(staged, "instances"));
  const planned = await (await target.api(`${backup}/restore`, 200, json({ id: preview.id, confirmation: "REPLACE" }))).json(); assert.equal(planned.restartRequired, true);
  await target.api("/api/bots", 503, json({ name: "During replacement" }));
  await target.stop(); await target.start();
  const status = await (await target.api(`${backup}/status`)).json(); assert.equal(status.lastRestoreId, preview.id);
  const safety = join(target.data, ".backups", `safety-${preview.id}`); assert.equal(status.safetyCopyPath, safety);
  const old = JSON.parse(await readFile(join(safety, "data/brand.json"), "utf8")); assert.deepEqual(old, destBrand);
  const restoredBots = (await (await target.api("/api/bots")).json()).bots.map((b: { id: string }) => b.id); assert.ok(restoredBots.includes(bot.id) && !restoredBots.includes(destBot.id));
  const restoredChat = (await (await target.api(history)).json()).messages;
  for (const m of oldChat) assert.equal(restoredChat.find((row: { id: string }) => row.id === m.id)?.text, m.text);
  await assertBrand(target, sourceBrand.name);
  const restored = await usage(target); assert.deepEqual(restored.total, first.total); assert.deepEqual(restored.budget, first.budget);
  assert.equal(await (await target.api("/api/usage.csv")).text(), firstCsv); assert.deepEqual(await readFile(join(target.data, "usage/alerts.json")), alerts);
  await refuse(target); assert.deepEqual(calls, ["source"]);
  await target.api("/api/config", 200, json({ budgets: { monthlyUsd: 0.1 } }, "PUT"));
  const next = await send(target, "destination", 2); assert.ok(Math.abs(next.budget.spentUsd - 0.05) < 1e-12); assert.ok(Math.abs(next.total.billableUsd - 0.00056) < 1e-12);
  assert.deepEqual((await usage(source)).budget, first.budget); assert.deepEqual(calls, ["source", "destination"]);
  t.diagnostic(JSON.stringify({ archiveSha256: sha(Buffer.from(bytes)), archiveBytes: bytes.byteLength, csvSha256: sha(firstCsv), restoredCost: restored.total.costUsd, restoredSellingEstimate: restored.total.billableUsd, afterNewCall: next.total.costUsd, blockedStatus: 409, safetyCopyChecked: true }));
});
