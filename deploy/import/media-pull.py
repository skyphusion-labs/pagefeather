#!/usr/bin/env python3
"""Pull the uploads of one R2 media bucket to a local folder, and read two buckets back (#1750).

    media-pull.py pull   <endpoint> <bucket> <cred file> <wp-content dir> <manifest out>
    media-pull.py verify <endpoint> <bucket> <cred file> <manifest>

The two halves of "move a b-dosql site's media to a new approach A site's media bucket"
(deploy/import/media-move.sh runs them around media.sh, the existing push).

pull: lists <bucket> under uploads/ (S3 list-type=2, paged), classifies every key, then GETs each
key that media.sh would send into <wp-content dir>/uploads/<path>, and writes <manifest out>: the
keys that moved (key -> size and stored Content-Type) and the keys that did not, counted apart by reason. The ONLY requests
it sends to the source are GET (a list is a GET): there is no code path that writes, and the
caller gives it an object-read-only credential, so the bucket could not be written even by a bug.
Keys are copied as they are: HTML and SVG uploads are not filtered (design #1750, section 4). The
Content-Type each object has on the source is recorded (M14) and media.sh sends exactly that value
(R2_TYPES_FILE), never one guessed from the name. The pull lists with prefix uploads/ and reads no
other key (M12: the source also holds _snapshots/, and its credential is minted for uploads/ only).

Not pulled, and counted, never "missing" (media.sh does not send them either):
  php   a name ending .php, .phtml or .phar        dot   a name or a folder that starts with a dot
  long  a key over 1,024 bytes                      dir   a key that ends in / (a folder marker)
A key that cannot be a safe local path (an empty, "." or ".." part, a leading /, a control
character, a backslash, or two keys that differ only in case) stops the run BEFORE any download:
it is a refusal, not a skip, because writing it could leave the folder or overwrite another file.

verify: lists <bucket> under uploads/ and compares it with the manifest: the object count and the
total bytes must be equal, key by key (a missing key, a key of another size, and a key that the
manifest does not have are each named), and a HEAD of EVERY key must show the stored Content-Type on
the target. Exit 0 only when equal.

Credentials: <cred file> is the file r2_temp.py writes (shell-quoted R2_KEY_ID, R2_SECRET,
R2_SESSION_TOKEN lines). It is parsed, never sourced. curl gets the key in a config on a pipe
(-K -), never in its arguments, so it is not in ps. No value is printed.
Exit 0 ok, 1 a failure or a partial copy (the counts are named), 2 bad arguments.
"""
import concurrent.futures
import filecmp
import threading
import json
import unicodedata
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import time
import urllib.parse
import xml.etree.ElementTree as ET

sys.dont_write_bytecode = True
NS = "{http://s3.amazonaws.com/doc/2006-03-01/}"
KEY_MAX = 1024
UPLOADS = "uploads/"
PREFIX = os.environ.get("S3_PREFIX", UPLOADS)
REGION = os.environ.get("S3_REGION", "auto")
PROTOCOL = os.environ.get("MEDIA_PROTOCOL", "s3")
RETRY_S = float(os.environ.get("R2_RETRY_S", "90"))
RETRY_STEP = float(os.environ.get("R2_RETRY_STEP", "3"))
JOBS = int(os.environ.get("JOBS", "8"))
PAGE = int(os.environ.get("LIST_PAGE", "1000"))  # a test sets it small to page
TRANSIENT = {0, 429, 500, 502, 503, 504}
REFRESH = os.environ.get("R2_CRED_REFRESH", "")
REFRESH_MIN_S = float(os.environ.get("R2_REFRESH_MIN_S", "20"))
REFRESH_LOCK = threading.Lock()


def checked_prefix():
    if PREFIX and (not PREFIX.endswith("/") or any(p in ("", ".", "..") for p in PREFIX[:-1].split("/"))
                   or "\\" in PREFIX or any(ord(ch) < 32 or ord(ch) == 127 for ch in PREFIX)):
        raise SystemExit("media: S3_PREFIX must be empty or a safe directory prefix ending in /")
    return PREFIX


def validate_storage(endpoint, bucket):
    if PROTOCOL != "bunny":
        return
    url = urllib.parse.urlsplit(endpoint)
    test = (os.environ.get("BUNNY_MEDIA_TEST_LOOPBACK_HTTP") == "1"
            and url.scheme == "http" and url.hostname == "127.0.0.1")
    native = (url.scheme == "https" and url.port is None
              and re.fullmatch(r"(?:[a-z]+\.)?storage\.bunnycdn\.com", url.hostname or ""))
    if not ((test or native) and not url.username and not url.password and not url.query and not url.fragment
            and url.path in ("", "/") and re.fullmatch(r"[a-z0-9-]+", bucket)):
        raise SystemExit("media: Bunny needs its regional Storage HTTP endpoint and storage zone name")


def read_cred(path):
    if PROTOCOL == "bunny":
        info = os.stat(path, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise SystemExit("media: Bunny credential file must be private and owned by the operator")
    vals = {}
    with open(path) as fh:
        for line in fh:
            line = line.strip()
            if not line or "=" not in line:
                continue
            k, _, v = line.partition("=")
            parts = shlex.split(v)
            if k in ("R2_KEY_ID", "R2_SECRET", "R2_SESSION_TOKEN", "BUNNY_STORAGE_ACCESS_KEY") and len(parts) == 1:
                vals[k] = parts[0]
    if PROTOCOL == "bunny":
        key = vals.get("BUNNY_STORAGE_ACCESS_KEY", "")
        if not key or not re.fullmatch(r"[!-~]+", key) or any(c in key for c in '\"\\'):
            raise SystemExit("media: credential file needs a Bunny Storage access key")
        return {"BUNNY_STORAGE_ACCESS_KEY": key}
    if not vals.get("R2_KEY_ID") or not vals.get("R2_SECRET"):
        raise SystemExit("media pull: %s holds no R2_KEY_ID and R2_SECRET" % path)
    return vals


def curl_config(cred):
    if PROTOCOL == "bunny":
        return 'header = "AccessKey: %s"\n' % cred["BUNNY_STORAGE_ACCESS_KEY"]
    for v in cred.values():
        if '"' in v or "\\" in v or "\n" in v:
            raise SystemExit("media pull: a credential value has a character that cannot go in a curl config")
    cfg = 'user = "%s:%s"\n' % (cred["R2_KEY_ID"], cred["R2_SECRET"])
    if cred.get("R2_SESSION_TOKEN"):
        cfg += 'header = "x-amz-security-token: %s"\n' % cred["R2_SESSION_TOKEN"]
    return cfg


def s3_call(credfile, url, out=None, head=False):
    """GET (or, for verify on the TARGET only, HEAD) <url>, SigV4. The credential file is read again on
    every call, so a refresh reaches the next request. Returns (code, content type, body bytes; b"" when
    written to <out>). No other verb exists in this file: the source is never written."""
    cred = read_cred(credfile)
    cmd = ["curl", "-q", "-sS", "-K", "-", "-w", "\n%{http_code} %{content_type}"]
    if PROTOCOL == "s3":
        cmd += ["--aws-sigv4", f"aws:amz:{REGION}:s3"]
    if head:
        cmd += (["-o", "/dev/null", "-r", "0-0"] if PROTOCOL == "bunny" else ["-I", "-o", "/dev/null"])
    else:
        cmd += ["-X", "GET", "-o", out or "-"]
    cmd.append(url)
    # The body and the trailer share stdout when no -o file is given: the trailer follows the last newline.
    p = subprocess.run(cmd, input=curl_config(cred).encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    body, _, tail = p.stdout.rpartition(b"\n")
    try:
        code_s, _, ctype = tail.decode("utf-8", "replace").partition(" ")
        code = int(code_s)
    except ValueError:
        return 0, "", b""
    if head and PROTOCOL == "bunny":
        if code == 416:
            # An empty object can reject the byte range.
            code, ctype, _ = s3_call(credfile, url, "/dev/null")
        elif code == 206:
            code = 200
    return code, ctype.strip(), (b"" if out or head else body)


def refresh(credfile):
    """On a refusal: mint a fresh credential with R2_CRED_REFRESH, once per R2_REFRESH_MIN_S."""
    if not REFRESH:
        return
    with REFRESH_LOCK:
        try:
            if time.time() - os.path.getmtime(credfile) < REFRESH_MIN_S:
                return
        except OSError:
            pass
        print("media pull: refused: minting a fresh credential", file=sys.stderr, flush=True)
        subprocess.call(["bash", "-c", REFRESH], stdout=sys.stderr)


def get_retry(credfile, url, out=None, head=False):
    t0 = time.time()
    refreshed = False
    while True:
        code, ctype, body = s3_call(credfile, url, out, head)
        if code == 200:
            return code, ctype, body
        retry = code in TRANSIENT or code in (401, 403)  # a new temporary key can take seconds to work
        if not retry or time.time() - t0 >= RETRY_S:
            return code, ctype, body
        if code in (401, 403) and not refreshed:
            refreshed = True
            refresh(credfile)
        time.sleep(RETRY_STEP)


def list_bunny(endpoint, bucket, cred):
    """List the supported prefix one directory at a time."""
    if not PREFIX:
        raise SystemExit("media: Bunny requires a directory prefix such as uploads/")
    rows = []
    directories = [PREFIX]
    while directories:
        directory = directories.pop()
        url = f"{endpoint}/{bucket}/{urllib.parse.quote(directory, safe='/')}"
        code, _, body = get_retry(cred, url)
        if code == 404 and directory == PREFIX:
            # An empty upload tree is valid only when the zone itself is readable.
            if get_retry(cred, f"{endpoint}/{bucket}/")[0] == 200:
                return []
        if code != 200:
            raise SystemExit(f"media pull: listing {bucket} failed (HTTP {code})")
        items = json.loads(body)
        if not isinstance(items, list):
            raise SystemExit("media pull: Bunny did not return a directory listing")
        for item in items:
            name = item.get("ObjectName") if isinstance(item, dict) else None
            if (not isinstance(name, str) or not name or name in (".", "..") or "/" in name or "\\" in name
                    or any(ord(ch) < 32 or ord(ch) == 127 for ch in name)):
                raise SystemExit("media pull: Bunny returned an invalid object name")
            if item.get("IsDirectory") is True:
                directories.append(directory + name + "/")
            elif item.get("IsDirectory") is False and type(item.get("Length")) is int and item["Length"] >= 0:
                rows.append((directory + name, item["Length"]))
            else:
                raise SystemExit("media pull: Bunny returned an invalid object size or type")
    return rows


def list_bucket(endpoint, bucket, cred):  # cred: the credential FILE
    """Every (key, size) under uploads/, as the bucket lists them. Exits 1 if a page fails."""
    if PROTOCOL == "bunny":
        return list_bunny(endpoint, bucket, cred)
    rows, token = [], None
    while True:
        q = []
        if token:
            q.append("continuation-token=" + urllib.parse.quote(token, safe=""))
        q += ["encoding-type=url", "list-type=2", "max-keys=%d" % PAGE, "prefix=" + urllib.parse.quote(PREFIX, safe="")]
        code, _, body = get_retry(cred, "%s/%s?%s" % (endpoint, bucket, "&".join(q)))
        if code != 200:
            raise SystemExit("media pull: listing %s failed (HTTP %s); nothing is complete" % (bucket, code))
        if b"<!DOCTYPE" in body[:2048].upper() or b"<!ENTITY" in body.upper():
            raise SystemExit("media pull: the list of %s has a DOCTYPE or an entity; refused" % bucket)
        try:
            root = ET.fromstring(body)
        except ET.ParseError as e:
            raise SystemExit("media pull: the list of %s is not XML (%s)" % (bucket, e))
        for c in root.iter(NS + "Contents"):
            k, n = c.find(NS + "Key"), c.find(NS + "Size")
            if k is None or n is None or k.text is None:
                raise SystemExit("media pull: a list entry of %s has no key or size" % bucket)
            rows.append((urllib.parse.unquote(k.text), int(n.text)))
        if (root.findtext(NS + "IsTruncated") or "").lower() == "true":
            token = root.findtext(NS + "NextContinuationToken")
            if not token:
                raise SystemExit("media pull: %s says truncated with no continuation token" % bucket)
        else:
            return rows


def classify(rows):
    """-> (keep {key: size}, skipped {reason: n}, refused [key])."""
    keep, skipped, refused, seen = {}, {"php": 0, "dot": 0, "long": 0, "dir": 0}, [], {}
    for key, size in rows:
        if key.endswith("/"):
            skipped["dir"] += 1
            continue
        rel = key[len(PREFIX):] if key.startswith(PREFIX) else None
        parts = rel.split("/") if rel else []
        if (rel is None or not parts or any(p in ("", ".", "..") for p in parts) or "\\" in key
                or any(ord(ch) < 32 or ord(ch) == 127 for ch in key)):
            refused.append(key)
            continue
        # One spelling per folded path prefix, every folder part and not only the whole key (M13): on a
        # case-insensitive disk (APFS, NTFS) Dir/x and dir/y share a folder, and NFC and NFD names join.
        # A name that is a file in one key and a folder in another cannot be written either.
        clash = False
        for i in range(1, len(parts) + 1):
            f = "/".join(unicodedata.normalize("NFC", x).casefold() for x in parts[:i])
            spelling = "/".join(parts[:i])
            is_file = i == len(parts)
            prev = seen.get(f)
            if prev is None:
                seen[f] = (spelling, is_file, key)
            elif prev[0] != spelling or prev[1] != is_file:
                clash = True
                refused.append(prev[2])
        if clash:
            refused.append(key)
            continue
        if any(p.startswith(".") for p in parts):
            skipped["dot"] += 1
        elif parts[-1].lower().endswith((".php", ".phtml", ".phar")):
            skipped["php"] += 1
        elif max(len(key.encode()), len((UPLOADS + rel).encode())) > KEY_MAX:
            skipped["long"] += 1
        else:
            keep[key] = size
    return keep, skipped, sorted(set(refused))


def pull(endpoint, bucket, cred_file, content, manifest):
    read_cred(cred_file)  # fail early on a bad file
    rows = list_bucket(endpoint, bucket, cred_file)
    keep, skipped, refused = classify(rows)
    total = sum(keep.values())
    print("media pull: %s lists %d keys under %s: %d to pull (%d bytes), skipped php=%d dot=%d long=%d dir=%d"
          % (bucket, len(rows), PREFIX or "the bucket root", len(keep), total, skipped["php"], skipped["dot"], skipped["long"], skipped["dir"]))
    if refused:
        for k in refused[:10]:
            print("media pull: refused key %r" % k, file=sys.stderr)
        raise SystemExit("media pull: %d key(s) cannot be a safe local path; nothing was downloaded" % len(refused))
    os.makedirs(content, exist_ok=True)
    free = shutil.disk_usage(content).free
    if total * 1.1 + (1 << 20) > free:
        raise SystemExit("media pull: %d bytes to pull but %d free in %s; nothing was downloaded" % (total, free, content))
    root = os.path.realpath(content)

    types = {}

    def one(item):
        key, size = item
        dest = os.path.join(root, UPLOADS + key[len(PREFIX):])
        if os.path.commonpath([root, os.path.realpath(os.path.dirname(dest))]) != root:
            return "fail path " + key
        try:
            os.makedirs(os.path.dirname(dest), mode=0o700, exist_ok=True)
        except OSError as e:
            return "fail mkdir %s (%s)" % (key, e.strerror)
        # Create the file NEW (O_EXCL: never overwrites, never follows a link); curl then fills it.
        try:
            os.close(os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600))
        except OSError as e:
            return "fail create %s (%s)" % (key, e.strerror)
        code, ctype, _ = get_retry(cred_file, "%s/%s/%s" % (endpoint, bucket, urllib.parse.quote(key, safe="/")), dest)
        if code != 200:
            return "fail get %s %s" % (code, key)
        got = os.path.getsize(dest) if os.path.isfile(dest) else -1
        if got != size:
            return "fail size %s (listed %d, got %d)" % (key, size, got)
        types[UPLOADS + key[len(PREFIX):]] = ctype
        return "ok"

    with concurrent.futures.ThreadPoolExecutor(max_workers=JOBS) as ex:
        out = list(ex.map(one, sorted(keep.items())))
    fails = [o for o in out if o != "ok"]
    done = len(out) - len(fails)
    print("media pull: %d of %d pulled, %d failed" % (done, len(keep), len(fails)))
    if fails:
        for f in fails[:10]:
            print("media pull: " + f, file=sys.stderr)
        raise SystemExit("media pull: PARTIAL, %d of %d objects pulled, %d failed; nothing was pushed" % (done, len(keep), len(fails)))
    fd = os.open(manifest, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        json.dump({"bucket": bucket, "keep": {UPLOADS + k[len(PREFIX):]: v for k, v in keep.items()}, "types": types, "skipped": skipped, "bytes": total}, fh)
    # The stored type of every key, for media.sh (R2_TYPES_FILE): <key as media.sh --list prints it> TAB <type>.
    fd = os.open(manifest + ".types", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        for k in sorted(types):
            fh.write("%s\t%s\n" % (urllib.parse.quote(k, safe="/"), types[k]))
    return 0


def verify(endpoint, bucket, cred_file, manifest):
    read_cred(cred_file)
    with open(manifest) as fh:
        m = json.load(fh)
    want = {k: int(v) for k, v in m["keep"].items()}
    rows = list_bucket(endpoint, bucket, cred_file)
    have = {}
    for k, n in rows:
        if not k.endswith("/"):
            have[UPLOADS + k[len(PREFIX):]] = n
    wb, hb = sum(want.values()), sum(have.values())
    print("media read-back: source %s: %d objects, %d bytes (skipped apart: %s); target %s: %d objects, %d bytes"
          % (m["bucket"], len(want), wb, " ".join("%s=%d" % kv for kv in m["skipped"].items()), bucket, len(have), hb))
    missing = sorted(k for k in want if k not in have)
    wrong = sorted(k for k in want if k in have and have[k] != want[k])
    extra = sorted(k for k in have if k not in want)
    for label, ks in (("missing in the target", missing), ("another size in the target", wrong), ("in the target, not in the source", extra)):
        for k in ks[:10]:
            print("media read-back: %s: %r" % (label, k), file=sys.stderr)
    # One HEAD per key: the target must carry the type the source had (M14).
    badtype = []
    stored = m.get("types", {})

    def head(k):
        code, got, _ = get_retry(cred_file, "%s/%s/%s" % (endpoint, bucket, urllib.parse.quote(PREFIX + k[len(UPLOADS):], safe="/")), head=True)
        return None if code == 200 and got == stored[k] else "%r: source type %r, target %r (HTTP %s)" % (k, stored[k], got, code)

    with concurrent.futures.ThreadPoolExecutor(max_workers=JOBS) as ex:  # EVERY key, not one per type
        badtype = [r for r in ex.map(head, sorted(x for x in stored if x in have)) if r]
    for b in badtype:
        print("media read-back: content type differs: " + b, file=sys.stderr)
    if badtype:
        print("media read-back: NOT EQUAL: %d content type(s) differ" % len(badtype), file=sys.stderr)
        return 1
    if len(want) != len(have) or wb != hb or missing or wrong or extra:
        print("media read-back: NOT EQUAL: count %d vs %d, bytes %d vs %d, %d missing, %d other size, %d extra"
              % (len(want), len(have), wb, hb, len(missing), len(wrong), len(extra)), file=sys.stderr)
        return 1
    print("media read-back: equal (%d objects, %d bytes)" % (len(have), hb))
    return 0


def merge_uploads(source, destination):
    """Merge media into the destination without replacing conflicting copies."""
    for folder, _, files in os.walk(source):
        dest = os.path.join(destination, os.path.relpath(folder, source))
        os.makedirs(dest, exist_ok=True)
        for name in files:
            original = os.path.join(folder, name)
            target = os.path.join(dest, name)
            if os.path.exists(target):
                if not os.path.isfile(target) or not filecmp.cmp(original, target, shallow=False):
                    raise SystemExit(f"media source: conflicting files at {os.path.relpath(original, source)!r}")
            else:
                shutil.copyfile(original, target)


def download_snapshot(endpoint, bucket, credential, key, destination):
    """Read an explicitly named private Bunny SQLite snapshot."""
    validate_storage(endpoint, bucket)
    if PROTOCOL != "bunny" or not re.fullmatch(r"_snapshots/[A-Za-z0-9-]+\.sql\.gz", key):
        raise SystemExit("media: expected a Bunny SQLite snapshot key under _snapshots/")
    fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.close(fd)
    try:
        code, _, _ = get_retry(credential, f"{endpoint.rstrip('/')}/{bucket}/{key}", destination)
        if code != 200 or os.path.getsize(destination) == 0:
            raise SystemExit(f"media: could not download the requested Bunny snapshot (HTTP {code})")
    except BaseException:
        os.unlink(destination)
        raise


def main(argv):
    try:
        checked_prefix()
        if PROTOCOL not in ("s3", "bunny"):
            raise SystemExit("media: MEDIA_PROTOCOL must be s3 or bunny")
        if len(argv) == 4 and argv[1] == "curl-config":
            config = curl_config(read_cred(argv[2]))
            fd = os.open(argv[3], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w") as private:
                private.write(config)
            return 0
        if len(argv) == 3 and argv[1] == "endpoint-id":
            url = urllib.parse.urlsplit(argv[2])
            if url.scheme not in ("https", "http") or not url.hostname or url.username or url.password or url.query or url.fragment:
                raise ValueError("endpoint must be an HTTP or HTTPS URL without credentials, query, or fragment")
            port = url.port or (443 if url.scheme == "https" else 80)
            print(f"{url.scheme}://{url.hostname.rstrip('.')}:{port}{url.path.rstrip('/')}")
            return 0
        if len(argv) == 4 and argv[1] == "validate-storage":
            validate_storage(*argv[2:])
            return 0
        if not re.fullmatch(r"[A-Za-z0-9-]{1,64}", REGION):
            raise SystemExit("media: S3_REGION must contain only letters, digits or hyphens")
        if argv[1:] in (["encoded-prefix"], ["encoded-query-prefix"]):
            print(urllib.parse.quote(PREFIX, safe="/" if argv[1] == "encoded-prefix" else ""))
            return 0
        if len(argv) == 7 and argv[1] == "snapshot":
            download_snapshot(*argv[2:])
            return 0
        if len(argv) == 7 and argv[1] == "pull":
            validate_storage(*argv[2:4])
            return pull(*argv[2:])
        if len(argv) == 6 and argv[1] == "verify":
            validate_storage(*argv[2:4])
            return verify(*argv[2:])
        if len(argv) == 4 and argv[1] == "merge":
            merge_uploads(*argv[2:])
            return 0
    except (OSError, ValueError) as e:
        print(f"media source: {e}", file=sys.stderr)
        return 1
    except SystemExit as e:
        if isinstance(e.code, str):
            print(e.code, file=sys.stderr)
            return 1
        raise
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
