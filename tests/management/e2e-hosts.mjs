// The step of the end-to-end run that asks the other host names of a hosted service (N17). The names are read
// from the provider, with the key of the run. The rule for each: the management service must not answer.
// A 404 of the provider shows that the service did not answer on the name that was asked. It does not show
// that the name is the real one: for the first live run a person compares the form of each name with the
// account (S4 of #4261).

const HOST = /^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/;

// Each kind of second name of this provider, with the hosts of that kind that are not the configured one.
export async function secondNames({ provider, record, env, fetchImpl }) {
  const own = new URL(record.origin).hostname;
  const read = async (url, headers) => {
    const response = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(30000), headers });
    if (response.status !== 200) throw new Error('status ' + response.status);
    return response.json();
  };
  const named = (label, values) => ({ label, known: values.some(Boolean),
    hosts: [...new Set(values.filter(Boolean).map(value => String(value).toLowerCase()
      .replace(/^https:\/\//, '').replace(/\/$/, '')))].filter(host => host !== own && HOST.test(host)) });
  const custom = !own.endsWith('.workers.dev');
  if (provider === 'cloudflare') {
    const account = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}`;
    const headers = { authorization: 'Bearer ' + env.CLOUDFLARE_API_TOKEN };
    const sub = (await read(account + '/workers/subdomain', headers)).result?.subdomain;
    const versions = (await read(`${account}/workers/scripts/${encodeURIComponent(record.name)}/versions`, headers))
      .result?.items ?? [];
    const newest = versions.reduce((best, item) => !best || item.number > best.number ? item : best, null);
    const names = [named('version URL', [sub && newest && `${String(newest.id).slice(0, 8)}-${record.name}.${sub}.workers.dev`])];
    if (custom) names.push(named('workers-dev name', [sub && `${record.name}.${sub}.workers.dev`]));
    return names;
  }
  const headers = { AccessKey: env.BUNNYNET_API_KEY };
  const script = await read(`https://api.bunny.net/compute/script/${encodeURIComponent(record.steps.script.id)}`, headers);
  const zone = await read(`https://api.bunny.net/pullzone/${encodeURIComponent(record.steps.pullzone.id)}`, headers);
  const system = (zone.Hostnames ?? []).filter(item => item.IsSystemHostname).map(item => item.Value);
  // With its own origin the b-cdn.net name is a second name. Without one it is the configured name or
  // one more default name, and is asked with them.
  const defaults = [script.DefaultHostname, script.SystemHostname,
    ...(script.LinkedPullZones ?? []).map(item => item.DefaultHostname)];
  if (system.includes(own)) return [named('default name of the Edge Script', [...defaults, ...system])];
  return [named('default name of the Edge Script', defaults), named('b-cdn name', system)];
}

// One name. A pass needs a refusal of the service for the host, or an answer that is shown not to be the
// service: a 404 that is not JSON and has not the header that each reply of the service has.
export async function askName(host, freshImpl) {
  let response, text;
  try {
    response = await freshImpl(`https://${host}/api/v1/health`, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
    text = await response.text();
  } catch { return { verdict: 'not run', what: 'no reply' }; }
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  const marked = response.headers.get('x-content-type-options') === 'nosniff';
  const kind = json?.error?.kind;
  if (response.status === 200 && json?.status === 'ok') return { verdict: 'FAIL', what: 'a health reply' };
  if (marked && response.status === 421 && kind === 'wrong_origin') return { verdict: 'pass', what: '421 wrong_origin' };
  if (marked && typeof kind === 'string') return { verdict: 'FAIL', what: `the service answered ${response.status}` };
  if (!marked && !json && response.status === 404) return { verdict: 'pass', what: '404 of the provider, which does not show that the name is the real one' };
  return { verdict: 'not run', what: `status ${response.status}, which does not show who answered` };
}

// The result of the step: a failed name throws, and a name that could not be judged makes the step "not run".
export async function askSecondNames({ freshImpl, ...provider }) {
  let names;
  try { names = await secondNames(provider); }
  catch (error) { return { notRun: 'the names could not be read from the provider: ' + error.message }; }
  const found = [];
  for (const { label, known, hosts } of names) {
    if (!hosts.length) {
      found.push({ label, verdict: 'not run', what: known ? 'the provider names no other host' : 'the provider gave no name' });
    }
    for (const host of hosts) found.push({ label, ...await askName(host, freshImpl) });
  }
  const line = verdict => found.filter(item => item.verdict === verdict).map(item => `${item.label}: ${item.what}`).join('; ');
  if (line('FAIL')) throw new Error(line('FAIL'));
  if (line('not run')) return { notRun: [line('not run'), line('pass') && 'refused: ' + line('pass')].filter(Boolean).join('; ') };
  return { note: line('pass') };
}
