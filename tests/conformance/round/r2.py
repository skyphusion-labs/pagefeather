#!/usr/bin/env python3
"""A narrow S3 client for the run prefix `run/` of the results bucket (#2762; ernst TM-CA1216 MUST 15, 16).

The broker presigns only `box/<stem>/...` keys (its _sign refuses anything else, on purpose). The run record and COLLECT's state live under `run/`, which no box can name. This client
signs SigV4 query-string urls for exactly that prefix: GET, PUT, DELETE and a prefix LIST. The endpoint and bucket are constants passed in by the caller (config.py), never read from a
record or the environment (MUST 31.4). Nothing here prints a key, a url or an answer body. Stdlib only.
"""
import datetime
import hashlib
import hmac
import html
import re
import time
import urllib.error
import urllib.parse
import urllib.request

PREFIX = "run/"
UA = "conformance-collect/1"
MAX_LIST_PAGES = 100   # 1000 keys a page: 100000 keys at most, then a refusal (a bounded read that fails closed)
_KEY_OK = re.compile(r"^run/[A-Za-z0-9/_.-]{1,200}$")


# The retry of a record GET (pagefeather#3843). Only a GET, and only on an answer that says nothing about the object: 0 (no answer), 429 and 5xx. A 404, a 403 or any other status is
# final at once, and a 200 is judged by the caller (MAC, chain). A page of a LIST is read again the same way (#4893). PUT and DELETE are sent once.
GET_WAITS = (1.0, 3.0)   # seconds before the second and the third attempt: at most 3 attempts for one object
GET_BUDGET_S = 120.0     # seconds one pass (one store object) may ADD: waits plus repeat attempts. No repeat starts at or past it


def transient(status):
    return status in (0, 429) or 500 <= status <= 599


class GetRetry:
    """call(get) -> the (status, bytes) of `get`, repeated while the status is transient. One instance per store, so the budget is per pass. After the first object that stays unread, no
    later GET of the pass is repeated. `sleep` and `clock` are TEST SEAMS."""

    def __init__(self, sleep=time.sleep, clock=time.monotonic):
        self.sleep, self.clock = sleep, clock
        self.added, self.gave_up = 0.0, False

    def __call__(self, get):
        res = get()
        for wait in GET_WAITS:
            if not transient(res[0]) or self.gave_up or self.added + wait >= GET_BUDGET_S:
                break
            t = self.clock()
            self.sleep(wait)
            res = get()
            self.added += self.clock() - t
        if transient(res[0]):
            self.gave_up = True
        return res


class R2Refused(Exception):
    """`code` is fixed text (LIST_TRUNCATED, LIST_UNREADABLE, ...), so a refusal reads by its cause, not its class name."""

    def __init__(self, code):
        Exception.__init__(self, code)
        self.code = code


def presign(method, endpoint, bucket, key, query, kid, secret, now=None, expires=300):
    """The url of one call. A key outside `run/`, or with `..` or an empty part, is refused before anything is signed. A list passes key None and a query whose prefix starts with `run/`."""
    if key is None:
        if not str((query or {}).get("prefix", "")).startswith(PREFIX):
            raise R2Refused("LIST_OUTSIDE_RUN")
        path = "/" + bucket
    else:
        if _KEY_OK.fullmatch(key) is None or any(p in ("", ".", "..") for p in key.split("/")):
            raise R2Refused("KEY_OUTSIDE_RUN")
        path = "/" + bucket + "/" + key
    t = now or datetime.datetime.now(datetime.timezone.utc)
    amz, day = t.strftime("%Y%m%dT%H%M%SZ"), t.strftime("%Y%m%d")
    host = urllib.parse.urlsplit(endpoint).netloc
    scope = "%s/auto/s3/aws4_request" % day
    qq = dict(query or {}, **{"X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": "%s/%s" % (kid, scope), "X-Amz-Date": amz, "X-Amz-Expires": str(expires), "X-Amz-SignedHeaders": "host"})
    cq = "&".join("%s=%s" % (urllib.parse.quote(k, safe="-_.~"), urllib.parse.quote(v, safe="-_.~")) for k, v in sorted(qq.items()))
    cpath = urllib.parse.quote(path, safe="/-_.~")
    creq = "\n".join([method, cpath, cq, "host:%s\n" % host, "host", "UNSIGNED-PAYLOAD"])
    sts = "\n".join(["AWS4-HMAC-SHA256", amz, scope, hashlib.sha256(creq.encode()).hexdigest()])
    k = ("AWS4" + secret).encode()
    for part in (day, "auto", "s3", "aws4_request"):
        k = hmac.new(k, part.encode(), hashlib.sha256).digest()
    sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
    return "%s%s?%s&X-Amz-Signature=%s" % (endpoint.rstrip("/"), cpath, cq, sig)


class R2:
    """get/put/delete/list on `run/`. `opener` is a TEST SEAM: opener(request) -> (status, bytes)."""

    def __init__(self, endpoint, bucket, kid, secret, opener=None, retry=None):
        if urllib.parse.urlsplit(endpoint).scheme != "https":
            raise R2Refused("ENDPOINT_NOT_HTTPS")
        self.endpoint, self.bucket, self.kid, self.secret, self.opener = endpoint, bucket, kid, secret, opener or self._open
        self.retry = retry or GetRetry()

    @staticmethod
    def _open(req):
        try:
            with urllib.request.urlopen(req, timeout=60) as x:
                return x.status, x.read()
        except urllib.error.HTTPError as e:
            return e.code, b""
        except Exception:
            return 0, b""

    def _call(self, method, key, query=None, body=None):
        url = presign(method, self.endpoint, self.bucket, key, query, self.kid, self.secret)
        return self.opener(urllib.request.Request(url, data=body, method=method, headers={"User-Agent": UA}))

    def get(self, key):
        return self.retry(lambda: self._call("GET", key))   # each attempt is signed anew

    def put(self, key, data):
        c, _ = self._call("PUT", key, body=data)
        return c

    def put_if_absent(self, key, data):
        """Exclusive create: `If-None-Match: *`. True created, False exists (412), None for any other answer (the caller refuses). The header is not part of the signature; R2 reads it as
        a precondition. Measured by the lead on 2026-12-16 on another bucket of the same account (first create True, second False/412); the results bucket is proven by the first canary (a second create of one key must answer 412) (ernst #2778 note 2)."""
        url = presign("PUT", self.endpoint, self.bucket, key, None, self.kid, self.secret)
        c, _ = self.opener(urllib.request.Request(url, data=data, method="PUT", headers={"User-Agent": UA, "If-None-Match": "*"}))
        return True if c in (200, 201) else (False if c == 412 else None)

    def delete(self, key):
        c, _ = self._call("DELETE", key)
        return c

    def exists(self, key):
        c, _ = self._call("GET", key)
        if c not in (200, 404):
            raise R2Refused("EXISTS_UNREADABLE")
        return c == 200

    def list(self, prefix):
        """Every key under prefix, following the continuation token page by page. A page that is not 200, a truncated page with no token, or more than MAX_LIST_PAGES pages is a
        refusal: a short list is never read as a whole one (MUST 27), and the key set no longer has to stay under one page (ernst #2778 finding 3)."""
        keys, token = [], None
        for _ in range(MAX_LIST_PAGES):
            q = {"list-type": "2", "prefix": prefix}
            if token:
                q["continuation-token"] = token
            c, body = self.retry(lambda: self._call("GET", None, q))
            if c != 200:
                raise R2Refused("LIST_UNREADABLE")
            txt = body.decode("utf-8", "replace")
            keys += re.findall(r"<Key>([^<]+)</Key>", txt)
            if "<IsTruncated>true</IsTruncated>" not in txt:
                return keys
            m = re.search(r"<NextContinuationToken>([^<]+)</NextContinuationToken>", txt)
            if m is None:
                raise R2Refused("LIST_TRUNCATED")
            token = html.unescape(m.group(1))
        raise R2Refused("LIST_TRUNCATED")
