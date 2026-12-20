import { edgeHandler } from './edge.mjs';

// Supply the standalone SDK and private runtime adapters at startup.
export function serveBunny(BunnySDK, config) {
  return BunnySDK.net.http.serve(edgeHandler(config));
}
