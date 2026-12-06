/**
 * Earlier versions of a KB document, for the typed read (`/read/:type?…&version=N`
 * and `…&versions=1`).
 *
 * WIP keeps every version of a document, and cases cite documents as they stood
 * when a decision was taken: a sync that replaces a copy leaves the cited text
 * only as an earlier version. These functions let a reader reach it. CASE-1645.
 *
 * Pure apart from the `get` it is given (a GET against WIP with the caller's
 * key), so the platform's permissions decide what is readable, and the logic is
 * testable without a server.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = Record<string, any>
export type Get = (path: string) => Promise<AnyObj>

/** A gateway answer: the HTTP status and its JSON body. */
export interface Answer {
  status: number
  body: AnyObj
}

/** Version reads per listing, newest first: each costs one WIP read. */
export const VERSION_LIST_MAX = 25

/** Types whose version listing carries a per-version data field worth its read. */
const LISTED_FIELD: Record<string, string> = { DOCUMENT: 'synced_from_sha' }

/** The `version` query value as a positive integer, or null when it is not one. */
export function parseVersion(v: unknown): number | null {
  const s = String(v ?? '').trim()
  return /^[1-9][0-9]*$/.test(s) ? Number(s) : null
}

/**
 * The one document a version read is about. A version is never read from a
 * guessed document: no match is 404, several are 409 with the candidates.
 */
export function singleDocument(
  items: AnyObj[], total: number, what: string,
): { doc: AnyObj } | { refused: Answer } {
  if (!total || !items.length) return { refused: { status: 404, body: { error: `no ${what}` } } }
  if (total > 1) {
    const ids = items.map((it) => it.document_id)
    const more = total > ids.length ? `, and ${total - ids.length} more` : ''
    return {
      refused: {
        status: 409,
        body: {
          // The ids are in the message too: a client that keeps only `error` still shows them.
          error: `${total} documents match ${what}; narrow the filters to one (${ids.join(', ')}${more})`,
          candidates: items.map((it) => ({ document_id: it.document_id, version: it.version })),
        },
      },
    }
  }
  return { doc: items[0]! }
}

/** One version of a document, in the typed read's item shape plus current_version. */
export async function readVersion(
  get: Get, type: string, ns: string, doc: AnyObj, n: number,
): Promise<Answer> {
  const path = `/api/document-store/documents/${doc.document_id}/versions/${n}?namespace=${encodeURIComponent(ns)}`
  let v: AnyObj
  try {
    v = await get(path)
  } catch (e) {
    if ((e as { status?: number }).status === 404) {
      return { status: 404, body: { error: `${type} ${doc.document_id} has no version ${n} (current: ${doc.version})` } }
    }
    throw e
  }
  return {
    status: 200,
    body: {
      type, namespace: ns, current_version: doc.version,
      items: [{
        document_id: v.document_id ?? doc.document_id, version: v.version ?? n,
        data: v.data || {}, metadata: v.metadata || {},
        created_at: v.created_at, updated_at: v.updated_at,
      }],
    },
  }
}

/**
 * A document's versions, newest first: number, when and by whom. For a type in
 * LISTED_FIELD each version also carries that field, read one version at a time
 * and capped at VERSION_LIST_MAX; `truncated` says when versions were left out.
 */
export async function listVersions(get: Get, type: string, ns: string, doc: AnyObj): Promise<Answer> {
  const list = await get(`/api/document-store/documents/${doc.document_id}/versions?namespace=${encodeURIComponent(ns)}`)
  const all = ((list.versions || []) as AnyObj[]).slice().sort((a, b) => Number(b.version) - Number(a.version))
  const field = LISTED_FIELD[type]
  const shown = field ? all.slice(0, VERSION_LIST_MAX) : all
  const versions: AnyObj[] = []
  for (const v of shown) {
    const row: AnyObj = { version: Number(v.version), updated_at: v.updated_at, updated_by: v.updated_by }
    if (field) {
      const full = await get(`/api/document-store/documents/${doc.document_id}/versions/${v.version}?namespace=${encodeURIComponent(ns)}`)
      row[field] = full.data?.[field] ?? null
    }
    versions.push(row)
  }
  return {
    status: 200,
    body: {
      type, namespace: ns, document_id: doc.document_id,
      current_version: Number(list.current_version ?? doc.version),
      versions, truncated: shown.length < all.length,
    },
  }
}
