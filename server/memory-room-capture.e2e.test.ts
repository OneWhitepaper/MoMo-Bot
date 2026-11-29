// Against the real server: the room's eligibility and the turn it reads are assembled in server/index.ts.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import type { WireBot } from "../shared/wire.ts";
import { CAPTURE_MARKER } from "./memory-capture.ts";
import type { CaptureReport } from "./memory-upkeep.ts";
import type { SpendState } from "./spend.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { readUsage } from "./usage-ledger.ts";

it("captures a member bot's room turn into its memory, sourced to the room, once Learn from group chats is on", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-room-capture-"));
  const routes = join(scratch, "routes.json");
  const textLog = join(scratch, "text-prompts.jsonl");
  writeFileSync(routes, JSON.stringify({
    [CAPTURE_MARKER]: JSON.stringify([{ text: "The garden launch moved to Friday", kind: "decision", confidence: 0.9 }]),
  }));
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TEXT_LOG: textLog });
  const env = { OPENMAUSBOT_URL: fixture.info.url };
  const api = async <T = any>(path: string, method = "GET", body?: unknown): Promise<T> => {
    const response = await fetch(fixture.info.url + path, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as T;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  // Memory upkeep can run after the CAPTURE step, so read every one-shot prompt, not just the last.
  const capturePrompt = () => {
    try {
      return readFileSync(textLog, "utf8").split("\n").filter(Boolean)
        // SAFETY: the fake CLI appends exactly this shape, one object per line
        .map((line) => (JSON.parse(line) as { prompt?: string }).prompt ?? "")
        .find((prompt) => prompt.includes(CAPTURE_MARKER)) ?? "";
    } catch {
      return "";
    }
  };
  try {
    const { bot: lead } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Lead" });
    const { bot: helper } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Helper" });
    await api("/api/config", "PUT", { memory: { captureQuietMs: 1_000 } });
    expect((await api<{ features?: { roomMemoryCapture?: boolean } }>("/api/config")).features?.roomMemoryCapture).toBe(false);
    const config = await api<{ features?: { roomMemoryCapture?: boolean } }>("/api/config", "PATCH", { features: { roomMemoryCapture: true } });
    expect(config.features?.roomMemoryCapture).toBe(true);

    const { group } = await api<{ group: { id: string } }>("/api/groups", "POST", {
      name: "Garden room", memberIds: [lead.id, helper.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    });
    await api(`/api/groups/${group.id}/messages`, "POST", { text: "Lead, the garden launch moved to Friday." });
    await runControlOmb(["wait", "--bot", lead.id, "--timeout", "30"], { env });

    await expect.poll(async () => (await api<{ text: string }>(`/api/bots/${lead.id}/memory/file?path=MEMORY.md`)).text, { timeout: 30_000 })
      .toMatch(/- \d{4}-\d{2}-\d{2} · from room "Garden room" \(noticed\) · The garden launch moved to Friday/);
    const prompt = capturePrompt();
    expect(prompt).toContain("Person: Lead, the garden launch moved to Friday.");
    expect(prompt).toContain('This is a group chat ("room") Lead is a member of.');
  } finally {
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);

// Codex has no generateText: its background call is generateMemoryText, a tool-free `codex exec`.
it("captures a Codex member bot's room turn through Codex's own background call", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-room-capture-codex-"));
  const routes = join(scratch, "routes.json");
  const textLog = join(scratch, "codex-exec.jsonl");
  writeFileSync(routes, JSON.stringify({
    [CAPTURE_MARKER]: JSON.stringify([{ text: "The orchard tour moved to Monday", kind: "decision", confidence: 0.9 }]),
  }));
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CODEX_TEXT_ROUTES: routes, FAKE_CODEX_TEXT_LOG: textLog },
    undefined, undefined, undefined, undefined, undefined, ["codex"]);
  const env = { OPENMAUSBOT_URL: fixture.info.url };
  const api = async <T = any>(path: string, method = "GET", body?: unknown): Promise<T> => {
    const response = await fetch(fixture.info.url + path, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as T;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  // SAFETY: the fake CLI appends exactly this shape, one object per line
  const execCalls = () => (existsSync(textLog) ? readFileSync(textLog, "utf8").split("\n").filter(Boolean) : [])
    .map((line) => JSON.parse(line) as { argv: string[]; prompt: string });
  try {
    const { instances } = await api<{ instances: Array<{ instanceId: string; models: { default: string }; capabilities: { backgroundText?: boolean } }> }>("/api/instances");
    const codex = instances.find((instance) => instance.instanceId === "codex")!;
    expect(codex.capabilities.backgroundText).toBe(true);
    const { bot: lead } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Lead", modelSelection: { instanceId: "codex", model: codex.models.default } });
    const { bot: helper } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Helper" });
    expect(await api(`/api/bots/${lead.id}/memory/upkeep`)).toMatchObject({ enabled: true, modelSteps: true });
    await api("/api/config", "PUT", { memory: { captureQuietMs: 1_000 } });
    await api("/api/config", "PATCH", { features: { roomMemoryCapture: true } });

    const { group } = await api<{ group: { id: string; threadId: string } }>("/api/groups", "POST", {
      name: "Orchard room", memberIds: [lead.id, helper.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    });
    await api(`/api/groups/${group.id}/messages`, "POST", { text: "Lead, the orchard tour moved to Monday." });
    await runControlOmb(["wait", "--bot", lead.id, "--timeout", "30"], { env });

    await expect.poll(async () => (await api<{ text: string }>(`/api/bots/${lead.id}/memory/file?path=MEMORY.md`)).text, { timeout: 30_000 })
      .toMatch(/- \d{4}-\d{2}-\d{2} · from room "Orchard room" \(noticed\) · The orchard tour moved to Monday/);
    const capture = execCalls().find((call) => call.prompt.includes(CAPTURE_MARKER));
    expect(capture?.prompt).toContain("Person: Lead, the orchard tour moved to Monday.");
    expect(capture?.argv).toEqual(expect.arrayContaining(["exec", "--ignore-user-config", "--ephemeral"]));

    await expect.poll(async () => (await api<{ entries: Array<{ path: string; actor: string; via: string; threadId?: string }> }>(`/api/bots/${lead.id}/memory/journal`)).entries
      .filter((entry) => entry.path.startsWith("memory/log/")), { timeout: 10_000 })
      .toEqual([expect.objectContaining({ actor: "bot", via: "turn", threadId: group.threadId })]);
  } finally {
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);

function portClosed(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(port, "127.0.0.1");
    socket.setTimeout(1_000);
    socket.once("connect", () => { socket.destroy(); resolve(false); });
    socket.once("timeout", () => { socket.destroy(); reject(new Error(`Timeout checking fixture port ${port}`)); });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") resolve(true);
      else reject(error);
    });
  });
}

it("blocks a room's separate memory helper at the monthly cap and resumes after a raise", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const startedAt = new Date();
  const leadName = "Room lead";
  const roomName = "Trail workshop";
  const ownerModel = "fixture/trail";
  const helperModel = "fixture-capture";
  const skipped = "The ridge survey moved to Tuesday";
  const captured = "The trail workshop moved to Friday";
  const topicPath = "memory/trail-workshop.md";
  const helperRequests: Array<{ model?: string; stream?: boolean; tools?: unknown; messages?: Array<{ role: string; content?: string }> }> = [];
  const helper = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: helperModel }] }));
      return;
    }
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
    try {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      helperRequests.push(JSON.parse(raw));
      if (req.headers.authorization !== "Bearer room-fixture") { res.writeHead(401).end(); return; }
      const content = JSON.stringify([{ text: captured, evidence: captured, kind: "decision", topic: "Trail workshop", confidence: 0.99 }]);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        model: helperModel, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 30, completion_tokens: 5, cost: 0.01 },
      }));
    } catch {
      res.writeHead(400).end();
    }
  });
  const port = await freePortBlock([0, 1]);
  const url = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), "omb-room-capture-budget-"));
  const evidenceDir = join(tmpdir(), "openmausbot-verification-evidence");
  const logPath = join(evidenceDir, `room-capture-budget-${startedAt.getTime()}-${process.pid}.log`);
  let child: ReturnType<typeof spawn> | undefined;
  let helperPort: number | undefined;
  let outcome: unknown;
  const request = (path: string, method = "GET", body?: unknown) => fetch(url + path, {
    method, headers: { "content-type": "application/json", origin: url }, signal: AbortSignal.timeout(10_000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const api = async <T = unknown>(path: string, method = "GET", body?: unknown, status = 200): Promise<T> => {
    const response = await request(path, method, body);
    const result = await response.json() as T;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  };
  const control = (...args: string[]) => runControlOmb([...args, "--url", url]);
  const rows = () => readUsage(dataDir, { from: startedAt, to: new Date() });
  try {
    await new Promise<void>((resolve, reject) => helper.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = helper.address();
    if (!address || typeof address === "string") throw new Error("Fixture helper did not bind");
    helperPort = address.port;
    mkdirSync(join(dataDir, "tmp"));
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({
      language: "en", features: { roomMemoryCapture: true, smartSetupChoices: false, autoRecall: false, skillReview: false },
      memory: { captureQuietMs: 1_000, tidyHour: 23 }, budgets: { monthlyUsd: 0.003 },
      billing: { currency: "USD", prices: { [ownerModel]: { inputPerMillion: 0, outputPerMillion: 1_000 } } },
      helper: { instanceId: "room-helper", model: helperModel },
      defaultModelSelection: { instanceId: "room-pi", model: ownerModel },
      instances: {
        "room-pi": { driver: "piAgent", config: { cli: join(root, "server/testing/fake-pi-cli.ts"), fullAuto: false },
          environment: { FAKE_PI_MODELS: ownerModel, FAKE_PI_PERSIST_SESSION: "1" } },
        "room-helper": { driver: "openai-compat", config: { url: `http://127.0.0.1:${helperPort}/v1`, key: "room-fixture", model: helperModel, tools: false } },
      },
    }), { mode: 0o600 });
    const env = { ...verificationServerEnvironment({}, dataDir, port),
      MOMO_PUBLIC_ORIGIN: url, OMB_ENTERPRISE_DIR: join(dataDir, "absent-extensions") };
    const log = openSync(logPath, "a", 0o600);
    try {
      child = spawn(process.execPath, verificationServerArgs(env), { cwd: root, env, stdio: ["ignore", log, log] });
    } finally { closeSync(log); }
    await expect.poll(async () => {
      const response = await request("/api/health").catch(() => undefined);
      return response?.ok ? await response.json() : null;
    }, { timeout: 20_000 }).toMatchObject({ app: "openmausbot", pid: child.pid });
    expect(await api("/api/capabilities")).toMatchObject({ mode: "selfHosted" });
    expect(await api<{ instances: unknown[] }>("/api/instances")).toMatchObject({ instances: expect.arrayContaining([
      expect.objectContaining({ instanceId: "room-pi", capabilities: expect.objectContaining({ backgroundText: false }) }),
      expect.objectContaining({ instanceId: "room-helper", capabilities: expect.objectContaining({ backgroundText: true }) }),
    ]) });

    const { bot: lead } = await api<{ bot: WireBot }>("/api/bots", "POST", {
      name: leadName, modelSelection: { instanceId: "room-pi", model: ownerModel },
    }, 201);
    const { bot: member } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Room member" }, 201);
    await api(`/api/bots/${lead.id}`, "PATCH", { helperModel: true });
    const { group } = await api<{ group: { id: string; threadId: string } }>("/api/groups", "POST", {
      name: roomName, memberIds: [lead.id, member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    }, 201);
    const memory = `/api/bots/${lead.id}/memory`;
    const upkeep = () => api<{ enabled: boolean; modelSteps: boolean; lastCapture?: CaptureReport }>(`${memory}/upkeep`);
    const memoryFile = (path: string) => api<{ text: string; exists: boolean }>(`${memory}/file?path=${encodeURIComponent(path)}`);
    const notebook = async () => (await memoryFile("MEMORY.md")).text;
    const captures = async () => (await api<{ entries: Array<{ path: string; actor: string; via: string; threadId?: string }> }>(`${memory}/journal`))
      .entries.filter(entry => entry.via === "capture");
    const usage = async () => (await api<{ budget: SpendState }>("/api/usage")).budget;
    const captureAfter = async (text: string) => {
      const before = (await upkeep()).lastCapture?.at ?? 0;
      await api(`/api/groups/${group.id}/messages`, "POST", { text }, 202);
      const wait = await control("wait", "--channel", group.id, "--timeout", "30");
      expect(wait).toMatchObject({ status: "settled", taskId: group.threadId });
      const messages = await control("messages", "--channel", group.id, "--limit", "10");
      expect(messages).toMatchObject({ taskId: group.threadId, messages: expect.arrayContaining([
        expect.objectContaining({ text }), expect.objectContaining({ role: "bot", text: "Hello from pi" }),
      ]) });
      await expect.poll(async () => (await upkeep()).lastCapture?.at ?? 0, { timeout: 15_000 }).toBeGreaterThan(before);
      return { report: (await upkeep()).lastCapture!, wait, messages };
    };

    expect(await upkeep()).toMatchObject({ enabled: true, modelSteps: true });
    const originalNotebook = "# Memory\n\n- Trail notes live in their own topic.\n";
    await api(`${memory}/file`, "PUT", { path: "MEMORY.md", text: originalNotebook });
    expect(await notebook()).toBe(originalNotebook);
    const { report: denied, wait: deniedWait, messages: deniedMessages } = await captureAfter(`${skipped}.`);
    const atCap = await usage();
    outcome = { denied, atCap, requestsAtCap: helperRequests.length, ledger: rows() };
    expect(denied).toMatchObject({ added: 0, topics: 0, aboutMe: 0, note: expect.stringMatching(/spend limit has been reached/i) });
    expect(helperRequests).toHaveLength(0);
    expect(await captures()).toEqual([]);
    expect(await notebook()).toBe(originalNotebook);
    const topicAtCap = await memoryFile(topicPath);
    expect(topicAtCap.exists).toBe(false);
    expect(atCap).toMatchObject({ spentUsd: 0.003, monthlyUsd: 0.003, exceeded: true });
    const turnRow = { botId: lead.id, threadId: group.threadId, instanceId: "room-pi", model: ownerModel, input: 12, output: 3, costUsd: 0.003, costSource: "estimated" };
    await expect.poll(rows).toEqual([expect.objectContaining(turnRow)]);

    await api("/api/config", "PUT", { budgets: { monthlyUsd: 0.03 } });
    const { report: resumed, wait: resumedWait, messages: resumedMessages } = await captureAfter(`${captured}.`);
    expect(resumed).toMatchObject({ added: 0, topics: 1, aboutMe: 0, organized: 0 });
    expect(resumed.note).toBeUndefined();
    expect(helperRequests).toHaveLength(1);
    const [call] = helperRequests;
    expect(call).toMatchObject({ model: helperModel, stream: false, messages: [{ role: "user", content: expect.stringContaining(CAPTURE_MARKER) }] });
    expect(call?.tools).toBeUndefined();
    const prompt = call?.messages?.[0]?.content;
    expect(prompt).toContain(`Person: ${captured}.`);
    expect(prompt).toContain(`This is a group chat ("room") ${leadName} is a member of.`);
    expect(prompt).not.toContain(skipped);
    const topic = await memoryFile(topicPath);
    expect(topic.exists).toBe(true);
    expect(topic.text).toContain(`from room "${roomName}" (noticed) · ${captured}`);
    expect(topic.text).not.toContain(skipped);
    expect(await notebook()).toBe(originalNotebook);
    const journal = await captures();
    expect(journal).toEqual([expect.objectContaining({ path: topicPath, actor: "upkeep", via: "capture", threadId: group.threadId })]);
    await expect.poll(rows).toEqual([expect.objectContaining(turnRow), expect.objectContaining(turnRow), expect.objectContaining({
      botId: lead.id, instanceId: "room-helper", driverKind: "openai-compat", model: helperModel, input: 30, output: 5, costUsd: 0.01, costSource: "reported",
      trigger: { kind: "helper", botId: lead.id, job: "memory" },
    })]);
    const afterRaise = await usage();
    expect(afterRaise).toMatchObject({ monthlyUsd: 0.03, exceeded: false });
    expect(afterRaise.spentUsd).toBeCloseTo(0.016, 8);
    outcome = { roomId: group.id, threadId: group.threadId, botId: lead.id, denied, atCap, resumed, afterRaise,
      actions: [`${skipped}.`, `${captured}.`], control: { deniedWait, deniedMessages, resumedWait, resumedMessages },
      helperRequestsAtCap: 0, helperRequestsAfterRaise: helperRequests.length,
      helperToolFree: call?.tools === undefined, helperPromptContainsBlockedFact: prompt?.includes(skipped),
      notebookUnchanged: true, originalNotebook, topicExistedAtCap: topicAtCap.exists, capturePath: topicPath, topicText: topic.text,
      journal: journal.map(({ path, actor, via, threadId }) => ({ path, actor, via, threadId })),
      ledger: rows().map(({ threadId, instanceId, driverKind, model, input, output, costUsd, costSource, trigger }) =>
        ({ threadId, instanceId, driverKind, model, input, output, costUsd, costSource, trigger })) };
  } finally {
    await waitForExit(child, { signal: "SIGTERM" });
    helper.closeAllConnections();
    if (helper.listening) await new Promise<void>(resolve => helper.close(() => resolve()));
    await removeTempDir(dataDir);
    const cleanup = {
      runtimeExited: child !== undefined && (child.exitCode !== null || child.signalCode !== null),
      dataRemoved: !existsSync(dataDir), ports: await Promise.all([port, port + 1, ...(helperPort ? [helperPort] : [])]
        .map(async port => ({ port, closed: await portClosed(port) }))),
    };
    console.info(JSON.stringify({ logPath, dataDir, url, startedAt: startedAt.toISOString(), runtimePid: child?.pid, outcome, cleanup }));
    expect(cleanup).toMatchObject({ runtimeExited: true, dataRemoved: true, ports: [
      { port, closed: true }, { port: port + 1, closed: true }, { port: helperPort, closed: true },
    ] });
  }
}, 120_000);
