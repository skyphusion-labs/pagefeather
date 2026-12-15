#!/usr/bin/env python3
"""Change the site address in a WordPress SQLite file, safe for serialized data.

  search-replace.py <file.sqlite> <old-origin> <new-origin> [--dry-run]

An origin is scheme://host[:port], with no path. The script replaces the old
host with both schemes (http:// and https://) by the new origin, and also the
JSON form with "\\/" (block attributes and page builders keep URLs so). A host
that goes on (old.example.com.other.net) or has another port is not changed.

PHP serialized values are changed in place: the length of each changed string
is written again, as WP Migrate and "wp search-replace" do. A string in a
serialized value can hold a serialized value; that one is changed the same way.
A "C:" value (custom serialization) is not changed and is counted as skipped.
A value that is not serialized gets a plain replace.

Not changed: the guid column (WordPress uses it as an identifier), the
_wp_sqlite_* tables of the driver, and BLOB values. The script prints JSON:
changed rows per table and column, and the skipped values.
"""
import argparse
import json
import re
import sqlite3
import sys
from urllib.parse import urlsplit

ORIGIN_RE = re.compile(r"^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$")


class NotSerialized(Exception):
    pass


class Replacer:
    def __init__(self, old_origin, new_origin, media_bases=(), legacy_fonts=False):
        host = old_origin.split("://", 1)[1]
        replacements = {}
        needles = [host.encode()]

        def add(from_host, path, target):
            new = target.encode()
            for scheme in ("https", "http"):
                old = f"{scheme}://{from_host}{path}".encode()
                for o, n in ((old, new), (old.replace(b"/", b"\\/"), new.replace(b"/", b"\\/"))):
                    tail = b"" if path else rb"(?![A-Za-z0-9.:-])"
                    replacements[o] = (re.escape(o) + tail, n)

        add(host, "", new_origin)
        if legacy_fonts:
            add(host, "/wp-content/fonts/", new_origin + "/wp-content/uploads/fonts/")
        for media_base in media_bases:
            parts = urlsplit(media_base)
            if (not media_base.startswith(("https://", "http://"))
                    or not ORIGIN_RE.fullmatch(f"https://{parts.netloc}")
                    or parts.query or parts.fragment
                    or not re.fullmatch(r"(?:/[A-Za-z0-9._~%+/-]*)?", parts.path)
                    or any(p in (".", "..") for p in parts.path.split("/"))):
                raise ValueError("media URL must be an HTTP or HTTPS base without credentials, query or fragment")
            path = parts.path.rstrip("/") + "/"
            add(parts.netloc, path, new_origin + "/wp-content/uploads/")
            needles.append(parts.netloc.encode())

        # Apply source prefixes once. A media path on the old site wins over the site origin.
        pairs = [replacements[old] for old in sorted(replacements, key=len, reverse=True)]
        self.pattern = re.compile(b"|".join(b"(" + pattern + b")" for pattern, _ in pairs))
        self.targets = [target for _, target in pairs]
        self.needles = tuple(dict.fromkeys(needles))
        self.skipped = 0

    def plain(self, b):
        return self.pattern.sub(lambda m: self.targets[m.lastindex - 1], b)

    def value(self, b):
        """The changed bytes of one value, serialized or not."""
        if not any(needle in b for needle in self.needles):
            return b
        try:
            out, end = self.walk(b, 0)
            if end == len(b):
                return out
        except (NotSerialized, IndexError, ValueError):
            pass
        return self.plain(b)

    def walk(self, b, i):
        """Parse one serialized item at i. Returns (new bytes, end index)."""
        t = b[i:i + 2]
        if t == b"N;":
            return b"N;", i + 2
        if t in (b"b:", b"i:", b"d:", b"r:", b"R:"):
            end = b.index(b";", i) + 1
            body = b[i + 2:end - 1]
            if t == b"b:" and body not in (b"0", b"1"):
                raise NotSerialized
            if t in (b"i:", b"r:", b"R:") and not re.fullmatch(rb"-?[0-9]+", body):
                raise NotSerialized
            if t == b"d:" and not re.fullmatch(rb"-?([0-9.]+(E[+-]?[0-9]+)?|INF|NAN)", body):
                raise NotSerialized
            return b[i:end], end
        if t in (b"s:", b"E:"):
            colon = b.index(b":", i + 2)
            n = int(b[i + 2:colon])
            start = colon + 2
            if b[colon + 1:start] != b'"' or b[start + n:start + n + 2] != b'";':
                raise NotSerialized
            payload = b[start:start + n]
            if t == b"s:":
                payload = self.value(payload)
            return t + str(len(payload)).encode() + b':"' + payload + b'";', start + n + 2
        if t == b"a:":
            colon = b.index(b":", i + 2)
            count = int(b[i + 2:colon])
            if b[colon + 1:colon + 2] != b"{":
                raise NotSerialized
            return self.items(b, i, colon + 2, count * 2)
        if t == b"O:":
            colon = b.index(b":", i + 2)
            n = int(b[i + 2:colon])
            j = colon + 2 + n  # after the class name
            if b[j:j + 2] != b'":':
                raise NotSerialized
            colon2 = b.index(b":", j + 2)
            count = int(b[j + 2:colon2])
            if b[colon2 + 1:colon2 + 2] != b"{":
                raise NotSerialized
            return self.items(b, i, colon2 + 2, count * 2)
        if t == b"C:":
            colon = b.index(b":", i + 2)
            n = int(b[i + 2:colon])
            j = colon + 2 + n
            colon2 = b.index(b":", j + 2)
            m = int(b[j + 2:colon2])
            end = colon2 + 2 + m + 1
            if b[end - 1:end] != b"}":
                raise NotSerialized
            if any(needle in b[i:end] for needle in self.needles):
                self.skipped += 1
            return b[i:end], end
        raise NotSerialized

    def items(self, b, i, body, n):
        """n items from body, then "}". The head b[i:body] is kept."""
        parts = [b[i:body]]
        j = body
        for _ in range(n):
            out, j = self.walk(b, j)
            parts.append(out)
        if b[j:j + 1] != b"}":
            raise NotSerialized
        parts.append(b"}")
        return b"".join(parts), j + 1


def qid(name):
    return '"' + name.replace('"', '""') + '"'


def run(path, old_origin, new_origin, dry_run, media_bases=(), legacy_fonts=False):
    for o in (old_origin, new_origin):
        if not ORIGIN_RE.match(o):
            sys.exit(f"not an origin (scheme://host[:port], no path): {o!r}")
    r = Replacer(old_origin, new_origin, media_bases, legacy_fonts)
    con = sqlite3.connect(path)
    con.text_factory = bytes
    tables = [bytes(n).decode() for (n,) in con.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' "
        "AND name NOT LIKE '\\_wp\\_sqlite\\_%' ESCAPE '\\' ORDER BY name")]
    changed = {}
    for t in tables:
        cols = [bytes(c[1]).decode() for c in con.execute(f"PRAGMA table_info({qid(t)})")]
        for c in cols:
            if c.lower() == "guid":
                continue
            col = qid(c)
            has_url = " OR ".join(f"instr({col}, ?) > 0" for _ in r.needles)
            rows = con.execute(
                f"SELECT rowid, {col} FROM {qid(t)} WHERE typeof({col}) = 'text' AND ({has_url})",
                tuple(needle.decode() for needle in r.needles)).fetchall()
            n = 0
            for rowid, v in rows:
                new = r.value(bytes(v))
                if new != v:
                    n += 1
                    if not dry_run:
                        con.execute(f"UPDATE {qid(t)} SET {qid(c)} = ? WHERE rowid = ?", (new.decode("utf-8"), rowid))
            if n:
                changed[f"{t}.{c}"] = n
    if not dry_run:
        con.commit()
    con.close()
    print(json.dumps({"dry_run": dry_run, "changed": changed, "skipped_custom_serialized": r.skipped}, indent=1))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database")
    parser.add_argument("old_origin")
    parser.add_argument("new_origin")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--media-from-url", action="append", default=[])
    parser.add_argument("--legacy-fonts", action="store_true")
    args = parser.parse_args()
    try:
        run(args.database, args.old_origin, args.new_origin, args.dry_run, args.media_from_url, args.legacy_fonts)
    except ValueError as error:
        sys.exit(f"search-replace: {error}")
