// A fake mysql2/promise for the mysql2 bridge tests (#4879): createConnection() runs globalThis.__mysql2, which the test sets.
export async function createConnection(opts) {
	return globalThis.__mysql2(opts);
}
