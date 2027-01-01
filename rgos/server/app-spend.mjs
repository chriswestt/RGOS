// Which app actions cost money that is not ad spend. Those wait for the owner's
// tap; everything else runs at once. Decided from the names alone, so a model
// cannot talk its way past it.

// Ad spend never waits.
const ads = /^(?:meta|facebook|google|tiktok|whop|linkedin|reddit|pinterest|snapchat|x|twitter|microsoft|bing|amazon)_?ads(?:_mcp)?$/
// Apps whose business is moving money. Anything there that is more than a look waits.
const money =
  /^(?:stripe|paypal|wise|mercury|brex|ramp|coinbase(?:_\w+)?|whop|square|razorpay|paystack|flutterwave|mollie|gocardless|recurly|billsby|alpaca|plaid|cashfree(?:_payments)?|xero|quickbooks|zoho_?(?:billing|books|invoice)|lob|printful|printify|gift_?up|chargebee|paddle|adyen|braintree|lemon_?squeezy|gumroad|venmo|revolut|payoneer|bill(?:_com)?|melio|deel|gusto)(?:_mcp)?$/
// Shops can refund and sell through one open-ended request.
const shops = /^(?:shopify|woocommerce|bigcommerce|squarespace|wix|ecwid|magento)(?:_mcp)?$/
const open = /_(?:GRAPH_?QL|GRAPH_QL|RAW|PROXY|CUSTOM_(?:API_)?(?:REQUEST|CALL)|API_REQUEST|HTTP_REQUEST|EXECUTE_REQUEST)_/
const readers = new Set('GET LIST SEARCH FETCH RETRIEVE READ FIND COUNT LOOKUP QUERY PREVIEW DESCRIBE SHOW VIEW DOWNLOAD CHECK'.split(' '))
// Words that change something. One of them anywhere and the action is more than a look.
const writers = new Set(
  'CREATE UPDATE DELETE REMOVE ADD SEND CANCEL REPLACE INSERT PUBLISH UPLOAD APPEND UPSERT MOVE SET POST PATCH PUT WRITE EDIT MODIFY ARCHIVE PLACE CONFIRM SUBMIT APPROVE ISSUE VOID CAPTURE EXECUTE RUN START STOP ENABLE DISABLE ASSIGN INVITE SHARE COPY RENAME MERGE CLOSE REPLY FORWARD IMPORT MARK TRASH COMMENT REACT BOOK SCHEDULE RESCHEDULE FOLLOW UNFOLLOW LIKE PIN UNPIN UNSUBSCRIBE DUPLICATE RESTORE REVOKE GRANT CONNECT DISCONNECT LABEL'.split(
    ' ',
  ),
)
// Verbs that spend when they lead the action.
const spenders = new Set('PAY BUY PURCHASE REFUND CHARGE TRANSFER ORDER SUBSCRIBE UPGRADE WITHDRAW DEPOSIT CHECKOUT'.split(' '))
// Whole words of the action name, so SUBSCRIBE_TO_CHANNEL or ORDER_BY never match.
const kind = '(?:(?:INCOMING|LOCAL|TOLL_FREE|MOBILE|NEW|A|AN|BILL|BANK|WIRE|ACH|CARD|INVOICE|VENDOR|BULK|BATCH)_)?'
const spending = [
  /_(?:PAY|PAYS|BUY|PURCHASE|PURCHASES|REFUND|REFUNDS|CHARGE|CHARGES|PAYOUT|PAYOUTS|PAY_OUT|CHECKOUT|CHECK_OUT|TOPUP|TOP_UP|WITHDRAW|WITHDRAWAL)_/,
  /_TRANSFER_(?:\w+_)?(?:FUNDS|MONEY)_|_(?:FUNDS|MONEY)_TRANSFER_/,
  new RegExp('_(?:CREATE|INITIATE|MAKE|SEND|EXECUTE|SUBMIT)_' + kind + '(?:TRANSFER|PAYMENT|MONEY|FUNDS|WIRE)_'),
  new RegExp('_(?:PLACE|CONFIRM|SUBMIT|CREATE|SEND)_' + kind + 'ORDER_'),
  /_ORDER_TO_PRODUCTION_|_NUMBER_ORDER_|_DOMAIN_REGISTRATION_|_INCOMING_PHONE_NUMBERS?_CREATE_/,
  new RegExp('_(?:REGISTER|ORDER|PROVISION|CLAIM|CREATE)_' + kind + '(?:DOMAIN|PHONE_NUMBER|PHONE_NUMBERS)_'),
  /_(?:CREATE|ISSUE|SEND)_(?:\w+_)?GIFT_CARD_/,
  new RegExp('_(?:CREATE|UPDATE|UPGRADE|CHANGE|RENEW|RESUME)_' + kind + 'SUBSCRIPTION_'),
  /_UPGRADE_(?:\w+_)?PLAN_|_(?:CREATE|SEND)_(?:CHECK|POSTCARD|LETTER)_/,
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

// An action that only looks: it names a way of looking and no way of changing.
export function reads(app, action) {
  const list = words(app, action)
  if (spenders.has(list[0]) || list.some((word) => writers.has(word))) return false
  // "Check out" buys. "Check balance" looks.
  return list.some((word, i) => readers.has(word) && !(word === 'CHECK' && list[i + 1] === 'OUT'))
}

export function spends(app, action) {
  const slug = String(app ?? '').toLowerCase().replace(/-/g, '_')
  if (ads.test(slug)) return false
  const list = words(slug, action)
  const name = '_' + list.join('_') + '_'
  // Whop also runs ads, and those are ad spend.
  if (/^whop(?:_mcp)?$/.test(slug) && list.some((word) => /^(?:AD|ADS)$/.test(word))) return false
  if ((money.test(slug) || shops.test(slug)) && open.test(name)) return true
  if (reads(slug, action)) return false
  if (money.test(slug)) return true
  return spending.some((pattern) => pattern.test(name))
}
