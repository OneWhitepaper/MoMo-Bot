// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { MomoAccountBridge, MomoAccountState } from "../../../shared/momo-account";
import { setLocale } from "@/lib/i18n";
import { accountLine, useAccountSummary } from "./account-summary";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; delete window.ogb; });
it("the account navigation follows the native MoMo identity and sign-out instead of a local profile or Cloud plan", async () => {
  setLocale("en");
  let changed!: (state: MomoAccountState) => void;
  const state: MomoAccountState = { status: "signed-in", user: { id: "real", name: "Real", email: "real@example.test" }, models: [], modelsReady: false };
  const bridge = { state: async () => state, onState: (callback: typeof changed) => { changed = callback; return () => {}; } } as MomoAccountBridge;
  const cloud = { state: vi.fn(async () => ({ status: "connected", account: { id: "cloud", email: "cloud@example.test" }, entitlement: { plan: "free", status: "inactive", expiresAt: null, version: 0 } })), onState: vi.fn(() => () => {}) };
  Object.assign(window, { ogb: { momoAccount: bridge, cloudAccount: cloud } });
  function Probe() { const summary = useAccountSummary(); return createElement("p", null, accountLine(summary, { browser: false, place: "This computer", openSource: false })); }
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(Probe)));
  expect(host.textContent).toBe("Real");
  expect(cloud.state).not.toHaveBeenCalled(); expect(cloud.onState).not.toHaveBeenCalled();
  await act(async () => changed({ ...state, user: { ...state.user!, name: "Updated_User24" } }));
  expect(host.textContent).toBe("Updated_User24");
  await act(async () => changed({ ...state, user: { ...state.user!, name: "  " } }));
  expect(host.textContent).toBe("real@example.test");
  await act(async () => changed({ status: "signed-out", models: [], modelsReady: false }));
  expect(host.textContent).toBe("Not signed in");
});
