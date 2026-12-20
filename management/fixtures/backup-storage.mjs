// In-memory protocol doubles. Separate request shapes exercise the real adapters.
import assert from 'node:assert/strict';
import { r2Storage, s3Storage } from '../backup-storage.mjs';

function memory() {
  const objects = new Map();
  let fault;
  function check(operation, key, after = false) {
    if (fault?.operation === operation && key.endsWith(fault.suffix) && fault.after === after) {
      fault = null;
      throw new Error('private storage diagnostic');
    }
  }
  return {
    objects,
    failNext(operation, suffix = '', after = false) { fault = { operation, suffix, after }; },
    put(key, bytes) {
      check('put', key);
      assert.ok(!objects.has(key));
      objects.set(key, bytes.slice());
      check('put', key, true);
    },
    get(key) { check('get', key); return objects.get(key)?.slice(); },
    remove(key) { check('delete', key); objects.delete(key); },
    page(prefix, cursor) {
      check('list', prefix);
      const all = [...objects.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = Number(cursor ?? 0);
      const keys = all.slice(start, start + 2);
      return { keys, more: all.length > start + 2, next: String(start + 2) };
    },
  };
}

export function fakeR2() {
  const db = memory();
  const bucket = {
    put(key, bytes, options) {
      assert.equal(options.onlyIf.get('If-None-Match'), '*');
      db.put(key, bytes);
      return { key };
    },
    get(key) {
      const bytes = db.get(key);
      return bytes && { size: bytes.length, arrayBuffer: () => bytes.buffer };
    },
    list({ prefix, cursor }) {
      const { keys, more, next } = db.page(prefix, cursor);
      return { objects: keys.map(key => ({ key })), truncated: more, cursor: next };
    },
    delete(key) { db.remove(key); },
  };
  return { storage: r2Storage({ bucket, prefix: 'private/controller' }), objects: db.objects, failNext: db.failNext };
}

export function fakeS3() {
  const db = memory();
  const bucket = 'fixture-private';
  const expectedOwner = '123456789012';
  function check({ Bucket, ExpectedBucketOwner }) {
    assert.equal(Bucket, bucket);
    assert.equal(ExpectedBucketOwner, expectedOwner);
  }
  const client = {
    putObject(input) {
      check(input);
      assert.equal(input.IfNoneMatch, '*');
      assert.equal(input.ACL, undefined);
      db.put(input.Key, input.Body);
    },
    getObject(input) {
      check(input);
      const bytes = db.get(input.Key);
      if (!bytes) throw Object.assign(new Error('private storage diagnostic'), { name: 'NoSuchKey' });
      return { ContentLength: bytes.length, Body: { transformToByteArray: () => bytes } };
    },
    listObjectsV2(input) {
      check(input);
      const { keys, more, next } = db.page(input.Prefix, input.ContinuationToken);
      return { Contents: keys.map(Key => ({ Key })), IsTruncated: more, NextContinuationToken: next };
    },
    deleteObject(input) { check(input); db.remove(input.Key); },
  };
  return { storage: s3Storage({ client, bucket, prefix: 'private/controller', expectedOwner }),
    objects: db.objects, failNext: db.failNext };
}
