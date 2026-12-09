// One error scrub for every door (np1209, TM-NP1209-17). A thrown message can quote a token (a fetch error that echoes a
// header, a CLI that prints its own argument). Every value of these environment variables, and each piece of a multi-line
// one, is replaced before the text reaches stderr. The bin (bin/shell.mjs) and the repo entry points use this one function.
export const SECRET_ENV_NAMES = [
  'CLOUDFLARE_API_TOKEN', 'PLANETSCALE_SERVICE_TOKEN', 'PLANETSCALE_SERVICE_TOKEN_ID',
  'WFP_PURGE_TOKEN', 'PF_HARNESS_SPIKE_TOKEN', 'SPIKE_TOKEN',
];

export function scrubText(text, env = {}) {
  let m = String(text);
  for (const k of SECRET_ENV_NAMES) {
    const v = env[k];
    if (!v) continue;
    for (const piece of [String(v), ...String(v).split(/[\r\n\0]+/)]) {
      if (piece.trim().length >= 3) m = m.split(piece.trim()).join('[hidden]');
    }
  }
  return m;
}

export function scrubError(e, env = {}) {
  return scrubText((e && e.message) || e, env);
}
