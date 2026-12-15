#!/usr/bin/env python3
"""Offline checks for the database and media transfer archive."""
import io
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "transfer-bundle.py"


class TransferBundleTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.dump = self.root / "source.sql"
        self.dump.write_bytes(b"INSERT INTO wp_posts VALUES (7, 'a');\n")
        self.content = self.root / "wp-content.tar.gz"
        with tarfile.open(self.content, "w:gz") as archive:
            image = tarfile.TarInfo("wp-content/uploads/example.jpg")
            image.size = 4
            archive.addfile(image, io.BytesIO(b"jpeg"))
        self.bundle = self.root / "site.tar.gz"
        self.destination = self.root / "unpacked"
        self.invoke("pack", "--dump", self.dump, "--content", self.content, "--out", self.bundle)

    def invoke(self, *args, error=None):
        proc = subprocess.run([sys.executable, "-I", SCRIPT, *args], capture_output=True, text=True)
        if error is None:
            self.assertEqual(proc.returncode, 0, proc.stderr)
        else:
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn(error, proc.stderr)

    def alter(self, *, name=None, data=None, kind=None, extra=None):
        altered = self.root / "altered.tar.gz"
        with tarfile.open(self.bundle) as source, tarfile.open(altered, "w:gz") as target:
            for entry in source:
                payload = source.extractfile(entry)
                if entry.name == "database.sql":
                    entry.name = name or entry.name
                    entry.type = kind or entry.type
                    if data is not None:
                        payload = io.BytesIO(data)
                target.addfile(entry, payload)
            if extra:
                target.addfile(tarfile.TarInfo(extra), io.BytesIO())
        return altered

    def test_round_trip_keeps_exact_dump_and_content_bytes_private(self):
        self.invoke("unpack", self.bundle, self.destination)
        self.assertEqual(self.bundle.stat().st_mode & 0o777, 0o600)
        for name, source in [("database.sql", self.dump), ("wp-content.tar.gz", self.content)]:
            path = self.destination / name
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(path.read_bytes(), source.read_bytes())

    def test_same_size_damage_fails_and_clears_partial_output(self):
        altered = self.alter(data=b"?" * self.dump.stat().st_size)
        self.invoke("unpack", altered, self.destination, error="checksum does not match")
        self.assertFalse(self.destination.exists())

    def test_path_and_link_members_are_refused(self):
        for options in ({"name": "../escaped"}, {"kind": tarfile.SYMTYPE}):
            with self.subTest(options=options):
                self.invoke("unpack", self.alter(**options), self.destination,
                            error="expected a regular database.sql")
                self.assertFalse(self.destination.exists())
                self.assertFalse((self.root / "escaped").exists())

    def test_extra_member_fails(self):
        self.invoke("unpack", self.alter(extra="database.sql"), self.destination,
                    error="unexpected member")
        self.assertFalse(self.destination.exists())

    def test_mysql_export_bundles_only_the_site_tables(self):
        tools = self.root / "bin"
        tools.mkdir()
        mysql = tools / "mysql"
        mysql.write_text("#!/bin/bash\nprintf '%s\\tBASE TABLE\\n' wp_posts wp_options wp_skyph_cache_versions other_posts\n")
        mysql.chmod(0o700)
        mysqldump = tools / "mysqldump"
        mysqldump.write_text("""#!/bin/bash
set -euo pipefail
[[ "$1" == --defaults-file=* && -r "${1#*=}" ]]
[[ -z "${MYSQL_PASSWORD:-}" && -z "${MYSQL_PWD:-}" ]]
while [ "$1" != -- ]; do shift; done
shift
[ "$*" = "sample wp_posts wp_options" ]
cat "$DUMP_FIXTURE"
""")
        mysqldump.chmod(0o700)
        output = self.root / "mysql-export.tar.gz"
        env = dict(os.environ, PATH=f"{tools}:{os.environ['PATH']}", VARIANT="a", OUT=str(output),
                   CONTENT=str(self.content), DUMP_FIXTURE=str(self.dump), MYSQL_HOST="example.test",
                   MYSQL_USER="fixture", MYSQL_PASSWORD="fixture password", MYSQL_DATABASE="sample",
                   MYSQL_SSL_MODE="REQUIRED", WP_TABLE_PREFIX="wp_", TMPDIR=str(self.root))
        proc = subprocess.run([SCRIPT.parents[1] / "export.sh"], env=env, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(list(self.root.glob("pf-export.*")))
        self.invoke("unpack", output, self.destination)
        self.assertEqual((self.destination / "database.sql").read_bytes(), self.dump.read_bytes())
        self.assertEqual((self.destination / "wp-content.tar.gz").read_bytes(), self.content.read_bytes())

    def test_optional_media_types_are_checked_and_carried(self):
        types = self.root / "source-media.tsv"
        content = b"uploads/fonts/test.woff2\tfont/woff2\n"
        types.write_bytes(content)
        output = self.root / "with-metadata.tar.gz"
        self.invoke("pack", "--dump", self.dump, "--content", self.content, "--media-types", types, "--out", output)
        self.invoke("unpack", output, self.destination)
        self.assertEqual((self.destination / "media-types.tsv").read_bytes(), content)

    def test_existing_outputs_are_preserved(self):
        original = self.bundle.read_bytes()
        self.invoke("pack", "--dump", self.dump, "--content", self.content, "--out", self.bundle,
                    error="File exists")
        self.assertEqual(self.bundle.read_bytes(), original)
        self.destination.mkdir()
        marker = self.destination / "keep"
        marker.touch()
        self.invoke("unpack", self.bundle, self.destination, error="File exists")
        self.assertTrue(marker.exists())


if __name__ == "__main__":
    unittest.main()
