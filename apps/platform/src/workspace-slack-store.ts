import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  slackRecordedStates, slackTargetId, workspacePortalUuid, type PortalWorkspace, type SlackManagementState, type SlackOperation, type SlackOperationReceipt,
  type SlackOperatorPage, type SlackOperatorRecord,
} from "../../../packages/platform-contracts/src/workspace-portal.ts";
import { recordAudit } from "./authorization.ts";
import { PlatformError } from "./errors.ts";
import { reserveConsoleOperatorReceipt, withConsoleOperatorReceipt } from "./operator-operation-receipts.ts";
import { invalidOperatorQuery, operatorMissing, operatorPage, operatorPagination, operatorQuery } from "./operator-pagination.ts";
import { activeBinding } from "./workspace-access.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";

const states = [...slackRecordedStates, "setup_requested", "unconfigured"] as const;
const operationBase = { requestId: z.string().regex(workspacePortalUuid), expectedRevision: z.number().int().min(1).max(2_147_483_646) };
const operation = z.union([
  z.strictObject({ ...operationBase, state: z.enum(slackRecordedStates), targetId: z.string().regex(slackTargetId) }),
  z.strictObject({ ...operationBase, state: z.literal("unconfigured") }),
]);
interface RecordRow { id: string; botId: string; revision: number; state: SlackManagementState; targetId: string | null; recordedAt: string }
const columns = `s.id,s.bot_id AS "botId",s.revision,s.state,s.target_id AS "targetId",
  to_char(s.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"`;

export function slackState(record: RecordRow | null, targets: ReadonlyMap<string, string> | undefined): SlackManagementState {
  return record && (!record.targetId || targets?.has(record.targetId)) ? record.state : "unconfigured";
}

export async function readWorkspaceSlack(db: PoolClient, workspaceId: string, bindingId: string, botId: string): Promise<RecordRow | null> {
  return (await db.query<RecordRow>(`SELECT ${columns} FROM momo_workspace_slack_management s
    WHERE s.workspace_id=$1 AND s.binding_id=$2 AND s.bot_id=$3`, [workspaceId, bindingId, botId])).rows[0] ?? null;
}

export async function requestSlackSetup(db: PoolClient, workspace: PortalWorkspace, bindingId: string, botId: string, actor: string) {
  const previous = await readWorkspaceSlack(db, workspace.id, bindingId, botId);
  if (previous?.state === "setup_requested") return previous;
  const { rows: [row] } = await db.query<RecordRow>(`INSERT INTO momo_workspace_slack_management AS s
    (id,workspace_id,organization_id,binding_id,bot_id,state,recorded_by) VALUES ($1,$2,$3,$4,$5,'setup_requested',$6)
    ON CONFLICT (workspace_id,binding_id,bot_id) DO UPDATE SET state='setup_requested',target_id=NULL,revision=s.revision+1,
      recorded_by=EXCLUDED.recorded_by,recorded_at=clock_timestamp()
    RETURNING ${columns}`, [previous?.id ?? randomUUID(), workspace.id, workspace.organizationId, bindingId, botId, actor]);
  await recordAudit(db, workspace.organizationId, actor, "slack_management.setup_requested", row.id);
  return row;
}

export async function listSlackManagement(db: PoolClient, url: URL, targets: ReadonlyMap<string, string> | undefined): Promise<SlackOperatorPage> {
  const input = operatorQuery(url, ["state", "limit", "after"]);
  const filter = input.get("state") ?? "";
  if (input.has("state") && !states.some(value => value === filter)) throw invalidOperatorQuery();
  const search = new URLSearchParams(input);
  const after = input.get("after");
  if (after !== null) search.set("cursor", after);
  const { limit, cursor } = operatorPagination(search, "slack-management", filter);
  if (cursor && !workspacePortalUuid.test(cursor.id)) throw invalidOperatorQuery();
  const { rows } = await db.query<RecordRow & { workspaceId: string; organizationId: string; name: string }>(`SELECT ${columns},
    w.id AS "workspaceId",w.organization_id AS "organizationId",w.name FROM momo_workspace_slack_management s
    JOIN momo_workspaces w ON w.id=s.workspace_id AND w.organization_id=s.organization_id AND w.status='running'
    JOIN momo_runtime_bindings b ON b.id=s.binding_id AND b.workspace_id=w.id AND b.revoked_at IS NULL
    WHERE ($1::text IS NULL OR s.state=$1) AND ($2::timestamptz IS NULL OR (s.recorded_at,s.id)<($2::timestamptz,$3::uuid))
    ORDER BY s.recorded_at DESC,s.id DESC LIMIT $4`, [filter || null, cursor?.at ?? null, cursor?.id ?? null, limit + 1]);
  const page = operatorPage(rows.map(row => ({ ...row, createdAt: row.recordedAt })), limit, "slack-management", filter);
  return { items: page.items.map(({ workspaceId, organizationId, name, createdAt, ...row }) => ({ ...row, recordedAt: createdAt,
    workspace: { id: workspaceId, organizationId, name }, state: slackState(row, targets), targetId: row.targetId && targets?.has(row.targetId) ? row.targetId : null })),
  nextAfter: page.nextCursor, targetIds: [...(targets?.keys() ?? [])].sort() };
}

export function parseSlackOperation(raw: unknown): SlackOperation { return operation.parse(raw); }

export async function mutateSlackManagement(db: PoolClient, input: {
  workspaceId: string; botId: string; actorId: string; operation: SlackOperation; targets?: ReadonlyMap<string, string>;
}): Promise<SlackOperationReceipt> {
  const { workspaceId, botId, actorId, operation: command, targets } = input;
  const org = await lockWorkspaceAuthority(db, workspaceId);
  const binding = org ? await activeBinding(db, workspaceId) : null;
  if (!binding || binding.status !== "running" || binding.organization_id !== org) throw operatorMissing();
  const previous = await readWorkspaceSlack(db, workspaceId, binding.id, botId);
  if (!previous) throw operatorMissing();
  const reservation = await reserveConsoleOperatorReceipt(db, { actorId, scope: "slack-management", requestId: command.requestId, resourceId: previous.id,
    normalizedInput: { workspaceId, botId, ...command } });
  return withConsoleOperatorReceipt(db, reservation, async () => {
    if (previous.revision !== command.expectedRevision) throw new PlatformError(409, "slack_revision_conflict", "这条记录已更新，请刷新后重新提交。");
    const targetId = "targetId" in command ? command.targetId : null;
    if (targetId && !targets?.has(targetId)) throw invalidOperatorQuery();
    const workspace = { id: workspaceId, organizationId: binding.organization_id, name: binding.name };
    if (previous.state === command.state && previous.targetId === targetId) return { requestId: command.requestId, record: { ...previous, workspace } };
    const { rows: [row] } = await db.query<RecordRow>(`UPDATE momo_workspace_slack_management AS s
      SET state=$2,target_id=$3,revision=s.revision+1,recorded_at=clock_timestamp(),recorded_by=$4 WHERE s.id=$1 RETURNING ${columns}`,
    [previous.id, command.state, targetId, actorId]);
    const record: SlackOperatorRecord = { ...row, workspace };
    await recordAudit(db, workspace.organizationId, actorId, "slack_management.recorded", row.id);
    return { requestId: command.requestId, record };
  });
}
