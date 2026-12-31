import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { checkLoad } from './load-check.mjs'

test('independent owners see complete jobs before and after reconnects and remote sign-outs', async () => {
  const result = await checkLoad('quick')
  assert.equal(result.installations, 2)
  assert.equal(result.sessions, 4)
  assert.equal(result.reconnects, 4)
  assert.equal(result.signedOutRemotely, 2)
  assert.equal(result.replies, 8)
  assert.equal(result.jsonRequests, 52)
  assert(result.streamChanges >= 32)
  assert(result.p50Ms >= 0 && result.p95Ms >= result.p50Ms)
  assert(Number.isFinite(result.jsonRequestsPerSecond) && result.jsonRequestsPerSecond > 0)
  assert(Object.values(result).every(Number.isFinite))
})

test('the offline exercise has no arbitrary target or custom concurrency option', async () => {
  await assert.rejects(checkLoad({ installations: 10 }), assert.AssertionError)
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'load-check.mjs'), 'unused.invalid'], {
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.equal(child.status, 1)
  assert.equal(child.stdout, '')
  assert.match(child.stderr, /Run without arguments/)
  assert(!child.stderr.includes('unused.invalid'))
})
