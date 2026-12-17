import * as Bunny from 'npm:@bunny.net/edgescript-sdk@0.13.0';
import { buildHandler } from './mysql-deno-relay.mjs';

Bunny.net.http.serve(buildHandler(Deno.env));
