import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { test } from 'node:test'
import { createPlatformServer } from '../../platform/src/server.ts'
import { transaction } from '../../platform/src/database.ts'
import { databaseTime, replaceWorkspaceEntitlementSource } from '../../platform/src/workspace-access.ts'
import { createFixtureDatabase, createMailbox, createTestConfig } from '../../platform/test/fixture.ts'
import { close, consoleFixture, listen } from './console-fixture.ts'

function submitBody(origin: string, chunks: Buffer[], declaredLength?: number, path = '/api/platform/v1/echo', method = 'POST', headers: Record<string, string> = {}) {
  return new Promise<number>((resolve, reject) => {
    const request = httpRequest(origin, {
      path, method, headers: { 'content-type': 'application/octet-stream', ...(declaredLength !== undefined ? { 'content-length': declaredLength } : {}), ...headers },
    }, response => {
      response.resume()
      response.once('end', () => { resolve(response.statusCode!); request.destroy() })
    })
    request.once('error', reject)
    request.setTimeout(3_000, () => request.destroy(new Error('Proxy did not respond within the fixture deadline')))
    if (!chunks.length) request.flushHeaders()
    else {
      for (const chunk of chunks) request.write(chunk)
      request.end()
    }
  })
}

test('production proxy rejects declared oversized bodies without waiting for payload bytes', async () => {
  let forwarded = 0
  const upstream = createServer((req, res) => { forwarded++; req.resume(); req.once('end', () => res.end('ok')) })
  const fixture = await consoleFixture(await listen(upstream))
  try {
    assert.equal(await submitBody(fixture.origin, [Buffer.alloc(65_537)], 65_537), 413)
    assert.equal(await submitBody(fixture.origin, [], 65_537), 413)
    assert.equal(forwarded, 0)
    assert.equal(await submitBody(fixture.origin, [Buffer.alloc(65_536)], 65_536), 200)
    assert.equal(forwarded, 1)
  } finally { await fixture.stop(); await close(upstream) }
})

test('production proxy bounds chunked bodies and permits the exact byte limit', async () => {
  let forwarded = 0
  const upstream = createServer((req, res) => { forwarded++; req.resume(); req.once('end', () => res.end('ok')) })
  const fixture = await consoleFixture(await listen(upstream))
  const limitChunks = Array.from({ length: 4 }, () => Buffer.alloc(16_384))
  try {
    assert.equal(await submitBody(fixture.origin, [...limitChunks, Buffer.from('x')]), 413)
    assert.equal(forwarded, 0)
    assert.equal(await submitBody(fixture.origin, limitChunks), 200)
    assert.equal(forwarded, 1)
  } finally { await fixture.stop(); await close(upstream) }
})

test('production proxy gives only the exact settings PATCH a bounded 512 KiB body', { timeout: 30_000 }, async t => {
  const received: { path: string; size: number }[] = []
  const upstream = createServer(async (req, res) => {
    let size = 0
    for await (const chunk of req) size += chunk.byteLength
    received.push({ path: req.url!, size })
    res.end('ok')
  })
  const origin = await listen(upstream)
  t.after(() => close(upstream))
  const fixture = await consoleFixture(origin)
  t.after(fixture.stop)
  const path = `/api/platform/v1/workspaces/${randomUUID()}/settings`
  received.length = 0
  const chunks = [Buffer.alloc(256 * 1024), Buffer.alloc(256 * 1024)]
  assert.equal(await submitBody(fixture.origin, chunks, undefined, path, 'PATCH'), 200)
  assert.equal(await submitBody(fixture.origin, [...chunks, Buffer.from('x')], undefined, path, 'PATCH'), 413)
  assert.equal(await submitBody(fixture.origin, [], 524_289, path, 'PATCH'), 413)
  for (const invalid of [`${path}?ignored`, path.replace('/settings', '/%73ettings'), path.replace('/settings', '/%2e/settings'),
    `/api/platform/v1/organizations/${randomUUID()}/invitations`]) {
    assert.equal(await submitBody(fixture.origin, [], 65_537, invalid, 'PATCH'), 413)
  }
  assert.equal(await submitBody(fixture.origin, [], 65_537, path, 'POST'), 413)
  assert.deepEqual(received, [{ path, size: 524_288 }])
})

test('production console forwards only exact body-bounded machine calls without browser authority', { timeout: 30_000 }, async t => {
  const seen: { path: string; method: string; authorization?: string; cookie?: string; origin?: string; size: number }[] = []
  const upstream = createServer(async (req, res) => {
    let size = 0
    for await (const chunk of req) size += chunk.byteLength
    seen.push({ path: req.url!, method: req.method!, authorization: req.headers.authorization, cookie: req.headers.cookie, origin: req.headers.origin, size })
    res.setHeader('set-cookie', 'fixture=browser-cookie; Path=/; HttpOnly')
    res.setHeader('cache-control', 'public, max-age=60')
    res.end('ok')
  })
  const origin = await listen(upstream)
  t.after(() => close(upstream))
  const fixture = await consoleFixture(origin)
  t.after(fixture.stop)
  const self = '/api/platform/v1/runtime/self'
  const posts = [`${self}/applied`, `${self}/console-probes/redeem`]
  const auth = { authorization: `Bearer momo_runtime_${'A'.repeat(43)}` }
  const get = await fetch(`${fixture.origin}${self}`, { headers: auth })
  assert.equal(get.status, 200)
  assert.equal(get.headers.get('set-cookie'), null)
  assert.equal(get.headers.get('cache-control'), 'no-store')
  for (const path of posts) {
    const headers = { ...auth, 'content-type': 'application/json' }
    assert.equal(await submitBody(fixture.origin, [], 4_097, path, 'POST', headers), 413)
    assert.equal(await submitBody(fixture.origin, [Buffer.alloc(2_048), Buffer.alloc(2_049)], undefined, path, 'POST', headers), 413)
    assert.equal(await submitBody(fixture.origin, [Buffer.alloc(2_048), Buffer.alloc(2_048)], undefined, path, 'POST', headers), 200)
    assert.equal(await submitBody(fixture.origin, [], 0, path, 'GET', headers), 404)
    assert.equal(await submitBody(fixture.origin, [], 0, `${path}?`, 'POST', headers), 400)
    assert.equal(await submitBody(fixture.origin, [], 0, `${path}/`, 'POST', headers), 404)
    assert.equal(await submitBody(fixture.origin, [], 0, path.replace('/self/', '/%73elf/'), 'POST', headers), 400)
    assert.equal(await submitBody(fixture.origin, [], 0, path.replace('/self/', '/%2e/self/'), 'POST', headers), 400)
  }
  for (const extra of [{ cookie: 'fixture=browser-value' }, { origin: fixture.origin }]) {
    assert.equal((await fetch(`${fixture.origin}${self}`, { headers: { ...auth, ...extra } })).status, 401)
    for (const path of posts) assert.equal((await fetch(`${fixture.origin}${path}`, { method: 'POST', headers: { ...auth, ...extra }, body: '{}' })).status, 401)
  }
  assert.equal((await fetch(`${fixture.origin}${self}`, { headers: { authorization: 'Bearer fixture-account-token' } })).status, 401)
  assert.equal(await submitBody(fixture.origin, [], 1, self, 'GET', auth), 400)
  assert.equal(await submitBody(fixture.origin, [], 0, '/api/internal/momo/workspace-console', 'POST', auth), 404)
  assert.deepEqual(seen, [
    { path: self, method: 'GET', authorization: auth.authorization, cookie: undefined, origin: undefined, size: 0 },
    ...posts.map(path => ({ path, method: 'POST', authorization: auth.authorization, cookie: undefined, origin: undefined, size: 4_096 })),
  ])
})

test('closing a workspace report in the browser closes the upstream Nitro request', { timeout: 10_000 }, async t => {
  const arrived = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const path = `/api/platform/v1/workspaces/${randomUUID()}/runtime-usage?month=2026-11`
  const upstream = createServer((request, response) => {
    if (request.url !== path) { response.writeHead(404).end(); return }
    response.once('close', closed.resolve)
    arrived.resolve()
  })
  const fixture = await consoleFixture(await listen(upstream))
  t.after(async () => { await fixture.stop(); await close(upstream) })
  const attempted = httpRequest(fixture.origin + path)
  attempted.once('error', () => {})
  attempted.end()
  t.after(() => attempted.destroy())
  await arrived.promise
  attempted.destroy()
  assert.equal(await Promise.race([closed.promise.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 1_000).unref())]), true)
})

test('production proxy bounds exact brand template creation and revision POSTs at 512 KiB', { timeout: 30_000 }, async t => {
  const received: { path: string; size: number }[] = []
  const upstream = createServer(async (req, res) => {
    let size = 0
    for await (const chunk of req) size += chunk.byteLength
    received.push({ path: req.url!, size })
    res.end('ok')
  })
  const origin = await listen(upstream)
  t.after(() => close(upstream))
  const fixture = await consoleFixture(origin)
  t.after(fixture.stop)
  const base = '/api/platform/v1/operations/brand-templates'
  const id = randomUUID()
  const chunks = [Buffer.alloc(256 * 1024), Buffer.alloc(256 * 1024)]
  for (const path of [base, `${base}/${id}/revisions`]) {
    assert.equal(await submitBody(fixture.origin, chunks, undefined, path), 200)
    assert.equal(await submitBody(fixture.origin, [...chunks, Buffer.from('x')], undefined, path), 413)
    assert.equal(await submitBody(fixture.origin, [], 524_289, path), 413)
    assert.equal(await submitBody(fixture.origin, [], 65_537, path, 'PATCH'), 413)
  }
  for (const path of [`${base}?`, `${base}/`, `${base}/%2e`, `${base}/${id}/%72evisions`, `${base}/${id}/revisions?unused=1`,
    `${base}/${id.toUpperCase()}/revisions`, `${base}/${id}/apply`, `${base}/${id}/archive`, '/api/platform/v1/operations/software/plans']) {
    assert.equal(await submitBody(fixture.origin, [], 65_537, path), 413, path)
  }
  assert.deepEqual(received, [base, `${base}/${id}/revisions`].map(path => ({ path, size: 524_288 })))
})

test('production console and platform accept maximum settings assets through both HTTP hops', { timeout: 60_000 }, async t => {
  const database = await createFixtureDatabase(t.signal)
  let consoleServer: Awaited<ReturnType<typeof consoleFixture>> | undefined
  const mailbox = createMailbox()
  const config = createTestConfig('http://127.0.0.1:1')
  const platform = createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail })
  t.after(async () => {
    try { await consoleServer?.stop() } finally { try { await close(platform) } finally { await database.close() } }
  })
  const platformOrigin = await listen(platform)
  const console = await consoleFixture(platformOrigin)
  consoleServer = console
  config.allowedOrigins.push(console.origin)
  const send = (path: string, body: unknown, cookie?: string, method: 'POST' | 'PATCH' = 'POST') => fetch(`${console.origin}${path}`, { method,
    headers: { origin: console.origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) })
  const email = 'settings-proxy@example.test'
  assert.equal((await send('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' })).status, 200)
  const otp = mailbox.messages.at(-1)?.text.match(/\b\d{8}\b/u)?.[0]
  assert(otp)
  const login = await send('/api/auth/sign-in/email-otp', { email, otp })
  assert.equal(login.status, 200)
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  assert(cookie)
  const prefix = '/api/platform/v1'
  const org = await send(`${prefix}/organizations`, { name: 'Settings proxy fixture' }, cookie)
  assert.equal(org.status, 201)
  const { organization: { id: organizationId } } = await org.json()
  const workspace = await send(`${prefix}/workspaces`, { organizationId, name: 'Proxy workspace', slug: 'settings-proxy' }, cookie)
  assert.equal(workspace.status, 201)
  const { workspace: { id } } = await workspace.json()
  await transaction(database.pool, async client => {
    const now = await databaseTime(client)
    await replaceWorkspaceEntitlementSource(client, { workspaceId: id, sourceKind: 'direct_operator', actor: { kind: 'operator', id: 'proxy-fixture' }, now,
      previousSourceId: null, nextSource: { id, grants: [{ feature: 'branding', expiresAt: new Date(now.getTime() + 3_600_000) }] } })
  })
  const image = (length: number) => `data:image/svg+xml,${'a'.repeat(length - 'data:image/svg+xml,'.length)}`
  const brand = { name: 'Fixture brand', logo: image(300_000), favicon: image(120_000) }
  const path = `${prefix}/workspaces/${id}/settings`
  const saved = await send(path, { expectedRevision: 0, value: { brand, budgets: {}, billing: {} } }, cookie, 'PATCH')
  assert.equal(saved.status, 200)
  const body = await saved.json()
  assert.equal(body.desired.revision, 1)
  assert.deepEqual(body.desired.value.brand, brand)
  assert.equal(body.sync.state, 'not_bound')
  const fetched = await fetch(`${console.origin}${path}`, { headers: { cookie } })
  assert.deepEqual(await fetched.json(), body)
})

test('production proxy strips browser identity, forwards cookies and keeps its secret server-side', async () => {
  let forwarded = 0
  const upstream = createServer(async (req, res) => {
    forwarded++
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    res.setHeader('content-type', 'application/json')
    res.setHeader('set-cookie', 'fixture-session=server-value; HttpOnly; SameSite=Lax; Path=/')
    if (req.url === '/api/auth/sign-in/email-otp') res.setHeader('set-auth-token', 'synthetic-bearer')
    res.end(JSON.stringify({ headers: req.headers, body: Buffer.concat(chunks).toString() }))
  })
  const upstreamOrigin = await listen(upstream)
  const secret = 'fixture-proxy-secret-never-for-browser'
  const configured = await consoleFixture(upstreamOrigin, secret)
  const unconfigured = await consoleFixture(upstreamOrigin)
  try {
    for (const [fixture, configuredIdentity] of [[configured, true], [unconfigured, false]] as const) {
      const response = await fetch(`${fixture.origin}/api/platform/v1/echo`, {
        method: 'POST', headers: { 'content-type': 'application/json', cookie: 'fixture-session=browser-value', 'x-momo-client-ip': '203.0.113.23', 'x-momo-proxy-secret': 'browser-supplied-secret', 'x-forwarded-for': '203.0.113.24' }, body: JSON.stringify({ fixture: true }),
      })
      assert.equal(response.status, 200)
      assert.match(response.headers.get('set-cookie') ?? '', /fixture-session=server-value/)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      const result = await response.json()
      assert.equal(result.headers.cookie, 'fixture-session=browser-value')
      assert.equal(result.body, '{"fixture":true}')
      assert.equal(result.headers['x-momo-proxy-secret'], configuredIdentity ? secret : undefined)
      assert.equal(result.headers['x-momo-client-ip'], configuredIdentity ? '127.0.0.1' : undefined)
      const html = await (await fetch(`${fixture.origin}/login`)).text()
      assert.ok(!html.includes(secret))
    }
    const authResponse = await fetch(`${configured.origin}/api/auth/sign-in/email-otp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(authResponse.status, 200)
    assert.equal(authResponse.headers.get('set-auth-token'), null)
    assert.match(authResponse.headers.get('set-cookie') ?? '', /fixture-session=server-value/)
    const before = forwarded
    assert.equal((await fetch(`${configured.origin}/api/unsupported`)).status, 404)
    assert.equal(forwarded, before)
  } finally {
    await configured.stop()
    await unconfigured.stop()
    await close(upstream)
  }
})

test('server-rendered page returns the renewed platform cookie to the browser', { timeout: 60_000 }, async () => {
  const database = await createFixtureDatabase()
  const mailbox = createMailbox()
  const config = createTestConfig('http://127.0.0.1:3001')
  const platform = createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail })
  let consoleServer: Awaited<ReturnType<typeof consoleFixture>> | undefined
  try {
    const origin = await listen(platform)
    const email = 'ssr-renewal@example.test'
    const auth = (path: string, body: unknown) => fetch(`${origin}/api/auth/${path}`, {
      method: 'POST', headers: { origin: config.origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.equal((await auth('email-otp/send-verification-otp', { email, type: 'sign-in' })).status, 200)
    const otp = mailbox.messages.at(-1)!.text.match(/\b\d{8}\b/)![0]
    const signedIn = await auth('sign-in/email-otp', { email, otp })
    assert.equal(signedIn.status, 200)
    const cookie = signedIn.headers.getSetCookie().map(item => item.split(';')[0]).join('; ')
    const { user } = await signedIn.json() as { user: { id: string } }
    await database.pool.query('UPDATE "session" SET "expiresAt" = now() + interval \'5 days\', "updatedAt" = now() - interval \'2 days\' WHERE "userId" = $1', [user.id])
    consoleServer = await consoleFixture(origin)
    const page = await fetch(`${consoleServer.origin}/workspaces`, { headers: { cookie }, redirect: 'error' })
    assert.equal(page.status, 200)
    assert.equal(page.headers.get('cache-control'), 'private, no-store')
    const renewed = page.headers.getSetCookie().filter(item => item.includes('session_token='))
    assert.equal(renewed.length, 1)
    assert.match(renewed[0]!, /Max-Age=604800/)
    assert.match(renewed[0]!, /HttpOnly/i)
    assert.equal(page.headers.get('set-auth-token'), null)
    const html = await page.text()
    assert.match(html, /先创建一个组织/)
    const protectedRedirect = await fetch(`${consoleServer.origin}/workspaces`, { redirect: 'manual' })
    assert.equal(protectedRedirect.status, 302)
    assert.equal(protectedRedirect.headers.get('cache-control'), 'private, no-store')
    const assetPath = html.match(/(?:src|href)="([^" ]*\/_nuxt\/[^" ]+\.js)"/)?.[1]
    assert.ok(assetPath, 'SSR page links to a hashed JavaScript asset')
    const asset = await fetch(new URL(assetPath, consoleServer.origin))
    assert.equal(asset.status, 200)
    assert.match(asset.headers.get('cache-control') ?? '', /public, max-age=31536000, immutable/)
    for (const route of ['/models', '/usage', '/billing']) {
      const billingPage = await fetch(`${consoleServer.origin}${route}`, { headers: { cookie }, redirect: 'error' })
      assert.equal(billingPage.status, 200, `SSR ${route} succeeds`)
      const billingHtml = await billingPage.text()
      assert.match(billingHtml, /计费账户/)
      assert.match(billingHtml, /个人账户/)
      assert.match(billingHtml, /模型服务暂不可用|此账户尚未启用模型服务/)
    }
    const stored = await database.pool.query<{ renewed: boolean }>('SELECT "expiresAt" > now() + interval \'6 days\' AS renewed FROM "session" WHERE "userId" = $1', [user.id])
    assert.equal(stored.rows[0].renewed, true)
  } finally {
    await consoleServer?.stop()
    await close(platform)
    await database.close()
  }
})

function proxyRequest(origin: string, path: string, headers: Record<string, string>) {
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders }>((resolve, reject) => {
    const outgoing = httpRequest(`${origin}${path}`, { headers }, response => {
      response.resume()
      response.once('end', () => resolve({ status: response.statusCode!, headers: response.headers }))
    })
    outgoing.on('error', reject).end()
  })
}

test('OIDC proxy verifies the raw console authority, preserves both cookies and never follows the callback redirect', async t => {
  const consoleOrigin = 'https://console.fixture.test'
  const authority = new URL(consoleOrigin).host
  const callback = '/api/auth/momo-oidc/callback/ab123456-7890-4a23-9bcd-ef1234567890?code=synthetic&state=synthetic'
  const ownerRoute = '/api/platform/v1/organizations/ab123456-7890-4a23-9bcd-ef1234567890/oidc/self'
  const cookies = ['momo_oidc_fixture=; Max-Age=0; HttpOnly; Path=/api/auth/momo-oidc/callback', 'better-auth.session_token=synthetic; HttpOnly; Path=/; Expires=Wed, 25 Nov 2026 08:00:00 GMT']
  const observed: { url?: string; authority?: string | string[]; proxySecret?: string | string[]; forwardedHost?: string | string[] }[] = []
  const secret = 'fixture-oidc-proxy-secret-never-for-browser'
  const upstream = createServer((incoming, outgoing) => {
    observed.push({ url: incoming.url, authority: incoming.headers['x-momo-console-authority'], proxySecret: incoming.headers['x-momo-proxy-secret'], forwardedHost: incoming.headers['x-forwarded-host'] })
    if (incoming.url === callback) {
      outgoing.writeHead(303, { location: `${consoleOrigin}/workspaces`, 'set-cookie': cookies, 'set-auth-token': 'synthetic-bearer', 'access-control-expose-headers': 'set-auth-token, X-Keep' })
    }
    outgoing.end()
  })
  const upstreamOrigin = await listen(upstream)
  t.after(() => close(upstream))
  const fixture = await consoleFixture(upstreamOrigin, secret, undefined, { origin: consoleOrigin })
  t.after(fixture.stop)
  observed.length = 0
  for (const path of [callback, ownerRoute]) {
    const spoof = await proxyRequest(fixture.origin, path, { host: 'elsewhere.fixture.test', 'x-forwarded-host': authority, 'x-momo-console-authority': authority, 'x-momo-proxy-secret': secret })
    assert.equal(spoof.status, 403)
    assert.equal(spoof.headers['referrer-policy'], 'no-referrer')
  }
  assert.equal(observed.length, 0)
  const wrongOrigin = await proxyRequest(fixture.origin, callback, { host: authority, origin: 'https://elsewhere.fixture.test' })
  assert.equal(wrongOrigin.status, 403)
  assert.equal(observed.length, 0)
  const canonical = await proxyRequest(fixture.origin, callback, { host: authority, 'x-momo-console-authority': 'bad.fixture.test', 'x-forwarded-host': 'bad.fixture.test', 'x-momo-proxy-secret': 'untrusted' })
  assert.equal(canonical.status, 303)
  assert.equal(canonical.headers.location, `${consoleOrigin}/workspaces`)
  assert.deepEqual(canonical.headers['set-cookie'], cookies)
  assert.equal(canonical.headers['set-auth-token'], undefined)
  assert.equal(canonical.headers['access-control-expose-headers'], 'X-Keep')
  assert.equal(canonical.headers['referrer-policy'], 'no-referrer')
  assert.deepEqual(observed, [{ url: callback, authority, proxySecret: secret, forwardedHost: undefined }])
  assert.equal((await proxyRequest(fixture.origin, '/api/platform/v1/echo', { host: authority, 'x-momo-console-authority': 'untrusted' })).status, 200)
  assert.equal(observed.at(-1)?.authority, undefined)
})

test('workspace portal proxy preserves exact bounded paths and forbids account bearer inputs', { timeout: 30_000 }, async t => {
  const seen: string[] = []
  const upstream = createServer((req, res) => { seen.push(req.url!); req.resume(); req.once('end', () => res.end('ok')) })
  const origin = await listen(upstream)
  t.after(() => close(upstream))
  const fixture = await consoleFixture(origin)
  t.after(fixture.stop)
  const portal = '/api/platform/v1/portal/people?workspace=fixture-a'
  const action = `/api/platform/v1/workspaces/${randomUUID()}/slack/resource-a/setup-request`
  const raw = (path: string, headers?: Record<string, string>) => new Promise<number>((resolve, reject) => {
    const call = httpRequest(fixture.origin, { path, headers, signal: AbortSignal.timeout(5_000) }, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode!))
    })
    call.once('error', reject).end()
  })
  assert.equal(await raw(portal.replace('/portal/', '/other/%2e%2e/portal/')), 400)
  assert.equal(await raw(`${portal}#fragment`), 400)
  assert.equal(await raw(portal, { authorization: 'Bearer fixture-only' }), 401)
  assert.equal(await submitBody(fixture.origin, [], 4_097, action, 'POST'), 413)
  assert.deepEqual(seen, [])
  assert.equal(await raw(portal, { cookie: 'fixture=account' }), 200)
  assert.deepEqual(seen, [portal])
})
