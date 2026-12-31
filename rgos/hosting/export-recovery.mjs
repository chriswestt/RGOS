// Optional second step after scheduled-backup.mjs. Export only encrypted
// artifacts. The recipient's private identity belongs on the recovery device.
import { Encrypter } from 'age-encryption'
import {
  createWriteStream,
  chmodSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  createReadStream,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { join } from 'node:path'

process.umask(0o077)
const { HOME, CREDENTIALS_DIRECTORY: credentials } = process.env
const source = '/var/backups/rgos-owner'
const output = '/var/backups/rgos-export'
const get = (name) => readFileSync(join(credentials, name), 'utf8').trim()
const digest = async (name) => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(name)) hash.update(chunk)
  return hash.digest('hex')
}
async function publish() {
  const { archive, verifiedAt, bytes } = JSON.parse(readFileSync(join(source, 'last-verified.json')))
  if (!/^rgos-[\dT.Z-]+-[a-f0-9-]{36}\.age$/.test(archive) || !Number.isFinite(Date.parse(verifiedAt)))
    throw Error()
  const enc = new Encrypter()
  enc.addRecipient(get('recipient'))
  const key = get('vault-key')
  const vault = readFileSync(join(HOME, 'data/vault.enc')).toString('base64')
  if (!vault || Buffer.from(key, 'base64').length !== 32) throw Error()
  const encrypted = await enc.encrypt(JSON.stringify({ version: 1, key, vault }))
  const file = (name) => join(output, name)
  const tmp = (name) => file('.' + name)
  await pipeline(createReadStream(join(source, archive)), createWriteStream(tmp('chat.age')))
  if (statSync(tmp('chat.age')).size !== bytes) throw Error()
  writeFileSync(tmp('vault.age'), encrypted)
  const receipt = {
    archive,
    verifiedAt,
    bytes,
    chatHash: await digest(tmp('chat.age')),
    vaultHash: await digest(tmp('vault.age')),
  }
  writeFileSync(tmp('ready.json'), JSON.stringify(receipt) + '\n')
  for (const name of ['chat.age', 'vault.age', 'ready.json']) {
    chmodSync(tmp(name), 0o640)
    renameSync(tmp(name), file(name))
  }
}
publish().catch(() => {
  console.error('Recovery export failed. Check the last verified archive, vault, recipient and destination.')
  process.exitCode = 1
})
