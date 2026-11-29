import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT || 'playwright');
const manifest = resolve(process.argv[2] ?? '');
const data = JSON.parse(await readFile(manifest, 'utf8'));
const { workspace, consoleOrigin, platformOrigin, mailboxUrl, evidence } = data;
const fixture = workspace?.operations;
assert.equal(data.fixtureKind, 'momo-platform-console');
assert.ok(fixture, 'Use the isolated --operator-console fixture');
assert.equal(manifest, join(evidence, 'fixture.json'));
function loopback(candidate, protocol, path) {
  const url = new URL(candidate);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.protocol, protocol);
  assert.ok(url.port && !(url.username || url.password || url.search || url.hash));
  assert.match(url.pathname, path);
}
loopback(consoleOrigin, 'http:', /^\/$/u);
loopback(platformOrigin, 'http:', /^\/$/u);
loopback(mailboxUrl, 'http:', /^\/mailbox\/[a-f0-9]{48}$/u);
loopback(workspace.controlUrl, 'https:', /^\/[a-f0-9-]{36}$/u);
assert.equal(workspace.certificate, join(evidence, 'workspace-fixture.crt'));
for (const email of Object.values({ ...workspace.users, ...fixture.users })) assert.match(email, /^(?:workspace|platform)-[a-z]+@example\.test$/u);
for (const id of [fixture.operatorId, fixture.colleagueId, fixture.alphaOrganizationId, fixture.betaOrganizationId, fixture.unboundWorkspaceId, workspace.alpha.workspaceId, workspace.beta.workspaceId]) {
  assert.match(id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
}
const ca = await readFile(workspace.certificate);
const base = '/api/platform/v1';
const operatorApi = `${base}/operations`;
const brandApi = `${operatorApi}/brand-templates`;
const auditApi = `${operatorApi}/audit`;
const brandPage = '/operations/brand-templates';
const dirPage = '/operations/users';
const orgPage = '/operations/organizations';
const auditPage = '/operations/audit';
const platformAudit = `${auditPage}?scope=platform`;
const alphaAudit = `${auditPage}?organizationId=${fixture.alphaOrganizationId}`;
const betaAudit = `${auditPage}?organizationId=${fixture.betaOrganizationId}`;
const appliedPath = id => `${operatorApi}/workspaces/${id}/brand-template-applications`;
const targetPath = id => `${operatorApi}/workspaces/${id}/brand-template-target`;
const alpha = workspace.alpha.workspaceId, beta = workspace.beta.workspaceId;
const forbidden = fixture.unboundWorkspaceId;
const firstBrand = { name: '云杉工作室', accent: '#6750A4', logo: 'https://fixture-images.example.test/brand.png', favicon: 'https://fixture-images.example.test/icon.png', supportUrl: 'https://fixture-images.example.test/support' };
const secondBrand = { ...firstBrand, name: '云杉团队' };
const browser = await chromium.launch({ headless: true, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined });
const pages = {}, checks = [], errors = [], external = [], events = {};
let stage = 'start';
const watch = (locator, timeout = 12_000) => locator.waitFor({ state: 'visible', timeout });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const text = (page, value) => page.getByText(value, { exact: true });
const end = (page, value) => page.waitForURL(url => `${url.pathname}${url.search}` === value);
const check = name => { checks.push(name); console.log(`PASS ${name}`); };
const control = (action, method = 'GET') => new Promise((yes, no) => {
  const stream = httpsRequest(`${workspace.controlUrl}/${action}`, { method, ca, timeout: 5_000 }, response => {
    const chunks = [];
    response.on('data', chunk => chunks.push(chunk));
    response.once('end', () => yes({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    response.once('error', no);
  });
  stream.once('timeout', () => stream.destroy(new Error('Fixture control deadline')));
  stream.once('error', no).end();
});
async function fixtureRead(action, json = true) {
  const result = await control(action);
  assert.equal(result.status, 200);
  return json ? JSON.parse(result.body) : result.body;
}
async function until(read, ready, ms = 25_000) {
  const deadline = Date.now() + ms;
  do {
    const value = await read();
    if (ready(value)) return value;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error('Fixture condition did not become ready');
}
function deferred() { return Promise.withResolvers(); }
async function api(page, path, options = {}, origin = consoleOrigin) {
  assert.ok(path.startsWith(base));
  const result = await page.request.fetch(origin + path, { maxRedirects: 0, timeout: 10_000, ...options,
    headers: { ...(options.method === 'POST' ? { origin: consoleOrigin } : {}), ...options.headers } });
  const status = result.status();
  const payload = await result.json().catch(() => null);
  await result.dispose();
  return { status, payload };
}
const write = (page, path, data) => api(page, path, { method: 'POST', data });
async function signIn(label, email, next = '/') {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light' });
  const page = pages[label] = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on('pageerror', error => errors.push(String(error).slice(0, 400)));
  page.on('console', message => {
    if (!['warning', 'error'].includes(message.type())) return;
    if (!/^Failed to load resource: (?:the server responded with a status of (?:403|404|409|503) \(|net::ERR_FAILED$)/u.test(message.text())) errors.push(message.text().slice(0, 400));
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === consoleOrigin) return route.continue();
    external.push({ label, origin: url.origin });
    return route.abort();
  });
  await page.goto(`${consoleOrigin}${next}`);
  await page.waitForURL(url => url.pathname === '/login');
  await page.locator('#email').fill(email);
  await button(page, '获取验证码').click();
  await watch(page.locator('#otp'));
  const mailbox = await fetch(mailboxUrl, { signal: AbortSignal.timeout(5_000) });
  const messages = await mailbox.json();
  const code = messages.filter(item => item.to === email && item.subject.includes('验证码')).at(-1)?.text.match(/\b\d{8}\b/u)?.[0];
  assert.ok(code);
  await page.locator('#otp').fill(code);
  await button(page, '登录').click();
  await end(page, next);
  return page;
}

try {
  stage = 'authority';
  const [op, second, ...tenants] = await Promise.all([
    signIn('operator', fixture.users.operator, brandPage), signIn('colleague', fixture.users.colleague),
    ...Object.entries({ owner: workspace.users.owner, member: workspace.users.member, admin: fixture.users.admin }).map(([label, email]) => signIn(label, email)),
  ]);
  for (const ordinary of tenants) {
    const expectedErrorsAt = errors.length;
    assert.equal(await ordinary.getByRole('link', { name: '运营审计', exact: true }).count(), 0);
    const response = await ordinary.goto(consoleOrigin + brandPage, { waitUntil: 'networkidle' });
    assert.equal(response.status(), 403);
    for (const origin of [consoleOrigin, platformOrigin]) assert.equal((await api(ordinary, brandApi, {}, origin)).status, 403);
    errors.splice(expectedErrorsAt, errors.length - expectedErrorsAt, ...errors.slice(expectedErrorsAt).filter(text => text !== '[NUXT_E1005]'));
  }
  assert.equal((await api(op, `${base}/organizations/${fixture.alphaOrganizationId}/members`)).status, 404);
  const visitorDevice = await write(tenants[0], `${base}/installations`, { clientInstanceId: randomUUID(), name: '夹具设备', platform: 'darwin' });
  assert.equal(visitorDevice.status, 201);
  assert.deepEqual((await api(op, `${base}/installations`)).payload.installations, []);
  assert.match((await op.content()), /品牌模板/u);
  await watch(text(op, '还没有品牌模板'));
  check('live authority gates direct SSR/Nitro/platform for ordinary owner, admin and member; operator has no tenant membership access');

  stage = 'directory';
  await op.getByRole('link', { name: '平台用户', exact: true }).click();
  await end(op, dirPage);
  await watch(text(op, workspace.users.member));
  const search = op.getByRole('textbox', { name: '搜索用户', exact: true });
  await search.fill('workspace-members-missing');
  const emptySearch = op.waitForResponse(response => { const url = new URL(response.url()); return url.pathname === `${operatorApi}/users` && url.searchParams.get('q') === 'workspace-members-missing'; });
  await search.press('Enter');
  assert.equal((await emptySearch).status(), 200);
  await watch(text(op, '没有匹配的记录'));
  await search.fill('workspace-member'); await search.press('Enter');
  await watch(text(op, workspace.users.member));
  await button(op, `查看 ${workspace.users.member} 的详情`).click();
  await watch(heading(op, '记录详情'));
  await watch(op.getByRole('region', { name: '记录详情' }).getByText(workspace.users.member, { exact: true }));
  const pageWithoutCode = await op.request.get(consoleOrigin + dirPage);
  assert.doesNotMatch(await pageWithoutCode.text(), new RegExp(workspace.users.member, 'u'));
  await pageWithoutCode.dispose();
  await op.getByRole('link', { name: '平台组织', exact: true }).click();
  await end(op, orgPage);
  await button(op, `查看 ${fixture.names.alpha} 的详情`).click();
  await watch(op.getByRole('region', { name: '记录详情' }).getByText(fixture.names.alpha, { exact: true }));
  const detailNav = op.getByRole('navigation', { name: '组织管理' });
  await detailNav.getByRole('link', { name: '管理软件套餐', exact: true }).click();
  await end(op, `/operations/software-plans?organizationId=${fixture.alphaOrganizationId}`);
  await watch(text(op, fixture.names.alphaWorkspace));
  assert.equal(await op.getByRole('textbox', { name: '组织 ID' }).inputValue(), fixture.alphaOrganizationId);
  assert.equal(await text(op, fixture.names.betaWorkspace).count(), 0);
  await op.getByRole('link', { name: '平台组织', exact: true }).click();
  await end(op, orgPage);
  await button(op, `查看 ${fixture.names.alpha} 的详情`).click();
  await detailNav.getByRole('link', { name: '应用品牌模板', exact: true }).click();
  await end(op, `${brandPage}?organizationId=${fixture.alphaOrganizationId}`);
  check('bounded directory details stay out of SSR; organization links carry the selected organization into software and branding');

  stage = 'create and recover';
  await button(op, '新建模板').click();
  await button(op, '保存模板').click();
  const editor = op.getByRole('region', { name: '编辑品牌模板' });
  await watch(editor.getByText('请输入 1 到 80 个字符的模板名称。'));
  await editor.getByRole('textbox', { name: '模板名称' }).fill('云杉标准模板');
  await editor.getByRole('textbox', { name: '品牌名称' }).fill(firstBrand.name);
  await editor.getByRole('textbox', { name: '品牌颜色', exact: true }).fill(firstBrand.accent);
  await editor.getByRole('textbox', { name: '品牌 Logo', exact: true }).fill(firstBrand.logo);
  await editor.getByRole('textbox', { name: '浏览器图标', exact: true }).fill(firstBrand.favicon);
  await editor.getByRole('textbox', { name: '支持页面地址', exact: true }).fill(firstBrand.supportUrl);
  let writes = 0;
  const firstResult = deferred();
  const lost = async route => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    writes++;
    const result = await route.fetch({ maxRetries: 0 });
    const payload = await result.json();
    firstResult.resolve({ status: result.status(), payload });
    await route.abort('failed');
  };
  const suppressReceipt = async route => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  await op.route(consoleOrigin + brandApi, lost);
  await op.route(`${consoleOrigin}${operatorApi}/brand-template-operations/*`, suppressReceipt);
  await button(op, '保存模板').click();
  const intercepted = await Promise.race([firstResult.promise, delay(8_000, undefined, { ref: false }).then(() => { throw new Error('Create request did not reach fixture'); })]);
  assert.equal(intercepted.status, 201);
  const firstReceipt = intercepted.payload;
  await watch(text(op, '暂未查到已保存的回执。可以再次核对；若原请求仍在此页，也可用相同内容重试。'));
  await watch(button(op, '用相同请求重试'));
  const stored = await op.evaluate(() => Object.entries(sessionStorage).filter(([name]) => name.startsWith('momo:brand-intent:')).map(([, value]) => JSON.parse(value)));
  assert.deepEqual(stored, [{ scope: 'brand-template.create', requestId: firstReceipt.requestId }]);
  assert.equal(writes, 1);
  await op.unroute(consoleOrigin + brandApi, lost);
  let repeated = 0;
  await op.route(consoleOrigin + brandApi, async route => {
    if (route.request().method() === 'POST') {
      repeated++;
      assert.equal(route.request().postDataJSON().requestId, firstReceipt.requestId);
      assert.deepEqual(route.request().postDataJSON().brand, firstBrand);
    }
    await route.continue();
  });
  await button(op, '用相同请求重试').click();
  await watch(text(op, '模板已保存'));
  await op.unroute(consoleOrigin + brandApi);
  await op.unroute(`${consoleOrigin}${operatorApi}/brand-template-operations/*`, suppressReceipt);
  assert.equal(repeated, 1);
  const templateId = firstReceipt.templateId;
  events.created = { requestId: firstReceipt.requestId, templateId, revision: firstReceipt.templateRevision };
  await watch(heading(op, '云杉标准模板 · v1'));
  assert.equal(await op.locator('img[src*="fixture-images"]').count(), 0);
  check('explicit form validation, lost success and temporary unavailable lookup recover via one exact replay; tab storage contains request metadata only');

  stage = 'immutable revisions and concurrent edits';
  await button(op, '编辑新版本').click();
  await editor.getByRole('textbox', { name: '模板名称' }).fill('云杉保留草稿');
  await editor.getByRole('textbox', { name: '品牌名称' }).fill('云杉我的草稿');
  const concurrent = await write(second, `${brandApi}/${templateId}/revisions`, { requestId: randomUUID(), expectedHeadRevision: 1, label: '云杉另一版本', brand: secondBrand });
  assert.equal(concurrent.status, 200);
  assert.equal(concurrent.payload.templateRevision, 2);
  await button(op, '保存模板').click();
  await watch(text(op, '草稿已保留。请核对当前模板版本，再决定是否将草稿作为新版本保存。'));
  await watch(heading(op, '云杉另一版本 · v2'));
  assert.equal(await editor.getByRole('textbox', { name: '品牌名称' }).inputValue(), '云杉我的草稿');
  await button(op, '使用当前版本作为基准').click();
  await button(op, '保存模板').click();
  await watch(text(op, '新版本已保存'));
  await watch(heading(op, '云杉保留草稿 · v3'));
  await op.getByRole('button', { name: /^v1 · /u }).click();
  await watch(heading(op, '云杉标准模板 · v1'));
  await watch(text(op, firstBrand.name));
  check('concurrent writes keep the browser draft; operator explicitly baselines the new revision; historical brand values stay immutable');

  stage = 'explicit target and runtime installation';
  const selected = op.getByRole('region', { name: '应用模板到工作区' });
  const orgSearch = selected.getByRole('searchbox', { name: '组织名称或标识' });
  await watch(button(op, `选择组织 ${fixture.names.alpha}`));
  assert.equal(await orgSearch.inputValue(), fixture.alphaOrganizationId);
  assert.equal(await button(op, `选择组织 ${fixture.names.beta}`).count(), 0);
  assert.equal(await button(op, '应用到工作区').isDisabled(), true);
  await button(op, `选择组织 ${fixture.names.alpha}`).click();
  await button(op, `选择工作区 ${fixture.names.alphaWorkspace}`).click();
  await watch(selected.getByText(`${fixture.names.alpha} / ${fixture.names.alphaWorkspace}`, { exact: true }));
  const desiredBefore = await fixtureRead('desired');
  const [alphaHtmlBefore, betaHtmlBefore, betaBrandBefore] = await Promise.all([fixtureRead('alpha-html', false), fixtureRead('beta-html', false), fixtureRead('beta-brand')]);
  const targetsBefore = await Promise.all([api(op, targetPath(alpha)), api(op, targetPath(beta))]);
  assert.equal(targetsBefore[0].payload.settingsRevision, desiredBefore[0].revision);
  assert.equal(targetsBefore[0].payload.sync.state, 'applied');
  const blocked = (await fixtureRead('status')).blockedPolls;
  assert.equal((await control('pause', 'POST')).status, 204);
  try {
    await until(() => fixtureRead('status'), result => result.blockedPolls > blocked);
    const outgoing = op.waitForResponse(response => response.url() === consoleOrigin + appliedPath(alpha) && response.request().method() === 'POST');
    await button(op, '应用到工作区').click();
    const response = await outgoing;
    assert.equal(response.status(), 200);
    const applied = await response.json();
    assert.equal(applied.workspaceId, alpha);
    assert.equal(applied.templateRevision, 1);
    assert.equal(applied.settingsRevision, desiredBefore[0].revision + 1);
    events.applied = { workspaceId: alpha, settingsRevision: applied.settingsRevision, templateRevision: 1, requestId: applied.requestId };
    await watch(text(op, '已保存，等待运行环境应用'));
    const pending = await api(op, targetPath(alpha));
    assert.notEqual(pending.payload.sync.appliedSettingsRevision, applied.settingsRevision);
    assert.equal(await fixtureRead('alpha-html', false), alphaHtmlBefore);
    const after = await fixtureRead('desired');
    assert.deepEqual(after[0].budgets, desiredBefore[0].budgets);
    assert.deepEqual(after[0].billing, desiredBefore[0].billing);
    assert.deepEqual(after[1], desiredBefore[1]);
  } finally { assert.equal((await control('release', 'POST')).status, 204); }
  await watch(text(op, '运行环境已应用'), 30_000);
  const alphaBrand = await fixtureRead('alpha-brand');
  assert.equal(alphaBrand.brand.name, firstBrand.name);
  const alphaHtml = await fixtureRead('alpha-html', false);
  assert.ok(alphaHtml.includes(`<title>${firstBrand.name}</title>`));
  assert.ok(alphaHtml.includes(firstBrand.favicon));
  assert.deepEqual(await fixtureRead('beta-brand'), betaBrandBefore);
  assert.equal(await fixtureRead('beta-html', false), betaHtmlBefore);
  const betaAfter = (await api(op, targetPath(beta))).payload;
  assert.equal(betaAfter.settingsRevision, targetsBefore[1].payload.settingsRevision);
  assert.equal(betaAfter.sync.appliedSettingsRevision, targetsBefore[1].payload.sync.appliedSettingsRevision);
  assert.equal(betaAfter.sync.snapshotRevision, targetsBefore[1].payload.sync.snapshotRevision);
  assert.deepEqual(betaAfter.sync.installed, targetsBefore[1].payload.sync.installed);
  const ready = (await api(op, targetPath(alpha))).payload;
  assert.equal(ready.sync.appliedSettingsRevision, events.applied.settingsRevision);
  assert.equal(ready.sync.installed.branding, 'configured');
  events.applied.snapshotRevision = ready.sync.snapshotRevision;
  check('one exact historical revision is saved to alpha only; paused runtime remains unchanged; resumed runtime acknowledges and serves the real brand and favicon');

  stage = 'stale target and scoped denial';
  const gate = deferred(), release = deferred();
  let delayedRequests = 0;
  const held = async route => {
    const response = await route.fetch({ maxRetries: 0 });
    delayedRequests++; gate.resolve();
    await release.promise;
    await route.fulfill({ response }).catch(() => {});
  };
  await op.route(consoleOrigin + targetPath(beta), held);
  try {
    await button(op, '更换组织').click();
    await orgSearch.fill('');
    await button(op, '查找组织').click();
    await button(op, `选择组织 ${fixture.names.beta}`).click();
    await button(op, `选择工作区 ${fixture.names.betaWorkspace}`).click();
    await Promise.race([gate.promise, delay(8_000).then(() => { throw new Error('No held target request'); })]);
    await button(op, '更换组织').click();
    await button(op, `选择组织 ${fixture.names.alpha}`).click();
    await button(op, `选择工作区 ${fixture.names.alphaWorkspace}`).click();
    await watch(selected.getByText(`${fixture.names.alpha} / ${fixture.names.alphaWorkspace}`, { exact: true }));
  } finally { release.resolve(); await op.unroute(consoleOrigin + targetPath(beta), held); }
  assert.equal(delayedRequests, 1);
  assert.equal(await selected.getByText(`${fixture.names.beta} / ${fixture.names.betaWorkspace}`, { exact: true }).count(), 0);
  assert.equal((await control('remove-beta-branding', 'POST')).status, 204);
  const original = await fixtureRead('desired');
  for (const [id, expected, revision] of [[beta, 403, original[1].revision], [forbidden, 409, 0]]) {
    assert.equal((await write(second, appliedPath(id), { requestId: randomUUID(), templateId, templateRevision: 1, expectedSettingsRevision: revision })).status, expected);
  }
  assert.deepEqual(await fixtureRead('desired'), original);
  check('an abandoned tenant read cannot replace the selected target; unavailable workstation and missing entitlement cannot change desired settings');

  stage = 'audit scopes and archive';
  await op.goto(consoleOrigin + alphaAudit);
  await watch(op.getByRole('link', { name: /^查看工作区配置/u }));
  assert.equal((await api(op, `${auditApi}?organizationId=${fixture.alphaOrganizationId}`)).payload.items.filter(row => row.action === 'brand_template.applied').length, 1);
  await op.goto(consoleOrigin + betaAudit);
  await watch(heading(op, fixture.names.beta));
  await watch(op.getByRole('region', { name: '运营审计表格' }));
  assert.equal(await op.getByRole('link', { name: /^查看工作区配置/u }).count(), 0);
  await op.goto(consoleOrigin + platformAudit);
  const detailLink = op.getByRole('link', { name: '查看模板 v1', exact: true }).first();
  await watch(detailLink);
  await detailLink.click();
  await watch(heading(op, '云杉标准模板 · v1'));
  await button(op, '归档模板').click();
  await button(op, '确认归档 v3').click();
  await watch(text(op, '模板已归档'));
  await watch(op.getByRole('button', { name: /^v1 · /u }));
  assert.equal(await button(op, '应用到工作区').count(), 0);
  assert.equal((await write(second, appliedPath(alpha), { requestId: randomUUID(), templateId, templateRevision: 1, expectedSettingsRevision: original[0].revision })).status, 409);
  assert.deepEqual(await fixtureRead('desired'), original);
  const audit = await api(op, `${auditApi}?scope=platform`);
  const archiveEvent = audit.payload.items.find(row => row.action === 'brand_template.archived' && row.resource?.id === templateId);
  assert.ok(archiveEvent);
  events.archived = { id: archiveEvent.id, templateId: archiveEvent.resource.id, revision: archiveEvent.resource.revision };
  check('operator audit scopes preserve tenant isolation and link to exact revisions; archive preserves history and prevents new application');

  stage = 'responsive layouts and live revoke';
  for (const [width, height] of [[1440, 1000], [390, 844]]) {
    await op.setViewportSize({ width, height });
    for (const mode of ['light', 'dark']) {
      await op.emulateMedia({ colorScheme: mode });
      await op.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, mode === 'dark');
      assert.equal(await op.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await op.screenshot({ path: join(evidence, `operator-brand-${width}-${mode}.png`), fullPage: false, mask: [op.getByText(fixture.users.operator)] });
    }
  }
  await op.setViewportSize({ width: 1440, height: 1000 });
  await op.goto(consoleOrigin + platformAudit);
  await watch(op.getByRole('region', { name: '运营审计表格' }));
  assert.equal((await control('revoke-operator', 'POST')).status, 204);
  const denied = op.waitForResponse(response => response.url().startsWith(consoleOrigin + auditApi));
  await button(op, '刷新记录').click();
  assert.equal((await denied).status(), 403);
  await watch(text(op, '运营权限已失效'));
  assert.equal(await op.getByRole('region', { name: '运营审计表格' }).count(), 0);
  assert.equal(await op.getByRole('link', { name: '品牌模板', exact: true }).count(), 0);
  const expectedErrorsAt = errors.length;
  assert.equal((await op.reload({ waitUntil: 'networkidle' })).status(), 403);
  errors.splice(expectedErrorsAt, errors.length - expectedErrorsAt, ...errors.slice(expectedErrorsAt).filter(text => text !== '[NUXT_E1005]'));
  assert.equal((await api(op, brandApi, {}, platformOrigin)).status, 403);
  assert.equal((await api(second, brandApi)).status, 200);
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  check('both widths and color modes fit; live revocation clears rows and nav, forbids same-cookie direct use and reload, and does not affect the other operator; no external images requested');

  await writeFile(join(evidence, 'operator-console-browser-qa.json'), `${JSON.stringify({ status: 'passed', checks, events, browserErrors: [] }, null, 2)}\n`, { mode: 0o600 });
} catch (error) {
  const redact = text => String(text).replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/giu, '[redacted]').replace(/(?:momo_runtime_|omd_|omg_)[a-zA-Z0-9_-]+/gu, '[redacted]').slice(0, 1400);
  const message = redact(error);
  const observed = await pages.operator?.locator('main').innerText({ timeout: 300 }).then(value => redact(value), () => undefined);
  await writeFile(join(evidence, 'operator-console-browser-qa.json'), `${JSON.stringify({ status: 'failed', stage, completed: checks, message, observed, browserErrors: errors.map(redact) }, null, 2)}\n`, { mode: 0o600 });
  throw new Error(`Operator console browser QA: ${stage}: ${message}`, { cause: error });
} finally {
  await control('release', 'POST').catch(() => {});
  await browser.close();
}
