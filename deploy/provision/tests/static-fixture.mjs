// A small wordpress-static.tar.gz for tests: a tar writer for the cases the reader must accept and refuse (pagefeather#4489).
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const BLOCK = 512;
const oct = (n, len) => `${n.toString(8).padStart(len - 1, '0')}\0`;

export function tarEntry(name, data = Buffer.alloc(0), { type = '0', prefix = '', link = '' } = {}) {
  const body = Buffer.from(data);
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100);
  h.write(oct(0o644, 8), 100);
  h.write(oct(0, 8), 108);
  h.write(oct(0, 8), 116);
  h.write(oct(body.length, 12), 124);
  h.write(oct(0, 12), 136);
  h.fill(' ', 148, 156);
  h.write(type, 156);
  h.write(link, 157, 100);
  h.write('ustar\0' + '00', 257);
  h.write(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK)]);
}

export const tarGz = (entries) => gzipSync(Buffer.concat([...entries, Buffer.alloc(2 * BLOCK)]));

export const SAMPLE_FILES = Object.freeze({
  '/wp-includes/css/dashicons.min.css': '.dashicons{}',
  '/wp-includes/js/jquery/jquery.min.js': 'window.jQuery=1;',
  '/wp-includes/images/w-logo-blue.png': '\x89PNG fixture',
});
export const HEADERS = '/wp-includes/*\n  Cache-Control: public, max-age=31536000, immutable\n';

// The three files the site check asks for, _headers, one pack file, one PHP file, and whatever extra entries are given.
export function staticArchive(extra = []) {
  return tarGz([
    tarEntry('public/', '', { type: '5' }),
    ...Object.entries(SAMPLE_FILES).map(([path, text]) => tarEntry(`public${path}`, text)),
    tarEntry('public/_headers', HEADERS),
    tarEntry('public/_pf/manifest.json', '{}'),
    tarEntry('public/wp-includes/version.php', '<?php'),
    ...extra,
  ]);
}

// What a site that serves the fixture answers for one of the three sample paths, or null for any other path.
export function staticResponse(url) {
  const path = new URL(url).pathname;
  if (!Object.hasOwn(SAMPLE_FILES, path)) return null;
  const type = path.endsWith('.css') ? 'text/css; charset=utf-8' : path.endsWith('.js') ? 'application/javascript' : 'image/png';
  return new Response(Buffer.from(SAMPLE_FILES[path]), { status: 200, headers: { 'content-type': type } });
}

export function writeStatic(dir, prefix = 'a.') {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${prefix}wordpress-static.tar.gz`), staticArchive());
}
