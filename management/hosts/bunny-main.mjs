// Bundle entry for a Bunny standalone script. The store driver is added with #3864.
import * as BunnySDK from 'npm:@bunny.net/edgescript-sdk@0.13.0';
import { serveBunny } from './bunny.mjs';
import { WRITES_VAR } from './guard.mjs';

// The names only, for the account key check. An environment that cannot be listed serves nothing.
let environmentNames = null;
try { environmentNames = Object.keys(Deno.env.toObject()); } catch { /* stays null */ }

serveBunny(BunnySDK, { origin: Deno.env.get('PF_MANAGEMENT_ORIGIN'), writes: Deno.env.get(WRITES_VAR), environmentNames });
