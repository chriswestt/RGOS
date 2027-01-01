import test from 'node:test'
import assert from 'node:assert/strict'
import { holds, holdsChoice, parseKey, readSum, shownSum } from './web-spend.mjs'
import { parseKey as serviceKey } from '../computer/web.mjs'

const press = (label, url = 'https://example.com/', more = {}) => holds({ label, role: 'button', url, ...more })
const all = (want, cases) => {
  for (const [label, url, more] of cases) assert.equal(press(label, url, more).hold, want, `${JSON.stringify(label)} ${url ?? ''} ${JSON.stringify(more ?? {})}`)
}

test('buttons that spend, as real sites write them', () => {
  all(true, [
    ['Place your order', 'https://www.amazon.com/gp/buy/spc/handlers/display.html'],
    ['Buy Now', 'https://www.amazon.com/dp/B0ABC'],
    ['Buy now with 1-Click', 'https://www.amazon.com/dp/B0ABC'],
    ['Buy it again', 'https://www.amazon.com/gp/css/order-history'],
    ['Pay now', 'https://shop.example.com/checkouts/c/123'],
    ['Complete order', 'https://shop.example.com/checkouts/c/123'],
    ['Subscribe', 'https://checkout.stripe.com/c/pay/cs_1'],
    ['Pay $49.00', 'https://checkout.stripe.com/c/pay/cs_1'],
    ['Complete Purchase', 'https://cart.godaddy.com/go/checkout'],
    ['Confirm Order', 'https://www.namecheap.com/Cart/'],
    ['Place Order', 'https://secure.store.apple.com/shop/checkout'],
    ['Request UberX', 'https://m.uber.com/go/product-selection'],
    ['Purchase', 'https://www.united.com/en/us/book-flight'],
    ['Upgrade to Pro', 'https://www.canva.com/'],
    ['Start free trial', 'https://www.canva.com/pro/'],
    ['Start your 14-day free trial', 'https://www.shopify.com/'],
    ['Try Pro free for 30 days', 'https://www.canva.com/'],
    ['Add to credit balance', 'https://platform.openai.com/settings/organization/billing/overview'],
    ['Buy credits', 'https://console.anthropic.com/settings/billing'],
    ['Create & Buy now', 'https://console.hetzner.cloud/projects/1/servers/create'],
    ['Fund & Activate', 'https://www.upwork.com/nx/wm/offer/1'],
    ['Confirm & Pay', 'https://www.fiverr.com/checkout'],
    ['Send', 'https://www.paypal.com/myaccount/transfer/homepage'],
    ['Send Money', 'https://wise.com/'],
    ['Join for $49/month', 'https://whop.com/some-course/'],
    ['Join', 'https://whop.com/checkout/plan_1'],
    ['Order now', 'https://www.dominos.com/'],
    ['Add funds', 'https://example.com/wallet'],
    ['Top up', 'https://example.com/'],
    ['Top-Up Balance', 'https://example.com/'],
    ['Donate', 'https://example.org/'],
    ['Tip $5', 'https://example.com/'],
    ['Renew', 'https://account.godaddy.com/products'],
    ['Renew now', 'https://ap.www.namecheap.com/domains/list'],
    ['Book and pay', 'https://www.airbnb.com/book/stays/1'],
    ['Complete booking', 'https://www.booking.com/'],
    ['Transfer', 'https://mercury.com/'],
    ['Withdraw', 'https://www.upwork.com/nx/payments/'],
    ['Get Pro for $20/month', 'https://example.com/'],
    ['Place bid', 'https://www.ebay.com/itm/1'],
    ['Pay with PayPal', 'https://example.com/'],
    ['Review and pay', 'https://example.com/invoice/1'],
    ['View and pay invoice', 'https://example.com/invoice/1'],
    ['Make a donation'],
    ['Resume subscription'],
    ['Go Premium'],
    ['1-Click Order'],
    ['Issue refund', 'https://dashboard.stripe.com/payments/pi_1'],
    ['Refund $42.00', 'https://admin.shopify.com/store/x/orders/1'],
    ['Run payroll', 'https://app.gusto.com/'],
    ['Create Droplet', 'https://cloud.digitalocean.com/droplets/new'],
    ['Create server', 'https://console.hetzner.cloud/projects/1'],
    ['Book flight', 'https://www.expedia.com/'],
    ['Register domain', 'https://dash.cloudflare.com/'],
    ['Send', 'https://example.com/bank', { form: 'Send money' }],
  ])
})

test('case, spaces, emoji and arrows change nothing', () => {
  all(true, [
    ['PLACE YOUR ORDER'],
    ['  pay    NOW  '],
    ['🚀 Upgrade to Pro →'],
    ['Buy now »'],
    ['Sub\u200bscribe'],
    ['Place-order ➜'],
    ['💳 Pay €19,99'],
  ])
})

test('looking, filling a cart, stopping a charge and signing in never wait', () => {
  const at = 'https://shop.example.com/checkout'
  all(false, [
    ['View order', at],
    ['Order history', at],
    ['Your Orders', at],
    ['View cart', at],
    ['Billing history', at],
    ['Billing', at],
    ['Download invoice', at],
    ['Pricing', at],
    ['See plans', at],
    ['Add to cart', at, { total: '$42.10' }],
    ['Add to Bag', at],
    ['Apply filters', at],
    ['Search', at],
    ['Apply', at, { total: '$42.10', form: 'Pay now' }],
    ['Cancel subscription', at],
    ['Cancel', at, { form: 'Pay now', total: '$42.10' }],
    ['Remove card', at],
    ['Unsubscribe', at],
    ['Sign in', at],
    ['Log out', at],
    ['Continue with Google', at],
    ['Continue shopping', at, { total: '$42.10' }],
    ['Accept all cookies', at],
    ['Edit', at, { form: 'Place order' }],
    ['Check out our new features', at],
    ['Subscribe to our newsletter', 'https://example.com/'],
    ['Subscribe', 'https://www.youtube.com/@someone'],
    ['Buying guide'],
    ['Best Buy'],
    ['Payments'],
    ['Purchases'],
    ['Upgrade your browser'],
    ['Transfer ownership'],
    ['Withdraw proposal', 'https://www.upwork.com/nx/proposals/1'],
    ['Turn off auto-renew', at],
    ['Send', 'https://mail.google.com/mail/u/0/'],
    ['Publish', 'https://myblog.com/admin/post'],
    ['Next', 'https://www.amazon.com/gp/your-account/order-history'],
    ['Request a demo', 'https://example.com/'],
    ['Send', 'https://www.fiverr.com/orders/FO1'],
    ['Send message', 'https://www.fiverr.com/orders/FO1'],
    ['Create project', 'https://example.com/'],
    ['Refund policy'],
    ['Request refund', 'https://example.com/orders/1'],
    ['Create purchase order'],
    ['Upgrade options'],
    ['Add payment method'],
    ['Book a call'],
  ])
})

test('a plain confirm waits on a money page or beside a total, not elsewhere', () => {
  for (const word of ['Confirm', 'Continue', 'Submit', 'Next', 'I agree', 'Done']) {
    for (const url of [
      'https://example.com/account/billing-address',
      'https://example.com/payment',
      'https://example.com/plans/pro',
      'https://example.com/#/subscription/change',
      'https://billing.example.com/x',
    ])
      assert.equal(press(word, url).hold, true, `${word} ${url}`)
    assert.equal(press(word, 'https://example.com/settings/profile').hold, false, word)
    // Moving through a cart or checkout that shows no total is not spending yet.
    for (const url of ['https://example.com/checkout/step-2', 'https://example.com/cart', 'https://example.com/order/review'])
      assert.equal(press(word, url).hold, /^(?:Confirm|Submit|Done)$/.test(word), `${word} ${url}`)
    assert.equal(press(word, 'https://example.com/login?next=/billing').hold, false, word)
    assert.equal(press(word, 'https://example.com/x', { total: 'Total: $42.10' }).hold, true, word)
    assert.equal(press(word, 'https://example.com/x', { total: '$0.00' }).hold, false, word)
  }
  all(true, [
    ['Confirm subscription'],
    ['Continue to payment', 'https://example.com/checkout', { total: 'Total: $9.00' }],
    ['Submit', 'https://example.com/x', { form: 'Submit order' }],
  ])
  all(false, [['Confirm email subscription'], ['Save changes', 'https://example.com/settings/billing']])
})

test('Enter in a field presses the button of its form', () => {
  const at = 'https://shop.example.com/x'
  const field = (label, form, url = at) => holds({ label, role: 'textbox', form, url }).hold
  assert.equal(field('Card number', 'Pay now'), true)
  assert.equal(field('CVC', 'Continue', 'https://shop.example.com/checkout'), true)
  assert.equal(field('Order number', 'Search'), false)
  assert.equal(field('Buy or sell', 'Search'), false)
  assert.equal(field('Message', '', 'https://shop.example.com/checkout'), false)
  assert.equal(field('Name', 'Save', 'https://shop.example.com/profile'), false)
  // An unnamed button in a paying form.
  assert.equal(press('', at, { form: 'Place order' }).hold, true)
  assert.equal(press('➜', at, { form: 'Place order' }).hold, true)
  // Picking is not paying, unless Enter sends the form from there.
  const pick = { label: 'Subscribe and save', role: 'radio', tag: 'input', type: 'radio', form: 'Place order', url: at }
  assert.equal(holds(pick).hold, false)
  assert.equal(holds({ ...pick, key: 'Enter' }).hold, true)
})

test('ads never wait', () => {
  const total = { total: '$500.00' }
  all(false, [
    ['Publish', 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=1', total],
    ['Confirm', 'https://adsmanager.facebook.com/adsmanager/billing', total],
    ['Set budget', 'https://business.facebook.com/adsmanager/manage/adsets'],
    ['Add funds', 'https://business.facebook.com/billing_hub/accounts/details'],
    ['Publish campaign', 'https://ads.google.com/aw/campaigns/new', total],
    ['Submit payment', 'https://ads.google.com/aw/billing/summary'],
    ['Submit', 'https://ads.tiktok.com/i18n/payment', total],
    ['Buy now', 'https://ads.tiktok.com/creation'],
    ['Confirm', 'https://www.linkedin.com/campaignmanager/accounts/1/billing', total],
    ['Continue', 'https://ads.x.com/manager/billing', total],
    ['Confirm', 'https://ads.reddit.com/billing'],
    ['Confirm', 'https://ui.ads.microsoft.com/campaign/vnext/billing'],
    ['Launch campaign', 'https://advertising.amazon.co.uk/cm/campaigns', total],
    ['Confirm', 'https://whop.com/dashboard/biz_1/ads/', total],
    ['Boost post', 'https://www.facebook.com/mypage', total],
    ['Boost Post', 'https://www.instagram.com/p/abc/'],
    ['Promote', 'https://x.com/me/status/1'],
  ])
})

test('the same companies selling other things still wait', () => {
  all(true, [
    ['Subscribe', 'https://workspace.google.com/signup'],
    ['Place order', 'https://store.google.com/checkout'],
    ['Place Order', 'https://www.meta.com/checkout/'],
    ['Subscribe', 'https://business.facebook.com/meta_verified'],
    ['Buy Premium', 'https://www.linkedin.com/premium/products'],
    ['Upgrade', 'https://x.com/i/premium_sign_up'],
    ['Place your order', 'https://www.amazon.com/checkout'],
    // Looking like an ad manager is not being one.
    ['Pay now', 'https://ads.google.com.evil.example/aw'],
    ['Pay now', 'https://ads.example.com/'],
    ['Pay now', 'https://shop.example.com/checkout?from=/adsmanager'],
  ])
})

test('the card says what would happen, where and how much', () => {
  assert.deepEqual(press('Place your order', 'https://www.amazon.com/gp/buy', { total: 'Order total: $42.10' }), {
    hold: true,
    why: 'This would place an order on amazon.com for $42.10.',
    site: 'amazon.com',
  })
  assert.equal(press('Pay $49.00', 'https://checkout.stripe.com/c/pay').why, 'This would make a payment on checkout.stripe.com for $49.00.')
  assert.match(press('Buy now', 'https://a.com', { total: 'Subtotal $40.00 Total $1,042.10 You save $5' }).why, /for \$1,042\.10\.$/)
  assert.deepEqual(press('Read more', 'https://www.example.com/a'), { hold: false, why: '', site: 'example.com' })
  assert.deepEqual(press('Pay now', 'not a url'), { hold: true, why: 'This would make a payment.', site: '' })
  assert.deepEqual(holds({}), { hold: false, why: '', site: '' })
})

test('known misses: other languages, icons and one-click offers', () => {
  all(false, [
    ['Pagar ahora', 'https://tienda.example.com/x'],
    ['Realizar pedido', 'https://tienda.example.com/x'],
    ['Jetzt kaufen', 'https://laden.example.de/x'],
    ['Zahlungspflichtig bestellen', 'https://laden.example.de/x'],
    ['', 'https://example.com/p/1'],
    ['Yes, add it!', 'https://example.com/special-offer'],
  ])
})

test('a paying frame holds, whatever page it sits in', () => {
  const url = 'https://shop.example.com/product/1'
  assert.equal(press('Continue', url).hold, false)
  const found = press('Continue', url, { frame: 'https://pay.example.net/checkout/payment' })
  assert.deepEqual([found.hold, found.site], [true, 'shop.example.com'])
  assert.equal(press('Continue', 'https://shop.example.com/checkout/payment', { frame: 'https://widgets.example.net/box' }).hold, true)
  assert.equal(press('Submit', 'https://ads.google.com/billing', { frame: 'https://payments.google.com/payments' }).hold, false)
})

test('the words on screen count as much as the label', () => {
  const found = press('Continue', 'https://example.com/', { text: 'Pay $500 now' })
  assert.equal(found.why, 'This would make a payment on example.com for $500.')
  assert.equal(press('Cancel', 'https://example.com/', { text: 'Place order' }).hold, true)
})

test('a page cannot call its pay button a tab, an option or a box', () => {
  for (const role of ['option', 'tab', 'checkbox', 'radio', 'switch', 'textbox', 'menuitemradio'])
    for (const tag of role === 'textbox' ? ['button', 'div'] : ['button', 'div', undefined]) assert.equal(press('Place order', 'https://example.com/', { role, tag }).hold, true, `${role} ${tag}`)
  assert.equal(press('Monthly', 'https://example.com/', { role: 'tab', tag: 'div' }).hold, false)
  assert.equal(press('Buy now', 'https://example.com/', { role: 'checkbox', tag: 'input', type: 'checkbox' }).hold, false)
})

test('the words on a form’s button count, not only its label', () => {
  const field = { label: 'Email', role: 'textbox', tag: 'input', type: 'email', key: 'Enter', form: 'Continue', url: 'https://example.com/account' }
  assert.equal(holds(field).hold, false)
  assert.equal(holds({ ...field, formText: 'Pay $500 now' }).hold, true)
  assert.equal(holdsChoice({ label: 'Plan', form: 'Continue', formText: 'Place order', url: 'https://example.com/' }).hold, true)
})

test('a choice holds only where the form or page pays', () => {
  const at = 'https://shop.example.com/payment'
  assert.equal(holdsChoice({ label: 'Plan', form: 'Place order', url: 'https://example.com/' }).hold, true)
  assert.equal(holdsChoice({ label: 'Quantity', form: '', url: at }).hold, true)
  assert.equal(holdsChoice({ label: 'Quantity', form: '', url: 'https://example.com/', frame: at }).hold, true)
  assert.equal(holdsChoice({ label: 'Country', form: 'Place order', url: at }).hold, false)
  assert.equal(holdsChoice({ label: 'Sort by', form: '', url: 'https://example.com/shoes' }).hold, false)
})

test('going to a checkout is not spending until money shows', () => {
  const cart = 'https://www.saucedemo.com/cart.html'
  const step = 'https://www.saucedemo.com/checkout-step-one.html'
  all(false, [
    ['Checkout', cart],
    ['Check out', 'https://shop.example.com/cart'],
    ['Proceed to checkout', 'https://www.amazon.com/gp/cart/view.html'],
    ['Go to checkout', cart],
    ['Continue to Checkout', 'https://www.fiverr.com/gig/x'],
    ['Continue', step],
    ['Next', step],
    ['Continue to shipping', step],
    ['Continue to payment', step],
    ['Continue', 'https://example.com/x', { form: 'Continue to payment' }],
  ])
  all(true, [
    ['Checkout', cart, { total: 'Total: $32.39' }],
    ['Finish', 'https://www.saucedemo.com/checkout-step-two.html', { total: 'Total: $32.39' }],
    ['Continue', 'https://shop.example.com/checkout/payment'],
    ['Finish order', step],
    ['Pay now', step],
  ])
})

test('big totals are read whole, whatever way they are written', () => {
  for (const [line, value] of [
    ['Total: $2,000.00', 2000],
    ['Total: 1 299,00 $', 1299],
    ['Total: $1 299.00', 1299],
    ['Total: $1\u202f299.00', 1299],
    ["Total: $1'299.00", 1299],
    ['Total: 1.299,00 €', 1299],
    ['Total: 2 000 zł', 2000],
    ['Total: SEK 5000', 5000],
    ['Total: $25k', 25000],
    ['Total: USD 1.5m', 1500000],
    ['Order total (3 items): $12.00', 12],
    ['Qty 1 $29.99', 29.99],
    ['Total: $32.39 USD', 32.39],
  ])
    assert.equal(shownSum({ total: line })?.value, value, line)
  for (const line of ['Total: 5000', 'Total: $10 or €9', 'Total: $1,0,000', 'Total: 3 x $10.00', 'Total: $1 . 299', 'Total: -$5.00']) {
    assert.deepEqual(shownSum({ total: line }), { unreadable: true }, line)
    assert.equal(press('Continue', 'https://example.com/x', { total: line }).hold, true, line)
  }
  assert.equal(readSum('Total: $0.00', true), undefined)
  // More than one amount: the largest is the one to ask about.
  assert.equal(readSum('Total due today $0.00, then $999.00 yearly', true).value, 999)
})

test('a final-sounding word pays on a cart or checkout page even with no total', () => {
  for (const [label, url] of [
    ['Complete checkout', 'https://shop.example/checkout'],
    ['Submit', 'https://shop.example/checkout'],
    ['Book now', 'https://shop.example/checkout'],
    ['Confirm and continue', 'https://shop.example/order/review'],
    ['Finish', 'https://shop.example/cart'],
    ['Reserve', 'https://shop.example/basket'],
    ['Complete booking', 'https://shop.example/x'],
  ])
    assert.equal(press(label, url).hold, true, label)
  for (const label of ['Continue', 'Next', 'Proceed', 'Back', 'Edit', 'Continue to shipping', 'Continue to payment', 'Continue to review', 'Go to checkout', 'Checkout'])
    assert.equal(press(label, 'https://shop.example/checkout').hold, false, label)
  assert.equal(press('Submit', 'https://shop.example/contact').hold, false)
})

test('the tool and the browser service take the same key spellings', () => {
  const held = ['', 'Shift+', 'shift+', 'ShiftLeft+', 'Shift+Shift+', 'Control+', 'ControlLeft+', 'MetaRight+', 'Alt+', 'ControlOrMeta+', 'Ctrl+', 'Cmd+', ' Shift+', 'Shift +']
  const keys = ['Enter', 'enter', 'NumpadEnter', 'Return', '\n', '\r', '\r\n', '\n\n', ' ', 'Space', 'Spacebar', ' Enter', 'Enter ', 'Tab', 'Escape', 'Esc',
    'Backspace', 'Delete', 'Insert', 'F5', 'F12', 'Home', 'ArrowUp', 'a', 'A', '+', '++', 'é', '\t', '\u0001', '\u200b', '\u00a0', '😀', 'KeyC', 'Meta', '']
  for (const modifiers of held)
    for (const key of keys) {
      const spelled = modifiers + key
      const [tool, service] = [parseKey(spelled), serviceKey(spelled)]
      assert.equal(!!tool, !!service, JSON.stringify(spelled))
      if (!tool) continue
      // What the tool sends is taken too, and anything that can press is judged.
      assert.equal(serviceKey(tool.key)?.press, service.press, JSON.stringify(spelled))
      assert(!service.activates || tool.presses, JSON.stringify(spelled))
    }
})

// The reviewer's blocks, with what is really due. Read too high it only asks more.
const blocks = [
['Total: $32.39',32.39],['Order total: $1,299.00',1299],['Total: US$ 1,299.00',1299],['Total: 1,299.00 USD',1299],['Total: 32,39 €',32.39],['Total: 1.299,00 €',1299],['Total: 1 299,00 €',1299],['Total: €1.299,00',1299],['Total: EUR 1.299,00',1299],['Total: £1,299.00',1299],['Total: GBP 45',45],["Total: CHF 1'299.00",1299],['Total: CHF 1’299.–',1299],['Total: Fr. 1\'299.00',1299],['Total: ₹1,23,456',123456],['Total: Rs. 1,23,456',123456],['Total: ¥12,800',12800],['Total: 12,800円',12800],['Total: JPY 12800',12800],['Total: 1 299 zł',1299],['Total: SEK 1 299',1299],['Total: 1.299 kr',1299],['Total: R$ 1.299,00',1299],['Total: from $10',10],['Total: was $50 now $30',30],['Total: 3 x $10.00',30],['Total: $32.39 (incl. $2.40 tax)',32.39],['Total: $32.39/mo',32.39],['Total: -$5.00',0],['Total discount: -$5.00',0],['Total: $10 – $50',50],['Total: $1.2k',1200],['Total: USD 1,299',1299],['Total: $1,299.00 USD',1299],['Total: 1.299,00 EUR',1299],['Order total\n$1,299.00',1299],['Order total: $500.00\nTotal tax: $4.00',500],['Order total: $500.00\nTotal shipping: $5.99',500],['Order total: 500,00 €\nTotal shipping: € 5,99',500],['Total tax: $4.00\nOrder total: 500,00 $',500],['Total savings: $5.00\nOrder total: $500.00',500],['Order total: $500.00\nTotal items: 3',500],['Total: $500.00\nDue today: $1.00',1],
['Total (including estimated taxes, shipping and handling, import duties and any applicable environmental fees for your region): $1,299.00',1299],
['Amount: $1,299.00',1299],['Total: 1,299 dollars',1299],['Total: $ 1 299.00',1299],['Total: $1 . 299',1299],
]

test('no total block is ever read lower than what is due', () => {
  for (const [lines, due] of blocks) {
    const sum = shownSum({ total: lines })
    if (sum && !sum.unreadable) assert(sum.value >= due - 0.001, `${JSON.stringify(lines)} read ${sum.value}`)
  }
  for (const [lines, value] of [
    ['Order total: $500.00\nTotal tax: $4.00', 500],
    ['Order total: $500.00\nTotal shipping: $5.99', 500],
    ['Total: 32,39 €', 32.39],
    ['Total: 1.299,00 €', 1299],
    ['Total: 1 299,00 €', 1299],
    ["Total: Fr. 1'299.00", 1299],
    ['Total: ₹1,29,900', 129900],
    ['Total: Rs. 500', 500],
    ['Total: ¥3,200', 3200],
    ['Total: 3200円', 3200],
    ['Total: JPY 3200', 3200],
    ['Total: 2 000 zł', 2000],
    ['Total: SEK 5000', 5000],
    ['Total: 500 kr', 500],
  ])
    assert.equal(shownSum({ total: lines })?.value, value, lines)
})

test('lines the browser could not read hold the press', () => {
  const page = { totalText: 'Total: 3 x $10.00' }
  assert.deepEqual(shownSum(page), { unreadable: true })
  assert.deepEqual(shownSum({ totalText: 'Total: $30.00' }), { unreadable: true })
  assert.equal(press('Continue', 'https://example.com/x', page).hold, true)
  assert.equal(shownSum({ total: '$30.00', totalText: 'Items $4.00\nTotal: $30.00' }).value, 30)
})

test('savings and parts of the bill are not the total', () => {
  for (const [lines, value] of [
    ['Total savings: $5.00\nOrder total: $500.00', 500],
    ['Line total: $900.00\nOrder total: $500.00', 500],
    ['Total tax: $4.00\nAmount due: $500.00', 500],
    ['Total discount: -$5.00\nTotal: $20.00', 20],
    ['Total tax: $4.00\nTotal shipping: $9.00', 9],
  ])
    assert.equal(shownSum({ total: lines })?.value, value, lines)
})

test('signing in under a paying address is not paying', () => {
  assert.equal(press('Continue', 'https://example.com/billing/login').hold, false)
  assert.equal(press('Submit', 'https://example.com/orders/login').hold, false)
  for (const path of ['billing/signin', 'billing/sign-in', 'pay/auth', 'billing/sso', 'billing/password', 'payment/verify', 'billing/2fa'])
    assert.equal(press('Continue', 'https://example.com/' + path).hold, false, path)
  assert.equal(press('Pay now', 'https://example.com/billing/login').hold, true)
  assert.equal(press('Continue', 'https://example.com/billing/plan').hold, true)
})
