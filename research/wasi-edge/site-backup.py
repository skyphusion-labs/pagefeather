"""Export or restore a disposable FastEdge WordPress fixture."""

import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

IMPORT = Path(__file__).resolve().parents[2] / 'deploy' / 'import'
SNAPSHOT_LIMIT = 256 * 1024 - 1
ASSET_LIMIT = 64 * 1024
TRANSFER_LIMIT = 2 * SNAPSHOT_LIMIT + 128 * 1024
HANDOFF_ROUTE = '/fixture/site-jobs/handoff'
HANDOFF_TABLE = 'pagefeather_wasi_handoff'
BRIDGE_ORIGIN = re.compile(r'https://pf-wasi-db-[a-f0-9]{12}\.[a-z0-9-]+\.workers\.dev')
ATTACHMENT = re.compile(r'(?:[0-9]{4}/[0-9]{2}/)?([a-f0-9]{64})\.png')
FONT = re.compile(r'([a-f0-9]{64})\.woff2')


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Bridge:
    def __init__(self, path):
        config = json.loads(path.read_text())
        if not isinstance(config, dict):
            raise ValueError('Invalid disposable bridge settings')
        self.origin = config.get('origin')
        secret = config.get('secret')
        if (not isinstance(self.origin, str) or not BRIDGE_ORIGIN.fullmatch(self.origin)
                or not isinstance(secret, str) or not re.fullmatch(r'[a-f0-9]{64}', secret)):
            raise ValueError('Invalid disposable bridge settings')
        self.authorization = 'Bearer ' + secret
        self.http = build_opener(ProxyHandler({}), NoRedirect())

    def request(self, route, statuses, *, data=None, revision=None, limit=SNAPSHOT_LIMIT, method=None):
        headers = {'Authorization': self.authorization, 'User-Agent': 'Pagefeather-WASI-fixture/1.0'}
        if data is not None:
            headers['Content-Type'] = 'application/octet-stream'
        if revision is not None:
            headers['If-Match'] = f'"{revision}"'
        try:
            reply = self.http.open(Request(self.origin + route, headers=headers, data=data, method=method), timeout=10)
        except HTTPError as error:
            reply = error
        with reply:
            if reply.status not in statuses:
                raise RuntimeError(f'Disposable bridge returned HTTP {reply.status}')
            content = reply.read(limit + 1)
            if len(content) > limit:
                raise ValueError('Bridge content exceeds the fixture limit')
            return content, reply.headers.get('ETag')


def fixture_tables(database):
    return [row[0] for row in database.execute(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'wp_*' ORDER BY name"
    )]


def identifier(name):
    return '"' + name.replace('"', '""') + '"'


def install_rows(database, snapshot):
    if not isinstance(snapshot, dict) or list(snapshot) != fixture_tables(database):
        raise ValueError('Site snapshot does not match the staged WordPress schema')
    with database:
        for table, rows in snapshot.items():
            name = identifier(table)
            columns = database.execute(f'PRAGMA table_info({name})').fetchall()
            if not isinstance(rows, list) or any(not isinstance(row, list) or len(row) != len(columns) for row in rows):
                raise ValueError('Site snapshot row does not match the WordPress schema')
            fields = ', '.join('?' for _ in columns)
            database.execute(f'DELETE FROM {name}')
            database.executemany(f'INSERT INTO {name} VALUES ({fields})', rows)


def asset_paths(database):
    paths = {}
    for key, value in database.execute(
        "SELECT meta_key, meta_value FROM wp_postmeta WHERE meta_key IN ('_wp_attached_file', '_wp_font_face_file')"
    ):
        mime_path = FONT if key == '_wp_font_face_file' else ATTACHMENT
        match = mime_path.fullmatch(value) if isinstance(value, str) else None
        if match is None:
            raise ValueError('Site includes a file outside the FastEdge fixture upload format')
        directory = 'uploads/fonts/' if key == '_wp_font_face_file' else 'uploads/'
        paths[directory + value] = match[1]
    return paths


def check_asset(content, digest):
    if not 0 < len(content) <= ASSET_LIMIT or hashlib.sha256(content).hexdigest() != digest:
        raise ValueError('Backup asset does not match its recorded checksum or size')


def import_tool(script, *arguments):
    command = [sys.executable, str(IMPORT / script), *(str(item) for item in arguments)]
    subprocess.run(command, check=True, stdout=subprocess.DEVNULL)


def has_site_jobs(snapshot):
    for _, name, value, *_ in snapshot.get('wp_options', []):
        if name.startswith('pagefeather_wasi_mail_') or name == 'cron' and 'pagefeather_wasi_send_fixture' in value:
            return True
    return False


def export_site(bridge, seed, bundle, *, handoff=False):
    if bundle.exists():
        raise FileExistsError('The transfer bundle path already exists')
    receipts = None
    if handoff:
        content, revision = bridge.request(HANDOFF_ROUTE, {200}, method='POST', limit=TRANSFER_LIMIT)
        payload = json.loads(content)
        snapshot, receipts = json.loads(payload['snapshot']), payload['receipts']
        if not isinstance(receipts, list):
            raise ValueError('Invalid mail ledger from the site jobs bridge')
    else:
        content, revision = bridge.request('/fixture', {200})
        snapshot = json.loads(content)
        if has_site_jobs(snapshot):
            raise ValueError('Export of this site requires --handoff-site-jobs to preserve its mail receipts')
    if not isinstance(revision, str) or not re.fullmatch(r'"[1-9][0-9]{0,8}"', revision):
        raise ValueError('Site backup did not receive a saved snapshot revision')
    with tempfile.TemporaryDirectory(prefix='pf-wasi-export-') as directory:
        work = Path(directory)
        database_path = work / 'site.sqlite'
        shutil.copyfile(seed, database_path)
        with sqlite3.connect(database_path) as database:
            install_rows(database, snapshot)
            paths = asset_paths(database)
            if receipts is not None:
                with database:
                    database.execute(f'CREATE TABLE {HANDOFF_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), receipts TEXT NOT NULL)')
                    database.execute(f'INSERT INTO {HANDOFF_TABLE} VALUES (1, ?)', (json.dumps(receipts),))
        archive = work / 'wp-content.tar.gz'
        with tarfile.open(archive, 'w:gz') as tar:
            for path, digest in sorted(paths.items()):
                file_data, _ = bridge.request('/fixture/asset/' + digest, {200}, limit=ASSET_LIMIT)
                check_asset(file_data, digest)
                info = tarfile.TarInfo(path)
                info.size = len(file_data)
                info.mode = 0o600
                tar.addfile(info, io.BytesIO(file_data))
        import_tool('transfer-bundle.py', 'pack', '--sqlite', database_path, '--content', archive, '--out', bundle)
    result = {'revision': int(revision.strip('"')), 'files': len(paths)}
    if receipts is not None:
        result.update(mail_receipts=len(receipts), source_frozen=True)
    return result


def staged_assets(archive, paths):
    seen = {}
    with tarfile.open(archive, 'r|gz') as tar:
        for member in tar:
            digest = paths.get(member.name)
            if not digest or member.name in seen or not member.isreg() or not 0 < member.size <= ASSET_LIMIT:
                raise ValueError('Backup contains an unexpected WordPress file')
            with tar.extractfile(member) as source:
                file_data = source.read(ASSET_LIMIT + 1)
            check_asset(file_data, digest)
            seen[member.name] = file_data
    if seen.keys() != paths.keys():
        raise ValueError('Backup is missing a file referenced by WordPress')
    return seen


def restore_site(bridge, seed, bundle, source, destination):
    with tempfile.TemporaryDirectory(prefix='pf-wasi-restore-') as directory:
        work = Path(directory) / 'transfer'
        import_tool('transfer-bundle.py', 'unpack', bundle, work)
        database_path = work / 'database.sqlite'
        if not database_path.is_file():
            raise ValueError('Restore requires a WordPress SQLite transfer bundle')
        import_tool('search-replace.py', database_path, source, destination)
        with sqlite3.connect(seed.resolve().as_uri() + '?mode=ro', uri=True) as fixture, sqlite3.connect(database_path) as database:
            tables = fixture_tables(fixture)
            if tables != fixture_tables(database):
                raise ValueError('Backup does not match the staged WordPress schema')
            snapshot = {name: database.execute(f'SELECT * FROM {identifier(name)}').fetchall() for name in tables}
            if any(database.execute(f'PRAGMA table_info({identifier(name)})').fetchall() !=
                   fixture.execute(f'PRAGMA table_info({identifier(name)})').fetchall() for name in tables):
                raise ValueError('Backup columns do not match the staged WordPress schema')
            paths = asset_paths(database)
            ledger = database.execute("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", (HANDOFF_TABLE,)).fetchone()
            receipts = None
            if ledger:
                rows = database.execute(f'SELECT id, receipts FROM {HANDOFF_TABLE} LIMIT 2').fetchall()
                if len(rows) != 1 or rows[0][0] != 1:
                    raise ValueError('Invalid site jobs handoff table')
                receipts = json.loads(rows[0][1])
                if (not isinstance(receipts, list) or len(receipts) > 8
                        or any(not isinstance(row, dict) or not {'id', 'state', 'attempts', 'provider_status', 'email_id'} <= row.keys()
                               or not isinstance(row['id'], str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}', row['id']) for row in receipts)):
                    raise ValueError('Invalid site jobs handoff receipts')
            elif has_site_jobs(snapshot):
                raise ValueError('The site jobs bundle is missing its mail receipts. Export the source again with --handoff-site-jobs')
        assets = staged_assets(work / 'wp-content.tar.gz', paths)
        payload = json.dumps(snapshot, ensure_ascii=False, separators=(',', ':')).encode()
        if len(payload) > SNAPSHOT_LIMIT:
            raise ValueError('Restored WordPress snapshot exceeds the fixture limit')
        current, revision = bridge.request('/fixture', {200, 204})
        if current or revision != '"0"':
            raise RuntimeError('Restore needs a fresh WordPress bridge')
        for path, data in assets.items():
            bridge.request('/fixture/asset/' + paths[path], {201, 204}, data=data)
        if receipts is None:
            bridge.request('/fixture', {201}, data=payload, revision=0)
        else:
            transfer = json.dumps({'snapshot': payload.decode(), 'receipts': receipts}, ensure_ascii=False).encode()
            if len(transfer) > TRANSFER_LIMIT:
                raise ValueError('The site jobs handoff exceeds the fixture limit')
            bridge.request(HANDOFF_ROUTE, {201}, data=transfer, revision=0, method='PUT')
            for row in receipts:
                raw, _ = bridge.request('/fixture/site-jobs/' + row['id'], {200})
                expected = {field: row[field] for field in ('state', 'attempts', 'provider_status', 'email_id')}
                if json.loads(raw) != expected:
                    raise RuntimeError('The restored mail receipt differs from the handoff bundle')
        verified, revision = bridge.request('/fixture', {200})
        if verified != payload or revision != '"1"':
            raise RuntimeError('WordPress did not restore the expected snapshot')
    result = {'revision': 1, 'files': len(paths)}
    if receipts is not None:
        result['mail_receipts'] = len(receipts)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest='operation', required=True)
    export = modes.add_parser('export')
    restore = modes.add_parser('restore')
    for command in (export, restore):
        command.add_argument('--bridge', type=Path, required=True)
        command.add_argument('--seed', type=Path, required=True)
        command.add_argument('--bundle', type=Path, required=True)
    export.add_argument('--handoff-site-jobs', action='store_true', help='Freeze the source and include its site jobs outbox')
    restore.add_argument('--source-origin', required=True)
    restore.add_argument('--destination-origin', required=True)
    args = parser.parse_args()
    try:
        if not args.seed.is_file():
            raise ValueError('The staged WordPress SQLite seed is missing')
        bridge = Bridge(args.bridge)
        if args.operation == 'export':
            result = export_site(bridge, args.seed, args.bundle, handoff=args.handoff_site_jobs)
        else:
            result = restore_site(bridge, args.seed, args.bundle, args.source_origin, args.destination_origin)
        print(json.dumps(result))
    except (KeyError, OSError, RuntimeError, ValueError, sqlite3.Error, subprocess.CalledProcessError, tarfile.TarError) as error:
        parser.exit(1, f'FastEdge site backup: {error}\n')


if __name__ == '__main__':
    main()
