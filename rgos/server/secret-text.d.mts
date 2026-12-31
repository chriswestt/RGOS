export function chatSecret(text: string): {
  value: string
  login?: boolean
  variable?: string
  automatic?: boolean
  multiple?: boolean
  remainder?: string
} | undefined
