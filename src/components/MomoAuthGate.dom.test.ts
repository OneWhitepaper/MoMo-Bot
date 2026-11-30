// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MomoAccountBridge, MomoAccountState } from "../../shared/momo-account";
import { setLocale } from "@/lib/i18n";
const module = await import("./MomoAuthGate").catch(() => null);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined, host: HTMLDivElement, changed: ((state: MomoAccountState) => void) | undefined;
const signedOut: MomoAccountState = { status: "signed-out", models: [], modelsReady: false };
const signedIn: MomoAccountState = { status: "signed-in", user: { id: "fixture", email: "person@example.test", name: "Fixture" }, models: [], modelsReady: false };
const bridge: MomoAccountBridge = {
  state: vi.fn(async () => signedOut), onState: vi.fn(callback => { changed = callback; return () => { changed = undefined; }; }),
  signIn: vi.fn(async () => signedIn), sendPasswordCode: vi.fn(async (email: string): Promise<MomoAccountState> => ({ ...signedOut, status: "email-sent", email })),
  register: vi.fn(async () => signedIn), resetPassword: vi.fn(async () => signedOut),
  sendCode: vi.fn(async () => signedOut), verify: vi.fn(async () => signedIn), cancel: vi.fn(async () => signedOut),
  renameUsername: vi.fn(async username => ({ ...signedIn, user: { ...signedIn.user!, name: username } })),
  refresh: vi.fn(async () => signedOut), signOut: vi.fn(async () => signedOut),
};
const click = async (name: string) => { const b = [...host.querySelectorAll("button")].find(x => x.textContent === name); expect(b, name).toBeTruthy(); await act(async () => b!.click()); };
const enter = async (name: string, value: string) => { const input = host.querySelector(`input[name="${name}"]`) as HTMLInputElement; expect(input, name).toBeTruthy(); await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); }); };
async function mount() { expect(module?.MomoAuthGate).toBeTruthy(); root = createRoot(host); await act(async () => root!.render(createElement(module!.MomoAuthGate, { children: createElement("div", { "data-main": true }, "Main app") }))); }
beforeEach(() => { setLocale("en"); vi.clearAllMocks(); Object.assign(window, { ogb: { momoAccount: bridge } }); host = document.createElement("div"); document.body.append(host); });
afterEach(async () => { await act(async () => root?.unmount()); host.remove(); delete window.ogb; });
it("shows a separate login screen and enters the main app even with zero model allowance", async () => {
  await mount(); expect(host.querySelector("[data-main]")).toBeNull(); expect(host.querySelector("h1")?.textContent).toBe("Sign in to MoMo");
  await enter("email", "person@example.test"); await enter("password", "Fixture-password-42"); await click("Sign in");
  expect(bridge.signIn).toHaveBeenCalledExactlyOnceWith("person@example.test", "Fixture-password-42");
  expect(host.querySelector("[data-main]")).toBeTruthy();
  await act(async () => changed?.(signedOut)); expect(host.querySelector("[data-main]")).toBeNull();
});
it("registration has its own fields and sends only a registration verification code", async () => {
  await mount(); expect(host.querySelector('input[name="username"]')).toBeNull();
  await click("Create account"); await enter("username", " New_User24 "); await enter("email", "new@example.test"); await click("Send code");
  expect(bridge.sendPasswordCode).toHaveBeenCalledExactlyOnceWith("new@example.test", "register");
  await enter("password", "Fixture-password-42"); await enter("confirmation", "Fixture-password-42"); await enter("code", "12345678");
  await click("Create account"); expect(bridge.register).toHaveBeenCalledExactlyOnceWith({ username: "New_User24", email: "new@example.test", password: "Fixture-password-42", code: "12345678" });
});
it("keeps a taken registration username visible while clearing the submitted password", async () => {
  vi.mocked(bridge.register).mockResolvedValueOnce({ ...signedOut, problem: "username-taken" });
  await mount(); await click("Create account"); await enter("username", "New_User24"); await enter("email", "new@example.test");
  await enter("password", "Fixture-password-42"); await enter("confirmation", "Fixture-password-42"); await enter("code", "12345678");
  await click("Create account");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("This username is already in use. Choose another username and request a new code.");
  expect((host.querySelector('input[name="username"]') as HTMLInputElement).value).toBe("New_User24");
  expect((host.querySelector('input[name="password"]') as HTMLInputElement).value).toBe("");
  expect(host.querySelector("[data-main]")).toBeNull();
  await enter("username", "Other_User24"); await click("Send code");
  expect(bridge.sendPasswordCode).toHaveBeenCalledExactlyOnceWith("new@example.test", "register");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
it("explains a registration proof conflict and allows requesting a new code", async () => {
  vi.mocked(bridge.register).mockResolvedValueOnce({ ...signedOut, problem: "operation-conflict" });
  await mount(); await click("Create account"); await enter("username", "New_User24"); await enter("email", "new@example.test");
  await enter("password", "Fixture-password-42"); await enter("confirmation", "Fixture-password-42"); await enter("code", "12345678");
  await click("Create account");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("This code was already used with different registration details. Request a new code.");
  expect(host.textContent).not.toContain("temporarily unavailable");
  await click("Send code");
  expect(bridge.sendPasswordCode).toHaveBeenCalledExactlyOnceWith("new@example.test", "register");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
it("password reset returns to login without granting a session", async () => {
  await mount(); await click("Forgot password?"); await enter("email", "person@example.test"); await click("Send code");
  expect(host.querySelector('input[name="username"]')).toBeNull();
  expect(bridge.sendPasswordCode).toHaveBeenCalledExactlyOnceWith("person@example.test", "reset");
  await enter("password", "New-fixture-password-42"); await enter("confirmation", "New-fixture-password-42"); await enter("code", "87654321");
  await click("Reset password"); expect(bridge.resetPassword).toHaveBeenCalledExactlyOnceWith({ email: "person@example.test", password: "New-fixture-password-42", code: "87654321" });
  expect(host.querySelector("h1")?.textContent).toBe("Sign in to MoMo"); expect(host.querySelector("[data-main]")).toBeNull();
});
it("leaves a remote browser and a desktop without the trusted bridge on their normal path", async () => {
  delete window.ogb; await mount(); expect(host.querySelector("[data-main]")).toBeTruthy();
});
it("does not gate a remote client even if an account bridge is present", async () => {
  Object.assign(window, { ogb: { momoAccount: bridge, remoteClient: { active: true } } });
  await mount(); expect(host.querySelector("[data-main]")).toBeTruthy(); expect(bridge.state).not.toHaveBeenCalled();
});
it("reports password errors without entering the main app or retaining the submitted password", async () => {
  vi.mocked(bridge.signIn).mockResolvedValueOnce({ ...signedOut, problem: "invalid-credentials" });
  await mount(); await enter("email", "person@example.test"); await enter("password", "Wrong-password-42"); await click("Sign in");
  expect(host.querySelector("[role=alert]")?.textContent).toBe("The email or password is incorrect.");
  expect((host.querySelector("input[name=password]") as HTMLInputElement).value).toBe("");
  expect(host.querySelector("[data-main]")).toBeNull();
});
it("keeps registration on its form when password confirmation differs", async () => {
  await mount(); await click("Create account"); await enter("email", "new@example.test");
  await enter("username", "New_User24");
  await enter("password", "Fixture-password-42"); await enter("confirmation", "Different-password-42"); await enter("code", "12345678");
  await click("Create account"); expect(bridge.register).not.toHaveBeenCalled();
  expect(host.querySelector("[role=alert]")?.textContent).toBe("The passwords do not match.");
});
it("does not accept an older sign-in reply after a sign-out event", async () => {
  let finish!: (state: MomoAccountState) => void;
  vi.mocked(bridge.signIn).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount(); await enter("email", "person@example.test"); await enter("password", "Fixture-password-42"); await click("Sign in");
  await act(async () => { changed?.(signedOut); finish(signedIn); });
  expect(host.querySelector("[data-main]")).toBeNull();
});
it("keeps a pushed sign-in when an older initial read rejects", async () => {
  let fail!: () => void;
  vi.mocked(bridge.state).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error("fixture unavailable")); }));
  await mount(); await act(async () => { changed?.(signedIn); fail(); });
  expect(host.querySelector("[data-main]")).toBeTruthy(); expect(host.querySelector("[role=alert]")).toBeNull();
});
it("allows same-email password recovery while keeping the email fixed and account switching hidden", async () => {
  vi.mocked(bridge.state).mockResolvedValueOnce({ ...signedOut, email: "person@example.test", recoveryEmail: "person@example.test", problem: "cleanup-required" });
  await mount();
  const email = host.querySelector("input[name=email]") as HTMLInputElement;
  expect(email.value).toBe("person@example.test"); expect(email.readOnly).toBe(true);
  expect(host.textContent).not.toContain("Create account");
  await enter("password", "New-fixture-password-42"); await click("Sign in");
  expect(bridge.signIn).toHaveBeenCalledExactlyOnceWith("person@example.test", "New-fixture-password-42");
  expect(host.querySelector("[data-main]")).toBeTruthy();
});
it("enables recovery after a restored session arrives after the login form mounted", async () => {
  await mount();
  await act(async () => changed?.({ ...signedOut, email: "person@example.test", recoveryEmail: "person@example.test", problem: "cleanup-required" }));
  await enter("password", "New-fixture-password-42"); await click("Sign in");
  expect(bridge.signIn).toHaveBeenCalledExactlyOnceWith("person@example.test", "New-fixture-password-42");
  expect(host.querySelector("[data-main]")).toBeTruthy();
});
