import { z } from "zod";
import type { ProviderRegistry } from "../harness/registry.ts";
import { PersonalDesktopModels, parsePersonalDesktopConnection } from "../personal-desktop-models.ts";
import type { Store } from "../store.ts";

export interface PersonalDesktopParentPort {
  on(event: "message", listener: (event: { data?: unknown }) => void): void;
  off?(event: "message", listener: (event: { data?: unknown }) => void): void;
  postMessage(message: { type: string; requestId: string; ok: boolean }): void;
}
interface PersonalDesktopModelsHostOptions {
  parent?: PersonalDesktopParentPort;
  started: Promise<void>;
  registry: ProviderRegistry;
  store(): Pick<Store, "bots" | "tasks" | "patchTask">;
  changing(): Set<string>;
  remember(secret: string): void;
  revoke(ids: ReadonlySet<string>): void;
  beforeReplace(ids: string[]): Promise<void>;
  afterReplace(ids: string[]): void;
}
const messageSchema = z.object({ type: z.literal("momobot:personal-models"), requestId: z.string().min(1).max(100), connection: z.unknown() }).strict();
export function createPersonalDesktopModelsHost(options: PersonalDesktopModelsHostOptions) {
  let closed = false, started = false;
  void options.started.then(() => { started = true; }, () => {});
  const models = new PersonalDesktopModels({
    registry: options.registry,
    beforeReplace: async ids => {
      const selected = new Set(ids);
      options.revoke(selected);
      await options.beforeReplace(ids);
      const store = options.store();
      for (const bot of store.bots) for (const task of store.tasks(bot.id)) {
        if (!selected.has((task.modelSelection ?? bot.modelSelection).instanceId)) continue;
        store.patchTask(bot.id, task.threadId, { resumeCursors: {}, lastInstanceId: undefined, rewound: true,
          lastContextModel: undefined, appliedCompactionId: undefined });
      }
    },
    afterReplace: ids => {
      const changing = options.changing();
      for (const id of changing) if (models.owns(id)) changing.delete(id);
      options.afterReplace(ids);
    },
  });
  const reply = (requestId: string, ok: boolean) => {
    try { options.parent?.postMessage({ type: "momobot:personal-models-result", requestId, ok }); } catch { /* The owning desktop process may have exited. */ }
  };
  const receive = (event: { data?: unknown }) => {
    if (closed) return;
    const parsed = messageSchema.safeParse(event.data);
    if (!parsed.success) return;
    const { requestId } = parsed.data;
    try {
      const connection = parsePersonalDesktopConnection(parsed.data.connection);
      if (connection) options.remember(connection.apiKey);
      const apply = () => { if (closed) throw new Error("MoMo bot personal model host closed."); return models.apply(connection); };
      void (started ? apply() : options.started.then(apply)).then(() => reply(requestId, true), () => reply(requestId, false));
    } catch { reply(requestId, false); }
  };
  options.parent?.on("message", receive);
  return {
    owns: (id: string) => models.owns(id),
    info: (id: string) => models.info(id),
    close: () => { closed = true; options.parent?.off?.("message", receive); return models.close(); },
  };
}
