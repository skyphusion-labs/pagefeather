"""Use the shared Pagefeather bundle for Wasmer MySQL and upload volume copies."""

import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

from bundle import BeforeWriteRefusal, digest, private_json, save_private, site_origin
from volume import upload_files

RECOVERY = 'recovery.json'
DEPLOY = Path(__file__).resolve().parents[2] / 'deploy'
IMPORT = DEPLOY / 'import'
sys.path.insert(0, str(DEPLOY / 'wfp'))
import grants_check  # noqa: E402

INSTALL_PRIVILEGES = frozenset(('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ALTER', 'INDEX'))
RESTORE_MYSQL = r'''
set -euo pipefail
. "$1"
mysql_login_stage "$2"
client=(mysql --defaults-file="$MYSQL_STAGED_CNF" --no-login-paths --protocol=TCP)
tables=$("${client[@]}" --batch --skip-column-names --execute='SHOW FULL TABLES' -- "$MYSQL_DATABASE")
if [[ -n "$tables" ]]; then
    echo 'Restore requires a fresh MySQL schema' >&2
    exit 1
fi
# Noninteractive binary mode disables local mysql commands embedded in the input.
if ! "${client[@]}" --binary-mode --local-infile=0 -- "$MYSQL_DATABASE" < "$3" 2>/dev/null ||
   ! "${client[@]}" --batch --skip-column-names \
      -e "SELECT option_value FROM wp_options WHERE option_name IN ('home', 'siteurl') ORDER BY option_name" \
      -- "$MYSQL_DATABASE" > "$2/restored-urls" 2>/dev/null ||
   [[ ! -s "$2/restored-urls" ]]; then
    echo 'MySQL restore failed or lacks a WordPress home option. Use a new empty schema for a retry.' >&2
    exit 1
fi
'''


def mysql_environment(run, credentials):
    env = {name: os.environ[name] for name in ('PATH', 'HOME', 'TMPDIR') if name in os.environ}
    for name in ('HOST', 'PORT', 'USER', 'PASSWORD', 'DATABASE'):
        env[f'MYSQL_{name}'] = credentials[f'PF_AZ_{name}']
    env.update(MYSQL_SSL_MODE='VERIFY_IDENTITY', MYSQL_SSL_CA=str(run / 'package/certs/mysql.pem'))
    return env


def check_external_mysql(run, credentials):
    env = mysql_environment(run, credentials)
    database = env['MYSQL_DATABASE']
    host = env['MYSQL_HOST']
    if database.lower() in grants_check.VITESS_SYSTEM:
        raise ValueError('Use a dedicated schema for external MySQL')
    client = ['mysql', '--no-defaults', '--no-login-paths', '--protocol=TCP', '--connect-timeout=5',
              '--ssl-mode=VERIFY_IDENTITY', '--ssl-ca=' + env['MYSQL_SSL_CA'],
              '--host=' + host, '--port=' + env['MYSQL_PORT'], '--user=' + env['MYSQL_USER'],
              '--database=' + database, '--batch', '--raw', '--skip-column-names']
    login = {name: env[name] for name in ('PATH', 'HOME', 'TMPDIR') if name in env}
    login['MYSQL_PWD'] = env['MYSQL_PASSWORD']
    planetscale = re.fullmatch(r'[a-z0-9-]+\.connect\.psdb\.cloud', host)
    sql = 'SELECT DATABASE(); SELECT VERSION(); SHOW GRANTS FOR CURRENT_USER()'
    if planetscale:
        sql = 'SELECT DATABASE(); SELECT VERSION(); SHOW DATABASES'
    try:
        result = subprocess.run([*client, '--execute=' + sql], env=login, capture_output=True,
                                text=True, timeout=15, check=False)
    except subprocess.TimeoutExpired:
        raise ValueError('The external MySQL TLS preflight timed out') from None
    if result.returncode:
        raise ValueError('The external MySQL TLS preflight failed. Check network access and the connection file.')
    lines = result.stdout.splitlines()
    if len(lines) < 3 or lines[0] != database:
        raise ValueError('External MySQL did not report the selected schema')
    version, details = lines[1], lines[2:]
    if planetscale:
        # PlanetScale exposes the Vitess keyspace and reports its internal user in SHOW GRANTS.
        if not version.endswith('-Vitess') or grants_check.vitess_check(database, details):
            raise ValueError('PlanetScale must report one accessible site database')
        return
    if grants_check.check(database, {'database': database, 'grants': details}):
        raise ValueError('External MySQL needs a user scoped to the selected schema')
    granted = set()
    for line in details:
        if grants_check.GRANT_OPTION.search(line):
            raise ValueError('External MySQL grant delegation is not supported')
        match = grants_check.LINE.match(line.strip())
        if match.group(3) is None:
            continue
        if match.group(3) != database.replace('_', r'\_'):
            raise ValueError('External MySQL schema grants must escape underscores')
        if match.group(4) == '*':
            granted.update(privilege.strip().upper() for privilege in match.group(1).split(','))
    if 'ALL PRIVILEGES' not in granted and not INSTALL_PRIVILEGES <= granted:
        raise ValueError('External MySQL needs install privileges at schema scope')


def managed_environment(provider, app, package):
    rows = json.loads(provider.cli('app', 'database', 'list', app, '--format', 'json',
                                   '--with-password', cwd=package))
    if not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], dict):
        raise ValueError('Expected exactly one managed database for the recorded Wasmer app')
    db = rows[0]
    fields = {'HOST': 'host', 'PORT': 'port', 'DATABASE': 'name', 'USER': 'username', 'PASSWORD': 'password'}
    if not all(isinstance(db.get(key), str) and db[key] for key in fields.values()):
        raise ValueError('Wasmer did not return a complete managed database login')
    env = {name: os.environ[name] for name in ('PATH', 'HOME', 'TMPDIR') if name in os.environ}
    env.update({f'MYSQL_{name}': db[key] for name, key in fields.items()})
    env['MYSQL_SSL_MODE'] = 'REQUIRED'
    return env


def command(argv, env=None, *, silent=False):
    result = subprocess.run(argv, env=env, stdout=subprocess.DEVNULL if silent else None)
    if result.returncode != 0:
        raise RuntimeError(f'{Path(argv[0]).name} exited with status {result.returncode}')


def archive_uploads(source, output):
    def regular(info):
        if not (info.isdir() or info.isfile()):
            raise ValueError(f'The upload copy contains a link or special file: {info.name}')
        return info

    with tarfile.open(output, 'w:gz') as archive:
        top = tarfile.TarInfo('wp-content')
        top.type = tarfile.DIRTYPE
        top.mode = 0o755
        archive.addfile(top)
        if source is not None:
            if source.is_symlink() or not source.is_dir():
                raise ValueError('Use a local directory containing a copy of the Wasmer uploads volume')
            archive.add(source, arcname='wp-content/uploads', filter=regular)


def backup(args, config, env):
    if config['persistent_uploads'] != (args.uploads_dir is not None):
        raise ValueError('Pass --uploads-dir for a Wasmer run with a persistent volume')
    output = args.output.absolute()
    if output.exists() or output.is_symlink():
        raise ValueError('Use a new backup archive path')
    with tempfile.TemporaryDirectory(prefix='pf-wasmer-backup-') as scratch:
        content = Path(scratch) / 'wp-content.tar.gz'
        archive_uploads(args.uploads_dir, content)
        command(['bash', str(IMPORT.parent / 'export.sh')],
                {**env, 'VARIANT': 'a', 'CONTENT': str(content), 'OUT': str(output)})


def rewrite_origin(database, staging, previous, target):
    previous = previous.removesuffix('/')
    if not re.fullmatch(r'https?://[A-Za-z0-9.-]+(?::[0-9]{1,5})?', previous):
        raise ValueError('Use the original HTTP or HTTPS WordPress origin without a path')
    statements = staging / 'rewritten.jsonl'
    result = subprocess.run([
        'python3', '-I', str(IMPORT / 'mysql-prepare.py'), str(database), str(statements),
        '--prefix', 'wp_', '--to-prefix', 'wp_', '--flavour', 'mysql', '--max-statement', str(16 * 1024 * 1024),
        '--old', previous, '--new', target, '--verify-source-origin',
    ], capture_output=True, text=True)
    if result.returncode:
        # SQL parser diagnostics can contain site data. Keep it out of the console.
        if 'stored WordPress home and siteurl' in result.stderr or 'both WordPress home and siteurl' in result.stderr:
            raise ValueError('The bundle must contain WordPress home and siteurl matching --from-origin')
        raise ValueError('Could not prepare a safe MySQL origin rewrite from this bundle')
    report = json.loads(result.stdout)
    if report.get('skipped_serialized'):
        raise ValueError('The archive contains custom serialized data that needs a separate origin rewrite')
    if report['skipped_tables'] or report['not_imported']:
        raise ValueError('The archive contains tables or database objects outside the WordPress site')
    rewritten = staging / 'rewritten.sql'
    with statements.open() as source, rewritten.open('w', encoding='utf-8') as sql:
        sql.write("SET NAMES utf8mb4; SET SESSION sql_mode='NO_AUTO_VALUE_ON_ZERO';\n"
                  "SET TIME_ZONE='+00:00'; SET FOREIGN_KEY_CHECKS=0;\n")
        for entry in source:
            sql.write(json.loads(entry)['sql'] + ';\n')
    return rewritten


def recovery_state(run):
    path = run / RECOVERY
    if not path.exists() and not path.is_symlink():
        return None
    state = private_json(path)
    if not isinstance(state, dict) or state.get('phase') not in ('loading', 'uploads_pending', 'ready', 'complete'):
        raise ValueError('The recovery record is invalid')
    return state


def uploads_digest(directory):
    checksum = hashlib.sha256()
    for path in upload_files(directory):
        entry = [path.relative_to(directory).as_posix(), digest(path)]
        checksum.update(json.dumps(entry).encode('ascii') + b'\n')
    return checksum.hexdigest()


def restore(args, run, config, env):
    output = args.uploads_out.absolute() if args.uploads_out else None
    if config['persistent_uploads'] != (output is not None):
        raise ValueError('Pass --uploads-out for a Wasmer run with a persistent volume')
    previous = recovery_state(run)
    if previous is not None and previous['phase'] != 'loading':
        raise ValueError('This run already has a restored database')
    state = {}
    if (run / 'progress.json').exists():
        state = private_json(run / 'progress.json')
        if state.get('public') or state.get('current') or state.get('pending'):
            raise BeforeWriteRefusal('Restore into a fresh prepared or stage-only deployment')
    canonical = None
    if args.from_origin:
        if not state.get('app') or state.get('public') is not False:
            raise ValueError('Stage the destination privately before rewriting its origin')
        target = config.get('site_origin') or state.get('origin')
        if not target or state.get('site_origin', state.get('origin')) != target:
            raise ValueError('The staged site origin does not match the recovery configuration')
        canonical = site_origin(target)
    bundle = args.bundle.absolute()
    with tempfile.TemporaryDirectory(prefix='pf-wasmer-restore-', dir=output.parent if output else None) as scratch:
        staging = Path(scratch)
        extracted = staging / 'bundle'
        command(['python3', '-I', str(IMPORT / 'transfer-bundle.py'), 'unpack', str(bundle), str(extracted)])
        database = extracted / 'database.sql'
        if not database.is_file():
            raise ValueError('Wasmer restore requires a MySQL transfer bundle')
        if canonical:
            database = rewrite_origin(database, staging, args.from_origin, canonical)
        content = staging / 'content'
        command(['python3', '-I', str(IMPORT / 'untar.py'), str(extracted / 'wp-content.tar.gz'), str(content)],
                silent=True)
        root = content / 'wp-content'
        uploads = root / 'uploads'
        if any(path != uploads for path in root.iterdir()) or (uploads.exists() and not uploads.is_dir()):
            raise ValueError('Wasmer restore accepts an uploads-only content archive')
        uploads.mkdir(exist_ok=True)
        if output is None and any(uploads.iterdir()):
            raise ValueError('The bundle has files. Prepare the destination with a persistent uploads volume.')
        manifest = uploads_digest(uploads) if output is not None else None
        if output is not None:
            output.mkdir(mode=0o700)
        try:
            save_private(run / RECOVERY, {'phase': 'loading'})
            command(['bash', '-c', RESTORE_MYSQL, 'wasmer-mysql-restore', str(IMPORT / 'mysql-login.sh'),
                     str(staging), str(database)], env)
            urls = (staging / 'restored-urls').read_text().splitlines()
            if len(urls) != 2 or not all(urls):
                raise RuntimeError('The database lacks WordPress home or siteurl. Use a fresh schema for a retry.')
            if canonical and [value.removesuffix('/') for value in urls] != [canonical, canonical]:
                raise RuntimeError('The loaded WordPress URLs do not match the staged origin. Use a fresh schema for a retry.')
            if output is not None:
                uploads.chmod(0o700)
                uploads.rename(output)
        except BaseException:
            if output is not None:
                output.rmdir()
            raise
        recovery = {'phase': 'uploads_pending', 'uploads_sha256': manifest} if manifest else {'phase': 'ready'}
        save_private(run / RECOVERY, recovery)
    if canonical:
        print(f'Restored WordPress data with origin {canonical}.')
    else:
        print('Restored WordPress data into the fresh schema.')
    if output is not None:
        print(f'Restored uploads to {output}. Copy them into the new Wasmer volume before opening the site.')
