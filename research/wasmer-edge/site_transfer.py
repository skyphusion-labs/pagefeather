"""Use the shared Pagefeather bundle for Wasmer MySQL and upload volume copies."""

import os
from pathlib import Path
import subprocess
import tarfile
import tempfile

from bundle import private_json

IMPORT = Path(__file__).resolve().parents[2] / 'deploy/import'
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
      -e "SELECT 1 FROM wp_options WHERE option_name = 'home' AND option_value <> ''" -- "$MYSQL_DATABASE" > "$2/restored-home" 2>/dev/null ||
   [[ ! -s "$2/restored-home" ]]; then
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


def restore(args, run, config, env):
    output = args.uploads_out.absolute() if args.uploads_out else None
    if config['persistent_uploads'] != (output is not None):
        raise ValueError('Pass --uploads-out for a Wasmer run with a persistent volume')
    if (run / 'progress.json').exists():
        state = private_json(run / 'progress.json')
        if state.get('public') or state.get('current') or state.get('pending'):
            raise ValueError('Restore into a fresh prepared or stage-only deployment')
    bundle = args.bundle.absolute()
    with tempfile.TemporaryDirectory(prefix='pf-wasmer-restore-', dir=output.parent if output else None) as scratch:
        staging = Path(scratch)
        extracted = staging / 'bundle'
        command(['python3', '-I', str(IMPORT / 'transfer-bundle.py'), 'unpack', str(bundle), str(extracted)])
        database = extracted / 'database.sql'
        if not database.is_file():
            raise ValueError('Wasmer restore requires a MySQL transfer bundle')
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
        if output is not None:
            output.mkdir(mode=0o700)
        try:
            command(['bash', '-c', RESTORE_MYSQL, 'wasmer-mysql-restore', str(IMPORT / 'mysql-login.sh'),
                     str(staging), str(database)], env)
            if output is not None:
                uploads.chmod(0o700)
                uploads.rename(output)
        except BaseException:
            if output is not None:
                output.rmdir()
            raise
    print('Restored WordPress data into the fresh schema.')
    if output is not None:
        print(f'Restored uploads to {output}. Copy them into the new Wasmer volume before opening the site.')
