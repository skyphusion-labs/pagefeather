"""Verify browser cache headers on a disposable Bunny WordPress fixture."""
import argparse
from http.cookiejar import CookieJar
import json
from pathlib import Path
import re
import secrets
from urllib import error, parse, request

from smoke import NoRedirect


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('--token-file', type=Path, required=True)
    parser.add_argument('--password-file', type=Path, required=True)
    args = parser.parse_args()
    origin = args.origin.rstrip('/')
    if not re.fullmatch(r'https://[a-z0-9-]+\.(?:bunny\.run|b-cdn\.net)', origin):
        parser.error('Use the disposable fixture system origin')
    token = args.token_file.read_text().strip()
    password = args.password_file.read_text().strip()
    if not token or not password:
        parser.error('The credential files must be nonempty')

    guest = request.build_opener(NoRedirect())
    cookies = CookieJar()
    admin = request.build_opener(NoRedirect(), request.HTTPCookieProcessor(cookies))

    def hit(label, client, url, expected, data=None):
        address = parse.urljoin(origin + '/', url)
        target = parse.urlsplit(address)
        if f'{target.scheme}://{target.netloc}' != origin:
            raise RuntimeError(f'{label} points outside the fixture')
        req = request.Request(address, data=data, headers={'X-Pagefeather-Probe': token})
        try:
            response = client.open(req, timeout=40)
        except error.HTTPError as failure:
            response = failure
        with response:
            if response.code != expected:
                raise RuntimeError(f'{label} returned HTTP {response.code}, expected {expected}')
            return response.headers, response.read()

    _, body = hit('published posts', guest, '/?rest_route=/wp/v2/posts', 200)
    post = next((post for post in json.loads(body) if post['title']['rendered'] == 'Hello world!'), None)
    if not post:
        raise RuntimeError('The disposable fixture needs its default published post')

    cases = []
    restrictive = {'no-cache', 'no-store', 'private'}

    def check(label, client, url, expected, private=False, logged_in=False, is_post=False):
        headers, body = hit(label, client, url, expected)
        cache = headers.get_all('Cache-Control', [])
        directives = {part.strip().lower().split('=', 1)[0] for value in cache for part in value.split(',')}
        browser = restrictive <= directives if private else not (restrictive & directives)
        cdn = headers.get('cdn-cache')
        bypass = cdn == 'BYPASS'
        origin_policy = headers.get('X-Pagefeather-Cache-Control')
        preserved = cache == ([] if origin_policy == '(absent)' else [origin_policy])
        identity = (b'id="wpadminbar"' in body) == logged_in
        content = not is_post or b'Hello world!' in body
        cases.append({'case': label, 'cacheControl': cache, 'wordpressCacheControl': origin_policy,
                      'cdnCache': cdn, 'pass': browser and bypass and preserved and identity and content})

    check('guest post', guest, post['link'], 200, is_post=True)
    _, login = hit('login form', admin, '/wp-login.php', 200)
    if b'loginform' not in login:
        raise RuntimeError('The fixture did not serve the WordPress login form')
    form = parse.urlencode({'log': 'admin', 'pwd': password, 'testcookie': '1',
                            'redirect_to': origin + '/wp-admin/'}).encode()
    hit('login', admin, '/wp-login.php', 302, form)
    if not any(cookie.name.startswith('wordpress_logged_in_') for cookie in cookies):
        raise RuntimeError('WordPress did not set a logged-in cookie')

    check('logged-in post', admin, post['link'], 200, private=True, logged_in=True, is_post=True)
    check('logged-in admin', admin, '/wp-admin/', 200, private=True, logged_in=True)
    missing = '/pagefeather-cache-missing-' + secrets.token_hex(8) + '/'
    check('guest 404', guest, missing, 404, private=True)
    check('guest post after login', guest, post['link'], 200, is_post=True)
    print(json.dumps(cases, indent=2))
    return 0 if all(case['pass'] for case in cases) else 1


if __name__ == '__main__':
    raise SystemExit(main())
