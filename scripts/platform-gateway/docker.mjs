import { spawn } from 'node:child_process'

export function runDocker(args, { signal, timeout, inherit = false }) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', failure, killTimer, releaseTimer, settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(deadline); clearTimeout(killTimer); clearTimeout(releaseTimer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(stdout)
    }
    const stop = reason => {
      if (failure || settled) return
      failure = reason
      child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        child.kill('SIGKILL')
        releaseTimer = setTimeout(() => {
          child.stdout?.destroy(); child.stderr?.destroy(); child.unref()
          finish(failure)
        }, 1000)
      }, 1000)
    }
    const onAbort = () => stop(Error(`Docker ${args[0]} interrupted`, { cause: signal.reason }))
    const deadline = setTimeout(() => stop(Error(`Docker ${args[0]} timed out after ${timeout} ms`)), timeout)
    child.once('error', error => finish(failure ?? error))
    child.once('close', (code, sig) => {
      if (failure) return finish(failure)
      if (code === 0) return finish()
      finish(Object.assign(Error(`Docker ${args[0]} exited with ${sig ?? code}: ${stderr.trim()}`), { stderr }))
    })
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-32768) })
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-32768) })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}
