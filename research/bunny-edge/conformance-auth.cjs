'use strict';

const HEADER = 'x-pagefeather-probe';
const redirects = new Set([301, 302, 303, 307, 308]);

function scope(url, origin) {
	const target = new URL(url, origin);
	if (target.origin !== origin || target.username || target.password) {
		throw new Error('Direct conformance API request left the configured origin');
	}
	return target;
}

function headersWithProbe(headers, token, header) {
	const result = new Headers(headers);
	result.set(header, token);
	return Object.fromEntries(result);
}

function attachApi(context, origin, token, baseURL = origin, header = HEADER) {
	const original = context.fetch.bind(context);
	context.fetch = async (input, options = {}) => {
		let target = scope(new URL(typeof input === 'string' ? input : input.url(), baseURL), origin);
		const { maxRedirects = 20, failOnStatusCode, ...request } = options;
		let headers = options.headers || (typeof input === 'string' ? {} : input.headers());
		let method = (request.method || (typeof input === 'string' ? 'GET' : input.method())).toUpperCase();
		let source = typeof input === 'string' ? target.href : input;
		for (let hop = 0; ; hop++) {
			const response = await original(source, {
				...request, method, headers: headersWithProbe(headers, token, header),
				maxRedirects: 0, failOnStatusCode: false,
			});
			const status = response.status();
			const location = response.headers().location;
			if (!redirects.has(status) || !location || maxRedirects === 0) {
				if (failOnStatusCode && (status < 200 || status >= 400)) {
					await response.dispose();
					throw new Error(`Direct conformance API returned HTTP ${status}`);
				}
				return response;
			}
			await response.dispose();
			if (hop >= maxRedirects) throw new Error('Direct conformance API exceeded the redirect limit');
			target = scope(new URL(location, target), origin);
			source = target.href;
			delete request.params;
			if (((status === 301 || status === 302) && method === 'POST') ||
				(status === 303 && method !== 'HEAD')) {
				method = 'GET';
				for (const field of ['data', 'form', 'multipart']) delete request[field];
				headers = new Headers(headers);
				for (const field of ['content-length', 'content-type', 'content-encoding', 'transfer-encoding']) {
					headers.delete(field);
				}
			} else if (typeof input !== 'string' && request.data === undefined) {
				request.data = input.postDataBuffer() ?? undefined;
			}
		}
	};
	return context;
}

async function attachBrowserContext(context, origin, token, baseURL, header = HEADER) {
	attachApi(context.request, origin, token, baseURL, header);
	const pages = new WeakMap();
	function attachPage(page) {
		if (!pages.has(page)) {
			pages.set(page, (async () => {
				const session = await context.newCDPSession(page);
				session.on('Fetch.requestPaused', async ({ requestId, request }) => {
					try {
						const target = new URL(request.url);
						const headers = target.origin === origin
							? Object.entries(headersWithProbe(request.headers, token, header)).map(([name, value]) => ({ name, value }))
							: undefined;
						// Chromium applies request overrides to this hop only.
						await session.send('Fetch.continueRequest', { requestId, headers });
					} catch {
						await session.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {});
					}
				});
				await session.send('Fetch.enable', { patterns: [{ urlPattern: origin + '/*', requestStage: 'Request' }] });
			})());
		}
		return pages.get(page);
	}
	context.on('page', (page) => {
		attachPage(page).catch(() => page.close().catch(() => {}));
	});
	const newPage = context.newPage.bind(context);
	context.newPage = async () => {
		const page = await newPage();
		await attachPage(page);
		return page;
	};
	return context;
}

function install(playwright, origin, token, header = HEADER) {
	const apiContext = playwright.request.newContext.bind(playwright.request);
	playwright.request.newContext = async (options) =>
		attachApi(await apiContext(options), origin, token, options?.baseURL, header);
	const launch = playwright.chromium.launch.bind(playwright.chromium);
	playwright.chromium.launch = async (options) => {
		const browser = await launch(options);
		const context = browser.newContext.bind(browser);
		browser.newContext = async (settings) =>
			attachBrowserContext(await context(settings), origin, token, settings?.baseURL, header);
		return browser;
	};
}

module.exports = { attachApi, attachBrowserContext, install };
