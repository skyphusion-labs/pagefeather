import * as BunnySDK from 'npm:@bunny.net/edgescript-sdk@0.13.0';
import { handle } from './site.mjs';

BunnySDK.net.http.serve(handle);
