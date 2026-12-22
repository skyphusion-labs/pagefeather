// The store of a hosted service (#3866): the store contract on the driver of the host, and one check of
// the version marker and the schema digest before the first protected route. It holds no provider code.
import { SCHEMA_VERSION, storedVersion, verifySchema } from '../schema.mjs';
import { managementStore } from '../store.mjs';

// identity: { storeId, generation } as text from the configuration. A bad value gives no store, so each
// protected route answers 503.
export function serviceStore({ storeId, generation }) {
  return driver => {
    if (!/^[1-9][0-9]{0,8}$/.test(generation ?? '')) return {};
    let store;
    try { store = managementStore(driver, { storeId, generation: Number(generation) }); }
    catch { return {}; }
    // A passed check is kept. A failed one is done again on the next request.
    let checked;
    const check = () => checked ??= (async () => {
      if (await storedVersion(driver) !== SCHEMA_VERSION) throw new Error('unsupported_schema');
      await verifySchema(driver);
    })().catch(error => { checked = undefined; throw error; });
    // Each protected route asks for the token first, so this is the gate of all of them.
    return { operations: store.operations,
      auth: { async lookup(digest) { await check(); return store.auth.lookup(digest); } } };
  };
}
