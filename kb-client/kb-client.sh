#!/usr/bin/env bash
# kb-client-layout: per-digest  (the kbc shim looks for this line; keep it)
# kb-client.sh (CASE-437/440) — fetch/refresh the version-matched KB client served
# by the running KB instance, then run one of its scripts.
#
# APP-KB-owned and SERVED FROM THE INSTANCE (this file ships inside the bundle and
# is materialized by `curl …/server-api/kb-client/install | sh`). Relocated out of
# FR-YAC/tools/ per CASE-440 — no FR-YAC checkout in the filing path. It contains
# no loader logic: it fetches the loaders (digest-checked) and runs them.
#
# Usage:  bash <cache>/kb-client.sh <script.py> [args...]
#   e.g.  bash ~/.cache/wip-kb-client/kb-client.sh case-fetch.py case 437
#         bash ~/.cache/wip-kb-client/kb-client.sh case-fetch.py list --status open
#
# Env (defaults target the canonical KB app, https://kb.prod.internal):
#   KB_APP_URL        https://kb.prod.internal; with KB_API_KEY_FILE, targets another
#                     instance (set both or neither — never half a pair)
#   KB_API_KEY_FILE   no default: from .claude/kb.json, or set it with KB_APP_URL
#   KB_CLIENT_CACHE   ~/.cache/wip-kb-client
#   KB_VERIFY_TLS     false (self-signed dev certs)
#
# Runs from the CALLER's cwd (so relative file args resolve against the calling
# repo) with PYTHONPATH=$KBC (so `from kb_client_core import …` resolves). The
# served scripts handshake against the instance manifest and refuse to write on
# schema_version skew because this wrapper exports KB_APP_URL.
#
# CASE-444 note: KB_API_KEY_FILE is exported ONLY when the caller set it (or
# kb.json supplied it). The key file is per-installation configuration, so
# neither this wrapper nor the served scripts fall back to a guessed path: with
# no key configured they fail loud instead of sending some other instance's key.
set -euo pipefail

# Single source of truth for the target instance: the calling project's
# .claude/kb.json (kb_app_url + kb_api_key_file). When CLAUDE_PROJECT_DIR is
# set, THAT project's kb.json governs — the same file harness callers tier-gate
# on — so the file that decides WHETHER a call happens is the file that decides
# WHERE it lands, regardless of the process's cwd (CASE-755; the gate-vs-target
# split let a test suite write to production, CASE-736). Without the env var,
# ./.claude/kb.json (the caller's cwd) keeps governing as before. A hostname
# cutover (e.g. wip-kb.local -> kb.internal) is one edit to kb.json.
KBJSON="${CLAUDE_PROJECT_DIR:+$CLAUDE_PROJECT_DIR/.claude/kb.json}"
KBJSON="${KBJSON:-./.claude/kb.json}"

# The instance URL and its key always come from ONE source, as a pair, so a key
# is never sent to an instance it was not issued for (CASE-950):
#   1. the environment, when KB_APP_URL, KB_BASE_URL or KB_API_KEY_FILE is set:
#      then BOTH halves must be set there. Half of a pair is never completed
#      from kb.json — that sends one instance's key to another instance's URL.
#      KB_BASE_URL is accepted as another name for KB_APP_URL; set both and
#      they must agree;
#   2. otherwise kb.json: kb_app_url AND kb_api_key_file;
#   3. otherwise (no kb.json at all) the canonical default URL, with a key still
#      required.
_env_url="${KB_APP_URL:-}"
_env_base="${KB_BASE_URL:-}"
if [ -n "$_env_url" ] && [ -n "$_env_base" ] && [ "$_env_url" != "$_env_base" ]; then
  echo "kb-client: KB_APP_URL ($_env_url) and KB_BASE_URL ($_env_base) disagree — set one, or set both to the same instance." >&2
  exit 2
fi
_env_url="${_env_url:-$_env_base}"
if [ -n "$_env_url" ] || [ -n "${KB_API_KEY_FILE:-}" ]; then
  if [ -z "$_env_url" ]; then
    echo "kb-client: KB_API_KEY_FILE is set but KB_APP_URL is not. Set both to point at another instance, or neither to use .claude/kb.json — half a pair is never completed from kb.json." >&2
    exit 2
  fi
  if [ -z "${KB_API_KEY_FILE:-}" ]; then
    echo "kb-client: KB_APP_URL is $_env_url but KB_API_KEY_FILE is not set. Set the key file issued for that instance — kb.json's key is never sent to another instance." >&2
    exit 2
  fi
  KB_APP_URL="$_env_url"
  echo "kb-client: target $KB_APP_URL (from the environment)" >&2
elif [ -r "$KBJSON" ]; then
  # Fail-closed rule (CASE-755): a kb.json that EXISTS but does not name both
  # halves (empty `{}`, a missing key, malformed JSON) means "not configured" and
  # is a hard exit 2 — never a fall-through to the canonical-instance default.
  KB_APP_URL="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("kb_app_url",""))' "$KBJSON" 2>/dev/null || true)"
  KB_API_KEY_FILE="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("kb_api_key_file",""))' "$KBJSON" 2>/dev/null || true)"
  if [ -z "$KB_APP_URL" ] || [ -z "$KB_API_KEY_FILE" ]; then
    echo "kb-client: $KBJSON exists but does not name both kb_app_url and kb_api_key_file — fix the file, or set KB_APP_URL and KB_API_KEY_FILE together." >&2
    exit 2
  fi
fi
if [ -r "$KBJSON" ]; then
  # Optional: the knowledge domain (namespace) this repo works in. Absent = the
  # instance's default corpus. An explicit KB_NAMESPACE in the env still wins.
  if [ -z "${KB_NAMESPACE:-}" ]; then
    _kbj_ns="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("namespace",""))' "$KBJSON" 2>/dev/null || true)"
    [ -n "$_kbj_ns" ] && export KB_NAMESPACE="$_kbj_ns"
  fi
  # Optional: the project (a KB_APP term) this repo is; writes tag documents with it.
  if [ -z "${KB_PROJECT:-}" ]; then
    _kbj_proj="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("project",""))' "$KBJSON" 2>/dev/null || true)"
    [ -n "$_kbj_proj" ] && export KB_PROJECT="$_kbj_proj"
  fi
fi

KB_APP_URL="${KB_APP_URL:-https://kb.prod.internal}"
KB_VERIFY_TLS="${KB_VERIFY_TLS:-false}"
KBC="${KB_CLIENT_CACHE:-$HOME/.cache/wip-kb-client}"
# KB_BASE_URL is what the served python read/write scripts use for the instance
# host; keep it in lockstep with KB_APP_URL so the whole bundle targets one place.
export KB_APP_URL KB_VERIFY_TLS
export KB_BASE_URL="$KB_APP_URL"
# Wrapper-local key for its own fetch curls; exported when set in env OR derived
# from kb.json above (paired with the URL, so CASE-444's guard holds).
KEYFILE="${KB_API_KEY_FILE:-}"
KEYFILE="${KEYFILE/#\~/$HOME}"
if [ -z "$KEYFILE" ]; then
  echo "kb-client: no KB API key file configured. Set kb_api_key_file in .claude/kb.json, or KB_API_KEY_FILE, to the key file issued when this project was installed." >&2
  exit 2
fi
export KB_API_KEY_FILE="$KEYFILE"

if [ ! -r "$KEYFILE" ]; then echo "kb-client: API key not readable at $KEYFILE" >&2; exit 2; fi
KEY="$(cat "$KEYFILE")"
BASE="$KB_APP_URL/server-api/kb-client"  # the KB is served at the root of its origin

# A failed fetch is probed once, without following redirects (so the key goes
# nowhere else), to say why. curl without -L takes a redirect as a success and
# hands its empty body on. A redirect to a login page means the URL reached a
# browser route, not the KB's API: kb_app_url is not the KB's own origin, or the
# instance still serves the KB under /apps/kb. A redirect to another origin names
# where the KB went. A 404 means nothing serves the client at the root there.
moved_hint() {
  r="$(curl -sk -m 10 -o /dev/null -w '%{http_code} %{redirect_url}' -H "X-API-Key: $KEY" "$1" 2>/dev/null)" || return 0
  code="${r%% *}"; loc="${r#* }"
  case "$code" in
    301|302|303|307|308)
      origin="$(printf '%s' "$loc" | sed -E 's#^(https?://[^/]+).*#\1#')"
      case "$loc" in
        */auth/*)
          echo "$2: $1 answered $code with a login redirect — this is not the KB's API. kb_app_url in .claude/kb.json (or KB_APP_URL) must name the KB's own origin, https://kb.<WIP host>, and the KB must be served at its root." >&2 ;;
        *)
          if [ -n "$origin" ] && [ "$origin" != "$KB_APP_URL" ]; then
            echo "$2: $KB_APP_URL answered $code — the KB moved to $origin. Set kb_app_url in .claude/kb.json (or KB_APP_URL) to $origin." >&2
          else
            echo "$2: $1 answered $code, redirecting to $loc" >&2
          fi ;;
      esac ;;
    404)
      echo "$2: $1 answered 404 — nothing serves the KB client at the root of $KB_APP_URL. kb_app_url must name the KB's own origin, https://kb.<WIP host>; an instance still serving the KB under /apps/kb is not redeployed for apps at root yet." >&2 ;;
  esac
}


# The instance's bundle_digest: a sha256 over the served file contents, derived at
# serve time, so it changes whenever any served file changes. schema_version still
# guards writes (the served scripts' handshake); bundle_digest says which bundle this
# instance serves. An instance without the derived manifest gives client_version.
# Each fetch retries twice on a transient failure (a timeout, a 5xx, a refused
# connection), so one slow answer is not an exit 2.
want="$(curl -fsSk -m 15 --retry 2 --retry-delay 1 --retry-connrefused -H "X-API-Key: $KEY" "$BASE/manifest" \
        | python3 -c 'import sys,json; m=json.load(sys.stdin); print(m.get("bundle_digest") or m.get("client_version") or "none")')" \
  || { moved_hint "$BASE/manifest" "kb-client"; echo "kb-client: cannot reach manifest at $BASE/manifest" >&2; exit 2; }

# One directory per bundle, $KBC.d/<digest>/, and this call runs from the one its
# instance serves. A bundle directory is written under a temporary name and renamed
# into place, so it is complete whenever it exists; a call never sees a half-written
# or deleted cache, and a session on another instance cannot swap the bundle this
# call runs. $KBC itself is a symlink to the bundle fetched last, for the kbc shim
# and for readers of $KBC/case-workflow.md; it is replaced with one rename.
ROOT="$KBC.d"
DIR="$ROOT/$(printf '%s' "$want" | tr -c 'A-Za-z0-9._-' '_')"
tmp=""
if [ ! -f "$DIR/.bundle_digest" ]; then
  tmp="$(mktemp)"
  curl -fsSk -m 30 --retry 2 --retry-delay 1 --retry-connrefused -H "X-API-Key: $KEY" "$BASE/download" -o "$tmp" \
    || { moved_hint "$BASE/download" "kb-client"; echo "kb-client: download failed from $BASE/download" >&2; rm -f "$tmp"; exit 2; }
fi
# Place the bundle when it was fetched, and point $KBC at it when it does not yet
# point at a bundle (first run, the cache from before this layout, a removed link) or
# points at one whose runner predates this layout: callers that run
# $KBC/kb-client.sh directly, not through the kbc shim, then get this runner too.
if [ -n "$tmp" ] || [ ! -L "$KBC" ] || [ ! -f "$KBC/.bundle_digest" ] \
   || ! grep -q 'kb-client-layout: per-digest' "$KBC/kb-client.sh" 2>/dev/null; then
  python3 - "$tmp" "$ROOT" "$DIR" "$KBC" "$want" <<'PY'
import json, os, shutil, sys, tempfile, time
bundle, root, target, link, ver = sys.argv[1:6]
os.makedirs(root, exist_ok=True)
if bundle:
    d = json.load(open(bundle))
    # Write the bundle under a temporary name beside its final place, then rename it.
    staging = tempfile.mkdtemp(prefix=".tmp-", dir=root)
    for name, content in d["files"].items():
        src = content if isinstance(content, str) else content.get("content", "")
        path = os.path.join(staging, name)
        with open(path, "w") as f:
            f.write(src)
        if name.endswith(".sh"):
            os.chmod(path, 0o755)  # the runner is also called directly, not only through kbc
    with open(os.path.join(staging, ".bundle_digest"), "w") as f:
        f.write(ver)
    os.chmod(staging, 0o755)
    try:
        os.rename(staging, target)
    except OSError:
        # A concurrent refresh put the same bundle in place first; it is complete.
        shutil.rmtree(staging, ignore_errors=True)
# Point $KBC at it: a new symlink renamed over the old one, one atomic step. A cache
# from before this layout (a real directory) is moved aside once and removed.
if os.path.isdir(link) and not os.path.islink(link):
    aside = f"{link}.old-{os.getpid()}"
    os.rename(link, aside)
    shutil.rmtree(aside, ignore_errors=True)
tmp_link = f"{link}.link-{os.getpid()}"
os.symlink(target, tmp_link)
os.replace(tmp_link, link)
# Keep the five newest bundles; older ones go once nothing could still be starting
# from them (an hour), and so do staging directories a killed refresh left behind.
# Other refreshes rename and remove entries concurrently, so one listed here may be
# gone a moment later: such an entry is skipped, never an error.
now = time.time()
def mtime(p):
    try:
        return os.path.getmtime(p)
    except OSError:
        return None
entries = [(p, m) for p in (os.path.join(root, n) for n in os.listdir(root)) if (m := mtime(p)) is not None]
entries.sort(key=lambda e: e[1], reverse=True)
keep = [p for p, _ in entries if not os.path.basename(p).startswith(".")][:5]
for p, m in entries:
    if p == target or p in keep:
        continue
    if now - m > 3600:
        shutil.rmtree(p, ignore_errors=True)
PY
fi
[ -z "$tmp" ] || rm -f "$tmp"
[ -f "$DIR/.bundle_digest" ] || { echo "kb-client: the bundle for $want is not in $DIR after fetching it" >&2; exit 2; }

# install.sh runs this runner once with --refresh: fetch and place the bundle, and
# restore the shim below, without running a script.
REFRESH_ONLY=0
if [ "${1:-}" = "--refresh" ]; then REFRESH_ONLY=1; shift; fi

# kbc shim self-heal: the digest self-refresh updates the bundle without re-running
# install.sh, so a clone can hold a current bundle and no `kbc`. Ensure it on every
# run: "have the client" means "have kbc". Written when missing or not executable,
# and rewritten when it is an auto-generated shim from before kbc-shim 2. A shim an
# operator changed (no "Auto-generated by" line) is left alone. Byte-identical to
# the shim install.sh writes (test_refresh_atomic.py checks it).
#
# kbc-shim 2 runs the newest runner on this machine that keeps one cache directory
# per bundle (it carries the kb-client-layout marker). An instance not redeployed yet
# serves a runner from before that layout, which would replace the cache with rm -rf
# and rewrite it in place; through the shim, it never runs. The marked runner still
# runs the scripts that instance serves.
BIN="${KBC_BIN_DIR:-$HOME/.local/bin}"
if [ ! -x "$BIN/kbc" ] || { grep -q 'Auto-generated by' "$BIN/kbc" && ! grep -q 'kbc-shim 2' "$BIN/kbc"; }; then
  mkdir -p "$BIN"
  cat > "$BIN/kbc.tmp.$$" <<'SHIM'
#!/bin/sh
# kbc — stable entrypoint for the served KB client. Auto-generated by the kb-client
# installer/runner; safe to delete (any install or kb-client.sh run restores it).
# kbc-shim 2: runs the newest runner on this machine that keeps one cache directory
# per bundle (marked kb-client-layout: per-digest), else the one the cache link
# points at. Honors KB_CLIENT_CACHE.
C="${KB_CLIENT_CACHE:-$HOME/.cache/wip-kb-client}"
R="$(ls -t "$C.d"/*/kb-client.sh 2>/dev/null | while IFS= read -r f; do
  if grep -q 'kb-client-layout: per-digest' "$f"; then printf '%s' "$f"; break; fi
done)"
exec bash "${R:-$C/kb-client.sh}" "$@"
SHIM
  chmod +x "$BIN/kbc.tmp.$$"
  mv -f "$BIN/kbc.tmp.$$" "$BIN/kbc"
  echo "kb-client: kbc shim written -> $BIN/kbc" >&2
  case ":$PATH:" in
    *":$BIN:"*) : ;;
    *) echo "kb-client: NOTE $BIN is not on PATH — add it so 'kbc' resolves: export PATH=\"\$HOME/.local/bin:\$PATH\"" >&2 ;;
  esac
fi

if [ "$REFRESH_ONLY" = 1 ]; then echo "$DIR"; exit 0; fi
[ "$#" -ge 1 ] || { echo "usage: kb-client.sh <script.py> [args...]" >&2; exit 2; }
script="$1"; shift
exec env PYTHONPATH="$DIR${PYTHONPATH:+:$PYTHONPATH}" python3 "$DIR/$script" "$@"
