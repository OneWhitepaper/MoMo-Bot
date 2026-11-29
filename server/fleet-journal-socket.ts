import { lstat, realpath } from "node:fs/promises";
import { request, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { fleetJobUuid } from "../packages/platform-contracts/src/fleet-registration.ts";
import type { FleetJournalBridge } from "./fleet-connector.ts";
import { assertFleetCommandReplay } from "./fleet-journal.ts";
import { parseFleetJournalRecord } from "./fleet-journal-record.ts";

const path = "/v1/journal";
const requestLimit = 260 * 1024;
const responseLimit = 9 * 1024 * 1024;
const defaultDeadlineMs = 5_000;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const identitySchema = z.strictObject({ hostId: fleetJobUuid, generation: fleetJobUuid });
const submissionSchema = z.strictObject({ command: z.record(z.string(), z.unknown()), inputSha256: sha256,
  claimId: fleetJobUuid, registrationDigest: sha256, expiresAt: z.iso.datetime({ precision: 3 }) });
const messages = z.discriminatedUnion("kind", [
  z.strictObject({ ...identitySchema.shape, kind: z.literal("active") }),
  z.strictObject({ ...identitySchema.shape, kind: z.literal("read"), operationId: fleetJobUuid }),
  z.strictObject({ ...identitySchema.shape, kind: z.literal("submit"), submission: submissionSchema }),
]);
const activeResponse = z.strictObject({ kind: z.literal("active"), operationId: fleetJobUuid.nullable() });
const readResponse = z.strictObject({ kind: z.literal("record"), record: z.string().nullable() });
const submitResponse = z.strictObject({ kind: z.literal("accepted"), operationId: fleetJobUuid, inputSha256: sha256 });
type Identity = z.infer<typeof identitySchema>;
type Message = z.infer<typeof messages>;
type Submission = Parameters<FleetJournalBridge["submit"]>[0];
type JournalOperation = { kind: "active" } | { kind: "read"; operationId: string } | { kind: "submit"; submission: Submission };

const requestFailed = () => new Error("Fleet journal socket request failed.");
const sameHost = ({ hostId, generation }: Identity, expected: Identity) => hostId === expected.hostId && generation === expected.generation;

async function receive(message: IncomingMessage, limit: number): Promise<unknown> {
  const declared = message.headers["content-length"];
  if (message.headers["content-type"] !== "application/json" || (declared !== undefined && (!/^\d+$/u.test(declared) || Number(declared) > limit))) {
    throw requestFailed();
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of message as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > limit) throw requestFailed();
    chunks.push(chunk);
  }
  if (!message.complete) throw requestFailed();
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown;
}

function scopedRecord(raw: string | null, identity: Identity, operationId: string): string | null {
  if (raw === null) return null;
  const record = parseFleetJournalRecord(raw);
  const { command } = record;
  if (command.kind !== "remote" || command.operationId !== operationId || !sameHost(command, identity)) throw requestFailed();
  return JSON.stringify(record);
}

function validatedSubmission(value: unknown, identity: Identity): Submission {
  const { command, inputSha256, claimId, registrationDigest, expiresAt } = submissionSchema.parse(value);
  const owned = assertFleetCommandReplay({ command, inputSha256 }, command);
  if (owned.command.kind !== "remote" || !sameHost(owned.command, identity)) throw requestFailed();
  return { ...owned, claimId, registrationDigest, expiresAt };
}

function reply(response: ServerResponse, statusCode: number, value?: unknown): void {
  if (response.destroyed) return;
  response.writeHead(statusCode, { "cache-control": "no-store", "content-type": "application/json", connection: "close" });
  response.end(value === undefined ? undefined : JSON.stringify(value));
}

/** The caller must bind only a private Unix listener; the injected journal owns lease admission and durable effect acceptance. */
export function createFleetJournalSocketHandler(rawIdentity: Identity, journal: FleetJournalBridge): RequestListener {
  const identity = identitySchema.parse(rawIdentity);
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.socket.destroyed || req.socket.remoteAddress !== undefined || req.socket.localAddress !== undefined || req.method !== "POST" || req.url !== path
      || req.headers.origin !== undefined || req.headers.cookie !== undefined || req.headers.authorization !== undefined) {
      return reply(res, 404);
    }
    let incoming: Message;
    const timer = setTimeout(() => req.destroy(), defaultDeadlineMs);
    try {
      incoming = messages.parse(await receive(req, requestLimit));
    } catch {
      return reply(res, 400);
    } finally { clearTimeout(timer); }
    if (!sameHost(incoming, identity)) return reply(res, 409);
    if (incoming.kind === "active") {
      return reply(res, 200, activeResponse.parse({ kind: "active", operationId: await journal.activeOperation() }));
    }
    if (incoming.kind === "read") {
      const record = scopedRecord(await journal.read(incoming.operationId), identity, incoming.operationId);
      return reply(res, 200, { kind: "record", record });
    }
    let submission: Submission;
    try { submission = validatedSubmission(incoming.submission, identity); }
    catch { return reply(res, 400); }
    if (Date.parse(submission.expiresAt) <= Date.now()) return reply(res, 409);
    await journal.submit(submission);
    reply(res, 200, { kind: "accepted", operationId: submission.command.operationId, inputSha256: submission.inputSha256 });
  }
  return (req, res) => { void handle(req, res).catch(() => reply(res, 503)); };
}

interface SocketOptions {
  socketPath: string;
  agentUid: number;
  operatorGid: number;
  identity: Identity;
  timeoutMs?: number;
}

async function checkSocket(socketPath: string, agentUid: number, operatorGid: number): Promise<void> {
  const metadata = await lstat(socketPath);
  if (await realpath(socketPath) !== socketPath || !metadata.isSocket() || metadata.nlink !== 1 || metadata.uid !== agentUid
    || metadata.gid !== operatorGid || (metadata.mode & 0o7777) !== 0o660) throw requestFailed();
  for (let folder = dirname(socketPath);; folder = dirname(folder)) {
    const parent = await lstat(folder);
    const canReplace = (parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0;
    if (!parent.isDirectory() || (parent.uid !== agentUid && parent.uid !== 0) || canReplace) throw requestFailed();
    if (dirname(folder) === folder) return;
  }
}

export function createFleetJournalSocketClient({ socketPath, agentUid, operatorGid, identity: rawIdentity, timeoutMs = defaultDeadlineMs }: SocketOptions): FleetJournalBridge {
  const identity = identitySchema.parse(rawIdentity);
  const validId = (value: number) => Number.isSafeInteger(value) && value >= 0;
  if (!isAbsolute(socketPath) || resolve(socketPath) !== socketPath || socketPath.includes("\0") || !validId(agentUid) || !validId(operatorGid)
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw requestFailed();

  async function exchange(payload: JournalOperation): Promise<unknown> {
    await checkSocket(socketPath, agentUid, operatorGid);
    const data = JSON.stringify({ ...identity, ...payload });
    const size = Buffer.byteLength(data);
    if (size > requestLimit) throw requestFailed();
    return new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(timeoutMs);
      const req = request({ socketPath, path, method: "POST", agent: false, signal, headers: {
        accept: "application/json", "content-type": "application/json", "content-length": String(size),
      } }, res => {
        if (res.statusCode !== 200) { res.destroy(); reject(requestFailed()); return; }
        void receive(res, responseLimit).then(resolve, error => { res.destroy(); reject(error); });
      });
      req.once("error", reject);
      req.end(data);
    });
  }

  return {
    async activeOperation() {
      try { return activeResponse.parse(await exchange({ kind: "active" })).operationId; }
      catch { throw requestFailed(); }
    },
    async read(operationId) {
      try {
        fleetJobUuid.parse(operationId);
        const { record } = readResponse.parse(await exchange({ kind: "read", operationId }));
        return scopedRecord(record, identity, operationId);
      } catch { throw requestFailed(); }
    },
    async submit(value) {
      try {
        const submission = validatedSubmission(value, identity);
        const ack = submitResponse.parse(await exchange({ kind: "submit", submission }));
        if (ack.operationId !== submission.command.operationId || ack.inputSha256 !== submission.inputSha256) throw requestFailed();
      } catch { throw requestFailed(); }
    },
  };
}
