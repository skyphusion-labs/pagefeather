"""Prepare or run the private three-plugin Wasmer lifecycle fixture."""

import argparse
import json
from pathlib import Path
import shutil
import sys

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / 'research/wasmer-edge'))
from bundle import package_digest, private_json, save_private
from wasmer import app_request

FIXTURES = {
    'classic-editor': 'classic-editor.php',
    'contact-form-7': 'wp-contact-form-7.php',
    'wordpress-importer': 'wordpress-importer.php',
}


def prepare(run, config):
    package = run / 'package'
    if (run / 'progress.json').exists() or config['public'] or config['woocommerce']:
        raise ValueError('Prepare a fresh private lifecycle fixture without WooCommerce')
    control = package / 'control'
    pins = {}
    for line in (HERE.parent / 'plugins/pc-top.txt').read_text().splitlines():
        if line and not line.startswith('#'):
            slug, version, digest, *_ = line.split()
            if slug in FIXTURES:
                pins[slug] = {'version': version, 'sha256': digest, 'entry': FIXTURES[slug]}
    if pins.keys() != set(FIXTURES):
        raise ValueError('The plugin fixture list does not match the pinned suite')
    (control / 'lifecycle-pins.json').write_text(json.dumps(pins) + '\n')
    shutil.copyfile(HERE / 'plugin-lifecycle.php', control / 'plugin-lifecycle.php')
    manifest = package / 'app.yaml'
    text = manifest.read_text()
    if text.count('/pf/router.php') != 1:
        raise ValueError('Unexpected Wasmer router declaration')
    manifest.write_text(text.replace('/pf/router.php', '/pf/plugin-lifecycle.php', 1))
    config['package_sha256'] = package_digest(package)
    save_private(run / 'deployment.json', config)


def check(run):
    credentials = private_json(run / 'credentials.json')
    state = private_json(run / 'progress.json')
    if state['public'] is not False:
        raise ValueError('Run the plugin fixture on a private app')
    from urllib.request import Request
    from urllib.error import HTTPError
    from wasmer import HTTP

    results = {}
    for slug in FIXTURES:
        results[slug] = {}
        for action in ('install', 'activate', 'deactivate'):
            request = Request(state['origin'] + '/_pf/plugin-lifecycle',
                              headers={'X-Pagefeather-Probe': credentials['PF_PROBE_TOKEN'],
                                       'Content-Type': 'application/json'},
                              data=json.dumps({'slug': slug, 'action': action}).encode())
            try:
                with HTTP.open(request, timeout=65) as response:
                    body = json.load(response)
            except HTTPError as error:
                with error:
                    try:
                        body = json.load(error)
                    except ValueError:
                        body = {}
                results[slug][action] = {'http': error.code, **{key: body[key] for key in ('phase', 'code') if key in body}}
                break
            if body.get('action') != action or body.get('active') is not (action == 'activate'):
                raise ValueError(f'Unexpected lifecycle result for {slug} {action}')
            results[slug][action] = body
        status, body = app_request(state['origin'], credentials['PF_PROBE_TOKEN'], 'status')
        if status != 200 or body.get('installed') is not True:
            raise ValueError('The private WordPress fixture became unhealthy')
    print(json.dumps(results, indent=2))
    return int(not all(len(row) == 3 and 'version' in row['deactivate'] for row in results.values()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=('prepare', 'check'))
    parser.add_argument('run', type=Path)
    args = parser.parse_args()
    config = private_json(args.run / 'deployment.json')
    if not config['name'].startswith('pf-wasmer-plugins-'):
        parser.error('Use a disposable pf-wasmer-plugins-* app')
    if args.phase == 'prepare':
        prepare(args.run, config)
        return 0
    return check(args.run)


if __name__ == '__main__':
    sys.exit(main())
