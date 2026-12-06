import { test } from 'node:test'
import assert from 'node:assert/strict'
import { VERSION_LIST_MAX, listVersions, parseVersion, readVersion, singleDocument, type Get } from './doc-versions.ts'

// A fake WIP for one document with `n` versions; version k's synced_from_sha is `sha-k`.
// Records every path asked for, so a test can count the reads.
function fakeWip(n: number, id = 'D1'): { get: Get; paths: string[] } {
  const paths: string[] = []
  const get: Get = async (path) => {
    paths.push(path)
    const one = path.match(/\/versions\/(\d+)\?/)
    if (one) {
      const v = Number(one[1])
      if (v < 1 || v > n) throw Object.assign(new Error('404'), { status: 404 })
      return { document_id: id, version: v, data: { title: `v${v}`, synced_from_sha: `sha-${v}` },
        metadata: {}, created_at: 'c', updated_at: `u${v}` }
    }
    return { current_version: n, versions: Array.from({ length: n }, (_, i) => ({ version: i + 1, updated_at: `u${i + 1}`, updated_by: 'x' })) }
  }
  return { get, paths }
}

test('a version is a positive integer', () => {
  assert.equal(parseVersion('3'), 3)
  for (const bad of ['0', '-1', '1.5', 'abc', '', undefined, '03']) assert.equal(parseVersion(bad), null, String(bad))
})

test('a version read needs exactly one document: none is 404, several 409 naming them', () => {
  assert.deepEqual(singleDocument([{ document_id: 'A', version: 2 }], 1, 'x'), { doc: { document_id: 'A', version: 2 } })
  const none = singleDocument([], 0, 'DOCUMENT with these filters in kb')
  assert.ok('refused' in none && none.refused.status === 404)
  const many = singleDocument([{ document_id: 'A' }, { document_id: 'B' }], 5, 'x')
  assert.ok('refused' in many && many.refused.status === 409)
  if ('refused' in many) {
    assert.match(many.refused.body.error, /A, B, and 3 more/)
    assert.equal(many.refused.body.candidates.length, 2)
  }
})

test('reading a version returns it in the typed read shape, with the current version', async () => {
  const { get } = fakeWip(12)
  const a = await readVersion(get, 'DOCUMENT', 'kb', { document_id: 'D1', version: 12 }, 1)
  assert.equal(a.status, 200)
  assert.equal(a.body.current_version, 12)
  assert.equal(a.body.items[0].version, 1)
  assert.equal(a.body.items[0].data.title, 'v1')
})

test('a version that does not exist is 404 naming the current one; other errors propagate', async () => {
  const { get } = fakeWip(3)
  const a = await readVersion(get, 'DOCUMENT', 'kb', { document_id: 'D1', version: 3 }, 7)
  assert.equal(a.status, 404)
  assert.match(a.body.error, /no version 7 \(current: 3\)/)
  const failing: Get = async () => { throw Object.assign(new Error('503'), { status: 503 }) }
  await assert.rejects(readVersion(failing, 'DOCUMENT', 'kb', { document_id: 'D1', version: 3 }, 1))
})

test('a DOCUMENT listing is newest first, carries each synced_from_sha, and is capped', async () => {
  const { get, paths } = fakeWip(30)
  const a = await listVersions(get, 'DOCUMENT', 'kb', { document_id: 'D1', version: 30 })
  assert.equal(a.body.current_version, 30)
  assert.equal(a.body.versions.length, VERSION_LIST_MAX)
  assert.equal(a.body.versions[0].version, 30)
  assert.equal(a.body.versions[0].synced_from_sha, 'sha-30')
  assert.equal(a.body.truncated, true)
  // One list read, then one read per listed version.
  assert.equal(paths.length, 1 + VERSION_LIST_MAX)
})

test('another type lists every version from the one list read', async () => {
  const { get, paths } = fakeWip(30)
  const a = await listVersions(get, 'CASE_RECORD', 'kb', { document_id: 'D1', version: 30 })
  assert.equal(a.body.versions.length, 30)
  assert.equal(a.body.truncated, false)
  assert.equal('synced_from_sha' in a.body.versions[0], false)
  assert.equal(paths.length, 1)
})
