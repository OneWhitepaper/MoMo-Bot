import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT || 'playwright');
const manifest = resolve(process.argv[2] ?? '');
const fixture = JSON.parse(await readFile(manifest, 'utf8'));
assert.equal(fixture.fixtureKind, 'momo-platform-console');
const { consoleOrigin, mailboxUrl, evidence, workspace } = fixture;
assert.ok(workspace && isAbsolute(evidence));
assert.equal(manifest, join(evidence, 'fixture.json'));
function loopback(value, protocol, pathname) {
  const url = new URL(value);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.protocol, protocol);
  assert.ok(url.port && !(url.username + url.password + url.search + url.hash));
  assert.match(url.pathname, pathname);
}
loopback(consoleOrigin, 'http:', /^\/$/u);
loopback(mailboxUrl, 'http:', /^\/mailbox\/[a-f0-9]{48}$/u);
loopback(workspace.controlUrl, 'https:', /^\/[a-f0-9-]{36}$/u);
assert.equal(workspace.certificate, join(evidence, 'workspace-fixture.crt'));
assert.match(workspace.usageMonth, /^\d{4}-\d{2}$/u);
for (const label of ['owner', 'member', 'other']) assert.match(workspace.users[label], /^workspace-[a-z]+@example\.test$/u);
for (const record of [workspace.alpha, workspace.beta]) {
  assert.match(record.workspaceId, /^[a-f0-9-]{36}$/u);
  loopback(record.origin, 'https:', /^\/$/u);
}
const ca = await readFile(workspace.certificate);
const controls = async (action, method = 'GET') => new Promise((resolve, reject) => {
  const outgoing = request(`${workspace.controlUrl}/${action}`, { method, ca, timeout: 5_000 }, response => {
    response.setEncoding('utf8');
    let body = '';
    response.on('data', chunk => { body += chunk; });
    response.once('error', reject);
    response.once('end', () => resolve({ status: response.statusCode, body }));
  });
  outgoing.once('timeout', () => outgoing.destroy(new Error('Fixture controls timed out')));
  outgoing.once('error', reject).end();
});
const api = '/api/platform/v1';
const uiPath = id => `/workspaces/${id}/settings`;
const endpoint = id => `${consoleOrigin}${api}${uiPath(id)}`;
const aUrl = endpoint(workspace.alpha.workspaceId);
const aPage = `${consoleOrigin}${uiPath(workspace.alpha.workspaceId)}`;
const usagePath = id => `/workspaces/${id}/runtime-usage`;
const usageEndpoint = id => `${consoleOrigin}${api}${usagePath(id)}`;
const alphaUsage = usageEndpoint(workspace.alpha.workspaceId);
const betaUsage = usageEndpoint(workspace.beta.workspaceId);
const platformUsage = `${consoleOrigin}${usagePath(workspace.alpha.workspaceId)}`;
const browser = await chromium.launch({ headless: true, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined });
const contexts = {};
const pages = {};
const checks = [];
const browserErrors = [];
const ownerName = '北极星工作室';
const otherName = '青松工作室';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/n4cAAAAASUVORK5CYII=', 'base64');
const imageUrl = 'https://127.0.0.1:1/workspace-preview.png';
const waitFor = locator => locator.waitFor({ state: 'visible', timeout: 12_000 });
const alerts = page => page.getByText('平台上的设置已更新', { exact: true });
const brand = page => page.getByRole('textbox', { name: '品牌名称' });
const status = page => page.getByRole('status').filter({ hasText: /运行环境/u });
const save = page => page.getByRole('button', { name: '保存设置', exact: true });
const check = detail => { checks.push(detail); console.log(`PASS ${detail}`); };
async function signIn(page, email, next) {
  await page.goto(next);
  await page.waitForURL(url => url.pathname === '/login');
  await page.getByRole('textbox', { name: '邮箱' }).fill(email);
  await page.getByRole('button', { name: '获取验证码', exact: true }).click();
  await waitFor(page.getByRole('textbox', { name: '邮箱验证码' }));
  const messages = await (await fetch(mailboxUrl, { signal: AbortSignal.timeout(5_000) })).json();
  const otp = messages.filter(item => item.to === email && item.subject.includes('验证码')).at(-1)?.text.match(/\b\d{8}\b/u)?.[0];
  assert.ok(otp, 'OTP was delivered only to the isolated mailbox');
  await page.getByRole('textbox', { name: '邮箱验证码' }).fill(otp);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(next);
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; }
let stage = 'context creation';
try {
  for (const [label, email] of Object.entries(workspace.users)) {
    const context = contexts[label] = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light' });
    context.setDefaultTimeout(12_000);
    const page = pages[label] = await context.newPage();
    await page.route('**/*', async route => {
      const destination = new URL(route.request().url());
      if (destination.origin === consoleOrigin) await route.continue();
      else await route.abort();
    });
    page.on('pageerror', error => browserErrors.push({ label, type: 'pageerror', message: error.message }));
    page.on('console', message => {
      const text = message.text();
      if (!['error', 'warning'].includes(message.type())) return;
      if (/^Failed to load resource: the server responded with a status of (?:404|410|422|429|503) \(/u.test(text) ||
        text === 'Failed to load resource: the server responded with a status of 409 (Conflict)' ||
        text === 'Failed to load resource: net::ERR_FAILED') return;
      browserErrors.push({ label, type: message.type(), message: text });
    });
    stage = `${label} OTP and deep link`;
    await signIn(page, email, label === 'other' ? `${consoleOrigin}/workspaces` : aPage);
  }
  const { owner, member, other } = pages;
  stage = 'workspace access';
  await waitFor(owner.getByRole('heading', { name: '工作区设置' }));
  await waitFor(owner.getByRole('combobox', { name: '当前组织' }).filter({ hasText: '甲方验证组织' }));
  assert.equal(await owner.getByRole('switch', { name: '使用自定义品牌' }).isEnabled(), true);
  assert.match(await status(owner).innerText(), /已应用/u);
  await waitFor(member.getByText('你可以查看运行环境的同步状态。工作区设置由组织管理员维护。'));
  assert.equal(await save(member).count(), 0);
  assert.match(await status(member).innerText(), /已应用/u);
  const memberDenied = await contexts.member.request.get(endpoint(workspace.forbiddenWorkspaceId));
  assert.equal(memberDenied.status(), 404);
  await member.getByRole('link', { name: '返回工作区' }).click();
  await waitFor(member.getByRole('row').filter({ hasText: workspace.alpha.displayName }));
  assert.equal(await member.getByText('成员未获授权的工作区', { exact: true }).count(), 0);
  await member.getByRole('link', { name: `${workspace.alpha.displayName}的运行设置` }).click();
  await waitFor(member.getByRole('heading', { name: '工作区设置' }));
  await other.getByRole('row').filter({ hasText: workspace.beta.displayName }).getByRole('link', { name: `${workspace.beta.displayName}的运行设置` }).click();
  await waitFor(other.getByRole('heading', { name: '工作区设置' }));
  assert.equal(await other.getByText(workspace.alpha.displayName, { exact: true }).count(), 0);
  assert.equal((await other.goto(aPage)).status(), 404);
  await waitFor(other.getByRole('heading', { name: '工作区不存在或不可访问' }));
  assert.equal(await save(other).count(), 0);
  assert.equal((await contexts.other.request.get(aUrl)).status(), 404);
  check('OTP returns to the workspace, selects its authorized organization, grants owner editing and member sync only, and rejects cross-tenant and unassigned reads');

  stage = 'default brand and validation';
  const defaultBrand = JSON.parse((await controls('alpha-brand')).body);
  assert.equal(defaultBrand.brand.name, 'MoMo bot');
  assert.match((await controls('alpha-html')).body, /<title>MoMo bot<\/title>/u);
  await owner.getByRole('switch', { name: '使用自定义品牌' }).click();
  await save(owner).click();
  await waitFor(owner.getByText('请输入 1 到 40 个字符。', { exact: true }));
  assert.equal(await brand(owner).evaluate(input => input === document.activeElement), true);
  await brand(owner).fill(ownerName);
  await owner.getByRole('textbox', { name: '主题颜色' }).fill('#6750A4');
  const logo = owner.getByRole('textbox', { name: '品牌 Logo', exact: true });
  const icon = owner.getByRole('textbox', { name: '浏览器图标', exact: true });
  let previewRequests = 0;
  let previewReferrer;
  await owner.route(imageUrl, async route => {
    previewRequests++;
    previewReferrer = (await route.request().allHeaders()).referer;
    await route.fulfill({ status: 200, contentType: 'image/png', body: png });
  });
  await logo.fill(imageUrl);
  await waitFor(owner.getByRole('button', { name: '预览品牌 Logo图片' }));
  assert.equal(previewRequests, 0);
  await owner.getByRole('button', { name: '预览品牌 Logo图片' }).click();
  await waitFor(owner.getByRole('img', { name: '品牌 Logo预览' }));
  await owner.waitForFunction(() => document.querySelector('img[alt="品牌 Logo预览"]')?.naturalWidth > 0);
  assert.equal(previewRequests, 1);
  assert.equal(previewReferrer, undefined);
  const inline = `data:image/png;base64,${png.toString('base64')}`;
  await logo.fill(inline);
  await icon.fill(inline);
  await owner.getByRole('textbox', { name: '每月上限（USD）' }).fill('12.50');
  await owner.getByRole('textbox', { name: '提醒阈值（%）' }).fill('75');
  await owner.getByRole('textbox', { name: '估算币种' }).fill('CNY');
  await owner.getByRole('button', { name: '添加模型费率' }).click();
  await owner.getByRole('textbox', { name: '第 1 行匹配名称' }).fill('openrouter/vendor/model');
  await owner.getByRole('textbox', { name: '第 1 行输入费率' }).fill('0');
  await owner.getByRole('textbox', { name: '第 1 行输出费率' }).fill('2.5');
  check('default runtime title, invalid field focus, explicit remote image preview without referrer, and slash-bearing rates with zero input');

  stage = 'runtime application';
  assert.equal((await controls('pause', 'POST')).status, 204);
  const saveFirst = owner.waitForResponse(response => response.url() === aUrl && response.request().method() === 'PATCH');
  await save(owner).click();
  assert.equal((await saveFirst).status(), 200);
  await waitFor(status(owner).getByText('等待运行环境应用', { exact: true }));
  assert.equal(JSON.parse((await controls('alpha-brand')).body).brand.name, 'MoMo bot');
  assert.equal((await controls('release', 'POST')).status, 204);
  await waitFor(status(owner).getByText('运行环境已应用', { exact: true }));
  const confirmed = await (await contexts.owner.request.get(aUrl)).json();
  assert.equal(confirmed.sync.state, 'applied');
  assert.equal(confirmed.sync.appliedSettingsRevision, confirmed.desired.revision);
  assert.deepEqual(confirmed.sync.installed, { branding: 'configured', budget: 'configured', pricing: 'configured' });
  assert.deepEqual(confirmed.desired.value.billing.prices['openrouter/vendor/model'], { inputPerMillion: 0, outputPerMillion: 2.5 });
  assert.equal(JSON.parse((await controls('alpha-brand')).body).brand.name, ownerName);
  assert.ok((await controls('alpha-html')).body.includes(`<title>${ownerName}</title>`));
  assert.equal(JSON.parse((await controls('beta-brand')).body).brand.name, 'MoMo bot');
  const betaPath = `${consoleOrigin}${uiPath(workspace.beta.workspaceId)}`;
  await other.goto(betaPath);
  await other.getByRole('switch', { name: '使用自定义品牌' }).click();
  await brand(other).fill(otherName);
  await save(other).click();
  await waitFor(other.getByText('设置已保存。', { exact: true }));
  await waitFor(status(other).getByText('运行环境已应用', { exact: true }));
  assert.equal(JSON.parse((await controls('beta-brand')).body).brand.name, otherName);
  assert.equal(JSON.parse((await controls('alpha-brand')).body).brand.name, ownerName);
  check('platform save is visibly pending until the real TLS-bound runtime acknowledges; alpha HTML and brand change, beta remains independent');

  stage = 'conflict and dropped save';
  let writes = 0;
  const latestBrand = '平台另一编辑者';
  const draftBrand = '当前页面的草稿';
  await brand(owner).fill(draftBrand);
  const competing = async route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    writes++;
    const before = await (await contexts.owner.request.get(aUrl)).json();
    const result = await contexts.owner.request.patch(aUrl, { headers: { origin: consoleOrigin }, data: {
      expectedRevision: before.desired.revision, value: { ...before.desired.value, brand: { ...before.desired.value.brand, name: latestBrand }, budgets: { monthlyUsd: 33 } },
    } });
    assert.equal(result.status(), 200);
    await route.continue();
  };
  await owner.route(aUrl, competing);
  const rejected = owner.waitForResponse(response => response.url() === aUrl && response.request().method() === 'PATCH');
  await save(owner).click();
  assert.equal((await rejected).status(), 409);
  await waitFor(alerts(owner));
  assert.equal(await brand(owner).inputValue(), draftBrand);
  await owner.getByRole('button', { name: '比较设置' }).click();
  await waitFor(owner.getByText('两边均有不同修改，合并将保留草稿', { exact: true }));
  await owner.getByRole('button', { name: '保留冲突项中的草稿' }).click();
  assert.equal(await owner.getByRole('textbox', { name: '每月上限（USD）' }).inputValue(), '33');
  assert.equal(writes, 1);
  await owner.unroute(aUrl, competing);
  const drop = async route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    writes++;
    assert.equal((await route.fetch({ maxRetries: 0 })).status(), 200);
    await route.abort('failed');
  };
  await owner.route(aUrl, drop);
  await save(owner).click();
  await waitFor(owner.getByText('已核对平台设置，保存成功。', { exact: true }));
  await owner.unroute(aUrl, drop);
  assert.equal(writes, 2);
  const committed = await (await contexts.owner.request.get(aUrl)).json();
  assert.equal(committed.desired.value.brand.name, draftBrand);
  assert.equal(committed.desired.value.budgets.monthlyUsd, 33);
  check('real concurrent 409 preserves the draft, comparison merges unrelated server changes, and a dropped successful response reconciles without resubmitting');

  stage = 'organization switch while loading';
  const got = deferred(), release = deferred();
  let held = false;
  const inFlight = async route => {
    if (route.request().method() !== 'GET' || held) return route.fallback();
    held = true;
    const response = await route.fetch({ maxRetries: 0 });
    got.resolve();
    await release.promise;
    await route.fulfill({ response }).catch(() => {});
  };
  await owner.route(aUrl, inFlight);
  try {
    await owner.getByRole('button', { name: '刷新状态' }).click();
    await Promise.race([got.promise, delay(10_000, undefined, { ref: false }).then(() => { throw new Error('No pending settings refresh observed'); })]);
    await owner.getByRole('combobox', { name: '当前组织' }).click();
    await owner.getByRole('option', { name: workspace.alternate.name, exact: true }).click();
    await brand(owner).waitFor({ state: 'hidden' });
    await waitFor(owner.getByRole('heading', { name: '工作区不存在或不可访问' }));
    release.resolve();
    await waitFor(owner.getByRole('heading', { name: '工作区不存在或不可访问' }));
    assert.equal(await owner.getByText(workspace.alpha.displayName, { exact: true }).count(), 0);
  } finally { release.resolve(); await owner.unroute(aUrl, inFlight); }
  await owner.getByRole('combobox', { name: '当前组织' }).click();
  await owner.getByRole('option', { name: '甲方验证组织', exact: true }).click();
  await waitFor(brand(owner));
  assert.equal(await brand(owner).inputValue(), draftBrand);
  check('an in-flight settings response is discarded after switching organizations and fresh selection can reopen it');

  stage = 'keyboard, dark and narrow layouts';
  for (const [width, height] of [[1440, 1000], [390, 844]]) {
    await owner.setViewportSize({ width, height });
    for (const colorScheme of ['light', 'dark']) {
      await owner.emulateMedia({ colorScheme });
      await owner.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, colorScheme === 'dark');
      const table = owner.getByRole('region', { name: '模型费率表' });
      const focus = await table.evaluate(region => {
        region.focus();
        return { active: document.activeElement === region, viewport: document.documentElement.scrollWidth <= window.innerWidth,
          canScroll: region.scrollWidth >= region.clientWidth, contained: region.getBoundingClientRect().right <= window.innerWidth };
      });
      assert.deepEqual(focus, { active: true, viewport: true, canScroll: true, contained: true });
      await owner.screenshot({ path: join(evidence, `workspace-settings-${width}-${colorScheme}.png`), fullPage: true });
    }
  }
  assert.deepEqual(browserErrors, []);
  check('1440 × 1000 and 390 × 844 light/dark layouts contain table scrolling, preserve focus and emit no unexpected browser errors');

  stage = 'real runtime usage and tenant separation';
  const report = page => page.getByRole('region', { name: '用量明细表' });
  const usageHeading = page => page.getByRole('heading', { name: `${workspace.usageMonth} UTC 用量快照` });
  const refreshUsage = page => page.getByRole('button', { name: '刷新报表', exact: true });
  const exportCsv = page => page.getByRole('button', { name: /^全部导出/u });
  const deniedUsage = page => page.getByRole('heading', { name: '工作区不存在或你没有查看用量的权限' });
  const csvRoute = `${alphaUsage}.csv?**`;
  const device = await controls('status');
  const baseline = JSON.parse(device.body);
  await owner.getByRole('link', { name: '返回工作区' }).click();
  const openingReport = owner.waitForResponse(res => res.url().startsWith(`${alphaUsage}?month=`));
  await owner.getByRole('link', { name: `${workspace.alpha.displayName}的运行用量` }).click();
  const initialResponse = await openingReport;
  assert.equal(initialResponse.status(), 200);
  const initial = await initialResponse.json();
  await waitFor(usageHeading(owner));
  assert.deepEqual({ rows: initial.rowCount, reported: initial.totals.reportedUsd, estimated: initial.totals.estimatedUsd,
    known: initial.totals.knownCostUsd, price: initial.totals.billableEstimate, unknown: initial.totals.unknownCostTurns },
  { rows: 52, reported: '0.25', estimated: '0.125', known: '0.375', price: '2.5', unknown: '50' });
  assert.equal(initial.sellingCurrency, 'CNY');
  assert.equal(initial.pricingSync, 'fresh');
  assert.ok(initial.appliedSettingsRevision >= confirmed.sync.appliedSettingsRevision);
  for (const text of ['0.25 USD', '0.125 USD', '0.375 USD', '2.5 CNY']) assert.ok(await owner.getByText(text, { exact: true }).count());
  assert.equal(await owner.getByRole('link', { name: '网关已结算用量' }).getAttribute('href'), '/usage');
  assert.equal(await exportCsv(owner).innerText(), '全部导出 · 52 行');
  assert.equal(await report(owner).getByRole('row').count(), initial.rows.length + 1);
  assert.equal(initial.nextAfter, initial.rows.length);
  assert.ok(!JSON.stringify(initial).includes('PRIVATE_FIXTURE_'));
  assert.equal((await member.goto(platformUsage)).status(), 200);
  await waitFor(deniedUsage(member));
  assert.equal(await exportCsv(member).count(), 0);
  assert.equal((await contexts.member.request.get(`${alphaUsage}?month=${workspace.usageMonth}`)).status(), 403);
  assert.equal((await other.goto(platformUsage)).status(), 404);
  await waitFor(deniedUsage(other));
  assert.equal((await contexts.other.request.get(`${alphaUsage}?month=${workspace.usageMonth}`)).status(), 404);
  const betaResponse = other.waitForResponse(res => res.url().startsWith(`${betaUsage}?month=`));
  await other.goto(`${consoleOrigin}${usagePath(workspace.beta.workspaceId)}`);
  assert.equal((await betaResponse).status(), 200);
  await waitFor(report(other).getByText('beta-exclusive-fixture', { exact: true }));
  assert.equal(await other.getByText('vendor/model', { exact: true }).count(), 0);
  const afterTenant = JSON.parse((await controls('status')).body);
  assert.ok(afterTenant.calls >= baseline.calls + 2 && afterTenant.redeems >= baseline.redeems + 2);
  check('owner and separate tenant report via real runtime tickets (Nitro shared-origin and platform direct); member and unrelated tenant cannot read data');

  stage = 'snapshot paging and complete CNY export';
  assert.equal((await controls('usage-append', 'POST')).status, 204);
  const nextReport = owner.waitForResponse(res => res.url().startsWith(`${alphaUsage}?`) && new URL(res.url()).searchParams.has('after'));
  await owner.getByRole('button', { name: '下一页', exact: true }).click();
  const nextResponse = await nextReport;
  assert.equal(nextResponse.status(), 200);
  const following = await nextResponse.json();
  assert.equal(new URL(nextResponse.url()).searchParams.get('snapshot'), initial.snapshotId);
  assert.equal(new URL(nextResponse.url()).searchParams.get('after'), String(initial.nextAfter));
  assert.equal(following.asOf, initial.asOf);
  assert.deepEqual(following.totals, initial.totals);
  assert.equal(following.nextAfter, null);
  await waitFor(owner.getByText('第 51–52 行 · 共 52 行', { exact: true }));
  assert.equal(await owner.getByText('z-late-usage-fixture', { exact: true }).count(), 0);
  const csvResponse = owner.waitForResponse(res => res.url().startsWith(`${alphaUsage}.csv?`));
  const browserDownload = owner.waitForEvent('download');
  await exportCsv(owner).click();
  const [file, exported] = await Promise.all([browserDownload, csvResponse]);
  assert.equal(exported.status(), 200);
  assert.equal(new URL(exported.url()).searchParams.get('snapshot'), initial.snapshotId);
  const filename = `momo-runtime-usage-${workspace.usageMonth}.csv`;
  assert.equal(file.suggestedFilename(), filename);
  const saved = join(evidence, filename);
  await file.saveAs(saved);
  const csv = await readFile(saved, 'utf8');
  assert.equal(Number(exported.headers()['x-momo-runtime-usage-bytes']), Buffer.byteLength(csv));
  const [head, ...csvRows] = csv.trimEnd().split('\n');
  assert.equal(csvRows.length, initial.rowCount);
  assert.ok(head.includes('billable_estimate,billable_usd,selling_currency'));
  const modelLine = csvRows.map(line => line.split(',')).find(fields => fields[2] === 'vendor/model');
  assert.deepEqual(modelLine.slice(11, 14), ['2.5', '', 'CNY']);
  assert.ok(csvRows.every(line => line.endsWith(initial.asOf)));
  assert.match(csv, /,' =fixture-formula,/u);
  assert.doesNotMatch(csv, /PRIVATE_FIXTURE_|z-late-usage-fixture|beta-exclusive-fixture|private-fixture@example\.test/u);
  check('the second page and complete CSV retain the exact same snapshot and CNY quote after the real ledger changes; identifiers and unsafe CSV cells are protected');

  stage = 'no partial or stale download';
  let downloads = 0;
  owner.on('download', () => { downloads++; });
  const notNow = async route => route.fulfill({ status: 410, contentType: 'application/json', body: '{}' });
  await owner.route(csvRoute, notNow);
  await exportCsv(owner).click();
  await waitFor(owner.getByText('此用量快照已过期。请刷新报表，生成新的快照后再翻页或下载。', { exact: true }));
  assert.equal(await exportCsv(owner).isDisabled(), true);
  await owner.unroute(csvRoute, notNow);
  const reload = owner.waitForResponse(res => res.url().startsWith(`${alphaUsage}?month=`));
  await refreshUsage(owner).click();
  const recomputed = await (await reload).json();
  assert.notEqual(recomputed.snapshotId, initial.snapshotId);
  assert.equal(recomputed.rowCount, 53);
  assert.equal(recomputed.totals.reportedUsd, '7.25');
  await waitFor(usageHeading(owner));
  const interrupted = async route => route.fulfill({ status: 200, contentType: 'text/csv; charset=utf-8', body: 'day,model\n', headers: {
    'x-momo-runtime-usage-bytes': '2000', 'content-disposition': `attachment; filename="${filename}"`,
  } });
  await owner.route(csvRoute, interrupted);
  await exportCsv(owner).click();
  await waitFor(owner.getByText('暂时无法读取工作区用量，请稍后重试。', { exact: true }));
  await owner.unroute(csvRoute, interrupted);
  const started = deferred(), resume = deferred();
  const delayed = async route => { const response = await route.fetch({ maxRetries: 0 }); started.resolve(); await resume.promise; await route.fulfill({ response }).catch(() => {}); };
  await owner.route(csvRoute, delayed);
  try {
    await exportCsv(owner).click();
    await Promise.race([started.promise, delay(10_000, undefined, { ref: false }).then(() => { throw new Error('No held CSV request'); })]);
    const monthPicker = owner.getByRole('combobox', { name: '报表月份（UTC）' });
    await monthPicker.click();
    const priorMonth = new Date(`${workspace.usageMonth}-15T00:00:00.000Z`);
    priorMonth.setUTCMonth(priorMonth.getUTCMonth() - 1);
    const selectedMonth = priorMonth.toISOString().slice(0, 7);
    await owner.getByRole('option', { name: selectedMonth, exact: true }).click();
    await waitFor(owner.getByRole('heading', { name: '本月没有工作区用量记录' }));
    assert.equal(await owner.getByRole('heading', { name: `${selectedMonth} UTC 用量快照` }).count(), 1);
    resume.resolve();
  } finally { resume.resolve(); await owner.unroute(csvRoute, delayed); }
  assert.equal(downloads, 0);
  check('expired and truncated exports save no file; refresh includes new ledger rows, and changing month drops an in-flight download');

  stage = 'runtime outage and layout';
  await owner.setViewportSize({ width: 1440, height: 1000 });
  await owner.getByRole('combobox', { name: '当前组织' }).click();
  await owner.getByRole('option', { name: workspace.alternate.name, exact: true }).click();
  await waitFor(deniedUsage(owner));
  assert.equal(await report(owner).count(), 0);
  assert.equal((await controls('usage-offline', 'POST')).status, 204);
  try {
    await owner.getByRole('combobox', { name: '当前组织' }).click();
    await owner.getByRole('option', { name: '甲方验证组织', exact: true }).click();
    await waitFor(owner.getByText('暂时无法读取工作区用量，请稍后重试。', { exact: true }));
    assert.equal(await exportCsv(owner).count(), 0);
  } finally { assert.equal((await controls('usage-online', 'POST')).status, 204); }
  await refreshUsage(owner).click();
  await waitFor(usageHeading(owner));
  for (const [width, height] of [[1440, 1000], [390, 844]]) {
    await owner.setViewportSize({ width, height });
    for (const colorScheme of ['light', 'dark']) {
      await owner.emulateMedia({ colorScheme });
      await owner.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, colorScheme === 'dark');
      const result = await report(owner).evaluate(region => {
        region.focus();
        return { active: document.activeElement === region, viewport: document.documentElement.scrollWidth <= window.innerWidth, contained: region.getBoundingClientRect().right <= window.innerWidth };
      });
      assert.deepEqual(result, { active: true, viewport: true, contained: true });
      await owner.screenshot({ path: join(evidence, `workspace-usage-${width}-${colorScheme}.png`), fullPage: false });
    }
  }
  assert.deepEqual(browserErrors, []);
  check('an unavailable runtime shows no report or download and recovers on refresh; all four layouts contain the table and focus');
  await writeFile(join(evidence, 'workspace-console-browser-qa.json'), `${JSON.stringify({ status: 'passed', checks, confirmedRevisions: { initialSave: confirmed.sync.appliedSettingsRevision, merged: committed.desired.revision }, usage: { month: workspace.usageMonth, pinnedRows: initial.rowCount, refreshedRows: recomputed.rowCount, file: filename }, browserErrors: [] }, null, 2)}\n`, { mode: 0o600 });
} catch (error) {
  const message = String(error).replace(/(?:momo_runtime_|omd_|omg_)[a-zA-Z0-9_-]+/gu, '[redacted]').slice(0, 1200);
  await writeFile(join(evidence, 'workspace-console-browser-qa.json'), `${JSON.stringify({ status: 'failed', stage, completed: checks, message }, null, 2)}\n`, { mode: 0o600 });
  throw new Error(`Workspace browser QA: ${stage}: ${message}`, { cause: error });
} finally {
  await controls('release', 'POST').catch(() => {});
  await Promise.all(Object.values(contexts).map(context => context.close()));
  await browser.close();
}
