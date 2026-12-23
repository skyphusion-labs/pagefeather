// The client of the served description, offline: the provider is a fixture (#3234).
import { run } from '../tests/integration/preflight-client.mjs';

Deno.test('a client of the served description passes against the packed CLI (fixture provider)', () => run());
