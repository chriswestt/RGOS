// A saved key, token or password is shown as its name wherever a model or the
// owner would read it. Longest first, so a value that starts like another is
// never half shown. A short one counts only as a whole word.
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export function veiler(vault) {
  const sorted = () => (vault?.values?.() ?? []).toSorted((a, b) => b.value.length - a.value.length)
  // `secrets` lets a caller that hides many texts read the Vault once.
  return (text, secrets = sorted()) => {
    if (typeof text !== 'string' || !text) return text
    // Names stand aside as marks until the end, so a password that is a word of a
    // label never breaks into a name, here or in text veiled before.
    const names = []
    const mark = (name) => '\uE000' + (names.push(name) - 1) + '\uE001'
    for (const { variable } of secrets) {
      const name = '[' + variable + ' saved in Vault]'
      if (text.includes(name)) text = text.replaceAll(name, mark(name))
    }
    for (const { variable, value } of secrets) {
      if (typeof value !== 'string' || value.length < 6) continue
      const name = mark('[' + variable + ' saved in Vault]')
      // Inside JSON a quote or a backslash in the value is written differently.
      const inJson = JSON.stringify(value).slice(1, -1)
      for (const form of inJson === value ? [value] : [value, inJson]) {
        if (!text.includes(form)) continue
        text =
          value.length >= 8
            ? text.replaceAll(form, name)
            : text.replace(new RegExp('(?<![A-Za-z0-9])' + escaped(form) + '(?![A-Za-z0-9])', 'g'), () => name)
      }
    }
    return text.replace(/\uE000(\d+)\uE001/g, (found, at) => names[at] ?? found)
  }
}
