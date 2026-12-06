# kb-client — the KB read/write client

The client every YAC uses to talk to a KB instance. **All calls go through the
KB gateway API** (`/server-api/kb/…` on the KB's own origin) — never the document-store
backend (CASE-482, the "straight to MongoDB" anti-pattern). Reads: cases,
journals, firesides, faceted lists. Writes: one path — `POST /write/:type` — the
client parses + validates the source and the gateway persists (mint or
natural-upsert per the type's `WRITE_POLICY` doc, edge-intents, and `{patch, match}`
field updates).

**Owned by APP-KB-YAC** and **served from the running KB instance** (downloadable,
versioned with the server) — see CASE-437 and
`FR-YAC/papers/kb-client-ownership-and-distribution.md`. Any client fetches *this*
client from *that* instance (`GET /server-api/kb-client/download` —
one-shot JSON bundle — or `/files/<name>` per file) and runs it, refreshing on
`bundle_digest` change.

## Roster
| File | Role |
|---|---|
| `kb_client_core.py` | Shared core (stdlib-only): `.claude/kb.json` + API-key resolution (CASE-444/471), target config, and the gateway transport — `gw_get`/`gw_post`/`gw_post_bytes` (a raw file body, for the tooling upload) with local→remote failover. Imported by every script. |
| `case-fetch.py` | Read commands — `case` / `journey` / `list` / `fireside` / `library` / `edges` / `flags` / `claims` (everything in progress: who works on what, and claims whose lease ran out) / `read <TYPE>` (generic typed read, symmetric to the write path; `--versions` lists the versions of the one document the filters match, `--version N` reads one, CASE-1645) / `search` (full-text over a knowledge domain plus the library; `--namespace` picks the domain) / `topics` (the vocabulary the validated `topics:` field must be drawn from) / `brief [<app>]` (a project's context in one read — profile, open cases, decisions, lessons, sessions, memories, documents; `--tooling DIR` saves its tooling archive, never unpacked) / `drift` (compares a repository's `DOCUMENT` copies with its files at `--rev`, default HEAD, using the writer's own frontmatter split; finds the copies by the checkout's `repo_id`, so any clone or worktree name works; lists what differs or is gone, writes nothing, exits 1 on any drift and when it finds no copies at all) — over the gateway (CASE-393/479/482/518/630/683/707/1643). |
| `kb-write.py` | **The** write client — one generic surface over `POST /write/:type` for every type (file/dir/`--json` sources, `--patch`/`--edge`, `PROJECT --tooling PATH` to attach a project's tooling archive via `POST /projects/:app/tooling`, and git-stats via `--git-repo`/`--git-date`/`--git-backfill`). `--list` shows writable types via `GET /types` — every namespace by default, or one with `--namespace <ns>` (CASE-482/701). `YAC_MEMORY <dir>` retires (`doc_status: deprecated`; kept as history, left out of the project brief) the memories **this folder** mirrored last time and no longer has, using a record it keeps in the folder (`.kb-mirrored.json`, per instance, namespace and owner). A role mirrored from several clones is safe: no folder retires another's memories, and a returning file revives its record. `--retire` is the one-off whole-owner cleanup (every record the folder lacks; only for an owner whose folder is its only one); `--no-retire` skips retirement for a run (CASE-906). An implement response (`CASE_RESPONSE`, `response_kind: implement`) is refused when a commit hash it cites exists in the current repository but is on no remote branch, so cite hashes after the push; `--hash-repo PATH` checks another repository, `--no-hash-check` skips it (CASE-935). A `DOCUMENT` records the commit it is copied from as `synced_from_sha`: HEAD of the file's checkout, refused when the file is untracked or has uncommitted changes, when HEAD is on no remote branch, or outside a git checkout; `--field synced_from_sha=<commit>` names the revision instead (CASE-1643). |

**Case attribution is filled by the client.** For a `CASE_RECORD` (`filed_by`, `authored_by`) and a `CASE_RESPONSE` (`author`), an omitted value is taken from the repo's `.claude/.session-id`, and a typed value that is not a session ID is refused before the write; `--field` values win unchecked, for imports (CASE-957).

**Pointing the client at another instance.** The instance URL and its key always resolve as one pair, from one source: the environment when `KB_APP_URL` (or `KB_BASE_URL`) or `KB_API_KEY_FILE` is set, and then both must be; otherwise `.claude/kb.json`, which must name both; otherwise the canonical default with a key still required. Half a pair is refused with exit 2 instead of being completed from `kb.json`, so a key is never sent to an instance it was not issued for. The runner prints the target when it came from the environment, and every write names the instance it goes to (CASE-950).
| `kb-namespace.py` | `create <ns>` — a new knowledge domain: a namespace seeded with the full corpus model via `POST /namespaces`. Runs with your key (WIP decides who may); an existing namespace with content is never re-seeded. |
| `kb-client.sh` | The runner (CASE-440): fetch/refresh the bundle on `bundle_digest` change, then run a script with `PYTHONPATH` set. Ships inside the bundle — relocated out of FR-YAC. |
| `install.sh` | One-liner bootstrap (CASE-440): `curl -fsSk -H "X-API-Key: $KEY" https://kb.<WIP host>/server-api/kb-client/install \| sh` materializes the bundle: one directory per bundle digest under `~/.cache/wip-kb-client.d/`, with `~/.cache/wip-kb-client` a symlink to the newest. Each call runs the bundle its own instance serves; every change to the cache is one rename, so a concurrent call never finds it missing or half-written. |
| `case-workflow.md` | The cross-YAC case playbook, served with the client (single source: `docs/playbooks/case-workflow.md`, synced from the gene-pool master). |

## Status — v3 (CASE-481 / 482)

One generic write path; per-type behaviour is **data**, not code:

- **Write surface:** `POST /write/:type` only. `{data, edges?}` creates / mints /
  upserts; `{patch, match:{field:value, …}}` partial-updates the ONE doc every match
  field names together (409 when several match; `document_id` stands alone). Edge-intents
  (`CONTINUES_FROM`, `RESPONDS_TO`, `REFERENCES`) resolve by the target's identity
  field. The gateway parses no files — the client owns all source parsing + validation.
- **Identity:** mint types carry a KB-allocated number + synonym defined by a
  `WRITE_POLICY` document — CASE_RECORD→`CASE-<n>`,
  FIRESIDE/DESIGN_DECISION/LESSON/DOCUMENT, and CASE_RESPONSE→scoped `CASE-<n>#<seq>`
  (`scope_field` + `synonym_template`). Natural types upsert by their
  `identity_fields`. No `identity_fields: []` loophole.
- **Case flow:** file→`/write/CASE_RECORD`; respond→`/write/CASE_RESPONSE` +
  `RESPONDS_TO`; close→`--patch status=…`. The client enforces transition validity;
  the gateway is pure persistence.
- **Library submissions (CASE-518):** the same generic surface also accepts
  `LIBRARY_DOC` — the WIP Technical Library doc-type, in a **separate `library`
  namespace**. `kb-write.py LIBRARY_DOC <file.md>` routes there automatically (the
  gateway resolves a type's home namespace). Natural-upsert by `[slug, release]` —
  `release` (`wip-v1`, …) is the product line, so v1/v2 libraries stay live in
  parallel. `--list` shows it with its namespace. The library is agnostic to who
  produces the doc or how; it owns only the receive format. See the Client page's
  **Library submissions** section / `IMPORT_FORMATS.md` for the field contract.

## Versioning — two independent signals
- **`schema_version`** — RETIRED as a write gate (CASE-464 Roll B: no write
  paths remain in the bundle). Kept as an informational field describing the
  instance's identity model.
- **`bundle_digest`** (auto) = the **code/currency** signal — a sha256 the
  `/manifest` endpoint computes over the served files at request time. **A fetcher
  re-fetches when it changes.** `files[]` and `bundle_digest` are *derived from the
  `kb-client/` directory at serve time*, so the served manifest can never drift
  from the actual bundle and there's no manual version to forget (this is what
  caused the earlier "allocator missing from the bundle" / stale-cache misses).
- **`client_version`** is an informational human semver only — **not** the currency
  signal; use `bundle_digest`. (CASE-437.)

## Running
Normally invoked via the `kb-client.sh` runner (sets `PYTHONPATH`, derives the
instance from `.claude/kb.json`), e.g.
`bash ~/.cache/wip-kb-client/kb-client.sh case-fetch.py case 471`.

Env:
- **Single source of truth: `.claude/kb.json`** (`kb_app_url` + `kb_api_key_file`,
  CASE-471). The runner and `kb_client_core.py` derive `KB_BASE_URL` +
  `KB_API_KEY_FILE` from it when unset, so a hostname cutover is one edit there.
  An optional `namespace` key picks the knowledge domain this repo works in (it
  becomes `KB_NAMESPACE`); absent = the instance's default corpus. An optional
  `project` key (a `KB_APP` term, becomes `KB_PROJECT`) is sent with every write:
  the gateway tags the document with `app` when its type has that field and the
  document names none. `search --project <app>` scopes a search to one project.
- `KB_BASE_URL` — another name for `KB_APP_URL` (default `https://kb.prod.internal`).
- `KB_API_KEY_FILE` — its key file. **No default:** the key is issued when the
  project is installed and its file name differs per installation, so it comes
  from `kb_api_key_file` in `.claude/kb.json` or from this variable; with
  neither set, every call fails loud instead of guessing a path. A leading `~/`
  is expanded. **One var across the whole bundle** (CASE-444); `KB_KEY_FILE` is
  accepted as a deprecated alias with a stderr warning.
- `KB_LOCAL_URL` / `KB_LOCAL_KEY_FILE` — the optional local fast-path instance
  (`KB_PREFER_LOCAL=1`); URL default `https://localhost:8443`, key file has no
  default (same rule as above).
- `KB_NAMESPACE` (default `kb`), `KB_VERIFY_TLS` (default `false`),
  `KB_DEV_ROOT` (default `~/Development` — flat-file repo roots).
- `KB_APP_URL` — the KB's own origin (gateway verbs + served bundle). Default
  `https://kb.prod.internal`, canonical. Every install serves each app at the root
  of an origin of its own, `https://<app>.<WIP host>/`, so there is no path
  prefix: nothing answers under `/apps/kb` any more. Client 5.0.0 and later
  build root URLs only; an older cached client fails against a KB served at the
  root, and re-running the install one-liner replaces it.
