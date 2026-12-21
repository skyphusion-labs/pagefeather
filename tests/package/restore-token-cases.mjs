// Compare the site help and refusal without credentials or provider access.
import assert from 'node:assert/strict';
import { imp } from './lib.mjs';
const { run } = await imp('bin/shell.mjs');
async function invoke(args) {
  const out = [], err = [];
  const code = await run(args, {}, { out: x => out.push(x), err: x => err.push(x) });
  return { code, text: [...out, ...err].join('\n') };
}
const help = await invoke(['site', 'restore', '--help']);
const missing = await invoke(['site', 'restore', 'my-blog', '--edge', 'cloudflare']);
assert.equal(missing.code, 2);
assert.match(help.text, /--token-file <new file>/);
assert.match(missing.text, /site restore requires.*--token-file <new file>/);
assert.doesNotMatch(missing.text, /--site-token-out/);
const supplied = await invoke(['site', 'restore', 'my-blog', '--edge', 'cloudflare',
  '--from', '/unused', '--keep-source', '--token-file', '/unused/new.token']);
assert.equal(supplied.code, 2);
assert.doesNotMatch(supplied.text, /token-file is now|old name/);
