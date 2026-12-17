"""Drive the native wp-admin ZIP upload and overwrite form on a local probe."""
import html
import io
import re
import subprocess
import sys
import uuid
import zipfile
from pathlib import Path
from urllib.parse import urljoin

base, jar, tmp, version, *options = sys.argv[1:]
work = Path(tmp)
work.mkdir(exist_ok=True)
out = work / 'upload.html'


def curl(path, *args):
    result = subprocess.run(
        ['curl', '-q', '-sS', '-b', jar, '-c', jar, '-o', str(out), '-w', '%{http_code}', *args, urljoin(base, path)],
        check=True, capture_output=True, text=True,
    )
    assert result.stdout == '200', (result.stdout, path)
    return out.read_text()


def plugin_zip(version):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w', zipfile.ZIP_DEFLATED) as package:
        plugin = f"""<?php
/* Plugin Name: Pagefeather Persistence Probe
Version: {version}
*/
add_action('rest_api_init', static function () {{
    register_rest_route('pf-probe/v1', '/version', [
        'methods' => 'GET',
        'callback' => static function () {{ return '{version}'; }},
        'permission_callback' => '__return_true',
    ]);
}});
"""
        package.writestr('pf-persistence-probe/probe.php', plugin)
        package.writestr('pf-persistence-probe/probe.css', f'/* {version} */')
        if options == ['oversize']:
            block = bytes(1024 * 1024)
            for number in range(33):
                package.writestr(f'pf-persistence-probe/data/{number}.bin', block)
    return stream.getvalue()


page = curl('/wp-admin/plugin-install.php')
form = re.search(r'<form[^>]+class="[^"]*wp-upload-form[^"]*".*?</form>', page, re.S).group(0)
nonce = re.search(r'name="_wpnonce" value="([^"]+)"', form).group(1)
boundary = uuid.uuid4().hex
payload = work / 'upload.multipart'
with payload.open('wb') as body:
    body.write(f'--{boundary}\r\nContent-Disposition: form-data; name="_wpnonce"\r\n\r\n{nonce}\r\n'.encode())
    body.write(f'--{boundary}\r\nContent-Disposition: form-data; name="pluginzip"; filename="probe.zip"\r\nContent-Type: application/zip\r\n\r\n'.encode())
    body.write(plugin_zip(version))
    body.write(f'\r\n--{boundary}--\r\n'.encode())
page = curl('/wp-admin/update.php?action=upload-plugin', '-H', f'Content-Type: multipart/form-data; boundary={boundary}', '--data-binary', f'@{payload}')
replace = re.search(r'class="[^"]*update-from-upload-overwrite[^"]*" href="([^"]+)"', page)
if replace:
    page = curl(urljoin(base + "/wp-admin/", html.unescape(replace.group(1))))
if options == ['oversize']:
    assert 'The package exceeds the plugin ZIP size limit.' in page, 'oversize package was not rejected before extraction'
    print('PASS 33 MiB unpacked was rejected before extraction')
elif 'prototype storage fault' in page:
    print(f'PASS WordPress displayed the injected save failure for {version}')
elif 'Plugin installed successfully' in page or 'Plugin updated successfully' in page:
    print(f'PASS wp-admin saved version {version}')
else:
    raise SystemExit('FAIL wp-admin did not report a successful upload or the injected failure. See ' + str(out))
