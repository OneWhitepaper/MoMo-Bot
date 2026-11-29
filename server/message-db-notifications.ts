import { isWorkspaceSpendNotification, type FeedNotification, type NotificationLogEntry } from "../shared/notification.ts";

export const rowToNotificationLogEntry = (row: {
  id: string; at: number; kind: string; bot_id: string; bot_name: string; thread_id: string;
  group_id: string | null; title: string; body: string; avatar_url: string | null; read: number; for_person: string | null; scope: string | null;
}): NotificationLogEntry | null => {
  if (row.scope !== null) {
    if (row.scope !== "workspace" || row.kind !== "spend" || row.bot_id !== "" || row.bot_name !== "" || row.thread_id !== "" || row.group_id !== null || row.avatar_url !== null || row.for_person !== null) return null;
    return { id: row.id, at: row.at, read: row.read !== 0, kind: "spend", scope: "workspace", title: row.title, body: row.body };
  }
  return {
    id: row.id,
    at: row.at,
    kind: row.kind as NotificationLogEntry["kind"],
    botId: row.bot_id,
    botName: row.bot_name,
    threadId: row.thread_id,
    ...(row.group_id ? { groupId: row.group_id } : {}),
    title: row.title,
    body: row.body,
    ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}),
    ...(row.for_person ? { forPerson: row.for_person } : {}),
    read: row.read !== 0,
  };
};

export function validateNotificationScope(notification: FeedNotification): void {
  if (notification.scope !== undefined && !isWorkspaceSpendNotification(notification)) throw new Error("Invalid workspace spending notification");
}
