import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { freePortBlock } from "../../server/testing/ports.ts";
import { verificationServerEnvironment } from "../control-omb.ts";
import { inspectRuntimeArtifact } from "./artifact-check.ts";
import { startNpmFixtureProcess } from "./npm-runtime-process.ts";

const backup = "/api/workspace-backup";
const sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const post = (value: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });

async function portClosed(port: number): Promise<void> {
  await new Promise<void>((yes, no) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.setTimeout(1_000);
    socket.once("connect", () => { socket.destroy(); no(new Error(`Fixture port ${port} is still listening`)); });
    socket.once("timeout", () => { socket.destroy(); no(new Error(`Fixture port ${port} did not refuse the connection`)); });
    socket.once("error", (error: NodeJS.ErrnoException) => { if (error.code === "ECONNREFUSED") yes(); else no(error); });
  });
}

test("abandoning a packaged workspace preview survives restart and permits a fresh retry of the same backup", { timeout: 100_000 }, async t => {
  const candidate = process.env.MOMO_VERIFY_RESTORE_RETRY_CANDIDATE;
  const tree = process.env.MOMO_VERIFY_RESTORE_RETRY_TREE;
  assert.ok(candidate && isAbsolute(candidate) && resolve(candidate) === candidate, "An absolute npm candidate is required");
  assert.match(tree ?? "", /^[a-f0-9]{64}$/u);
  const inventory = await inspectRuntimeArtifact({ kind: "npm", directory: candidate });
  assert.equal(inventory.treeSha256, tree);
  const root = await realpath(await mkdtemp(join(tmpdir(), "momo-restore-retry-")));
  const entry = join(candidate, "dist-server/index.js");
  const password = randomUUID(), wrongPassword = randomUUID(), model = "restore-retry-fixture";
  const exited: Array<{ pid: number; ports: number[]; code: number }> = [];
  const providerChecks: string[] = [], unexpectedProviderRequests: string[] = [];
  const provider = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/version") {
      providerChecks.push("non-Ollama version probe");
      res.writeHead(404).end();
      return;
    }
    unexpectedProviderRequests.push(`${req.method ?? "unknown"} ${req.url ?? "unknown"}`);
    res.writeHead(404).end();
  });
  const owned: Array<ReturnType<typeof workspace>> = [];
  let providerPort: number | undefined;
  t.after(async () => {
    const stops = await Promise.allSettled(owned.map(w => w.stop()));
    if (provider.listening) {
      const closed = new Promise<void>((yes, no) => provider.close(error => error ? no(error) : yes()));
      provider.closeAllConnections();
      await closed;
    }
    if (providerPort !== undefined) await portClosed(providerPort);
    const failures = stops.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length > 0) throw new AggregateError(failures, `Unconfirmed shutdown; fixture kept at ${root}`);
    await rm(root, { recursive: true });
    await assert.rejects(access(root), { code: "ENOENT" });
    t.diagnostic(JSON.stringify({ exited, providerPort, providerChecks, fixtureRemoved: root }));
    assert.deepEqual(unexpectedProviderRequests, []);
  });
  await new Promise<void>((yes, no) => provider.once("error", no).listen(0, "127.0.0.1", yes));
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  providerPort = address.port;

  function workspace(side: "source" | "destination", port: number) {
    const home = join(root, side, "home"), data = join(root, side, "data");
    const origin = `http://127.0.0.1:${port}`;
    const name = side === "source" ? "Source fixture" : "Destination fixture";
    let child: ReturnType<typeof startNpmFixtureProcess> | undefined;
    const fetchAt = (path: string, init?: RequestInit, timeout = 15_000) => fetch(origin + path, { ...init, redirect: "error", signal: AbortSignal.timeout(timeout) });
    async function api(path: string, expected = 200, init?: RequestInit) {
      const response = await fetchAt(path, init);
      assert.equal(response.status, expected, `${side}: ${path}`);
      return response;
    }
    return {
      data, name, api,
      async seed() {
        await mkdir(join(home, "tmp"), { recursive: true, mode: 0o700 });
        await mkdir(data, { mode: 0o700 });
        await writeFile(join(data, "brand.json"), JSON.stringify({ name }), { mode: 0o600, flag: "wx" });
        await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", features: { smartSetupChoices: false, autoRecall: false },
          instances: { retry: { driver: "openai-compat", config: { url: `http://127.0.0.1:${providerPort}/v1`, key: randomUUID(), model, tools: false } } },
        }), { mode: 0o600, flag: "wx" });
      },
      async start() {
        assert.equal(child, undefined);
        child = startNpmFixtureProcess(process.execPath, [entry], home, { ...verificationServerEnvironment({}, home, port), OMB_DATA_DIR: data, MOMO_PUBLIC_ORIGIN: origin, OMB_ENTERPRISE_DIR: join(home, "absent-extensions") });
        const ownedChild = child, deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          assert.equal(ownedChild.receipt.exitObserved, false, ownedChild.tail(500));
          const response = await fetchAt("/api/health", undefined, 1_000).catch(() => undefined);
          if (response?.ok) {
            const health = await response.json();
            assert.equal(health.app, "openmausbot");
            assert.equal(health.pid, ownedChild.receipt.pid);
            return health.pid as number;
          }
          await delay(50);
        }
        throw new Error(`${side} runtime did not pass its PID health check`);
      },
      async stop() {
        if (!child) return;
        await child.finish(10_000);
        child.checkExit(`${side} normal shutdown`);
        const { pid, code, signalsSent } = child.receipt;
        assert.ok(pid);
        assert.equal(code, 0);
        assert.deepEqual(signalsSent, ["SIGTERM"]);
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        await Promise.all([portClosed(port), portClosed(port + 1)]);
        exited.push({ pid, ports: [port, port + 1], code });
        child = undefined;
      },
    };
  }
  const port = await freePortBlock([0, 1, 2, 3]);
  const source = workspace("source", port), target = workspace("destination", port + 2);
  owned.push(source, target);
  for (const w of owned) { await w.seed(); await w.start(); }
  type Bot = { id: string; threadId: string; name: string };
  async function snapshot(w: typeof source) {
    const [{ bots }, { brand }, botBytes, brandBytes] = await Promise.all([
      w.api("/api/bots").then(r => r.json()), w.api("/api/brand").then(r => r.json()),
      readFile(join(w.data, "bots.json")), readFile(join(w.data, "brand.json")),
    ]);
    return { bots: (bots as Bot[]).map(({ id, threadId, name }) => ({ id, threadId, name })), brand: brand.name as string, botsSha256: sha(botBytes), brandSha256: sha(brandBytes) };
  }
  async function noRestoreRecorded() {
    const status = await target.api(`${backup}/status`).then(r => r.json());
    assert.equal(status.busy, false);
    assert.equal(status.pendingRestore, false);
    assert.equal(status.lastRestoreId, null);
    assert.equal(status.safetyCopyPath, null);
    await Promise.all(["pending-restore.json", "restore-journal.json", "last-restore.json"].map(name => assert.rejects(access(join(target.data, ".backups", name)), { code: "ENOENT" })));
  }
  for (const w of owned) await w.api("/api/bots", 201, post({ name: w.name }));
  const original = await snapshot(source), before = await snapshot(target);
  assert.equal(original.brand, source.name);
  assert.equal(before.brand, target.name);
  assert.ok(original.bots.some(bot => bot.name === source.name));
  assert.ok(before.bots.some(bot => bot.name === target.name));
  const exported = await source.api(`${backup}/export`, 200, post({ password })).then(r => r.json());
  const bytes = await source.api(`${backup}/download/${exported.id}`).then(r => r.arrayBuffer());
  assert.equal(bytes.byteLength, exported.bytes);
  const archiveSha256 = sha(Buffer.from(bytes));
  const uploads: string[] = [], stages: string[] = [];
  async function upload() {
    assert.equal(sha(Buffer.from(bytes)), archiveSha256);
    const upload = await target.api(`${backup}/upload`, 200, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: bytes }).then(r => r.json());
    assert.ok(!uploads.includes(upload.id)); uploads.push(upload.id);
    return upload.id as string;
  }
  async function preview(id: string) {
    const stage = await target.api(`${backup}/preview`, 200, post({ id, password })).then(r => r.json());
    assert.notEqual(stage.id, id);
    assert.ok(!stages.includes(stage.id)); stages.push(stage.id);
    assert.equal(stage.summary.bots, original.bots.length);
    await noRestoreRecorded();
    return stage.id as string;
  }

  const uploadId = await upload();
  const refused = await target.api(`${backup}/preview`, 400, post({ id: uploadId, password: wrongPassword }));
  assert.match((await refused.json()).error, /password is incorrect/u);
  await noRestoreRecorded();
  assert.deepEqual(await snapshot(target), before);
  await preview(uploadId);
  assert.deepEqual(await snapshot(target), before);

  await target.stop();
  const reopenedPid = await target.start();
  assert.notEqual(reopenedPid, exited.at(-1)?.pid);
  await noRestoreRecorded();
  assert.deepEqual(await snapshot(target), before);
  const { bot: newBot } = await target.api("/api/bots", 201, post({ name: "Destination post-restart fixture" })).then(r => r.json());
  const afterWrite = await snapshot(target);
  assert.ok(afterWrite.bots.some(bot => bot.id === newBot.id));
  assert.equal(afterWrite.brand, before.brand);
  const retryId = await preview(await upload());
  assert.deepEqual(await snapshot(target), afterWrite);

  const commit = await target.api(`${backup}/restore`, 200, post({ id: retryId, confirmation: "REPLACE" })).then(r => r.json());
  assert.equal(commit.restoreId, retryId);
  assert.equal(commit.restartRequired, true);
  assert.equal((await target.api(`${backup}/status`).then(r => r.json())).pendingRestore, true);
  await target.api("/api/bots", 503, post({ name: "Must wait for committed restore" }));
  assert.equal(sha(await readFile(join(target.data, "bots.json"))), afterWrite.botsSha256);
  assert.equal(sha(await readFile(join(target.data, "brand.json"))), afterWrite.brandSha256);
  await target.stop();
  const restoredPid = await target.start();
  assert.notEqual(restoredPid, reopenedPid);
  const status = await target.api(`${backup}/status`).then(r => r.json());
  const safetyPath = join(target.data, ".backups", `safety-${retryId}`);
  assert.equal(status.pendingRestore, false);
  assert.equal(status.lastRestoreId, retryId);
  assert.equal(status.safetyCopyPath, safetyPath);
  assert.deepEqual(await snapshot(source), original);
  const restored = await snapshot(target);
  assert.deepEqual(restored.bots, original.bots);
  assert.equal(restored.brand, original.brand);
  assert.equal(sha(await readFile(join(safetyPath, "data", "bots.json"))), afterWrite.botsSha256);
  assert.equal(sha(await readFile(join(safetyPath, "data", "brand.json"))), afterWrite.brandSha256);
  assert.equal((await inspectRuntimeArtifact({ kind: "npm", directory: candidate })).treeSha256, tree);
  t.diagnostic(JSON.stringify({ tree, packageVersion: inventory.version, archiveSha256, archiveBytes: bytes.byteLength, wrongPasswordStatus: refused.status,
    uploads, stages, before, afterWrite, restored, reopenedPid, restoredPid, confirmedRestoreId: status.lastRestoreId, safetyCopyVerified: true }));
});
