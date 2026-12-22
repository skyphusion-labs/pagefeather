// The store of a hosted service (#3866): the store contract on the driver of the host, and the checks of
// the version marker, the schema digest and the writer row before a protected route. It holds no provider
// code.
import { SCHEMA_VERSION, storedVersion, verifySchema } from '../schema.mjs';
import { managementStore, namesStore } from '../store.mjs';

async function verifyVersion(driver) {
  if (await storedVersion(driver) !== SCHEMA_VERSION) throw new Error('unsupported_schema');
  await verifySchema(driver);
}

// The writer row must name the store and the generation of the configuration. A state move changes that row
// while copies of the old service still run, so every host asks this once for each protected request (#4076).
export async function verifyWriter(driver, { storeId, generation }) {
  if (!await namesStore(driver, { storeId, generation })) throw new Error('wrong_store');
}

// The start check of every host. So a read route refuses another store too, not only a write.
export async function verifyStore(driver, identity) {
  await verifyVersion(driver);
  await verifyWriter(driver, identity);
}

// identity: { storeId, generation } as text from the configuration. A bad value gives no store, so each
// protected route answers 503.
export function serviceStore({ storeId, generation }) {
  return driver => {
    if (!/^[1-9][0-9]{0,8}$/.test(generation ?? '')) return {};
    let store;
    try { store = managementStore(driver, { storeId, generation: Number(generation) }); }
    catch { return {}; }
    // A passed check of the version and the schema is kept. A failed one is done again on the next request.
    let version, checked;
    const verify = async () => {
      await (version ??= verifyVersion(driver).catch(error => { version = undefined; throw error; }));
      await verifyWriter(driver, { storeId, generation: Number(generation) });
    };
    // The shared handler calls this once at the start of each protected request, so the writer row is new
    // for each request. It cannot see a move that lands later: the writer rule in each write does (store.mjs).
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
