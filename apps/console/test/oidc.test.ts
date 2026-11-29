import assert from 'node:assert/strict'
import { test } from 'node:test'
import { oidcReturnPath } from '../../../packages/platform-contracts/src/oidc.ts'
import { oidcAuthorizationDestination, oidcNotice, oidcOrganizationCode, oidcPageAllowed } from '../app/utils/oidc.ts'

const organization = '3a582601-d3fe-4a22-902a-c297fd7f5dde'
const request = 'b0136921-fdef-4d53-96ff-c350615cc4ad'

test('enterprise entry accepts one private organization code and only resumes an exact workspace request', () => {
  assert.equal(oidcOrganizationCode(organization.toUpperCase()), organization)
  assert.equal(oidcOrganizationCode([organization, organization]), '')
  assert.equal(oidcOrganizationCode('wrong'), '')
  assert.equal(oidcReturnPath(`/connect?request=${request}`, 'login'), `/connect?request=${request}`)
  for (const next of ['/devices', '/enroll?code=1234', '/invitations/private', '//outside.test', '/%2foutside.test', '/connect?request=x', `/connect?request=${request}&request=${request}`, `/connect?request=${request}#person`, `/x/../connect?request=${request}`]) {
    assert.equal(oidcReturnPath(next, 'login'), '/workspaces', next)
  }
  assert.equal(oidcReturnPath(`/connect?request=${request}`, 'link'), '/settings?section=oidc')
})

test('enterprise redirects require HTTPS unless both endpoints are loopback and error copy is fixed', () => {
  const consoleOrigin = 'https://console.example.test'
  assert.equal(oidcAuthorizationDestination('https://issuer.example.test/authorize?state=fixture', consoleOrigin), 'https://issuer.example.test/authorize?state=fixture')
  for (const url of ['javascript:alert(1)', '//issuer.example.test', 'http://issuer.example.test', 'https://name:pw@issuer.example.test', 'https://issuer.example.test/a#bad', 'https:\\issuer.example.test', 'http://127.0.0.1:8080']) {
    assert.equal(oidcAuthorizationDestination(url, consoleOrigin), null, url)
  }
  assert.equal(oidcAuthorizationDestination('http://127.0.0.1:8080/authorize', 'http://localhost:3001'), 'http://127.0.0.1:8080/authorize')
  assert.equal(oidcNotice('denied'), '企业登录未完成，请重试或使用邮箱验证码登录。')
  assert.equal(oidcNotice('upstream-private-error'), '')
  assert.equal(oidcNotice(['denied', 'unavailable']), '')
})

test('enterprise sessions can navigate only to workspaces and workspace approval', () => {
  for (const path of ['/workspaces', '/connect']) assert.equal(oidcPageAllowed(path), true)
  for (const path of ['/', '/login', '/devices', '/members', '/models', '/billing', '/settings', '/workspaces/create', '/connect/other']) assert.equal(oidcPageAllowed(path), false)
})
