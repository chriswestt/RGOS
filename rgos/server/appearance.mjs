import { randomUUID } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'
import { credential } from './memory.mjs'
import { robotParts } from './avatar.mjs'

// Fixed-size RGB only. We don't accept a client file, a URL, a compressed
// stream, image metadata or vector markup. The server builds a fresh PNG.
const shapes = new Set([
  'Circle',
  'Rounded',
  'Hexagon',
  'Arch',
  'Crest',
  'Flower',
  'Tile',
  'Octagon',
  'Leaf',
  'Pebble',
  'Bubble',
  'Burst',
])
const icons = new Set([
  'Orbit',
  'Bloom',
  'Pilot',
  'Signal',
  'Prism',
  'Nova',
  'Peak',
  'Sail',
  'Scout',
  'Pixel',
  'Echo',
  'Owl',
  'Moon',
  'Sunbeam',
  'Comet',
  'Bolt',
  'Sprout',
  'Heart',
  'Waves',
  'Compass',
  'Rover',
  'Beacon',
  'Lens',
  'Byte',
  'Dash',
  'BotRound',
  'BotCloud',
  'BotSquare',
  'BotSpark',
  'BotClover',
  'BotDrop',
  'BotStar',
  'BotEgg',
  'BotPill',
  'BotTriangle',
  'BotArch',
  'BotSun',
  'BotHex',
  'BotFrost',
])
const colors = new Set([
  '#3064d8',
  '#5855ba',
  '#763ded',
  '#b82261',
  '#d72038',
  '#e16b16',
  '#b17a0e',
  '#26804d',
  '#096e66',
  '#0c8eac',
  '#455366',
  '#ffffff',
  '#a36d3a',
  '#fe3241',
  '#fc670e',
  '#f69412',
  '#14c16f',
  '#14baa5',
  '#1e87fc',
  '#925dfc',
  '#fd369b',
  '#777777',
])
// Group artwork uses the icon picker. The legacy bot fallback grey is not
// a picker swatch, and groups never accept a photo or a robot recipe.
export function validGroupIcon(icon, shape, color) {
  return icons.has(icon) && shapes.has(shape) && colors.has(color) && color !== '#455366'
}
const invalid = () => Object.assign(Error('Choose an avatar and color, then save again.'), { expose: true })
const conflict = () =>
  Object.assign(Error('The synced avatar changed. Reopen bot settings to review it before saving.'), {
    expose: true,
  })

function chunk(name, data) {
  const bytes = Buffer.alloc(12 + data.length)
  bytes.writeUInt32BE(data.length)
  bytes.write(name, 4, 'ascii')
  data.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}

function png(rgb, side = 96) {
  const rgbLength = side * side * 3
  if (typeof rgb !== 'string' || rgb.length !== (rgbLength / 3) * 4 || /[^A-Za-z0-9+/]/.test(rgb))
    throw invalid()
  const pixels = Buffer.from(rgb, 'base64')
  if (pixels.length !== rgbLength) throw invalid()
  const header = Buffer.alloc(13)
  header.writeUInt32BE(side)
  header.writeUInt32BE(side, 4)
  header[8] = 8
  header[9] = 2
  const stride = side * 3
  const rows = Buffer.alloc((stride + 1) * side)
  for (let i = 0; i < side; i++) pixels.copy(rows, i * (stride + 1) + 1, i * stride, (i + 1) * stride)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// Old clients and invalid recipes can still display the protected thumbnail.
function savedRobot(parts) {
  if (!parts) return
  try {
    return robotParts(JSON.parse(parts))
  } catch {
    return
  }
}

// Written inside the bot transaction. Keep this table separate from the
// profile used by providers and return only compact metadata in snapshots.
export function createAppearance(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS bot_appearance (
    botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
    version TEXT NOT NULL UNIQUE,
    color TEXT NOT NULL, shape TEXT NOT NULL, icon TEXT, image BLOB
  )`)
  // A plain photo never acquires editable parts by changing its shape.
  // Keep the existing thumbnail format, including for earlier clients.
  db.exec(`CREATE TABLE IF NOT EXISTS bot_robot_parts (
    botId TEXT PRIMARY KEY REFERENCES bot_appearance(botId) ON DELETE CASCADE,
    parts TEXT NOT NULL
  )`)
  db.exec('CREATE TABLE IF NOT EXISTS bot_initials (botId TEXT PRIMARY KEY REFERENCES bot_appearance(botId) ON DELETE CASCADE, letters TEXT NOT NULL)')
  const setLetters = db.prepare('INSERT INTO bot_initials VALUES(?,?)')
  const forgetLetters = db.prepare('DELETE FROM bot_initials WHERE botId=?')
  const forgetRobot = db.prepare('DELETE FROM bot_robot_parts WHERE botId=?')
  const saveRobot = db.prepare('INSERT INTO bot_robot_parts(botId,parts) VALUES(?,?)')
  const get = db.prepare('SELECT version, image FROM bot_appearance WHERE botId=?')
  const remove = db.prepare('DELETE FROM bot_appearance WHERE botId=?')
  const replace = db.prepare(`INSERT INTO bot_appearance(botId,version,color,shape,icon,image)
    VALUES (?,?,?,?,?,?) ON CONFLICT(botId) DO UPDATE SET version=excluded.version,
    color=excluded.color, shape=excluded.shape, icon=excluded.icon, image=excluded.image`)
  const list = db.prepare(
    `SELECT botId,version,color,shape,icon,image IS NOT NULL AS photo,parts,letters
      FROM bot_appearance LEFT JOIN bot_robot_parts USING(botId) LEFT JOIN bot_initials USING(botId)`,
  )
  const readPhoto = db.prepare('SELECT image FROM bot_appearance WHERE version=?')
  // Owner profile is display-only. No bot, job or provider prompt owns this row.
  db.exec(`CREATE TABLE IF NOT EXISTS owner_profile (
    id INTEGER PRIMARY KEY CHECK(id=1), name TEXT NOT NULL,
    version TEXT NOT NULL, image BLOB
  )`)
  const owner = () => {
    const row = db.prepare('SELECT name,version,image IS NOT NULL AS photo FROM owner_profile WHERE id=1').get()
    return row && { name: row.name, version: row.version, ...(row.photo && { photo: '/api/appearance/' + row.version }) }
  }
  // A display title needs neither a shared avatar nor a provider-facing profile.
  db.exec(`CREATE TABLE IF NOT EXISTS bot_roles (
    botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
    title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 48)
  )`)
  // Old titles were display-only. Sharing is explicit and bound to one title.
  db.exec(`CREATE TABLE IF NOT EXISTS shared_bot_roles (
    botId TEXT PRIMARY KEY REFERENCES bot_roles(botId) ON DELETE CASCADE,
    title TEXT NOT NULL
  )`)
  const roles = db.prepare('SELECT botId,title FROM bot_roles')
  const role = db.prepare('SELECT title FROM bot_roles WHERE botId=?')
  const shared = db.prepare(
    'SELECT botId,title FROM shared_bot_roles INNER JOIN bot_roles USING(botId,title)',
  )
  const sharedRoles = () => new Map(shared.all().map(({ botId, title }) => [botId, title]))
  const hide = db.prepare('DELETE FROM shared_bot_roles WHERE botId=?')
  const share = db.prepare('INSERT OR REPLACE INTO shared_bot_roles VALUES(?,?)')
  const setRole = db.prepare(`INSERT INTO bot_roles(botId,title) VALUES (?,?)
    ON CONFLICT(botId) DO UPDATE SET title=excluded.title`)
  const clearRole = db.prepare('DELETE FROM bot_roles WHERE botId=?')
  // Reporting lines are chart metadata only. A root has no row. Removing a
  // manager clears its direct links without deleting any bots or subtrees.
  db.exec(`CREATE TABLE IF NOT EXISTS bot_reporting (
    botId TEXT PRIMARY KEY NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    managerId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    CHECK(botId<>managerId)
  )`)
  const links = db.prepare('SELECT botId,managerId FROM bot_reporting')
  const reporting = () => new Map(links.all().map(({ botId, managerId }) => [botId, managerId]))
  const setManager = db.prepare(`INSERT INTO bot_reporting(botId,managerId) VALUES (?,?)
    ON CONFLICT(botId) DO UPDATE SET managerId=excluded.managerId`)
  const clearManager = db.prepare('DELETE FROM bot_reporting WHERE botId=?')
  const lineError = (message) => Object.assign(Error(message), { expose: true })
  return {
    owner,
    saveOwner(data) {
      const current = owner()
      if (Object.keys(data).some((key) => !['name', 'pixels', 'expected'].includes(key)) ||
          (data.name === undefined && data.pixels === undefined))
        throw lineError('Choose a name or photo.')
      if (data.expected !== (current?.version ?? null))
        throw lineError('Your profile changed. Reopen it and try again.')
      const name = data.name === undefined ? current?.name : data.name?.trim?.()
      if (!name || name.length > 64 || /[\p{Cc}\p{Cf}]/u.test(name) || credential(name))
        throw lineError('Choose a name of up to 64 characters without credentials.')
      const version = randomUUID()
      if (data.pixels === undefined && current) {
        db.prepare('UPDATE owner_profile SET name=?,version=? WHERE id=1').run(name, version)
      } else {
        const image = data.pixels === null || data.pixels === undefined ? null : png(data.pixels, 256)
        db.prepare('INSERT OR REPLACE INTO owner_profile VALUES(1,?,?,?)').run(name, version, image)
      }
      return owner()
    },
    setReportingLine(payload, bots) {
      const { botId, reportsTo, expected } = payload
      const known = (id) => typeof id === 'string' && bots.some((bot) => bot.id === id)
      if (
        !known(botId) ||
        !(reportsTo === null || known(reportsTo)) ||
        !(expected === null || typeof expected === 'string') ||
        Object.keys(payload).some((key) => !['type', 'botId', 'reportsTo', 'expected'].includes(key))
      )
        throw lineError('Choose a bot and a valid manager, or select no manager.')
      // Read, validate and write inside the same immediate transaction. This
      // also catches two simultaneous edits to different sides of a cycle.
      const parents = reporting()
      if ((parents.get(botId) ?? null) !== expected)
        throw lineError('This reporting line changed. Review the team chart and try again.')
      if (reportsTo === botId) throw lineError('A bot cannot report to itself.')
      const seen = new Set([botId])
      for (let id = reportsTo; id != null; id = parents.get(id)) {
        if (seen.has(id))
          throw lineError('That reporting line would create a cycle. Choose a different manager.')
        seen.add(id)
      }
      if (reportsTo === null) clearManager.run(botId)
      else setManager.run(botId, reportsTo)
    },
    sharedRoles,
    saveRole(id, value, visible, expected, update) {
      if (value === undefined && visible === undefined) return
      if (visible !== undefined && typeof visible !== 'boolean') throw lineError('Check role title sharing.')
      const previous = role.get(id)?.title ?? ''
      if ((expected !== undefined || (visible === true && update)) && expected !== previous)
        throw lineError('This role changed. Reopen the profile to review the title before sharing.')
      if (value === undefined) value = previous
      if (
        typeof value !== 'string' ||
        value.length > 48 ||
        /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)
      )
        throw Object.assign(Error('Use one line of up to 48 characters for the role title.'), {
          expose: true,
        })
      const title = value.trim()
      if (visible && (!title || credential(title)))
        throw lineError('Use a public job title without credentials.')
      if (title !== previous || visible === false) hide.run(id)
      if (title) setRole.run(id, title)
      else clearRole.run(id)
      if (visible) share.run(id, title)
    },
    save(id, data) {
      if (data === undefined) return
      if (!data || typeof data !== 'object' || Array.isArray(data) || data.confirmed !== true) throw invalid()
      const current = get.get(id)
      if (data.version !== (current?.version ?? null)) throw conflict()
      if (data.remove === true) {
        if (!current || Object.keys(data).length !== 3) throw invalid()
        remove.run(id)
        return
      }
      const { color, shape, icon, pixels, keepPhoto, robot, letters } = data
      const parts = robotParts(robot)
      if (
        !colors.has(color) ||
        !shapes.has(shape) ||
        Object.keys(data).some(
          (k) =>
            !['color', 'shape', 'version', 'confirmed', 'icon', 'pixels', 'keepPhoto', 'robot', 'letters'].includes(k),
        ) ||
        (icon !== undefined && !icons.has(icon)) ||
        (robot !== undefined && (!parts || pixels === undefined)) ||
        (keepPhoto !== undefined && (keepPhoto !== true || !current?.image)) ||
        (letters !== undefined && (typeof letters !== 'string' || !/^[\p{L}\p{N}]{1,3}$/u.test(letters))) ||
        [icon, pixels, keepPhoto, letters].filter((v) => v !== undefined).length > 1
      )
        throw invalid()
      const image = keepPhoto ? current.image : pixels !== undefined ? png(pixels) : null
      replace.run(id, randomUUID(), color, shape, icon ?? null, image)
      forgetLetters.run(id)
      if (letters) setLetters.run(id, letters)
      if (!keepPhoto) {
        forgetRobot.run(id)
        if (parts) saveRobot.run(id, JSON.stringify(parts))
      }
    },
    decorate(bots) {
      const byId = new Map(
        list.all().map(({ botId, version, color, shape, icon, photo, parts, letters }) => {
          const robot = photo && savedRobot(parts)
          return [
            botId,
            {
              version,
              color,
              shape,
              ...(letters && { letters }),
              ...(icon && { icon }),
              ...(photo && { photo: true }),
              ...(robot && { robot }),
            },
          ]
        }),
      )
      const titles = new Map(roles.all().map(({ botId, title }) => [botId, title]))
      const published = sharedRoles()
      const parents = reporting()
      return bots.map((bot) => ({
        ...bot,
        ...(byId.has(bot.id) && { appearance: byId.get(bot.id) }),
        ...(titles.has(bot.id) && { roleTitle: titles.get(bot.id) }),
        ...(published.has(bot.id) && { roleShared: true }),
        ...(parents.has(bot.id) && { reportsTo: parents.get(bot.id) }),
      }))
    },
    photo(version) {
      if (typeof version !== 'string' || !/^[0-9a-f-]{36}$/.test(version)) return
      const bytes = readPhoto.get(version)?.image ?? db.prepare('SELECT image FROM owner_profile WHERE version=?').get(version)?.image
      if (bytes) return Buffer.from(bytes)
    },
  }
}
