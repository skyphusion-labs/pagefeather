// `pagefeather site`, `db` and `edge` (pagefeather#3157; design docs/engineering/cli-unification.md 3). The grammar and the
// translation to each edge's own argv are in grammar.mjs (pure); the record and the lock are in site-state.mjs. This file does
// the effects, in one order: parse, name the edge, check the credential, lock, run, write the record, print the envelope.
//
// The machine contract (pagefeather#3203): with --json stdout holds ONE object {schema:1, ok, code, command, site, result,
// error:{kind,message}} and every human line goes to stderr; without a TTY nothing prompts; a credential comes from the
// environment, a mode 600 file or a profile; --state names the state dir; a site lock refuses with exit 2 kind "locked".
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { scrubError, scrubText } from './scrub.mjs';
import {
  DEFAULT_STATE, SiteError, checkSiteName, fail, kindOfExit, listRecords, readRecord, removeRecord, stateDirOf, withLock, writeRecord,
} from './site-state.mjs';
import {
  DEFAULT_DB, DEFAULT_EDGE, RUN_DIR_EDGES, WRITE_VERBS, parseDb, parseEdge, parseSite, toLegacy, toLegacyEdge,
} from './grammar.mjs';

const exitOf = (v) => (v === undefined || v === 0 ? 0 : Number.isInteger(v) && v >= 1 && v <= 255 ? v : 1);
const CLOUDFLARE_EDGES = ['cloudflare', 'cloudflare-wfp'];
const FILE_FLAGS = { '--bunny-key-file': 'bunny', '--qstash-token-file': 'qstash', '--azion-token-file': 'azion', '--gcore-token-file': 'gcore' };

// Run `body(io, ctx)` and print the envelope when --json is set. Without --json an error is rethrown to the shell's one catch.
export async function machine(command, argv, env, io, body) {
  const json = argv.includes('--json');
  const lines = [];
  const ctx = { site: null };
  // Every line goes through the scrub with the EFFECTIVE env (ctx.env): a token read from --cloudflare-token-file is in it.
  const eff = () => ctx.env ?? env;
  const cio = { out: (m) => (json ? lines.push(scrubText(String(m), eff())) : io.out(scrubText(String(m), eff()))), err: (m) => io.err(scrubText(String(m), eff())) };
  let code;
  let error = null;
  try {
    code = exitOf(await body(cio, ctx));
    if (code !== 0) error = { kind: kindOfExit(code), message: `the command ended with exit code ${code}` };
  } catch (e) {
    if (!json) { // the shell scrubs with the caller env; the effective env (a token read from a file) is scrubbed here
      if (e instanceof Error) { try { e.message = scrubText(String(e.message), eff()); } catch { /* a read-only message */ } }
      throw e;
    }
    code = exitOf(e?.exitCode);
    const message = scrubError(e, eff());
    error = { kind: e instanceof SiteError ? e.kind : /Create a Cloudflare API token|No usable Cloudflare browser session/.test(message) ? 'auth' : kindOfExit(code), message };
    io.err(`error: ${error.message}`);
  }
  if (json) io.out(JSON.stringify({ schema: 1, ok: code === 0, code, command: ctx.command ?? command, site: ctx.site, result: { output: lines }, error }));
  return code;
}

// The Cloudflare credential: the environment, or a mode 600 file, or a profile (the edge refuses when none is set). One source only.
function cloudflareEnv(env, shell, ctx) {
  const out = { ...env };
  if (shell.tokenFile !== undefined) {
    if (env.CLOUDFLARE_API_TOKEN) fail('usage', 'CLOUDFLARE_API_TOKEN is set and --cloudflare-token-file is given. Use one credential source. Nothing was run.');
    if (shell.profile !== undefined) fail('usage', '--profile and --cloudflare-token-file are both given. Use one credential source. Nothing was run.');
    const path = resolve(shell.tokenFile);
    let st;
    try { st = statSync(path); } catch { fail('auth', `The token file ${path} cannot be read. Nothing was run.`); }
    if (!st.isFile() || (st.mode & 0o077) !== 0) fail('auth', `The token file ${path} must be a regular file with mode 600. Nothing was run.`);
    out.CLOUDFLARE_API_TOKEN = readFileSync(path, 'utf8').trim();
  }
  ctx.env = out;
  return out; // a missing credential is refused by the edge, at the place and with the text it always had; machine() names it kind "auth\"
}

const refsOf = (edge, shell, rest, env) => {
  const refs = {};
  if (CLOUDFLARE_EDGES.includes(edge) || edge === 'azion') {
    if (shell.tokenFile !== undefined) refs.cloudflare = `file:${resolve(shell.tokenFile)}`;
    else if (shell.profile !== undefined) refs.cloudflare = `profile:${shell.profile}`;
    else if (env.CLOUDFLARE_API_TOKEN) refs.cloudflare = 'env:CLOUDFLARE_API_TOKEN';
  }
  for (let i = 0; i < rest.length - 1; i++) if (Object.hasOwn(FILE_FLAGS, rest[i])) refs[FILE_FLAGS[rest[i]]] = `file:${resolve(rest[i + 1])}`;
  if (edge === 'wasmer' && env.WASMER_TOKEN) refs.wasmer = 'env:WASMER_TOKEN';
  return refs;
};

const loadEdge = async (command) => {
  switch (command) {
    case 'cloudflare': return (argv, env, io) => import('./cloudflare-edges.mjs').then((m) => m.runCloudflare(argv, env, io));
    case 'cloudflare-wfp': return (argv, env, io) => import('./cloudflare-edges.mjs').then((m) => m.runCloudflareWfp(argv, env, io));
    case 'bunny-jobs': return (argv, env, io) => import('./bunny-jobs.mjs').then((m) => m.main(argv, env, io));
    default: {
      const adapter = (await import(`../${command}/cli.mjs`)).default;
      return (argv, env, io) => import('./edge-adapter.mjs').then((m) => m.runEdge(adapter, argv, env, io));
    }
  }
};

// `pagefeather site <verb> ...`
export async function siteMain(argv, env, io, { load = loadEdge } = {}) {
  return machine(`site ${argv.find((a) => !a.startsWith('-')) ?? ''}`.trim(), argv, env, io, async (cio, ctx) => {
    const p = parseSite(argv);
    const { shell, verb, sub, site } = p;
    ctx.command = `site ${verb}${sub ? ` ${sub}` : ''}`;
    ctx.site = site ?? null;
    if (site) checkSiteName(site);
    const recDir = (e) => (RUN_DIR_EDGES.includes(e) ? stateDirOf(undefined) : stateDirOf(shell.state));
    let edge = shell.edge;
    let rec = null;
    if (site) {
      rec = edge ? readRecord(recDir(edge), site) : (readRecord(stateDirOf(shell.state), site) ?? (shell.state ? readRecord(stateDirOf(undefined), site) : null));
      if (rec && edge && rec.edge !== edge) fail('refused', `${site} is a ${rec.edge} site (its record says so), not ${edge}. Nothing was run.`);
      if (rec?.runDir && shell.state !== undefined && resolve(shell.state) !== rec.runDir) fail('refused', `${site} has its run directory recorded as ${rec.runDir}; --state names ${resolve(shell.state)}. Nothing was run.`);
      edge ??= rec?.edge;
    }
    edge ??= DEFAULT_EDGE;
    const dir = recDir(edge);
    if (verb === 'list' && !CLOUDFLARE_EDGES.includes(edge)) {
      for (const r of listRecords(dir).filter((x) => x.edge === edge)) cio.out(`${r.site}\t${r.db?.engine ?? '?'}`);
      return 0;
    }
    const runDir = RUN_DIR_EDGES.includes(edge) ? resolve(shell.state ?? rec?.runDir ?? join(DEFAULT_STATE, 'run', site ?? '')) : undefined;
    if (shell.tokenFile !== undefined && edge !== 'azion' && !CLOUDFLARE_EDGES.includes(edge)) fail('usage', `--cloudflare-token-file is not a ${edge} flag. Nothing was run.`);
    if (shell.profile !== undefined && edge !== 'cloudflare') fail('unsupported', `--profile (a browser session) works with --edge cloudflare list and add. Nothing was run.`);
    let { command, argv: legacy } = toLegacy({ edge, verb, sub, site, shell, rest: p.rest }, runDir);
    if (edge === 'azion' && shell.tokenFile !== undefined) legacy = [...legacy, '--cloudflare-token-file', shell.tokenFile];
    const cenv = CLOUDFLARE_EDGES.includes(edge) ? cloudflareEnv(env, shell, ctx) : env;
    if (shell.preflight && !CLOUDFLARE_EDGES.includes(edge)) fail('unsupported', `--preflight reads the Cloudflare account; ${edge} has no preflight. Nothing was run.`);
    const exec = async () => {
      let code;
      if (shell.preflight) {
        const pre = await import('./preflight-command.mjs');
        code = await pre.main([edge === 'cloudflare' ? 'worker' : 'wfp', ...legacy], cenv, cio);
      } else {
        const runner = await load(command);
        const lines = [];
        const rio = verb === 'list' && edge === 'cloudflare' ? { ...cio, out: (m) => { lines.push(String(m)); cio.out(m); } } : cio;
        code = exitOf(await runner(shell.profile !== undefined ? ['--profile', shell.profile, ...legacy] : legacy, cenv, rio));
        if (code === 0 && verb === 'list' && edge === 'cloudflare') rebuild(dir, lines);
      }
      code = exitOf(code);
      if (shell.preflight || !site) return code;
      if (verb === 'add' && (code === 0 || code === 3)) {
        const db = shell.db ?? DEFAULT_DB;
        writeRecord(dir, {
          schema: 1, site, edge,
          db: db === 'sqlite' ? { engine: 'sqlite' } : { engine: 'mysql', mode: shell.attach !== undefined ? 'attach' : 'create', ref: shell.attach !== undefined && RUN_DIR_EDGES.includes(edge) ? resolve(shell.attach) : (shell.attach ?? shell.create) },
          ...(runDir ? { runDir } : {}),
          credentials: refsOf(edge, shell, p.rest, cenv),
        });
      } else if (verb === 'remove' && code === 0) removeRecord(dir, site);
      return code;
    };
    return WRITE_VERBS.includes(verb) && site && !shell.preflight ? withLock(dir, site, exec) : exec();
  });
}

// `site list` on a Cloudflare account: a missing record is made from the account, an existing one is never touched.
function rebuild(dir, lines) {
  for (const line of lines) {
    const m = /^([a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?)\t(wp|a)$/.exec(line);
    if (!m || readRecord(dir, m[1])) continue;
    writeRecord(dir, { schema: 1, site: m[1], edge: 'cloudflare', db: { engine: m[3] === 'wp' ? 'sqlite' : 'mysql' }, credentials: {} });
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
    if (shell.preflight) return (await import('./preflight-command.mjs')).main(['wfp', ...legacy], cenv, cio);
    return (await load(command))(legacy, cenv, cio);
  });
}
