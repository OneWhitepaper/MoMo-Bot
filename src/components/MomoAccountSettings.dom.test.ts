// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MomoAccountBridge, MomoAccountState } from "../../shared/momo-account";
import { setLocale } from "@/lib/i18n";

const module = await import("./MomoAccountSettings").catch(() => null);
const balanceModule = await import("@/lib/momo-account").catch(() => null);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null, host: HTMLDivElement, changed: ((state: MomoAccountState) => void) | null = null;
let current: MomoAccountState;
const signedOut: MomoAccountState = { status: "signed-out", models: [], modelsReady: false };
const connected: MomoAccountState = { status: "signed-in", email: "real@example.test", user: { id: "user-real", email: "real@example.test", name: "Real" },
  wallet: { account: { id: "personal-wallet", kind: "personal", organizationId: null, name: "Personal", canManage: true }, status: "ready",
    quota: { remaining: "9007199254740993", remainingSource: "native_cache", used: "0", usedSource: "persisted", quotaPerUnit: "500000" } },
  models: ["fixture-model"], modelsReady: true };
const bridge: MomoAccountBridge = {
  state: vi.fn(async () => current),
  onState: vi.fn(callback => { changed = callback; return () => { changed = null; }; }),
  sendCode: vi.fn(async email => ({ status: "email-sent" as const, email, models: [], modelsReady: false })),
  verify: vi.fn(async () => connected), cancel: vi.fn(async () => signedOut),
  refresh: vi.fn(async () => current), signOut: vi.fn(async () => signedOut),
};
const click = async (name: string) => {
  const button = [...host.querySelectorAll("button")].find(value => value.textContent?.trim() === name);
  expect(button, name).toBeTruthy(); await act(async () => button!.click());
};
const input = async (element: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
async function mount() {
  expect(module?.MomoAccountSettings, "the personal account panel exists").toBeTruthy();
  root = createRoot(host);
  await act(async () => root!.render(createElement(module!.MomoAccountSettings as ComponentType)));
}
beforeEach(() => {
  setLocale("en"); vi.clearAllMocks(); current = signedOut;
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("renderer must use the desktop bridge"); }));
  Object.assign(window, { ogb: { momoAccount: bridge } });
  host = document.createElement("div"); document.body.append(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); delete window.ogb; vi.unstubAllGlobals(); });

it("shows the trusted account, exact personal wallet balance and acknowledged model availability", async () => {
  current = connected; await mount();
  expect(host.textContent).toContain("real@example.test");
  expect(host.textContent).toContain("18014398509.481986");
  expect(host.textContent).toContain("fixture-model");
  expect(host.textContent).toContain("Models ready");
  expect(host.textContent).not.toMatch(/Pro|Cloud|subscription|token|apiKey/);
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => changed!({ ...connected, modelsReady: false, problem: "models-unavailable" }));
  expect(host.textContent).toContain("Models unavailable");
  expect(host.textContent).not.toContain("Models ready");
  await click("Refresh"); expect(bridge.refresh).toHaveBeenCalledExactlyOnceWith();
  await click("Sign out"); expect(bridge.signOut).toHaveBeenCalledExactlyOnceWith();
  expect(host.textContent).toContain("Sign in to MoMo");
  expect(host.textContent).not.toContain("real@example.test");
});

it("sends a code only on request, verifies eight digits, supports resend and cancels", async () => {
  await mount(); expect(bridge.sendCode).not.toHaveBeenCalled();
  await input(host.querySelector('input[type="email"]')!, "person@example.test");
  await click("Send code"); expect(bridge.sendCode).toHaveBeenCalledExactlyOnceWith("person@example.test");
  const first = host.querySelector('input[inputmode="numeric"]') as HTMLInputElement;
  await input(first, "48201937");
  await click("Verify code"); expect(bridge.verify).toHaveBeenCalledExactlyOnceWith("48201937");
  await click("Sign out");
  await input(host.querySelector('input[type="email"]')!, "again@example.test"); await click("Send code");
  await click("Resend code"); expect(bridge.sendCode).toHaveBeenLastCalledWith("again@example.test");
  await click("Cancel"); expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith();
  expect(host.querySelector('input[type="email"]')).toBeTruthy();
});

it.each(["verify", "cancel"] as const)("clears OTP digits when a pushed %s result arrives before its invocation returns", async action => {
  current = { status: "email-sent", email: "person@example.test", models: [], modelsReady: false };
  vi.mocked(bridge[action]).mockImplementationOnce(async () => {
    const next = action === "verify" ? connected : signedOut;
    changed!(next);
    return next;
  });
  await mount(); await input(host.querySelector('input[inputmode="numeric"]')!, "48201937");
  await click(action === "verify" ? "Verify code" : "Cancel");
  if (action === "verify") {
    vi.mocked(bridge.signOut).mockImplementationOnce(async () => { changed!(signedOut); return signedOut; });
    await click("Sign out");
  }
  vi.mocked(bridge.sendCode).mockImplementationOnce(async email => {
    const next: MomoAccountState = { status: "email-sent", email, models: [], modelsReady: false };
    changed!(next);
    return next;
  });
  await input(host.querySelector('input[type="email"]')!, "again@example.test"); await click("Send code");
  expect([...host.querySelectorAll<HTMLInputElement>('input[inputmode="numeric"]')].map(value => value.value).join("")).toBe("");
  expect([...host.querySelectorAll("button")].find(value => value.textContent?.trim() === "Verify code")?.disabled).toBe(true);
});

it("preserves OTP digits for a pushed wrong-code result before its invocation returns", async () => {
  current = { status: "email-sent", email: "person@example.test", models: [], modelsReady: false };
  vi.mocked(bridge.verify).mockImplementationOnce(async () => {
    const next: MomoAccountState = { ...current, problem: "wrong-code" };
    changed!(next);
    return next;
  });
  await mount(); await input(host.querySelector('input[inputmode="numeric"]')!, "48201937"); await click("Verify code");
  expect([...host.querySelectorAll<HTMLInputElement>('input[inputmode="numeric"]')].map(value => value.value).join("")).toBe("48201937");
  expect(host.querySelector('[aria-invalid="true"]')).toBeTruthy();
});

it("shows safe storage and network failures without revealing IPC error details", async () => {
  current = { ...signedOut, problem: "storage-unavailable" }; await mount();
  expect(host.textContent).toContain("Unlock your system credential store");
  vi.mocked(bridge.sendCode).mockRejectedValueOnce(new Error("apiKey=secret /private/user-data"));
  await input(host.querySelector('input[type="email"]')!, "person@example.test"); await click("Send code");
  expect(host.textContent).toContain("Couldn't reach your MoMo account");
  expect(host.textContent).not.toMatch(/secret|private\/user-data|apiKey/);
});

it("offers sign-out again when native cleanup needs retrying", async () => {
  current = { ...signedOut, problem: "cleanup-required" }; await mount();
  await click("Sign out"); expect(bridge.signOut).toHaveBeenCalledExactlyOnceWith();
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("cancels while verification is waiting and ignores its late result", async () => {
  current = { status: "email-sent", email: "person@example.test", models: [], modelsReady: false };
  let resolve!: (state: MomoAccountState) => void;
  vi.mocked(bridge.verify).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await mount(); await input(host.querySelector('input[inputmode="numeric"]')!, "48201937");
  await click("Verify code"); await click("Cancel");
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith();
  await act(async () => resolve(connected));
  expect(host.textContent).not.toContain("real@example.test");
  expect(host.querySelector('input[type="email"]')).toBeTruthy();
});

it("never accesses a personal account bridge on a companion page", async () => {
  Object.assign(window, { ogb: { momoAccount: bridge, remoteClient: { active: true } } }); await mount();
  expect(bridge.state).not.toHaveBeenCalled(); expect(bridge.onState).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Send code");
});

it("does not replace a newer sign-out event with a stale initial account snapshot", async () => {
  let resolve!: (state: MomoAccountState) => void;
  vi.mocked(bridge.state).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await mount();
  await act(async () => { changed!(signedOut); resolve(connected); });
  expect(host.textContent).not.toContain("real@example.test");
  expect(host.querySelector('input[type="email"]')).toBeTruthy();
});

it("keeps quota division exact, including repeating ratios and unavailable values", () => {
  expect(balanceModule?.momoWalletBalance, "balance conversion is exact decimal arithmetic").toBeTypeOf("function");
  expect(balanceModule!.momoWalletBalance("9007199254740993", "500000")).toBe("18014398509.481986");
  expect(balanceModule!.momoWalletBalance("0", "500000")).toBe("0");
  expect(balanceModule!.momoWalletBalance("1", "3")).toBe("1 / 3");
  expect(balanceModule!.momoWalletBalance("12.5", "0.5")).toBe("25");
  expect(balanceModule!.momoWalletBalance("1", "0")).toBeNull();
  expect(balanceModule!.momoWalletBalance("unknown", "1")).toBeNull();
});
