"""Prove that a disposable FastEdge seed changes both WordPress options."""
from pathlib import Path
import os
import re
import runpy
import sys

ROOT = Path(__file__).resolve().parents[2]
SUITE = ROOT / 'tests/conformance'
adapter = runpy.run_path(str(ROOT / 'research/edge-conformance.py'))
runner = runpy.run_path(str(SUITE / 'runner.py'))
seed = runpy.run_path(str(SUITE / 'seed.py'))


class CheckFailed(ValueError):
    pass


def require(ok, message):
    if not ok:
        raise CheckFailed(message)


def settings(site):
    status, _, page = site.req('GET', '/wp-admin/options-permalink.php')
    field = re.search(rb'name="permalink_structure"[^>]*value="([^"]*)"', page)
    nonce = re.search(rb'name="_wpnonce" value="([0-9a-f]+)"', page)
    require(status == 200 and field and nonce, f'Permalink form unavailable ({status})')
    return field[1].decode(), nonce[1].decode()


def active(site):
    status, data = site.json('GET', '/wp-json/wp/v2/themes?status=active')
    require(status == 200 and isinstance(data, list) and len(data) == 1, f'Theme lookup failed ({status})')
    return data[0]['stylesheet']


def redirect(site, reply, target):
    status, headers, _ = reply
    location = next((v for k, v in headers.items() if k.lower() == 'location'), None)
    path = '/wp-admin/' + target
    require(status == 302 and location == site.base + path, f'Unexpected redirect ({status})')
    status, _, page = site.req('GET', path)
    require(status == 200 and b'id="wpadminbar"' in page, f'Admin destination unavailable ({status})')


def main():
    base = os.environ['B']
    adapter['validate']('fastedge', base)
    site = runner['Site'](base)
    runner['check_target'](site, None)
    site.login('fixture', os.environ['ADMIN_PASSWORD'])
    verify_changes(site)


def verify_changes(site):
    old, nonce = settings(site)
    theme = active(site)
    value = '/%postname%/' if old != '/%postname%/' else '/%year%/%postname%/'
    target = 'twentytwentyone' if theme != 'twentytwentyone' else 'pagefeather-wasi-fixture'
    response = site.req('POST', '/wp-admin/options-permalink.php', {
        '_wpnonce': nonce, 'selection': value, 'permalink_structure': value,
        'category_base': '', 'tag_base': '', 'submit': 'Save Changes',
    }, form=True)
    redirect(site, response, 'options-permalink.php?settings-updated=true')
    require(settings(site)[0] == value, 'Permalink did not persist')
    print('Permalink 302 and readback passed', flush=True)
    status, _, page = site.req('GET', '/wp-admin/themes.php')
    nonce = seed['activation_nonce'](page, target)
    require(status == 200 and nonce, f'Theme activation link unavailable ({status})')
    response = site.req('GET', '/wp-admin/themes.php?action=activate&stylesheet=' + target + '&_wpnonce=' + nonce)
    redirect(site, response, 'themes.php?activated=true')
    require(active(site) == target, 'Theme did not persist')
    print('Theme 302 and separate REST readback passed', flush=True)


if __name__ == '__main__':
    try:
        main()
    except CheckFailed as error:
        sys.exit(str(error))
    except (OSError, ValueError, KeyError, runner['Stop']) as error:
        sys.exit(f'Settings rehearsal failed ({type(error).__name__})')
