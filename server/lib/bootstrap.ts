/**
 * Server-side bootstrap library — the offer-on-empty / use-on-exists pattern.
 *
 * Two-namespace aware (CASE-518): bootstraps a KB-corpus namespace (server/seed/)
 * and, when configured, a Technical Library namespace (server/seed-library/). Each
 * namespace is seeded from its own dir through the identical seed flow; the library
 * namespace is created with `allowed_external_refs` pointing at the corpus namespace
 * so Library docs can reference corpus docs (Library → KB reference fields; CASE-538
 * — relationships can't cross namespaces, plain refs can).
 *
 * Three rules (per CLAUDE.md "Bootstrap on Launch — BootstrapGate"):
 *   1. If a configured namespace does NOT exist on launch, the app shows the user
 *      an explicit bootstrap offer. We do NOT auto-bootstrap silently.
 *   2. If all configured namespaces DO exist, the app uses them as-is. No schema
 *      reconciliation, no "templates differ" check. Rolling redeploys against
 *      existing namespaces must come up clean. The one exception is a bootstrap
 *      that never finished: the corpus namespace exists without its bootstrap
 *      record (see checkStatusDetail).
 *   3. On user-initiated bootstrap, write one BOOTSTRAP_RECORD audit doc (in the
 *      corpus namespace — only it carries the template) capturing app version,
 *      timestamp, everything created across both namespaces, and the commit SHA.
 *      It is written last and is mandatory: its presence is what says the
 *      bootstrap finished, so a failed record write fails the bootstrap.
 *
 * Restore is NOT an app concern. The bootstrap UI MENTIONS restore as an
 * alternative the user may prefer; it does not provide UI for it.
 */

import { wipGet, wipPost, wipPut } from './wip-api.js'
import { readFileSync, readdirSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SEED_DIR = join(__dirname, '..', 'seed')
const SEED_LIBRARY_DIR = join(__dirname, '..', 'seed-library')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = Record<string, any>

/**
 * One namespace to bootstrap: its name, the seed dir to read from, the
 * create-body for the namespace upsert, and whether it carries write-policies /
 * the audit record.
 */
interface NamespacePlan {
  namespace: string
  seedDir: string
  nsCreate: AnyObj
  writePolicies: boolean
  audit: boolean
  label: string
  /**
   * `${NAME}` tokens substituted into this plan's seed files before parsing.
   *
   * Exists because a reference to a terminology in ANOTHER namespace must name
   * that namespace explicitly — bare values resolve own-namespace only, by
   * deliberate platform contract (CASE-813). A literal `kb:KB_TOPIC` in a seed
   * would be as unportable as a hardcoded UUID, since the corpus namespace is
   * deployment-configurable, so seeds write `${CORPUS_NS}:KB_TOPIC` and the
   * deployment's own configured name is filled in here.
   */
  placeholders: Record<string, string>
  /** Key every WIP call runs with; absent = the server's own key (BootstrapGate). */
  apiKey?: string
}

/**
 * Read a seed file, substitute `${NAME}` placeholders, then parse.
 *
 * An unsubstituted placeholder is fatal: it would otherwise reach the API as a
 * literal `${…}` and fail far from its cause, or worse, be stored verbatim.
 */
function readSeedJson(path: string, placeholders: Record<string, string>): AnyObj {
  let text = readFileSync(path, 'utf-8')
  for (const [name, value] of Object.entries(placeholders)) {
    text = text.split(`\${${name}}`).join(value)
  }
  const leftover = text.match(/\$\{[A-Z_][A-Z0-9_]*\}/)
  if (leftover) {
    throw new Error(`${path}: unsubstituted placeholder ${leftover[0]} (known: ${Object.keys(placeholders).join(', ') || 'none'})`)
  }
  return JSON.parse(text)
}

// The bootstrap provenance template's value is namespace-prefixed
// (<NS_PREFIX>_BOOTSTRAP_RECORD): every app used to mint the same literal
// BOOTSTRAP_RECORD from its own seed copy, so any merge of two app-derived
// namespaces collided on that one template and refused — and a prefixed record
// carried into a merged namespace is self-labeling foreign history. Derived
// from the app's CANONICAL corpus namespace, not the per-run override: the
// seed file carries this same literal value, and seed and lookup must agree
// even when the test harness bootstraps into a scratch namespace. Namespaces
// bootstrapped before this change keep their unprefixed BOOTSTRAP_RECORD —
// a template's value is its identity; renaming would be a fork.
const CANONICAL_CORPUS_NS = 'kb'
export const BOOTSTRAP_RECORD_VALUE = `${CANONICAL_CORPUS_NS.toUpperCase().replace(/-/g, '_')}_BOOTSTRAP_RECORD`

/**
 * Resolve the namespaces to bootstrap from env.
 *
 * - Corpus namespace = KB_BOOTSTRAP_NAMESPACE (test-harness override) ||
 *   WIP_NAMESPACE || 'kb'. Production is 'kb' (BootstrapGate offer-on-empty).
 * - Library namespace = KB_LIBRARY_NAMESPACE || 'library' — two-namespace by
 *   default (CASE-518 cutover). Suppressed when KB_BOOTSTRAP_NAMESPACE is set, so
 *   the test harness (tools/bootstrap-ns.ts) bootstraps exactly one throwaway namespace.
 *
 * The library's allowed_external_refs is resolved to the ACTUAL corpus namespace
 * name — the seed's namespace.json carries the dev value (kb-libdev), but a
 * deployment picks its own corpus name, so we substitute it here.
 */
function buildPlans(): NamespacePlan[] {
  const corpus = process.env.KB_BOOTSTRAP_NAMESPACE || process.env.WIP_NAMESPACE || CANONICAL_CORPUS_NS
  const libraryNs = process.env.KB_BOOTSTRAP_NAMESPACE
    ? '' // single-namespace test harness (tools/bootstrap-ns.ts)
    : process.env.KB_LIBRARY_NAMESPACE || 'library' // two-namespace by default (CASE-518)

  const plans: NamespacePlan[] = [
    {
      namespace: corpus,
      seedDir: SEED_DIR,
      nsCreate: { description: `${corpus} app data (bootstrap created)` },
      writePolicies: true,
      audit: true,
      label: 'corpus',
      placeholders: { CORPUS_NS: corpus },
    },
  ]

  if (libraryNs && existsSync(SEED_LIBRARY_DIR)) {
    let cfg: AnyObj = {}
    try {
      cfg = JSON.parse(readFileSync(join(SEED_LIBRARY_DIR, 'namespace.json'), 'utf-8'))
    } catch {
      cfg = {}
    }
    plans.push({
      namespace: libraryNs,
      seedDir: SEED_LIBRARY_DIR,
      nsCreate: {
        description: cfg.description || `${libraryNs} app data (bootstrap created)`,
        isolation_mode: cfg.isolation_mode || 'open',
        allowed_external_refs: [corpus],
        ...(cfg.deletion_mode ? { deletion_mode: cfg.deletion_mode } : {}),
      },
      writePolicies: false,
      audit: false,
      label: 'library',
      placeholders: { CORPUS_NS: corpus, LIBRARY_NS: libraryNs },
    })
  }

  return plans
}

interface BulkItemResult {
  index?: number
  status?: string
  id?: string
  error?: string
  error_code?: string
}

/**
 * Throw if any item in a bulk-write response has status='error'.
 *
 * Per PoNIF #4 (Bulk-First — 200 OK Always), WIP write APIs return HTTP
 * 200 even when individual items fail; the per-item status is in
 * `results[].status`. wipPost only validates HTTP status, so without
 * this check, per-item errors are silently dropped.
 */
function assertBulkSuccess(response: unknown, context: string): void {
  const r = response as { results?: BulkItemResult[] } | BulkItemResult[]
  const items = Array.isArray(r) ? r : r.results || []
  const errors = items.filter((i) => i.status === 'error')
  if (errors.length) {
    const summary = errors
      .map((e) => `[${e.index ?? '?'}] ${e.error_code || ''} ${e.error || 'unknown'}`.trim())
      .join('; ')
    throw new Error(`${context}: ${errors.length}/${items.length} items failed — ${summary}`)
  }
}

// How the status check went, as the start page tells it apart:
//   wip_unreachable — no answer from WIP at all (connection refused, timeout, DNS);
//   wip_key_refused — WIP answered, and refused the app's API key (401/403): a key
//                     not yet accepted after an install (on k8s, until the mounted
//                     key file refreshes), rotated, or revoked. Not an outage;
//   wip_error       — WIP answered with another error status (a 5xx, typically);
//   check_failed    — the check itself failed here, before or after asking WIP (set
//                     by the route, never by checkStatus);
//   incomplete      — the corpus namespace exists without its bootstrap record and
//                     holds no data: a bootstrap stopped partway, and may resume;
//   resume_blocked  — the corpus namespace exists without its bootstrap record but
//                     holds data: it is in use, and no resume is offered.
export type BootstrapStatus =
  | 'unknown' | 'wip_unreachable' | 'wip_key_refused' | 'wip_error' | 'check_failed'
  | 'needs_bootstrap' | 'incomplete' | 'resume_blocked' | 'ready'

/** A status, with the HTTP status WIP answered and the error, where there was one,
 *  and for 'resume_blocked' the sentence the start page shows. */
export interface StatusDetail {
  status: BootstrapStatus
  http_status?: number
  error?: string
  message?: string
}

/** How a failed WIP call reads on the start page: no answer, a refused key, or another error. */
function wipFailure(e: unknown): StatusDetail {
  const http = (e as { status?: number }).status
  const error = (e as Error).message
  // wipGet attaches the status only when WIP answered; no status means no answer.
  if (typeof http !== 'number') return { status: 'wip_unreachable', error }
  if (http === 401 || http === 403) return { status: 'wip_key_refused', http_status: http, error }
  return { status: 'wip_error', http_status: http, error }
}

export interface BootstrapProgress {
  step: string
  detail: string
  done: boolean
  error?: string
}

/**
 * Check whether WIP is reachable and the app's namespaces are bootstrapped.
 *
 * - the corpus namespace holds its bootstrap record → 'ready' when every planned
 *   namespace exists, else 'needs_bootstrap' (the run seeds the missing ones);
 * - the corpus namespace does not exist            → 'needs_bootstrap';
 * - it exists without the record, and the planned namespaces hold no data
 *                                                  → 'incomplete' (resume offered);
 * - it exists without the record, and they hold data → 'resume_blocked'.
 *
 * The record is written last, and only into the corpus namespace, after every
 * planned namespace is seeded: its presence means the run finished. A namespace
 * without it was left by a run that stopped partway, and must not read as ready.
 * We still do NOT check "has the expected templates": that is schema
 * reconciliation.
 *
 * A resume re-posts the seed, and template create is an upsert, so a seed that
 * differs from a live template would become its new version: a resume is only
 * offered where nobody has written data yet. "Data" is every document except the
 * WRITE_POLICY config documents, which the seed itself writes before the record.
 */
export async function checkStatus(): Promise<BootstrapStatus> {
  return (await checkStatusDetail()).status
}

/** checkStatus, with the HTTP status and error message the start page shows. */
export async function checkStatusDetail(): Promise<StatusDetail> {
  let namespaces: Array<{ prefix: string }>
  try {
    namespaces = (await wipGet('/api/registry/namespaces')) as Array<{ prefix: string }>
  } catch (e) {
    return wipFailure(e)
  }

  const have = new Set(namespaces.map((ns) => ns.prefix))
  const plans = buildPlans()
  // buildPlans() always puts the corpus plan, the one carrying the record, first.
  const corpus = (plans.find((p) => p.audit) ?? plans[0]!).namespace
  const allPresent = plans.every((p) => have.has(p.namespace))
  if (!have.has(corpus)) return { status: 'needs_bootstrap' }

  try {
    if (await hasBootstrapRecord(corpus)) return { status: allPresent ? 'ready' : 'needs_bootstrap' }
  } catch (e) {
    return wipFailure(e)
  }

  const populated: string[] = []
  for (const p of plans.filter((p) => have.has(p.namespace))) {
    const n = await countDataDocuments(p.namespace)
    if (n === null) {
      // Fail closed: a resume is only offered when emptiness is confirmed.
      return {
        status: 'resume_blocked',
        message:
          `The bootstrap of '${corpus}' did not finish, and it could not be checked whether ` +
          `'${p.namespace}' already holds data (the document listing failed). Check that WIP is ` +
          `healthy, then check again.`,
      }
    }
    if (n > 0) populated.push(`'${p.namespace}' (${n} document${n === 1 ? '' : 's'})`)
  }
  if (populated.length) {
    return {
      status: 'resume_blocked',
      message:
        `The bootstrap of '${corpus}' did not finish (it has no bootstrap record), but ` +
        `${populated.join(', ')} already ${populated.length === 1 ? 'holds' : 'hold'} data, so it ` +
        `is in use, not half-built. Resuming would re-post the app's templates over that data. ` +
        `Repair it from the WIP console: restore a backup, or delete the namespace and bootstrap again.`,
    }
  }
  return { status: 'incomplete' }
}

// Namespaces bootstrapped before the record value was namespace-prefixed (canonical
// `kb` among them) carry the literal BOOTSTRAP_RECORD, and have no template under
// the prefixed value. A template's value is its identity, so they keep it; it is
// accepted as this app's record, read and written. The lookup is scoped to the
// corpus namespace, so a record found there was written into it.
const LEGACY_BOOTSTRAP_RECORD_VALUE = 'BOOTSTRAP_RECORD'

/** The record template of a namespace (prefixed first, then legacy), or null when it has neither. */
async function recordTemplate(
  namespace: string,
  key?: string,
): Promise<{ template_id: string; version: number } | null> {
  for (const value of [BOOTSTRAP_RECORD_VALUE, LEGACY_BOOTSTRAP_RECORD_VALUE]) {
    try {
      return (await wipGet(
        `/api/template-store/templates/by-value/${value}?namespace=${namespace}`,
        key,
      )) as { template_id: string; version: number }
    } catch (e) {
      // 404: no template under this value. Anything else is a failed check, not an absence.
      if ((e as { status?: number }).status !== 404) throw e
    }
  }
  return null
}

/** Number of active documents in a namespace, of one template when given. */
async function countOf(namespace: string, templateId?: string): Promise<number> {
  const byTemplate = templateId ? `&template_id=${templateId}` : ''
  // status=active: without it the listing counts soft-deleted documents too, so a
  // deleted record would still read as a finished bootstrap, and deleted data as use.
  const docs = (await wipGet(
    `/api/document-store/documents?namespace=${namespace}${byTemplate}&status=active&page_size=1`,
  )) as { total?: number; items?: unknown[] }
  return docs.total ?? docs.items?.length ?? 0
}

/** Does the namespace hold a bootstrap record? A failed lookup throws. */
async function hasBootstrapRecord(namespace: string): Promise<boolean> {
  const tmpl = await recordTemplate(namespace)
  return tmpl !== null && (await countOf(namespace, tmpl.template_id)) > 0
}

/**
 * Documents in a namespace other than the WRITE_POLICY config the seed writes, or
 * null when the listing fails.
 */
async function countDataDocuments(namespace: string): Promise<number | null> {
  try {
    const all = await countOf(namespace)
    if (all === 0) return 0
    let policies = 0
    try {
      const tmpl = (await wipGet(
        `/api/template-store/templates/by-value/WRITE_POLICY?namespace=${namespace}`,
      )) as { template_id: string }
      policies = await countOf(namespace, tmpl.template_id)
    } catch (e) {
      if ((e as { status?: number }).status !== 404) throw e
    }
    return all - policies
  } catch {
    return null
  }
}

/** Accumulates everything created across all namespaces for the audit record. */
interface Created {
  templatesCreated: string[]
  edgeTypesCreated: string[]
  terminologiesCreated: string[]
}

/**
 * Run the bootstrap across all configured namespaces, or resume one that stopped
 * partway. Calls onProgress for each step. One BOOTSTRAP_RECORD audit doc is
 * written to the corpus namespace at the end, capturing entities created across
 * every namespace; a failure to write it fails the run.
 */
export async function runBootstrap(
  onProgress: (p: BootstrapProgress) => void,
): Promise<void> {
  const startedAt = new Date().toISOString()
  const plans = buildPlans()
  const created: Created = {
    templatesCreated: [],
    edgeTypesCreated: [],
    terminologiesCreated: [],
  }

  try {
    // The start page offers a run only for 'needs_bootstrap' and 'incomplete'; the
    // rest are refused here too, so a direct POST cannot re-post the seed over a
    // namespace in use. A failed check is not "nothing exists": treating it so
    // would seed every planned namespace, existing ones included.
    const current = await checkStatusDetail()
    if (current.status === 'resume_blocked') throw new Error(current.message)
    if (current.status === 'ready') {
      throw new Error(
        'The bootstrap is already complete: every namespace exists and the bootstrap record is there. ' +
          'Re-bootstrapping a namespace in use is a WIP console action.',
      )
    }
    if (current.status !== 'needs_bootstrap' && current.status !== 'incomplete') {
      throw new Error(`Cannot check the namespaces before bootstrapping (${current.status}): ${current.error ?? ''}`)
    }

    // needs_bootstrap: seed ONLY the namespaces that don't exist yet (CASE-518
    // review #3). An existing one is in use (canonical `kb`, when only `library`
    // is missing) and is used as-is.
    // incomplete: the last run stopped before its record, and the check confirmed
    // no planned namespace holds data, so every one is seeded again. Each step is
    // idempotent: namespace PUT upserts, terminologies and terms are created with
    // on_conflict=validate, duplicate term-relations are skipped, template create
    // upserts, and WRITE_POLICY docs upsert on their identity (doc_type).
    const resume = current.status === 'incomplete'
    const nss = (await wipGet('/api/registry/namespaces')) as Array<{ prefix: string }>
    const existing = new Set(nss.map((n) => n.prefix))
    for (const plan of plans) {
      if (existing.has(plan.namespace) && !resume) {
        onProgress({
          step: 'skip',
          detail: `[${plan.label}] ${plan.namespace} already exists — using as-is (no re-seed)`,
          done: false,
        })
        continue
      }
      if (existing.has(plan.namespace)) {
        onProgress({
          step: 'resume',
          detail: `[${plan.label}] ${plan.namespace} exists from a bootstrap that did not finish — completing it`,
          done: false,
        })
      }
      await seedNamespace(plan, onProgress, created)
    }

    // BOOTSTRAP_RECORD goes to the corpus namespace (only it carries the
    // template), recording everything created across both namespaces. It is
    // written LAST and is not optional: its presence is what checkStatusDetail()
    // reads as "the bootstrap finished". A run that cannot write it has not
    // finished, and the next check offers to resume.
    const auditPlan = plans.find((p) => p.audit)
    if (auditPlan) {
      onProgress({ step: 'audit', detail: 'Writing BOOTSTRAP_RECORD audit doc...', done: false })
      await writeBootstrapRecord(auditPlan.namespace, { startedAt, ...created })
    }

    onProgress({ step: 'done', detail: 'Bootstrap complete', done: true })
  } catch (err) {
    onProgress({
      step: 'error',
      detail: (err as Error).message,
      done: true,
      error: (err as Error).message,
    })
    throw err
  }
}

/** What a corpus-namespace creation produced, for the caller's report. */
export interface CorpusCreated extends Created {
  namespace: string
  auditWritten: boolean
  /** True when an existing but completely empty namespace was seeded (a retry). */
  resumed: boolean
}

/**
 * The app's key may not create this namespace: the install has not reserved it for
 * the KB app. Reserving is an operator decision taken outside the app, and how
 * depends on how the app is keyed, so the message names both ways.
 */
export class NamespaceNotReserved extends Error {
  constructor(public namespace: string) {
    super(`namespace '${namespace}' is not reserved for the KB app, so the app's key may not create it `
      + `(nothing was created). An operator reserves it first — for a KB deployed by wip-deploy: `
      + `wip-deploy app-namespace add wip-kb ${namespace} --name <install>; for an attached KB: `
      + `widen the KB's API key with reserve on '${namespace}' in the Console. Then run this again.`)
  }
}

/** Does the namespace hold nothing at all — no terminologies, templates, terms or documents? */
async function isEmptyNamespace(namespace: string, key: string): Promise<boolean> {
  const stats = (await wipGet(`/api/registry/namespaces/${namespace}/stats`, key)) as {
    entity_counts?: Record<string, number>
  }
  return Object.values(stats.entity_counts ?? {}).every((n) => n === 0)
}

/**
 * Create and seed ONE new corpus namespace — a separate knowledge domain — from
 * the corpus seed, with the given key (gateway `POST /namespaces` passes the app's
 * own key, so the app can always see what it seeds).
 *
 * Same seeding as BootstrapGate, so a domain created from the CLI is identical
 * to one bootstrapped from the UI. Never touches the library namespace, and never
 * re-seeds: an existing namespace with anything in it is reported, not modified
 * (use-on-exists). Returns null in that case.
 *
 * One exception: an existing namespace that is completely EMPTY is seeded. That is
 * what a failed earlier attempt leaves behind (the namespace is created first, so a
 * refusal at any later step strands it), and with nothing in it there is nothing to
 * overwrite. Without this, one failed attempt would make the name unusable.
 */
export async function createCorpusNamespace(
  namespace: string,
  key: string,
  description: string | undefined,
  onProgress: (p: BootstrapProgress) => void,
): Promise<CorpusCreated | null> {
  const exists = async () =>
    ((await wipGet('/api/registry/namespaces', key)) as Array<{ prefix: string }>)
      .some((n) => n.prefix === namespace)
  const resumed = await exists()
  if (resumed && !(await isEmptyNamespace(namespace, key))) return null

  const startedAt = new Date().toISOString()
  const created: Created = { templatesCreated: [], edgeTypesCreated: [], terminologiesCreated: [] }
  let lastStep = 'start'
  let lastStepId = ''
  const track = (p: BootstrapProgress) => { lastStep = p.detail; lastStepId = p.step; onProgress(p) }
  try {
    await seedNamespace(
      {
        namespace,
        seedDir: SEED_DIR,
        nsCreate: { description: description || `${namespace} knowledge base (created via kb gateway)` },
        writePolicies: true,
        audit: true,
        label: 'corpus',
        placeholders: { CORPUS_NS: namespace },
        apiKey: key,
      },
      track,
      created,
    )
  } catch (err) {
    // Say plainly whether the failure left a namespace behind, so the caller is not
    // left guessing why the next attempt behaves differently. The upstream message
    // is kept whole: the gateway reads the HTTP status out of it.
    // A key refused partway may not be able to SEE the namespace its own earlier call
    // created (no grant on it → hidden), so "not visible" must not be reported as
    // "not created".
    const msg = (err as Error).message
    // A 403 on the namespace step, seeding with the app's own key, means the install
    // has not reserved this namespace for the app: an app key may create only a
    // namespace reserved for it (or one it already holds admin on). Nothing was
    // created, and the fix is an operator step, which the caller is told.
    if (lastStepId === 'namespace' && !resumed && /: 403 /.test(msg)) {
      throw new NamespaceNotReserved(namespace)
    }
    // Failing on the namespace step itself means the namespace call was refused:
    // nothing was created (the normal shape for a caller without admin rights).
    if (lastStepId === 'namespace' && !resumed) {
      throw new Error(`creating '${namespace}' was refused — no namespace was created. Cause: ${msg}`)
    }
    let left = `no namespace '${namespace}' is visible to this key — it may still have been created before the refusal; an admin can check`
    try {
      if (await exists()) {
        left = (await isEmptyNamespace(namespace, key))
          ? `namespace '${namespace}' exists but is empty; re-running continues into it`
          : `namespace '${namespace}' exists and is PARTLY seeded; clear or delete it before re-running`
      }
    } catch {
      left = `could not check whether namespace '${namespace}' was left behind`
    }
    throw new Error(`seeding '${namespace}' failed at "${lastStep}" — ${left}. Cause: ${msg}`)
  }
  // Here the record is best-effort, unlike in runBootstrap: a corpus created from the
  // CLI is not one of the planned namespaces the start page judges by its record, and
  // the caller is told (auditWritten) rather than failed after a seed that succeeded.
  let auditWritten = true
  try {
    await writeBootstrapRecord(namespace, { startedAt, ...created }, key)
  } catch (err) {
    auditWritten = false
    onProgress({ step: 'audit', detail: `BOOTSTRAP_RECORD skipped (${(err as Error).message})`, done: false })
  }
  return { namespace, auditWritten, resumed, ...created }
}

/**
 * Seed a single namespace from its seed dir: namespace upsert → terminologies
 * (with terms) → ontology term-relations → templates → (optional) write-policies.
 * Appends created entity values to `created` for the shared audit record.
 *
 * Order: namespace → terminologies → terms → term-relations → templates
 * (filename-sorted so dependencies resolve) → cache settle → write-policies.
 */
async function seedNamespace(
  plan: NamespacePlan,
  onProgress: (p: BootstrapProgress) => void,
  created: Created,
): Promise<void> {
  const { namespace, seedDir, apiKey: key } = plan
  const progress = (step: string, detail: string) =>
    onProgress({ step, detail: `[${plan.label}] ${detail}`, done: false })

  // Step 1: Create namespace (idempotent upsert via PUT) with its config
  // (description, and for the library: isolation_mode + allowed_external_refs).
  progress('namespace', `Creating ${namespace} namespace...`)
  await wipPut(`/api/registry/namespaces/${namespace}`, plan.nsCreate, key)

  // Step 2: Load and create terminologies
  progress('terminologies', 'Loading seed data...')
  const termFiles = readdirSync(join(seedDir, 'terminologies'))
    .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
    .sort()

  const terminologies: AnyObj[] = []
  for (const file of termFiles) {
    const data = readSeedJson(join(seedDir, 'terminologies', file), plan.placeholders)
    terminologies.push(data)
  }

  progress('terminologies', `Creating ${terminologies.length} terminologies...`)
  const termBulk = terminologies.map((t) => ({
    value: t.value,
    label: t.label,
    description: t.description || '',
    namespace,
    ...(t.mutable ? { mutable: true } : {}),
  }))
  // on_conflict=validate: a terminology an earlier, unfinished run created comes back
  // 'unchanged' with its id, so a resume continues; one that differs fails the item.
  const termResult = (await wipPost('/api/def-store/terminologies?on_conflict=validate', termBulk, key)) as {
    results: Array<{ status: string; id: string; error?: string }>
  }
  assertBulkSuccess(termResult, `terminologies create [${plan.label}]`)

  // Build value → terminology_id map
  const termIdMap = new Map<string, string>()
  for (const [i, r] of termResult.results.entries()) {
    const term = terminologies[i]
    if (r?.id && term) {
      termIdMap.set(term.value, r.id)
      created.terminologiesCreated.push(term.value)
    }
  }

  // Step 3: Create terms for each terminology
  let totalTerms = 0
  for (const termData of terminologies) {
    const terms = termData.terms || []
    if (!terms.length) continue

    const termId = termIdMap.get(termData.value)
    if (!termId) continue

    progress('terms', `Creating ${terms.length} terms for ${termData.value}...`)
    // on_conflict=validate, as for terminologies: a term from an earlier run is 'unchanged'.
    const termsResult = await wipPost(
      `/api/def-store/terminologies/${termId}/terms?on_conflict=validate`,
      terms,
      key,
    )
    assertBulkSuccess(termsResult, `terms for ${termData.value} [${plan.label}]`)
    totalTerms += terms.length
  }
  progress('terms', `Created ${totalTerms} terms across ${terminologies.length} terminologies`)

  // Step 4: Create ontology term-relations (KB_TOPIC's hierarchy, CASE-760).
  //
  // Seeds address the endpoints by TERM VALUE — stable, readable, and what a
  // human writes — but the API takes term_ids. The 2-part "TERMINOLOGY:VALUE"
  // shorthand is NOT an alternative: def-store rejects it with 422 on every term
  // endpoint, reads and writes alike. So resolve values to ids here, by reading
  // back the terminology's terms (rather than trusting ids in the bulk-create
  // response, which lets a re-run over existing terms resolve identically).
  // Only fetched for terminologies that actually declare relationships.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const allRelations: AnyObj[] = []
  for (const termData of terminologies) {
    const rels = termData.ontology?.relationships || []
    if (!rels.length) continue

    const terminologyId = termIdMap.get(termData.value)
    if (!terminologyId) continue
    const listed = (await wipGet(
      `/api/def-store/terminologies/${terminologyId}/terms?namespace=${namespace}&page_size=100`,
      key,
    )) as { items?: Array<{ term_id: string; value: string }> }
    const idByValue = new Map((listed.items ?? []).map((t) => [t.value, t.term_id]))

    // An unresolvable ref is fatal, not skippable: dropping it would bootstrap a
    // taxonomy silently missing an edge, and nothing downstream would notice.
    const resolve = (ref: string, side: string): string => {
      if (UUID_RE.test(ref)) return ref
      const id = idByValue.get(ref)
      if (!id) {
        throw new Error(
          `ontology relation ${side} "${ref}" matches no term in ${termData.value} [${plan.label}]`,
        )
      }
      return id
    }

    for (const rel of rels) {
      allRelations.push({
        source_term_id: resolve(rel.source, 'source'),
        target_term_id: resolve(rel.target, 'target'),
        relation_type: rel.type,
      })
    }
  }

  if (allRelations.length) {
    progress('term-relations', `Creating ${allRelations.length} ontology term-relations...`)
    const relResult = await wipPost(
      `/api/def-store/ontology/term-relations?namespace=${namespace}`,
      allRelations,
      key,
    )
    assertBulkSuccess(relResult, `ontology term-relations [${plan.label}]`)
  }

  // Step 5: Create templates (sorted by filename prefix for dependency order)
  const templateFiles = readdirSync(join(seedDir, 'templates'))
    .filter((f) => f.endsWith('.json'))
    .sort()

  progress('templates', `Creating ${templateFiles.length} templates...`)
  for (const file of templateFiles) {
    const data = readSeedJson(join(seedDir, 'templates', file), plan.placeholders)
    progress('templates', `Creating ${data.value}...`)

    const template: AnyObj = {
      value: data.value,
      label: data.label,
      description: data.description || '',
      namespace,
      identity_fields: data.identity_fields || [],
      fields: data.fields.map((f: AnyObj) => mapField(f)),
    }

    // Forward edge-type metadata when present (PoNIF #7).
    if (data.usage && data.usage !== 'entity') template.usage = data.usage
    if (data.source_templates) template.source_templates = data.source_templates
    if (data.target_templates) template.target_templates = data.target_templates
    if (data.versioned === false) template.versioned = false

    if (data.header_fields) template.header_fields = data.header_fields
    if (data.reporting) template.reporting = data.reporting

    const tmplResult = await wipPost(
      '/api/template-store/templates?on_conflict=validate',
      [template],
      key,
    )
    assertBulkSuccess(tmplResult, `template ${data.value} [${plan.label}]`)

    if (data.usage === 'relationship') created.edgeTypesCreated.push(data.value)
    else created.templatesCreated.push(data.value)
  }

  // Wait for template cache to refresh (PoNIF #6 — wip://ponifs).
  progress('cache', 'Waiting for template cache to refresh...')
  await new Promise((resolve) => setTimeout(resolve, 6000))

  // Step 6: Seed the WRITE_POLICY config docs (CASE-482) — first-class data
  // the gateway derives per-type write behaviour from. Corpus only; the library
  // has no mint policies (LIBRARY_DOC is natural-upsert).
  if (plan.writePolicies) {
    progress('write-policies', 'Seeding WRITE_POLICY config docs...')
    await writeWritePolicies(namespace, seedDir, key)
  }
}

/**
 * Seed the WRITE_POLICY config documents (CASE-482) for a namespace.
 *
 * One doc per doc_type that needs non-default write behaviour, from
 * <seedDir>/write-policies.json. These ARE the source the gateway reads to decide
 * mint-vs-natural per type — config as first-class data, not gateway code or
 * template metadata. Idempotent: identity is doc_type, so re-bootstrap updates
 * in place. Types absent here write by natural identity. No-op if the file is
 * absent (e.g. the library seed has no write-policies).
 */
async function writeWritePolicies(namespace: string, seedDir: string, key?: string): Promise<void> {
  const policiesPath = join(seedDir, 'write-policies.json')
  if (!existsSync(policiesPath)) return
  const policies: AnyObj[] = JSON.parse(readFileSync(policiesPath, 'utf-8'))
  if (!policies.length) return
  const tmpl = (await wipGet(
    `/api/template-store/templates/by-value/WRITE_POLICY?namespace=${namespace}`,
    key,
  )) as { template_id: string; version: number }
  const docs = policies.map((p) => ({
    template_id: tmpl.template_id,
    template_version: tmpl.version,
    namespace,
    data: p,
  }))
  const result = await wipPost('/api/document-store/documents', docs, key)
  assertBulkSuccess(result, 'WRITE_POLICY docs')
}

/**
 * Write the BOOTSTRAP_RECORD audit doc into the corpus namespace.
 *
 * Canonical fields (DESIGN.md §5.9 / §7):
 *   - bootstrap_id: unique ID for this bootstrap run (timestamp-based)
 *   - app_version: from process.env.APP_VERSION
 *   - bootstrapped_at: ISO timestamp when bootstrap *started*
 *   - commit_sha: from process.env.GIT_COMMIT_SHA
 *   - templates_created / edge_types_created / terminologies_created (aggregated
 *     across every namespace seeded in this run)
 *
 * AGENT_IDENTITY seeding (USER1 + 7 YACs) is APP-KB-YAC's responsibility
 * post-bootstrap, not part of this audit doc.
 */
async function writeBootstrapRecord(
  namespace: string,
  meta: {
    startedAt: string
    templatesCreated: string[]
    edgeTypesCreated: string[]
    terminologiesCreated: string[]
  },
  key?: string,
): Promise<void> {
  // Resolve the bootstrap-record template_id (and version) first: the
  // namespace-prefixed value the seed creates, or in a namespace bootstrapped
  // before the prefix (canonical `kb`, when a run seeds only a missing `library`)
  // the legacy BOOTSTRAP_RECORD. The /api/document-store/documents endpoint
  // requires template_id — template_value is not auto-resolved at this surface.
  // Per PoNIF #6, pass an explicit template_version so the document validates
  // against the version we just created, not "latest" from cache.
  const tmpl = await recordTemplate(namespace, key)
  if (!tmpl) {
    throw new Error(
      `BOOTSTRAP_RECORD write: '${namespace}' has neither a ${BOOTSTRAP_RECORD_VALUE} nor a ` +
        `${LEGACY_BOOTSTRAP_RECORD_VALUE} template`,
    )
  }

  const bootstrapId = `bootstrap-${meta.startedAt.replace(/[:.]/g, '-')}`
  const doc = {
    template_id: tmpl.template_id,
    template_version: tmpl.version,
    namespace,
    data: {
      bootstrap_id: bootstrapId,
      title: `KB bootstrap ${meta.startedAt.slice(0, 16).replace('T', ' ')}`,
      authored_by: 'app:APP-KB',
      doc_status: 'published',
      app_version: process.env.APP_VERSION || 'unknown',
      bootstrapped_at: meta.startedAt,
      commit_sha: process.env.GIT_COMMIT_SHA || 'unknown',
      templates_created: meta.templatesCreated,
      edge_types_created: meta.edgeTypesCreated,
      terminologies_created: meta.terminologiesCreated,
    },
  }
  const result = await wipPost('/api/document-store/documents', [doc], key)
  assertBulkSuccess(result, 'BOOTSTRAP_RECORD write')
}


/**
 * Map a seed field definition to WIP template field format.
 *
 * APP-KB additions (vs gene-pool template):
 *   - full_text_indexed: forwarded so per-field FTS works.
 *   - default_value: forwarded (uses !== undefined so `false` survives).
 */
function mapField(f: AnyObj): AnyObj {
  const field: AnyObj = {
    name: f.name,
    label: f.label,
    type: f.type,
  }

  if (f.mandatory) field.mandatory = true
  if (f.terminology_ref) field.terminology_ref = f.terminology_ref
  if (f.semantic_type) field.semantic_type = f.semantic_type

  if (f.reference_type) field.reference_type = f.reference_type
  if (f.target_templates) field.target_templates = f.target_templates

  if (f.type === 'array') {
    if (f.items?.type) field.array_item_type = f.items.type
    else if (f.array_item_type) field.array_item_type = f.array_item_type

    if (f.items?.terminology_ref) field.array_terminology_ref = f.items.terminology_ref
    else if (f.array_terminology_ref) field.array_terminology_ref = f.array_terminology_ref
  }

  if (f.type === 'file' && f.file_config) {
    field.file_config = {
      multiple: f.file_config.multiple ?? false,
      ...(f.file_config.max_count ? { max_files: f.file_config.max_count } : {}),
      ...(f.file_config.max_files ? { max_files: f.file_config.max_files } : {}),
      ...(f.file_config.max_size_mb ? { max_size_mb: f.file_config.max_size_mb } : {}),
      ...(f.file_config.accept ? { allowed_types: [f.file_config.accept] } : {}),
      ...(f.file_config.allowed_types ? { allowed_types: f.file_config.allowed_types } : {}),
    }
  }

  if (f.validation) field.validation = f.validation
  if (f.enum) field.validation = { ...field.validation, enum: f.enum }

  if (f.full_text_indexed) field.full_text_indexed = f.full_text_indexed
  if (f.default_value !== undefined) field.default_value = f.default_value

  return field
}
