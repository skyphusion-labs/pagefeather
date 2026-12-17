"""Check the FastEdge transfer bundle with a WordPress-shaped SQLite fixture."""

import hashlib
import io
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import sqlite3
import tempfile
import tarfile

spec = spec_from_file_location('site_backup', Path(__file__).with_name('site-backup.py'))
backup = module_from_spec(spec)
spec.loader.exec_module(backup)


class BridgeFixture:
    def __init__(self, snapshot=None, files=None):
        self.snapshot = snapshot
        self.files = files or {}
        self.receipts = None
        self.frozen = False

    def request(self, route, statuses, *, data=None, revision=None, limit=None, method=None):
        if route == backup.HANDOFF_ROUTE:
            if method == 'POST':
                self.frozen = True
                return json.dumps({'snapshot': self.snapshot.decode(), 'receipts': self.receipts}).encode(), '"1"'
            assert method == 'PUT' and revision == 0 and not self.snapshot
            payload = json.loads(data)
            self.snapshot = payload['snapshot'].encode()
            self.receipts = payload['receipts']
            return b'', None
        if route.startswith('/fixture/site-jobs/'):
            row = next(entry for entry in self.receipts if route.endswith('/' + entry['id']))
            return json.dumps({field: row[field] for field in ('state', 'attempts', 'provider_status', 'email_id')}).encode(), None
        if route == '/fixture':
            if data is not None:
                assert revision == 0 and self.snapshot is None
                self.snapshot = data
                return b'', None
            return self.snapshot or b'', '"0"' if self.snapshot is None else '"1"'
        digest = route.removeprefix('/fixture/asset/')
        if data is not None:
            self.files[digest] = data
        return self.files[digest], None


def main():
    png = b'fixture PNG'
    font = b'fixture WOFF2'
    png_digest = hashlib.sha256(png).hexdigest()
    font_digest = hashlib.sha256(font).hexdigest()
    from_origin = 'https://old.example'
    to_origin = 'https://new.example'
    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory)
        seed = work / 'seed.sqlite'
        with sqlite3.connect(seed) as database:
            database.executescript("""
                CREATE TABLE wp_options (option_id INTEGER PRIMARY KEY, option_name, option_value, autoload);
                CREATE TABLE wp_postmeta (meta_id INTEGER PRIMARY KEY, post_id, meta_key, meta_value);
                CREATE TABLE wp_posts (ID INTEGER PRIMARY KEY, post_content);
            """)
        source_url = from_origin + '/site/wp-content/uploads/fonts/' + font_digest + '.woff2'
        rows = {
            'wp_options': [],
            'wp_postmeta': [
                [1, 1, '_wp_attached_file', '2026/12/' + png_digest + '.png'],
                [2, 1, '_wp_font_face_file', font_digest + '.woff2'],
            ],
            'wp_posts': [[1, json.dumps({'src': source_url})]],
        }
        bundle = work / 'transfer.tar.gz'
        source = BridgeFixture(json.dumps(rows).encode(), {png_digest: png, font_digest: font})
        destination = BridgeFixture()

        assert backup.export_site(source, seed, bundle) == {'revision': 1, 'files': 2}
        assert bundle.stat().st_mode & 0o777 == 0o600
        assert backup.restore_site(destination, seed, bundle, from_origin, to_origin) == {'revision': 1, 'files': 2}
        assert destination.files == source.files
        restored = json.loads(destination.snapshot)
        assert restored['wp_postmeta'] == rows['wp_postmeta']
        assert json.loads(restored['wp_posts'][0][1])['src'] == source_url.replace(from_origin, to_origin)

        try:
            backup.restore_site(destination, seed, bundle, from_origin, to_origin)
        except RuntimeError as error:
            assert 'fresh' in str(error)
        else:
            raise AssertionError('Restore accepted a populated bridge')

        source.files[font_digest] = b'modified bytes'
        corrupt = work / 'corrupt.tar.gz'
        try:
            backup.export_site(source, seed, corrupt)
        except ValueError as error:
            assert 'checksum' in str(error)
        else:
            raise AssertionError('Export accepted corrupt asset bytes')
        assert not corrupt.exists()

        job_id = 'a' * 32
        rows['wp_options'].append([1, 'pagefeather_wasi_mail_' + job_id, 'ready', 'off'])
        source = BridgeFixture(json.dumps(rows).encode(), {png_digest: png, font_digest: font})
        source.receipts = [{'id': job_id, 'state': 'submitted', 'attempts': 1, 'due_at': 1, 'claimed_at': 1,
                            'provider_status': 200, 'email_id': 'a-receipt'}]
        handoff = work / 'handoff.tar.gz'
        try:
            backup.export_site(source, seed, handoff)
        except ValueError as error:
            assert '--handoff-site-jobs' in str(error)
        else:
            raise AssertionError('Export lost the site jobs ledger')
        assert not handoff.exists() and not source.frozen
        legacy = work / 'legacy.tar.gz'
        legacy_database = work / 'legacy.sqlite'
        with sqlite3.connect(seed) as original, sqlite3.connect(legacy_database) as copy:
            original.backup(copy)
            backup.install_rows(copy, rows)
        files = work / 'legacy-content.tar.gz'
        with tarfile.open(files, 'w:gz') as archive:
            for path, content in [('uploads/2026/12/' + png_digest + '.png', png), ('uploads/fonts/' + font_digest + '.woff2', font)]:
                member = tarfile.TarInfo(path)
                member.size = len(content)
                archive.addfile(member, io.BytesIO(content))
        backup.import_tool('transfer-bundle.py', 'pack', '--sqlite', legacy_database, '--content', files, '--out', legacy)
        empty = BridgeFixture()
        try:
            backup.restore_site(empty, seed, legacy, from_origin, to_origin)
        except ValueError as error:
            assert 'missing its mail receipts' in str(error)
        else:
            raise AssertionError('Restore accepted a legacy mail intent with no receipt history')
        assert empty.snapshot is None and not empty.files
        assert backup.export_site(source, seed, handoff, handoff=True) == {
            'revision': 1, 'files': 2, 'mail_receipts': 1, 'source_frozen': True,
        }
        assert source.frozen
        destination = BridgeFixture()
        assert backup.restore_site(destination, seed, handoff, from_origin, to_origin) == {
            'revision': 1, 'files': 2, 'mail_receipts': 1,
        }
        assert destination.files == source.files and destination.receipts == source.receipts
        assert json.loads(destination.snapshot)['wp_options'] == rows['wp_options']
    print('Transfer verified outbox receipts, file hashes, URL rewriting, and destination safety')


if __name__ == '__main__':
    main()
