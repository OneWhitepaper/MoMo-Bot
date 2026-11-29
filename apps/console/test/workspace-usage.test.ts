import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readRuntimeUsageCsv, runtimeReportPath, runtimeUsageError, usageMonths } from '../app/utils/workspace-usage.ts'

const id = '12345678-1234-1234-1234-123456789abc'
const month = '2026-11'
const snapshotId = 'A'.repeat(43)
const path = `/api/platform/v1/workspaces/${id}/runtime-usage`

test('runtime report targets UTC months and uses the exact same snapshot for pages and CSV', () => {
  assert.deepEqual(usageMonths(new Date('2026-01-31T23:59:59Z')), [
    '2026-01', '2025-12', '2025-11', '2025-10', '2025-09', '2025-08',
    '2025-07', '2025-06', '2025-05', '2025-04', '2025-03', '2025-02',
  ])
  assert.equal(runtimeReportPath(id, month), `${path}?month=${month}`)
  assert.equal(runtimeReportPath(id, month, { snapshotId, after: 10 }), `${path}?month=${month}&snapshot=${snapshotId}&after=10`)
  assert.equal(runtimeReportPath(id, month, { snapshotId }), `${path}.csv?month=${month}&snapshot=${snapshotId}`)
  assert.equal(runtimeReportPath(`${id}/../billing`, month), null)
  assert.equal(runtimeReportPath(id, `${month}&after=1`), null)
  assert.equal(runtimeReportPath(id, month, { snapshotId: `${snapshotId}&forged=1`, after: 1 }), null)
  assert.equal(runtimeReportPath(id, month, { snapshotId, after: 0 }), null)
  assert.equal(runtimeReportPath(id, month, { snapshotId, after: 5_001 }), null)
})

test('CSV is read only after its media type, fixed filename, measured size and full stream agree', async () => {
  const value = new TextEncoder().encode('day,model\n2026-11-22,甲\n')
  const headers = { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="momo-runtime-usage-${month}.csv"`, 'x-momo-runtime-usage-bytes': String(value.length) }
  const signal = new AbortController().signal
  const blob = await readRuntimeUsageCsv(new Response(value, { headers }), month, signal)
  assert.equal(blob.size, value.length)
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), value)
  await assert.rejects(readRuntimeUsageCsv(new Response(value, { status: 410, headers }), month, signal))
  for (const override of [{ 'content-type': 'text/html' }, { 'content-disposition': 'attachment; filename="other.csv"' },
    { 'x-momo-runtime-usage-bytes': '' }, { 'x-momo-runtime-usage-bytes': String(2 * 1024 * 1024 + 1) }]) {
    await assert.rejects(readRuntimeUsageCsv(new Response(value, { headers: { ...headers, ...override } }), month, signal))
  }
  await assert.rejects(readRuntimeUsageCsv(new Response(value.slice(0, -2), { headers }), month, signal))
  await assert.rejects(readRuntimeUsageCsv(new Response(new Uint8Array(value.length + 1), { headers }), month, signal))
  const interrupted = new ReadableStream({ start(controller) { controller.enqueue(value.slice(0, -2)); controller.error(new Error('Interrupted')) } })
  await assert.rejects(readRuntimeUsageCsv(new Response(interrupted, { headers }), month, signal), /Interrupted/u)
  let canceled = false
  const stalled = new ReadableStream<Uint8Array>({ cancel() { canceled = true } })
  const abort = new AbortController()
  const pending = readRuntimeUsageCsv(new Response(stalled, { headers }), month, abort.signal)
  abort.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(canceled, true)
})

test('usage errors distinguish refresh, access loss, limits and temporary service failures', () => {
  const read = (status: number) => runtimeUsageError({ statusCode: status })
  assert.equal(read(410).kind, 'expired')
  assert.equal(read(422).kind, 'too_large')
  assert.equal(read(429).kind, 'busy')
  assert.equal(read(503).kind, 'unavailable')
  for (const status of [401, 403, 404]) assert.equal(read(status).kind, 'denied')
})
