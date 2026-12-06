#!/usr/bin/env python3
"""
kb-write.py — the write side of the unified KB client (CASE-482).

One generic write surface over the gateway's `POST /write/:type`: the gateway
derives mint-vs-natural-identity behaviour from the template's
metadata.custom.write, so this client needs no per-type logic and no hand-kept
type list — adding a doc type to the KB makes it writable here automatically.

Like the read side, every call goes through the KB **gateway** (kb_client_core),
never the document-store backend.

Usage:
    kb-write.py --list                       # the doc-type manifest (GET /types)
    kb-write.py <TYPE> <file.md>             # frontmatter -> data, body -> data.body
    kb-write.py <TYPE> -                     # read the markdown doc from stdin
    kb-write.py <TYPE> --json '{"title":…}'  # raw data object instead of a file
    kb-write.py CLAIM acquire|renew|park|release <case> <kind> [--note …] [--holder ID] [--takeover]
                                             # claim a case for a kind of work
  options:
    --field k=v        add/override a data field (repeatable; light type coercion)
    --metadata '{…}'   JSON object merged into the write's metadata
    --tooling PATH     PROJECT only: attach PATH as the project's tooling archive
                       (after the profile write, or alone with --match app=<project>)
    --format text|json output shape (default text)
    --hash-repo PATH   CASE_RESPONSE implement: check cited commits in PATH, not the cwd
    --no-hash-check    CASE_RESPONSE implement: skip that check
    --owner-answer     CASE_RESPONSE: this response is the project owner's answer
                       (written down by whoever typed it); refused where the
                       namespace's template has no owner_answer field

Case attribution (CASE_RECORD filed_by / authored_by, CASE_RESPONSE author) is
filled from .claude/.session-id when omitted; a typed value that is not a session
ID is refused. --field values win unchecked.

A response's `## Files in scope` section (bullets: `path` — change|read) is copied
into CASE_RESPONSE's files_change / files_read fields, where the namespace's template
has them. A respond without the section draws a warning, never a refusal.

An implement response (CASE_RESPONSE, response_kind: implement) is refused when
a commit hash it cites exists locally but is on no remote branch: push first,
then cite the hash as it is on the remote.

Doc body convention: the markdown after the frontmatter fence becomes data.body
(unless the frontmatter already sets `body`).

Env: see kb_client_core (KB_BASE_URL / KB_API_KEY_FILE / KB_PREFER_LOCAL / …).
Exit codes: 0 ok · 1 validation/not-found from the gateway · 2 transport/usage.
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import urllib.parse

from kb_client_core import (DEV_ROOT, NAMESPACE, PROJECT, GatewayRefusal, KbMoved, gw_get, gw_post,
                            gw_post_bytes, parse_case_number, targets)


def _coerce(v: str) -> object:
    """Light scalar coercion for frontmatter / --field values: quoted scalar ->
    string with the quotes stripped, true|false -> bool, ints/floats -> number,
    [a, b] -> list, else the raw string."""
    s = v.strip()
    # A quoted scalar is always a STRING (YAML semantics): strip one matching
    # pair of surrounding quotes and short-circuit every other coercion, so
    # `"@wip/client"` stores @wip/client while `"42"` / `"true"` / `""` stay
    # the strings 42 / true / empty (CASE-631). Escape sequences inside the
    # quotes stay literal — this is not a YAML parser and the flat doc types
    # don't need them.
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ('"', "'"):
        return s[1:-1]
    low = s.lower()
    if low in ("true", "false"):
        return low == "true"
    if low in ("null", "~", ""):
        return None
    for cast in (int, float):
        try:
            return cast(s)
        except ValueError:
            pass
    if s.startswith("[") and s.endswith("]"):
        inner = s[1:-1].strip()
        return [_coerce(p) for p in inner.split(",")] if inner else []
    return s


def parse_frontmatter(text: str) -> tuple[dict, str]:
    """Split a markdown doc into (frontmatter dict, body). Frontmatter is the
    block between a leading '---' fence and the next '---'. Supports flat
    `key: value` scalars, single-line lists (`tags: [a, b]`), and multi-line
    YAML lists — a bare `key:` followed by indented `- item` lines (CASE-565);
    body is everything after the fence. Nested / list-of-object shapes stay out
    of scope (the doc types are flat)."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text
    fm: dict[str, object] = {}
    # A bare `key:` opens a pending list: subsequent `- item` lines accumulate
    # into it, and the next `key:` / fence flushes it. An empty pending list (no
    # items followed) finalizes to None — the pre-CASE-565 behaviour for a bare
    # key, so genuinely-empty scalars are unchanged.
    pending_key = None
    pending_list: list = []

    def flush() -> None:
        nonlocal pending_key, pending_list
        if pending_key is not None:
            fm[pending_key] = pending_list if pending_list else None
            pending_key, pending_list = None, []

    i = 1
    while i < len(lines) and lines[i].strip() != "---":
        stripped = lines[i].strip()
        if not stripped or stripped.startswith("#"):
            i += 1
            continue
        if stripped.startswith("- ") or stripped == "-":
            if pending_key is not None:  # continuation item under the bare `key:`
                pending_list.append(_coerce(stripped[1:].strip()))
            i += 1
            continue
        if ":" in lines[i]:
            flush()  # a new key ends any open multi-line list
            k, _, v = lines[i].partition(":")
            if v.strip() == "":
                pending_key = k.strip()  # maybe a multi-line list — decided at flush
            else:
                fm[k.strip()] = _coerce(v)
        i += 1
    flush()
    body = "\n".join(lines[i + 1:]).lstrip("\n") if i < len(lines) else ""
    return fm, body


def _first_h1(text: str) -> str:
    m = re.search(r"^#\s+(.+)$", text, re.M)
    return m.group(1).strip() if m else ""


# --- per-type extractors: (frontmatter, body, fields, filename) -> data --------
# Each maps a source doc to the template's fields, raising ValueError on an
# unresolvable required field (rejected before the wire). These mirror the
# domain conventions that used to live in the gateway mirror endpoints (CASE-482
# — extraction is the client's job; the gateway is pure persistence). Types not
# listed here use the generic frontmatter->fields mapping.

_MONTHS = ["January", "February", "March", "April", "May", "June", "July",
           "August", "September", "October", "November", "December"]
_JOURNEY_DAY_ONE = datetime.date(2026, 3, 14)  # journey day 1


def _ex_fireside(fm: dict, body: str, fields: dict, filename: str) -> dict:
    title = str(fields.get("title") or fm.get("title") or fm.get("topic") or _first_h1(body) or "").strip()
    if not title:
        raise ValueError("FIRESIDE: title unresolved (frontmatter title/topic, or an H1)")
    authored_by = str(fields.get("authored_by") or fm.get("participants") or fm.get("session") or "").strip()
    if not authored_by:
        raise ValueError("FIRESIDE: authored_by unresolved (frontmatter participants/session)")
    data = {"title": title, "body": body, "authored_by": authored_by,
            "doc_status": str(fields.get("doc_status") or fm.get("doc_status") or "published")}
    if fm.get("topic"):
        data["topic"] = str(fm["topic"])
    chat = str(fm.get("time") or fm.get("chat_date") or "")[:10]
    if re.match(r"^\d{4}-\d{2}-\d{2}$", chat):
        data["chat_date"] = chat
    return data


def _ex_document(fm: dict, body: str, fields: dict, filename: str) -> dict:
    path = str(fields.get("path") or "").strip()
    repo = str(fields.get("repo_origin") or "").strip()
    kind = str(fields.get("kind") or "").strip()
    if not (path and repo and kind):
        raise ValueError("DOCUMENT: --field path=, repo_origin=, kind= are all required")
    title = str(fields.get("title") or fm.get("title") or _first_h1(body)
                or os.path.basename(path).removesuffix(".md")).strip()
    data = {"path": path, "repo_origin": repo, "kind": kind, "title": title,
            "body": body, "doc_status": "published"}
    if fm.get("authored_by"):
        data["authored_by"] = str(fm["authored_by"])
    return data


def _ex_journey(fm: dict, body: str, fields: dict, filename: str) -> dict:
    day = fields.get("day_number")
    if day is None:
        m = re.match(r"WIP_Journey_Day(\d+)_Intermezzo\.md$", filename)
        if m:
            day = float(m.group(1)) + 0.5
        else:
            m = re.match(r"WIP_Journey_Day(\d+(?:\.\d+)?)\.md$", filename)
            if m:
                day = float(m.group(1))
    if day is None:
        raise ValueError("JOURNEY_ENTRY: day_number unresolved (use a WIP_Journey_DayN.md file, or --field day_number=)")
    day = float(day)
    daystr = str(int(day)) if day == int(day) else str(day)
    title = f"Day {daystr}"
    tm = re.search(r"^#[^\n]*?Day\s+\S+:\s*(.+)$", body, re.M)
    if tm:
        title = f"Day {daystr}: {tm.group(1).strip()}"
    # journey_date: a **Date:** header (Month D + a 20xx year) wins; else DAY_ONE+N-1.
    journey_date = (_JOURNEY_DAY_ONE + datetime.timedelta(days=int(day) - 1)).isoformat()
    head = body[:1500]
    dm = re.search(r"\*\*Date:\*\*[^\n]*?\b(" + "|".join(_MONTHS) + r")\b\s+(\d{1,2})", head)
    line = re.search(r"\*\*Date:\*\*([^\n]+)", head)
    year = re.search(r"\b(20\d{2})\b", line.group(1)) if line else None
    if dm and year:
        journey_date = f"{year.group(1)}-{_MONTHS.index(dm.group(1)) + 1:02d}-{int(dm.group(2)):02d}"
    return {"day_number": int(day) if day == int(day) else day, "title": title,
            "body": body, "authored_by": str(fields.get("authored_by") or "FRanC"),
            "journey_date": journey_date, "doc_status": "published"}


EXTRACTORS = {"FIRESIDE": _ex_fireside, "DOCUMENT": _ex_document, "JOURNEY_ENTRY": _ex_journey}


def _parse_fields(field_args: list | None) -> dict:
    out: dict = {}
    for kv in field_args or []:
        if "=" not in kv:
            raise SystemExit(f"ERROR: --field must be k=v (got {kv!r})")
        k, _, v = kv.partition("=")
        out[k.strip()] = _coerce(v)
    return out


def _parse_edges(edge_args: list | None) -> list:
    out = []
    for e in edge_args or []:
        parts = e.split(":")
        if len(parts) != 3:
            raise SystemExit(f"ERROR: --edge must be TYPE:target_type:target_key (got {e!r})")
        out.append({"type": parts[0], "target_type": parts[1], "target_key": _coerce(parts[2])})
    return out


_EDITOR_BACKUP = re.compile(r"(~|\.bak|\.swp|\.orig)$")


def _norm_iso(s: str) -> str:
    """Strip a trailing timezone to the naive YYYY-MM-DDTHH:MM[:SS] the SESSION
    datetime fields expect (mirrors the gateway's normalizeIsoDt)."""
    t = (s or "").strip()
    m = re.match(r"^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?)(?:[Zz]|[+-]\d{2}:?\d{2})?$", t)
    return m.group(1).replace(" ", "T") if m else t


def _session_records(dirpath: str, fields: dict) -> tuple[dict, list]:
    """A reports/<session-id>/ dir → SESSION data + CONTINUES_FROM edge intent.
    session.md frontmatter carries the fields; the *.md siblings bundle into the
    body. Replaces the gateway-side parsing in /sessions/mirror (CASE-482 (A))."""
    names = sorted(n for n in os.listdir(dirpath)
                   if n.endswith(".md") and not _EDITOR_BACKUP.search(n))
    if "session.md" not in names:
        raise ValueError(f"SESSION: {dirpath} has no session.md")
    contents = {n: open(os.path.join(dirpath, n), encoding="utf-8").read() for n in names}
    fm, _ = parse_frontmatter(contents["session.md"])
    session_id = str(fields.get("session_id") or fm.get("session_id") or os.path.basename(dirpath.rstrip("/")))
    role = str(fields.get("role") or fm.get("role") or "")
    if not role:
        m = re.match(r"^([A-Z][A-Z-]+?)-\d{8}", session_id)
        role = m.group(1) if m else ""
    if not role:
        raise ValueError("SESSION: role unresolved (frontmatter role, or a ROLE-YYYYMMDD session_id)")
    started_at = str(fm.get("started_at") or "")
    if not started_at:
        m = re.search(r"(\d{8})-(\d{4,6})$", session_id)
        if m:
            d, t = m.group(1), m.group(2).ljust(6, "0")
            started_at = f"{d[:4]}-{d[4:6]}-{d[6:8]}T{t[:2]}:{t[2:4]}:{t[4:6]}"
    ordered = ["session.md"] + [n for n in names if n != "session.md"]
    body = "\n\n".join(f"## {n}\n\n{contents[n]}" for n in ordered)
    data = {"session_id": session_id, "role": role, "status": str(fm.get("status") or "active"),
            "started_at": _norm_iso(started_at), "body": body}
    if fm.get("continues_from"):
        data["continues_from"] = str(fm["continues_from"]).strip()
    if fm.get("ended_at"):
        data["ended_at"] = _norm_iso(str(fm["ended_at"]))
    edges = []
    if data.get("continues_from"):
        edges.append({"type": "CONTINUES_FROM", "target_type": "SESSION", "target_key": data["continues_from"]})
    return data, edges


# --- YAC_MEMORY source: a YAC's local memory/ dir → one record per *.md --------
# (CASE-507) Each ~/.claude/projects/<proj>/memory/<stem>.md is a YAC_MEMORY doc,
# natural-upserted by (owner, mem_key=stem). Unlike SESSION (a dir → ONE bundled
# doc), a memory dir → MANY docs. MEMORY.md is the index, not a memory — skipped.
_MEMORY_SKIP = {"MEMORY.md"}
_MEMORY_TYPES = ("user", "feedback", "project", "reference")


def _unquote(s: object) -> str:
    """Strip a single pair of matched surrounding quotes (frontmatter `name`/
    `description` are sometimes quoted; parse_frontmatter keeps them verbatim)."""
    t = str(s).strip()
    if len(t) >= 2 and t[0] == t[-1] and t[0] in ("'", '"'):
        return t[1:-1].strip()
    return t


def _read_local(rel: str) -> str | None:
    """Read a repo-local file (e.g. .claude/.session-role) from CLAUDE_PROJECT_DIR
    or cwd — used to resolve the memory owner/session when not passed via --field."""
    for base in (os.environ.get("CLAUDE_PROJECT_DIR"), os.getcwd()):
        if base and os.path.isfile(os.path.join(base, rel)):
            return open(os.path.join(base, rel), encoding="utf-8").read().strip()
    return None


def _memory_record(fm: dict, body: str, filename: str, owner: str,
                   repo: str | None) -> dict:
    """Map one memory/*.md to a YAC_MEMORY record. parse_frontmatter flattens the
    nested `metadata:` block, so metadata.type / metadata.originSessionId surface
    as top-level `type` / `originSessionId` — normalizing the two known shapes."""
    mem_key = filename[:-3] if filename.endswith(".md") else filename
    title = _unquote(fm.get("name") or mem_key)
    description = _unquote(fm.get("description") or "")
    if not description:
        raise ValueError("description unresolved (frontmatter `description`)")
    mtype = _unquote(fm.get("type") or "").lower()
    if mtype not in _MEMORY_TYPES:
        raise ValueError(f"memory_type {mtype!r} not in {'|'.join(_MEMORY_TYPES)} "
                         "(frontmatter `type` or `metadata.type`)")
    if not body.strip():
        raise ValueError("body is empty")
    data: dict = {"owner": owner, "mem_key": mem_key, "title": title,
                  "description": description, "body": body, "memory_type": mtype}
    origin = fm.get("originSessionId")
    if origin:
        data["origin_session"] = _unquote(origin)
    # The mirroring session id is deliberately NOT stored in `data`. `data` is
    # content: any change to it versions the document, and the session id
    # changes every session, so stamping it here created a new version of every
    # memory on every rollover even when the body was byte-identical. Authorship
    # lives in `origin_session` above, which is stable across mirrors. "Which
    # session last mirrored" is caller-context with no content meaning. (CASE-682)
    if repo:
        data["repo"] = str(repo)
    return data


def cmd_memory(args: argparse.Namespace) -> int:
    """kb-write.py YAC_MEMORY <dir|file.md> — upsert each memory file as its own
    YAC_MEMORY doc (CASE-507). owner resolves from --field owner= or the repo's
    .claude/.session-role. Skips MEMORY.md and editor backups. Idempotent:
    natural-upsert by (owner, mem_key), and the record carries no mirror-time
    session id, so re-pushing an unchanged file is a true no-op (→ 'unchanged'),
    not a fresh version."""
    fields = _parse_fields(args.field)
    owner = str(fields.get("owner") or _read_local(".claude/.session-role") or "").strip()
    if not owner:
        print("ERROR: YAC_MEMORY owner unresolved — pass --field owner=<ROLE> or run "
              "from a repo with .claude/.session-role", file=sys.stderr)
        return 2
    repo = fields.get("repo")
    src = args.file
    if not src or src == "-":
        print("ERROR: provide a memory dir or a single memory .md file", file=sys.stderr)
        return 2
    if os.path.isdir(src):
        paths = [os.path.join(src, n) for n in sorted(os.listdir(src))
                 if n.endswith(".md") and n not in _MEMORY_SKIP and not _EDITOR_BACKUP.search(n)]
    elif os.path.isfile(src):
        paths = [src]
    else:
        # No memory dir/file (a repo with no memory yet) — not an error; the
        # session-end fold-in calls this unconditionally, so it must no-op cleanly.
        print(f"YAC_MEMORY: no memory dir/file at {src} — nothing to mirror", file=sys.stderr)
        return 0
    if not paths:
        print(f"YAC_MEMORY: no memory files in {src}", file=sys.stderr)
        # A folder whose last memory was deleted still has to retire it, so an
        # empty directory carries on to the default check against its record. An
        # explicit --retire on an empty folder is far likelier a wrong path than a
        # wish to retire every memory the owner has, so it is refused.
        if not os.path.isdir(src) or args.no_retire:
            return 0
        if args.retire:
            print("ERROR: --retire with an empty directory would retire all of the owner's "
                  "memories; refusing", file=sys.stderr)
            return 2
    edges = _parse_edges(args.edge)
    md = json.loads(args.metadata) if args.metadata else None
    counts: dict = {}
    rc = 0
    for p in paths:
        fn = os.path.basename(p)
        if fn in _MEMORY_SKIP:
            continue
        fm, body = parse_frontmatter(open(p, encoding="utf-8").read())
        try:
            data = _memory_record(fm, body, fn, owner, repo)
        except ValueError as e:
            print(f"ERROR: skipped {fn} — {e}", file=sys.stderr)
            counts["error"] = counts.get("error", 0) + 1
            rc = rc or 1
            continue
        req: dict = {"data": data}
        if PROJECT:
            req["project"] = PROJECT
        if edges:
            req["edges"] = edges
        if md:
            req["metadata"] = md
        try:
            result = gw_post("/write/YAC_MEMORY", req)
        except RuntimeError as e:
            print(f"[gateway] {fn}: {e}", file=sys.stderr)
            counts["error"] = counts.get("error", 0) + 1
            rc = 2
            continue
        status = result.get("result", "?")
        counts[status] = counts.get(status, 0) + 1
        if args.format == "json":
            sys.stdout.write(json.dumps(result) + "\n")
        else:
            sys.stdout.write(f"  {status:9} {data['mem_key']} ({result.get('document_id', '')})\n")
    if os.path.isdir(src) and not args.no_retire:
        # Every file in the directory counts as present, including one that failed
        # to parse above: only a file that is gone retires its record.
        present = {os.path.basename(p)[:-3] for p in paths}
        if args.retire:
            # Explicit whole-owner cleanup: everything of the owner's that this
            # folder lacks. Only for an owner whose folder is its only one.
            retired = _retire_memories(owner, lambda k: k not in present)
            # This folder's own record starts here, so later default runs retire
            # what it drops.
            if rc != 2:
                _record_mirrored_keys(src, owner, present)
        elif rc == 2:
            # A write failed in transit: leave the folder record alone so the
            # deletions it would reveal are still there next run.
            retired = 0
        else:
            # Default: retire only what THIS folder mirrored last time and has
            # since dropped. A role mirrored from several folders (BE-YAC runs four
            # parallel clones) cannot retire another folder's memories this way,
            # which retiring by absence did.
            before = _mirrored_keys(src, owner)
            gone = (before - present) if before is not None else set()
            retired = _retire_memories(owner, lambda k: k in gone) if gone else 0
            _record_mirrored_keys(src, owner, present)
        if retired:
            counts["retired"] = retired
    summ = ", ".join(f"{k}={v}" for k, v in sorted(counts.items())) or "nothing"
    sys.stderr.write(f"YAC_MEMORY [{owner}]: {len(paths)} file(s) — {summ}\n")
    return rc


# The keys a memory folder mirrored last time, per instance, namespace and owner,
# kept in the folder itself (the mirror reads only *.md, so it is never taken for
# a memory). It is what lets the default mirror tell "this folder deleted it" from
# "another folder of the same role has it". CASE-906.
_MIRROR_RECORD = ".kb-mirrored.json"


def _mirror_record_key(owner: str) -> str:
    name, url, _key = targets()[0]
    return f"{url}|{NAMESPACE}|{owner}"


def _mirrored_keys(folder: str, owner: str) -> set | None:
    """The keys this folder mirrored for owner last time, or None on its first run."""
    try:
        with open(os.path.join(folder, _MIRROR_RECORD), encoding="utf-8") as f:
            keys = json.load(f).get(_mirror_record_key(owner))
    except (OSError, ValueError):
        return None
    return set(keys) if isinstance(keys, list) else None


def _record_mirrored_keys(folder: str, owner: str, keys: set) -> None:
    path = os.path.join(folder, _MIRROR_RECORD)
    try:
        with open(path, encoding="utf-8") as f:
            rec = json.load(f)
        if not isinstance(rec, dict):
            rec = {}
    except (OSError, ValueError):
        rec = {}
    rec[_mirror_record_key(owner)] = sorted(keys)
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(rec, f, indent=1)
        os.replace(tmp, path)
    except OSError as e:
        print(f"YAC_MEMORY: could not update {path}: {e}", file=sys.stderr)


def _retire_memories(owner: str, should_retire) -> int:
    """Mark the owner's live YAC_MEMORY records whose mem_key satisfies
    should_retire as doc_status=deprecated (CASE-906). The caller decides which:
    by default the keys this folder mirrored last time and no longer has; with
    --retire, everything the folder lacks. Records stay as history; the project brief leaves
    retired ones out, and a file that comes back is re-written without the field,
    which makes it live again.

    Records are grouped by owner, not by folder (no memory records its repo), which
    is why --retire is only for an owner with a single memory folder; the default
    predicate (this folder's own dropped keys) is safe with several.

    Retires by re-submitting the record's own data plus doc_status, an upsert by
    its identity (owner, mem_key) that lands on the latest template version. Not
    a PATCH: a patch validates against the version the document is pinned to,
    and records written before doc_status existed are pinned to a version that
    does not declare it (refused as an unknown field). Returns how many records
    were retired."""
    stale: list = []
    page = 1
    while True:
        q = urllib.parse.urlencode({"owner": owner, "page": page, "page_size": 100})
        try:
            payload = gw_get(f"/read/YAC_MEMORY?{q}") or {}
        except RuntimeError as e:
            print(f"YAC_MEMORY: could not list {owner}'s records, nothing retired: {e}", file=sys.stderr)
            return 0
        for it in payload.get("items") or []:
            d = it.get("data") or {}
            if should_retire(d.get("mem_key")) and d.get("doc_status") != "deprecated":
                stale.append((d, it.get("document_id")))
        if page >= (payload.get("pages") or 1):
            break
        page += 1
    retired = 0
    for data, doc_id in stale:
        mem_key = data.get("mem_key")
        try:
            gw_post("/write/YAC_MEMORY", {"data": {**data, "doc_status": "deprecated"}})
        except RuntimeError as e:
            # Typically an instance whose YAC_MEMORY has no doc_status field yet:
            # every patch would fail the same way, so stop at the first.
            print(f"YAC_MEMORY: could not retire {mem_key}, stopping retirement: {e}", file=sys.stderr)
            break
        retired += 1
        sys.stdout.write(f"  retired   {mem_key} ({doc_id})\n")
    return retired


def build_records(type_: str, args: argparse.Namespace) -> tuple[dict, list]:
    """Produce (data, edges) for a write. A per-type extractor maps the source to
    fields (validating); --field overrides win; edges come from --edge plus the
    continues_from / responds_to frontmatter conventions."""
    fields = _parse_fields(args.field)
    edges = _parse_edges(args.edge)
    # A directory source = a session report dir → SESSION (only SESSION bundles a
    # dir). A SESSION *file* arg pointing at session.md resolves to its parent dir
    # so the harness's file-path convention (`reports/<id>/session.md`, used by
    # /wip-wake, /wip-setup, /wip-report) routes through _session_records too —
    # otherwise a frontmatter-only session.md hits the generic path with an empty
    # body and the gateway rejects "Field 'body' is required" (CASE-503).
    src = args.file
    if src and src != "-":
        sess_dir = None
        if os.path.isdir(src):
            if type_ != "SESSION":
                raise SystemExit(f"ERROR: a directory source is only valid for SESSION (got {type_})")
            sess_dir = src
        elif type_ == "SESSION" and os.path.basename(src) == "session.md":
            sess_dir = os.path.dirname(src) or "."
        if sess_dir is not None:
            data, dedges = _session_records(sess_dir, fields)
            data.update(fields)
            return data, edges + dedges
    if args.json is not None:
        data = json.loads(args.json)
        if not isinstance(data, dict):
            raise SystemExit("ERROR: --json must be a JSON object")
        data.update(fields)
        return data, edges
    if args.file is None:
        raise SystemExit("ERROR: provide a file (or '-'), or --json")
    text = sys.stdin.read() if args.file == "-" else open(args.file, encoding="utf-8").read()
    fm, body = parse_frontmatter(text)
    filename = "" if args.file == "-" else os.path.basename(args.file)
    extractor = EXTRACTORS.get(type_)
    if extractor:
        data = extractor(fm, body, fields, filename)
    else:
        data = dict(fm)
        if body and "body" not in data:
            data["body"] = body
    data.update(fields)  # explicit --field always wins
    # A DOCUMENT copy records the commit it was taken from; stdin has no file to ask.
    if type_ == "DOCUMENT" and not data.get("synced_from_sha"):
        if args.file == "-":
            raise SystemExit("ERROR: DOCUMENT from stdin has no file to read a revision from — "
                             "pass --field synced_from_sha=<commit>")
        data["synced_from_sha"] = document_revision(args.file)
    if fm.get("continues_from"):
        edges.append({"type": "CONTINUES_FROM", "target_type": "SESSION", "target_key": str(fm["continues_from"]).strip()})
    if fm.get("responds_to"):
        edges.append({"type": "RESPONDS_TO", "target_type": "CASE_RECORD", "target_key": fm["responds_to"]})
    return data, edges


def _post_write(type_: str, data: dict, edges: list, metadata: dict | None, fmt: str) -> int:
    """The single write call: { data, edges?, metadata?, project? } → POST /write/:type.
    `project` (kb.json / KB_PROJECT) lets the gateway tag the document with `app`
    when its type has that field and the document names none."""
    body: dict = {"data": data}
    if PROJECT:
        body["project"] = PROJECT
    if edges:
        body["edges"] = edges
    if metadata:
        body["metadata"] = metadata
    result = gw_post(f"/write/{type_}", body)
    if fmt == "json":
        sys.stdout.write(json.dumps(result, indent=2) + "\n")
    else:
        syn = result.get("synonym")
        tag = f" {syn}" if syn else ""
        eg = result.get("edges") or []
        egtxt = "  edges: " + ", ".join(f"{e['type']}→{e['target_key']}={e['status']}" for e in eg) if eg else ""
        sys.stdout.write(f"{result.get('result', '?')}{tag} ({result.get('document_id', '')}){egtxt}\n")
    # CASE-630: the doc write succeeded, but a failed edge intent must not look
    # like success (exit 0) or transport failure (exit 2). Exit 3 = "doc written,
    # >=1 edge rejected — retry the edge via: kb-write.py EDGE <TYPE> <src> <tgt>".
    # (target_not_found stays exit 0: the loaders' converge-on-rewrite semantics.)
    # A link whose target is not in this namespace is written without the edge
    # and stays exit 0 (a loader's link resolves once the target is written), but
    # never silently: corpora are walled off, so a target in another corpus can
    # never be linked, and the writer has to see that the link is missing.
    asked = {(x.get("type"), str(x.get("target_key"))): x.get("target_type") for x in edges}
    for e in (result.get("edges") or []):
        if e.get("status") == "target_not_found":
            ttype = e.get("target_type") or asked.get((e.get("type"), str(e.get("target_key")))) or "target"
            print(f"WARNING: not linked — {e.get('type')}→{e.get('target_key')}: no such "
                  f"{ttype} in namespace {NAMESPACE}. A document in "
                  f"another corpus cannot be linked.", file=sys.stderr)
    failed = [e for e in (result.get("edges") or []) if e.get("status") == "error"]
    if failed:
        for e in failed:
            print(f"WARNING: edge {e.get('type')}→{e.get('target_key')} rejected: {e.get('error')}", file=sys.stderr)
        print("Doc persisted; retry ONLY the edge: kb-write.py EDGE <TYPE> <source> <target>", file=sys.stderr)
        return 3
    return 0


# --- GIT_STATS_SNAPSHOT source: computed from git, not a file ------------------
# Git lives on this machine, so computing the per-day stats is this type's
# "extractor"; the WRITE still goes through the one path (_post_write). This is
# why there is no separate stats writer — git-stats is just another type the one
# client handles (CASE-482 (A)).
REPOS: dict[str, object] = {
    "World-in-a-Pie": DEV_ROOT / "World-in-a-Pie",
    "FR-YAC":         DEV_ROOT / "FR-YAC",
    "KB":             DEV_ROOT / "WIP-KB",
    "ClinTrial":      DEV_ROOT / "WIP-ClinTrial",
    "DnD":            DEV_ROOT / "WIP-DnD",
    "AuthorAssist":   DEV_ROOT / "WIP-AA",
    "Song":           DEV_ROOT / "WIP-Song",
    "Validator":      DEV_ROOT / "WIP-VAL",
    "ReactConsole":   DEV_ROOT / "WIP-ReactConsole",
}


def _gather_git_stats(repo_path, day: datetime.date) -> dict | None:
    """Per-day commit/line/file/contributor counts for one repo. None if not a
    git repo; zero-filled if the repo exists but had no commits that day."""
    if not (repo_path / ".git").exists():
        return None
    since = f"{day.isoformat()} 00:00:00"  # explicit time — git's bare date is "now-of-day"
    until = f"{(day + datetime.timedelta(days=1)).isoformat()} 00:00:00"
    out = subprocess.run(["git", "log", f"--since={since}", f"--until={until}",
                          "--shortstat", "--no-merges", "--pretty=format:%H"],
                         cwd=repo_path, capture_output=True, text=True, check=False)
    if out.returncode != 0:
        return {"commits": 0, "lines_added": 0, "lines_removed": 0, "files_changed": 0, "contributors": 0}
    commits = added = removed = files = 0
    for line in out.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        if len(line) == 40 and all(c in "0123456789abcdef" for c in line):
            commits += 1
            continue
        for tok in line.split(","):
            parts = tok.strip().split()
            if not parts:
                continue
            try:
                n = int(parts[0])
            except ValueError:
                continue
            if "file" in tok:
                files += n
            elif "insertion" in tok:
                added += n
            elif "deletion" in tok:
                removed += n
    sl = subprocess.run(["git", "shortlog", "-sn", f"--since={since}", f"--until={until}", "--no-merges", "HEAD"],
                        cwd=repo_path, capture_output=True, text=True, check=False)
    contributors = len([ln for ln in sl.stdout.splitlines() if ln.strip()]) if sl.returncode == 0 else 0
    return {"commits": commits, "lines_added": added, "lines_removed": removed,
            "files_changed": files, "contributors": contributors}


def cmd_gitstats(args: argparse.Namespace) -> int:
    """Compute git stats and write each (repo, date) snapshot through the one
    write path. --git-repo <name|all>, --git-date YYYY-MM-DD, --git-backfill N."""
    if args.git_list_repos:
        for name, path in REPOS.items():
            print(f"  {'✓' if (path / '.git').exists() else '✗'} {name:18}  {path}")
        return 0
    if args.git_repo and args.git_repo != "all" and args.git_repo not in REPOS:
        print(f"ERROR: unknown repo {args.git_repo!r}. Known: {', '.join(REPOS)}", file=sys.stderr)
        return 2
    repos = list(REPOS.items()) if (args.git_repo in (None, "all")) else [(args.git_repo, REPOS[args.git_repo])]
    if args.git_backfill:
        today = datetime.date.today()
        dates = [today - datetime.timedelta(days=i) for i in range(args.git_backfill)]
    elif args.git_date:
        try:
            dates = [datetime.date.fromisoformat(args.git_date)]
        except ValueError:
            print(f"ERROR: --git-date must be YYYY-MM-DD (got {args.git_date!r})", file=sys.stderr)
            return 2
    else:
        dates = [datetime.date.today()]
    failures = 0
    for d in dates:
        ds = d.isoformat()
        for name, path in repos:
            s = _gather_git_stats(path, d)
            if s is None:
                print(f"[skip] {name}: not a git repo at {path}", file=sys.stderr)
                continue
            data = {"repo": name, "snapshot_date": ds, **s,
                    "title": f"{name} — {ds}", "authored_by": "FRanC", "doc_status": "published",
                    "root": False, "tags": ["git-stats", f"repo-{name}", f"date-{ds}"]}
            try:
                _post_write("GIT_STATS_SNAPSHOT", data, [], {"loader": "kb-client"}, args.format)
            except RuntimeError as e:
                print(f"[gateway] {name} {ds}: {e}", file=sys.stderr)
                failures += 1
    return 0 if failures == 0 else 2


def cmd_list(fmt: str, namespace: str | None = None) -> int:
    # Unscoped, /types spans every namespace (corpus + library). An explicit
    # --namespace narrows it deliberately; the transport no longer narrows it by
    # accident (CASE-701).
    path = f"/types?namespace={urllib.parse.quote(namespace)}" if namespace else "/types"
    payload = gw_get(path) or {}
    types = payload.get("types") or []
    if fmt == "json":
        sys.stdout.write(json.dumps(types, indent=2) + "\n")
        return 0
    out = ["| Type | Namespace | Write mode | Synonym | Identity fields |", "|---|---|---|---|---|"]
    for t in types:
        out.append(
            f"| {t.get('type')} | {t.get('namespace') or ''} | {t.get('write_mode')} | "
            f"{t.get('synonym_prefix') or ''} | "
            f"{', '.join(t.get('identity_fields') or [])} |"
        )
    sys.stdout.write("\n".join(out) + "\n")
    return 0


# Which session wrote a case record or response is a mechanical fact, so the
# client fills it from the repo's session sentinel instead of trusting a value an
# agent typed: a typed value has arrived as the literal text of the command meant
# to produce it. A value the agent did type must at least have a session ID's
# shape — <ROLE>-YYYYMMDD-HHMMSS, or HHMM in sessions from before seconds
# precision; roles are mixed-case (FRanC). Values passed with --field are
# explicit (imports writing on behalf of another session) and win unchecked.
ATTRIBUTION_FIELDS = {"CASE_RECORD": ("filed_by", "authored_by"), "CASE_RESPONSE": ("author",)}
SESSION_ID_RE = re.compile(r"[A-Za-z][A-Za-z0-9-]*-[0-9]{8}-[0-9]{4}([0-9]{2})?")
SESSION_SENTINEL = ".claude/.session-id"


def fill_attribution(type_: str, data: dict, explicit: set[str]) -> None:
    """Fill or check the session attribution of a CASE_RECORD / CASE_RESPONSE in
    place. Raises ValueError (a client-side rejection) for a value that is not a
    session ID, or when a field is missing and there is no sentinel to fill it."""
    for field in ATTRIBUTION_FIELDS.get(type_, ()):
        if field in explicit:
            continue
        value = data.get(field)
        value = value.strip() if isinstance(value, str) else value
        if value in (None, ""):
            sid = _read_local(SESSION_SENTINEL)
            if not sid or not SESSION_ID_RE.fullmatch(sid):
                raise ValueError(
                    f"{field} is not set and {SESSION_SENTINEL} holds no session ID — "
                    f"run /wip-setup (new session) or /wip-wake (continuation) first")
            data[field] = sid
        elif not (isinstance(value, str) and SESSION_ID_RE.fullmatch(value)):
            raise ValueError(
                f"{field}: {value!r} is not a session ID — omit {field}; the client fills "
                f"it from {SESSION_SENTINEL}")


# A commit-shaped token: 7-40 lowercase hex chars standing alone. Hyphens and
# alphanumerics on either side disqualify it, so UUID segments never match.
_HASH_RE = re.compile(r"(?<![0-9A-Za-z-])[0-9a-f]{7,40}(?![0-9A-Za-z-])")


def _git(repo: str, *argv: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", repo, *argv], capture_output=True, text=True)


def document_revision(path: str) -> str:
    """The commit a DOCUMENT copy is taken from, recorded as `synced_from_sha`.

    A copy without its revision cannot be compared with its source: nobody can tell
    which commit it reflects, so drift stays invisible until someone diffs every
    copy by hand (CASE-1643: 0 of 107 copies carried one). HEAD describes the copy
    only when the file is tracked and unchanged against it, and only a commit on a
    remote branch is one another reader can check out. Anything else is refused,
    with the explicit `--field synced_from_sha=<commit>` as the way past it.
    """
    full = os.path.abspath(path)
    repo = os.path.dirname(full)
    how = "pass --field synced_from_sha=<commit> to name the revision yourself"
    if _git(repo, "rev-parse", "--is-inside-work-tree").returncode != 0:
        raise SystemExit(f"ERROR: DOCUMENT: {path} is not in a git checkout, so its revision is unknown — {how}")
    if _git(repo, "ls-files", "--error-unmatch", "--", full).returncode != 0:
        raise SystemExit(f"ERROR: DOCUMENT: {path} is not tracked by git — commit it first, or {how}")
    if _git(repo, "status", "--porcelain", "--", full).stdout.strip():
        raise SystemExit(f"ERROR: DOCUMENT: {path} has uncommitted changes, so HEAD does not describe "
                         f"what would be stored — commit and push it first, or {how}")
    sha = _git(repo, "rev-parse", "HEAD").stdout.strip()
    if not _git(repo, "branch", "-r", "--contains", sha).stdout.strip():
        raise SystemExit(f"ERROR: DOCUMENT: HEAD ({sha[:12]}) is on no remote branch, so no other reader "
                         f"can check out the revision this copy records — push first, or {how}")
    return sha


def check_implement_hashes(body: str, repo: str) -> list[str]:
    """The commit hashes an implement response cites must exist on the shared
    branch: a reader follows them to find the fix. A hash taken from a local
    branch before the push goes dead when the branch is rebased onto a moved
    remote, yet still resolves in the author's clone, so the check is "resolves
    here AND is contained in a remote-tracking branch". Returns the hashes that
    fail it; every weaker signal (a token that is not a commit here, no hash at
    all, no git repo, no remote) is only reported on stderr."""
    if _git(repo, "rev-parse", "--is-inside-work-tree").returncode != 0:
        print(f"note: {repo} is not a git repository — cited commit hashes not checked", file=sys.stderr)
        return []
    # A token with both digits and a-f letters is taken as a hash. One of only
    # digits (a date, a count) or only letters (a word like "decade") is taken as
    # a hash only when it resolves to a commit here: about 2% of 8-character
    # short hashes are all digits, and those must count too.
    def is_commit(t: str) -> bool:
        return _git(repo, "rev-parse", "--verify", "--quiet", f"{t}^{{commit}}").returncode == 0
    tokens = [t for t in dict.fromkeys(_HASH_RE.findall(body or ""))
              if (re.search(r"[0-9]", t) and re.search(r"[a-f]", t)) or is_commit(t)]
    if not tokens:
        print("WARNING: this implement response cites no commit hash — readers will have to "
              "search the log for the fix", file=sys.stderr)
        return []
    has_remote = bool(_git(repo, "remote").stdout.strip())
    unpushed = []
    for h in tokens:
        if _git(repo, "rev-parse", "--verify", "--quiet", f"{h}^{{commit}}").returncode != 0:
            print(f"WARNING: {h} is not a commit in {repo} (another repository? then pass "
                  f"--hash-repo PATH)", file=sys.stderr)
            continue
        if not has_remote:
            print(f"WARNING: {repo} has no remote — cannot confirm {h} is on a shared branch",
                  file=sys.stderr)
            continue
        if not _git(repo, "branch", "-r", "--contains", h).stdout.strip():
            unpushed.append(h)
    return unpushed


# A response names the files its fix would change or read in a `## Files in scope`
# section, one line per path, marked `change` or `read` (the playbook's respond
# template). A scheduler deciding whether two cases may run in parallel compares
# those lists, and branching on parsed markdown would make the body a schema, so
# the client copies the list into two data fields at write time. The body stays
# the single source: the fields are derived from it on every write and cannot
# drift from it.
FILES_SECTION = "Files in scope"
FILES_FIELDS = ("files_change", "files_read")
_SECTION_RE = re.compile(r"^##\s+(.+?)\s*#*\s*$")
_BULLET_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+(.*)$")
_KIND_RE = re.compile(r"^[\s*_`(]*(change|changes|changed|read|reads)\b", re.I)
# Between the paths and the kind: an em or en dash, a spaced hyphen, or a colon.
_SEP_RE = re.compile(r"\s+[—–-]\s+|:\s+|\s+[—–]")


def parse_files_in_scope(body: str) -> tuple[dict, list[str]] | None:
    """The `## Files in scope` section of a response body, as
    ({"files_change": [...], "files_read": [...]}, unparsed lines), or None when
    the body has no such section. A bullet line names one or more paths (each in
    backticks, or a single bare path) and then, after a dash or colon, `change` or
    `read`. A path marked both ways is listed under change only. Bullet lines the
    rule cannot read come back as the second element, so the writer can be told;
    prose lines in the section (a note on a shared contract) are not bullets and
    are left alone."""
    lines = (body or "").splitlines()
    start = None
    for i, ln in enumerate(lines):
        m = _SECTION_RE.match(ln)
        if m and m.group(1).strip().rstrip(":").lower() == FILES_SECTION.lower():
            start = i + 1
            break
    if start is None:
        return None
    change: list[str] = []
    read: list[str] = []
    bad: list[str] = []
    in_fence = False
    for ln in lines[start:]:
        if ln.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        if re.match(r"^#{1,2}\s", ln):
            break
        b = _BULLET_RE.match(ln)
        if not b:
            continue
        text = b.group(1).strip()
        sep = _SEP_RE.search(text)
        head, tail = (text[:sep.start()], text[sep.end():]) if sep else (text, "")
        kind = _KIND_RE.match(tail)
        paths = re.findall(r"`([^`\s]+)`", head)
        if not paths:
            bare = head.strip().strip("*_")
            paths = [bare] if bare and not re.search(r"\s", bare) else []
        if not kind or not paths:
            bad.append(text)
            continue
        dest = change if kind.group(1).lower().startswith("change") else read
        for p in paths:
            if p not in dest:
                dest.append(p)
    read = [p for p in read if p not in change]
    return {"files_change": change, "files_read": read}, bad


_TYPES_CACHE: dict = {}


def _type_fields(type_: str) -> set[str] | None:
    """The field names the configured namespace's template for TYPE declares, or
    None when the gateway does not say (a gateway older than the field list, or
    the type is not there). WIP refuses a field its template lacks, and a field a
    migration adds reaches each namespace at its own time, so a derived field is
    sent only where this answers that it exists. Asked once per run."""
    if "payload" not in _TYPES_CACHE:
        try:
            _TYPES_CACHE["payload"] = gw_get(f"/types?namespace={urllib.parse.quote(NAMESPACE)}") or {}
        except RuntimeError:
            return None
    payload = _TYPES_CACHE["payload"]
    for t in payload.get("types") or []:
        if t.get("type") == type_ and isinstance(t.get("fields"), list):
            return set(t["fields"])
    return None


def derive_response_files(type_: str, data: dict, explicit: set[str]) -> None:
    """Fill files_change / files_read on a CASE_RESPONSE from its body's
    `## Files in scope` section. A respond without the section draws a warning
    (never a refusal: the section is the playbook's, and a response is still worth
    posting without it). Values the writer set itself win."""
    if type_ != "CASE_RESPONSE":
        return
    kind = str(data.get("response_kind") or "")
    parsed = parse_files_in_scope(str(data.get("body") or ""))
    if parsed is None:
        if kind == "respond":
            print(f"WARNING: this respond has no '## {FILES_SECTION}' section — a scheduler "
                  f"cannot tell which files the fix touches (see the respond template in the "
                  f"playbook)", file=sys.stderr)
        return
    files, bad = parsed
    for ln in bad:
        print(f"WARNING: '## {FILES_SECTION}' line not read (want `path` — change|read): {ln}",
              file=sys.stderr)
    if not files["files_change"] and not files["files_read"]:
        print(f"WARNING: '## {FILES_SECTION}' names no file", file=sys.stderr)
        return
    if any(f in data or f in explicit for f in FILES_FIELDS):
        return
    declared = _type_fields(type_)
    if declared is None or not set(FILES_FIELDS) <= declared:
        print(f"note: CASE_RESPONSE in namespace {NAMESPACE} has no files_change/files_read "
              f"fields yet — the file list stays in the body only", file=sys.stderr)
        return
    data.update(files)


# A response may end with a `## Questions` section: questions put to the project
# owner instead of being recommended outright. The KB lists the cases whose
# questions wait for an answer, which needs the count as data, not as markdown a
# reader parses; the client derives it here, as it does the file list.
QUESTIONS_SECTION = "Questions"
QUESTIONS_FIELD = "questions"
_TOP_ITEM_RE = re.compile(r"^(?:\d+[.)]|[-*+])\s+\S")


def parse_questions(body: str) -> int | None:
    """How many questions a response's `## Questions` section asks, or None when it
    has no such section. Each top-level list item is a question; an indented item
    is an option under one. A section of prose with no list asks one. An empty
    section asks none."""
    lines = (body or "").splitlines()
    start = None
    for i, ln in enumerate(lines):
        m = _SECTION_RE.match(ln)
        if m and m.group(1).strip().rstrip(":").lower() == QUESTIONS_SECTION.lower():
            start = i + 1
            break
    if start is None:
        return None
    items = 0
    text = False
    in_fence = False
    for ln in lines[start:]:
        if ln.lstrip().startswith("```"):
            in_fence = not in_fence
            text = True
            continue
        if in_fence:
            continue
        if re.match(r"^#{1,2}\s", ln):
            break
        if _TOP_ITEM_RE.match(ln):
            items += 1
        elif ln.strip():
            text = True
    return items if items else (1 if text else 0)


# A response written in the browser is a person's by its author (an email, or
# WEB-UI). An answer the owner gives in a chat, or types in a terminal, is written
# by a session, so the response says so itself: owner_answer. Its waiting cases
# count it as the owner's answer; the author stays the session that wrote it.
OWNER_ANSWER_FIELD = "owner_answer"


def apply_owner_answer(type_: str, data: dict, owner_answer: bool) -> str | None:
    """Set owner_answer on a CASE_RESPONSE marked --owner-answer, or say why not.
    Refused, not warned, where the template lacks the field: an answer that is
    written but never counts as one is the failure the mark exists to prevent."""
    if not owner_answer and OWNER_ANSWER_FIELD not in data:
        return None
    if type_ != "CASE_RESPONSE":
        return f"--owner-answer applies to CASE_RESPONSE only, not {type_}"
    declared = _type_fields(type_)
    if declared is None or OWNER_ANSWER_FIELD not in declared:
        return (f"CASE_RESPONSE in namespace {NAMESPACE} has no {OWNER_ANSWER_FIELD} field yet, "
                f"so this answer would not count as the owner's. Answer from the case page, "
                f"or wait for the namespace's migration. Nothing was written.")
    if owner_answer:
        data[OWNER_ANSWER_FIELD] = True
    return None


def derive_response_questions(type_: str, data: dict, explicit: set[str]) -> None:
    """Fill `questions` on a CASE_RESPONSE from its body's `## Questions` section,
    where the namespace's template has the field. A value the writer set wins."""
    if type_ != "CASE_RESPONSE" or QUESTIONS_FIELD in data or QUESTIONS_FIELD in explicit:
        return
    n = parse_questions(str(data.get("body") or ""))
    if not n:
        return
    declared = _type_fields(type_)
    if declared is None or QUESTIONS_FIELD not in declared:
        print(f"note: CASE_RESPONSE in namespace {NAMESPACE} has no questions field yet — "
              f"the questions are not listed as waiting for an answer", file=sys.stderr)
        return
    data[QUESTIONS_FIELD] = n


# Types whose data.case_number names a case. A writer may spell it as the KB prints
# it (CASE-1179); the template field is an integer.
_CASE_NUMBER_TYPES = {"CASE_RECORD", "CASE_RESPONSE"}


def normalise_case_refs(type_: str, data: dict, edges: list) -> None:
    """Turn every case handle a writer typed (CASE-1179, #1179, "1179") into the
    integer the KB stores: data.case_number of a case or case response, and the
    target key of an edge to a CASE_RECORD (case_number is its identity field, and
    the gateway matches it by value). Raises ValueError on a value that names no
    case."""
    if type_ in _CASE_NUMBER_TYPES and data.get("case_number") not in (None, ""):
        data["case_number"] = parse_case_number(data["case_number"])
    for e in edges:
        if e.get("target_type") == "CASE_RECORD" and e.get("target_key") not in (None, ""):
            e["target_key"] = parse_case_number(e["target_key"])


def normalise_case_match(match: dict) -> None:
    """--match case_number=CASE-1179 locates the same case as case_number=1179."""
    if match.get("case_number") not in (None, ""):
        match["case_number"] = parse_case_number(match["case_number"])


def cmd_write(type_: str, args: argparse.Namespace) -> int:
    try:
        data, edges = build_records(type_, args)
        normalise_case_refs(type_, data, edges)
    except ValueError as e:
        print(f"ERROR: rejected — {e}", file=sys.stderr)  # client-side validation
        return 1
    if not data:
        print("ERROR: empty data — nothing to write", file=sys.stderr)
        return 2
    explicit = {kv.split("=", 1)[0].strip() for kv in (args.field or []) if "=" in kv}
    try:
        fill_attribution(type_, data, explicit)
    except ValueError as e:
        print(f"ERROR: rejected — {e}", file=sys.stderr)
        return 1
    derive_response_files(type_, data, explicit)
    derive_response_questions(type_, data, explicit)
    refusal = apply_owner_answer(type_, data, bool(getattr(args, "owner_answer", False)))
    if refusal:
        print(f"ERROR: rejected — {refusal}", file=sys.stderr)
        return 1
    if (type_ == "CASE_RESPONSE" and data.get("response_kind") == "implement"
            and not args.no_hash_check):
        unpushed = check_implement_hashes(str(data.get("body") or ""), args.hash_repo or os.getcwd())
        if unpushed:
            for h in unpushed:
                print(f"ERROR: rejected — commit {h} is on no remote branch. Push first, then cite "
                      f"the hash as it exists on the remote (git log --format='%h %s' <remote>/develop): "
                      f"a rebase before the push changes every hash. If you did push, `git fetch` "
                      f"and retry. Nothing was written.", file=sys.stderr)
            return 1
    md = json.loads(args.metadata) if args.metadata else None
    if md is not None and not isinstance(md, dict):
        raise SystemExit("ERROR: --metadata must be a JSON object")
    return _post_write(type_, data, edges, md, args.format)


def cmd_patch(type_: str, args: argparse.Namespace) -> int:
    """Partial update of an existing doc: --patch k=v (repeatable) located by
    --match k=v (repeatable). Posts { patch, match } to /write/:type (e.g. a case
    status change). Every match field is sent; together they must name exactly
    one document, or the gateway refuses with 409 instead of guessing."""
    patch = _parse_fields(args.patch)
    match = _parse_fields(args.match)
    try:
        normalise_case_match(match)
    except ValueError as e:
        print(f"ERROR: rejected — {e}", file=sys.stderr)
        return 2
    if not patch or not match:
        print("ERROR: --patch k=v and --match k=v are both required", file=sys.stderr)
        return 2
    result = gw_post(f"/write/{type_}", {"patch": patch, "match": match})
    if args.format == "json":
        sys.stdout.write(json.dumps(result, indent=2) + "\n")
    else:
        sys.stdout.write(f"{result.get('result', '?')} ({result.get('document_id', '')})\n")
    return 0


# The archive types the PROJECT template's tooling field accepts, by suffix: the
# two WIP's upload allowlist stores. A plain .tar is neither; gzip it first.
TOOLING_TYPES = [(".gz", "application/gzip"), (".tgz", "application/gzip"),
                 (".zip", "application/zip")]


def cmd_tooling(path: str, app: str, fmt: str) -> int:
    """Attach or replace a project's tooling archive: the file goes to the gateway
    as the raw request body (POST /projects/:app/tooling), which uploads it to WIP
    with this caller's key and links it to the project's profile."""
    name = os.path.basename(path)
    ctype = next((t for suffix, t in TOOLING_TYPES if name.lower().endswith(suffix)), None)
    if ctype is None:
        hint = f" — gzip it first: gzip {name}" if name.lower().endswith(".tar") else ""
        print(f"ERROR: {name} is not a .zip, .tar.gz, .tgz or .gz archive{hint}", file=sys.stderr)
        return 2
    try:
        with open(path, "rb") as f:
            content = f.read()
    except OSError as e:
        print(f"ERROR: cannot read {path}: {e}", file=sys.stderr)
        return 2
    try:
        result = gw_post_bytes(f"/projects/{urllib.parse.quote(app, safe='')}/tooling", content, ctype, name)
    except GatewayRefusal as e:
        print(f"ERROR: rejected — {e}", file=sys.stderr)
        return 1
    if fmt == "json":
        sys.stdout.write(json.dumps(result, indent=2) + "\n")
    else:
        was = f"; replaced {result['replaced']}" if result.get("replaced") else ""
        sys.stdout.write(f"attached {result.get('filename', name)} ({result.get('size_bytes', len(content))} bytes) "
                         f"to project {result.get('app', app)} — file {result.get('file_id', '?')}{was}\n")
    return 0


def cmd_project_tooling(args: argparse.Namespace) -> int:
    """PROJECT --tooling: write the profile first when one is given (so the archive
    has a profile to link to), then attach the archive to that profile's project.
    Without a profile, the project comes from --match app=<project> or kb.json's
    `project`."""
    if args.type != "PROJECT":
        print("ERROR: --tooling is for PROJECT only", file=sys.stderr)
        return 2
    if args.patch:
        print("ERROR: --tooling cannot be combined with --patch", file=sys.stderr)
        return 2
    match = _parse_fields(args.match)
    if set(match) - {"app"}:
        print("ERROR: --tooling locates its project by --match app=<project>", file=sys.stderr)
        return 2
    app = str(match.get("app") or "")
    if args.file is not None or args.json is not None:
        try:
            data, edges = build_records(args.type, args)
        except ValueError as e:
            print(f"ERROR: rejected — {e}", file=sys.stderr)
            return 1
        md = json.loads(args.metadata) if args.metadata else None
        rc = _post_write(args.type, data, edges, md, args.format)
        if rc not in (0, 3):  # 3 = profile written, an edge rejected: still attach
            return rc
        app = str(data.get("app") or app or PROJECT)
    app = app or PROJECT
    if not app:
        print("ERROR: name the project: --match app=<project> (or set \"project\" in .claude/kb.json)",
              file=sys.stderr)
        return 2
    return cmd_tooling(args.tooling, app, args.format)


def cmd_edge(args: argparse.Namespace) -> int:
    """Attach one edge between two EXISTING docs (CASE-630) — the sanctioned
    retry for a failed edge intent from a doc write. Idempotent: KB edge types
    are versioned:false with identity [source_ref, target_ref], so re-adding
    overwrites in place. Handles are Registry synonyms (CASE-627, CASE-629#1,
    APP-KB-…) or raw document_ids."""
    if not (args.file and args.source and args.target):
        print("ERROR: usage: kb-write.py EDGE <EDGE_TYPE> <source> <target>", file=sys.stderr)
        return 2
    path = "/edges" + (f"?namespace={args.namespace}" if args.namespace else "")
    result = gw_post(path, {"type": args.file, "source": args.source, "target": args.target})
    if args.format == "json":
        sys.stdout.write(json.dumps(result, indent=2) + "\n")
    else:
        sys.stdout.write(f"{result.get('status', '?')}: {args.file} {args.source} → {args.target}\n")
    return 0


CLAIM_ACTIONS = ("acquire", "renew", "park", "release")


def cmd_claim(args: argparse.Namespace) -> int:
    """Claim a case for a kind of work, so other agents see it before starting:
    `CLAIM acquire|renew|park|release <case> <kind>`. The holder is this session
    (.claude/.session-id), or --holder for a task runner. An acquire the case's
    claim rules refuse exits 1 and names who holds it; the refused claim is
    recorded as released. An acquire over another holder's claim whose lease ran
    out less than a day ago exits 1 too, writing nothing: that holder may still be
    working. --takeover with a --note saying why acquires anyway, and the lapsed
    claim is released. acquire on one's own parked claim resumes it."""
    action, case, kind = args.file, args.source, args.target
    if action not in CLAIM_ACTIONS or not case or not kind:
        print(f"ERROR: usage: kb-write.py CLAIM {'|'.join(CLAIM_ACTIONS)} <case> <kind> "
              f"[--note TEXT] [--holder ID]", file=sys.stderr)
        return 2
    try:
        n = parse_case_number(case)
    except ValueError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 2
    holder = (args.holder or "").strip() or (_read_local(SESSION_SENTINEL) or "").strip()
    if not holder:
        print(f"ERROR: no holder: {SESSION_SENTINEL} holds no session ID and --holder is not set",
              file=sys.stderr)
        return 2
    if args.takeover and action != "acquire":
        print("ERROR: usage: --takeover applies to CLAIM acquire only", file=sys.stderr)
        return 2
    if args.takeover and not (args.note or "").strip():
        print("ERROR: usage: --takeover needs --note saying why the holder is not still working",
              file=sys.stderr)
        return 2
    body = {"action": action, "holder": holder, **({"note": args.note} if args.note else {}),
            **({"takeover": True} if args.takeover else {})}
    path = f"/claims/{n}/{kind}" + (f"?namespace={args.namespace}" if args.namespace else "")
    result = gw_post(path, body)
    if args.format == "json":
        sys.stdout.write(json.dumps(result, indent=2) + "\n")
        return 0
    c = result.get("claim") or {}
    lease = f", lease until {c['lease_until']}" if c.get("state") == "active" and c.get("lease_until") else ""
    sys.stdout.write(f"CASE-{n} {kind}: {c.get('state', '?')} by {holder}{lease}\n")
    others = [x for x in result.get("claims") or [] if x.get("holder") != holder or x.get("kind") != kind]
    for x in others:
        sys.stdout.write(f"  also: {x.get('kind')} {x.get('state')} by {x.get('holder')}\n")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="KB write client (gateway-only).")
    ap.add_argument("type", nargs="?", help="doc type (e.g. DESIGN_DECISION), or EDGE, or CLAIM; omit with --list")
    ap.add_argument("file", nargs="?", help="markdown file with frontmatter, or '-' for stdin; EDGE: the edge type; "
                                            "CLAIM: acquire|renew|park|release")
    ap.add_argument("source", nargs="?", help="EDGE: source handle (synonym or document_id); CLAIM: the case (1259 or CASE-1259)")
    ap.add_argument("target", nargs="?", help="EDGE: target handle (synonym or document_id); CLAIM: the kind (respond, implement, …)")
    ap.add_argument("--namespace",
                    help="namespace override — EDGE (default: gateway corpus) and --list "
                         "(default: every namespace)")
    ap.add_argument("--list", action="store_true",
                    help="list writable doc types across all namespaces (GET /types)")
    ap.add_argument("--json", help="raw JSON data object instead of a file")
    ap.add_argument("--holder", help="CLAIM only: who holds the claim (default: this session, "
                                     "from .claude/.session-id); a task runner passes its task id")
    ap.add_argument("--note", help="CLAIM only: a note on the claim (e.g. why it is parked)")
    ap.add_argument("--takeover", action="store_true",
                    help="CLAIM acquire only: take over a case whose earlier holder's lease ran out "
                         "less than a day ago (refused without it); needs --note saying why")
    ap.add_argument("--field", action="append", help="add/override a data field k=v (repeatable)")
    ap.add_argument("--edge", action="append", help="edge intent TYPE:target_type:target_key (repeatable)")
    ap.add_argument("--metadata", help="JSON object merged into the write metadata")
    ap.add_argument("--patch", action="append", help="partial-update field k=v (repeatable; with --match)")
    ap.add_argument("--match", action="append",
                    help="locate the doc to patch by k=v (repeatable; together the fields must "
                         "name exactly ONE doc, e.g. --match case_number=959 --match response_seq=3, "
                         "or --match document_id=<id>; with --tooling: app=<project>)")
    ap.add_argument("--tooling", metavar="PATH",
                    help="PROJECT only: attach PATH (.zip, .tar.gz/.tgz, .gz; up to 100 MB) as the "
                         "project's tooling archive, replacing any earlier one")
    # GIT_STATS_SNAPSHOT source (computed from git, not a file)
    ap.add_argument("--git-repo", help="git-stats: canonical repo name, or 'all'")
    ap.add_argument("--git-date", help="git-stats: snapshot date YYYY-MM-DD (default today)")
    ap.add_argument("--git-backfill", type=int, metavar="N", help="git-stats: last N days")
    ap.add_argument("--git-list-repos", action="store_true", help="git-stats: print the known repo set")
    ap.add_argument("--format", choices=["text", "json"], default="text")
    ap.add_argument("--hash-repo", metavar="PATH",
                    help="CASE_RESPONSE implement: check the cited commit hashes in this git "
                         "repository instead of the current directory")
    ap.add_argument("--no-hash-check", action="store_true",
                    help="CASE_RESPONSE implement: skip the check that cited commits are on a "
                         "remote branch (for a fix that is legitimately not a pushed commit)")
    ap.add_argument("--owner-answer", action="store_true",
                    help="CASE_RESPONSE: this response is the project owner's answer, written down "
                         "by this session; the case stops waiting for the owner")
    ap.add_argument("--retire", action="store_true",
                    help="YAC_MEMORY with a directory: mark EVERY record of the owner whose file "
                         "this directory lacks as deprecated (one-off cleanup). Only when this "
                         "directory is the owner's ONLY memory folder: a role running in several "
                         "clones would retire the others' live memories. Without it, a directory "
                         "mirror retires only what this folder mirrored before and has dropped")
    ap.add_argument("--no-retire", action="store_true",
                    help="YAC_MEMORY with a directory: retire nothing this run, and leave the "
                         "folder's record of mirrored keys unchanged")
    args = ap.parse_args()

    try:
        if args.list:
            return cmd_list(args.format, args.namespace)
        if args.git_list_repos or args.git_repo or args.git_backfill:
            return cmd_gitstats(args)
        if not args.type:
            ap.error("a doc TYPE is required (or use --list)")
        if args.type == "EDGE":
            return cmd_edge(args)
        if args.type == "CLAIM":
            return cmd_claim(args)
        if args.tooling:
            return cmd_project_tooling(args)
        if args.type == "YAC_MEMORY" and args.json is None and not args.patch:
            return cmd_memory(args)  # dir/file → one record per memory (CASE-507)
        if args.patch:
            return cmd_patch(args.type, args)
        return cmd_write(args.type, args)
    except GatewayRefusal as e:
        print(f"ERROR: rejected — {e}", file=sys.stderr)
        return 1
    except KbMoved as e:
        # Not a transport failure: the instance answered, with where the KB went.
        print(f"ERROR: {e}", file=sys.stderr)
        return 2
    except RuntimeError as e:
        print(f"ERROR: transport failure: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
