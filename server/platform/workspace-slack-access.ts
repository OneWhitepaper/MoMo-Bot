import type { SlackProbePurpose, SlackProbeResult } from "../../packages/platform-contracts/src/workspace-console-probe.ts";
import { atLeast } from "../../shared/bot-access.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { InternalWorkspaceAccess } from "./workspace-access.ts";
import { usageUnavailable } from "./workspace-usage-ledger.ts";

export function createWorkspaceSlackAccess(options: {
  access: Pick<InternalWorkspaceAccess, "consolePortalSession" | "authorizePortalSession">;
  bot(id: string): { id: string; hidden?: boolean } | undefined | null;
  visibleFor(auth: RequestAuth): Pick<VisibleSet, "bot" | "level">;
}) {
  return async (purpose: SlackProbePurpose, signal: AbortSignal): Promise<SlackProbeResult> => {
    const { botId, grantDigest } = purpose;
    signal.throwIfAborted();
    const session = options.access.consolePortalSession(grantDigest);
    if (!session) return { decision: "sign_in_required" };
    const failure = await options.access.authorizePortalSession(session);
    signal.throwIfAborted();
    if (failure?.status === 503) throw usageUnavailable();
    if (failure) return { decision: "denied" };
    if (options.access.consolePortalSession(grantDigest) !== session) return { decision: "sign_in_required" };
    const bot = options.bot(botId);
    if (!bot || bot.id !== botId || bot.hidden) return { decision: "denied" };
    const visible = options.visibleFor({ kind: "session", session, scopes: session.scopes, via: "cookie" });
    const level = visible.level(botId);
    if (!visible.bot(botId) || level === "none" || !atLeast(level, purpose.kind === "slack-edit" ? "edit" : "view")) return { decision: "denied" };
    return { decision: "allowed", botId: bot.id, level };
  };
}
