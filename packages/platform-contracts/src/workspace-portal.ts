import type { WorkspaceRole } from "./runtime.ts";

export const workspacePortalUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const workspacePortalSlug = /^[a-z][a-z0-9-]{1,30}$/u;
export const workspaceSlackBot = /^[A-Za-z0-9_-]{1,128}$/u;
export const slackTargetId = /^[a-z][a-z0-9-]{1,30}$/u;

const workspacePortalApiPath = /^\/api\/platform\/v1\/(?:portal\/(?:people|slack)|workspaces\/[^/]+\/(?:members|slack(?:\/.*)?)|operations\/slack-management(?:\/.*)?)$/u;
export const isWorkspacePortalPath = (path: string) => workspacePortalApiPath.test(path);
export const workspacePortalBodyLimit = 4_096;

export type PortalLink = { page: "people"; workspace: string } | { page: "slack"; workspace: string; bot: string };
export function parsePortalLink(page: PortalLink["page"], search: string): PortalLink | null {
  if (search.length > 2048 || search.includes("#")) return null;
  const params = new URLSearchParams(search);
  const workspace = params.get("workspace");
  if (!workspace || !workspacePortalSlug.test(workspace) || params.getAll("workspace").length !== 1) return null;
  if (page === "people") return params.size === 1 ? { page, workspace } : null;
  const bot = params.get("bot");
  return bot && params.size === 2 && workspaceSlackBot.test(bot) ? { page, workspace, bot } : null;
}

export function portalLinkSearch(link: PortalLink): string {
  const params = new URLSearchParams({ workspace: link.workspace });
  if (link.page === "slack") params.set("bot", link.bot);
  return `?${params}`;
}

export interface PeopleDestination { workspaceId: string; organizationId: string }
export interface PortalWorkspace { id: string; organizationId: string; name: string }
export interface WorkspaceMembersView {
  workspace: PortalWorkspace;
  members: Array<{ userId: string; name: string; email: string; role: WorkspaceRole }>;
  nextAfter: string | null;
}

export const slackRecordedStates = ["configured", "recorded_connected", "recorded_disconnected"] as const;
export type SlackRecordedState = typeof slackRecordedStates[number];
export type SlackManagementState = SlackRecordedState | "unconfigured" | "setup_requested";
export interface SlackManagementView {
  workspace: PortalWorkspace;
  botId: string;
  state: SlackManagementState;
  recordedAt: string | null;
  canRequestSetup: boolean;
  canContinue: boolean;
}
export type SlackOperation = { requestId: string; expectedRevision: number } &
  ({ state: SlackRecordedState; targetId: string } | { state: "unconfigured" });
export interface SlackOperatorRecord {
  id: string;
  workspace: PortalWorkspace;
  botId: string;
  revision: number;
  state: SlackManagementState;
  targetId: string | null;
  recordedAt: string;
}
export interface SlackOperatorPage { items: SlackOperatorRecord[]; nextAfter: string | null; targetIds: string[] }
export interface SlackOperationReceipt { requestId: string; record: SlackOperatorRecord }
export interface WorkspaceRuntimeSignIn { code: "runtime_sign_in_required"; message: string; entryUrl: string }
