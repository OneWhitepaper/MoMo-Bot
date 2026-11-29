import { z } from "zod";
import type { WorkspaceRole } from "./runtime.ts";

export const workspaceMemberMutationBodyLimit = 2_048;
export const workspaceMemberUserId = /^[A-Za-z0-9_-]{1,256}$/u;
const uuid = z.uuid().refine(value => value.toLowerCase() === value);
const role = z.enum(["admin", "member"]);
export const workspaceMemberPatch = z.strictObject({ requestId: uuid, expectedRole: role.nullable(), role });
export const workspaceMemberDelete = z.strictObject({ requestId: uuid, expectedRole: role.nullable() });
export type WorkspaceMemberPatch = z.infer<typeof workspaceMemberPatch>;
export type WorkspaceMemberDelete = z.infer<typeof workspaceMemberDelete>;

/** An immutable platform explicit-grant operation receipt; its role is historical and does not assert current access or runtime synchronization. */
export interface WorkspaceMemberReceipt {
  requestId: string;
  organizationId: string;
  workspaceId: string;
  userId: string;
  actorUserId: string;
  expectedRole: WorkspaceRole | null;
  role: WorkspaceRole | null;
  changed: boolean;
  recordedAt: string;
}

export interface WorkspaceMemberMutationResponse {
  status: "platform_grant_recorded";
  receipt: WorkspaceMemberReceipt;
}
