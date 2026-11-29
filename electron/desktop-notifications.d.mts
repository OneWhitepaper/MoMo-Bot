export type DesktopNotificationTarget = { botId: string; threadId: string; settings?: never } | { settings: "usage"; botId?: never; threadId?: never };

export type DesktopNotificationNote = DesktopNotificationTarget & {
  title: string;
  body: string;
  tag?: string;
  silent?: boolean;
  /** The bot's picture, on the page's own origin. */
  picture?: string;
};

export interface DesktopNotificationsBridge {
  /** Resolves false when main shows nothing (no system support, or not this window's page): the page shows its own. */
  show(note: DesktopNotificationNote): Promise<boolean>;
  /** A click brought this page up: open the conversation or workspace Usage settings. */
  onOpen(cb: (target: DesktopNotificationTarget) => void): () => void;
}
