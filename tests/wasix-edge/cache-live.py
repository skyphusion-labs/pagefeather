"""Check the public guest cache policy and bypasses on a disposable Wasmer store."""

import json
from pathlib import Path
import sys
import time
from urllib.request import Request

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'research/wasmer-edge'))
from bundle import private_json
from wasmer import HTTP


def main():
    run = Path(sys.argv[1])
    config = private_json(run / 'deployment.json')
    if not config['name'].startswith('pf-wasmer-drill-') or '/' not in config.get('cache_paths', []):
        raise ValueError('Use a disposable recovery store with --cache-path /')
    state = private_json(run / 'progress.json')
    credentials = private_json(run / 'credentials.json')
    origin = state['origin']
    if origin != f"https://{config['name']}.wasmer.app" or state['public'] is not True:
        raise ValueError('The disposable store is not public at its generated hostname')

    def check(path, headers):
        request = Request(origin + path, headers={'Accept-Encoding': 'identity', **headers})
        with HTTP.open(request, timeout=25) as response:
            body = response.read()
            return {'http': response.status, 'bytes': len(body), 'cache_control': response.headers.get('Cache-Control'),
                    'age': response.headers.get('Age'), 'cache': response.headers.get('X-Cache')}

    guest = check('/', {})
    time.sleep(2)
    repeated = check('/', {})
    controls = {
        'cookie': check('/', {'Cookie': 'woocommerce_items_in_cart=1'}),
        'authorization': check('/', {'Authorization': 'Bearer synthetic-control'}),
        'probe': check('/', {'X-Pagefeather-Probe': credentials['PF_PROBE_TOKEN']}),
        'query': check('/?fixture=guest-control', {}),
        'cart_api': check('/?rest_route=/wc/store/v1/cart', {}),
    }
    report = {'guest': guest, 'repeat': repeated, 'bypass': controls}
    print(json.dumps(report, indent=2))
    if 's-maxage=30' not in (guest['cache_control'] or '') or 's-maxage=30' not in (repeated['cache_control'] or ''):
        raise RuntimeError('The eligible guest response did not carry the configured cache header')
    if int(repeated['age'] or 0) < 1:
        raise RuntimeError('The repeated guest request did not demonstrate a CDN hit')
    if any('no-store' not in (row['cache_control'] or '') or row['age'] is not None for row in controls.values()):
        raise RuntimeError('A bypass response did not remain no-store')


if __name__ == '__main__':
    main()
