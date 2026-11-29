import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

assert.ok(process.connected && process.send, 'Start the owned browser via oidc-fixture.ts.');
const { receipt, memberEmail, ownerEmail } = await new Promise(resolve => process.once('message', resolve));
const fixture = JSON.parse(await readFile(receipt, 'utf8'));
assert.equal(fixture.fixtureKind, 'momo-oidc');
assert.equal(fixture.version, 1);
assert.equal(fixture.evidenceDirectory, dirname(receipt));
const { consoleOrigin, issuerOrigin, handoffOrigin, runtimeOrigin, evidenceDirectory, organizationIds, callbackPaths } = fixture;
for (const [value, expected] of [[consoleOrigin, 'https://localhost'], [issuerOrigin, 'http://127.0.0.1'],
  [handoffOrigin, 'https://127.0.0.1'], [runtimeOrigin, 'https://127.0.0.1']]) {
  const target = new URL(value);
  assert.equal(target.origin, value);
  assert.equal(`${target.protocol}//${target.hostname}`, expected);
  assert.ok(target.port);
}
for (const email of [ownerEmail, memberEmail]) assert.match(email, /^oidc-(owner|member)@example\.test$/u);
for (const id of Object.values(organizationIds)) assert.match(id, /^[a-f0-9-]{36}$/u);
const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT || 'playwright');
const api = '/api/platform/v1';
const callbackPath = '/api/auth/momo-oidc/callback/';
const sessionCookie = '__Secure-better-auth.session_token';
assert.notEqual(callbackPaths.alpha, callbackPaths.beta);
for (const path of Object.values(callbackPaths)) assert.match(path, /^\/api\/auth\/momo-oidc\/callback\/[a-f0-9-]{36}$/u);
const originSet = new Set([consoleOrigin, issuerOrigin, handoffOrigin, runtimeOrigin]);
const browser = await chromium.launch({ headless: true, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined,
  args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP localhost 127.0.0.1'] });
let quitting = false;
function stop() { if (!quitting) { quitting = true; void browser.close(); } }
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.once('disconnect', stop);
const pending = new Map();
let next = 0;
process.on('message', ({ id, value, failed }) => {
  const callback = pending.get(id);
  if (callback) callback(failed, value);
});
function control(action, kind) {
  return new Promise((resolve, reject) => {
    const id = ++next;
    const deadline = setTimeout(() => { pending.delete(id); reject(new Error('Fixture control timed out')); }, 10_000);
    pending.set(id, (error, value) => {
      pending.delete(id);
      clearTimeout(deadline);
      if (error) reject(new Error('Fixture control failed'));
      else resolve(value);
    });
    process.send({ type: 'fixture-control', id, action, kind });
  });
}
let stage = 'initializing';
const checks = [];
let rejectedEgress = 0;
let pageErrors = 0;
function check(name) { stage = name; process.send({ type: 'stage', stage }); }
function pass(result = {}) { checks.push({ name: stage, ...result }); }
const visible = locator => locator.waitFor({ state: 'visible', timeout: 10_000 });
async function pageFor() {
  const context = await browser.newContext({ viewport: { width: 1240, height: 800 }, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  await context.route('**/*', route => {
    let target;
    try { target = new URL(route.request().url()); } catch {}
    if (target && originSet.has(target.origin)) return route.continue();
    rejectedEgress++;
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', () => { pageErrors++; });
  return { context, page };
}
async function otp(page, email, kind) {
  await page.goto(`${consoleOrigin}/login`);
  const emailInput = page.locator('#email');
  const send = page.getByRole('button', { name: '获取验证码', exact: true });
  await visible(send);
  for (let attempt = 0; attempt < 3; attempt++) {
    await emailInput.fill('');
    await emailInput.fill(email);
    if (await send.isEnabled()) break;
    await send.evaluate((_, timeout) => new Promise(resolve => setTimeout(resolve, timeout)), 100);
  }
  await send.click();
  const input = page.locator('#otp');
  await visible(input);
  const code = await control('otp', kind);
  assert.equal(typeof code, 'string');
  assert.equal(code.length, 8);
  await input.fill(code);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(url => url.origin === consoleOrigin && url.pathname !== '/login');
}
async function selectOrganization(context, organization) {
  await context.addCookies([{ name: 'momo-organization', value: organizationIds[organization], url: consoleOrigin, sameSite: 'Lax' }]);
}
async function enterpriseButton(page, organization = 'alpha') {
  const form = page.locator('#oidc-sign-in');
  if (!await form.isVisible()) await page.getByRole('button', { name: '使用企业账号登录', exact: true }).click();
  await form.locator('#oidc-organization').fill(organizationIds[organization]);
  return form.getByRole('button', { name: '继续企业登录', exact: true });
}
async function logout(page) {
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await page.waitForURL(url => url.origin === consoleOrigin && url.pathname === '/login');
}
function nextCallback(page, organization = 'alpha') {
  return page.waitForResponse(reply => {
    const url = new URL(reply.url());
    return url.origin === consoleOrigin && url.pathname === callbackPaths[organization];
  });
}
function setCookies(reply) {
  return reply.headersArray().then(headers => headers.filter(row => row.name.toLowerCase() === 'set-cookie').map(row => row.value));
}
const isBinder = value => value.startsWith('momo_oidc_');
const has = (value, attribute) => new RegExp(`;\\s*${attribute}(?:;|$)`, 'i').test(value);
function assertBinder(value, maxAge) {
  assert.ok(has(value, 'Secure') && has(value, 'HttpOnly') && has(value, 'SameSite=Lax') &&
    has(value, `Max-Age=${maxAge}`) && has(value, `Path=${callbackPath.slice(0, -1)}`) && !/;\s*Domain=/i.test(value));
}
function nextStart(page) {
  return page.waitForResponse(reply => reply.request().method() === 'POST' &&
    new URL(reply.url()).origin === consoleOrigin && new URL(reply.url()).pathname === '/api/auth/momo-oidc/start');
}
async function inspectCallback(reply, expectedPath, login) {
  assert.equal(reply.status(), 303);
  const callbackRequest = reply.request();
  const requestHeaders = await callbackRequest.allHeaders();
  assert.equal(requestHeaders['sec-fetch-site'], 'cross-site');
  assert.equal(requestHeaders['sec-fetch-mode'], 'navigate');
  assert.ok((requestHeaders.cookie ?? '').includes('momo_oidc_'));
  const headers = await reply.allHeaders();
  assert.equal(headers['set-auth-token'], undefined);
  assert.equal(headers['referrer-policy'], 'no-referrer');
  const location = new URL(headers.location);
  assert.equal(location.origin, consoleOrigin);
  assert.equal(location.pathname, expectedPath);
  assert.equal([...location.searchParams.keys()].some(key => ['code', 'state', 'iss', 'error_description'].includes(key)), false);
  const cookies = await setCookies(reply);
  const removed = cookies.filter(isBinder);
  assert.equal(removed.length, 1);
  assertBinder(removed[0], 0);
  const issued = cookies.filter(value => value.startsWith(`${sessionCookie}=`));
  assert.equal(issued.length, login ? 1 : 0);
  if (login) assert.ok(has(issued[0], 'Secure') && has(issued[0], 'HttpOnly') && has(issued[0], 'SameSite=Lax') && !/;\s*Domain=/i.test(issued[0]));
  return { callbackStatus: reply.status(), cookieHeaders: cookies.length, secureCookies: true, site: requestHeaders['sec-fetch-site'], nativeBearer: false };
}
async function session(context) {
  return context.request.get(`${consoleOrigin}${api}/session`, { maxRedirects: 0 });
}
async function copiedSessionCookie(context) {
  const cookie = (await context.cookies(consoleOrigin)).find(item => item.name === sessionCookie);
  assert.ok(cookie?.httpOnly && cookie.secure);
  return cookie;
}
async function connect(page) {
  await page.goto(`${runtimeOrigin}/api/auth/hosted/start`);
  await page.waitForURL(url => url.origin === consoleOrigin && url.pathname === '/connect');
  const requestId = new URL(page.url()).searchParams.get('request');
  assert.match(requestId ?? '', /^[a-f0-9-]{36}$/u);
  return requestId;
}
async function quiet(page) {
  await page.evaluate(() => {
    window.oidcStream = new EventSource('/events');
    window.oidcStreamOpened = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { window.oidcStream.close(); reject(new Error('Quiet stream did not open')); }, 5000);
      window.oidcStream.onopen = () => { clearTimeout(timer); resolve(); };
    });
    window.oidcStreamClosed = new Promise(resolve => {
      window.oidcStream.onerror = () => { window.oidcStream.close(); resolve(Date.now()); };
    });
    return window.oidcStreamOpened;
  });
}

let passed = false;
try {
  const owner = await pageFor(), member = await pageFor(), betaMember = await pageFor();
  check('owner-activates-two-providers');
  await otp(owner.page, ownerEmail, 'owner');
  for (const [org, label] of [['alpha', 'Fixture Alpha IdP'], ['beta', 'Fixture Beta IdP']]) {
    await selectOrganization(owner.context, org);
    await owner.page.goto(`${consoleOrigin}/settings?section=oidc`);
    await visible(owner.page.getByText(label, { exact: true }));
    await owner.page.getByRole('button', { name: '启用企业登录', exact: true }).click();
    await visible(owner.page.getByText('已启用组织企业登录。', { exact: true }));
  }
  pass({ distinctProviders: true });

  check('member-links');
  await otp(member.page, memberEmail, 'member');
  let linked;
  for (const org of ['alpha', 'beta']) {
    await selectOrganization(member.context, org);
    await member.page.goto(`${consoleOrigin}/settings?section=oidc`);
    const linkCallback = nextCallback(member.page, org);
    const startPromise = nextStart(member.page);
    await member.page.getByRole('button', { name: '关联企业账号', exact: true }).click();
    const start = await startPromise;
    assert.equal(start.status(), 200);
    const issued = (await setCookies(start)).filter(isBinder);
    assert.equal(issued.length, 1);
    assertBinder(issued[0], 300);
    linked = await inspectCallback(await linkCallback, '/settings', false);
    await visible(member.page.getByText('已关联', { exact: true }));
    assert.equal((await (await session(member.context)).json()).oidc, undefined);
  }
  await logout(member.page);
  pass({ ...linked, providersLinked: 2 });

  check('cancel-denies');
  const beforeCancel = await control('issuer-counts');
  await control('cancel');
  const canceledCallback = nextCallback(member.page);
  await (await enterpriseButton(member.page)).click();
  const canceled = await inspectCallback(await canceledCallback, '/login', false);
  await visible(member.page.getByText('企业登录未完成，请重试或使用邮箱验证码登录。', { exact: true }));
  assert.equal(await member.page.getByText(/Fixture denial/).count(), 0);
  assert.equal((await control('issuer-counts')).alpha.token, beforeCancel.alpha.token);
  assert.equal(await control('oidc-session-count'), 0);
  pass({ ...canceled, tokenExchanges: 0 });

  check('expired-flow-denies-without-exchange');
  const beforeExpiry = await control('issuer-counts');
  assert.equal(await control('expire-alpha-flow'), true);
  const expired = nextCallback(member.page);
  await (await enterpriseButton(member.page)).click();
  const expiredReply = await expired;
  assert.equal(expiredReply.status(), 400);
  assert.equal((await expiredReply.json()).code, 'oidc_invalid_callback');
  assert.ok(((await expiredReply.request().allHeaders()).cookie ?? '').includes('momo_oidc_'));
  assert.equal((await setCookies(expiredReply)).some(cookie => cookie.startsWith(`${sessionCookie}=`)), false);
  assert.equal((await control('issuer-counts')).alpha.token, beforeExpiry.alpha.token);
  assert.equal((await session(member.context)).status(), 401);
  assert.equal(await control('oidc-session-count'), 0);
  await member.page.goto(`${consoleOrigin}/login`);
  await visible(member.page.locator('#email'));
  assert.equal(await control('advance-start-budget-clock'), true);
  pass({ callbackStatus: expiredReply.status(), tokenExchanges: 0, otpAvailable: true });

  check('scoped-login');
  const login = nextCallback(member.page);
  await (await enterpriseButton(member.page)).click();
  const signedIn = await inspectCallback(await login, '/workspaces', true);
  await member.page.waitForURL(url => url.origin === consoleOrigin && url.pathname === '/workspaces');
  await visible(member.page.getByRole('cell', { name: 'Alpha acceptance workspace', exact: true }));
  const scoped = await (await session(member.context)).json();
  assert.deepEqual(scoped.oidc, { organizationId: organizationIds.alpha });
  assert.equal(scoped.organizations.length, 1);
  assert.equal(scoped.organizations[0].role, 'member');
  assert.equal(await member.page.getByText('Beta unrelated workspace', { exact: true }).count(), 0);
  assert.equal(await member.page.getByRole('link', { name: '账单', exact: true }).count(), 0);
  assert.equal(await member.page.getByRole('button', { name: '登记工作区', exact: true }).count(), 0);
  assert.equal((await member.context.request.get(`${consoleOrigin}${api}/workspaces?organizationId=${organizationIds.beta}`)).status(), 404);
  assert.equal((await member.context.request.get(`${consoleOrigin}/api/auth/get-session`)).status(), 403);
  assert.equal((await member.context.request.get(`${runtimeOrigin}/private`)).status(), 401);
  assert.equal(await control('oidc-session-count'), 1);
  const email = member.page.getByText(memberEmail, { exact: true });
  await member.page.screenshot({ path: join(evidenceDirectory, 'scoped-workspaces.png'), mask: [email] });
  pass(signedIn);

  check('separate-beta-issuer-and-tenant');
  const beforeBeta = await control('issuer-counts');
  await betaMember.page.goto(`${consoleOrigin}/login`);
  const betaLogin = nextCallback(betaMember.page, 'beta');
  await (await enterpriseButton(betaMember.page, 'beta')).click();
  const betaSignedIn = await inspectCallback(await betaLogin, '/workspaces', true);
  await visible(betaMember.page.getByRole('cell', { name: 'Beta unrelated workspace', exact: true }));
  const betaScope = await (await session(betaMember.context)).json();
  assert.equal(betaScope.user.id, scoped.user.id);
  assert.deepEqual(betaScope.oidc, { organizationId: organizationIds.beta });
  assert.deepEqual(betaScope.organizations.map(({ id }) => id), [organizationIds.beta]);
  assert.equal(await betaMember.page.getByText('Alpha acceptance workspace', { exact: true }).count(), 0);
  assert.equal((await betaMember.context.request.get(`${consoleOrigin}${api}/workspaces?organizationId=${organizationIds.alpha}`)).status(), 404);
  const afterBeta = await control('issuer-counts');
  assert.equal(afterBeta.beta.token - beforeBeta.beta.token, 1);
  assert.deepEqual(afterBeta.alpha, beforeBeta.alpha);
  assert.equal(await control('oidc-session-count'), 2);
  pass({ ...betaSignedIn, sameUserDifferentScope: true, betaTokenExchanges: 1, alphaTokenExchanges: 0 });

  check('explicit-workspace-authorization');
  await connect(member.page);
  await visible(member.page.getByText('没有工作区访问权限', { exact: true }));
  assert.equal(await member.page.getByRole('button', { name: '批准连接', exact: true }).count(), 0);
  assert.equal((await member.context.request.get(`${runtimeOrigin}/private`)).status(), 401);
  await control('workspace-grant');
  await connect(member.page);
  const approve = member.page.getByRole('button', { name: '批准连接', exact: true });
  await visible(approve);
  await member.page.screenshot({ path: join(evidenceDirectory, 'explicit-workspace-approval.png'), mask: [email] });
  await approve.click();
  await member.page.waitForURL(url => url.origin === runtimeOrigin && url.pathname === '/');
  const identity = await member.context.request.get(`${runtimeOrigin}/private`);
  assert.equal(identity.status(), 200);
  assert.deepEqual(await identity.json(), { scopes: ['client'] });
  const turn = await member.context.request.post(`${runtimeOrigin}/fixture-turn`, { headers: { origin: runtimeOrigin }, data: {}, timeout: 45_000 });
  const receipt = await turn.json();
  if (turn.status() !== 200 || !receipt.settled || !receipt.replied) {
    checks.push({ name: 'fixture-turn-response', status: turn.status(),
      ...(['create-bot', 'submit-turn', 'wait-turn'].includes(receipt.step) ? { step: receipt.step } : {}),
      ...(receipt.accepted === true ? { accepted: true, settled: receipt.settled === true, replied: receipt.replied === true, engineInvoked: receipt.engineInvoked === true } : {}),
      ...(['needs-user', 'timed-out', 'settled', 'stalled', 'failed'].includes(receipt.wait) ? { wait: receipt.wait } : {}),
    });
  }
  assert.equal(turn.status(), 200);
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.engineInvoked, true);
  assert.equal(receipt.settled && receipt.replied, true);
  pass({ ...receipt, role: 'member', runtimeStatus: identity.status() });

  check('console-logout-is-independent');
  const staleCookie = await copiedSessionCookie(member.context);
  const nextReview = await connect(member.page);
  const beforeLogout = await control('issuer-counts');
  await logout(member.page);
  assert.equal((await session(member.context)).status(), 401);
  assert.equal((await member.context.cookies(consoleOrigin)).some(cookie => cookie.name === staleCookie.name), false);
  assert.equal(await control('oidc-session-count'), 1);
  assert.deepEqual(await control('issuer-counts'), beforeLogout);
  const copied = await pageFor();
  await copied.context.addCookies([staleCookie]);
  assert.equal((await session(copied.context)).status(), 401);
  assert.equal((await copied.context.request.get(`${consoleOrigin}${api}/hosted-connect/${nextReview}`)).status(), 401);
  await copied.context.close();
  assert.equal((await member.context.request.get(`${runtimeOrigin}/private`)).status(), 200);
  assert.equal((await session(owner.context)).status(), 200);
  assert.equal((await session(betaMember.context)).status(), 200);
  pass({ console: 401, workspace: 200, oldApprovals: 401, issuerRequests: 0 });

  check('member-removal-closes-quiet-stream');
  const relogin = nextCallback(member.page);
  await (await enterpriseButton(member.page)).click();
  await inspectCallback(await relogin, '/workspaces', true);
  await member.page.waitForURL(url => url.pathname === '/workspaces');
  const streamPage = await member.context.newPage();
  await streamPage.goto(`${runtimeOrigin}/private`);
  await quiet(streamPage);
  const started = Date.now();
  const removed = await owner.context.request.delete(`${consoleOrigin}${api}/organizations/${organizationIds.alpha}/members/${scoped.user.id}`, { headers: { origin: consoleOrigin } });
  assert.equal(removed.status(), 204);
  assert.equal((await session(member.context)).status(), 401);
  const closed = await streamPage.evaluate(() => Promise.race([window.oidcStreamClosed,
    new Promise(resolve => setTimeout(() => resolve(-1), 15_000))]));
  assert.ok(closed >= started && closed - started <= 15_000);
  assert.equal((await member.context.request.get(`${runtimeOrigin}/private`)).status(), 401);
  await streamPage.close();
  assert.equal(await control('oidc-session-count'), 1);
  assert.equal((await session(owner.context)).status(), 200);
  assert.deepEqual((await (await session(betaMember.context)).json()).oidc, { organizationId: organizationIds.beta });
  const fresh = await pageFor();
  await otp(fresh.page, memberEmail, 'member');
  const remaining = await (await session(fresh.context)).json();
  assert.deepEqual(remaining.organizations.map(item => item.id), [organizationIds.beta]);
  pass({ removal: removed.status(), console: 401, workspace: 401, quietSseClosedMs: closed - started, otherOrganizationIntact: true });

  check('complete');
  assert.equal(pageErrors, 0);
  assert.equal(rejectedEgress, 0);
  pass({ pageErrors, rejectedEgress });
  passed = true;
} catch (error) {
  const code = typeof error?.code === 'string' && /^ERR_[A-Z_]{1,50}$/u.test(error.code) ? error.code : undefined;
  const location = String(error?.stack ?? '').match(/oidc-browser-qa\.mjs:([1-9][0-9]*):[1-9][0-9]*/u)?.[1];
  checks.push({ name: stage, failed: true, errorKind: error?.name === 'TimeoutError' ? 'timeout' : (code ?? 'check_failed'), ...(location ? { line: Number(location) } : {}) });
} finally {
  await browser.close();
  await writeFile(join(evidenceDirectory, 'browser-checks.json'), JSON.stringify({ passed, checks }, null, 2), { mode: 0o600 });
  if (process.connected) process.send({ type: 'done', passed, stage }, () => process.disconnect());
}
