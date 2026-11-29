import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT || 'playwright');

const fixture = JSON.parse(await readFile(process.argv[2], 'utf8'));
assert.equal(fixture.fixtureKind, 'momo-platform-console', 'Only use metadata from the isolated console launcher');
for (const value of [fixture.consoleOrigin, fixture.platformOrigin, fixture.mailboxUrl]) {
  const url = new URL(value);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.protocol, 'http:');
  assert.ok(url.port && !url.username && !url.password);
}
assert.match(new URL(fixture.mailboxUrl).pathname, /^\/mailbox\/[a-f0-9]{48}$/);
const { consoleOrigin: origin, mailboxUrl, evidence } = fixture;
const browser = await chromium.launch({ headless: true, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined });
const owner = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const member = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await owner.newPage();
const memberPage = await member.newPage();
const logs = [];
const checks = [];
for (const current of [page, memberPage]) {
  current.on('pageerror', error => logs.push({ type: 'pageerror', message: error.message }));
  current.on('console', message => { if (['error', 'warning'].includes(message.type())) logs.push({ type: message.type(), message: message.text(), url: message.location().url }); });
}
const unique = Date.now().toString(36);
const ownerEmail = `owner-${unique}@example.test`;
const memberEmail = `member-${unique}@example.test`;
const check = (name) => { checks.push(name); console.log(`PASS ${name}`); };
async function visible(locator) { await locator.waitFor({ state: 'visible', timeout: 10_000 }); }
async function signIn(current, email, invalidFirst = false) {
  await current.getByRole('textbox', { name: '邮箱', exact: false }).fill(email);
  await current.getByRole('button', { name: '获取验证码', exact: true }).click();
  await visible(current.getByRole('textbox', { name: '邮箱验证码' }));
  const messages = await (await fetch(mailboxUrl)).json();
  const otp = messages.filter(mail => mail.to === email && mail.subject.includes('验证码')).at(-1)?.text.match(/\d{8}/)?.[0];
  assert.ok(otp, 'OTP delivered only to fixture mailbox');
  if (invalidFirst) {
    const wrong = `${otp[0] === '0' ? '1' : '0'}${otp.slice(1)}`;
    await current.getByRole('textbox', { name: '邮箱验证码' }).fill(wrong);
    const failed = current.waitForResponse(response => response.url().endsWith('/api/auth/sign-in/email-otp'));
    await current.getByRole('button', { name: '登录', exact: true }).click();
    assert.equal((await failed).status(), 400);
    assert.equal(new URL(current.url()).pathname, '/login');
    await current.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'visible' });
  }
  await current.getByRole('textbox', { name: '邮箱验证码' }).fill(otp);
  await current.getByRole('button', { name: '登录', exact: true }).click();
  await current.waitForURL(url => url.pathname !== '/login');
}
async function createOrg(name) {
  await page.getByRole('button', { name: '创建组织', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: '组织名称' }).fill(name);
  await dialog.getByRole('button', { name: '创建组织', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await visible(page.getByRole('combobox', { name: '当前组织' }).filter({ hasText: name }));
}
try {
  await page.goto(`${origin}/workspaces`);
  await page.waitForURL(url => url.pathname === '/login');
  assert.equal(await page.title(), '登录 · MoMo bot');
  await signIn(page, ownerEmail, true);
  await visible(page.getByRole('heading', { name: '先创建一个组织' }));
  check('protected route redirects to OTP login, rejects incorrect OTP, then returns to workspaces');
  await createOrg('MoMo 隔离验证团队');
  check('organization creation persists and selects organization');
  await page.getByRole('button', { name: '登记工作区', exact: true }).first().click();
  await page.getByRole('textbox', { name: '工作区名称' }).fill('产品验证工作区');
  await page.getByRole('textbox', { name: '工作区标识' }).fill(`product-${unique}`);
  await page.getByRole('dialog').getByRole('button', { name: '登记工作区', exact: true }).click();
  await visible(page.getByRole('cell', { name: '产品验证工作区' }));
  assert.equal(await page.getByRole('cell', { name: '已登记', exact: true }).count(), 1);
  await page.reload();
  await visible(page.getByRole('cell', { name: '产品验证工作区' }));
  check('workspace registration is real and persists across reload, status registered');
  await page.getByRole('link', { name: '成员', exact: true }).click();
  await page.getByRole('button', { name: '邀请成员', exact: true }).click();
  await page.getByRole('textbox', { name: '邮箱' }).fill(memberEmail);
  await page.getByRole('button', { name: '发送邀请', exact: true }).click();
  await visible(page.getByRole('cell', { name: '待接受', exact: true }));
  const inviteMail = (await (await fetch(mailboxUrl)).json()).find(mail => mail.to === memberEmail && mail.subject.includes('组织邀请'));
  const inviteLink = inviteMail.text.match(/http:\/\/[^\s]+/)[0];
  await memberPage.goto(inviteLink);
  await signIn(memberPage, memberEmail);
  await memberPage.getByRole('button', { name: '接受邀请', exact: true }).click();
  await memberPage.waitForURL(`${origin}/members`);
  await visible(memberPage.getByRole('cell').filter({ hasText: `${memberEmail}` }));
  assert.equal(await memberPage.getByRole('button', { name: '邀请成员', exact: true }).count(), 0);
  assert.equal(await memberPage.getByRole('button', { name: /^移除 / }).count(), 0);
  check('invitation email, return-path login, acceptance and member role controls');
  await page.reload();
  await visible(page.getByRole('combobox', { name: `${memberEmail} 的角色` }));
  await page.getByRole('combobox', { name: `${memberEmail} 的角色` }).click();
  await page.getByRole('option', { name: '管理员', exact: true }).click();
  await visible(page.getByRole('combobox', { name: `${memberEmail} 的角色` }).filter({ hasText: '管理员' }));
  await page.reload();
  await visible(page.getByRole('combobox', { name: `${memberEmail} 的角色` }).filter({ hasText: '管理员' }));
  check('owner role change persists across reload');
  await page.screenshot({ path: `${evidence}/members-desktop.png`, fullPage: true });
  await page.getByRole('link', { name: '概览', exact: true }).click();
  await visible(page.getByText('登记了工作区', { exact: true }));
  await visible(page.getByText('模型服务尚未连接', { exact: true }));
  await page.screenshot({ path: `${evidence}/overview-desktop.png`, fullPage: true });
  for (const [route, label] of [['模型服务', '模型服务暂不可用'], ['用量', '模型服务暂不可用'], ['账单', '支付服务尚未开放']]) {
    await page.getByRole('link', { name: route, exact: true }).click();
    await visible(page.getByText(label, { exact: true }));
  }
  assert.equal(await page.getByRole('button', { name: /充值|支付|购买/ }).count(), 0);
  check('model, usage and billing show unavailable data without fake balance or payment buttons');
  const deviceResponse = await owner.request.post(`${origin}/api/platform/v1/installations`, { headers: { origin }, data: { clientInstanceId: `fixture-${unique}`, name: '验证 Mac', platform: 'darwin', appVersion: '0.1.0-test' } });
  assert.equal(deviceResponse.status(), 201);
  await page.getByRole('link', { name: '我的设备', exact: true }).click();
  await visible(page.getByRole('cell', { name: '验证 Mac', exact: true }));
  await page.getByRole('button', { name: '撤销 验证 Mac 的访问', exact: true }).click();
  await visible(page.getByRole('cell', { name: '已撤销', exact: true }));
  check('registered fixture installation displayed and revoked through UI');
  await createOrg('MoMo 第二组织');
  await page.getByRole('link', { name: '工作区', exact: true }).click();
  await visible(page.getByRole('heading', { name: '还没有工作区' }));
  assert.equal(await page.getByRole('cell', { name: '产品验证工作区' }).count(), 0);
  await page.getByRole('combobox', { name: '当前组织' }).click();
  await page.getByRole('option', { name: 'MoMo 隔离验证团队', exact: true }).click();
  await visible(page.getByRole('cell', { name: '产品验证工作区' }));
  check('organization switch isolates and reloads workspace data');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${evidence}/workspaces-mobile.png`, fullPage: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no page-level horizontal overflow');
  const menuButtons = await page.getByRole('button').allTextContents();
  await writeFile(`${evidence}/mobile-buttons.json`, JSON.stringify(menuButtons));
  const toggle = page.getByRole('button', { name: /侧栏|侧边栏|sidebar|navigation/i });
  if (await toggle.count() !== 1) throw new Error(`Unable to identify mobile sidebar toggle: ${JSON.stringify(menuButtons)}`);
  await toggle.click();
  await visible(page.getByRole('link', { name: '模型服务', exact: true }));
  await page.getByRole('link', { name: '模型服务', exact: true }).click();
  await visible(page.getByRole('heading', { name: '模型服务暂不可用' }));
  await page.screenshot({ path: `${evidence}/models-mobile.png`, fullPage: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  check('390px mobile layout, sidebar navigation and table overflow containment');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
  await page.screenshot({ path: `${evidence}/models-dark.png`, fullPage: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  check('dark appearance renders the real model-service state');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.getByRole('link', { name: '成员', exact: true }).click();
  const withdrawnEmail = `withdrawn-${unique}@example.test`;
  await page.getByRole('button', { name: '邀请成员', exact: true }).click();
  await page.getByRole('dialog').getByRole('textbox', { name: '邮箱' }).fill(withdrawnEmail);
  await page.getByRole('button', { name: '发送邀请', exact: true }).click();
  const withdrawnRow = page.getByRole('row').filter({ hasText: withdrawnEmail });
  await withdrawnRow.getByRole('button', { name: '撤销邀请', exact: true }).click();
  await visible(withdrawnRow.getByText('已撤销', { exact: true }));
  await page.reload();
  await visible(page.getByRole('row').filter({ hasText: withdrawnEmail }).getByText('已撤销', { exact: true }));
  check('invitation revocation persists through the rendered controls');
  const ownerSession = await (await owner.request.get(`${origin}/api/platform/v1/session`)).json();
  const organizationId = ownerSession.organizations.find(item => item.name === 'MoMo 隔离验证团队').id;
  assert.equal((await member.request.get(`${origin}/api/platform/v1/workspaces?organizationId=${organizationId}`)).status(), 200);
  await page.getByRole('button', { name: `移除 ${memberEmail}`, exact: true }).click();
  await page.getByRole('combobox', { name: `${memberEmail} 的角色` }).waitFor({ state: 'hidden' });
  assert.equal((await member.request.get(`${origin}/api/platform/v1/workspaces?organizationId=${organizationId}`)).status(), 404);
  await memberPage.reload();
  await visible(memberPage.getByRole('heading', { name: '先创建一个组织' }));
  check('member removal revokes organization access in the existing member session');
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '退出当前账号', exact: true }).click();
  await page.waitForURL(`${origin}/login`);
  await page.goto(`${origin}/members`);
  await page.waitForURL(url => url.pathname === '/login');
  const loggedOut = await owner.request.get(`${origin}/api/platform/v1/session`);
  assert.equal(loggedOut.status(), 401);
  check('sign-out invalidates session and protected routes return to login');
  await page.screenshot({ path: `${evidence}/login-desktop.png`, fullPage: true });
  await memberPage.getByRole('button', { name: '退出登录', exact: true }).click();
  await memberPage.waitForURL(`${origin}/login`);
  const unexpectedLogs = logs.filter(entry => !(entry.type === 'error'
    && entry.url === `${origin}/api/auth/sign-in/email-otp`
    && entry.message === 'Failed to load resource: the server responded with a status of 400 (Bad Request)'));
  assert.deepEqual(unexpectedLogs, []);
  check('no unexpected browser console warnings/errors or page runtime errors');
  await writeFile(`${evidence}/browser-qa.json`, JSON.stringify({ status: 'passed', fixture, viewports: [{ width: 1440, height: 1000 }, { width: 390, height: 844 }], isolatedContexts: true, checks, logs }, null, 2));
} catch (error) {
  await page.screenshot({ path: `${evidence}/failure.png`, fullPage: true });
  await writeFile(`${evidence}/browser-qa.json`, JSON.stringify({ status: 'failed', checks, logs, error: String(error), pageUrl: page.url(), pageText: await page.locator('body').innerText() }, null, 2));
  throw error;
} finally {
  await owner.close();
  await member.close();
  await browser.close();
}
