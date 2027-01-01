import test from 'node:test'
import assert from 'node:assert/strict'
import { askedIn, findSecrets, hasSecret, keyLines } from './secret-text.mjs'

const jwt = ['eyJ' + 'a1B2'.repeat(20), 'eyJ' + 'c3D4'.repeat(60), 'e5F6'.repeat(11)].join('.')
const token = 'q7R8'.repeat(10)
const asked = ['TWENTY_API_KEY']
const names = (text, wanted) => findSecrets(text, wanted).map((s) => [s.value, s.variable, s.named])

test('a bare login token is a secret without any cue word', () => {
  const said = jwt + '\n\n\nHere it is!'
  assert.deepEqual(names(said), [[jwt, undefined, false]])
  assert.deepEqual(names(said, asked), [[jwt, 'TWENTY_API_KEY', true]])
  assert.deepEqual(names('Here: ' + jwt + '.', ['twenty_api_key']), [[jwt, 'TWENTY_API_KEY', true]])
  assert.equal(hasSecret(said), true)
})

test('a bare token counts only once a bot has asked for a key', () => {
  assert.deepEqual(names(token), [])
  assert.equal(hasSecret(token), false)
  assert.equal(hasSecret(token, asked), true)
  assert.deepEqual(names(token, asked), [[token, 'TWENTY_API_KEY', true]])
})

test('several asked names need the service to pick one', () => {
  assert.deepEqual(names(token, ['A_KEY', 'B_KEY']), [[token, undefined, false]])
  assert.deepEqual(names('here is the twenty key ' + token, ['TWENTY_API_KEY', 'ELLIPSEND_MCP_API_KEY']), [
    [token, 'TWENTY_API_KEY', true],
  ])
})

test('a name written in the message wins', () => {
  assert.deepEqual(names('OTHER_KEY=' + token, asked), [[token, 'OTHER_KEY', true]])
  // The asked name is taken, so the second value is not saved over the first.
  const second = 'z9Y8'.repeat(10)
  assert.deepEqual(names('TWENTY_API_KEY=' + token + '\nand the key ' + second, asked), [
    [token, 'TWENTY_API_KEY', true],
    [second, undefined, false],
  ])
})

test('ordinary text stays untouched after a bot asks for a key', () => {
  for (const text of [
    'I will find it tomorrow and send it over.',
    'See https://example.com/docs/getting-started-with-the-version-2-interface/setup',
    'https://example.com/page#section-2-of-the-long-setup-guide',
    '123e4567-e89b-12d3-a456-426614174000',
    'quarterly-report-2026-final-version.pdf',
    '[TWENTY_API_KEY saved in Vault]',
  ])
    assert.deepEqual(findSecrets(text, asked), [], text)
})

test('invalid asked values are ignored', () => {
  for (const wanted of [
    'TWENTY_API_KEY',
    ['two words'],
    ['TWENTY_API_KEY', 7],
    Array.from({ length: 9 }, (_, i) => 'KEY_' + i),
    null,
  ]) {
    assert.deepEqual(findSecrets(token, wanted), [])
    assert.deepEqual(names(jwt, wanted), [[jwt, undefined, false]])
  }
})

test('only a key’s name arms it, and only something shaped and sent like a key is taken', () => {
  assert.deepEqual(askedIn('Send `TWENTY_API_KEY=the key`, set MAX_OUTPUT_TOKENS=4000, AUTHOR=me and KEYWORDS=a,b. Or KAPSO_TOKEN=x'), ['TWENTY_API_KEY', 'KAPSO_TOKEN'])
  assert.deepEqual(askedIn(undefined), [])
  // A commit hash, a short id and a token in the middle of a real message stay as written.
  for (const text of ['3f0683487099e494251fa4110ec9f6434e5c0391', 'IMG_20261231_184530123_HDR', token + '\n' + 'This is the document I meant, please read all of it before the call tomorrow and tell me what you think.'])
    assert.deepEqual(names(text, asked), [], text)
  assert.deepEqual(names(token + '\n\nHere it is!', asked), [[token, 'TWENTY_API_KEY', true]])
})

test('a list of NAME=value lines is recognised as keys to save together', () => {
  const value = (seed) => seed.repeat(10)
  const three = ['TWENTY_API_KEY=' + value('k7Q2'), 'export OPENAI_API_KEY="' + value('m3N4') + '"', 'DB_PASSWORD=' + value('p5R6')]
  assert.equal(keyLines(three.join('\n')), true)
  assert.equal(keyLines(three.join('\r\n')), true)
  const env = ['# app', 'NODE_ENV=production', 'PORT=3000', three[0], '', three[1], 'LOG_LEVEL=info', three[2], 'SITE_URL=https://example.org', 'DEBUG=false']
  assert.equal(env.length, 10)
  assert.equal(keyLines(env.join('\n')), true)
  for (const text of [
    three[0],
    three[0] + '\nPORT=3000',
    'Please check the keys tomorrow.\nThen tell me what you think.',
    three.join('\n') + '\n-----BEGIN PRIVATE KEY-----\nabc',
    three.join('\n') + '\nand the token ' + value('z9Y8'),
    three[0] + '\nDB_PASSWORD=' + value('p5R6') + ';more',
    undefined,
  ])
    assert.equal(keyLines(text), false, String(text))
})
