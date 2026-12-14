import { PACK_ARCHIVE, packArchiveSize, packTarHeader } from '../pack-archive.mjs';

// Turn legacy test assets into an archived release fixture. The independent
// packager test also opens its production archive with the system tar.
export function archivePackAssets(assets, prefix = '') {
  const indexName = prefix + 'remote-packs-index.json';
  const index = JSON.parse(new TextDecoder().decode(assets.get(indexName)));
  index.archive = PACK_ARCHIVE;
  const archive = Buffer.alloc(packArchiveSize(index));
  let offset = 0;
  for (const f of index.files) {
    const name = prefix + f.asset;
    const header = packTarHeader(f);
    archive.set(header, offset);
    offset += header.length;
    archive.set(assets.get(name), offset);
    offset += Math.ceil(f.size / header.length) * header.length;
    assets.delete(name);
  }
  const indexBytes = Buffer.from(JSON.stringify(index));
  assets.set(indexName, indexBytes);
  assets.set(prefix + PACK_ARCHIVE, archive);
  return indexBytes;
}
