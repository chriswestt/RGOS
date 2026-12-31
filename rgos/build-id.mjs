// Identify the client and worker together. This is a version check, never a credential.
import { createHash } from 'node:crypto'
import { globSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = import.meta.dirname
const marker = join(root, 'dist/rgos-build.txt')
const patterns = [
  'dist/*.{html,js,png,webmanifest}',
  'dist/assets/*.{js,css,woff2,svg}',
  'server/*.mjs',
  'mac/Info.plist',
  'package-lock.json',
  '../web/package-lock.json',
  '../web/rgos.config.ts',
  '../web/src/pwa/*.ts',
  '../web/rgos/*.{ts,tsx,css,html,json}',
  '../web/rgos/service/*.ts',
  '../web/rgos/assets/*.{svg,woff2}',
  '../web/rgos/public/*.png',
]
const id = createHash('sha256')
for (const name of globSync(patterns, { cwd: root }).sort()) {
  if (name.endsWith('.test.mjs')) continue
  const contents = readFileSync(join(root, name))
  id.update(JSON.stringify([name, contents.length])).update(contents)
}
const value = id.digest('hex') + '\n'
if (process.argv[2] === '--check') {
  if (readFileSync(marker, 'utf8') !== value) process.exitCode = 1
} else writeFileSync(marker, value)
