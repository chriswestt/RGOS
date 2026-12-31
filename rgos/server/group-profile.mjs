import { validGroupIcon } from './appearance.mjs'

const fields = ['type', 'threadId', 'title', 'expectedTitle', 'groupAvatar', 'expectedAvatar']
function validAvatar(value) {
  return (
    value === null ||
    (value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === 3 &&
      ['icon', 'shape', 'color'].every((field) => Object.hasOwn(value, field)) &&
      validGroupIcon(value.icon, value.shape, value.color))
  )
}

// Owner-facing group metadata only. The existing thread remains the sole
// source for the name, member order, conversation and activity timestamp.
export function createGroupProfiles(db, requireInput) {
  db.exec(`CREATE TABLE IF NOT EXISTS group_appearance (
    threadId TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    icon TEXT NOT NULL, shape TEXT NOT NULL, color TEXT NOT NULL
  )`)
  const get = db.prepare('SELECT icon,shape,color FROM group_appearance WHERE threadId=?')
  const all = db.prepare('SELECT threadId,icon,shape,color FROM group_appearance')
  const put = db.prepare(`INSERT INTO group_appearance(threadId,icon,shape,color) VALUES(?,?,?,?)
    ON CONFLICT(threadId) DO UPDATE SET icon=excluded.icon, shape=excluded.shape, color=excluded.color`)
  const remove = db.prepare('DELETE FROM group_appearance WHERE threadId=?')
  const rename = db.prepare('UPDATE threads SET title=? WHERE id=? AND isGroup=1 AND title=?')
  return {
    // The runtime loads the thread and calls save in one BEGIN IMMEDIATE.
    save(thread, input) {
      requireInput(thread.group && thread.id === input.threadId, 'Choose a group conversation.')
      requireInput(
        input.type === 'editGroup' &&
          Object.keys(input).length === fields.length &&
          fields.every((field) => Object.hasOwn(input, field)),
        'Only the group name and icon can be changed here.',
      )
      const { title, expectedTitle, groupAvatar, expectedAvatar } = input
      // A generated group may already have a longer title made from bot names.
      requireInput(
        typeof title === 'string' &&
          (title === thread.title ||
            (title.length <= 100 &&
              /[^\s\p{Cf}]/u.test(title) &&
              !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(title))),
        'Use one line of up to 100 characters for the group name.',
      )
      requireInput(
        validAvatar(groupAvatar) && validAvatar(expectedAvatar),
        'Choose a group icon, shape and color, or use the member mosaic.',
      )
      const before = get.get(thread.id)
      const conflict = 'This group changed. Reopen group settings to review the latest name and icon.'
      requireInput(
        expectedTitle === thread.title &&
          (before
            ? before.icon === expectedAvatar?.icon &&
              before.shape === expectedAvatar?.shape &&
              before.color === expectedAvatar?.color
            : expectedAvatar === null),
        conflict,
      )
      requireInput(
        rename.run(title === thread.title ? title : title.trim(), thread.id, expectedTitle).changes === 1,
        conflict,
      )
      if (groupAvatar) put.run(thread.id, groupAvatar.icon, groupAvatar.shape, groupAvatar.color)
      else remove.run(thread.id)
      return { type: 'thread', threadId: thread.id }
    },
    decorate(threads) {
      const avatars = new Map(all.all().map(({ threadId, ...avatar }) => [threadId, avatar]))
      for (const thread of threads) {
        const avatar = thread.group && avatars.get(thread.id)
        if (avatar && validAvatar(avatar)) thread.groupAvatar = avatar
        else delete thread.groupAvatar
      }
      return threads
    },
  }
}
