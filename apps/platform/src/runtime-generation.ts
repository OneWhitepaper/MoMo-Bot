import { createHash } from "node:crypto";
import type { ModelCatalog, SoftwareFeature } from "@momo/platform-contracts";
import type { RuntimeSettings } from "@momo/platform-contracts/runtime-settings";
import type { PoolClient } from "pg";
import { readDesiredSettings } from "./runtime-settings-store.ts";

const featureNames = ["branding", "budgets", "pricing", "hostedAccess", "managedModels"] as const satisfies readonly SoftwareFeature[];

interface ModelInputs {
  assignment_id: string | null;
  assignment_revision: number | null;
  catalog: ModelCatalog | null;
  wallet_id: string | null;
  credential_id: string | null;
  credential_deadline: Date | null;
  bearer_id: string | null;
  bearer_deadline: Date | null;
}
interface WorkspaceInputs extends ModelInputs {
  slug: string;
  status: string;
  binding_id: string | null;
  binding_version: number | null;
  origin: string | null;
  organization_id: string;
}

export const runtimeAccessStates = ["registered", "provisioning", "running"] as const;

export interface RuntimeGeneration {
  revision: number;
  settingsRevision: number;
  effective: RuntimeSettings;
  workspaceId: string;
  slug: string;
  status: string;
  binding: { id: string; version: number; origin: string; organizationId: string } | null;
  features: SoftwareFeature[];
  models: { catalog: ModelCatalog; bearerId: string } | null;
  cutoffMs: number;
}

function canonicalCatalog(catalog: ModelCatalog): ModelCatalog {
  return { anthropic: [...catalog.anthropic].sort(), openai: [...catalog.openai].sort(), openrouter: [...catalog.openrouter].sort() };
}

async function readInputs(client: PoolClient, workspaceId: string, now: Date, modelExpiry?: Date): Promise<WorkspaceInputs> {
  const { rows: [row] } = await client.query<WorkspaceInputs>(`SELECT w.slug, w.status, w.organization_id, r.id AS binding_id,
    r.authorization_version AS binding_version, r.origin, a.id AS assignment_id, a.revision AS assignment_revision,
    a.catalog, g.wallet_id, c.id AS credential_id, LEAST(c.expires_at, c.authority_expires_at, $3) AS credential_deadline,
    b.id AS bearer_id, LEAST(b.expires_at, b.authority_expires_at, c.expires_at, c.authority_expires_at, $3) AS bearer_deadline
    FROM momo_workspaces w
    LEFT JOIN momo_runtime_bindings r ON r.workspace_id = w.id AND r.revoked_at IS NULL
    LEFT JOIN momo_model_assignments a ON a.workspace_id = w.id
    LEFT JOIN momo_billing_accounts account ON account.organization_id = w.organization_id
    LEFT JOIN momo_gateway_bindings g ON g.account_id = account.id
    LEFT JOIN momo_runtime_credentials c ON $3::timestamptz IS NOT NULL AND w.status IN ('registered','provisioning','running')
      AND c.binding_id = r.id AND g.wallet_id IS NOT NULL AND c.account_id = account.id AND c.status = 'ready'
      AND c.create_request IS NOT NULL AND c.authorization_version = r.authorization_version AND c.assignment_revision = a.revision
      AND LEAST(c.expires_at, c.authority_expires_at) > $2
    LEFT JOIN momo_model_bearers b ON b.binding_id = r.id AND b.purpose = 'workspace_gateway' AND b.credential_id = c.id
      AND b.revoked_at IS NULL AND b.assignment_id = a.id AND b.assignment_revision = a.revision
      AND b.authorization_version = r.authorization_version AND LEAST(b.expires_at, b.authority_expires_at) > $2
    WHERE w.id = $1`, [workspaceId, now, modelExpiry ?? null]);
  if (!row) throw new Error("Workspace authority disappeared during snapshot generation");
  return row;
}

/** Call under the organization and workspace writer locks. Materialization stores no bearer, credential, or branding contents. */
export async function synchronizeRuntimeGeneration(client: PoolClient, workspaceId: string, at?: Date): Promise<RuntimeGeneration> {
  const now = at ?? (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now;
  const { rows: grants } = await client.query<{ feature: SoftwareFeature; expires_at: Date }>(`SELECT feature, max(expires_at) AS expires_at
    FROM momo_product_entitlements WHERE workspace_id = $1 AND revoked_at IS NULL AND expires_at > $2 GROUP BY feature`, [workspaceId, now]);
  const expiries = new Map(grants.map(row => [row.feature, row.expires_at]));
  const features = featureNames.filter(feature => expiries.has(feature));
  const raw = await readInputs(client, workspaceId, now, expiries.get("managedModels"));
  const { revision: settingsRevision, value } = await readDesiredSettings(client, workspaceId);
  const effective = { brand: expiries.has("branding") ? value.brand : null,
    budgets: expiries.has("budgets") ? value.budgets : {}, billing: expiries.has("pricing") ? value.billing : {} };
  const binding = raw.binding_id && raw.binding_version && raw.origin
    ? { id: raw.binding_id, version: raw.binding_version, origin: raw.origin, organizationId: raw.organization_id } : null;
  const catalog = raw.catalog && canonicalCatalog(raw.catalog);
  const models = catalog && Object.values(catalog).some(entries => entries.length > 0) && raw.bearer_id
    ? { catalog, bearerId: raw.bearer_id } : null;
  const modelInputs = { assignmentId: raw.assignment_id, walletId: raw.wallet_id,
    credentialId: raw.credential_id, bearerId: models?.bearerId ?? null };
  const deadlines = features.map(feature => expiries.get(feature)!.getTime());
  const credentialDeadline = raw.credential_id ? raw.credential_deadline?.getTime() ?? null : null;
  const modelDeadline = models ? raw.bearer_deadline?.getTime() ?? null : null;
  const cutoffMs = Math.min(...deadlines, credentialDeadline ?? Infinity, modelDeadline ?? Infinity);
  const fingerprint = createHash("sha256").update(JSON.stringify([
    1, workspaceId, raw.slug, raw.status, binding, settingsRevision, effective, features, deadlines,
    modelInputs, raw.assignment_revision, catalog, credentialDeadline, modelDeadline,
  ])).digest("hex");
  const inputs = { bindingId: binding?.id ?? null, assignmentId: modelInputs.assignmentId,
    credentialId: modelInputs.credentialId, bearerId: modelInputs.bearerId };
  const { rows: [head] } = await client.query<{ revision: string }>(`INSERT INTO momo_runtime_snapshot_heads (workspace_id,revision,fingerprint,input_ids)
    VALUES ($1,1,$2,$3) ON CONFLICT (workspace_id) DO UPDATE SET revision = momo_runtime_snapshot_heads.revision + 1,
    fingerprint = EXCLUDED.fingerprint, input_ids = EXCLUDED.input_ids
    WHERE momo_runtime_snapshot_heads.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint RETURNING revision::text`, [workspaceId, fingerprint, inputs]);
  const unchanged = head ?? (await client.query<{ revision: string }>("SELECT revision::text FROM momo_runtime_snapshot_heads WHERE workspace_id = $1", [workspaceId])).rows[0];
  return { revision: Number(unchanged.revision), settingsRevision, effective, binding, workspaceId, slug: raw.slug, status: raw.status, features, models, cutoffMs };
}
