// Operator command, for a store file with no install record:
//   node management/migrate.mjs /absolute/path/to/auth.db [--confirm-store-version 4] [--drop-reserved-grants] [--port N]
// Stop the service first. The command makes a private copy beside the store, and the change is one transaction.
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { stoppedAt } from './install/local-port.mjs';
import { makeCopy, sayCopy, sqlite, writerIn } from './install/store-copy.mjs';
import { upgradeStore } from './install/store-upgrade.mjs';
import { storeHead } from './schema.mjs';
import { sqliteDriver, sqliteStore } from './sqlite.mjs';

const refuse = message => { throw Object.assign(new Error(message), { exitCode: 2 }); };

async function main([path, ...rest]) {
  if (!path || path.startsWith('--') || !existsSync(path)) refuse('Give the path of an existing management database');
  const options = {};
  while (rest.length) {
    const flag = rest.shift();
    if (flag === '--drop-reserved-grants') options.dropReservedGrants = true;
    else if (flag === '--confirm-store-version' && rest.length) options.confirmStoreVersion = rest.shift();
    else if (flag === '--port' && rest.length) options.port = rest.shift();
    else refuse('An argument is not known, or a flag has no value. Nothing was changed.');
  }
  await sqlite();
  const file = realpathSync(path), folder = join(dirname(file), 'copies');
  const store = sqliteStore(file);
  try {
    const driver = sqliteDriver(store.db), out = line => console.log(line);
    const { from, to } = await upgradeStore(driver, { options, folder, out,
      // A version 1 store has no audit trail, so nothing but the port shows that the service is stopped.
      async stopped(version) {
        if (options.port !== undefined) await stoppedAt(options.port);
        else if (version === 1) refuse('A version 1 store needs --port with the port of the local service, to see that it is stopped. Nothing was changed.');
      },
      async copy(version) {
        const storeId = version === 1 ? 'store' : writerIn(await storeHead(driver))?.storeId ?? 'store';
        const made = await makeCopy(driver, { folder, storeId, from: version });
        sayCopy(made.entry, out);
        return made;
      } });
    out(from === to ? 'The store already has version ' + to : 'Migrated the store from version ' + from + ' to ' + to);
  } finally { store.close(); }
}

try { await main(process.argv.slice(2)); }
catch (error) {
  if (!error.exitCode) throw error;
  console.error(error.message);
  process.exitCode = error.exitCode;
}
