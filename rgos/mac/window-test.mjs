// Uses an unshown WKWebView with a non-persistent store and no active app.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { createApp } from '../server/http.mjs'
import { createRuntime } from '../server/runtime.mjs'
import { openStorage } from '../server/storage.mjs'

const directory = mkdtempSync(join(tmpdir(), 'rgos-native-'))
const storage = openStorage({ directory })
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  availability: async () => ({ claude: { ready: true } }),
  runWithFallback: async () => ({ provider: 'claude', text: 'Fixture answer' }),
})
const attachment = randomUUID()
const server = createApp({
  runtime: storage.protect(runtime),
  macAlerts: true,
  attachments: {
    serve(id, req, res) {
      assert.equal(id, attachment)
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Disposition': 'attachment; filename="note.txt"',
      })
      res.end('from app')
    },
  },
  subscribe: () => () => {},
  push: { publicKey: null },
  dist: process.env.RGOS_TEST_DIST ?? join(import.meta.dirname, '..', 'dist'),
})
const run = async (command, args) => {
  const result = await promisify(execFile)(command, args, {
    cwd: import.meta.dirname,
    env: { HOME: directory, PATH: process.env.PATH, TMPDIR: tmpdir() },
    timeout: 90000,
  })
  if (result.stdout) console.log(result.stdout.trim())
}
try {
  const first = await runtime.action({ type: 'createBot', name: 'Atlas', order: ['claude'] })
  const second = await runtime.action({ type: 'createBot', name: 'Cora', order: ['claude'] })
  await runtime.action({
    type: 'send',
    threadId: second.threadId,
    text: 'Fixture question',
    requestId: 'window-check',
  })
  for (let i = 0; i < 50 && (await runtime.snapshot()).runs[0]?.status !== 'done'; i++)
    await new Promise((r) => setTimeout(r, 20))
  const reply = (await runtime.snapshot()).messages.at(-1)
  assert.equal(reply.text, 'Fixture answer')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const binaries = [
    ['files', ['ChatDownloads.swift', 'ChatDownloadsTests.swift'], []],
    [
      'window',
      ['TaskAlerts.swift', 'ChatWindow.swift', 'ChatDownloads.swift', 'ChatWindowTests.swift'],
      [
        'http://127.0.0.1:' + server.address().port,
        first.threadId,
        second.threadId,
        reply.id,
        directory,
        attachment,
      ],
    ],
  ]
  for (const [name, files, args] of binaries) {
    const helper = join(directory, name)
    // WKWebView hides getUserMedia from test executables that lack the
    // production microphone usage description. Never request the mic here.
    const info = name === 'window'
      ? ['-sectcreate', '__TEXT', '__info_plist', 'Info.plist'].flatMap((value) => ['-Xlinker', value])
      : []
    await run('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-DRGOS_TESTING', ...files, ...info, '-o', helper])
    await run(helper, args)
  }
} finally {
  server.closeAllConnections()
  server.close()
  runtime.close()
  storage.close()
  rmSync(directory, { recursive: true, force: true })
}
