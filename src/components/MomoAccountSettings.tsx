import { useEffect, useId, useRef, useState } from "react";
import type { MomoAccountProblem, MomoAccountState } from "../../shared/momo-account";
import { t } from "@/lib/i18n";
import { momoWalletBalance } from "@/lib/momo-account";
import { momoAccountProblemKeys } from "./MomoAuthGate";
import { EmailCodeInput } from "./EmailCodeInput";
import { SETTINGS_INPUT, SettingRow, SettingsField, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

const problemKeys = momoAccountProblemKeys;

export function MomoAccountSettings() {
  const bridge = window.ogb?.remoteClient?.active ? undefined : window.ogb?.momoAccount;
  const [state, setState] = useState<MomoAccountState | null>(null), [email, setEmail] = useState(""), [code, setCode] = useState("");
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false), [now, setNow] = useState(Date.now);
  const [editingUsername, setEditingUsername] = useState(false), [username, setUsername] = useState(""), [currentPassword, setCurrentPassword] = useState("");
  const [renameError, setRenameError] = useState<MomoAccountProblem | null>(null), [usernameSaved, setUsernameSaved] = useState(false);
  const revision = useRef(0), operation = useRef(0), pending = useRef(false), alive = useRef(false);
  const codeLabel = useId(), problemId = useId(), renameFormId = useId(), usernameHelpId = useId();
  useEffect(() => {
    alive.current = true;
    let current = true;
    const accept = (next: MomoAccountState) => {
      if (current) {
        revision.current++; setState(next); setFailed(false);
        if (next.status === "signed-in" || next.status === "signed-out") setCode("");
        if (next.status !== "signed-in") { setEditingUsername(false); setCurrentPassword(""); setRenameError(null); setUsernameSaved(false); }
      }
    };
    const initial = revision.current, off = bridge?.onState(accept);
    void bridge?.state().then(next => { if (revision.current === initial) accept(next); }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; alive.current = false; off?.(); };
  }, [bridge]);
  useEffect(() => {
    if (!state?.retryAt || state.retryAt <= Date.now()) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [state?.retryAt]);
  const perform = async (action: () => Promise<MomoAccountState>, interrupt = false) => {
    if (!bridge || (pending.current && !interrupt)) return;
    const attempt = ++operation.current;
    pending.current = true; setBusy(true); setFailed(false);
    const started = revision.current;
    try {
      const next = await action();
      if (alive.current && operation.current === attempt && revision.current === started) {
        revision.current++; setState(next); if (next.status !== "email-sent") setCode("");
      }
      if (alive.current && operation.current === attempt) return next;
    } catch { if (alive.current && operation.current === attempt) setFailed(true); }
    finally { if (operation.current === attempt) { pending.current = false; if (alive.current) setBusy(false); } }
  };
  if (!bridge) return null;
  const signedIn = state?.status === "signed-in", sent = state?.status === "email-sent";
  const connecting = state?.status === "connecting", problem = renameError ?? (failed ? "unavailable" : state?.problem);
  const problemKey = signedIn && problem === "username-taken" ? "momoAccount.usernameTaken" : signedIn && problem === "invalid-credentials" ? "momoAccount.currentPasswordIncorrect" : problem ? problemKeys[problem] : null;
  const retrySeconds = Math.max(0, Math.ceil(((state?.retryAt ?? 0) - now) / 1000));
  const quota = state?.wallet?.status === "ready" ? state.wallet.quota : null;
  const balance = quota ? momoWalletBalance(quota.remaining, quota.quotaPerUnit) : null;
  return <SettingsGroup label={t("momoAccount.title")} block="momo-account"><SettingsRows>
    <div data-momo-account={state?.status ?? "loading"}>
      {signedIn ? <>
        <SettingRow title={state.user?.name || state.user?.email || state.email || t("momoAccount.title")} subtitle={state.user?.name ? `${t("momoAccount.signedIn")} · ${state.user.email}` : t("momoAccount.signedIn")}>
          <button type="button" className="ui-button" disabled={busy} aria-expanded={editingUsername} aria-controls={renameFormId} onClick={() => {
            setUsername(state.user?.name ?? ""); setCurrentPassword(""); setRenameError(null); setUsernameSaved(false); setEditingUsername(true);
          }}>{t("momoAccount.changeUsername")}</button>
          <button type="button" className="ui-button" disabled={busy} onClick={() => void perform(() => bridge.refresh())}>{t("momoAccount.refresh")}</button>
        </SettingRow>
        {editingUsername && <form id={renameFormId} className="flex flex-col gap-3 px-4 pb-4" onSubmit={event => {
          event.preventDefault(); if (pending.current) return;
          if (!/^[A-Za-z0-9][A-Za-z0-9_]{2,19}$/.test(username.trim())) { setRenameError("invalid-username"); return; }
          const nextUsername = username.trim(), password = currentPassword;
          setCurrentPassword(""); setRenameError(null);
          void perform(() => bridge.renameUsername(nextUsername, password)).then(next => {
            if (alive.current && next?.status === "signed-in" && next.user?.name === nextUsername && [undefined, "insufficient-quota", "models-unavailable"].includes(next.problem)) {
              setEditingUsername(false); setUsernameSaved(true);
            }
          });
        }}>
          <SettingsField label={t("momoAuth.username")} hint={<span id={usernameHelpId}>{t("momoAuth.usernameHelp")}</span>}>
            <input name="username" type="text" required minLength={3} maxLength={20} value={username} disabled={busy} dir="auto" autoComplete="username" autoCapitalize="none" spellCheck={false}
              aria-invalid={problem === "invalid-username" || problem === "username-taken" || undefined} aria-describedby={`${usernameHelpId}${problem ? ` ${problemId}` : ""}`} onChange={event => { setUsername(event.target.value); setRenameError(null); }} className={SETTINGS_INPUT} />
          </SettingsField>
          <SettingsField label={t("momoAccount.currentPassword")}>
            <input name="currentPassword" type="password" required value={currentPassword} disabled={busy} autoComplete="current-password" aria-invalid={problem === "invalid-credentials" || undefined}
              aria-describedby={problem ? problemId : undefined} onChange={event => setCurrentPassword(event.target.value)} className={SETTINGS_INPUT} />
          </SettingsField>
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className="ui-button ui-button-primary" disabled={busy || !username.trim() || !currentPassword}>{t("momoAccount.saveUsername")}</button>
            <button type="button" className="ui-button" disabled={busy} onClick={() => { setEditingUsername(false); setCurrentPassword(""); setRenameError(null); }}>{t("momoAccount.cancel")}</button>
          </div>
        </form>}
        {usernameSaved && <p role="status" className="px-4 pb-3 text-[13px] leading-relaxed text-ink-secondary">{t("momoAccount.usernameUpdated")}</p>}
        <SettingRow title={t("momoAccount.balance")} subtitle={quota ? t("momoAccount.ratio", { ratio: quota.quotaPerUnit }) : undefined}>
          <span className="break-all text-[13px] tabular-nums text-ink">{balance === null ? t("momoAccount.balanceUnavailable") : t("momoAccount.units", { balance })}</span>
        </SettingRow>
        <SettingRow title={t("momoAccount.models")} subtitle={<span role="status">{t(state.modelsReady ? "momoAccount.modelsReady" : problem === "insufficient-quota" ? "momoAccount.insufficientQuota" : "momoAccount.modelsUnavailable")}</span>}>
          {null}
        </SettingRow>
        {state.models.length > 0 && <p className="break-words px-4 pb-3 text-[13px] leading-relaxed text-ink-secondary">{state.models.join(" · ")}</p>}
        <SettingRow title={t("momoAccount.signOut")}>
          <button type="button" className="ui-button" disabled={busy} onClick={() => void perform(() => bridge.signOut())}>{t("momoAccount.signOut")}</button>
        </SettingRow>
      </> : problem === "cleanup-required" ? <SettingRow title={t("momoAccount.signIn")}>
        <button type="button" className="ui-button" disabled={busy} onClick={() => void perform(() => bridge.signOut())}>{t("momoAccount.signOut")}</button>
      </SettingRow> : state ? <form className="flex flex-col gap-3 px-4 py-3" onSubmit={event => {
        event.preventDefault(); if (!busy && !connecting) void perform(() => sent ? bridge.verify(code) : bridge.sendCode(email.trim()));
      }}>
        <p className="text-[14px] font-medium text-ink">{t("momoAccount.signIn")}</p>
        {connecting ? <p role="status" className="text-[13px] text-ink-secondary">{t("momoAccount.connecting")}</p>
          : sent ? <>
            <p id={codeLabel} className="break-words text-[13px] text-ink-secondary">{t("momoAccount.codeLabel", { email: state.email ?? email })}</p>
            <EmailCodeInput code={code} disabled={busy} labelledBy={codeLabel} describedBy={problem ? problemId : undefined} invalid={problem === "wrong-code"} onCode={setCode} />
          </> : <SettingsField label={t("momoAccount.email")}>
            <input type="email" required value={email} disabled={busy} autoComplete="email" inputMode="email" spellCheck={false}
              aria-invalid={problem === "invalid-email" || undefined} aria-describedby={problem ? problemId : undefined}
              onChange={event => setEmail(event.target.value)} className={SETTINGS_INPUT} />
          </SettingsField>}
        <div className="flex flex-wrap items-center gap-2">
          {!connecting && <button type="submit" className="ui-button ui-button-primary" disabled={busy || (sent ? code.length !== 8 : !email.trim())}>{t(sent ? "momoAccount.verify" : "momoAccount.send")}</button>}
          {sent && <button type="button" className="ui-button" disabled={busy || retrySeconds > 0} onClick={() => { setCode(""); void perform(() => bridge.sendCode(state.email ?? email.trim())); }}>{retrySeconds > 0 ? t("momoAccount.retryIn", { seconds: retrySeconds }) : t("momoAccount.resend")}</button>}
          {(sent || connecting || busy) && <button type="button" className="ui-button" onClick={() => void perform(() => bridge.cancel(), true)}>{t("momoAccount.cancel")}</button>}
        </div>
      </form> : <SettingRow title={t("momoAccount.loading")}>{null}</SettingRow>}
      {problemKey && <p id={problemId} role="alert" className="px-4 pb-3 text-[13px] leading-relaxed text-danger">{t(problemKey)}</p>}
      {failed && !state && <p className="px-4 pb-3"><button type="button" className="ui-button" disabled={busy} onClick={() => void perform(() => bridge.refresh())}>{t("momoAccount.refresh")}</button></p>}
    </div>
  </SettingsRows></SettingsGroup>;
}
