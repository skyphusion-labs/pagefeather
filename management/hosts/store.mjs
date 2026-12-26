// The store of a hosted service (#3866): the store contract on the driver of the host, and the checks of
// the version marker, the schema digest and the writer row before a protected route. It holds no provider
// code.
import { SCHEMA_VERSION, verifySchema } from '../schema.mjs';
import { managementStore, notTheStore } from '../store.mjs';

// The store must have the version of this package, and its writer row must name the store and the generation of
// the configuration. A state move changes that row while copies of the old service still run (#4076), and a store
// that is put back to an earlier time can have the same row and an older version (#4692). So every host asks this
// once for each protected request, in one read. A table or a row that is not there refuses.
export async function verifyWriter(driver, { storeId, generation }) {
  const why = await notTheStore(driver, { storeId, generation, version: SCHEMA_VERSION });
  if (why) throw new Error(why);
}

// The start check of every host. So a read route refuses another store too, not only a write.
export async function verifyStore(driver, identity) {
  await verifyWriter(driver, identity);
  await verifySchema(driver);
}

// identity: { storeId, generation } as text from the configuration. A bad value gives no store, so each
// protected route answers 503.
export function serviceStore({ storeId, generation }) {
  return driver => {
    if (!/^[1-9][0-9]{0,8}$/.test(generation ?? '')) return {};
    let store;
    try { store = managementStore(driver, { storeId, generation: Number(generation) }); }
    catch { return {}; }
    // Only a passed check of the schema digest is kept, until a check fails: the store can be another one then.
    let schema, checked;
    const verify = async () => {
      try {
        await verifyWriter(driver, { storeId, generation: Number(generation) });
        await (schema ??= verifySchema(driver));
      } catch (error) { schema = undefined; throw error; }
    };
    // The shared handler calls this once at the start of each protected request, so the version and the
    // writer row are new for each request. It cannot see a move that lands later: the writer rule in each write does (store.mjs).
    const ready = () => checked = verify().catch(error => { checked = undefined; throw error; });
    // The gate is on each call of the contract, for a caller that did not call ready. It costs no query
    // after a passed check.
    const check = () => checked ?? ready();
    const gate = (owner, name) => typeof owner[name] !== 'function'
      ? Object.fromEntries(Object.keys(owner[name]).map(key => [key, gate(owner[name], key)]))
      : async (...input) => { await check(); return owner[name](...input); };
    return { ...Object.fromEntries(Object.keys(store).map(name => [name, gate(store, name)])), ready };
  };
}
