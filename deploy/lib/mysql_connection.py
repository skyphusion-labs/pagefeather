"""Read the external MySQL connection file used by the edge deployers."""

import json
import os
import re
import stat

HOST = re.compile(r'[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?')
SCHEMA = re.compile(r'[A-Za-z0-9_][A-Za-z0-9_-]{0,63}')
USER = re.compile(r'[A-Za-z0-9_.@-]{1,128}')
FIELDS = {'host', 'port', 'database', 'user', 'password'}


def read_connection(path):
    """Validate the input shape without accepting a credential from a public file."""
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError('Use a private file owned by the current user for MySQL credentials')
        try:
            row = json.load(source)
        except (ValueError, UnicodeError):
            raise ValueError('Invalid MySQL credential JSON') from None

    if not isinstance(row, dict) or set(row) != FIELDS:
        raise ValueError('MySQL credentials need host, port, database, user and password')
    if not all(isinstance(row[key], str) for key in FIELDS - {'port'}):
        raise ValueError('Invalid external MySQL site connection')
    if (len(row['host']) > 253 or not HOST.fullmatch(row['host']) or not SCHEMA.fullmatch(row['database'])
            or not USER.fullmatch(row['user']) or type(row['port']) is not int or not 1 <= row['port'] <= 65535
            or not row['password'] or '\x00' in row['password']):
        raise ValueError('Invalid external MySQL site connection')
    try:
        row['password'].encode('utf-8')
    except UnicodeError:
        raise ValueError('MySQL password must be valid UTF-8') from None
    return row
