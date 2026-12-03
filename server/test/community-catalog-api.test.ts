import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('authenticated catalogue API forwards bounded pages and search, rejects invalid input and never bulk fetches', { timeout: 30000 }, async () => {
  const calls: URL[] = []
  const upstream = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost'); calls.push(url)
    const page = Number(url.searchParams.get('page'))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ page, perPage: 30, totalItems: 60, totalPages: 2, items: Array.from({ length: 30 }, (_, i) => ({ slug: `app-${(page - 1) * 30 + i}`, name: `App ${i}`, expand: { type: { type: 'lxc' } } })) }))
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  const socket = createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening')
  const port = (socket.address() as { port: number }).port; await new Promise<void>(resolve => socket.close(() => resolve()))
  const dir = mkdtempSync(join(tmpdir(), 'catalog-api-'))
  let agent: ChildProcess | undefined
  try {
    agent = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], { env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PROXMIU_DATA_DIR: dir, PROXMIU_PASSWORD: 'catalog-fixture', PROXMIU_COMMUNITY_SCRIPTS_DB: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` }, stdio: ['ignore', 'pipe', 'pipe'] })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Agent startup timeout')), 15000)
      agent!.stdout!.on('data', data => { if (String(data).includes('Server listening')) { clearTimeout(timer); resolve() } })
      agent!.stderr!.resume()
      agent!.once('exit', code => { clearTimeout(timer); reject(new Error('Agent exit: ' + code)) })
    })
    const root = `http://127.0.0.1:${port}/api`
    assert.equal((await fetch(root + '/community-scripts')).status, 401); assert.equal(calls.length, 0)
    const login = await (await fetch(root + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'catalog-fixture' }) })).json()
    const request = (query = '') => fetch(root + '/community-scripts' + query, { headers: { authorization: `Bearer ${login.token}` } })
    const first = await request(); assert.equal(first.status, 200)
    const value = await first.json(); assert.equal(value.scripts.length, 30); assert.equal(value.page, 1); assert.equal(value.hasMore, true)
    assert.deepEqual(calls.map(c => c.searchParams.get('page')), ['1'])
    await request(); assert.equal(calls.length, 1)
    const second = await request('?page=2'); assert.equal(second.status, 200); assert.equal((await second.json()).hasMore, false)
    assert.deepEqual(calls.map(c => c.searchParams.get('page')), ['1', '2'])
    assert.equal((await request('?q=dashy')).status, 200); assert.match(calls.at(-1)!.searchParams.get('filter')!, /name~"dashy"/)
    for (const q of ['?page=0', '?page=1001', '?q=' + 'x'.repeat(161), '?q=one&q=two', '?limit=10000']) assert.equal((await request(q)).status, 400)
    assert.equal(calls.length, 3)
  } finally {
    if (agent && agent.exitCode === null) { const exit = once(agent, 'exit'); agent.kill(); await exit }
    upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})
