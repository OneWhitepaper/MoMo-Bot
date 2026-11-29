import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const fixture = JSON.parse(await readFile(process.argv[2], 'utf8'));
assert.equal(fixture.fixtureKind, 'momo-platform-console');
assert.ok(fixture.software, 'Run the disposable console fixture with --software-plans');
const { consoleOrigin: origin, mailboxUrl, software: { users, operatorId, alpha, beta } } = fixture;
for (const value of [origin, mailboxUrl]) {
  const url = new URL(value);
  assert.ok(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && !url.username && !url.password);
}
assert.match(new URL(mailboxUrl).pathname, /^\/mailbox\/[a-f0-9]{48}$/u);
const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined });
const auditPage = '/operations/audit';
const api = '/api/platform/v1';
const auditApi = `${api}/operations/audit`;
const alphaScope = `${auditPage}?organizationId=${alpha.organizationId}`;
const betaScope = `${auditPage}?organizationId=${beta.organizationId}`;
const browserErrors = [];
async function signIn(role, path) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  context.setDefaultTimeout(10_000);
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.on('pageerror', error => browserErrors.push(error.message));
  await page.goto(`${origin}${path}`);
  await page.waitForURL(url => url.pathname === '/login');
  await page.getByRole('textbox', { name: '邮箱' }).fill(users[role]);
  await page.getByRole('button', { name: '获取验证码', exact: true }).click();
  const input = page.getByRole('textbox', { name: '邮箱验证码' });
  await input.waitFor();
  const mail = (await (await fetch(mailboxUrl, { signal: AbortSignal.timeout(5_000) })).json()).filter(row => row.to === users[role] && row.subject.includes('验证码')).at(-1);
  const otp = mail?.text.match(/\b\d{8}\b/u)?.[0];
  assert.ok(otp, 'The OTP belongs to a synthetic fixture account');
  await input.fill(otp);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(`${origin}${path}`);
  return page;
}

try {
  const operator = await signIn('operator', '/settings');
  const owner = await signIn('owner', '/settings');
  const created = await operator.evaluate(async path => {
    const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      requestId: crypto.randomUUID(), label: 'Audit Fixture', brand: { name: 'Audit Fixture' },
    }) });
    return { status: response.status, body: await response.json() };
  }, `${api}/operations/brand-templates`);
  assert.equal(created.status, 201);
  const denied = await owner.goto(`${origin}${alphaScope}`);
  assert.equal(denied?.status(), 403, 'Tenant ownership cannot open the operator audit page');
  assert.equal(await owner.evaluate(async path => (await fetch(path)).status, `${auditApi}?organizationId=${alpha.organizationId}`), 403);
  const opened = await operator.goto(`${origin}${alphaScope}`);
  assert.equal(opened?.status(), 200, 'A platform operator can open the organization audit page');
  assert.ok(!(await opened.text()).includes('软件甲方组织'), 'Operator directory/audit records must stay out of SSR HTML');
  const report = operator.getByRole('table', { name: '已记录的运营操作' });
  await report.getByText('创建组织', { exact: true }).waitFor();
  assert.equal(await report.getByText(alpha.organizationId, { exact: true }).count(), 1);
  assert.equal(await report.getByText(beta.organizationId, { exact: true }).count(), 0);
  console.log('PASS OTP, live operator access and tenant denial through the Nitro proxy');

  await operator.goto(`${origin}${betaScope}`);
  await report.getByText(beta.organizationId, { exact: true }).waitFor();
  assert.equal(await report.getByText(alpha.organizationId, { exact: true }).count(), 0);
  await operator.getByRole('button', { name: '平台操作', exact: true }).click();
  await report.getByText('创建品牌模板', { exact: true }).waitFor();
  assert.equal(await report.getByText(operatorId, { exact: true }).count(), 1);
  const template = report.getByRole('link', { name: '查看模板 v1' });
  assert.match(await template.getAttribute('href') ?? '', new RegExp(created.body.templateId, 'u'));
  assert.equal(await report.getByText(beta.organizationId, { exact: true }).count(), 0);
  console.log('PASS organization and platform scopes display only their recorded actions');

  await operator.route(`**${auditApi}?*`, route => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":{"code":"forbidden","message":"需要平台运营权限。"}}' }));
  await operator.getByRole('button', { name: '刷新记录', exact: true }).click();
  await operator.getByText('运营权限已失效', { exact: true }).waitFor();
  assert.equal(await report.count(), 0);
  assert.equal(await operator.getByRole('link', { name: '运营审计', exact: true }).count(), 0);
  console.log('PASS denied fetch removes previously displayed data and operator navigation');

  await operator.unroute(`**${auditApi}?*`);
  await operator.goto(`${origin}${alphaScope}`);
  await report.getByText('创建组织', { exact: true }).waitFor();
  for (const colorScheme of ['light', 'dark']) {
    await operator.emulateMedia({ colorScheme });
    await operator.setViewportSize({ width: 390, height: 844 });
    assert.equal(await operator.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  assert.deepEqual(browserErrors, []);
  console.log('PASS 390px light/dark layouts and no uncaught browser errors');
} finally { await browser.close(); }
