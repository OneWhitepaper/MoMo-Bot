import type { PoolClient } from "pg";
import type { ModelSubject } from "@momo/platform-contracts";

export interface CloudHomeMachine {
  binding_id: string; machine_id: string; role: "home" | "team"; public_origin: string;
  owner_user_id: string | null; organization_id: string | null; team_id: string | null;
  billing_account_id: string; machine_token_hash: string; machine_expires_at: Date;
  generation: number; access_epoch: number; model_epoch: number; model_lease_expires_at: Date | null;
  revoked_at: Date | null; owner_verified: boolean | null; account_matches: boolean; wallet_id: string | null;
}

export function cloudHomeSubject(row: Pick<CloudHomeMachine,"binding_id"|"machine_id"|"generation"|"model_epoch"|"role"|"owner_user_id"|"organization_id"|"team_id">): Extract<ModelSubject,{kind:"cloudHome"}> {
  return {kind:"cloudHome",bindingId:row.binding_id,machineId:row.machine_id,generation:row.generation,modelEpoch:row.model_epoch,
    ownership:row.role==="home" ? {role:"home",ownerUserId:row.owner_user_id!} : {role:"team",organizationId:row.organization_id!,teamId:row.team_id!}};
}

export function cloudHomeMachineActive(row: CloudHomeMachine,now: Date): boolean {
  return !row.revoked_at && row.machine_expires_at>now && row.account_matches && (row.role==="team" || row.owner_verified===true);
}

export function sameCloudHomeSubject(row: CloudHomeMachine,subject: Extract<ModelSubject,{kind:"cloudHome"}>): boolean {
  return row.binding_id===subject.bindingId && row.machine_id===subject.machineId && row.generation===subject.generation && row.model_epoch===subject.modelEpoch
    && (subject.ownership.role==="home" ? row.role==="home" && row.owner_user_id===subject.ownership.ownerUserId
      : row.role==="team" && row.organization_id===subject.ownership.organizationId && row.team_id===subject.ownership.teamId);
}

export async function lockCloudHomeMachine(client: PoolClient,bindingId: string): Promise<CloudHomeMachine|null> {
  const initial=(await client.query<{organization_id:string|null;owner_user_id:string|null;billing_account_id:string}>("SELECT organization_id,owner_user_id,billing_account_id FROM momo_cloud_homes WHERE binding_id=$1",[bindingId])).rows[0];
  if(!initial)return null;
  if(initial.organization_id)await client.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE",[initial.organization_id]);
  else await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE',[initial.owner_user_id]);
  await client.query("SELECT id FROM momo_billing_accounts WHERE id=$1 FOR SHARE",[initial.billing_account_id]);
  await client.query("SELECT binding_id FROM momo_cloud_homes WHERE binding_id=$1 FOR UPDATE",[bindingId]);
  const row=(await client.query<CloudHomeMachine>(`SELECT h.*,u."emailVerified" AS owner_verified,g.wallet_id,
    (a.owner_user_id IS NOT DISTINCT FROM h.owner_user_id AND a.organization_id IS NOT DISTINCT FROM h.organization_id) AS account_matches
    FROM momo_cloud_homes h JOIN momo_billing_accounts a ON a.id=h.billing_account_id
    LEFT JOIN "user" u ON u.id=h.owner_user_id LEFT JOIN momo_gateway_bindings g ON g.account_id=a.id
    WHERE h.binding_id=$1`,[bindingId])).rows[0];
  return row??null;
}
