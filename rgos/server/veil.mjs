// A saved key, token or password is shown as its name wherever a model or the
// owner would read it. Longest first, so a value that starts like another is
// never half shown. A short one counts only as a whole word.
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export function veiler(vault) {
  const sorted = () => (vault?.values?.() ?? []).toSorted((a, b) => b.value.length - a.value.length)
  // `secrets` lets a caller that hides many texts read the Vault once.
  return (text, secrets = sorted()) => {
    if (typeof text !== 'string' || !text) return text
    for (const { variable, value } of secrets) {
      if (typeof value !== 'string' || value.length < 6 || !text.includes(value)) continue
      const name = '[' + variable + ' saved in Vault]'
      text =
        value.length >= 8
          ? text.replaceAll(value, name)
          : text.replace(new RegExp('(?<![A-Za-z0-9])' + escaped(value) + '(?![A-Za-z0-9])', 'g'), () => name)
    }
    return text
  }
}
