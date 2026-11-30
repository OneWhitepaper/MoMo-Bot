import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import type { MomoAccountBridge, MomoAccountProblem, MomoAccountState } from "../../shared/momo-account";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { DesktopCapabilitiesProvider, WindowDragStrip } from "./DesktopCapabilities";
import { SETTINGS_INPUT } from "./SettingsPrimitives";

export const momoAccountProblemKeys = {
  "invalid-email": "momoAccount.invalidEmail", "invalid-password": "momoAuth.invalidPassword", "invalid-credentials": "momoAuth.invalidCredentials",
  "account-exists": "momoAuth.accountExists", "wrong-code": "momoAccount.wrongCode", "rate-limited": "momoAccount.rateLimited",
  "invalid-username": "momoAuth.invalidUsername", "username-taken": "momoAuth.usernameTaken",
  "operation-conflict": "momoAuth.operationConflict",
  unavailable: "momoAccount.unavailable", "storage-unavailable": "momoAccount.storageUnavailable", "models-unavailable": "momoAccount.modelsUnavailableHelp",
  "insufficient-quota": "momoAccount.insufficientQuotaHelp",
  "cleanup-required": "momoAccount.cleanupRequired", "additional-verification-required": "momoAuth.additionalVerification",
} as const satisfies Record<MomoAccountProblem, Parameters<typeof t>[0]>;

type Mode = "sign-in" | "register" | "reset";

export function MomoAuthGate({ children }: { children: ReactNode }) {
  const bridge = window.ogb?.remoteClient?.active ? undefined : window.ogb?.momoAccount;
  const [state, setState] = useState<MomoAccountState | null>(null), [failed, setFailed] = useState(false);
  const revision = useRef(0);
  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    const accept = (next: MomoAccountState) => { if (alive) { revision.current++; setState(next); setFailed(false); } };
    const initial = revision.current, off = bridge.onState(accept);
    void bridge.state().then(next => { if (revision.current === initial) accept(next); }).catch(() => { if (alive && revision.current === initial) setFailed(true); });
    return () => { alive = false; off(); };
  }, [bridge]);
  if (!bridge || state?.status === "signed-in") return children;
  return <DesktopCapabilitiesProvider><main className="relative flex min-h-dvh w-full items-center justify-center overflow-y-auto bg-app px-6 py-16 text-ink" data-momo-auth-page>
    <WindowDragStrip />
    <div className="w-full max-w-sm">
      <img src="/momo-bot.png" width="56" height="56" alt="MoMo bot" className="mb-7 size-14 rounded-xl" />
      {!state && !failed ? <div role="status" className="flex items-center gap-3 text-[13px] text-ink-secondary"><LoaderCircle aria-hidden="true" size={16} className="animate-spin motion-reduce:animate-none" />{t("momoAccount.loading")}</div>
        : <MomoAuthForm bridge={bridge} state={state} initialFailure={failed} runAction={async action => {
          const initial = revision.current, next = await action();
          if (revision.current === initial) { revision.current++; setState(next); setFailed(false); }
          return next;
        }} />}
    </div>
  </main></DesktopCapabilitiesProvider>;
}

export function MomoAuthForm({ bridge, state, initialFailure = false, runAction }: { bridge: MomoAccountBridge; state: MomoAccountState | null; initialFailure?: boolean; runAction: (action: () => Promise<MomoAccountState>) => Promise<MomoAccountState> }) {
  const [selectedMode, setMode] = useState<Mode>("sign-in"), [email, setEmail] = useState(state?.email ?? "");
  const recoveryEmail = state?.recoveryEmail, mode = recoveryEmail ? "sign-in" : selectedMode;
  const [username, setUsername] = useState(""), [password, setPassword] = useState(""), [confirmation, setConfirmation] = useState(""), [code, setCode] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState<MomoAccountProblem | "password-mismatch" | null>(initialFailure ? "unavailable" : null);
  const [sentTo, setSentTo] = useState(""), [until, setUntil] = useState(0), [now, setNow] = useState(Date.now), [resetDone, setResetDone] = useState(false);
  const live = useRef(false), pending = useRef(false);
  const emailId = useId(), usernameId = useId(), usernameHelpId = useId(), passwordId = useId(), confirmationId = useId(), codeId = useId(), problemId = useId();
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const deadline = Math.max(until, state?.retryAt ?? 0);
  useEffect(() => { if (deadline <= Date.now()) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [deadline]);
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
  const problem = error ?? state?.problem;
  const perform = async (action: () => Promise<MomoAccountState>) => {
    if (pending.current) return null;
    pending.current = true; setBusy(true); setError(null);
    try {
      return await runAction(action);
    } catch { if (live.current) setError("unavailable"); return null; }
    finally { pending.current = false; if (live.current) setBusy(false); }
  };
  const changeMode = (next: Mode) => {
    if (pending.current) return;
    setMode(next); setUsername(""); setPassword(""); setConfirmation(""); setCode(""); setSentTo(""); setUntil(0); setError(null); setResetDone(false);
    void perform(() => bridge.cancel());
  };
  const title = mode === "register" ? "momoAuth.registerTitle" : mode === "reset" ? "momoAuth.resetTitle" : "momoAccount.signIn";
  const submit = async () => {
    if (pending.current) return;
    if (mode === "register" && !/^[A-Za-z0-9][A-Za-z0-9_]{2,19}$/.test(username.trim())) { setError("invalid-username"); return; }
    if (mode !== "sign-in" && password !== confirmation) { setError("password-mismatch"); return; }
    const input = { email: (recoveryEmail ?? email).trim(), password, code };
    setPassword(""); setConfirmation("");
    const next = await perform(() => mode === "sign-in" ? bridge.signIn(input.email, input.password) : mode === "register" ? bridge.register({ ...input, username: username.trim() }) : bridge.resetPassword(input));
    if (live.current && mode === "reset" && next && !next.problem && next.status === "signed-out") {
      setMode("sign-in"); setCode(""); setSentTo(""); setUntil(0); setResetDone(true);
    }
  };
  return <>
    <h1 className="text-[20px] font-semibold tracking-[-0.01em]">{t(title)}</h1>
    <p className="mt-3 text-[13px] leading-relaxed text-ink-secondary">{t("momoAuth.sharedAccount")}</p>
    {recoveryEmail && <p role="status" className="mt-3 text-[13px] leading-relaxed text-ink-secondary">{t("momoAuth.recovery")}</p>}
    <form className="mt-8 flex flex-col gap-5" onSubmit={event => { event.preventDefault(); void submit(); }}>
      {mode === "register" && <div className="flex flex-col gap-2"><label htmlFor={usernameId} className="text-[13px] font-medium">{t("momoAuth.username")}</label>
        <input id={usernameId} name="username" type="text" required minLength={3} maxLength={20} autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} disabled={busy}
          aria-invalid={problem === "invalid-username" || problem === "username-taken" || undefined} aria-describedby={`${usernameHelpId}${problem ? ` ${problemId}` : ""}`} onChange={event => setUsername(event.target.value)} className={cn(SETTINGS_INPUT, "w-full")} />
        <p id={usernameHelpId} className="text-[13px] leading-relaxed text-ink-secondary">{t("momoAuth.usernameHelp")}</p>
      </div>}
      <div className="flex flex-col gap-2"><label htmlFor={emailId} className="text-[13px] font-medium">{t("momoAccount.email")}</label>
        <input id={emailId} name="email" type="email" required maxLength={50} autoComplete="email" autoCapitalize="none" spellCheck={false} value={recoveryEmail ?? email} disabled={busy} readOnly={Boolean(recoveryEmail)}
          aria-describedby={problem ? problemId : undefined} onChange={event => { setEmail(event.target.value); setSentTo(""); }} className={cn(SETTINGS_INPUT, "w-full")} />
      </div>
      <div className="flex flex-col gap-2"><label htmlFor={passwordId} className="text-[13px] font-medium">{t(mode === "reset" ? "momoAuth.newPassword" : "momoAuth.password")}</label>
        <input id={passwordId} name="password" type="password" required minLength={8} maxLength={72} autoComplete={mode === "sign-in" ? "current-password" : "new-password"} value={password} disabled={busy}
          aria-describedby={problem ? problemId : undefined} onChange={event => setPassword(event.target.value)} className={cn(SETTINGS_INPUT, "w-full")} />
      </div>
      {mode !== "sign-in" && <>
        <div className="flex flex-col gap-2"><label htmlFor={confirmationId} className="text-[13px] font-medium">{t("momoAuth.confirmPassword")}</label>
          <input id={confirmationId} name="confirmation" type="password" required minLength={8} maxLength={72} autoComplete="new-password" value={confirmation} disabled={busy}
            onChange={event => setConfirmation(event.target.value)} className={cn(SETTINGS_INPUT, "w-full")} />
        </div>
        <div className="flex flex-col gap-2"><label htmlFor={codeId} className="text-[13px] font-medium">{t("momoAuth.code")}</label>
          <div className="flex flex-wrap gap-2"><input id={codeId} name="code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" minLength={8} maxLength={8} required value={code} disabled={busy}
            onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0, 8))} className={cn(SETTINGS_INPUT, "min-w-0 flex-1")} />
            <button type="button" className="ui-button" disabled={busy || !email.trim() || seconds > 0} onClick={() => {
              const target = email.trim();
              void perform(() => bridge.sendPasswordCode(target, mode)).then(next => {
                if (live.current && next?.status === "email-sent" && !next.problem) { setSentTo(target); setUntil(Date.now() + 60_000); setNow(Date.now()); }
              });
            }}><span className="tabular-nums">{seconds ? t("momoAccount.retryIn", { seconds }) : t(sentTo ? "momoAccount.resend" : "momoAccount.send")}</span></button>
          </div>
          {sentTo && <p role="status" className="break-words text-[13px] text-ink-secondary">{t("momoAccount.codeLabel", { email: sentTo })}</p>}
        </div>
      </>}
      {problem && <p id={problemId} role="alert" className="text-[13px] leading-relaxed text-danger">{t(problem === "password-mismatch" ? "momoAuth.passwordMismatch" : momoAccountProblemKeys[problem])}</p>}
      {resetDone && <p role="status" className="text-[13px] text-success">{t("momoAuth.resetDone")}</p>}
      {state?.problem === "cleanup-required" && !recoveryEmail ? <button type="button" className="ui-button ui-button-primary" disabled={busy} onClick={() => void perform(() => bridge.signOut())}>{t("momoAccount.signOut")}</button>
        : <button type="submit" className="ui-button ui-button-lg ui-button-primary w-full" disabled={busy || !(recoveryEmail ?? email).trim() || !password || (mode === "register" && !username.trim()) || (mode !== "sign-in" && (!confirmation || code.length !== 8))}>
          {busy ? t("momoAuth.working") : t(mode === "register" ? "momoAuth.register" : mode === "reset" ? "momoAuth.reset" : "momoAuth.signIn")}
        </button>}
      {recoveryEmail && <button type="button" className="ui-button" disabled={busy} onClick={() => void perform(() => bridge.signOut())}>{t("momoAccount.signOut")}</button>}
    </form>
    {!recoveryEmail && <nav aria-label={t("momoAuth.actions")} className="mt-5 flex flex-wrap justify-between gap-3 text-[13px]">
      {mode === "sign-in" ? <><button type="button" className="cursor-pointer text-ink-secondary hover:text-ink" disabled={busy} onClick={() => changeMode("register")}>{t("momoAuth.register")}</button>
        <button type="button" className="cursor-pointer text-ink-secondary hover:text-ink" disabled={busy} onClick={() => changeMode("reset")}>{t("momoAuth.forgot")}</button></>
        : <button type="button" className="cursor-pointer text-ink-secondary hover:text-ink" disabled={busy} onClick={() => changeMode("sign-in")}>{t("momoAuth.backToSignIn")}</button>}
    </nav>}
  </>;
}
