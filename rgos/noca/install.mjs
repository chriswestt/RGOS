// Connect this Mac to RGOS so the owner's bots can use it when asked.
// Installs one checksum-pinned program from NVIDIA NOCA and two login services for
// this account. No sudo, no open port, no model key and no other NOCA parts.
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { createController } from './controller.mjs'
import { post } from './helper.mjs'

// Pinned release. To update, change all three and check the new API schema.
export const release = Object.freeze({
  version: '0.0.2',
  url: 'https://github.com/NVIDIA/NOCA/releases/download/v0.0.2/noca-controllers-macos-arm64-v0.0.2.tar.gz',
  sha256: '63b3c825de632cabe83d98576e8634061e8f4c7c2b8ea2bdacc12f3aa6f70ce9',
})
const port = 43180
const labels = { controller: 'local.rgos.noca-controller', helper: 'local.rgos.noca-helper' }
const scopes = 'computer.observe.visual,computer.act.visual'

const xml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';')
export function plist({ label, args, env = {}, directory }) {
  const string = (value) => `<string>${xml(value)}</string>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${string(label)}
<key>ProgramArguments</key><array>${args.map(string).join('')}</array>
<key>WorkingDirectory</key>${string(directory)}
<key>EnvironmentVariables</key><dict>${Object.entries(env)
    .map(([name, value]) => `<key>${xml(name)}</key>${string(value)}`)
    .join('')}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>ProcessType</key><string>Interactive</string>
<key>LimitLoadToSessionType</key><string>Aqua</string>
<key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string>
</dict></plist>
`
}
export function places(home) {
  return {
    app: join(home, 'Applications', 'RGOS Computer Control'),
    wrapper: join(home, 'Applications', 'RGOS Computer Control.app'),
    data: join(home, '.rgos', 'noca'),
    agents: join(home, 'Library', 'LaunchAgents'),
  }
}

// macOS shows permission prompts for an app, not for a loose program. Build one
// on this Mac when Apple's Swift tools are present. Keep an unchanged copy, as
// macOS forgets the permission when an app's code changes.
export function wrap(wrapper) {
  const source = fileURLToPath(new URL('Control.swift', import.meta.url))
  const mark = createHash('sha256').update(readFileSync(source)).digest('hex')
  const program = join(wrapper, 'Contents', 'MacOS', 'RGOSControl')
  const info = join(wrapper, 'Contents', 'Info.plist')
  try {
    if (existsSync(program) && readFileSync(info, 'utf8').includes(mark)) return program
    execFileSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore' })
    rmSync(wrapper, { recursive: true, force: true })
    mkdirSync(join(wrapper, 'Contents', 'MacOS'), { recursive: true })
    const values = {
      CFBundleIdentifier: 'local.rgos.computer-control',
      CFBundleName: 'RGOS Computer Control',
      CFBundleDisplayName: 'RGOS Computer Control',
      CFBundleExecutable: 'RGOSControl',
      CFBundlePackageType: 'APPL',
      CFBundleShortVersionString: '1.0',
      LSMinimumSystemVersion: '13.0',
      NSScreenCaptureUsageDescription: 'Lets your RGOS bots see the screen when you ask one to use this Mac.',
      RGOSSource: mark,
    }
    writeFileSync(
      info,
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${Object.entries(values)
        .map(([name, value]) => `<key>${name}</key><string>${xml(value)}</string>`)
        .join('')}<key>LSUIElement</key><true/></dict></plist>\n`,
    )
    execFileSync('/usr/bin/xcrun', ['swiftc', '-O', source, '-o', program], { stdio: 'ignore' })
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', wrapper], { stdio: 'ignore' })
    return program
  } catch {
    rmSync(wrapper, { recursive: true, force: true })
  }
}

// Put files in place without starting or changing any service.
export function prepare({ home, archive, node = process.execPath, build = wrap }) {
  const bytes = readFileSync(archive)
  if (createHash('sha256').update(bytes).digest('hex') !== release.sha256)
    throw Error('The NOCA download does not match the expected checksum. Nothing was installed.')
  const { app, wrapper, data, agents } = places(home)
  const stage = mkdtempSync(join(tmpdir(), 'rgos-noca-'))
  try {
    execFileSync('/usr/bin/tar', [
      '-xzf', archive, '-C', stage,
      './computer_controller', './LICENSE', './NOTICE', './THIRD-PARTY.txt', './THIRD_PARTY_NOTICES.md', './third_party',
    ])
    mkdirSync(app, { recursive: true, mode: 0o755 })
    // Replace the file itself, so a running copy is never edited in place.
    for (const name of readdirSync(stage)) {
      rmSync(join(app, name), { recursive: true, force: true })
      execFileSync('/bin/mv', [join(stage, name), join(app, name)])
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  mkdirSync(join(data, 'app'), { recursive: true, mode: 0o700 })
  mkdirSync(join(data, 'run'), { recursive: true, mode: 0o700 })
  chmodSync(data, 0o700)
  for (const name of ['helper.mjs', 'controller.mjs'])
    copyFileSync(fileURLToPath(new URL(name, import.meta.url)), join(data, 'app', name))
  // Only this Mac holds these. The token can see the screen and use the mouse
  // and keyboard. It cannot read other apps' accessibility data.
  const secret = (name, value) => {
    rmSync(join(data, name), { force: true })
    writeFileSync(join(data, name), value, { mode: 0o600, flag: 'wx' })
  }
  secret('token', randomBytes(32).toString('hex') + '\t' + scopes + '\n')
  secret('key.pem', '')
  execFileSync(
    '/usr/bin/openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', join(data, 'key.pem'), '-out', join(data, 'cert.pem'),
    ],
    { stdio: 'ignore' },
  )
  chmodSync(join(data, 'key.pem'), 0o600)
  mkdirSync(agents, { recursive: true })
  const program = build(wrapper)
  const files = {
    controller: plist({
      label: labels.controller,
      directory: join(data, 'run'),
      args: [...(program ? [program] : []), join(app, 'computer_controller')],
      env: {
        HOME: home,
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        COMPUTER_INTERACTION_HOST: '127.0.0.1',
        COMPUTER_INTERACTION_PORT: port,
        NOCA_SERVICE_AUTH_TOKEN_FILE: join(data, 'token'),
        NOCA_SERVICE_TLS_CERT_FILE: join(data, 'cert.pem'),
        NOCA_SERVICE_TLS_KEY_FILE: join(data, 'key.pem'),
      },
    }),
    helper: plist({
      label: labels.helper,
      directory: data,
      args: [node, join(data, 'app', 'helper.mjs'), data],
      env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    }),
  }
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(agents, labels[name] + '.plist'), text, { mode: 0o644 })
  return { app, data, agents, wrapped: !!program }
}
export function saveSettings(data, settings) {
  const target = join(data, 'settings.json')
  writeFileSync(target + '.new', JSON.stringify({ ...settings, port, controllerLabel: labels.controller }), {
    mode: 0o600,
  })
  renameSync(target + '.new', target)
}

const domain = 'gui/' + process.getuid?.()
const launch = (...args) =>
  new Promise((resolve) => execFile('/bin/launchctl', args, (error) => resolve(!error)))
async function stopServices() {
  for (const label of [labels.helper, labels.controller]) {
    if (!(await launch('print', domain + '/' + label))) continue
    await launch('bootout', domain + '/' + label)
    for (let i = 0; i < 40 && (await launch('print', domain + '/' + label)); i++)
      await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

// A worker on this Mac, or one reached through a private link on the usual
// local address, can hand over its own code. Otherwise the owner types it.
async function localCode(url) {
  const response = await fetch(url + '/api/state', { signal: AbortSignal.timeout(30000) }).catch(() => undefined)
  if (!response?.ok) return {}
  const state = await response.json()
  if (!state.ownComputer) return { old: true }
  const offer = await fetch(url + '/api/own-computer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url, 'X-CSRF-Token': state.csrf },
    body: '{"action":"code"}',
  })
  return offer.ok ? { code: (await offer.json()).code } : {}
}

async function main() {
  const args = process.argv.slice(2)
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  const home = homedir()
  const { app, wrapper, data, agents } = places(home)
  if (process.platform !== 'darwin') throw Error('Run this on the Mac your bots should use.')
  if (process.getuid() === 0) throw Error('Run this without sudo, as the person who uses this Mac.')
  if (args.includes('--remove')) {
    await stopServices()
    for (const label of Object.values(labels)) rmSync(join(agents, label + '.plist'), { force: true })
    rmSync(data, { recursive: true, force: true })
    rmSync(app, { recursive: true, force: true })
    rmSync(wrapper, { recursive: true, force: true })
    console.log('Removed. In RGOS choose Computer → Disconnect, and remove RGOS Computer Control from Screen Recording and Accessibility in System Settings.')
    return
  }
  if (process.arch !== 'arm64') throw Error('NVIDIA only provides this for Apple silicon Macs (M1 or newer).')
  const local = 'http://127.0.0.1:4317'
  let url = option('--url')?.replace(/\/+$/, '') ?? local
  const parsed = URL.parse(url)
  if (!parsed || parsed.origin !== url || (parsed.protocol !== 'https:' && url !== local))
    throw Error('Use your private RGOS address, like https://name.example.ts.net')
  const input = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const found = url === local ? await localCode(url) : {}
    if (found.old) throw Error('Your running RGOS is an older version. Update it first, then open this again.')
    console.log(`
This lets your RGOS bots see this Mac’s screen and use its mouse and keyboard, only when you ask one to.

 · Downloads NVIDIA NOCA’s computer controller ${release.version} (81 MB) and checks it against a pinned checksum.
 · Adds it to ${app}
 · Starts it when you log in. It listens only inside this Mac.
 · While a bot works, screenshots go to your RGOS and to that bot’s AI provider (Claude or ChatGPT).
 · Moving the mouse or pressing Stop in RGOS hands control back to you.
`)
    if (!args.includes('--yes') && !/^y(es)?$/i.test((await input.question('Connect this Mac? (y/n) ')).trim())) {
      console.log('Nothing was changed.')
      return
    }
    let archive = option('--archive')
    let folder
    if (!archive) {
      console.log('Downloading…')
      folder = mkdtempSync(join(tmpdir(), 'rgos-noca-'))
      archive = join(folder, 'noca.tar.gz')
      const response = await fetch(release.url, { signal: AbortSignal.timeout(15 * 60 * 1000) })
      if (!response.ok) throw Error('Could not download NOCA. Check your connection and try again.')
      writeFileSync(archive, Buffer.from(await response.arrayBuffer()), { mode: 0o600 })
    }
    let wrapped
    try {
      await stopServices()
      wrapped = prepare({ home, archive }).wrapped
    } finally {
      if (folder) rmSync(folder, { recursive: true, force: true })
    }
    let code = url === local ? (await localCode(url)).code : undefined
    if (!code) {
      if (url === local) {
        url = (await input.question('Your private RGOS address (https://…): ')).trim().replace(/\/+$/, '')
        if (URL.parse(url)?.protocol !== 'https:' || URL.parse(url).origin !== url) throw Error('Use an https:// address without a path.')
      }
      console.log('In RGOS open Computer and choose Connect a Mac to see a code.')
      code = await input.question('Code: ')
    }
    const { key } = await post(url, '/api/computer-link/pair', {
      code,
      name: hostname().replace(/\.(local|lan|home)$/i, '').replaceAll('-', ' '),
    }).catch(() => {
      throw Error('RGOS did not accept that code. Get a new one and open this again.')
    })
    saveSettings(data, { url, key, wrapped })
    for (const name of ['controller', 'helper'])
      if (!(await launch('bootstrap', domain, join(agents, labels[name] + '.plist'))))
        throw Error('macOS did not start the ' + name + '. Log out, log in and open this again.')
    console.log('\nConnected. macOS now needs your permission, twice.')
    const settings = 'x-apple.systempreferences:com.apple.preference.security?Privacy_'
    if (!wrapped) execFile('/usr/bin/open', ['-R', join(app, 'computer_controller')], () => {})
    for (const [pane, title] of [['ScreenCapture', 'Screen Recording'], ['Accessibility', 'Accessibility']]) {
      execFile('/usr/bin/open', [settings + pane], () => {})
      await input.question(
        wrapped
          ? `${title}: switch on RGOS Computer Control, then press Return here. `
          : `${title}: drag computer_controller into the list and switch it on, then press Return here. `,
      )
    }
    console.log('Checking…')
    if (!wrapped) await launch('kickstart', '-k', domain + '/' + labels.controller)
    const controller = createController({
      port,
      token: readFileSync(join(data, 'token'), 'utf8').split('\t')[0],
      ca: readFileSync(join(data, 'cert.pem')),
    })
    let health
    for (let i = 0; i < 45; i++) {
      health = await controller.health()
      if (health.ready) break
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    console.log(
      health.ready
        ? 'Ready. In any chat, say “Use Noka to open Calculator and work out 12 × 7”.'
        : 'macOS hasn’t allowed it yet. Check both switches in System Settings → Privacy & Security. RGOS picks up the change within a few minutes. There’s no need to run this again.',
    )
  } finally {
    input.close()
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.filename === realpathSync(process.argv[1]))
  main().catch((error) => {
    console.error('\n' + error.message)
    process.exitCode = 1
  })
