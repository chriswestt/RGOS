import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createBotBrowser } from '../server/bot-browser.mjs'
import * as spend from '../server/web-spend.mjs'
import { addressGate, createTurns, createWeb, createWebServer, findKeys, parseKey, publicAddress, readSum, readTotal } from './web.mjs'

// The real browser, from the packages the web app already has. Without one, those tests are skipped.
let chromium
let missing = false
try {
  ;({ chromium } = await import('../../web/node_modules/playwright-core/index.mjs'))
  await (await chromium.launch({ chromiumSandbox: true })).close()
} catch (error) {
  missing = 'No Chromium here: ' + String(error.message).split('\n')[0]
}

const FAKE_KEY = 'sk_' + 'live_' + 'k9L8'.repeat(8)
const PASSWORD = 'hunter2' + '-correct-horse'

test('addresses on this server or a private network are refused', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254', '100.100.1.1',
    '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe'])
    assert.equal(publicAddress(address), false, address)
  assert.equal(publicAddress('93.184.216.34'), true)
  assert.equal(publicAddress('2606:2800:220:1:248:1893:25c8:1946'), true)

  const names = { 'shop.example.com': ['93.184.216.34'], 'sneaky.example.com': ['93.184.216.34', '10.0.0.5'] }
  const allowed = addressGate({
    lookup: async (host) => {
      if (!names[host]) throw Error('ENOTFOUND')
      return names[host]
    },
  })
  assert.equal(await allowed('https://shop.example.com/cart'), true)
  assert.equal(await allowed('wss://shop.example.com/live'), true)
  for (const url of [
    'https://sneaky.example.com/', 'https://gone.example.com/', 'http://localhost:4317/', 'http://localhost./',
    'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f000001/', 'http://[::1]:4317/',
    'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest/meta-data/', 'http://metadata.google.internal/',
    'http://printer.local/', 'http://router/', 'file:///etc/passwd', 'ftp://shop.example.com/',
    'https://user:pw@shop.example.com/', 'javascript:alert(1)', 'nonsense',
  ])
    assert.equal(await allowed(url), false, url)
})

test('only plain keys are pressed, whatever a chord is called', () => {
  for (const [raw, press] of [
    ['a', 'a'], ['+', '+'], ['Shift+A', 'Shift+A'], ['ShiftLeft++', 'Shift++'], ['\n', 'Enter'], ['\r', 'Enter'], [' ', 'Space'],
    ['enter', 'Enter'], ['NumpadEnter', 'NumpadEnter'], ['Tab', 'Tab'], ['shiftright+tab', 'Shift+Tab'], ['Escape', 'Escape'],
    ['Backspace', 'Backspace'], ['Delete', 'Delete'], ['space', 'Space'], ['ArrowDown', 'ArrowDown'], ['pageup', 'PageUp'],
    ['Home', 'Home'], ['End', 'End'], ['F5', 'F5'],
  ])
    assert.equal(parseKey(raw)?.press, press, JSON.stringify(raw))
  const refused = ['Shift+\n', 'Control+\r', 'Shift+Enter', 'Shift+Space', 'Shift+ ', 'Insert', 'Shift+Insert', 'Shift+Delete',
    'ContextMenu', 'F1', 'F12', 'Copy', 'Paste', 'Cut', 'KeyC', 'Digit1', 'ControlLeft', 'MetaLeft', 'Shift', 'abc', 'a b',
    'Enter Enter', 'Tab+Tab', 'Shift+Shift+a', '', 'constructor', 'return', '\t']
  for (const mod of ['Control', 'ControlLeft', 'ControlRight', 'Meta', 'MetaLeft', 'MetaRight', 'Alt', 'AltLeft', 'AltRight',
    'ControlOrMeta'])
    for (const name of [mod, mod.toLowerCase(), mod.toUpperCase()])
      for (const key of ['a', 'c', 'x', 'v', 'Insert', 'Enter', '\n'])
        refused.push(`${name}+${key}`, `${name}+Shift+${key}`, `Shift+${name}+${key}`)
  for (const raw of refused) assert.equal(parseKey(raw), undefined, JSON.stringify(raw))
})

test('long jumbles count as keys, ids and slugs do not', () => {
  const found = (text) => findKeys(text).map(([start, end]) => text.slice(start, end))
  assert.deepEqual(found(`Your key: ${FAKE_KEY}. Keep it.`), [FAKE_KEY])
  const token = 'Ab3' + 'dE9fGh2J'.repeat(4)
  assert.deepEqual(found(`TOKEN=${token}`), [`TOKEN=${token}`])
  for (const plain of [
    'the-quick-brown-fox-jumps-over-the-lazy-dog-2026', '550e8400-e29b-41d4-a716-446655440000',
    'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd/edit',
    'internationalization and other very long words', 'Order 123456789012345678901234567890123456',
  ])
    assert.deepEqual(found(plain), [], plain)
})

// Total lines as shops write them, and what must be read: a figure, '?' for cannot be
// told (never a smaller figure than is due), or null for none shown.
const TOTALS = [
  ['Total: $32.39', 32.39], ['Order total: $1,299.00', 1299], ['Total: US$ 1,299.00', 1299], ['Total: 1,299.00 USD', 1299],
  ['Total: 32,39 €', 32.39], ['Total: 1.299,00 €', 1299], ['Total: 1 299,00 €', 1299], ['Total: €1.299,00', 1299],
  ['Total: EUR 1.299,00', 1299], ['Total: £1,299.00', 1299], ['Total: GBP 45', 45], ["Total: CHF 1'299.00", 1299],
  ['Total: CHF 1’299.–', 1299], ["Total: Fr. 1'299.00", 1299], ['Total: ₹1,23,456', 123456], ['Total: Rs. 1,23,456', 123456],
  ['Total: ¥12,800', 12800], ['Total: 12,800円', 12800], ['Total: JPY 12800', 12800], ['Total: 1 299 zł', 1299],
  ['Total: SEK 1 299', 1299], ['Total: 1.299 kr', 1299], ['Total: R$ 1.299,00', 1299], ['Total: from $10', 10],
  ['Total: was $50 now $30', 30], ['Total: 3 x $10.00', '?'], ['Total: $32.39 (incl. $2.40 tax)', '?'], ['Total: $32.39/mo', 32.39],
  // A line that only takes money off says nothing certain.
  ['Total: -$5.00', '?'], ['Total discount: -$5.00', null], ['Total: $10 – $50', '?'], ['Total: $1.2k', 1200],
  ['Total: USD 1,299', 1299], ['Total: $1,299.00 USD', 1299], ['Total: 1.299,00 EUR', 1299], ['Order total\n$1,299.00', 1299],
  ['Order total: $500.00\nTotal tax: $4.00', 500], ['Order total: $500.00\nTotal shipping: $5.99', 500],
  ['Order total: 500,00 €\nTotal shipping: € 5,99', 500], ['Total tax: $4.00\nOrder total: 500,00 $', 500],
  ['Total savings: $5.00\nOrder total: $500.00', 500], ['Order total: $500.00\nTotal items: 3', 500],
  // The larger of the two, though only a dollar is due today.
  ['Total: $500.00\nDue today: $1.00', 500],
  ['Total (including estimated taxes, shipping and handling, import duties and any applicable environmental fees for your region): $1,299.00', 1299],
  ['Amount: $1,299.00', 1299], ['Total: 1,299 dollars', '?'], ['Total: $ 1 299.00', 1299], ['Total: $1 . 299', '?'],
]
const readAs = (read) =>
  read.total === undefined ? '?' : read.total === '' ? null : spend.shownSum({ total: read.total }).value

test('the total of a block is its largest amount, or nothing certain', () => {
  assert.equal(TOTALS.length, 48)
  for (const [text, expected] of TOTALS) {
    const lines = text.startsWith('Order total\n') ? [text.replace('\n', ' ')] : text.split('\n')
    assert.equal(readAs(readTotal(lines)), expected, text)
  }
  assert.equal(readTotal(['Total tax: $4.00']).total, 'Total tax: $4.00', 'with only a part shown, it stands')
  const items = (n) => [...Array(n).fill('Line total: $5.00'), 'Order total: $560.00']
  for (const n of [11, 12, 40]) {
    const read = readTotal(items(n))
    assert.equal(read.total, 'Order total: $560.00', n)
    assert.equal(spend.shownSum(read).value, 560, n)
    assert(read.totalText.split('\n').length <= 12)
  }
  const saved = readTotal(['Total savings: $5.00', 'Order total: $500.00'])
  assert.equal(spend.shownSum(saved).value, 500)
  assert.equal(readTotal(['Order total: $500.00', '\u0000cut']).total, undefined, 'a block that was cut')
  assert.equal(readTotal(['Order total: $500.00', 'Total: 400,00 €']).total, undefined, 'two currencies')
  assert.deepEqual(readTotal([]), { total: '' })
})

test('the page reader reads money exactly as the app does', () => {
  for (const [text] of TOTALS)
    for (const line of text.split('\n'))
      for (const isTotal of [true, false])
        assert.deepEqual(readSum(line, isTotal), spend.readSum(line, isTotal), line)
})

test('turns run one at a time, in order, and one that waited too long never runs', async () => {
  const take = createTurns({ turnMs: 400, waitMs: 1000 })
  const ran = []
  const job = (name, ms) => take(async () => {
    const from = performance.now()
    await sleep(ms)
    ran.push({ name, from, to: performance.now() })
    return name
  })
  // Together they take longer than one turn's limit: it counts from each one's own start.
  const names = ['slow', 'a', 'b', 'c', 'd', 'e']
  assert.deepEqual(await Promise.all(names.map((name) => job(name, name === 'slow' ? 300 : 100))), names)
  assert.deepEqual(ran.map((one) => one.name), names)
  ran.slice(1).forEach((one, i) => assert.ok(one.from >= ran[i].to - 1, `${one.name} overlapped ${ran[i].name}`))

  ran.length = 0
  const short = createTurns({ turnMs: 2000, waitMs: 100 })
  const first = short(() => sleep(300))
  let started = false
  await assert.rejects(short(async () => (started = true)), /The browser is busy\. Try again in a moment\./)
  await first
  await sleep(50)
  assert.equal(started, false, 'it does not run late')
  assert.equal(await short(() => 'next'), 'next')
})

describe('in a real browser', { skip: missing }, () => {
  let site, base, third, thirdSite, other, otherUrl, folder, web, uploads, otherHits
  const html = (body, title = 'Test') => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`

  const pages = {
    '/form': () => html(`
      <h1>Sign in</h1>
      <form action="/done" method="get">
        <label>Email <input type="email" name="email"></label>
        <label for="pw">Password</label><input id="pw" type="password" value="${PASSWORD}">
        <label>Plan <select name="plan"><option>Monthly</option><option value="y">Yearly</option></select></label>
        <input type="checkbox" id="news"><label for="news">Send news</label>
        <button>Place order</button>
        <button type="button" disabled>Later</button>
      </form>
      <iframe src="/inner" width="400" height="120"></iframe>
      <a href="/billing">Billing</a>
      <div style="cursor:pointer" onclick="this.textContent='Pressed'">Fancy button</div>
      <button style="display:none">Invisible</button>`, 'Sign in'),
    '/inner': () => html(`<p>Card details</p><input placeholder="Card holder"><button>Pay now</button>`),
    '/done': (url) => html(`<p>Done. ${url.searchParams}</p><a href="/form">Back</a>`, 'Done'),
    '/billing': () => html(`<p>Subtotal $80.00</p><form><p>Order total: $99.00</p><input name="coupon" aria-label="Coupon">
      <div><button type="button">Apply</button></div><input type="submit" value="Confirm"></form>`),
    '/change': () => html(`<button id="b">Continue</button><script>setTimeout(() => { b.textContent = 'Pay $500' }, 1500)</script>`),
    '/key': () => html(`<h1>API keys</h1><p>New key: <code>${FAKE_KEY}</code></p>
      <input aria-label="Secret key" readonly value="${FAKE_KEY}"><button title="${FAKE_KEY}">Copy</button>`),
    '/type': () => html(`<input aria-label="API key" id="k" oninput="o.textContent = 'You typed ' + this.value; document.title = this.value">
      <p id="o"></p><input aria-label="Short" maxlength="50">`),
    '/long': () => html(`<p>${'word '.repeat(6000)}END</p>` + Array.from({ length: 200 }, (_, i) => `<button>B${i + 1}</button> `).join('')),
    '/nameless': () => html(`<a href="/a"><div title="upvote" style="width:10px;height:10px"></div></a>
      <a href="/news"><span style="display:inline-block;width:10px;height:10px"></span></a>
      <a href="/b" title="Home page"><img src="data:," width="10" height="10"></a>
      <a href="/c"><img src="data:," alt="Logo" width="10" height="10"></a>
      <button aria-label="Close" style="width:20px;height:20px"></button>
      <button style="width:20px;height:20px"><svg width="10" height="10"><title>Search</title></svg></button>
      <button style="width:20px;height:20px"></button>
      <a href="#" style="display:inline-block;width:10px;height:10px"></a>
      <input placeholder="Find" name="q"><input name="zip"><a href="/d">Words</a>`),
    '/show': () => html(`<input aria-label="API key" type="text"><input id="p" type="password" aria-label="Password">
      <button onclick="p.type = 'text'">Show password</button>`),
    '/echo': () => html(`<input type="password" aria-label="Password" oninput="o.textContent = this.value; c.value = this.value">
      <h2 id="o" style="font-size:40px"></h2><input aria-label="Copy of it" id="c">`),
    '/mail': () => html(`<textarea aria-label="Message body"></textarea><div contenteditable="true" aria-label="Rich body">x</div>
      <input aria-label="Search" type="search"><input aria-label="Hidden-ish" type="password" style="opacity:0">
      <input aria-label="Plain" type="text"><input aria-label="Real" type="password">`),
    '/frames': () => html(`<iframe src="THIRD/login" width="400" height="60"></iframe>
      <iframe srcdoc="<input type=password aria-label='Srcdoc password'>" width="400" height="60"></iframe>
      <iframe sandbox="allow-same-origin" src="/mail-one" width="400" height="60"></iframe>
      <iframe src="THIRD/ad" width="400" height="60"></iframe>`),
    '/mail-one': () => html(`<input type="password" aria-label="Boxed password">`),
    '/product': () => html(`<h1>Product</h1><iframe src="/checkout/payment" width="400" height="80"></iframe>`),
    '/checkout/payment': () => html(`<button>Continue</button>`),
    '/aria': () => html(`<button aria-label="Continue">Pay $500 now</button>
      <form><input aria-label="Note"><button role="option" aria-label="Next">Place order</button></form>
      <input type="submit" value="Buy it" aria-label="Go">`),
    '/swap': () => html(`<button id="b" aria-label="Continue" onclick="o.textContent = 'CLICKED ' + this.innerText">Next</button>
      <form><input aria-label="Coupon" id="c"><button id="s" aria-label="Apply">Apply</button></form><p id="t">Total: $10.00</p>
      <iframe src="/mail-button" width="300" height="60"></iframe><p id="o"></p>`),
    '/mail-button': () => html(`<button>Inside</button>`),
    '/focus': () => html(`<button autofocus onclick="o.textContent = 'FIRST'">First</button>
      <button id="two" onclick="o.textContent = 'SECOND'">Second</button><input aria-label="Box"><p id="o"></p>`),
    '/totals': (url) => html(`<div>${TOTALS[url.searchParams.get('n')][0].split('\n').map((l) => `<p>${l}</p>`).join('')}
      <button>Place order</button></div>`),
    '/order-rows': (url) => html(`<div><ul>${'<li>Line total: $5.00</li>'.repeat(Number(url.searchParams.get('n')))}</ul><p>Order total: $560.00</p><button>Place order</button></div>`),
    '/itemonly': () => html(`<div><div><p>Item total: $10.00</p><button>Place order</button></div><aside>Order total: $500.00</aside></div>`),
    '/countdown': () => html(`<div><p id=t>Total: $32.39 (held for 09:59)</p><button>Place order</button><p id=o></p></div><script>let n=59;setInterval(()=>t.textContent='Total: $32.39 (held for 09:'+(--n+'').padStart(2,'0')+')',50);document.querySelector('button').onclick=()=>o.textContent='Order is in'</script>`),
    '/nested': () => html(`<main><p>Order total: $500.00</p><div><p>Total shipping: $5.99</p><button>Place order</button></div></main>`),
    '/slow': () => html(`<form method="post" action="/charge"><button>Place order</button><input aria-label="Gift note"></form>
      <form method="post" action="/charge" enctype="multipart/form-data">
        <input type="file" aria-label="Receipt" onchange="this.form.submit()"></form>
      <form method="post" action="/charge"><button>Get invoice</button></form>
      <button disabled>Sold out</button>
      <div style="position:relative"><button>Covered</button><div style="position:absolute;inset:0;background:#fff"></div></div>`),
    // A one-page shop: the three usual ways a press moves it on, none of them at once.
    '/app': () => html(`<div id="app"></div><script>
      const show = (name) => { app.innerHTML = '<h1>' + name + ' page</h1>' + views[name] }
      const go = (name) => { history.pushState({}, '', '/app-' + name); show(name) }
      const views = {
        start: '<a onclick="setTimeout(go, 700, &quot;cart&quot;)" style="cursor:pointer">Cart</a>',
        cart: '<button onclick="fetch(&quot;/slow-data&quot;).then(() => go(&quot;step&quot;))">Checkout</button>',
        step: '<form onsubmit="event.preventDefault(); setTimeout(go, 200, &quot;last&quot;)"><input aria-label="Zip"><button>Continue</button></form>',
        last: '<button onclick="setTimeout(() => location.assign(&quot;/done?ok=1&quot;), 600)">Finish</button>',
      }
      show('start')
    </script>`),
    '/big': () => html(`<a href="/endless">Get it</a>`),
    '/popup': () => html(`<a href="/inner" target="_blank">Open card form</a>`),
    '/cookie': () => html(`<p id="o"></p><script>o.textContent = 'seen ' + document.cookie;
      document.cookie = 'visit=yes; max-age=1000'; document.cookie = 'session=on'</script>`),
    '/slow-count': () => html(`<button onclick="this.textContent = Number(this.dataset.n = 1 + Number(this.dataset.n || 0))">0</button>`),
    '/confirm': () => html(`<button onclick="o.textContent = confirm('Delete this draft?') ? 'deleted' : 'kept'">Delete</button>
      <button onclick="o.textContent = confirm('Pay $40 now?') ? 'paid' : 'not paid'">Continue</button><p id="o"></p>`),
    '/files': () => html(`<input type="file" aria-label="Receipt" onchange="this.files[0].text().then(t => o.textContent = this.files[0].name + ': ' + t)">
      <button onclick="f.click()">Attach</button><input type="file" id="f" style="display:none" onchange="o.textContent = 'attached ' + this.files[0].name">
      <a href="/report">Get report</a><button>Nothing</button><p id="o"></p>`),
  }

  before(async () => {
    otherHits = []
    other = createServer((req, res) => {
      otherHits.push(req.url)
      res.setHeader('Content-Type', 'text/html').end('INSIDE THE PRIVATE NETWORK')
    })
    other.listen(0, '127.0.0.1')
    await once(other, 'listening')
    otherUrl = `http://127.0.0.1:${other.address().port}/`
    site = createServer((req, res) => {
      const url = new URL(req.url, 'http://x')
      if (req.method === 'POST') {
        charges++
        const answer = setTimeout(() => res.end(html('paid')), 5000)
        return res.once('close', () => clearTimeout(answer))
      }
      if (url.pathname === '/slow-data') return void setTimeout(() => res.end('{}'), 1200)
      if (url.pathname === '/endless') {
        res.writeHead(200, { 'Content-Disposition': 'attachment; filename="big.bin"' })
        const chunk = Buffer.alloc(64 * 1024)
        const pump = setInterval(() => res.write(chunk), 2)
        return res.once('close', () => {
          clearInterval(pump)
          endlessStopped++
        })
      }
      if (url.pathname === '/report')
        return res.writeHead(200, { 'Content-Disposition': 'attachment; filename="report.csv"' }).end('a,b\n1,2\n')
      if (url.pathname === '/redirect') return res.writeHead(302, { Location: otherUrl + 'secret' }).end()
      if (url.pathname === '/embeds')
        return res.setHeader('Content-Type', 'text/html').end(html(`<p>hello</p><img src="${otherUrl}img"><iframe src="${otherUrl}frame"></iframe>
          <a href="${otherUrl}link">inside</a><a href="/redirect">bounce</a>`))
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      if (url.pathname === '/agent')
        return res.end(html(`<p>header ${req.headers['user-agent']}</p><p id="o"></p>
          <script>o.textContent = 'script ' + navigator.userAgent + ' webdriver ' + navigator.webdriver</script>`))
      res.end((pages[url.pathname]?.(url) ?? html('nothing here')).replaceAll('THIRD', third))
    })
    site.listen(0, '127.0.0.1')
    await once(site, 'listening')
    base = `http://127.0.0.1:${site.address().port}`
    // Another public site, as far as the browser can tell.
    thirdSite = createServer((req, res) => res.setHeader('Content-Type', 'text/html').end(
      req.url === '/ad'
        ? html(`<script>location = 'data:text/html,<input type=password aria-label=Password>'</script>`)
        : html(`<input type="password" aria-label="Their password">`)))
    thirdSite.listen(0, '127.0.0.1')
    await once(thirdSite, 'listening')
    third = `http://127.0.0.1:${thirdSite.address().port}`
    folder = await mkdtemp(join(tmpdir(), 'wb-'))
    web = make({ chromium: watched })
  })

  after(async () => {
    await web?.close()
    for (const server of [site, thirdSite, other, uploads]) {
      server?.closeAllConnections()
      server?.close()
    }
    await rm(folder, { recursive: true, force: true })
  })

  let shared // the context of `web`, to change a page the way its own scripts would
  const tweak = async (script) => {
    const page = shared.pages().findLast((one) => one.url().startsWith(base))
    await page.evaluate(script)
  }
  const watched = {
    launch: (options) => chromium.launch(options),
    launchPersistentContext: async (...args) => (shared = await chromium.launchPersistentContext(...args)),
  }
  let profiles = 0
  let endlessStopped = 0
  let charges = 0
  const make = (options) => {
    const dir = join(folder, 'p' + ++profiles)
    return createWeb({
      chromium, profile: join(dir, 'profile'), downloads: join(dir, 'downloads'),
      gate: addressGate({ exempt: [new URL(base).host, new URL(third).host] }),
      plainHttp: [new URL(base).host, new URL(third).host], actionMs: 2500, loadMs: 4000, ...options,
    })
  }

  const refOf = (page, part) => {
    const line = page.items.find((item) => item.includes(part))
    assert.ok(line, `no item with ${part} in\n${page.items.join('\n')}`)
    return /^\[(e\d+)\]/.exec(line)[1]
  }
  const numbers = (page) => page.items.map((item) => Number(/^\[e(\d+)\]/.exec(item)[1]))

  test('lists what can be acted on, in page order, frames included', async () => {
    const page = await web.open('ana', base + '/form')
    assert.equal(page.title, 'Sign in')
    assert.equal(page.url, base + '/form')
    assert.match(page.text, /Sign in[\s\S]*\[inside a frame\]\nCard details/)
    assert.deepEqual(page.items.map((item) => item.replace(/^\[e\d+\] /, '')), [
      'textbox "Email"',
      'password "Password"',
      'list "Plan" = "Monthly" (options: Monthly | Yearly)',
      'checkbox "Send news"',
      'button "Place order"',
      'button "Later" (disabled)',
      'textbox "Card holder"',
      'button "Pay now"',
      'link "Billing"',
      'clickable "Fancy button"',
    ])
    assert.deepEqual(numbers(page), numbers(page).map((_, i) => numbers(page)[0] + i))
    assert.ok(!JSON.stringify(page).includes(PASSWORD))
    assert.equal(page.more, false)
  })

  test('a link or button with no words is named by what it has, or left out', async () => {
    const page = await web.open('nia', base + '/nameless')
    assert.deepEqual(page.items.map((item) => item.replace(/^\[e\d+\] /, '')), [
      'link "upvote"',
      'link "/news"',
      'link "Home page"',
      'link "Logo"',
      'button "Close"',
      'button "Search"',
      'textbox "Find"',
      'textbox "zip"',
      'link "Words"',
    ])
  })

  test('the browser calls itself Chrome, with its real version, and does not hide that it is automated', async () => {
    const page = await web.open('nia', base + '/agent')
    const probe = await chromium.launch({ chromiumSandbox: true })
    const own = await (await probe.newPage()).evaluate(() => navigator.userAgent)
    await probe.close()
    assert.match(own, /HeadlessChrome\/\d/)
    const expected = own.replace('HeadlessChrome', 'Chrome')
    assert.ok(page.text.includes('header ' + expected), page.text)
    assert.ok(page.text.includes('script ' + expected + ' webdriver true'), page.text)
    assert.doesNotMatch(page.text, /HeadlessChrome\//)
  })

  test('types, chooses, ticks and clicks, then shows the new page', async () => {
    let page = await web.look('ana')
    page = await web.act('ana', { do: 'type', ref: refOf(page, '"Email"'), value: 'me@example.com' })
    page = await web.act('ana', { do: 'choose', ref: refOf(page, '"Plan"'), option: 'yearly' })
    page = await web.act('ana', { do: 'click', ref: refOf(page, '"Send news"') })
    assert.match(page.items.join('\n'), /"Email" = "me@example.com"[\s\S]*"Plan" = "Yearly"[\s\S]*"Send news" \(checked\)/)
    page = await web.act('ana', { do: 'type', ref: refOf(page, '"Card holder"'), value: 'A Person' })
    assert.match(page.items.join('\n'), /"Card holder" = "A Person"/)
    await assert.rejects(web.act('ana', { do: 'choose', ref: refOf(page, '"Plan"'), option: 'Weekly' }), /no such choice/)
    await assert.rejects(web.act('ana', { do: 'click', ref: refOf(page, '"Later"') }), /could not be clicked/)
    page = await web.act('ana', { do: 'click', ref: refOf(page, 'Place order') })
    assert.equal(page.title, 'Done')
    assert.match(page.text, /email=me%40example.com&plan=y/)
  })

  test('says what a click or a key would press', async () => {
    const page = await web.open('ana', base + '/billing')
    const apply = await web.about('ana', { ref: refOf(page, 'Apply') })
    assert.deepEqual(apply, {
      label: 'Apply', role: 'button', tag: 'button', type: 'button', form: 'Confirm', url: base + '/billing',
      total: 'Order total: $99.00', totalText: 'Order total: $99.00',
    })
    // Enter in the coupon box presses the form's button.
    const enter = await web.about('ana', { ref: refOf(page, 'Coupon'), key: 'Enter' })
    assert.equal(enter.label, 'Confirm')
    await web.act('ana', { do: 'click', ref: refOf(page, 'Coupon') })
    assert.equal((await web.about('ana', { key: 'Enter' })).label, 'Confirm')
    // And inside a frame, from where the cursor is.
    const form = await web.open('ana', base + '/form')
    await web.act('ana', { do: 'click', ref: refOf(form, 'Card holder') })
    assert.equal((await web.about('ana', { key: 'Enter' })).label, 'Card holder')
  })

  test('an old ref is refused: new page, new look, or a button that changed its words', async () => {
    const first = await web.open('ana', base + '/form')
    const old = refOf(first, 'Billing')
    await web.act('ana', { do: 'click', ref: old })
    await assert.rejects(web.act('ana', { do: 'click', ref: old }), /The page changed\. Look again\./)
    const form = await web.open('ana', base + '/form')
    const again = await web.look('ana')
    await assert.rejects(web.act('ana', { do: 'click', ref: refOf(form, 'Billing') }), /Look again/)
    assert.notEqual(refOf(form, 'Billing'), refOf(again, 'Billing'))
    await assert.rejects(web.about('ana', { ref: 'e99999' }), /Look again/)

    const change = await web.open('ana', base + '/change')
    const button = refOf(change, 'Continue')
    await sleep(1600)
    await assert.rejects(web.act('ana', { do: 'click', ref: button }), /Look again/)
  })

  test('a long page comes in slices', async () => {
    const first = await web.open('ana', base + '/long')
    assert.equal(first.items.length, 150)
    assert.ok(first.text.length <= 12_000 && first.text.endsWith('word'))
    assert.equal(first.more, true)
    const next = await web.look('ana', { more: true })
    assert.equal(next.items.length, 50)
    assert.ok(next.text.length <= 12_000 && next.text.length > 0)
    const third = await web.look('ana', { more: true })
    assert.match(third.text, /END/)
    assert.equal(third.more, false)
    await assert.rejects(web.look('ana', { more: true }), /no more/)
    // A ref from the first slice still works after reading on.
    await web.act('ana', { do: 'click', ref: refOf(first, '"B1"') })
  })

  test('keys on a page are masked, and read only by save-key', async () => {
    const page = await web.open('ana', base + '/key')
    assert.ok(!JSON.stringify(page).includes(FAKE_KEY), JSON.stringify(page))
    const ref = /use save_key with (e\d+)/.exec(page.text)[1]
    assert.match(page.items.join('\n'), new RegExp(`\\[${ref}\\] text \\[a key on the page: use save_key with ${ref}\\]`))
    assert.match(page.items.join('\n'), /textbox "Secret key" = "\[a key on the page/)
    assert.deepEqual(await web.key('ana', { ref }), { value: FAKE_KEY })
    assert.deepEqual(await web.key('ana', { ref: refOf(page, 'Secret key') }), { value: FAKE_KEY })
    assert.ok(!JSON.stringify(await web.about('ana', { ref: refOf(page, 'Copy') })).includes(FAKE_KEY))
    const picture = Buffer.from((await web.shot('ana')).base64, 'base64')
    assert.equal(picture.subarray(1, 4).toString(), 'PNG')
    // The blur is taken off again.
    assert.deepEqual((await web.look('ana')).items.map((i) => i.replace(/e\d+/g, '')), page.items.map((i) => i.replace(/e\d+/g, '')))
  })

  test('a yes-or-no box is answered, but never yes to money', async () => {
    let page = await web.open('ana', base + '/confirm')
    page = await web.act('ana', { do: 'click', ref: refOf(page, 'Delete') })
    assert.match(page.text, /The page asked: "Delete this draft\?" \(answered OK\)[\s\S]*deleted/)
    page = await web.act('ana', { do: 'click', ref: refOf(page, 'Continue') })
    assert.match(page.text, /Pay \$40 now\?" \(answered Cancel\)[\s\S]*not paid/)
  })

  test('private addresses are refused, also behind a redirect, a frame or a link', async () => {
    await assert.rejects(web.open('ana', otherUrl), /not allowed/)
    await assert.rejects(web.open('ana', 'http://169.254.169.254/latest/'), /not allowed/)
    await assert.rejects(web.open('ana', 'file:///etc/passwd'), /not allowed/)
    assert.deepEqual(otherHits, [])
    const page = await web.open('ana', base + '/embeds')
    assert.ok(!page.text.includes('INSIDE THE PRIVATE'))
    assert.deepEqual(otherHits, [], 'frames and pictures never reach it')
    await assert.rejects(web.act('ana', { do: 'click', ref: refOf(page, '"inside"') }), /not allowed/)
    assert.deepEqual(otherHits, [])
    // A redirect has already been followed when the app hears of it: the page is never read.
    // On the server the unit's network rules stop the request itself.
    await assert.rejects(web.open('ana', base + '/redirect'), /not allowed/)
    const after = await web.look('ana')
    assert.ok(!JSON.stringify(after).includes('INSIDE THE PRIVATE'))
    const again = await web.open('ana', base + '/embeds')
    await assert.rejects(web.act('ana', { do: 'click', ref: refOf(again, 'bounce') }), /not allowed/)
    assert.ok(!JSON.stringify(await web.look('ana')).includes('INSIDE THE PRIVATE'))
  })

  test('each bot has its own tab, calls on it wait their turn, and four tabs is the most', async () => {
    const own = make()
    try {
      await assert.rejects(own.look('ana'), /No page is open/)
      const opening = own.open('ana', base + '/slow-count')
      const looking = own.look('ana') // Asked before the page is there: waits for it.
      const ana = await opening
      assert.equal((await looking).url, ana.url)
      await own.open('ben', base + '/form')
      assert.equal((await own.look('ana')).url, base + '/slow-count', 'the other bot did not move it')
      const ref = refOf(await own.look('ana'), '"0"')
      // The second click uses a ref the first one made old: it ran after, not beside.
      const both = await Promise.allSettled([
        own.act('ana', { do: 'click', ref }),
        own.act('ana', { do: 'click', ref }),
      ])
      assert.deepEqual(both.map((one) => one.status), ['fulfilled', 'rejected'])
      // A call the app has given up on does nothing.
      await assert.rejects(own.open('ana', base + '/form', AbortSignal.abort()), /cancelled/)
      assert.equal((await own.look('ana')).url, base + '/slow-count')

      await own.open('cal', base + '/form')
      await own.open('dee', base + '/form')
      await own.look('ben')
      await own.open('eve', base + '/form')
      assert.equal((await own.health()).tabs, 4)
      // ana was idle longest.
      await assert.rejects(own.look('ana'), /No page is open/)
      await own.look('ben')
      await Promise.all(['f', 'g', 'h', 'i', 'j'].map((bot) => own.open(bot, base + '/form').catch((error) => error)))
      assert.ok((await own.health()).tabs <= 4)
    } finally {
      await own.close()
    }
  })

  test('a new window becomes that bot\u2019s tab', async () => {
    const page = await web.open('ana', base + '/popup')
    const next = await web.act('ana', { do: 'click', ref: refOf(page, 'Open card form') })
    assert.equal(next.url, base + '/inner')
    assert.match(next.items.join('\n'), /Pay now/)
  })

  test('an idle tab closes, the browser after it, and the sign-in stays', async () => {
    let closed = 0
    const counted = {
      launch: (options) => chromium.launch(options),
      launchPersistentContext: async (...args) => {
        const context = await chromium.launchPersistentContext(...args)
        context.once('close', () => closed++)
        return context
      },
    }
    const own = make({ chromium: counted, idleMs: 300 })
    try {
      assert.match((await own.open('ana', base + '/cookie')).text, /seen\s*$/)
      await sleep(1500)
      assert.equal(closed, 1)
      await assert.rejects(own.look('ana'), /No page is open/)
      // Both the dated cookie and the one Chromium would have dropped.
      assert.match((await own.open('ana', base + '/cookie')).text, /seen (?=.*visit=yes)(?=.*session=on)/)
    } finally {
      await own.close()
    }
  })

  test('a call that takes too long is given up with a plain sentence', async () => {
    const hangs = { launchPersistentContext: () => new Promise(() => {}) }
    const own = make({ chromium: hangs, callMs: 200 })
    await assert.rejects(own.open('ana', base + '/form'), /took too long/)
  })

  const type = (bot, page, part, kind, value = PASSWORD, own = web, origin = base) =>
    own.act(bot, { do: 'type', ref: refOf(page, part), value, secret: true, kind, origin })

  // The picture, with what the browser was told to paint over.
  async function pictured(own, bot) {
    const png = Buffer.from((await own.shot(bot)).base64, 'base64')
    assert.equal(png.subarray(1, 4).toString(), 'PNG')
    return { png }
  }
  // How many pixels of a screenshot are the mask's black, judged by the browser itself.
  async function black(png) {
    const viewer = await chromium.launch({ chromiumSandbox: true })
    try {
      return await (await viewer.newPage()).evaluate(async (base64) => {
        const image = new Image()
        image.src = 'data:image/png;base64,' + base64
        await image.decode()
        const canvas = new OffscreenCanvas(image.width, image.height)
        const draw = canvas.getContext('2d')
        draw.drawImage(image, 0, 0)
        const { data } = draw.getImageData(0, 0, image.width, image.height)
        let count = 0
        for (let i = 0; i < data.length; i += 4) if (!data[i] && !data[i + 1] && !data[i + 2]) count++
        return count
      }, png.toString('base64'))
    } finally {
      await viewer.close()
    }
  }

  test('a typed value is painted over in a screenshot, whatever the page does with its box', async () => {
    const value = 'zebra-' + 'battery'
    let page = await web.open('sam', base + '/show')
    const bare = await black((await pictured(web, 'sam')).png)
    page = await type('sam', page, '"API key"', 'env', value)
    const typedOnly = await black((await pictured(web, 'sam')).png)
    assert.ok(typedOnly > bare + 2000, `the text box is covered: ${bare} ${typedOnly}`)
    page = await type('sam', page, '"Password"', 'login', value)
    page = await web.act('sam', { do: 'click', ref: refOf(page, 'Show password') })
    assert.ok(!JSON.stringify(page).includes(value))
    const shown = await black((await pictured(web, 'sam')).png)
    // The password box was covered while it showed dots, and still is as plain text.
    assert.equal(shown, typedOnly)
    // The page is put back as it was.
    assert.deepEqual((await web.look('sam')).items.map((i) => i.replace(/e\d+/, '')), page.items.map((i) => i.replace(/e\d+/, '')))

    const echo = await web.open('sam', base + '/echo')
    const before = await black((await pictured(web, 'sam')).png)
    await type('sam', echo, '"Password"', 'login', value)
    const after = await black((await pictured(web, 'sam')).png)
    assert.ok(after > before + 15_000, `the heading and the copy are covered: ${before} ${after}`)
  })

  test('a login password goes into a password box only, a saved value into a text box at most', async () => {
    const page = await web.open('sam', base + '/mail')
    for (const part of ['Message body', 'Rich body', 'Search', '"Plain"', 'Hidden-ish'])
      if (page.items.some((item) => item.includes(part)))
        await assert.rejects(type('sam', page, part, 'login'), /can only go into a password box/, part)
    for (const part of ['Message body', 'Rich body', 'Search'])
      await assert.rejects(type('sam', page, part, 'env'), /can only go into a text box or a password box/, part)
    assert.doesNotMatch((await web.look('sam')).items.join('\n'), /saved value/)
    let now = await web.look('sam')
    now = await type('sam', now, '"Plain"', 'env')
    await type('sam', now, '"Real"', 'login')
  })

  test('no frame but the site\u2019s own gets a saved value', async () => {
    await web.open('sam', base + '/frames')
    await sleep(800)
    const page = await web.look('sam')
    // Its own address and origin, not the page around it.
    assert.deepEqual(await web.where('sam', { ref: refOf(page, 'Their password') }), { url: third + '/login', origin: third })
    await assert.rejects(type('sam', page, 'Their password', 'login'), /its own site/)
    for (const part of ['Srcdoc password', 'Boxed password', 'textbox "Password"', 'password "Password"']) {
      if (!page.items.some((item) => item.includes(part))) continue
      await assert.rejects(web.where('sam', { ref: refOf(page, part) }), /its own site/, part)
      await assert.rejects(type('sam', page, part, 'login'), /its own site/, part)
    }
    assert.ok(page.items.some((item) => item.includes('password "Password"')), 'the data: frame was there to try')
    // Without https, and with no leave given for the test server, nothing is typed at all.
    const strict = make({ plainHttp: [] })
    try {
      const mail = await strict.open('sam', base + '/mail')
      await assert.rejects(strict.where('sam', { ref: refOf(mail, '"Real"') }), /secure \(https\)/)
      await assert.rejects(type('sam', mail, '"Real"', 'login', PASSWORD, strict), /secure \(https\)/)
    } finally {
      await strict.close()
    }
  })

  test('a password or typed value can never be saved as a key, or copied out', async () => {
    const value = 'aB3dE5gH7jK9mN1pQ3rS5tU7vW9' + '!x'
    let page = await web.open('sam', base + '/show')
    await assert.rejects(web.key('sam', { ref: refOf(page, '"Password"') }), /cannot be saved/)
    page = await type('sam', page, '"Password"', 'login', value)
    await assert.rejects(web.key('sam', { ref: refOf(page, '"Password"') }), /cannot be saved/)
    page = await web.act('sam', { do: 'click', ref: refOf(page, 'Show password') })
    await assert.rejects(web.key('sam', { ref: refOf(page, '"Password"') }), /cannot be saved/)
    page = await type('sam', page, '"API key"', 'env', value)
    await assert.rejects(web.key('sam', { ref: refOf(page, '"API key"') }), /cannot be saved/)
    const echo = await web.open('sam', base + '/echo')
    const after = await type('sam', echo, '"Password"', 'login', value)
    for (const part of ['Copy of it']) await assert.rejects(web.key('sam', { ref: refOf(after, part) }), /cannot be saved/)
  })

  test('a login password cannot be copied, pasted, added to or nibbled at', async () => {
    let page = await web.open('sam', base + '/show')
    page = await type('sam', page, '"Password"', 'login')
    page = await web.act('sam', { do: 'click', ref: refOf(page, 'Show password') })
    page = await web.act('sam', { do: 'click', ref: refOf(page, 'textbox "Password"') })
    for (const key of ['MetaLeft+a', 'MetaLeft+c', 'ControlLeft+c', 'ControlRight+x', 'metaright+v', 'Shift+\n', 'Control+\r'])
      await assert.rejects(web.act('sam', { do: 'press', key }), /That key is not available/, JSON.stringify(key))
    for (const key of ['z', 'Backspace', 'Delete', ' '])
      await assert.rejects(web.act('sam', { do: 'press', key }), /holds a saved value/, JSON.stringify(key))
    // Focused on the secret box, nothing plain goes anywhere; nor into the box itself.
    await assert.rejects(web.act('sam', { do: 'type', ref: refOf(page, '"API key"'), value: 'x' }), /holds a saved value/)
    await web.act('sam', { do: 'press', key: 'Tab' })
    page = await web.look('sam')
    await assert.rejects(web.act('sam', { do: 'type', ref: refOf(page, '"Password"'), value: 'x' }), /holds a saved value/)
    await web.act('sam', { do: 'type', ref: refOf(page, '"API key"'), value: 'ordinary words' })
  })

  test('a control relabelled after it was listed is not pressed', async () => {
    for (const [change, ...controls] of [
      ["b.textContent = 'Pay $500'", '"Continue"'],
      ["s.textContent = 'Pay $500'", '"Coupon"', '"Apply"'],
      ["s.setAttribute('aria-label', 'Buy')", '"Coupon"', '"Apply"'],
      ["t.textContent = 'Total: $900.00'", '"Continue"', '"Coupon"', '"Inside"'],
      ["history.pushState(0, '', '#checkout')", '"Continue"'],
    ]) {
      const page = await web.open('sam', base + '/swap')
      await tweak(change)
      for (const control of controls)
        await assert.rejects(web.act('sam', { do: 'click', ref: refOf(page, control) }), /The page changed/, change + control)
      assert.doesNotMatch((await web.look('sam')).text, /CLICKED/)
    }
  })

  test('a key presses only the element it was judged for', async () => {
    const pressed = async () => (await web.look('sam')).text.match(/FIRST|SECOND/)?.[0]
    await web.open('sam', base + '/focus')
    // Never judged at all.
    await assert.rejects(web.act('sam', { do: 'press', key: 'Enter' }), /The page changed/)
    let judged = await web.about('sam', { key: 'Enter' })
    assert.equal(judged.label, 'First')
    assert.match(judged.token, /^[0-9a-f-]{36}$/)
    await tweak('two.focus()')
    await assert.rejects(web.act('sam', { do: 'press', key: 'Enter' }), /The page changed/)
    judged = await web.about('sam', { key: ' ' })
    await tweak("two.textContent = 'Pay $500'")
    await assert.rejects(web.act('sam', { do: 'press', key: 'Space' }), /The page changed/)
    const old = await web.about('sam', { key: 'Enter' })
    await web.about('sam', { key: 'Enter' })
    await assert.rejects(web.act('sam', { do: 'press', key: 'Enter', token: old.token }), /The page changed/)
    assert.equal(await pressed(), undefined)
    const { token } = await web.about('sam', { key: 'Enter' })
    await web.act('sam', { do: 'press', key: '\n', token })
    assert.equal(await pressed(), 'SECOND')
    // One judgement, one press.
    await assert.rejects(web.act('sam', { do: 'press', key: 'Enter', token }), /The page changed/)
  })

  test('the total on the page is read from its own lines, largest first', async () => {
    for (const n of [0, 4, 6, 25, 36, 38, 40, 41, 43, 47]) {
      const page = await web.open('sam', base + '/totals?n=' + n)
      const said = await web.about('sam', { ref: refOf(page, 'Place order') })
      assert.equal(readAs(said), TOTALS[n][1], TOTALS[n][0] + ' ' + JSON.stringify(said))
      assert.ok(said.totalText.includes(TOTALS[n][0].split('\n')[0].slice(0, 20)))
    }
    const nested = await web.open('sam', base + '/nested')
    const said = await web.about('sam', { ref: refOf(nested, 'Place order') })
    assert.deepEqual([said.total, said.totalText], ['Order total: $500.00', 'Order total: $500.00\nTotal shipping: $5.99'])
  })

  test('a long order, an item total and a countdown are read and pressed as they are', async () => {
    for (const path of ['/order-rows?n=12', '/order-rows?n=40', '/itemonly']) {
      const page = await web.open('sam', base + path)
      const said = await web.about('sam', { ref: refOf(page, 'Place order') })
      assert.equal(spend.shownSum(said).value, path === '/itemonly' ? 500 : 560, path)
    }
    const page = await web.open('sam', base + '/countdown')
    const ref = refOf(page, 'Place order')
    await new Promise((done) => setTimeout(done, 200))
    await web.about('sam', { ref })
    await new Promise((done) => setTimeout(done, 200))
    assert.match((await web.act('sam', { do: 'click', ref })).text, /Order is in/)
  })

  test('a failed press says for certain whether anything was pressed', async () => {
    const own = make({ actionMs: 1500 })
    const failure = async (bot, move) =>
      own.act(bot, move).then(
        () => assert.fail('it went through'),
        (error) => [error.message, error.untouched === true],
      )
    const fresh = async () => {
      charges = 0
      return own.open('sam', base + '/slow')
    }
    const sent = /^The press was sent, but the page has not answered yet\. Look again before pressing anything\./
    try {
      let page = await fresh()
      for (const part of ['Sold out', 'Covered']) {
        const [message, untouched] = await failure('sam', { do: 'click', ref: refOf(page, part) })
        assert.match(message, /could not be clicked/)
        assert.equal(untouched, true, part)
      }
      for (const move of [{ do: 'click', ref: 'e999999' }, { do: 'press', key: 'Enter' }, { do: 'press', key: 'Control+a' }])
        assert.equal((await failure('sam', move))[1], true, JSON.stringify(move))
      assert.equal(charges, 0)

      const moves = [
        (page) => ({ do: 'click', ref: refOf(page, 'Place order') }),
        (page) => ({ do: 'upload', ref: refOf(page, '"Receipt"'), name: 'a.txt', base64: 'aGk=' }),
        (page) => ({ do: 'download', ref: refOf(page, 'Get invoice') }),
      ]
      for (const move of moves) {
        page = await fresh()
        const the = move(page)
        const result = await own.act('sam', the).then(
          () => undefined,
          (error) => error,
        )
        assert.equal(charges, 1, the.do)
        // An upload may return before the page it sent has answered: then there is no error at all.
        if (result) {
          assert.match(result.message, sent, the.do)
          assert.ok(!('untouched' in result), the.do)
        } else assert.equal(the.do, 'upload')
      }

      // Enter in the note box sends the same form.
      page = await fresh()
      await own.act('sam', { do: 'click', ref: refOf(page, 'Gift note') })
      await own.about('sam', { key: 'Enter' })
      // The key press itself does not wait: the old page comes back, saying so.
      const after = await own.act('sam', { do: 'press', key: 'Enter' })
      assert.match(after.text, /^The press was sent, but the page has not answered yet\./)
      assert.equal(charges, 1)
    } finally {
      await own.close()
    }
  })

  test('the reply after a press is the page it led to, however the page gets there', async () => {
    let page = await web.open('sam', base + '/app')
    // Another bot's tab, opened later, is the one in front.
    await web.open('tom', base + '/form')
    const forward = []
    for (const tab of shared.pages()) {
      const real = tab.bringToFront.bind(tab)
      tab.bringToFront = () => (forward.push(new URL(tab.url()).pathname), real())
    }
    for (const [part, path] of [['"Cart"', '/app-cart'], ['"Checkout"', '/app-step'], ['"Continue"', '/app-last'], ['"Finish"', '/done']]) {
      page = await web.act('sam', { do: 'click', ref: refOf(page, part) })
      assert.equal(new URL(page.url).pathname, path, part + '\n' + page.text)
    }
    assert.match(page.text, /Done\. ok=1/)
    assert.equal(forward.length, 4, 'each press brought its tab forward first')
    assert.ok(forward.every((from) => from !== '/form'))
  })

  test('a press that cannot get its turn is refused untouched', async () => {
    const own = make({ actionMs: 1500, waitMs: 300 })
    try {
      charges = 0
      const slow = await own.open('sam', base + '/slow')
      const other = await own.open('tom', base + '/slow')
      const [first, second] = await Promise.allSettled([
        own.act('sam', { do: 'click', ref: refOf(slow, 'Place order') }),
        sleep(200).then(() => own.act('tom', { do: 'click', ref: refOf(other, 'Place order') })),
      ])
      assert.equal(first.status, 'rejected')
      assert.match(second.reason?.message, /The browser is busy/)
      assert.equal(second.reason.untouched, true)
      assert.equal(charges, 1)
    } finally {
      await own.close()
    }
  })

  test('about names the frame, the written words, the tag and the type', async () => {
    const product = await web.open('sam', base + '/product')
    const inside = await web.about('sam', { ref: refOf(product, 'Continue') })
    assert.deepEqual(inside, {
      label: 'Continue', role: 'button', tag: 'button', type: 'submit', form: '',
      url: base + '/product', frame: base + '/checkout/payment', total: '',
    })
    const page = await web.open('sam', base + '/aria')
    const pay = await web.about('sam', { ref: refOf(page, '"Continue"') })
    assert.equal(pay.label, 'Continue')
    assert.equal(pay.text, 'Pay $500 now')
    assert.ok(!('frame' in pay))
    const option = await web.about('sam', { ref: refOf(page, 'option "Next"') })
    assert.deepEqual([option.role, option.tag, option.type, option.text], ['option', 'button', 'submit', 'Place order'])
    const note = await web.about('sam', { ref: refOf(page, '"Note"'), key: 'Enter' })
    assert.deepEqual([note.form, note.formText], ['Next', 'Place order'])
    const input = await web.about('sam', { ref: refOf(page, '"Go"') })
    assert.deepEqual([input.label, input.text, input.tag, input.type], ['Go', 'Buy it', 'input', 'submit'])
  })

  test('a download that passes the limit is stopped, not kept', async () => {
    const own = make({ maxDownload: 1024 * 1024 })
    try {
      const page = await own.open('sam', base + '/big')
      const began = Date.now()
      await assert.rejects(own.act('sam', { do: 'download', ref: refOf(page, 'Get it') }), /over 1 MB/)
      assert.ok(Date.now() - began < 20_000)
      await sleep(300)
      assert.equal(endlessStopped, 1, 'the server saw the connection close')
    } finally {
      await own.close()
    }
  })

  describe('through the socket, as the app does it', () => {
    let browser, disk, asked, saved
    before(async () => {
      uploads = createWebServer(web)
      const socketPath = join(folder, 'web.sock')
      uploads.listen(socketPath)
      await once(uploads, 'listening')
      disk = new Map([['/workspace/receipt.txt', Buffer.from('paid in full')]])
      asked = []
      saved = []
      browser = createBotBrowser({
        socketPath,
        veil: (text) => text.replaceAll('me@example.com', '[EMAIL saved in Vault]'),
        secret: async (name, url, ctx) => {
          asked.push([name, url, ctx])
          if (name === 'LOGIN') return { value: PASSWORD, kind: 'login' }
          if (name !== 'SITE_PASSWORD') throw Error(`No saved login named ${name}.`)
          return PASSWORD
        },
        computer: {
          take: async ({ path, max }) => {
            assert.equal(max, 25 * 1024 * 1024)
            return { data: disk.get(path) }
          },
          put: async ({ path, data }) => void disk.set(path, data),
        },
        save: async (name, value) => void saved.push([name, value]),
      })
    })

    test('a file goes up from the computer and one comes down to it', async () => {
      let page = await browser.open({ id: 'fin' }, base + '/files')
      page = await browser.act('fin', { do: 'upload', ref: refOf(page, '"Receipt"'), path: '/workspace/receipt.txt' })
      assert.match(page.text, /receipt\.txt: paid in full/)
      page = await browser.act('fin', { do: 'upload', ref: refOf(page, '"Attach"'), path: '/workspace/receipt.txt' })
      assert.match(page.text, /attached receipt\.txt/)
      const got = await browser.act('fin', { do: 'download', ref: refOf(page, 'Get report'), path: '/workspace/report.csv' })
      assert.equal(got.path, '/workspace/report.csv')
      assert.equal(disk.get('/workspace/report.csv').toString(), 'a,b\n1,2\n')
      await assert.rejects(
        browser.act('fin', { do: 'download', ref: refOf(got, '"Nothing"'), path: '/workspace/x' }),
        /did not download/,
      )
      await browser.shot('fin', '/workspace/page.png')
      assert.equal(disk.get('/workspace/page.png').subarray(1, 4).toString(), 'PNG')
    })

    test('a saved value is typed and never comes back', async () => {
      let page = await browser.open('fin', base + '/type')
      page = await browser.act('fin', { do: 'type', ref: refOf(page, 'API key'), secret: 'SITE_PASSWORD' }, { job: 7 })
      assert.deepEqual(asked.at(-1), ['SITE_PASSWORD', base + '/type', { job: 7 }])
      const looked = await browser.look('fin')
      const shown = [page, looked, await browser.about('fin', { ref: refOf(looked, 'Short') })]
      assert.ok(!JSON.stringify(shown).includes(PASSWORD), JSON.stringify(shown))
      assert.equal(page.title, '[the saved value]', 'the page had it, and it was hidden')
      assert.match(page.text, /You typed \[the saved value\]/)
      assert.doesNotMatch(page.items.join('\n'), /API key" =/)
      // A page that opens the value again under another bot still shows nothing.
      const raw = await web.look('fin')
      assert.ok(!JSON.stringify(raw).includes(PASSWORD))

      await assert.rejects(
        browser.act('fin', { do: 'type', ref: refOf(raw, 'Short'), secret: 'WRONG' }, {}),
        /No saved login named WRONG/,
      )
      // The kind goes with the value.
      const mail = await browser.open('fin', base + '/mail')
      await assert.rejects(
        browser.act('fin', { do: 'type', ref: refOf(mail, '"Plain"'), secret: 'LOGIN' }, {}),
        /can only go into a password box/,
      )

      // A box that cannot take it: the error does not repeat the value.
      const form = await browser.open('fin', base + '/popup')
      await assert.rejects(
        browser.act('fin', { do: 'type', ref: refOf(form, 'Open card'), secret: 'SITE_PASSWORD' }, {}),
        (error) => !String(error.stack).includes(PASSWORD) && /text box or a password box/.test(error.message),
      )
    })

    test('a key is saved by name and the veil covers what is read', async () => {
      const page = await browser.open('fin', base + '/key')
      const ref = /use save_key with (e\d+)/.exec(page.text)[1]
      assert.deepEqual(await browser.saveKey('fin', { ref, name: 'STRIPE_KEY' }), { name: 'STRIPE_KEY' })
      assert.deepEqual(saved, [['STRIPE_KEY', FAKE_KEY]])
      let form = await browser.open('fin', base + '/form')
      form = await browser.act('fin', { do: 'type', ref: refOf(form, '"Email"'), text: 'me@example.com' })
      assert.match(form.items.join('\n'), /"Email" = "\[EMAIL saved in Vault\]"/)
      await assert.rejects(browser.open('fin', 'http://localhost:4317'), /not allowed/)
    })
  })
})
