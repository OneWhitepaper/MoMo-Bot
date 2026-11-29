import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import type { DesktopProvider } from "@momo/platform-contracts";
import { PlatformError } from "./errors.ts";
import { listAssignedModels, resolveModelSubject } from "./model-access.ts";
import type { AuthorizedModelSubject } from "./model-access.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";

const unavailable = () => new PlatformError(503, "desktop_models_unavailable", "组织模型列表暂时不可用，请稍后重试。");

async function readBinding(pool: Pool, authorization: AuthorizedModelSubject) {
  if(authorization.subject.kind!=="desktop")throw unavailable();
  const row = (await pool.query<{ wallet_id: string; created_at: Date; assignment_id: string }>(`SELECT g.wallet_id,g.created_at,ma.id AS assignment_id
    FROM momo_gateway_bindings g JOIN momo_billing_accounts a ON a.id=g.account_id
    JOIN momo_model_assignments ma ON ma.organization_id=a.organization_id AND ma.workspace_id IS NULL
    WHERE a.id=$1 AND a.organization_id=$2 AND ma.revision=$3 AND ma.catalog=$4::jsonb
      AND ma.credential_quota=$5 AND ma.credential_ttl_seconds=$6`, [authorization.billingAccountId, authorization.subject.organizationId,
    authorization.assignment.revision, authorization.assignment.catalog, authorization.assignment.credentialQuota, authorization.assignment.credentialTtlSeconds])).rows[0];
  if (!row) throw unavailable();
  return { walletId: row.wallet_id, createdAt: row.created_at.getTime(), assignmentId: row.assignment_id };
}

export async function desktopSessionProviders(pool: Pool, gateway: NewApiGateway | undefined, modelAccessToken: string): Promise<DesktopProvider[]> {
  if (!gateway) return [];
  let authorization: AuthorizedModelSubject;
  try { authorization = await resolveModelSubject(pool, modelAccessToken, { kind: "desktop" }); }
  catch (error) {
    if (error instanceof PlatformError && ["model_assignment_missing", "runtime_credential_pending"].includes(error.code)) return [];
    throw error;
  }
  const binding = await readBinding(pool, authorization);
  let catalog;
  try {
    if ((await gateway.readAccount(authorization.billingAccountId)).walletId !== binding.walletId) throw unavailable();
    catalog = await listAssignedModels(gateway, authorization.billingAccountId, authorization.assignment);
    if ((await gateway.readAccount(authorization.billingAccountId)).walletId !== binding.walletId) throw unavailable();
  } catch { throw unavailable(); }
  const current = await resolveModelSubject(pool, modelAccessToken, { kind: "desktop" });
  const currentBinding = await readBinding(pool, current);
  if (!isDeepStrictEqual(authorization, current) || !isDeepStrictEqual(binding, currentBinding)) throw unavailable();
  return (["anthropic", "openai", "openrouter"] as const).filter(id => catalog[id].length > 0)
    .map(id => ({ id, configured: true, models: catalog[id] }));
}
