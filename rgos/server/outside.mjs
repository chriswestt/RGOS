// Could this command have sent something out? Used only to decide whether a bot's
// "I sent it" can be true, and whether its turn may run a second time. So every
// doubt counts as yes: only a command made of the plain file tools below, or a
// script that is in full view and touches nothing but files, is surely local.
const tools = new Set(
  '[ [[ : ! { } basename cat cd chmod cmp comm cp cut date df diff dirname do done du echo egrep else esac export false fgrep fi file find fold grep gunzip gzip head if jq ls md5sum mkdir mv nl paste printf pwd readlink realpath rev rg rm sed set sha256sum shasum sleep sort stat tac tail tar tee test then touch tr tree true uniq unzip wc which zip'.split(' '),
)
const modules = new Set(
  '__future__ base64 calendar collections copy csv dataclasses datetime decimal difflib docx enum fractions functools glob hashlib html io itertools json math openpyxl operator os pandas pathlib PIL random re shutil sqlite3 statistics string sys tempfile textwrap time typing unicodedata uuid xml yaml zipfile zoneinfo'.split(' '),
)
// Ways out of an otherwise plain command or script.
const exits =
  /https?:|\/dev\/(?:tcp|udp)|\b(?:system|popen|spawn|exec|eval|fork|getline|xargs|source|alias|trap|checkpoint)\w*\b|-exec|-ok(?:dir)?\b|\b(?:sub)?process\b|__|\b(?:importlib|runpy|ctypes|socket|urllib|requests|smtplib|webbrowser|sys\.path|read_(?:html|json|csv|sql|excel|xml)|to_(?:sql|gbq)|getattr|globals|locals|builtins|compile)\b/i

function plainPython(code) {
  if (exits.test(code.replace(/\b__(?:name|main|file|future)__\b/g, ''))) return false
  for (const line of code.split(/[\n;]/)) {
    const found = /^\s*(?:from\s+([\w.]+)\s+import\b|import\s+(.+))/.exec(line)
    const named = found?.[1] ? [found[1]] : (found?.[2]?.split(',') ?? [])
    if (!named.every((name) => modules.has(name.trim().split(/[.\s]/)[0]))) return false
    if (!found && /\bimport\b.*\w/.test(line.replace(/(["']).*?\1/g, '')) && /:\s*(?:import|from)\b/.test(line)) return false
  }
  return true
}

export function mayLeave(command, keys) {
  if (keys?.length) return true
  let left = String(command)
  // Text handed to a command on the spot. A quoted marker means the shell leaves it alone.
  const inside = []
  left = left.replace(
    /^(.*?)<<-?\s*(["']?)(\w+)\2(.*)\n([\s\S]*?)\n?^\s*\3[ \t]*$/gm,
    (_, before, quote, _mark, after, body) => {
      inside.push({ before, body, quote })
      return before + ' ' + after
    },
  )
  if (left.includes('<<')) return true
  for (const { before, body, quote } of inside) {
    if (!quote && /\$\(|`/.test(body)) return true
    if (/\bpython3?\b/.test(before) ? !plainPython(body) : !/(?:^|[|;&]\s*)(?:cat|tee)\b[^|;&]*$/.test(before)) return true
  }
  // A short script written into the line itself.
  left = left.replace(/\bpython3? -c (?:'([^']*)'|"([^"$`\\]*)")/g, (_, one, two) => (plainPython(one ?? two) ? 'true' : 'unknown'))
  left = left.replace(/\bpython3?(?: -)?(?=\s*(?:[|;&>\n]|$))/g, () => (inside.some(({ before }) => /\bpython3?\b/.test(before)) ? 'true' : 'unknown'))
  if (exits.test(left)) return true
  // Quoted words hold no commands, except what the shell works out inside double
  // quotes. Read from left to right, so an apostrophe in a text or note opens nothing.
  left = left
    .replace(/\\\n/g, ' ')
    .replace(/'[^']*'|"((?:[^"\\]|\\[\s\S])*)"|\\[\s\S]|(^|[\s;|&()])#[^\n]*/gm, (all, text, gap) =>
      text === undefined ? (gap === undefined ? 'x' : gap) : /\$\(|`/.test(text) ? ' $(' + text.split(/\$\(|`/).slice(1).join('; ') : 'x',
    )
  if (/['"]/.test(left)) return true
  left = left.replace(/\d?>{1,2}\s*&?\s*[^\s;|&()]+/g, ' ')
  return left.split(/\n|;|&&|\|\||[|&()`]|\$\(/).some((part) => {
    const words = part.trim().split(/\s+/).filter(Boolean)
    while (words.length && (/^\w+=\S*$/.test(words[0]) || ['if', 'then', 'else', 'do', 'while', 'until', '!', '{', '$'].includes(words[0]))) words.shift()
    if (!words.length || words[0].startsWith('#') || words[0] === 'for') return false
    return !tools.has(words[0])
  })
}
