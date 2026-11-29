import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { collectCloudBrowserProcess } from "./cloud-home-browser-process.ts";

const owner = "11111111-1111-4111-8111-111111111111", attempt = "22222222-2222-4222-8222-222222222222";
const started = { version: 1, owner, attempt, supervisorPid: 123, phase: "started" };
const stopped = { version: 1, owner, attempt, supervisorPid: 123, phase: "stopped", browserPid: 456, exitCode: 0, cancelled: false, childrenReaped: true };
const emit = (value: unknown) => `console.log(${JSON.stringify(JSON.stringify(value))})`;

function transport(source: string) {
  return spawn(process.execPath, ["-e", source], { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"] });
}

test("natural completion needs the matching start, reaping, and independent absence receipts", async () => {
  const calls: number[] = [];
  const child = transport(`${emit(started)}; ${emit(stopped)}`);
  const receipt = await collectCloudBrowserProcess(child, { owner, attempt, confirmRemote: async pid => { calls.push(pid); } });
  assert.deepEqual(receipt.remote, stopped);
  assert.deepEqual(calls, [123, 456]);
  assert.equal(receipt.transport.pid, child.pid);
  assert.equal(receipt.transport.absent, true);
  assert.equal(receipt.interrupted, false);
});

test("cancellation drains the owned supervisor before confirming absence", async () => {
  const cancel = new AbortController(), calls: number[] = [];
  const terminal = { ...stopped, exitCode: -15, cancelled: true };
  const child = transport(`${emit(started)};process.stdin.on('data',chunk=>{if(String(chunk)==='stop\\n'){${emit(terminal)}}});process.stdin.resume()`);
  const promise = collectCloudBrowserProcess(child, { owner, attempt, signal: cancel.signal, confirmRemote: async pid => { calls.push(pid); } });
  cancel.abort();
  const receipt = await promise;
  assert.equal(receipt.interrupted, true);
  assert.deepEqual(receipt.remote, terminal);
  assert.deepEqual(calls, [123, 456]);
});

for (const [label, receipt] of [
  ["no remote receipt", null], ["missing process reaping", { ...stopped, childrenReaped: false }],
  ["another run", { ...stopped, attempt: owner }], ["different supervisor", { ...stopped, supervisorPid: 124 }],
  ["a successful run without a browser", { ...stopped, browserPid: null }],
] as const) {
  test(`local exit does not confirm ${label}`, async () => {
    const child = transport(`${emit(started)};${receipt === null ? "" : emit(receipt)}`);
    await assert.rejects(collectCloudBrowserProcess(child, { owner, attempt, confirmRemote: async () => { assert.fail("unbound absence check"); } }), /browser cleanup receipt/i);
  });
}

test("a terminal reaping report cannot substitute for independent process absence", async () => {
  const child = transport(`${emit(started)}; ${emit(stopped)}`);
  await assert.rejects(collectCloudBrowserProcess(child, { owner, attempt, confirmRemote: async pid => {
    if (pid === 456) throw new Error("browser process survived");
  } }), /browser process survived/);
});
