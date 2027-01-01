// MCP over stdio for one bot turn. The CLI starts this with a nearly empty
// environment, so it uses Node built-ins only and forwards everything to the worker.
import { createConnection } from 'node:net'

const { RGOS_TOOLS_SOCKET: path, RGOS_TOOLS_TOKEN: token } = process.env
// The bridge drops the connection on longer lines, which would end every tool.
const maxLine = 2 * 1024 * 1024
const waiting = new Map()
let socket
let gone = !path || !token
let count = 0

// Split on \n only: readline would also split on U+2028, which JSON leaves raw.
function lines(stream, handle) {
  let parts = []
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    const pieces = chunk.split('\n')
    const rest = pieces.pop()
    for (const piece of pieces) {
      handle(parts.join('') + piece)
      parts = []
    }
    parts.push(rest)
  })
}

function parse(line) {
  try {
    return JSON.parse(line)
  } catch {}
}

function lose() {
  gone = true
  for (const done of waiting.values()) done()
  waiting.clear()
}

function connect() {
  // Writes made before the connection is up are queued by Node.
  socket = createConnection(path)
  socket.on('error', () => {})
  socket.on('close', lose)
  lines(socket, (line) => {
    const reply = parse(line)
    const done = waiting.get(reply?.id)
    if (!done) return
    waiting.delete(reply.id)
    done(reply)
  })
}

// done() gets no reply when the bridge cannot be reached. No timeout: tools can be slow.
function ask(request, done) {
  if (gone) return done()
  const id = ++count
  const line = JSON.stringify({ id, token, ...request })
  if (Buffer.byteLength(line) > maxLine) return done({ error: 'That input is too large. Send it in smaller parts.' })
  if (!socket) connect()
  waiting.set(id, done)
  socket.write(`${line}\n`)
}

function send(id, body) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`)
}

function handle(line) {
  const message = parse(line)
  // Notifications have no id and need no answer.
  if (typeof message?.method !== 'string' || message.id === undefined) return
  const { id, method, params } = message
  const reply = (result) => send(id, { result })

  if (method === 'initialize') {
    return reply({
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'rgos', version: '1' },
    })
  }
  if (method === 'ping') return reply({})
  if (method === 'tools/list') {
    return ask({ method: 'list' }, (answer) => reply({ tools: answer?.result ?? [] }))
  }
  if (method === 'tools/call') {
    return ask({ method: 'call', name: params?.name, arguments: params?.arguments }, (answer) => {
      const text = answer?.result?.content ?? answer?.error
        ?? 'RGOS tools are not reachable, so it is unknown whether this ran.'
      reply({ content: [{ type: 'text', text }], isError: answer?.result?.ok !== true })
    })
  }
  send(id, { error: { code: -32601, message: 'Method not found' } })
}

// Flush first: pipe writes can still be pending when the input ends.
const quit = () => process.stdout.write('', () => process.exit(0))

process.stdout.on('error', () => process.exit(0))
lines(process.stdin, handle)
process.stdin.on('end', quit)
process.stdin.on('error', quit)
