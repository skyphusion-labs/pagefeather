// Bundle entry for a Bunny standalone script.
import * as BunnySDK from 'npm:@bunny.net/edgescript-sdk@0.13.0';
import { serveBunny } from './bunny.mjs';
import { bunnyStore } from './bunny-store.mjs';

// The names only, for the account key check. An environment that cannot be listed serves nothing.
let environmentNames = null;
try { environmentNames = Object.keys(Deno.env.toObject()); } catch { /* stays null */ }

const read = name => { try { return Deno.env.get(name); } catch { return undefined; } };

serveBunny(BunnySDK, { origin: read('PF_MANAGEMENT_ORIGIN'), environmentNames, ...bunnyStore(read) });
