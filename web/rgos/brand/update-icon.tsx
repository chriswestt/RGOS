import { Menu } from '@base-ui/react/menu'
import { CloudAlert, CloudDownload } from 'lucide-react'
import { updateNow, useUpdate } from './auto-update'

const labels = {
  ready: 'Update ready',
  working: 'Updating…',
  waiting: 'Update waiting',
  failed: 'Update didn’t finish. Try again',
}

/** The cloud beside the round sidebar buttons, only while an update is ready. */
export function UpdateIcon() {
  const { phase, note } = useUpdate()
  if (phase === 'hidden') return null
  const feedback = phase === 'working' ? labels.working : note
  return (
    <>
      <button
        type="button"
        className="sb-round up-icon"
        data-phase={phase}
        aria-label={labels[phase]}
        aria-busy={phase === 'working'}
        aria-description={note || undefined}
        data-tip-detail={phase === 'ready' ? 'Click to update now' : note || undefined}
        onClick={updateNow}
      >
        {phase === 'failed' ? <CloudAlert /> : <CloudDownload />}
      </button>
      <span className="up-status" role="status">
        {feedback && (
          <span className="up-note" key={phase + feedback}>
            {feedback}
          </span>
        )}
      </span>
    </>
  )
}

/** The same action in the profile menu. */
export function UpdateItem() {
  const { phase } = useUpdate()
  if (phase === 'hidden') return null
  const failed = phase === 'failed'
  return (
    <>
      <Menu.Item onClick={updateNow}>
        {failed ? <CloudAlert /> : <CloudDownload />}
        {phase === 'ready' ? 'New update available' : failed ? 'Update didn’t finish' : labels[phase]}
        {failed && <span className="trailing">Try again</span>}
      </Menu.Item>
      <Menu.Separator />
    </>
  )
}
