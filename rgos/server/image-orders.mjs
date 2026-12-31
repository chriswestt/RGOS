import { supportsVision, visionLimits } from './vision.mjs'

// run_images remains the marker used by permissions, recall and old single-shot
// requests. Batches pin every file ID, its position, digest and one recipient.
// No pixels, paths or original names are stored in this approval.
export function createImageOrders(db, attachments, requireInput) {
  db.exec(`CREATE TABLE IF NOT EXISTS run_image_batches (
    runId TEXT PRIMARY KEY REFERENCES run_images ON DELETE CASCADE,
    provider TEXT NOT NULL, frames TEXT NOT NULL)`)
  const read = db.prepare(`SELECT i.messageId,i.attachmentId,i.digest,b.provider,b.frames
    FROM run_images i LEFT JOIN run_image_batches b USING(runId) WHERE i.runId=?`)
  const add = db.prepare('INSERT INTO run_images VALUES(?,?,?,?)')
  const batch = db.prepare('INSERT INTO run_image_batches VALUES(?,?,?)')

  function request(p, thread, ids) {
    const v = p.vision
    if (v === undefined) return
    const legacy = v?.digest !== undefined
    const digests = legacy ? [v.digest] : v?.digests
    requireInput(
      p.type === 'send' &&
        !thread.group &&
        thread.botIds.length === 1 &&
        p.replyTo == null &&
        p.reviseRun == null &&
        supportsVision(p.model) &&
        typeof p.text === 'string' &&
        !!p.text.trim() &&
        v?.confirmed === true &&
        typeof attachments?.approvedImage === 'function' &&
        (legacy
          ? p.model === 'chatgpt' && Object.keys(v).length === 2
          : v.provider === p.model && Object.keys(v).length === 3) &&
        ids.length > 0 &&
        ids.length <= visionLimits[p.model].count &&
        Array.isArray(digests) &&
        digests.length === ids.length &&
        Array.from(digests).every((d) => typeof d === 'string' && /^[0-9a-f]{64}$/.test(d)),
      'Review the images and question for one supported model in a direct chat.',
    )
    return { provider: p.model, legacy, frames: ids.map((id, i) => [id, digests[i]]) }
  }
  function get(runId) {
    const row = read.get(runId)
    if (!row) return
    const legacy = row.frames === null
    return {
      messageId: row.messageId,
      legacy,
      provider: legacy ? 'chatgpt' : row.provider,
      frames: legacy ? [[row.attachmentId, row.digest]] : JSON.parse(row.frames),
    }
  }
  function matches(runId, approval) {
    const original = get(runId)
    return (
      original?.provider === approval?.provider &&
      original?.legacy === approval?.legacy &&
      JSON.stringify(original?.frames) === JSON.stringify(approval?.frames)
    )
  }
  function load({ messageId, provider, frames }) {
    const files = attachments.list(messageId)
    const limit = visionLimits[provider]
    if (
      !supportsVision(provider) ||
      !files.length ||
      files.length !== frames.length ||
      files.length > limit.count ||
      files.some((file, i) => file.id !== frames[i][0] || file.size > limit.each) ||
      files.reduce((sum, file) => sum + file.size, 0) > limit.total
    )
      throw Object.assign(new Error('Check the number, order and size of the reviewed images.'), {
        code: 'image_invalid',
        statusCode: 400,
        expose: true,
        status: 400,
      })
    const copies = []
    try {
      for (const [id, digest] of frames)
        copies.push(attachments.approvedImage(id, messageId, digest, copies.length))
      return copies
    } catch (error) {
      for (const copy of copies) copy.fill(0)
      throw error
    }
  }
  function bind(runId, messageId, approval) {
    for (const copy of load({ ...approval, messageId })) copy.fill(0)
    const { frames, provider, legacy } = approval
    add.run(runId, messageId, ...frames[0])
    if (!legacy) batch.run(runId, provider, JSON.stringify(frames))
  }
  return { request, get, matches, load, bind }
}
