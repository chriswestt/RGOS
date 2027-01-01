import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createBotBrowser } from '../server/bot-browser.mjs'
import { addressGate, createWeb, createWebServer, findKeys, publicAddress } from './web.mjs'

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

describe('in a real browser', { skip: missing }, () => {
  let site, base, other, otherUrl, folder, web, uploads, otherHits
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
      res.end(pages[url.pathname]?.(url) ?? html('nothing here'))
    })
    site.listen(0, '127.0.0.1')
    await once(site, 'listening')
    base = `http://127.0.0.1:${site.address().port}`
    folder = await mkdtemp(join(tmpdir(), 'wb-'))
    web = make()
  })

  after(async () => {
    await web?.close()
    for (const server of [site, other, uploads]) server?.close()
    await rm(folder, { recursive: true, force: true })
  })

  let profiles = 0
  const make = (options) => {
    const dir = join(folder, 'p' + ++profiles)
    return createWeb({
      chromium, profile: join(dir, 'profile'), downloads: join(dir, 'downloads'),
      gate: addressGate({ exempt: [new URL(base).host] }), actionMs: 2500, loadMs: 4000, ...options,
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
    assert.deepEqual(apply, { label: 'Apply', role: 'button', form: 'Confirm', url: base + '/billing', total: 'Order total: $99.00' })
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
      // A box that cannot take it: the error does not repeat the value.
      const form = await browser.open('fin', base + '/popup')
      await assert.rejects(
        browser.act('fin', { do: 'type', ref: refOf(form, 'Open card'), secret: 'SITE_PASSWORD' }, {}),
        (error) => !String(error.stack).includes(PASSWORD) && /could not be typed/.test(error.message),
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
