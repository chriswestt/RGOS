import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname } from 'node:path'
import { openBridge, shimPath } from './agent-bridge.mjs'

const schema = { type: 'object', properties: { text: { type: 'string' } }, required: [], additionalProperties: false }

function fakeToolbox() {
  const calls = []
  return {
    calls,
    list: () => [
      { name: 'file_read', description: 'Read', inputSchema: schema, kind: 'read' },
      { name: 'computer_run', description: 'Run', inputSchema: schema, kind: 'act' },
    ],
    async call(ctx, name, args) {
      calls.push([name, args])
      if (args.text === 'stop') throw new Error('aborted')
      if (args.text === 'slow') await new Promise((resolve) => setTimeout(resolve, 100))
      const ok = args.text !== 'fail'
      const kind = name === 'file_read' ? 'read' : 'act'
      return { ok, content: `${name}:${args.text}`, summary: `Did ${args.text}`, kind }
    },
  }
}

async function setup(t, options = {}) {
  const toolbox = fakeToolbox()
  const bridge = await openBridge({ toolbox, ctx: {}, ...options })
  t.after(() => bridge.close())
  return { toolbox, bridge }
}

// A minimal MCP client over the real shim, with only the env the CLI would pass.
function client(t, bridge) {
  const child = spawn(bridge.mcp.command, bridge.mcp.args, { env: bridge.mcp.env })
  t.after(() => child.kill())
  const waiting = new Map()
  const seen = []
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    const done = buffer.split('\n')
    buffer = done.pop()
    for (const line of done) {
      const message = JSON.parse(line)
      assert.equal(message.jsonrpc, '2.0')
      seen.push(message)
      waiting.get(message.id)?.(message)
    }
  })
  let next = 0
  const request = (method, params, id = ++next) => new Promise((resolve) => {
    waiting.set(id, resolve)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  const call = (name, text) => request('tools/call', { name, arguments: { text }, _meta: {} })
  const exited = new Promise((resolve) => child.on('exit', resolve))
  return { child, request, call, seen, exited }
}

test('the shim speaks MCP and runs tools through the bridge', async (t) => {
  const { toolbox, bridge } = await setup(t)
  assert.deepEqual(bridge.mcp.args, [shimPath])
  assert.deepEqual(bridge.mcp.tools, ['file_read', 'computer_run'])
  assert.deepEqual(Object.keys(bridge.mcp.env), ['RGOS_TOOLS_SOCKET', 'RGOS_TOOLS_TOKEN'])
  const mcp = client(t, bridge)

  const probe = await mcp.request('server/discover', {}, 'server-discover-probe-1')
  assert.equal(probe.id, 'server-discover-probe-1')
  assert.equal(probe.error.code, -32601)

  mcp.child.stdin.write('not json\n')
  const hello = await mcp.request('initialize', { protocolVersion: '2025-11-25' })
  assert.equal(hello.result.protocolVersion, '2025-11-25')
  assert.deepEqual(hello.result.serverInfo, { name: 'rgos', version: '1' })
  mcp.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  assert.deepEqual((await mcp.request('ping')).result, {})

  const { result } = await mcp.request('tools/list')
  assert.deepEqual(result.tools, [
    { name: 'file_read', description: 'Read', inputSchema: schema },
    { name: 'computer_run', description: 'Run', inputSchema: schema },
  ])

  // U+2028 is legal inside a JSON string and must not split a line.
  const read = await mcp.call('file_read', 'a\u2028b')
  assert.deepEqual(read.result, { content: [{ type: 'text', text: 'file_read:a\u2028b' }], isError: false })
  assert.equal((await mcp.call('file_read', 'fail')).result.isError, true)

  const before = toolbox.calls.length
  assert.equal((await mcp.call('file_write', 'x')).result.isError, true)
  assert.equal(toolbox.calls.length, before)

  assert.equal((await mcp.call('computer_run', 'stop')).result.isError, true)
  assert.equal((await mcp.call('file_read', 'x'.repeat(3 * 1024 * 1024))).result.isError, true)

  const [slow, quick] = [mcp.call('computer_run', 'slow'), mcp.call('file_read', 'quick')]
  assert.equal((await quick).result.content[0].text, 'file_read:quick')
  assert.equal((await slow).result.content[0].text, 'computer_run:slow')
})

test('progress and action are reported once per call', async (t) => {
  const progress = []
  const actions = []
  const { bridge } = await setup(t, {
    onProgress: (event) => progress.push(event),
    onAction: (event) => actions.push(event),
  })
  const mcp = client(t, bridge)
  await mcp.call('computer_run', 'fail')
  assert.deepEqual(progress, [{ tool: 'computer_run', label: 'Running a command' }])
  assert.deepEqual(actions, [{ tool: 'computer_run', kind: 'act', summary: 'Did fail', ok: false }])
  await mcp.call('file_read', 'ok')
  assert.deepEqual(progress[1], { tool: 'file_read', label: 'Reading a file' })
  assert.deepEqual(actions[1], { tool: 'file_read', kind: 'read', summary: 'Did ok', ok: true })
  assert.equal(progress.length + actions.length, 4)
})

test('a wrong token or an oversized line is disconnected and nothing runs', async (t) => {
  const { toolbox, bridge } = await setup(t)
  const { RGOS_TOOLS_SOCKET: path, RGOS_TOOLS_TOKEN: token } = bridge.mcp.env
  const request = { id: 1, method: 'call', name: 'file_read', arguments: { text: 'x' } }
  const attempts = [
    `${JSON.stringify({ ...request, token: 'f'.repeat(token.length) })}\n`,
    `${JSON.stringify({ ...request, token: 'short' })}\n`,
    `${JSON.stringify(request)}\n`,
    'null\n',
    'x'.repeat(2 * 1024 * 1024 + 1),
  ]
  for (const attempt of attempts) {
    const received = await new Promise((resolve) => {
      let data = ''
      const socket = createConnection(path, () => socket.write(attempt))
      socket.on('data', (chunk) => { data += chunk })
      socket.on('error', () => {})
      socket.on('close', () => resolve(data))
    })
    assert.equal(received, '')
  }
  assert.equal(toolbox.calls.length, 0)
})

test('close removes the folder, and the shim then has no tools', async (t) => {
  const { bridge } = await setup(t)
  const path = bridge.mcp.env.RGOS_TOOLS_SOCKET
  assert.ok(path.length < 100)
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700)
  const connected = client(t, bridge)
  assert.equal((await connected.request('tools/list')).result.tools.length, 2)

  await bridge.close()
  await bridge.close()
  assert.equal(existsSync(dirname(path)), false)

  for (const mcp of [connected, client(t, bridge)]) {
    assert.deepEqual((await mcp.request('tools/list')).result.tools, [])
    assert.equal((await mcp.call('file_read', 'x')).result.isError, true)
    mcp.child.stdin.end()
    assert.equal(await mcp.exited, 0)
  }
})

test('the shim exits when its stdin closes', async (t) => {
  const { bridge } = await setup(t)
  const mcp = client(t, bridge)
  await mcp.request('tools/list')
  mcp.child.stdin.end()
  assert.equal(await mcp.exited, 0)
})

test('a callback that throws or rejects does not break a call', async (t) => {
  const { bridge } = await setup(t, {
    onProgress: () => { throw new Error('boom') },
    onAction: async () => { throw new Error('boom') },
  })
  const mcp = client(t, bridge)
  assert.equal((await mcp.call('file_read', 'ok')).result.isError, false)
})

test('the step for a recording names the file being heard', async (t) => {
  const progress = []
  const toolbox = {
    list: () => [{ name: 'transcribe', description: 'Hear', inputSchema: schema, kind: 'read' }],
    call: async () => ({ ok: true, content: 'x', summary: 'x', kind: 'read' }),
  }
  const bridge = await openBridge({ toolbox, ctx: {}, onProgress: (event) => progress.push(event) })
  t.after(() => bridge.close())
  const mcp = client(t, bridge)
  await mcp.request('tools/call', { name: 'transcribe', arguments: { path: 'inbox/t/m/Voice note.m4a' } })
  await mcp.request('tools/call', { name: 'transcribe', arguments: {} })
  assert.deepEqual(progress.map((event) => event.label), ['Listening to Voice note.m4a', 'Listening to a recording'])
})
