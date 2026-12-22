#!/usr/bin/env python3
"""The R2 store of the run record (#2761; ernst TM-CA1216 MUST 15, 16, 26, 31.4). Stdlib only; runs under `python3 -I`.

A small S3 client (AWS Signature V4, header form) that can touch ONLY keys under the record prefix `run/` (record.RECORD_PREFIX). It is not the broker's presigner: that one
signs only `box/<stem>/` keys for the box and for the sweep, and refuses `run/`. The two are kept apart on purpose (MUST 16): a box never holds a url this class made, and this
class can never name a box key.

The endpoint and bucket are CONSTANTS passed in by START from config.py (MUST 31.4); the key pair is the pinned secret pair. Every call goes through `transport(method, url,
headers, body) -> (status, bytes)`, so the tests run against a fake and the real one is `urllib`. The exclusive lock is `put_if_absent`: PUT with `If-None-Match: *`; R2 answers
412 when the key exists, and anything but 200 or 412 is an error, never read as "the lock is free" or "held".

No request, response body or url is ever logged or echoed. A refusal is a `Refused` with a fixed code.
"""
import datetime
import hashlib
import hmac
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from kinds import Refused  # noqa: E402
import record as R  # noqa: E402
from r2 import GetRetry  # noqa: E402

ENDPOINT_RE = re.compile(r"^https://[0-9a-f]{32}\.r2\.cloudflarestorage\.com$")
BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9-]{2,62}$")
REGION, SERVICE = "auto", "s3"
EMPTY_SHA = hashlib.sha256(b"").hexdigest()
UA = "conformance-start/1"


def urllib_transport(method, url, headers, body):
    """The real transport. Returns (status, bytes); a network failure is (0, b"")."""
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as x:
            return x.status, x.read()
    except urllib.error.HTTPError as e:
        try:
            return e.code, e.read()
        except OSError:
            return e.code, b""
    except Exception:
        return 0, b""


def _hm(k, msg):
    return hmac.new(k, msg.encode(), hashlib.sha256).digest()


def sign_headers(method, url, headers, payload_sha, key_id, secret, now, region=REGION):
    """AWS SigV4 `Authorization` and the headers it covers. `headers` are the extra headers to sign (lower-case names); host, x-amz-date and x-amz-content-sha256 are added. Returns the
    full header dict. Pure: `now` is a datetime (UTC)."""
    sp = urllib.parse.urlsplit(url)
    amz, day = now.strftime("%Y%m%dT%H%M%SZ"), now.strftime("%Y%m%d")
    h = {k.lower(): str(v).strip() for k, v in headers.items()}
    h.update({"host": sp.netloc, "x-amz-date": amz, "x-amz-content-sha256": payload_sha})
    names = sorted(h)
    canon_h = "".join("%s:%s\n" % (n, h[n]) for n in names)
    q = urllib.parse.parse_qsl(sp.query, keep_blank_values=True)
    cq = "&".join("%s=%s" % (urllib.parse.quote(k, safe="-_.~"), urllib.parse.quote(v, safe="-_.~")) for k, v in sorted(q))
    cpath = urllib.parse.quote(urllib.parse.unquote(sp.path) or "/", safe="/-_.~")
    creq = "\n".join([method, cpath, cq, canon_h, ";".join(names), payload_sha])
    scope = "%s/%s/%s/aws4_request" % (day, region, SERVICE)
    sts = "\n".join(["AWS4-HMAC-SHA256", amz, scope, hashlib.sha256(creq.encode()).hexdigest()])
    k = ("AWS4" + secret).encode()
    for part in (day, region, SERVICE, "aws4_request"):
        k = _hm(k, part)
    sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
    h["authorization"] = "AWS4-HMAC-SHA256 Credential=%s/%s,SignedHeaders=%s,Signature=%s" % (key_id, scope, ";".join(names), sig)
    return h


class RecordStore:
    """get / put / put_if_absent / delete / exists / list_keys over `run/` keys only. The two methods acquire_lock and release_lock need (put_if_absent, delete, exists) are here."""

    def __init__(self, endpoint, bucket, key_id, secret, transport=urllib_transport, clock=None, retry=None):
        if not isinstance(endpoint, str) or ENDPOINT_RE.fullmatch(endpoint) is None:
            raise Refused("STORE_ENDPOINT_BAD", "the results endpoint is not https://<32 hex>.r2.cloudflarestorage.com")
        if not isinstance(bucket, str) or BUCKET_RE.fullmatch(bucket) is None:
            raise Refused("STORE_BUCKET_BAD", "the results bucket name is not a bucket name")
        if not key_id or not secret or not isinstance(key_id, str) or not isinstance(secret, str):
            raise Refused("STORE_KEY_ABSENT", "the R2 key pair is absent")
        self.endpoint, self.bucket, self._kid, self._sec = endpoint, bucket, key_id, secret
        self.transport = transport
        self.retry = retry or GetRetry()
        self.clock = clock or (lambda: datetime.datetime.now(datetime.timezone.utc))

    def _key_ok(self, key):
        """The ONLY keys this class touches: under run/, plain path parts. A box key, a `..`, an empty part or a NUL is refused before any request."""
        if not isinstance(key, str) or not key.startswith(R.RECORD_PREFIX) or "\x00" in key:
            raise Refused("STORE_KEY_BAD", "a record key is not under the record prefix")
        if any(p in ("", ".", "..") for p in key.split("/")):
            raise Refused("STORE_KEY_BAD", "a record key has an empty or dot part")
        return key

    def _call(self, method, key, body=b"", extra=None, query=None):
        path = "/%s/%s" % (self.bucket, key) if key else "/%s" % self.bucket
        url = self.endpoint + urllib.parse.quote(path, safe="/-_.~") + (("?" + urllib.parse.urlencode(sorted(query.items()), quote_via=urllib.parse.quote)) if query else "")
        psha = hashlib.sha256(body).hexdigest() if body else EMPTY_SHA
        hdr = sign_headers(method, url, extra or {}, psha, self._kid, self._sec, self.clock())
        hdr["user-agent"] = UA
        return self.transport(method, url, hdr, body or None)

    def get(self, key):
        """(status, bytes). 200 body; 404 absent (b""); anything else is an error the caller treats as "could not read", never as absent."""
        k = self._key_ok(key)
        return self.retry(lambda: self._call("GET", k))   # pagefeather#3843: repeats only on 0, 429 and 5xx; each attempt is signed anew

    def put(self, key, body):
        c, _ = self._call("PUT", self._key_ok(key), bytes(body))
        if c != 200:
            raise Refused("STORE_PUT_FAILED", "a record write was not accepted")
        return True

    def put_if_absent(self, key, body):
        """True when created, False when the key exists (412). Any other answer is an error: the lock is never judged free on an unreadable answer."""
        c, _ = self._call("PUT", self._key_ok(key), bytes(body), {"if-none-match": "*"})
        if c == 200:
            return True
        if c == 412:
            return False
        raise Refused("STORE_LOCK_UNREADABLE", "the lock write answered neither created nor exists")

    def delete(self, key):
        c, _ = self._call("DELETE", self._key_ok(key))
        if c not in (200, 204, 404):
            raise Refused("STORE_DELETE_FAILED", "a record delete was not accepted")

    def exists(self, key):
        c, _ = self._call("GET", self._key_ok(key))
        if c == 200:
            return True
        if c == 404:
            return False
        raise Refused("STORE_READ_FAILED", "a record read answered neither found nor absent")

    def list_keys(self, prefix):
        """Keys under `prefix` (must itself be under run/). A list that cannot be read, or that is truncated, is an error: a short list is never read as the whole one."""
        self._key_ok(prefix.rstrip("/") + "/x")
        out, token = [], None
        for _ in range(20):
            q = {"list-type": "2", "prefix": prefix}
            if token:
                q["continuation-token"] = token
            c, body = self._call("GET", None, query=q)
            if c != 200:
                raise Refused("STORE_READ_FAILED", "a record list could not be read")
            text = body.decode("utf-8", "replace")
            out += re.findall(r"<Key>([^<]+)</Key>", text)
            m = re.search(r"<NextContinuationToken>([^<]+)</NextContinuationToken>", text)
            if "<IsTruncated>true</IsTruncated>" in text and m:
                token = m.group(1)
                continue
            if "<IsTruncated>true</IsTruncated>" in text:
                raise Refused("STORE_READ_FAILED", "a record list is truncated with no continuation")
            return out
        raise Refused("STORE_READ_FAILED", "a record list has too many pages")
