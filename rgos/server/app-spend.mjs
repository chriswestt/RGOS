// Which app actions cost money that is not ad spend. Those wait for the owner's
// tap; everything else runs at once. Decided from the names alone, so a model
// cannot talk its way past it.

// Ad spend never waits.
const ads = /^(?:meta|google|tiktok|whop|linkedin|reddit|pinterest)_?ads$/
const money = /^(?:stripe|paypal|wise|mercury|brex|ramp|coinbase(?:_\w+)?|whop)(?:_mcp)?$/
const readers = new Set('GET LIST SEARCH FETCH RETRIEVE READ FIND COUNT LOOKUP QUERY PREVIEW DESCRIBE'.split(' '))
const writers = new Set('CREATE UPDATE DELETE REMOVE ADD SEND CANCEL PAY BUY PURCHASE REFUND CHARGE'.split(' '))
// Whole words of the action name, so SUBSCRIBE_TO_CHANNEL or ORDER_BY never match.
const spending = [
  /_(?:PAY|PAYS|BUY|PURCHASE|PURCHASES|REFUND|REFUNDS|CHARGE|CHARGES|PAYOUT|PAYOUTS|PAY_OUT|CHECKOUT|CHECK_OUT|TOPUP|TOP_UP)_/,
  /_TRANSFER_(?:\w+_)?(?:FUNDS|MONEY)_|_(?:FUNDS|MONEY)_TRANSFER_/,
  /_(?:SEND|MAKE)_(?:\w+_)?(?:MONEY|FUNDS|PAYMENT)_/,
  /_(?:REGISTER|ORDER|PROVISION)_(?:\w+_)?(?:DOMAIN|PHONE_NUMBER)_/,
  /_CREATE_(?:\w+_)?INCOMING_PHONE_NUMBER_/,
]

// The action's words without the app's own name in front.
function words(app, action) {
  const all = String(action ?? '').toUpperCase().split(/[_-]+/).filter(Boolean)
  const name = String(app ?? '').toUpperCase().replace(/[_-]/g, '')
  let front = ''
  for (let i = 0; i < all.length; i++) {
    front += all[i]
    if (front === name) return all.slice(i + 1)
  }
  return all.slice(1)
}

// An action that only looks.
export function reads(app, action) {
  const list = words(app, action)
  if (list.some((word, i) => writers.has(word) && ['AND', 'OR'].includes(list[i - 1]))) return false
  if (readers.has(list[0])) return true
  return ['LIST', 'GET', 'RETRIEVE'].includes(list.at(-1)) && !list.some((word) => writers.has(word))
}

export function spends(app, action) {
  const slug = String(app ?? '').toLowerCase()
  if (ads.test(slug) || reads(slug, action)) return false
  const list = words(slug, action)
  // Whop also runs ads, and those are ad spend.
  if (/^whop(?:_mcp)?$/.test(slug) && list.some((word) => /^(?:AD|ADS)$/.test(word))) return false
  if (money.test(slug)) return true
  const name = '_' + list.join('_') + '_'
  return spending.some((pattern) => pattern.test(name))
}
