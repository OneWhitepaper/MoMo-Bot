import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { assertPassingIngressServicesReport, ingressServicesVerdict, readIngressServicesReport } from "./ingress-services-report.ts";

const cases = [
  "cookie-login-create-organization-and-workspace-ssr",
  "desktop-enrollment-approval-session-and-credential-purposes",
  "enrollment-landing-reaches-console",
  "two-actual-socket-sources-each-have-an-independent-otp-quota",
  "wrong-host-private-paths-and-machine-purpose-denial",
  "registered-runtime-can-read-and-acknowledge-its-settings",
  "ordinary-edge-upload-limit-remains-in-front-of-the-services",
  "canonical-people-entry-without-cross-origin-credentials",
  "canonical-slack-entry-without-cross-origin-credentials",
].map(id => ({ id, status: "passed" }));
const cleanLogs = ["caddy", "nuxt", "platform"].map((label, i) => ({ label, pid: i + 10, code: 0, signal: null, text: "" }));
const clean = { mode: "same", status: "passed", failure: null, cleanupOk: true, migrations: [], cases, logs: cleanLogs } as const;

function verifyCandidate(value: unknown) {
  assertPassingIngressServicesReport(readIngressServicesReport(JSON.stringify(value), "same"));
}

async function childExit(label: string, script: string) {
  const child = spawn(process.execPath, ["-e", script], { env: {}, stdio: "ignore", timeout: 3000 });
  const [code, signal] = await once(child, "close") as [number | null, string | null];
  return { label, pid: child.pid, code, signal, text: "" };
}

describe("TLS deployment fixture report gate", () => {
  it("requires exactly one report from each actual service container", () => {
    expect(() => readIngressServicesReport(" \n", "same")).toThrow("Missing combined service report");
    expect(() => readIngressServicesReport(`${JSON.stringify(clean)}\n${JSON.stringify(clean)}\n`, "same")).toThrow("Invalid combined service report");
    expect(() => readIngressServicesReport(JSON.stringify(clean), "split")).toThrow("Combined service report mode mismatch");
  });

  it("rejects incomplete, duplicate and failed cases even when the runner claims it passed", () => {
    expect(() => verifyCandidate(clean)).not.toThrow();
    for (const incomplete of [cases.slice(0, 8), [...cases.slice(0, 8), cases[0]], [...cases.slice(0, 8), { ...cases[8], status: "failed" }]]) {
      expect(ingressServicesVerdict({ ...clean, cases: incomplete }).status).toBe("failed");
      expect(() => verifyCandidate({ ...clean, cases: incomplete })).toThrow("Incomplete combined service cases");
    }
    expect(() => verifyCandidate({ ...clean, cleanupOk: false })).toThrow("Combined service cleanup failed");
  });

  it("rejects nonzero and signal exits after all HTTP groups otherwise succeeded", async () => {
    const logs = await Promise.all([childExit("caddy", "process.exit(1)"), childExit("nuxt", "process.kill(process.pid, 'SIGTERM')"), childExit("platform", "process.exit(0)")]);
    expect(logs.map(({ code, signal }) => [code, signal])).toEqual([[1, null], [null, "SIGTERM"], [0, null]]);
    for (const unhealthy of [[logs[0], ...cleanLogs.slice(1)], [cleanLogs[0], logs[1], cleanLogs[2]], cleanLogs.slice(1)]) {
      expect(ingressServicesVerdict({ ...clean, logs: unhealthy })).toEqual({ status: "failed", cleanupOk: false });
      expect(() => verifyCandidate({ ...clean, logs: unhealthy })).toThrow("Combined service children did not exit cleanly");
    }
  });

  it("requires native transport and settlement evidence and exact zero gateway exit only for the native profile", () => {
    let trace = 0;
    const nativeCases = [
      ["messages", "message_start", "message_stop"], ["responses", "response.created", "response.completed"], ["chat", "chat.completion.chunk", "[DONE]"],
    ].map(([protocol, firstFrame, terminal]) => {
      const receipt = () => {
        const key = `${++trace}`;
        return { ids: { momo: `12345678-1111-1111-1111-${key.padStart(12, "0")}`, native: `receipt_${key}` }, quota: "20", inputTokens: 11, outputTokens: 7,
          bridgeCompleted: true, firstFrame, firstFrameMs: 15, frames: 6, requestBytes: 74_000, turnCount: 35, semanticSha256: "a".repeat(64), terminal };
      };
      const cancel = receipt();
      return { id: `native-${protocol}-through-tls`, status: "passed", evidence: { initial: receipt(), toolResult: { ...receipt(), turnCount: 37 }, toolResultCorrelated: true,
        paused: { ...receipt(), turnCount: 1, requestBytes: 123, firstFrameBeforeRelease: true },
        canceled: { ...cancel, terminal: undefined, turnCount: 1, requestBytes: 123, frames: 1, bridgeCompleted: false, quota: "2", outputTokens: 0,
          cancellation: { providerClosed: true, providerFinished: false, closeMs: 80 } }, deniedProviderAttempts: 0 } };
    });
    const wallet = { id: "native-wallet-reconciliation", status: "passed", evidence: { database: "postgres", source: "gateway_settled", walletQuotaSource: "persisted", usedQuotaSource: "persisted",
      debit: "186", remainingDelta: "186", usedDelta: "186", nativeRows: 12, publicRows: 12, unrelatedQuota: "1300000", unrelatedRows: 0, platformLedgerUnchanged: true, platformTablesChecked: 3 } };
    const report = { ...clean, profile: "native", gateway: { code: 0, containerId: "a".repeat(64) }, cases: [...cases, ...nativeCases, wallet] };
    const verifyNative = (value: unknown) => assertPassingIngressServicesReport(readIngressServicesReport(JSON.stringify(value), "same", "native"));
    expect(() => verifyNative(report)).not.toThrow();
    expect(() => verifyNative(clean)).toThrow("Combined service report profile mismatch");
    expect(() => verifyCandidate(report)).toThrow("Combined service report profile mismatch");
    expect(() => verifyNative({ ...report, cases: report.cases.slice(1) })).toThrow("Incomplete combined service cases");
    for (const gateway of [undefined, { ...report.gateway, code: 1 }, { ...report.gateway, containerId: "unknown" }]) {
      expect(() => verifyNative({ ...report, gateway })).toThrow("Native gateway container did not exit cleanly");
    }
    const [messages, ...other] = nativeCases;
    for (const altered of [
      { ...messages, evidence: undefined },
      { ...messages, evidence: { ...messages.evidence, toolResultCorrelated: false } },
      { ...messages, evidence: { ...messages.evidence, canceled: { ...messages.evidence.canceled, bridgeCompleted: true } } },
      { ...messages, evidence: { ...messages.evidence, initial: { ...messages.evidence.initial, requestBytes: 65_536 } } },
      { ...messages, evidence: { ...messages.evidence, initial: { ...messages.evidence.initial, ids: messages.evidence.toolResult.ids } } },
    ]) {
      expect(() => verifyNative({ ...report, cases: [...cases, altered, ...other, wallet] })).toThrow("Incomplete native TLS model evidence");
    }
    expect(() => verifyNative({ ...report, cases: [...cases, ...nativeCases, { ...wallet, evidence: { ...wallet.evidence, usedDelta: "187" } }] })).toThrow("Incomplete native TLS model evidence");
  });

});
