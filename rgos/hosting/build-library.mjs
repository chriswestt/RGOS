import { buildLibrary } from '../server/library.mjs'
import { readFileSync } from 'node:fs'
try {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  buildLibrary(process.argv[2], input)
  console.log('Indexed', input.documents.length, 'documents for', input.readers.length, 'agents.')
} catch {
  console.error('Could not build reference index. Check input and choose a new destination.')
  process.exitCode = 1
}
