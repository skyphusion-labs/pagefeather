"""Pack and exercise a fresh, disposable Azion WordPress-only SQLite fixture (#4153)."""
import argparse
from contextlib import redirect_stdout
import hashlib
import io
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import zipfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import staging

# Use the same pin, welcome preferences, report scrubbing and suite driver as Bunny.
module = importlib.util.spec_from_file_location('direct_wp', HERE.parent / 'bunny-edge/wp-conformance.py')
wp = importlib.util.module_from_spec(module)
module.loader.exec_module(wp)
CONFORMANCE, PIN, runner = wp.CONFORMANCE, wp.PIN, wp.runner
seed_wordpress, run_suite = wp.seed_wordpress, wp.run_suite
sys.path.insert(0, str(CONFORMANCE / 'round'))
from classify import STATS_KEYS, expected_total

HELLO = 'tests/e2e/specs/hello.test.js'
VERSION = next(line.split()[1] for line in (CONFORMANCE / 'themes-wp.txt').read_text().splitlines()
               if line.startswith('twentytwentyone '))
MARKER = 'pf-conformance-throwaway.php'


def pack(build, output):
    """Azion serves the browser files from the same lazy ZIP as PHP."""
    public = build / 'public'
    if public.is_symlink() or not (public / 'wp-includes/js/jquery/jquery.min.js').is_file():
        raise runner.Stop('Use the matching runtime/build/public browser assets')
    with zipfile.ZipFile(build / 'site.zip') as source:
        names = set(source.namelist())
        marker = 'wordpress/wp-content/mu-plugins/' + MARKER
        if marker not in names or source.read(marker) != (CONFORMANCE / 'php' / MARKER).read_bytes():
            raise runner.Stop('Build the throwaway marker with CONFORMANCE=on')
        theme = 'wordpress/wp-content/themes/twentytwentyone/style.css'
        if theme not in names or not re.search(r'(?mi)^Version:\s*' + re.escape(VERSION) + r'\s*$',
                                                source.read(theme).decode()):
            raise runner.Stop('Build the pinned Twenty Twenty-One theme')
        if len(names) != len(source.infolist()) or any(
                not entry.filename.startswith('wordpress/') or '..' in Path(entry.filename).parts
                or stat.S_ISLNK(entry.external_attr >> 16) for entry in source.infolist()):
            raise runner.Stop('Unsafe WordPress archive')
        with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
            packed = Path(tmp) / 'wordpress.zip'
            # Writing source ZipInfo objects would change their offsets while we
            # still need to read shared files from the original archive.
            shutil.copyfile(build / 'site.zip', packed)
            with zipfile.ZipFile(packed, 'a', zipfile.ZIP_DEFLATED) as z:
                for path in sorted(public.rglob('*')):
                    if path.is_symlink():
                        raise runner.Stop('Unexpected link in browser assets')
                    if path.is_dir() or path == public / '_headers':
                        continue
                    name = 'wordpress/' + path.relative_to(public).as_posix()
                    if name in names:
                        if source.read(name) != path.read_bytes():
                            raise runner.Stop('Browser assets differ from the site archive')
                    elif path.is_file() and path.suffix.lower() in {
                            '.js', '.css', '.jpg', '.jpeg', '.png', '.gif', '.svg', '.webp', '.ico',
                            '.woff', '.woff2', '.ttf', '.eot', '.mp3', '.ogg', '.wav', '.webm', '.mp4'}:
                        z.write(path, name)
            os.link(packed, output)
    print('Azion fixture archive sha256', hashlib.sha256(output.read_bytes()).hexdigest())


def assets(archive, directory, name):
    """Stage only the generated test archive for the public assets Worker."""
    if not re.fullmatch(r'pf-[a-z0-9-]{3,50}', name):
        raise runner.Stop('Use a dedicated pf- Worker name')
    with zipfile.ZipFile(archive) as source:
        marker = 'wordpress/wp-content/mu-plugins/' + MARKER
        if marker not in source.namelist() or source.read(marker) != (CONFORMANCE / 'php' / MARKER).read_bytes():
            raise runner.Stop('Missing throwaway marker in the public archive')
    directory.mkdir(mode=0o700)
    data = directory / 'parts'
    data.mkdir(mode=0o700)
    digest = hashlib.sha256()
    count = size = 0
    with archive.open('rb') as stream:
        while chunk := stream.read(16 * 1024 * 1024):
            if count >= 5:
                raise runner.Stop('The fixture exceeds five 16 MiB parts')
            digest.update(chunk)
            size += len(chunk)
            (data / f'part-{count}.bin').write_bytes(chunk)
            count += 1
    shutil.copyfile(HERE / 'conformance-assets.mjs', directory / 'conformance-assets.mjs')
    (directory / 'wrangler.toml').write_text(
        f'name = "{name}"\nmain = "conformance-assets.mjs"\ncompatibility_date = "2026-07-08"\n'
        'workers_dev = true\npreview_urls = false\n'
        f'[vars]\nPARTS = "{count}"\nARCHIVE_BYTES = "{size}"\n'
        '[assets]\ndirectory = "./parts"\nbinding = "ASSETS"\nrun_worker_first = true\n')
    print('Public archive parts', count, 'sha256', digest.hexdigest())


def fixture(directory):
    staging.private_directory(directory)
    for name in ('site.json', 'seed-config.json', 'secrets.json', 'staging.json'):
        if (directory / name).is_symlink():
            raise runner.Stop('Use the private staging records directly')
    try:
        secrets = json.loads(staging.read_private(directory / 'secrets.json'))
        login = json.loads(staging.read_private(directory / 'seed-config.json'))
        site = staging.Staging(directory, create=False)
    except ValueError:
        raise runner.Stop('Use valid private staging records') from None
    if (site.backend != 'sqlite' or site.spec['woocommerce'] is not False
            or site.state.get('gateway_worker') != site.name or 'gateway_worker' not in site.state.get('ready_workers', [])
            or login['url'] != site.gateway or not re.fullmatch('[0-9a-f]{64}', secrets['access'])
            or not re.fullmatch(r'[A-Za-z0-9_-]{12,}', login['password'])):
        raise runner.Stop('Expected a matching WordPress-only SQLite gateway, seed and access record')
    return site.gateway, secrets['access'], login['password']


def export(site, directory):
    """Give a private browser host fixture access without the origin or deployment secrets."""
    origin, key, password = fixture(site)
    current = staging.Staging(site, create=False)
    directory.mkdir(mode=0o700)
    staging.secure_json(directory / 'site.json', {
        k: current.spec[k] for k in ('name', 'backend', 'account_id', 'workers_subdomain', 'woocommerce')})
    staging.secure_json(directory / 'staging.json', {
        k: current.state[k] for k in ('name', 'backend', 'account', 'gateway', 'gateway_worker', 'ready_workers')})
    staging.secure_json(directory / 'seed-config.json', {'url': origin, 'password': password})
    staging.secure_json(directory / 'secrets.json', {'access': key})


def check_inventory(rows, hello):
    if hello:
        if len(rows) != 1 or Path(rows[0]['file']).name != 'hello.test.js' or rows[0]['status'] != 'expected':
            raise runner.Stop('The hello control must run once and pass')
        return
    total = expected_total('wp', 'azion')
    if len(rows) != total:
        raise runner.Stop(f"Expected {total} tests, received {len(rows)}")
    seen = set()
    for row in rows:
        if (not isinstance(row, dict) or row.get('status') not in STATS_KEYS
                or not all(isinstance(row.get(k), str) for k in ('file', 'title', 'project'))
                or not row['file'] or not row['title']):
            raise runner.Stop('The WordPress inventory contains an invalid result')
        # runner.walk keeps the full nested title. An unnamed Playwright project is valid.
        identity = (row['file'], row['title'], row['project'])
        if identity in seen:
            raise runner.Stop('The WordPress inventory contains a duplicate result')
        seen.add(identity)
    if all(row['status'] == 'skipped' for row in rows):
        raise runner.Stop('No WordPress test executed')


def run(args):
    origin, key, password = fixture(args.site)
    work = args.work_dir.resolve()
    suite = work / ('wp-' + PIN)
    head = subprocess.run(['git', '-C', str(suite), 'rev-parse', 'HEAD'], capture_output=True, text=True)
    if (head.returncode or head.stdout.strip() != PIN or not (suite / 'node_modules/playwright-core').is_dir()
            or not (suite / HELLO).is_file()):
        raise runner.Stop('Install the pinned WordPress suite with vps-run.sh install wp')
    args.run_dir.mkdir(mode=0o700)
    # Only the gateway key and synthetic login are needed by the browser. Neither
    # the deployment directory nor the rest of its private state is passed to it.
    with tempfile.TemporaryDirectory(dir=args.run_dir) as private:
        temp = Path(private).resolve()
        token = temp / 'access'
        with os.fdopen(os.open(token, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as out:
            out.write(key)
        saved = os.environ.copy()
        try:
            os.environ.clear()
            os.environ.update({k: saved[k] for k in (
                'HOME', 'PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'PLAYWRIGHT_BROWSERS_PATH', 'PF_CONFORMANCE_DENY'
            ) if k in saved})
            os.environ.update(PF_AZION_CONFORMANCE_ORIGIN=origin, PF_AZION_CONFORMANCE_TOKEN_FILE=str(token),
                              PF_AZION_CONFORMANCE_SUITE=str(suite), WP_USERNAME='stageadmin', WP_PASSWORD=password)
            forms = wp.redact.all_forms([key, password])
            # prepare prints response headers and the marker may return external text.
            capture = io.StringIO()
            try:
                with redirect_stdout(capture):
                    seed_wordpress(origin, password, 'stageadmin', VERSION)
                    runner.cmd_prepare(SimpleNamespace(base_url=origin, cache='off', suite='wp', run_dir=str(temp)))
            except runner.Stop as exc:
                raise runner.Stop(wp.redact.mask_values(str(exc), forms)[0]) from None
            finally:
                os.environ.pop('WP_PASSWORD', None)
                print(wp.redact.mask_values(capture.getvalue(), forms)[0], end='')
            options = SimpleNamespace(run_dir=temp, work_dir=work, spec=[HELLO] if args.hello else [])
            try:
                status = run_suite(options, forms)
            finally:
                # Only export text after the value and shape filters, even on a setup failure.
                for name in ('playwright.log', 'report.json', 'results.json'):
                    path = temp / name
                    if path.is_file() and not path.is_symlink() and not wp.redact.is_binary(str(path)):
                        wp.redact.redact_file(str(path), forms)
                        shutil.copyfile(path, args.run_dir / name)
            if not (args.run_dir / 'results.json').is_file():
                raise runner.Stop('No WordPress results. Check the sanitized Playwright log')
            check_inventory(json.loads((args.run_dir / 'results.json').read_text()), args.hello)
            return status
        finally:
            os.environ.clear()
            os.environ.update(saved)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True, dest='action')
    archive = commands.add_parser('pack')
    archive.add_argument('build', type=Path)
    archive.add_argument('output', type=Path)
    split = commands.add_parser('assets')
    split.add_argument('archive', type=Path)
    split.add_argument('directory', type=Path)
    split.add_argument('--name', required=True)
    private = commands.add_parser('export')
    private.add_argument('site', type=Path)
    private.add_argument('directory', type=Path)
    browser = commands.add_parser('run')
    browser.add_argument('site', type=Path)
    browser.add_argument('--work-dir', type=Path, required=True)
    browser.add_argument('--run-dir', type=Path, required=True)
    browser.add_argument('--hello', action='store_true', help='Run just the pinned hello control')
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.action == 'pack':
            pack(args.build, args.output)
            return 0
        if args.action == 'assets':
            assets(args.archive, args.directory, args.name)
            return 0
        if args.action == 'export':
            export(args.site, args.directory)
            return 0
        return run(args)
    except runner.Stop as error:
        print('Azion conformance stopped:', error, file=sys.stderr)
    except (OSError, KeyError, ValueError, TypeError, RuntimeError, zipfile.BadZipFile) as error:
        print('Azion conformance stopped. Check the fixture and private records:', type(error).__name__, file=sys.stderr)
    return 3


if __name__ == '__main__':
    sys.exit(main())
