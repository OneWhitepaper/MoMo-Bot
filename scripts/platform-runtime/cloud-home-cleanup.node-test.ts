import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { cloudPidAbsent, cloudPortClosed } from "./cloud-home-cleanup.ts";

test("PID absence requires ESRCH; permission failures and invalid IDs cannot confirm cleanup", () => {
  const withError = (code: string) => () => { throw Object.assign(new Error("fixture"), { code }); };
  assert.equal(cloudPidAbsent(123, withError("ESRCH")), true);
  assert.equal(cloudPidAbsent(123, withError("EPERM")), false);
  assert.equal(cloudPidAbsent(123, withError("EINVAL")), false);
  assert.equal(cloudPidAbsent(123, () => true), false);
  for (const pid of [0, -123, NaN]) assert.equal(cloudPidAbsent(pid, () => { assert.fail("must not probe an invalid PID"); }), false);
});

test("the cleanup probes distinguish owned live and closed resources", { timeout: 10_000 }, async t => {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  const [pid, port] = await (async () => {
    await once(listener, "listening");
    t.after(() => { if (listener.listening) listener.close(); });
    const address = listener.address(); assert.ok(address && typeof address === "object");
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { env: {}, stdio: ["pipe", "ignore", "ignore"] });
    const closed = once(child, "close");
    t.after(async () => { child.stdin?.end(); await closed; });
    await once(child, "spawn");
    assert.ok(child.pid);
    assert.equal(cloudPidAbsent(child.pid), false);
    assert.equal(await cloudPortClosed(address.port), false);
    child.stdin!.end();
    assert.deepEqual(await closed, [0, null]);
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    return [child.pid, address.port];
  })();
  assert.equal(cloudPidAbsent(pid), true);
  assert.equal(await cloudPortClosed(port), true);
});
