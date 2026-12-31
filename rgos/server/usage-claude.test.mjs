import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, readFile, rm, chmod, symlink, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
import { loginProfile } from './providers.mjs'
import { readClaudeUsage } from './usage-claude.mjs'

const fake = String.raw`
const fs = require('node:fs')
const dir = process.env.CLAUDE_CONFIG_DIR
const {version,events,mode} = JSON.parse(fs.readFileSync(dir+'/response','utf8'))
const args=process.argv.slice(2)
fs.appendFileSync(dir+'/calls', JSON.stringify({args,pid:process.pid,env:process.env,cwd:process.cwd()})+'\n')
console.error('PRIVATE_DIAGNOSTIC')
if(args[0]==='--version')console.log(version)
else if(mode==='bad')console.log('PRIVATE_ERROR')
else if(mode==='huge')process.stdout.write('x'.repeat(270000))
else if(mode==='hang')setInterval(()=>{},1000)
else {
  process.exitCode=mode==='failed'?1:0
  const out=events.map(e=>JSON.stringify(e)).join('\n')+'\n'
  process.stdout.write(out.slice(0,77))
  setTimeout(()=>process.stdout.write(out.slice(77)),2)
}
`

// Structure of 2.1.358 --print /usage. All example data is synthetic.
function response(text = 'Current session: 22% used') {
  const events = [
    { type: 'system', subtype: 'ui_invalidate' },
    {
      type: 'system',
      subtype: 'init',
      apiKeySource: 'none',
      served_by_anthropic: true,
      tools: [],
      mcp_servers: [],
      slash_commands: ['clear', 'usage'],
      claude_code_version: '2.1.358',
    },
    {
      type: 'assistant',
      local_command_run: { command: 'usage', args: '' },
      parent_tool_use_id: null,
      message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] },
    },
    {
      type: 'result',
      is_error: false,
      subtype: 'success',
      num_turns: 0,
      duration_api_ms: 0,
      total_cost_usd: 0,
      modelUsage: {},
      permission_denials: [],
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      result: text,
      local_command: 'usage',
    },
  ].map((e) => ({ ...e, session_id: 'example' }))
  return { version: '2.1.358 (Claude Code)', events }
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'rgos-claude-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'claude')
  const dir = join(home, '.claude')
  const bin = join(root, 'fake-claude')
  await mkdir(dir, { mode: 0o700, recursive: true })
  await writeFile(bin, '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  const profile = await loginProfile('claude', { RGOS_AUTH_DIR: root, RGOS_CLAUDE_BIN: bin })
  assert.equal(profile.home, home)
  Object.assign(profile.env, {
    ANTHROPIC_API_KEY: 'PRIVATE_KEY',
    ANTHROPIC_BASE_URL: 'PRIVATE_URL',
    CLAUDE_CODE_OAUTH_TOKEN: 'PRIVATE_TOKEN',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    NODE_OPTIONS: 'PRIVATE_OPTIONS',
    HTTPS_PROXY: 'PRIVATE_PROXY',
  })
  return {
    profile,
    dir,
    async run(value, signal) {
      await writeFile(join(dir, 'response'), JSON.stringify(value))
      return readClaudeUsage(profile, signal)
    },
    async calls() {
      const log = await readFile(join(dir, 'calls'), 'utf8').catch(() => '')
      return log
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    },
  }
}

function reset(minutes) {
  const at = Math.floor(Date.now() / 60000) * 60000 + minutes * 60000
  const time = new Date(at)
  const hours = time.getUTCHours()
  const mins = time.getUTCMinutes()
  return {
    at,
    text: [
      time.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }),
      time.getUTCDate() + ',',
      String(hours % 12 || 12) +
        (mins ? ':' + String(mins).padStart(2, '0') : '') +
        (hours < 12 ? 'am' : 'pm'),
      '(UTC)',
    ].join(' '),
  }
}

test('Claude /usage uses the isolated login, no tools, no shell secrets and only returns confirmed limits', async (t) => {
  const f = await fixture(t)
  const short = reset(60)
  const week = reset(6 * 1440 - new Date().getUTCMinutes())
  const result = await f.run(
    response(
      [
        'PRIVATE_ACCOUNT@example.invalid',
        'Current session: 0% used · resets ' + short.text,
        'Current week (all models): 98.5% used · resets ' + week.text,
        'Current week (Fable): 100% used',
        'Current week (PRIVATE_MODEL): 35% used',
        'Usage credits: 50% used',
      ].join('\n'),
    ),
  )
  assert.deepEqual(result, [
    { label: '5 hours', usedPercent: 0, windowMinutes: 300, resetsAt: short.at },
    { label: 'Weekly', usedPercent: 98.5, windowMinutes: 10080, resetsAt: week.at },
    { label: 'Weekly · Fable', usedPercent: 100, windowMinutes: 10080 },
  ])
  const calls = await f.calls()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].args, ['--version'])
  assert.deepEqual(calls[1].args, [
    '--print',
    '--restricted',
    '--safe-mode',
    '--tools',
    '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--no-chrome',
    '--permission-prompts',
    'none',
    '--prompt-suggestions',
    'false',
    '--system-prompt-snapshot',
    'off',
    '--output-format',
    'stream-json',
    '--verbose',
    '--max-turns',
    '0',
    '/usage',
  ])
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE_/)
  for (const { env, cwd } of calls) {
    assert.equal(env.HOME, f.profile.env.HOME)
    assert.equal(env.CLAUDE_CONFIG_DIR, f.dir)
    assert.equal(env.XDG_CONFIG_HOME, f.profile.env.XDG_CONFIG_HOME)
    assert.equal(env.ANTHROPIC_CONFIG_DIR, f.profile.env.ANTHROPIC_CONFIG_DIR)
    assert.equal(env.TZ, 'UTC')
    assert.equal(env.DISABLE_TELEMETRY, '1')
    assert.equal(env.DISABLE_AUTOUPDATER, '1')
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined)
    assert.notEqual(cwd, process.cwd())
    assert.notEqual(cwd, f.profile.home)
    await assert.rejects(stat(cwd), { code: 'ENOENT' })
  }
})

test('Claude reads UTC resets with or without the year and across the New Year boundary', async (t) => {
  const f = await fixture(t)
  t.mock.method(Date, 'now', () => Date.UTC(2031, 11, 31, 20))
  const result = await f.run(
    response(
      [
        'Current session: 43% used · resets Dec 31 at 10:24pm (UTC)',
        'Current week (all models): 7% used · resets Jan 3, 2032 at 1am (UTC)',
        'Current week (Sonnet): 19% used · resets Jan 1 at 12am (UTC)',
        'Current week (Opus): 2% used · resets Jan 2, 2031 at 12pm (UTC)',
        'Current week (Fable): 0% used · resets Jan 14, 2032 at 8pm (UTC)',
      ].join('\n'),
    ),
  )
  assert.deepEqual(result, [
    { label: '5 hours', usedPercent: 43, windowMinutes: 300, resetsAt: Date.UTC(2031, 11, 31, 22, 24) },
    { label: 'Weekly', usedPercent: 7, windowMinutes: 10080, resetsAt: Date.UTC(2032, 0, 3, 1) },
    { label: 'Weekly · Sonnet', usedPercent: 19, windowMinutes: 10080, resetsAt: Date.UTC(2032, 0, 1) },
    { label: 'Weekly · Opus', usedPercent: 2, windowMinutes: 10080 },
    { label: 'Weekly · Fable', usedPercent: 0, windowMinutes: 10080 },
  ])
})

test('Claude ignores malformed percentages, unrelated statistics and ambiguous reset dates', async (t) => {
  const f = await fixture(t)
  assert.deepEqual(await f.run(response('Estimated cost: $0.00\nUsage: 0 input\nContext: 99% used')), [])
  assert.deepEqual(
    await f.run(
      response(
        [
          'Current session: -4% used',
          'Current session: 101% used',
          'Current session: 1e2% used',
          'Current week (all models): 37% used · resets Feb 31, 12am (UTC)',
          'Current week (Sonnet): 0% used · resets Dec 31, 8pm (Unknown)',
        ].join('\n'),
      ),
    ),
    [
      { label: 'Weekly', usedPercent: 37, windowMinutes: 10080 },
      { label: 'Weekly · Sonnet', usedPercent: 0, windowMinutes: 10080 },
    ],
  )
  assert.deepEqual(await f.run(response('Current session: 6% used\nCurrent session: 7% used')), [])
})

test('Claude rejects client and protocol mismatches, tool use, paid calls, and generated answers', async (t) => {
  const f = await fixture(t)
  for (const version of ['2.1.357 (Claude Code)', '3.0.0 (Claude Code)', '2.1.358 (Other)']) {
    assert.deepEqual(await f.run({ ...response(), version }), [])
  }
  assert.deepEqual(
    (await f.calls()).map((c) => c.args),
    [['--version'], ['--version'], ['--version']],
  )
  for (const edit of [
    ([, i]) => (i.apiKeySource = 'apiKeyHelper'),
    ([, i]) => (i.served_by_anthropic = false),
    ([, i]) => i.tools.push('Bash'),
    ([, i]) => i.mcp_servers.push({}),
    ([, i]) => (i.slash_commands = []),
    ([, , a]) => (a.message.model = 'some-model'),
    ([, , a]) => (a.local_command_run.args = 'extra'),
    ([, , a]) => a.message.content.push({ type: 'tool_use' }),
    ([, , , r]) => (r.num_turns = 1),
    ([, , , r]) => (r.total_cost_usd = 0.01),
    ([, , , r]) => (r.duration_api_ms = 10),
    ([, , , r]) => (r.usage.input_tokens = 1),
    ([, , , r]) => (r.is_error = true),
    ([, , , r]) => (r.local_command = 'context'),
    ([, , , r]) => (r.session_id = 'other'),
    ([, , , r]) => (r.result = 'Current session: 100% used'),
    (list) => list.push({ type: 'tool_call' }),
  ]) {
    const data = response()
    edit(data.events)
    assert.deepEqual(await f.run(data), [], String(edit))
  }
  for (const mode of ['failed', 'bad', 'huge']) assert.deepEqual(await f.run({ ...response(), mode }), [])
})

test('Claude aborts blocked clients and never launches with a missing, foreign or linked profile', async (t) => {
  const f = await fixture(t)
  assert.deepEqual(await f.run(response(), AbortSignal.abort()), [])
  assert.deepEqual(await readClaudeUsage({ ...f.profile, id: 'chatgpt' }), [])
  assert.deepEqual(
    await readClaudeUsage({ ...f.profile, env: { ...f.profile.env, CLAUDE_CONFIG_DIR: '/other' } }),
    [],
  )
  assert.deepEqual(await f.calls(), [])
  const controller = new AbortController()
  const pending = f.run({ ...response(), mode: 'hang' }, controller.signal)
  let pid
  // The whole suite runs in parallel. Allow a slow spawn on a busy machine.
  for (let i = 0; i < 600 && !pid; i++) {
    await pause(10)
    pid = (await f.calls())[1]?.pid
  }
  controller.abort()
  assert.deepEqual(await pending, [])
  assert.ok(pid)
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0)
    } catch {
      break
    }
    await pause(10)
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  await chmod(f.profile.home, 0o755)
  assert.deepEqual(await f.run(response()), [])
  await chmod(f.profile.home, 0o700)
  await rm(f.dir, { recursive: true })
  assert.deepEqual(await readClaudeUsage(f.profile), [])
  await symlink(f.profile.home, f.dir)
  assert.deepEqual(await readClaudeUsage(f.profile), [])
  assert.deepEqual((await f.calls()).length, 0)
})
