import { offlineReadiness } from './providers.mjs'

console.log(
  'RGOS offline check • Current shell only. No client launched. Sign-in and billing remain unverified.\n',
)
for (const { id, client, inPath, override, managed, remaining } of await offlineReadiness()) {
  console.log(
    `${id} (${client}) • ${inPath ? 'found in PATH' : 'missing from PATH'}${override ? ' • binary override set' : ''}`,
  )
  if (remaining.length) console.log('  ' + remaining.join(', '))
  if (!managed) console.log('  App-managed. Check this provider in RGOS → Connect apps.')
  else if (!remaining.length) console.log('  Host settings present. Confirm account and usage limits.')
}
console.log('\nInstallation alone does not enable a provider. See PROVIDERS.md for sign-in and plan checks.')
