"""Exercise media and font uploads on a disposable Bunny Edge site."""
import argparse
import base64
import json
import re
import secrets
import struct
import urllib.error
import urllib.parse
import urllib.request
import zlib
from pathlib import Path

from smoke import NoRedirect


def png():
    def chunk(name, data):
        return struct.pack('>I', len(data)) + name + data + struct.pack('>I', zlib.crc32(name + data))

    pixels = (b'\x00' + b'\x22\x77\xcc' * 32) * 32
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>2I5B', 32, 32, 8, 2, 0, 0, 0)) + chunk(
        b'IDAT', zlib.compress(pixels)
    ) + chunk(b'IEND', b'')


def font_form(filename, font, family):
    boundary = '----pagefeather-' + secrets.token_hex(16)
    settings = json.dumps({'fontFamily': family, 'fontStyle': 'normal', 'fontWeight': '400', 'src': ['upload']})
    parts = [
        f'--{boundary}\r\nContent-Disposition: form-data; name="font_face_settings"\r\n\r\n{settings}\r\n'.encode(),
        f'--{boundary}\r\nContent-Disposition: form-data; name="upload"; filename="{filename}"\r\n'
        'Content-Type: font/woff2\r\n\r\n'.encode(),
        font,
        f'\r\n--{boundary}--\r\n'.encode(),
    ]
    return b''.join(parts), 'multipart/form-data; boundary=' + boundary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('--token-file', type=Path, required=True)
    parser.add_argument('--password-file', type=Path, required=True)
    parser.add_argument('--storage-access-file', type=Path, required=True)
    parser.add_argument('--font', type=Path, required=True, help='A test WOFF2 file')
    args = parser.parse_args()
    origin = args.origin.removesuffix('/')
    if not re.fullmatch(r'https://[a-z0-9-]+\.bunny\.run', origin):
        parser.error('Use the disposable Bunny Edge system URL')
    access = json.loads(args.storage_access_file.read_text())
    if not re.fullmatch(r'https://(?:[a-z]+\.)?storage\.bunnycdn\.com/[a-z0-9-]+/', access['endpoint']):
        parser.error('Use a Bunny Storage zone API URL')
    token = args.token_file.read_text().strip()
    password = args.password_file.read_text().strip()
    basic = 'Basic ' + base64.b64encode(('admin:' + password).encode()).decode()
    client = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler())
    suffix = secrets.token_hex(4)
    font = args.font.read_bytes()
    assert font.startswith(b'wOF2')

    def request(label, url, *, method='GET', body=None, headers=None, expected=200):
        req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
        try:
            reply = client.open(req, timeout=70)
        except urllib.error.HTTPError as err:
            reply = err
        with reply:
            payload = reply.read()
            if reply.status != expected:
                try:
                    error = json.loads(payload)
                except ValueError:
                    error = {}
                diagnostic = {key: error[key] for key in ('code', 'message', 'phase', 'error') if key in error}
                print(f'{label}: HTTP {reply.status}, expected {expected} {diagnostic}', flush=True)
                raise SystemExit(1)
            print(f'{label}: HTTP {reply.status}', flush=True)
            return payload, reply.headers

    def wp(label, path, *, method='GET', body=None, headers=None, expected=200):
        return request(label, origin + path, method=method, body=body,
                       headers={'X-Pagefeather-Probe': token, **(headers or {})}, expected=expected)

    def rest(label, route, *, method='POST', body=None, headers=None, expected=201):
        return json.loads(wp(label, '/?rest_route=/wp/v2/' + route, method=method, body=body,
                             headers={'Authorization': basic, **(headers or {})}, expected=expected)[0])

    def verify(public_url, content, mime, prefix):
        parts = urllib.parse.urlsplit(public_url)
        assert parts.scheme == 'https' and parts.netloc == urllib.parse.urlsplit(origin).netloc
        assert parts.path.startswith(prefix) and not parts.query and not parts.fragment
        got, headers = wp('Edge file readback', parts.path)
        assert got == content
        request('Unauthenticated Edge file', public_url, expected=404)
        assert headers['Content-Type'].split(';')[0] == mime
        head, head_headers = wp('Edge file head', parts.path, method='HEAD')
        assert not head and int(head_headers['Content-Length']) == len(content)
        key = parts.path.removeprefix('/wp-content/')
        url = access['endpoint'] + key
        auth = {'AccessKey': access['accessKey']}
        stored, metadata = request('Private Bunny Storage readback', url, headers=auth)
        assert stored == content
        byte_range, range_headers = request('Private storage byte range', url,
                                            headers={**auth, 'Range': 'bytes=0-3'}, expected=206)
        assert byte_range == content[:4] and range_headers['Content-Range'] == f'bytes 0-3/{len(content)}'
        request('Private storage conditional read', url,
                headers={**auth, 'If-None-Match': metadata['ETag']}, expected=304)
        return parts.path, key

    data = png()
    uploaded = rest('WordPress Media upload', 'media', body=data, headers={
        'Content-Type': 'image/png', 'Content-Disposition': f'attachment; filename="pf-media-{suffix}.png"',
    })
    image_path, image_key = verify(uploaded['source_url'], data, 'image/png', '/wp-content/uploads/')
    family = 'Pagefeather Test ' + suffix
    family_id = rest('WordPress font family', 'font-families',
                     body=json.dumps({'font_family_settings': json.dumps({'name': family, 'slug': 'pf-test-' + suffix, 'fontFamily': family})}).encode(),
                     headers={'Content-Type': 'application/json'})['id']
    form, mimetype = font_form('pf-font-' + suffix + '.woff2', font, family)
    face = rest('WordPress Font Library file upload', f'font-families/{family_id}/font-faces', body=form,
                headers={'Content-Type': mimetype})
    src = face['font_face_settings']['src']
    font_path, font_key = verify(src[0] if isinstance(src, list) else src, font, 'font/woff2', '/wp-content/uploads/fonts/')
    rest('WordPress Media deletion', f'media/{uploaded["id"]}&force=true', method='DELETE', expected=200)
    rest('WordPress font face deletion', f'font-families/{family_id}/font-faces/{face["id"]}&force=true',
         method='DELETE', expected=200)
    for path, key in ((image_path, image_key), (font_path, font_key)):
        wp('Deleted Edge file', path, expected=404)
        request('Deleted private file', access['endpoint'] + key,
                headers={'AccessKey': access['accessKey']}, expected=404)


if __name__ == '__main__':
    main()
