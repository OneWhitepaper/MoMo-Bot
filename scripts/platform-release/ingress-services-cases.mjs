import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'

const source = '127.0.0.4'
const edgePort = 9443
const platformPort = 8802
const otpPath = '/api/auth/email-otp/send-verification-otp'
const api = '/api/platform/v1'
const desktop = '/api/desktop'
const json = (value) => JSON.stringify(value)
const testCookie = '__Secure-fixture-incoming=private-fixture-cookie-canary'
const testToken = 'Bearer private-fixture-bearer-canary'

export function ingressServiceClient(ca) {
  return (url, { method = 'GET', localAddress = source, rawHeaders = {}, body, targetHost, direct = false } = {}) => {
    const target = new URL(url)
    const pair = (Array.isArray(rawHeaders) ? rawHeaders : Object.entries(rawHeaders).flat())
    const headers = ['Host', targetHost ?? target.host, ...pair]
    if (body !== undefined) headers.push('Content-Length', String(Buffer.byteLength(body)))
    return new Promise((resolve, reject) => {
      const request = direct ? httpRequest : httpsRequest
      const outgoing = request({ hostname: '127.0.0.1', port: direct ? platformPort : edgePort,
        ...(direct ? {} : { servername: target.hostname, ca }), path: `${target.pathname}${target.search}`,
        localAddress, agent: false, method, headers }, incoming => {
        let text = '', bytes = 0
        incoming.setEncoding('utf8')
        incoming.on('error', reject)
        incoming.on('data', part => {
          bytes += Buffer.byteLength(part)
          if (bytes > 2 * 1024 * 1024) return incoming.destroy(new Error('Fixture response exceeded limit'))
          text += part
        })
        incoming.on('end', () => {
          let value
          try { value = JSON.parse(text) } catch { /* The console returns HTML. */ }
          resolve({ status: incoming.statusCode, headers: incoming.headers, text, value })
        })
      })
      outgoing.setTimeout(7000, () => outgoing.destroy(new Error('Fixture request deadline exceeded')))
      outgoing.on('error', reject)
      outgoing.end(body)
    })
  }
}

function expectStatus(response, value, label, receipts, sourceUrl) {
  let redirect
  if (response.headers.location && sourceUrl) {
    const actual = new URL(response.headers.location, sourceUrl)
    redirect = { origin: actual.origin, path: actual.pathname, exactSelfRedirect: actual.href === sourceUrl, setCookie: !!response.headers['set-cookie'], referrerPolicy: response.headers['referrer-policy'] ?? null }
  }
  receipts?.push({ request: label, status: response.status, ...(redirect ? { redirect } : {}) })
  assert.equal(response.status, value, `${label} HTTP status`)
  return response
}
function expectCode(response, code, label) {
  assert.ok(response.value?.error?.code === code, `${label} platform error code`)
}
function ownHeaders(origin, cookie, rest = {}) {
  return { 'content-type': 'application/json', ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}), ...rest }
}
function privateResponse(response, sentinels) {
  const value = `${response.text}\n${json(response.headers)}`
  assert.ok(sentinels.every(secret => !value.includes(secret)), 'Private fixture context appeared in response')
}

export async function runIngressServiceCases({ call, settings, cases, leakChecks, bindRuntime, runModels }) {
  const { consoleOrigin, platformOrigin, mode, ingressSecret, proxySecret } = settings
  const consoleCall = (path, options) => call(`${consoleOrigin}${path}`, options)
  const machineCall = (path, options) => call(`${platformOrigin}${path}`, options)
  const post = (body, rawHeaders) => ({ method: 'POST', body: json(body), rawHeaders })
  const loginEmail = 'ingress-owner@example.test'
  let cookie, deviceToken, userCode, workspace, organizationId
  const workspaceName = 'Ingress fixture workspace'
  const leakSentinels = [testCookie, testToken, 'private-fixture-cookie-canary', 'private-fixture-bearer-canary', '203.0.113.77', '203.0.113.78']
  leakChecks.push(...leakSentinels)
  async function qualify(id, task) {
    const requests = []
    try {
      const evidence = await task((reply, code, label, sourceUrl) => expectStatus(reply, code, label, requests, sourceUrl))
      cases.push({ id, status: 'passed', requests, ...(evidence === undefined ? {} : { evidence }) })
    }
    catch (error) { cases.push({ id, status: 'failed', requests, error: error instanceof Error ? error.message.slice(0, 180) : 'Fixture assertion failed' }) }
  }

  await qualify('cookie-login-create-organization-and-workspace-ssr', async check => {
    check(await consoleCall('/login'), 200, 'GET login HTML')
    check(await consoleCall(otpPath, post({ email: loginEmail, type: 'sign-in' }, ownHeaders(consoleOrigin))), 200, 'send synthetic OTP')
    const otp = await readFile('/tmp/mail/ingress-owner', 'utf8')
    assert.ok(/^\d{8}$/u.test(otp), 'Fixture mailbox did not capture a synthetic OTP')
    const signed = check(await consoleCall('/api/auth/sign-in/email-otp', post({ email: loginEmail, otp }, ownHeaders(consoleOrigin))), 200, 'sign in via edge and Nitro')
    const setCookies = signed.headers['set-cookie'] ?? []
    const set = setCookies.find(value => value.startsWith('__Secure-better-auth.session_token='))
    assert.ok(set && /;\s*Secure\b/iu.test(set) && /;\s*HttpOnly\b/iu.test(set) && /;\s*SameSite=Lax\b/iu.test(set) && !/;\s*Domain=/iu.test(set), 'Session cookie must be secure, host only and HttpOnly')
    cookie = set.split(';', 1)[0]
    leakChecks.push(cookie, cookie.split('=').slice(1).join('='))
    const account = check(await consoleCall(`${api}/session`, { rawHeaders: { cookie } }), 200, 'read account session through Nitro')
    assert.ok(account.value?.user?.email === loginEmail, 'Actual session does not match synthetic account')
    const organization = check(await consoleCall(`${api}/organizations`, post({ name: 'Ingress test organization' }, ownHeaders(consoleOrigin, cookie))), 201, 'create organization').value?.organization
    assert.ok(organization?.id, 'Missing synthetic organization ID')
    workspace = check(await consoleCall(`${api}/workspaces`, post({ organizationId: organization.id, name: workspaceName, slug: 'ingress-test' }, ownHeaders(consoleOrigin, cookie))), 201, 'register workspace metadata').value?.workspace
    assert.ok(workspace?.id, 'Missing synthetic workspace ID')
    const ssr = check(await consoleCall('/workspaces', { rawHeaders: { cookie } }), 200, 'workspace SSR with secure cookie')
    assert.ok(ssr.text.includes(workspaceName), 'Workspace SSR did not render the persisted workspace')
    privateResponse(ssr, leakChecks)
    organizationId = organization.id
  })

  await qualify('desktop-enrollment-approval-session-and-credential-purposes', async check => {
    assert.ok(cookie && organizationId, 'Account fixture did not create its organization')
    const publicConfig = await machineCall('/api/public/config')
    check(publicConfig, 200, 'direct machine public config')
    assert.deepEqual(publicConfig.value, { desktopContractVersion: 1, capabilities: { desktopEnrollment: true, deviceRenewal: 1 } })
    const enrollment = check(await machineCall(`${desktop}/enrollment`, post({ deviceName: 'Ingress fixture desktop', platform: 'linux' }, ownHeaders())), 200, 'start desktop enrollment').value
    assert.ok(/^[A-Za-z0-9_-]{43}$/u.test(enrollment?.deviceCode) && /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/u.test(enrollment?.userCode), 'Enrollment did not return separate codes')
    userCode = enrollment.userCode
    leakChecks.push(enrollment.deviceCode)
    assert.ok(enrollment.verificationUriComplete === `${platformOrigin}/enroll?code=${userCode}`, 'Wrong enrollment origin')
    const enrollmentPath = `${api}/desktop-enrollments/${userCode}`
    check(await consoleCall(enrollmentPath, { rawHeaders: { cookie } }), 200, 'review enrollment as account')
    check(await consoleCall(`${enrollmentPath}/approve`, post({ organizationId }, ownHeaders(consoleOrigin, cookie))), 200, 'approve enrollment as account')
    const delivery = check(await machineCall(`${desktop}/enrollment/token`, post({ deviceCode: enrollment.deviceCode }, ownHeaders())), 200, 'redeem enrollment using machine code').value
    assert.ok(/^omd_[A-Za-z0-9_-]{43}$/u.test(delivery?.accessToken), 'Expected a device credential')
    deviceToken = delivery.accessToken
    leakChecks.push(deviceToken)
    const session = check(await machineCall(`${desktop}/session`, { rawHeaders: { authorization: `Bearer ${deviceToken}` } }), 200, 'read session using desktop credential')
    assert.ok(session.value?.device?.id === delivery.device?.id, 'Desktop session does not represent the enrolled device')
    const wrongMachine = check(await machineCall(`${desktop}/session`, { rawHeaders: { cookie } }), 401, 'reject account cookie for machine session')
    expectCode(wrongMachine, 'invalid_desktop_token', 'desktop account denial')
    const wrongAccount = check(await consoleCall(`${api}/session`, { rawHeaders: { authorization: `Bearer ${deviceToken}` } }), 401, 'reject desktop credential for account session')
    privateResponse(wrongAccount, leakChecks)
  })

  await qualify('enrollment-landing-reaches-console', async check => {
    assert.ok(userCode && cookie, 'Enrollment fixture did not receive a user code')
    const path = `/enroll?code=${userCode}`
    if (mode === 'split') {
      const first = check(await machineCall(path), 303, 'split platform enrollment redirect', `${platformOrigin}${path}`)
      assert.ok(first.headers.location === `${consoleOrigin}${path}`, 'Enrollment did not redirect to the canonical console origin')
    }
    const html = check(await consoleCall(path, { rawHeaders: { cookie } }), 200, 'render enrollment approval in console', `${consoleOrigin}${path}`)
    assert.ok(html.text.includes('连接组织设备'), 'Enrollment landing did not render the console')
    privateResponse(html, leakChecks)
  })

  await qualify('two-actual-socket-sources-each-have-an-independent-otp-quota', async check => {
    const addresses = ['127.0.0.2', '127.0.0.3']
    const mailBefore = (await readdir('/tmp/mail')).length
    for (const [number, localAddress] of addresses.entries()) {
      for (let i = 1; i <= 6; i++) {
        const target = i % 2 ? '203.0.113.77' : '203.0.113.78'
        const rawHeaders = ['content-type', 'application/json', 'Origin', consoleOrigin, 'Forwarded', `for=${target}`,
          'X-Forwarded-For', `${target}, 127.0.0.1`, 'x-forwarded-for', '198.51.100.21', 'X-Real-IP', target,
          'CF-Connecting-IP', target, 'X-MoMo-Client-IP', target, 'X-MoMo-Proxy-Secret', 'invalid-fixture-proof',
          'X-MoMo-Ingress-Ip', target, 'x-momo-ingress-ip', '198.51.100.66', 'X-MoMo-Ingress-Secret', 'other-fixture-proof']
        const response = await consoleCall(otpPath, { ...post({ email: `quota-${number}-${i}@example.test`, type: 'sign-in' }, rawHeaders), localAddress })
        check(response, i < 6 ? 200 : 429, `source ${number + 1} attempt ${i}`)
        privateResponse(response, leakChecks)
      }
    }
    assert.equal((await readdir('/tmp/mail')).length - mailBefore, 10, 'Exactly ten messages were delivered for the two socket sources')
    for (const [number, localAddress] of addresses.entries()) {
      const response = await machineCall(otpPath, { ...post({ email: `wrong-peer-${number}@example.test`, type: 'sign-in' }, ownHeaders(platformOrigin, undefined, {
        'x-momo-ingress-ip': '203.0.113.77', 'x-momo-ingress-secret': ingressSecret, 'x-momo-proxy-secret': proxySecret, 'x-momo-client-ip': '203.0.113.78',
      })), direct: true, localAddress })
      check(response, 429, `direct traffic from source ${number + 1} ignored out-of-peer proof headers`)
      privateResponse(response, leakChecks)
    }
    const wrongSecret = await machineCall(otpPath, { ...post({ email: 'wrong-secret@example.test', type: 'sign-in' }, ownHeaders(platformOrigin, undefined, {
      'x-momo-ingress-ip': '203.0.113.77', 'x-momo-ingress-secret': 'wrong-fixture-secret',
    })), direct: true, localAddress: '127.0.0.1' })
    check(wrongSecret, 400, 'trusted peer cannot use wrong ingress secret')
    expectCode(wrongSecret, 'invalid_ingress_proof', 'wrong direct ingress secret')
    assert.equal((await readdir('/tmp/mail')).length - mailBefore, 10, 'Rejected direct attestations did not send OTPs')
  })

  await qualify('wrong-host-private-paths-and-machine-purpose-denial', async check => {
    check(await consoleCall('/', { targetHost: 'wrong.fixture.test:9443' }), 421, 'wrong Host for verified SNI')
    check(await consoleCall('/', { rawHeaders: { connection: 'Upgrade', upgrade: 'websocket' } }), 404, 'upgrade explicitly unexposed')
    for (const path of ['/internal/momo/v1/recharge/cases', '/api/internal/momo/workspace-console', '/api/momo/private', '/api/user/self', '/api/subscription/admin', '/api/channel/', '/api/desktop/gateway/openai/v1/unknown']) {
      const response = check(await machineCall(path, { rawHeaders: { cookie: testCookie, authorization: testToken } }), 404, `edge denied ${path}`)
      privateResponse(response, leakChecks)
    }
    const runtime = check(await machineCall(`${api}/runtime/self`, { rawHeaders: { authorization: testToken } }), 401, 'runtime self machine route invalid credential')
    expectCode(runtime, 'invalid_runtime_credential', 'runtime self')
    const applied = check(await machineCall(`${api}/runtime/self/applied`, post({}, ownHeaders(undefined, undefined, { authorization: testToken }))), 401, 'runtime applied machine route invalid credential')
    expectCode(applied, 'invalid_runtime_credential', 'runtime applied')
    for (const path of ['/api/cloud/momo/v1/self', '/api/cloud/momo/v1/self/roster']) {
      const cloud = check(await machineCall(path, post({}, ownHeaders(undefined, undefined, { authorization: testToken }))), 401, `${path} invalid credential`)
      assert.ok(cloud.value?.error?.code, 'Cloud home machine route returned no platform contract error')
      privateResponse(cloud, leakChecks)
    }
    for (const protocol of ['openai/v1/responses', 'anthropic/v1/messages', 'openrouter/v1/chat/completions']) {
      const model = check(await machineCall(`${desktop}/gateway/${protocol}`, post({}, ownHeaders(undefined, undefined, { authorization: testToken }))), 401, `native model path ${protocol} requires model credential`)
      assert.ok(model.value?.error?.code, 'Model machine route returned no platform contract error')
      privateResponse(model, leakChecks)
    }
  })

  await qualify('registered-runtime-can-read-and-acknowledge-its-settings', async check => {
    assert.ok(workspace?.id, 'Account fixture did not create its workspace')
    const bound = await bindRuntime(workspace.id)
    assert.ok(/^momo_runtime_[A-Za-z0-9_-]{43}$/u.test(bound?.token) && bound.bindingId, 'Missing private fixture runtime binding')
    leakChecks.push(bound.token)
    const authorization = `Bearer ${bound.token}`
    const path = `${api}/runtime/self`
    const runtime = check(await machineCall(path, { rawHeaders: { authorization } }), 200, 'synthetic runtime reads through TLS machine path')
    assert.ok(runtime.headers['cache-control'] === 'no-store' && !runtime.headers['set-cookie'], 'Runtime snapshot returned browser session context or can be cached')
    const snapshot = runtime.value
    assert.ok(snapshot?.workspaceId === workspace.id && snapshot.bindingId === bound.bindingId && snapshot.accessState === 'registered' && snapshot.models === null, 'Runtime snapshot does not match its registered binding')
    assert.ok(snapshot.applyReceipt, 'Runtime snapshot has no apply receipt')
    privateResponse(runtime, leakChecks)
    leakChecks.push(snapshot.applyReceipt)
    check(await machineCall(path, { rawHeaders: { authorization, origin: consoleOrigin } }), 401, 'browser Origin is not a runtime client')
    check(await machineCall(path, { rawHeaders: { authorization, cookie } }), 401, 'browser cookie is not a runtime credential')
    const body = { version: 1, snapshotRevision: snapshot.revision, settingsRevision: snapshot.settingsRevision, issuedAt: snapshot.issuedAt,
      receipt: snapshot.applyReceipt, installed: { branding: 'default', budget: 'off', pricing: 'unset' } }
    for (const label of ['commit exact applied settings receipt', 'retry the same applied receipt']) {
      const reply = check(await machineCall(`${path}/applied`, post(body, ownHeaders(undefined, undefined, { authorization }))), 204, label)
      assert.ok(!reply.text && !reply.headers['set-cookie'], 'Runtime acknowledgement returned browser session context')
      privateResponse(reply, leakChecks)
    }
  })

  await qualify('ordinary-edge-upload-limit-remains-in-front-of-the-services', async check => {
    const headers = ownHeaders(consoleOrigin)
    check(await consoleCall(otpPath, { method: 'POST', body: ' '.repeat(65536), rawHeaders: headers }), 400, '64 KiB reaches platform JSON validation')
    const overflow = check(await consoleCall(otpPath, { method: 'POST', body: ' '.repeat(65537), rawHeaders: headers }), 413, 'ordinary upload limit rejected next byte')
    privateResponse(overflow, leakChecks)
    const callbackPath = '/api/momo/payments/zpay/notify'
    const incoming = { cookie: testCookie, authorization: testToken, 'x-momo-ingress-ip': '203.0.113.77', 'x-momo-ingress-secret': 'synthetic-not-verified', forwarded: 'for=203.0.113.78' }
    if (runModels) {
      check(await machineCall(callbackPath, { method: 'POST', body: 'x'.repeat(4096), rawHeaders: incoming }), 404, 'callback stays closed in native mode')
      check(await machineCall(callbackPath, { method: 'POST', body: 'x'.repeat(4097), rawHeaders: incoming }), 404, 'disabled callback denies before forwarding or limiting the body')
    } else {
      check(await machineCall(callbackPath, { method: 'POST', body: 'x'.repeat(4096), rawHeaders: incoming }), 204, '4 KiB reached synthetic callback sink without credentials')
      check(await machineCall(callbackPath, { method: 'POST', body: 'x'.repeat(4097), rawHeaders: incoming }), 413, 'callback upload limit rejected next byte')
    }
  })

  for (const path of ['/people?workspace=ingress-test', '/slack?workspace=ingress-test&bot=fixture-demo']) {
    await qualify(`canonical-${path.slice(1).split('?')[0]}-entry-without-cross-origin-credentials`, async check => {
      if (mode === 'split') {
        const sentinels = { cookie: testCookie, authorization: testToken }
        const direct = check(await machineCall(path, { direct: true, rawHeaders: sentinels }), 302, 'platform compatibility reference', `${platformOrigin}${path}`)
        assert.ok(direct.headers.location === `${consoleOrigin}${path}` && !direct.headers['set-cookie'], 'Platform compatibility response did not preserve exact path')
        const canonical = check(await machineCall(path, { rawHeaders: sentinels }), 302, 'edge split-origin compatibility redirect', `${platformOrigin}${path}`)
        assert.ok(canonical.headers.location === `${consoleOrigin}${path}` && !canonical.headers['set-cookie'] && canonical.headers['referrer-policy'] === 'no-referrer', 'Split edge location/header proof incorrect')
        privateResponse(canonical, leakChecks)
      }
      const next = check(await consoleCall(path), 302, 'console requires its own account login at the canonical path', `${consoleOrigin}${path}`)
      const location = new URL(next.headers.location ?? '/', consoleOrigin)
      assert.ok(location.origin === consoleOrigin && location.pathname === '/login' && location.searchParams.get('next') === path && !next.headers['set-cookie'], 'Canonical entry did not retain the exact sign-in return')
      privateResponse(next, leakChecks)
    })
  }
  await delay(20)
  if (runModels) {
    assert.ok(cookie && deviceToken && organizationId, 'Native fixture requires the enrolled synthetic desktop')
    await runModels({ cookie, deviceToken, organizationId, consoleCall, machineCall, qualify })
  }
}
