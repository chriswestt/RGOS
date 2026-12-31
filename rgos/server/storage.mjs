import { statfsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const GiB = 1024 ** 3

// Hold the lock on a dedicated local file so chat and push can keep writing.
// An exit, even a crash, releases the OS lock. Never delete a stale lock file.
export function openStorage({ directory, statfs = statfsSync }) {
  let lock
  try {
    lock = new DatabaseSync(join(directory, 'instance.sqlite'))
    lock.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    lock?.close()
    throw Error(
      error?.errcode === 5
        ? 'Another RGOS worker is already using this data directory.'
        : 'Could not lock the RGOS data directory. Check its permissions and free space.',
    )
  }

  function status() {
    try {
      // bavail excludes blocks reserved for the system on the data volume.
      const { bavail, bsize } = statfs(directory)
      const freeBytes = Math.max(0, bavail * bsize)
      if (
        Number.isSafeInteger(bavail) &&
        Number.isSafeInteger(bsize) &&
        bsize > 0 &&
        Number.isSafeInteger(freeBytes)
      ) {
        return { state: freeBytes < GiB ? 'critical' : freeBytes < 5 * GiB ? 'low' : 'ok', freeBytes }
      }
    } catch {
      // A transient probe failure must not make existing chats inaccessible.
    }
    return { state: 'unknown', freeBytes: null }
  }

  function protect(runtime) {
    function requireSpace() {
      if (status().state !== 'critical') return
      throw Object.assign(
        Error('Free space on the RGOS host before starting work. At least 1 GiB must be available.'),
        { expose: true, status: 400, statusCode: 400, code: 'low_storage' },
      )
    }
    return {
      checkWebhook: runtime.checkWebhook,
      issueWebhook(data) {
        requireSpace()
        return runtime.issueWebhook(data)
      },
      deliverWebhook(id, key, data) {
        requireSpace()
        return runtime.deliverWebhook(id, key, data)
      },
      inspectMemory: runtime.inspectMemory,
      importMemory(data, session) {
        if (data?.action === 'approve') requireSpace()
        return runtime.importMemory(data, session)
      },
      documents(payload) {
        if (payload?.action === 'save') requireSpace()
        return runtime.documents(payload)
      },
      avatarPhoto: runtime.avatarPhoto,
      hasThread: runtime.hasThread,
      alertBot: runtime.alertBot,
      // Computer reviews and takeover validate the original request and
      // the current model permission through the same protected runtime.
      computerTask: runtime.computerTask,
      computerReviewGate: runtime.computerReviewGate,
      editorModels: runtime.editorModels,
      studioReviewGate: runtime.studioReviewGate,
      runEditor(...args) {
        requireSpace()
        return runtime.runEditor(...args)
      },
      taskDetails: runtime.taskDetails,
      watchWriting: runtime.watchWriting,
      releaseAllowance: runtime.releaseAllowance,
      localDraftKey: runtime.localDraftKey,
      draftReceipt: runtime.draftReceipt,
      calls: (data, session, integrations) =>
        runtime.calls(
          data,
          {
            ...session,
            valid() {
              if (!session.valid()) return false
              if (data.action === 'approve') requireSpace()
              return true
            },
          },
          integrations,
        ),
      gmailDraft: (data, session, integrations) =>
        runtime.gmailDraft(
          data,
          {
            ...session,
            // The mailbox recheck can take time. Check again immediately
            // before reserving the receipt, after validating the session.
            valid() {
              if (!session.valid()) return false
              if (data.action === 'approve') requireSpace()
              return true
            },
          },
          integrations,
        ),
      async snapshot(since) {
        return { ...(await runtime.snapshot(since)), storage: status() }
      },
      async action(payload) {
        if (
          [
            'send',
            'compare',
            'resume',
            'editPage',
            'answerQuestions',
            'runRoutineNow',
            'saveWebhook',
            'askSpecialists',
          ].includes(payload?.type)
        )
          requireSpace()
        return runtime.action(payload)
      },
    }
  }

  return {
    status,
    protect,
    close() {
      if (lock.isOpen) lock.close()
    },
  }
}
