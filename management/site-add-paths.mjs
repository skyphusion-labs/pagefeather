// The files of one site add (#4328). The server makes each path from its write root and
// its own operation ID. No request gives a part of one. This module opens no file.
import { isAbsolute, join } from 'node:path';

const operation = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function addPaths(writeRoot, operationId) {
  if (typeof writeRoot !== 'string' || !isAbsolute(writeRoot) || typeof operationId !== 'string' ||
      !operation.test(operationId)) return null;
  const folder = join(writeRoot, operationId);
  const file = name => join(folder, name);
  return Object.freeze({ folder, retry: file('retry.json'), token: file('site.token'), admin: file('admin.json'),
    started: file('started'), envelope: file('envelope.json') });
}
