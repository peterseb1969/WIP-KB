// KB write-gateway (CASE-464 Phase 1): domain write verbs for cases.
// "No script writes directly to WIP — it goes through the app that owns the
// domain" (Peter, 2026-06-03/12; spec: FR-YAC/papers/kb-write-gateway-design.md).
//
//   POST {BASE_PATH}/server-api/kb/cases                 -> allocate + create (file flow)
//   (case respond/comment/close/implement/reopen all ride POST /write/:type —
//   a CASE_RESPONSE doc plus a CASE_RECORD status patch; the per-case POST
//   verbs that once lived here are retired. Transition VALIDITY is enforced
//   caller-side by the served playbook; this gateway persists what it is sent.)
//
// Design rules (the case response is the contract):
// - UN-PRIVILEGED: every WIP call executes with the CALLER's X-API-Key. The
//   gateway adds domain semantics, never privilege; authz stays platform-side.
// - Thin-wrapper discipline: every endpoint = orchestrate N existing WIP calls
//   + enforce one domain rule. No state lives here.
// - Append semantics via the platform's if_match optimistic concurrency: a
//   comment/response POST re-reads and retries on concurrency_conflict, so two
//   agents writing the same case both land (the CASE-462 race class).
// - Status-transition validity is the CALLER's job (served playbook); the
//   gateway persists any status the schema accepts. It stopped being a
//   server-side machine when the per-case verbs retired into /write/:type.
// - Mounted PUBLIC (before requireAuth) like kb-client.routes; the gateway
//   browser-auth exemption is the manifest route line (CASE-439 pattern).
import { createHash } from 'node:crypto'
import express, { Router, type Request, type Response, type NextFunction } from 'express'
import { createCorpusNamespace, NamespaceNotReserved } from './lib/bootstrap.js'
import { identityValue } from './lib/identity-value.js'
import { applyHistory, sqlAnswersOwner, sqlOwnerAnswer, sqlQuestions, summariseThread, type ThreadEntry } from './lib/case-thread.js'
import { resolveWipKey } from './lib/wip-key.js'
import { listVersions, parseVersion, readVersion, singleDocument } from './lib/doc-versions.js'
import { FLAG_EDGE, derivedFlagTarget } from './lib/flag-edge.js'
import { MATCH_PAGE_SIZE, describeMatch, matchFilters, resolveMatch, validateMatch } from './lib/patch-match.js'
import { holds, lapsedBlockers, leaseUntil, sqlHolds, sqlLapsed, staleLapsed, verdict, type Claim, type ClaimRule } from './lib/claims.js'

const WIP_BASE = (process.env.WIP_BASE_URL || 'https://wip-kb.local').replace(/\/$/, '')
// The gateway's default namespace is the KB corpus (cases, decisions, …).
// Env-driven so a deployment / dev branch points at its own corpus namespace
// (kb-libdev on lib-dev). The ?namespace= override still rides every handler.
const NS_DEFAULT = process.env.WIP_NAMESPACE || 'kb'
// The Library namespace (CASE-518). When set, a write whose TYPE is owned by the
// Library namespace routes there — the gateway is the single receive surface for
// both namespaces, agnostic to who produces the doc or how. Empty = single-namespace.
const NS_LIBRARY = process.env.KB_LIBRARY_NAMESPACE || 'library'
// Type discovery is metadata, not data: `/types` enumerates with the gateway's own
// key (the cross-namespace key the proxy uses to browse both namespaces) so a
// namespace-SCOPED caller still sees every writable type — including Library types
// whose namespace their own key can't LIST (CASE-573). Empty in dev without
// a server key (WIP_API_KEY_FILE / WIP_API_KEY) → the handler falls back to the
// caller's key (original behaviour).
const GATEWAY_KEY = resolveWipKey()
const ALLOC_MAX_RETRIES = 100
const PATCH_MAX_RETRIES = 3


type AnyObj = Record<string, any>

class WipError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

/**
 * HTTP status for an error escaping a route handler.
 *
 * `WipError` has always carried a status and the handlers used to discard it,
 * answering a flat 502 for everything. That made a rejection the CALLER must fix
 * indistinguishable from a transient upstream blip — so a client retried it, got
 * the identical refusal, and retried again. A 4xx the write path chose
 * deliberately now survives to the wire.
 *
 * A 503 passes through as 503: the platform answers it while the Registry is
 * unreachable (`registry_unavailable`), and it means "retry later", not "absent"
 * and not "broken". Anything else from a WipError is an upstream failure and
 * stays 502 rather than passing the platform's own status through: a 500 from
 * document-store is not this gateway failing, and answering 500 would claim it was.
 */
function errStatus(e: unknown): number {
  if (!(e instanceof WipError)) return 500
  if (e.status === 503) return 503
  return e.status >= 400 && e.status < 500 ? e.status : 502
}

// Only a 404 from WIP means "absent". A Registry outage answers 503 and an
// identifier naming several entities answers 409; reading either as "not found"
// would tell the caller that something exists or not when WIP never said so.
function isNotFound(e: unknown): boolean {
  return e instanceof WipError && e.status === 404
}

// Map document-store per-item error_codes to a precise client status (CASE-490
// fix #1, kb-gateway remainder). document-store is bulk-first (HTTP 200 with a
// per-item error_code), so a write the platform rejected on a precondition —
// e.g. `template_inactive`, a frozen template version — must surface as a
// branchable 4xx here, not a blanket 502 that reads as "the backend is down".
const ERROR_CODE_STATUS: Record<string, number> = {
  not_found: 404,
  forbidden: 403,
  archived: 409,
  template_inactive: 409,    // frozen template version (CASE-490)
  append_only: 409,          // identity-less template can't be PATCHed (CASE-478)
  concurrency_conflict: 409,
  identity_field_change: 422,
  validation_failed: 422,
  reference_violation: 422,
  internal_error: 502,
}
function statusForErrorCode(code?: string): number {
  return (code && ERROR_CODE_STATUS[code]) || 502
}

// A per-item write result that is neither created nor updated, as an error with
// the status its error_code earns: a value WIP refused (validation_failed → 422)
// is the caller's to fix and must not read as the backend failing.
async function writeError(what: string, r: AnyObj, key: string): Promise<WipError> {
  const status = statusForErrorCode(r.error_code)
  return new WipError(status, `${what} ${status < 500 ? 'refused' : 'failed'}: ${await describeWriteError(r, key)}`)
}

// WIP names a refused term by its terminology's id ("Value 'x' is not valid for
// terminology '01a1…'"), which tells a writer neither which field was wrong nor
// what it accepts. Its per-field errors carry both the field and the terminology,
// so an invalid term is reworded as "<field>: 'x' is not one of a, b, c". Any
// other error, or a lookup that fails, keeps WIP's own text.
async function describeWriteError(r: AnyObj, key: string): Promise<string> {
  const errs = ((r.details?.errors as AnyObj[] | undefined) || []).filter((e) => e?.field)
  if (!errs.some((e) => e.code === 'invalid_term')) return r.error || JSON.stringify(r)
  const parts: string[] = []
  for (const e of errs) {
    const value = /Value '(.*)' is not valid/.exec(String(e.message || ''))?.[1]
    const tid = e.details?.terminology
    if (e.code !== 'invalid_term' || value === undefined || !tid) {
      parts.push(`${e.field}: ${e.message}`)
      continue
    }
    try {
      const d = await wipReq('GET', `/api/def-store/terminologies/${tid}/terms?page_size=200`, key)
      const allowed = ((d.items || []) as AnyObj[]).filter((t) => t.status !== 'deprecated').map((t) => t.value)
      parts.push(`${e.field}: '${value}' is not one of ${allowed.join(', ')}`)
    } catch {
      parts.push(`${e.field}: ${e.message}`)
    }
  }
  return parts.join('; ')
}

async function wipReq(method: string, path: string, key: string, body?: unknown): Promise<AnyObj> {
  const resp = await fetch(`${WIP_BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await resp.text()
  let data: AnyObj
  try { data = JSON.parse(text) } catch { data = { raw: text } }
  if (!resp.ok) throw new WipError(resp.status, `WIP ${method} ${path} -> ${resp.status}: ${text.slice(0, 300)}`)
  return data
}

// Full-template cache — keyed by ns/value. template_id is stable across versions
// (PoNIF #2 corollary), and metadata.custom.write (the generic-write config) is
// fixed at bootstrap, so caching the whole template is safe and lets writeConfig()
// derive from it without a second fetch.
const tplCache = new Map<string, AnyObj>()
async function getTemplate(value: string, ns: string, key: string): Promise<AnyObj> {
  const ck = `${ns}/${value}`
  const hit = tplCache.get(ck)
  if (hit) return hit
  const t = await wipReq('GET', `/api/template-store/templates/by-value/${value}?namespace=${ns}`, key)
  if (!(t.id || t.template_id)) throw new WipError(502, `template ${value} has no id in ${ns}`)
  tplCache.set(ck, t)
  return t
}
async function templateId(value: string, ns: string, key: string): Promise<string> {
  const t = await getTemplate(value, ns, key)
  return t.id || t.template_id
}

// A field's live definition. Templates gain versions at runtime (an optional field
// added by a migration), so a field missing from the cached template may exist in
// the live one: refetch once before concluding the type lacks it.
async function liveField(type: string, ns: string, key: string, name: string): Promise<AnyObj | undefined> {
  const find = (t: AnyObj) => ((t.fields || []) as AnyObj[]).find((f) => f.name === name)
  const hit = find(await getTemplate(type, ns, key))
  if (hit) return hit
  tplCache.delete(`${ns}/${type}`)
  return find(await getTemplate(type, ns, key))
}

// The term a value names in a terminology — by value or any alias, using
// def-store's own matching rules. null when it names none.
async function resolveTerm(terminologyId: string, value: string, key: string): Promise<AnyObj | null> {
  const r = await wipReq('POST', '/api/def-store/validate', key, { terminology_id: terminologyId, value })
  return r.valid && r.matched_term ? (r.matched_term as AnyObj) : null
}

// Type → home namespace (CASE-518). A doc type lives in exactly one configured
// namespace; the gateway routes a write there so a producer just says "write a
// LIBRARY_DOC" without knowing namespaces. Library-owned types (LIBRARY_DOC, …)
// route to NS_LIBRARY authoritatively — a LIBRARY_DOC can only live there, so an
// inbound ?namespace= pin (the kb-client always sends its configured one) must not
// misroute it. Everything else keeps the corpus default + ?namespace= override.
// Cached per type (a template's home doesn't move).
// Positive-only cache (CASE-518 review #5): we cache only types KNOWN to be
// Library-owned. A negative is NOT cached — otherwise a LIBRARY_DOC write attempted
// before the Library template exists would cache `false` forever and route to the
// corpus until process restart. Re-checking a miss each time is cheap and correct.
const libTypeCache = new Set<string>()
async function libraryOwnsType(type: string, key: string): Promise<boolean> {
  if (!NS_LIBRARY) return false
  if (libTypeCache.has(type)) return true
  const t = await wipReq('GET', `/api/template-store/templates/by-value/${type}?namespace=${NS_LIBRARY}`, key)
    .catch(() => null)
  const owns = !!(t && (t.id || t.template_id))
  if (owns) libTypeCache.add(type)
  return owns
}
async function resolveWriteNs(type: string, reqNs: string | undefined, key: string): Promise<string> {
  if (await libraryOwnsType(type, key)) return NS_LIBRARY
  return reqNs || NS_DEFAULT
}

// Registry synonym -> document_id (the v2 resolution handle, CASE-425). Every minted
// handle resolves through this one lookup — CASE-<n>, FIRESIDE-<n>, LESSON-<n>,
// DECISION-<n>, PAPER-<n> — so a read route accepts any valid handle for a document
// exactly as it accepts the canonical id (Vision.md, "References Must Resolve").
async function resolveSynonym(value: string, ns: string, key: string): Promise<string | null> {
  const d = await wipReq('POST', '/api/registry/entries/lookup/by-key', key, [{
    namespace: ns, entity_type: 'documents',
    composite_key: { value }, search_synonyms: true,
  }])
  const r = (d.results || [])[0] || {}
  return r.status === 'found' ? r.entry_id : null
}
const resolveCase = (n: number, ns: string, key: string) => resolveSynonym(`CASE-${n}`, ns, key)

async function getDoc(id: string, ns: string, key: string): Promise<AnyObj> {
  return wipReq('GET', `/api/document-store/documents/${id}?namespace=${ns}`, key)
}

// generic max(numberField) seed (best-effort; the synonym claim guards). When
// scope is given, the max is taken only within docs sharing that parent value
// (a per-parent sequence, e.g. response_seq within one case).
async function maxNumberField(templateValue: string, field: string, ns: string, key: string,
  scope?: { field: string; value: unknown }): Promise<number> {
  const filters = scope ? [{ field: `data.${scope.field}`, operator: 'eq', value: scope.value }] : []
  let mx = 0, page = 1
  for (;;) {
    // status: null spans ALL statuses (the query defaults to active-only). A
    // minted number is permanently spent once any doc holds it — including a
    // soft-deleted one whose CASE-<n> synonym is retained. Without this the
    // high-water mark regresses when the latest doc is soft-deleted, the next
    // mint re-allocates its number, and the create upserts (clobbers) the
    // retired doc as a new version instead of minting fresh (CASE-504).
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: templateValue, filters, status: null, page, page_size: 100 })
    const items: AnyObj[] = d.items || []
    for (const it of items) { const v = it.data?.[field]; if (typeof v === 'number' && v > mx) mx = v }
    if (page >= (d.pages || 1) || items.length === 0) break
    page += 1
  }
  return mx
}

// Build a minted doc's synonym: a {field}-placeholder template ({<numberField>}=n,
// other keys from the doc), else the simple "<prefix>-<n>".
function buildSynonym(cfg: { prefix?: string; synonymTemplate?: string; numberField: string },
  n: number, data: AnyObj): string {
  if (cfg.synonymTemplate)
    return cfg.synonymTemplate.replace(/\{(\w+)\}/g, (_m, k) => String(k === cfg.numberField ? n : (data[k] ?? '')))
  return `${cfg.prefix}-${n}`
}

// Resolve-then-mint a per-type numbered, gateway-born doc (CASE-481). On first
// contact (nothing matches searchFilters) → allocate per-type max+1 and claim the
// <PREFIX>-<n> synonym atomically (retry on conflict = the uniqueness guard). On
// re-contact → reuse the existing number → versions in place (idempotent). The
// minted number is THE identity field; searchFilters is only the dedup key.
// --- content identity -------------------------------------------------------
// A content hash and an identity are different keys and neither can do the
// other's job. Identity must survive an edit (it is what makes the edit a new
// VERSION rather than a new document); a content hash must change on every edit,
// which is the property identity must not have. Using a hash as identity would
// fork a document on every save — PoNIF #3's "never put changing data in
// identity fields" wearing a different hat.
//
// So this hash never touches identity. It answers one question the address
// cannot: are two records holding the same bytes under two different
// identities? That is the shape a mis-derived address produces, and it is
// invisible to a search key that is itself derived from the bad address.
//
// Computed here, over the body the KB actually stores, rather than requiring
// writers to send one — every writer gets the guard, including the browser, and
// nothing has to be rolled out first. Which revision of its source file a copy
// was taken from is a separate question: `synced_from_sha` holds that commit,
// which the writer records (kb-write.py document_revision), and `case-fetch.py
// drift` compares copies with the files at any revision.
const CONTENT_HASHED_TYPES = new Set(['DOCUMENT'])

function contentHash(body: unknown): string | null {
  if (typeof body !== 'string' || !body) return null
  return createHash('sha256').update(body, 'utf8').digest('hex')
}

/**
 * The repo-relative path — a document's address WITHIN its repository, once
 * `repo_id` says which repository that is.
 *
 * Mirrors prefix the path with the repo directory name, which is the same
 * checkout-dependent string that forked this corpus. Deriving the tail here
 * means a writer can send either form and land on the same address, so the
 * store's key and the writer's paths never have to change in step.
 *
 * Conditional on purpose. PAPER-1 predates the prefixing convention and is
 * already repo-relative ("papers/…" under origin FR-YAC): an unconditional
 * "strip the first segment" would turn it into a path no document has. Strip
 * only when the prefix is actually the origin, which also makes this idempotent.
 */
function pathTail(path: unknown, repoOrigin: unknown): string | null {
  if (typeof path !== 'string' || !path) return null
  if (typeof repoOrigin !== 'string' || !repoOrigin) return path
  const prefix = `${repoOrigin}/`
  return path.startsWith(prefix) ? path.slice(prefix.length) : path
}

/**
 * Refuse to mint a NEW identity for content that already exists under another
 * one. Returns the offending doc when the write should be rejected.
 *
 * Deliberately scoped to the mint-a-new-number path: re-writing the same content
 * to the SAME identity is an upsert and must stay one. Only the branch that is
 * about to allocate a fresh number asks this question.
 */
async function findContentTwin(
  templateValue: string, hash: string, numberField: string, ns: string, key: string,
): Promise<AnyObj | null> {
  const q = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key, {
    template_id: templateValue,
    filters: [{ field: 'data.content_hash', operator: 'eq', value: hash }],
    page: 1, page_size: 1,
  }).catch(() => null)
  const hit = (q?.items || [])[0]
  return hit && typeof hit.data?.[numberField] === 'number' ? hit : null
}

// Fields the KB CURATES and no source repo knows about. A write is a full
// replace of `data`, so any such field the writer omits is destroyed — and the
// writers that omit them are exactly the ones that cannot know them.
//
// `topics` is the case that bit: the drift gate mirrors a paper with
//   kbc kb-write.py DOCUMENT <file> --field path= --field repo_origin= \
//                                   --field repo_id= --field kind=
// and the paper's own frontmatter carries no `topics:` line, so every re-mirror
// of a changed paper silently cleared its tags. derivedTopics() could not save
// them: it derives from the INCOMING data's component/app, which DOCUMENT does
// not have, and never reads the document already in the store.
//
// This is the loss that was blamed on migrate-then-PATCH and went undiagnosed
// through two sessions. Neither of those drops anything — measured across 103
// papers, every data key preserved. The mirror upsert did, quietly, on every run.
// `repo_id` belongs here for a different reason than `topics`, and it is the more
// dangerous of the two. It is NOT re-derived — genericWrite stamps content_hash and
// path_tail, but repo_id can only come from the writer. So a writer that predates it
// STRIPS it, the document drops out of the (repo_id, path_tail) search key, every
// later write falls back to the legacy key, and the state is self-perpetuating:
// the field that would repair it is exactly the one no longer present. Measured on
// prod-test — one write from a repo_id-less writer took it off PAPER-1.
//
// `app` (DECISION-1) is the third: a project tag that writers only send when their
// repo's kb.json names a project, and that the 2026-10-14 backfill set on records
// whose source files have no such field. Session and memory mirrors (natural
// upserts, not mints) then dropped it on their next write: 87 YAC_MEMORY records
// on canonical within four days, thinning every project brief. So the carry also
// runs on the natural-upsert path (carryExisting below), not only when minting.
// Deliberately NOT here: YAC_MEMORY.doc_status. Its retirement must be undone by
// the next write of a file that came back (CASE-906).
const CURATED_FIELDS = ['topics', 'repo_id', 'app']

function carryCurated(data: AnyObj, existing: AnyObj | undefined): AnyObj {
  if (!existing?.data) return data
  let out = data
  for (const f of CURATED_FIELDS) {
    const incoming = out[f]
    const has = Array.isArray(incoming) ? incoming.length > 0 : incoming !== undefined && incoming !== null && incoming !== ''
    if (has) continue                      // an explicit value always wins
    const prior = existing.data[f]
    const priorHas = Array.isArray(prior) ? prior.length > 0 : prior !== undefined && prior !== null && prior !== ''
    if (priorHas) out = { ...out, [f]: prior }
  }
  return out
}

async function mintNumberedDoc(opts: {
  templateValue: string; numberField: string; synonymPrefix: string;
  searchFilters: AnyObj[]; data: AnyObj; metadata?: AnyObj; ns: string; key: string;
  scopeField?: string; synonymTemplate?: string;
}): Promise<{ number: number; synonym: string; document_id: string; result: string }> {
  const { templateValue, numberField, synonymPrefix, searchFilters, data, metadata, ns, key, scopeField, synonymTemplate } = opts
  const tid = await templateId(templateValue, ns, key)
  const meta = metadata ? { metadata } : {}
  const synCfg = { prefix: synonymPrefix, synonymTemplate, numberField }
  const scope = scopeField ? { field: scopeField, value: data[scopeField] } : undefined

  // An explicit number is a CORRECTION, not an allocation.
  //
  // Without this branch the gateway decides the number solely from search_key, on
  // both paths — match reuses the FOUND document's number, no-match allocates a
  // fresh one — so a caller-supplied number is discarded either way. That is what
  // makes an address change impossible: move a paper between repositories and the
  // probe misses, so naming the document you meant to update gets you a NEW one
  // instead. The corpus grows a duplicate at precisely the moment someone was
  // trying to correct it.
  //
  // The platform has no such difficulty. identity_fields is [numberField], so a
  // write carrying that number is an ordinary identity upsert — same hash, new
  // version, same document_id, existing Registry synonym still resolving. The
  // gateway was the only thing in the way.
  //
  // Only an EXISTING number is honoured. Accepting any number would let a caller
  // invent one and leave a gap behind it, which is the "never reason about the
  // next number" rule the mint exists to enforce: allocation stays the gateway's
  // job, correction becomes the caller's.
  //
  // The content-twin guard below is deliberately NOT applied here. It defends the
  // allocation of a new identity; re-writing content to the address it already
  // occupies is an upsert, not a fork.
  const explicit = data[numberField]
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    const q = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: templateValue, page: 1, page_size: 1,
        filters: [{ field: `data.${numberField}`, operator: 'eq', value: explicit }] })
    const target = (q.items || [])[0]
    if (!target) {
      throw new WipError(422,
        `${templateValue} refused: ${numberField}=${JSON.stringify(explicit)} does not exist. `
        + `An explicit ${numberField} UPDATES the document that already carries it — it cannot allocate a `
        + `new one, because allocation is the gateway's job and a caller-chosen number leaves a gap. `
        + `Omit ${numberField} to have the next one assigned.`)
    }
    const d = await wipReq('POST', '/api/document-store/documents', key, [{
      template_id: tid, namespace: ns, created_by: 'kb-gateway',
      data: carryCurated(data, target), ...meta,
    }])
    const r = (d.results || [])[0] || {}
    if (!['created', 'updated', 'unchanged', 'skipped'].includes(r.status))
      throw await writeError(`${templateValue} update at ${numberField}=${explicit}`, r, key)
    return {
      number: Number(explicit), synonym: buildSynonym(synCfg, Number(explicit), data),
      document_id: r.document_id, result: r.status,
    }
  }

  if (searchFilters.length) {
    const q = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: templateValue, filters: searchFilters, page: 1, page_size: 1 })
    const existing = (q.items || [])[0]
    if (existing && typeof existing.data?.[numberField] === 'number') {
      const num = existing.data[numberField]
      const d = await wipReq('POST', '/api/document-store/documents', key, [{
        template_id: tid, namespace: ns, created_by: 'kb-gateway',
        data: { ...carryCurated(data, existing), [numberField]: num }, ...meta,
      }])
      const r = (d.results || [])[0] || {}
      if (!['created', 'updated', 'unchanged', 'skipped'].includes(r.status))
        throw await writeError(`${templateValue} re-mint`, r, key)
      return { number: num, synonym: buildSynonym(synCfg, num, data), document_id: r.document_id, result: r.status }
    }
  }

  // About to allocate a NEW identity. If these exact bytes already live under a
  // different one, that is a fork — almost always a mis-derived address (a
  // second clone, a rename) rather than a genuinely new document. Reject with
  // the existing handle so the writer can correct the address instead of the
  // corpus growing a second answer to the same question. CASE-825: eighteen
  // papers were minted this way, silently, and each clone's own gate then read
  // its own set as clean.
  const twinHash = data.content_hash
  if (typeof twinHash === 'string' && twinHash) {
    const twin = await findContentTwin(templateValue, twinHash, numberField, ns, key)
    if (twin) {
      const handle = buildSynonym(synCfg, twin.data[numberField], twin.data)
      throw new WipError(409,
        `${templateValue} refused: identical content already exists as ${handle} `
        + `(${Object.entries(searchFilters.reduce((a: AnyObj, f: AnyObj) => (a[String(f.field).replace(/^data\./, '')] = f.value, a), {}))
            .map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')} did not match it). `
        + `Writing the same content under a second identity forks the corpus; correct the address, or PATCH ${handle}.`)
    }
  }

  let n = (await maxNumberField(templateValue, numberField, ns, key, scope)) + 1
  for (let i = 0; i < ALLOC_MAX_RETRIES; i++) {
    const synonym = buildSynonym(synCfg, n, data)
    const d = await wipReq('POST', '/api/document-store/documents', key, [{
      template_id: tid, namespace: ns, created_by: 'kb-gateway',
      data: { ...data, [numberField]: n }, ...meta, synonyms: [{ value: synonym }],
    }])
    const r = (d.results || [])[0] || {}
    if (r.status === 'created' || r.status === 'updated')
      return { number: n, synonym, document_id: r.document_id, result: r.status }
    if (r.error_code === 'synonym_conflict' || /different entry/.test(r.error || '')) { n += 1; continue }
    throw await writeError(`${templateValue} mint at ${synonym}`, r, key)
  }
  throw new WipError(503, `${templateValue} allocation exhausted ${ALLOC_MAX_RETRIES} retries`)
}

// Per-type write config (CASE-481/482) lives as first-class WRITE_POLICY
// DOCUMENTS — not gateway code, not template metadata. Each policy doc is
// { doc_type, write_mode, number_field, synonym_prefix, search_key }; a
// write_mode of 'mint' means allocate a per-type number, else (or absent) the
// type writes by its natural identity. Loaded once per namespace and cached.
// Adding a mint type = add a WRITE_POLICY doc (a bootstrap seed), never a code edit.
// scopeField: when set, the number is a per-parent sequence (max within docs
// sharing the same data[scopeField]) — e.g. CASE_RESPONSE.response_seq scoped by
// case_number. synonymTemplate: when set, the synonym is the template with {field}
// placeholders filled from the doc ({<numberField>} = the minted n) — e.g.
// "CASE-{case_number}#{response_seq}"; else it is "<prefix>-<n>".
type MintCfg = { numberField: string; prefix: string; searchKey: string[]; searchKeyFallback?: string[]; scopeField?: string; synonymTemplate?: string }
const policyCache = new Map<string, Map<string, MintCfg>>()
async function loadPolicies(ns: string, key: string): Promise<Map<string, MintCfg>> {
  const hit = policyCache.get(ns)
  if (hit) return hit
  const m = new Map<string, MintCfg>()
  try {
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: 'WRITE_POLICY', filters: [], page: 1, page_size: 100 })
    for (const it of (d.items || []) as AnyObj[]) {
      const p = it.data || {}
      if (p.doc_type && p.write_mode === 'mint' && p.number_field)
        m.set(p.doc_type, {
          numberField: p.number_field, prefix: p.synonym_prefix, searchKey: p.search_key || [],
          searchKeyFallback: p.search_key_fallback || undefined,
          scopeField: p.scope_field || undefined, synonymTemplate: p.synonym_template || undefined,
        })
    }
    policyCache.set(ns, m)  // cache only on success — a transient error retries next write
  } catch (e) {
    // No WRITE_POLICY template/docs (un-migrated namespace) → every type writes
    // natural. Warn so a missing-policy misconfiguration isn't silent.
    console.warn(`[kb-gateway] WRITE_POLICY load failed for ns=${ns}; treating all types as natural: ${(e as Error).message}`)
  }
  return m
}
async function writeConfig(type: string, ns: string, key: string): Promise<MintCfg | null> {
  return (await loadPolicies(ns, key)).get(type) || null
}

// --- topic fallback -------------------------------------------------------
// A doc whose template offers a topic field but whose author left it empty is
// invisible to topic navigation, and the facet is only as good as its coverage.
// So a write with no topics gets a baseline derived from the facets the doc
// already carries.
//
// The component/app -> topic mapping is NOT held here. It lives in the topic
// vocabulary itself, as term aliases: the term `mcp` carries the alias
// `mcp-server`, so a case filed against component `mcp-server` resolves to it.
// That keeps one statement of the mapping — adding an alias to the vocabulary
// teaches every writer at once, and there is no second copy in this file to
// drift out of step with it.
//
// Which vocabulary is likewise read off the template's own field definition
// rather than named here, so this code carries no knowledge of a specific
// terminology, only of the shape "an array-of-terms field called topics".
const TOPIC_FIELD = 'topics'
// Deliberately a short, closed list rather than "every field that happens to
// resolve": a facet not meant as a subject would tag documents silently and
// wrongly, and a wrong topic is worse than a missing one because it surfaces
// the doc under a subject it has nothing to do with.
const TOPIC_SOURCE_FIELDS = ['component', 'app']
const TOPIC_MAX = 6

// value-or-alias (lowercased) -> canonical term value, per terminology.
// `null` caches "this template has no topic field", so the common case costs
// nothing after the first write.
const topicVocabCache = new Map<string, Map<string, string> | null>()

async function topicVocab(tpl: AnyObj, ns: string, key: string): Promise<Map<string, string> | null> {
  const field = (tpl.fields || []).find((f: AnyObj) => f.name === TOPIC_FIELD && f.array_item_type === 'term')
  const ref = field?.array_terminology_ref
  if (!ref) return null
  const ck = `${ns}/${ref}`
  if (topicVocabCache.has(ck)) return topicVocabCache.get(ck) || null
  try {
    // Terms must be listed from the namespace that OWNS the terminology. A
    // cross-namespace list (library asking for a kb vocabulary) answers 200
    // with zero items rather than an error, which would read as "no aliases
    // are configured" and silently disable the fallback. The terminology
    // resolves from any namespace and reports its home, so ask it first.
    const term = await wipReq('GET', `/api/def-store/terminologies/${ref}?namespace=${ns}`, key)
    const homeNs = term.namespace || ns
    const d = await wipReq('GET',
      `/api/def-store/terminologies/${ref}/terms?namespace=${homeNs}&page_size=1000`, key)
    const items: AnyObj[] = d.items || []
    if (!items.length) {
      // Distinguish "vocabulary is empty" from "every doc happens to be
      // untaggable" — the two look identical downstream.
      console.warn(`[kb-gateway] topic vocabulary ${ref} resolved to 0 terms in ${homeNs}; topic fallback disabled`)
      topicVocabCache.set(ck, null)
      return null
    }
    const m = new Map<string, string>()
    for (const t of items) {
      const v = String(t.value)
      m.set(v.toLowerCase(), v)
      for (const a of (t.aliases || [])) m.set(String(a).toLowerCase(), v)
    }
    topicVocabCache.set(ck, m)
    return m
  } catch (e) {
    // A transient def-store failure must not fail the write — the doc is still
    // correct without topics, and the sweep re-tags it later. Not cached, so
    // the next write retries.
    console.warn(`[kb-gateway] topic vocabulary ${ref} unreadable; writing without topics: ${(e as Error).message}`)
    return null
  }
}

// Returns the topics to write, or null to leave the field alone. An explicit
// value always wins: the author said what the doc is about, and a derived
// baseline must never overwrite that.
async function derivedTopics(tpl: AnyObj, data: AnyObj, ns: string, key: string): Promise<string[] | null> {
  const supplied = data[TOPIC_FIELD]
  if (Array.isArray(supplied) ? supplied.length : supplied != null) return null
  const vocab = await topicVocab(tpl, ns, key)
  if (!vocab) return null
  const out: string[] = []
  for (const f of TOPIC_SOURCE_FIELDS) {
    const raw = data[f]
    if (typeof raw !== 'string') continue
    // component is a comma list on some types and a single value on others.
    for (const part of raw.split(',')) {
      const hit = vocab.get(part.trim().toLowerCase())
      if (hit && !out.includes(hit)) out.push(hit)
    }
  }
  return out.length ? out.slice(0, TOPIC_MAX) : null
}

// The single generic write seam (CASE-482): mint a per-type number when the type
// has write config (resolve-then-mint by its search key), else upsert by the
// template's natural identity. Every write verb routes through here — no bespoke
// per-type mint/upsert logic survives in the handlers.
async function genericWrite(type: string, data: AnyObj, opts: { metadata?: AnyObj; ns: string; key: string }): Promise<{ document_id: string; result: string; number?: number; synonym?: string }> {
  const { ns, key, metadata } = opts
  // A natural upsert replaces `data` too, so carry the curated fields here, before
  // derivedTopics: a derived baseline must not count as the writer's own topics
  // and so overwrite tags someone curated. (Mint types carry inside mintNumberedDoc.)
  if (!(await writeConfig(type, ns, key))) data = carryCurated(data, await findByIdentity(type, data, ns, key))
  // Derive here rather than in the route handler so every writer gets the same
  // baseline — the served client, the browser bridge, and anything added later
  // — instead of each having to remember to tag.
  const topics = await derivedTopics(await getTemplate(type, ns, key), data, ns, key)
  if (topics) data = { ...data, [TOPIC_FIELD]: topics }
  // Stamp the content hash before the write so the value stored and the value
  // the fork guard compares are the same one, always, for every writer.
  if (CONTENT_HASHED_TYPES.has(type) && data.content_hash === undefined) {
    const h = contentHash(data.body)
    if (h) data = { ...data, content_hash: h }
  }
  // Derive the repo-relative path. Both the prefixed form a mirror sends today
  // and a bare repo-relative one land on the same value, so writers never have
  // to change in step with the store — the coordination this would otherwise
  // need is deleted rather than scheduled.
  if (CONTENT_HASHED_TYPES.has(type) && data.path_tail === undefined) {
    const t = pathTail(data.path, data.repo_origin)
    if (t) data = { ...data, path_tail: t }
  }
  const cfg = await writeConfig(type, ns, key)
  if (cfg) {
    // A search key is only usable if the incoming write carries every component.
    // When it does not — an older writer that has not started sending repo_id —
    // fall back to the key the policy declares for that case rather than
    // filtering on undefined, which matches nothing and mints a duplicate. That
    // is the CASE-825 failure re-created by the fix meant to prevent it.
    const complete = (k: string[]) => k.length > 0 && k.every((f) => data[f] !== undefined && data[f] !== null && data[f] !== '')
    const effectiveKey = complete(cfg.searchKey) ? cfg.searchKey
      : (complete(cfg.searchKeyFallback || []) ? cfg.searchKeyFallback! : cfg.searchKey)
    if (effectiveKey !== cfg.searchKey) {
      console.warn(`[kb-gateway] ${type}: search key ${JSON.stringify(cfg.searchKey)} incomplete on this write; `
        + `falling back to ${JSON.stringify(effectiveKey)}`)
    }
    const searchFilters = effectiveKey.map((f) => ({ field: `data.${f}`, operator: 'eq', value: data[f] }))
    const m = await mintNumberedDoc({
      templateValue: type, numberField: cfg.numberField, synonymPrefix: cfg.prefix,
      searchFilters, data, metadata, ns, key,
      scopeField: cfg.scopeField, synonymTemplate: cfg.synonymTemplate,
    })
    return { document_id: m.document_id, result: m.result, number: m.number, synonym: m.synonym }
  }
  const tid = await templateId(type, ns, key)
  const d = await wipReq('POST', '/api/document-store/documents', key, [{
    template_id: tid, namespace: ns, created_by: 'kb-gateway', data, ...(metadata ? { metadata } : {}),
  }])
  const r = (d.results || [])[0] || {}
  if (!['created', 'updated', 'unchanged', 'skipped'].includes(r.status))
    throw await writeError(`${type} write`, r, key)
  return { document_id: r.document_id, result: r.status }
}

// The stored document this write would update, located by the template's
// identity fields, or undefined: no identity fields (append-only), a write that
// lacks one of them, or no such document yet. A term-valued identity field is
// compared by its stored spelling, so an alias that differs finds nothing; the
// write still lands on the right document (WIP hashes the resolved term), it
// just carries nothing.
async function findByIdentity(type: string, data: AnyObj, ns: string, key: string): Promise<AnyObj | undefined> {
  const idf = ((await getTemplate(type, ns, key)).identity_fields || []) as string[]
  if (!idf.length || !idf.every((f) => data[f] !== undefined && data[f] !== null && data[f] !== '')) return undefined
  const q = await wipReq('POST', `/api/document-store/documents/query?namespace=${encodeURIComponent(ns)}`, key, {
    template_id: await templateId(type, ns, key),
    filters: idf.map((f) => ({ field: `data.${f}`, operator: 'eq', value: data[f] })),
    page: 1, page_size: 1,
  }).catch(() => null)
  return (q?.items || [])[0]
}

// Resolve a logical reference to a document_id, generically: query the target
// template by its FIRST-CLASS identity field (identity_fields[0]). No per-type
// knowledge — the schema says how a type is identified. (CASE-482 edge-intent.)
async function resolveRef(targetType: string, targetKey: unknown, ns: string, key: string): Promise<string | null> {
  const t = await getTemplate(targetType, ns, key)
  const idField = (t.identity_fields || [])[0]
  if (!idField || targetKey === undefined || targetKey === null) return null
  const q = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key, {
    template_id: targetType,
    filters: [{ field: `data.${idField}`, operator: 'eq', value: identityValue(t, idField, targetKey) }],
    page: 1, page_size: 1,
  })
  return (q.items || [])[0]?.document_id || null
}

// Persist one edge (source -> target) of an edge type. Idempotent: edge identity
// is [source_ref, target_ref], versioned:false → re-writes overwrite in place.
async function writeEdge(edgeType: string, sourceId: string, targetId: string, ns: string, key: string): Promise<void> {
  const tid = await templateId(edgeType, ns, key)
  const d = await wipReq('POST', '/api/document-store/documents', key, [{
    template_id: tid, namespace: ns, created_by: 'kb-gateway',
    data: { source_ref: sourceId, target_ref: targetId },
    metadata: { edge_kind: edgeType, loader: 'kb-gateway' },
  }])
  const r = (d.results || [])[0] || {}
  if (!['created', 'updated', 'unchanged', 'skipped'].includes(r.status))
    throw new WipError(502, `${edgeType} edge failed: ${r.error || JSON.stringify(r)}`)
}

// Apply a list of logical edge-intents from a just-written source doc. Each is
// { type, target_type, target_key }; the source is always the written doc
// (source -> target). Unresolved targets are reported, not fatal (mirrors the
// loaders' "prior not present yet -> skipped; converges on re-write").
// Edge-write REJECTIONS are per-edge too (CASE-630): the source doc and any
// earlier edges have already persisted, so aborting the request as a 5xx made
// the caller misread a validation rejection as transport failure and retry
// with a duplicating re-post. The write returns 200 with per-edge status —
// the platform's own bulk-first convention — and a failed intent is retried
// via POST /edges, not by re-creating the document.
async function applyEdges(sourceId: string, edges: AnyObj[], ns: string, key: string): Promise<AnyObj[]> {
  const out: AnyObj[] = []
  for (const e of edges) {
    const targetId = await resolveRef(String(e.target_type), e.target_key, ns, key)
    if (!targetId) { out.push({ type: e.type, target_key: e.target_key, status: 'target_not_found' }); continue }
    try {
      await writeEdge(String(e.type), sourceId, targetId, ns, key)
      out.push({ type: e.type, target_key: e.target_key, status: 'linked' })
    } catch (err) {
      out.push({ type: e.type, target_key: e.target_key, status: 'error', error: (err as Error).message })
    }
  }
  return out
}


const router = Router()

function callerKey(req: Request, res: Response): string | null {
  const key = (req.header('x-api-key') || '').trim()
  if (!key) {
    res.status(401).json({ error: 'X-API-Key required — the gateway executes WIP calls with the caller\'s key' })
    return null
  }
  return key
}

// POST /write/:type — the single typed-write surface (CASE-482). Structured data
// in (the client owns all source parsing/validation); the gateway persists:
// mint or natural-upsert per the type's WRITE_POLICY, then links any edge-intents.
// Two shapes:
//   create/upsert: { data: {...}, metadata?, edges?: [{type, target_type, target_key}] }
//   partial patch: { patch: {...}, match: {<field>: value, ...} } — resolve the ONE
//                  doc every match field names (AND; a match several docs satisfy
//                  is refused with 409), apply an RFC-7396 merge patch (if_match +
//                  retry on concurrency). Used for field updates like a case status
//                  change.
// Each edge is written source(the new doc) -> target(resolved by the target
// type's identity field). Unresolved targets are reported, not fatal.
router.post('/write/:type', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const type = req.params.type
  // A claim is written only through POST /claims/:n/:kind, which checks it against
  // the kind's rule (holders, exclusions) and serialises changes per case. Written
  // here, a claim would hold the case without that check.
  if (type === 'CASE_CLAIM') {
    return res.status(409).json({
      error_code: 'use_claims',
      error: 'CASE_CLAIM is not written directly: use kb-write.py CLAIM acquire|renew|park|release '
        + '<case> <kind> (POST /claims/:n/:kind), which applies the claim rules',
    })
  }
  // Route by the type's home namespace (CASE-518): Library-owned types → the
  // Library namespace, everything else → corpus (with the ?namespace= override).
  let ns: string
  try {
    ns = await resolveWriteNs(type, req.query.namespace ? String(req.query.namespace) : undefined, key)
  } catch (e) {
    const we = e as WipError
    return res.status(we.status || 502).json({ error: we.message })
  }
  const b: AnyObj = req.body || {}

  // --- patch mode: partial update of an existing doc, located by a match field ---
  if (b.patch && typeof b.patch === 'object' && !Array.isArray(b.patch)) {
    const match: AnyObj = b.match || {}
    const problem = validateMatch(match)
    if (problem) {
      res.status(problem.status).json({ error: problem.error })
      return
    }
    const where = describeMatch(match)
    try {
      // A match on an integer field may be spelled as the KB prints it
      // (case_number=CASE-1179): matched as the number, like an edge target.
      if (!('document_id' in match)) {
        const tpl = await getTemplate(type, ns, key)
        for (const k of Object.keys(match)) match[k] = identityValue(tpl, k, match[k])
      }
      for (let attempt = 0; attempt < PATCH_MAX_RETRIES; attempt++) {
        // match on document_id fetches directly — the escape hatch for types
        // whose identity is composite (FLAG_RECORD: [flag_type, flagged_document]),
        // where no single data field locates the doc. The flags dispatcher
        // consumes a flag by the id the /flags projection returned.
        let doc: AnyObj | undefined
        if ('document_id' in match) {
          try {
            doc = await wipReq('GET', `/api/document-store/documents/${match.document_id}?namespace=${ns}`, key)
          } catch (e) {
            if (!isNotFound(e)) throw e // an outage is not "not found"; 404 → below
          }
        } else {
          // Every match field filters; the query (active documents) must find
          // exactly one document. An ambiguous match is refused, never resolved
          // to whichever document the query happened to return first.
          const q = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
            { template_id: type, filters: matchFilters(match), page: 1, page_size: MATCH_PAGE_SIZE })
          const outcome = resolveMatch((q.items || []) as AnyObj[], Number(q.total ?? 0))
          if (outcome.kind === 'ambiguous') {
            res.status(409).json({
              error_code: 'ambiguous_match',
              error: `${type} where ${where} matches ${outcome.count} documents in ${ns} — `
                + 'name the type\'s identity in full (every --match field) or match on document_id',
            })
            return
          }
          if (outcome.kind === 'one') doc = outcome.doc
        }
        if (!doc) {
          res.status(404).json({ error: `${type} where ${where} not found in ${ns}` })
          return
        }
        const d = await wipReq('PATCH', `/api/document-store/documents?namespace=${ns}`, key,
          [{ document_id: doc.document_id, patch: b.patch, if_match: doc.version }])
        const r = (d.results || [])[0] || {}
        if (r.status === 'updated' || r.status === 'unchanged') {
          res.json({ type, document_id: doc.document_id, result: r.status, patched: true })
          return
        }
        if (r.error_code === 'concurrency_conflict') continue
        res.status(statusForErrorCode(r.error_code)).json({
          error_code: r.error_code || undefined,
          error: `${type} patch failed: ${r.error || JSON.stringify(r)}`,
        })
        return
      }
      res.status(409).json({ error: `${type} patch still conflicting after ${PATCH_MAX_RETRIES} retries` })
    } catch (e) {
      res.status(errStatus(e)).json({ error: (e as Error).message })
    }
    return
  }

  // --- create / upsert mode ---
  let data: AnyObj = b.data || {}
  if (typeof data !== 'object' || Array.isArray(data) || !Object.keys(data).length) {
    res.status(422).json({ error: 'data (non-empty object) is required' })
    return
  }
  const edges: AnyObj[] = Array.isArray(b.edges) ? b.edges : []
  try {
    // A writer's configured project (kb.json `project`) tags the document with
    // `app` when its type has the field and the document names none — so a repo's
    // sessions, lessons and memories become that project's memory without every
    // writer remembering to tag. An explicit `app` always wins.
    const project = typeof b.project === 'string' ? b.project.trim() : ''
    if (project && data.app === undefined && (await liveField(type, ns, key, 'app'))) {
      data = { ...data, app: project }
    }
    const w = await genericWrite(type, data, { metadata: b.metadata, ns, key })
    const edgeResults = edges.length ? await applyEdges(w.document_id, edges, ns, key) : []
    // A flag gets its FLAGGED_FROM edge even when the writer did not ask for one:
    // the doc page lists flags by that edge. Reported like any edge, never fatal.
    const flagTarget = derivedFlagTarget(type, data, edges)
    if (flagTarget) edgeResults.push(await derivedFlagEdge(w.document_id, flagTarget, ns, key))
    res.json({ type, ...w, ...(edgeResults.length ? { edges: edgeResults } : {}) })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// GET /read/:type — the generic typed-READ surface, symmetric to POST /write/:type
// (CASE-683). Read/write parity as an invariant: every type the client can WRITE it
// can READ, by construction — no bespoke per-type endpoint, so a new type is readable
// the day it becomes writable. The purpose-built read verbs (/cases, /journeys/:day,
// /firesides, /library-docs, /sessions, /flags) keep their earned projections; this is
// the long-tail floor, deliberately shapeless. Every non-reserved query param becomes
// an eq-filter on data.<param>, so a type's identity fields filter for free
// (/read/YAC_MEMORY?owner=FRanC, /read/GIT_STATS_SNAPSHOT?snapshot_date=…&repo=…) with
// zero per-type code. Namespace routing reuses the write side's resolver (CASE-518),
// so DOCUMENT (papers) and Library-owned types land in the right namespace. Rows are
// returned raw — no shaping. Default read-allowed for every real type; a per-type read
// policy is a knob to add THEN if a type ever needs restricted reads, not now.
// `version=N` reads one earlier version, `versions=1` lists them (CASE-1645): both
// need the filters to match exactly one document.
const READ_RESERVED = new Set(['namespace', 'page', 'page_size', 'version', 'versions'])
router.get('/read/:type', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const type = req.params.type
  const reqNs = req.query.namespace ? String(req.query.namespace) : undefined
  let ns: string
  try {
    ns = await resolveWriteNs(type, reqNs, key)
  } catch (e) {
    return res.status((e as WipError).status || 502).json({ error: (e as Error).message })
  }
  // Validate the type resolves to a real template → a clean 404 for unknown types,
  // rather than an opaque store error on template_id.
  try {
    await templateId(type, ns, key)
  } catch (e) {
    if (isNotFound(e)) return res.status(404).json({ error: `unknown type '${type}' in namespace ${ns}` })
    return res.status(errStatus(e)).json({ error: (e as Error).message })
  }
  const { page, pageSize } = pageParams(req)
  const filters: AnyObj[] = []
  for (const [k, v] of Object.entries(req.query)) {
    if (READ_RESERVED.has(k) || v == null) continue
    const s = String(v).trim()
    // A term field matches the TERM, not a spelling: stored values keep whatever
    // alias the writer used (kb / KB / wip-kb are one KB_APP term), so an eq on
    // data.<field> silently misses every other spelling. A value that names no term
    // falls through to the spelling match below, so nothing that matched before
    // stops matching.
    const tf = await liveField(type, ns, key, k)
    if (tf?.type === 'term' && tf.terminology_ref && s) {
      const term = await resolveTerm(tf.terminology_ref, s, key)
      if (term?.term_id) {
        filters.push({ field: 'term_references.term_id', operator: 'eq', value: term.term_id })
        continue
      }
    }
    // Query params always arrive as strings, but a mint type's <type>_number identity
    // field is stored as a JSON number — an eq against the string form can never match,
    // which silently made every numeric identity field unfilterable. Match BOTH
    // representations via `in` so a genuinely-string field that happens to hold digits
    // keeps matching too. The round-trip check (String(n) === s) keeps non-canonical
    // forms ("007", "1e3") on the string path, where they belong.
    const n = Number(s)
    if (s !== '' && Number.isFinite(n) && String(n) === s)
      filters.push({ field: `data.${k}`, operator: 'in', value: [s, n] })
    // A boolean field (AGENT_IDENTITY.active) is stored as a JSON boolean, which the
    // string "true" never equals: match both, as for numbers.
    else if (s === 'true' || s === 'false')
      filters.push({ field: `data.${k}`, operator: 'in', value: [s, s === 'true'] })
    else
      filters.push({ field: `data.${k}`, operator: 'eq', value: String(v) })
  }
  const wantVersion = req.query.version !== undefined
  const wantList = req.query.versions !== undefined
  if (wantVersion || wantList) {
    const n = wantVersion ? parseVersion(req.query.version) : null
    if (wantVersion && n === null) return res.status(400).json({ error: 'version must be a positive integer' })
    try {
      const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
        { template_id: type, filters, page: 1, page_size: 10 })
      const what = `${type} with ${filters.length ? 'these filters' : 'no filters'} in ${ns}`
      const one = singleDocument(d.items || [], Number(d.total || 0), what)
      if ('refused' in one) return res.status(one.refused.status).json(one.refused.body)
      const get = (path: string) => wipReq('GET', path, key)
      const a = n !== null
        ? await readVersion(get, type, ns, one.doc, n)
        : await listVersions(get, type, ns, one.doc)
      return res.status(a.status).json(a.body)
    } catch (e) {
      return res.status(errStatus(e)).json({ error: (e as Error).message })
    }
  }
  try {
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: type, filters, page, page_size: pageSize })
    res.json({
      type, namespace: ns, total: d.total, page: d.page, pages: d.pages,
      items: (d.items || []).map((it: AnyObj) => ({
        document_id: it.document_id, version: it.version,
        data: it.data || {}, metadata: it.metadata || {},
        created_at: it.created_at, updated_at: it.updated_at,
      })),
    })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// ---------------------------------------------------------------------------
// Edge surface (CASE-630): attach/inspect edges on EXISTING docs — the
// sanctioned recovery for a failed edge intent from /write/:type (before this,
// the only "retry" was a duplicating document re-post).

// Resolve a doc handle to a document_id: a raw id passes through; anything
// else resolves as a Registry synonym (the CASE-425 pattern) — CASE-627,
// the scoped CASE-629#1, LESSON-12, etc. Session ids are NOT synonyms:
// SESSION mirrors are upserted by their natural identity (data.session_id)
// and never claim a Registry entry, so a session-id-shaped handle that
// misses the synonym lookup falls back to the same identity-field query the
// write path's edge intents use (CASE-669 — the read path previously
// covered only synonyms, making session ids unresolvable despite being
// documented handles).
// The FLAGGED_FROM edge (flag → flagged document) a FLAG_RECORD gets from the
// gateway when its writer did not pass one (see server/lib/flag-edge.ts). The
// target is a document ID or a handle such as CASE-<n>; an unresolvable one, or a
// rejected edge, is reported per edge and does not fail the flag's write.
async function derivedFlagEdge(flagId: string, target: string, ns: string, key: string): Promise<AnyObj> {
  const base = { type: FLAG_EDGE, target_key: target, derived: true }
  try {
    const targetId = await resolveHandle(target, ns, key)
    if (!targetId) return { ...base, status: 'target_not_found' }
    await writeEdge(FLAG_EDGE, flagId, targetId, ns, key)
    return { ...base, status: 'linked' }
  } catch (err) {
    return { ...base, status: 'error', error: (err as Error).message }
  }
}

async function resolveHandle(handle: string, ns: string, key: string): Promise<string | null> {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(handle)) return handle
  const d = await wipReq('POST', '/api/registry/entries/lookup/by-key', key, [{
    namespace: ns, entity_type: 'documents',
    composite_key: { value: handle }, search_synonyms: true,
  }])
  const r = (d.results || [])[0] || {}
  if (r.status === 'found') return r.entry_id
  // <ROLE>-<YYYYMMDD>-<HHMMSS> (legacy sessions used minute precision).
  if (/^[a-z][a-z0-9-]*-\d{8}-\d{4,6}$/i.test(handle)) {
    return resolveRef('SESSION', handle, ns, key)
  }
  return null
}

// POST /edges  { type, source, target } — source/target are document_ids or
// Registry synonyms. Naturally idempotent: the KB edge types are
// versioned:false with identity [source_ref, target_ref], so re-adding an
// existing edge overwrites in place (status 'linked' either way).
router.post('/edges', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const b: AnyObj = req.body || {}
  const type = String(b.type || '').trim()
  const source = String(b.source || '').trim()
  const target = String(b.target || '').trim()
  if (!type || !source || !target) {
    return res.status(422).json({ error: 'type, source and target are required' })
  }
  const ns = String(req.query.namespace || NS_DEFAULT)
  try {
    const sourceId = await resolveHandle(source, ns, key)
    if (!sourceId) return res.status(404).json({ error: `source ${source} not found in ${ns}` })
    const targetId = await resolveHandle(target, ns, key)
    if (!targetId) return res.status(404).json({ error: `target ${target} not found in ${ns}` })
    await writeEdge(type, sourceId, targetId, ns, key)
    res.json({ type, source, target, source_id: sourceId, target_id: targetId, status: 'linked' })
  } catch (e) {
    // writeEdge failures are platform VALIDATION rejections (e.g. endpoint
    // family), not transport — 422, with the platform's message passed through.
    const msg = (e as Error).message
    res.status(e instanceof WipError ? 422 : 500).json({ error: msg })
  }
})

// GET /edges/:handle — every edge touching the doc (either direction), so a
// failed/forgotten intent is diagnosable without a raw document-store read.
router.get('/edges/:handle', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const ns = String(req.query.namespace || NS_DEFAULT)
  try {
    const id = await resolveHandle(String(req.params.handle), ns, key)
    if (!id) return res.status(404).json({ error: `${req.params.handle} not found in ${ns}` })
    const d = await wipReq('GET', `/api/document-store/documents/${id}/relationships?namespace=${ns}`, key)
    res.json({ handle: req.params.handle, document_id: id, relationships: d })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// ---------------------------------------------------------------------------
// Phase 3 (CASE-464): read API — the surface /catch-up & friends re-source
// from once FS reads retire (kb-only blocker 6). Thin projections over
// documents/query; caller's key, page_size capped at the platform's 100.

function pageParams(req: Request): { page: number; pageSize: number } {
  const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1)
  const pageSize = Math.min(100, Math.max(1, parseInt(String(req.query.page_size || '50'), 10) || 50))
  return { page, pageSize }
}

function caseProjection(it: AnyObj): AnyObj {
  const d = it.data || {}
  return {
    case: d.case_number, title: d.title, status: d.status,
    severity: d.severity || '', type: d.type || '', component: d.component || '',
    filed_by: d.filed_by || '', app: d.app || '', target_yac: d.target_yac || '',
    document_id: it.document_id, doc_version: it.version, updated_at: it.updated_at,
  }
}

// Case threads for a list, read from reporting: one query for a page of cases
// instead of a document query that would carry every response's body just to
// count them. Null when reporting cannot answer (a corpus without the table yet,
// reporting down): the list then carries no thread fields rather than wrong ones.
// The reporting query endpoint's ceiling for max_rows (it refuses more with 422).
const REPORTING_MAX_ROWS = 50000
async function readThreads(nums: number[], ns: string, key: string): Promise<Map<number, ThreadEntry[]> | null> {
  const out = new Map<number, ThreadEntry[]>()
  if (!nums.length) return out
  try {
    const d = await wipReq('POST', '/api/reporting-sync/query', key, {
      namespace: ns, max_rows: REPORTING_MAX_ROWS,
      sql: `SELECT case_number, response_kind, response_seq, author, ${SQL_QUESTIONS} AS questions,`
        + ` ${SQL_OWNER_ANSWER} AS owner_answer FROM doc_case_response`
        + ` WHERE status = 'active' AND case_number IN (${nums.map((n) => Math.trunc(n)).join(',')})`,
    })
    for (const r of (d.rows || []) as AnyObj[]) {
      const list = out.get(Number(r.case_number)) || []
      list.push({
        response_kind: String(r.response_kind), response_seq: Number(r.response_seq),
        author: r.author ?? null, questions: r.questions == null ? null : Number(r.questions),
        owner_answer: r.owner_answer === true,
      })
      out.set(Number(r.case_number), list)
    }
    return out
  } catch (e) {
    console.warn(`[kb-gateway] case threads unavailable in ${ns}: ${(e as Error).message}`)
    return null
  }
}

// Open cases with no respond and no implement or close response: the cases that
// may be unanswered. A pre-thread reopen among them is removed afterwards by the
// history check. Null when reporting cannot answer.
async function unansweredCandidates(ns: string, key: string): Promise<number[] | null> {
  try {
    const d = await wipReq('POST', '/api/reporting-sync/query', key, {
      namespace: ns, max_rows: REPORTING_MAX_ROWS,
      sql: `SELECT c.case_number FROM doc_case_record c WHERE c.status = 'active' AND c.data_status = 'open'`
        + ` AND NOT EXISTS (SELECT 1 FROM doc_case_response r WHERE r.case_number = c.case_number`
        + ` AND r.status = 'active' AND r.response_kind IN ('respond', 'implement', 'close'))`,
    })
    return ((d.rows || []) as AnyObj[]).map((r) => Number(r.case_number)).filter(Number.isFinite)
  } catch (e) {
    console.warn(`[kb-gateway] unanswered candidates unavailable in ${ns}: ${(e as Error).message}`)
    return null
  }
}

const SQL_QUESTIONS = sqlQuestions()
const SQL_ANSWERS_OWNER = sqlAnswersOwner
const SQL_OWNER_ANSWER = sqlOwnerAnswer()

// Cases whose latest questions nothing has settled and which are not finished:
// the candidates for `GET /cases?questions=1` (case-thread.ts awaitingOwner).
async function awaitingOwnerCandidates(ns: string, key: string): Promise<number[] | null> {
  try {
    const d = await wipReq('POST', '/api/reporting-sync/query', key, {
      namespace: ns, max_rows: REPORTING_MAX_ROWS,
      sql: `SELECT c.case_number FROM doc_case_record c`
        + ` JOIN (SELECT case_number, max(response_seq) AS asked FROM doc_case_response`
        + `   WHERE status = 'active' AND ${SQL_QUESTIONS} > 0 GROUP BY case_number) q ON q.case_number = c.case_number`
        + ` WHERE c.status = 'active' AND c.data_status NOT IN ('implemented', 'closed')`
        + ` AND NOT EXISTS (SELECT 1 FROM doc_case_response p WHERE p.case_number = c.case_number`
        + `   AND p.status = 'active' AND p.response_seq > q.asked AND ${SQL_ANSWERS_OWNER('p.')})`,
    })
    return ((d.rows || []) as AnyObj[]).map((r) => Number(r.case_number)).filter(Number.isFinite)
  } catch (e) {
    console.warn(`[kb-gateway] questions candidates unavailable in ${ns}: ${(e as Error).message}`)
    return null
  }
}

// The workflow statuses a case had before its current version. Read only for a row
// the thread cannot settle (summariseThread's needsHistory): reporting keeps the
// latest version only, so each earlier version is one read. Capped, newest first.
const HISTORY_MAX_VERSIONS = 25
async function earlierStatuses(documentId: string, ns: string, key: string): Promise<string[]> {
  try {
    const v = await wipReq('GET', `/api/document-store/documents/${documentId}/versions?namespace=${encodeURIComponent(ns)}`, key)
    const cur = Number(v.current_version)
    const older = ((v.versions || []) as AnyObj[]).map((x) => Number(x.version))
      .filter((n) => n < cur).sort((a, b) => b - a).slice(0, HISTORY_MAX_VERSIONS)
    const out: string[] = []
    for (const n of older) {
      const doc = await wipReq('GET', `/api/document-store/documents/${documentId}/versions/${n}?namespace=${encodeURIComponent(ns)}`, key)
      out.push(String(doc.data?.status || ''))
      if (out[out.length - 1] === 'implemented' || out[out.length - 1] === 'closed') break
    }
    return out
  } catch (e) {
    console.warn(`[kb-gateway] history of ${documentId} unavailable: ${(e as Error).message}`)
    return []
  }
}

// GET /cases?status=&since=&unanswered=1&questions=1&claimed=held|none&page=&page_size=  (since: ISO date, on updated_at)
// Each item carries its thread when reporting can read it: responses (counts by
// kind), reopened, reanswered, unanswered, awaiting_owner, open_questions.
// unanswered=1 lists only open cases that were never answered and are not
// reopens; questions=1 only cases whose questions to the owner wait for an answer.
router.get('/cases', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const ns = String(req.query.namespace || NS_DEFAULT)
  const { page, pageSize } = pageParams(req)
  const filters: AnyObj[] = []
  // status accepts a comma list (eq for one, in for many); the rest are exact
  // matches on the first-class CASE_RECORD facets (CASE-482 — server-side
  // faceted filtering so the client never queries the store directly).
  if (req.query.status) {
    const vals = String(req.query.status).split(',').map((s) => s.trim()).filter(Boolean)
    if (vals.length === 1) filters.push({ field: 'data.status', operator: 'eq', value: vals[0] })
    else if (vals.length > 1) filters.push({ field: 'data.status', operator: 'in', value: vals })
  }
  for (const f of ['filed_by', 'severity', 'type', 'component', 'app']) {
    if (!req.query[f]) continue
    const v = String(req.query[f])
    // A term field (app, severity, type) matches the TERM, not a spelling: stored
    // values keep whatever alias the writer used, so `severity=cosmetic` must also
    // find a case filed as "minor". A value that names no term keeps the spelling
    // match, so nothing that matched before stops matching.
    const tf = await liveField('CASE_RECORD', ns, key, f)
    if (tf?.type === 'term' && tf.terminology_ref) {
      const term = await resolveTerm(tf.terminology_ref, v, key)
      if (term?.term_id) {
        filters.push({ field: 'term_references.term_id', operator: 'eq', value: term.term_id })
        continue
      }
    }
    filters.push({ field: `data.${f}`, operator: 'eq', value: v })
  }
  if (req.query.since) filters.push({ field: 'updated_at', operator: 'gte', value: String(req.query.since) })
  const onlyUnanswered = req.query.unanswered === '1' || req.query.unanswered === 'true'
  try {
    if (onlyUnanswered) {
      // Narrow to the candidates first, in reporting, so pagination and --limit
      // apply to unanswered cases rather than cutting them out of a wider page.
      const cand = await unansweredCandidates(ns, key)
      if (cand === null) return res.status(503).json({ error: 'cannot read case threads from reporting; try again' })
      if (!cand.length) return res.json({ total: 0, page, pages: 0, items: [] })
      filters.push({ field: 'data.case_number', operator: 'in', value: cand })
    }
    // questions=1: only cases whose questions to the owner wait for an answer.
    if (req.query.questions === '1' || req.query.questions === 'true') {
      const cand = await awaitingOwnerCandidates(ns, key)
      if (cand === null) return res.status(503).json({ error: 'cannot read case threads from reporting; try again' })
      if (!cand.length) return res.json({ total: 0, page, pages: 0, items: [] })
      filters.push({ field: 'data.case_number', operator: 'in', value: cand })
    }
    // claimed=held: only cases a claim holds now; claimed=none: only cases none holds.
    const claimed = String(req.query.claimed || '')
    if (claimed && claimed !== 'held' && claimed !== 'none') {
      return res.status(400).json({ error: 'claimed must be held or none' })
    }
    if (claimed) {
      const held = await heldCaseNumbers(ns, key)
      if (claimed === 'held') {
        if (!held.length) return res.json({ total: 0, page, pages: 0, items: [] })
        filters.push({ field: 'data.case_number', operator: 'in', value: held })
      } else if (held.length) {
        filters.push({ field: 'data.case_number', operator: 'nin', value: held })
      }
    }
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: 'CASE_RECORD', filters, page, page_size: pageSize })
    let items = (d.items || []).map(caseProjection)
    const nums = items.map((it: AnyObj) => Number(it.case)).filter(Number.isFinite)
    const [claims, threads] = await Promise.all([readClaims(nums, ns, key), readThreads(nums, ns, key)])
    const now = new Date()
    for (const it of items) {
      it.claims = shownClaims(claims.filter((c) => c.case_number === Number(it.case)), now)
      if (threads) {
        let s = summariseThread(it.status, threads.get(Number(it.case)) || [])
        if (s.needsHistory) s = applyHistory(s, await earlierStatuses(it.document_id, ns, key))
        it.responses = { respond: s.respond, implement: s.implement, comment: s.comment, close: s.close }
        it.reopened = s.reopened
        it.reanswered = s.reanswered
        it.unanswered = s.unanswered
        it.awaiting_owner = s.awaitingOwner
        it.open_questions = s.openQuestions
      }
    }
    let total = d.total
    if (onlyUnanswered) {
      // A candidate whose earlier versions show it finished is a reopen, not unanswered.
      const kept = items.filter((it: AnyObj) => it.unanswered)
      total -= items.length - kept.length
      items = kept
    }
    res.json({ total, page: d.page, pages: d.pages, items })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// GET /flags?target_yac=&kind=&worker=&doc_status=&target_type=&page=&page_size=
// The flag-for-YAC read surface for the deterministic dispatcher: FLAG_RECORD
// projections joined to their flagged target, so a poller gets actionable rows
// (case_number included when the target is a case) in one call.
// Lifecycle contract: doc_status 'published' = pending dispatch (the default
// filter); the dispatcher marks a flag consumed by patching it to 'dispatched'
// via /write/FLAG_RECORD with match: {document_id: <flag_id>}. Re-flagging in
// the UI upserts the same identity back to published (re-arms the trigger).
// doc_status=all disables the status filter. target_type filters on the
// RESOLVED target's template value post-query, so `total` reflects the status/
// yac filters only — fine at flag volumes, revisit if flags ever number 100s.
// A flag says three things (CASE-1291): the kind of work (flag_type; `kind` is the
// same value as a CLAIM_KIND term, absent on flags from before it), the owner
// (target_yac), and optionally a worker (an AGENT_IDENTITY, served as its
// agent_value). kind= filters on flag_type, so it finds older flags too; worker=
// filters on the served name, after the query, like target_type.
router.get('/flags', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const ns = String(req.query.namespace || NS_DEFAULT)
  const { page, pageSize } = pageParams(req)
  const filters: AnyObj[] = []
  const status = String(req.query.doc_status || 'published')
  if (status !== 'all') filters.push({ field: 'data.doc_status', operator: 'eq', value: status })
  if (req.query.target_yac)
    filters.push({ field: 'data.target_yac', operator: 'eq', value: String(req.query.target_yac) })
  if (req.query.kind)
    filters.push({ field: 'data.flag_type', operator: 'eq', value: String(req.query.kind) })
  try {
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: 'FLAG_RECORD', filters, page, page_size: pageSize })
    const items: AnyObj[] = []
    const workers = new Map<string, string>()
    const workerName = async (ref: unknown): Promise<string | null> => {
      if (typeof ref !== 'string' || !ref) return null
      if (!workers.has(ref)) {
        let name = ref
        try {
          const w = await wipReq('GET', `/api/document-store/documents/${encodeURIComponent(ref)}?namespace=${ns}`, key)
          name = String(w.data?.agent_value || ref)
        } catch { /* not a document id: already the name as written */ }
        workers.set(ref, name)
      }
      return workers.get(ref)!
    }
    for (const it of (d.items || []) as AnyObj[]) {
      const f = it.data || {}
      let target: AnyObj = { document_id: f.flagged_document }
      try {
        const t = await wipReq('GET', `/api/document-store/documents/${f.flagged_document}?namespace=${ns}`, key)
        target = {
          document_id: f.flagged_document,
          template_value: t.template_value || '',
          case_number: t.data?.case_number,
          title: t.data?.title || t.data?.slug || '',
        }
      } catch { /* target unresolvable — surface the raw id so the row is still actionable */ }
      if (req.query.target_type && target.template_value !== String(req.query.target_type)) continue
      const worker = await workerName(f.worker)
      if (req.query.worker && worker !== String(req.query.worker)) continue
      items.push({
        flag_id: it.document_id, flag_type: f.flag_type, kind: f.kind ?? f.flag_type ?? null,
        target_yac: f.target_yac, worker,
        doc_status: f.doc_status, title: f.title, authored_by: f.authored_by,
        created_at: it.created_at, updated_at: it.updated_at, target,
      })
    }
    res.json({ total: d.total, page: d.page, pages: d.pages, items })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// Build the ACTIVE-only response thread for a case, ordered by response_seq.
// The query's status defaults to active, so soft-deleted responses are excluded.
async function fetchCaseResponses(n: number, ns: string, key: string): Promise<AnyObj[]> {
  const all: AnyObj[] = []
  let page = 1
  for (;;) {
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: 'CASE_RESPONSE',
        filters: [{ field: 'data.case_number', operator: 'eq', value: n }],
        page, page_size: 100 })
    for (const it of (d.items || []) as AnyObj[]) {
      all.push({
        seq: it.data?.response_seq,
        kind: it.data?.response_kind,
        author: it.data?.author,
        created_at: it.created_at,
        document_id: it.document_id,
        body: it.data?.body || '',
      })
    }
    if (page >= (d.pages || 1) || (d.items || []).length === 0) break
    page += 1
  }
  return all.sort((a, b) => ((a.seq as number) ?? 0) - ((b.seq as number) ?? 0))
}

// GET /cases/:n?view=both|case|responses[&response=latest|<seq>]
// Default view=both → case fields + body + the response thread (fulfils the
// `/wip-case read` "body + all responses" contract). view=case → case only;
// view=responses → { case_number, responses[] }. The response selector
// (latest | <seq>) narrows to one response; an explicit seq miss is 404.
// Responses are active-only. Resolved via the CASE-<n> synonym.
router.get('/cases/:n', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const n = parseInt(req.params.n, 10)
  if (!Number.isFinite(n)) {
    res.status(422).json({ error: 'case number must be an integer' })
    return
  }
  const ns = String(req.query.namespace || NS_DEFAULT)
  const view = String(req.query.view || 'both')
  if (!['both', 'case', 'responses'].includes(view)) {
    res.status(422).json({ error: 'view must be one of: both, case, responses' })
    return
  }
  const respSel = req.query.response !== undefined ? String(req.query.response) : null
  if (respSel !== null && view === 'case') {
    res.status(422).json({ error: 'response selector requires view=responses or view=both' })
    return
  }
  try {
    const docId = await resolveCase(n, ns, key)
    if (!docId) {
      res.status(404).json({ error: `CASE-${n} not found in ${ns}` })
      return
    }
    const out: AnyObj = {}
    if (view === 'case' || view === 'both') {
      const doc = await getDoc(docId, ns, key)
      Object.assign(out, caseProjection(doc), { body: doc.data?.body || '' })
      out.claims = shownClaims(await readClaims([n], ns, key), new Date())
    }
    if (view === 'responses' || view === 'both') {
      out.case_number = n
      let responses = await fetchCaseResponses(n, ns, key)
      if (respSel !== null) {
        if (respSel === 'latest') {
          responses = responses.slice(-1)
        } else {
          const seq = parseInt(respSel, 10)
          if (!Number.isFinite(seq)) {
            res.status(422).json({ error: "response must be an integer or 'latest'" })
            return
          }
          const found = responses.find((r) => r.seq === seq)
          if (!found) {
            res.status(404).json({ error: `CASE-${n}#${seq} not found` })
            return
          }
          responses = [found]
        }
      }
      out.responses = responses
    }
    res.json(out)
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// --- Claims on cases ---------------------------------------------------------
// A CASE_CLAIM records that a holder (a session or task id) is working on a case
// for one kind of work; the CLAIM_RULE of each kind says how many may hold it at
// once and which kinds exclude each other (server/lib/claims.ts has the rules).
// Claims are read from the document store, never from reporting: a claimant must
// see a rival's write at once, and reporting syncs seconds later.

const CLAIM_ACTIONS = ['acquire', 'renew', 'park', 'release'] as const
type ClaimAction = (typeof CLAIM_ACTIONS)[number]

// Claim changes on one case run one at a time. The ordering in verdict() alone is
// not enough: a claim's `since` is taken before its write, so a claimant whose
// write lands late can be ordered EARLIER than a rival that already read, found
// nothing, and won — and then win too. Serialising per case removes that window.
// It holds because the KB runs as one server process (the deployable-app
// contract assumes one replica); with several, this lock would not span them.
const claimLocks = new Map<string, Promise<unknown>>()
async function withCaseLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = claimLocks.get(lockKey) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(fn)
  const tail = run.catch(() => undefined)
  claimLocks.set(lockKey, tail)
  try {
    return await run
  } finally {
    if (claimLocks.get(lockKey) === tail) claimLocks.delete(lockKey)
  }
}

function toClaim(d: AnyObj): Claim {
  const x = d.data || {}
  return {
    document_id: String(d.document_id), case_number: Number(x.case_number), claim_kind: String(x.claim_kind),
    holder: String(x.holder), state: String(x.state), since: String(x.since),
    lease_until: x.lease_until ?? null, note: x.note ?? null,
  }
}

// Every claim on the given cases, any state. A namespace without the claim model
// (not yet migrated) has none.
async function readClaims(caseNumbers: number[], ns: string, key: string): Promise<Claim[]> {
  if (!caseNumbers.length) return []
  try {
    const out: Claim[] = []
    for (let page = 1; ; page++) {
      const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key, {
        template_id: 'CASE_CLAIM', page, page_size: 200,
        filters: [caseNumbers.length === 1
          ? { field: 'data.case_number', operator: 'eq', value: caseNumbers[0] }
          : { field: 'data.case_number', operator: 'in', value: caseNumbers }],
      })
      out.push(...((d.items || []) as AnyObj[]).map(toClaim))
      if (page >= (d.pages || 1)) return out
    }
  } catch (e) {
    if (isNotFound(e)) return []
    throw e
  }
}

async function readClaimRules(ns: string, key: string): Promise<ClaimRule[]> {
  try {
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: 'CLAIM_RULE', page: 1, page_size: 200 })
    return ((d.items || []) as AnyObj[]).map((it) => ({
      claim_kind: String(it.data?.claim_kind),
      max_holders: Number(it.data?.max_holders ?? 1),
      excludes: Array.isArray(it.data?.excludes) ? it.data.excludes.map(String) : [],
      lease_minutes: Number(it.data?.lease_minutes ?? 60),
    }))
  } catch (e) {
    if (isNotFound(e)) return []
    throw e
  }
}

// What a reader is shown: the claims that hold the case now. An active claim past
// its lease is shown as expired until someone acquires over it.
function claimView(c: Claim, now: Date): AnyObj {
  return {
    kind: c.claim_kind, holder: c.holder, state: c.state, since: c.since,
    lease_until: c.lease_until ?? null, note: c.note ?? null,
    expired: c.state === 'active' && !holds(c, now),
  }
}
/** "<holder>'s <kind> claim lapsed at <time> (<m> min ago, never released)", for each. */
function lapsedReason(lapsed: Claim[], now: Date): string {
  return lapsed.map((c) => {
    const at = c.lease_until || c.since
    const mins = Math.max(0, Math.round((now.getTime() - Date.parse(at)) / 60_000))
    return `${c.holder}'s ${c.claim_kind} claim lapsed at ${at} (${mins} min ago, never released)`
  }).join('; ')
}
function shownClaims(claims: Claim[], now: Date): AnyObj[] {
  return claims.filter((c) => c.state !== 'released').map((c) => claimView(c, now))
}

async function writeClaim(data: AnyObj, ns: string, key: string): Promise<void> {
  const tid = await templateId('CASE_CLAIM', ns, key)
  const d = await wipReq('POST', '/api/document-store/documents', key, [{ template_id: tid, namespace: ns, data }])
  const r = (d.results || [])[0] || {}
  if (!['created', 'updated', 'unchanged'].includes(r.status)) throw await writeError('claim', r, key)
}

// sqlHolds / sqlLapsed (server/lib/claims.ts): the "holds" rule and its lapsed
// counterpart as SQL over the reporting view.
const SQL_LIT = (s: string) => `'${s.replace(/'/g, "''")}'`

// Does the namespace have the claim model? A corpus created before it has no
// claim table, which is "no claims", not an error.
async function hasClaimTable(ns: string, key: string): Promise<boolean> {
  const d = await wipReq('POST', '/api/reporting-sync/query', key, {
    namespace: ns, sql: `SELECT to_regclass(${SQL_LIT(`"${ns}"."doc_case_claim"`)}) IS NOT NULL AS present`,
  })
  return !!(d.rows || [])[0]?.present
}

// Case numbers a claim holds now: the candidates for `GET /cases?claimed=held|none`.
async function heldCaseNumbers(ns: string, key: string): Promise<number[]> {
  if (!(await hasClaimTable(ns, key))) return []
  const d = await wipReq('POST', '/api/reporting-sync/query', key, {
    namespace: ns, max_rows: REPORTING_MAX_ROWS,
    sql: `SELECT DISTINCT case_number FROM doc_case_claim WHERE status = 'active' AND ${sqlHolds()}`,
  })
  return ((d.rows || []) as AnyObj[]).map((r) => Number(r.case_number)).filter(Number.isFinite)
}

// GET /claims?kind=&holder=&state=  — every claim in progress across the KB, for
// the home page's "In progress" panel and `kbc case-fetch.py claims`: claims that
// hold a case (parked first, then by soonest lease end) and, separately, lapsed
// ones. Each row carries its case's title and status. state narrows to
// active|parked|lapsed.
router.get('/claims', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const ns = String(req.query.namespace || NS_DEFAULT)
  const where: string[] = [`c.status = 'active'`]
  if (req.query.kind) where.push(`c.claim_kind = ${SQL_LIT(String(req.query.kind))}`)
  if (req.query.holder) where.push(`c.holder = ${SQL_LIT(String(req.query.holder))}`)
  const st = String(req.query.state || '')
  if (st === 'parked') where.push(`c.state = 'parked'`)
  else if (st === 'active') where.push(`c.state = 'active' AND c.lease_until::timestamptz > now()`)
  else if (st === 'lapsed') where.push(sqlLapsed('c.'))
  else if (st) return res.status(400).json({ error: 'state must be active, parked or lapsed' })
  else where.push(`(${sqlHolds('c.')} OR ${sqlLapsed('c.')})`)
  try {
    if (!(await hasClaimTable(ns, key))) return res.json({ namespace: ns, holding: [], lapsed: [] })
    const d = await wipReq('POST', '/api/reporting-sync/query', key, {
      namespace: ns, max_rows: REPORTING_MAX_ROWS,
      sql: `SELECT c.case_number, c.claim_kind, c.holder, c.state, c.since, c.lease_until, c.note,`
        + ` r.title, r.data_status AS case_status`
        + ` FROM doc_case_claim c LEFT JOIN doc_case_record r ON r.case_number = c.case_number AND r.status = 'active'`
        + ` WHERE ${where.join(' AND ')}`,
    })
    const now = Date.now()
    const rows = ((d.rows || []) as AnyObj[]).map((r) => ({
      case: Number(r.case_number), title: r.title ?? null, case_status: r.case_status ?? null,
      kind: String(r.claim_kind), holder: String(r.holder), state: String(r.state),
      since: r.since ?? null, lease_until: r.lease_until ?? null, note: r.note ?? null,
      lapsed: r.state === 'active' && !(r.lease_until && Date.parse(String(r.lease_until)) > now),
    }))
    const holding = rows.filter((r) => !r.lapsed).sort((a, b) =>
      (a.state === 'parked' ? 0 : 1) - (b.state === 'parked' ? 0 : 1)
      || (a.state === 'parked'
        ? Date.parse(String(a.since)) - Date.parse(String(b.since))
        : Date.parse(String(a.lease_until)) - Date.parse(String(b.lease_until))))
    const lapsed = rows.filter((r) => r.lapsed).sort((a, b) => Date.parse(String(a.lease_until)) - Date.parse(String(b.lease_until)))
    res.json({ namespace: ns, holding, lapsed })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// POST /claims/:n/:kind  { action: acquire|renew|park|release, holder, note?, takeover? }
//   acquire — hold the case (or resume one's own parked claim). Refused with 409
//             naming the holder(s) when the kind's rule does not allow it; the
//             refused claim is recorded as released. Also refused with 409
//             (error_code lapsed_claim, nothing written) when another holder's
//             claim of this kind, or of a kind either rule excludes, lapsed less
//             than TAKEOVER_WINDOW_MS ago: that holder may still be working.
//             takeover: true with a note acquires anyway; the lapsed claims are
//             released, each noting who took over and why. A successful acquire
//             also releases other holders' claims that lapsed longer ago (no
//             takeover needed), so none stays listed as lapsed beside it.
//   renew   — extend an active claim's lease.
//   park    — keep holding with no lease (waiting on a decision).
//   release — stop holding (done, failed, abandoned).
router.post('/claims/:n/:kind', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const n = parseInt(req.params.n, 10)
  if (!Number.isFinite(n)) return res.status(422).json({ error: 'case number must be an integer' })
  const kind = String(req.params.kind)
  const ns = String(req.query.namespace || NS_DEFAULT)
  const b: AnyObj = req.body || {}
  const action = String(b.action || '') as ClaimAction
  if (!CLAIM_ACTIONS.includes(action)) {
    return res.status(422).json({ error: `action must be one of: ${CLAIM_ACTIONS.join(', ')}` })
  }
  const holder = typeof b.holder === 'string' ? b.holder.trim() : ''
  if (!holder) return res.status(422).json({ error: 'holder is required (a session or task id)' })
  const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim() : undefined
  const takeover = b.takeover === true
  if (takeover && action !== 'acquire') return res.status(422).json({ error: 'takeover applies to acquire only' })
  if (takeover && !note) return res.status(422).json({ error: 'takeover needs a note saying why the holder is not still working' })
  try {
    if (!(await resolveCase(n, ns, key))) return res.status(404).json({ error: `CASE-${n} not found in ${ns}` })
    // One change at a time per case: see withCaseLock.
    return await withCaseLock(`${ns}/${n}`, async () => {
      const now = new Date()
      const [claims, rules] = await Promise.all([readClaims([n], ns, key), readClaimRules(ns, key)])
      const own = claims.find((c) => c.claim_kind === kind && c.holder === holder)
      const base = { case_number: n, claim_kind: kind, holder }

      if (action === 'acquire') {
        // Holding already (active or parked): keep the original since, so a renewed or
        // resumed claim keeps its place in the order.
        const holding = !!own && holds(own, now)
        const since = holding ? own.since : now.toISOString()
        // Another holder's recently lapsed claim: refused before anything is written,
        // unless the caller says it is a takeover and why.
        const lapsed = holding ? [] : lapsedBlockers(kind, holder, claims, rules, now)
        if (lapsed.length && !takeover) {
          return res.status(409).json({
            error: `CASE-${n} not claimed for ${kind}: ${lapsedReason(lapsed, now)}. `
              + 'The holder may still be working; ask them before taking over. To take over, '
              + 'acquire again with takeover and a note saying why (kb-write.py: --takeover --note "<why>").',
            error_code: 'lapsed_claim',
            holders: lapsed.map((c) => claimView(c, now)),
          })
        }
        const takenOver = lapsed.map((c) => c.holder).join(', ')
        const myNote = lapsed.length ? `takeover of ${takenOver}: ${note}` : note
        await writeClaim({ ...base, state: 'active', since, lease_until: leaseUntil(kind, rules, now),
          ...(myNote ? { note: myNote } : {}) }, ns, key)
        const after = await readClaims([n], ns, key)
        const mine = after.find((c) => c.claim_kind === kind && c.holder === holder)
        if (!mine) throw new WipError(502, `claim for ${holder} not readable after writing it`)
        const v = verdict(mine, after, rules, now)
        if (!v.ok) {
          await writeClaim({ ...base, state: 'released', since: mine.since,
            note: `refused at acquire: ${v.reason}` }, ns, key)
          return res.status(409).json({
            error: `CASE-${n} cannot be claimed for ${kind}: ${v.reason}`,
            error_code: 'claimed',
            holders: v.blockers.map((c) => claimView(c, now)),
          })
        }
        // The acquire stands. A takeover releases the recently lapsed claims it overrode;
        // lapsed claims older than the window, which needed no takeover, are released
        // too, so no lapsed claim stays listed beside the one that succeeded it.
        const stale = holding ? [] : staleLapsed(kind, holder, claims, rules, now)
        if (lapsed.length || stale.length) {
          for (const c of lapsed) {
            await writeClaim({ case_number: n, claim_kind: c.claim_kind, holder: c.holder, state: 'released',
              since: c.since, note: `taken over by ${holder}: ${note}` }, ns, key)
          }
          for (const c of stale) {
            await writeClaim({ case_number: n, claim_kind: c.claim_kind, holder: c.holder, state: 'released',
              since: c.since, note: `taken over by ${holder}: the lease ran out more than 24 hours earlier` }, ns, key)
          }
          const final = await readClaims([n], ns, key)
          return res.json({ case_number: n, claim: claimView({ ...mine }, now), claims: shownClaims(final, now) })
        }
        return res.json({ case_number: n, claim: claimView({ ...mine }, now), claims: shownClaims(after, now) })
      }

      if (!own || own.state === 'released') {
        // A claim another session took over says so, so its old holder learns who has the case.
        const takenOver = own?.note?.startsWith('taken over by ') ? ` (${own.note})` : ''
        return res.status(404).json({ error: `${holder} holds no ${kind} claim on CASE-${n}${takenOver}` })
      }
      if (action === 'renew') {
        if (own.state !== 'active') return res.status(409).json({ error: `the claim is ${own.state}; only an active claim is renewed` })
        if (!holds(own, now)) return res.status(409).json({ error: 'the lease has run out; acquire again' })
        await writeClaim({ ...base, state: 'active', since: own.since, lease_until: leaseUntil(kind, rules, now),
          ...(note ?? own.note ? { note: note ?? own.note } : {}) }, ns, key)
      } else if (action === 'park') {
        if (!holds(own, now)) return res.status(409).json({ error: 'the claim no longer holds the case; acquire again' })
        await writeClaim({ ...base, state: 'parked', since: own.since, ...(note ?? own.note ? { note: note ?? own.note } : {}) }, ns, key)
      } else {
        await writeClaim({ ...base, state: 'released', since: own.since, ...(note ? { note } : {}) }, ns, key)
      }
      const after = await readClaims([n], ns, key)
      const mine = after.find((c) => c.claim_kind === kind && c.holder === holder)
      return res.json({ case_number: n, claim: mine ? claimView(mine, now) : null, claims: shownClaims(after, now) })
    })
  } catch (e) {
    return res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// GET /sessions?role=&status=&page=&page_size=[&include_body=1]
router.get('/sessions', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const ns = String(req.query.namespace || NS_DEFAULT)
  const { page, pageSize } = pageParams(req)
  const filters: AnyObj[] = []
  if (req.query.role) filters.push({ field: 'data.role', operator: 'eq', value: String(req.query.role) })
  if (req.query.status) filters.push({ field: 'data.status', operator: 'eq', value: String(req.query.status) })
  const includeBody = req.query.include_body === '1'
  try {
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: 'SESSION', filters, page, page_size: pageSize })
    const items = (d.items || []).map((it: AnyObj) => {
      const s = it.data || {}
      const out: AnyObj = {
        session_id: s.session_id, role: s.role, status: s.status,
        started_at: s.started_at, ended_at: s.ended_at || null,
        continues_from: s.continues_from || null,
        document_id: it.document_id, doc_version: it.version, updated_at: it.updated_at,
      }
      if (includeBody) out.body = s.body || ''
      return out
    })
    res.json({ total: d.total, page: d.page, pages: d.pages, items })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// GET /journeys/:day — one journal entry by day number (fractional ok: 7.5)
router.get('/journeys/:day', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const day = parseFloat(req.params.day)
  if (!Number.isFinite(day)) {
    res.status(422).json({ error: 'day must be a number (fractional allowed, e.g. 7.5)' })
    return
  }
  const ns = String(req.query.namespace || NS_DEFAULT)
  try {
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: 'JOURNEY_ENTRY', filters: [{ field: 'data.day_number', operator: 'eq', value: day }], page: 1, page_size: 2 })
    const it = (d.items || [])[0]
    if (!it) {
      res.status(404).json({ error: `no journal entry for day ${day} in ${ns}` })
      return
    }
    const j = it.data || {}
    res.json({
      title: j.title, day_number: j.day_number, journey_date: j.journey_date,
      body: j.body || '', document_id: it.document_id, doc_version: it.version,
    })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

function firesideProjection(it: AnyObj): AnyObj {
  const d = it.data || {}
  return {
    // fireside_number is the human handle (FIRESIDE-<n>); without it in the projection
    // a consumer can't discover N from a listing and can't fetch by number.
    fireside_number: d.fireside_number ?? null,
    title: d.title, topic: d.topic || '', authored_by: d.authored_by || '',
    chat_date: d.chat_date || null, doc_status: d.doc_status || '',
    tags: d.tags || [], root: d.root || false,
    document_id: it.document_id, doc_version: it.version, updated_at: it.updated_at,
  }
}

// GET /firesides?topic=&author=&since=&page=&page_size=  — discovery list (bodies omitted)
router.get('/firesides', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const ns = String(req.query.namespace || NS_DEFAULT)
  const { page, pageSize } = pageParams(req)
  const filters: AnyObj[] = []
  if (req.query.topic) filters.push({ field: 'data.topic', operator: 'eq', value: String(req.query.topic) })
  if (req.query.author) filters.push({ field: 'data.authored_by', operator: 'eq', value: String(req.query.author) })
  if (req.query.since) filters.push({ field: 'updated_at', operator: 'gte', value: String(req.query.since) })
  try {
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: 'FIRESIDE', filters, page, page_size: pageSize })
    res.json({ total: d.total, page: d.page, pages: d.pages, items: (d.items || []).map(firesideProjection) })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// GET /firesides/:id — full fireside incl. body. FIRESIDE is a mint type
// (synonym_prefix FIRESIDE, number_field fireside_number), so :id accepts a
// FIRESIDE-<n> synonym, a bare <n>, or a document_id — any valid handle resolves like
// the canonical id. Discover numbers/ids via GET /firesides.
router.get('/firesides/:id', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const ns = String(req.query.namespace || NS_DEFAULT)
  try {
    let id = req.params.id
    const num = /^(?:FIRESIDE-)?(\d+)$/i.exec(id)
    if (num) {
      const resolved = await resolveSynonym(`FIRESIDE-${num[1]}`, ns, key)
      if (!resolved) {
        res.status(404).json({ error: `fireside ${req.params.id} not found in ${ns}` })
        return
      }
      id = resolved
    }
    const doc = await getDoc(id, ns, key)
    res.json({ ...firesideProjection(doc), body: doc.data?.body || '' })
  } catch (e) {
    if (e instanceof WipError && e.status === 404) {
      res.status(404).json({ error: `fireside ${req.params.id} not found in ${ns}` })
      return
    }
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

function libraryDocProjection(it: AnyObj): AnyObj {
  const d = it.data || {}
  return {
    slug: d.slug, title: d.title, release: d.release || '',
    category: d.category || '', audience: d.audience || '', tags: d.tags || [],
    doc_status: d.doc_status || '',
    document_id: it.document_id, doc_version: it.version, updated_at: it.updated_at,
  }
}

// GET /library-docs?release=&category=&audience=&page=&page_size= — discovery list
// of PUBLISHED LIBRARY_DOCs (bodies omitted, like /firesides). CASE-616: the read
// surface for WEB-YAC's export pipeline. Library-owned type → NS_LIBRARY
// AUTHORITATIVELY: an inbound ?namespace= is IGNORED, because the served client
// pins its configured namespace (usually 'kb') on every call, which would misroute
// a library read to the corpus — the same trap the write path solves (CASE-518).
router.get('/library-docs', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  if (!NS_LIBRARY) { // no Library namespace configured → nothing to list
    res.json({ total: 0, page: 1, pages: 1, items: [] })
    return
  }
  const ns = NS_LIBRARY
  const { page, pageSize } = pageParams(req)
  // doc_status=published is enforced, not a caller option — only published docs
  // are in scope for the public website (CASE-616 / CASE-611).
  const filters: AnyObj[] = [{ field: 'data.doc_status', operator: 'eq', value: 'published' }]
  for (const f of ['release', 'category', 'audience']) {
    if (req.query[f]) filters.push({ field: `data.${f}`, operator: 'eq', value: String(req.query[f]) })
  }
  try {
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: 'LIBRARY_DOC', filters, page, page_size: pageSize })
    res.json({ total: d.total, page: d.page, pages: d.pages, items: (d.items || []).map(libraryDocProjection) })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// GET /library-docs/:slug?release= — one PUBLISHED LIBRARY_DOC incl. body. Identity
// is [slug, release], so release is required to disambiguate across release lines
// (a slug can exist in wip-v1 and wip-v2). Discover slugs via GET /library-docs.
// NS_LIBRARY is authoritative (see the list route) — inbound ?namespace= ignored.
router.get('/library-docs/:slug', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const release = req.query.release !== undefined ? String(req.query.release) : ''
  if (!release) {
    res.status(422).json({ error: 'release query param is required — LIBRARY_DOC identity is [slug, release]' })
    return
  }
  if (!NS_LIBRARY) {
    res.status(404).json({ error: 'no Library namespace configured' })
    return
  }
  const ns = NS_LIBRARY
  try {
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${ns}`, key,
      { template_id: 'LIBRARY_DOC',
        filters: [
          { field: 'data.slug', operator: 'eq', value: req.params.slug },
          { field: 'data.release', operator: 'eq', value: release },
          { field: 'data.doc_status', operator: 'eq', value: 'published' },
        ], page: 1, page_size: 2 })
    const it = (d.items || [])[0]
    if (!it) {
      res.status(404).json({ error: `no published LIBRARY_DOC '${req.params.slug}' for release ${release} in ${ns}` })
      return
    }
    res.json({ ...libraryDocProjection(it), body: it.data?.body || '' })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// --- Project brief (DECISION-1, option one) --------------------------------------
// One read that gives a project's Claude its context at session start, and the data
// behind the UI's project page. A project is a KB_APP term; every document tagged
// with that term (resolved term id, so any alias the writer used counts) belongs to
// it. Caller's key throughout, document-store reads only — no raw reporting SQL,
// which namespace-scoped keys may not run. Lists carry handles and titles, not
// bodies: the brief stays small and every item is one `kbc` read away.
// Newest first by when a thing came into being, never by updated_at: a migration
// re-versions documents wholesale (the DECISION-1 app backfill re-stamped ~450 in
// one minute), which would make every section's order an artefact of the last
// migration. created_at is the entity's creation time and survives every version;
// a session is ordered by when it started. Retired memories (doc_status
// deprecated, set by the memory mirror when the file is gone) are history, not
// the project's current memory, so the brief leaves them out. CASE-906.
const BRIEF_SECTIONS: Array<{
  key: string; type: string; limit: number; open?: boolean; sortBy: string; liveOnly?: boolean
}> = [
  { key: 'open_cases', type: 'CASE_RECORD', limit: 20, open: true, sortBy: 'created_at' },
  { key: 'decisions', type: 'DESIGN_DECISION', limit: 10, sortBy: 'created_at' },
  { key: 'lessons', type: 'LESSON', limit: 10, sortBy: 'created_at' },
  { key: 'firesides', type: 'FIRESIDE', limit: 10, sortBy: 'created_at' },
  { key: 'sessions', type: 'SESSION', limit: 5, sortBy: 'data.started_at' },
  { key: 'memories', type: 'YAC_MEMORY', limit: 20, sortBy: 'created_at', liveOnly: true },
  { key: 'documents', type: 'DOCUMENT', limit: 20, sortBy: 'created_at' },
]

function briefItem(type: string, d: AnyObj): AnyObj {
  const x = d.data || {}
  const handle =
    type === 'CASE_RECORD' ? `CASE-${x.case_number}` :
    type === 'DESIGN_DECISION' ? `DECISION-${x.decision_number}` :
    type === 'LESSON' ? `LESSON-${x.lesson_number}` :
    type === 'FIRESIDE' ? `FIRESIDE-${x.fireside_number}` :
    type === 'DOCUMENT' ? `PAPER-${x.paper_number}` :
    type === 'SESSION' ? x.session_id :
    type === 'YAC_MEMORY' ? `${x.owner}/${x.mem_key}` : d.document_id
  const out: AnyObj = {
    handle, document_id: d.document_id, title: x.title ?? null,
    created_at: d.created_at ?? null, updated_at: d.updated_at ?? null,
  }
  if (type === 'CASE_RECORD') Object.assign(out, { status: x.status ?? null, target_yac: x.target_yac ?? null })
  if (type === 'SESSION') Object.assign(out, { status: x.status ?? null, started_at: x.started_at ?? null, ended_at: x.ended_at ?? null })
  if (type === 'YAC_MEMORY') out.description = x.description ?? null
  if (type === 'DOCUMENT') Object.assign(out, { path: x.path ?? null, synced_from_sha: x.synced_from_sha ?? null })
  return out
}

// The project's term and profile, shared by the brief and the tooling download.
async function projectOf(appQ: string, ns: string, key: string): Promise<{ term: AnyObj; profile: AnyObj | null }> {
  const tm = await wipReq('GET', `/api/def-store/terminologies/by-value/KB_APP?namespace=${encodeURIComponent(ns)}`, key)
  const term = await resolveTerm(tm.terminology_id, appQ, key)
  if (!term?.term_id) throw new WipError(404, `'${appQ}' names no KB_APP term in ${ns}`)
  let profile: AnyObj | null = null
  try {
    const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${encodeURIComponent(ns)}`, key, {
      template_id: await templateId('PROJECT', ns, key),
      filters: [{ field: 'term_references.term_id', operator: 'eq', value: term.term_id }],
      sort_by: 'updated_at', sort_order: 'desc', page_size: 1,
    })
    profile = (d.items ?? [])[0] ?? null
  } catch (e) {
    // No PROJECT type in this domain (not migrated): a brief without a profile.
    // Any other failure is not "no profile", and is the caller's to see.
    if (!isNotFound(e)) throw e
    profile = null
  }
  return { term, profile }
}

// GET /projects/:app/brief?namespace= — the project brief (see above).
router.get('/projects/:app/brief', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const ns = String(req.query.namespace || NS_DEFAULT)
  try {
    const { term, profile } = await projectOf(req.params.app, ns, key)
    let tooling: AnyObj | null = null
    const fileId = profile?.data?.tooling
    if (typeof fileId === 'string' && fileId) {
      try {
        const f = await wipReq('GET', `/api/document-store/files/${encodeURIComponent(fileId)}`, key)
        tooling = { file_id: fileId, filename: f.filename ?? null, size_bytes: f.size_bytes ?? null, content_type: f.content_type ?? null }
      } catch {
        tooling = { file_id: fileId, filename: null, size_bytes: null, content_type: null }
      }
    }
    const sections: AnyObj = {}
    await Promise.all(BRIEF_SECTIONS.map(async (sec) => {
      try {
        const filters: AnyObj[] = [{ field: 'term_references.term_id', operator: 'eq', value: term.term_id }]
        if (sec.open) filters.push({ field: 'data.status', operator: 'in', value: ['open', 'responded'] })
        // ne also matches documents with no doc_status: every live memory.
        if (sec.liveOnly) filters.push({ field: 'data.doc_status', operator: 'ne', value: 'deprecated' })
        const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${encodeURIComponent(ns)}`, key, {
          template_id: await templateId(sec.type, ns, key), filters,
          sort_by: sec.sortBy, sort_order: 'desc', page_size: sec.limit,
        })
        sections[sec.key] = { total: d.total ?? 0, items: ((d.items ?? []) as AnyObj[]).map((x) => briefItem(sec.type, x)) }
      } catch {
        sections[sec.key] = { total: null, items: [], unavailable: true }
      }
    }))
    res.json({
      app: term.value, namespace: ns, as_of: new Date().toISOString(),
      project: profile ? {
        document_id: profile.document_id, title: profile.data?.title ?? null, scope: profile.data?.body ?? null,
        repo_ids: profile.data?.repo_ids ?? [], tooling, updated_at: profile.updated_at ?? null,
      } : null,
      // Stated so an agent reading the brief never takes an empty list for "none exist".
      notes: [
        `Everything listed lives in the '${ns}' namespace and is tagged with this project's KB_APP term; untagged documents are not listed.`,
        'Cases are shared across projects in this domain; the open-case list is only those tagged with this project.',
        'Documents are mirrors: each lists the commit it was last synced from, which may lag its repository.',
      ],
      sections,
    })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// GET /projects/:app/tooling?namespace= — the project's tooling archive, streamed
// as stored. Never unpacked or executed here; what to do with it is the caller's call.
router.get('/projects/:app/tooling', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const ns = String(req.query.namespace || NS_DEFAULT)
  try {
    const { profile } = await projectOf(req.params.app, ns, key)
    const fileId = profile?.data?.tooling
    if (typeof fileId !== 'string' || !fileId) {
      return res.status(404).json({ error: `project '${req.params.app}' has no tooling archive` })
    }
    const meta = await wipReq('GET', `/api/document-store/files/${encodeURIComponent(fileId)}`, key)
    const up = await fetch(`${WIP_BASE}/api/document-store/files/${encodeURIComponent(fileId)}/content`, {
      headers: { 'X-API-Key': key },
    })
    if (!up.ok || !up.body) return res.status(up.status || 502).json({ error: `tooling download failed: ${up.status}` })
    res.setHeader('Content-Type', meta.content_type || 'application/octet-stream')
    res.setHeader('Content-Disposition', `attachment; filename="${String(meta.filename || 'tooling').replace(/"/g, '')}"`)
    res.send(Buffer.from(await up.arrayBuffer()))
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// WIP caps a file field at 100 MB (file_config.max_size_mb), so no tooling archive
// can be larger; the template's own limit is checked again inside the route.
const TOOLING_MAX_BYTES = 100 * 1024 * 1024
const rawArchive = express.raw({ type: () => true, limit: TOOLING_MAX_BYTES })
// The body parser reports a too-large or broken body through next(err), which
// Express would answer with an HTML error page; the client expects JSON.
function readArchive(req: Request, res: Response, next: NextFunction): void {
  rawArchive(req, res, (err?: unknown) => {
    if (!err) return next()
    const e = err as { status?: number; type?: string; message?: string }
    res.status(e.status || 400).json({
      error: e.type === 'entity.too.large' ? `archive is larger than ${TOOLING_MAX_BYTES / 1024 / 1024} MB` : `unreadable upload: ${e.message}`,
    })
  })
}

// Soft-delete an upload that no profile will reference. Best effort: false when
// WIP refused, and the caller reports the file id either way.
async function discardFile(fileId: string, ns: string, key: string): Promise<boolean> {
  try {
    const d = await wipReq('DELETE', `/api/document-store/files?namespace=${encodeURIComponent(ns)}`, key, [{ id: fileId }])
    return (d.results ?? [])[0]?.status === 'deleted'
  } catch {
    return false
  }
}

// POST /projects/:app/tooling?namespace= — attach or replace the project's tooling
// archive. The body is the archive itself, its type in Content-Type and its name in
// X-Filename (percent-encoded). The archive is checked against the PROJECT
// template's file config, uploaded with the caller's key (so WIP's namespace write
// permission decides who may), and linked to the profile. The archive it replaces
// stays in WIP, unreferenced. If linking fails, the new upload is soft-deleted so
// nothing is left orphaned, and both ids are reported.
router.post('/projects/:app/tooling', readArchive, async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const ns = String(req.query.namespace || NS_DEFAULT)
  const content = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
  const contentType = (String(req.header('content-type') || '').split(';')[0] ?? '').trim().toLowerCase()
  let filename = ''
  try {
    filename = decodeURIComponent(String(req.header('x-filename') || '')).replace(/^.*[\\/]/, '').trim()
  } catch { /* malformed escape: refused below as a missing name */ }
  if (!content.length) return res.status(400).json({ error: 'the request body must be the archive; it was empty' })
  if (!filename) return res.status(400).json({ error: 'X-Filename (percent-encoded) must name the archive' })
  try {
    const field = await liveField('PROJECT', ns, key, 'tooling')
    if (!field) return res.status(409).json({ error: `PROJECT in ${ns} has no tooling field` })
    const fc: AnyObj = field.file_config || {}
    const allowed: string[] = fc.allowed_types || []
    if (allowed.length && !allowed.includes(contentType)) {
      return res.status(415).json({ error: `content type '${contentType || 'unset'}' is not one of ${allowed.join(', ')}` })
    }
    const maxBytes = Number(fc.max_size_mb || 100) * 1024 * 1024
    if (content.length > maxBytes) {
      return res.status(413).json({ error: `archive is ${content.length} bytes; the limit is ${fc.max_size_mb} MB` })
    }

    const { term, profile } = await projectOf(String(req.params.app), ns, key)
    if (!profile) {
      return res.status(404).json({
        error: `project '${term.value}' has no PROJECT profile in ${ns}; write it first: kbc kb-write.py PROJECT <profile.md>`,
      })
    }

    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(content)], { type: contentType }), filename)
    form.append('namespace', ns)
    form.append('description', `Tooling archive of project ${term.value}`)
    const up = await fetch(`${WIP_BASE}/api/document-store/files`, { method: 'POST', headers: { 'X-API-Key': key }, body: form })
    const upText = await up.text()
    if (!up.ok) {
      // WIP's own refusal (permission, its upload allowlist, size) is the caller's to
      // act on; pass the 4xx through rather than calling it an outage.
      return res.status(up.status >= 400 && up.status < 500 ? up.status : 502)
        .json({ error: `WIP refused the upload (${up.status}): ${upText.slice(0, 300)}` })
    }
    const file = JSON.parse(upText) as AnyObj
    const fileId = String(file.file_id || '')
    if (!fileId) return res.status(502).json({ error: `WIP upload answered without a file_id: ${upText.slice(0, 300)}` })

    const replaced = typeof profile.data?.tooling === 'string' && profile.data.tooling ? profile.data.tooling : null
    let failure = `still conflicting after ${PATCH_MAX_RETRIES} retries`
    let failStatus = 409
    let version = profile.version
    try {
      for (let attempt = 0; attempt < PATCH_MAX_RETRIES; attempt++) {
        const d = await wipReq('PATCH', `/api/document-store/documents?namespace=${encodeURIComponent(ns)}`, key,
          [{ document_id: profile.document_id, patch: { tooling: fileId }, if_match: version }])
        const r: AnyObj = (d.results || [])[0] || {}
        if (r.status === 'updated' || r.status === 'unchanged') {
          return res.json({
            app: term.value, namespace: ns, document_id: profile.document_id, file_id: fileId,
            filename: file.filename ?? filename, size_bytes: file.size_bytes ?? content.length,
            content_type: file.content_type ?? contentType, replaced,
          })
        }
        if (r.error_code !== 'concurrency_conflict') {
          failure = r.error || JSON.stringify(r)
          failStatus = statusForErrorCode(r.error_code)
          break
        }
        const cur = await wipReq('GET', `/api/document-store/documents/${profile.document_id}?namespace=${encodeURIComponent(ns)}`, key)
        version = cur.version
      }
    } catch (e) {
      failure = (e as Error).message
      failStatus = errStatus(e)
    }
    const discarded = await discardFile(fileId, ns, key)
    res.status(failStatus).json({
      error: `linking the archive to the profile failed: ${failure}`,
      document_id: profile.document_id, file_id: fileId, file_discarded: discarded,
    })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// GET /types — the doc-type manifest the write client lists/validates against
// (CASE-482). Entity templates only; write_mode is derived from the same
// metadata.custom.write the gateway mints from ('mint' when present, else
// 'natural' upsert by identity). The schema is the single source — this just
// surfaces it, so the client never hand-maintains a type list.
router.get('/types', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  // Enumerate with the gateway key so a namespace-scoped caller still discovers
  // Library types their own key can't LIST (CASE-573); callerKey stays the auth gate.
  const enumKey = GATEWAY_KEY || key
  // Span every configured namespace (CASE-518): a producer's --list must show
  // Library types (LIBRARY_DOC) alongside corpus types; each type is tagged with
  // its home namespace. An explicit ?namespace= still scopes to one.
  const namespaces = req.query.namespace
    ? [String(req.query.namespace)]
    : [NS_DEFAULT, ...(NS_LIBRARY ? [NS_LIBRARY] : [])]
  try {
    const perNs = await Promise.all(
      namespaces.map(async (ns) => {
        const [d, policies] = await Promise.all([
          // latest_only so a multi-version template (e.g. LIBRARY_DOC v1+v2) lists once.
          wipReq('GET', `/api/template-store/templates?namespace=${ns}&latest_only=true&page_size=100`, enumKey),
          loadPolicies(ns, enumKey),
        ])
        return (d.items || [])
          .filter((t: AnyObj) => (t.usage || 'entity') !== 'relationship')
          .map((t: AnyObj) => {
            const cfg = policies.get(t.value)
            return {
              type: t.value,
              namespace: ns,
              label: t.label || t.value,
              write_mode: cfg ? 'mint' : 'natural',
              synonym_prefix: cfg?.prefix || null,
              identity_fields: t.identity_fields || [],
              // The latest version's field names, so a client can tell whether this
              // namespace's template has a field yet before sending it: WIP refuses
              // a field the template does not declare, and a field added by a
              // migration reaches each namespace at its own time.
              fields: ((t.fields || []) as AnyObj[]).map((f) => f.name),
            }
          })
      }),
    )
    const types = perNs.flat().sort((a: AnyObj, b: AnyObj) => String(a.type).localeCompare(String(b.type)))
    // `namespace` (the corpus/first) is kept for back-compat alongside `namespaces`
    // (CASE-518 review #6) — a consumer reading the old top-level field still works.
    res.json({ namespace: namespaces[0], namespaces, total: types.length, types })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// POST /namespaces — create a new knowledge domain: a namespace seeded with the
// full corpus model (vocabularies, templates, edge types, write policies) plus a
// bootstrap record, exactly as BootstrapGate seeds one. Body {namespace,
// description?}. Runs with the CALLER's key like every gateway route, so whether
// the caller may create namespaces is WIP's decision, not ours. Never re-seeds:
// an existing namespace with content answers 409 and is left untouched; an empty
// one (a failed earlier attempt) is seeded. A failure says whether it left a
// namespace behind. Library is not touched.
router.post('/namespaces', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const b: AnyObj = req.body || {}
  const ns = typeof b.namespace === 'string' ? b.namespace.trim() : ''
  // A namespace prefix lands in URL paths and Postgres schema names; reject
  // anything but a lowercase slug here rather than at the far end of a half-seed.
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(ns)) {
    return res.status(400).json({ error: 'namespace must be a lowercase slug: a-z, 0-9, "-", starting with a letter' })
  }
  // Who may turn a reserved namespace into a knowledge base: a KB administrator,
  // i.e. a caller holding admin on the deployment's main corpus. Agents that file
  // cases hold write there and are refused. Whether the namespace may exist at all
  // is the operator's reservation, checked by WIP when the app's key creates it.
  let perm: AnyObj | null = null
  try {
    perm = await wipReq('GET', `/api/registry/my/namespaces/${encodeURIComponent(NS_DEFAULT)}/permission`, key)
  } catch (e) {
    // 401/403/404 all mean this key has no access there; anything else is the
    // check failing, not an answer, and must not read as a refusal.
    if (!(e instanceof WipError) || ![401, 403, 404].includes(e.status)) {
      return res.status(errStatus(e)).json({ error: `cannot check the caller's permission: ${(e as Error).message}` })
    }
  }
  if (perm?.permission !== 'admin') {
    return res.status(403).json({
      error: `creating a knowledge base needs admin on '${NS_DEFAULT}'; this key holds `
        + `${perm?.permission ? `'${perm.permission}'` : 'no access'} there`,
    })
  }
  // Seed with the app's own key, so the app can see everything it seeds; WIP lets it
  // create only a namespace the install reserved for it. Without an app key (local
  // dev) the caller's key, already checked above, seeds instead.
  const seedKey = GATEWAY_KEY || key
  const steps: string[] = []
  try {
    const out = await createCorpusNamespace(ns, seedKey,
      typeof b.description === 'string' ? b.description : undefined,
      (p) => { steps.push(p.detail) })
    if (!out) {
      return res.status(409).json({ error: `namespace '${ns}' already exists and has content — used as-is, not re-seeded` })
    }
    return res.status(201).json({ ...out, steps })
  } catch (e) {
    if (e instanceof NamespaceNotReserved) {
      return res.status(409).json({ error_code: 'not_reserved', error: e.message, namespace: ns, steps })
    }
    // wip-api errors carry the upstream status in their message ("WIP PUT …: 403 …").
    const m = /: (\d{3}) /.exec((e as Error).message)
    const status = m && Number(m[1]) >= 400 && Number(m[1]) < 500 ? Number(m[1]) : 502
    return res.status(status).json({ error: (e as Error).message, namespace: ns, steps })
  }
})

// GET /topics?type=CASE_RECORD — the topic vocabulary a writer must pick from.
//
// The write path VALIDATES `topics` against this vocabulary and rejects unknown
// values, and the playbook instructs writers to "pick 1–4 from KB_TOPIC" — but the
// only way to see it was the Topic facet in the browser, which an agent filing
// through the served client does not have. A required, validated field with no
// machine-readable domain leaves guess-and-retry against a live gateway as the
// only discovery path; on canonical that mints real case numbers to learn a
// vocabulary. Reported by a BE-YAC whose write was rejected on two invented tags.
//
// Which vocabulary is read off the template's own `topics` field, exactly as the
// write-time fallback does — this route names no terminology, so a type pointed at
// a different vocabulary is answered correctly without touching this code.
//
// The hierarchy is part of the answer, not decoration: tagging a leaf surfaces the
// doc under its ancestors, so a writer choosing between a parent and its child is
// making a real choice and needs to see the shape. Aliases likewise — they are
// accepted spellings, and hiding them makes a valid tag look invalid.
router.get('/topics', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const enumKey = GATEWAY_KEY || key
  const type = String(req.query.type || 'CASE_RECORD').toUpperCase()
  const ns = req.query.namespace ? String(req.query.namespace) : NS_DEFAULT
  try {
    const tpl = await wipReq('GET',
      `/api/template-store/templates/by-value/${encodeURIComponent(type)}?namespace=${ns}`, enumKey)
    const field = (tpl.fields || []).find(
      (f: AnyObj) => f.name === TOPIC_FIELD && f.array_item_type === 'term')
    const ref = field?.array_terminology_ref
    if (!ref) {
      return res.status(404).json({
        error: `${type} has no '${TOPIC_FIELD}' term-array field — it carries no topic vocabulary`,
      })
    }
    // Terms list from the namespace that OWNS the terminology; a cross-namespace
    // list answers 200 with zero items rather than erroring, which would read as
    // "the vocabulary is empty" and quietly hand back nothing to pick from.
    const term = await wipReq('GET', `/api/def-store/terminologies/${ref}?namespace=${ns}`, enumKey)
    const homeNs = term.namespace || ns
    const [termsResp, relResp] = await Promise.all([
      wipReq('GET', `/api/def-store/terminologies/${ref}/terms?namespace=${homeNs}&page_size=1000`, enumKey),
      wipReq('GET', `/api/def-store/ontology/term-relations/all?namespace=${homeNs}&page_size=1000`, enumKey),
    ])
    const terms: AnyObj[] = (termsResp.items || []).filter((t: AnyObj) => t.status === 'active')
    // child value -> {parent, relation}. The relations listing is namespace-wide,
    // so restrict to relations whose BOTH ends live in this terminology.
    const parentOf = new Map<string, { parent: string; relation: string }>()
    const children = new Map<string, string[]>()
    for (const r of (relResp.items || []) as AnyObj[]) {
      if (r.status !== 'active') continue
      if (r.source_terminology_id !== ref || r.target_terminology_id !== ref) continue
      const child = String(r.source_term_value), parent = String(r.target_term_value)
      if (parentOf.has(child)) continue
      parentOf.set(child, { parent, relation: String(r.relation_type) })
      children.set(parent, [...(children.get(parent) ?? []), child])
    }
    const byValue = new Map(terms.map((t) => [String(t.value), t]))
    const sortVals = (vals: string[]) =>
      [...new Set(vals)].sort((a, b) =>
        (byValue.get(a)?.sort_order ?? 0) - (byValue.get(b)?.sort_order ?? 0) || a.localeCompare(b))
    // Depth-first from the roots so the flat list PRINTS as the tree it is.
    const out: AnyObj[] = []
    const walk = (value: string, depth: number, seen: Set<string>) => {
      const t = byValue.get(value)
      if (!t || seen.has(value)) return
      const link = parentOf.get(value)
      out.push({
        value,
        label: t.label || value,
        aliases: t.aliases || [],
        parent: link?.parent ?? null,
        relation: link?.relation ?? null,
        depth,
      })
      for (const c of sortVals(children.get(value) ?? [])) walk(c, depth + 1, new Set([...seen, value]))
    }
    for (const v of sortVals([...byValue.keys()].filter((v) => !parentOf.has(v)))) walk(v, 0, new Set())
    // A term whose parent is missing or cycles would never be reached by the walk.
    // Emit it flat rather than dropping it: an unreachable term is still a legal
    // tag, and silently omitting it recreates this route's own bug one level down.
    for (const v of sortVals([...byValue.keys()])) {
      if (out.some((o) => o.value === v)) continue
      const link = parentOf.get(v)
      const t = byValue.get(v) as AnyObj
      out.push({
        value: v, label: t.label || v, aliases: t.aliases || [],
        parent: link?.parent ?? null, relation: link?.relation ?? null, depth: 0, orphaned: true,
      })
    }
    res.json({
      type, terminology: term.value || String(ref), namespace: homeNs,
      total: out.length, topics: out,
    })
  } catch (e) {
    res.status(errStatus(e)).json({ error: (e as Error).message })
  }
})

// ---------------------------------------------------------------------------
// Full-text search (CASE-707). The structured verbs above filter on values you
// already know; this is the "which docs mention X" surface. Without it an agent's
// only options were grep-after-fetch or raw reporting SQL — and the SQL detour is
// exactly what the gateway-only discipline exists to prevent.
//
// kb + library are ONE corpus: the fan-out mirrors the UI's, including its
// per-namespace catch, because a namespace with no FTS data yet must not sink the
// whole search.

// The search domain comes from the CALLER and reaches URL query strings, so its
// shape is enforced: a namespace slug, hyphens included (DECISION-1 domains like
// `dev-proj-a`).
const NS_NAME_RE = /^[a-z][a-z0-9_-]*$/

// FTS hits carry the template value but no title, and a title is what makes a
// result readable; a project-scoped search also needs each hit's `app` term. Both
// come from the document store with the CALLER's key, ONE query per matched type.
// Raw reporting SQL would be cheaper but is reserved to admin and service keys
// (CASE-851): built on it, search silently returned nothing for every
// namespace-scoped key. A type that cannot be read is skipped, not fatal.
interface HitDoc { title: string | null; appTermId: string | null }
async function docsForHits(ns: string, hits: AnyObj[], key: string): Promise<Map<string, HitDoc>> {
  const out = new Map<string, HitDoc>()
  const byType = new Map<string, string[]>()
  for (const h of hits) {
    const type = String(h.value ?? '')
    const id = String(h.id ?? '')
    if (!type || !id) continue
    byType.set(type, [...(byType.get(type) ?? []), id])
  }
  await Promise.all([...byType].map(async ([type, ids]) => {
    try {
      const tid = await templateId(type, ns, key)
      const d = await wipReq('POST', `/api/document-store/documents/query?namespace=${encodeURIComponent(ns)}`, key, {
        template_id: tid, filters: [{ field: 'document_id', operator: 'in', value: ids }], page_size: ids.length,
      })
      for (const doc of (d.items ?? []) as AnyObj[]) {
        const app = ((doc.term_references ?? []) as AnyObj[]).find((r) => r.field_path === 'app')
        out.set(String(doc.document_id), {
          title: typeof doc.data?.title === 'string' ? doc.data.title : null,
          appTermId: app?.term_id ? String(app.term_id) : null,
        })
      }
    } catch {
      // unreadable or unknown type: its hits keep a null title and match no project
    }
  }))
  return out
}

// GET /search?q=&mode=auto|fts|substring&type=&limit=&app=
router.get('/search', async (req, res) => {
  const key = callerKey(req, res)
  if (!key) return
  const q = String(req.query.q ?? '').trim()
  if (!q) return res.status(400).json({ error: 'q is required' })
  const raw = String(req.query.mode ?? 'auto')
  const mode = ['auto', 'fts', 'substring'].includes(raw) ? raw : 'auto'
  const typeFilter = req.query.type ? String(req.query.type).toUpperCase() : null
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100)
  // The requested knowledge domain plus the library. ?namespace= selects the domain
  // as on every other route; it used to be ignored here, so a client pointed at
  // another domain silently searched the default one.
  const corpus = req.query.namespace ? String(req.query.namespace) : NS_DEFAULT
  const namespaces = [...new Set([corpus, NS_LIBRARY])].filter((n) => NS_NAME_RE.test(n))
  // ?app= scopes the search to one project: the KB_APP term it names (by value or
  // any alias) in this domain. A hit stays only if its document is tagged with that
  // TERM — compared on the resolved term id, so every spelling a writer used counts.
  const appQ = req.query.app ? String(req.query.app).trim() : ''
  let appTermId: string | null = null
  if (appQ) {
    try {
      const tm = await wipReq('GET', `/api/def-store/terminologies/by-value/KB_APP?namespace=${encodeURIComponent(corpus)}`, key)
      appTermId = (await resolveTerm(tm.terminology_id, appQ, key))?.term_id ?? null
    } catch (e) {
      // No KB_APP vocabulary here is "names no term"; an outage is not.
      if (!isNotFound(e)) return res.status(errStatus(e)).json({ error: (e as Error).message })
      appTermId = null
    }
    if (!appTermId) {
      return res.status(400).json({ error: `app '${appQ}' names no KB_APP term in ${corpus}` })
    }
  }

  const perNs = await Promise.all(
    namespaces.map(async (ns) => {
      try {
        // The type filter is DELEGATED to reporting-sync rather than applied here.
        // Filtering locally on each hit's reported type meant two places decided
        // what a type name matches, and they disagreed the moment the reporting
        // layer changed how it names things (CASE-810: hits came back as
        // CASE_RECORD__V1, so an equality test against CASE_RECORD silently kept
        // nothing). It also made the platform's unmatched-template signal
        // unreachable — it can only report on a filter it was actually given.
        const r = await wipReq(
          'POST', `/api/reporting-sync/search?namespace=${encodeURIComponent(ns)}`, key,
          { query: q, mode, types: ['document'], page_size: 100, ...(typeFilter ? { template: typeFilter } : {}) },
        )
        const hits: AnyObj[] = Object.values(r.results ?? {}).flatMap(
          (b) => ((b as AnyObj).items as AnyObj[]) ?? [],
        )
        const docs = await docsForHits(ns, hits, key)
        const kept = appTermId ? hits.filter((h) => docs.get(String(h.id))?.appTermId === appTermId) : hits
        return {
          // null (not false) when the platform predates the signal — absence of
          // evidence, which must not be reported as a matched filter (CASE-811).
          unmatched: r.unmatched_template === undefined ? null : r.unmatched_template != null,
          items: kept.map((h) => ({
            document_id: h.id,
            template_value: h.value ?? null,
            namespace: ns,
            title: docs.get(String(h.id))?.title ?? null,
            score: h.score == null ? null : Number(h.score),
            // Snippet carries the platform's <b> highlight markup and embedded
            // newlines; passed through as-is so each consumer renders it its own way.
            snippet: h.snippet ?? null,
            updated_at: h.updated_at ?? null,
          })),
        }
      } catch (e) {
        // A namespace with no FTS data must not sink the whole search — and it
        // reports no verdict on the filter, rather than a negative one. Any other
        // failure (a Registry outage answers 503) is reported, never shown as "no
        // hits": an empty result would claim the namespace was searched.
        return { unmatched: null, items: [] as AnyObj[], failure: isNotFound(e) ? null : e }
      }
    }),
  )
  const failed = namespaces.filter((_, i) => perNs[i]?.failure)
  if (failed.length > 0 && failed.length === namespaces.length) {
    const e = perNs[0]?.failure
    return res.status(errStatus(e)).json({ error: `search failed in every namespace: ${(e as Error).message}` })
  }
  const all = perNs.flatMap((p) => p.items).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
  // Search spans namespaces, so a type is only "unmatched" when EVERY namespace
  // that answered said so — matching in one is enough to make the filter valid.
  // Namespaces that errored or gave no verdict abstain; if none gave a verdict,
  // the answer is null (unknown), never a false negative.
  const verdicts = perNs.map((p) => p.unmatched).filter((v): v is boolean => v !== null)
  const unmatchedTemplate =
    typeFilter && verdicts.length > 0 && verdicts.every(Boolean) ? typeFilter : null
  // Report the cap rather than silently truncating: the per-namespace page_size
  // above is itself a window, so `truncated` means "there is more", not a total.
  res.json({
    query: q, mode, namespaces, type: typeFilter, app: appQ || null,
    // Echoes the requested type when it matched no reporting table in any
    // namespace searched — so a caller can tell a bad type name from a genuine
    // zero-result instead of reading silence as an answer (CASE-811).
    unmatched_template: unmatchedTemplate,
    returned: Math.min(all.length, limit), truncated: all.length > limit,
    // Namespaces whose search failed (not merely empty): their hits are missing.
    ...(failed.length ? { unavailable_namespaces: failed } : {}),
    items: all.slice(0, limit),
  })
})

export default router
