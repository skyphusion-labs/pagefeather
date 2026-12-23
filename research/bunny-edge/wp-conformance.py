"""Run the pinned WordPress suite against an installed Bunny throwaway."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
CONFORMANCE = HERE.parent.parent / 'tests/conformance'
sys.path.insert(0, str(CONFORMANCE))
import redact
import runner

PIN = next(line.split('=', 1)[1] for line in (CONFORMANCE / 'pins.env').read_text().splitlines()
           if line.startswith('WP_DEVELOP_SHA='))


def seed_wordpress(origin, password, user_name='admin', theme_version=None):
    site = runner.Site(origin)
    runner.check_target(site, None)
    status, _, body = site.req('GET', '/wp-json/', cookies=False, keep_path=True)
    try:
        index = json.loads(body)
    except ValueError:
        index = None
    if status != 200 or not isinstance(index, dict) or 'wp/v2' not in (index.get('namespaces') or []):
        raise runner.Stop('/wp-json/ must answer the REST index. Enable pretty permalinks first.')
    status, headers, _ = site.req('GET', '/wp-includes/js/jquery/jquery.min.js', cookies=False)
    content_type = next((value for key, value in headers.items() if key.lower() == 'content-type'), '')
    if status != 200 or 'javascript' not in content_type:
        raise runner.Stop('WordPress browser assets are missing. Deploy with --public-assets.')
    site.login(user_name, password)
    status, theme = site.json('GET', '/wp-json/wp/v2/themes/twentytwentyone?context=edit')
    if (status != 200 or not isinstance(theme, dict)
            or (theme_version is not None and theme.get('version') != theme_version)):
        raise runner.Stop('Build the pinned twentytwentyone theme into this throwaway.')
    status, user = site.json('GET', '/wp-json/wp/v2/users/me?context=edit')
    if status != 200 or not isinstance(user, dict) or not user.get('id'):
        raise runner.Stop('The seeded admin login could not read the WordPress user')
    spec = importlib.util.spec_from_file_location('pf_seed', CONFORMANCE / 'seed.py')
    seed = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(seed)
    prefs = user.get('meta', {}).get('persisted_preferences') or {}
    if isinstance(prefs, str):
        prefs = json.loads(prefs)
    if not isinstance(prefs, dict):
        prefs = {}
    for context, options in seed.EDITOR_WELCOME_PREFS.items():
        current = prefs.get(context)
        prefs[context] = {**(current if isinstance(current, dict) else {}), **options}
    status, _ = site.json('POST', f'/wp-json/wp/v2/users/{int(user["id"])}',
                          {'meta': {'persisted_preferences': prefs}})
    if status != 200:
        raise runner.Stop('Could not dismiss the editor welcome guides on the throwaway')


def run_suite(args, forms):
    report = args.run_dir / 'report.json'
    log = args.run_dir / 'playwright.log'
    # Prevent the subprocess from inheriting a Browser Run arm or a spec list.
    env = {key: value for key, value in os.environ.items() if key not in (
        'BASE_URL', 'DRY', 'PF_BROWSER', 'PF_WORKERS', 'PF_TIER', 'PF_SPECS', 'PF_CONFORMANCE_ARM', 'NODE_OPTIONS',
    )}
    env.update(PF_WORKERS='1', PF_SPECS=' '.join(args.spec),
               NODE_OPTIONS='--require=' + json.dumps(str(HERE / 'conformance-preload.cjs')))
    arguments = ['bash', str(CONFORMANCE / 'vps-run.sh'), 'run', 'wp', str(args.work_dir), str(args.run_dir)]
    try:
        with log.open('x') as result, subprocess.Popen(
            arguments, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        ) as process:
            for line in process.stdout:
                safe, _ = redact.mask_values(line, forms)
                safe, _ = redact.redact_text(safe)
                result.write(safe)
                print(safe, end='', flush=True)
            status = process.wait()
    finally:
        try:
            if report.is_file():
                redact.redact_file(str(report), forms)
        finally:
            _, storage = runner.conformance_artifact_paths(args.run_dir)
            (args.run_dir / 'env').unlink(missing_ok=True)
            Path(storage).unlink(missing_ok=True)
    if report.is_file():
        runner.cmd_summarize(SimpleNamespace(report=str(report), out=str(args.run_dir / 'results.json')))
    return status


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('--probe-token-file', type=Path, required=True)
    parser.add_argument('--password-file', type=Path, required=True, help='Synthetic admin account password')
    parser.add_argument('--work-dir', type=Path, required=True, help='Directory used by vps-run.sh install wp')
    parser.add_argument('--run-dir', type=Path, required=True, help='New private directory for the results')
    parser.add_argument('--spec', action='append', default=[], help='Optional path under tests/e2e/specs')
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if not re.fullmatch(r'https://[a-z0-9-]+\.bunny\.run', args.origin):
            raise runner.Stop('Use the exact HTTPS Bunny system origin')
        token = args.probe_token_file.read_text().strip()
        password = args.password_file.read_text().strip()
        if not re.fullmatch(r'[a-f0-9]{64}', token) or len(password) < 12:
            raise runner.Stop('Use the deployment probe token and synthetic admin account password')
        args.work_dir = args.work_dir.resolve()
        args.run_dir = args.run_dir.resolve()
        suite = args.work_dir / f'wp-{PIN}'
        revision = subprocess.run(['git', '-C', str(suite), 'rev-parse', 'HEAD'], capture_output=True, text=True)
        if revision.returncode or revision.stdout.strip() != PIN or not (suite / 'node_modules/playwright-core').is_dir():
            raise runner.Stop('Install the pinned WordPress suite using vps-run.sh install wp')
        for spec in args.spec:
            if (not re.fullmatch(r'tests/e2e/specs/(?:[\w-]+/)*[\w-]+\.test\.js', spec)
                    or not (suite / spec).is_file()):
                raise runner.Stop('Each subset must name an existing pinned spec in tests/e2e/specs')
        args.run_dir.mkdir(mode=0o700)
        os.environ.update(
            PF_BUNNY_CONFORMANCE_ORIGIN=args.origin,
            PF_BUNNY_CONFORMANCE_TOKEN_FILE=str(args.probe_token_file.resolve()),
            PF_BUNNY_CONFORMANCE_SUITE=str(suite),
            WP_PASSWORD=password,
            WP_USERNAME='admin',
        )
        try:
            seed_wordpress(args.origin, password)
            runner.cmd_prepare(SimpleNamespace(base_url=args.origin, cache='off', suite='wp', run_dir=str(args.run_dir)))
            forms = redact.all_forms([token, password])
            os.environ.pop('WP_PASSWORD', None)
            return run_suite(args, forms)
        finally:
            (args.run_dir / 'env').unlink(missing_ok=True)
            os.environ.pop('WP_PASSWORD', None)
    except (runner.Stop, OSError, ValueError) as error:
        print(f'Bunny conformance stopped: {error}', file=sys.stderr)
        return 3


if __name__ == '__main__':
    sys.exit(main())
