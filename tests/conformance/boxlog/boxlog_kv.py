#!/usr/bin/env python3
"""The per-box bearer registry of the box log stream (pf#3323, epic pf#3327, ernst TM-BS1219 N2, N9, N10, SM-05, SM-08, SM-18 to SM-20).

The Worker (pf-box-log) holds no key. A box is let in only when KV `box:<stem>` holds {"h": sha256hex(bearer), "run": <run id>} and the bearer in the request hashes to `h`.
START writes that key for one box (register), COLLECT and START's own teardown delete it (unregister) and read it back 404. Both use CF_BOXLOG_KV_TOKEN (Workers KV Storage
Write), which nothing else holds. The namespace id is a repo constant (contract.KV_NAMESPACE_ID): a Cloudflare token cannot be scoped to one namespace, so the code is the scope.

  register(token, stem, run, bearer, expires_epoch, now, transport)  -> True, or raises Refused (nothing is returned from the API)
  unregister(token, stem, transport)                                 -> {"delete": code, "get": code, "gone": bool}; gone only when the read-back answers 404

`transport(method, url, headers, body_bytes) -> (status, body_bytes)` is injectable; the default uses urllib with no redirects. No value is ever printed or put in an exception.
Stdlib only; runs under `python3 -I`.
"""
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.append(HERE)
import contract as C  # noqa: E402

STEM_RE = re.compile(r"cq[a-z0-9]{4}[pw]-b[0-9]{2}")        # the same grammar as round/kinds.STEM_RE (a test asserts it)
RUN_RE = re.compile(r"run[0-9a-f]{12}")                       # round/record.RUN_ID_RE
BEARER_RE = re.compile(r"[0-9a-f]{64}")
KV_MIN_TTL = 60                                               # Cloudflare refuses an expiration less than 60 s ahead
API = "https://api.cloudflare.com/client/v4"
UA = "conformance-boxlog/1"


class Refused(Exception):
    """A refusal with fixed text: never a token, a bearer or an API answer."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def urllib_transport(method, url, headers, body=None, timeout=30):
    h = dict(headers)
    h["User-Agent"] = UA
    req = urllib.request.Request(url, data=body, method=method, headers=h)
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(req, timeout=timeout) as x:
            return x.status, x.read()
    except urllib.error.HTTPError as e:
        try:
            return e.code, e.read()
        except Exception:
            return e.code, b""
    except Exception:
        return 0, b""


def key_of(stem):
    """`box:<stem>`, only for a stem of the box grammar (SM-08): checked before any URL or key is made."""
    if not isinstance(stem, str) or STEM_RE.fullmatch(stem) is None:
        raise Refused("stem is outside the box grammar")
    return C.KV_KEY_PREFIX + stem   # the one prefix: contract.py names it, contract_test.py ties the Worker to it (pf#3387)


def url_of(stem, expiration=None):
    u = "%s/accounts/%s/storage/kv/namespaces/%s/values/%s" % (API, C.ACCOUNT, C.KV_NAMESPACE_ID, urllib.parse.quote(key_of(stem), safe=""))
    if expiration is not None:
        u += "?expiration=%d" % expiration
    return u


def sha256hex(bearer):
    return hashlib.sha256(bearer.encode()).hexdigest()


def record_bytes(bearer, run):
    """The value of `box:<stem>`: exactly the two keys the Worker's parser demands."""
    if not isinstance(bearer, str) or BEARER_RE.fullmatch(bearer) is None:
        raise Refused("bearer is not 64 lowercase hex")
    if not isinstance(run, str) or RUN_RE.fullmatch(run) is None:
        raise Refused("run id is not in the grammar")
    return json.dumps({"h": sha256hex(bearer), "run": run}, sort_keys=True, separators=(",", ":")).encode()


def check_expiration(expires_epoch, now):
    """The expiration of the key is the box token's own end (SM-05). No end, an end under a minute away, or one past KV_TTL_MAX from now is refused."""
    if isinstance(expires_epoch, bool) or not isinstance(expires_epoch, (int, float)):
        raise Refused("the box token has no expiration")
    exp = int(expires_epoch)
    if exp - int(now) < KV_MIN_TTL:
        raise Refused("the box token expires too soon for a registry key")
    if exp - int(now) > C.KV_TTL_MAX:
        raise Refused("the box token lives past the registry limit")
    return exp


def _auth(token):
    if not isinstance(token, str) or not token:
        raise Refused("no KV token")
    return {"Authorization": "Bearer " + token}


def register(token, stem, run, bearer, expires_epoch, now, transport=urllib_transport):
    """PUT `box:<stem>` with the expiration, then read it back and compare the bytes. Anything else raises Refused (the caller treats a failed register as no stream: the box still runs)."""
    h = _auth(token)
    body = record_bytes(bearer, run)
    exp = check_expiration(expires_epoch, now)
    c, _ = transport("PUT", url_of(stem, exp), dict(h, **{"Content-Type": "text/plain"}), body)
    if c != 200:
        raise Refused("the registry PUT did not answer 200")
    c2, got = transport("GET", url_of(stem), h, None)
    if c2 != 200 or got != body:
        raise Refused("the registry key did not read back")
    return True


def unregister(token, stem, transport=urllib_transport):
    """DELETE `box:<stem>` and read it back: gone only on a 404. A 200 after the DELETE (the key is still there) is not gone."""
    h = _auth(token)
    url = url_of(stem)
    dc, _ = transport("DELETE", url, h, None)
    gc, _ = transport("GET", url, h, None)
    return {"delete": dc, "get": gc, "gone": gc == 404}
