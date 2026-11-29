import { createHash, randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { isSkillSwitchAction, type SkillRequestCardData } from "../../shared/skill-request.ts";
import { appendDecision } from "../decision-log.ts";
import { json } from "../harness/http.ts";
import { skillCardCopy, skillRequestReferences } from "../skill-request-card.ts";
import { skillReferencesSha256 } from "../skill-storage.ts";
import { applyStagedSkillWrite, getStagedSkillWrite, rejectStagedSkillWrite } from "../skills.ts";
import type { Store } from "../store.ts";
import type { createSkillSwitchHost } from "./skill-switch-host.ts";

interface SkillRequestsHostDeps {
  store: Pick<Store, "bot" | "messagesFor" | "appendMessage" | "patchMessage">;
  dataDir: string;
  skillSwitch: Pick<ReturnType<typeof createSkillSwitchHost>, "resolve">;
  noteSkillChange(botId: string, threadId: string): void;
}

export function createSkillRequestsHost(deps: SkillRequestsHostDeps) {
  const { store, dataDir: DATA_DIR, skillSwitch } = deps;
  const skillReview = { noteSkillChange: deps.noteSkillChange };

  function appendSkillRequestCard(args: {
    botId: string;
    threadId: string;
    applied?: boolean;
    previous?: SkillRequestCardData["previous"];
    staged: {
      id: string;
      action: "create" | "update";
      name: string;
      gist: string;
      source: string;
      files: Array<{ path: string; content: string }>;
      sha256: string;
      referencesSha256?: string;
      warnings: string[];
    };
  } & Pick<SkillRequestCardData, "shared">): { requestId: string; summary: string } {
    const requestId = randomUUID();
    const copy = skillCardCopy(args.staged);
    const payload: SkillRequestCardData = {
      version: 1,
      requestId,
      botId: args.botId,
      threadId: args.threadId,
      stagedId: args.staged.id,
      action: args.staged.action,
      name: args.staged.name,
      gist: args.staged.gist,
      source: args.staged.source,
      preview: args.staged.files.find((file) => file.path === "SKILL.md")?.content ?? "",
      sha256: args.staged.sha256,
      ...skillRequestReferences(args.staged),
      warnings: args.staged.warnings,
      createdAt: Date.now(),
      ...(args.applied ? { ...(args.previous ? { previous: args.previous } : {}), ...(args.shared ? { shared: args.shared } : {}) } : {}),
    };
    const from = store.bot(args.botId);
    skillReview.noteSkillChange(args.botId, args.threadId);
    store.appendMessage(args.threadId, {
      role: "bot",
      kind: "options",
      from: from ? { botId: from.id, name: from.name, color: from.color } : undefined,
      card: {
        title: copy.title,
        subtitle: copy.subtitle,
        options: args.applied ? [] : [args.staged.action === "create" ? "Enable" : "Update", "Deny"],
        ...(args.applied ? { answered: "allow", autoApplied: true, title: `Skill "${args.staged.name}" ${args.staged.action === "create" ? "enabled" : "updated"}` } : {}),
        requestId,
        tool: copy.tool,
        skillRequest: payload,
      },
    });
    return {
      requestId,
      summary: `${copy.title} ${args.staged.gist}`.trim(),
    };
  }

  function resolveSkillRequest(args: {
    botId: string;
    botName?: string;
    threadId: string;
    requestId: string;
    behavior: "allow" | "deny" | "answer";
    reviewedSha256?: string;
  }):
    | { claimed: false }
    | { claimed: true; status: number; error: string }
    | { claimed: true; outcome: "allowed-once" | "rejected"; alreadySettled?: true } {
    const message = store.messagesFor(args.threadId).find(
      (candidate) => candidate.card?.requestId === args.requestId && candidate.card.skillRequest,
    );
    const card = message?.card;
    const request = card?.skillRequest;
    if (!request || !card || !message) return { claimed: false };
    if (request.botId !== args.botId) {
      return { claimed: true, status: 403, error: "this skill request belongs to a different bot" };
    }
    if (isSkillSwitchAction(request.action)) return skillSwitch.resolve(args, message.id, card, { ...request, action: request.action });
    if (card.answered || card.dismissed) {
      const cleanup = rejectStagedSkillWrite(args.botId, request.stagedId);
      if ("applied" in cleanup && cleanup.applied && card.answered !== "allow") {
        store.patchMessage(args.threadId, message.id, {
          card: { ...card, answered: "allow", dismissed: false, held: undefined },
        });
        return { claimed: true, outcome: "allowed-once", alreadySettled: true };
      }
      return { claimed: true, outcome: card.answered === "allow" ? "allowed-once" : "rejected", alreadySettled: true };
    }
    if (args.behavior !== "allow") {
      const rejected = rejectStagedSkillWrite(args.botId, request.stagedId);
      if ("error" in rejected && rejected.error !== "no such staged skill") {
        return { claimed: true, status: 409, error: rejected.error };
      }
      if ("applied" in rejected) {
        store.patchMessage(args.threadId, message.id, {
          card: { ...card, answered: "allow", dismissed: false, held: undefined },
        });
        appendDecision(DATA_DIR, {
          threadId: args.threadId,
          requestId: args.requestId,
          botId: args.botId,
          botName: args.botName,
          tool: card.tool,
          summary: card.subtitle,
          decision: "user-approved",
          source: "user",
        });
        return { claimed: true, outcome: "allowed-once" };
      }
      store.patchMessage(args.threadId, message.id, {
        card: { ...card, answered: "deny", dismissed: true, held: undefined },
      });
      appendDecision(DATA_DIR, {
        threadId: args.threadId,
        requestId: args.requestId,
        botId: args.botId,
        botName: args.botName,
        tool: card.tool,
        summary: card.subtitle,
        decision: "user-denied",
        source: "user",
      });
      return { claimed: true, outcome: "rejected" };
    }
    if (typeof request.preview !== "string" || typeof request.sha256 !== "string") {
      return {
        claimed: true,
        status: 409,
        error: "this proposal was created by an older build — deny it and ask the bot to create it again",
      };
    }
    if (args.reviewedSha256 !== request.sha256) {
      return {
        claimed: true,
        status: 409,
        error: "reviewedSha256 must match the skill shown on the approval card",
      };
    }
    const previewSha256 = createHash("sha256").update(request.preview).digest("hex");
    if (previewSha256 !== request.sha256 || skillReferencesSha256(request.references ?? []) !== request.referencesSha256) {
      return { claimed: true, status: 422, error: "the skill preview changed after review — deny and recreate it" };
    }
    const staged = getStagedSkillWrite(args.botId, request.stagedId);
    if (!staged) {
      const replayed = applyStagedSkillWrite(args.botId, request.stagedId, {
        expectedSha256: request.sha256,
        expectedReferencesSha256: request.referencesSha256 ?? null,
      });
      if (
        "error" in replayed ||
        replayed.name !== request.name ||
        replayed.source !== request.source
      ) {
        return {
          claimed: true,
          status: 422,
          error: "the staged skill no longer matches this approval card",
        };
      }
      const patched = store.patchMessage(args.threadId, message.id, {
        card: { ...card, answered: "allow", held: undefined },
      });
      if (!patched) {
        return { claimed: true, status: 409, error: "the learned-skill approval card is no longer available" };
      }
      appendDecision(DATA_DIR, {
        threadId: args.threadId,
        requestId: args.requestId,
        botId: args.botId,
        botName: args.botName,
        tool: card.tool,
        summary: card.subtitle,
        decision: "user-approved",
        source: "user",
      });
      return { claimed: true, outcome: "allowed-once" };
    }
    if (
      request.requestId !== args.requestId ||
      request.threadId !== args.threadId ||
      staged.action !== request.action ||
      staged.name !== request.name ||
      staged.source !== request.source ||
      staged.sha256 !== request.sha256 ||
      staged.referencesSha256 !== request.referencesSha256
    ) {
      return { claimed: true, status: 422, error: "the staged skill no longer matches this approval card" };
    }
    const applied = applyStagedSkillWrite(args.botId, request.stagedId, {
      expectedSha256: request.sha256,
      expectedReferencesSha256: request.referencesSha256 ?? null,
      onApplied: () => {
        const patched = store.patchMessage(args.threadId, message.id, {
          card: { ...card, answered: "allow", held: undefined },
        });
        if (!patched) throw new Error("the learned-skill approval card is no longer available");
      },
    });
    if ("error" in applied) {
      store.patchMessage(args.threadId, message.id, {
        card: { ...card, held: applied.error },
      });
      return { claimed: true, status: 422, error: applied.error };
    }
    appendDecision(DATA_DIR, {
      threadId: args.threadId,
      requestId: args.requestId,
      botId: args.botId,
      botName: args.botName,
      tool: card.tool,
      summary: card.subtitle,
      decision: "user-approved",
      source: "user",
    });
    return { claimed: true, outcome: "allowed-once" };
  }

  function sendSkillResolution(
    res: ServerResponse,
    result: ReturnType<typeof resolveSkillRequest>,
  ): boolean {
    if (!result.claimed) return false;
    if ("error" in result) {
      json(res, result.status, { error: result.error });
      return true;
    }
    json(res, 200, { ok: true, outcome: result.outcome, alreadySettled: result.alreadySettled });
    return true;
  }

  return { appendSkillRequestCard, resolveSkillRequest, sendSkillResolution };
}
