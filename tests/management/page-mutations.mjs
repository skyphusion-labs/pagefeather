// Named mutants for the passkey pages (#3868). Each edit removes one guard, and
// the named test must then fail. CI runs all of them. --check reads the anchors
// only. --only=<id> runs one mutant. The browser tests need Google Chrome.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { refuseUnparsed } from './parses.mjs';
import { refuseRepeatedIds, refuseSurvivors, survived } from './survivors.mjs';

const source = resolve(import.meta.dirname, '../../management');
const read = file => readFileSync(join(source, file), 'utf8');
const server = 'pages.mjs', client = 'pages-assets.mjs';
const headers = 'headers: hosts/local.mjs', shown = 'hostile package text', blocked = 'a change that the page cannot show';
const confirmTest = 'confirm: the site and every item';
// [id, file, from, to, start of the test name]
const mutants = [
  ['G01', server, `"default-src 'none'; script-src`, `"script-src`, headers],
  ['G02', server, `script-src 'self';`, `script-src 'self' 'unsafe-inline';`, headers],
  ['G03', server, `frame-ancestors 'none'; `, '', headers],
  ['G04', server, `'cross-origin-opener-policy': 'same-origin',`, '', headers],
  ['G05', server, `'referrer-policy': 'no-referrer',`, '', 'pages: the page function itself'],
  ['G06', server, `'x-content-type-options': 'nosniff',`, '', 'pages: the page function itself'],
  ['G07', server, `'x-frame-options': 'DENY',`, '', headers],
  ['G08', server, `'cross-origin-resource-policy': 'same-origin',`, '', headers],
  ['G09', server, `'cache-control': 'no-store',\n});`, `'cache-control': 'public',\n});`, 'pages: a query is not read'],
  ['G10', server, `if (request.method !== 'GET') return null;`, '', 'pages: a query is not read'],
  ['G11', server, `replace(/[&<>"']/g,`, 'replace(/[&]/g,', 'pages: the markup escapes text'],
  ['G12', 'http.mjs', 'if (page) return page;', '', headers],
  ['G13', 'hosts/local.mjs', `import { managementHandler } from '../http.mjs';`,
    `import { managementHandler } from '../http.mjs';\nimport '../pages.mjs';`, 'off: only the shared handler makes the pages'],
  ['G14', server, '<div id="change" hidden>',
    '<button type="button" id="confirm" hidden disabled>Confirm with passkey</button>\n<div id="change" hidden>', confirmTest],
  ['G15', server, '<p id="status" role="status"></p>', '<p id="status"></p>', 'screen reader'],
  ['G16', server, '<p id="status" role="status"></p>', '<p id="status" role="status"></p><SCRIPT>alert(1)</SCRIPT >', 'pages: the markup escapes text'],
  ['C01', client, 'return codePoint(char);', 'return char;', shown],
  ['C02', client, 'all.length > limit;', 'false;', 'not exact: a cut value'],
  ['C03', client, 'detail.textContent = shown.text;', 'detail.innerHTML = shown.text;', shown],
  ['C04', client, 'if (value) history.replaceState', 'if (!value) history.replaceState', 'register: the page names the host'],
  ['C05', client, 'say(noLink);', 'say(noLink); button.hidden = false;', 'register: with no link'],
  ['C06', client, 'if (!test || all.length', 'if (all.length', blocked],
  ['C07', client, 'all.length > MEMBER_LIMIT) {', 'false) {', blocked],
  ['C08', client, '} else if (!change.onePersonConfirms) {', '} else if (false) {', blocked],
  ['C09', client, `byId('test-note').hidden = !test;`, `byId('test-note').hidden = true;`, confirmTest],
  ['C10', client, `if (done.kind === 'lost' || done.kind === 'unknown') remove();\n  else`, '', 'a lost reply'],
  ['C11', client, `if (kind === 'lost' || kind === 'unknown')`, `if (kind === 'unknown')`, 'a lost reply'],
  ['C12', client, 'if (JSON.stringify(begun.change) !== shown) {', 'if (false) {', 'a change that differs'],
  ['C13', client, 'say(messages.stopped);\n    return enable(true);', 'return;', 'a cancelled passkey request'],
  ['C14', client, 'remove();\n    say(gone);', 'say(gone);', 'expired'],
  ['C15', client, `byId('done-title').focus();\n}\n\n// Not final`, '}\n\n// Not final', confirmTest],
  ['C17', client, `if (begun.kind === 'limited') return stop(`, `if (false) return stop(`, 'limit at the registration page'],
  ['C18', client, `if (begun.kind === 'limited') {`, 'if (false) {', 'limit at the load of a change'],
  ['C19', client, 'if (begun.adminOrigin !== shown) {', 'if (false) {', 'limit at the registration page'],
  ['C20', client, 'retryAfter: value.error.retryAfter, ', '', 'limit at a second try'],
  ['C21', client, 'done.final ? done : await settle(body, done)', 'done', 'not final: the page sends'],
  ['C22', client, 'for (const wait of RETRY_WAITS) {', 'for (let at = 0; ; at++) {\n    const wait = RETRY_WAITS[at] ?? 1000;',
    'not final: after a limit of tries'],
  ['C23', client, `if (again.kind === 'ok') done = again;`, 'done = again;', 'not final: with no reply to any repeat'],
  ['C24', client, `text = done.state === 'completed'`, 'text = true', 'not final: after a limit of tries'],
  ['C25', client, '} else if (!exact) {', '} else if (false) {', 'not exact: a cut value'],
  ['C26', client, `either('replaced') && `, `false && `, 'not exact: two hidden characters'],
  ['C27', client, `either('cut') && `, `false && `, 'not exact: a cut value'],
  ['C28', client, `url.protocol === 'https:'`, 'url.protocol', 'return link: an http address'],
  ['C29', client, '!(begun.change && begun.options)', 'false', 'a reply with no change'],
  ['C30', client, `data ? 'Data, not text.' : ''`, `''`, 'a value that ends in the cut words'],
  ['C31', client, '|(?! )\\p{Zs}', '', 'not exact: two hidden characters'],
  ['C32', client, 'let exact = object && ', 'let exact = ', 'not exact: a request that is not'],
  ['C33', client, `either('spaced') && `, `false && `, 'not exact: an end space'],
  ['C34', client, `either('decomposed') && `, `false && `, 'not exact: only the usual form'],
  ['C35', client, '\\u2800\\uFFFC', '', 'not exact: an end space'],
  ['C36', client, 'dt, dd { overflow-wrap: anywhere; }', 'dd { overflow-wrap: anywhere; }', 'other languages'],
  ['C16', client, `if (done.kind !== 'ok') return stop(`, `if (false) return stop(`, 'a lost reply to a registration'],
];

const files = ['pages_test.mjs', 'pages_browser_test.mjs'];
const tests = files.map(read).join('');
refuseRepeatedIds(mutants);
for (const [id, file, from, , name] of mutants) {
  const written = name === headers ? "'headers: ' + name" : name;
  if (read(file).split(from).length !== 2 || !tests.includes(written)) {
    throw new Error('Invalid mutation anchor or test: ' + id);
  }
}
const only = process.argv.find(arg => arg.startsWith('--only='))?.slice(7);
const chosen = mutants.filter(([id]) => !only || id === only);
// A function keeps each dollar sign of the new text as written.
const changed = (file, from, to) => read(file).replace(from, () => to);
if (!chosen.length) throw new Error('No mutant has the ID ' + only);
refuseUnparsed(chosen.map(([id, file, from, to]) => ['Page rule ' + id, file, changed(file, from, to)]));

function run(directory, name) {
  const args = ['test', '-A', '--reporter=tap'];
  if (name) args.push('--filter=/^' + name + '/');
  args.push(...files.map(file => join(directory, file)));
  return spawnSync('deno', args, { encoding: 'utf8', timeout: 300000, env: { ...process.env, NO_COLOR: '1' } });
}
const line = (verdict, name) => new RegExp('^' + verdict + ' \\d+ - ' + name, 'm');
if (process.argv.includes('--check')) {
  console.log('Verified ' + mutants.length + ' unique page mutation anchors and named tests');
} else {
  const baseline = run(source, only && chosen[0][4]);
  if (baseline.status !== 0) throw new Error('Unmodified page tests failed: ' + baseline.stderr + baseline.stdout.slice(-1000));
  for (const [id, file, from, to, name] of chosen) {
    if (!line('ok', name).test(baseline.stdout)) throw new Error('The page test for ' + id + ' did not run');
    const scratch = mkdtempSync(join(tmpdir(), 'pf-page-mutant-'));
    try {
      const directory = join(scratch, 'management');
      cpSync(source, directory, { recursive: true });
      writeFileSync(join(directory, file), changed(file, from, to));
      const result = run(directory, name);
      if (result.status !== 1 || !line('not ok', name).test(result.stdout)) {
        survived('Page rule ' + id, name, result);
      } else console.log('Page rule ' + id + ' failed as expected');
    } finally { rmSync(scratch, { recursive: true }); }
  }
  refuseSurvivors();
}
