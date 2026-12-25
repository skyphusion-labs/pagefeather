// The upgrade part of the end-to-end run (e2e.mjs, #3866): the run installs from one npm package, and
// then upgrades to a package whose service bundles have other digests (N14, N15).
//
// The two packages: the first is "npm pack" of this checkout. The second is a copy of its source with one
// changed reply of the health route, built with the same bundler, with its own manifest. So the digest
// check of N14 stays as it is: each package is checked against the manifest that is inside it. Its
// installer also prints one line more, so the run shows which installer code did the upgrade.
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION } from '../../management/schema.mjs';
import { providerFor } from '../../management/install/command.mjs';
import { sha256 } from '../../management/bundle/verify.mjs';
import { copyPackage } from '../package/lib.mjs';

export const UPGRADE = 'upgrade to a package with other bundle digests: the served code changes';
export const KEPT = 'after the upgrade: the secrets, the store id, the host name and the history are the same';
export const PASSKEY_AFTER = 'after the upgrade: the old passkey confirms a change';
export const REPEAT = 'a repeated upgrade changes nothing';
export const SEEDED_UPGRADE = 'seeded failure: an upgrade that rotates a secret is reported red';
export const UPGRADE_STEPS = Object.freeze([UPGRADE, KEPT, PASSKEY_AFTER, REPEAT, SEEDED_UPGRADE]);
// What the health route of the second package says more than the route of the first.
export const MARKER = 'upgrade-test';
// What "upgrade" of the second package prints more than the first.
export const INSTALLER_LINE = 'installer: ' + MARKER;

const root = fileURLToPath(new URL('../../', import.meta.url));
const manifestOf = folder => JSON.parse(readFileSync(folder + '/management/bundle/manifest.json', 'utf8')).hosts;
const must = (condition, label) => { if (!condition) throw new Error(label); };
const same = (actual, wanted, label) => must(JSON.stringify(actual) === JSON.stringify(wanted), label);

// The variables that a child of this file can get. All others stay here, the provider key above all.
const childEnv = () => Object.fromEntries(['PATH', 'HOME', 'DENO_DIR', 'npm_config_cache']
  .map(name => [name, Deno.env.get(name)]).filter(([, value]) => value !== undefined));

// env is required: the child gets these variables and no other.
function call(command, args, cwd, env) {
  if (!env) throw new TypeError('a child needs its list of variables');
  const done = new Deno.Command(command, { args, cwd, env, clearEnv: true, stdout: 'piped', stderr: 'piped' }).outputSync();
  const text = bytes => new TextDecoder().decode(bytes);
  if (!done.success) throw new Error(`${command} ${args[0]} failed: ${text(done.stderr).slice(0, 2000)}`);
  return text(done.stdout);
}
const pack = (folder, into) => into + '/' + JSON.parse(call('npm',
  ['pack', '--json', '--ignore-scripts', '--pack-destination', into], folder, childEnv()))[0].filename;

// into: an empty folder of the caller. It returns the two tarballs and the pinned digests of each.
export function buildPackages(into, { deno = Deno.execPath() } = {}) {
  const from = pack(root, into);
  const stage = into + '/stage';
  copyPackage(root, stage);
  // The build needs its own files, which the package does not hold.
  cpSync(root + 'management', stage + '/management', { recursive: true });
  const service = stage + '/management/http.mjs', health = "{ version: '1', status: 'ok' }";
  const source = readFileSync(service, 'utf8');
  must(source.split(health).length === 2, 'the health reply is not once in http.mjs, so no second package was made');
  writeFileSync(service, source.replace(health, `{ version: '1', status: 'ok', build: '${MARKER}' }`));
  const installer = stage + '/management/install/command.mjs', printer = '  const out = line => io.out(line);\n';
  const command = readFileSync(installer, 'utf8');
  must(command.split(printer).length === 2, 'the output line is not once in command.mjs, so no second package was made');
  writeFileSync(installer, command.replace(printer, `${printer}  if (verb === 'upgrade') out('${INSTALLER_LINE}');\n`));
  const about = JSON.parse(readFileSync(stage + '/package.json', 'utf8'));
  writeFileSync(stage + '/package.json', JSON.stringify({ ...about, version: about.version + '-upgrade.0' }, null, 2) + '\n');
  call(deno, ['run', '-A', 'management/bundle/build.mjs'], stage, childEnv());
  const digests = { from: manifestOf(root), to: manifestOf(stage) };
  for (const host of Object.keys(digests.from)) {
    must(digests.from[host]['service.mjs'] !== digests.to[host]['service.mjs'], `the ${host} bundle did not change`);
  }
  return { from, to: pack(stage, into), digests };
}

// As a person with no pagefeather on the machine does it: an empty home, an empty npm cache, no network.
// A second call on the same prefix replaces the package, as an npm upgrade does.
export function installPackage(tarball, { prefix, home, cache }) {
  call('npm', ['install', '--prefix', prefix, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', tarball], home,
    { PATH: Deno.env.get('PATH'), HOME: home, npm_config_cache: cache });
  return prefix + '/node_modules/pagefeather';
}

// run: the helpers of e2e.mjs. The service is installed from the first package and takes writes.
export async function upgradeSteps(run, { owner }) {
  const { provider, hosted, simulated, packages, step, needed, manage, send, want, base, submit, queued, stateOf,
    rotate, decide, settle, restart, stop, upgradePackage, record, credential, storeStatus, holds, env, extra,
    fetchImpl } = run;
  const site = 'main';
  const own = ['--tenant', 'e2e', '--site', site];

  // The digest of the code that the provider holds, read with the provider API.
  const served = async () => sha256((await providerFor({ provider }, env, { ...extra, fetchImpl })
    .deployed(record()))['service.mjs']);
  // What the running service says of itself. Only the second package says the marker.
  const marker = async () => {
    const reply = await send('/api/v1/health');
    want(reply, 200, 'health');
    return reply.json.build ?? null;
  };
  async function change(token) {
    const id = await queued(site, token, 'upgrade-' + crypto.randomUUID());
    want(await decide(owner, site, id), 200, 'confirm with the passkey');
    must(await stateOf(site, token, id) === 'completed', 'the change is not completed');
    return id;
  }
  async function pair() {
    const found = /audit: count (\d+), full (\S+)/.exec(await manage(['status']));
    must(found && found[2] !== 'none', '"status" shows no audit pair');
    return { count: found[1], full: found[2] };
  }

  let token, held;
  async function take() {
    const kept = record();
    const operation = await send(`${base(site)}/operations/${held}`, { token });
    want(operation, 200, 'read of the completed change');
    return {
      record: { name: kept.name, account: kept.account, origin: kept.origin, hostAccepted: kept.hostAccepted,
        storeId: kept.storeId, generation: kept.generation, storePath: kept.storePath,
        ids: Object.entries(kept.steps ?? {}).map(([kind, item]) => [kind, item.id]) },
      change: operation.json,
      list: await manage(['list', ...own]),
      audit: await pair(),
      sent: credential.sent,
      credential: credential.token,
      settings: provider === 'cloudflare' ? await holds().then(({ bindings, route, compatibility }) =>
        ({ bindings, route, compatibility })) : null,
    };
  }
  // The secrets first, so that a rotated one is named as that.
  async function unchanged(before) {
    same(credential.sent, before.sent, 'a secret changed: a store token was sent to the service');
    same(credential.token, before.credential, 'a secret changed: the store token is another one');
    const old = await send(`${base(site)}/operations/${held}`, { token });
    must(old.status === 200, `a secret changed: the bearer token from before answers ${old.status}`);
    if (credential.token) same(await storeStatus(), 200, 'a secret changed: the store refuses its service token');
    // Before the other reads of "status": it exits 3 when a row has changed.
    const kept = await manage(['status', '--audit-count', before.audit.count, '--audit-full', before.audit.full],
      { allow: [0, 3] });
    must(kept.includes(`the first ${before.audit.count} rows are the rows of the kept pair`), 'the history changed');
    const after = await take();
    same(after.record, before.record, 'the store id, the host name or a resource id changed');
    same(after.settings, before.settings, 'the settings of the service changed');
    same(after.change, before.change, 'the completed change is not as it was');
    same(after.list, before.list, 'the enrollment, a grant, a passkey or a token is not as it was');
    return after;
  }
  // "upgrade", with the local service stopped, as its operator does it.
  async function upgrade(flags = []) {
    if (!hosted) await stop();
    const text = await manage(['upgrade', ...flags]);
    if (hosted) await settle();
    else await restart();
    return text;
  }

  let before;
  await needed(UPGRADE, async () => {
    token = (await rotate('dev')).token;
    held = await change(token);
    same(await marker(), null, 'the first package already says the marker');
    if (hosted) same(await served(), packages.digests.from[provider]['service.mjs'],
      'the served code is not the bundle of the first package');
    before = await take();
    if (!hosted) await stop();
    upgradePackage();
    // The flag is needed only if the first package has an older store version.
    const printed = await manage(['upgrade', '--confirm-store-version', String(SCHEMA_VERSION)]);
    if (hosted) {
      await settle();
      same(await served(), packages.digests.to[provider]['service.mjs'],
        'the served code is not the bundle of the second package');
      must(record().release.digest === packages.digests.to[provider]['service.mjs'], 'the record names another digest');
    } else await restart();
    // The simulated provider runs the host code of this checkout, so its health reply proves nothing.
    if (!simulated) same(await marker(), MARKER, 'the running service is not the one of the second package');
    must(printed.split('\n').includes(INSTALLER_LINE), 'the upgrade was not run by the installer of the second package');
    return { note: hosted ? 'the provider holds the bundle of the second package' : 'the local service runs the second package' };
  });
  await step(KEPT, async () => { await unchanged(before); });
  await step(PASSKEY_AFTER, async () => { await change(token); });
  await step(REPEAT, async () => {
    const first = await take(), digest = hosted ? await served() : null, whole = record();
    await upgrade();
    await unchanged(first);
    same(record(), whole, 'the record changed');
    if (hosted) same(await served(), digest, 'the served code changed');
  });
  // The check of KEPT must be red after an upgrade that rotates a secret. Only Bunny has a secret of the
  // service; on the other hosts the bearer token is rotated with the upgrade.
  await step(SEEDED_UPGRADE, async () => {
    const first = await take();
    if (provider === 'bunny') await upgrade(['--rotate-store-credential']);
    else {
      await upgrade();
      const id = /^token (\S+): dev, not revoked/m.exec(first.list)?.[1];
      must(id, 'the live token of dev is not in the list');
      await rotate('dev', id);
    }
    const why = await unchanged(first).then(() => null, error => error.message);
    must(why?.startsWith('a secret changed'), 'the seeded failure was not reported');
    return { note: 'reported red: ' + why };
  });
}
