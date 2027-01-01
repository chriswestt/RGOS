// How the browser checks reach the parts of the interface that many of them share.

// A phone opens the chat's tools from the header button. On a wider screen they
// open from the chat's name.
export async function openChatTools(page, press = 'click') {
  const name = page.locator('.who')
  await name.waitFor()
  const button = page.getByRole('button', { name: 'Chat tools', exact: true }).first()
  if (await button.isVisible()) await button[press]()
  else await name.click({ button: 'right' })
  await page.getByRole('menu', { name: 'Chat tools' }).waitFor()
}

// Everyday tools are listed first and the rest wait behind "More tools".
// Returns the row, with the page of the menu that holds it in view.
export async function showChatTool(page, tool, press = 'click') {
  const menu = page.getByRole('menu', { name: 'Chat tools' })
  const row = menu.getByRole('menuitem', { name: tool, exact: true })
  const more = menu.getByRole('menuitem', { name: 'More tools', exact: true })
  const back = menu.getByRole('menuitem', { name: 'Back', exact: true })
  await row.or(more).or(back).first().waitFor()
  if (!(await row.isVisible())) await ((await more.isVisible()) ? more : back)[press]()
  await row.waitFor()
  return row
}

export async function pickChatTool(page, tool, press = 'click') {
  await openChatTools(page, press)
  await (await showChatTool(page, tool, press))[press]()
}

// On a phone, Settings opens on a list of its parts. A wider screen already shows
// the General ones, so there is nothing more to press.
export async function showSettingsPart(page, part, press = 'click') {
  await page.getByRole('navigation', { name: 'Settings', exact: true }).first().waitFor()
  const row = page.locator('.rg-phone-settings').getByRole('button', { name: part, exact: true })
  if (await row.isVisible()) await row[press]()
}
