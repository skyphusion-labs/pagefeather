// One HTTP call to a provider. Reads are tried a fixed number of times (SM-22).
// A create or other write is sent once: a second send can make a second resource.
export const READ_TRIES = 3;
// A new API token can get 401 for some seconds. A read with newKey waits, at most this many times.
export const NEW_KEY_WAITS = 10;
const NEW_KEY_WAIT_MS = 2000;

// refused: a definite answer that nothing was done. lost: no answer, or an answer that proves nothing.
export class ProviderError extends Error {
  constructor(kind, status = 0, said = '') {
    super(`provider_${kind}${status ? ' (HTTP ' + status + ')' : ''}`);
    this.kind = kind;
    this.status = status;
    this.said = said;
  }
}

// Whether the service sent this reply, and not an edge that answers in place of it (#3958). Each reply of the
// service leaves its host gate with "nosniff", and each of its refusals names a kind in JSON. body is the
// parsed JSON body, or null.
export const fromService = (response, body) => response.headers.get('x-content-type-options') === 'nosniff' &&
  (response.status < 400 || typeof body?.error?.kind === 'string');

// The text of a refusal, made safe to print: no credential of the request, printable ASCII, 300 characters.
function plain(text, headers) {
  for (const value of Object.values(headers)) text = text.split(value.replace(/^Bearer /, '')).join('[redacted]');
  return text.replace(/[^\x20-\x7e]+|\s+/g, ' ').trim().slice(0, 300);
}

const unclear = status => status >= 500 || status === 408 || status === 409 || status === 429;

export function apiClient({ base, headers, fetchImpl = fetch, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  // absent: a 404 gives null. Each other failure throws, so it is never read as "not there".
  return async function call(method, path, { json, form, absent = false, raw = false, newKey = false, reason = false } = {}) {
    const read = method === 'GET';
    for (let attempt = 1, waits = 0; ; attempt++) {
      let response = null;
      try {
        response = await fetchImpl(base + path, {
          method,
          redirect: 'manual',
          headers: { ...headers, ...(json === undefined ? {} : { 'content-type': 'application/json' }) },
          body: json === undefined ? form : JSON.stringify(json),
          signal: AbortSignal.timeout(30_000),
        });
      } catch { /* The message can hold the request headers. Do not keep it. */ }
      if ((!response || response.status === 429 || response.status >= 500) && read && attempt < READ_TRIES) {
        await response?.body?.cancel();
        await sleep(attempt * 1000);
        continue;
      }
      if (response?.status === 401 && read && newKey && waits < NEW_KEY_WAITS) {
        waits++;
        await response.body?.cancel();
        await sleep(NEW_KEY_WAIT_MS);
        continue;
      }
      if (!response) throw new ProviderError('lost');
      if (response.status === 404 && absent) {
        await response.body?.cancel();
        return null;
      }
      if (response.status < 200 || response.status >= 300) {
        const kind = response.status < 400 || unclear(response.status) ? 'lost' : 'refused';
        // Only a caller whose request holds no secret asks for the refusal text. A function makes it safe itself.
        let said = '';
        if (reason && kind === 'refused') {
          const text = await response.text().catch(() => '');
          said = typeof reason === 'function' ? reason(text, response.status) : plain(text, headers);
        } else await response.body?.cancel();
        throw new ProviderError(kind, response.status, said);
      }
      if (raw) return response;
      const text = await response.text();
      try { return text ? JSON.parse(text) : {}; }
      catch { throw new ProviderError('lost', response.status); }
    }
  };
}

// A create reply without its id proves nothing.
export const required = value => {
  if (value === undefined || value === null || value === '') throw new ProviderError('lost');
  return String(value);
};
