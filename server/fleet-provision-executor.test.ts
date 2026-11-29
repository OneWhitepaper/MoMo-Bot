import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { encodeFleetRegistration } from "../packages/platform-contracts/src/fleet-registration.ts";

const fixture = vi.hoisted(() => ({ open: vi.fn(), readRequest: vi.fn(), configuration: vi.fn(), platform: vi.fn(), release: vi.fn(), process: vi.fn(), record: vi.fn(), context: vi.fn() }));
vi.mock("./fleet-systemd/worker-session.ts", () => ({ openFleetSystemdWorkerSession: fixture.open }));
vi.mock("./fleet-systemd/authority.ts", () => ({ systemdInstaller: "/installer", systemdProcess: fixture.process, systemdRecord: fixture.record }));
vi.mock("./fleet-provision-request.ts", () => ({ readFleetProvisionRequest: fixture.readRequest }));
vi.mock("./fleet-provision-platform.ts", () => ({ openFleetProvisionPlatform: fixture.platform }));
vi.mock("./fleet-source-context.ts", async original => ({ ...await original<typeof import("./fleet-source-context.ts")>(), writeFleetProvisionSourceContext: fixture.context }));
vi.mock("./fleet-provision-assets.ts", async original => ({ ...await original<typeof import("./fleet-provision-assets.ts")>(),
  readFleetProvisionPlatformConfiguration: fixture.configuration, verifyFleetProvisionRelease: fixture.release }));
import { openFleetProvisionExecutor } from "./fleet-provision-executor.ts";

const hostId = "b54251fe-9e90-4a29-93cc-8e4ab3ae029c", generation = "512f04c6-79a4-458a-b1ab-2689b3212b9e";
const workspaceId = "805d7512-a19f-4ce9-8175-dd2414862311", claimId = "49be024c-c17e-4073-8a2f-f8bd883b551d";
const release = { version: "0.1.174", sourceCommit: "a".repeat(40), buildId: "linux-arm64-test", architecture: "arm64",
  url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v0.1.174/momobot-0.1.174-linux-arm64.tar.gz", sha256: "b".repeat(64), bytes: 111, dataSchema: 1, readableSchemas: [1] };
const input = { requestId: "8df8a96d-c8d7-42bb-8485-0e75d9979284", hostId, action: "provision", workspaceIds: [workspaceId], expectedRevision: 1, release };
const grant = { status: "claimed", claimId, jobId: "4be5a028-0773-4087-886a-2ba37a9354aa", generation,
  inputDigest: encodeFleetRegistration(input)!.digest, credentialRevision: 3, input, expiresAt: "2099-11-23T05:01:00.000Z" };
const seed = { status: "delivered", provision: { bindingId: "68c74764-de8e-4245-ad11-3a0c5ddc53b3", workspaceId, workspaceSlug: "alpha",
  publicOrigin: "https://alpha.fleet.example", credentialRef: "b3100776-545f-4e12-90df-13dfbf4ddd2a", revision: 1, createdAt: "2026-11-23T05:00:00.000Z" },
  token: "momo_runtime_" + "A".repeat(43), expiresAt: "2099-11-23T05:00:30.000Z" };
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!, connectedDescriptor = Object.getOwnPropertyDescriptor(process, "connected");
let session: { identity: ReturnType<typeof vi.fn>; read: ReturnType<typeof vi.fn>; claim: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
let client: { claim: ReturnType<typeof vi.fn>; deliverSeed: ReturnType<typeof vi.fn> };
beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  Object.defineProperty(process, "connected", { value: true, configurable: true });
  vi.spyOn(process, "geteuid").mockReturnValue(0); vi.spyOn(process, "getegid").mockReturnValue(0);
  fixture.record.mockReturnValue({ pid: process.ppid, start: "parent", helperPid: 42, helperStart: "monitor" });
  fixture.process.mockImplementation(pid => pid === 42 ? { pid, parentPid: process.ppid, start: "monitor", executable: "/installer" } : { pid, start: "parent" });
  session = { identity: vi.fn(() => ({ hostId, generation, domain: "fleet.example" })), read: vi.fn(() => null), claim: vi.fn(), close: vi.fn() };
  fixture.open.mockReturnValue(session);
  fixture.configuration.mockResolvedValue({ platformOrigin: "https://platform.example", token: "synthetic" });
  client = { claim: vi.fn(), deliverSeed: vi.fn() }; fixture.platform.mockReturnValue({ client, close: vi.fn() });
  fixture.context.mockImplementation(async value => value);
});
afterEach(() => {
  Object.defineProperty(process, "platform", platformDescriptor);
  if (connectedDescriptor) Object.defineProperty(process, "connected", connectedDescriptor); else Reflect.deleteProperty(process, "connected");
  vi.restoreAllMocks();
});

it("keeps one admitted owner and rejects overlapping work and work after close", async () => {
  let finish!: (value: null) => void;
  fixture.readRequest.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const executor = openFleetProvisionExecutor(), pending = executor.prepareRequested();
  await Promise.resolve();
  await expect(executor.prepareRequested()).rejects.toMatchObject({ code: "executor_busy" });
  await expect(executor.prepare(grant)).rejects.toMatchObject({ code: "executor_busy" });
  expect(fixture.open).toHaveBeenCalledTimes(1);
  const first = executor.close(), second = executor.close();
  expect(first).toBe(second); expect(session.close).not.toHaveBeenCalled();
  finish(null);
  await expect(pending).rejects.toMatchObject({ code: "preparation_cancelled" }); await first;
  expect(session.close).toHaveBeenCalledTimes(1);
  await expect(executor.prepareRequested()).rejects.toMatchObject({ code: "executor_closed" });
});

it("closes pending claim before releasing the native owner and suppresses a late grant", async () => {
  fixture.readRequest.mockResolvedValue({ schemaVersion: 1, claimId });
  let finish!: (value: typeof grant) => void;
  client.claim.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  let joined!: () => void;
  const drain = vi.fn(() => new Promise<void>(resolve => { joined = resolve; }));
  fixture.platform.mockReturnValue({ client, close: drain });
  const executor = openFleetProvisionExecutor(), pending = executor.prepareRequested();
  await vi.waitFor(() => expect(client.claim).toHaveBeenCalledWith(claimId));
  const closed = executor.close(); expect(session.close).not.toHaveBeenCalled();
  finish(grant);
  await expect(pending).rejects.toMatchObject({ code: "preparation_cancelled" });
  await vi.waitFor(() => expect(drain).toHaveBeenCalledTimes(1)); expect(session.close).not.toHaveBeenCalled();
  joined(); await closed; expect(session.close).toHaveBeenCalledTimes(1);
  expect(client.deliverSeed).not.toHaveBeenCalled(); expect(session.claim).not.toHaveBeenCalled();
});

it("refuses host drift before seed delivery and stops when the admitted monitor is gone", async () => {
  const executor = openFleetProvisionExecutor();
  await expect(executor.prepare({ ...grant, generation: workspaceId })).rejects.toMatchObject({ code: "host_conflict" });
  expect(client.deliverSeed).not.toHaveBeenCalled();
  fixture.process.mockImplementation(() => { throw new Error("gone"); });
  await expect(executor.prepare(grant)).rejects.toMatchObject({ code: "preparation_cancelled" });
  await executor.close(); expect(session.claim).not.toHaveBeenCalled();
});

it("waits for an in-flight release check and refuses reservation after cancellation", async () => {
  client.deliverSeed.mockResolvedValue(seed);
  let finish!: () => void;
  fixture.release.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  const executor = openFleetProvisionExecutor(), pending = executor.prepare(grant);
  await vi.waitFor(() => expect(fixture.release).toHaveBeenCalled());
  const closed = executor.close(); expect(session.close).not.toHaveBeenCalled();
  finish();
  await expect(pending).rejects.toMatchObject({ code: "preparation_cancelled" }); await closed;
  expect(session.claim).not.toHaveBeenCalled(); expect(session.close).toHaveBeenCalledTimes(1);
});

it("rejects a legacy grant without authenticated credential revision before seed or reservation", async () => {
  const executor = openFleetProvisionExecutor();
  const legacy: Record<string, unknown> = { ...grant }; delete legacy.credentialRevision;
  await expect(executor.prepare(legacy)).rejects.toMatchObject({ code: "invalid_request" });
  expect(client.deliverSeed).not.toHaveBeenCalled(); expect(fixture.context).not.toHaveBeenCalled(); expect(session.claim).not.toHaveBeenCalled();
  await executor.close();
});

it("reads back original public context before release verification and reservation", async () => {
  const order: string[] = [];
  client.deliverSeed.mockImplementation(async () => { order.push("seed"); return seed; });
  fixture.context.mockImplementation(async value => { order.push("context"); expect(JSON.stringify(value)).not.toContain(seed.token); return value; });
  fixture.release.mockImplementation(async () => { order.push("release"); });
  session.claim.mockImplementation(() => { order.push("claim"); throw Object.assign(new Error("synthetic stop before tenant effects"), { code: "resource_conflict" }); });
  const executor = openFleetProvisionExecutor();
  await expect(executor.prepare(grant)).rejects.toMatchObject({ code: "resource_conflict" });
  expect(order).toEqual(["seed", "context", "release", "claim"]);
  expect(fixture.context.mock.calls[0]![0]).toMatchObject({ operationId: grant.jobId, claimId, inputDigest: grant.inputDigest, credentialRevision: 3,
    registration: input, seedMetadata: seed.provision });
  await executor.close();
});

it("refuses reservation when immutable source context cannot be published", async () => {
  client.deliverSeed.mockResolvedValue(seed);
  fixture.context.mockRejectedValue(Object.assign(new Error("Fleet source context unavailable"), { code: "operator_required" }));
  const executor = openFleetProvisionExecutor();
  await expect(executor.prepare(grant)).rejects.toMatchObject({ code: "operator_required" });
  expect(fixture.release).not.toHaveBeenCalled(); expect(session.claim).not.toHaveBeenCalled();
  await executor.close();
});

it("joins context publication before owner release and refuses reservation after cancellation", async () => {
  client.deliverSeed.mockResolvedValue(seed);
  let finish!: () => void;
  fixture.context.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  const executor = openFleetProvisionExecutor(), pending = executor.prepare(grant);
  await vi.waitFor(() => expect(fixture.context).toHaveBeenCalled());
  expect(session.claim).not.toHaveBeenCalled();
  const closed = executor.close(); expect(session.close).not.toHaveBeenCalled();
  finish();
  await expect(pending).rejects.toMatchObject({ code: "preparation_cancelled" }); await closed;
  expect(fixture.release).not.toHaveBeenCalled(); expect(session.claim).not.toHaveBeenCalled(); expect(session.close).toHaveBeenCalledTimes(1);
});
