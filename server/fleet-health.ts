import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { Agent, request } from "node:http";
import type { Socket } from "node:net";
import { isAbsolute, normalize } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { FLEET_SLUG } from "./fleet.ts";
import { HOSTED_CONTRACT_HEADER, HOSTED_CONTRACT_METADATA, HOSTED_CONTRACT_VERSION } from "./hosted-contract.ts";

export interface RuntimeReleaseIdentity {
  version: string;
  sourceCommit: string;
  buildId: string;
  artifactSha256: string;
}

export interface FleetHealth {
  workspaceId: string;
  workspaceSlug: string;
  bindingId: string;
  release: RuntimeReleaseIdentity;
}

const prefix = "momo_fleet_health_";
const tokenLength = prefix.length + 43;
const responseLimit = 4_096;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const releaseVersion = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,127}$/;
const buildIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const commit = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;

function sameCredential(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode && a.nlink === b.nlink
    && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readCredential(path: string): string | null {
  const owner = process.geteuid?.();
  if (owner === undefined || !isAbsolute(path) || normalize(path) !== path) return null;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.uid !== BigInt(owner) || before.nlink !== 1n || ![0o400n, 0o600n].includes(before.mode & 0o7777n)
      || (before.size !== BigInt(tokenLength) && before.size !== BigInt(tokenLength + 1))) return null;
    const buffer = Buffer.alloc(tokenLength + 2);
    let length = 0;
    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (!n) break;
      length += n;
    }
    if (BigInt(length) !== before.size || !sameCredential(before, fstatSync(fd, { bigint: true }))
      || !sameCredential(before, lstatSync(path, { bigint: true }))) return null;
    if (length === tokenLength + 1 && buffer[length - 1] !== 0x0a) return null;
    const credential = buffer.toString("utf8", 0, tokenLength);
    const encoded = credential.slice(prefix.length);
    if (!credential.startsWith(prefix) || encoded.length !== 43 || Buffer.from(encoded, "base64url").toString("base64url") !== encoded) return null;
    return credential;
  } finally { closeSync(fd); }
}

function expectedIdentity(input: FleetHealth): FleetHealth {
  const { workspaceId, workspaceSlug, bindingId, release: { version, sourceCommit, buildId, artifactSha256 } } = input;
  const fields = [[workspaceId, uuid], [workspaceSlug, FLEET_SLUG], [bindingId, uuid], [version, releaseVersion],
    [sourceCommit, commit], [buildId, buildIdPattern], [artifactSha256, digest]] as const;
  if (fields.some(([value, pattern]) => typeof value !== "string" || !pattern.test(value))) throw new Error("Invalid Fleet health target");
  return { workspaceId, workspaceSlug, bindingId, release: { version, sourceCommit, buildId, artifactSha256 } };
}

function readHealth(input: { agent: Agent; port: number; signal: AbortSignal }, path: "/api/health" | "/api/health/hosted", credential?: string) {
  return new Promise<{ body: unknown; socket: Socket; version: string | undefined }>((resolve, reject) => {
    const fail = () => reject(new Error("Fleet health response is unavailable"));
    const req = request({ host: "127.0.0.1", family: 4, method: "GET", ...input, path, maxHeaderSize: responseLimit,
      headers: { accept: "application/json", ...(credential ? { authorization: `Bearer ${credential}` } : {}) } }, (res) => {
      const socket = res.socket;
      const length = res.headers["content-length"];
      const version = res.headers[HOSTED_CONTRACT_HEADER];
      res.once("error", fail);
      res.once("close", () => { if (!res.complete) fail(); });
      if (!socket || res.statusCode !== 200 || typeof res.headers["content-type"] !== "string"
        || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(res.headers["content-type"]) || res.headers["content-encoding"] !== undefined
        || (length !== undefined && (!/^\d+$/.test(length) || Number(length) > responseLimit))) {
        fail(); res.destroy(); return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > responseLimit) { fail(); res.destroy(); return; }
        chunks.push(chunk);
      });
      res.once("end", () => {
        try {
          if (!res.complete || input.signal.aborted) return fail();
          const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
          const body: unknown = JSON.parse(raw);
          // The health endpoints emit their own JSON. A round trip rejects duplicated keys rather than accepting the last value.
          const compact = raw.replace(/("(?:[^"\\]|\\.)*")|[\t\n\r ]/g, (_match, quoted) => quoted ?? "");
          if (compact !== JSON.stringify(body)) return fail();
          resolve({ body, socket, version: typeof version === "string" ? version : undefined });
        } catch { fail(); }
      });
    });
    req.once("error", fail);
    req.end();
  });
}

/** Uses an explicit credential path from trusted host configuration; the runner must separately verify ownership of the listening service. */
export async function checkFleetHealth(input: { port: number; credentialFile: string; expected: FleetHealth; timeoutMs: number }): Promise<boolean> {
  const { port, credentialFile, timeoutMs } = input;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) return false;
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const expected = expectedIdentity(input.expected);
    const credential = readCredential(credentialFile);
    if (!credential || signal.aborted) return false;
    const requestInput = { agent, port, signal };
    const health = await readHealth(requestInput, "/api/health", credential);
    if (!isDeepStrictEqual(health.body, { app: "openmausbot", fleet: expected }) || health.socket.destroyed) return false;
    const hosted = await readHealth(requestInput, "/api/health/hosted");
    return !signal.aborted && hosted.socket === health.socket && hosted.version === String(HOSTED_CONTRACT_VERSION)
      && isDeepStrictEqual(hosted.body, { ok: true, service: "openmausbot", membershipAuthority: "portal", workspace: expected.workspaceSlug, ...HOSTED_CONTRACT_METADATA });
  } catch { return false; }
  finally { agent.destroy(); }
}
