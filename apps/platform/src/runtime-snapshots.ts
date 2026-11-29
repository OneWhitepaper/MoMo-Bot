import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { RuntimeSnapshot, SettingsApplied } from "@momo/platform-contracts";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";
import { ensureWorkspaceModelBearer, readWorkspaceModelBearer } from "./runtime-credentials.ts";
import { runtimeAccessStates, synchronizeRuntimeGeneration, type RuntimeGeneration } from "./runtime-generation.ts";
import { databaseTime, resolveRuntimeBinding } from "./workspace-access.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";

const maxAge = 60_000;
const clockSkew = 5_000;
const macPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const receiptPattern = /^[1-9]\d{0,15}\.[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const accessState = z.enum(runtimeAccessStates);
export const settingsAppliedInput = z.strictObject({
  version: z.literal(1), snapshotRevision: z.number().int().positive(), settingsRevision: z.number().int().nonnegative(),
  issuedAt: z.number().int().positive(), receipt: z.string().max(60).regex(receiptPattern),
  installed: z.strictObject({ branding: z.enum(["default", "configured", "retained"]),
    budget: z.enum(["off", "configured", "retained"]), pricing: z.enum(["unset", "configured", "retained"]) }),
});

export const invalidRuntimeCredential = () => new PlatformError(401, "invalid_runtime_credential", "运行实例凭据无效或已失效。");
const snapshotUnavailable = () => new PlatformError(503, "runtime_snapshot_unavailable", "工作区配置暂时不可用，请稍后重试。");

interface SnapshotContext {
  pool: Pool;
  secretKey: Buffer;
  gateway?: NewApiGateway;
  clock?: () => Date;
}

type CurrentGeneration = Omit<RuntimeGeneration, "binding"> & { binding: NonNullable<RuntimeGeneration["binding"]> };

async function boundGeneration(client: PoolClient, token: string, now: () => Promise<Date>): Promise<{ current: CurrentGeneration; at: Date }> {
  const prior = await resolveRuntimeBinding(client, token);
  if (!prior || await lockWorkspaceAuthority(client, prior.workspace_id) !== prior.organization_id) throw invalidRuntimeCredential();
  const binding = await resolveRuntimeBinding(client, token);
  if (binding?.id !== prior.id) throw invalidRuntimeCredential();
  const at = await now();
  const current = await synchronizeRuntimeGeneration(client, prior.workspace_id, at);
  if (current.binding?.id !== binding.id || current.binding.version !== binding.authorization_version || !accessState.safeParse(current.status).success) throw invalidRuntimeCredential();
  return { current: { ...current, binding: current.binding }, at };
}

function receiptMac(key: Buffer, current: CurrentGeneration, issuedAt: number, expiresAt: number): string {
  return createHmac("sha256", key).update(JSON.stringify([1, current.binding.id, current.binding.version, current.workspaceId,
    current.revision, current.settingsRevision, issuedAt, expiresAt])).digest("base64url");
}

function decodeReceipt(key: Buffer, current: CurrentGeneration, { receipt, issuedAt }: SettingsApplied): number | null {
  const [expiry, signature] = receipt.split(".");
  const expiresAt = Number(expiry);
  if (!Number.isSafeInteger(expiresAt) || `${expiresAt}` !== expiry || expiresAt <= issuedAt || expiresAt - issuedAt > maxAge || !macPattern.test(signature)) return null;
  const expected = receiptMac(key, current, issuedAt, expiresAt);
  return timingSafeEqual(Buffer.from(expected, "ascii"), Buffer.from(signature, "ascii")) ? expiresAt : null;
}

function matchesInstallation(current: CurrentGeneration, { branding, budget, pricing }: SettingsApplied["installed"]): boolean {
  const { brand, budgets, billing } = current.effective;
  const has = (feature: RuntimeSnapshot["features"][number]) => current.features.includes(feature);
  return (has("branding") ? branding === (brand ? "configured" : "default") : branding !== "configured")
    && (has("budgets") ? budgets.monthlyUsd === undefined ? budget !== "configured" : budget === (budgets.monthlyUsd > 0 ? "configured" : "off") : budget !== "configured")
    && (has("pricing") ? pricing === (Object.keys(billing.prices ?? {}).length > 0 ? "configured" : "unset") : pricing !== "configured");
}

export function createRuntimeSnapshots({ pool, secretKey, gateway, clock }: SnapshotContext) {
  const receiptKey = Buffer.from(hkdfSync("sha256", secretKey, Buffer.alloc(0), "momo-runtime-applied-v1", 32));
  const time = async (client: PoolClient) => clock ? clock() : databaseTime(client);
  return {
    async issue(token: string): Promise<RuntimeSnapshot> {
      const binding = await resolveRuntimeBinding(pool, token);
      if (!binding) throw invalidRuntimeCredential();
      if (gateway) {
        await ensureWorkspaceModelBearer({ pool, gateway, secretKey,
          subject: { kind: "workspace", workspaceId: binding.workspace_id, organizationId: binding.organization_id, bindingId: binding.id } }).catch(error => {
          if (!(error instanceof PlatformError) || error.code !== "runtime_key_limit_reached") throw error;
        });
      }
      return transaction(pool, async client => {
        const lookup = () => boundGeneration(client, token, () => time(client));
        let { current, at } = await lookup();
        let models: RuntimeSnapshot["models"] = null;
        if (current.models) {
          const bearer = await readWorkspaceModelBearer(client, { secretKey, now: at, subject: { kind: "workspace", workspaceId: current.workspaceId,
            organizationId: current.binding.organizationId, bindingId: current.binding.id } });
          if (bearer?.bearerId === current.models.bearerId) models = { catalog: current.models.catalog, token: bearer.token };
          else {
            ({ current, at } = await lookup());
            if (current.models) throw snapshotUnavailable();
          }
        }
        const { rows: [observed] } = await client.query<{ last_issued_at_ms: string }>("SELECT last_issued_at_ms::text FROM momo_runtime_settings_observations WHERE binding_id = $1", [current.binding.id]);
        const seenAt = await time(client);
        const issuedAt = Math.max(seenAt.getTime(), Number(observed?.last_issued_at_ms ?? 0) + 1);
        const expiresAt = Math.min(issuedAt + maxAge, current.cutoffMs);
        if (issuedAt > seenAt.getTime() + clockSkew || expiresAt <= issuedAt) throw snapshotUnavailable();
        await client.query(`INSERT INTO momo_runtime_settings_observations(binding_id,last_issued_at_ms,last_seen_at) VALUES ($1,$2,$3)
          ON CONFLICT (binding_id) DO UPDATE SET last_issued_at_ms = EXCLUDED.last_issued_at_ms,
          last_seen_at = GREATEST(momo_runtime_settings_observations.last_seen_at,EXCLUDED.last_seen_at)`, [current.binding.id, issuedAt, seenAt]);
        return { version: 1, bindingId: current.binding.id, workspaceId: current.workspaceId, workspaceSlug: current.slug,
          publicOrigin: current.binding.origin, accessState: accessState.parse(current.status), revision: current.revision,
          settingsRevision: current.settingsRevision, issuedAt, expiresAt, applyReceipt: `${expiresAt}.${receiptMac(receiptKey, current, issuedAt, expiresAt)}`,
          features: current.features, ...current.effective, models };
      });
    },
    async acknowledge(token: string, value: SettingsApplied): Promise<boolean> {
      return transaction(pool, async client => {
        const { current, at } = await boundGeneration(client, token, () => time(client));
        if (value.snapshotRevision !== current.revision || value.settingsRevision !== current.settingsRevision || value.issuedAt > at.getTime() + clockSkew) return false;
        const expiresAt = decodeReceipt(receiptKey, current, value);
        if (!expiresAt || !matchesInstallation(current, value.installed)) return false;
        const { rows: [observed] } = await client.query<{ last_issued_at_ms: string }>("SELECT last_issued_at_ms::text FROM momo_runtime_settings_observations WHERE binding_id = $1", [current.binding.id]);
        if (!observed || value.issuedAt > Number(observed.last_issued_at_ms)) return false;
        const { branding, budget, pricing } = value.installed;
        const digest = createHash("sha256").update(JSON.stringify([current.binding.id, current.binding.version, current.revision,
          current.settingsRevision, value.issuedAt, expiresAt, branding, budget, pricing])).digest("hex");
        const { rows: [previous] } = await client.query<{ issued_at_ms: string; digest: string }>("SELECT issued_at_ms::text,digest FROM momo_runtime_applied_settings WHERE binding_id = $1", [current.binding.id]);
        if (previous && value.issuedAt <= Number(previous.issued_at_ms)) return previous.digest === digest;
        const receivedAt = await time(client);
        if (receivedAt.getTime() >= expiresAt) return false;
        await client.query(`INSERT INTO momo_runtime_applied_settings(binding_id,binding_version,snapshot_revision,settings_revision,issued_at_ms,expires_at_ms,installed,digest,received_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
          ON CONFLICT (binding_id) DO UPDATE SET binding_version = EXCLUDED.binding_version, snapshot_revision = EXCLUDED.snapshot_revision,
          settings_revision = EXCLUDED.settings_revision, issued_at_ms = EXCLUDED.issued_at_ms, expires_at_ms = EXCLUDED.expires_at_ms,
          installed = EXCLUDED.installed, digest = EXCLUDED.digest, received_at = EXCLUDED.received_at`, [current.binding.id, current.binding.version, current.revision,
          current.settingsRevision, value.issuedAt, expiresAt, value.installed, digest, receivedAt]);
        return true;
      });
    },
  };
}
