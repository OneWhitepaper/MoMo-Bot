import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const fixture = JSON.parse(await readFile(process.argv[2], 'utf8'));
assert.equal(fixture.fixtureKind, 'momo-platform-console');
assert.ok(fixture.software, 'Use the opt-in software control-plane fixture');
for (const value of [fixture.consoleOrigin, fixture.platformOrigin, fixture.mailboxUrl]) {
  const url = new URL(value);
  assert.ok(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && !url.username && !url.password);
}
assert.match(new URL(fixture.mailboxUrl).pathname, /^\/mailbox\/[a-f0-9]{48}$/u);
const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined });
const { consoleOrigin: origin, mailboxUrl, evidence: directory, software: { users, alpha, beta, operatorId } } = fixture;
const pagePath = '/operations/software-plans';
const base = `${origin}/api/platform/v1/operations/software`;
const grantPath = `${base}/workspaces/${alpha.workspaceId}/grant`;
const historyPath = `${grantPath}s`;
const label = '验证工作区套餐';
const safeErrors = [];
const checks = [];
let stage = 'browser startup';
const check = name => { checks.push(name); console.log(`PASS ${name}`); };
const wait = locator => locator.waitFor({ state: 'visible' });
async function signIn(role, next) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light' });
  context.setDefaultTimeout(12_000);
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.on('pageerror', error => safeErrors.push({ role, stage, message: error.message }));
  await page.goto(`${origin}${next}`);
  await page.waitForURL(url => url.pathname === '/login');
  await page.getByRole('textbox', { name: '邮箱' }).fill(users[role]);
  await page.getByRole('button', { name: '获取验证码', exact: true }).click();
  const input = page.getByRole('textbox', { name: '邮箱验证码' });
  await wait(input);
  const mail = (await (await fetch(mailboxUrl, { signal: AbortSignal.timeout(5_000) })).json()).filter(row => row.to === users[role] && row.subject.includes('验证码')).at(-1);
  const otp = mail?.text.match(/\b\d{8}\b/u)?.[0];
  assert.ok(otp, 'OTP is delivered to the disposable mailbox');
  await input.fill(otp);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(`${origin}${next}`);
  return page;
}
const get = (page, url) => page.evaluate(async endpoint => {
  const response = await fetch(endpoint);
  return { status: response.status, body: await response.json() };
}, url);
try {
  stage = 'operator authorization';
  const operator = await signIn('operator', pagePath);
  const heading = operator.getByRole('heading', { name: '套餐版本', exact: true });
  await wait(heading);
  assert.equal(await operator.getByRole('link', { name: '软件套餐', exact: true }).count(), 1);
  const owner = await signIn('owner', '/settings');
  const other = await signIn('other', '/settings');
  assert.equal(await owner.getByRole('link', { name: '软件套餐', exact: true }).count(), 0);
  const denied = await owner.goto(`${origin}${pagePath}`);
  assert.equal(denied?.status(), 403);
  assert.equal((await get(owner, `${base}/plans`)).status, 403);
  await owner.goto(`${origin}/settings`);
  await wait(owner.getByRole('heading', { name: '组织软件权益' }));
  await wait(other.getByRole('heading', { name: '组织软件权益' }));
  check('OTP with production Nuxt SSR and tenant/operator route separation');

  stage = 'organization deep link';
  await operator.goto(`${origin}${pagePath}?organizationId=${alpha.organizationId}&organizationId=${beta.organizationId}`);
  assert.equal(await operator.getByRole('textbox', { name: '组织 ID' }).inputValue(), '');
  assert.equal(await operator.getByRole('button', { name: '查看工作区权益' }).count(), 0);
  await operator.goto(`${origin}${pagePath}?organizationId=${alpha.organizationId}`);
  assert.equal(await operator.getByRole('textbox', { name: '组织 ID' }).inputValue(), alpha.organizationId);
  await wait(operator.getByText(alpha.name, { exact: true }));
  assert.equal(await operator.getByText(beta.name, { exact: true }).count(), 0);
  assert.equal(await operator.getByRole('heading', { name: `${alpha.name}：软件权益` }).count(), 0);
  await operator.goto(`${origin}${pagePath}`);
  check('one validated organization deep link loads its workspaces and does not choose a grant target');

  stage = 'plan catalog';
  await operator.getByRole('textbox', { name: '套餐标识' }).fill('workspace-browser');
  await operator.getByRole('textbox', { name: '套餐名称' }).fill(label);
  await operator.getByRole('checkbox', { name: '工作区品牌' }).check();
  await operator.getByRole('checkbox', { name: '月度预算' }).check();
  await operator.getByRole('button', { name: '创建首个版本' }).click();
  await wait(operator.getByRole('heading', { name: `${label} · v1` }));
  await wait(operator.getByText(/套餐版本已保存/u));
  await operator.getByRole('textbox', { name: '组织 ID' }).fill(alpha.organizationId);
  await operator.getByRole('button', { name: '查找工作区' }).click();
  await operator.getByRole('button', { name: '查看工作区权益' }).click();
  await wait(operator.getByRole('heading', { name: `${alpha.name}：软件权益` }));
  await wait(operator.getByText(/当前没有生效的套餐发放记录/u));
  check('immutable plan catalog and operator selects the workspace by organization');

  stage = 'lost committed grant reply and exact retry';
  const writes = [];
  let firstResult;
  await operator.route(grantPath, async route => {
    writes.push(route.request().postData());
    if (writes.length !== 1) { await route.continue(); return; }
    const result = await route.fetch({ maxRetries: 0 });
    firstResult = { status: result.status(), body: await result.json() };
    await route.abort();
  });
  await operator.locator('input[name=expires-at]').fill(new Date(Date.now() + 86_400_000).toISOString().slice(0, 16));
  await operator.getByRole('button', { name: '发放权益', exact: true }).click();
  await wait(operator.getByText(/结果尚未确认/u));
  assert.equal(firstResult?.status, 200);
  assert.equal(firstResult.body.revision, 1);
  assert.equal(firstResult.body.grant.workspaceId, alpha.workspaceId);
  assert.equal(writes.length, 1);
  await operator.reload();
  await wait(operator.getByText('有一项请求待确认'));
  await operator.getByRole('button', { name: '重试原请求' }).click();
  await wait(operator.getByText(/权益已发放 · 工作区权益版本 1/u));
  assert.equal(writes.length, 2);
  assert.equal(writes[1], writes[0]);
  const recorded = await get(operator, historyPath);
  assert.deepEqual(recorded.body.items.map(item => item.id), [firstResult.body.grant.id]);
  check('committed reply lost; reload and repeat exact operation, one receipt and grant');

  stage = 'tenant feature views';
  await owner.reload();
  const tenantPanel = owner.getByRole('region', { name: '组织软件权益' });
  await wait(tenantPanel.getByText(label, { exact: false }));
  await wait(tenantPanel.getByText('工作区品牌', { exact: true }));
  await wait(tenantPanel.getByText('当前成员：1'));
  await tenantPanel.getByRole('button', { name: '查看授权记录' }).click();
  await wait(tenantPanel.getByRole('heading', { name: '授权记录' }));
  assert.ok(!(await tenantPanel.innerText()).includes(operatorId));
  const otherPanel = other.getByRole('region', { name: '组织软件权益' });
  await wait(otherPanel.getByRole('heading', { name: beta.name }));
  assert.equal(await otherPanel.getByText(label, { exact: false }).count(), 0);
  assert.equal((await get(other, `${origin}/api/platform/v1/organizations/${alpha.organizationId}/software-entitlements`)).status, 404);
  check('effective features, observed seat count and redacted history stay scoped to their organization');

  stage = 'revocation dialog and refreshed tenant history';
  await operator.getByRole('textbox', { name: '组织 ID' }).fill(alpha.organizationId);
  await operator.getByRole('button', { name: '查找工作区' }).click();
  await operator.getByRole('button', { name: '查看工作区权益' }).click();
  await operator.getByRole('button', { name: '撤销当前权益' }).click();
  const dialog = operator.getByRole('dialog', { name: '撤销软件权益' });
  await wait(dialog.getByText(`确认撤销「${alpha.name}」的「${label}」v1？`));
  await dialog.getByRole('button', { name: '确认撤销' }).click();
  await wait(operator.getByText(/撤销请求已完成 · 工作区权益版本 2/u));
  await owner.reload();
  await wait(tenantPanel.getByText('当前没有生效的软件权益。'));
  await wait(tenantPanel.getByText('已撤销', { exact: true }));
  check('explicit, scoped operator revocation appears in tenant history');

  stage = 'concurrent plan update and retained draft';
  await operator.getByRole('button', { name: '基于此版本编辑' }).click();
  const labelInput = operator.getByRole('textbox', { name: '套餐名称' });
  const edited = `${label}修订草稿`;
  await labelInput.fill(edited);
  const change = await operator.evaluate(async endpoint => {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: crypto.randomUUID(), planKey: 'workspace-browser', expectedLatestRevision: 1,
        label: '另一并发版本', features: ['branding'], maxGrantDays: 30 }) });
    return response.status;
  }, `${base}/plans`);
  assert.equal(change, 201);
  const saveVersion = operator.getByRole('button', { name: '发布新版本', exact: true });
  await saveVersion.click();
  await wait(operator.getByText(/草稿已保留/u));
  assert.equal(await labelInput.inputValue(), edited);
  assert.equal(await saveVersion.isEnabled(), false);
  await operator.getByRole('listitem').filter({ has: operator.getByRole('heading', { name: '另一并发版本 · v2', exact: true }) }).getByRole('button', { name: '基于此版本编辑' }).click();
  assert.equal(await labelInput.inputValue(), edited);
  await saveVersion.click();
  await wait(operator.getByRole('heading', { name: `${edited} · v3`, exact: true }));
  check('a concurrent plan revision preserves the draft and waits for an explicit rebase and save');

  stage = 'layout and sign-out';
  await operator.setViewportSize({ width: 390, height: 844 });
  await operator.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await operator.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await owner.setViewportSize({ width: 390, height: 844 });
  assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await operator.screenshot({ path: join(directory, 'software-operator-mobile.png'), fullPage: true });
  await owner.screenshot({ path: join(directory, 'software-tenant-mobile.png'), fullPage: true });
  await operator.setViewportSize({ width: 1440, height: 1000 });
  await operator.evaluate(() => sessionStorage.setItem('momo:software-intent:test', '{}'));
  await operator.getByRole('button', { name: '退出登录', exact: true }).click();
  await operator.waitForURL(`${origin}/login`);
  assert.equal(await operator.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('momo:software-intent:'))), false);
  assert.deepEqual(safeErrors, []);
  check('narrow console remains within viewport and sign-out clears pending operation storage');
  await writeFile(join(directory, 'software-plans-browser-evidence.json'), `${JSON.stringify({ passed: true, checks, browserErrors: safeErrors }, null, 2)}\n`, { mode: 0o600 });
} catch (error) {
  await writeFile(join(directory, 'software-plans-browser-evidence.json'), `${JSON.stringify({ passed: false, stage, checks, browserErrors: safeErrors, error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`, { mode: 0o600 });
  throw error;
} finally { await browser.close(); }
