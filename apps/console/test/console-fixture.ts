import { spawn } from 'node:child_process'
import { access, mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

export function listen(server: Server): Promise<string> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)))
}

export async function close(server: Server) {
  await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() })
}

export function consoleFixture(platformBaseUrl: string, secret = '', rechargeReceiptsEnabled?: string, oidc?: { origin: string; port?: number }, recharge?: { commerce?: string; operations?: string }, ingress?: { peers: string; secret: string }) {
  return startConsoleFixture(fileURLToPath(new URL('../.output/server/index.mjs', import.meta.url)), platformBaseUrl, secret, rechargeReceiptsEnabled, oidc, recharge, ingress)
}

export async function startConsoleFixture(entry: string, platformBaseUrl: string, secret = '', rechargeReceiptsEnabled?: string, oidc?: { origin: string; port?: number }, recharge?: { commerce?: string; operations?: string }, ingress?: { peers: string; secret: string }) {
  await access(entry)
  const home = await mkdtemp(join(tmpdir(), 'momo-console-proxy-'))
  const child = spawn(process.execPath, [entry], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '0', NITRO_HOST: '127.0.0.1', NITRO_PORT: String(oidc?.port ?? 0), NUXT_PLATFORM_BASE_URL: platformBaseUrl, NUXT_PLATFORM_PROXY_SECRET: secret,
      ...(oidc ? { NUXT_PLATFORM_OIDC_CONSOLE_ORIGIN: oidc.origin } : {}),
      ...(ingress ? { NUXT_INGRESS_PEERS: ingress.peers, NUXT_INGRESS_SECRET: ingress.secret } : {}),
      ...(rechargeReceiptsEnabled === undefined ? {} : { NUXT_PUBLIC_RECHARGE_RECEIPTS_ENABLED: rechargeReceiptsEnabled }),
      ...(recharge?.commerce === undefined ? {} : { NUXT_PUBLIC_MODEL_RECHARGE_ENABLED: recharge.commerce }),
      ...(recharge?.operations === undefined ? {} : { NUXT_PUBLIC_RECHARGE_OPERATIONS_ENABLED: recharge.operations }) },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  let childError: Error | undefined
  child.on('error', error => { childError = error })
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
  async function stop() {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      if (!await Promise.race([exited.then(() => true), delay(5_000).then(() => false)])) { child.kill('SIGKILL'); await exited }
    }
    await rm(home, { recursive: true, force: true })
  }
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      const lines = createInterface({ input: child.stdout })
      const finish = (error?: Error, address?: string) => {
        clearTimeout(timer)
        lines.close()
        child.off('error', failed)
        child.off('exit', earlyExit)
        if (error) reject(error)
        else resolve(address!)
      }
      const failed = (error: Error) => finish(error)
      const earlyExit = () => finish(new Error('Console fixture exited before announcing its listener'))
      const timer = setTimeout(() => finish(new Error('Console fixture listener startup timed out')), 10_000)
      child.once('error', failed)
      child.once('exit', earlyExit)
      lines.on('line', line => {
        const match = /^Listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)
        if (match && Number(new URL(match[1]!).port) > 0) finish(undefined, match[1])
      })
      if (childError) finish(childError)
      else if (child.exitCode !== null || child.signalCode !== null) earlyExit()
    })
    for (let attempt = 0; attempt < 80; attempt++) {
      if (childError || child.exitCode !== null || child.signalCode !== null) throw childError ?? new Error('Console fixture exited before startup')
      try {
        if ((await fetch(`${origin}/login`, { signal: AbortSignal.timeout(500) })).ok) return { origin, stop, pid: child.pid!, home }
      } catch {}
      await delay(50)
    }
    throw new Error('Console fixture startup timed out')
  } catch (error) { await stop(); throw error }
}
