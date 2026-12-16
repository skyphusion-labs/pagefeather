#!/usr/bin/env python3
"""A narrow S3 client for the run prefix `run/` of the results bucket (#2762; ernst TM-CA1216 MUST 15, 16).

The broker presigns only `box/<stem>/...` keys (its _sign refuses anything else, on purpose). The run record and COLLECT's state live under `run/`, which no box can name. This client
signs SigV4 query-string urls for exactly that prefix: GET, PUT, DELETE and a prefix LIST. The endpoint and bucket are constants passed in by the caller (config.py), never read from a
record or the environment (MUST 31.4). Nothing here prints a key, a url or an answer body. Stdlib only.
"""
import datetime
import hashlib
import hmac
import re
import urllib.error
import urllib.parse
import urllib.request

PREFIX = "run/"
UA = "conformance-collect/1"
_KEY_OK = re.compile(r"^run/[A-Za-z0-9/_.-]{1,200}$")


class R2Refused(Exception):
    pass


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

    def __init__(self, endpoint, bucket, kid, secret, opener=None):
        if urllib.parse.urlsplit(endpoint).scheme != "https":
            raise R2Refused("ENDPOINT_NOT_HTTPS")
        self.endpoint, self.bucket, self.kid, self.secret, self.opener = endpoint, bucket, kid, secret, opener or self._open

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
        return self._call("GET", key)

    def put(self, key, data):
        c, _ = self._call("PUT", key, body=data)
        return c

    def put_if_absent(self, key, data):
        """Exclusive create: `If-None-Match: *`. True created, False exists (412), None for any other answer (the caller refuses). The header is not part of the signature; R2 reads it as
        a precondition. NOT measured against the live bucket here: the first canary proves it (a second create of one key must answer 412)."""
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
        """Every key under prefix (one page of up to 1000; more than that is a refusal, a short list is never read as a whole one)."""
        c, body = self._call("GET", None, {"list-type": "2", "prefix": prefix})
        if c != 200:
            raise R2Refused("LIST_UNREADABLE")
        txt = body.decode("utf-8", "replace")
        if "<IsTruncated>true</IsTruncated>" in txt:
            raise R2Refused("LIST_TRUNCATED")
        return re.findall(r"<Key>([^<]+)</Key>", txt)
