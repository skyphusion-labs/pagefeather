// What the copy tool gives to migrateStore, for a test that is not about the copy.
import { storeHead, storedVersion } from '../schema.mjs';

export async function checkedCopy(driver, more = {}) {
  const from = await storedVersion(driver);
  return { backup: { from, sha256: '0'.repeat(64), head: from === 1 ? null : await storeHead(driver), unchanged: async () => true, ...more } };
}
