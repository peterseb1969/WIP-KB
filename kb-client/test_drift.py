#!/usr/bin/env python3
"""Offline tests for `case-fetch.py drift`'s comparison (CASE-1643).

A DOCUMENT stores its file's body with the frontmatter removed, and the gateway
hashes that body into content_hash. So the check must split the repo file with
the writer's own parser before hashing: a plain hash of the file would report
every paper with frontmatter as drifted. `drift_rows` is pure (the file reader is
passed in), so no network and no git are needed.

Run: `python3 kb-client/test_drift.py`.
"""
import hashlib
import importlib.util
import os
import sys

_here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _here)  # case-fetch imports kb_client_core
_spec = importlib.util.spec_from_file_location("case_fetch", os.path.join(_here, "case-fetch.py"))
cf = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cf)
parse = cf._parse_frontmatter()

_fails = []


def check(name, got, want):
    if got != want:
        _fails.append(f"{name}: got {got!r}, want {want!r}")


def stored(paper, path, file_text, origin="World-in-a-Pie", tail=True, with_hash=True):
    """A DOCUMENT as the gateway stores it after `kb-write.py DOCUMENT <file>`."""
    body = parse(file_text)[1]
    data = {"paper_number": paper, "path": f"{origin}/{path}", "body": body, "synced_from_sha": "a" * 40}
    if tail:
        data["path_tail"] = path
    if with_hash:
        data["content_hash"] = hashlib.sha256(body.encode("utf-8")).hexdigest()
    return {"data": data}


with_fm = "---\ntitle: Guide\nauthored_by: X\n---\n\n# Guide\n\nText.\n"
repo = {
    "docs/guide.md": with_fm,
    "docs/plain.md": "# Plain\n\nNo frontmatter.\n",
    "docs/changed.md": "# Changed\n\nNew text, longer than before.\n",
    "docs/legacy.md": "# Legacy\n",
}
items = [
    stored(12, "docs/guide.md", with_fm),
    stored(13, "docs/plain.md", repo["docs/plain.md"]),
    stored(14, "docs/changed.md", "# Changed\n\nOld.\n"),
    stored(15, "docs/gone.md", "# Gone\n"),
    # Written before path_tail and content_hash were stamped: the path is prefixed
    # with the origin, and the hash is taken over the stored body.
    stored(16, "docs/legacy.md", repo["docs/legacy.md"], tail=False, with_hash=False),
]
# Written by an older writer that kept the file's final newline (PAPER-44 and
# PAPER-62 on canonical): same text, different hash.
repo["docs/newline.md"] = "# Newline\n\nText.\n"
old = stored(17, "docs/newline.md", repo["docs/newline.md"])
old["data"]["body"] += "\n"
old["data"]["content_hash"] = hashlib.sha256(old["data"]["body"].encode("utf-8")).hexdigest()
items.append(old)
rows = {r["paper"]: r for r in cf.drift_rows(items, "World-in-a-Pie", repo.get, parse)}

# 1. Frontmatter is not drift: the body the writer stores is what is compared.
check("frontmatter", rows[12]["status"], "same")
# 2. A file without frontmatter compares the same way.
check("plain", rows[13]["status"], "same")
# 3. A changed file differs, with both sizes reported.
check("changed", (rows[14]["status"], rows[14]["stored_chars"] < rows[14]["repo_chars"]), ("differs", True))
# 4. A file gone at that revision is missing, not "differs".
check("gone", (rows[15]["status"], rows[15]["repo_chars"]), ("missing", None))
# 5. A legacy copy: no path_tail (the origin prefix is stripped), no stored hash.
check("legacy", (rows[16]["path"], rows[16]["status"]), ("docs/legacy.md", "same"))
# 6. A trailing newline an older writer kept is not drift.
check("trailing newline", rows[17]["status"], "same")
# 7. The stored revision is carried through for the report.
check("revision", rows[12]["synced_from_sha"], "a" * 40)

# --- Which copies `drift` selects (CASE-1643 R1) -------------------------------
# The repository is found by its fingerprint (sorted root commits), not by the
# checkout's directory name: a clone or worktree under another name must find the
# same copies, and copies without a repo_id come in by the fingerprinted copies'
# own repo_origin.
import subprocess
import tempfile

_env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
        "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_GLOBAL": os.devnull}


def run(*argv, cwd=None):
    return subprocess.run(list(argv), cwd=cwd, env=_env, check=True, capture_output=True, text=True).stdout.strip()


with tempfile.TemporaryDirectory() as tmp:
    src = os.path.join(tmp, "Origin-Repo")
    os.makedirs(os.path.join(src, "docs"))
    run("git", "init", "-q", "-b", "main", src)
    for name, text in (("docs/a.md", "# A\n"), ("docs/b.md", "# B\n")):
        with open(os.path.join(src, name), "w") as f:
            f.write(text)
    run("git", "-C", src, "add", "-A")
    run("git", "-C", src, "commit", "-q", "-m", "docs")
    fp = run("git", "-C", src, "rev-list", "--max-parents=0", "HEAD")
    other = os.path.join(tmp, "some-other-name")
    run("git", "clone", "-q", src, other)

    def copy(paper, rel, text, repo_id):
        it = stored(paper, rel, text, origin="Origin-Repo")
        it["data"]["repo_origin"] = "Origin-Repo"
        if repo_id:
            it["data"]["repo_id"] = repo_id
        return it

    store = [copy(1, "docs/a.md", "# A\n", fp), copy(2, "docs/b.md", "# B old\n", None),
             copy(3, "docs/x.md", "# X\n", "0" * 40)]   # another repository's copy
    asked = []

    def fake_read_type(type_, filters, namespace, page, page_size, **kw):
        asked.append(list(filters))
        k, _, v = filters[0].partition("=")
        items = [it for it in store if str(it["data"].get(k)) == v]
        return {"items": items, "pages": 1}

    cf.read_type = fake_read_type
    label, rows = cf.drift(other, "HEAD", None, None)
    got = {r["paper"]: r["status"] for r in rows}
    # 1. From a clone under another name, by fingerprint: PAPER-1 found and same.
    check("selected by repo_id", asked[0], [f"repo_id={fp}"])
    # 2. The copy without a repo_id comes in by the fingerprinted copies' origin.
    check("legacy copy by origin", ("repo_origin=Origin-Repo" in [a[0] for a in asked], got), (True, {1: "same", 2: "differs"}))
    check("label", label, "Origin-Repo")
    # 3. Another repository's copy is never compared.
    check("foreign copy excluded", 3 in got, False)
    # 4. A repository with no copies selects none (the caller then refuses, exit 1).
    store[:] = [copy(3, "docs/x.md", "# X\n", "0" * 40)]
    label, rows = cf.drift(other, "HEAD", None, None)
    check("no copies", rows, [])

if _fails:
    print("FAIL:")
    for f in _fails:
        print("  -", f)
    raise SystemExit(1)
print("OK — drift compares what the writer stores, frontmatter removed")
