import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const overlay = fileURLToPath(new URL('../../deploy/gateway/identity-overlay/', import.meta.url))
const source = process.argv[2] && path.resolve(process.argv[2])
if (!source) throw new Error('Usage: node scripts/platform-gateway/apply-identity.mjs /absolute/path/to/gateway-source')
const manifest = JSON.parse(await readFile(path.join(overlay, 'integration.json'), 'utf8'))
const digest = (value) => createHash('sha256').update(value).digest('hex')
const writes = []
for (const edit of manifest.edits) {
  const target = path.join(source, edit.path)
  const current = await readFile(target, 'utf8')
  let changed = current
  if (digest(current) === edit.sha256) {
    for (const { before, after } of edit.replacements) {
      if (changed.split(before).length !== 2) throw new Error(`Ambiguous integration patch: ${edit.path}`)
      changed = changed.replace(before, after)
    }
  } else if (digest(current) !== edit.appliedSha256) throw new Error(`Gateway source drift: ${edit.path}`)
  writes.push([target, changed])
}
for (const relative of ['controller/momo_identity.go', 'model/momo_identity.go', 'router/momo_identity_test.go']) {
  const target = path.join(source, relative)
  const content = await readFile(path.join(overlay, relative), 'utf8')
  const current = await readFile(target, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (current !== undefined && current !== content) throw new Error(`Preserving existing gateway file: ${relative}`)
  writes.push([target, content])
}
for (const [target, content] of writes) await writeFile(target, content)
const format = spawnSync('gofmt', ['-w', ...writes.map(([target]) => target)], { stdio: 'inherit' })
if (format.status !== 0) throw new Error('gofmt failed')
console.log(`Applied gateway identity overlay to ${source}`)
