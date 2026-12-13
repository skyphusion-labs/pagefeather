import * as BunnySDK from 'npm:@bunny.net/edgescript-sdk@0.13.0';
import { handle } from './site.mjs';

BunnySDK.net.http.serve(async (request) => {
	const response = await handle(request, (task) => Bunny.v1.waitUntil(task));
	// The Pull Zone uses this copy after it rewrites the browser cache header.
	response.headers.set('X-Pagefeather-Cache-Control', response.headers.get('Cache-Control') ?? '(absent)');
	return response;
});
