import path from "node:path";
import { createManagedDesktopRelay, createManagedDesktopStore, managedPortalOrigin } from "./managed-desktop.mjs";
import { createMomoAccountClient } from "./momo-account.mjs";

export function momoAccountTarget({ env, packaged, remote }) {
  if (!packaged || remote || !env.MOMO_ACCOUNT_ORIGIN || !env.MOMO_MODEL_ORIGIN) return null;
  try {
    return { origin: managedPortalOrigin(env.MOMO_ACCOUNT_ORIGIN), relayOrigin: managedPortalOrigin(env.MOMO_MODEL_ORIGIN) };
  } catch { return null; }
}

export function createMomoAccountMain({ env, packaged, remote, userData, encryption, server, deviceName, onState, fetchImpl }) {
  let client = null, readyFor = null;
  const relay = createManagedDesktopRelay({ messageType: "momobot:personal-models", resultType: "momobot:personal-models-result" });
  const view = state => ({ ...state, modelsReady: Boolean(state.modelsReady && readyFor && server() === readyFor) });
  const target = () => momoAccountTarget({ env, packaged, remote: remote() });
  const ensure = () => {
    const configured = target();
    if (!configured) throw new Error("MoMo account sign-in requires a configured local desktop installation.");
    return client ??= createMomoAccountClient({ ...configured, deviceName, fetchImpl, onState: state => onState(view(state)),
      store: createManagedDesktopStore({ file: path.join(userData, "momo-account.bin"), encryption }),
      applyConnection: async connection => {
        const proc = server(); readyFor = null;
        await relay.send(proc, connection);
        if (connection && proc !== server()) throw new Error("The local runtime changed while connecting MoMo models.");
        readyFor = connection ? proc : null;
      } });
  };
  const controls = Object.fromEntries(["state", "sendCode", "verify", "signIn", "sendPasswordCode", "register", "resetPassword", "renameUsername", "cancel", "refresh", "signOut"].map(method =>
    [method, (...args) => method === "state" ? view(ensure().state()) : ensure()[method](...args).then(view)]));
  return {
    available: () => target() !== null,
    client: () => { ensure(); return controls; },
    start: () => target() ? ensure().start() : Promise.resolve(),
    runtimeReady: () => { readyFor = null; if (client) { onState(view(client.state())); void client.refresh().catch(() => {}); } },
    runtimeUnavailable: () => { readyFor = null; if (client) onState(view(client.state())); },
    receive: relay.receive,
    rejectProcess: proc => { if (readyFor === proc) readyFor = null; relay.rejectProcess(proc); },
    close: () => client?.close().catch(() => {}),
  };
}

export function installMomoAccountIpc({ ipcMain, guard, client }) {
  for (const method of ["state", "cancel", "refresh", "signOut"]) {
    ipcMain.handle(`momo-account:${method}`, guard(`momo-account:${method}`, () => client()[method]()));
  }
  ipcMain.handle("momo-account:signIn", guard("momo-account:signIn", (_event, email, password) => client().signIn(typeof email === "string" ? email : "", typeof password === "string" ? password : "")));
  ipcMain.handle("momo-account:sendPasswordCode", guard("momo-account:sendPasswordCode", (_event, email, purpose) => client().sendPasswordCode(typeof email === "string" ? email : "", purpose === "register" || purpose === "reset" ? purpose : "")));
  for (const method of ["register", "resetPassword"]) {
    ipcMain.handle(`momo-account:${method}`, guard(`momo-account:${method}`, (_event, input) => client()[method]({
      ...(method === "register" ? { username: typeof input?.username === "string" ? input.username : "" } : {}),
      email: typeof input?.email === "string" ? input.email : "", password: typeof input?.password === "string" ? input.password : "", code: typeof input?.code === "string" ? input.code : "",
    })));
  }
  ipcMain.handle("momo-account:renameUsername", guard("momo-account:renameUsername", (_event, input) => client().renameUsername(
    typeof input?.username === "string" ? input.username : "", typeof input?.currentPassword === "string" ? input.currentPassword : "")));
  for (const method of ["sendCode", "verify"]) {
    ipcMain.handle(`momo-account:${method}`, guard(`momo-account:${method}`, (_event, value) => client()[method](typeof value === "string" ? value : "")));
  }
}
