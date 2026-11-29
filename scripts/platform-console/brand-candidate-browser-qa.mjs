import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { request } from 'node:https';
import { join, resolve } from 'node:path';
const fixture = JSON.parse(await readFile(resolve(process.argv[2]), 'utf8'));
assert.equal(fixture.fixtureKind, 'momo-platform-console');
const { workspace, consoleOrigin, mailboxUrl } = fixture;
const evidence = process.argv[3] ? resolve(process.argv[3]) : fixture.evidence;
if (process.argv[3]) await mkdir(evidence, { mode: 0o700 });
assert.equal(new URL(consoleOrigin).hostname, '127.0.0.1');
assert.equal(new URL(mailboxUrl).hostname, '127.0.0.1');
assert.equal(new URL(workspace.controlUrl).hostname, '127.0.0.1');
const ca = await readFile(workspace.certificate);
const control = (action, method = 'GET') => new Promise((done, fail) => {
  const call = request(`${workspace.controlUrl}/${action}`, { method, ca, timeout: 5000 }, response => {
    let body = ''; response.on('data', chunk => { body += chunk; }); response.once('end', () => done({ status: response.statusCode, body }));
  }); call.once('error', fail); call.once('timeout', () => call.destroy(new Error('Owned control timed out'))); call.end();
});
const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT);
const browser = await chromium.launch({ headless: true, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME });
const checks = [], external = [], failures = [], records = [];
const image = color => `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${color}"/></svg>`).toString('base64')}`;
const brands = [{ name: '甲方品牌验收', tagline: '甲方合成工作区', accent: '#6750A4', logo: image('#6750A4'), favicon: image('#6750A4'), supportUrl: 'https://support-alpha.example.test/help' },
  { name: '乙方品牌验收', tagline: '乙方合成工作区', accent: '#087F8C', logo: image('#087F8C'), favicon: image('#087F8C'), supportUrl: 'https://support-beta.example.test/help' }];
try {
  const pages = [];
  for (const [index, label] of ['owner', 'other'].entries()) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } }), page = await context.newPage(); pages.push(page);
    await context.route('**/*', async route => { const url = new URL(route.request().url()); if (url.origin === consoleOrigin) await route.continue(); else { external.push(url.origin + url.pathname); await route.abort(); } });
    page.on('pageerror', error => failures.push(error.message));
    const selected = index === 0 ? workspace.alpha : workspace.beta;
    const path = `/workspaces/${selected.workspaceId}/settings`, endpoint = `${consoleOrigin}/api/platform/v1${path}`;
    await page.goto(consoleOrigin + path); await page.waitForURL(url => url.pathname === '/login');
    await page.getByRole('textbox', { name: '邮箱' }).fill(workspace.users[label]);
    await page.getByRole('button', { name: '获取验证码', exact: true }).click();
    await page.getByRole('textbox', { name: '邮箱验证码' }).waitFor();
    const mails = await (await fetch(mailboxUrl)).json(); const otp = mails.filter(mail => mail.to === workspace.users[label]).at(-1)?.text.match(/\b\d{8}\b/u)?.[0]; assert.ok(otp);
    await page.getByRole('textbox', { name: '邮箱验证码' }).fill(otp); await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL(consoleOrigin + path);
    if (await page.getByRole('switch', { name: '使用自定义品牌' }).getAttribute('aria-checked') !== 'true') await page.getByRole('switch', { name: '使用自定义品牌' }).click();
    const data = brands[index];
    for (const [name, field] of [['品牌名称','name'],['品牌简介','tagline'],['主题颜色','accent'],['品牌 Logo','logo'],['浏览器图标','favicon'],['支持页面','supportUrl']]) await page.getByRole('textbox', { name, exact: name !== '品牌名称' }).fill(data[field]);
    if (index === 0) {
      await page.getByRole('textbox', { name: '支持页面', exact: true }).fill('http://unsafe.example.test');
      await page.getByRole('button', { name: '保存设置', exact: true }).click(); await page.getByText('请输入有效的 HTTPS 地址。', { exact: true }).waitFor();
      await page.getByRole('textbox', { name: '支持页面', exact: true }).fill(data.supportUrl);
      const before = await (await context.request.get(endpoint)).json();
      const denied = await context.request.patch(endpoint, { headers: { origin: consoleOrigin }, data: { expectedRevision: before.desired.revision, value: { ...before.desired.value, brand: { ...data, supportUrl: 'javascript:alert(1)' } } } });
      assert.equal(denied.status(), 400); checks.push('unsafe support URL rejected by form and real platform API');
    }
    const [saved] = await Promise.all([
      page.waitForResponse(response => response.url() === endpoint && response.request().method() === 'PATCH'),
      page.getByRole('button', { name: '保存设置', exact: true }).click(),
    ]); assert.equal(saved.status(), 200);
    const deadline = Date.now() + 20000; let installed = false;
    while (Date.now() < deadline) { if (JSON.parse((await control(index === 0 ? 'alpha-brand' : 'beta-brand')).body).brand.name === data.name) { installed = true; break; } await new Promise(done => setTimeout(done, 200)); }
    assert.ok(installed);
    await page.getByRole('status').filter({ hasText: '运行环境已应用' }).waitFor({ timeout: 20000 });
    const settings = await (await context.request.get(endpoint)).json(); assert.deepEqual(settings.desired.value.brand, data);
    const actual = JSON.parse((await control(index === 0 ? 'alpha-brand' : 'beta-brand')).body); assert.deepEqual(actual.brand, data);
    const html = (await control(index === 0 ? 'alpha-html' : 'beta-html')).body; assert.ok(html.includes(`<title>${data.name}</title>`)); assert.ok(html.includes(data.favicon));
    const other = index === 0 ? workspace.beta : workspace.alpha;
    assert.equal((await context.request.get(`${consoleOrigin}/api/platform/v1/workspaces/${other.workspaceId}/settings`)).status(), 404);
    records.push({ label, desiredRevision: settings.desired.revision, appliedRevision: settings.sync.appliedSettingsRevision, brand: actual.brand, crossWorkspaceDenied: true });
    for (const [width, scheme] of [[1440,'light'],[390,'dark']]) { await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 }); await page.emulateMedia({ colorScheme: scheme }); await page.screenshot({ path: join(evidence, `brand-console-${label}-${width}-${scheme}.png`), fullPage: false }); }
  }
  assert.deepEqual(JSON.parse((await control('alpha-brand')).body).brand, brands[0]); assert.deepEqual(JSON.parse((await control('beta-brand')).body).brand, brands[1]);
  assert.deepEqual(failures, []); assert.deepEqual(external, []); checks.push('two real OTP accounts save complete distinct branding through built console and receive runtime installation acknowledgements');
  await writeFile(join(evidence, 'brand-candidate-console.json'), JSON.stringify({ checks, records, pageErrors: failures, externalRequests: external, runtimeHtml: 'existing minimal fixture HTML; real bundled renderer is separately tested', completeEnterpriseAcceptance: false }, null, 2) + '\n');
} catch (error) { await writeFile(join(evidence, 'brand-candidate-console-failure.json'), JSON.stringify({ message: String(error), checks, records, pageErrors: failures, externalRequests: external }, null, 2)); throw error; }
finally { await browser.close(); }
