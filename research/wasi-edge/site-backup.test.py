"""Check the FastEdge transfer bundle with a WordPress-shaped SQLite fixture."""

import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import sqlite3
import tempfile

spec = spec_from_file_location('site_backup', Path(__file__).with_name('site-backup.py'))
backup = module_from_spec(spec)
spec.loader.exec_module(backup)


class BridgeFixture:
    def __init__(self, snapshot=None, files=None):
        self.snapshot = snapshot
        self.files = files or {}

    def request(self, route, statuses, *, data=None, revision=None, limit=None):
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
                CREATE TABLE wp_postmeta (meta_id INTEGER PRIMARY KEY, post_id, meta_key, meta_value);
                CREATE TABLE wp_posts (ID INTEGER PRIMARY KEY, post_content);
            """)
        source_url = from_origin + '/site/wp-content/uploads/fonts/' + font_digest + '.woff2'
        rows = {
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
    print('Transfer export and restore verified file hashes, URL rewriting, and destination safety')


if __name__ == '__main__':
    main()
