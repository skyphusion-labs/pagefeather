// Bundle entry for a Bunny standalone script. The store driver is added with #3864.
import * as BunnySDK from 'npm:@bunny.net/edgescript-sdk@0.13.0';
import { serveBunny } from './bunny.mjs';

serveBunny(BunnySDK, { origin: Deno.env.get('PF_MANAGEMENT_ORIGIN') });
