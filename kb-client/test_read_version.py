#!/usr/bin/env python3
"""Offline tests for `case-fetch.py read … --version N | --versions` (CASE-1645).

The client sends `version` / `versions` to the gateway's typed read, asks for the
gateway's reason on a 404 (no such document or version) rather than reading it as
"type not readable", and leaves a plain read unchanged. No network: gw_get is
replaced by a recorder.

Run: `python3 kb-client/test_read_version.py`.
"""
import importlib.util
import os
import sys
import urllib.parse

_here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _here)  # case-fetch imports kb_client_core
_spec = importlib.util.spec_from_file_location("case_fetch", os.path.join(_here, "case-fetch.py"))
cf = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cf)

_fails = []
calls = []


def fake_gw_get(path, refuse_404=False):
    calls.append((path, refuse_404))
    return {"ok": True}


cf.gw_get = fake_gw_get


def last():
    path, refuse = calls[-1]
    route, _, query = path.partition("?")
    return route, dict(urllib.parse.parse_qsl(query)), refuse


def check(name, got, want):
    if got != want:
        _fails.append(f"{name}: got {got!r}, want {want!r}")


# 1. A plain read sends neither parameter and keeps the old 404 handling.
cf.read_type("DOCUMENT", ["paper_number=53"], None, 1, 50)
route, q, refuse = last()
check("plain route", route, "/read/DOCUMENT")
check("plain params", ("version" in q, "versions" in q, q.get("paper_number")), (False, False, "53"))
check("plain refuse_404", refuse, False)

# 2. --version N sends version=N and wants the gateway's reason on a 404.
cf.read_type("DOCUMENT", ["paper_number=53"], "kb", 1, 50, version=3)
route, q, refuse = last()
check("version params", (q.get("version"), q.get("namespace"), "versions" in q), ("3", "kb", False))
check("version refuse_404", refuse, True)

# 3. --versions sends versions=1.
cf.read_type("DOCUMENT", ["paper_number=53"], None, 1, 50, versions=True)
route, q, refuse = last()
check("versions params", (q.get("versions"), "version" in q), ("1", False))
check("versions refuse_404", refuse, True)

# 4. The listing table: newest first as given, the revision shortened, the cut said.
table = cf._format_versions({
    "type": "DOCUMENT", "document_id": "D1", "current_version": 30, "truncated": True,
    "versions": [{"version": 30, "updated_at": "2026-12-06T10:00:00.000", "updated_by": "k",
                  "synced_from_sha": "6a4b203" + "0" * 33},
                 {"version": 29, "updated_at": "2026-12-01T10:00:00", "updated_by": "k",
                  "synced_from_sha": None}],
})
check("listing names the cut", "older versions left out" in table, True)
check("listing has the sha column", "synced_from_sha" in table and "6a4b2030000" in table, True)
check("a version without a revision shows a dash", "| 29 |" in table and "— |" in table, True)

# 5. Another type's listing has no revision column.
table = cf._format_versions({"type": "CASE_RECORD", "document_id": "C", "current_version": 2,
                             "truncated": False,
                             "versions": [{"version": 2, "updated_at": "x", "updated_by": "k"}]})
check("no revision column", "synced_from_sha" in table, False)

if _fails:
    print("FAIL:")
    for f in _fails:
        print("  -", f)
    raise SystemExit(1)
print("OK — a version read sends its parameter and wants the gateway's reason")
