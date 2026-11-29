import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VisibleSet, type VisibilityBot } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { SessionRegistry } from "../sessions.ts";
import { createWorkspaceSlackAccess } from "./workspace-slack-access.ts";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const email = "slack-member@example.test";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "momo-slack-acl-")); homes.push(home);
  const registry = new SessionRegistry({ file: join(home, "sessions.json"), portalMembership: true });
  const grant = randomBytes(32).toString("base64url");
  const { session } = registry.issuePortal({ email, grant, scopes: ["client"] });
  const found = (value: string) => value === digest(grant) ? registry.record(session.id) : null;
  const visible = new Map<string, VisibilityBot & { hidden?: boolean }>([
    ["view", { id: "view", threadId: "thread-view", access: { everyone: "view", people: {} } }],
    ["edit", { id: "edit", threadId: "thread-edit", access: { everyone: "none", people: { [email]: "edit" } } }],
    ["private", { id: "private", threadId: "thread-private", visibility: "admins", access: { everyone: "none", people: {} } }],
    ["hidden", { id: "hidden", threadId: "thread-hidden", hidden: true, access: { everyone: "edit", people: {} } }],
  ]);
  let authorize = async () => null as { status: 401 | 403 | 503; error: string } | null;
  const access = createWorkspaceSlackAccess({
    access: { consolePortalSession: found, authorizePortalSession: () => authorize() },
    bot: id => visible.get(id === "alias" ? "edit" : id),
    visibleFor: (auth: RequestAuth) => {
      if (auth.kind !== "session" || auth.session.email !== email || auth.scopes.includes("admin")) throw new Error("Wrong visibility principal");
      return new VisibleSet([...visible.values()], [], { kind: "member", email }, undefined, {} as ConstructorParameters<typeof VisibleSet>[4]);
    },
  });
  return { check: (kind: "slack-view" | "slack-edit", botId: string, grantDigest = digest(grant)) => access({ kind, botId, grantDigest }, new AbortController().signal),
    setAuthorization: (fn: typeof authorize) => { authorize = fn; },
    patch: (id: string, patch: Partial<VisibilityBot & { hidden?: boolean }>) => visible.set(id, { ...visible.get(id)!, ...patch }),
    logout: () => registry.revoke(session.id) };
}

describe("Slack runtime Bot authorization", () => {
  it("uses exact stored Bot visibility and separates view from edit", async () => {
    const f = fixture();
    expect(await f.check("slack-view", "view")).toEqual({ decision: "allowed", botId: "view", level: "view" });
    expect(await f.check("slack-view", "edit")).toEqual({ decision: "allowed", botId: "edit", level: "edit" });
    expect(await f.check("slack-edit", "edit")).toEqual({ decision: "allowed", botId: "edit", level: "edit" });
    for (const botId of ["private", "hidden", "alias", "missing"]) expect(await f.check("slack-view", botId)).toEqual({ decision: "denied" });
    expect(await f.check("slack-edit", "view")).toEqual({ decision: "denied" });
    f.patch("edit", { access: { everyone: "view", people: {} } });
    expect(await f.check("slack-edit", "edit")).toEqual({ decision: "denied" });
  });

  it("does not substitute a different session, and rechecks the stored Bot after awaiting validation", async () => {
    const f = fixture();
    expect(await f.check("slack-view", "edit", "0".repeat(64))).toEqual({ decision: "sign_in_required" });
    f.setAuthorization(async () => { f.patch("edit", { hidden: true }); return null; });
    expect(await f.check("slack-view", "edit")).toEqual({ decision: "denied" });
    f.setAuthorization(async () => { f.logout(); return null; });
    expect(await f.check("slack-view", "view")).toEqual({ decision: "sign_in_required" });
  });

  it("keeps upstream refusal distinct from outage and generic sign-in", async () => {
    const f = fixture();
    f.setAuthorization(async () => ({ status: 503, error: "fixture secret" }));
    await expect(f.check("slack-view", "view")).rejects.toMatchObject({ status: 503 });
    for (const status of [401, 403] as const) {
      f.setAuthorization(async () => ({ status, error: "fixture secret" }));
      expect(await f.check("slack-view", "view")).toEqual({ decision: "denied" });
    }
  });
});
