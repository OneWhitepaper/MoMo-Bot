import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createConnection, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { verificationServerEnvironment } from "../control-omb.ts";
import { freePortBlock } from "../../server/testing/ports.ts";

function errorDetail(error: unknown) {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;
  return { code, message: error instanceof Error ? error.message : String(error) };
}

async function pathAbsence(path: string) {
  try { await lstat(path); return { absent: false, code: null, message: "Path still exists" }; }
  catch (error) { const detail = errorDetail(error); return { absent: detail.code === "ENOENT", ...detail }; }
}

function processAbsence(pid: number) {
  try { process.kill(pid, 0); return { pid, absent: false, code: null, message: "Process still exists" }; }
  catch (error) { const detail = errorDetail(error); return { pid, absent: detail.code === "ESRCH", ...detail }; }
}

function portAbsence(port: number) {
  return new Promise<{ port: number; closed: boolean; code: string | null; message: string }>(done => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (closed: boolean, code: string | null, message: string) => {
      if (settled) return;
      settled = true;
      socket.destroy(); done({ port, closed, code, message });
    };
    socket.once("connect", () => finish(false, null, "Listener still accepts connections"));
    socket.once("error", error => { const detail = errorDetail(error); finish(detail.code === "ECONNREFUSED", detail.code, detail.message); });
    socket.setTimeout(1_000, () => finish(false, "ETIMEDOUT", "Listener absence could not be confirmed"));
  });
}

const exec = promisify(execFile), evidence = resolve(process.argv[2] ?? ""), packageSource = process.argv[3], inventorySource = process.argv[4];
const uiSource = process.argv[5], uiInventorySource = process.argv[6];
const expectedPackageTree = process.env.MOMO_BRAND_EXPECTED_NPM_TREE;
const uiProfile = process.env.MOMO_BRAND_UI_PROFILE ?? "brand";
assert.ok(["brand", "brand-manual-about"].includes(uiProfile));
assert.ok(expectedPackageTree && /^[a-f0-9]{64}$/u.test(expectedPackageTree));
assert.ok(isAbsolute(packageSource) && isAbsolute(inventorySource) && process.argv[2]);
const evidenceAbsence = await pathAbsence(evidence);
assert.ok(evidenceAbsence.absent, `Evidence path must be new: ${JSON.stringify(evidenceAbsence)}`);
await mkdir(evidence, { mode: 0o700 });
const privateRoot = await mkdtemp(join(tmpdir(), "momo-brand-candidate-"));
type Resource = { name: string; phase: "browser" | "runtime" | "platform"; close(): Promise<void> };
const ownedPackage = join(privateRoot, "package"), ownedPids: number[] = [], ownedPorts: number[] = [], resources: Resource[] = [];
const checks: unknown[] = [], credentials: string[] = [];
const childExits: unknown[] = [], cleanupProblems: unknown[] = [];
const pageErrors: unknown[] = [], pageNotices: Array<Record<string, unknown>> = [], responseErrors: Array<Record<string, unknown>> = [], failedRequests: Array<Record<string, unknown>> = [];
const browserStages = new Map<string, string>();
const safeUrl = (value: string) => { try { const url = new URL(value); return url.origin + url.pathname; } catch { return value; } };
let browserClosing = false;
const runtimeLogs = new Map<string, () => string>();
const record = async (name: string, value: unknown) => {
  const text = JSON.stringify(value, null, 2) + "\n";
  for (const secret of credentials) assert.equal(text.includes(secret), false);
  await writeFile(join(evidence, name), text, { mode: 0o600 });
};
async function until<T>(read: () => Promise<T | false>, label: string, timeout = 20_000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay(100); }
  throw new Error(`Brand fixture timed out: ${label}`);
}
let failure: unknown;
try {
  const inventory = JSON.parse(await readFile(inventorySource, "utf8"));
  assert.equal(inventory.kind, "npm"); assert.equal(inventory.status, "inspected");
  assert.equal(inventory.treeSha256, expectedPackageTree);
  assert.equal(createHash("sha256").update(JSON.stringify({ directories: inventory.directories, files: inventory.files })).digest("hex"), expectedPackageTree);
  assert.equal(inventory.files.length, 2271);
  await cp(packageSource, ownedPackage, { recursive: true });
  for (const row of inventory.files) {
    assert.ok(!row.path.includes("..") && !isAbsolute(row.path));
    for (const base of [packageSource, ownedPackage]) {
      const bytes = await readFile(join(base, row.path)); assert.equal(bytes.length, row.bytes); assert.equal(createHash("sha256").update(bytes).digest("hex"), row.sha256);
    }
  }
  let uiInventory: { treeSha256: string; files: Array<{ path: string; bytes: number; sha256: string }> } | undefined;
  if (uiSource) {
    assert.ok(isAbsolute(uiSource) && uiInventorySource && isAbsolute(uiInventorySource));
    uiInventory = JSON.parse(await readFile(uiInventorySource, "utf8")); assert.ok(uiInventory);
    await cp(uiSource, join(privateRoot, "ui"), { recursive: true });
    for (const row of uiInventory.files) for (const base of [uiSource, join(privateRoot, "ui")]) {
      assert.ok(!row.path.includes("..") && !isAbsolute(row.path)); const bytes = await readFile(join(base, row.path));
      assert.equal(bytes.length, row.bytes); assert.equal(createHash("sha256").update(bytes).digest("hex"), row.sha256);
    }
  }
  await record("artifact.json", { source: packageSource, inventory: inventorySource, treeSha256: inventory.treeSha256, files: inventory.files.length, uiProfile,
    packageVersion: JSON.parse(await readFile(join(ownedPackage, "package.json"), "utf8")).version, privateCopyVerified: true,
    uiOverlay: uiInventory ? { source: uiSource, treeSha256: uiInventory.treeSha256, files: uiInventory.files.length } : null,
    platform: "synthetic exact snapshot transport; not real platform authorization or account UI" });
  const caFile = join(privateRoot, "ca.pem"), keyFile = join(privateRoot, "key.pem");
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyFile, "-out", caFile], { timeout: 10_000 });
  const states = new Map<string, { workspaceId: string; bindingId: string; slug: string; revision: number; brand: unknown; available: boolean; receipts: unknown[]; polls: number }>();
  const platform = createServer({ key: await readFile(keyFile), cert: await readFile(caFile) }, async (request, response) => {
    const state = states.get(String(request.headers.authorization));
    if (!state || request.headers.cookie || request.headers.origin) { request.resume(); response.writeHead(401).end(); return; }
    state.polls++;
    if (!state.available) { request.resume(); response.writeHead(503).end(); return; }
    if (request.method === "GET" && request.url === "/api/platform/v1/runtime/self") {
      const issuedAt = Date.now(), expiresAt = issuedAt + 4000;
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: 1, workspaceId: state.workspaceId, bindingId: state.bindingId,
        workspaceSlug: state.slug, publicOrigin: `https://${state.slug}.example.test`, accessState: "running", revision: state.revision, settingsRevision: state.revision,
        issuedAt, expiresAt, applyReceipt: `${expiresAt}.${"A".repeat(43)}`, features: ["branding"], brand: state.brand, budgets: {}, billing: {}, models: null }));
    } else if (request.method === "POST" && request.url === "/api/platform/v1/runtime/self/applied") {
      const bytes: Buffer[] = []; for await (const chunk of request) bytes.push(chunk);
      const receipt = JSON.parse(Buffer.concat(bytes).toString()); state.receipts.push({ snapshotRevision: receipt.snapshotRevision, installed: receipt.installed }); response.writeHead(204).end();
    } else { request.resume(); response.writeHead(404).end(); }
  });
  resources.push({ name: "snapshot-platform", phase: "platform", close: async () => {
    if (!platform.listening) return;
    await new Promise<void>((done, fail) => {
      platform.close(error => error ? fail(error) : done());
      platform.closeAllConnections();
    });
  } });
  await new Promise<void>((done, fail) => {
    platform.once("error", fail);
    platform.listen(0, "127.0.0.1", () => { platform.off("error", fail); done(); });
  });
  const platformPort = (platform.address() as AddressInfo).port; ownedPorts.push(platformPort);
  async function runtime(label: string, initialBrand: unknown = null, invalidLocal = false, local = false) {
    const data = join(privateRoot, label), port = await freePortBlock([0, 1]); ownedPorts.push(port, port + 1);
    await mkdir(data); const token = `momo_runtime_${randomBytes(32).toString("base64url")}`; credentials.push(token);
    const state = { workspaceId: randomUUID(), bindingId: randomUUID(), slug: label, revision: 1, brand: initialBrand, available: true, receipts: [] as unknown[], polls: 0 };
    states.set(`Bearer ${token}`, state);
    const tokenFile = join(data, "binding-token"); await writeFile(tokenFile, token, { mode: 0o600 });
    await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", instances: {}, features: { smartSetupChoices: false } }), { mode: 0o600 });
    if (invalidLocal) await writeFile(join(data, "brand.json"), '{"name":"Invalid","accent":"javascript:invalid"}', { mode: 0o600 });
    if (local && initialBrand) await writeFile(join(data, "brand.json"), JSON.stringify(initialBrand), { mode: 0o600 });
    const env = { ...verificationServerEnvironment({}, data, port), ...(!local ? { MOMO_PLATFORM_ORIGIN: `https://127.0.0.1:${platformPort}`, MOMO_PUBLIC_ORIGIN: `https://${label}.example.test`,
      MOMO_WORKSPACE_SLUG: label, MOMO_WORKSPACE_ID: state.workspaceId, MOMO_WORKSPACE_MEMBERSHIP: "portal", MOMO_RUNTIME_BINDING_ID: state.bindingId,
      MOMO_RUNTIME_TOKEN_FILE: tokenFile, NODE_EXTRA_CA_CERTS: caFile } : {}), OMB_LOOPBACK_TRUST: "owner", OMB_STATIC_DIR: uiSource ? join(privateRoot, "ui") : join(ownedPackage, "dist"), PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
    let child: ChildProcess | undefined, log = "";
    runtimeLogs.set(label, () => credentials.reduce((text, value) => text.replaceAll(value, "[fixture credential]"), log));
    let childClosed: Promise<void> | undefined, spawnError: unknown;
    const stop = async () => {
      if (!child) return;
      const owned = child;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const abort = new Promise<never>((_done, fail) => { timer = setTimeout(() => fail(new Error(`Runtime ${label} did not close after SIGTERM`)), 12_000); });
      try {
        if (owned.exitCode === null && owned.signalCode === null) {
          if (!owned.kill("SIGTERM")) throw new Error(`Runtime ${label} refused SIGTERM`);
        }
        await Promise.race([childClosed!, abort]);
        if (spawnError) throw spawnError;
        assert.ok(owned.pid && processAbsence(owned.pid).absent, `Runtime ${label} PID disappearance unconfirmed`);
        child = undefined;
      } catch (error) {
        cleanupProblems.push({ resource: label, ...errorDetail(error) });
        throw error;
      } finally { clearTimeout(timer); }
    };
    resources.push({ name: label, phase: "runtime", close: stop });
    const start = async () => {
      child = spawn(process.execPath, [join(ownedPackage, "dist-server/index.js")], { cwd: ownedPackage, env, stdio: ["ignore", "pipe", "pipe"] });
      const started = child;
      spawnError = undefined;
      childClosed = new Promise<void>(done => {
        started.once("error", error => { spawnError = error; });
        started.once("close", (code, signal) => { childExits.push({ label, pid: started.pid, code, signal }); done(); });
      });
      assert.ok(child.pid); ownedPids.push(child.pid);
      for (const stream of [child.stdout!, child.stderr!]) stream.on("data", bytes => { log += bytes; });
      await until(async () => {
        if (child!.exitCode !== null) throw new Error(`Owned runtime ${label} exited before health`);
        try { const result = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json(); return result.pid === child!.pid; } catch { return false; }
      }, `${label} health`);
    };
    await start();
    return { label, local, state, data, origin: `http://127.0.0.1:${port}`, start, stop, log: () => credentials.reduce((text, value) => text.replaceAll(value, "[fixture credential]"), log) };
  }
  const alpha = await runtime("brand-alpha"), beta = await runtime("brand-beta");
  const invalid = await runtime("brand-invalid", { name: "Rejected snapshot", logo: "http://invalid.example.test/logo.png" }, true);
  const runtimes = [alpha, beta, invalid];
  const browserModule = process.env.OMB_VERIFY_PLAYWRIGHT; assert.ok(browserModule && isAbsolute(browserModule));
  const { chromium } = await import(browserModule);
  const browserServer = await chromium.launchServer({ headless: true, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME });
  const browserChild = browserServer.process(); assert.ok(browserChild.pid); ownedPids.push(browserChild.pid);
  ownedPorts.push(Number(new URL(browserServer.wsEndpoint()).port));
  resources.push({ name: "chromium-process", phase: "browser", close: async () => { browserClosing = true; await browserServer.close(); } });
  const browser = await chromium.connect(browserServer.wsEndpoint());
  resources.push({ name: "chromium-connection", phase: "browser", close: async () => { browserClosing = true; await browser.close(); assert.equal(browser.isConnected(), false); } });
  const origins = new Set(runtimes.map(value => value.origin)), external: string[] = [], pages: Record<string, any> = {};
  async function view(one: typeof alpha, expected: { name: string; accent?: string; logo?: string; favicon?: string; supportUrl?: string }, stage: string) {
    browserStages.set(one.label, stage);
    if (!pages[one.label]) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      await context.route("**/*", async (route: any) => {
        const url = new URL(route.request().url());
        if (origins.has(url.origin)) await route.continue(); else { external.push(url.origin + url.pathname); await route.abort(); }
      });
      if (one.local) {
        const minted = await fetch(one.origin + "/api/auth/pairing", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: "Brand fixture browser" }) });
        assert.equal(minted.status, 200); const { code } = await minted.json(); credentials.push(code);
        const paired = await context.request.post(one.origin + "/api/auth/pair", { data: { code, cookie: true, label: "Brand fixture browser" }, headers: { origin: one.origin } });
        assert.equal(paired.status(), 200);
      }
      pages[one.label] = await context.newPage();
      const observed = pages[one.label];
      const observation = () => ({ label: one.label, local: one.local, stage: browserStages.get(one.label), browserClosing });
      observed.on("pageerror", (error: Error) => pageErrors.push({ ...observation(), message: error.message }));
      observed.on("console", (message: any) => {
        if (["error", "warning"].includes(message.type())) pageNotices.push({ ...observation(), type: message.type(), message: message.text(), url: safeUrl(message.location().url) });
      });
      observed.on("response", (response: any) => {
        if (response.status() >= 400) responseErrors.push({ ...observation(), status: response.status(), method: response.request().method(), url: safeUrl(response.url()) });
      });
      observed.on("requestfailed", (request: any) => failedRequests.push({ ...observation(), method: request.method(), url: safeUrl(request.url()), failure: request.failure()?.errorText ?? null }));
    }
    const page = pages[one.label];
    await page.goto(one.origin, { waitUntil: "domcontentloaded" });
    await page.waitForFunction((name: string) => document.title === name && Boolean(document.querySelector("#root")?.childElementCount), expected.name);
    await page.waitForTimeout(500);
    const value = await page.evaluate(() => ({ title: document.title, text: document.body.innerText, accent: document.documentElement.style.getPropertyValue("--color-accent"),
      favicon: document.querySelector('link[rel="icon"]')?.getAttribute("href"), images: [...document.images].map(img => ({ src: img.getAttribute("src"), loaded: img.complete && img.naturalWidth > 0 })),
      links: [...document.querySelectorAll("a[href]")].map(link => ({ text: link.textContent, href: link.getAttribute("href"), rel: link.getAttribute("rel") })),
      buttons: [...document.querySelectorAll("button")].map(button => ({ text: button.textContent, label: button.getAttribute("aria-label") })) }));
    const brand = await (await fetch(one.origin + "/api/brand")).json();
    await record(`${stage}.json`, { ...value, brand });
    assert.equal(brand.brand.name, expected.name); assert.equal(value.title, expected.name);
    if (expected.accent) assert.equal(value.accent.toLowerCase(), expected.accent.toLowerCase());
    if (expected.logo && one.local) assert.ok(value.images.some((img: any) => img.src === expected.logo && img.loaded), "Actual brand logo must load in the renderer");
    if (expected.favicon) assert.equal(value.favicon, expected.favicon);
    await page.screenshot({ path: join(evidence, `${stage}.png`) });
    return value;
  }
  await view(alpha, { name: "MoMo bot" }, "default-alpha"); await view(beta, { name: "MoMo bot" }, "default-beta");
  await view(invalid, { name: "MoMo bot" }, "invalid-fallback");
  assert.equal(invalid.state.receipts.length, 0); checks.push({ name: "default-and-fresh-invalid-snapshot-local-file-fallback", passed: true });
  const image = (fill: string) => `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="12" fill="${fill}"/><path d="M16 44V20L32 36L48 20V44" fill="none" stroke="white" stroke-width="6"/></svg>`).toString("base64")}`;
  const brands = [{ name: "Alpha Brand Fixture", accent: "#6750A4", logo: image("#6750A4"), favicon: image("#6750A4"), tagline: "Alpha synthetic workspace", supportUrl: "https://support-alpha.example.test/help" },
    { name: "Beta Brand Fixture", accent: "#087F8C", logo: image("#087F8C"), favicon: image("#087F8C"), tagline: "Beta synthetic workspace", supportUrl: "https://support-beta.example.test/help" }];
  for (const [index, one] of [alpha, beta].entries()) {
    one.state.brand = brands[index]; one.state.revision++;
    await until(async () => (await (await fetch(one.origin + "/api/brand")).json()).brand.name === brands[index].name, `${one.label} applied`);
    await view(one, brands[index], `${one.label}-applied`);
  }
  checks.push({ name: "two-snapshot-workspaces-public-title-favicon-accent-api", passed: true, authenticatedRenderer: false });
  alpha.state.available = false;
  await until(async () => (await (await fetch(alpha.origin + "/api/capabilities")).json()).features.branding.available === false, "actual branding lease expiry");
  await view(alpha, brands[0], "alpha-outage-retained");
  browserStages.set(alpha.label, "intentional-context-close-before-restart");
  await pages[alpha.label].context().close(); delete pages[alpha.label];
  await alpha.stop(); await alpha.start(); await view(alpha, brands[0], "alpha-restart-retained"); await view(beta, brands[1], "beta-unaffected");
  checks.push({ name: "applied-brand-retained-during-outage-and-restart", passed: true });
  for (const [index, brand] of brands.entries()) {
    const local = await runtime(`brand-local-${index}`, brand, false, true); runtimes.push(local); origins.add(local.origin);
    await view(local, brand, `${local.label}-renderer`);
    {
      const page = pages[local.label];
      await page.getByRole("button", { name: "Set up later", exact: true }).click();
      await page.getByRole("button", { name: "Create Chief of Staff", exact: true }).waitFor();
      await page.waitForTimeout(400);
      await page.getByRole("button", { name: "Create Chief of Staff", exact: true }).click();
      await page.locator("[data-welcome]").waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "You", exact: true }).click();
      if (uiProfile === "brand-manual-about") {
        browserStages.set(local.label, "manual-update-and-about");
        await page.getByRole("menuitem", { name: "Help", exact: true }).click();
        const [response] = await Promise.all([
          page.waitForResponse((value: any) => value.url() === local.origin + "/api/updates/check" && value.request().method() === "GET"),
          page.getByRole("menuitem", { name: "Check for updates", exact: true }).click(),
        ]);
        assert.equal(response.status(), 200); const result = await response.json(); assert.equal(result.available, false); assert.ok(!result.latest);
        const manual = page.getByRole("menuitem", { name: /Updates are installed manually/u }); await manual.waitFor();
        assert.ok((await manual.innerText()).includes(`v${result.current}`)); assert.ok(await manual.isDisabled());
        assert.equal(await page.getByText("You're up to date", { exact: true }).count(), 0);
        await page.screenshot({ path: join(evidence, `${local.label}-manual.png`) });
        await page.getByRole("menuitem", { name: `About ${brand.name}`, exact: true }).click();
        const dialog = page.getByRole("dialog", { name: brand.name }); await dialog.waitFor();
        assert.equal(await dialog.getByText(brand.tagline, { exact: true }).count(), 1);
        assert.equal(await dialog.getByText(brands[1 - index]!.tagline, { exact: true }).count(), 0);
        assert.ok((await dialog.innerText()).includes("OpenMausBot"));
        assert.equal(await page.title(), brand.name); assert.equal(new URL(page.url()).origin, local.origin);
        assert.equal(await page.locator("vite-error-overlay, nextjs-portal").count(), 0);
        await page.screenshot({ path: join(evidence, `${local.label}-about.png`) });
        await record(`${local.label}-manual-about.json`, { title: await page.title(), returned: result, manualDisabled: true, tagline: brand.tagline, upstreamCredit: true });
        await page.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" });
        await page.getByRole("button", { name: "You", exact: true }).click();
      }
      browserStages.set(local.label, "support-destination");
      await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
      await page.getByRole("textbox", { name: "Search settings", exact: true }).fill("brand-fixture-no-matching-setting");
      const link = page.locator("[data-settings-no-match] a"); await link.waitFor();
      const actual = await link.evaluate((value: HTMLAnchorElement) => ({ href: value.href, target: value.target, rel: value.rel }));
      assert.equal(actual.href, brand.supportUrl); assert.equal(actual.target, "_blank"); assert.ok(actual.rel.includes("noreferrer"));
      await record(`${local.label}-support.json`, actual); await page.screenshot({ path: join(evidence, `${local.label}-support.png`) });
    }
  }
  checks.push({ name: "two-standalone-renderers-actual-name-logo-icon-accent", passed: true, platformBinding: false });
  if (uiProfile === "brand-manual-about") checks.push({ name: "two-standalone-renderers-manual-update-state-and-about-tagline", passed: true, platformBinding: false });
  for (const one of runtimes) await writeFile(join(evidence, `${one.label}.log`), one.log(), { mode: 0o600 });
  await record("runtime-results.json", { checks, externalRequestsBlocked: external, snapshots: runtimes.map(one => ({ label: one.label, polls: one.state.polls, receipts: one.state.receipts })),
    supportLink: { status: uiSource ? "passed-private-ui-overlay" : "passed-combined-package", destinationsChecked: 2, externalNavigation: false }, complete: false });
} catch (error) { failure = error; await record("failure.json", { message: String(error), checks }); }
finally {
  const errors: unknown[] = [...cleanupProblems], released: unknown[] = [];
  for (const phase of ["browser", "runtime", "platform"] as const) {
    for (const resource of resources.filter(value => value.phase === phase).toReversed()) {
      try { await resource.close(); released.push({ name: resource.name, phase, closed: true }); }
      catch (error) { const detail = { name: resource.name, phase, ...errorDetail(error) }; released.push({ ...detail, closed: false }); errors.push(detail); }
    }
  }
  const processes = ownedPids.map(processAbsence);
  const ports = await Promise.all(ownedPorts.map(portAbsence));
  for (const value of processes) if (!value.absent) errors.push({ resource: "process", ...value });
  for (const value of ports) if (!value.closed) errors.push({ resource: "listener", ...value });
  const publicUnauthorized = (value: Record<string, unknown>) => value.local === false && value.status === 401 && /^http:\/\/127\.0\.0\.1:\d+\/api\//u.test(String(value.url));
  const blockedIcon = (value: Record<string, unknown>) => value.url === "https://www.google.com/s2/favicons";
  const withClassification = (value: Record<string, unknown>, kind: "response" | "request" | "console") => ({ ...value, classification:
    kind === "response" && publicUnauthorized(value) ? "expected-public-unauthenticated-401"
      : kind !== "response" && blockedIcon(value) ? "expected-external-icon-blocked"
        : kind === "console" && responseErrors.some(response => response.label === value.label && response.url === value.url && publicUnauthorized(response))
          && String(value.message).includes("401") ? "expected-public-unauthenticated-401"
          : kind === "request" && value.failure === "net::ERR_ABORTED" && (value.browserClosing || value.stage === "intentional-context-close-before-restart") ? "expected-explicit-page-close"
            : "unexpected" });
  const responses = responseErrors.map(value => withClassification(value, "response"));
  const requests = failedRequests.map(value => withClassification(value, "request"));
  const notices = pageNotices.map(value => withClassification(value, "console"));
  const unexpected = [...responses, ...requests, ...notices].filter(value => value.classification === "unexpected");
  if (pageErrors.length || unexpected.length) failure = new AggregateError([...(failure ? [failure] : []), new Error("Unexpected browser health event; see browser-health.json")]);
  try { await record("browser-health.json", { pageErrors, responses, requests, notices, unexpected, classificationScope: "Public unpaired API 401 and blocked Google favicon requests are expected; paired local page errors are not excused." }); }
  catch (error) { errors.push({ resource: "browser-health-evidence", ...errorDetail(error) }); }
  for (const [label, log] of runtimeLogs) {
    try { await writeFile(join(evidence, `${label}.log`), log(), { mode: 0o600 }); }
    catch (error) { errors.push({ resource: `${label}-log`, ...errorDetail(error) }); }
  }
  try { await record("cleanup-before-removal.json", { privateRoot, released, childExits, processes, ports, errors }); }
  catch (error) { errors.push({ resource: "cleanup-evidence", ...errorDetail(error) }); }
  let removalAttempted = false;
  if (!errors.length) {
    removalAttempted = true;
    try { await rm(privateRoot, { recursive: true }); }
    catch (error) { errors.push({ resource: "private-root-removal", ...errorDetail(error) }); }
  }
  const rootAbsence = await pathAbsence(privateRoot);
  if (removalAttempted && !rootAbsence.absent) errors.push({ resource: "private-root-absence", ...rootAbsence });
  await record("cleanup.json", { privateRoot, privateRootRemoved: rootAbsence.absent, removalAttempted, rootAbsence, released, childExits, processes, ports, errors });
  if (errors.length) failure = new AggregateError([...(failure ? [failure] : []), ...errors], "Brand fixture cleanup failed; private root retained when removal was not safe");
  await record("acceptance.json", { status: failure ? "failed" : "passed", uiProfile, treeSha256: expectedPackageTree, checks, unexpectedBrowserEvents: unexpected.length,
    uncaughtPageErrors: pageErrors.length, cleanupPassed: errors.length === 0 && rootAbsence.absent, completeEnterpriseAcceptance: false,
    ...(failure ? { failure: errorDetail(failure) } : {}) });
}
if (failure) throw failure;
