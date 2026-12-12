// One error scrub for every door (np1209, TM-NP1209-17). A thrown message can quote a token (a fetch error that echoes a
// header, a CLI that prints its own argument). Every secret value in the environment, and each piece of a multi-line
// one, is replaced before the text reaches stderr. The bin (bin/shell.mjs) and the repo entry points use this one function.
//
// WHICH values are secret: the named list below, AND by class: any variable whose NAME looks like a credential
// (CREDENTIAL_NAME_RE), and the password inside a URL that carries userinfo (DATABASE_URL, a DSN). The list alone would
// miss the next credential someone adds. Prefix shapes (a token that is not in the environment) are in bin/shell.mjs.
export const SECRET_ENV_NAMES = [
  'CLOUDFLARE_API_TOKEN', 'PLANETSCALE_SERVICE_TOKEN', 'PLANETSCALE_SERVICE_TOKEN_ID',
  'WFP_PURGE_TOKEN', 'PF_HARNESS_SPIKE_TOKEN', 'SPIKE_TOKEN',
  // The onboard providers' own secrets: external (the database password, the Access client secret), azure, vultr.
  'MYSQL_PASSWORD', 'MYSQL_ACCESS_CLIENT_SECRET', 'AZ_MYSQL_PASSWORD', 'AZ_MYSQL_ADMIN_PASSWORD', 'VULTR_API_KEY',
];
export const CREDENTIAL_NAME_RE = /(TOKEN|PASSWORD|SECRET|_KEY|_PAT|CREDENTIAL)(_|$)/i;
const URL_NAME_RE = /(_URL|_DSN|_URI)$/i;
const USERINFO_RE = /^[a-z][a-z0-9+.-]*:\/\/([^\/\s:@]*):([^\/\s@]+)@/i;

// Every secret value in env, as strings (a URL gives itself and its password). minLen: the shortest a class-derived or listed
// value may be (a short value such as "1" or "true" is a setting, not a secret, and would mark every text).
export function secretValues(env = {}, { minLen = 3, classMinLen = 6 } = {}) {
  const out = [];
  const add = (v, n) => { if (typeof v === 'string' && v.trim().length >= n) out.push(v.trim()); };
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string' || !v) continue;
    if (SECRET_ENV_NAMES.includes(k)) add(v, minLen);
    else if (CREDENTIAL_NAME_RE.test(k)) add(v, classMinLen);
    else if (URL_NAME_RE.test(k)) { const m = USERINFO_RE.exec(v); if (m) { add(v, classMinLen); add(m[2], classMinLen); try { add(decodeURIComponent(m[2]), classMinLen); } catch { /* a bad percent escape: the raw form is already added */ } } }
  }
  return out;
}

export function scrubText(text, env = {}) {
  let m = String(text);
  const pieces = [];
  for (const v of secretValues(env)) for (const p of [v, ...v.split(/[\r\n\0]+/)]) if (p.trim().length >= 3) pieces.push(p.trim());
  // Longest first, so a secret that is the prefix of another does not leave the rest of the longer one behind.
  for (const p of [...new Set(pieces)].sort((a, b) => b.length - a.length)) m = m.split(p).join('[hidden]');
  return m;
}

export function scrubError(e, env = {}) {
  return scrubText((e && e.message) || e, env);
}
