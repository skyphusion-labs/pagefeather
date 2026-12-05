// The shell door to derive.mjs for deploy/wfp/site and deploy.sh (psi1205, #1745, #1766):
//   node derive-cli.mjs account
//   node derive-cli.mjs placement-from-host <host>   prints the placement (exit 0) for a PlanetScale direct host in the region
//             table; exit 3 otherwise (stderr names the reason only for a PlanetScale host whose region is not in the table)
//   account   prints the Cloudflare account id when CLOUDFLARE_API_TOKEN sees exactly one account (exit 0).
//             More than one: the message lists them on stderr, exit 2. None, or a failed call: message on stderr, exit 3.
// DERIVE_CF_API is a test seam (a stand-in API base, as WFP_API is for site); unset it is the real Cloudflare API.
// The token comes from the environment only, never argv, and is not printed.
import { CF_API } from '../provision/cf.mjs';
import { deriveAccount, placementFromHost } from './derive.mjs';

const [cmd, arg = ''] = process.argv.slice(2);
if (cmd === 'placement-from-host') {
  const p = placementFromHost(arg);
  if (p.value) { process.stdout.write(`${p.value}\n`); process.exit(0); }
  if (p.stop) console.error(p.stop);
  process.exit(3);
}
if (cmd !== 'account') { console.error('usage: derive-cli.mjs account | placement-from-host <host>'); process.exit(2); }
const base = process.env.DERIVE_CF_API;
const fetchImpl = base ? (url, opts) => fetch(String(url).replace(CF_API, base), opts) : fetch;
const r = await deriveAccount({ token: process.env.CLOUDFLARE_API_TOKEN, fetchImpl });
if (r.value) { process.stdout.write(`${r.value}\n`); process.exit(0); }
console.error(r.stop);
process.exit(/can see \d+ accounts/.test(r.stop) ? 2 : 3);
