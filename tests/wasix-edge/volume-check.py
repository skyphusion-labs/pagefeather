"""Write or read a synthetic receipt on an authenticated Wasmer volume fixture."""

import argparse
import json
import re
import secrets
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('release')
    parser.add_argument('--token-file', required=True, type=Path)
    parser.add_argument('--receipt', required=True)
    parser.add_argument('--write', action='store_true')
    args = parser.parse_args()
    origin = args.origin.rstrip('/')
    if not re.fullmatch(r'https://[a-z0-9-]+(?:\.id)?\.wasmer\.app', origin):
        parser.error('Use the generated Wasmer primary or preview hostname')
    if not re.fullmatch(r'[a-f0-9]{32}', args.receipt):
        parser.error('Use a synthetic receipt with 32 lowercase hex digits')
    token = args.token_file.read_text().strip()
    client = build_opener(NoRedirect())
    deadline = time.monotonic() + 90
    request_data = json.dumps({'value': args.receipt}).encode() if args.write else None
    while time.monotonic() < deadline:
        request = Request(origin + '/?probe=' + secrets.token_hex(6), data=request_data,
                          headers={'X-Pagefeather-Probe': token})
        try:
            with client.open(request, timeout=12) as response:
                if json.load(response) == {'release': args.release, 'stored': args.receipt}:
                    print(f'Release {args.release}: volume receipt verified')
                    return
        except (URLError, TimeoutError, ValueError):
            pass
        time.sleep(2)
    raise SystemExit('The expected release and receipt did not appear')


if __name__ == '__main__':
    main()
