// Inject a private bucket binding or a scoped SDK client. No ambient credentials.
const namespace = /^[a-f0-9]{64}$/;
const leaf = /^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.(snapshot|complete)$/;
const limit = 16 * 1024 * 1024;

export class BackupError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function checkSize(size) {
  if (!Number.isSafeInteger(size) || size < 1 || size > limit) throw new BackupError('size');
}

function scoped(prefix, api) {
  if (typeof prefix !== 'string' || prefix.length > 256 ||
      !prefix.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))) {
    throw new BackupError('configuration');
  }
  return {
    prefix,
    forStore(hash) {
      if (typeof hash !== 'string' || !namespace.test(hash)) throw new BackupError('configuration');
      const root = prefix + '/v1/' + hash + '/';
      const key = name => {
        if (typeof name !== 'string' || !leaf.test(name)) throw new BackupError('configuration');
        return root + name;
      };
      return {
        async put(name, bytes) {
          checkSize(bytes.byteLength);
          await api.put(key(name), bytes);
        },
        async get(name) {
          const bytes = await api.get(key(name));
          checkSize(bytes.byteLength);
          return bytes;
        },
        async remove(name) { await api.remove(key(name)); },
        async ids() {
          const ids = new Set();
          const seen = new Set();
          let cursor;
          do {
            const page = await api.list(root, cursor);
            for (const path of page.keys) {
              if (!path.startsWith(root)) throw new BackupError('storage');
              const match = leaf.exec(path.slice(root.length));
              if (match?.[2] === 'complete') ids.add(match[1]);
            }
            if (page.more === false) break;
            cursor = page.next;
            if (page.more !== true || typeof cursor !== 'string' || !cursor || seen.has(cursor)) {
              throw new BackupError('storage');
            }
            seen.add(cursor);
          } while (true);
          return [...ids];
        },
      };
    },
  };
}

export function r2Storage({ bucket, prefix }) {
  return scoped(prefix, {
    async put(key, bytes) {
      const result = await bucket.put(key, bytes, { onlyIf: new Headers({ 'If-None-Match': '*' }) });
      if (!result) throw new BackupError('storage');
    },
    async get(key) {
      const object = await bucket.get(key);
      if (!object) throw new BackupError('integrity');
      checkSize(object.size);
      return new Uint8Array(await object.arrayBuffer());
    },
    async list(prefix, cursor) {
      const page = await bucket.list({ prefix, cursor });
      return { keys: page.objects.map(o => o.key), more: page.truncated, next: page.cursor };
    },
    remove: key => bucket.delete(key),
  });
}

// AWS SDK v3 aggregate S3 client. Keep the SDK out of the shared controller.
export function s3Storage({ client, bucket, prefix, expectedOwner }) {
  if (typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
      typeof expectedOwner !== 'string' || !/^\d{12}$/.test(expectedOwner)) throw new BackupError('configuration');
  const scope = { Bucket: bucket, ExpectedBucketOwner: expectedOwner };
  return scoped(prefix, {
    put: (Key, Body) => client.putObject({ ...scope, Key, Body, IfNoneMatch: '*' }),
    async get(Key) {
      let object;
      try { object = await client.getObject({ ...scope, Key }); }
      catch (error) {
        if (error?.name === 'NoSuchKey') throw new BackupError('integrity');
        throw error;
      }
      try {
        checkSize(object.ContentLength);
        return await object.Body.transformToByteArray();
      } finally {
        object.Body?.destroy?.();
      }
    },
    async list(Prefix, ContinuationToken) {
      const page = await client.listObjectsV2({ ...scope, Prefix, ContinuationToken });
      return { keys: (page.Contents ?? []).map(o => o.Key), more: page.IsTruncated, next: page.NextContinuationToken };
    },
    remove: Key => client.deleteObject({ ...scope, Key }),
  });
}
