// Local operator command, never registered on the web server. An ordinary
// age-encrypted tar contains a format marker, two SQLite snapshots and only
// attachments referenced by those snapshots. Big ones are left out. No
// extractor ever chooses paths.
import { Encrypter, Decrypter } from 'age-encryption'
import { pack, extract } from 'tar-stream'
import { constants, createReadStream, createWriteStream, realpathSync } from 'node:fs'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rename,
  rm,
  statfs,
  unlink,
  rmdir,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { FILE_MAX } from './attachment-size.mjs'
import { snapshotData, verifyData } from './backup-data.mjs'

const databases = ['chat.sqlite', 'tasks.sqlite']
const marker = Buffer.from('RGOS private backup v1\n')
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const identifier = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/
const MiB = 1024 ** 2
const reserve = 1024 * MiB
function check(
  ok,
  message = 'The backup is incomplete or has an unexpected format. Use a trusted RGOS backup.',
) {
  if (!ok) throw Object.assign(Error(message), { expose: true })
}
function passphrase(password) {
  check(
    typeof password === 'string' &&
      !/[\r\n\0\p{Cs}]/u.test(password) &&
      password.trim() &&
      [...password].length >= 16 &&
      [...password].length <= 256,
    'Use a private passphrase with 16 to 256 characters on one line.',
  )
}
async function space(dir, bytes) {
  const { bavail, bsize } = await statfs(dir)
  check(
    Number.isSafeInteger(bytes) && bytes >= 0 && bavail * bsize >= bytes + reserve,
    'Low storage. Free enough space for the backup and at least 1 GiB of working space.',
  )
}
async function absent(path) {
  try {
    await lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  check(false, 'Choose a new name. The destination already exists.')
}
async function privateDir(path) {
  const s = await lstat(path)
  check(
    s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o077),
    'Choose the private data folder owned by this account.',
  )
}
async function privateFile(path, expected) {
  const s = await lstat(path)
  check(
    s.isFile() &&
      s.uid === process.getuid() &&
      !(s.mode & 0o077) &&
      s.nlink === 1 &&
      (expected === undefined || s.size === expected),
    'A private database or attachment is missing, shared or has changed. Check its permissions and try again.',
  )
  return s.size
}
async function temp(parent, prefix) {
  const dir = await mkdtemp(join(parent, prefix))
  await chmod(dir, 0o700)
  return dir
}
async function addFiles(archive, files) {
  archive.entry({ name: 'RGOS', mode: 0o600 }, marker)
  for (const { name, path, size } of files) {
    const handle = await open(path, readFlags)
    try {
      const before = await handle.stat()
      check(
        before.isFile() &&
          before.uid === process.getuid() &&
          !(before.mode & 0o077) &&
          before.nlink === 1 &&
          before.size === size,
      )
      await pipeline(
        handle.createReadStream({ autoClose: false }),
        archive.entry({ name, size, mode: 0o600 }),
      )
      const after = await handle.stat()
      check(before.size === after.size && before.mtimeMs === after.mtimeMs && before.ino === after.ino)
    } finally {
      await handle.close()
    }
  }
  archive.finalize()
}
async function seal(files, path, password) {
  const writer = pack()
  const age = new Encrypter()
  age.setPassphrase(password)
  // Streamx tar streams implement async iteration. Adapt to the standard
  // Web Streams API so attachment bytes are bounded by backpressure.
  const src = Readable.from(writer, { objectMode: false })
  const encrypted = await age.encrypt(Readable.toWeb(src))
  const out = pipeline(
    Readable.fromWeb(encrypted),
    createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true }),
  )
  const archive = addFiles(writer, files)
  try {
    await Promise.all([out, archive])
  } catch (err) {
    writer.destroy(err)
    src.destroy()
    await Promise.allSettled([out, archive])
    throw err
  }
}
async function create(data, file, password, scratch, big, beforePack) {
  const source = resolve(data)
  await privateDir(source)
  const inside = relative(await realpath(source), await realpath(dirname(file)))
  check(
    inside === '..' || inside.startsWith('../'),
    'Save the encrypted backup outside your RGOS data folder.',
  )
  await absent(file)
  let bytes = 0
  for (const name of databases) {
    bytes += await privateFile(join(source, name))
    const wal = await lstat(join(source, name + '-wal')).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    if (wal) bytes += wal.size
  }
  await space(scratch, bytes * 2)
  const root = join(source, 'attachments')
  for (let attempt = 1; ; attempt++) {
    try {
      return await write(source, root, file, password, scratch, big, beforePack)
    } catch (error) {
      // He deleted a file while it was being packed. Start over: the new copy
      // knows. A file that is really lost fails that copy by name.
      if (attempt === 3 || error.code !== 'ENOENT' || dirname(error.path ?? '') !== root) throw error
      for (const name of databases) await rm(join(scratch, name), { force: true })
    }
  }
}

async function write(source, root, file, password, scratch, big, beforePack) {
  const { stats, attachments } = await snapshotData(source, scratch, { big })
  const files = []
  for (const name of databases) {
    const path = join(scratch, name)
    await chmod(path, 0o600)
    files.push({ name, path, size: await privateFile(path) })
  }
  if (attachments.length) await privateDir(root)
  for (const { id, size } of attachments) {
    check(identifier.test(id) && Number.isSafeInteger(size) && size > 0 && size <= FILE_MAX)
    const path = join(root, id)
    await privateFile(path, size)
    files.push({ name: 'attachments/' + id, path, size })
  }
  const total = files.reduce((sum, file) => sum + file.size + 1024, 4096)
  await space(dirname(file), Math.ceil(total * 1.01))
  const sealed = await temp(dirname(file), '.rgos-sealed-')
  try {
    const part = join(sealed, 'pending.age')
    await beforePack?.()
    await seal(files, part, password)
    // A hard link publishes a complete file without replacing an existing
    // backup, even when another process claims the selected name mid-write.
    await link(part, file)
  } finally {
    await rm(sealed, { recursive: true, force: true })
  }
  return stats
}

// Without `keep`, file bytes are only counted: a check needs no room for them.
async function readEntries(reader, scratch, keep) {
  const files = new Map()
  let ordinal = 0
  for await (const stream of reader) {
    const { type, name, size, linkname, pax } = stream.header
    check(type === 'file' && !linkname && !pax && Number.isSafeInteger(size) && size > 0)
    if (ordinal === 0) {
      check(name === 'RGOS' && size === marker.length)
      const parts = []
      for await (const part of stream) parts.push(part)
      check(Buffer.concat(parts).equals(marker))
      ordinal++
      continue
    }
    let path
    if (ordinal <= databases.length) {
      check(name === databases[ordinal - 1])
      path = join(scratch, databases[ordinal - 1])
    } else {
      const id = name.slice('attachments/'.length)
      check(name === 'attachments/' + id && identifier.test(id) && !files.has(id) && size <= FILE_MAX)
      files.set(id, size)
      if (!keep) {
        let got = 0
        for await (const part of stream) got += part.length
        check(got === size)
        ordinal++
        continue
      }
      path = join(scratch, 'attachments', id)
    }
    await pipeline(stream, createWriteStream(path, { flags: 'wx', mode: 0o600 }))
    check(await privateFile(path, size))
    ordinal++
  }
  check(ordinal >= 3)
  return files
}
async function unseal(file, password, scratch, keep) {
  const stat = await lstat(file)
  check(stat.isFile() && stat.size > 0, 'Select a trusted local RGOS backup file.')
  await space(scratch, keep ? stat.size : 0)
  const input = createReadStream(file, { flags: readFlags })
  try {
    const age = new Decrypter()
    age.addPassphrase(password)
    const plain = await age.decrypt(Readable.toWeb(input))
    await mkdir(join(scratch, 'attachments'), { mode: 0o700 })
    const reader = extract()
    // Register the entry consumer before the first bytes can arrive.
    const collecting = readEntries(reader, scratch, keep)
    const incoming = pipeline(Readable.fromWeb(plain), reader)
    try {
      const [, files] = await Promise.all([incoming, collecting])
      return files
    } catch (err) {
      reader.destroy(err)
      await Promise.allSettled([incoming, collecting])
      throw err
    }
  } finally {
    input.destroy()
  }
}
async function recover(file, password, scratch, into) {
  if (into) await absent(into)
  const files = await unseal(file, password, scratch, !!into)
  const { stats, attachments } = await verifyData(scratch, { restore: !!into })
  check(attachments.length === files.size && attachments.every(({ id, size }) => files.get(id) === size))
  if (into) {
    // Reserve the destination only after the entire authenticated stream and
    // both SQLite databases have been checked. A concurrent creator wins.
    await mkdir(into, { mode: 0o700 })
    const names = []
    try {
      await rename(join(scratch, 'attachments'), join(into, 'attachments'))
      for (const name of ['tasks.sqlite', 'chat.sqlite']) {
        await link(join(scratch, name), join(into, name))
        names.push(name)
      }
    } catch (error) {
      for (const name of names) await unlink(join(into, name)).catch(() => {})
      await rename(join(into, 'attachments'), join(scratch, 'attachments')).catch(() => {})
      await rmdir(into).catch(() => {})
      throw error
    }
  }
  return stats
}

// `bigFile` lets tests leave files out without writing big ones, and
// `beforePack` lets them delete one halfway.
export async function runBackup({ action, file, data, into, password, bigFile, beforePack }) {
  passphrase(password)
  const pathOk = (p) =>
    typeof p === 'string' &&
    isAbsolute(p) &&
    !p.includes('\0') &&
    basename(p) &&
    !['.', '..'].includes(basename(p))
  check(
    pathOk(file) &&
      (action === 'create'
        ? pathOk(data) && !into
        : action === 'verify'
          ? !data && !into
          : action === 'restore' && !data && pathOk(into)),
    'Choose create, verify or restore and provide absolute file and folder paths.',
  )
  try {
    const scratch = await temp(into ? dirname(into) : tmpdir(), '.rgos-recovery-')
    try {
      return await (action === 'create'
        ? create(data, file, password, scratch, bigFile, beforePack)
        : recover(file, password, scratch, into))
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  } catch (err) {
    if (err?.expose === true) throw err
    if (err?.code === 'ENOSPC')
      check(false, 'There is not enough free space. Choose a larger disk or free some space.')
    if (err?.code === 'EEXIST') check(false, 'The destination exists. Choose a new name.')
    check(
      false,
      action === 'create'
        ? 'Could not create a backup. Check the data folder, free space and destination permissions.'
        : 'Could not open this backup. Check the passphrase, file and destination permissions.',
    )
  }
}

async function readSecret(path) {
  if (path) {
    check(isAbsolute(path), 'Use an absolute path to the private passphrase file.')
    const size = await privateFile(path)
    check(size <= 1026)
  }
  const source = path ? createReadStream(path, { flags: readFlags }) : process.stdin
  check(!source.isTTY, 'Use a private passphrase file or supply the passphrase over a pipe.')
  const chunks = []
  let bytes = 0
  for await (const part of source) {
    bytes += part.length
    check(bytes <= 1026, 'Passphrase is too long.')
    chunks.push(part)
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(Buffer.concat(chunks))
    .replace(/\r?\n$/, '')
}
async function main([action, ...args]) {
  process.umask(0o077)
  const options = { action }
  const fields = new Map([
    ['--file', 'file'],
    ['--data', 'data'],
    ['--into', 'into'],
    ['--password-file', 'path'],
  ])
  while (args.length) {
    const flag = args.shift()
    const key = flag === '--stdin' ? 'stdin' : fields.get(flag)
    check(
      key && !Object.hasOwn(options, key) && (key === 'stdin' || args.length),
      'Check the backup command options.',
    )
    options[key] = key === 'stdin' ? true : args.shift()
  }
  check(Boolean(options.stdin) !== Boolean(options.path), 'Choose --password-file or --stdin.')
  const password = await readSecret(options.path)
  const result = await runBackup({ ...options, password })
  process.stdout.write(JSON.stringify({ ok: true, ...result }) + '\n')
}
if (
  import.meta.main ??
  (process.argv[1] && import.meta.url === pathToFileURL(realpathSync.native(process.argv[1])).href)
)
  await main(process.argv.slice(2)).catch((error) => {
    process.exitCode = 1
    process.stdout.write(
      JSON.stringify({
        ok: false,
        error: error?.expose ? error.message : 'Backup failed. Check the private folder and try again.',
      }) + '\n',
    )
  })
