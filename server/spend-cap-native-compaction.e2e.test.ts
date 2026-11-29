import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { readRegistry } from "./testing/registry.ts";
import { readUsage } from "./usage-ledger.ts";

const COMPACT_MS = 12_000;
const MODEL = "claude-opus-5-5";
const SOURCE_FILES = [
  "server/spend-cap-native-compaction.e2e.test.ts", "server/index.ts", "server/drivers/claude.ts",
  "server/drivers/claude-hooks.ts", "server/hooks/omb-hook.ts", "server/host/warm-summary-host.ts",
  "server/host/conversation-compaction.ts", "server/side-jobs.ts", "server/spend.ts", "server/memory-upkeep.ts",
  "server/usage-ledger.ts", "server/testing/fake-claude-cli.ts", "scripts/control-omb.ts", "pnpm-lock.yaml",
];
const sourceHashes = () => Object.fromEntries(SOURCE_FILES.map(path => [path, createHash("sha256").update(readFileSync(path)).digest("hex")]));
const lines = <T = Record<string, unknown>>(path: string): T[] => existsSync(path)
  ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as T) : [];
const absent = (pid: number) => {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
};
const closedPort = (port: number) => new Promise<boolean>(resolve => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.once("connect", () => { socket.destroy(); resolve(false); });
  socket.once("error", error => resolve((error as NodeJS.ErrnoException).code === "ECONNREFUSED"));
  socket.setTimeout(1_000, () => { socket.destroy(); resolve(false); });
});

it("accounts an admitted turn once when its native autocompaction outlives a lowered cap, and resumes its intact session after a raise", async () => {
  const startedAt = new Date().toISOString();
  const beforeHashes = sourceHashes();
  const scratch = mkdtempSync(join(tmpdir(), "omb-native-compaction-budget-"));
  const prompts = join(scratch, "prompts.jsonl");
  const launches = join(scratch, "launches.jsonl");
  const textCalls = join(scratch, "text-calls.jsonl");
  const compactDump = join(scratch, "compact.json");
  const costState = join(scratch, "cost");
  mkdirSync(costState);
  const fixtureEnv = {
    ...process.env, OMB_WARM_SUMMARY: "0", FAKE_CLAUDE_VERSION: "2.1.312", FAKE_CLAUDE_HOOKS: "1",
    FAKE_CLAUDE_TOOL_CALLS: "[]", FAKE_CLAUDE_REPLIES: JSON.stringify(["Native compaction budget fixture acknowledged."]),
    FAKE_CLAUDE_CONTEXT_GROWTH: "110000:60000", FAKE_CLAUDE_CONTEXT_STATE: join(scratch, "context"),
    FAKE_CLAUDE_AUTOCOMPACT_AT: "162000", FAKE_CLAUDE_COMPACTED_TOKENS: "30000", FAKE_CLAUDE_COMPACT_MS: String(COMPACT_MS),
    FAKE_CLAUDE_PROMPTS: prompts, FAKE_CLAUDE_LAUNCHES: launches, FAKE_CLAUDE_TEXT_LOG: textCalls,
    FAKE_CLAUDE_COMPACT_DUMP: compactDump, FAKE_CLAUDE_COST_STATE: costState,
  };
  let session: VerificationServer | undefined;
  let restarted: ChildProcess | undefined;
  let failure: unknown;
  const operations: unknown[] = [];
  const stages: unknown[] = [];
  const runtimePids: number[] = [];
  const cleanupErrors: string[] = [];
  let outcome: Record<string, unknown> = {};
  let cleanup: Record<string, unknown> = {};
  let passed = false;
  let evidencePath = process.env.OMB_NATIVE_COMPACTION_EVIDENCE;
  try {
    session = await launchVerificationServer(fixtureEnv);
    const fixture = session;
    runtimePids.push(fixture.info.pid);
    evidencePath ??= `${fixture.info.logPath}.native-compaction.json`;
    const cli = async (...args: string[]) => {
      const result = await runControlOmb([...args, "--url", fixture.info.url]) as any;
      operations.push({ at: new Date().toISOString(), command: args, result });
      return result;
    };
    const api = async (path: string, body?: unknown, method = "POST") => {
      const response = await fetch(`${fixture.info.url}${path}`, {
        ...(body === undefined ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
      const result = await response.json() as any;
      operations.push({ at: new Date().toISOString(), path, method: body === undefined ? "GET" : method, body, status: response.status, result });
      return { status: response.status, body: result };
    };
    const cap = async (monthlyUsd: number) => expect((await api("/api/config", { budgets: { monthlyUsd } }, "PUT")).status).toBe(200);
    const usage = async () => (await api("/api/usage")).body;
    const rows = () => readUsage(fixture.info.dataDir, { from: new Date(Date.now() - 86_400_000), to: new Date() });
    const bot = (await cli("new-bot", "--name", "Native compaction owner")).bot;
    const side = (await cli("new-bot", "--name", "Independent dispatch probe")).bot;
    for (const owner of [bot, side]) await cli("set-model", "--bot", owner.id, "--instance", "claude", "--model", MODEL);
    const thread = bot.activeTaskId as string;
    const sideThread = side.activeTaskId as string;
    const messages = async (threadId = thread) => (await api(`/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
    const task = (owner = bot, threadId = thread) => readRegistry(fixture.info.dataDir).bots
      .find(record => record.id === owner.id).tasks.find((record: any) => record.threadId === threadId);
    const running = async () => (await api("/api/bots?messages=0")).body.bots
      .find((record: any) => record.id === bot.id).tasks.find((record: any) => record.threadId === thread).busy;
    const send = async (owner: typeof bot, text: string) => {
      await cli("send", "--bot", owner.id, "--task", owner.activeTaskId, "--text", text);
      expect((await cli("wait", "--bot", owner.id, "--task", owner.activeTaskId, "--timeout", "40")).status).toBe("settled");
    };
    const refuse = async (path: string, body: unknown) => {
      const result = await api(path, body);
      expect(result).toMatchObject({ status: 409, body: { code: "spend_cap" } });
      expect(result.body.error).toMatch(/monthly spend limit/i);
      return result;
    };
    expect((await api("/api/edition")).body).toMatchObject({ edition: "oss", features: [] });
    expect((await api("/api/config", { budgets: { monthlyUsd: 0.03 }, memory: { captureQuietMs: 86_400_000, tidyHour: 23 } }, "PUT")).status).toBe(200);
    const notes = Array.from({ length: 5 }, (_, index) => `- 2026-11-01 · Synthetic dispatch probe note ${index}\n`).join("");
    expect((await api(`/api/bots/${side.id}/memory/file`, { path: "MEMORY.md", text: notes }, "PUT")).status).toBe(200);
    await send(side, "SIDE_SEED retain the independent conversation.");
    await send(bot, "OWNER_SEED retain port 9001 and the ledger name.");
    await expect.poll(() => rows().length).toBe(2);
    const cursor = task().resumeCursors.claude as string;
    const sideCursor = task(side, sideThread).resumeCursors.claude as string;
    const beforeMessages = await messages();
    const baselineRows = rows();
    expect(await usage()).toMatchObject({ budget: { monthlyUsd: 0.03, spentUsd: 0.02, exceeded: false }, total: { turns: 2 } });
    expect(task().usage.context).toMatchObject({ tokens: 170_000, window: 1_000_000 });
    expect(beforeMessages.filter(message => message.kind === "compaction")).toEqual([]);
    expect(lines(prompts)).toHaveLength(2);
    const configuration = JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8"));
    stages.push({ stage: "two real turns booked below the original cap", usage: await usage(), rows: baselineRows, cursor, sideCursor });

    await cli("send", "--bot", bot.id, "--task", thread, "--text", "OWNER_IN_FLIGHT keep port 9001 while the engine compacts.");
    await expect.poll(async () => (await messages()).filter(message => message.kind === "activity" && message.tool?.name === "context compaction started (auto)").length,
      { timeout: 10_000 }).toBe(1);
    expect(await running()).toBe(true);
    expect((await messages()).filter(message => message.kind === "compaction")).toEqual([]);
    expect(lines(prompts)).toHaveLength(3);
    expect(rows()).toEqual(baselineRows);
    const beganCompactingAt = new Date().toISOString();
    await cap(0.02);
    expect(await usage()).toMatchObject({ budget: { monthlyUsd: 0.02, spentUsd: 0.02, exceeded: true }, total: { turns: 2 } });
    const deniedNewTurn = await refuse(`/api/bots/${side.id}/messages`, { threadId: sideThread, text: "BLOCKED_DURING_NATIVE_COMPACTION" });
    const deniedSummary = await refuse(`/api/bots/${side.id}/compact`, { threadId: sideThread });
    const deniedHelper = await api(`/api/bots/${side.id}/memory/tidy`, {});
    expect(deniedHelper).toMatchObject({ status: 200, body: { report: { contradictionsChecked: false, note: expect.stringMatching(/spend limit/i) } } });
    expect((await api(`/api/bots/${side.id}/memory/file?path=MEMORY.md`)).body.text).toBe(notes);
    expect(lines(textCalls)).toEqual([]);
    expect(existsSync(compactDump)).toBe(false);
    expect(lines(prompts)).toHaveLength(3);
    expect(rows()).toEqual(baselineRows);
    expect(task(side, sideThread).resumeCursors.claude).toBe(sideCursor);
    expect(await running()).toBe(true);
    expect((await messages()).filter(message => message.kind === "compaction")).toEqual([]);
    stages.push({ stage: "lowered cap during the engine pause refuses independent new turn, native summary and helper dispatch", beganCompactingAt,
      observedAt: new Date().toISOString(), usage: await usage(), deniedNewTurn, deniedSummary, deniedHelper,
      promptCount: lines(prompts).length, textCallCount: lines(textCalls).length, nativeSummaryStarted: existsSync(compactDump), ownerStillRunning: true });

    expect((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "40")).status).toBe("settled");
    await expect.poll(() => rows().length).toBe(3);
    const compactedMessages = await messages();
    const records = compactedMessages.filter(message => message.kind === "compaction");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ engineCompaction: true });
    expect(records[0].compaction).toBeUndefined();
    expect(compactedMessages.slice(0, beforeMessages.length)).toEqual(beforeMessages);
    expect(compactedMessages.filter(message => message.kind === "activity" && message.tool?.name?.startsWith("context compacted"))).toHaveLength(1);
    expect(task().resumeCursors.claude).toBe(cursor);
    expect(task().usage.context).toMatchObject({ tokens: 90_000, window: 1_000_000 });
    const settledRows = rows();
    expect(settledRows.slice(0, 2)).toEqual(baselineRows);
    expect(settledRows[2]).toMatchObject({ botId: bot.id, threadId: thread, instanceId: "claude", driverKind: "claudeAgent", model: MODEL,
      costUsd: 0.01, costSource: "reported", trigger: { kind: "owner" }, outcome: { status: "ok" } });
    expect(new Set(settledRows.map(row => row.turnId)).size).toBe(3);
    const ownerCost = () => JSON.parse(readFileSync(join(costState, `${cursor}.json`), "utf8"));
    expect(ownerCost().total).toBe(0.02);
    expect(await usage()).toMatchObject({ budget: { monthlyUsd: 0.02, spentUsd: 0.03, exceeded: true }, total: { turns: 3 } });
    await refuse(`/api/bots/${bot.id}/messages`, { threadId: thread, text: "BLOCKED_AFTER_NATIVE_COMPACTION" });
    expect(rows()).toEqual(settledRows);
    stages.push({ stage: "admitted native turn settles above cap with one aggregate provider charge", usage: await usage(), rows: settledRows,
      nativeCostSnapshot: ownerCost(), compaction: records[0], cursor, transcript: compactedMessages });

    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const restartEnv = verificationServerEnvironment(fixtureEnv, fixture.info.dataDir, Number(new URL(fixture.info.url).port));
    const log = openSync(fixture.info.logPath, "a", 0o600);
    try { restarted = spawn(process.execPath, verificationServerArgs(restartEnv), { cwd: process.cwd(), env: restartEnv, stdio: ["ignore", log, log] }); }
    finally { closeSync(log); }
    expect(restarted.pid).toBeTypeOf("number");
    runtimePids.push(restarted.pid!);
    await expect.poll(async () => {
      try { return (await fetch(`${fixture.info.url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
    expect(await messages()).toEqual(compactedMessages);
    expect(rows()).toEqual(settledRows);
    expect(task().resumeCursors.claude).toBe(cursor);
    const deniedAfterRestart = await refuse(`/api/bots/${bot.id}/messages`, { threadId: thread, text: "BLOCKED_AFTER_RESTART" });
    stages.push({ stage: "restart preserves native session, compaction, ledger and refusal", usage: await usage(), deniedAfterRestart, cursor });

    await cap(0.05);
    await send(bot, "OWNER_RESUMED continue with port 9001 and the ledger name.");
    await expect.poll(() => rows().length).toBe(4);
    const finalMessages = await messages();
    expect(finalMessages.slice(0, compactedMessages.length)).toEqual(compactedMessages);
    expect(finalMessages.filter(message => message.kind === "compaction")).toEqual(records);
    expect(finalMessages.some(message => /BLOCKED_/.test(message.text ?? ""))).toBe(false);
    expect(task().resumeCursors.claude).toBe(cursor);
    expect(task().usage.context).toMatchObject({ tokens: 150_000, window: 1_000_000 });
    expect(lines(prompts)).toHaveLength(4);
    expect(JSON.stringify(lines(prompts).at(-1))).toContain("OWNER_RESUMED continue with port 9001");
    expect(lines<{ argv: string[] }>(launches).at(-1)?.argv).toContain("--resume");
    expect(lines<{ argv: string[] }>(launches).at(-1)?.argv).toContain(cursor);
    expect(ownerCost().total).toBe(0.03);
    const finalRows = rows();
    expect(finalRows.slice(0, 3)).toEqual(settledRows);
    expect(new Set(finalRows.map(row => row.turnId)).size).toBe(4);
    for (const row of finalRows) expect(row).toMatchObject({ instanceId: "claude", driverKind: "claudeAgent", model: MODEL,
      costUsd: 0.01, costSource: "reported", trigger: { kind: "owner" } });
    expect(finalRows.reduce((total, row) => total + (row.costUsd ?? 0), 0)).toBeCloseTo(0.04);
    expect(await usage()).toMatchObject({ budget: { monthlyUsd: 0.05, spentUsd: 0.04, exceeded: false }, total: { turns: 4 } });
    expect(lines(textCalls)).toEqual([]);
    expect(existsSync(compactDump)).toBe(false);
    expect(sourceHashes()).toEqual(beforeHashes);
    stages.push({ stage: "raised cap admits one resumed turn without changing the compaction or prior ledger", usage: await usage(),
      nativeCostSnapshot: ownerCost(), promptCount: lines(prompts).length, cursor, compactionId: records[0].id });
    outcome = { fixture: fixture.info, configuration, bot: { id: bot.id, thread }, side: { id: side.id, thread: sideThread },
      ledger: finalRows, compaction: records[0], finalTranscript: finalMessages, prompts: lines(prompts), nativeSummaryStarted: false,
      helperCalls: lines(textCalls), beforeHashes, afterHashes: sourceHashes(), sourceUnchanged: true };
  } catch (error) { failure = error; }
  finally {
    const engineProcesses = lines<{ pid: number; argv: string[] }>(launches);
    try { if (restarted) await waitForExit(restarted, { signal: "SIGTERM" }); }
    catch (error) { cleanupErrors.push(String(error)); }
    try { await session?.close(); }
    catch (error) { cleanupErrors.push(String(error)); }
    const allPids = [...runtimePids, ...engineProcesses.map(child => child.pid)];
    try { await expect.poll(() => allPids.every(absent), { timeout: 10_000 }).toBe(true); }
    catch (error) { cleanupErrors.push(String(error)); }
    const ports = session ? [Number(new URL(session.info.url).port), Number(new URL(session.info.url).port) + 1] : [];
    const portResults = await Promise.all(ports.map(async port => ({ port, closed: await closedPort(port) })));
    for (const result of portResults) if (!result.closed) cleanupErrors.push(`Fixture port ${result.port} is not confirmed closed`);
    await removeTempDir(scratch);
    cleanup = { runtimePids, engineProcesses, processes: allPids.map(pid => ({ pid, absent: absent(pid) })), ports: portResults,
      dataDir: session?.info.dataDir, dataRemoved: session ? !existsSync(session.info.dataDir) : true, scratch, scratchRemoved: !existsSync(scratch), errors: cleanupErrors };
    const report = {
      passed: !failure && !cleanupErrors.length && cleanup.dataRemoved === true && cleanup.scratchRemoved === true,
      title: "A07 / E4: native in-flight compaction with a lowered spend cap", startedAt, finishedAt: new Date().toISOString(),
      scope: { mode: "isolated OSS self-hosted source runtime", engine: "repository fake Claude CLI 2.1.312", installedCandidate: false,
        limitations: ["The CLI internal provider request is not separately admitted or cancelled by this protocol.",
          "The result reports one aggregate turn cost; it does not separately itemize native compaction cost.",
          "No live provider, user workspace, renderer, package, or other runtime mode was exercised."] },
      source: { workspace: process.cwd(), node: process.version, platform: `${process.platform} ${process.arch}`, sha256: beforeHashes },
      fakeControls: Object.fromEntries(Object.entries(fixtureEnv).filter(([key]) => key.startsWith("FAKE_CLAUDE_") || key === "OMB_WARM_SUMMARY")),
      outcome, stages, operations, cleanup, failure: failure instanceof Error ? { message: failure.message, stack: failure.stack } : failure ?? null,
    };
    evidencePath ??= join(tmpdir(), "openmausbot-verification-evidence", `native-compaction-${Date.now()}-${process.pid}.json`);
    mkdirSync(dirname(evidencePath), { recursive: true });
    writeFileSync(evidencePath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    console.info(`Native compaction budget evidence: ${evidencePath}`);
    passed = report.passed;
  }
  if (failure) throw failure;
  expect(passed).toBe(true);
}, 150_000);
