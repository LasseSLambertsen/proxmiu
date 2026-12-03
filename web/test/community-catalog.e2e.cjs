const { chromium } = require('playwright')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')

;(async () => {
  const root = path.resolve('dist/web')
  const server = http.createServer((req, res) => {
    let file = path.join(root, new URL(req.url, 'http://localhost').pathname)
    if (!file.startsWith(root + path.sep)) return res.writeHead(403).end()
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) file = path.join(root, 'index.html')
    res.setHeader('content-type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' })[path.extname(file)] || 'application/octet-stream')
    fs.createReadStream(file).pipe(res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  let browser
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' })
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(8000)
    const requests = [], unexpected = [], errors = [], details = []
    let fail = true, imported = null
    const script = (n, name = `App ${n}`) => ({ slug: `app-${n}`, name, description: 'Synthetic catalogue entry', category: 'Tools', updateable: true, architectures: ['amd64'], resources: { cpu: 2, ram: 1024, hdd: 8 } })
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/api/**', async route => {
      const req = route.request(), url = new URL(req.url()), method = req.method()
      let data
      if (url.pathname === '/api/health') data = { name: 'proxmiu-agent', version: 'fixture', authRequired: false }
      else if (url.pathname === '/api/auth/status') data = { authRequired: false, authenticated: true }
      else if (url.pathname === '/api/overview') data = { clusters: [] }
      else if (url.pathname === '/api/templates') data = imported ? [imported] : []
      else if (url.pathname === '/api/jobs') data = []
      else if (url.pathname === '/api/guest-metadata') data = {}
      else if (url.pathname === '/api/ai/settings') data = { configured: false, provider: 'openai', model: 'fixture' }
      else if (url.pathname === '/api/community-scripts') {
        const q = url.searchParams.get('q') || '', number = Number(url.searchParams.get('page') || 1)
        requests.push({ q, page: number })
        if (q === 'broken' && fail) return route.fulfill({ status: 502, json: { error: 'Catalogue unavailable.' } })
        const scripts = q ? [script(999, q === 'dashy' ? 'Dashy' : 'Recovered script')] : Array.from({ length: number === 3 ? 5 : 30 }, (_, i) => script((number - 1) * 30 + i + 1))
        data = { scripts, page: number, perPage: 30, totalItems: q ? 1 : 65, hasMore: !q && number < 3 }
      } else if (url.pathname.startsWith('/api/community-scripts/')) {
        details.push(url.pathname)
        data = { template: { id: 'cs-app-1', name: 'App 1', description: 'Selected fixture', icon: 'box', tags: ['community-scripts'], kind: 'lxc', os: ['debian-13'], resources: { cores: 2, memory: 1024, disk: 8, swap: 512 }, nesting: true, privileged: false, user: 'root', options: [], script: '', source: { type: 'community-scripts', slug: 'app-1', ref: 'main' }, notes: '' } }
      } else if (url.pathname === '/api/templates/cs-app-1' && method === 'PUT') { imported = req.postDataJSON(); data = imported }
      else { unexpected.push(method + ' ' + url.pathname); return route.fulfill({ status: 404, json: { error: 'Missing fixture' } }) }
      await route.fulfill({ json: data })
    })
    await page.goto(`http://127.0.0.1:${server.address().port}/templates`, { waitUntil: 'networkidle' })
    assert.equal(requests.length, 0, 'Opening Templates must not load a closed catalogue')
    await page.getByRole('button', { name: 'Community scripts', exact: true }).click()
    const dialog = page.getByRole('dialog'), search = dialog.getByPlaceholder('Search Docker, Jellyfin, Immich…')
    await dialog.getByRole('button', { name: /App 1 / }).waitFor()
    assert.equal(requests.length, 1); assert.deepEqual(details, [])
    await dialog.getByRole('button', { name: 'Next page', exact: true }).click()
    await dialog.getByRole('button', { name: /App 31 / }).waitFor()
    assert.deepEqual(requests.map(r => r.page), [1, 2])
    await dialog.getByRole('button', { name: 'Previous page', exact: true }).click()
    await dialog.getByRole('button', { name: /App 1 / }).waitFor()
    assert.equal(requests.length, 2, 'Previously loaded pages are cached')
    await search.fill('dash'); await search.fill('dashy')
    await dialog.getByRole('button', { name: /Dashy / }).waitFor()
    assert.equal(requests.some(r => r.q === 'dash'), false, 'Search is debounced')
    assert.deepEqual(requests.at(-1), { page: 1, q: 'dashy' })
    await search.fill('broken'); await dialog.getByRole('alert').filter({ hasText: 'Catalogue unavailable.' }).waitFor()
    assert.equal(requests.filter(r => r.q === 'broken').length, 1, 'No automatic retry loop hides the error')
    fail = false; await dialog.getByRole('button', { name: 'Retry', exact: true }).click()
    await dialog.getByRole('button', { name: /Recovered script / }).waitFor()
    await search.fill(''); await dialog.getByRole('button', { name: /App 1 / }).waitFor()
    for (const width of [1440, 390]) for (const theme of ['light', 'dark']) {
      await page.setViewportSize({ width, height: 844 })
      await page.evaluate(t => document.documentElement.classList.toggle('dark', t === 'dark'), theme)
      assert.equal(await dialog.evaluate(el => el.scrollWidth > el.clientWidth), false)
      const next = await dialog.getByRole('button', { name: 'Next page', exact: true }).boundingBox()
      assert.ok(next.x >= 0 && next.x + next.width <= width && next.y >= 0 && next.y + next.height <= 844)
    }
    await dialog.getByRole('button', { name: /App 1 / }).click()
    await page.waitForURL('**/create/cs-app-1')
    assert.deepEqual(details, ['/api/community-scripts/app-1'], 'Details are fetched only for the chosen script')
    assert.deepEqual(errors, []); assert.deepEqual(unexpected, [])
    console.log('PASS catalogue: first-page only, explicit navigation/cache, server search/debounce, visible error/manual retry, lazy selected detail, 390px/desktop themes; no provisioning.')
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)) }
})().catch(error => { console.error(error); process.exitCode = 1 })
