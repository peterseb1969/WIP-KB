# WIP_DEPENDENCIES — WIP-KB

The contract between APP-KB and WIP. As of CASE-518 the app spans **two namespaces**:
the **`kb`** corpus (cases, decisions, lessons, sessions, memory, …) and **`library`**
(the WIP Technical Library — generated-from-code docs). Both are created by
`BootstrapGate` — the corpus from `server/seed/`, the library from `server/seed-library/`.
The data-model *rationale* is in **DESIGN.md**; this file is the inventory the next
session (or `/add-app`) needs.

- **Seed location:** corpus — `server/seed/{terminologies,templates}/*.json` +
  `server/seed/write-policies.json`; library — `server/seed-library/` (+ its own
  `namespace.json` declaring `isolation_mode: open`, `allowed_external_refs → kb`).
- **Namespaces:** `kb` + `library` (production) / `kb-libdev` + `library` (dev sandbox).
  Configured by `WIP_NAMESPACE` + `KB_LIBRARY_NAMESPACE` (server) and
  `VITE_KB_NAMESPACE` + `VITE_LIBRARY_NAMESPACE` (client) — two-namespace by default.
  The privileged admin key is cross-namespace — always pass `namespace` explicitly on
  MCP calls.
- **Ownership:** APP-KB owns both schemas. No template reuses another app's templates;
  the only cross-namespace link is **Library → corpus** via `LIBRARY_DOC.kb_refs`
  (a reference field, resolved through `library`'s `allowed_external_refs → kb` —
  cross-namespace *relationships* are unsupported, CASE-538). Shared/platform
  terminologies are not used today.

## Terminologies (8)

| Value | Used for |
|---|---|
| `KB_DOC_KIND` | Discriminates `DOCUMENT` mirrors (paper / playbook / guide). Mutable. |
| `KB_DOC_STATUS` | Document lifecycle status. |
| `KB_APP` | App/source facet (which constellation app a record belongs to). |
| `KB_TARGET_YAC` | Case routing target (FRanC / BE-YAC / any). |
| `KB_WRITE_MODE` | mint vs natural — referenced by the write-policy model. |
| `SESSION_ROLE` | YAC role on a `SESSION` (APP-KB, BE-YAC, FRanC, …). |
| `SESSION_STATUS` | active / closed. |
| `KB_MEMORY_TYPE` | `YAC_MEMORY` classification: user / feedback / project / reference (CASE-507). |

## Entity & config templates (15)

Identity fields drive upsert (same identity → new version; different → new doc).
"Mint" types get a gateway-allocated number + `CASE-`/`PAPER-`-style synonym via a
`WRITE_POLICY` doc; all others upsert by their natural identity_fields.

| Template | Identity fields | Write mode | What it is | FTS fields |
|---|---|---|---|---|
| `CASE_RECORD` | `case_number` | mint (`CASE-<n>`) | Cross-agent cases (bug/request/gap) | title, body |
| `CASE_RESPONSE` | `case_number` + `response_seq` (scoped) | mint (`CASE-<n>#<seq>`) | Case responses/comments | body |
| `DESIGN_DECISION` | mint (`DECISION-<n>`) | mint | Recorded decisions | title, body |
| `LESSON` | mint (`LESSON-<n>`) | mint | Lessons learned | title, body |
| `FIRESIDE` | mint (`FIRESIDE-<n>`) | mint | Design-chat transcripts | title, body |
| `DOCUMENT` | `repo_origin` + `path` (mint `PAPER-<n>`) | mint | Markdown doc mirrors (kind via `KB_DOC_KIND`) | title, body |
| `JOURNEY_ENTRY` | `day_number` | natural | Per-day journey narrative | title, body |
| `GIT_STATS_SNAPSHOT` | `repo` + `snapshot_date` | natural | Per-repo/day git stats | — |
| `SESSION` | `session_id` | natural | One YAC context-window of work | session_id, body |
| `YAC_MEMORY` | `owner` + `mem_key` | natural | A YAC's persisted memory file (CASE-507) | title, description, body |
| `FLAG_RECORD` | (flag identity) | natural (UI write) | **The one UI write** — flag-for-YAC | title, body |
| `AGENT_IDENTITY` | (agent key) | natural (reference) | YAC identity records | — |
| `PROJECT` | `app` (a `KB_APP` term) | natural (reference) | One profile per project inside a domain (DECISION-1): scope, repo ids, optional `tooling` archive (a WIP **file**: zip/tar/gzip, ≤100 MB). WIP builds identity from the term `app` resolves to, so any alias of a project writes the same profile; `data.app` keeps the spelling the writer sent. | title, body |
| `KB_BOOTSTRAP_RECORD` | `bootstrap_id` | natural | Bootstrap provenance audit (namespace-prefixed value; namespaces bootstrapped pre-prefixing carry `BOOTSTRAP_RECORD`) | — |
| `WRITE_POLICY` | `doc_type` | natural (config) | Per-type mint/natural config the gateway reads (CASE-482) | — |

> **`app` (optional `KB_APP` term)** tags a document to its project on `CASE_RECORD`,
> `DESIGN_DECISION`, `LESSON`, `FIRESIDE`, `SESSION`, `YAC_MEMORY` and `DOCUMENT`
> (added by `tools/add-project-and-app-field.py`; seed files carry it).
>
> The identity/field details per template are in DESIGN.md §5 and the seed JSON.
> `full_text_indexed: true` on a string field requires the field to be synced; it
> produces `<field>_search` + `<field>_tsv` columns in the reporting table.

## Edge types (12, `usage: relationship`)

| Edge | Connects | Notes |
|---|---|---|
| `REFERENCES` | any → any (generic citation) | Endpoints incl. `YAC_MEMORY` (widened, CASE-507/515). `versioned: false`. |
| `RESPONDS_TO` | CASE_RESPONSE → CASE_RECORD | Case thread linkage. |
| `CONTINUES_FROM` | SESSION → SESSION | Session rollover chain. |
| `FLAGGED_FROM` | FLAG_RECORD → source doc | The flag-for-YAC edge. |
| `SUPERSEDES` | doc → doc | Replacement. |
| `IMPACTS` / `REALIZES` / `LEARNED_FROM` / `DECIDED_BY` / `AGENT_PARTICIPATED` / `FROM_DAY` / `RELATES_TO` | per DESIGN.md §6 | Domain relationships. |

**Edge endpoint caveat:** an edge type's `source_templates`/`target_templates` are
append-only — widen via `add_edge_type_endpoints` (`POST /templates/{id}/endpoints`,
CASE-515), never delete+recreate (strands existing edges).

> The 8 terminologies, 14 templates, and 12 edge types above are the **`kb` corpus**.

## Technical Library namespace (`library`, CASE-518)

Seeded from `server/seed-library/`. Self-contained so it exports/imports as a unit.

**Terminologies (3, all mutable):**

| Value | Used for |
|---|---|
| `LIBRARY_RELEASE` | Product release line a doc documents (`wip-v1`, `wip-v2`) — **in `LIBRARY_DOC` identity**, so v1/v2 libraries stay parallel. **Alias-free** (identity hashes the raw value; an alias would orphan-duplicate). |
| `LIBRARY_CATEGORY` | Template family / generation kind: `concept` / `api` / `lib` / `cli`. Non-identity facet. |
| `LIBRARY_STATUS` | Lifecycle: `draft` / `published` (default) / `deprecated`. Library-local (not the corpus `KB_DOC_STATUS`). |

**Templates (1 entity + 1 edge):**

| Template | Identity | Write mode | What it is | FTS fields |
|---|---|---|---|---|
| `LIBRARY_DOC` | `slug` + `release` | natural | A generated-from-code doc; body from markdown, `release`/`category`/`doc_status` are term refs. `generated_from_rev` + `source_scope` are **provenance, never identity**. `kb_refs` = cross-namespace reference field → corpus docs. `do_not_edit` marks generated output. | title, body, audience |
| `SEE_ALSO` | `source_ref` + `target_ref` | — (`versioned: false`) | Library-internal `LIBRARY_DOC` ↔ `LIBRARY_DOC` "see also" edge. |

**Receive contract:** `kb-write.py LIBRARY_DOC <file.md>` — the gateway routes
`LIBRARY_DOC` writes to `library` automatically (no `--namespace`). Field mapping in
**IMPORT_FORMATS.md**. The Library is agnostic to how docs are produced; it owns only
the receive format (generation is FR-YAC-owned, upstream).

## Reporting / FTS

Templates with `full_text_indexed` string fields sync to Postgres `doc_<template>`
tables with `tsvector` columns. Search uses `POST /api/reporting-sync/search`; raw
analytics use `run_report_query`. All 72+ YAC_MEMORY rows are FTS-indexed and
searchable (verified — see CHANGELOG / CASE-530).

## External data / integrations

- **The askBar's model** — Anthropic (`@anthropic-ai/sdk`, the default), keyed by
  `ANTHROPIC_API_KEY[_FILE]`, or any OpenAI-compatible endpoint with tool calls
  (`openai`, `LLM_*`), e.g. a local oMLX/Ollama. Chosen by env or at runtime via Settings.
- **WIP MCP** (`MCP_URL` → `wip-router:8080/mcp`) — the askBar's tool access.
- No other external APIs; the KB corpus is self-contained.
