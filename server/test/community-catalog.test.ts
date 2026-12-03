import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'proxmiu-catalog-'))
process.env.PROXMIU_DATA_DIR = dir
const { CommunityCatalog, listCommunityScripts } = await import('../src/template-sources.js')
const row = (slug: string) => ({ slug, name: slug, expand: { type: { type: 'lxc' } } })
const response = (page = 1, items = [row('fixture')], totalItems = 31) => new Response(JSON.stringify({ page, perPage: 30, totalPages: Math.ceil(totalItems / 30), totalItems, items }))

test('opening the catalogue returns the first page without requesting a slow later page', async t => {
  const original = globalThis.fetch, pages: number[] = []
  t.after(() => { globalThis.fetch = original; rmSync(dir, { recursive: true, force: true }) })
  globalThis.fetch = async input => {
    const url = new URL(String(input)), page = Number(url.searchParams.get('page'))
    pages.push(page)
    if (page !== 1) throw new Error('A later page must wait for explicit navigation')
    return new Response(JSON.stringify({ page: 1, perPage: 30, totalPages: 2, totalItems: 60, items: Array.from({ length: 30 }, (_, i) => ({ slug: `app-${i}`, name: `App ${i}`, expand: { type: { type: 'lxc' } } })) }))
  }
  const result = await listCommunityScripts({ page: 1 })
  assert.deepEqual(pages, [1])
  assert.equal(result.scripts.length, 30)
  assert.equal(result.hasMore, true)
})

test('pagination and escaped search are passed upstream with container and visibility filters', async () => {
  const calls: URL[] = []
  const catalog = new CommunityCatalog({ fetcher: async input => { const url = new URL(String(input)); calls.push(url); return response(Number(url.searchParams.get('page'))) } })
  const value = await catalog.list({ page: 2, q: ' "Dashy"\\ ' })
  assert.equal(value.page, 2); assert.equal(value.hasMore, false)
  assert.equal(calls.length, 1); assert.equal(calls[0].searchParams.get('perPage'), '30')
  assert.equal(calls[0].searchParams.get('filter'), '(is_deleted=false&&is_disabled=false&&is_dev=false&&type.type="lxc"&&(name~"\\"dashy\\"\\\\"||slug~"\\"dashy\\"\\\\"||description~"\\"dashy\\"\\\\"||categories.name?~"\\"dashy\\"\\\\"))')
  assert.ok(calls[0].searchParams.get('fields')?.includes('install_methods'))
  assert.ok(!calls[0].searchParams.get('fields')?.includes('default_passwd'))
})

test('pages and searches have independent bounded caches and concurrent duplicate reads coalesce', async () => {
  let now = 0, calls = 0
  const catalog = new CommunityCatalog({ now: () => now, fetcher: async input => { calls++; await new Promise(resolve => setImmediate(resolve)); return response(Number(new URL(String(input)).searchParams.get('page'))) } })
  await Promise.all([catalog.list({ page: 1 }), catalog.list({ page: 1 })]); assert.equal(calls, 1)
  await catalog.list({ page: 2 }); await catalog.list({ q: 'dashy' }); assert.equal(calls, 3)
  await catalog.list({ q: ' DASHY ' }); assert.equal(calls, 3)
  now = 600001; await catalog.list({ page: 1 }); assert.equal(calls, 4)
  for (let i = 0; i < 101; i++) await catalog.list({ q: `query-${i}` })
  await catalog.list({ q: 'query-0' }); assert.equal(calls, 106, 'Evicted queries are fetched again rather than growing the cache indefinitely')
})

test('upstream failures are not cached and malformed metadata does not become an endless loading state', async () => {
  let fail = true, calls = 0
  const catalog = new CommunityCatalog({ fetcher: async () => { calls++; return fail ? new Response('unavailable', { status: 503 }) : response() } })
  await assert.rejects(catalog.list(), (e: any) => e.statusCode === 502)
  fail = false; assert.equal((await catalog.list()).scripts[0].slug, 'fixture'); assert.equal(calls, 2)
  for (const body of ['not json', JSON.stringify({ items: [] }), JSON.stringify({ page: 1, perPage: 30, totalPages: 1, totalItems: 2, items: [row('same'), row('same')] }), 'x'.repeat(1_000_001)]) {
    await assert.rejects(new CommunityCatalog({ fetcher: async () => new Response(body) }).list(), (e: any) => e.statusCode === 502)
  }
})

test('a stalled request times out and can be retried without a stuck shared promise', async () => {
  let calls = 0
  const catalog = new CommunityCatalog({ timeoutMs: 20, fetcher: async (_input, options) => {
    calls++
    if (calls > 1) return response()
    return new Promise((_resolve, reject) => options!.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
  } })
  // Keep the process alive while Node's unreferenced AbortSignal timer expires.
  const keepAlive = setInterval(() => {}, 100)
  try { await assert.rejects(catalog.list(), /too long/); assert.equal((await catalog.list()).scripts.length, 1) }
  finally { clearInterval(keepAlive) }
})

test('invalid page/search input is rejected before contacting upstream', async () => {
  let calls = 0
  const catalog = new CommunityCatalog({ fetcher: async () => { calls++; return response() } })
  for (const query of [{ page: 0 }, { page: -1 }, { page: 'wrong' }, { page: 1001 }, { q: 'x'.repeat(161) }, { q: '\u0000' }, { limit: 10000 }]) await assert.rejects(catalog.list(query))
  assert.equal(calls, 0)
})


test('the deadline also aborts an upstream response that stalls after its headers', async () => {
  const upstream = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"page":1,') })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
  try {
    const catalog = new CommunityCatalog({ timeoutMs: 100, fetcher: (_input, options) => fetch(url, options) })
    await assert.rejects(catalog.list(), /too long/)
  } finally { upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())) }
})
