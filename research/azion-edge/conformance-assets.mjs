// The throwaway's public WordPress ZIP exceeds the Workers Assets single-file limit.
// Read static bytes only, without forwarding credentials or Range requests.
export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (request.method !== 'GET' || url.pathname !== '/wordpress.zip') return new Response(null, { status: 404 });
		const size = Number(env.ARCHIVE_BYTES);
		if (!/^[1-5]$/.test(env.PARTS) || !Number.isSafeInteger(size) || size <= 0 || size > 80 * 1024 * 1024) {
			return new Response(null, { status: 500 });
		}
		const parts = await Promise.all(Array.from({ length: Number(env.PARTS) },
			(_, i) => env.ASSETS.fetch(url.origin + '/part-' + i + '.bin')));
		if (parts.some(part => part.status !== 200 || !part.body)) {
			await Promise.all(parts.map(part => part.body?.cancel()));
			return new Response(null, { status: 502 });
		}
		// Workers derives Content-Length from this stream and rejects short or oversized writes.
		const stream = new FixedLengthStream(size);
		async function join() {
			for (const part of parts) await part.body.pipeTo(stream.writable, { preventClose: true });
			await stream.writable.close();
		}
		join().catch(() => stream.writable.abort().catch(() => {}));
		return new Response(stream.readable, { headers: { 'content-type': 'application/zip', 'cache-control': 'no-transform' } });
	},
};
