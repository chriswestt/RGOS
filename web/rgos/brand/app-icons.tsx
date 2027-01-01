// Keep the gallery's own drawings for services without a packaged icon.
// RGOS never needs to send a user's connected app names to a logo service.
import type { LucideIcon } from 'lucide-react'
import claude from '../assets/claude-color.svg'
import chatgpt from '../assets/openai.svg'
import gemini from '../assets/gemini-color.svg'
import grok from '../assets/grok.svg'
import './app-icons.css'

const logos = new Map(Object.entries({ claude, anthropic: claude, chatgpt, openai: chatgpt, gemini, grok }))

export function LogoTile({ slug, color, Icon }: { slug: string; color: string; Icon: LucideIcon }) {
  const src = logos.get(slug)
  return (
    <span aria-hidden="true" className={'ca-app-icon ' + color + (src ? ' has-logo' : '')}>
      <Icon size={22} />
      {src && <img src={src} alt="" draggable={false} />}
    </span>
  )
}
