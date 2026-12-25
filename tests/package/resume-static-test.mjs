// pagefeather#4537: `site add --resume` checks the static files of the site. A resumed run uploads nothing, so it compares
// with the files of the release of this CLI, and it is not a success when it has none to compare. In process, against
// tests/package/add-provider.cjs and a stand-in site. No network, no account.
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { imp, harness } from './lib.mjs';

const { ok, done } = harness();
const { createFetch, emptyState } = createRequire(import.meta.url)('./add-provider.cjs');
process.env.CF_RETRY_BASE_S = '0';
const { siteMain } = await imp('deploy/provision/site-command.mjs');
const { runCloudflare } = await imp('deploy/provision/cloudflare-edges.mjs');
const { staticSet } = await imp('deploy/provision/static-files.mjs');
const { staticArchive, staticResponse } = await import('../../deploy/provision/tests/static-fixture.mjs');
const { addOutcome } = await imp('management/site-add.mjs');

const work = mkdtempSync(join(tmpdir(), 'pf-resume-static-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
const env = { CLOUDFLARE_API_TOKEN: 'tok_' + 'Q7x'.repeat(14), CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), HOME: work };
const clock = { t: 0 };
const main = { mainModule: 'index.js', modules: [{ name: 'index.js', content: 'export default {}' }] };
const release = async () => ({ ...main, tag: 'v9.9.9', static: staticSet(staticArchive()) });

let n = 0;
const fresh = () => ({ dir: mkdtempSync(join(work, `c${++n}-`)), state: emptyState() });
const retryFile = (c) => join(c.dir, 'retry.json');
const args = (c, extra = []) => ['add', 'blog', '--edge', 'cloudflare', '--state', join(c.dir, 'state'), '--retry-file', retryFile(c),
  '--token-file', join(c.dir, 'site.token'), '--admin-file', join(c.dir, 'admin.json'), ...extra, '--json'];

// The site: the login works, and the stylesheets, scripts and images answer 404 while broken is true.
async function run(c, extra, { broken = false, loadBundle = release, already = false } = {}) {
  const asked = []; const out = []; const err = [];
  const site = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/wp-login.php') return new Response('', { status: 302, headers: { 'set-cookie': 'wordpress_logged_in_x=y; path=/' } });
    const file = staticResponse(url);
    if (!file) return new Response('<html>', { status: 200 });
    asked.push(u.pathname);
    return broken ? new Response('', { status: 404 }) : file;
  };
  const previous = globalThis.fetch;
  globalThis.fetch = createFetch(c.state);
  const load = async () => (argv, e, io) => runCloudflare(argv, e, { ...io, now: () => clock.t, sleep: async (ms) => { clock.t += ms; },
    loadBundle, install: async () => ({ installed: true, ...(already ? { already: true } : {}) }), checkFetch: site, checkWaitMs: 0 });
  try {
    const code = await siteMain(args(c, extra), env, { out: (m) => out.push(m), err: (m) => err.push(m) }, { load });
    return { code, envelope: JSON.parse(out.at(-1)), out: out.join('\n'), err: err.join('\n'), asked };
  } finally { globalThis.fetch = previous; }
}
const resume = (c, how = {}) => run(c, ['--resume'], { already: true, ...how });
const why = (r) => `code ${r.code} ${r.err.slice(-700)}`;
const outcome = (r) => addOutcome({ kind: 'result', result: r.envelope }, 'blog').state;

const c = fresh();
const first = await run(c, [], { broken: true });
ok('a first run with a failed static check: exit 1, the retry file is kept', first.code === 1 && first.asked.length === 3 && existsSync(retryFile(c)), why(first));
ok('a first run does not speak of another release', !/release of this CLI/.test(first.err), why(first));

const still = await resume(c, { broken: true });
ok('--resume with the fault still there: exit 1, the retry file is kept', still.code === 1 && still.asked.length === 3 && /post-install check FAILED/.test(still.err) && existsSync(retryFile(c)), why(still));
ok('--resume names the release that it compared with, and the repair', /compared the site with the static files of v9\.9\.9, the release of this CLI\. To repair, run: pagefeather site update blog /.test(still.err) &&
  /Then run this add again with --resume/.test(still.err) && !/with that release/.test(still.err), why(still));
const local = await resume(c, { broken: true, loadBundle: async () => ({ ...(await release()), tag: undefined }) });
ok('--resume with a local bundle names it and no release of this CLI', local.code === 1 && /static files of your local bundle\./.test(local.err) && !/release of this CLI/.test(local.err), why(local));
ok('the management service reads that run as partial', outcome(still) === 'partial', JSON.stringify(still.envelope));

const lost = await resume(c, { loadBundle: async () => { throw new Error('the download failed'); } });
ok('--resume with no release bundle: exit 3, says that the files were not checked, the retry file is kept',
  lost.code === 3 && /static files were NOT checked, because the release bundle could not be loaded \(the download failed\)/.test(lost.err) &&
  lost.envelope.result.report.staticFiles === 'not checked' && existsSync(retryFile(c)), why(lost));
ok('the management service reads an unchecked run as partial', outcome(lost) === 'partial', JSON.stringify(lost.envelope));

const bare = await resume(c, { loadBundle: async () => main });
ok('--resume with a bundle that holds no static files: exit 3, not checked', bare.code === 3 && /static files were NOT checked, because the release bundle holds none/.test(bare.err), why(bare));

const healed = await resume(c);
ok('--resume with the fault gone: exit 0, the three files were asked, the retry file is removed',
  healed.code === 0 && healed.asked.length === 3 && /SHA-256 matches/.test(healed.err) && !/NOT checked/.test(healed.err) &&
  !healed.envelope.result.report.staticFiles && outcome(healed) === 'completed' && !existsSync(retryFile(c)), why(healed));

done();
