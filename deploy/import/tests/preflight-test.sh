#!/bin/bash
# Test of the two early refusals of deploy/import.sh (issue #2215). Offline, DRY_RUN only.
#   deploy/import/tests/preflight-test.sh
#   1. php without pdo_sqlite (a stub php on PATH whose -m lacks it): exit 2, names php-sqlite3, no work done.
#   2. a source newer than the build: exit 1. Not newer (equal, older): the dry run is reached.
#      A source with no db_version, and a build whose version.php cannot be found: exit 1.
#      The SQLITE input form reads the same db_version.
# import.sh runs from a copy of the tree (symlinks) whose runtime/ holds a fake build, so the real build is not touched.
# Needs php (pdo_sqlite), python3, bash, and the SQLite driver checkout in runtime/build/cache (as in CI).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
IMP=$(cd "$HERE/.." && pwd)
REPO=$(cd "$IMP/../.." && pwd)
DRV="$REPO/runtime/build/cache/sqlite-database-integration"
[ -f "$DRV/packages/mysql-on-sqlite/src/load.php" ] || { echo "no driver at $DRV" >&2; exit 2; }
REALPHP=$(command -v php) || { echo "no php" >&2; exit 2; }
T=$(mktemp -d "${TMPDIR:-/tmp}/wp-import-preflight.XXXXXX")
trap 'chmod -R u+w "${T:?}" 2>/dev/null; rm -rf "${T:?}"' EXIT
fails=0; n=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }

# The fake tree: deploy/ and research/ as symlinked entries (so import.sh finds its ROOT here), runtime/ real.
R="$T/root"; mkdir -p "$R/deploy" "$R/runtime/build/cache" "$R/research"
for e in "$REPO"/deploy/*; do ln -s "$e" "$R/deploy/$(basename "$e")"; done
rm "$R/deploy/import.sh"; cp "$REPO/deploy/import.sh" "$R/deploy/import.sh"
ln -s "$REPO/runtime/build.sh" "$R/runtime/build.sh"
for e in "$REPO"/runtime/*; do [ -e "$R/runtime/$(basename "$e")" ] || ln -s "$e" "$R/runtime/$(basename "$e")"; done
ln -s "$DRV" "$R/runtime/build/cache/sqlite-database-integration"
PIN=$(sed -n 's/^WP_VERSION=//p' "$REPO/runtime/build.sh")
fake_build() { # <db_version>
  rm -rf "$R/runtime/build/wordpress"; mkdir -p "$R/runtime/build/wordpress/wp-includes"
  printf '<?php\n$wp_version = "%s";\n$wp_db_version = %s;\n' "$PIN" "$1" > "$R/runtime/build/wordpress/wp-includes/version.php"
}
# The fixture dump with a db_version option added to wpx_options.
dump_with() { # <db_version or ""> <out>
  awk -v v="$1" -v q="'" '{print} /^LOCK TABLES `wpx_options` WRITE;/ && v != "" {print "INSERT INTO `wpx_options` VALUES (99," q "db_version" q "," q v q "," q "yes" q ");"}' "$HERE/fixture.sql" > "$2"
}
imp() { # <extra env words...>; runs the copy, sets $code, out in $T/out
  n=$((n + 1))
  env URL=https://wp.acct.workers.dev SPIKE_TOKEN=x DRY_RUN=1 ALLOW_MISSING=1 WORK="$T/work$n" "$@" "$R/deploy/import.sh" > "$T/out" 2>&1; code=$?
}

# 1. No pdo_sqlite.
mkdir -p "$T/stub"
cat > "$T/stub/php" <<STUB
#!/bin/bash
if [ "\$1" = "-m" ]; then printf '[PHP Modules]\nCore\ndate\nPDO\nsqlite3\n'; exit 0; fi
exec "$REALPHP" "\$@"
STUB
chmod +x "$T/stub/php"
dump_with 1 "$T/ok.sql"
fake_build 1
imp PATH="$T/stub:$PATH" DUMP="$T/ok.sql"
check "no pdo_sqlite: exit 2" "$code" "2"
check "no pdo_sqlite: names php-sqlite3" "$(grep -c 'php-sqlite3' "$T/out" || true)" "1"
check "no pdo_sqlite: no work was done" "$(grep -c '^work files:' "$T/out" || true)" "0"
check "no PHP fatal" "$(grep -c 'PDOException' "$T/out" || true)" "0"
# The stub passes everything else to the real php, so the same run without the stub passes the preflight.
imp DUMP="$T/ok.sql"
check "pdo_sqlite present: the preflight lets the run go on" "$code:$(grep -c '^DRY_RUN' "$T/out")" "0:1"

# 2. The version check.
fake_build 60000
dump_with 60001 "$T/newer.sql"; dump_with 60000 "$T/equal.sql"; dump_with 59000 "$T/older.sql"; dump_with "" "$T/none.sql"
imp DUMP="$T/newer.sql"
check "source newer: exit 1" "$code" "1"
check "source newer: says so, with both numbers" "$(grep -c 'source.s db_version 60001 is newer than the build.s 60000' "$T/out" || true)" "1"
check "source newer: the dry run is not reached" "$(grep -c '^DRY_RUN' "$T/out" || true)" "0"
imp DUMP="$T/equal.sql"
check "source equal: dry run reached" "$code:$(grep -c '^DRY_RUN' "$T/out")" "0:1"
imp DUMP="$T/older.sql"
check "source older: dry run reached" "$code:$(grep -c '^DRY_RUN' "$T/out")" "0:1"
imp DUMP="$T/none.sql"
check "no db_version in the source: exit 1" "$code:$(grep -c 'no usable db_version' "$T/out")" "1:1"
imp DUMP="$T/newer.sql" IMPORT_SKIP_VERSION_CHECK=1
check "IMPORT_SKIP_VERSION_CHECK=1 skips it" "$code:$(grep -c '^DRY_RUN' "$T/out")" "0:1"

# Default work files are private and transient. An explicit WORK keeps the files.
mkdir "$T/default-work"
imp WORK= TMPDIR="$T/default-work" DUMP="$T/equal.sql"
used=$(sed -n 's/^work files: //p' "$T/out")
check "default work: a successful dry run created a work directory" "$code:$([ -n "$used" ] && echo yes || echo no)" "0:yes"
check "default work: the dry run leaves no work directory" "$(ls -A "$T/default-work")" ""
imp WORK= TMPDIR="$T/default-work" DUMP="$T/newer.sql"
check "default work: a failed import leaves no work directory" "$code:$(ls -A "$T/default-work")" "1:"
# macOS chmod treats -- as a file operand. Use a stub to enforce that on Linux too.
mkdir "$T/bsd-bin"
REALCHMOD=$(command -v chmod)
cat > "$T/bsd-bin/chmod" <<'STUB'
#!/bin/bash
if [ "${2:-}" = -- ]; then
  echo 'chmod: --: No such file or directory' >&2
  exit 1
fi
exec "$REALCHMOD" "$@"
STUB
chmod +x "$T/bsd-bin/chmod"
pushd "$T" >/dev/null
imp PATH="$T/bsd-bin:$PATH" REALCHMOD="$REALCHMOD" WORK=-keep-work DUMP="$T/equal.sql"
popd >/dev/null
check "explicit WORK: BSD chmod accepts a leading-hyphen path and the report remains" "$code:$([ -s "$T/-keep-work/report.json" ] && echo yes || echo no)" "0:yes"
imp WORK= VARIANT=c1 DUMP="$T/equal.sql" DRY_RUN=
check "c1 seed: requires explicit WORK to keep the verification files" "$code:$(grep -c 'c1 needs an explicit WORK' "$T/out")" "2:1"

# 2b. SQLITE input: the same db_version, read from a driver-made file.
php "$IMP/dump-to-sqlite.php" "$DRV" "$T/newer.sql" "$T/newer.sqlite" > /dev/null
imp SQLITE="$T/newer.sqlite"
check "SQLITE input newer: exit 1" "$code:$(grep -c 'is newer than the build' "$T/out")" "1:1"
php "$IMP/dump-to-sqlite.php" "$DRV" "$T/equal.sql" "$T/equal.sqlite" > /dev/null
imp SQLITE="$T/equal.sqlite"
check "SQLITE input equal: dry run reached" "$code:$(grep -c '^DRY_RUN' "$T/out")" "0:1"

# 2c. The build's value from the cached zip, and from nowhere.
rm -rf "$R/runtime/build/wordpress"
mkdir -p "$T/zipsrc/wordpress/wp-includes" "$R/runtime/build/cache"
printf '<?php\n$wp_db_version = 60000;\n' > "$T/zipsrc/wordpress/wp-includes/version.php"
(cd "$T/zipsrc" && python3 -I -c 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.write("wordpress/wp-includes/version.php"); z.close()' "$R/runtime/build/cache/wordpress-$PIN.zip")
imp DUMP="$T/newer.sql"
check "build value from the cached zip: newer refused" "$code:$(grep -c 'is newer than the build' "$T/out")" "1:1"
imp DUMP="$T/equal.sql"
check "build value from the cached zip: equal passes" "$code:$(grep -c '^DRY_RUN' "$T/out")" "0:1"
rm -f "$R/runtime/build/cache/wordpress-$PIN.zip"
imp DUMP="$T/equal.sql"
check "no build and no zip: exit 1, never a pass" "$code:$(grep -c 'cannot read the build' "$T/out")" "1:1"

# 3. A dry run with CONTENT and no WORK (README step 2): the printed IMPORT_CONTENT path must still exist after it exits
# (pagefeather#2422), so step 3 can use it. It holds the site's data, so it is kept only then; every other default run removes it.
mkdir -p "$T/arc/wp-content/themes/t1" "$T/arc/wp-content/plugins"
echo x > "$T/arc/wp-content/themes/t1/style.css"
tar czf "$T/wp-content.tar.gz" -C "$T/arc" wp-content
fake_build 60000
mkdir "$T/kept-work"
imp WORK= TMPDIR="$T/kept-work" DUMP="$T/equal.sql" CONTENT="$T/wp-content.tar.gz" ALLOW_MISSING=
line=$(sed -n 's/^to build the site.s theme and plugins in, deploy with: \(IMPORT_CONTENT=.*\) \.\/deploy\/deploy\.sh$/\1/p' "$T/out")
src=$(printf '%s\n' "$line" | sed -n 's/^IMPORT_CONTENT=\([^ ]*\) .*/\1/p')
check "content dry run: the deploy line is printed" "$([ -n "$src" ] && echo yes || echo no)" "yes"
check "content dry run: the IMPORT_CONTENT path exists after the dry run exits" "$([ -d "$src" ] && echo yes || echo no)" "yes"
check "content dry run: the archive's theme is there" "$([ -f "$src/themes/t1/style.css" ] && echo yes || echo no)" "yes"
kept=$(dirname "$(dirname "$src")")
check "content dry run: the output names the kept directory and its rm -rf line" "$(grep -c "rm -rf -- $kept" "$T/out")" "1"
rm -rf "$kept"
# A dry run that stops before the line is printed (no CONTENT), and a run that is not a dry run, keep nothing.
imp WORK= TMPDIR="$T/kept-work" DUMP="$T/equal.sql" CONTENT=
check "dry run with no CONTENT: nothing is kept" "$(ls -A "$T/kept-work")" ""
imp WORK= TMPDIR="$T/kept-work" DUMP="$T/newer.sql" CONTENT="$T/wp-content.tar.gz"
check "refused dry run (source newer): nothing is kept" "$code:$(ls -A "$T/kept-work")" "1:"

# A verified bundle uses the same source checks and content paths as separate files.
mkdir -p "$T/arc/wp-content/uploads" "$T/arc/wp-content/fonts"
printf old-font > "$T/arc/wp-content/fonts/sample.woff2"
printf 'image fixture' > "$T/arc/wp-content/uploads/example.jpg"
tar czf "$T/wp-content.tar.gz" -C "$T/arc" wp-content
python3 -I "$IMP/transfer-bundle.py" pack --dump "$T/equal.sql" --content "$T/wp-content.tar.gz" --out "$T/site.tar.gz" || exit 1
imp BUNDLE="$T/site.tar.gz"
check "bundle preflight reaches dry run and extracts uploads" "$code:$([ -s "$T/work$n/content/wp-content/uploads/example.jpg" ] && echo yes || echo no)" "0:yes"
check "bundle restores legacy Font Library files under uploads/fonts" "$code:$(cat "$T/work$n/content/wp-content/uploads/fonts/sample.woff2")" "0:old-font"
python3 -I "$IMP/transfer-bundle.py" pack --sqlite "$T/equal.sqlite" --content "$T/wp-content.tar.gz" --out "$T/sqlite-transfer.tar.gz" || exit 1
imp BUNDLE="$T/sqlite-transfer.tar.gz"
check "SQLite archive is accepted for Durable Object SQLite" "$code:$(grep -c '^DRY_RUN:' "$T/out")" "0:1"
imp VARIANT=d1 D1_CONFIG="$T/wrangler.toml" D1_DATABASE=fixture-d1 BUNDLE="$T/sqlite-transfer.tar.gz" SPIKE_TOKEN=
check "SQLite archive is accepted for D1 without a Worker token" "$code:$(grep -c '^DRY_RUN:' "$T/out")" "0:1"
imp VARIANT=bunny-sqlite BUNNY_SQL_URL=https://fixture.lite.bunnydb.net BUNNY_SQL_TOKEN_FILE="$T/bunny.token" BUNDLE="$T/sqlite-transfer.tar.gz" SPIKE_TOKEN=
check "SQLite archive is accepted for Bunny Database without a Worker token" "$code:$(grep -c '^DRY_RUN:' "$T/out")" "0:1"
imp BUNDLE="$T/site.tar.gz" DUMP="$T/equal.sql"
check "bundle and dump are refused together" "$code:$(grep -c 'BUNDLE replaces DUMP and CONTENT' "$T/out")" "2:1"
printf 'invalid bundle' > "$T/invalid.tar.gz"
imp BUNDLE="$T/invalid.tar.gz"
check "invalid bundle stops before reading the database" "$code:$([ -e "$T/work$n/report.json" ] && echo yes || echo no)" "1:no"

if python3 -I - "$R/deploy/import.sh" "$T/site.tar.gz" "$T/mysql-bundle" <<'PYMYSQL'
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import threading

requests = []

class Info(BaseHTTPRequestHandler):
    def do_GET(self):
        requests.append(self.path)
        body = json.dumps(dict(version="8.4.0", flavour="mysql", max_allowed_packet=4194304, prefix="wp_")).encode()
        self.send_response(200)
        self.end_headers()
        self.wfile.write(body)

with HTTPServer(("127.0.0.1", 0), Info) as server:
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        script, bundle, work = sys.argv[1:]
        env = dict(os.environ, URL=f"http://127.0.0.1:{server.server_port}", SPIKE_TOKEN="test",
                   VARIANT="a", BUNDLE=bundle, DRY_RUN="1", WORK=work, ALLOW_MISSING="1",
                   MYSQL_HOST="example.test", MYSQL_USER="fixture", MYSQL_PASSWORD="fixture password",
                   MYSQL_DATABASE="site_fixture", MYSQL_SSL_MODE="REQUIRED")
        result = subprocess.run([script], env=env, text=True, capture_output=True, timeout=30)
        assert "fixture password" not in result.stdout + result.stderr
        assert result.returncode == 0, result.stdout + result.stderr
        assert "DRY_RUN: stopped before the import" in result.stdout, result.stdout
        assert Path(work, "mysql.jsonl").stat().st_size > 0
        assert Path(work, "content/wp-content/uploads/example.jpg").is_file()
        assert requests == ["/_sqlimport?info=1"], requests
    finally:
        server.shutdown()
        thread.join()
PYMYSQL
then
  echo "ok   MySQL bundle dry run prepares statements and media with a read-only target probe"
else
  echo "FAIL MySQL bundle dry run"
  fails=$((fails + 1))
fi

[ "$fails" = 0 ] && echo "preflight tests: all ok" || { echo "preflight tests: $fails failed"; exit 1; }
