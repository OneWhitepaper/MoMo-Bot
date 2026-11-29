import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { connectDatabase, migrate, transaction } from './platform/apps/platform/src/database.ts'
import { readConfig } from './platform/apps/platform/src/config.ts'
import { createPlatformServer } from './platform/apps/platform/src/server.ts'
import { bindWorkspaceRuntime } from './platform/apps/platform/src/workspace-access.ts'
import { setModelAssignment } from './platform/apps/platform/src/model-access.ts'

const config = readConfig()
assert.equal(config.host, '127.0.0.1')
assert.equal(new URL(config.databaseUrl).hostname, '127.0.0.1')
const native = process.argv[2] === 'native'
assert.ok(process.argv[2] === 'native' || process.argv[2] === 'routing')
assert.ok(!config.rechargeCommerce && !config.rechargeReceipts && !config.rechargeSupport && !config.slackTargets && !config.oidc)
assert.equal(config.gateway?.origin, native ? 'http://127.0.0.1:8804' : undefined)
assert.equal(config.gatewayRelayOrigin, native ? 'http://127.0.0.1:8803' : undefined)
const pool = connectDatabase(config.databaseUrl)
let server
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value)
const handled = new Set()
async function resolveFixtureMessage(message) {
  const { kind, id } = message ?? {}
  assert.ok(uuid(id) && !handled.has(kind), 'Invalid or repeated private fixture request')
  assert.ok(kind === 'bind' || (native && ['assignment', 'ledger-before', 'ledger-after'].includes(kind)))
  handled.add(kind)
  if (kind === 'bind') {
    assert.ok(uuid(message.workspaceId))
    const binding = await transaction(pool, client => bindWorkspaceRuntime(client, { kind: 'operator', id: 'ingress-fixture' }, message.workspaceId, 'https://runtime.fixture.test'))
    return { binding }
  }
  if (kind === 'assignment') {
    assert.ok(uuid(message.organizationId))
    await setModelAssignment(pool, { organizationId: message.organizationId }, {
      catalog: { anthropic: ['claude-3-5-sonnet-20241022'], openai: ['gpt-4o'], openrouter: ['gpt-4o'] },
      credentialQuota: '500000', credentialTtlSeconds: 300,
    })
    return { assignment: true }
  }
  const result = await transaction(pool, async client => {
    const tables = (await client.query(`SELECT tablename FROM pg_tables WHERE schemaname='public'
      AND tablename ~ '(billing|gateway|quota|ledger|wallet|debit|usage)' AND tablename ~ '^[a-z_]+$' ORDER BY tablename COLLATE "C"`)).rows
    const states = []
    for (const { tablename } of tables) {
      assert.match(tablename, /^[a-z_]+$/u)
      const rows = (await client.query(`SELECT to_jsonb(row)::text as value FROM "${tablename}" row ORDER BY to_jsonb(row)::text COLLATE "C"`)).rows
      states.push([tablename, createHash('sha256').update(JSON.stringify(rows)).digest('hex')])
    }
    assert.ok(states.some(([table]) => table === 'momo_billing_accounts') && states.some(([table]) => table === 'momo_gateway_bindings'))
    return states
  })
  return { ledger: result }
}
try {
  await migrate(pool)
  const receipt = await pool.query('SELECT version, checksum FROM momo_schema_migrations ORDER BY version')
  await writeFile('/tmp/migrations.json', JSON.stringify(receipt.rows), { mode: 0o600, flag: 'wx' })
  server = createPlatformServer({ config, pool, async sendMail({ to, text }) {
    const match = /^([a-z0-9-]+)@example\.test$/u.exec(to), otp = /验证码是 (\d{8})/u.exec(text)?.[1]
    assert.ok(match && otp, 'Only a synthetic fixture message is allowed')
    await writeFile(`/tmp/mail/${match[1]}`, otp, { mode: 0o600, flag: 'wx' })
  } })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, config.host, resolve) })
  process.on('message', message => {
    void resolveFixtureMessage(message).then(value => process.send({ id: message.id, ...value }), () => process.send({ id: message?.id, error: 'Private fixture operation failed' }))
  })
} catch {
  await pool.end()
  process.stderr.write('Fixture platform could not start.\n')
  process.exitCode = 1
}
let stopping = false
async function stop() {
  if (stopping || !server?.listening) return
  stopping = true
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  })
  await pool.end()
  if (process.connected) process.disconnect()
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void stop().catch(() => { process.exitCode = 1 }) })
