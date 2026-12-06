// Loaded with node --import before deploy/provision/cli.mjs (#328 PR 0). It puts the stand-in API
// of capture.mjs in place of the global fetch, so the CLI runs unchanged and makes no network
// call. At exit it writes the recorded calls to the file GOLDEN_CAPTURE names.
import { writeFileSync } from 'node:fs';
import { makeRecorder, stable } from './capture.mjs';

const rec = makeRecorder();
globalThis.fetch = rec.fetchImpl;
// The cli's preflight (#1777) makes four kinds of READ before it makes a site. The stand-in answers each, and the golden does
// not record them: it records what the cli uploads, and the Worker path (which has no preflight) must stay comparable.
// preflight-cli-test.mjs covers the preflight's own requests.
const PREFLIGHT_READ = /^\/(accounts\?|storage\/kv\/namespaces\?|accounts\/[^/]+\/(storage\/kv\/namespaces\?|workers\/dispatch\/namespaces\/[^/]+$)|zones\/[^/]+\/dns_records\?per_page=1$)/;
const isPreflight = (c) => c.method === 'GET' && PREFLIGHT_READ.test(c.path);
process.on('exit', () => {
  if (process.env.GOLDEN_CAPTURE) writeFileSync(process.env.GOLDEN_CAPTURE, stable(rec.calls.filter((c) => !isPreflight(c))));
});
