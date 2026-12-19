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
// Two parse modes:
//   parse: 'shell' (default)  the verb declares its own node:util parseArgs `options`; the shell parses, refuses a bad flag,
//                             a repeated flag, an empty value and a wrong count of positionals, then calls verb.run(site).
//   parse: 'edge'             the edge keeps a hand-written parser (the Cloudflare edges, until pagefeather#3157 changes the
//                             grammar). The shell hands edge.run(site) the whole argv in site.argv.
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const EXIT = Object.freeze({ DONE: 0, FAILED: 1, REFUSED: 2, PARTIAL: 3 });
export const TIERS = Object.freeze(['stable', 'preview', 'research']);
export const PARSE_MODES = Object.freeze(['shell', 'edge']);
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
  const parse = spec.parse ?? 'shell';
  if (!PARSE_MODES.includes(parse)) bad(`parse must be one of ${PARSE_MODES.join(', ')}`);
  if (!(typeof spec.usage === 'string' || typeof spec.usage === 'function')) bad('usage must be text or a function that returns text');
  if (!isObject(spec.verbs) || Object.keys(spec.verbs).length === 0) bad('verbs must name at least one verb');
  if (parse === 'edge' && typeof spec.run !== 'function') bad('parse: edge needs a run function');
  for (const [verb, v] of Object.entries(spec.verbs)) {
    if (!isObject(v)) bad(`verb ${verb} must be an object`);
    if (parse === 'shell') {
      if (typeof v.run !== 'function') bad(`verb ${verb} needs a run function`);
      if (!isObject(v.options)) bad(`verb ${verb} needs options (a node:util parseArgs options object)`);
      if (v.positionals !== undefined && !(Number.isInteger(v.positionals) && v.positionals >= 0)) bad(`verb ${verb}: positionals must be a count`);
    }
    if (v.deletes !== undefined && typeof v.deletes !== 'boolean') bad(`verb ${verb}: deletes must be true or false`);
  }
  return Object.freeze({ ...spec, parse });
}

const textOf = async (u) => (typeof u === 'function' ? u() : u);

// The usage text of one verb (a verb may carry its own), else the edge's.
export const usageOf = (edge, verb) => textOf(edge.verbs[verb]?.usage ?? edge.usage);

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
export async function runEdge(edge, argv, env, io) {
  const [verb, ...args] = argv;
  if (edge.parse === 'edge') return edge.run({ edge: edge.edge, verb, argv, env, io });
  const usage = await usageOf(edge, verb);
  if (!Object.hasOwn(edge.verbs, verb)) refuse(await textOf(edge.usage));
  const spec = edge.verbs[verb];
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) { io.out(usage); return EXIT.DONE; }
  let parsed;
  try {
    parsed = parseArgs({ args, options: spec.options, allowPositionals: true, tokens: true });
  } catch (error) {
    refuse(error.message);
  }
  const { values, positionals, tokens } = parsed;
  const repeatable = new Set(Object.entries(spec.options).filter(([, o]) => o.multiple).map(([n]) => n));
  const flags = tokens.filter((t) => t.kind === 'option' && !repeatable.has(t.name)).map((t) => t.name);
  if (flags.length !== new Set(flags).size || Object.values(values).flat().includes('')) {
    refuse(edge.repeatRefusal ?? usage);
  }
  if (positionals.length !== (spec.positionals ?? 1) || positionals.includes('')) refuse(usage);
  const site = {
    edge: edge.edge, verb, site: positionals[0], positionals, options: values, env, io,
    usage, requireCheckout: () => findInstaller(edge, values.source),
  };
  return spec.run(site);
}
