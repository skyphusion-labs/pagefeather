import { sqliteStore } from './sqlite.mjs';
import { operationStore } from './operations.mjs';
import { managementHandler } from './http.mjs';

const path = Deno.env.get('PF_MANAGEMENT_SQLITE');
if (!path) throw new Error('Set PF_MANAGEMENT_SQLITE to the initialized database path');
const auth = sqliteStore(path);
// Initialize auth schema separately under operator control.
const operations = operationStore(auth.db);
const port = Number(Deno.env.get('PF_MANAGEMENT_PORT') ?? '8080');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
Deno.serve({ hostname: '127.0.0.1', port }, managementHandler({ auth, operations }));
