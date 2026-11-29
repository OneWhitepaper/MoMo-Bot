import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { test } from "node:test";
import { observeCloudHostEdge } from "./cloud-home-host-edge.ts";

test("the fixture loopback tuple belongs to the exact forwarding process on Mac", { skip: process.platform !== "darwin" }, async () => {
  const sockets: Socket[] = [], server = createServer(socket => sockets.push(socket));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const listener = server.address(); assert.ok(listener && typeof listener === "object");
  const child = execFile(process.execPath, ["-e", `const {connect}=require('node:net');const sockets=[];const add=()=>{const client=connect(Number(process.argv[1]),'127.0.0.1');sockets.push(client);client.once('connect',()=>console.log(client.localPort))};add();process.stdin.resume();process.stdin.once('data',add)`, String(listener.port)]);
  const exited = once(child, "close");
  const nextPort = async () => {
    const [chunk] = await once(child.stdout!, "data"); const port = Number(String(chunk).trim()); assert.ok(port > 1024); return port;
  };
  try {
    assert.ok(child.pid);
    const peerPort = await nextPort();
    const endpoint = { localPort: listener.port, peerPort };
    const value = await observeCloudHostEdge(process.pid, child.pid, endpoint);
    assert.equal(value.forwarder.pid, child.pid);
    assert.equal(value.edge.pid, process.pid);
    assert.deepEqual(value.loopback, endpoint);
    await assert.rejects(observeCloudHostEdge(child.pid, process.pid, endpoint));
    await assert.rejects(observeCloudHostEdge(process.pid, child.pid, { ...endpoint, peerPort: peerPort === 65535 ? 65534 : peerPort + 1 }));
    const second = nextPort(); child.stdin!.write("extra\n"); await second;
    await assert.rejects(observeCloudHostEdge(process.pid, child.pid, endpoint), /one active/);
  } finally {
    child.kill(); await exited;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(done => server.close(() => done()));
  }
});
