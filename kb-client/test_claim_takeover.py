#!/usr/bin/env python3
"""Offline test: `kb-write.py CLAIM … --takeover` sends takeover only on an acquire
that carries a --note, and refuses before any request otherwise (exit 2). Without
--takeover no takeover key is sent, so an acquire over another holder's recently
lapsed claim is refused by the gateway.

No network — run: `python3 kb-client/test_claim_takeover.py`.
"""
import argparse
import contextlib
import importlib.util
import io
import os

_here = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("kb_write", os.path.join(_here, "kb-write.py"))
kw = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(kw)

_fails = []
_sent = []


def fake_post(path, body, *_a, **_k):
    _sent.append((path, body))
    return {"claim": {"state": "active"}, "claims": []}


kw.gw_post = fake_post


def run(action, takeover, note):
    _sent.clear()
    args = argparse.Namespace(file=action, source="1561", target="implement", holder="BE-YAC-T",
                              note=note, takeover=takeover, namespace=None, format="text")
    with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
        return kw.cmd_claim(args)


for name, action, takeover, note, want_exit, want_takeover in [
    ("takeover with a note", "acquire", True, "holder confirmed stopped", 0, True),
    ("takeover without a note", "acquire", True, None, 2, None),
    ("takeover with a blank note", "acquire", True, "  ", 2, None),
    ("takeover on renew", "renew", True, "why", 2, None),
    ("plain acquire", "acquire", False, None, 0, False),
]:
    got = run(action, takeover, note)
    if got != want_exit:
        _fails.append(f"{name}: exit {got}, want {want_exit}")
    if want_takeover is None:
        if _sent:
            _fails.append(f"{name}: a request was sent")
    elif not _sent or ("takeover" in _sent[0][1]) != want_takeover:
        _fails.append(f"{name}: takeover sent {bool(_sent and 'takeover' in _sent[0][1])}, want {want_takeover}")

if _fails:
    print("FAIL:")
    for f in _fails:
        print("  -", f)
    raise SystemExit(1)
print("OK — --takeover goes out only on an acquire with a note")
