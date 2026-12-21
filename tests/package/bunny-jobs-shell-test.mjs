// The parser refusal must survive the public shell in both output modes.
// Keep this separate from direct module assertions: the hosted mutant must
// fail through shell dispatch itself.
import { harness, imp } from './lib.mjs';

const { ok, done } = harness();
const shell = await imp('bin/shell.mjs');
const argv = ['bunny-jobs', 'start', '--ledger', 'unused-fixture.json', '--bogus'];
for (const json of [false, true]) {
  const out = [], err = [];
  const code = await shell.run(json ? [...argv, '--json'] : argv, {}, {
    out: (s) => out.push(s), err: (s) => err.push(s),
  });
  const reason = "Unknown option '--bogus'";
  let body;
  if (json) {
    try { body = JSON.parse(out.join('\n')); } catch { /* checked below */ }
  }
  const correct = json
    ? out.length === 1 && body?.ok === false && body.code === 2
      && body.error?.kind === 'refused' && body.error.message === reason
    : out.length === 0 && err.length === 1 && err[0] === 'error: ' + reason;
  ok('bunny-jobs unknown flag through shell ' + (json ? 'JSON' : 'text'),
    code === 2 && correct, JSON.stringify({ code, out, err }));
}
done();
