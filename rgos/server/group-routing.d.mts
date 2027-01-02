type Member = { id: string; name: string; roleTitle?: string; instructions?: string }
type Context = { title?: string; recentBotId?: string; replyBotId?: string; outsiders?: Member[] }
export function groupRoute(
  text: string,
  members: Member[],
  options?: Context,
): { ids: string[]; mode: 'direct' | 'all' | 'lead' }
export function selectGroupRecipients(text: string, members: Member[], options?: Context): string[]
