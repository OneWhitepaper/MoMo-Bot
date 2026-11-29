import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { readUsage } from "./usage-ledger.ts";

const SOURCE_FILES = [
  "server/spend-cap-room-context.e2e.test.ts", "server/index.ts", "server/routes/channels.ts",
  "server/room-context.ts", "server/room-context-settings.ts", "server/host/room-sessions.ts",
  "server/host/room-transcript.ts", "server/host/room-jobs.ts", "server/room-queue.ts",
  "server/side-jobs.ts", "server/spend.ts", "server/usage-ledger.ts", "server/model-prices.ts", "server/prices.ts", "server/drivers/claude.ts",
  "server/testing/fake-claude-cli.ts", "server/testing/room-handoff-agent.ts", "scripts/control-omb.ts", "pnpm-lock.yaml",
];
const hashes = () => Object.fromEntries(SOURCE_FILES.map(path => [path, createHash("sha256").update(readFileSync(path)).digest("hex")]));
const jsonl = <T = any>(path: string): T[] => existsSync(path)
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

it("keeps a room's requested context reset pending through capped sends and queued work until an admitted fresh turn", async () => {
  const startedAt = new Date().toISOString();
  const beforeHashes = hashes();
  const scratch = mkdtempSync(join(tmpdir(), "omb-room-context-budget-"));
  const launchesPath = join(scratch, "launches.jsonl");
  const textCallsPath = join(scratch, "text-calls.jsonl");
  const compactDump = join(scratch, "compact.json");
  const gate = join(scratch, "turn.gate");
  const ready = join(scratch, "turn.ready");
  let fixture: VerificationServer | undefined;
  let evidencePath = process.env.OMB_ROOM_CONTEXT_BUDGET_EVIDENCE;
  const operations: any[] = [];
  const stages: any[] = [];
  let raw: Record<string, unknown> = {};
  let failure: string | null = null;
  let completed = false;
  let outcome: Record<string, unknown> = {};
  try {
    fixture = await launchVerificationServer({
      ...process.env, OMB_WARM_SUMMARY: "0", FAKE_CLAUDE_VERSION: "2.1.312", FAKE_CLAUDE_CONTEXT_TOKENS: "20000",
      FAKE_CLAUDE_LAUNCHES: launchesPath, FAKE_CLAUDE_TEXT_LOG: textCallsPath, FAKE_CLAUDE_COMPACT_DUMP: compactDump,
    }, undefined, undefined, undefined, undefined, { scripted: true });
    const session = fixture;
    evidencePath ??= `${session.info.logPath}.room-context-budget.json`;
    const cli = async (...command: string[]) => {
      const result = await runControlOmb([...command, "--url", session.info.url]) as any;
      operations.push({ at: new Date().toISOString(), command, result });
      return result;
    };
    const api = async (path: string, body?: unknown, method = "POST") => {
      const response = await fetch(`${session.info.url}${path}`, {
        ...(body === undefined ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
      const result = await response.json() as any;
      operations.push({ at: new Date().toISOString(), path, method: body === undefined ? "GET" : method, body, status: response.status, result });
      return { status: response.status, body: result };
    };
    const config = async (body: unknown) => expect((await api("/api/config", body, "PATCH")).status).toBe(200);
    const usage = async () => (await api("/api/usage")).body;
    const rows = () => readUsage(session.info.dataDir, { from: new Date(Date.now() - 86_400_000), to: new Date() });
    const member = (await cli("new-bot", "--name", "Editor")).bot;
    await cli("set-model", "--bot", member.id, "--instance", "claude", "--model", "claude-opus-5-5");
    const room = (await cli("new-channel", "--name", "Budget edit bay", "--members", member.id)).channel;
    const threadId = room.activeTaskId as string;
    const planPath = join(session.info.dataDir, "room-plan.json");
    const turns = () => jsonl(`${planPath}.evidence.jsonl`).filter(turn => turn.botId === member.id);
    const launches = () => jsonl<{ pid: number; argv: string[] }>(launchesPath).filter(launch => launch.argv.includes("--session-id") || launch.argv.includes("--resume"));
    const readRoom = async () => (await api("/api/bots?messages=0")).body.groups.find((group: any) => group.id === room.id);
    const messages = async () => (await api(`/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
    const resets = async () => (await messages()).filter(message => message.kind === "activity" && /compacted Editor's context/.test(message.tool?.name ?? ""));
    const plan = (reply: string, more: Record<string, unknown> = {}) => writeFileSync(planPath, JSON.stringify({ [member.id]: { reply, ...more } }));
    const wait = async (status = "settled") => expect((await cli("wait", "--channel", room.id, "--timeout", "30")).status).toBe(status);
    const send = async (text: string) => cli("send-channel", "--channel", room.id, "--text", text);
    const text = (turn: any) => {
      const content = turn.prompt?.message?.content;
      return typeof content === "string" ? content : content.map((block: any) => typeof block === "string" ? block : block.text ?? "").join("\n");
    };
    expect((await api("/api/edition")).body).toMatchObject({ edition: "oss", features: [] });
    await config({ budgets: { monthlyUsd: 0.03 }, context: { autoCompact: false, roomSessions: true },
      billing: { currency: "USD", prices: { "claudeAgent/claude-opus-5-5": { inputPerMillion: 500, outputPerMillion: 1000 } } },
      memory: { captureQuietMs: 86_400_000, tidyHour: 23 } });
    plan("Seed retained. ROOM_REPLY_SEED");
    await send("@Editor Keep port 9001. ROOM_SEED");
    await wait();
    await expect.poll(rows).toHaveLength(1);
    await expect.poll(async () => (await readRoom()).memberContext?.[member.id]?.tokens).toBe(20_000);
    expect((await usage()).budget).toMatchObject({ monthlyUsd: 0.03, spentUsd: 0.01, exceeded: false });
    const original = turns()[0]!;
    expect(launches()).toHaveLength(1);
    const firstLaunch = launches()[0]!;
    const sessionId = firstLaunch.argv[firstLaunch.argv.indexOf("--session-id") + 1];
    expect(sessionId).toBeTruthy();
    stages.push({ stage: "measured room session below the cap", usage: await usage(), reading: (await readRoom()).memberContext, rows: rows() });

    plan("Accepted second edit. ROOM_REPLY_SECOND", { gateFile: gate, readyFile: ready });
    await send("@Editor Retain the ledger name. ROOM_SECOND");
    await expect.poll(() => existsSync(ready), { timeout: 10_000 }).toBe(true);
    const queued = await send("@Editor Keep the accepted queue note. ROOM_QUEUED");
    expect(queued).toMatchObject({ queued: true });
    await config({ budgets: { monthlyUsd: 0.01 } });
    expect((await usage()).budget).toMatchObject({ monthlyUsd: 0.01, spentUsd: 0.01, exceeded: true });
    const requested = await api(`/api/groups/${room.id}/members/${member.id}/compact`, {});
    expect(requested).toMatchObject({ status: 202, body: { group: { memberContext: { [member.id]: { compactRequested: true } } } } });
    const refused = await api(`/api/groups/${room.id}/messages`, { text: "@Editor Must never enter the room. ROOM_HTTP_REFUSED", threadId });
    expect(refused).toMatchObject({ status: 409, body: { code: "spend_cap", error: expect.stringMatching(/monthly spend limit/i) } });
    expect(rows()).toHaveLength(1);
    expect(launches()).toHaveLength(1);
    expect(jsonl(textCallsPath)).toEqual([]);
    expect(existsSync(compactDump)).toBe(false);
    expect(await resets()).toEqual([]);
    stages.push({ stage: "at the cap Compact now only marks the reset; a new send is refused", requested, refused,
      usage: await usage(), reading: (await readRoom()).memberContext, launches: launches(), textCalls: jsonl(textCallsPath) });

    writeFileSync(gate, "open");
    await wait("failed");
    await expect.poll(rows).toHaveLength(2);
    await expect.poll(async () => (await messages()).some(message => /monthly spend limit/i.test(message.tool?.name ?? ""))).toBe(true);
    expect(turns()).toHaveLength(2);
    expect(turns()[1]!.pid).toBe(original.pid);
    expect(text(turns()[1])).toContain("Your session already holds the conversation before them");
    expect(text(turns()[1])).not.toContain("ROOM_SEED");
    expect(launches()).toHaveLength(1);
    expect((await readRoom()).memberContext?.[member.id]?.compactRequested).toBe(true);
    expect((await messages()).filter(message => message.text?.includes("ROOM_QUEUED") && message.role === "user")).toHaveLength(1);
    expect((await messages()).some(message => message.text?.includes("ROOM_HTTP_REFUSED"))).toBe(false);
    expect(await resets()).toEqual([]);
    expect(jsonl(textCallsPath)).toEqual([]);
    expect(existsSync(compactDump)).toBe(false);
    expect((await usage()).budget).toMatchObject({ monthlyUsd: 0.01, spentUsd: 0.02, exceeded: true });
    stages.push({ stage: "admitted turn settles; queued work is refused without consuming the pending reset", usage: await usage(),
      reading: (await readRoom()).memberContext, turns: turns(), messages: await messages(), rows: rows() });

    await config({ budgets: { monthlyUsd: 0.05 } });
    plan("Fresh session restored the context. ROOM_REPLY_RESUMED");
    await send("@Editor Apply the retained context. ROOM_RESUMED");
    await wait();
    await expect.poll(rows).toHaveLength(3);
    expect(turns()).toHaveLength(3);
    const resumed = turns()[2]!;
    expect(resumed.pid).not.toBe(original.pid);
    expect(launches()).toHaveLength(2);
    const freshLaunch = launches()[1]!;
    expect(freshLaunch.argv).not.toContain("--resume");
    expect(freshLaunch.argv[freshLaunch.argv.indexOf("--session-id") + 1]).not.toBe(sessionId);
    const restored = text(resumed);
    for (const sentinel of ["ROOM_SEED", "ROOM_REPLY_SEED", "ROOM_SECOND", "ROOM_REPLY_SECOND", "ROOM_QUEUED", "ROOM_RESUMED"]) {
      expect(restored, sentinel).toContain(sentinel);
    }
    expect(restored).not.toContain("ROOM_HTTP_REFUSED");
    expect(restored).not.toContain("Your session already holds the conversation before them");
    expect(await resets()).toHaveLength(1);
    expect((await readRoom()).memberContext?.[member.id]?.compactRequested).toBeUndefined();
    plan("The fresh session stayed warm. ROOM_REPLY_FINAL");
    await send("@Editor Confirm the final edit. ROOM_FINAL");
    await wait();
    await expect.poll(rows).toHaveLength(4);
    expect(turns()).toHaveLength(4);
    expect(turns()[3]!.pid).toBe(resumed.pid);
    expect(text(turns()[3])).toContain("Your session already holds the conversation before them");
    expect(text(turns()[3])).not.toContain("ROOM_SEED");
    expect(launches()).toHaveLength(2);
    expect(await resets()).toHaveLength(1);
    expect(jsonl(textCallsPath)).toEqual([]);
    expect(existsSync(compactDump)).toBe(false);
    const ledger = rows();
    expect(ledger).toHaveLength(4);
    expect(new Set(ledger.map(row => row.turnId)).size).toBe(4);
    for (const row of ledger) expect(row).toMatchObject({ botId: member.id, threadId, instanceId: "claude", model: "claude-opus-5-5",
      input: 10, output: 5, costUsd: 0.01, costSource: "estimated", trigger: { kind: "owner" }, outcome: { status: "ok" } });
    expect(await usage()).toMatchObject({ total: { turns: 4, costUsd: 0.04 }, budget: { monthlyUsd: 0.05, spentUsd: 0.04, exceeded: false } });
    outcome = { roomId: room.id, threadId, memberId: member.id, originalPid: original.pid, freshPid: resumed.pid,
      originalSession: sessionId, freshSession: freshLaunch.argv[freshLaunch.argv.indexOf("--session-id") + 1],
      admittedTurns: 4, resetActivities: 1, helperCalls: 0, nativeSummaryCalls: 0, ledger, finalUsage: await usage() };
    stages.push({ stage: "a raised cap consumes the reset once, restores the full context, then resumes with deltas", ...outcome, turns: turns(), messages: await messages() });
    completed = true;
  } catch (error) {
    failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    throw error;
  } finally {
    const cleanupErrors: string[] = [];
    const launches = jsonl<{ pid: number; argv: string[] }>(launchesPath);
    raw = { launches, textCalls: jsonl(textCallsPath), nativeSummaryStarted: existsSync(compactDump),
      roomTurns: fixture ? jsonl(join(fixture.info.dataDir, "room-plan.json.evidence.jsonl")) : [],
      ledger: fixture ? readUsage(fixture.info.dataDir, { from: new Date(Date.now() - 86_400_000), to: new Date() }) : [] };
    writeFileSync(gate, "open");
    if (fixture) {
      try { await fixture.close(); } catch (error) { cleanupErrors.push(String(error)); }
    }
    const processIds = [...new Set([...(fixture ? [fixture.info.pid] : []), ...launches.map(row => row.pid)])];
    try { await expect.poll(() => processIds.every(absent), { timeout: 10_000 }).toBe(true); }
    catch (error) { cleanupErrors.push(String(error)); }
    await removeTempDir(scratch);
    const port = fixture ? Number(new URL(fixture.info.url).port) : null;
    const cleanup = { processes: processIds.map(pid => ({ pid, absent: absent(pid) })),
      ports: await Promise.all(port === null ? [] : [port, port + 1].map(async value => ({ port: value, closed: await closedPort(value) }))),
      dataDir: fixture?.info.dataDir, dataRemoved: fixture ? !existsSync(fixture.info.dataDir) : true,
      scratch, scratchRemoved: !existsSync(scratch), errors: cleanupErrors };
    const afterHashes = hashes();
    if (evidencePath) {
      mkdirSync(dirname(evidencePath), { recursive: true });
      const frozen = join(dirname(evidencePath), "source");
      for (const path of SOURCE_FILES) {
        const target = join(frozen, path);
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(path, target);
      }
      if (fixture && existsSync(fixture.info.logPath)) copyFileSync(fixture.info.logPath, join(dirname(evidencePath), "runtime.log"));
      writeFileSync(evidencePath, JSON.stringify({ schema: 1, title: "E4 / A07: room context reset remains pending through budget refusal", startedAt,
        endedAt: new Date().toISOString(), passed: completed && cleanupErrors.length === 0 && cleanup.dataRemoved && cleanup.scratchRemoved
          && cleanup.ports.every(entry => entry.closed) && cleanup.processes.every(entry => entry.absent) && JSON.stringify(beforeHashes) === JSON.stringify(afterHashes), failure,
        source: { beforeHashes, afterHashes, unchanged: JSON.stringify(beforeHashes) === JSON.stringify(afterHashes), frozenDirectory: frozen },
        runtime: fixture?.info, scope: { isolatedSelfHostedSource: true, roomSessions: true, fakeClaudeVersion: "2.1.312",
          installedCandidate: false, realProvider: false, otherRuntimeModes: false, productChanges: false },
        stages, outcome, operations, raw, cleanup }, null, 2) + "\n");
    }
    console.info(JSON.stringify({ evidencePath, runtime: fixture?.info, completed, failure, cleanup }));
    expect(cleanupErrors).toEqual([]);
    expect(cleanup.dataRemoved).toBe(true);
    expect(cleanup.scratchRemoved).toBe(true);
    expect(cleanup.ports.every(entry => entry.closed)).toBe(true);
    expect(afterHashes).toEqual(beforeHashes);
  }
}, 120_000);
