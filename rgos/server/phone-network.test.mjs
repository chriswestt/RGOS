import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { phoneNetwork } from './phone-network.mjs'

// Supply all three adapters even for tests that should never reach one.
const unexpected = () => assert.fail('Unexpected phone integration call')
const network = (adapters) =>
  phoneNetwork({ run: unexpected, launch: unexpected, fetch: unexpected, ...adapters })
const name = 'device.test-net.ts.net'
const origin = 'https://' + name
const status = {
  BackendState: 'Running',
  Self: { Online: true, DNSName: 'Device.test-net.ts.net.' },
  CertDomains: [name],
  AuthURL: 'private-url',
  User: { account: 'private-user' },
}
const missing = () => {
  throw Object.assign(Error('CLI missing'), { code: 'ENOENT' })
}
const json = (body) => ({ stdout: JSON.stringify(body), stderr: 'private diagnostics' })

test('only the local status commands run and a matching HTTPS name and empty Serve config are required', async () => {
  for (const config of [null, {}]) {
    const commands = []
    const result = await network({
      run: async (bin, args, options) => {
        commands.push({ bin, args, options })
        if (!bin.startsWith('/Applications/')) return missing()
        return json(args[0] === 'status' ? status : config)
      },
    }).discover()
    assert.deepEqual(result, {
      state: 'ready',
      bin: '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      origin,
    })
    for (const [index, { bin, args, options }] of commands.entries()) {
      assert.ok(bin.startsWith('/'))
      assert.deepEqual(
        args,
        index === commands.length - 1 ? ['serve', 'status', '--json'] : ['status', '--json', '--peers=false'],
      )
      assert.equal(options.shell, false)
      assert.deepEqual(options.env, { TAILSCALE_BE_CLI: '1', PATH: '/usr/bin:/bin' })
      assert.ok(options.timeout > 0 && options.timeout <= 5000 && options.maxBuffer <= 1024 ** 2)
    }
  }
})

test('missing CLI, offline machines, invalid names and missing certificates never start Serve', async () => {
  for (const [run, state] of [
    [missing, 'missing'],
    [
      () => {
        throw Error('private error')
      },
      'unavailable',
    ],
    [() => ({ stdout: 'private CLI text' }), 'unavailable'],
  ])
    assert.deepEqual(await network({ run }).discover(), { state })
  for (const [patch, state] of [
    [{ BackendState: 'NeedsLogin' }, 'login'],
    [{ BackendState: 'Stopped' }, 'offline'],
    [{ Self: { ...status.Self, Online: false } }, 'offline'],
    [{ Self: null }, 'dns'],
    [{ Self: { DNSName: 'device.test-net.ts.net.other.test.' } }, 'dns'],
    [{ Self: { DNSName: 'wrong@device.test-net.ts.net.' } }, 'dns'],
    [{ Self: { DNSName: '-device.test-net.ts.net.' } }, 'dns'],
    [{ CertDomains: null }, 'https'],
    [{ CertDomains: name }, 'https'],
    [{ CertDomains: ['another.test-net.ts.net'] }, 'https'],
  ]) {
    let calls = 0
    const result = await network({
      run: () => {
        calls++
        return json({ ...status, ...patch })
      },
    }).discover()
    assert.deepEqual(result, { state })
    assert.equal(calls, 1)
  }
})

test('leave existing network routes alone and fail closed on unknown Serve output', async () => {
  for (const config of [
    { TCP: { 443: { HTTPS: true } } },
    { AllowFunnel: { [name + ':443']: true } },
    { Web: { private: 'path' } },
    { Foreground: { other: {} } },
    { Services: {} },
    [],
    'unexpected',
  ]) {
    const commands = []
    const result = await network({
      run: (_, args) => {
        commands.push(args)
        return json(commands.length === 1 ? status : config)
      },
    }).discover()
    assert.deepEqual(result, { state: 'busy' })
    assert.deepEqual(commands, [
      ['status', '--json', '--peers=false'],
      ['serve', 'status', '--json'],
    ])
  }
  const incomplete = network({
    run: (_, args) => (args[0] === 'status' ? json(status) : { stdout: 'invalid' }),
  })
  assert.deepEqual(await incomplete.discover(), { state: 'unavailable' })
})

test('foreground Serve targets only the temporary loopback listener and receives an abort signal', () => {
  const bin = '/fake/tailscale',
    calls = [],
    signals = []
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    kill: (signal) => signals.push(signal),
  })
  const cli = network({
    launch: (...args) => {
      calls.push(args)
      return child
    },
  })
  const controller = new AbortController()
  let exits = 0
  const input = { bin, port: 41931, signal: controller.signal, onExit: () => exits++ }
  cli.start(input)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].slice(0, 2), [bin, ['serve', '--https=443', 'http://127.0.0.1:41931']])
  const options = calls[0][2]
  assert.equal(options.stdio, 'ignore')
  assert.equal(options.shell, false)
  assert.deepEqual(options.env, { TAILSCALE_BE_CLI: '1', PATH: '/usr/bin:/bin' })
  controller.abort()
  child.emit('exit', null, 'SIGTERM')
  assert.deepEqual(signals, ['SIGTERM'])
  assert.equal(exits, 0)
  assert.throws(() => cli.start(input), { name: 'AbortError' })
  assert.equal(calls.length, 1)
})

test('an unexpected process error or exit notifies the host and detaches cancellation', () => {
  for (const event of ['exit', 'error']) {
    const controller = new AbortController()
    let exits = 0
    const process = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: unexpected })
    network({ launch: () => process }).start({
      bin: '/fake/tailscale',
      port: 41931,
      signal: controller.signal,
      onExit: () => exits++,
    })
    process.emit(event, Error('private diagnostics'))
    controller.abort()
    assert.equal(exits, 1)
  }
})

test('verification uses only the consented origin and never follows redirects or accepts a captive portal', async () => {
  const requests = []
  const signal = new AbortController().signal
  const cli = network({
    fetch: async (...args) => {
      requests.push(args)
      return Response.json({ id: 'expected' })
    },
  })
  assert.deepEqual(await cli.probe(origin, signal), { id: 'expected' })
  assert.deepEqual(requests, [[origin + '/api/pair', { signal, redirect: 'error', cache: 'no-store' }]])
  for (const response of [
    new Response('Login'),
    Response.json({ id: 'unexpected' }, { status: 403 }),
    new Response('invalid', { headers: { 'content-type': 'application/json' } }),
  ]) {
    await assert.rejects(network({ fetch: async () => response }).probe(origin, signal))
    assert.equal(response.bodyUsed, true)
  }
})
