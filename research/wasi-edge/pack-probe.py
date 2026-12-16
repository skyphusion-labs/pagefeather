"""Embed the probe and the WordPress core files it exercises in the component."""

import base64
import hashlib
from pathlib import Path
import re
import sys
from zipfile import ZipFile


def main():
    archive, output = map(Path, sys.argv[1:])
    here = Path(__file__).resolve().parent
    build = (here.parents[1] / 'runtime/build.sh').read_text()
    expected = re.search(r'^WP_SHA1=([0-9a-f]{40})$', build, re.MULTILINE)[1]
    if hashlib.sha1(archive.read_bytes()).hexdigest() != expected:
        raise SystemExit('WordPress archive does not match the runtime pin')

    entries = ('version.php', 'plugin.php', 'class-wp-hook.php', 'class-wp-filter-sentinel.php')
    with ZipFile(archive) as files:
        outer = '$pf_core = [\n'
        for name in entries:
            source = files.read('wordpress/wp-includes/' + name)
            outer += f"    '{name}' => base64_decode('{base64.b64encode(source).decode()}'),\n"
    source = (outer + '];\n' + (here / 'probe.php').read_text().removeprefix('<?php\n')).encode()
    with output.open('w') as header:
        header.write('static const char php_probe[] = {\n')
        for offset in range(0, len(source), 16):
            header.write('    ' + ', '.join(f'0x{byte:02x}' for byte in source[offset:offset + 16]) + ',\n')
        header.write('    0,\n};\n')


if __name__ == '__main__':
    main()
