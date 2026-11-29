import { createHash, X509Certificate } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { fleetHostToken } from "../packages/platform-contracts/src/fleet.ts";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import { fleetPlatformSeedDeliverySchema, type FleetPlatformSeedDelivery } from "./fleet-platform-client.ts";
import { type FleetProvisionCommand } from "./fleet-provision-command.ts";
import type { FleetReservation } from "./fleet-registry.ts";
import { pinFleetRelease, type PinnedFleetRelease } from "./fleet-release.ts";
import { caddySite, fleetLayout, fleetUser, workspaceDataDir, workspaceHome } from "./fleet.ts";

const maximumFile = 8 * 1024 * 1024;
const origin = z.string().max(300).refine(value => { try { const url = new URL(value); return url.protocol === "https:" && url.origin === value; } catch { return false; } });
const caCertificate = z.string().max(8192).refine(value => {
  try {
    return /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n$/u.test(value)
      && new X509Certificate(value).ca;
  } catch { return false; }
});
const configuration = z.strictObject({ platformOrigin: origin, token: z.string().regex(fleetHostToken), caCertificate: caCertificate.optional() });
const offline: { verifyBundle(path: string): Promise<{ manifestSha256: string; manifest: { metadata: { version: string; architecture: string; fleet?: unknown }; directories: { path: string }[]; files: { path: string }[] } }> }
  = createRequire(import.meta.url)("../scripts/platform-release/linux-offline-core.mjs");
const layout = fleetLayout();

function invalid(): never { throw new Error("Invalid Fleet provision assets"); }

export function sameFleetProvisionFile(left: BigIntStats, right: BigIntStats): boolean {
  return ["dev", "ino", "uid", "gid", "mode", "nlink", "size", "mtimeNs", "ctimeNs"].every(key => left[key as keyof BigIntStats] === right[key as keyof BigIntStats]);
}

export async function fleetProvisionRootDirectory(path: string): Promise<BigIntStats> {
  if (!path.startsWith("/") || await realpath(path) !== path) invalid();
  for (let current = path;; current = dirname(current)) {
    const stat = await lstat(current, { bigint: true });
    if (!stat.isDirectory() || stat.uid !== 0n || stat.gid !== 0n || (stat.mode & 0o022n) !== 0n) invalid();
    if (current === "/") return lstat(path, { bigint: true });
  }
}

export async function readFleetProvisionRootFile(path: string, maximum = maximumFile, modes = [0o400n, 0o600n]): Promise<Buffer> {
  await fleetProvisionRootDirectory(dirname(path));
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.uid !== 0n || before.gid !== 0n || before.nlink !== 1n || !modes.includes(before.mode & 0o7777n)
      || before.size < 0n || before.size > BigInt(maximum)) invalid();
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    if (offset !== Number(before.size) || !sameFleetProvisionFile(before, await fd.stat({ bigint: true }))
      || !sameFleetProvisionFile(before, await lstat(path, { bigint: true }))) invalid();
    return bytes.subarray(0, offset);
  } finally { await fd.close(); }
}

export async function readFleetProvisionPlatformConfiguration() {
  const bytes = await readFleetProvisionRootFile("/etc/momo-fleet-bootstrap/platform.json", 12288);
  const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const accepted = configuration.parse(raw);
  if (!bytes.equals(Buffer.from(JSON.stringify(accepted) + "\n"))) invalid();
  return accepted;
}

export async function verifyFleetProvisionRelease(releaseInput: unknown): Promise<PinnedFleetRelease> {
  const release = pinFleetRelease(releaseInput, process.arch as "arm64" | "x64");
  const slot = `/opt/momo/releases/${release.version}-${release.sha256}`;
  await fleetProvisionRootDirectory(slot);
  const receiptBytes = await readFleetProvisionRootFile(`/etc/momo-fleet-bootstrap/releases/${release.version}-${release.sha256}.json`, 8192, [0o400n]);
  const receipt: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(receiptBytes));
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) invalid();
  const row = receipt as Record<string, unknown>;
  if (Object.keys(row).length !== 3 || row.schemaVersion !== 1 || !isDeepStrictEqual(row.release, release)
    || typeof row.manifestSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(row.manifestSha256)) invalid();
  const actual = await offline.verifyBundle(slot);
  if (actual.manifestSha256 !== row.manifestSha256 || actual.manifest.metadata.version !== release.version || actual.manifest.metadata.architecture !== release.architecture
    || !isDeepStrictEqual(actual.manifest.metadata.fleet, { sourceCommit: release.sourceCommit, buildId: release.buildId, dataSchema: release.dataSchema, readableSchemas: release.readableSchemas })) invalid();
  for (const directory of actual.manifest.directories) await fleetProvisionRootDirectory(join(slot, directory.path));
  for (const file of [...actual.manifest.files, { path: "manifest.json" }]) await readFleetProvisionRootFile(join(slot, file.path), 512 * 1024 * 1024, [0o644n, 0o755n]);
  return release;
}

export function renderFleetProvisionAssets(input: { command: FleetProvisionCommand; seed: FleetPlatformSeedDelivery; reservation: FleetReservation; platformOrigin: string }) {
  try {
    const command = createFleetCommandIdentity(input.command).command, seed = fleetPlatformSeedDeliverySchema.parse(input.seed), { reservation } = input;
    if (command.kind !== "remote" || command.action !== "provision" || !origin.safeParse(input.platformOrigin).success) invalid();
    const provision = seed.provision, slug = command.workspaceSlug;
    const metadata = JSON.stringify({ bindingId: provision.bindingId, workspaceId: provision.workspaceId, workspaceSlug: provision.workspaceSlug,
      publicOrigin: provision.publicOrigin, credentialRef: provision.credentialRef, revision: provision.revision, createdAt: provision.createdAt });
    if (command.seedSha256 !== createHash("sha256").update("momo.fleet.provisioning.v1\n").update(metadata).digest("hex")
      || command.seedRef !== provision.credentialRef || command.createdAt !== provision.createdAt || provision.workspaceSlug !== slug
      || reservation.workspaceId !== command.workspaceIds[0] || reservation.workspaceId !== provision.workspaceId || reservation.slug !== slug
      || reservation.unixUser !== fleetUser(slug) || reservation.home !== workspaceHome(layout, slug) || reservation.dataDir !== workspaceDataDir(layout, slug)
      || !Number.isSafeInteger(reservation.uid) || reservation.uid < 1000 || reservation.uid > 4294967294 || reservation.gid !== reservation.uid
      || !Number.isSafeInteger(reservation.port) || reservation.port < 1024 || reservation.port > 65534 || reservation.webhookPort !== reservation.port + 1) invalid();
    return { ...renderFleetColdTemplates(command, reservation, provision, input.platformOrigin), runtimeToken: seed.token + "\n" };
  } catch { invalid(); }
}

export function renderFleetColdTemplates(command: FleetProvisionCommand, reservation: FleetReservation, provision: FleetPlatformSeedDelivery["provision"], platformOrigin: string) {
  const slug = reservation.slug;
  const root = `/opt/momo/releases/${command.release.version}-${command.release.sha256}`;
  const unit = ["[Unit]", "Description=MoMo workspace %i", "After=network-online.target openmausbot-fence.service", "Requires=openmausbot-fence.service", "", "[Service]",
    "Type=simple", "User=omb-%i", "Group=omb-%i", `WorkingDirectory=${layout.homesDir}/%i`, `EnvironmentFile=${layout.instancesDir}/%i.env`,
    `Environment=HOME=${layout.homesDir}/%i`, "Environment=PATH=/usr/local/bin:/usr/bin:/bin", "ExecStart=/usr/bin/false", "Restart=no", "KillMode=control-group", "TimeoutStopSec=30",
    "PrivateTmp=yes", "NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=yes", `ReadWritePaths=${layout.homesDir}/%i`, ""].join("\n");
  const environment = [`OMB_PORT=${reservation.port}`, `OMB_WEBHOOK_PORT=${reservation.webhookPort}`, `OMB_DATA_DIR=${reservation.dataDir}`, `OMB_PUBLIC_URL=${provision.publicOrigin}`,
    `MOMO_PLATFORM_ORIGIN=${platformOrigin}`, `MOMO_WORKSPACE_SLUG=${slug}`, "MOMO_WORKSPACE_MEMBERSHIP=portal", `MOMO_PUBLIC_ORIGIN=${provision.publicOrigin}`,
    `MOMO_WORKSPACE_ID=${provision.workspaceId}`, `MOMO_RUNTIME_BINDING_ID=${provision.bindingId}`, `MOMO_RUNTIME_TOKEN_FILE=${reservation.home}/.momo/runtime-token`,
    `MOMO_FLEET_HEALTH_FILE=${reservation.home}/.momo/fleet-health.json`, ""].join("\n");
  const selection = `[Service]\nExecStart=\nExecStart=${root}/runtime/node ${root}/payload/node_modules/momobot/cli.js serve --port \${OMB_PORT} --data-dir \${OMB_DATA_DIR} --public-url \${OMB_PUBLIC_URL} --label ${slug} --no-pair\n`;
  const site = caddySite({ host: new URL(provision.publicOrigin).host, port: reservation.port, webhookPort: reservation.webhookPort, status: "provisioning" });
  return { unit, environment, selection, site, healthIdentity: { version: 1 as const, workspaceId: provision.workspaceId,
    workspaceSlug: slug, bindingId: provision.bindingId, release: { version: command.release.version, sourceCommit: command.release.sourceCommit,
    buildId: command.release.buildId, artifactSha256: command.release.sha256 } } };
}

export async function confirmFleetProvisionHandle(path: string, fd: FileHandle, expected: BigIntStats): Promise<void> {
  const opened = await fd.stat({ bigint: true }), named = await lstat(path, { bigint: true });
  if (!sameFleetProvisionFile(opened, expected) || !sameFleetProvisionFile(named, expected)) invalid();
}
