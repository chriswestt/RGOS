// RGOS single-owner Web Push. Only authenticated owner routes may call this module.
import { randomUUID } from 'node:crypto'
import { mkdirSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import webpush from 'web-push'

const messages = new Map([
  ['done', 'Your result is ready.'],
  ['paused', 'A task needs your attention.'],
  ['error', 'A task could not finish.'],
])

// A subscription endpoint is also an outbound URL. Admit only browser push
// services, never arbitrary origins, credentials, ports or redirects.
const endpoints = [
  /^https:\/\/web\.push\.apple\.com\/[\w\-=]+$/,
  /^https:\/\/fcm\.googleapis\.com\/(?:fcm\/send|wp)\/[\w:=-]+$/,
  /^https:\/\/updates\.push\.services\.mozilla\.com\/wpush\/v[12]\/[\w=-]+$/,
]

function validateEndpoint(endpoint) {
  if (
    typeof endpoint !== 'string' ||
    endpoint.length > 4096 ||
    !endpoints.some((pattern) => pattern.test(endpoint))
  ) {
    throw new TypeError('Unsupported push endpoint')
  }
}

function key(value, size) {
  if (typeof value !== 'string' || value.length > 90 || !/^[\w-]+={0,2}$/.test(value))
    throw new TypeError('Invalid push keys')
  const bytes = Buffer.from(value, 'base64url')
  const normalized = bytes.toString('base64url')
  if (bytes.length !== size || normalized !== value.replace(/=+$/, '') || (size === 65 && bytes[0] !== 4))
    throw new TypeError('Invalid push keys')
  return normalized
}

const validId = (id) => typeof id === 'string' && /^[\w:-]{1,128}$/.test(id)

// Titles may be user- or bot-supplied. Keep alerts on one line and remove
// hidden direction overrides and control characters, including lone surrogates.
function titleFor(label) {
  if (typeof label !== 'string') return 'RGOS'
  const clean = label
    .slice(0, 1024)
    .replace(/[\s\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ')
    .trim()
  return clean ? 'RGOS · ' + Array.from(clean).slice(0, 80).join('').trimEnd() : 'RGOS'
}

export function createPush({ path, contact, send = webpush.sendNotification, onExpired }) {
  if (contact && !/^(?:mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(contact)) {
    throw new TypeError('Set a mailto: or HTTPS push contact')
  }
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  if (path !== ':memory:') chmodSync(path, 0o600)
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS vapid (
      id INTEGER PRIMARY KEY CHECK (id = 1), publicKey TEXT NOT NULL, privateKey TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT NOT NULL, auth TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS device_preferences (
      device INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
      names INTEGER NOT NULL CHECK (names IN (0, 1)),
      muted TEXT NOT NULL CHECK (json_valid(muted) AND json_type(muted) = 'array'),
      revision TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deliveries (
      device INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      thread TEXT NOT NULL, run TEXT NOT NULL, status TEXT NOT NULL,
      stamp INTEGER DEFAULT (unixepoch()), PRIMARY KEY (device, thread, run, status)
    );
    CREATE INDEX IF NOT EXISTS deliveries_age ON deliveries(stamp);
  `)
  // A revision belongs to one registration, even when the endpoint and
  // visible values are reused. Never send the browser any key material.
  if (
    !db
      .prepare('PRAGMA table_info(device_preferences)')
      .all()
      .some((col) => col.name === 'revision')
  )
    db.exec('ALTER TABLE device_preferences ADD COLUMN revision TEXT')
  db.exec(`
    UPDATE device_preferences SET revision = lower(hex(randomblob(16))) WHERE revision IS NULL;
    INSERT OR IGNORE INTO device_preferences(device, names, muted, revision)
      SELECT id, 0, '[]', lower(hex(randomblob(16))) FROM devices;
  `)

  const selectKeys = db.prepare('SELECT publicKey, privateKey FROM vapid WHERE id = 1')
  if (contact && !selectKeys.get()) {
    const pair = webpush.generateVAPIDKeys()
    db.prepare('INSERT OR IGNORE INTO vapid VALUES (1, ?, ?)').run(pair.publicKey, pair.privateKey)
  }
  const vapidDetails = contact ? { subject: contact, ...selectKeys.get() } : null
  // On a private HTTPS owner host a stored registration is insufficient.
  // The worker also needs a live login associated with that exact endpoint.
  let permitted = () => true

  function subscribe(subscription, { paired = false } = {}) {
    if (!vapidDetails) throw new Error('Push is not configured')
    const endpoint = subscription?.endpoint
    validateEndpoint(endpoint)
    // Accept PushSubscription.toJSON() and the flattened FounderOS API shape.
    const keys = subscription.keys ?? subscription
    const p256dh = key(keys.p256dh, 65)
    const auth = key(keys.auth, 16)
    // Only one browser can redeem a pairing. A rotated endpoint must not
    // leave the old one receiving notices or answering a subsequent test.
    db.exec('BEGIN IMMEDIATE')
    try {
      // A different browser key at the same endpoint must not silently
      // inherit permission to put names on its lock screen. Keep mutes.
      db.prepare(
        `UPDATE device_preferences SET names = 0, revision = lower(hex(randomblob(16))) WHERE device IN
        (SELECT id FROM devices WHERE endpoint = ? AND (p256dh <> ? OR auth <> ?))`,
      ).run(endpoint, p256dh, auth)
      db.prepare(
        `INSERT INTO devices(endpoint, p256dh, auth) VALUES (?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
      ).run(endpoint, p256dh, auth)
      db.prepare(
        `INSERT OR IGNORE INTO device_preferences(device, names, muted, revision)
         SELECT id, 0, '[]', lower(hex(randomblob(16))) FROM devices WHERE endpoint = ?`,
      ).run(endpoint)
      if (paired) db.prepare('DELETE FROM devices WHERE endpoint <> ?').run(endpoint)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function unsubscribe(endpoint) {
    validateEndpoint(endpoint)
    db.prepare('DELETE FROM devices WHERE endpoint = ?').run(endpoint)
  }

  function preferences(endpoint) {
    validateEndpoint(endpoint)
    const row = db
      .prepare(
        'SELECT names, muted, revision FROM device_preferences JOIN devices ON device = id WHERE endpoint = ?',
      )
      .get(endpoint)
    return row
      ? { names: row.names === 1, muted: JSON.parse(row.muted), revision: row.revision }
      : { names: false, muted: [], revision: null }
  }

  function configure(endpoint, options) {
    validateEndpoint(endpoint)
    const { names, muted, revision } = options ?? {}
    if (typeof names !== 'boolean' || !Array.isArray(muted) || muted.length > 256)
      throw new TypeError('Invalid push preferences')
    const ids = [...new Set(muted)]
    if (!ids.every(validId)) throw new TypeError('Invalid muted chat ID')
    if (typeof revision !== 'string' || !/^[a-f0-9]{32}$/.test(revision))
      throw new TypeError('Missing push subscription revision')
    // The comparison and update must be one operation. A stale tab must
    // never restore names or silently remove another tab's mutes.
    const saved = db
      .prepare(
        `UPDATE device_preferences SET names = ?, muted = ?, revision = lower(hex(randomblob(16)))
         WHERE device = (SELECT id FROM devices WHERE endpoint = ?) AND revision = ?
         RETURNING revision`,
      )
      .get(Number(names), JSON.stringify(ids), endpoint, revision)
    if (!saved) throw new TypeError('Push subscription or preferences changed')
    return { names, muted: ids, revision: saved.revision }
  }

  async function dispatch({ id, endpoint, p256dh, auth }, payload, ttl) {
    try {
      await send({ endpoint, keys: { p256dh, auth } }, JSON.stringify(payload), {
        vapidDetails,
        TTL: ttl,
        timeout: 8000,
      })
      return 'sent'
    } catch (err) {
      // Never return a provider response or a private subscription URL.
      if (err?.statusCode !== 404 && err?.statusCode !== 410) return 'failed'
      // A late response must never revoke a replacement registration.
      if (db.isOpen) {
        const removed = db
          .prepare('DELETE FROM devices WHERE id = ? AND auth = ? AND p256dh = ?')
          .run(id, auth, p256dh)
        if (removed.changes) onExpired?.()
      }
      return 'expired'
    }
  }

  // A test tap targets a single registered browser, even on a host with
  // several devices. Check possession of the subscription secret and the
  // reviewed preferences in one read. Never take a destination from JSON.
  async function check({ endpoint, revision, threadId, auth, label }) {
    if (!vapidDetails) return { status: 'failed' }
    validateEndpoint(endpoint)
    if (!permitted(endpoint)) return { status: 'changed' }
    if (typeof threadId !== 'string' || !/^[\w-]{1,64}$/.test(threadId))
      throw new TypeError('Invalid test chat')
    if (typeof revision !== 'string' || !/^[a-f0-9]{32}$/.test(revision)) return { status: 'changed' }
    const device = db
      .prepare(
        `SELECT id, endpoint, p256dh, auth, names, muted
         FROM devices JOIN device_preferences ON device = id
         WHERE endpoint = ? AND auth = ? AND revision = ?`,
      )
      .get(endpoint, key(auth, 16), revision)
    if (!device) return { status: 'changed' }
    if (JSON.parse(device.muted).includes(threadId)) return { status: 'muted' }
    const status = await dispatch(
      device,
      {
        title: device.names === 1 ? titleFor(label) : 'RGOS',
        body: 'Your test alert arrived.',
        tag: randomUUID(),
        data: { notification_id: threadId },
      },
      30,
    )
    return { status: status === 'sent' ? 'accepted' : status }
  }

  async function deliver({ threadId, runId, status, label, messageId, speaker }, body) {
    const result = { sent: 0, expired: 0, failed: 0 }
    if (!vapidDetails || !body) return result
    if (!validId(threadId) || !validId(runId)) {
      throw new TypeError('Invalid push notification ID')
    }
    if (messageId !== undefined && (typeof messageId !== 'string' || !/^[\w-]{1,128}$/.test(messageId))) {
      throw new TypeError('Invalid push message ID')
    }
    const test = status === 'test'
    const marker = speaker && messageId ? status + ':' + messageId : status
    const caption = speaker ? speaker + ' · ' + label : label
    db.exec('DELETE FROM deliveries WHERE stamp < unixepoch() - 30 * 86400')
    const reserve = db.prepare(
      'INSERT OR IGNORE INTO deliveries(device, thread, run, status) VALUES (?, ?, ?, ?)',
    )
    const devices = db
      .prepare(
        `SELECT id, endpoint, p256dh, auth, names,
        EXISTS(SELECT 1 FROM json_each(muted) WHERE value = ?) AS silenced
       FROM devices LEFT JOIN device_preferences ON device = id`,
      )
      .all(threadId)
    await Promise.all(
      devices.map(async ({ id, endpoint, p256dh, auth, names, silenced }) => {
        if (!permitted(endpoint)) return
        // Claim the event before yielding. Concurrent status updates and restarts
        // must not deliver duplicates. A missed alert remains in the chat.
        if (!reserve.run(id, threadId, runId, marker).changes) return
        // Muted events stay consumed even if a replay follows an unmute.
        if (!test && silenced) return
        const payload = {
          title: !test && names === 1 ? titleFor(caption) : 'RGOS',
          body,
          // Separate the notification replacement key from its tap target.
          // Re-delivery of this encrypted payload replaces itself, while
          // distinct work in the same chat keeps its own notification.
          ...(test
            ? {}
            : {
                tag: randomUUID(),
                data: { notification_id: threadId, ...(messageId ? { message_id: messageId } : {}) },
              }),
        }
        const outcome = await dispatch({ id, endpoint, p256dh, auth }, payload, 3600)
        result[outcome]++
      }),
    )
    return result
  }

  return {
    limitDeliveries(allowed) {
      if (typeof allowed !== 'function') throw new TypeError('Missing delivery scope')
      permitted = allowed
    },
    registered(endpoint) {
      return permitted(endpoint) && !!db.prepare('SELECT 1 FROM devices WHERE endpoint=?').get(endpoint)
    },
    publicKey: vapidDetails?.publicKey ?? null,
    subscribe,
    unsubscribe,
    preferences,
    configure,
    check,
    notify: (event) => deliver(event, messages.get(event.status)),
    test: () =>
      deliver({ threadId: 'test', runId: randomUUID(), status: 'test' }, 'Your test alert arrived.'),
    clearDevices() {
      db.exec('DELETE FROM devices')
    },
    hasDevices() {
      return !!db.prepare('SELECT 1 FROM devices LIMIT 1').get()
    },
    close() {
      if (db.isOpen) db.close()
    },
  }
}
