import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { NotificationLogEntry } from "../../shared/notification.ts";
import { DATA_DIR } from "../config.ts";
import { json, readBody } from "../harness/http.ts";
import { closeMessageDb, insertNotificationLog, logNotification, recentNotificationLog } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { createNotificationRoutes, notificationListedFor, readThreadNotifications } from "./notifications.ts";
import { dispatchRoutes } from "./table.ts";

const session: SessionRecord = { id: "fixture", tokenHash: "0".repeat(64), label: "Fixture", scopes: ["client"],
  createdAt: 1, lastSeenAt: 1, expiresAt: Number.MAX_SAFE_INTEGER };
const client: RequestAuth = { kind: "session", session, via: "bearer", scopes: ["client"] };
const callers: Array<{ label: string; auth: RequestAuth; admin: boolean }> = [
  { label: "Team Cloud member", auth: { ...client, session: { ...session, email: "bob@notifications.test",
    membershipAuthority: "team", teamRole: "member" } }, admin: false },
  { label: "guest", auth: { ...client, via: "cookie" }, admin: false },
  { label: "paired client", auth: client, admin: false },
  { label: "service loopback", auth: { kind: "loopback", trust: "service", scopes: ["client"] }, admin: false },
  { label: "owner loopback", auth: { kind: "loopback", scopes: ["admin", "client"] }, admin: true },
  { label: "admin session", auth: { ...client, session: { ...session, scopes: ["admin", "client"] },
    scopes: ["admin", "client"] }, admin: true },
];
const sample: NotificationLogEntry = { id: "done", at: 1, kind: "done", botId: "scout", botName: "Scout",
  threadId: "shared", title: "Done", body: "", read: false };
let server: Server | undefined;

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  for (const entry of [sample, { ...sample, id: "spend", kind: "spend" as const, body: "$12 of $20 spent this month" },
    { ...sample, id: "workspace-spend", kind: "spend" as const, threadId: "" }]) insertNotificationLog(entry);
});
afterEach(async () => {
  if (server) await new Promise((done) => server!.close(done));
  server = undefined;
});

async function serve(auth: RequestAuth, shown: (threadId: string) => boolean = () => true) {
  const routes = [createNotificationRoutes(undefined, notificationListedFor(() => shown))];
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) {
      json(res, 404, { error: "no such route" });
    }
  });
  await new Promise<void>((ready) => server!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/notifications`;
}

describe.each(callers)("$label notification feed", ({ auth, admin }) => {
  it("automatically reads spend alerts in a conversation only for admins", () => {
    const frames: Record<string, unknown>[] = [];
    readThreadNotifications("shared", (frame) => frames.push(frame), notificationListedFor()(auth));
    expect(recentNotificationLog().filter((entry) => entry.read).map((entry) => entry.id).sort())
      .toEqual(admin ? ["done", "spend"] : ["done"]);
    expect(frames.map((frame) => ({ ...frame, ids: (frame.ids as string[]).sort() })))
      .toEqual([{ kind: "notifications.read", threadId: "shared", ids: admin ? ["done", "spend"] : ["done"] }]);
  });

  it("lists spend alerts only for admins, including alerts in visible shared conversations", async () => {
    const url = await serve(auth);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    const { notifications } = await res.json() as { notifications: NotificationLogEntry[] };
    expect(notifications.map((entry) => entry.id).sort()).toEqual(admin ? ["done", "spend", "workspace-spend"] : ["done"]);
  });

  it("allows only admins to mark a spend alert read", async () => {
    const url = await serve(auth);
    for (const id of ["spend", "workspace-spend"]) {
      expect((await fetch(`${url}/${id}/read`, { method: "POST" })).status, id).toBe(admin ? 200 : 404);
    }
    expect(recentNotificationLog().filter((entry) => entry.read).map((entry) => entry.id).sort())
      .toEqual(admin ? ["spend", "workspace-spend"] : []);
  });

  it("preserves admin-only unread alerts when a non-admin reads all", async () => {
    const url = await serve(auth);
    expect((await fetch(`${url}/read-all`, { method: "POST" })).status).toBe(200);
    expect(recentNotificationLog().filter((entry) => entry.read).map((entry) => entry.id).sort())
      .toEqual(admin ? ["done", "spend", "workspace-spend"] : ["done"]);
    expect(recentNotificationLog().filter((entry) => !entry.read).map((entry) => entry.id).sort())
      .toEqual(admin ? [] : ["spend", "workspace-spend"]);
  });
});


it("persists workspace notices separately from private thread history and authorizes each reader", () => {
  const workspace = { id: "new-cost", at: 3, read: false, kind: "spend" as const, scope: "workspace" as const, title: "Monthly spend warning", body: "$0.06 of $0.10" };
  insertNotificationLog(workspace);
  closeMessageDb();
  const saved = recentNotificationLog().find((entry) => entry.id === workspace.id)!;
  expect(saved).toEqual(workspace);
  const legacy = { ...sample, kind: "spend" as const, threadId: "private-chat" };
  const privateDone = { ...sample, threadId: "private-chat" };
  for (const { auth, admin } of callers) {
    const listing = notificationListedFor(() => () => false)(auth);
    expect(listing(saved)).toBe(admin);
    expect(listing(legacy)).toBe(false);
    expect(listing(privateDone)).toBe(false);
  }
  const frames: Record<string, unknown>[] = [];
  readThreadNotifications("shared", (frame) => frames.push(frame), notificationListedFor()(callers.at(-1)!.auth));
  expect(recentNotificationLog().find((entry) => entry.id === workspace.id)?.read).toBe(false);
});


it.each(callers)("$label can read and mark only its authorized workspace history", async ({ auth, admin }) => {
  const workspace = { id: "new-cost", at: 3, read: false, kind: "spend" as const, scope: "workspace" as const, title: "Monthly spend warning", body: "$0.06 of $0.10" };
  insertNotificationLog(workspace);
  const url = await serve(auth, () => false);
  const { notifications } = await (await fetch(url)).json() as { notifications: NotificationLogEntry[] };
  expect(notifications.find((entry) => entry.id === workspace.id)).toEqual(admin ? workspace : undefined);
  expect(notifications.some((entry) => entry.id === "spend" || entry.id === "done")).toBe(false);
  expect((await fetch(`${url}/${workspace.id}/read`, { method: "POST" })).status).toBe(admin ? 200 : 404);
  expect((await fetch(`${url}/read-all`, { method: "POST" })).status).toBe(200);
  expect(recentNotificationLog().find((entry) => entry.id === workspace.id)?.read).toBe(admin);
});


it("rejects scoped notices carrying private metadata before either storage or live publication", () => {
  const workspace = { id: "invalid", at: 3, read: false, kind: "spend", scope: "workspace", title: "Monthly spend warning", body: "$0.06 of $0.10" };
  for (const extra of [{ botId: "private" }, { botName: "Private name" }, { threadId: "private" }, { groupId: "private" }, { avatarUrl: "private" }, { forPerson: "private" }, { message: "Private content" }, { scope: "unknown" }]) {
    const malformed = { ...workspace, ...extra } as unknown as NotificationLogEntry;
    expect(() => insertNotificationLog(malformed)).toThrow();
    expect(() => logNotification(malformed)).toThrow();
  }
  expect(recentNotificationLog().some((entry) => entry.id === "invalid")).toBe(false);
});

it("does not promote legacy rows or malformed scope markers into workspace notices", () => {
  closeMessageDb();
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    db.prepare("UPDATE notification_log SET scope = ? WHERE id = ?").run("workspace", "spend");
    db.prepare("UPDATE notification_log SET scope = ? WHERE id = ?").run("unknown", "done");
  } finally { db.close(); }
  const entries = recentNotificationLog();
  expect(entries.map((entry) => entry.id)).toEqual(["workspace-spend"]);
  expect(entries[0]).not.toHaveProperty("scope");
});
