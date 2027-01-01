// Use only artwork bundled at build time. Rendering a message or connection
// must never disclose a destination or account to an outside logo service.
import type { LucideIcon } from 'lucide-react'
import claude from '../assets/claude-color.svg'
import chatgpt from '../assets/openai.svg'
import gemini from '../assets/gemini-color.svg'
import grok from '../assets/grok.svg'
import './app-icons.css'

const logos = new Map(Object.entries({ claude, chatgpt, gemini, grok }))
const files = import.meta.glob<string>('../assets/site-*.{svg,png}', { eager: true, import: 'default', query: '?url' })
for (const [path, src] of Object.entries(files)) {
  logos.set(path.slice('../assets/site-'.length, path.lastIndexOf('.')), src)
}

// Connection IDs and chat link IDs can differ for the same product.
const aliases = new Map(Object.entries({
  anthropic: 'claude',
  openai: 'chatgpt',
  googledocs: 'docs',
  googleslides: 'slides',
  googledrive: 'drive',
  googlesheets: 'sheets',
  googleforms: 'forms',
  googlecalendar: 'calendar',
  googlemaps: 'maps',
  googlephotos: 'photos',
  microsoftteams: 'teams',
  microsoftoutlook: 'outlook',
  twitter: 'x',
}))
const needsWhite = new Set(['chatgpt', 'grok', 'github', 'linear', 'threads', 'tiktok', 'vercel', 'x'])

export function LogoTile({ slug, color, Icon }: { slug: string; color: string; Icon: LucideIcon }) {
  const key = aliases.get(slug) ?? slug
  const src = logos.get(key)
  const style = src ? 'has-logo' + (needsWhite.has(key) ? ' logo-on-white' : '') : color
  return (
    <span aria-hidden="true" className={'ca-app-icon ' + style}>
      {src ? <img src={src} alt="" draggable={false} data-logo={key} /> : <Icon size={22} />}
    </span>
  )
}
