// Why a provider refused a store request (#4001), for the operator machine only. The running service never
// imports this file: it answers "store_unavailable" and gives no text of a provider to a visitor.

// A long run can be a part or an encoded form of a secret. A word of one case with no digit stays, so that
// an error code such as SQLITE_CONSTRAINT_FOREIGNKEY is still shown.
// Limit (#4005): an unknown secret or part of one that is one case with no digit stays too. The credentials and
// ids of the request are removed by their value first.
const long = run => /^(?:[A-Z_-]+|[a-z_-]+)$/.test(run) ? run : '[redacted]';

// The text of a refusal, made safe to print: no credential and no id of the request, no long hex string or
// UUID, no other run of 24 or more token characters, printable ASCII, 300 characters.
export function safeText(text, { secrets = [], ids = [] } = {}) {
  let safe = String(text);
  // An id that is short can be a normal word of the text, so only a long one is taken out by its value.
  for (const value of [...secrets, ...ids.filter(id => String(id).length >= 12)]) {
    // A host name can be written with capitals, so the case is not read.
    if (value) safe = safe.replace(new RegExp(String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[redacted]');
  }
  return safe.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32,}/gi, '[redacted]')
    .replace(/[A-Za-z0-9_+/=%-]{24,}/g, long)
    .replace(/[^\x20-\x7e]+|\s+/g, ' ').trim().slice(0, 300);
}

function plainReason(provider, status, text) {
  if (provider === 'cloudflare' && /daily [a-z ]*limit/i.test(text)) {
    return 'This is a daily limit of the D1 plan of the account, not a fault of the store. ' +
      'It starts again at midnight UTC. A paid plan has a higher limit.';
  }
  if (status === 429) return 'The provider limits the number of requests. Wait, then run the command again.';
  if (status === 401 || status === 403) return 'The provider did not accept the credential of this request.';
  return '';
}

// The reason of a reply that refused a store request, or null. access holds the values to take out. plain:
// whether the cause is known, so that no other advice about the store is right.
export async function refusalOf(response, access) {
  let body = null, raw = '';
  try {
    raw = await response.clone().text();
    body = JSON.parse(raw);
  } catch { /* the text as it is */ }
  const failed = body?.success === false || body?.results?.[0]?.type === 'error';
  if (response.ok && !failed) return null;
  const said = body?.errors?.[0] ?? body?.results?.[0]?.error ?? body;
  const code = said?.code === undefined ? '' : `, code ${safeText(said.code, access)}`;
  const text = safeText(said?.message ?? said?.error ?? raw, access);
  const plain = plainReason(access.provider, response.status, text);
  return { plain: Boolean(plain),
    text: `the provider said: HTTP ${response.status}${code}${text ? `: ${text}` : ''}${plain ? `. ${plain}` : ''}` };
}
