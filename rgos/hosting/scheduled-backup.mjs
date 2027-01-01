// This job runs separately from the worker. It never loads the worker's
// credential or invokes a model. Only a verified archive advances the receipt.
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statfsSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const GiB = 1024 ** 3
const counts = ['bots', 'notes', 'messages', 'attachments', 'tasks', 'routines']

function check(ok) {
  if (!ok) throw Error()
}

export function leftOutNote(count, bytes) {
  const size = bytes >= GiB ? (bytes / GiB).toFixed(1) + ' GB' : Math.ceil(bytes / 1024 ** 2) + ' MB'
  return `${count} big ${count === 1 ? 'file' : 'files'} (${size}) ${count === 1 ? 'is' : 'are'} not in this backup.`
}

function readPassphrase(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    // systemd can grant the service a read ACL on a root-owned credential.
    // Only allow that exception at the automatic mount for this one unit.
    const acl =
      path === '/run/credentials/rgos-backup.service/backup.passphrase' &&
      s.uid === 0 &&
      (s.mode & 0o7777) === 0o440
    check(
      s.isFile() &&
        s.nlink === 1 &&
        s.size <= 1025 &&
        (acl || (s.uid === process.getuid() && !(s.mode & 0o077))),
    )
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd))
    const password = raw.replace(/\n$/, '')
    const length = [...password].length
    check(length >= 16 && length <= 256 && password.trim() && !/[\r\n\0]/u.test(password))
    return password
  } finally {
    closeSync(fd)
  }
}

function privatePath(path, directory) {
  const info = lstatSync(path)
  check(info.uid === process.getuid() && !(info.mode & 0o077))
  check(directory ? info.isDirectory() : info.isFile() && info.nlink === 1 && info.size > 0)
  return info
}

export async function scheduleBackup({ home, directory, credentials }, runBackup, space = statfsSync) {
  let stage = 'Check the private directories and the systemd credential.'
  try {
    const data = join(home, 'data')
    const paths = [data, directory, credentials]
    for (const path of paths) {
      check(isAbsolute(path) && realpathSync.native(path) === path)
      check(paths.filter((other) => other === path || path.startsWith(other + sep)).length === 1)
    }
    const source = privatePath(data, true)
    const dest = privatePath(directory, true)
    check(source.dev !== dest.dev || source.ino !== dest.ino)
    const password = readPassphrase(join(credentials, 'backup.passphrase'))
    const marker = join(directory, 'last-verified.json')
    if (lstatSync(marker, { throwIfNoEntry: false })) privatePath(marker, false)
    stage = 'Check available storage before the next backup.'
    const free = () => {
      const { bavail, bsize } = space(directory)
      return bavail * bsize
    }
    check(free() >= GiB)
    const createdAt = new Date().toISOString()
    const archive = 'rgos-' + createdAt.replaceAll(':', '-') + '-' + randomUUID() + '.age'
    const file = join(directory, archive)
    stage = 'Creation failed. Check worker data, temporary space and backup storage.'
    const created = await runBackup({ action: 'create', data, file, password })
    stage = 'Verification failed. The previous verification record still applies.'
    const before = privatePath(file, false)
    const verified = await runBackup({ action: 'verify', file, password })
    const after = privatePath(file, false)
    check(['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every((key) => before[key] === after[key]))
    check(
      counts.every(
        (key) => Number.isSafeInteger(created[key]) && created[key] >= 0 && created[key] === verified[key],
      ),
    )
    // Both are absent when every file is in the archive.
    const { leftOut = 0, leftOutBytes = 0 } = created
    check(
      [leftOut, leftOutBytes].every((n) => Number.isSafeInteger(n) && n >= 0) &&
        leftOut === (verified.leftOut ?? 0) &&
        leftOutBytes === (verified.leftOutBytes ?? 0),
    )
    const receipt = {
      archive,
      createdAt,
      verifiedAt: new Date().toISOString(),
      bytes: after.size,
      ...(leftOut && { leftOut, leftOutBytes }),
    }
    stage = 'Could not publish the verification record. Check backup directory permissions and capacity.'
    const temp = join(directory, '.' + randomUUID() + '.tmp')
    writeFileSync(temp, JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    const lowSpace = free() < 5 * GiB
    renameSync(temp, marker)
    return { ...receipt, lowSpace }
  } catch (error) {
    // Never let arbitrary error text, user data or a credential into journald.
    // A count of missing files is only a number.
    const lost = error?.missing
    throw Error(
      Number.isSafeInteger(lost) && lost > 0
        ? stage + ' Attached files missing from the data folder: ' + lost + '.'
        : stage,
    )
  }
}

async function main() {
  if (process.argv.length !== 2 || process.getuid() === 0) throw Error('Use the private backup service.')
  const { runBackup } = await import('../server/backup.mjs').catch(() => {
    throw Error('Check the installed RGOS backup helper and dependencies.')
  })
  const result = await scheduleBackup(
    {
      home: process.env.HOME,
      credentials: process.env.CREDENTIALS_DIRECTORY,
      directory: '/var/backups/rgos-owner',
    },
    runBackup,
  )
  console.log(
    'Verified ' +
      result.archive +
      ' at ' +
      result.verifiedAt +
      (result.leftOut ? '. ' + leftOutNote(result.leftOut, result.leftOutBytes) : ''),
  )
  if (result.lowSpace) console.warn('Less than 5 GiB remains. Check retention and free space.')
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync.native(process.argv[1])).href) {
  process.umask(0o077)
  await main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
