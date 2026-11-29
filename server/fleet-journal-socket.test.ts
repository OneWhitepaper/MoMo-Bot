import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, realpath, rm, stat, symlink } from "node:fs/promises";
import { createServer, request, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openFleetConnectorStore } from "./fleet-connector-store.ts";
import { createFleetConnector, initialFleetConnectorCheckpoint, type FleetJournalBridge } from "./fleet-connector.ts";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import { appendFleetCheckpoint, createFleetJournalRecord, serializeFleetJournalRecord, transitionFleetJournal } from "./fleet-journal-record.ts";
import { createFleetJournalSocketClient, createFleetJournalSocketHandler } from "./fleet-journal-socket.ts";
import { encodeFleetRegistration } from "../packages/platform-contracts/src/fleet-registration.ts";
import type { FleetPlatformReceipt } from "./fleet-platform-client.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function listen(server: Server, target: string | number) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const ready = () => { server.off("error", reject); resolve(); };
    if (typeof target === "string") server.listen(target, ready);
    else server.listen(target, "127.0.0.1", ready);
  });
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
}

async function fixture(handler: RequestListener) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "momo-fs-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, "j.sock");
  const server = createServer(handler);
  await listen(server, socketPath);
  await chmod(socketPath, 0o660);
  const { uid: agentUid, gid: operatorGid } = await stat(socketPath);
  return { directory, socketPath, agentUid, operatorGid };
}

const authority = () => ({ hostId: randomUUID(), generation: randomUUID() });

function backend() {
  const journal: FleetJournalBridge = { activeOperation: vi.fn(async () => null), read: vi.fn(async () => null), submit: vi.fn(async () => {}) };
  return journal;
}

describe("Fleet journal Unix transport", () => {
  it("reopens the disk checkpoint after a lost socket acknowledgment and sends one terminal receipt", async () => {
    const identity = authority(), workspaceId = randomUUID(), jobId = randomUUID();
    const input = encodeFleetRegistration({ hostId: identity.hostId, requestId: randomUUID(), action: "suspend", workspaceIds: [workspaceId], expectedRevision: 1 })!;
    const claim = vi.fn(async (claimId: string) => ({ status: "claimed" as const, claimId, jobId, generation: identity.generation,
      inputDigest: input.digest, input: input.input, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    const sendReceipt = vi.fn(async (receipt: FleetPlatformReceipt) => ({ status: "accepted" as const, sequence: receipt.sequence, replay: false }));
    let record: string | null = null;
    const submit = vi.fn<FleetJournalBridge["submit"]>(async accepted => {
      expect(accepted.registrationDigest).toBe(input.digest);
      expect(accepted.command).toMatchObject({ operationId: jobId, ...identity, action: "suspend", workspaceIds: [workspaceId] });
      let next = transitionFleetJournal(createFleetJournalRecord(accepted.command), "running", null);
      const checkpoint = { phase: "stop_unit", workspaceId, at: new Date().toISOString() };
      next = appendFleetCheckpoint(next, { ...checkpoint, sequence: 1, outcome: "started" });
      next = appendFleetCheckpoint(next, { ...checkpoint, sequence: 2, outcome: "confirmed" });
      record = serializeFleetJournalRecord(transitionFleetJournal(next, "succeeded", null));
    });
    const socket = await fixture((req, res) => createFleetJournalSocketHandler(identity, {
      activeOperation: async () => null, read: async id => id === jobId ? record : null,
      async submit(input) { await submit(input); res.destroy(); },
    })(req, res));
    const store = await openFleetConnectorStore(socket.directory);
    await store.write(initialFleetConnectorCheckpoint(identity));
    const restart = async () => createFleetConnector({ identity, store: await openFleetConnectorStore(socket.directory),
      platform: { claim, sendReceipt }, journal: createFleetJournalSocketClient({ ...socket, identity }) });
    expect(await (await restart()).step()).toBe("leased");
    await expect((await restart()).step()).rejects.toThrow("Fleet journal socket request failed");
    expect(await (await restart()).step()).toBe("receipt_sent");
    expect(await (await restart()).step()).toBe("receipt_sent");
    expect(await (await restart()).step()).toBe("receipt_sent");
    expect(await (await restart()).step()).toBe("waiting_for_finalization");
    expect(claim).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    expect(sendReceipt.mock.calls.map(([entry]) => [entry.sequence, entry.kind])).toEqual([[1, "progress"], [2, "progress"], [3, "succeeded"]]);
  });

  it("refuses the wrong generation, stale or changed commands, socket symlinks and unsafe permissions", async () => {
    const identity = authority(), journal = backend();
    const socket = await fixture(createFleetJournalSocketHandler(identity, journal));
    const command = createFleetCommandIdentity({ version: 1, kind: "remote", ...identity, action: "retain", operationId: randomUUID(),
      expectedRevision: 1, workspaceIds: [randomUUID()] });
    const submission = { ...command, claimId: randomUUID(), registrationDigest: "a".repeat(64), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const client = createFleetJournalSocketClient({ ...socket, identity });
    expect(await client.activeOperation()).toBeNull();
    expect(await client.read(command.command.operationId)).toBeNull();
    await expect(createFleetJournalSocketClient({ ...socket, identity: { ...identity, generation: randomUUID() } }).activeOperation()).rejects.toThrow(/request failed/);
    await expect(client.submit({ ...submission, expiresAt: new Date(0).toISOString() })).rejects.toThrow(/request failed/);
    await expect(client.submit({ ...submission, inputSha256: "0".repeat(64) })).rejects.toThrow(/request failed/);
    expect(journal.activeOperation).toHaveBeenCalledOnce();
    expect(journal.submit).not.toHaveBeenCalled();
    const alias = join(socket.directory, "alias.sock");
    await symlink(socket.socketPath, alias);
    await expect(createFleetJournalSocketClient({ ...socket, socketPath: alias, identity }).activeOperation()).rejects.toThrow(/request failed/);
    await chmod(socket.socketPath, 0o666);
    await expect(client.activeOperation()).rejects.toThrow(/request failed/);
    expect(journal.activeOperation).toHaveBeenCalledOnce();
  });

  it("refuses a TCP listener and does not mistake a socket deadline for an empty journal", async () => {
    const identity = authority(), journal = backend();
    const tcp = createServer(createFleetJournalSocketHandler(identity, journal));
    await listen(tcp, 0);
    const port = (tcp.address() as AddressInfo).port;
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port, path: "/v1/journal", method: "POST", headers: { "content-type": "application/json" } }, res => {
        res.resume();
        res.once("end", () => resolve(res.statusCode));
      });
      req.once("error", reject);
      req.end(JSON.stringify({ ...identity, kind: "active" }));
    });
    expect(status).toBe(404);
    expect(journal.activeOperation).not.toHaveBeenCalled();
    const socket = await fixture((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{");
    });
    const client = createFleetJournalSocketClient({ ...socket, identity, timeoutMs: 100 });
    await expect(client.activeOperation()).rejects.toThrow(/request failed/);
  });
});
