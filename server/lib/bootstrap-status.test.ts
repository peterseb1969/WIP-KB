import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkStatus, checkStatusDetail, runBootstrap } from './bootstrap.ts'

const realFetch = globalThis.fetch
function answer(status: number): void {
  globalThis.fetch = (async () => new Response('{}', { status, statusText: String(status) })) as typeof fetch
}

test('a refused key (401/403) is not an outage', async () => {
  try {
    for (const s of [401, 403]) {
      answer(s)
      assert.equal(await checkStatus(), 'wip_key_refused', String(s))
      assert.equal((await checkStatusDetail()).http_status, s)
    }
  } finally { globalThis.fetch = realFetch }
})

test('another error status from WIP is a WIP error, with its status', async () => {
  try {
    for (const s of [500, 503, 404]) {
      answer(s)
      const d = await checkStatusDetail()
      assert.equal(d.status, 'wip_error', String(s))
      assert.equal(d.http_status, s)
    }
  } finally { globalThis.fetch = realFetch }
})

test('no answer at all is unreachable', async () => {
  try {
    globalThis.fetch = (async () => { throw new TypeError('fetch failed') }) as typeof fetch
    const d = await checkStatusDetail()
    assert.equal(d.status, 'wip_unreachable')
    assert.equal(d.http_status, undefined)
    assert.match(d.error ?? '', /fetch failed/)
  } finally { globalThis.fetch = realFetch }
})

// A fake WIP for the namespace-state checks. `ns` lists the namespaces that exist;
// `templates` maps "<value>@<namespace>" to a template id (absent → 404); `docs`
// maps "<namespace>" (all documents) or "<namespace>/<template id>" to a count.
// Every request is recorded, so a test can show that nothing was written.
interface FakeWip {
  ns: string[]
  templates?: Record<string, string>
  docs?: Record<string, number>
  failDocs?: boolean
  failTemplates?: number
  // Soft-deleted documents, keyed like `docs`. As in WIP, a listing without
  // status=active counts them too.
  inactive?: Record<string, number>
}
function fakeWip(w: FakeWip): Array<{ method: string; path: string }> {
  const calls: Array<{ method: string; path: string }> = []
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, statusText: String(status) })
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    calls.push({ method, path: url.pathname + url.search })
    if (method !== 'GET') return json({ results: [] })
    const namespace = url.searchParams.get('namespace') ?? ''
    if (url.pathname === '/api/registry/namespaces') return json(w.ns.map((prefix) => ({ prefix })))
    const byValue = url.pathname.match(/\/api\/template-store\/templates\/by-value\/(.+)$/)
    if (byValue) {
      if (w.failTemplates) return json({}, w.failTemplates)
      const id = w.templates?.[`${byValue[1]}@${namespace}`]
      return id ? json({ template_id: id, version: 1 }) : json({ detail: 'Template not found' }, 404)
    }
    if (url.pathname === '/api/document-store/documents') {
      if (w.failDocs) return json({}, 500)
      const t = url.searchParams.get('template_id')
      const k = t ? `${namespace}/${t}` : namespace
      const active = w.docs?.[k] ?? 0
      const all = active + (url.searchParams.get('status') === 'active' ? 0 : w.inactive?.[k] ?? 0)
      return json({ total: all, items: [] })
    }
    return json({}, 404)
  }) as typeof fetch
  return calls
}

test('no corpus namespace offers a bootstrap', async () => {
  try {
    fakeWip({ ns: ['wip'] })
    assert.equal(await checkStatus(), 'needs_bootstrap')
  } finally { globalThis.fetch = realFetch }
})

test('a corpus namespace holding its record is ready', async () => {
  try {
    fakeWip({ ns: ['kb', 'library'], templates: { 'KB_BOOTSTRAP_RECORD@kb': 'R' }, docs: { 'kb/R': 1, kb: 40 } })
    assert.equal(await checkStatus(), 'ready')
  } finally { globalThis.fetch = realFetch }
})

test('a record under the legacy BOOTSTRAP_RECORD value counts (canonical kb)', async () => {
  try {
    fakeWip({ ns: ['kb', 'library'], templates: { 'BOOTSTRAP_RECORD@kb': 'L' }, docs: { 'kb/L': 2, kb: 9486 } })
    assert.equal(await checkStatus(), 'ready')
  } finally { globalThis.fetch = realFetch }
})

test('a recorded corpus with a missing library still offers a bootstrap', async () => {
  try {
    fakeWip({ ns: ['kb'], templates: { 'BOOTSTRAP_RECORD@kb': 'L' }, docs: { 'kb/L': 2, kb: 9486 } })
    assert.equal(await checkStatus(), 'needs_bootstrap')
  } finally { globalThis.fetch = realFetch }
})

test('a corpus without its record, holding only the seeded WRITE_POLICY docs, is incomplete', async () => {
  try {
    // The record template exists (seeded) but no record was written; the only
    // documents are the seed's own write policies.
    fakeWip({
      ns: ['kb'],
      templates: { 'KB_BOOTSTRAP_RECORD@kb': 'R', 'WRITE_POLICY@kb': 'W' },
      docs: { kb: 3, 'kb/W': 3, 'kb/R': 0 },
    })
    assert.equal(await checkStatus(), 'incomplete')
  } finally { globalThis.fetch = realFetch }
})

test('a corpus without its record that holds data is resume_blocked, with the count', async () => {
  try {
    fakeWip({
      ns: ['kb', 'library'],
      templates: { 'WRITE_POLICY@kb': 'W' },
      docs: { kb: 3, 'kb/W': 3, library: 5 },
    })
    const d = await checkStatusDetail()
    assert.equal(d.status, 'resume_blocked')
    assert.match(d.message ?? '', /'library' \(5 documents\)/)
  } finally { globalThis.fetch = realFetch }
})

test('a soft-deleted record is no record, and soft-deleted data is no data', async () => {
  try {
    fakeWip({
      ns: ['kb', 'library'],
      templates: { 'KB_BOOTSTRAP_RECORD@kb': 'R', 'WRITE_POLICY@kb': 'W' },
      docs: { kb: 3, 'kb/W': 3 },
      inactive: { 'kb/R': 1, kb: 1, library: 7 },
    })
    assert.equal(await checkStatus(), 'incomplete')
  } finally { globalThis.fetch = realFetch }
})

test('a failed document listing blocks the resume rather than allowing it', async () => {
  try {
    fakeWip({ ns: ['kb'], failDocs: true })
    assert.equal(await checkStatus(), 'resume_blocked')
  } finally { globalThis.fetch = realFetch }
})

test('a failed record lookup is a WIP error, not a missing record', async () => {
  try {
    fakeWip({ ns: ['kb', 'library'], failTemplates: 503 })
    const d = await checkStatusDetail()
    assert.equal(d.status, 'wip_error')
    assert.equal(d.http_status, 503)
  } finally { globalThis.fetch = realFetch }
})

test('a bootstrap run over a namespace in use, or a finished one, writes nothing', async () => {
  try {
    for (const w of <FakeWip[]>[
      { ns: ['kb', 'library'], templates: { 'WRITE_POLICY@kb': 'W' }, docs: { kb: 9, 'kb/W': 3 } },
      { ns: ['kb', 'library'], templates: { 'KB_BOOTSTRAP_RECORD@kb': 'R' }, docs: { 'kb/R': 1 } },
    ]) {
      const calls = fakeWip(w)
      const events: Array<{ step: string; error?: string }> = []
      await assert.rejects(runBootstrap((p) => { events.push(p) }))
      assert.deepEqual(calls.filter((c) => c.method !== 'GET'), [])
      assert.equal(events.at(-1)?.step, 'error')
    }
  } finally { globalThis.fetch = realFetch }
})
