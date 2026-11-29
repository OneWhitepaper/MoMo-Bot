import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { request } from "node:http";
import { connect } from "node:net";
import { isAbsolute } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { startConsoleFixture } from "../../console/test/console-fixture.ts";
import { workspaceUsageFixture } from "./workspace-usage-fixture.ts";

const exec = promisify(execFile);
const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const port = (origin: string) => Number(new URL(origin).port);

async function within<T>(result: Promise<T>, ms: number, message: string) {
  const timer = new AbortController();
  try {
    return await Promise.race([result, delay(ms, undefined, { signal: timer.signal, ref: false }).then(() => { throw new Error(message); })]);
  } finally { timer.abort(); }
}

function closedPort(port: number) {
  return new Promise<void>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.setTimeout(1_000);
    socket.once("connect", () => { socket.destroy(); reject(new Error(`Fixture port ${port} still accepts connections`)); });
    socket.once("timeout", () => { socket.destroy(); reject(new Error(`Fixture port ${port} did not refuse the connection`)); });
    socket.once("error", (error: NodeJS.ErrnoException) => { if (error.code === "ECONNREFUSED") resolve(); else reject(error); });
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function holdRuntime(f: Awaited<ReturnType<typeof workspaceUsageFixture>>) {
  const reached = deferred<void>(), release = deferred<void>();
  const responseClosed = deferred<{ at: number; finished: boolean; headersSent: boolean }>();
  const socketClosed = deferred<number>();
  let open = false;
  f.beforeRuntime(async response => {
    const socket = response.socket;
    if (!socket) { reached.reject(new Error("The isolated runtime received no active HTTP socket")); return; }
    open = true;
    response.once("close", () => {
      open = false;
      responseClosed.resolve({ at: performance.now(), finished: response.writableFinished, headersSent: response.headersSent });
    });
    socket.once("close", () => socketClosed.resolve(performance.now()));
    reached.resolve();
    await release.promise;
  });
  return { reached: reached.promise, responseClosed: responseClosed.promise, socketClosed: socketClosed.promise,
    open: () => open, release: () => { f.beforeRuntime(); release.resolve(); } };
}

test("a disconnected CSV download closes the waiting runtime through production Nitro and permits the same snapshot to retry", { timeout: 90_000 }, async t => {
  const entry = process.env.MOMO_VERIFY_CSV_NITRO_ENTRY;
  const expectedEntry = process.env.MOMO_VERIFY_CSV_NITRO_ENTRY_SHA256;
  assert.ok(entry && isAbsolute(entry), "Run the private Nitro replay runner or provide its verified absolute entry");
  assert.match(expectedEntry ?? "", /^[a-f0-9]{64}$/u);
  assert.equal(hash(await readFile(entry)), expectedEntry);
  const f = await workspaceUsageFixture();
  let console: Awaited<ReturnType<typeof startConsoleFixture>> | undefined;
  let database: { containerId: string; port: number } | undefined;
  t.after(async () => {
    try { await console?.stop(); } finally { await f.close(); }
    if (console) {
      assert.throws(() => process.kill(console!.pid, 0), { code: "ESRCH" });
      await assert.rejects(access(console.home), { code: "ENOENT" });
    }
    await assert.rejects(access(f.runtimeFixtureRoot), { code: "ENOENT" });
    if (database) {
      await assert.rejects(exec("docker", ["inspect", "--type", "container", "--format", "{{.Id}}", database.containerId], { timeout: 10_000 }),
        (error: unknown) => typeof error === "object" && error !== null && "stderr" in error && /No such (?:object|container)/iu.test(String(error.stderr)));
    }
    const ports = [f.platformOrigin, f.runtimeOrigin, f.machineOrigin, ...(console ? [console.origin] : [])].map(port);
    if (database) ports.push(database.port);
    await Promise.all(ports.map(closedPort));
    t.diagnostic(JSON.stringify({ kind: "cleanup", platformEvidence: f.evidenceDirectory, consolePid: console?.pid,
      consoleHomeRemoved: console?.home, runtimeFixtureRemoved: f.runtimeFixtureRoot, containerRemoved: database?.containerId, portsClosed: ports }));
  });
  const events = (await readFile(`${f.evidenceDirectory}/evidence.jsonl`, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const { containerId } = events.find(event => event.event === "container_started") ?? {};
  assert.match(containerId ?? "", /^[a-f0-9]{64}$/u);
  const published = (await exec("docker", ["port", containerId, "5432/tcp"], { timeout: 10_000 })).stdout.trim();
  assert.match(published, /^127\.0\.0\.1:\d+$/u);
  database = { containerId, port: Number(published.split(":")[1]) };
  const nitro = console = await startConsoleFixture(entry, f.platformOrigin);
  const path = `/api/platform/v1/workspaces/${f.workspace.id}/runtime-usage`;
  const headers = { cookie: f.ownerA.cookie };
  const fetchAt = (suffix: string) => fetch(nitro.origin + suffix, { headers, redirect: "error", signal: AbortSignal.timeout(12_000) });
  await f.book("csv-cancel-original");
  const first = await fetchAt(`${path}?month=${f.month}`);
  assert.equal(first.status, 200);
  const { snapshotId, rowCount } = await first.json();
  assert.match(snapshotId, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(rowCount, 1);
  assert.equal(f.calls(), 1);
  const csv = `${path}.csv?${new URLSearchParams({ month: f.month, snapshot: snapshotId })}`;
  async function download() {
    const res = await fetchAt(csv);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.equal(res.headers.get("content-disposition"), `attachment; filename="momo-runtime-usage-${f.month}.csv"`);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(res.headers.get("x-momo-runtime-usage-bytes"), String(bytes.length));
    assert.match(bytes.toString("utf8"), /csv-cancel-original/u);
    assert.doesNotMatch(bytes.toString("utf8"), /csv-cancel-added|PRIVATE_/u);
    return bytes;
  }

  const control = holdRuntime(f), controlStart = performance.now();
  const waitingControl = download();
  let expected: Buffer;
  try {
    await within(Promise.race([control.reached, waitingControl.then(() => { throw new Error("The CSV control completed before reaching the runtime"); })]), 3_000, "The CSV control did not reach the runtime");
    await delay(250);
    assert.equal(control.open(), true);
    control.release();
    expected = await waitingControl;
    assert.equal((await within(control.responseClosed, 2_000, "The normal runtime response did not finish")).finished, true);
    assert.equal(f.calls(), 2);
  } finally { control.release(); }
  const controlMs = performance.now() - controlStart;

  const cancelled = holdRuntime(f), clientClosed = deferred<void>();
  const attempted = request(nitro.origin + csv, { headers, agent: false });
  const premature = new Promise<never>((_, reject) => {
    attempted.once("response", response => { response.resume(); reject(new Error(`Received HTTP ${response.statusCode} before releasing the held runtime`)); });
    attempted.once("error", reject);
  });
  attempted.once("close", () => clientClosed.resolve());
  let responseCloseMs: number, socketCloseMs: number;
  try {
    attempted.end();
    await within(Promise.race([cancelled.reached, premature]), 3_000, "The cancelled CSV did not reach the runtime");
    assert.equal(cancelled.open(), true);
    assert.equal(f.calls(), 3);
    const at = performance.now();
    attempted.destroy();
    const [response, socketAt] = await within(Promise.all([cancelled.responseClosed, cancelled.socketClosed, clientClosed.promise]), 2_000,
      "The held runtime socket did not close after the Nitro caller disconnected");
    assert.equal(response.finished, false);
    assert.equal(response.headersSent, false);
    responseCloseMs = response.at - at;
    socketCloseMs = socketAt - at;
    assert.ok(responseCloseMs >= 0 && socketCloseMs >= 0 && socketCloseMs < 2_000);
  } finally { attempted.destroy(); cancelled.release(); }

  await f.book("csv-cancel-added");
  const retried = await download();
  assert.deepEqual(retried, expected);
  assert.equal(f.calls(), 4);
  const added = await fetchAt(`${path}?month=${f.month}`);
  assert.equal(added.status, 200);
  const fresh = await added.json();
  assert.notEqual(fresh.snapshotId, snapshotId);
  assert.equal(fresh.rowCount, 2);
  assert.ok(fresh.rows.some((row: { model: string }) => row.model === "csv-cancel-added"));
  assert.equal(f.calls(), 5);
  assert.equal(hash(await readFile(entry)), expectedEntry);
  t.diagnostic(JSON.stringify({ kind: "result", snapshotId, month: f.month, entrySha256: expectedEntry, hops: [nitro.origin, f.platformOrigin, f.runtimeOrigin],
    workspaceId: f.workspace.id, bindingId: f.binding.bindingId, runtimeCalls: f.calls(), controlMs, responseCloseMs, socketCloseMs,
    rowCount: { frozen: rowCount, fresh: fresh.rowCount },
    csv: { status: 200, bytes: expected.length, sha256: hash(expected), retrySha256: hash(retried) } }));
});
