// Which app actions cost money that is not ad spend. Those wait for the owner's
// tap; everything else runs at once. Decided from the names alone, so a model
// cannot talk its way past it.

// Ad spend never waits.
export const ads = /^(?:meta|facebook|google|tiktok|whop|linkedin|reddit|pinterest|snapchat|x|twitter|microsoft|bing|amazon)_?ads(?:_mcp)?$/
// Apps whose business is moving money. Anything there that is more than a look waits.
const money =
  /^(?:stripe|paypal|wise|mercury|brex|ramp|coinbase(?:_\w+)?|whop|square|razorpay|paystack|flutterwave|mollie|gocardless|recurly|billsby|alpaca|plaid|cashfree(?:_payments)?|xero|quickbooks|zoho_?(?:billing|books|invoice)|lob|printful|printify|gift_?up|chargebee|paddle|adyen|braintree|lemon_?squeezy|gumroad|venmo|revolut|payoneer|bill(?:_com)?|melio|deel|gusto|remote|rippling|shippo|easypost|shipstation|ebay|uber_?direct|doordash|instacart|binance|kraken|booking|amadeus|expedia|telnyx_billing)(?:_mcp)?$/
// Where a new server, database or cluster starts a bill.
const clouds = /^(?:digital_?ocean|aws|amazon_web_services|google_?cloud|gcp|azure|hetzner|render|supabase|linode|vultr|fly_?io|heroku|railway|neon|planetscale|mongodb_?atlas)(?:_mcp)?$/
const billed = /_(?:CREATE|RUN|LAUNCH|PROVISION|SCALE|RESIZE|UPGRADE)_/
// Where an "order", a "subscription" or a "payment link" is a record about a customer, not a purchase.
const records = /^(?:hubspot|salesforce|highlevel|gohighlevel|pipedrive|zoho_?crm|attio|close|copper|twenty|mailchimp|klaviyo|activecampaign|sendgrid|brevo|convertkit|kit|beehiiv|airtable|notion)(?:_mcp)?$/
// Shops can refund and sell through one open-ended request.
const shops = /^(?:shopify|woocommerce|bigcommerce|squarespace|wix|ecwid|magento)(?:_mcp)?$/
const open = /_(?:GRAPH_?QL|GRAPH_QL|RAW|PROXY|CUSTOM_(?:API_)?(?:REQUEST|CALL)|API_REQUEST|HTTP_REQUEST|EXECUTE_REQUEST)_/
const readers = new Set(
  'GET LIST SEARCH FETCH RETRIEVE READ FIND COUNT LOOKUP QUERY PREVIEW DESCRIBE SHOW VIEW DOWNLOAD CHECK REPORT REPORTS BALANCE BALANCES STATEMENT STATEMENTS SUMMARY HISTORY DETAILS STATUS SHEET'.split(' '),
)
// Words that change something. One of them anywhere and the action is more than a look.
const writers = new Set(
  'CREATE UPDATE DELETE REMOVE ADD SEND CANCEL REPLACE INSERT PUBLISH UPLOAD APPEND UPSERT MOVE SET POST PATCH PUT WRITE EDIT MODIFY ARCHIVE PLACE CONFIRM SUBMIT APPROVE ISSUE VOID CAPTURE EXECUTE RUN START STOP ENABLE DISABLE ASSIGN INVITE SHARE COPY RENAME MERGE CLOSE REPLY FORWARD IMPORT MARK TRASH COMMENT REACT BOOK SCHEDULE RESCHEDULE FOLLOW UNFOLLOW LIKE PIN UNPIN UNSUBSCRIBE DUPLICATE RESTORE REVOKE GRANT CONNECT DISCONNECT LABEL'.split(
    ' ',
  ),
)
// Verbs that spend when they lead the action.
const spenders = new Set('PAY BUY PURCHASE REFUND CHARGE TRANSFER ORDER SUBSCRIBE UPGRADE WITHDRAW DEPOSIT CHECKOUT RENT BID RENEW'.split(' '))
// These spend wherever they stand, unless a way of looking comes right before them (GET_REFUND).
const paying = new Set('PAY BUY PURCHASE REFUND CHARGE CHECKOUT RENT BID'.split(' '))
const closing = new Set('CHECKOUT PURCHASE BUY PAY'.split(' '))
// Whole words of the action name, so SUBSCRIBE_TO_CHANNEL or ORDER_BY never match.
const kind = '(?:(?:INCOMING|LOCAL|TOLL_FREE|MOBILE|NEW|A|AN|BILL|BANK|WIRE|ACH|CARD|INVOICE|VENDOR|BULK|BATCH|PROXY)_)*'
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
  /_(?:RENEW|REGISTER)_(?:\w+_)?DOMAIN_|_DOMAINS?_(?:REGISTER|CREATE|RENEW|PURCHASE)_/,
  /_RENT_(?:\w+_)?NUMBER_|_ADD_FUNDS_|_BID_ON_|_(?:PLACE|CREATE|SUBMIT)_(?:\w+_)?BID_/,
  /_(?:APPROVE|RUN|SUBMIT|PROCESS)_(?:\w+_)?PAYROLL_/,
  /_(?:BOOK|RESERVE)_(?:\w+_)?(?:FLIGHT|FLIGHTS|HOTEL|ROOM|CAR|TRIP|TICKET|TICKETS)_/,
  /_(?:NEW|ADD)_(?:\w+_)?ORDER_|_CREATE_(?:\w+_)?(?:DELIVERY|LABEL|SHIPMENT)_|_RUN_INSTANCES_|_CREATE_(?:\w+_)?SERVER_/,
]
// In a tool for customer records these are entries, not purchases.
const entries = /ORDER|SUBSCRIPTION|PAYMENT_LINK|PAYMENT_|_LABEL_/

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

// An action that only looks: it names a way of looking and no way of changing or spending.
export function reads(app, action) {
  const list = words(app, action)
  if (spenders.has(list[0]) || closing.has(list.at(-1)) || list.some((word) => writers.has(word))) return false
  if (list.some((word, i) => paying.has(word) && !readers.has(list[i - 1]))) return false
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
  // Whop is also where he talks to his students and posts lessons. That moves no money.
  if (/^whop(?:_mcp)?$/.test(slug) && list.some((word) => /^(?:MESSAGE|MESSAGES|CHAT|FORUM|POST|COURSE|COURSES|LESSON|LESSONS|CHAPTER|COMMENT|ANNOUNCEMENT)$/.test(word)) && !list.some((word) => paying.has(word)))
    return false
  if ((money.test(slug) || shops.test(slug)) && open.test(name)) return true
  if (reads(slug, action)) return false
  if (money.test(slug)) return true
  if (clouds.test(slug) && billed.test(name)) return true
  return spending.some((pattern) => pattern.test(name) && !(records.test(slug) && entries.test(pattern.exec(name)[0])))
}
