import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { watchOwnedRuntimeInput } from './cloud-home-linux-launch-input.mjs'

test('a stop already buffered behind the start payload prevents late runtime admission', async () => {
  const source = new PassThrough(), input = watchOwnedRuntimeInput(source)
  source.write('{"directory":"fixture"}\n{"stop":true}\n')
  assert.deepEqual(await input.configuration, { directory: 'fixture' })
  assert.equal(input.signal.aborted, true)
  input.close()
})

test('end of the SSH input before runtime spawn prevents late admission', async () => {
  const source = new PassThrough(), input = watchOwnedRuntimeInput(source)
  const stopped = new Promise(done => input.signal.addEventListener('abort', done, { once: true }))
  source.end('{"directory":"fixture"}\n')
  assert.deepEqual(await input.configuration, { directory: 'fixture' })
  await stopped
  assert.equal(input.signal.aborted, true)
})

test('missing or malformed start payload fails without admitting a runtime', async () => {
  for (const payload of ['', 'not JSON\n']) {
    const source = new PassThrough(), input = watchOwnedRuntimeInput(source)
    source.end(payload)
    await assert.rejects(input.configuration, /runtime input/i)
    assert.equal(input.signal.aborted, true)
  }
})
