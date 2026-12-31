// Fresh source setup only. Never start services, touch accounts or call models.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('Install Node.js 24 or later first.')
  process.exit(1)
}
const root = fileURLToPath(new URL('../', import.meta.url))
function run(directory, ...args) {
  const result = spawnSync('npm', args, { cwd: join(root, directory), stdio: 'inherit', shell: false })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
for (const directory of ['web', 'web/rgos', 'rgos'])
  run(directory, 'ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline')
run('rgos', 'run', 'check')
run('rgos', 'run', 'build')
console.log('RGOS built. See README.md to start a clean sandbox or set up your own copy.')
