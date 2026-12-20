// Protocol doubles for independent portability acceptance tests. No provider I/O.
import assert from 'node:assert/strict';
import { r2Storage, s3Storage } from '../../../management/backup-storage.mjs';

function objectsFixture() {
  const objects = new Map();
  let failure;
  function check(method, key) {
    if (failure && failure.method === method && key.endsWith(failure.suffix)) {
      failure = undefined;
      throw Error('fixture storage unavailable');
    }
  }
  return { objects, check, failNext(method, suffix = '') { failure = { method, suffix }; } };
}

export function fakeR2() {
  const f = objectsFixture();
  const bucket = {
    put(key, bytes, options) {
      f.check('put', key);
      assert.equal(options.onlyIf.get('If-None-Match'), '*');
      assert.equal(f.objects.has(key), false);
      f.objects.set(key, bytes.slice());
      return { key };
    },
    get(key) {
      f.check('get', key);
      const bytes = f.objects.get(key);
      return bytes && { size: bytes.length, arrayBuffer: () => bytes.slice().buffer };
    },
    delete(key) { f.check('delete', key); f.objects.delete(key); },
    list({ prefix, cursor }) {
      f.check('list', prefix);
      const keys = [...f.objects.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = Number(cursor ?? 0);
      return { objects: keys.slice(start, start + 2).map(key => ({ key })),
        truncated: start + 2 < keys.length, cursor: String(start + 2) };
    },
  };
  return { ...f, storage: r2Storage({ bucket, prefix: 'fixture/private' }) };
}

export function fakeS3() {
  const f = objectsFixture();
  function scope(input) {
    assert.equal(input.Bucket, 'fixture-private');
    assert.equal(input.ExpectedBucketOwner, '123456789012');
  }
  const client = {
    putObject(input) {
      scope(input);
      f.check('put', input.Key);
      assert.equal(input.IfNoneMatch, '*');
      assert.equal(input.ACL, undefined);
      assert.equal(f.objects.has(input.Key), false);
      f.objects.set(input.Key, input.Body.slice());
    },
    getObject(input) {
      scope(input);
      f.check('get', input.Key);
      const bytes = f.objects.get(input.Key);
      if (!bytes) throw Object.assign(Error('missing'), { name: 'NoSuchKey' });
      return { ContentLength: bytes.length, Body: { transformToByteArray: () => bytes.slice() } };
    },
    deleteObject(input) { scope(input); f.check('delete', input.Key); f.objects.delete(input.Key); },
    listObjectsV2(input) {
      scope(input);
      f.check('list', input.Prefix);
      const keys = [...f.objects.keys()].filter(k => k.startsWith(input.Prefix)).sort();
      const start = Number(input.ContinuationToken ?? 0);
      return { Contents: keys.slice(start, start + 2).map(Key => ({ Key })),
        IsTruncated: start + 2 < keys.length, NextContinuationToken: String(start + 2) };
    },
  };
  return { ...f, storage: s3Storage({ client, bucket: 'fixture-private', prefix: 'fixture/private',
    expectedOwner: '123456789012' }) };
}
