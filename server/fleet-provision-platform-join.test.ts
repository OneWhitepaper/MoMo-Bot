import { EventEmitter } from "node:events";
import type { LookupFunction } from "node:net";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { openFleetProvisionPlatform } from "./fleet-provision-platform.ts";

const { issue, resolveHost } = vi.hoisted(() => ({ issue: vi.fn(), resolveHost: vi.fn<LookupFunction>() }));
vi.mock("node:dns", async original => ({ ...await original<typeof import("node:dns")>(), lookup: resolveHost }));
vi.mock("node:https", async original => ({ ...await original<typeof import("node:https")>(), request: issue }));

const claimId = "49be024c-c17e-4073-8a2f-f8bd883b551d";
const configuration = { platformOrigin: "https://fleet.example.test", token: "momo_fleet_host_" + "A".repeat(43) };
function requestFixture() {
  const outgoing = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: vi.fn() });
  issue.mockReset().mockReturnValue(outgoing);
  const transport = openFleetProvisionPlatform(configuration, new AbortController().signal);
  const result = transport.client.claim(claimId).then(() => "success", error => error.code);
  return { outgoing, result, transport };
}

it("retains a socketless request after error until its close receipt", async () => {
  const { outgoing, result, transport } = requestFixture();
  outgoing.emit("error", new Error("offline"));
  expect(await result).toBe("transport_failed");
  const joined = transport.close();
  expect(joined).toBeInstanceOf(Promise);
  expect(transport.close()).toBe(joined);
  expect(outgoing.destroy).toHaveBeenCalled();
  await expect(transport.client.claim(claimId)).rejects.toMatchObject({ code: "transport_failed" });
  expect(issue).toHaveBeenCalledTimes(1);
  let closed = false;
  void joined.then(() => { closed = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(closed).toBe(false);
  outgoing.emit("close");
  await joined;
  expect(closed).toBe(true);
});

it("keeps a late incoming stream until close even after the request fails and closes", async () => {
  const { outgoing, result, transport } = requestFixture();
  outgoing.emit("error", new Error("offline"));
  expect(await result).toBe("transport_failed");
  const joined = transport.close();
  const response = Object.assign(new PassThrough({ emitClose: false }), { statusCode: 204, rawHeaders: [] });
  const onResponse = issue.mock.calls[0]![2] as (res: typeof response) => void;
  onResponse(response);
  outgoing.emit("close");
  expect(response.destroyed).toBe(true);
  expect(joined).toBeInstanceOf(Promise);
  let closed = false;
  void joined.then(() => { closed = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(closed).toBe(false);
  response.emit("close");
  await joined;
  expect(closed).toBe(true);
});

it("joins an issued request if ending its body throws", async () => {
  const outgoing = Object.assign(new EventEmitter(), { destroy: vi.fn(), end() { throw new Error("write failed"); } });
  issue.mockReset().mockReturnValue(outgoing);
  const transport = openFleetProvisionPlatform(configuration, new AbortController().signal);
  await expect(transport.client.claim(claimId)).rejects.toMatchObject({ code: "transport_failed" });
  expect(outgoing.destroy).toHaveBeenCalled();
  const joined = transport.close();
  outgoing.emit("close");
  await joined;
});

it("destroys a socket if request construction throws before returning the request", async () => {
  const socket = new PassThrough({ emitClose: false });
  const { Agent } = await import("node:https");
  const connect = vi.spyOn(Agent.prototype, "createConnection").mockReturnValue(socket);
  try {
    issue.mockReset().mockImplementation((_url, { agent }) => {
      agent.createConnection({});
      throw new Error("construction failed");
    });
    const transport = openFleetProvisionPlatform(configuration, new AbortController().signal);
    await expect(transport.client.claim(claimId)).rejects.toMatchObject({ code: "transport_failed" });
    expect(socket.destroyed).toBe(true);
    let closed = false;
    const joined = transport.close().then(() => { closed = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
    socket.emit("close");
    await joined;
  } finally { connect.mockRestore(); }
});

it.each(["all", "one", "error"] as const)("holds the join through lookup callback delivery (%s)", async mode => {
  const outgoing = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: vi.fn() });
  const socket = new PassThrough();
  const options = { all: mode === "all", family: mode === "one" ? 6 : 0, hints: 32 };
  const delivered = vi.fn();
  let complete!: (...args: [Error] | Parameters<Parameters<LookupFunction>[2]>) => void;
  resolveHost.mockReset().mockImplementation((_host, _options, callback) => { complete = (...args) => Reflect.apply(callback, undefined, args); });
  const { Agent } = await import("node:https");
  const connect = vi.spyOn(Agent.prototype, "createConnection").mockImplementation(connection => {
    (connection.lookup ?? resolveHost)("localhost", options, delivered);
    return socket;
  });
  try {
    issue.mockReset().mockImplementation((_url, { agent }) => { agent.createConnection({}); return outgoing; });
    const transport = openFleetProvisionPlatform(configuration, new AbortController().signal);
    const result = transport.client.claim(claimId).catch(error => error.code);
    expect(resolveHost.mock.calls[0]!.slice(0, 2)).toEqual(["localhost", options]);
    let joined = false;
    const closing = transport.close().then(() => { joined = true; });
    outgoing.emit("error", new Error("aborted")); outgoing.emit("close");
    expect(await result).toBe("transport_failed");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(socket.closed).toBe(true);
    expect(joined).toBe(false);
    const args: Parameters<typeof complete> = mode === "all" ? [null, [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }]]
      : mode === "one" ? [null, "::1", 6] : [Object.assign(new Error("synthetic"), { code: "ENOTFOUND" })];
    complete(...args);
    expect(delivered.mock.calls).toEqual([args]);
    expect(delivered.mock.calls[0]![0]).toBe(args[0]);
    await closing;
    expect(joined).toBe(true);
  } finally { connect.mockRestore(); }
});

it("releases the DNS reservation if the resolver throws before scheduling a callback", async () => {
  resolveHost.mockReset().mockImplementation(() => { throw new Error("not scheduled"); });
  const { Agent } = await import("node:https");
  const connect = vi.spyOn(Agent.prototype, "createConnection").mockImplementation(connection => {
    (connection.lookup ?? resolveHost)("localhost", { family: 4 }, vi.fn());
    throw new Error("unexpected lookup return");
  });
  try {
    issue.mockReset().mockImplementation((_url, { agent }) => agent.createConnection({}));
    const transport = openFleetProvisionPlatform(configuration, new AbortController().signal);
    await expect(transport.client.claim(claimId)).rejects.toMatchObject({ code: "transport_failed" });
    expect(resolveHost).toHaveBeenCalledTimes(1);
    await transport.close();
  } finally { connect.mockRestore(); }
});
