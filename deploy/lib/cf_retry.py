"""cf_retry: the one way deploy Python calls the Cloudflare API (#2078).

The shell twin is deploy/lib/cf-api.sh (cf_curl) and the Node twin is cfRetryFetch in deploy/provision/cf.mjs; all three
follow the same rule and pass the same cases (deploy/lib/cf-retry-vectors.json). The rule is written out in cf-api.sh.

    import cf_retry
    with cf_retry.urlopen(req, timeout=60) as r: ...            # a drop-in for urllib.request.urlopen
    cf_retry.urlopen(req, timeout=60, idempotent=True)          # a PATCH or POST that is safe to send again

A caller puts deploy/lib on sys.path first (its own directory, then ../lib or ../../lib).
On success it returns a response with .status, .headers, .read(), .getcode(), .getheader() and .info(), usable in a
`with`. When the tries run out it raises what urllib would have raised for the last try (an HTTPError whose .read()
still gives the body, or the network error), so the caller's failure path runs unchanged.
Python 3.8 or later; standard library only.
"""
import email.message
import http.client
import io
import os
import re
import socket
import ssl
import sys
import time
import urllib.error
import urllib.request


# Rollback bundles and operator tools also ship cf_retry.py alone (#3786).
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def opener_for_context(context):
    return urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=context)).open


urlopen_no_redirect = urllib.request.build_opener(NoRedirect()).open

TRIES = 4
BASE_S = 2
RETRY_AFTER_MAX_S = 60
IDEMPOTENT = ("GET", "HEAD", "PUT", "DELETE", "OPTIONS")
_CODE_10002 = re.compile(rb'"code"\s*:\s*10002(?![0-9])')
_ACCT = re.compile(r"/accounts/[^/]+")


def _env_int(name, default, cap=None):
    """Digits only, else the default; tries are capped (ernst rt1209 #4)."""
    v = os.environ.get(name, "")
    if not re.fullmatch(r"[0-9]{1,6}", v):
        return default
    n = int(v)
    return min(max(n, 1), cap) if cap else n


def api_path(url):
    """The path a retry line prints: no scheme, host, /client/v4 or query string; the account id masked."""
    u = url.split("://", 1)[-1]
    u = "/" + u.split("/", 1)[1] if "/" in u else "/"
    u = u.split("?", 1)[0]
    if u.startswith("/client/v4"):
        u = u[len("/client/v4"):]
    return _ACCT.sub("/accounts/<acct>", u)


class Response:
    """The body read in full, so a drop while reading is a retried failure, not the caller's."""

    def __init__(self, status, headers, body, url):
        self.status = self.code = status
        self.headers = headers
        self.url = url
        self._b = io.BytesIO(body)

    def read(self, n=-1):
        return self._b.read(n)

    def getcode(self):
        return self.status

    def getheader(self, name, default=None):
        return self.headers.get(name, default) if self.headers is not None else default

    def info(self):
        return self.headers

    def geturl(self):
        return self.url

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def error_kind(e):
    """connect (never sent), timeout, drop, or None when e is not a network error."""
    if isinstance(e, urllib.error.HTTPError):
        return None
    if isinstance(e, urllib.error.URLError):
        e = e.reason
    if isinstance(e, (socket.timeout, TimeoutError)):
        return "timeout"
    # Only a refused connection, a name that did not resolve or a certificate that did not verify is "never sent".
    # Any other TLS error can come while the answer is read, after Cloudflare acted (ernst rt1209 #5): a drop.
    if isinstance(e, (ConnectionRefusedError, socket.gaierror, ssl.SSLCertVerificationError)):
        return "connect"
    if isinstance(e, (ConnectionError, http.client.HTTPException, OSError)):
        return "drop"
    return None


def urlopen(req, data=None, timeout=60, *, idempotent=False, opener=None, sleep=None, log=None, context=None):
    if isinstance(req, str):
        req = urllib.request.Request(req, data=data)
    elif data is not None:
        req.data = data
    # A file or an iterator body is used up by the first try (ernst rt1209 #6): read it into bytes once.
    if req.data is not None and not isinstance(req.data, (bytes, bytearray, memoryview, str)):
        req.data = req.data.read() if hasattr(req.data, "read") else b"".join(bytes(c) for c in req.data)
    # Never forward an API credential to a redirect target (#3786).
    if opener is None:
        opener = urlopen_no_redirect if context is None else opener_for_context(context)
        context = None
    sleep = sleep or time.sleep
    log = log or (lambda m: print(m, file=sys.stderr, flush=True))
    tries = _env_int("CF_RETRY_TRIES", TRIES, cap=10)
    base = _env_int("CF_RETRY_BASE_S", BASE_S)
    ramax = _env_int("CF_RETRY_AFTER_MAX_S", RETRY_AFTER_MAX_S)
    method = req.get_method().upper()
    idem = bool(idempotent) or method in IDEMPOTENT
    path = api_path(req.full_url)
    kw = {"timeout": timeout}
    if context is not None:
        kw["context"] = context
    t = 1
    while True:
        status, headers, body, exc, raised = None, None, b"", None, False
        try:
            with opener(req, **kw) as r:
                status, headers, body = r.status, r.headers, r.read()
        except urllib.error.HTTPError as e:
            status, headers, raised = e.code, e.headers, True
            try:
                body = e.read() or b""
            except Exception:
                body = b""
        except Exception as e:  # noqa: BLE001 -- classified below; anything else is re-raised as it was
            if error_kind(e) is None:
                raise
            exc = e
        why, anytime = None, False
        if exc is not None:
            kind = error_kind(exc)
            why = {"connect": "no connection", "timeout": "a timeout", "drop": "a dropped connection"}[kind]
            why += " (%s)" % type(exc.reason if isinstance(exc, urllib.error.URLError) else exc).__name__
            anytime = kind == "connect"
        elif status == 429:
            why, anytime = "HTTP 429", True
        elif not 300 <= status < 400 and _CODE_10002.search(body or b""):
            why = "HTTP %d (Cloudflare code 10002)" % status
        elif 500 <= status <= 599:
            why = "HTTP %d" % status
        give_up = False
        if why is not None and not anytime and not idem:
            log("cf api: %s %s answered %s on try %d; not retried (%s is not idempotent here)" % (method, path, why, t, method))
            give_up = True
        elif why is not None and t >= tries:
            log("cf api: %s %s answered %s on try %d of %d; no tries left" % (method, path, why, t, tries))
            give_up = True
        if why is None or give_up:
            if exc is not None:
                raise exc
            if raised:
                raise urllib.error.HTTPError(req.full_url, status, "HTTP %d" % status, headers or email.message.Message(), io.BytesIO(body))
            return Response(status, headers, body, req.full_url)
        wait = base * (1 << (t - 1))
        if status == 429 and headers is not None:
            ra = (headers.get("Retry-After") or "").strip()
            if re.fullmatch(r"[0-9]{1,9}", ra):
                wait = min(int(ra), ramax)
        log("cf api: %s %s answered %s on try %d of %d; retrying in %d s" % (method, path, why, t, tries, wait))
        sleep(wait)
        t += 1
