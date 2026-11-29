import assert from 'node:assert/strict'
import test from 'node:test'
import { chat, fakeUpstream, gpt, markers } from './upstream.mjs'

test('only the contextualized current conversation prompt holds the synthetic chat stream', async t => {
  const upstream = await fakeUpstream()
  t.after(() => upstream.close())
  const user = content => ({ role: 'user', content })
  const context = 'Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nSynthetic workspace'
  const request = async (messages, stream = true) => {
    const response = await fetch(upstream.url + chat, {
      method: 'POST',
      headers: { authorization: `Bearer ${upstream.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: gpt, messages, stream }),
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(response.status, 200)
    return response
  }

  const shared = '[From Team Owner (person, Super admin) · message · their own request]'
  for (const prompt of [`${context}\n\n${markers.pause}`, `${context}\n\n${shared}\n${markers.pause}`, markers.pause]) {
    const held = await request([user(prompt)])
    assert.equal(upstream.calls.at(-1).finished, false)
    assert.equal(upstream.releasePausedStreams(), 1)
    assert.ok((await held.text()).includes('[DONE]'))
  }

  const title = await request([user(`Name this conversation.\n\n${markers.pause}`)], false)
  assert.equal((await title.json()).choices[0].message.content, markers.reply)
  for (const messages of [
    [user(`${context}\n\n${markers.pause}`), user('a later turn')],
    [user(markers.pause), user('a later turn')],
    [user(`${shared}\nA word ending in ${markers.pause}`)],
    [user(`${context}\n\n${markers.pause} is quoted`)],
  ]) {
    assert.ok((await (await request(messages)).text()).includes('[DONE]'))
    assert.equal(upstream.releasePausedStreams(), 0)
  }
})
