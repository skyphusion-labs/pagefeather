// The edge adapter contract and the one shell parser (pagefeather#3155; design docs/engineering/cli-unification.md 3.5).
//
// An edge is one module that exports DATA: its name, its tier, whether it needs a checkout, which credentials it reads, which
// databases it supports, and its verbs. The shell (this file) owns the parse, the refusals that come before any work, the
// checkout lookup, the child process spawn, and the exit codes. The code that does the work is the `run` of a verb and does
// not move.
//
// Exit codes (the shell's, one set for every edge):
//   0 done   1 failed   2 refused before any write   3 partly done (something is left behind)
// An adapter that spawns a child maps the child's code with mapChildExit: 0, 2 and 3 are themselves, anything else is 1.
//
// One parse mode: every verb declares its own node:util parseArgs `options`; the shell parses, refuses a bad flag, a repeated
// flag, an empty value and a wrong count of positionals, then calls verb.run(site). (The hand-written parse mode the two
// Cloudflare edges used was removed with pagefeather#3157.)
//
// An edge may keep an older, richer refusal for a bad argv: `parseFailure(verb, args, io, env)` is called when the shell parse
// fails. It may THROW (that error, with its own exit code, is the refusal), RETURN an exit code (it printed the refusal
// itself) or RETURN text (the refusal, exit 2); if it returns nothing the shell's own text is used. It must never run the verb.
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const EXIT = Object.freeze({ DONE: 0, FAILED: 1, REFUSED: 2, PARTIAL: 3 });
export const TIERS = Object.freeze(['stable', 'preview', 'research']);
const DB_ENGINES = ['sqlite', 'mysql'];
const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

// A refusal: nothing was written. Exit 2.
export function refuse(message) {
  throw Object.assign(new Error(message), { exitCode: EXIT.REFUSED });
}

// A child's exit code as the shell's. null (a signal) and anything unlisted is a failure, never a success.
export const mapChildExit = (code) => (code === 0 || code === 2 || code === 3 ? code : 1);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Check an adapter once, at load. A missing required field throws with the edge name, so an edge that forgot one never loads.
export function defineEdge(spec) {
  const name = isObject(spec) && typeof spec.edge === 'string' && spec.edge ? spec.edge : '(unnamed)';
  const bad = (why) => { throw new TypeError(`edge adapter ${name}: ${why}`); };
  if (!isObject(spec)) bad('it is not an object');
  if (name === '(unnamed)') bad('edge must be a non-empty string');
  if (!TIERS.includes(spec.tier)) bad(`tier must be one of ${TIERS.join(', ')}`);
  if (typeof spec.needsCheckout !== 'boolean') bad('needsCheckout must be true or false');
  if (spec.needsCheckout && !(isObject(spec.checkout) && typeof spec.checkout.script === 'string' && spec.checkout.script
    && typeof spec.checkout.refusal === 'string' && spec.checkout.refusal)) bad('needsCheckout needs checkout: { script, refusal }');
  if (!Array.isArray(spec.credentials) || !spec.credentials.every((c) => typeof c === 'string' && c)) bad('credentials must be an array of names');
  if (!isObject(spec.db) || !Object.keys(spec.db).every((k) => DB_ENGINES.includes(k)) || !Object.values(spec.db).every(isObject)) {
    bad(`db must map ${DB_ENGINES.join(' and ')} to objects`);
  }
  if (spec.parse !== undefined) bad('parse is gone: every edge uses the one shell parser');
  if (spec.parseFailure !== undefined && typeof spec.parseFailure !== 'function') bad('parseFailure must be a function');
  if (!(typeof spec.usage === 'string' || typeof spec.usage === 'function')) bad('usage must be text or a function that returns text');
  if (!isObject(spec.verbs) || Object.keys(spec.verbs).length === 0) bad('verbs must name at least one verb');
  for (const [verb, v] of Object.entries(spec.verbs)) {
    if (!isObject(v)) bad(`verb ${verb} must be an object`);
    if (typeof v.run !== 'function') bad(`verb ${verb} needs a run function`);
    if (!isObject(v.options)) bad(`verb ${verb} needs options (a node:util parseArgs options object)`);
    const p = v.positionals;
    const countOk = (n) => Number.isInteger(n) && n >= 0;
    if (p !== undefined && !(countOk(p) || (Array.isArray(p) && p.length === 2 && countOk(p[0]) && countOk(p[1]) && p[0] <= p[1]))) {
      bad(`verb ${verb}: positionals must be a count or a [min, max] pair`);
    }
    if (v.deletes !== undefined && typeof v.deletes !== 'boolean') bad(`verb ${verb}: deletes must be true or false`);
  }
  return Object.freeze({ ...spec });
}

const textOf = async (u) => (typeof u === 'function' ? u() : u);

// The legacy commands show the complete edge help. For a site refusal,
// select the requested synopsis, including its wrapped option lines.
const commandUsage = (edge, verb) => textOf(edge.verbs[verb]?.usage ?? edge.usage);
export async function usageOf(edge, verb) {
  const text = await commandUsage(edge, verb);
  if (!Object.hasOwn(edge.verbs, verb) || edge.verbs[verb].usage != null) return text;
  const prefix = `pagefeather ${edge.edge} `;
  const entries = text.split('\n\n')[0].replace(/^usage: /, '').split(/\n +(?=pagefeather )/);
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const names = entry.slice(prefix.length).split(/\s/, 1)[0];
    if (!names.split('|').includes(verb)) continue;
    const args = entry.slice(prefix.length + names.length);
    // A continuation scoped to one member of a grouped synopsis belongs only to that member.
    const lines = args.split('\n').filter((line, index) => {
      const first = line.trimStart().split(' ', 1)[0];
      return !index || first === verb || !names.split('|').includes(first);
    });
    return `usage: ${prefix}${verb}${lines.join('\n')}`;
  }
  return text;
}

// Look up the installer of a checkout edge, once, for every edge. values.source is the operator's --source.
async function findInstaller(edge, source) {
  const root = resolve(source ?? PACKAGE_ROOT);
  const script = join(root, edge.checkout.script);
  const found = await stat(script).catch((error) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return null;
  });
  if (!found?.isFile()) refuse(edge.checkout.refusal);
  return { root, script };
}

// Run a child, stream or buffer its lines to io, and return its code as the shell's. The child gets only the env it is given.
export function spawnChild(command, args, { cwd, env, io, notFound, buffered = false }) {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    if (buffered) {
      child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
      child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    } else {
      createInterface({ input: child.stdout }).on('line', io.out);
      createInterface({ input: child.stderr }).on('line', io.err);
    }
    child.once('error', (error) => reject(notFound && error.code === 'ENOENT' ? new Error(notFound) : error));
    child.once('close', (code) => {
      if (buffered) {
        if (stdout.trim()) io.out(stdout.trimEnd());
        if (stderr.trim()) io.err(stderr.trimEnd());
      }
      done(mapChildExit(code));
    });
  });
}

// The one parser. Every refusal here happens before the verb's run, so before any request or spawn.
export async function runEdge(edge, argv, env, io, { siteCommand = false } = {}) {
  if (!siteCommand) return dispatch(edge, argv, env, io);
  const [verb] = argv;
  try {
    return await dispatch(edge, argv, env, io);
  } catch (error) {
    // Older adapters refuse with the literal edge help. Only redirect that
    // exact refusal when it leads with a different command. Keep specific
    // diagnostics, provider failures and the original command help intact.
    if (error?.exitCode !== EXIT.REFUSED || error.message !== edge.usage ||
        error.message.startsWith(`usage: pagefeather ${edge.edge} ${verb} `)) throw error;
    refuse(await usageOf(edge, verb));
  }
}

async function dispatch(edge, argv, env, io) {
  const [verb, ...args] = argv;
  const usage = await commandUsage(edge, verb);
  // A bad argv ends here. The edge's own older text (refusalOf) wins; it may throw its own error.
  const fail = async (text) => {
    const r = await edge.parseFailure?.(verb, args, io, env);
    if (Number.isInteger(r)) return r;
    return refuse(typeof r === 'string' ? r : text);
  };
  if (!Object.hasOwn(edge.verbs, verb)) return fail(await textOf(edge.usage));
  const spec = edge.verbs[verb];
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) { io.out(usage); return EXIT.DONE; }
  let parsed;
  try {
    parsed = parseArgs({ args, options: spec.options, allowPositionals: true, tokens: true });
  } catch (error) {
    return fail(error.message);
  }
  const { values, positionals, tokens } = parsed;
  const repeatable = new Set(Object.entries(spec.options).filter(([, o]) => o.multiple).map(([n]) => n));
  const flags = tokens.filter((t) => t.kind === 'option' && !repeatable.has(t.name)).map((t) => t.name);
  if (flags.length !== new Set(flags).size || Object.values(values).flat().includes('')) {
    return fail(edge.repeatRefusal ?? usage);
  }
  const [least, most] = Array.isArray(spec.positionals) ? spec.positionals : [spec.positionals ?? 1, spec.positionals ?? 1];
  if (positionals.length < least || positionals.length > most || positionals.includes('')) return fail(usage);
  const site = {
    edge: edge.edge, verb, site: positionals[0], positionals, options: values, args, env, io,
    usage, requireCheckout: () => findInstaller(edge, values.source),
  };
  return spec.run(site);
}
