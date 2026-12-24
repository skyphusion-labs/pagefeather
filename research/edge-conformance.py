"""Run the pinned WordPress seed and runner preparation on disposable edge sites."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

SUITE = Path(__file__).resolve().parents[1] / 'tests/conformance'


def validate(edge, base):
    if os.environ.get('CONFORMANCE') != 'on' or os.environ.get('THROWAWAY') != '1':
        raise ValueError('Only a disposable conformance job can run this adapter')
    domains = {
        'wasmer': r'https://pf-wp-[a-z0-9]{5,16}\.wasmer\.app',
        'fastedge': r'https://pagefeather-wasi-[a-f0-9]{12}(?:-[0-9]+)?\.fastedge\.app/site',
    }
    if not re.fullmatch(domains[edge], base):
        raise ValueError('Expected the generated rehearsal URL for this edge')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('edge', choices=['wasmer', 'fastedge'])
    parser.add_argument('--base-url', required=True)
    parser.add_argument('--run-dir', type=Path, required=True)
    args = parser.parse_args()
    validate(args.edge, args.base_url)
    user = {'wasmer': 'pagefeather', 'fastedge': 'fixture'}[args.edge]
    password = os.getenv('ADMIN_PASSWORD')
    if not password:
        parser.error('The job needs ADMIN_PASSWORD')
    os.umask(0o077)
    run = args.run_dir
    run.mkdir(mode=0o700)
    seed = run / 'seed'
    # Keep provider and broker credentials out of the WordPress clients.
    env = {k: os.environ[k] for k in ('PATH', 'LANG', 'SSL_CERT_FILE', 'SSL_CERT_DIR') if k in os.environ}
    result = subprocess.run([sys.executable, '-I', SUITE / 'seed.py', seed, '--theme', 'twentytwentyone'],
                            env=dict(env, B=args.base_url, ADMIN_USER=user, ADMIN_PASSWORD=password, SEED_NO_WOO='1'))
    if result.returncode:
        return result.returncode
    credentials = dict(line.removeprefix('export ').split('=', 1)
                       for line in (seed / 'creds.env').read_text().splitlines() if line.startswith('export WP_'))
    if credentials.get('WP_USERNAME') != user or not credentials.get('WP_PASSWORD'):
        raise ValueError('The seed returned no matching WordPress account')
    result = subprocess.run([sys.executable, '-I', SUITE / 'runner.py', 'prepare', '--suite', 'wp',
                             '--base-url', args.base_url, '--cache', 'off', '--run-dir', run],
                            env=dict(env, **credentials))
    if result.returncode == 0:
        print(json.dumps({'edge': args.edge, 'suite': 'wp', 'seed': 'passed', 'prepare': 'passed',
                          'upstream': None}))
    return result.returncode


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError) as error:
        sys.exit(f'Edge preparation refused: {error}')
