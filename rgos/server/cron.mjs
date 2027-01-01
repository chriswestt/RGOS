// Five-field cron schedules in a named time zone, without a dependency.
const minute = 60000
const hour = 60 * minute
const day = 24 * hour

const fields = [
  ['minute', 0, 59],
  ['hour', 0, 23],
  ['day of month', 1, 31],
  ['month', 1, 12],
  ['day of week', 0, 7],
]

function values(text, [name, min, max]) {
  const found = new Set()
  for (const part of text.split(',')) {
    const match = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part)
    if (!match) throw Error(`The ${name} field can only use numbers, *, commas, dashes and slashes.`)
    const [, base, first, last, step] = match
    const from = base === '*' ? min : Number(first)
    // "a/n" runs from a to the end of the field.
    const to = base === '*' ? max : last !== undefined ? Number(last) : step !== undefined ? max : from
    if (from < min || to > max) throw Error(`The ${name} field must be between ${min} and ${max}.`)
    if (from > to) throw Error(`The ${name} range must go from the smaller number to the larger one.`)
    if (step !== undefined && Number(step) < 1) throw Error(`The ${name} step must be 1 or more.`)
    for (let value = from; value <= to; value += Number(step ?? 1)) found.add(value)
  }
  return [...found].sort((a, b) => a - b)
}

export function parse(expr) {
  const parts = typeof expr === 'string' ? expr.trim().split(/\s+/) : []
  if (parts.length !== 5)
    throw Error('Write five fields: minute, hour, day of month, month and day of week.')
  const [minutes, hours, dates, months, weekdays] = parts.map((part, i) => values(part, fields[i]))
  return {
    minutes,
    hours,
    dates,
    months,
    weekdays: [...new Set(weekdays.map((value) => value % 7))].sort((a, b) => a - b),
    anyDate: parts[2] === '*',
    anyWeekday: parts[4] === '*',
  }
}

const formatters = new Map()
function wallClock(timezone) {
  let formatter = formatters.get(timezone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(timezone, formatter)
  }
  // Wall-clock time held in UTC fields, so calendar arithmetic ignores DST.
  return (timestamp) => {
    const parts = {}
    for (const { type, value } of formatter.formatToParts(timestamp)) parts[type] = Number(value)
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
  }
}

export function next(expr, timezone, afterMs) {
  const rule = parse(expr)
  const local = wallClock(timezone)
  const now = local(afterMs)
  const today = Math.floor(now / day) * day
  // Leap days can be eight years apart when a century year is skipped.
  for (let date = today - day; date <= today + 9 * 366 * day; date += day) {
    const calendar = new Date(date)
    if (!rule.months.includes(calendar.getUTCMonth() + 1)) continue
    const onDate = rule.dates.includes(calendar.getUTCDate())
    const onWeekday = rule.weekdays.includes(calendar.getUTCDay())
    // Standard cron: when both day fields are restricted, either one matches.
    if (rule.anyDate || rule.anyWeekday ? !(onDate && onWeekday) : !(onDate || onWeekday)) continue
    // Most days have one offset, which saves asking Intl about every minute.
    const before = local(date - day) - (date - day)
    const steady = before === local(date + 2 * day) - (date + 2 * day)
    for (const h of rule.hours) {
      for (const m of rule.minutes) {
        const wall = date + h * hour + m * minute
        // No time zone repeats more than a few hours.
        if (wall < now - 3 * hour) continue
        let instant = wall - before
        if (!steady) {
          // A skipped wall time has no instant. A repeated one uses the first.
          const options = [wall - day, wall, wall + day]
            .map((sample) => wall - (local(sample) - sample))
            .filter((option) => local(option) === wall)
          if (!options.length) continue
          instant = Math.min(...options)
        }
        if (instant <= afterMs) continue
        return instant
      }
    }
  }
  throw Error('That schedule has no matching time in the next nine years.')
}

const names = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays']
const clock = (h, m, short) =>
  `${h % 12 || 12}${short && !m ? '' : ':' + String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
const joined = (items) =>
  items.length < 2 ? items[0] : items.slice(0, -1).join(', ') + ' and ' + items.at(-1)

export function describe(expr) {
  const custom = 'Custom schedule (' + expr + ')'
  let rule
  try {
    rule = parse(expr)
  } catch {
    return custom
  }
  const [m, h, date, month, weekday] = expr.trim().split(/\s+/)
  if (date !== '*' || month !== '*') return custom
  const every = /^\*\/(\d+)$/.exec(m)
  if (every && h === '*' && weekday === '*' && 60 % every[1] === 0)
    return every[1] === '1' ? 'Every minute' : `Every ${Number(every[1])} minutes`
  if (!/^\d+$/.test(m)) return custom
  const days =
    weekday === '*' ? '' : weekday === '1-5' ? 'weekdays' : /^[0-7]$/.test(weekday) ? names[weekday % 7] : null
  if (days === null) return custom
  const range = /^(\d+)-(\d+)(?:\/(\d+))?$/.exec(h)
  if (range && rule.hours.length > 1) {
    const step = Number(range[3] ?? 1)
    const span = `from ${clock(rule.hours[0], Number(m), true)} to ${clock(rule.hours.at(-1), Number(m), true)}`
    return `Every ${step === 1 ? 'hour' : step + ' hours'} ${span}${days && ' on ' + days}`
  }
  if (!/^\d+(,\d+)*$/.test(h)) return custom
  const when = days ? days[0].toUpperCase() + days.slice(1) : 'Every day'
  return `${when} at ${joined(rule.hours.map((value) => clock(value, Number(m))))}`
}
