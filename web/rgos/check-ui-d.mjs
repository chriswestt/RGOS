// More of how the browser checks reach shared parts of the interface.

// In a group the "Reply to" chip rests out of sight until a member is chosen,
// and its list then opens from the plus menu. The chip keeps its name.
export async function openReplyTo(page, press = 'click') {
  const chip = page.locator('.composer .chip.recipient')
  await chip.waitFor({ state: 'attached' })
  if (await chip.evaluate((el) => !el.classList.contains('resting'))) await chip[press]()
  else {
    await page.getByRole('button', { name: 'More actions', exact: true })[press]()
    await page.getByRole('menuitem', { name: /^Reply to · / })[press]()
  }
}

// What a bot was given for an answer is listed from that answer's own menu.
export async function openEarlier(page, answer, press = 'click') {
  await answer.getByRole('button', { name: 'Message actions', exact: true }).press('Enter')
  await page.getByRole('menuitem', { name: /^\d+ earlier messages?$/ })[press]()
}

// Select the provider's client default in fixtures without a variant catalog.
export async function pickDefaultModel(page, provider, press = 'click') {
  const picker = page.locator('.model-menu')
  await picker.getByRole('tab', { name: provider, exact: true })[press]()
  await picker.getByRole('button', { name: provider, exact: true })[press]()
  await picker.waitFor({ state: 'detached' })
}

// New comparisons are no longer offered. Exercise the supported pre-existing
// draft path by saving a synthetic one with the app's own storage module.
export async function restoreComparisonFixture(page, thread, target = '') {
  const { build } = await import('esbuild')
  const { fileURLToPath } = await import('node:url')
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./draft-storage.ts', import.meta.url))],
    bundle: true, write: false, format: 'iife', globalName: 'fixtureStorage',
  })
  await page.evaluate(outputFiles[0].text + '\nwindow.fixtureStorage = fixtureStorage')
  await page.evaluate(async ({ thread, target }) => {
    const { unlock, listDrafts, restoreDraft, storeDraft } = window.fixtureStorage
    const { csrf } = await (await fetch('/api/state')).json()
    const vault = await unlock(csrf)
    const prior = (await listDrafts(vault.scope)).find((row) => row.thread === thread)
    const draft = prior ? await restoreDraft(vault, prior) : { text: 'Comparison draft' }
    await storeDraft(vault, thread, {
      ...draft, target, model: '', comparison: { models: ['claude', 'chatgpt'] },
    }, prior, () => true)
  }, { thread, target })
  await page.reload()
  await page.getByRole('button', { name: 'Edit model comparison' }).waitFor()
}
