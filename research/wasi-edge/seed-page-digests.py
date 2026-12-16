"""Generate the page digest table for one embedded SQLite seed image."""

import argparse
import hashlib
from pathlib import Path

PAGE_SIZE = 4096
IMAGE_LIMIT = 8 * 1024 * 1024


def format_digest(page):
    digest = hashlib.sha256(page).digest()
    return '{' + ', '.join(f'0x{byte:02x}' for byte in digest) + '}'


def write_header(image, output):
    with image.open('rb') as seed:
        data = seed.read(IMAGE_LIMIT + 1)
    if not PAGE_SIZE <= len(data) <= IMAGE_LIMIT or len(data) % PAGE_SIZE:
        raise ValueError('The SQLite seed must contain whole 4096-byte pages within the fixture size limit')
    if not data.startswith(b'SQLite format 3\0\x10\0'):
        raise ValueError('The fixture seed must be a SQLite image with 4096-byte pages')

    with output.open('w', encoding='ascii') as header:
        header.write('static const unsigned char seed_page_digests[][SHA256_DIGEST_LENGTH] = {\n')
        for offset in range(0, len(data), PAGE_SIZE):
            header.write(f'    {format_digest(data[offset:offset + PAGE_SIZE])},\n')
        header.write('};\n')
        header.write('static const unsigned char empty_page_digest[SHA256_DIGEST_LENGTH] = '
                     + format_digest(bytes(PAGE_SIZE)) + ';\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('seed', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    try:
        write_header(args.seed, args.output)
    except (OSError, ValueError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
