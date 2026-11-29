import assert from "node:assert/strict";

export type IngressServicesMode = "same" | "split";
export type IngressServicesProfile = "routing" | "native";
export type IngressGatewayExit = { code: 0; containerId: string };
type ReportStatus = "passed" | "failed";
type CompletionEvidence = { cases: readonly unknown[]; logs: readonly unknown[]; failure: string | null; cleanupOk: boolean };
type ServiceReport = CompletionEvidence & { mode: IngressServicesMode; profile: IngressServicesProfile; status: ReportStatus; migrations: readonly unknown[]; gateway?: unknown };

const baseCases = [
  "cookie-login-create-organization-and-workspace-ssr",
  "desktop-enrollment-approval-session-and-credential-purposes",
  "enrollment-landing-reaches-console",
  "two-actual-socket-sources-each-have-an-independent-otp-quota",
  "wrong-host-private-paths-and-machine-purpose-denial",
  "registered-runtime-can-read-and-acknowledge-its-settings",
  "ordinary-edge-upload-limit-remains-in-front-of-the-services",
  "canonical-people-entry-without-cross-origin-credentials",
  "canonical-slack-entry-without-cross-origin-credentials",
];
const protocolEvidence = {
  "native-messages-through-tls": ["message_start", "message_stop"],
  "native-responses-through-tls": ["response.created", "response.completed"],
  "native-chat-through-tls": ["chat.completion.chunk", "[DONE]"],
} as const;
const walletCase = "native-wallet-reconciliation";
const modelCases = [...Object.keys(protocolEvidence), walletCase];
const expectedServices = ["caddy", "nuxt", "platform"];
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function completeCases(cases: readonly unknown[], profile: IngressServicesProfile) {
  const expected = profile === "native" ? [...baseCases, ...modelCases] : baseCases;
  return cases.length === expected.length && expected.every(id => cases.some(item => record(item) && item.id === id && item.status === "passed"));
}

const pattern = (value: unknown, format: RegExp): value is string => typeof value === "string" && format.test(value);
const whole = (value: unknown, min: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;

function nativeEvidence(cases: readonly unknown[]) {
  const proof = (id: string) => {
    const row = cases.find(item => record(item) && item.id === id);
    return record(row) && record(row.evidence) ? row.evidence : null;
  };
  const traces = new Set<string>();
  let sum = 0n;
  let count = 0;
  for (const [id, [opening, terminal]] of Object.entries(protocolEvidence)) {
    const evidence = proof(id);
    if (!evidence || evidence.toolResultCorrelated !== true || evidence.deniedProviderAttempts !== 0) return false;
    const { initial, toolResult, paused, canceled } = evidence;
    if (!record(initial) || initial.turnCount !== 35 || !whole(initial.requestBytes, 65_537) ||
      !record(toolResult) || toolResult.turnCount !== 37 || !whole(toolResult.requestBytes, 65_537) ||
      !record(paused) || paused.firstFrameBeforeRelease !== true || !record(canceled) || !record(canceled.cancellation) ||
      canceled.cancellation.providerClosed !== true || canceled.cancellation.providerFinished !== false || !whole(canceled.cancellation.closeMs, 0)) return false;
    for (const exchange of [initial, toolResult, paused, canceled]) {
      const { ids } = exchange;
      if (!record(ids) || !pattern(ids.momo, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u) ||
        !pattern(ids.native, /^[A-Za-z0-9_-]{1,96}$/u) || ids.momo === ids.native || traces.has(ids.momo) || traces.has(ids.native) ||
        !pattern(exchange.quota, /^[1-9]\d{0,18}$/u) || !pattern(exchange.semanticSha256, /^[a-f0-9]{64}$/u) ||
        exchange.firstFrame !== opening || !whole(exchange.firstFrameMs, 0)) return false;
      if (exchange === canceled) {
        if (exchange.bridgeCompleted !== false || exchange.frames !== 1 || exchange.terminal !== undefined ||
          !whole(exchange.inputTokens, 0) || !whole(exchange.outputTokens, 0)) return false;
      } else if (exchange.bridgeCompleted !== true || exchange.terminal !== terminal || !whole(exchange.frames, 2) ||
        exchange.inputTokens !== 11 || exchange.outputTokens !== 7) return false;
      traces.add(ids.momo);
      traces.add(ids.native);
      sum += BigInt(exchange.quota);
      count++;
    }
  }
  const wallet = proof(walletCase);
  const debit = sum.toString();
  return !!wallet && wallet.database === "postgres" && wallet.source === "gateway_settled" && wallet.walletQuotaSource === "persisted" &&
    wallet.usedQuotaSource === "persisted" && wallet.debit === debit && wallet.remainingDelta === debit && wallet.usedDelta === debit &&
    wallet.nativeRows === count && wallet.publicRows === count && wallet.unrelatedQuota === "1300000" && wallet.unrelatedRows === 0 &&
    wallet.platformLedgerUnchanged === true && whole(wallet.platformTablesChecked, 2);
}

function cleanExits(logs: readonly unknown[]) {
  const pids = new Set<number>();
  return logs.length === expectedServices.length && expectedServices.every(label => logs.some(item => {
    if (!record(item) || item.label !== label || typeof item.pid !== "number" || !Number.isSafeInteger(item.pid) || item.pid <= 1 ||
      item.code !== 0 || item.signal !== null || pids.has(item.pid)) return false;
    pids.add(item.pid);
    return true;
  }));
}

export function ingressServicesVerdict(evidence: CompletionEvidence, profile: IngressServicesProfile = "routing"): { status: ReportStatus; cleanupOk: boolean } {
  const cleanupOk = evidence.cleanupOk && cleanExits(evidence.logs);
  return { status: cleanupOk && evidence.failure === null && completeCases(evidence.cases, profile) && (profile === "routing" || nativeEvidence(evidence.cases)) ? "passed" : "failed", cleanupOk };
}

export function readIngressServicesReport(stdout: string, mode: IngressServicesMode, profile: IngressServicesProfile = "routing"): ServiceReport {
  assert.ok(stdout.trim(), "Missing combined service report");
  let value: unknown;
  try { value = JSON.parse(stdout); }
  catch (cause) { throw new Error("Invalid combined service report", { cause }); }
  assert.ok(record(value), "Invalid combined service report");
  assert.equal(value.mode, mode, "Combined service report mode mismatch");
  assert.equal(value.profile ?? "routing", profile, "Combined service report profile mismatch");
  const { status, cases, logs, migrations, failure, cleanupOk, gateway } = value;
  assert.ok((status === "passed" || status === "failed") && Array.isArray(cases) && Array.isArray(logs) && Array.isArray(migrations) &&
    (failure === null || typeof failure === "string") && typeof cleanupOk === "boolean", "Invalid combined service report");
  return { mode, profile, status, cases, logs, migrations, failure, cleanupOk, ...(gateway === undefined ? {} : { gateway }) };
}

export function assertPassingIngressServicesReport(report: ServiceReport) {
  assert.ok(completeCases(report.cases, report.profile), "Incomplete combined service cases");
  assert.ok(cleanExits(report.logs), "Combined service children did not exit cleanly");
  if (report.profile === "native") {
    assert.ok(nativeEvidence(report.cases), "Incomplete native TLS model evidence");
    assert.ok(record(report.gateway) && report.gateway.code === 0 && typeof report.gateway.containerId === "string" && /^[a-f0-9]{64}$/u.test(report.gateway.containerId), "Native gateway container did not exit cleanly");
  }
  assert.equal(report.cleanupOk, true, "Combined service cleanup failed");
  assert.equal(report.failure, null, "Combined service runner failed");
  assert.equal(report.status, "passed", "Combined service report failed");
}
