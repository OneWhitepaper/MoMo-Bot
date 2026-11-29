import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { networkInterfaces } from 'node:os'

export async function probe({ protocol, argv, input, model, config = {}, mcpStartup }) {
  try {
  if (process.env.MOMO_FIXTURE_LINUX_PROBE === '1') {
    const matcher = /\b(?:mch_|mchm_|momo_runtime_|sk-)[A-Za-z0-9_-]{20,}/u
    const env = { ...process.env }
    if (protocol === 'responses') {
      const excluded = config['shell_environment_policy.exclude']
      assert.ok(Array.isArray(excluded) && excluded.includes('OPENMAUSBOT_COMPANY_API_KEY'), 'Actual Codex tool policy must exclude the model transport credential')
      for (const pattern of excluded) for (const name of Object.keys(env)) if (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern) delete env[name]
    }
    assert.equal(matcher.test(JSON.stringify(env)), false, 'Transport credential reached actual shell child environment')
    assert.equal(Object.keys(env).some(name => name.startsWith('MOMO_CLOUD_HOME_') || name.startsWith('OMB_CLOUD_')), false)
    const program = `const fs=require('node:fs');const raw=fs.readFileSync('/proc/self/environ','utf8');const safe=!/\\b(?:mch_|mchm_|momo_runtime_|sk-)[A-Za-z0-9_-]{20,}/u.test(raw);let secretsFd=false;try{secretsFd=fs.readFileSync('/proc/self/fd/3','utf8').length>0}catch{};process.stdout.write(JSON.stringify({safe,secretsFd,pid:process.pid,networkNamespace:fs.readlinkSync('/proc/self/ns/net')}))`
    const child = spawnSync('/bin/sh', ['-c', 'exec "$1" -e "$2"', 'fixture-shell', process.execPath, program], { env, encoding: 'utf8', timeout: 5000 })
    assert.equal(child.status, 0); const shell = JSON.parse(child.stdout); assert.equal(shell.safe, true); assert.equal(shell.secretsFd, false)
    const status = await readFile('/proc/self/status', 'utf8'); assert.match(status, /^NSpid:\s+\d+/mu)
    const interfaces = networkInterfaces(), routes4 = await readFile('/proc/net/route', 'utf8'), routes6 = await readFile('/proc/net/ipv6_route', 'utf8')
    assert.deepEqual(Object.keys(interfaces), ['lo']); assert.ok(Object.values(interfaces).flat().every(value => ['127.0.0.1', '::1'].includes(value.address)))
    assert.equal(routes4.trim().split('\n').length, 1); assert.ok(routes6.trim().split('\n').every(line => !line || line.trim().endsWith('lo')))
    const mcp = protocol === 'responses' ? Object.entries(mcpStartup ?? {}).map(([name, value]) => ({ name, ...value })) : []
    if (protocol === 'responses') {
      assert.ok(mcp.length > 0, 'Actual configured MCP child must run in the packaged box')
      assert.ok(mcp.every(value => value.status === 'ready'), 'Actual configured MCP server must initialize')
      assert.ok(mcp.some(value => value.boundary?.modelTransportInEnvironment === false), 'Actual MCP child credential boundary must be observed')
    }
    await writeFile(join(process.cwd(), `h5-${protocol}-boundary.json`), JSON.stringify({ protocol, shell, mcp, boxNetwork: { interfaces, routes4, routes6 }, excludedMachineVariables: true, modelTransportInShell: false, cloudSecretsFdClosed: true }), { mode: 0o600 })
  }
  const allowed = new URL(process.env.MOMO_FIXTURE_PLATFORM_ORIGIN)
  assert.equal(allowed.protocol, 'https:'); assert.ok(allowed.hostname === '127.0.0.1' || /^relay-[a-f0-9-]+\.homes\.example\.test$/u.test(allowed.hostname))
  let endpoint, bearer
  if (protocol === 'responses') {
    const setting = argv.find(value => value.startsWith('model_providers.openmaus_company.base_url='))
    assert.ok(setting, 'Fixture must use the real configured managed Responses endpoint')
    endpoint = new URL(JSON.parse(setting.slice(setting.indexOf('=') + 1)).replace(/\/$/u, '') + '/responses')
    bearer = process.env.OPENMAUSBOT_COMPANY_API_KEY
  } else {
    assert.equal(protocol, 'messages')
    endpoint = new URL(process.env.ANTHROPIC_BASE_URL.replace(/\/$/u, '') + '/v1/messages')
    bearer = process.env.ANTHROPIC_API_KEY
  }
  const broker = protocol === 'messages' && endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1' && /^\/b\/[^/]+\/anthropic(?:-token)?\/v1\/messages$/u.test(endpoint.pathname)
  assert.ok(broker || endpoint.origin === allowed.origin && /^\/api\/cloud\/momo\/v1\/gateway\/fixture-(?:home|team)\/(?:openai|anthropic)\/v1\/(?:responses|messages)$/u.test(endpoint.pathname), 'Refusing a destination outside the owned Cloud fixture')
  assert.ok(bearer)
  const text = process.env.MOMO_FIXTURE_LINUX_PROBE === '1' ? 'fixture-pause' : typeof input === 'string' ? input : JSON.stringify(input)
  const body = protocol === 'responses' ? { model, input: [{ role: 'user', content: text }], stream: true } : { model, messages: [{ role: 'user', content: text }], max_tokens: 64, stream: true }
  const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000), headers: {
    'content-type': 'application/json', ...(protocol === 'messages' ? { 'x-api-key': bearer, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${bearer}` }),
  }, body: JSON.stringify(body) })
  if (response.status !== 200) { await response.body?.cancel(); throw new Error(`Fixture native model returned ${response.status}`) }
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/u)
  const bytes = await response.text(); assert.ok(bytes.length < 1_048_576)
  const events = bytes.split(/\r?\n/u).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).filter(line => line && line !== '[DONE]').map(line => JSON.parse(line))
  const terminal = events.find(event => event.type === (protocol === 'messages' ? 'message_stop' : 'response.completed'))
  assert.ok(terminal, 'Native protocol did not complete')
  const output = events.filter(event => event.type === (protocol === 'messages' ? 'content_block_delta' : 'response.output_text.delta')).map(event => protocol === 'messages' ? event.delta?.text ?? '' : event.delta ?? '').join('')
  assert.ok(output, 'Native protocol supplied no answer')
  const usage = protocol === 'responses' ? terminal.response.usage : { ...events.find(event => event.type === 'message_start')?.message?.usage, ...events.find(event => event.type === 'message_delta')?.usage }
  return { text: output, inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? 0 }
  } catch (error) {
    if (process.env.MOMO_FIXTURE_LINUX_PROBE === '1') await writeFile(join(process.cwd(), `h5-${protocol}-failure.json`), JSON.stringify({ name: error.name, code: error.code, cause: error.cause?.code, message: error.message.replace(/\b(?:mch_|mchm_|sk-)[A-Za-z0-9_-]{20,}/gu, '[credential]') }), { mode: 0o600 })
    throw error
  }
}
