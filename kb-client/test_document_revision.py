#!/usr/bin/env python3
"""Offline tests: a DOCUMENT copy records the commit it was taken from (CASE-1643).

`kb-write.py DOCUMENT` sets `synced_from_sha` from HEAD, but only when HEAD
describes the file (tracked, no uncommitted change) and the commit is on a
remote branch another reader can check out. Everything else is refused unless
`--field synced_from_sha=` names the revision. These tests build each situation
with a temporary repo and a bare remote.

No network — run: `python3 kb-client/test_document_revision.py`.
"""
import importlib.util
import os
import subprocess
import tempfile

_here = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("kb_write", os.path.join(_here, "kb-write.py"))
kb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(kb)

_fails = []
_env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
        "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_GLOBAL": os.devnull}


def git(repo, *argv):
    return subprocess.run(["git", "-C", repo, *argv], capture_output=True, text=True,
                          env=_env, check=True).stdout.strip()


def write(path, text):
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def revision(path):
    """(sha, None) on success, (None, error message) on refusal."""
    try:
        return kb.document_revision(path), None
    except SystemExit as e:
        return None, str(e.code)


def refused(name, path, needle):
    sha, err = revision(path)
    if sha is not None:
        _fails.append(f"{name}: recorded {sha[:12]}, want a refusal")
    elif needle not in err or "--field synced_from_sha=" not in err:
        _fails.append(f"{name}: refusal {err!r} should say {needle!r} and name the --field way past it")


with tempfile.TemporaryDirectory() as tmp:
    remote, work = os.path.join(tmp, "remote.git"), os.path.join(tmp, "work")
    subprocess.run(["git", "init", "-q", "--bare", "-b", "develop", remote], check=True, env=_env)
    subprocess.run(["git", "clone", "-q", remote, work], check=True, env=_env, capture_output=True)
    paper = os.path.join(work, "docs", "paper.md")
    os.makedirs(os.path.dirname(paper))
    write(paper, "---\ntitle: P\n---\n\n# Paper\n\nv1\n")
    git(work, "add", "-A")
    git(work, "commit", "-q", "-m", "paper")
    git(work, "push", "-q", "origin", "develop")
    head = git(work, "rev-parse", "HEAD")

    # 1. A tracked, unchanged file at a pushed HEAD records HEAD, full length.
    sha, err = revision(paper)
    if sha != head:
        _fails.append(f"clean and pushed: got {sha!r} ({err}), want {head}")

    # 2. A relative path resolves the same way.
    cwd = os.getcwd()
    os.chdir(os.path.join(work, "docs"))
    try:
        sha, err = revision("paper.md")
        if sha != head:
            _fails.append(f"relative path: got {sha!r} ({err}), want {head}")
    finally:
        os.chdir(cwd)

    # 3. A modified file: HEAD no longer describes what would be stored.
    write(paper, "---\ntitle: P\n---\n\n# Paper\n\nv2, not committed\n")
    refused("modified", paper, "uncommitted changes")
    git(work, "checkout", "-q", "--", "docs/paper.md")

    # 4. An untracked file.
    draft = os.path.join(work, "docs", "draft.md")
    write(draft, "# Draft\n")
    refused("untracked", draft, "not tracked")
    os.remove(draft)

    # 5. Committed but never pushed: no other reader can check the revision out.
    write(paper, "---\ntitle: P\n---\n\n# Paper\n\nv2\n")
    git(work, "commit", "-q", "-am", "v2")
    refused("unpushed", paper, "on no remote branch")
    git(work, "push", "-q", "origin", "develop")
    sha, err = revision(paper)
    if sha != git(work, "rev-parse", "HEAD"):
        _fails.append(f"after the push: got {sha!r} ({err}), want the new HEAD")

    # 6. Outside any git checkout.
    loose = os.path.join(tmp, "loose.md")
    write(loose, "# Loose\n")
    refused("no checkout", loose, "not in a git checkout")

if _fails:
    print("FAIL:")
    for f in _fails:
        print("  -", f)
    raise SystemExit(1)
print("OK — a DOCUMENT copy records its revision, or is refused with the way past it")
