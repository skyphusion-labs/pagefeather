// Release packs are already compressed ZIPs. A flat ustar archive keeps them in
// one release asset. Read members as byte views and use the pack index for their
// names and sizes. Never extract archive paths to disk.
export const PACK_ARCHIVE = 'remote-packs.tar';
const BLOCK = 512;
const END = 2 * BLOCK;
const MAX_PACK = 64 * 1048576;
const MAX_ARCHIVE = 160 * 1048576;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const encoder = new TextEncoder();

export function packArchiveSize(index) {
  if (!Object.hasOwn(index, 'archive')) return null; // a release with individual pack assets
  if (index.archive !== PACK_ARCHIVE) throw new Error('remote-packs-index.json names an unknown archive');
  let size = END;
  const names = new Set();
  for (const f of index.files) {
    if (typeof f?.asset !== 'string' || !NAME.test(f.asset) || names.has(f.asset)) {
      throw new Error('remote-packs-index.json has an invalid or duplicate archive member name');
    }
    names.add(f.asset);
    if (!Number.isInteger(f.size) || f.size < 1 || f.size > MAX_PACK) {
      throw new Error(`${f.asset}: invalid pack size in the archive index`);
    }
    size += BLOCK + Math.ceil(f.size / BLOCK) * BLOCK;
    if (size > MAX_ARCHIVE) throw new Error(`${PACK_ARCHIVE} exceeds the ${MAX_ARCHIVE}-byte limit`);
  }
  return size;
}

// The canonical header emitted by the packager. It describes a regular file with
// fixed mode, owner and timestamp. Check the exact header when reading so a link,
// extension record, path prefix or alternate size cannot be interpreted as a pack.
export function packTarHeader({ asset, size }) {
  const header = new Uint8Array(BLOCK);
  header.set(encoder.encode(asset));
  header.set(encoder.encode('0000644\0' + '0000000\0' + '0000000\0'), 100);
  header.set(encoder.encode(size.toString(8).padStart(11, '0')), 124);
  header.set(encoder.encode('00000000000'), 136);
  header.fill(32, 148, 156);
  header.set(encoder.encode('0'), 156);
  header.set(encoder.encode('ustar\0' + '00'), 257);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.set(encoder.encode(sum.toString(8).padStart(6, '0') + '\0 '), 148);
  return header;
}

export function readPackArchive(index, bytes) {
  if (bytes.byteLength !== packArchiveSize(index)) throw new Error(`${PACK_ARCHIVE}: size does not match the pack index`);
  const files = new Map();
  let offset = 0;
  for (const f of index.files) {
    if (!packTarHeader(f).every((byte, i) => bytes[offset + i] === byte)) {
      throw new Error(`${PACK_ARCHIVE}: invalid header for ${f.asset}`);
    }
    const start = offset + BLOCK;
    const end = start + f.size;
    offset = start + Math.ceil(f.size / BLOCK) * BLOCK;
    if (bytes.subarray(end, offset).some((byte) => byte !== 0)) throw new Error(`${PACK_ARCHIVE}: invalid padding for ${f.asset}`);
    files.set(f.asset, bytes.subarray(start, end));
  }
  if (bytes.subarray(offset).some((byte) => byte !== 0)) throw new Error(`${PACK_ARCHIVE}: invalid end marker`);
  return files;
}
