import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const env = { PATH: "/usr/bin:/usr/sbin:/bin", LC_ALL: "C" };

export async function observeCloudHostEdge(edgePid: number, forwarderPid: number, loopback: { localPort: number; peerPort: number }) {
  assert.ok(edgePid === process.pid && Number.isSafeInteger(forwarderPid) && forwarderPid > 1 && forwarderPid !== edgePid);
  assert.ok(Object.values(loopback).every(value => Number.isInteger(value) && value > 1024 && value <= 65535) && loopback.localPort !== loopback.peerPort);
  const edgeAddress = `127.0.0.1:${loopback.localPort}`, peerAddress = `127.0.0.1:${loopback.peerPort}`;
  const result = await exec("/usr/sbin/lsof", ["-nP", "-a", "-p", `${edgePid},${forwarderPid}`, "-iTCP", "-sTCP:ESTABLISHED", "-F", "pfn"],
    { env, timeout: 2500, maxBuffer: 64 * 1024 });
  assert.equal(result.stderr, "", "Host socket evidence was incomplete");
  let pid: number | undefined, fd: number | undefined;
  const sockets: Array<{ pid: number; fd: number; connection: string }> = [];
  for (const line of result.stdout.trim().split("\n")) {
    if (/^p\d+$/u.test(line)) { pid = Number(line.slice(1)); fd = undefined; }
    else if (/^f\d+$/u.test(line)) fd = Number(line.slice(1));
    else if (line.startsWith("n")) {
      assert.ok(pid && fd !== undefined && Number.isSafeInteger(fd));
      sockets.push({ pid, fd, connection: line.slice(1) }); fd = undefined;
    } else assert.fail("Invalid host socket observation");
    assert.ok(pid === edgePid || pid === forwarderPid);
  }
  const edge = sockets.filter(value => value.pid === edgePid && value.connection === `${edgeAddress}->${peerAddress}`);
  const forwarder = sockets.filter(value => value.pid === forwarderPid && (value.connection.endsWith(`->${edgeAddress}`) || value.connection.endsWith(`->[::ffff:127.0.0.1]:${loopback.localPort}`)));
  assert.equal(edge.length, 1, "Expected one active TLS edge socket on the fixture process");
  assert.equal(forwarder.length, 1, "Expected one active forwarder connection to the TLS edge");
  assert.equal(forwarder[0].connection, `${peerAddress}->${edgeAddress}`, "Host SSH and TLS edge sockets must be reciprocal");
  return { edge: edge[0], forwarder: forwarder[0], loopback };
}
