import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { z } from "zod";
import type { FleetHealth } from "./fleet-health.ts";
import { json } from "./harness/http.ts";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const version = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const diagnosticSchema = z.strictObject({
  version: z.literal(1), workspaceId: uuid, bindingId: uuid,
  workspaceSlug: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/u),
  release: z.strictObject({ version: z.string().max(128).regex(version), sourceCommit: z.string().regex(/^[0-9a-f]{40}$/u),
    buildId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u), artifactSha256: z.string().regex(/^[0-9a-f]{64}$/u) }),
  token: z.string().regex(/^momo_fleet_health_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u),
});
const limit = 4096;
type Binding = Pick<FleetHealth, "workspaceId" | "workspaceSlug" | "bindingId">;
const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.gid === b.gid
  && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

function readDiagnostic(path: string): z.infer<typeof diagnosticSchema> | null {
  let fd: number | undefined;
  try {
    if (!isAbsolute(path) || normalize(path) !== path || !process.geteuid) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.geteuid()) || before.nlink !== 1n
      || ![0o400n, 0o600n].includes(before.mode & 0o7777n) || before.size < 1n || before.size > BigInt(limit)) return null;
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, bytes.length - count, null);
      if (!n) break;
      count += n;
    }
    if (BigInt(count) !== before.size || !sameFile(before, fstatSync(fd, { bigint: true })) || !sameFile(before, lstatSync(path, { bigint: true }))) return null;
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count));
    const parsed: unknown = JSON.parse(raw);
    if (raw.trim() !== JSON.stringify(parsed)) return null;
    return diagnosticSchema.parse(parsed);
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** A diagnostic response from launch configuration; the host must independently verify installed bytes and service ownership. It grants no runtime access or readiness. */
export function createFleetRuntimeHealth(env: NodeJS.ProcessEnv, binding: Binding | null): (authorization: string | undefined) => FleetHealth | null {
  const path = env.MOMO_FLEET_HEALTH_FILE;
  const configured = path && binding ? readDiagnostic(path) : null;
  const accepted = configured && binding && configured.workspaceId === binding.workspaceId && configured.workspaceSlug === binding.workspaceSlug
    && configured.bindingId === binding.bindingId ? configured : null;
  const expected = accepted ? Buffer.from(`Bearer ${accepted.token}`) : null;
  return authorization => {
    if (!accepted || !expected || typeof authorization !== "string" || Buffer.byteLength(authorization) !== expected.length
      || !timingSafeEqual(expected, Buffer.from(authorization))) return null;
    return { workspaceId: accepted.workspaceId, workspaceSlug: accepted.workspaceSlug, bindingId: accepted.bindingId, release: { ...accepted.release } };
  };
}

export function handleFleetRuntimeHealthRequest(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  fleetRuntimeHealth: ReturnType<typeof createFleetRuntimeHealth>,
): boolean {
  if (method === "GET" && path === "/api/health" && req.headers.authorization?.startsWith("Bearer momo_fleet_health_")) {
    res.setHeader("cache-control", "no-store");
    const fleet = fleetRuntimeHealth(req.headers.authorization);
    if (fleet) json(res, 200, { app: "openmausbot", fleet });
    else json(res, 401, { error: "Fleet health credential is unavailable." });
    return true;
  }
  return false;
}
