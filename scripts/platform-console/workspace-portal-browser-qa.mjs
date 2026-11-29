import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

const manifest = resolve(process.argv[2] ?? '');
const fixture = JSON.parse(await readFile(manifest, 'utf8'));
assert.equal(fixture.fixtureKind, 'momo-platform-console');
const { consoleOrigin: origin, platformOrigin, mailboxUrl, evidence, portal } = fixture;
assert.ok(portal && isAbsolute(evidence));
assert.equal(manifest, join(evidence, 'fixture.json'));
const { workspace, users, memberId, botId, runtimeOrigin, managerOrigin, targetId } = portal;
function loopback(value, protocol, hostname, path) {
  const url = new URL(value);
  assert.ok(url.protocol === protocol && url.hostname === hostname && url.port && !(url.username + url.password + url.search + url.hash));
  assert.match(url.pathname, path);
}
loopback(origin, 'http:', '127.0.0.1', /^\/$/u);
loopback(platformOrigin, 'http:', '127.0.0.1', /^\/$/u);
loopback(mailboxUrl, 'http:', '127.0.0.1', /^\/mailbox\/[a-f0-9]{48}$/u);
loopback(runtimeOrigin, 'https:', 'localhost', /^\/$/u);
loopback(managerOrigin, 'https:', 'localhost', /^\/$/u);
for (const id of [workspace.id, workspace.organizationId, memberId]) assert.match(id, /^[a-f0-9-]{36}$/u);
for (const [role, email] of Object.entries(users)) assert.equal(email, `portal-${role}@example.test`);
assert.equal(workspace.slug, 'portal-fixture-alpha');
assert.equal(botId, 'portal-fixture-bot');
assert.equal(targetId, 'fixture-target');
const peopleEntry = `/people?${new URLSearchParams({ workspace: workspace.slug })}`;
const slackEntry = `/slack?${new URLSearchParams({ workspace: workspace.slug, bot: botId })}`;
const membersPage = `/workspaces/${workspace.id}/members`;
const slackPage = `/workspaces/${workspace.id}/slack/${botId}`;
const api = '/api/platform/v1';
const allowed = new Set([origin, runtimeOrigin, managerOrigin]);
const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined });
const checks = [], browserErrors = [];
const wait = locator => locator.waitFor({ state: 'visible' });
const check = name => { checks.push(name); process.stdout.write(`PASS ${name}\n`); };
let stage = 'launch';
async function newPage(role) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 } });
  context.setDefaultTimeout(12_000);
  await context.route('**/*', route => allowed.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  const page = await context.newPage();
  page.on('pageerror', error => browserErrors.push({ role, stage, error: error.message }));
  return page;
}
async function signIn(page, role, next, arrive = next) {
  await page.goto(`${origin}${next}`);
  await page.waitForURL(url => url.pathname === '/login' && url.searchParams.get('next') === next);
  await page.getByRole('textbox', { name: '邮箱' }).fill(users[role]);
  await page.getByRole('button', { name: '获取验证码', exact: true }).click();
  const input = page.getByRole('textbox', { name: '邮箱验证码' });
  await wait(input);
  const messages = await (await fetch(mailboxUrl, { signal: AbortSignal.timeout(5_000), redirect: 'error' })).json();
  const otp = messages.filter(row => row.to === users[role] && row.subject.includes('验证码')).at(-1)?.text.match(/\b\d{8}\b/u)?.[0];
  assert.ok(otp);
  await input.fill(otp);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(`${origin}${arrive}`);
}
const request = (page, path, method = 'GET') => page.evaluate(async ({ path, method }) => {
  const response = await fetch(path, { method });
  return { status: response.status, cache: response.headers.get('cache-control'), referrer: response.headers.get('referrer-policy') };
}, { path, method });

try {
  const [member, owner, other, operator] = await Promise.all(Object.keys(users).map(newPage));
  stage = 'bound member login and strict public paths';
  const invalid = await member.goto(`${origin}${peopleEntry}&workspace=portal-fixture-alpha`);
  assert.equal(invalid?.status(), 404);
  assert.equal(new URL(member.url()).pathname, '/people');
  await signIn(member, 'member', peopleEntry, membersPage);
  await wait(member.getByRole('heading', { name: '工作区成员', exact: true }));
  await wait(member.getByRole('cell', { name: users.member, exact: true }));
  assert.deepEqual(await request(member, `${api}${membersPage}`), { status: 200, cache: 'private, no-store', referrer: 'no-referrer' });
  check('email sign-in returns to the legacy People link and opens its authoritative member list');

  stage = 'copied link denies outside organizations and preserves current authority';
  await signIn(other, 'other', peopleEntry);
  await wait(other.getByText('工作区不可访问', { exact: true }));
  assert.equal(await other.getByText(users.member, { exact: true }).count(), 0);
  await other.goto(`${origin}${slackEntry}`);
  await wait(other.getByText('工作区不可访问', { exact: true }));
  await signIn(owner, 'owner', '/workspaces');
  await owner.goto(`${origin}${slackEntry}`);
  await wait(owner.getByText('工作区不可访问', { exact: true }));
  check('copied People and Slack links do not reveal another tenant; an owner without a workspace role cannot open Slack');

  stage = 'explicit Slack sign-in and runtime grant';
  await member.goto(`${origin}${slackEntry}`);
  await wait(member.getByText('请先登录此工作区', { exact: true }));
  const entry = member.getByRole('link', { name: '登录工作区（新窗口）' });
  assert.equal(await entry.getAttribute('href'), `${runtimeOrigin}/api/auth/hosted/start`);
  assert.equal(await entry.getAttribute('referrerpolicy'), 'no-referrer');
  const opened = member.waitForEvent('popup');
  await entry.click();
  const hosted = await opened;
  await hosted.waitForURL(url => url.origin === origin && url.pathname === '/connect');
  await wait(hosted.getByText(users.member, { exact: true }));
  await hosted.getByRole('button', { name: '批准连接', exact: true }).click();
  await wait(hosted.getByText('Fixture workspace signed in', { exact: true }));
  await hosted.close();
  await member.getByRole('button', { name: '刷新', exact: true }).click();
  await member.waitForURL(`${origin}${slackPage}`);
  await wait(member.getByText('未配置', { exact: true }));
  assert.equal(await member.getByRole('button', { name: '打开 Slack 管理', exact: true }).count(), 0);
  assert.equal((await request(member, `${api}/portal/slack?workspace=${workspace.slug}&bot=hidden-fixture-bot`)).status, 404);
  check('Slack prompts for separate workspace sign-in and shows truthful unconfigured state after the fixture grants access');

  stage = 'setup request and approved external destination';
  await member.getByRole('button', { name: '申请配置', exact: true }).click();
  await wait(member.getByText('已申请配置', { exact: true }));
  assert.equal(await member.getByRole('button', { name: '打开 Slack 管理', exact: true }).count(), 0);
  await signIn(operator, 'operator', '/operations/slack');
  await wait(operator.getByText(botId, { exact: true }));
  await operator.getByRole('button', { name: `处理 ${workspace.name} 的 ${botId}` }).click();
  const dialog = operator.getByRole('dialog');
  await dialog.getByRole('combobox', { name: '获准的管理入口' }).click();
  await operator.getByRole('option', { name: targetId, exact: true }).click();
  await dialog.getByRole('button', { name: '保存记录', exact: true }).click();
  await wait(operator.getByText('Slack 管理状态已保存', { exact: true }));
  await member.getByRole('button', { name: '刷新状态', exact: true }).click();
  await wait(member.getByText('运营已配置入口', { exact: true }));
  await member.setViewportSize({ width: 390, height: 844 });
  assert.equal(await member.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await member.screenshot({ path: join(evidence, 'workspace-slack-mobile.png'), fullPage: true });
  const target = `${managerOrigin}/management/start?${new URLSearchParams({ workspace: workspace.slug, bot: botId })}`;
  const arriving = member.waitForResponse(response => response.url() === target);
  await member.getByRole('button', { name: '打开 Slack 管理', exact: true }).click();
  assert.equal((await arriving).status(), 401);
  await wait(member.getByText('Sign in to the fixture management service', { exact: true }));
  check('a real setup request is recorded; the external destination receives only scoped identifiers and requires its own sign-in');

  stage = 'workspace access revocation';
  await member.goto(`${origin}${membersPage}`);
  await wait(member.getByRole('cell', { name: users.member, exact: true }));
  const remove = await request(owner, `${api}/organizations/${workspace.organizationId}/members/${memberId}`, 'DELETE');
  assert.equal(remove.status, 204);
  await member.reload();
  await wait(member.getByText('工作区不可访问', { exact: true }));
  assert.equal(await member.getByRole('cell', { name: users.member, exact: true }).count(), 0);
  await member.goto(`${origin}${slackPage}`);
  await wait(member.getByText('工作区不可访问', { exact: true }));
  assert.equal(await member.getByRole('button', { name: '打开 Slack 管理', exact: true }).count(), 0);
  assert.deepEqual(browserErrors, []);
  check('revoking membership through the platform clears the already-open member list and disables the Slack continuation');
  await writeFile(join(evidence, 'workspace-portal-browser-qa.json'), `${JSON.stringify({ passed: true, checks, browserErrors }, null, 2)}\n`, { mode: 0o600 });
} catch (error) {
  await writeFile(join(evidence, 'workspace-portal-browser-qa.json'), `${JSON.stringify({ passed: false, stage, checks, browserErrors, error: error.message }, null, 2)}\n`, { mode: 0o600 });
  throw error;
} finally { await browser.close(); }
