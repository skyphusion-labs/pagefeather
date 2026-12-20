import { writeFileSync } from 'node:fs';

writeFileSync(process.argv[2], String(process.pid));
process.send?.('ready');
// Bound the fixture lifetime if its supervisor fails to stop it.
setTimeout(() => {}, 15000);
