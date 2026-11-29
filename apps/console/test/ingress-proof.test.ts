import assert from 'node:assert/strict'
import { createServer, request, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { consoleClientAddress, stripIngressMetadata } from '../server/utils/ingress-proof.ts'

const secret = 'fixture-console-ingress-' + 'i'.repeat(32)
const proof = { ingressPeers: '::ffff:127.0.0.1,::1', ingressSecret: secret, platformProxySecret: 'fixture-console-platform-' + 'p'.repeat(32) }

test('console ingress verifies the socket hop and removes identity metadata before forwarding', async t => {
  let config = { ...proof }
  const server = createServer((incoming, response) => {
    try {
      const address = consoleClientAddress(incoming, config)
      stripIngressMetadata(incoming)
      response.end(JSON.stringify({ address, headers: incoming.headers }))
    } catch (error) {
      response.statusCode = error instanceof Error && error.message === 'Invalid ingress configuration' ? 503 : 400
      response.end('{}')
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const port = (server.address() as AddressInfo).port
  const send = (headers: IncomingHttpHeaders | string[] = {}) => new Promise<{ status: number; data: { address?: string; headers?: IncomingHttpHeaders } }>((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, path: '/', headers, agent: false }, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode!, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
      response.on('error', reject)
    })
    outgoing.on('error', reject); outgoing.end()
  })
  const spoofed = { forwarded: 'for=198.51.100.1', 'x-forwarded-for': '198.51.100.2', 'x-real-ip': '198.51.100.3',
    'cf-connecting-ip': '198.51.100.4', 'x-momo-client-ip': '198.51.100.5', 'x-momo-proxy-secret': 'client-secret',
    'x-momo-console-authority': 'elsewhere.test', 'x-momo-custom': 'untrusted' }
  assert.equal((await send(spoofed)).data.address, '127.0.0.1')
  const accepted = await send({ ...spoofed, 'x-momo-ingress-ip': '::ffff:203.0.113.10', 'x-momo-ingress-secret': secret })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.data.address, '203.0.113.10')
  for (const name of [...Object.keys(spoofed), 'x-momo-ingress-ip', 'x-momo-ingress-secret']) assert.equal(accepted.data.headers?.[name], undefined)
  for (const headers of [
    { 'x-momo-ingress-ip': '203.0.113.10' }, { 'x-momo-ingress-secret': secret },
    { 'x-momo-ingress-ip': '203.0.113.10', 'x-momo-ingress-secret': 'wrong' },
    { 'x-momo-ingress-ip': '203.0.113.10, 203.0.113.11', 'x-momo-ingress-secret': secret },
    { 'x-momo-ingress-ip': 'fe80::1%lo0', 'x-momo-ingress-secret': secret },
    ['host', 'console.test', 'x-momo-ingress-ip', '203.0.113.10', 'X-MoMo-Ingress-Ip', '203.0.113.10', 'x-momo-ingress-secret', secret],
    ['host', 'console.test', 'x-momo-ingress-ip', '203.0.113.10', 'x-momo-ingress-secret', secret, 'X-MoMo-Ingress-Secret', secret],
  ]) assert.equal((await send(headers)).status, 400)
  config = { ...proof, ingressPeers: '192.0.2.10' }
  const untrusted = await send({ 'x-momo-ingress-ip': '203.0.113.10', 'x-momo-ingress-secret': secret })
  assert.equal(untrusted.status, 200)
  assert.equal(untrusted.data.address, '127.0.0.1')
  assert.equal(untrusted.data.headers?.['x-momo-ingress-secret'], undefined)
  for (const invalid of [
    { ingressPeers: '' }, { ingressSecret: '' }, { ingressPeers: '127.0.0.0/8' }, { ingressPeers: 'localhost' },
    { ingressPeers: '127.0.0.1,' }, { ingressSecret: 'replace-with-an-independent-random-secret' },
    { ingressSecret: proof.platformProxySecret }, { ingressSecret: 'short' },
  ]) {
    config = { ...proof, ...invalid }
    assert.equal((await send()).status, 503)
  }
  config = { ...proof, ingressPeers: '', ingressSecret: '' }
  assert.equal((await send(spoofed)).data.address, '127.0.0.1')
})
