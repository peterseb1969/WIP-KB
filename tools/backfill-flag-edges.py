#!/usr/bin/env python3
"""Give every flag its FLAGGED_FROM edge (CASE-1654).

A flag is a FLAG_RECORD plus one FLAGGED_FROM edge, flag → flagged document. The
doc page lists a document's flags by that edge, so a flag without one is
invisible where it matters and cannot be withdrawn there. Flags written through
the served client before the gateway added the edge itself have none: on
canonical, 2026-12-06, the 32 FRanC had written that way.

For every FLAG_RECORD (any doc_status — a withdrawn flag shows as withdrawn) with
no outgoing FLAGGED_FROM edge, link it to its `flagged_document` (a document ID or
a CASE-<n> handle) with `kbc kb-write.py EDGE FLAGGED_FROM <flag> <document>`. The
edge is idempotent (versioned:false, identity [source_ref, target_ref]), so a
re-run links nothing twice.

Dry run by default: it lists what it would link and writes nothing. --apply
writes. Every call goes through `kbc`, so the instance is the one `kbc` targets:
kb.json's canonical, or the KB_APP_URL + KB_API_KEY_FILE pair. Canonical keeps
everything written to it; run there only on the owner's word.

    python3 tools/backfill-flag-edges.py            # dry run
    python3 tools/backfill-flag-edges.py --apply
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys


def kbc(*argv: str) -> subprocess.CompletedProcess:
    return subprocess.run(["kbc", *argv], capture_output=True, text=True)


def read_all_flags() -> list[dict]:
    items: list[dict] = []
    page = 1
    while True:
        r = kbc("case-fetch.py", "read", "FLAG_RECORD", "--page", str(page), "--page-size", "100", "--format", "json")
        if r.returncode != 0:
            sys.exit(f"ERROR: reading FLAG_RECORD failed: {r.stderr.strip()}")
        d = json.loads(r.stdout)
        items += d.get("items") or []
        if page >= int(d.get("pages") or 1):
            return items
        page += 1


def has_edge(flag_id: str) -> bool:
    r = kbc("case-fetch.py", "edges", flag_id, "--format", "json")
    if r.returncode != 0:
        sys.exit(f"ERROR: reading the edges of {flag_id} failed: {r.stderr.strip()}")
    rels = (json.loads(r.stdout).get("relationships") or {}).get("items") or []
    return any(e.get("template_value") == "FLAGGED_FROM"
               and (e.get("data") or {}).get("source_ref") == flag_id for e in rels)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--apply", action="store_true", help="write the missing edges (default: dry run)")
    args = ap.parse_args()

    flags = read_all_flags()
    missing = [f for f in flags if not has_edge(f["document_id"])]
    print(f"{len(flags)} flags, {len(missing)} without a FLAGGED_FROM edge"
          + ("" if args.apply else " (dry run: nothing written)"))
    failed = 0
    for f in missing:
        target = str((f.get("data") or {}).get("flagged_document") or "").strip()
        line = f"  {f['document_id']} → {target or '(no flagged_document)'}"
        if not target:
            print(line + "  SKIPPED: the flag names no document")
            failed += 1
            continue
        if not args.apply:
            print(line)
            continue
        r = kbc("kb-write.py", "EDGE", "FLAGGED_FROM", f["document_id"], target)
        ok = r.returncode == 0
        failed += not ok
        print(line + ("  linked" if ok else f"  FAILED: {(r.stderr or r.stdout).strip()[:200]}"))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
