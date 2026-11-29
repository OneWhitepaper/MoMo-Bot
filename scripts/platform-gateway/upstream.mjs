import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes, createHash } from 'node:crypto'

export const chat = '/v1/chat/completions'
export const responses = '/v1/responses'
export const messages = '/v1/messages'
export const gpt = 'gpt-4o'
export const claude = 'claude-3-5-sonnet-20241022'
export const tool = 'fixture_echo'
export const markers = { reply: 'synthetic response', start: 'fixture-start', end: 'fixture-end', cancel: 'fixture-cancel', pause: 'fixture-pause', cache: 'fixture-cache', failover: 'fixture-failover' }
export const usage = { input: 11, output: 7 }
export const pricingModels = Object.freeze({ token: 'gpt-4', fixed: 'gpt-4-0314', tier: 'gpt-4-0613', legacy: 'gpt-3.5-turbo', unknown: 'fixture-price-unknown', defaultOnly: 'gpt-3.5-turbo-0125', vipOnly: 'gpt-3.5-turbo-1106' })
const pricingUsage = new Map([
  ['gpt-4\nfixture-price-normal', [11, 7, 0]],
  ['gpt-4\nfixture-cache', [11, 7, 4]],
  ['gpt-4-0314\nfixture-price-fixed', [11, 7, 0]],
  ['gpt-4-0613\nfixture-price-1024', [1024, 7, 0]],
  ['gpt-4-0613\nfixture-price-1025', [1025, 7, 0]],
  ['gpt-3.5-turbo\nfixture-cache', [11, 7, 4]],
])
const openUsage = { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output }
const nativeUsage = { input_tokens: usage.input, output_tokens: usage.output }
const args = JSON.stringify({ value: 'synthetic' })
const fn = { name: tool, arguments: args }
const stamp = () => Math.floor(Date.now() / 1000)
const tag = (event, body) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...body })}\n\n`
const data = (body) => `data: ${typeof body === 'string' ? body : JSON.stringify(body)}\n\n`

function chatResult(id, model, withTool) {
  return { id, object: 'chat.completion', created: stamp(), model, choices: [{ index: 0, finish_reason: withTool ? 'tool_calls' : 'stop', message: withTool ? { role: 'assistant', content: null, tool_calls: [{ id: `call_${id}`, type: 'function', function: fn }] } : { role: 'assistant', content: markers.reply } }], usage: openUsage }
}

function messagesResult(id, model, withTool) {
  return { id, type: 'message', role: 'assistant', model, content: withTool ? [{ type: 'tool_use', id: `toolu_${id}`, name: tool, input: JSON.parse(args) }] : [{ type: 'text', text: markers.reply }], stop_reason: withTool ? 'tool_use' : 'end_turn', stop_sequence: null, usage: nativeUsage }
}

function responsesResult(id, model, withTool) {
  const output = withTool ? [{ type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name: tool, arguments: args, status: 'completed' }] : [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: markers.reply, annotations: [] }] }]
  return { id, object: 'response', created_at: stamp(), model, status: 'completed', output, usage: { ...nativeUsage, total_tokens: openUsage.total_tokens } }
}

function streamFrames(path, result, withTool) {
  if (path === chat) {
    const chunk = (choices, extra = {}) => ({ id: result.id, object: 'chat.completion.chunk', created: stamp(), model: result.model, choices, ...extra })
    const delta = withTool ? { tool_calls: [{ index: 0, ...result.choices[0].message.tool_calls[0] }] } : { content: markers.reply }
    return [data(chunk([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }])), data(chunk([{ index: 0, delta, finish_reason: null }])), data(chunk([{ index: 0, delta: {}, finish_reason: result.choices[0].finish_reason }])), data(chunk([], { usage: result.usage })), data('[DONE]')]
  }
  if (path === messages) {
    const start = { ...result, content: [], stop_reason: null, usage: { ...result.usage, output_tokens: 0 } }
    const block = withTool ? { ...result.content[0], input: {} } : { type: 'text', text: '' }
    const delta = withTool ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text: markers.reply }
    return [tag('message_start', { message: start }), tag('content_block_start', { index: 0, content_block: block }), tag('content_block_delta', { index: 0, delta }), tag('content_block_stop', { index: 0 }), tag('message_delta', { delta: { stop_reason: result.stop_reason }, usage: { output_tokens: usage.output } }), tag('message_stop', {})]
  }
  const item = result.output[0]
  const added = withTool ? { ...item, arguments: '', status: 'in_progress' } : { ...item, content: [], status: 'in_progress' }
  const events = [ ['response.created', { response: { ...result, status: 'in_progress', output: [], usage: null } }], ['response.output_item.added', { output_index: 0, item: added }] ]
  if (withTool) {
    const split = args.indexOf(':') + 1
    for (const delta of [args.slice(0, split), args.slice(split)]) {
      events.push(['response.function_call_arguments.delta', { output_index: 0, item_id: item.id, delta }])
    }
    events.push(['response.function_call_arguments.done', { output_index: 0, item_id: item.id, arguments: args }])
  } else {
    events.push(['response.content_part.added', { output_index: 0, item_id: item.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }], ['response.output_text.delta', { output_index: 0, item_id: item.id, content_index: 0, delta: markers.reply }], ['response.output_text.done', { output_index: 0, item_id: item.id, content_index: 0, text: markers.reply }], ['response.content_part.done', { output_index: 0, item_id: item.id, content_index: 0, part: item.content[0] }])
  }
  events.push(['response.output_item.done', { output_index: 0, item }], ['response.completed', { response: result }])
  return events.map(([type, body], sequence_number) => tag(type, { ...body, sequence_number }))
}

const dialog = [{ role: 'user', content: markers.start }, ...Array.from({ length: 32 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', content: `synthetic historical turn ${i}` })), { role: 'assistant', content: 'next' }, { role: 'user', content: markers.end }]
export function payload(path, { stream = false, tools = false, history = false, cancelled = false, long = false } = {}) {
  const turns = long ? dialog.map((turn, i) => i === 1 ? { ...turn, content: turn.content + ' context'.repeat(9000) } : turn) : history ? dialog : [{ role: 'user', content: cancelled ? markers.cancel : 'synthetic request' }]
  const model = path === messages ? claude : gpt
  const body = path === responses ? { model, input: turns } : { model, messages: turns, max_tokens: 64 }
  if (stream) { body.stream = true; if (path === chat) body.stream_options = { include_usage: true } }
  if (tools) {
    const schema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }
    body.tools = path === messages ? [{ name: tool, description: 'Return synthetic input', input_schema: schema }] : path === responses ? [{ type: 'function', name: tool, description: 'Return synthetic input', parameters: schema }] : [{ type: 'function', function: { name: tool, description: 'Return synthetic input', parameters: schema } }]
  }
  return body
}
export function events(text) { return text.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).filter(line => line !== '[DONE]').map(line => JSON.parse(line)) }
export function readResult(path, text, stream, withTools) {
  const list = stream ? events(text) : [JSON.parse(text)]
  if (path === chat) {
    const raw = list.flatMap(row => row.choices ?? []).map(choice => stream ? choice.delta : choice.message).filter(Boolean)
    if (withTools) { const calls = raw.flatMap(row => row.tool_calls ?? []); assert.equal(calls[0]?.function.name, tool); assert.deepEqual(JSON.parse(calls.map(row => row.function?.arguments ?? '').join('')), { value: 'synthetic' }) }
    else assert.equal(raw.map(row => row.content ?? '').join(''), markers.reply)
    const reported = list.find(row => row.usage?.total_tokens)?.usage
    assert.deepEqual([reported?.prompt_tokens, reported?.completion_tokens], [usage.input, usage.output]); if (stream) assert.ok(text.includes('[DONE]'))
  } else if (path === responses) {
    if (stream) {
      const endings = list.filter(row => ['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(row.type))
      assert.deepEqual(endings.map(row => row.type), ['response.completed'], 'Responses stream must have exactly one successful terminal event')
      assert.equal(list.at(-1), endings[0], 'Responses must complete after all tool arguments and output items are done')
    }
    const result = stream ? list.at(-1).response : list[0]
    assert.equal(result?.status, 'completed'); assert.deepEqual([result.usage.input_tokens, result.usage.output_tokens], [usage.input, usage.output])
    if (withTools) {
      const item = result.output[0]
      assert.equal(item.type, 'function_call'); assert.equal(item.name, tool)
      assert.deepEqual(JSON.parse(item.arguments), { value: 'synthetic' })
      if (stream) {
        const parts = list.filter(row => ['response.output_item.added', 'response.function_call_arguments.delta', 'response.function_call_arguments.done', 'response.output_item.done'].includes(row.type))
        assert.deepEqual(parts.map(row => row.type), ['response.output_item.added', 'response.function_call_arguments.delta', 'response.function_call_arguments.delta', 'response.function_call_arguments.done', 'response.output_item.done'])
        const [added, first, second, argsDone, itemDone] = parts
        assert.ok(parts.every(row => row.output_index === 0), 'Tool events must belong to the same output item')
        for (const frame of [added, itemDone]) {
          assert.equal(frame.item.id, item.id); assert.equal(frame.item.call_id, item.call_id)
          assert.equal(frame.item.name, tool)
        }
        assert.ok(item.id && item.call_id)
        assert.ok([first, second, argsDone].every(row => row.item_id === item.id))
        assert.ok([first, second].every(row => typeof row.delta === 'string' && row.delta.length > 0))
        const joined = first.delta + second.delta
        assert.equal(joined, item.arguments); assert.equal(argsDone.arguments, joined)
        assert.equal(itemDone.item.arguments, joined); assert.deepEqual(JSON.parse(joined), { value: 'synthetic' })
      }
    }
    else assert.equal(result.output[0].content[0].text, markers.reply)
  } else if (stream) {
    assert.equal(list.find(row => row.type === 'message_start')?.message.usage.input_tokens, usage.input); assert.equal(list.find(row => row.type === 'message_delta')?.usage.output_tokens, usage.output)
    assert.ok(list.some(row => row.type === 'message_stop'))
    if (withTools) { assert.equal(list.find(row => row.type === 'content_block_start')?.content_block.name, tool); assert.deepEqual(JSON.parse(list.find(row => row.delta?.type === 'input_json_delta').delta.partial_json), { value: 'synthetic' }) }
    else assert.equal(list.filter(row => row.delta?.type === 'text_delta').map(row => row.delta.text).join(''), markers.reply)
  } else {
    const result = list[0]; assert.deepEqual([result.usage.input_tokens, result.usage.output_tokens], [usage.input, usage.output]); if (withTools) { assert.equal(result.content[0].name, tool); assert.deepEqual(result.content[0].input, { value: 'synthetic' }) } else assert.equal(result.content[0].text, markers.reply)
  }
}
export function nextToolTurn(path, body, text, output = 'synthetic tool output') {
  const list = events(text)
  if (path === responses) {
    const item = list.at(-1).response.output[0]
    return { input: [...body.input, item, { type: 'function_call_output', call_id: item.call_id, output }] }
  }
  if (path === messages) {
    const item = list.find(row => row.type === 'content_block_start').content_block
    const input = JSON.parse(list.find(row => row.delta?.type === 'input_json_delta').delta.partial_json)
    return { messages: [...body.messages, { role: 'assistant', content: [{ ...item, input }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: item.id, content: output }] }] }
  }
  const call = list.flatMap(row => row.choices ?? []).find(choice => choice.delta?.tool_calls).delta.tool_calls[0]
  const { index: _index, ...item } = call
  return { messages: [...body.messages, { role: 'assistant', content: null, tool_calls: [item] }, { role: 'tool', tool_call_id: item.id, content: output }] }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  return value
}

function digest(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(canonical(value ?? null))
  return { bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') }
}

function textContent(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every(part => ['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string')) return value.map(part => part.text).join('')
  return value
}

export function observeRequest(path, body) {
  const source = path === responses ? body.input : body.messages
  if (!Array.isArray(source)) return { turnCount: 0, truncated: true, turns: [] }
  let truncated = source.length > 128
  const turns = source.slice(0, 128).map(turn => {
    if (path === responses && turn.type === 'function_call') return { role: 'assistant', blocks: [{ kind: 'call', id: digest(turn.id), callId: digest(turn.call_id), name: digest(turn.name), value: digest(turn.arguments) }] }
    if (path === responses && turn.type === 'function_call_output') return { role: 'tool', blocks: [{ kind: 'result', callId: digest(turn.call_id), value: digest(textContent(turn.output)) }] }
    const role = ['user', 'assistant', 'system', 'developer', 'tool'].includes(turn.role) ? turn.role : 'invalid'
    if (path === chat && role === 'tool') return { role, blocks: [{ kind: 'result', callId: digest(turn.tool_call_id), value: digest(textContent(turn.content)) }] }
    const parts = typeof turn.content === 'string' ? [{ type: 'text', text: turn.content }] : Array.isArray(turn.content) ? turn.content : []
    const blocks = parts.slice(0, 32).map(part => {
      if (['text', 'input_text', 'output_text'].includes(part.type)) return { kind: 'text', value: digest(part.text) }
      if (part.type === 'tool_use') return { kind: 'call', id: digest(part.id), name: digest(part.name), value: digest(part.input) }
      if (part.type === 'tool_result') return { kind: 'result', callId: digest(part.tool_use_id), value: digest(textContent(part.content)) }
      return { kind: 'unsupported', value: digest(part) }
    })
    const calls = Array.isArray(turn.tool_calls) ? turn.tool_calls : []
    for (const call of calls.slice(0, 32)) blocks.push({ kind: 'call', id: digest(call.id), name: digest(call.function?.name), value: digest(call.function?.arguments) })
    truncated ||= parts.length > 32 || calls.length > 32
    return { role, blocks }
  })
  return { turnCount: source.length, truncated, turns }
}

export function cacheUsage(path, text) {
  const list = events(text)
  if (path === messages) return list.find(row => row.type === 'message_start')?.message.usage.cache_read_input_tokens
  if (path === responses) return list.find(row => row.type === 'response.completed')?.response.usage.input_tokens_details?.cached_tokens
  return list.find(row => row.usage?.total_tokens)?.usage.prompt_tokens_details?.cached_tokens
}

function textTurns(turns) {
  if (!Array.isArray(turns)) return null
  return turns.map(({ role, content }) => ({
    role,
    content: Array.isArray(content) && content.every(part => ['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string')
      ? content.map(part => part.text).join('') : content,
  }))
}

function isPauseTurn(path, turns) {
  const current = turns?.at(-1)
  return current?.role === 'user' && typeof current.content === 'string'
    && (current.content === markers.pause || (path === chat && current.content.endsWith(`\n${markers.pause}`)))
}

export async function fakeUpstream({ pricing = false } = {}) {
  if (typeof pricing !== 'boolean') throw new Error('Invalid synthetic pricing mode.')
  const key = randomBytes(32).toString('hex')
  const calls = []
  const parked = new Set()
  let attempts = 0
  const server = createServer(async (req, res) => {
    attempts++
    try {
      const target = new URL(req.url, 'http://127.0.0.1').pathname
      const primary = target.startsWith('/failover/')
      const path = primary ? target.slice('/failover'.length) : target
      const correctAuth = path === messages ? req.headers['x-api-key'] === key : req.headers.authorization === `Bearer ${key}`
      if (!correctAuth || ![chat, responses, messages].includes(path) || req.method !== 'POST') { res.writeHead(403).end(); return }
      const bytes = []
      for await (const chunk of req) bytes.push(chunk)
      const body = JSON.parse(Buffer.concat(bytes))
      const withTool = body.tools?.some(value => (value.name ?? value.function?.name) === tool) ?? false
      const turns = textTurns(path === responses ? body.input : body.messages)
      const row = { path, turns, semantic: observeRequest(path, body), model: body.model, stream: body.stream === true, tool: withTool, channel: primary ? 'primary' : 'backup', status: primary ? 503 : 200, cancelled: turns?.some(turn => turn.content === markers.cancel) === true, closed: false, finished: false }
      calls.push(row)
      if (primary) {
        row.finished = true
        res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { type: 'server_error', code: 'fixture_unavailable', message: 'Synthetic primary channel unavailable.' } }))
        return
      }
      const id = `fixture_${calls.length}`
      const result = (path === chat ? chatResult : path === messages ? messagesResult : responsesResult)(id, body.model, withTool)
      const hasMarker = mark => turns?.some(turn => turn.content === mark)
      if (pricing && Object.values(pricingModels).includes(body.model)) {
        const measured = path === chat && !row.stream && !withTool && turns?.length === 1 && turns[0].role === 'user'
          ? pricingUsage.get(`${body.model}\n${turns[0].content}`) : undefined
        if (!measured) { row.status = 400; row.finished = true; res.writeHead(400).end(); return }
        const [prompt_tokens, completion_tokens, cached_tokens] = measured
        result.usage = { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens, ...(cached_tokens ? { prompt_tokens_details: { cached_tokens } } : {}) }
      }
      if (hasMarker(markers.cache)) {
        if (path === chat) result.usage = { ...result.usage, prompt_tokens_details: { cached_tokens: 4 } }
        else if (path === messages) result.usage = { ...result.usage, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 }
        else result.usage = { ...result.usage, input_tokens_details: { cached_tokens: 4 } }
      }
      if (!row.stream) { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result)); row.finished = true; return }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const frames = streamFrames(path, result, withTool)
      if (row.cancelled) {
        res.write(frames[0]); res.write(frames[1])
        const clock = setInterval(() => { res.write(frames[1]) }, 60)
        res.on('close', () => { clearInterval(clock); row.closed = true })
      } else if (isPauseTurn(path, turns)) {
        const prefix = path === chat ? 2 : 1
        res.write(frames.slice(0, prefix).join(''))
        const release = () => { parked.delete(release); row.finished = true; res.end(frames.slice(prefix).join('')) }
        parked.add(release)
        res.once('close', () => { parked.delete(release); row.closed = true })
      } else { row.finished = true; res.end(frames.join('')) }
    } catch { if (!res.headersSent) res.writeHead(500); res.end() }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { key, calls, get attempts() { return attempts }, releasePausedStreams() { const waiting = [...parked]; waiting.forEach(release => release()); return waiting.length }, url: `http://127.0.0.1:${server.address().port}`, close: async () => { const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed } }
}
