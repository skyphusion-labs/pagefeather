// `pagefeather site`, `db` and `edge` (pagefeather#3157; design docs/engineering/cli-unification.md 3). The grammar and the
// translation to each edge's own argv are in grammar.mjs (pure); the record and the lock are in site-state.mjs. This file does
// the effects, in one order: parse, name the edge, check the credential, lock, run, write the record, print the envelope.
//
// The machine contract (pagefeather#3203): with --json stdout holds ONE object {schema:1, ok, code, command, site, result,
// error:{kind,message}} and every human line goes to stderr; without a TTY nothing prompts; a credential comes from the
// environment, a mode 600 file or a profile; --state names the state dir; a site lock refuses with exit 2 kind "locked".
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runBackend } from '../azion/cli.mjs';
import { scrubError, scrubText } from './scrub.mjs';
import {
  DEFAULT_STATE, SiteError, checkSiteName, fail, kindOfExit, listRecords, readRecord, removeRecord, stateDirOf, withLock, writeRecord,
} from './site-state.mjs';
import {
  DEFAULT_DB, DEFAULT_EDGE, REDIS_HELP, RUN_DIR_EDGES, WRITE_VERBS, checkSiteOptions, hostnameOrder, parseDb, parseEdge, parseSite, toLegacy, toLegacyEdge,
} from './grammar.mjs';

const exitOf = (v) => (v === undefined || v === 0 ? 0 : Number.isInteger(v) && v >= 1 && v <= 255 ? v : 1);
const CLOUDFLARE_EDGES = ['cloudflare', 'cloudflare-wfp'];
const FILE_FLAGS = { '--bunny-key-file': 'bunny', '--qstash-token-file': 'qstash', '--azion-token-file': 'azion', '--gcore-token-file': 'gcore' };

// pagefeather#4683: text with no error line and no usage text is kept from its start and from its end, cut at line ends, with
// a line that counts what was left out. A line that does not fit is cut inside, and said to be cut: the only line keeps its
// start, and a last line keeps its end.
const keepEnds = (text, max) => {
  if (text.length <= max) return text;
  const room = max - 100; // the rest is for the line that says what was left out
  const lines = text.split('\n');
  const cut = (n) => `[the line is cut here: ${n} characters left out]`;
  const out = (n) => `[${n} characters left out]`;
  if (lines.length === 1) return `${text.slice(0, room)}\n${cut(text.length - room)}`;
  const cost = (i) => lines[i].length + 1;
  const last = lines.length - 1;
  let head = 1;
  let used = cost(0);
  while (head < last && used + cost(head) <= room / 2) used += cost(head++);
  if (used + cost(last) > room) { // the last line does not fit after the start: there can be three lines that count
    const share = max - 200;
    const long = lines[0].length > share / 2;
    const start = long ? lines[0].slice(0, share / 2) : lines.slice(0, head).join('\n');
    const from = long ? 1 : head;
    const end = lines[last].slice(-(share - start.length));
    return [start,
      ...(long ? [cut(lines[0].length - start.length)] : []),
      ...(from < last ? [out(lines.slice(from, last).join('\n').length)] : []),
      ...(end.length < lines[last].length ? [cut(lines[last].length - end.length)] : []),
      end].join('\n');
  }
  let tail = lines.length;
  while (head < tail && used + cost(tail - 1) <= room) used += cost(--tail);
  while (head < tail && used + cost(head) <= room) used += cost(head++);
  return [...lines.slice(0, head), out(lines.slice(head, tail).join('\n').length), ...lines.slice(tail)].join('\n');
};

// Keep short scrubbed stderr intact. A long usage appendix can crowd the
// actual refusal out of the tail. Keep the final error before it instead.
const reasonOf = (errLines, code) => {
  const text = errLines.join('\n').trim();
  if (!text) return `the command ended with exit code ${code} and wrote no reason`;
  const limit = 2000;
  if (text.length <= limit) return text;
  const usage = text.lastIndexOf('\nusage:');
  const error = text.lastIndexOf('\nerror:');
  // pagefeather#4602: a refusal with hand steps is longer than the limit, and its first line says that nothing was deleted. One
  // error block is kept from its start, up to a larger bound.
  const block = error >= 0 ? text.slice(error + 1) : text.startsWith('error:') ? text : '';
  if (usage < 0 && block.length > limit && block.length <= 8000) return block;
  if (usage < 0 && error < 0 && !block && !text.startsWith('usage:')) return keepEnds(text, 8000);
  if (usage > error) return text.slice(error + 1, usage).trim().slice(-limit);
  if (error < 0 && text.startsWith('usage:')) return text.slice(0, limit);
  return text.slice(-limit);
};

// Run `body(io, ctx)` and print the envelope when --json is set. Without --json an error is rethrown to the shell's one catch.
export async function machine(command, argv, env, io, body) {
  const json = argv.includes('--json');
  const lines = [];
  const ctx = { site: null };
  // Every line goes through the scrub with the EFFECTIVE env (ctx.env): a token read from --cloudflare-token-file is in it.
  const eff = () => ctx.env ?? env;
  // The stderr lines are kept too: a failed command's reason is on stderr, and the envelope carries it (pagefeather#3304).
  const errLines = [];
  const cio = { json, out: (m) => (json ? lines.push(scrubText(String(m), eff())) : io.out(scrubText(String(m), eff()))), err: (m) => { const t = scrubText(String(m), eff()); errLines.push(t); io.err(t); } };
  let code;
  let error = null;
  try {
    code = exitOf(await body(cio, ctx));
    if (code !== 0) error = { kind: kindOfExit(code), message: reasonOf(errLines, code) };
  } catch (e) {
    if (!json) { // the shell scrubs with the caller env; the effective env (a token read from a file) is scrubbed here
      // Whatever was thrown (an Error, a frozen Error, a string, a plain object) leaves as a NEW Error that holds the scrubbed
      // text and the old exit code and kind, so the rethrow never fails open (pagefeather#3250 N-a).
      const out = Object.assign(new Error(scrubError(e, eff())), { exitCode: e?.exitCode });
      if (e instanceof SiteError) { out.kind = e.kind; Object.setPrototypeOf(out, SiteError.prototype); }
      throw out;
    }
    code = exitOf(e?.exitCode) || 1; // an error with no code is a failure, never a success (pagefeather#3304)
    const message = scrubError(e, eff());
    error = { kind: e instanceof SiteError ? e.kind : /no Cloudflare credential|No usable Cloudflare browser session/.test(message) ? 'auth' : kindOfExit(code), message };
    io.err(`error: ${error.message}`);
  }
  if (json) {
    // A command that printed ONE JSON object as a report (worker preview, preflight) has it in result.report, not as a text line (pagefeather#3304).
    const at = lines.findIndex((l) => { try { const v = JSON.parse(l); return v !== null && typeof v === 'object' && !Array.isArray(v); } catch { return false; } });
    const result = at === -1 ? { output: lines } : { output: lines.filter((_, i) => i !== at), report: JSON.parse(lines[at]) };
    const made = ctx.made ? { made: ctx.made } : {}; // pagefeather#4326
    const identity = ctx.proven?.identity ? { identity: ctx.proven.identity } : {}; // pagefeather#4692: private, beside made
    io.out(JSON.stringify({ schema: 1, ok: code === 0, code, command: ctx.command ?? command, site: ctx.site, result, error, ...made, ...identity }));
  }
  return code;
}

// A token file is opened ONCE: the checks and the read use the same open file, so the file cannot be swapped between them
// (pagefeather#3250 N5). fsx is for tests.
export function readTokenFile(file, fsx = { openSync, fstatSync, readFileSync, closeSync }) {
  const path = resolve(file);
  let fd;
  try { fd = fsx.openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)); } catch { fail('auth', `The token file ${path} cannot be read. Nothing was run.`); }
  try {
    const st = fsx.fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && st.uid !== process.getuid())) fail('auth', `The token file ${path} must be a regular file with mode 600. Nothing was run.`);
    return String(fsx.readFileSync(fd, 'utf8')).trim();
  } finally { fsx.closeSync(fd); }
}

// The Cloudflare credential: the environment, or a mode 600 file, or a profile (the edge refuses when none is set). One source only.
function cloudflareEnv(env, shell, ctx) {
  const out = { ...env };
  if (shell.tokenFile !== undefined) {
    if (env.CLOUDFLARE_API_TOKEN) fail('usage', 'CLOUDFLARE_API_TOKEN is set and --cloudflare-token-file is given. Use one credential source. Nothing was run.');
    if (shell.profile !== undefined) fail('usage', '--profile and --cloudflare-token-file are both given. Use one credential source. Nothing was run.');
    out.CLOUDFLARE_API_TOKEN = readTokenFile(shell.tokenFile);
  }
  ctx.env = out;
  return out; // a missing credential is refused by the edge, at the place and with the text it always had; machine() names it kind "auth\"
}

// An unreadable project record could belong to a different provider. Never
// turn that uncertainty into a request to the default edge.
function projectLookup(read) {
  try { return read(stateDirOf(undefined)); }
  catch (e) {
    if (!(e instanceof SiteError)) throw e;
    fail(e.kind, `Checked the project directory because --state can name an edge run directory. ${e.message}`);
  }
}

// With explicit --state, only run-directory edges keep their records in
// the project directory. Never select a different account's edge on a miss.
function recordWithoutEdge(site, state) {
  if (state === undefined) return readRecord(stateDirOf(undefined), site);
  const runRecord = () => {
    const rec = projectLookup(dir => readRecord(dir, site));
    return RUN_DIR_EDGES.includes(rec?.edge) ? rec : null;
  };
  let selected;
  try {
    selected = readRecord(stateDirOf(state), site);
  } catch (e) {
    if (!(e instanceof SiteError) || e.kind !== 'refused' || e.reason !== 'state-dir') throw e;
    const rec = runRecord();
    if (rec) return rec;
    throw Object.assign(e, { message: `${e.message.replace(/ Nothing was run\.$/, '')} If ${state} is the run directory of a Bunny, Azion, FastEdge or Wasmer site, add --edge <edge>. Nothing was run.` });
  }
  return selected ?? runRecord();
}

// What may be recorded as the database reference: a Hyperdrive id, a path or a provider name. A DSN or a URL never is (#3250 N2).
const looksLikeDsn = (v) => /^[a-z][a-z0-9+.-]*:\/\//i.test(v)
  || /[^\s:]+:[^\s]*@[^\s]/.test(v)
  || /(?:^|[\s;])(?:host|hostaddr|server|user|uid|password|pwd|dbname|database|port)\s*=/i.test(v);
function checkAttachShape(edge, attach) {
  if (attach === undefined) return;
  if (looksLikeDsn(attach)) fail('usage', '--attach takes a reference (a Hyperdrive id or the path of a config file), never a connection string. Put the connection in the file or the environment. Nothing was run.');
}

// The database reference the record keeps: what the edge accepted, and only if it has the shape of a reference (#3250 N2).
function dbRef(edge, shell) {
  if (shell.attach === undefined) return shell.create;
  if (looksLikeDsn(shell.attach) || (CLOUDFLARE_EDGES.includes(edge) && !/^[0-9a-f]{32}$/.test(shell.attach))) return undefined;
  return RUN_DIR_EDGES.includes(edge) ? resolve(shell.attach) : shell.attach;
}

const refsOf = (edge, shell, rest, env) => {
  const refs = {};
  if (CLOUDFLARE_EDGES.includes(edge) || edge === 'azion') {
    if (shell.tokenFile !== undefined) refs.cloudflare = `file:${resolve(shell.tokenFile)}`;
    else if (shell.profile !== undefined) refs.cloudflare = `profile:${shell.profile}`;
    else if (env.CLOUDFLARE_API_TOKEN) refs.cloudflare = 'env:CLOUDFLARE_API_TOKEN';
  }
  for (let i = 0; i < rest.length; i++) {
    const eq = rest[i].startsWith('--') ? rest[i].indexOf('=') : -1; // --x-file=path is the same flag as --x-file path (pagefeather#3250 N3)
    const name = eq > 0 ? rest[i].slice(0, eq) : rest[i];
    const value = eq > 0 ? rest[i].slice(eq + 1) : rest[i + 1];
    if (Object.hasOwn(FILE_FLAGS, name) && value) refs[FILE_FLAGS[name]] = `file:${resolve(value)}`;
  }
  if (edge === 'wasmer' && env.WASMER_TOKEN) refs.wasmer = 'env:WASMER_TOKEN';
  return refs;
};

const loadEdge = async (command, options) => {
  switch (command) {
    case 'cloudflare': return (argv, env, io) => import('./cloudflare-edges.mjs').then((m) => m.runCloudflare(argv, env, io));
    case 'cloudflare-wfp': return (argv, env, io) => import('./cloudflare-edges.mjs').then((m) => m.runCloudflareWfp(argv, env, io));
    case 'bunny-jobs': return (argv, env, io) => import('./bunny-jobs.mjs').then((m) => m.main(argv, env, io));
    default: {
      const adapter = (await import(`../${command}/cli.mjs`)).default;
      return (argv, env, io) => import('./edge-adapter.mjs').then((m) => m.runEdge(adapter, argv, env, io, options));
    }
  }
};

// `pagefeather site <verb> ...`
export async function siteMain(argv, env, io, { load = loadEdge } = {}) {
  return machine(`site ${argv.find((a) => !a.startsWith('-')) ?? ''}`.trim(), argv, env, io, async (cio, ctx) => {
    // pagefeather#4326: a real `site add` on cloudflare always answers with `made`, also when the words are refused.
    const otherEdge = argv.some((a, i) => (a === '--edge' && argv[i + 1] !== 'cloudflare') || (a.startsWith('--edge=') && a !== '--edge=cloudflare'));
    // What an earlier run left is read from its retry file here, before anything can stop this run.
    const retryFiles = argv.flatMap((a, i) => (a === '--retry-file' ? [argv[i + 1]] : a.startsWith('--retry-file=') ? [a.slice('--retry-file='.length)] : []))
      .filter((path) => path && !path.startsWith('-'));
    const noteEarlier = async (name) => {
      if (!retryFiles.length) return;
      const { noteEarlierRun } = await import('./standalone.mjs');
      for (const path of retryFiles) noteEarlierRun(cio, path, name);
    };
    if (argv[0] === 'add' && !argv.includes('--preflight') && !otherEdge) {
      cio.made = ctx.made = [];
      cio.proven = ctx.proven = {};
      await noteEarlier(argv[1]?.startsWith('-') ? null : argv[1]);
    }
    const p = parseSite(argv);
    const { shell, verb, sub, site } = p;
    ctx.command = `site ${verb}${sub ? ` ${sub}` : ''}`;
    // Keep the original words for toLegacy. Both hostname orders use the
    // adapter's target for validation, record selection, locking and JSON.
    const target = verb === 'hostname' ? hostnameOrder(site, p.rest)[1] : site;
    if (verb === 'hostname' && !target) fail('usage', 'site hostname needs a site name. Nothing was run.');
    ctx.site = target ?? null;
    if (target) checkSiteName(target);
    const recDir = (e) => (RUN_DIR_EDGES.includes(e) ? stateDirOf(undefined) : stateDirOf(shell.state));
    let edge = shell.edge;
    let rec = null;
    if (target) {
      rec = edge ? readRecord(recDir(edge), target) : recordWithoutEdge(target, shell.state);
      if (rec && edge && rec.edge !== edge) fail('refused', `${target} is a ${rec.edge} site (its record says so), not ${edge}. Nothing was run.`);
      if (rec?.runDir && shell.state !== undefined && resolve(shell.state) !== rec.runDir) fail('refused', `${target} has its run directory recorded as ${rec.runDir}; --state names ${resolve(shell.state)}. Nothing was run.`);
      edge ??= rec?.edge;
    }
    edge ??= DEFAULT_EDGE;
    // The record or the flag order can name another edge than the words above did.
    if (verb === 'add' && edge === 'cloudflare' && !shell.preflight) {
      cio.made = ctx.made ??= [];
      cio.proven = ctx.proven ??= {};
      await noteEarlier(site); // flags before the verb skip the read above
    } else {
      delete ctx.made;
      delete ctx.proven;
    }
    if (verb === 'add' || verb === 'update') {
      const managed = edge === 'bunny' && verb === 'add';
      const unsupported = p.rest.find(arg => /^--(?:upstash|object-cache|object-cache-backend)(?:=|$)/.test(arg)
        || (!managed && /^--terraform-upstash(?:=|$)/.test(arg)));
      if (unsupported) {
        const setting = unsupported.split('=')[0];
        fail('usage',
          `site ${verb} on ${edge} cannot use ${setting}. ${REDIS_HELP} Nothing was run.\nusage: pagefeather site ${verb} <site> [options]`);
      }
    }
    const dir = recDir(edge);
    if (verb === 'list' && !CLOUDFLARE_EDGES.includes(edge)) {
      // A list reads the records and takes no other word or flag: one that is left over is a typo, refused like any other (pagefeather#3307).
      if (p.rest.length) fail('usage', `site list --edge ${edge} takes no ${p.rest[0].startsWith('-') ? 'flag' : 'argument'} ${JSON.stringify(p.rest[0].split('=')[0].slice(0, 40))}. Nothing was run.\nusage: pagefeather site list [--edge <edge>]`);
      const records = shell.state === undefined ? listRecords(dir)
        : projectLookup(listRecords).filter(r => r.runDir === resolve(shell.state));
      for (const r of records.filter((x) => x.edge === edge)) cio.out(`${r.site}\t${r.db?.engine ?? '?'}`);
      return 0;
    }
    checkSiteOptions(edge, verb, p.rest);
    const runDir = RUN_DIR_EDGES.includes(edge) ? resolve(shell.state ?? rec?.runDir ?? join(DEFAULT_STATE, 'run', site ?? '')) : undefined;
    if (shell.tokenFile !== undefined && edge !== 'azion' && !CLOUDFLARE_EDGES.includes(edge)) fail('usage', `--cloudflare-token-file is not a ${edge} flag. Nothing was run.`);
    if (shell.profile !== undefined && edge !== 'cloudflare') fail('unsupported', `--profile (a browser session) works with --edge cloudflare list and add. Nothing was run.`);
    let { command, argv: legacy } = toLegacy({ edge, verb, sub, site, shell, db: rec?.db?.engine, rest: p.rest }, runDir);
    if (verb === 'remove' && !p.rest.includes('--keep-data') && !p.rest.includes('--delete-data')) {
      fail('usage', `site remove ${site} requires exactly one of --keep-data or --delete-data. Nothing was run.`);
    }
    // The site command calls the new token file --token-file. The standalone
    // worker still accepts --site-token-out as its canonical spelling.
    const siteTokenOutput = edge === 'cloudflare' && (verb === 'restore' ||
      (verb === 'add' && legacy.some(arg => /^--token-file(?:=|$)/.test(arg))));
    if (siteTokenOutput) {
      legacy = legacy.map(a => a.replace(/^--token-file(?==|$)/, '--site-token-out'));
    }
    checkAttachShape(edge, shell.attach); // after the grammar's own checks, before anything runs or is recorded
    if (edge === 'azion' && shell.tokenFile !== undefined) {
      legacy = [...legacy, '--cloudflare-token-file', shell.tokenFile];
      // The azion code reads this file itself; the token is read here too, only so the scrub knows it (pagefeather#3250).
      ctx.env = { ...env, CLOUDFLARE_API_TOKEN: readTokenFile(shell.tokenFile) };
    }
    const cenv = CLOUDFLARE_EDGES.includes(edge) ? cloudflareEnv(env, shell, ctx) : env;
    if (shell.preflight && !CLOUDFLARE_EDGES.includes(edge)) fail('unsupported', `--preflight reads the Cloudflare account; ${edge} has no preflight. Nothing was run.`);
    const exec = async () => {
      let code;
      if (shell.preflight) {
        const pre = await import('./preflight-command.mjs');
        cio.rebuildRecords = edge === 'cloudflare' && verb === 'list';
        code = await pre.main([edge === 'cloudflare' ? 'worker' : 'wfp', ...legacy], cenv, { ...cio, summary: true });
      } else {
        const runner = await load(command, { siteCommand: true });
        const lines = [];
        // pagefeather#3306: a message names the command the user typed. The Cloudflare edge runs the old `worker` code, so its messages say
        // `worker remove`; under `site` they are said as `site remove`. Only the verbs that exist under both spellings are mapped.
        const asSiteWords = (m) => String(m)
          .replace('pagefeather worker add --kind wp <name>', `pagefeather site add ${site} --db sqlite`)
          .replace(/\b(pagefeather )?worker (add|remove|update|status|list|backup|restore|rollback)(?![\w-])/g, (_, p = '', v) => `${p}site ${v}`);
        const sio = edge === 'cloudflare' ? { ...cio, err: (m) => cio.err(asSiteWords(m)) } : cio;
        if (siteTokenOutput) {
          const report = sio.err;
          sio.err = (m) => report(String(m).replaceAll('--site-token-out', '--token-file'));
        }
        const rio = verb === 'list' && edge === 'cloudflare' ? { ...sio, out: (m) => { lines.push(String(m)); cio.out(m); } } : sio;
        code = exitOf(await runner(shell.profile !== undefined ? ['--profile', shell.profile, ...legacy] : legacy, cenv, rio));
        if (code === 0 && verb === 'list' && edge === 'cloudflare') await rebuild(dir, lines);
      }
      code = exitOf(code);
      if (shell.preflight || !site) return code;
      if (verb === 'add' && (code === 0 || code === 3)) {
        // pagefeather#4536: azion takes its database at edge setup, so the run directory says the engine, not --db. When it
        // cannot say, the record holds no engine: a guess would turn the engine checks on the wrong way.
        const db = edge === 'azion' ? runBackend(runDir) : shell.db ?? DEFAULT_DB;
        if (!db) cio.err(`site add ${site}: the database of this run could not be read from ${join(runDir, 'site.json')}, so the site record holds no database engine.`);
        writeRecord(dir, {
          schema: 1, site, edge,
          ...(!db ? {} : { db: db === 'sqlite' || edge === 'azion' ? { engine: db } : { engine: 'mysql', mode: shell.attach !== undefined ? 'attach' : 'create', ref: dbRef(edge, shell) } }),
          ...(runDir ? { runDir } : {}),
          credentials: refsOf(edge, shell, p.rest, cenv),
        });
      } else if (verb === 'remove' && code === 0) removeRecord(dir, site);
      return code;
    };
    return WRITE_VERBS.includes(verb) && target && !shell.preflight ? withLock(dir, target, exec) : exec();
  });
}

// `site list` on a Cloudflare account: a missing record is made from the account, an existing one is never touched. Each record is
// made under the site's own lock (a site that another command holds is skipped: that command writes its own record).
async function rebuild(dir, lines) {
  for (const line of lines) {
    const m = /^([a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?)\t(wp|a)$/.exec(line);
    if (!m || readRecord(dir, m[1])) continue;
    try {
      await withLock(dir, m[1], async () => {
        if (readRecord(dir, m[1])) return;
        writeRecord(dir, { schema: 1, site: m[1], edge: 'cloudflare', db: { engine: m[3] === 'wp' ? 'sqlite' : 'mysql' }, credentials: {} });
      });
    } catch (e) { if (!(e instanceof SiteError && e.kind === 'locked')) throw e; }
  }
}

// `pagefeather db create|attach <provider>`. deps.onboard runs the provider code (bin/shell.mjs owns its provider gate).
export async function dbMain(argv, env, io, deps) {
  return machine('db', argv, env, io, async (cio, ctx) => {
    const { shell, verb, provider, rest } = parseDb(argv);
    ctx.command = `db ${verb} ${provider}`;
    if (shell.preflight && !['planetscale', 'azure'].includes(provider)) fail('unsupported', `db ${verb} ${provider} has no read-only check. Nothing was run.`);
    return deps.onboard([provider, ...rest, ...(shell.preflight ? ['--check'] : [])], env, cio);
  });
}

// `pagefeather edge setup|teardown --edge <edge>`
export async function edgeMain(argv, env, io, { load = loadEdge } = {}) {
  return machine('edge', argv, env, io, async (cio, ctx) => {
    const { shell, verb, rest } = parseEdge(argv);
    ctx.command = `edge ${verb}`;
    if (shell.profile !== undefined) fail('unsupported', `edge ${verb} does not use a browser session; --profile is not accepted. Nothing was run.`);
    const { command, argv: legacy } = toLegacyEdge({ edge: shell.edge, verb, shell, rest });
    if (shell.preflight && shell.edge !== 'cloudflare-wfp') fail('unsupported', `--preflight reads the Cloudflare account; ${shell.edge} has no preflight. Nothing was run.`);
    const cenv = shell.edge === 'cloudflare-wfp' ? cloudflareEnv(env, shell, ctx) : env;
    if (shell.preflight) return (await import('./preflight-command.mjs')).main(['wfp', ...legacy], cenv, { ...cio, summary: true });
    return (await load(command))(legacy, cenv, cio);
  });
}
