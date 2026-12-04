#!/usr/bin/env python3
"""Offline test: the runner's cache never runs a missing, partial or foreign bundle.

kb-client.sh keeps one directory per bundle digest and runs each call from the one
its instance serves; $KB_CLIENT_CACHE is a symlink to the bundle fetched last. Two
fake instances are served from directories through file:// URLs (curl reads them),
each with a manifest, a bundle and the real runner. Checked:
  - a cache in the old layout (a real directory) is moved onto the new one;
  - many concurrent calls against both instances, while one of them changes its
    bundle, all succeed and each runs its own instance's bundle;
  - install.sh places the bundle through the runner's --refresh;
  - $KB_CLIENT_CACHE always resolves to a complete bundle;
  - the kbc shim runs the newest per-digest runner even when the cache link points
    at an old-style one, and is upgraded unless an operator wrote it.

No network — run: `python3 kb-client/test_refresh_atomic.py`.
"""
import json
import os
import shutil
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor

_here = os.path.dirname(os.path.abspath(__file__))
RUNNER = open(os.path.join(_here, "kb-client.sh")).read()
INSTALL = os.path.join(_here, "install.sh")
# A script in the bundle that reports which bundle it runs from.
PROBE = (
    "import os, sys, time\n"
    "time.sleep(0.05)\n"
    "here = os.path.dirname(os.path.abspath(__file__))\n"
    "print(open(os.path.join(here, 'marker')).read())\n"
)

tmp = tempfile.mkdtemp()
cache = os.path.join(tmp, "cache", "wip-kb-client")
keyfile = os.path.join(tmp, "key")
open(keyfile, "w").write("k")
_fails = []


def check(name, got, want):
    if got != want:
        _fails.append(f"{name}: got {got!r}, want {want!r}")


def serve(inst, digest, marker):
    """Make directory `inst` serve a bundle with this digest, as the KB's routes do."""
    base = os.path.join(tmp, inst, "server-api", "kb-client")
    os.makedirs(os.path.join(base, "files"), exist_ok=True)
    files = {"kb-client.sh": RUNNER, "probe.py": PROBE, "marker": marker}
    with open(os.path.join(base, "download.part"), "w") as f:
        json.dump({"files": files}, f)
    os.replace(os.path.join(base, "download.part"), os.path.join(base, "download"))
    with open(os.path.join(base, "files", "kb-client.sh"), "w") as f:
        f.write(RUNNER)
    with open(os.path.join(base, "manifest.part"), "w") as f:
        json.dump({"bundle_digest": digest}, f)
    os.replace(os.path.join(base, "manifest.part"), os.path.join(base, "manifest"))
    return "file://" + os.path.join(tmp, inst)


def env(url):
    e = {k: v for k, v in os.environ.items() if not k.startswith("KB_") and k != "CLAUDE_PROJECT_DIR"}
    e.update(KB_APP_URL=url, KB_API_KEY_FILE=keyfile, KB_CLIENT_CACHE=cache,
             KBC_BIN_DIR=os.path.join(tmp, "bin"))
    return e


def call(url, via_cache=True):
    """Run probe.py through the runner, as the kbc shim does: (exit code, stdout)."""
    runner = os.path.join(cache, "kb-client.sh") if via_cache else os.path.join(_here, "kb-client.sh")
    r = subprocess.run(["bash", runner, "probe.py"], cwd=tmp, env=env(url),
                       capture_output=True, text=True, timeout=60)
    return r.returncode, r.stdout.strip() or r.stderr.strip()


url_a = serve("inst-a", "aaa", "A")
url_b = serve("inst-b", "bbb", "B")

# 1. An old-layout cache (a real directory) is moved onto the new layout.
os.makedirs(cache)
open(os.path.join(cache, ".bundle_digest"), "w").write("old")
check("old layout: first call", call(url_a, via_cache=False), (0, "A"))
check("old layout: cache is now a symlink", os.path.islink(cache), True)
check("old layout: it points at A's bundle", os.path.basename(os.path.realpath(cache)), "aaa")

# 2. Concurrent calls against both instances while A changes its bundle mid-run.
jobs = [(url_a if i % 2 else url_b, "A" if i % 2 else "B") for i in range(48)]
results = []


def run(job):
    url, want = job
    return call(url), want


with ThreadPoolExecutor(max_workers=12) as pool:
    futures = [pool.submit(run, j) for j in jobs[:24]]
    url_a = serve("inst-a", "aaa2", "A2")  # a deploy on instance A
    jobs = [((url_a if u.endswith("inst-a") else u), ("A2" if w == "A" else w)) for u, w in jobs[24:]]
    futures += [pool.submit(run, j) for j in jobs]
    results = [f.result() for f in futures]
bad = [(got, want) for got, want in results
       if got[0] != 0 or got[1] not in ({"A", "A2"} if want in ("A", "A2") else {want})]
check("concurrent calls: none failed or ran another instance's bundle", bad, [])
check("concurrent calls: the cache still resolves to a bundle",
      os.path.isfile(os.path.join(cache, ".bundle_digest")), True)
check("one directory per digest", sorted(n for n in os.listdir(cache + ".d") if not n.startswith(".")),
      ["aaa", "aaa2", "bbb"])
check("no staging directory left behind", [n for n in os.listdir(cache + ".d") if n.startswith(".")], [])

# 3. install.sh places the bundle through the runner's --refresh.
url_c = serve("inst-c", "ccc", "C")
r = subprocess.run(["sh", INSTALL], cwd=tmp, env=env(url_c), capture_output=True, text=True, timeout=60)
check("install.sh exits 0", r.returncode, 0)
check("install.sh: the cache points at the new bundle", os.path.basename(os.path.realpath(cache)), "ccc")
check("install.sh: the shim was written", os.access(os.path.join(tmp, "bin", "kbc"), os.X_OK), True)
check("after install, a call runs its bundle", call(url_c), (0, "C"))


# 4. The shim: both scripts write the same text, it prefers the newest runner that
#    keeps the per-digest layout over an old runner the cache link points at, and it
#    upgrades an old auto-generated shim but leaves an operator's shim alone.
def shim_text(path):
    t = open(path).read()
    start = t.index("<<'SHIM'\n") + len("<<'SHIM'\n")
    return t[start:t.index("\nSHIM\n", start) + 1]
check("the shim is byte-identical in both scripts", shim_text(os.path.join(_here, "kb-client.sh")),
      shim_text(INSTALL))
shim = os.path.join(tmp, "bin", "kbc")
old_runner = "#!/usr/bin/env bash\nrm -rf \"$KB_CLIENT_CACHE\"; mkdir -p \"$KB_CLIENT_CACHE\"; echo OLD\n"
old_dir = os.path.join(cache + ".d", "old")
os.makedirs(old_dir)
open(os.path.join(old_dir, "kb-client.sh"), "w").write(old_runner)
open(os.path.join(old_dir, ".bundle_digest"), "w").write("old")
link_tmp = cache + ".t"
os.symlink(old_dir, link_tmp)
os.replace(link_tmp, cache)  # the cache link now points at an old-style bundle
r = subprocess.run([shim, "probe.py"], cwd=tmp, env=env(url_c), capture_output=True, text=True, timeout=60)
check("the shim ran the per-digest runner, not the old one", (r.returncode, r.stdout.strip()), (0, "C"))
check("the cache is still a symlink after it", os.path.islink(cache), True)
check("and now points at the per-digest runner's bundle", os.path.basename(os.path.realpath(cache)), "ccc")
open(shim, "w").write("#!/bin/sh\n# kbc. Auto-generated by the kb-client installer/runner.\nexec bash x \"$@\"\n")
os.chmod(shim, 0o755)
check("an old auto-generated shim: a call still works", call(url_c), (0, "C"))
check("an old auto-generated shim is upgraded", "kbc-shim 2" in open(shim).read(), True)
open(shim, "w").write("#!/bin/sh\n# my own kbc\nexec bash \"$HOME/x.sh\" \"$@\"\n")
call(url_c)
check("an operator's shim is left alone", open(shim).read().startswith("#!/bin/sh\n# my own kbc"), True)

shutil.rmtree(tmp, ignore_errors=True)
if _fails:
    print("FAIL:")
    for f in _fails:
        print("  -", f)
    raise SystemExit(1)
print("OK — the cache never runs a missing, partial or foreign bundle")
