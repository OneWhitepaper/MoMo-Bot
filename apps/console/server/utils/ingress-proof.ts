import type { IncomingMessage } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

function normalizeIp(value: string): string | null {
  if (!isIP(value) || value.includes('%')) return null
  if (isIP(value) === 4) return value
  const canonical = new URL(`http://[${value}]`).hostname.slice(1, -1)
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/u.exec(canonical)
  if (!mapped) return canonical
  const high = Number.parseInt(mapped[1]!, 16), low = Number.parseInt(mapped[2]!, 16)
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`
}

export function consoleClientAddress(request: IncomingMessage, config: { ingressPeers?: unknown; ingressSecret?: unknown; platformProxySecret?: unknown }): string {
  // Nitro 2.13.6/node-mock-http 1.0.5 carry server-local fetch context on __unenv__, without a socket peer.
  const inherited = (request as IncomingMessage & { __unenv__?: { momoClientAddress?: unknown } }).__unenv__?.momoClientAddress
  if (!request.socket.remoteAddress && typeof inherited === 'string') {
    const address = normalizeIp(inherited)
    if (address) return address
  }
  const peer = normalizeIp(request.socket.remoteAddress ?? '') ?? 'unknown'
  if (!config.ingressPeers && !config.ingressSecret) return peer
  const invalidConfig = () => new Error('Invalid ingress configuration')
  const { ingressPeers, ingressSecret } = config
  if (typeof ingressPeers !== 'string' || typeof ingressSecret !== 'string' || !/^[\x21-\x7e]{32,256}$/u.test(ingressSecret)
    || ingressSecret.startsWith('replace-with') || ingressSecret === config.platformProxySecret) throw invalidConfig()
  const peers = ingressPeers.split(',').map(value => {
    const address = normalizeIp(value.trim())
    if (!address) throw invalidConfig()
    return address
  })
  if (!peers.includes(peer)) return peer
  const secret = request.headers['x-momo-ingress-secret'], claimed = request.headers['x-momo-ingress-ip']
  if (secret === undefined && claimed === undefined) return peer
  const invalid = () => new Error('Invalid ingress proof')
  const count = (name: string) => request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length
  if (count('x-momo-ingress-secret') !== 1 || count('x-momo-ingress-ip') !== 1
    || typeof secret !== 'string' || secret.length > 256 || typeof claimed !== 'string' || claimed.length > 45) throw invalid()
  const hash = (value: string) => createHash('sha256').update(value).digest()
  const address = normalizeIp(claimed)
  if (!address || !timingSafeEqual(hash(secret), hash(ingressSecret))) throw invalid()
  return address
}

export function stripIngressMetadata(request: IncomingMessage): void {
  for (const header of Object.keys(request.headers)) {
    if (header.startsWith('x-momo-') || ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'cf-connecting-ip'].includes(header)) delete request.headers[header]
  }
}
