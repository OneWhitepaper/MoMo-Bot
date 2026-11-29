import { createInterface } from 'node:readline'

export function watchOwnedRuntimeInput(stream) {
  const abort = new AbortController()
  const input = createInterface({ input: stream, crlfDelay: Infinity })
  const cancel = () => abort.abort()
  const configuration = new Promise((resolve, reject) => {
    let first = true
    input.on('line', line => {
      if (first) {
        first = false
        try { resolve(JSON.parse(line)) }
        catch { reject(new Error('Malformed Cloud runtime input')); cancel() }
        return
      }
      try { if (JSON.parse(line).stop === true) cancel() }
      catch { cancel() }
    })
    input.once('close', () => { if (first) reject(new Error('Missing Cloud runtime input')); cancel() })
    input.once('error', () => { if (first) reject(new Error('Failed Cloud runtime input')); cancel() })
  })
  return { configuration, signal: abort.signal, cancel, close: () => input.close() }
}
