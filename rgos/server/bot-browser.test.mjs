import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { createBotBrowser } from './bot-browser.mjs'

const VALUE = 'sw0rdfish-' + 'q7'.repeat(6)
let folder, server, socketPath, calls, replies

// Stands in for the service: it echoes the typed value back, as a careless page would.
before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'bb-'))
  socketPath = join(folder, 's')
  server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    calls.push([req.url, body])
    const reply = replies[req.url]?.(body) ?? {}
    res.writeHead(reply.error ? 400 : 200).end(JSON.stringify(reply))
  })
  server.listen(socketPath)
  await once(server, 'listening')
})
after(async () => {
  server.close()
  await rm(folder, { recursive: true, force: true })
})

const page = (extra = 'plain') => ({
  url: 'https://shop.example.com/' + extra,
  title: 'T ' + extra,
  text: 'x ' + extra,
  items: ['[e1] textbox "' + extra + '"'],
  more: false,
})

beforeEach(() => {
  calls = []
  replies = {
    '/open': () => page('tok-123456'),
    '/look': () => page('tok-123456'),
    '/about': () => ({ label: 'tok-123456', role: 'button', form: 'tok-123456', url: 'https://a.example/tok-123456', total: 'tok-123456' }),
    '/where': () => ({ url: 'https://shop.example.com/login?next=1' }),
    '/act': (body) => (body.move.do === 'download' ? { ...page(), file: { name: 'a.csv', base64: 'aGk=' } } : page(body.move.value)),
    '/shot': () => ({ base64: Buffer.from('png').toString('base64') }),
    '/key': () => ({ value: VALUE }),
  }
})

const veil = (text) => text.replaceAll('tok-123456', '[TOKEN saved in Vault]')
const make = (more) => createBotBrowser({ socketPath, veil, ...more })

test('without the service every method says so, and keeps the cause for the log', async () => {
  const browser = createBotBrowser({
    socketPath: join(folder, 'nothing.sock'), veil,
    secret: async () => VALUE, save: async () => {},
    computer: { take: async () => ({ data: Buffer.from('a') }), put: async () => {} },
  })
  const all = [
    () => browser.open('a', 'https://example.com'),
    () => browser.look('a'),
    () => browser.about('a', { ref: 'e1' }),
    () => browser.act('a', { do: 'click', ref: 'e1' }),
    () => browser.act('a', { do: 'type', ref: 'e1', secret: 'X' }),
    () => browser.act('a', { do: 'upload', ref: 'e1', path: '/workspace/a' }),
    () => browser.act('a', { do: 'download', ref: 'e1', path: '/workspace/a' }),
    () => browser.shot('a', '/workspace/a.png'),
    () => browser.saveKey('a', { ref: 'e1', name: 'K' }),
  ]
  for (const call of all)
    await assert.rejects(call(), (error) => {
      assert.equal(error.message, "The bots' browser is not set up on the server yet.")
      assert.equal(error.cause.code, 'ENOENT')
      assert.equal(error.expose, true)
      return true
    })
})

test('everything read from a page goes through the veil', async () => {
  const browser = make()
  for (const result of [
    await browser.open({ id: 'bot-1' }, 'shop.example.com'),
    await browser.look('bot-1', { more: true }),
    await browser.about('bot-1', { key: 'Enter' }),
    await browser.act('bot-1', { do: 'click', ref: 'e1' }),
  ])
    assert.ok(!JSON.stringify(result).includes('tok-123456'), JSON.stringify(result))
  assert.deepEqual(calls.map(([path, body]) => [path, body.bot]), [['/open', 'bot-1'], ['/look', 'bot-1'], ['/about', 'bot-1'], ['/act', 'bot-1']])
  assert.equal(calls[1][1].more, true)
  assert.throws(() => createBotBrowser({ socketPath }), /veil/)
})

test('about passes on the written words and the frame, veiled, only when given', async () => {
  replies['/about'] = () => ({
    label: 'Continue', text: 'Pay tok-123456', role: 'button', tag: 'button', type: 'submit', form: '', formText: 'tok-123456',
    url: 'https://a.example/', frame: 'https://pay.example/?t=tok-123456', total: '',
  })
  assert.deepEqual(await make().about('a', { ref: 'e1' }), {
    label: 'Continue', text: 'Pay [TOKEN saved in Vault]', role: 'button', tag: 'button', type: 'submit', form: '',
    formText: '[TOKEN saved in Vault]', url: 'https://a.example/', frame: 'https://pay.example/?t=[TOKEN saved in Vault]', total: '',
  })
})

test('a secret is fetched for the field\u2019s own address and is in nothing that comes back', async () => {
  const asked = []
  const browser = make({ secret: async (...args) => (asked.push(args), VALUE) })
  const result = await browser.act('a', { do: 'type', ref: 'e1', secret: 'SHOP', submit: true }, { chat: 3 })
  assert.deepEqual(asked, [['SHOP', 'https://shop.example.com/login?next=1', { chat: 3 }]])
  assert.deepEqual(calls.at(-1)[1].move, {
    do: 'type', ref: 'e1', value: VALUE, secret: true, kind: 'env', submit: true, origin: 'https://shop.example.com',
  })
  const login = make({ secret: async () => ({ value: VALUE, kind: 'login' }) })
  assert.ok(!JSON.stringify(await login.act('a', { do: 'type', ref: 'e1', secret: 'SHOP' })).includes(VALUE))
  assert.equal(calls.at(-1)[1].move.kind, 'login')
  assert.ok(!JSON.stringify(result).includes(VALUE), JSON.stringify(result))

  replies['/act'] = () => ({ error: `could not type ${VALUE} here` })
  await assert.rejects(browser.act('a', { do: 'type', ref: 'e1', secret: 'SHOP' }), (error) => {
    assert.ok(!String(error.stack).includes(VALUE) && !error.cause)
    return /could not type \[the saved value\] here/.test(error.message)
  })

  const refusing = make({ secret: async () => { throw Error('That login is only for other.example.com.') } })
  calls = []
  await assert.rejects(refusing.act('a', { do: 'type', ref: 'e1', secret: 'SHOP' }), /only for other\.example\.com/)
  assert.deepEqual(calls.map(([path]) => path), ['/where'], 'nothing was typed')
})

test('a key goes to save and only its name comes back', async () => {
  const saved = []
  const browser = make({ save: async (name, value) => void saved.push([name, value]) })
  assert.deepEqual(await browser.saveKey('a', { ref: 'e4', name: 'SHOP_KEY' }), { name: 'SHOP_KEY' })
  assert.deepEqual(saved, [['SHOP_KEY', VALUE]])
  const failing = make({ save: async (name, value) => { throw Error('Bad value ' + value) } })
  await assert.rejects(failing.saveKey('a', { ref: 'e4', name: 'K' }), (error) => !error.message.includes(VALUE))
})

test('files move through the bots\u2019 computer', async () => {
  const moved = []
  const computer = {
    take: async (input) => (moved.push(['take', input]), { data: Buffer.from('hello') }),
    put: async (input) => void moved.push(['put', input]),
  }
  const browser = make({ computer })
  await browser.act('a', { do: 'upload', ref: 'e1', path: '/workspace/agents/fin/bill.pdf' })
  assert.deepEqual(moved[0], ['take', { path: '/workspace/agents/fin/bill.pdf', max: 25 * 1024 * 1024 }])
  assert.deepEqual(calls.at(-1)[1].move, { do: 'upload', ref: 'e1', name: 'bill.pdf', base64: 'aGVsbG8=' })

  const got = await browser.act('a', { do: 'download', ref: 'e2', path: '/workspace/a.csv' })
  assert.equal(got.path, '/workspace/a.csv')
  assert.equal(got.file, undefined, 'the bytes are not handed to the bot')
  assert.deepEqual(moved[1], ['put', { path: '/workspace/a.csv', data: Buffer.from('hi') }])
  assert.deepEqual(await browser.shot('a', '/workspace/p.png'), { path: '/workspace/p.png' })
  assert.deepEqual(moved[2], ['put', { path: '/workspace/p.png', data: Buffer.from('png') }])

  await assert.rejects(make().shot('a', '/workspace/p.png'), /computer is off/)
  await assert.rejects(browser.act('a', { do: 'dance' }), /no such move/)
})

test('a stop before the call sends nothing', async () => {
  const gone = AbortSignal.abort()
  await assert.rejects(make().act('a', { do: 'click', ref: 'e1' }, {}, gone))
  assert.deepEqual(calls, [])
})

test('the token about gives goes back with the press', async () => {
  replies['/about'] = () => ({ label: 'Send', role: 'button', tag: 'button', form: '', url: 'https://a.example/', total: '', token: 'abc-1' })
  const browser = make()
  const { token } = await browser.about('a', { key: 'Enter' })
  assert.equal(token, 'abc-1')
  await browser.act('a', { do: 'press', key: 'Enter', token })
  assert.deepEqual(calls.at(-1)[1].move, { do: 'press', key: 'Enter', token: 'abc-1' })
})

test('a failure carries `untouched` only when nothing can have been pressed', async () => {
  const failed = (call) => call.then(() => assert.fail('it went through'), (error) => error)
  const browser = make({ secret: async () => VALUE, computer: { take: async () => { throw Error('No such file.') } } })
  const click = { do: 'click', ref: 'e1' }
  replies['/act'] = () => ({ error: 'That could not be clicked.', untouched: true })
  assert.equal((await failed(browser.act('a', click))).untouched, true)
  assert.equal((await failed(browser.act('a', { do: 'type', ref: 'e1', secret: 'S' }))).untouched, true)
  replies['/act'] = () => ({ error: 'The press was sent, but the page has not answered yet.' })
  for (const move of [click, { do: 'press', key: 'Enter' }, { do: 'type', ref: 'e1', secret: 'S' }])
    assert.ok(!('untouched' in (await failed(browser.act('a', move)))), move.do)
  // Failing before the page is asked to do anything.
  for (const call of [
    browser.act('a', { do: 'dance' }),
    browser.act('a', { do: 'upload', ref: 'e1', path: '/workspace/x' }),
    make().act('a', { do: 'type', ref: 'e1', secret: 'S' }),
    createBotBrowser({ socketPath: join(folder, 'gone.sock'), veil }).act('a', click),
  ])
    assert.equal((await failed(call)).untouched, true)
})

test('an unreadable total stays absent, with its lines', async () => {
  replies['/about'] = () => ({ label: 'Pay', role: 'button', tag: 'button', form: '', url: 'https://a.example/', totalText: 'Total: 3 x $10' })
  const said = await make().about('a', { ref: 'e1' })
  assert.ok(!('total' in said))
  assert.equal(said.totalText, 'Total: 3 x $10')
})
