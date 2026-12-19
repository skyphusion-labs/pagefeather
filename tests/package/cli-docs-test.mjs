// Every `npx pagefeather ...` command line in docs/ and README.md must parse with the current dispatch (pagefeather#3153,
// design docs/engineering/cli-unification.md step 1). A docs line that names a command or verb the CLI does not have is the
// drift this test exists to catch.
//
// How a line is read. A command line is (a) a line of a fenced code block (not one marked `text`) that starts with `npx`, or (b) an inline code span
// that holds `npx pagefeather`. The text after `pagefeather[@<pin>]` is split into words (double quotes honoured); a `#`
// comment, a pipe, a redirect and a `...` placeholder are cut off. A line with no word after `pagefeather` is a mention of
// the program, not a command, and is skipped.
//
// How it is checked. The words go through run() of bin/shell.mjs with `--help` added, so the dispatch reaches the
// subcommand and prints its usage and runs nothing (no network, no spawn; fetch and child_process are stubbed to prove it).
// Then the verb (the first word that is not a flag or a <placeholder>) must be a word of that subcommand's usage text.
//
// A version pin (`pagefeather@0.4.2`, `pagefeather@0.6.0`, `pagefeather@<version>`) is checked against the CURRENT spelling,
// because the docs tell a reader to copy the line. A line that is right only for an older pin goes in PINNED_ALLOWLIST, with
// its reason and the version it is right for. When #2923 removes the bare site, setup and teardown, the lines in
// onboarding.md that use them will fail here, and that PR decides: fix the line or allowlist it with the reason.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { imp, repoRoot, harness } from './lib.mjs';

const { ok, done } = harness();

// Exact command text (after `npx`, with the pin kept) -> why it is not checked against the current spelling.
export const PINNED_ALLOWLIST = new Map([]);

const walk = (d, acc = []) => {
  for (const n of readdirSync(d).sort()) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p, acc); else if (n.endsWith('.md')) acc.push(p);
  }
  return acc;
};

// The words after `pagefeather[@pin]` of one command text, or null for a bare mention.
export function wordsOf(text) {
  const m = /(?:^|\s)npx\s+(?:(?:--yes|-y)\s+)?pagefeather(@\S+?)?(?=\s|$)(.*)$/.exec(text);
  if (!m) return null;
  const words = [];
  // A <placeholder> may hold spaces and bars (`<setup|teardown|site ...>`): it is one word.
  for (const w of m[2].replace(/<[^<>]*>/g, '<x>').match(/"[^"]*"|'[^']*'|\S+/g) || []) {
    if (w.startsWith('#') || w === '|' || w === '&&' || w === '||' || w === ';' || w === '>' || w === '>>' || w === '2>&1') break;
    if (w === '...' || w === '\u2026') continue;
    words.push(w.replace(/^["']|["']$/g, ''));
  }
  return { pin: m[1] ? m[1].slice(1) : null, words };
}

// Command lines of one markdown text: [{ line, text }].
export function commandLines(md) {
  const out = [];
  let fenced = false;
  let skip = false;
  md.split('\n').forEach((raw, i) => {
    const fence = /^\s*(?:```|~~~)\s*(\S*)/.exec(raw);
    if (fence) {
      fenced = !fenced;
      // A fence marked `text` is not a command the reader runs (a proposed interface, an output sample): it is not read.
      skip = fenced && fence[1] === 'text';
      return;
    }
    if (fenced) {
      if (skip) return;
      const t = raw.replace(/^\s*\$\s+/, '').trim();
      if (/^npx\s/.test(t)) out.push({ line: i + 1, text: t });
      return;
    }
    for (const m of raw.matchAll(/`([^`]*\bnpx\s[^`]*)`/g)) out.push({ line: i + 1, text: m[1].trim() });
  });
  return out;
}

const live = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (u) => { live.push(`fetch ${String(u).slice(0, 60)}`); throw new Error('network refused by the docs test'); };
const realCp = { ...childProcess };
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[name] = (...a) => { live.push(`${name} ${String(a[0]).slice(0, 60)}`); throw new Error('spawn refused by the docs test'); };
}
syncBuiltinESMExports();

const shell = await imp('bin/shell.mjs');
const env = { HOME: '/nonexistent-pf-docs-test', PATH: '/nonexistent-pf-docs-test' };
async function reach(argv) {
  const o = [], e = [];
  const code = await shell.run(argv, env, { out: (m) => o.push(m), err: (m) => e.push(m) });
  return { code, out: o.join('\n'), err: e.join('\n') };
}

const files = [join(repoRoot, 'README.md'), ...walk(join(repoRoot, 'docs'))];
let checked = 0;
const bad = [];
for (const f of files) {
  for (const { line, text } of commandLines(readFileSync(f, 'utf8'))) {
    const parsed = wordsOf(text);
    const where = `${relative(repoRoot, f)}:${line}`;
    if (!parsed || parsed.words.length === 0) continue;
    if (PINNED_ALLOWLIST.has(text)) continue;
    checked++;
    // `wfp <setup|teardown|site ...>` names the group; the placeholder stands for its verbs.
    const words = parsed.words[0] === 'wfp' && (parsed.words[1] || '').startsWith('<') ? ['wfp'] : parsed.words;
    const only = words.length === 1 && ['--version', '-v', '--help', '-h'].includes(words[0]);
    const r = await reach(only ? words : [...words, ...(words.includes('--help') ? [] : ['--help'])]);
    if (r.code !== 0) { bad.push(`${where}: "${text}" -> exit ${r.code}: ${(r.err || r.out).split('\n')[0].slice(0, 100)}`); continue; }
    const path = pathOf(words);
    const v = path.verb;
    if (v && !new RegExp(`(^|[^A-Za-z0-9_-])${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_-])`).test(r.out)) {
      bad.push(`${where}: "${text}" -> "${v}" is not a verb in the usage of "${path.cmd}"`);
    }
  }
}

// The command path: one word, or two for the wfp group; the verb is the next word if it is a plain word.
function pathOf(words) {
  const cmd = words[0];
  let i = 1;
  let name = cmd;
  if (cmd === 'wfp' && words[1] && !words[1].startsWith('-') && !words[1].startsWith('<')) { name = `wfp ${words[1]}`; i = 2; }
  if (cmd === 'preflight') return { cmd, verb: null };
  const w = words[i];
  const verb = w && !w.startsWith('-') && !w.startsWith('<') ? w : null;
  return { cmd: name, verb };
}

Object.assign(childProcess, realCp);
syncBuiltinESMExports();
globalThis.fetch = realFetch;

ok('there are command lines to check', checked >= 20, `checked ${checked}`);
ok('no docs line reached a network call or a spawn', live.length === 0, live.join('; '));
ok('every npx pagefeather line in docs/ and README.md parses with the current dispatch', bad.length === 0, `\n${bad.join('\n')}`);
done();
