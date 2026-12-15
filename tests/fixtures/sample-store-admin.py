#!/usr/bin/env python3
"""Prepare the pinned fixture dump and print its ID 1 login."""
from pathlib import Path
import re
import sys

USER_COLUMNS = (
    b"ID", b"user_login", b"user_pass", b"user_nicename", b"user_email",
    b"user_url", b"user_registered", b"user_activation_key",
)
QUOTED = rb"'(?:[^'\\]|\\.)*'"
FIRST_INSERT = re.compile(rb"^INSERT INTO `wp_users` (?:\(([^)]*)\) )?VALUES ", re.MULTILINE)
FIRST_ADMIN = re.compile(
    rb"\(1,'(?P<login>(?:[^'\\]|\\.)*)',(?P<password>" + QUOTED + rb"),"
    + (QUOTED + rb",") * 4 + rb"(?P<reset_key>" + QUOTED + rb"),"
)

def prepare(dump):
    insert = FIRST_INSERT.search(dump)
    columns = insert.group(1) if insert else None
    admin = FIRST_ADMIN.match(dump, insert.end()) if insert else None
    if columns is not None:
        names = tuple(name.strip().strip(b"`") for name in columns.split(b","))
        if names[:len(USER_COLUMNS)] != USER_COLUMNS:
            admin = None
    if not admin or not admin["login"]:
        raise SystemExit("sample store: no supported admin (ID 1) row in the dump; nothing loaded")
    password_start, password_end = admin.span("password")
    reset_start, reset_end = admin.span("reset_key")
    # WordPress cannot match this marker as a password hash. Remove any reset key from the fixture too.
    sanitized = dump[:password_start] + b"'!'" + dump[password_end:reset_start] + b"''" + dump[reset_end:]
    return sanitized, admin["login"]

if __name__ == "__main__":
    prepared, login = prepare(Path(sys.argv[1]).read_bytes())
    Path(sys.argv[2]).write_bytes(prepared)
    sys.stdout.buffer.write(login + b"\n")
