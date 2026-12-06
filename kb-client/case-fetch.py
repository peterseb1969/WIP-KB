#!/usr/bin/env python3
"""
case-fetch.py — read-side commands for the KB client (cases, journeys, list, firesides, library,
and the generic typed read for any writable type).

Every read goes through the KB **gateway** API (`/server-api/kb/…` on the KB's own origin) via
kb_client_core — the app-specific layer that owns projection, namespace discipline,
and identity. Clients never reach past it into the document-store backend (CASE-482;
the "straight to MongoDB" anti-pattern). Transport, target config, and local→remote
failover all live in the core; this file is thin command handlers + output shaping.

(The filename is historical — it now serves journeys, list, firesides, library, and a
generic `read <TYPE>` too.)

Exit codes:
    0 = success (body / table printed to stdout)
    1 = not found
    2 = transport failure on the final-attempted target
    3 = search only: the --type filter matched no reporting table, so the empty
        result is a bad/retired type name rather than a genuine zero-result

Usage:
    case-fetch.py case <N>
    case-fetch.py journey <N>            # N may be fractional, e.g. 7.5
    case-fetch.py list [--status …] [--filed-by …] [--severity …] [--type …]
                       [--component …] [--app …] [--limit N] [--format table|json]
    case-fetch.py fireside list [--topic …] [--author …] [--limit N] [--format …]
    case-fetch.py fireside <n>           # 12 or FIRESIDE-12, or a document_id
    case-fetch.py library list [--release …] [--category …] [--audience …] [--limit N] [--format …]
    case-fetch.py library <slug> --release <release>
    case-fetch.py search "<terms>" [--type TYPE] [--mode auto|fts|substring] [--limit N] [--format …]
    case-fetch.py read <TYPE> [--filter KEY=VALUE …] [--namespace …] [--page N] [--page-size N] [--format …]
    case-fetch.py brief [<app>] [--namespace …] [--tooling DIR] [--format text|json]

Env: see kb_client_core (KB_BASE_URL / KB_API_KEY_FILE / KB_PREFER_LOCAL / …).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path

from kb_client_core import PROJECT, GatewayRefusal, KbMoved, gw_get, gw_get_bytes, parse_case_handle


# ----------------------------------------------------------------------------
# case + journey (single-record body fetch)
# ----------------------------------------------------------------------------

def fetch_case_payload(case_num: int, view: str = "both", response: str | None = None) -> dict | None:
    """GET /cases/:n?view=…[&response=…] (resolves the CASE-<n> synonym server-side).
    Returns the payload dict, or None on 404 (case absent, or explicit seq miss)."""
    q = f"/cases/{case_num}?view={view}"
    if response is not None:
        q += "&response=" + urllib.parse.quote(response)
    return gw_get(q)


def _overlay_status(body: str, live: str | None) -> str:
    """Make the rendered case body reflect the LIVE structured status (CASE-690).

    A CASE_RECORD stores status twice: the structured `data.status` (what --patch
    updates and `list` filters on) and the filed markdown body. Older case bodies
    open with a frontmatter block whose `status:` line is frozen at filing time, so
    the default rendered view showed a stale value (e.g. `open`) for any case that
    had since been responded/closed/implemented. Overlay the live value at RENDER
    time only — the stored body stays the immutable filed artifact:
      - body with a frontmatter `status:` line → rewrite it, annotating a
        divergence (`status: implemented (live; filed as open)`);
      - body without one (gateway-filed, no frontmatter) → prepend a live-status
        line so every rendered case shows its current status.
    """
    if not live:
        return body
    fm = re.match(r"---\n.*?\n---\n", body, re.S)
    if fm:
        def _sub(m: re.Match) -> str:
            filed = m.group(2).strip()
            repl = live if filed == live else f"{live} (live; filed as {filed})"
            return f"{m.group(1)}{repl}"
        new_block, n = re.subn(
            r"^(status:[ \t]*)(.+?)[ \t]*$", _sub, fm.group(0), count=1, flags=re.M
        )
        if n:
            return new_block + body[fm.end():]
    return f"> **status:** {live}\n\n{body}"


def _claim_line(c: dict) -> str:
    """One claim, e.g. 'implement · active · BE-YAC-20261111-0912 · lease until 10:30'."""
    state = "expired" if c.get("expired") else c.get("state") or "?"
    lease = c.get("lease_until") or ""
    tail = f" · lease until {lease[:16].replace('T', ' ')}" if c.get("state") == "active" and lease else ""
    note = f" — {c['note']}" if c.get("note") else ""
    return f"{c.get('kind')} · {state} · {c.get('holder')}{tail}{note}"


def render_case(payload: dict, view: str) -> str:
    """Render the gateway payload to markdown: body, the response thread, or both.
    Claims on the case (who is working on it) come first: a reader about to start
    work must see them before anything else."""
    parts: list[str] = []
    if view in ("case", "both"):
        claims = payload.get("claims") or []
        if claims:
            parts.append("> **claimed:** " + "; ".join(_claim_line(c) for c in claims) + "\n")
        body = _overlay_status(payload.get("body") or "", payload.get("status"))
        parts.append(body.rstrip("\n"))
    if view in ("responses", "both"):
        responses = payload.get("responses") or []
        if responses:
            if view == "both":
                parts.append("")
            parts.append(f"## Responses ({len(responses)})\n")
            for r in responses:
                seq, kind = r.get("seq"), r.get("kind") or "respond"
                author, when = r.get("author") or "unknown", (r.get("created_at") or "")[:19]
                head = f"### #{seq} · {kind} · {author}" + (f" · {when}" if when else "")
                parts.append(head + "\n")
                parts.append((r.get("body") or "(no content)").rstrip("\n"))
                parts.append("")
        elif view == "responses":
            parts.append("_(no responses)_")
    return "\n".join(parts).rstrip("\n") + "\n"


def _day_path(day_num: float) -> str:
    """Integer days as '7', fractional as '7.5' — the gateway parseFloats either."""
    return str(int(day_num)) if day_num == int(day_num) else str(day_num)


def fetch_journey(day_num: float) -> str | None:
    """GET /journeys/:day. Body or None."""
    payload = gw_get(f"/journeys/{_day_path(day_num)}")
    return payload.get("body") if payload is not None else None


# ----------------------------------------------------------------------------
# list mode — server-side faceted filtering (CASE-403 / CASE-482)
# ----------------------------------------------------------------------------

_LIST_FACETS = ("status", "filed_by", "severity", "type", "component", "app")


def list_cases(args: argparse.Namespace, limit: int) -> list[dict]:
    """GET /cases?<facets>. Returns the gateway's projected rows, re-shaped for
    the table (case_number + a slug derived from the title).

    `target_yac` is filtered CLIENT-SIDE: the gateway returns it per item but does
    not facet on it, so we fetch the other facets server-side and narrow here. When
    a target filter is set we fetch the full page (cap 100) so matches aren't lost
    below the pre-filter --limit; comma-separated values are OR-ed (e.g.
    `--target-yac APP-KB,any` for "mine + unassigned")."""
    targets = {t.strip() for t in (args.target_yac or "").split(",") if t.strip()}
    page_size = 100 if targets else min(limit, 100)
    params: dict[str, str] = {"page_size": str(page_size)}
    if args.status:
        params["status"] = args.status            # comma list ok — gateway splits
    if args.filed_by:
        params["filed_by"] = args.filed_by
    if args.severity:
        params["severity"] = args.severity
    if args.type_:
        params["type"] = args.type_
    if args.component:
        params["component"] = args.component
    if args.app:
        params["app"] = args.app
    if getattr(args, "unanswered", False):
        params["unanswered"] = "1"
    if getattr(args, "questions", False):
        params["questions"] = "1"
    if getattr(args, "claimed", False):
        params["claimed"] = "held"
    elif getattr(args, "unclaimed", False):
        params["claimed"] = "none"
    payload = gw_get("/cases?" + urllib.parse.urlencode(params)) or {}
    rows = []
    for it in payload.get("items") or []:
        if targets and (it.get("target_yac") or "") not in targets:
            continue
        title = it.get("title") or ""
        slug = title.split(":", 1)[1].strip() if ":" in title else title
        rows.append({
            "case_number": it.get("case"),
            "status": it.get("status") or "",
            "severity": it.get("severity") or "",
            "type": it.get("type") or "",
            "component": it.get("component") or "",
            "filed_by": it.get("filed_by") or "",
            "target_yac": it.get("target_yac") or "",
            "app": it.get("app") or "",
            "slug": slug,
            # Who is working on the case: kind:holder (state when not plain active).
            "claimed": ", ".join(
                f"{c.get('kind')}:{c.get('holder')}"
                + ("" if c.get("state") == "active" and not c.get("expired")
                   else f" ({'expired' if c.get('expired') else c.get('state')})")
                for c in it.get("claims") or []),
            # The case's thread, when the gateway reads it (older gateways do not):
            # response counts by kind and whether it was reopened or never answered.
            "responses": it.get("responses"),
            "reopened": it.get("reopened"),
            "reanswered": it.get("reanswered"),
            "unanswered": it.get("unanswered"),
            "awaiting_owner": it.get("awaiting_owner"),
            "open_questions": it.get("open_questions"),
            "thread": _thread_text(it),
        })
    return rows


def _ago(iso: str | None) -> str:
    """How long ago an ISO time was, coarsely: 40m, 5h, 3d."""
    import datetime as _dt
    try:
        t = _dt.datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return "?"
    mins = int((_dt.datetime.now(_dt.timezone.utc) - t).total_seconds() // 60)
    return f"{mins}m" if mins < 120 else f"{mins // 60}h" if mins < 48 * 60 else f"{mins // 1440}d"


def _format_claims(payload: dict) -> str:
    """Claims holding a case (parked first, then by soonest lease end), then the
    lapsed ones: active, lease run out, never released."""
    def row(c: dict) -> str:
        if c.get("lapsed"):
            when = f"lease ran out {_ago(c.get('lease_until'))} ago"
        elif c.get("state") == "parked":
            when = f"parked {_ago(c.get('since'))}" + (f" — {c['note']}" if c.get("note") else "")
        else:
            when = f"lease until {str(c.get('lease_until') or '')[:16].replace('T', ' ')}Z"
        return (f"| CASE-{c.get('case')} | {c.get('case_status') or ''} | {c.get('kind')} | "
                f"{c.get('holder')} | {when} | {c.get('title') or ''} |")
    head = ["| Case | Status | Kind | Holder | State | Title |", "|---|---|---|---|---|---|"]
    holding, lapsed = payload.get("holding") or [], payload.get("lapsed") or []
    out = ["In progress:", *head, *(row(c) for c in holding)] if holding else ["In progress: none"]
    if lapsed:
        out += ["", "Lease ran out, never released:", *head, *(row(c) for c in lapsed)]
    return "\n".join(out) + "\n"


def _thread_text(it: dict) -> str:
    """The Thread cell: response counts (R respond, I implement, C comment, X close)
    and the marker, e.g. "R1 I1 C3 · reopened", "C1 · unanswered". Empty when the
    gateway sent no thread (an older gateway, or reporting unavailable)."""
    r = it.get("responses")
    if not isinstance(r, dict):
        return ""
    counts = " ".join(f"{k}{r.get(f)}" for k, f in (("R", "respond"), ("I", "implement"),
                                                    ("C", "comment"), ("X", "close")) if r.get(f))
    marker = ("reopened · re-answered" if it.get("reanswered") else "reopened") if it.get("reopened") \
        else ("unanswered" if it.get("unanswered") else "")
    n = it.get("open_questions") or 0
    asks = f"{n} question{'' if n == 1 else 's'} for the owner" if it.get("awaiting_owner") else ""
    return " · ".join(x for x in (counts, marker, asks) if x)


def _format_case_table(rows: list[dict]) -> str:
    header = (
        "| # | Status | Thread | Claimed | Severity | Type | Component | Target | Filed by | Slug |\n"
        "|---|---|---|---|---|---|---|---|---|---|"
    )
    if not rows:
        return f"{header}\n_(no matches)_\n"
    out = [header]
    for r in rows:
        cn = r["case_number"]
        cn_str = f"{cn:03d}" if isinstance(cn, int) else str(cn)
        out.append(
            f"| {cn_str} | {r['status'] or ''} | {r.get('thread') or ''} | {r.get('claimed') or ''} | {r['severity'] or ''} | "
            f"{r['type'] or ''} | {r['component'] or ''} | "
            f"{r.get('target_yac') or ''} | {r['filed_by'] or ''} | {r['slug'] or ''} |"
        )
    return "\n".join(out) + "\n"


# ----------------------------------------------------------------------------
# fireside mode (CASE-479) — list by facets, fetch one body by document_id
# ----------------------------------------------------------------------------

def list_firesides(topic: str | None, author: str | None, limit: int) -> list[dict]:
    params: dict[str, str] = {"page_size": str(min(limit, 100))}
    if topic:
        params["topic"] = topic
    if author:
        params["author"] = author
    payload = gw_get("/firesides?" + urllib.parse.urlencode(params)) or {}
    return payload.get("items") or []


def fetch_fireside(doc_id: str) -> str | None:
    payload = gw_get(f"/firesides/{doc_id}")
    return payload.get("body") if payload is not None else None


def _format_fireside_table(rows: list[dict]) -> str:
    # `#` is the fireside_number — the handle `fireside <n>` takes. Without it in the
    # listing there is no way to discover N short of --format json.
    header = (
        "| # | Chat date | Topic | Authored by | Title | Document ID |\n"
        "|---|---|---|---|---|---|"
    )
    if not rows:
        return f"{header}\n_(no matches)_\n"
    out = [header]
    for r in rows:
        n = r.get("fireside_number")
        out.append(
            f"| {'' if n is None else n} | {r.get('chat_date') or ''} | {r.get('topic') or ''} | "
            f"{r.get('authored_by') or ''} | {r.get('title') or ''} | "
            f"{r.get('document_id') or ''} |"
        )
    return "\n".join(out) + "\n"


# ----------------------------------------------------------------------------
# library mode (CASE-616) — list published LIBRARY_DOCs, fetch one body by slug
# ----------------------------------------------------------------------------

def list_library_docs(release: str | None, category: str | None,
                      audience: str | None, limit: int) -> list[dict]:
    """GET /library-docs?<facets>. Published docs only (the gateway enforces it);
    bodies omitted. Returns the gateway's projected rows."""
    params: dict[str, str] = {"page_size": str(min(limit, 100))}
    if release:
        params["release"] = release
    if category:
        params["category"] = category
    if audience:
        params["audience"] = audience
    payload = gw_get("/library-docs?" + urllib.parse.urlencode(params)) or {}
    return payload.get("items") or []


def fetch_library_doc(slug: str, release: str) -> str | None:
    """GET /library-docs/:slug?release= — the doc body, or None if absent.
    Identity is [slug, release], so release is required to disambiguate."""
    q = f"/library-docs/{urllib.parse.quote(slug)}?release={urllib.parse.quote(release)}"
    payload = gw_get(q)
    return payload.get("body") if payload is not None else None


def _format_library_table(rows: list[dict]) -> str:
    header = (
        "| Slug | Release | Category | Audience | Title |\n"
        "|---|---|---|---|---|"
    )
    if not rows:
        return f"{header}\n_(no matches)_\n"
    out = [header]
    for r in rows:
        out.append(
            f"| {r.get('slug') or ''} | {r.get('release') or ''} | "
            f"{r.get('category') or ''} | {r.get('audience') or ''} | "
            f"{r.get('title') or ''} |"
        )
    return "\n".join(out) + "\n"


# ----------------------------------------------------------------------------

def _emit_body(body: str | None, what: str) -> None:
    if body is None:
        print(f"{what} not found in kb", file=sys.stderr)
        sys.exit(1)
    sys.stdout.write(body)
    if not body.endswith("\n"):
        sys.stdout.write("\n")
    sys.exit(0)


def _emit_rows(rows: list[dict], fmt: str, table: str) -> None:
    if fmt == "json":
        sys.stdout.write(json.dumps(rows, indent=2) + "\n")
    else:
        sys.stdout.write(table)
    sys.exit(0)


def read_type(type_: str, filters: list[str], namespace: str | None,
              page: int, page_size: int, version: int | None = None,
              versions: bool = False) -> dict | None:
    """GET /read/:type — the generic typed read, symmetric to kb-write.py's
    /write/:type (CASE-683). Every `--filter k=v` becomes an eq-match on data.k, so
    a type's identity fields filter for free. Returns the gateway payload, or None
    if the type/route is absent.

    `version` reads that earlier version and `versions` lists them (CASE-1645); for
    both the filters must match exactly one document, and the gateway refuses
    otherwise (404 none, 409 several, with the candidates)."""
    params: dict[str, str] = {"page": str(page), "page_size": str(min(page_size, 100))}
    if namespace:
        params["namespace"] = namespace
    if version is not None:
        params["version"] = str(version)
    if versions:
        params["versions"] = "1"
    for f in filters or []:
        if "=" not in f:
            print(f"ERROR: --filter must be key=value (got: {f!r})", file=sys.stderr)
            sys.exit(2)
        k, v = f.split("=", 1)
        params[k.strip()] = v
    # A version read's 404 carries the reason (no such document, no such version),
    # which the caller must see rather than "type not readable".
    return gw_get(f"/read/{urllib.parse.quote(type_, safe='')}?" + urllib.parse.urlencode(params),
                  refuse_404=version is not None or versions)


def _format_versions(payload: dict) -> str:
    rows = payload.get("versions") or []
    extra = [k for k in ("synced_from_sha",) if any(k in r for r in rows)]
    out = [f"{payload.get('type')} {payload.get('document_id')} — current version "
           f"{payload.get('current_version')}, {len(rows)} listed"
           + (" (newest only; older versions left out)" if payload.get("truncated") else ""), ""]
    out.append("| version | updated | by |" + "".join(f" {k} |" for k in extra))
    out.append("|---|---|---|" + "---|" * len(extra))
    for r in rows:
        out.append(f"| {r.get('version')} | {str(r.get('updated_at') or '')[:19]} | {r.get('updated_by') or ''} |"
                   + "".join(f" {(r.get(k) or '—')[:12]} |" for k in extra))
    return "\n".join(out) + "\n"


def _parse_frontmatter():
    """kb-write.py's own parser. A DOCUMENT stores the file's body with its
    frontmatter removed, and content_hash is taken over that body, so the drift
    check must split a repo file exactly as the writer does: a second parser could
    disagree with it and report every paper with frontmatter as drifted."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("kb_write", Path(__file__).with_name("kb-write.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod.parse_frontmatter


def drift_rows(items: list[dict], origin: str, show, parse) -> list[dict]:
    """Compare stored DOCUMENT copies with their source files.

    `show(rel)` returns the file's text at the chosen revision, or None when it does
    not exist there; `parse(text)` is the writer's frontmatter split. A copy is
    `same` when the body the writer would store from that file hashes to the
    stored content_hash, `differs` otherwise, and `missing` when the file is gone.
    Trailing newlines are not drift: older writers kept the file's final newline,
    which today's parser drops, so those copies match their source but not its hash."""
    rows = []
    for it in items:
        d = it.get("data") or {}
        path = str(d.get("path") or "")
        own = d.get("repo_origin") or origin
        rel = d.get("path_tail") or (path[len(own) + 1:] if path.startswith(own + "/") else path)
        stored = d.get("content_hash") or hashlib.sha256((d.get("body") or "").encode("utf-8")).hexdigest()
        row = {"paper": d.get("paper_number"), "path": rel, "synced_from_sha": d.get("synced_from_sha"),
               "stored_chars": len(d.get("body") or "")}
        text = show(rel)
        if text is None:
            row.update(status="missing", repo_chars=None)
        else:
            body = parse(text)[1]
            same = (hashlib.sha256(body.encode("utf-8")).hexdigest() == stored
                    or body.rstrip("\n") == (d.get("body") or "").rstrip("\n"))
            row.update(status="same" if same else "differs", repo_chars=len(body))
        rows.append(row)
    return rows


def _read_documents(filters: list[str], namespace: str | None) -> list[dict]:
    """Every DOCUMENT matching the filters, all pages."""
    items: list[dict] = []
    page = 1
    while True:
        payload = read_type("DOCUMENT", filters, namespace, page, 100)
        if payload is None:
            print("ERROR: DOCUMENT is not readable on this KB", file=sys.stderr)
            sys.exit(2)
        items += payload.get("items") or []
        if page >= int(payload.get("pages") or 1):
            return items
        page += 1


def drift(repo: str, rev: str, origin: str | None, namespace: str | None) -> tuple[str, list[dict]]:
    """Every DOCUMENT copied from one repository, compared with the repo at `rev`.

    The repository is identified by its fingerprint, `repo_id`: its root commits,
    sorted and comma-joined, the same in every clone and worktree. Selecting by the
    checkout's directory name instead (`repo_origin`) found no copies from a clone
    or worktree named anything else, and an empty comparison read as clean.
    Copies written before `repo_id` existed are added by the `repo_origin` the
    fingerprinted copies carry, never by the directory name. `origin` given
    explicitly selects by name alone. Returns (what was selected, rows)."""
    def git(*argv: str) -> subprocess.CompletedProcess:
        return subprocess.run(["git", "-C", repo, *argv], capture_output=True, text=True)
    top = git("rev-parse", "--show-toplevel")
    if top.returncode != 0:
        print(f"ERROR: {repo} is not a git checkout", file=sys.stderr)
        sys.exit(2)
    if git("rev-parse", "--verify", "--quiet", f"{rev}^{{commit}}").returncode != 0:
        print(f"ERROR: {rev!r} is not a commit in {repo}", file=sys.stderr)
        sys.exit(2)
    if origin:
        items = _read_documents([f"repo_origin={origin}"], namespace)
        label = origin
    else:
        fingerprint = ",".join(sorted(git("rev-list", "--max-parents=0", rev).stdout.split()))
        items = _read_documents([f"repo_id={fingerprint}"], namespace) if fingerprint else []
        origins = sorted({str((it.get("data") or {}).get("repo_origin") or "") for it in items} - {""})
        for o in origins:
            items += [it for it in _read_documents([f"repo_origin={o}"], namespace)
                      if not (it.get("data") or {}).get("repo_id")]
        label = " / ".join(origins) or f"repo_id {fingerprint[:12] or '?'}"

    def show(rel: str) -> str | None:
        r = git("show", f"{rev}:{rel}")
        return r.stdout if r.returncode == 0 else None
    return label, drift_rows(items, label, show, _parse_frontmatter())


def _format_drift(origin: str, rev: str, rows: list[dict]) -> str:
    bad = [r for r in rows if r["status"] != "same"]
    out = [f"DOCUMENT copies of {origin} against {rev}: {len(rows)} checked, "
           f"{len(rows) - len(bad)} same, {sum(r['status'] == 'differs' for r in rows)} differ, "
           f"{sum(r['status'] == 'missing' for r in rows)} missing", ""]
    if bad:
        out += ["| paper | status | stored revision | chars stored → repo | path |", "|---|---|---|---|---|"]
        for r in sorted(bad, key=lambda r: (r["status"], r["path"])):
            sha = (r["synced_from_sha"] or "none")[:8]
            size = f"{r['stored_chars']} → {r['repo_chars'] if r['repo_chars'] is not None else '—'}"
            out.append(f"| PAPER-{r['paper']} | {r['status']} | {sha} | {size} | {r['path']} |")
    return "\n".join(out) + "\n"


def search_docs(q: str, type_: str | None, mode: str, limit: int,
                namespace: str | None = None, project: str | None = None) -> dict | None:
    """GET /search — full-text search across a knowledge domain plus the library,
    the content-search counterpart to the structured verbs (CASE-707). The domain is
    `namespace`, else the client's configured one (KB_NAMESPACE / kb.json)."""
    params = {"q": q, "mode": mode, "limit": str(limit)}
    if type_:
        params["type"] = type_
    if namespace:
        params["namespace"] = namespace
    if project:
        params["app"] = project
    return gw_get("/search?" + urllib.parse.urlencode(params))


def fetch_topics(type_: str, namespace: str | None) -> dict | None:
    """GET /topics — the vocabulary the `topics:` frontmatter field must draw from.

    The field is validated on write and rejects unknown values, but until this verb
    existed the only way to see the domain was the Topic facet in the browser — no
    use to an agent filing through this client, whose only remaining option was
    guess-and-retry against a live gateway."""
    params = {"type": type_}
    if namespace:
        params["namespace"] = namespace
    return gw_get("/topics?" + urllib.parse.urlencode(params), refuse_404=True)


def _format_topics(payload: dict) -> str:
    topics = payload.get("topics") or []
    head = (f"{payload.get('terminology')} — {payload.get('total', len(topics))} topic(s) "
            f"for {payload.get('type')} [{payload.get('namespace')}]")
    lines = [head, "=" * len(head), ""]
    for t in topics:
        # Indent by depth so the flat list reads as the tree it is: a writer
        # choosing between a parent and its child is making a real choice, since
        # tagging a leaf also surfaces the doc under its ancestors.
        bullet = "  " * int(t.get("depth") or 0) + "- " + str(t.get("value"))
        notes = []
        if t.get("label") and t["label"] != t.get("value"):
            notes.append(str(t["label"]))
        if t.get("aliases"):
            notes.append("aka " + ", ".join(str(a) for a in t["aliases"]))
        if t.get("orphaned"):
            notes.append("!! unreachable from any root — still a legal tag")
        lines.append(bullet + (f"   ({'; '.join(notes)})" if notes else ""))
    lines.append("")
    lines.append("Pick 1-4 that describe what the document is ABOUT — not which "
                 "component it was filed against.")
    return "\n".join(lines) + "\n"


# ----------------------------------------------------------------------------
# brief (DECISION-1) — a project's context in one read, for a session start
# ----------------------------------------------------------------------------

def fetch_brief(app: str, namespace: str | None) -> dict | None:
    """GET /projects/:app/brief. `app` is any spelling of the project's KB_APP term."""
    q = f"/projects/{urllib.parse.quote(app, safe='')}/brief"
    if namespace:
        q += f"?namespace={urllib.parse.quote(namespace)}"
    return gw_get(q)


def download_tooling(app: str, namespace: str | None, dest: Path) -> Path | None:
    """Save the project's tooling archive into `dest` as stored — never unpacked.
    Returns the written path, or None when the project has no archive."""
    q = f"/projects/{urllib.parse.quote(app, safe='')}/tooling"
    if namespace:
        q += f"?namespace={urllib.parse.quote(namespace)}"
    got = gw_get_bytes(q)
    if got is None:
        return None
    content, filename = got
    # The name comes from the server; keep only its last path component so it can
    # never write outside `dest`.
    name = Path(filename or f"{app}-tooling").name or f"{app}-tooling"
    dest.mkdir(parents=True, exist_ok=True)
    out = dest / name
    out.write_bytes(content)
    return out


_BRIEF_SECTION_TITLES = (
    ("open_cases", "Open cases"),
    ("decisions", "Decisions"),
    ("lessons", "Lessons"),
    ("firesides", "Firesides"),
    ("sessions", "Recent sessions"),
    ("memories", "Memories"),
    ("documents", "Documents"),
)


def _brief_line(key: str, it: dict) -> str:
    # The date the section is ordered by: a session's start, anything else's creation.
    when = ((it.get("started_at") if key == "sessions" else it.get("created_at"))
            or it.get("updated_at") or "")[:10]
    parts = [str(it.get("handle") or it.get("document_id") or "?")]
    if key == "open_cases":
        parts.append(f"[{it.get('status') or '?'}]")
    if key == "sessions":
        parts.append(f"[{it.get('status') or '?'}]")
    title = it.get("title") or it.get("description") or ""
    if title:
        parts.append(str(title))
    if key == "memories" and it.get("title") and it.get("description"):
        parts.append(f"— {it['description']}")
    if key == "documents" and it.get("path"):
        sha = (it.get("synced_from_sha") or "")[:8]
        parts.append(f"({it['path']}{' @ ' + sha if sha else ''})")
    if when:
        parts.append(f"· {when}")
    return "  - " + " ".join(parts)


def _format_brief(payload: dict) -> str:
    app, ns = payload.get("app"), payload.get("namespace")
    proj = payload.get("project")
    head = f"Project brief: {app} [{ns}]"
    lines = [head, "=" * len(head), ""]
    if proj:
        lines.append(f"## {proj.get('title') or app}")
        lines.append("")
        if proj.get("scope"):
            lines.append(str(proj["scope"]).rstrip("\n"))
            lines.append("")
        if proj.get("repo_ids"):
            lines.append("Repositories: " + ", ".join(str(r) for r in proj["repo_ids"]))
        t = proj.get("tooling")
        if t:
            size = t.get("size_bytes")
            lines.append(f"Tooling archive: {t.get('filename') or t.get('file_id')}"
                         + (f" ({size} bytes)" if size is not None else "")
                         + " — fetch with --tooling DIR")
        lines.append("")
    else:
        lines.append(f"_(no PROJECT profile for {app} in {ns})_")
        lines.append("")
    for note in payload.get("notes") or []:
        lines.append(f"> {note}")
    lines.append("")
    sections = payload.get("sections") or {}
    for key, title in _BRIEF_SECTION_TITLES:
        sec = sections.get(key)
        if sec is None:
            continue
        if sec.get("unavailable"):
            lines.append(f"### {title} — unavailable in this domain")
            lines.append("")
            continue
        items = sec.get("items") or []
        total = sec.get("total")
        shown = f"{len(items)} of {total}" if total is not None and total > len(items) else str(len(items))
        lines.append(f"### {title} ({shown})")
        lines.extend(_brief_line(key, it) for it in items)
        if not items:
            lines.append("  _(none tagged with this project)_")
        lines.append("")
    return "\n".join(lines).rstrip("\n") + "\n"


_TAG_RE = re.compile(r"<[^>]+>")


def _clean_snippet(s: str | None, width: int = 100) -> str:
    """Snippets arrive with the platform's <b> highlight markup and embedded
    newlines. A terminal renders neither, and a raw newline or pipe would break the
    markdown row — so strip tags, collapse whitespace, escape pipes, then clip."""
    if not s:
        return ""
    text = " ".join(_TAG_RE.sub("", s).split()).replace("|", r"\|")
    return text[:width] + "…" if len(text) > width else text


def _format_search_table(payload: dict) -> str:
    items = payload.get("items") or []
    head = (f"{payload.get('query')!r} — {payload.get('returned', len(items))} hit(s) "
            f"[{', '.join(payload.get('namespaces') or [])}] mode={payload.get('mode')}"
            + ("  (truncated — raise --limit for more)" if payload.get("truncated") else ""))
    # An unmatched --type must not read as a legitimate zero-result. That silence
    # is what let CASE-810 run unnoticed on two live instances: a type-filtered
    # search returned nothing and was taken as "the corpus has nothing" rather
    # than "your type name matched no reporting table" (CASE-811).
    unmatched = payload.get("unmatched_template")
    if unmatched:
        return (f"{head}\n"
                f"!! --type {unmatched!r} matched no reporting table in "
                f"{', '.join(payload.get('namespaces') or [])} — this is NOT a zero-result.\n"
                f"   The type name may be wrong or retired, or its documents may not be "
                f"synced to reporting.\n"
                f"   Re-run without --type to search every type.\n")
    # Namespaces whose search failed are named: their hits are missing, so a short
    # or empty result there is not an answer about the corpus.
    down = payload.get("unavailable_namespaces") or []
    if down:
        head += (f"\n!! search failed in {', '.join(down)} — hits from there are missing; "
                 f"retry shortly (a Registry outage answers 503).")
    if not items:
        return f"{head}\n_(no matches)_\n"
    out = [head, "", "| Type | Score | Title | Snippet | Document ID |", "|---|---|---|---|---|"]
    for it in items:
        score = it.get("score")
        out.append(
            f"| {it.get('template_value') or ''} | {'' if score is None else f'{score:.2f}'} | "
            f"{(it.get('title') or '').replace('|', chr(92) + '|')[:60]} | "
            f"{_clean_snippet(it.get('snippet'))} | {it.get('document_id') or ''} |"
        )
    return "\n".join(out) + "\n"


def _format_read_table(payload: dict) -> str:
    items = payload.get("items") or []
    head = (f"{payload.get('type')} — {payload.get('total', len(items))} doc(s) "
            f"[{payload.get('namespace')}] · page {payload.get('page')}/{payload.get('pages')}\n")
    # Salient identity-ish fields first; fall back to a compact data dump.
    salient = ("title", "name", "owner", "mem_key", "slug", "snapshot_date", "repo",
               "day_number", "authored_by", "doc_status")
    lines = [head]
    for it in items:
        d = it.get("data") or {}
        keys = [k for k in salient if k in d]
        summ = " · ".join(f"{k}={d[k]}" for k in keys) if keys else json.dumps(d)[:100]
        lines.append(f"  {it.get('document_id')}  {summ}")
    return "\n".join(lines) + "\n"


def main() -> None:
    ap = argparse.ArgumentParser(description="KB read client (gateway-only).")
    sub = ap.add_subparsers(dest="mode", required=True)

    case_sp = sub.add_parser("case", help="fetch a case: body, response thread, or both")
    case_sp.add_argument("identifier",
                         help="the case: 1179 or CASE-1179; CASE-1179#3 reads its response 3")
    case_sp.add_argument("--view", choices=["case", "responses", "both"], default=None,
                         help="case body, the response thread, or both "
                              "(default: both, or responses when --response is given)")
    case_sp.add_argument("--response", help="narrow responses to one: a seq number or 'latest'")
    case_sp.add_argument("--format", choices=["text", "json"], default="text",
                         help="rendered markdown (default) or the raw JSON payload")

    journey_sp = sub.add_parser("journey", help="fetch a journal entry body by day number")
    journey_sp.add_argument("identifier", help="day number (int or half-day like 4.5)")

    list_sp = sub.add_parser("list", help="list cases with server-side facet filters")
    list_sp.add_argument("--status", help="comma-separated: open,responded,closed,implemented")
    list_sp.add_argument("--filed-by", dest="filed_by", help="filter by filer (data.filed_by)")
    list_sp.add_argument("--severity", help="security|blocks-me|wrong-result|degraded|annoying|cosmetic|fyi (older spellings match their term)")
    list_sp.add_argument("--type", dest="type_", help="bug|gap|docs|design|process|chore|question (older spellings match their term)")
    list_sp.add_argument("--component", help="component label (e.g. scaffold)")
    list_sp.add_argument("--app", help="filter by app (e.g. backend, cross-agent)")
    list_sp.add_argument("--target-yac", dest="target_yac",
                         help="filter by assigned YAC, comma-separated (e.g. APP-KB or APP-KB,any). "
                              "Client-side: the gateway returns target_yac but does not facet on it.")
    claimed_g = list_sp.add_mutually_exclusive_group()
    claimed_g.add_argument("--claimed", action="store_true", help="only cases a claim holds now")
    claimed_g.add_argument("--unclaimed", action="store_true", help="only cases no claim holds")
    list_sp.add_argument("--questions", action="store_true",
                         help="only cases whose questions to the owner wait for an answer")
    list_sp.add_argument("--unanswered", action="store_true",
                         help="only open cases never answered (no respond response) that are not reopens")
    list_sp.add_argument("--limit", type=int, default=50, help="max rows (default 50, cap 100)")
    list_sp.add_argument("--format", choices=["table", "json"], default="table")

    fireside_sp = sub.add_parser("fireside", help="list firesides, or fetch one by document_id")
    fireside_sp.add_argument("target",
                             help="'list', a fireside number (12 or FIRESIDE-12), or a document_id")
    fireside_sp.add_argument("--topic", help="filter list by exact topic (data.topic)")
    fireside_sp.add_argument("--author", help="filter list by exact author (data.authored_by)")
    fireside_sp.add_argument("--limit", type=int, default=50, help="max rows (default 50, cap 100)")
    fireside_sp.add_argument("--format", choices=["table", "json"], default="table")

    library_sp = sub.add_parser("library", help="list published LIBRARY_DOCs, or fetch one body by slug")
    library_sp.add_argument("target", help="'list', or a LIBRARY_DOC slug")
    library_sp.add_argument("--release", help="release line (e.g. wip-v1); REQUIRED when fetching a slug")
    library_sp.add_argument("--category", help="filter list by exact category")
    library_sp.add_argument("--audience", help="filter list by exact audience")
    library_sp.add_argument("--limit", type=int, default=50, help="max rows (default 50, cap 100)")
    library_sp.add_argument("--format", choices=["table", "json"], default="table")

    edges_sp = sub.add_parser("edges", help="every edge touching a doc (CASE-630)")
    edges_sp.add_argument("handle", help="Registry synonym (CASE-627, CASE-629#1, …) or document_id")
    edges_sp.add_argument("--namespace", help="namespace override (default: gateway corpus)")
    edges_sp.add_argument("--format", choices=["text", "json"], default="text")

    claims_sp = sub.add_parser("claims", help="every claim in progress across the KB: who works on what")
    claims_sp.add_argument("--kind", help="only this kind of work (respond, implement, fix, review)")
    claims_sp.add_argument("--holder", help="only this holder (a session or task id)")
    claims_sp.add_argument("--state", choices=["active", "parked", "lapsed"],
                           help="active (lease running), parked (no lease), lapsed (lease ran out, never released)")
    claims_sp.add_argument("--format", choices=["table", "json"], default="table")

    flags_sp = sub.add_parser("flags", help="flag-for-YAC queue: FLAG_RECORDs joined to their target")
    flags_sp.add_argument("--target-yac", dest="target_yac", help="only flags for this owner")
    flags_sp.add_argument("--kind", help="only this kind of work (respond, implement, fix, review)")
    flags_sp.add_argument("--worker", help="only flags naming this worker (an AGENT_IDENTITY, e.g. RESPOND-YAC)")
    flags_sp.add_argument("--doc-status", dest="doc_status", default="published",
                          help="published (default = pending dispatch) | dispatched | all | …")
    flags_sp.add_argument("--target-type", dest="target_type", help="filter by target doc type, e.g. CASE_RECORD")
    flags_sp.add_argument("--limit", type=int, default=50, help="max rows (default 50, cap 100)")
    flags_sp.add_argument("--format", choices=["table", "json"], default="table")

    search_sp = sub.add_parser("search", help="full-text search across the whole corpus "
                                             "(kb + library) — content search, not field filters")
    search_sp.add_argument("q", metavar="TERMS", help="search terms")
    search_sp.add_argument("--type", dest="type_", metavar="TYPE",
                           help="restrict to one doc type, e.g. CASE_RECORD, FIRESIDE")
    # dest=mode_ : the subparser dest is already "mode" (the verb name) — reusing it
    # here would clobber the selected subcommand.
    search_sp.add_argument("--mode", dest="mode_", choices=["auto", "fts", "substring"],
                           default="auto",
                           help="auto (default) falls back to substring when FTS finds nothing")
    search_sp.add_argument("--limit", type=int, default=25, help="max hits (default 25, cap 100)")
    search_sp.add_argument("--namespace", help="knowledge domain to search (default: the "
                                               "configured one); the library is always included")
    search_sp.add_argument("--project", help="only documents tagged with this project (a KB_APP "
                                             "term, any alias); drops types without `app`")
    search_sp.add_argument("--format", choices=["table", "json"], default="table")

    topics_sp = sub.add_parser("topics", help="the KB_TOPIC vocabulary the `topics:` "
                                              "frontmatter field must be drawn from")
    topics_sp.add_argument("--type", dest="type_", default="CASE_RECORD",
                           help="which type's topic vocabulary (default CASE_RECORD)")
    topics_sp.add_argument("--namespace", help="namespace override (default: gateway corpus)")
    topics_sp.add_argument("--format", choices=["tree", "json"], default="tree")

    brief_sp = sub.add_parser("brief", help="a project's context in one read: its profile, "
                                            "open cases, decisions, lessons, sessions, memories, documents")
    brief_sp.add_argument("app", nargs="?", default=None,
                          help="the project (a KB_APP term, any alias); default: kb.json `project`")
    brief_sp.add_argument("--namespace", help="knowledge domain (default: the configured one)")
    brief_sp.add_argument("--tooling", metavar="DIR",
                          help="also save the project's tooling archive into DIR, as stored (never unpacked)")
    brief_sp.add_argument("--format", choices=["text", "json"], default="text")

    read_sp = sub.add_parser("read", help="generic typed read (CASE-683) — every type "
                                          "kb-write.py can write is readable here, via GET /read/:type")
    read_sp.add_argument("type_", metavar="TYPE",
                         help="doc type value, e.g. YAC_MEMORY, LESSON, DESIGN_DECISION, DOCUMENT")
    read_sp.add_argument("--filter", action="append", metavar="KEY=VALUE",
                         help="eq-filter on data.KEY, repeatable — identity fields work for free "
                              "(e.g. --filter owner=FRanC, --filter snapshot_date=2026-07-18 --filter repo=WIP-KB)")
    read_sp.add_argument("--namespace", help="namespace override (default: the type's home namespace)")
    read_sp.add_argument("--page", type=int, default=1, help="page number (default 1)")
    read_sp.add_argument("--page-size", dest="page_size", type=int, default=50,
                         help="rows per page (default 50, cap 100)")
    read_sp.add_argument("--version", type=int, metavar="N",
                         help="read version N of the one document the filters match (CASE-1645)")
    read_sp.add_argument("--versions", action="store_true",
                         help="list the versions of the one document the filters match")
    read_sp.add_argument("--format", choices=["table", "json"], default="table")

    drift_sp = sub.add_parser("drift", help="compare a repository's DOCUMENT copies (PAPER-<n>) "
                                            "with its files at a revision; writes nothing")
    drift_sp.add_argument("--repo", default=".", help="the repository checkout (default: here)")
    drift_sp.add_argument("--rev", default="HEAD", help="the revision to compare with (default HEAD)")
    drift_sp.add_argument("--origin", help="select copies by repo_origin instead of the checkout's "
                                           "repo_id (its root commits, the same in every clone)")
    drift_sp.add_argument("--namespace", help="knowledge domain (default: DOCUMENT's home)")
    drift_sp.add_argument("--format", choices=["table", "json"], default="table")

    args = ap.parse_args()

    try:
        if args.mode == "drift":
            origin, rows = drift(args.repo, args.rev, args.origin, args.namespace)
            if not rows:
                # Nothing compared is not "clean": a gate must not read it as such.
                print(f"ERROR: no DOCUMENT copies of {origin} found on this KB — nothing was compared. "
                      f"Wrong repository, or pass --origin <repo_origin> for copies without a repo_id.",
                      file=sys.stderr)
                sys.exit(1)
            if args.format == "json":
                sys.stdout.write(json.dumps({"origin": origin, "rev": args.rev, "rows": rows}, indent=2) + "\n")
            else:
                sys.stdout.write(_format_drift(origin, args.rev, rows))
            # 1 when any copy differs from its source, so a gate can act on it.
            sys.exit(1 if any(r["status"] != "same" for r in rows) else 0)
        if args.mode == "case":
            try:
                case_num, seq = parse_case_handle(args.identifier)
            except ValueError as e:
                print(f"ERROR: {e}", file=sys.stderr)
                sys.exit(2)
            # A response handle (CASE-1179#3) reads that response, as --response 3 would.
            if seq is not None:
                if args.response is not None and str(args.response) != str(seq):
                    print(f"ERROR: {args.identifier!r} names response {seq}, but --response says "
                          f"{args.response!r}", file=sys.stderr)
                    sys.exit(2)
                args.response = str(seq)
            # --response implies responses-only unless --view is set explicitly,
            # so `case <n> --response latest` returns the response, not the body.
            view = args.view or ("responses" if args.response else "both")
            payload = fetch_case_payload(case_num, view, args.response)
            if payload is None:
                what = f"case {case_num}" + (f" response {args.response}" if args.response else "")
                print(f"{what} not found in kb", file=sys.stderr)
                sys.exit(1)
            if args.format == "json":
                sys.stdout.write(json.dumps(payload, indent=2) + "\n")
            else:
                sys.stdout.write(render_case(payload, view))
            sys.exit(0)

        elif args.mode == "topics":
            try:
                payload = fetch_topics(args.type_, args.namespace)
            except GatewayRefusal as e:
                # The gateway answered with a reason (WIP refused this instance's
                # key for the namespace, or the type has no topics field): show it.
                print(f"no topic vocabulary for {args.type_}: {e}", file=sys.stderr)
                sys.exit(1)
            if payload is None:
                print(f"no topic vocabulary for {args.type_} on this instance "
                      "(older gateway, or the type carries no topics field)", file=sys.stderr)
                sys.exit(1)
            if args.format == "json":
                sys.stdout.write(json.dumps(payload, indent=2) + "\n")
            else:
                sys.stdout.write(_format_topics(payload))
            sys.exit(0)

        elif args.mode == "search":
            payload = search_docs(args.q, args.type_, args.mode_, args.limit, args.namespace,
                                  args.project)
            if payload is None:
                print("search unavailable on this instance (no /search route)", file=sys.stderr)
                sys.exit(1)
            if args.format == "json":
                sys.stdout.write(json.dumps(payload, indent=2) + "\n")
            else:
                sys.stdout.write(_format_search_table(payload))
            # Exit 3 = the --type filter matched nothing that exists, which is a
            # different fact from "no document matched" (exit 1). Collapsing the
            # two is what made CASE-810 invisible; a caller branching on 1 must
            # not silently absorb a bad type name (CASE-811).
            if payload.get("unmatched_template"):
                print(f"search: --type {payload['unmatched_template']!r} matched no reporting "
                      f"table — not a zero-result", file=sys.stderr)
                sys.exit(3)
            sys.exit(0 if payload.get("items") else 1)

        elif args.mode == "brief":
            app = args.app or PROJECT
            if not app:
                print("ERROR: name a project, or set `project` in .claude/kb.json", file=sys.stderr)
                sys.exit(2)
            payload = fetch_brief(app, args.namespace)
            if payload is None:
                print(f"no project {app!r} in kb (not a KB_APP term), or this instance has "
                      "no /projects route yet", file=sys.stderr)
                sys.exit(1)
            if args.format == "json":
                sys.stdout.write(json.dumps(payload, indent=2) + "\n")
            else:
                sys.stdout.write(_format_brief(payload))
            # A project without an archive is normal, not a failure: a session-start
            # hook passes --tooling for every project.
            if args.tooling:
                saved = None
                if (payload.get("project") or {}).get("tooling"):
                    saved = download_tooling(app, args.namespace, Path(args.tooling).expanduser())
                if saved is None:
                    print(f"project {app!r} has no tooling archive; nothing saved", file=sys.stderr)
                else:
                    print(f"tooling archive saved to {saved} (not unpacked)", file=sys.stderr)
            sys.exit(0)

        elif args.mode == "read":
            if args.version is not None and args.versions:
                print("ERROR: --version and --versions are alternatives", file=sys.stderr)
                sys.exit(2)
            try:
                payload = read_type(args.type_, args.filter, args.namespace, args.page, args.page_size,
                                    version=args.version, versions=args.versions)
            except GatewayRefusal as e:
                # The gateway answered and said no: no such document or version, or the
                # filters match several (it names them). Not a transport failure.
                print(f"ERROR: {e}", file=sys.stderr)
                sys.exit(1)
            if payload is None:
                print(f"type {args.type_!r} not readable in kb (unknown type or no route)", file=sys.stderr)
                sys.exit(1)
            if args.format == "json":
                sys.stdout.write(json.dumps(payload, indent=2) + "\n")
            elif args.versions:
                sys.stdout.write(_format_versions(payload))
            else:
                sys.stdout.write(_format_read_table(payload))
            sys.exit(0)

        elif args.mode == "journey":
            try:
                day_num = float(args.identifier)
            except ValueError:
                print(f"ERROR: journey identifier must be numeric (got: {args.identifier!r})", file=sys.stderr)
                sys.exit(2)
            _emit_body(fetch_journey(day_num), f"journey day {day_num}")

        elif args.mode == "list":
            rows = list_cases(args, args.limit)
            rows.sort(key=lambda r: (r.get("case_number") or 0), reverse=True)
            _emit_rows(rows, args.format, _format_case_table(rows))

        elif args.mode == "fireside":
            if args.target == "list":
                rows = list_firesides(args.topic, args.author, args.limit)
                rows.sort(key=lambda r: r.get("chat_date") or "", reverse=True)
                _emit_rows(rows, args.format, _format_fireside_table(rows))
            else:
                _emit_body(fetch_fireside(args.target), f"fireside {args.target}")

        elif args.mode == "library":
            if args.target == "list":
                rows = list_library_docs(args.release, args.category, args.audience, args.limit)
                rows.sort(key=lambda r: (r.get("release") or "", r.get("slug") or ""))
                _emit_rows(rows, args.format, _format_library_table(rows))
            else:
                if not args.release:
                    print("ERROR: --release is required to fetch a LIBRARY_DOC "
                          "(identity is [slug, release])", file=sys.stderr)
                    sys.exit(2)
                _emit_body(fetch_library_doc(args.target, args.release),
                           f"library doc {args.target!r} (release {args.release})")

        elif args.mode == "edges":
            q = f"/edges/{urllib.parse.quote(args.handle, safe='')}"
            if args.namespace:
                q += f"?namespace={args.namespace}"
            payload = gw_get(q)
            if payload is None:
                print(f"{args.handle} not found in kb", file=sys.stderr)
                sys.exit(1)
            if args.format == "json":
                sys.stdout.write(json.dumps(payload, indent=2) + "\n")
            else:
                rels = payload.get("relationships")
                # A present-but-empty items list must stay []: `or` treats it as
                # missing and falls through, and the envelope-wrapping guard below
                # then renders the pagination envelope itself as one "? <- ?" row.
                if isinstance(rels, dict):
                    items = rels.get("items")
                    if items is None:
                        items = rels.get("relationships")
                else:
                    items = rels
                items = items if isinstance(items, list) else ([rels] if rels else [])
                doc_id = payload.get("document_id", "")
                sys.stdout.write(f"{args.handle} ({doc_id}) — {len(items)} edge(s)\n")
                for r in items:
                    if not isinstance(r, dict):
                        sys.stdout.write(f"  {json.dumps(r)}\n")
                        continue
                    et = r.get("template_value") or r.get("edge_kind") or "?"
                    src = (r.get("data") or {}).get("source_ref") or r.get("source_ref") or "?"
                    tgt = (r.get("data") or {}).get("target_ref") or r.get("target_ref") or "?"
                    # label the far end with its resolved doc type when present
                    other = tgt if src == doc_id else src
                    kind = next((x.get("resolved", {}).get("template_value")
                                 for x in (r.get("references") or [])
                                 if x.get("resolved", {}).get("document_id") == other), "")
                    marker = "->" if src == doc_id else "<-"
                    sys.stdout.write(f"  {et} {marker} {kind + ' ' if kind else ''}{other}\n")

        elif args.mode == "claims":
            params = {k: v for k, v in (("kind", args.kind), ("holder", args.holder),
                                        ("state", args.state)) if v}
            payload = gw_get("/claims" + ("?" + urllib.parse.urlencode(params) if params else ""))
            if payload is None:
                print("ERROR: this KB instance has no GET /claims (gateway older than this client)",
                      file=sys.stderr)
                sys.exit(2)
            if args.format == "json":
                sys.stdout.write(json.dumps(payload, indent=2) + "\n")
            else:
                sys.stdout.write(_format_claims(payload))

        elif args.mode == "flags":
            params = {"page_size": min(max(args.limit, 1), 100), "doc_status": args.doc_status}
            if args.target_yac:
                params["target_yac"] = args.target_yac
            if args.target_type:
                params["target_type"] = args.target_type
            if args.kind:
                params["kind"] = args.kind
            if args.worker:
                params["worker"] = args.worker
            payload = gw_get("/flags?" + urllib.parse.urlencode(params)) or {}
            rows = payload.get("items") or []
            if args.format == "json":
                sys.stdout.write(json.dumps(payload, indent=2) + "\n")
            else:
                out = ["| Flag id | Kind | Owner | Worker | Status | Target | Title |",
                       "|---|---|---|---|---|---|---|"]
                for r in rows:
                    t = r.get("target") or {}
                    tgt = f"CASE-{t['case_number']}" if t.get("case_number") else \
                          f"{t.get('template_value') or '?'} {str(t.get('document_id') or '')[:13]}…"
                    out.append(f"| {r.get('flag_id')} | {r.get('flag_type') or ''} | {r.get('target_yac') or ''} "
                               f"| {r.get('worker') or ''} "
                               f"| {r.get('doc_status') or ''} | {tgt} | {r.get('title') or ''} |")
                sys.stdout.write("\n".join(out) + "\n")
    except KbMoved as e:
        # Not a transport failure: the instance answered, with where the KB went.
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(2)
    except RuntimeError as e:
        print(f"ERROR: transport failure: {e}", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
