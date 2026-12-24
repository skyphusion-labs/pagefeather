// Test code for site-add-client.mjs (#4332), run by node. The token is in PF_CLIENT_TOKEN.
//   node site-add-resources.mjs answers <account> <site> <wait in ms>
//   node site-add-resources.mjs cleanup <resources.json> <control bucket>
//
// cleanup deletes only what resources.json names with an exact identity: a Worker or a KV
// namespace by its id, a bucket by its name AND its creation date. A name with no such
// identity is read and reported, never deleted. The control is a bucket that the run did
// not make: it must be there before the first delete and after the last one.
import { readFileSync } from 'node:fs';
import { cfFetch } from '../../deploy/provision/cf.mjs';
import { deleteR2Bucket } from '../../deploy/provision/ops.mjs';

const token = process.env.PF_CLIENT_TOKEN;
const sleep = ms => new Promise(done => setTimeout(done, ms));

async function read(account, path) {
  try { return await cfFetch(token, 'GET', `/accounts/${account}${path}`); }
  catch { return { status: 0, ok: false, result: null }; }
}

// The front page and the login page of a new host name can be late. Statuses only.
async function answers(account, site, wait) {
  const subdomain = (await read(account, '/workers/subdomain')).result?.subdomain;
  if (!subdomain) return { line: { subdomain: 'not read' }, good: false };
  const end = Date.now() + wait, line = {};
  for (const [name, path] of [['front', '/'], ['login', '/wp-login.php']]) {
    for (;;) {
      try {
        const response = await fetch(`https://${site}.${subdomain}.workers.dev${path}`, { redirect: 'manual' });
        await response.body?.cancel();
        line[name] = response.status;
      } catch { line[name] = 'no answer'; }
      if (line[name] === 200 || Date.now() >= end) break;
      await sleep(Math.min(5000, wait / 10));
    }
  }
  return { line, good: line.front === 200 && line.login === 200 };
}

const ORDER = ['worker', 'probe', 'kv', 'bucket'];
const pathOf = ({ kind, name, id }) => ({
  worker: `/workers/workers/${id ?? name}`, kv: `/storage/kv/namespaces/${id}`,
  probe: `/workers/scripts/${name}/settings`, bucket: `/r2/buckets/${name}`,
})[kind];

async function gone(item) {
  for (let tries = 0; tries < 30; tries++) {
    if ((await read(item.account, pathOf(item))).status === 404) return true;
    await sleep(2000);
  }
  return false;
}

async function remove(item) {
  const identity = item.kind === 'bucket' ? item.created : item.id;
  const now = identity === undefined && item.kind === 'kv' ? { status: 0 } : await read(item.account, pathOf(item));
  if (identity === undefined) {
    const there = now.status === 404 ? 'not there' : now.ok ? 'there' : 'not read';
    return { result: 'no recorded id, not deleted, ' + there, good: now.status === 404 };
  }
  if (now.status === 404) return { result: 'not there', good: true };
  if (!now.ok) return { result: 'not read, not deleted', good: false };
  const same = item.kind === 'bucket' ? now.result?.creation_date === item.created
    : (item.kind === 'kv' ? now.result?.title : now.result?.name) === item.name;
  if (!same) return { result: 'not the recorded resource, not deleted', good: false };
  try {
    if (item.kind === 'bucket') await deleteR2Bucket({ token, acct: item.account }, item.name);
    else await cfFetch(token, 'DELETE', `/accounts/${item.account}${pathOf(item)}`);
  } catch { /* The read back decides. */ }
  return await gone(item) ? { result: 'deleted, read back as gone', good: true }
    : { result: 'delete sent, still there', good: false };
}

async function cleanup(file, control) {
  if (!control) return { lines: ['give a control bucket, so nothing was deleted'], good: false };
  const { resources } = JSON.parse(readFileSync(file, 'utf8'));
  const accounts = [...new Set(resources.map(item => item.account))];
  if (!resources.length) return { lines: ['nothing is recorded, so nothing was read or deleted'], good: true };
  if (resources.some(item => item.name === control)) return { lines: ['the control is a resource of the run'], good: false };
  const held = async () => {
    for (const account of accounts) {
      const found = await read(account, `/r2/buckets/${control}`);
      if (!found.ok || found.result?.name !== control) return false;
    }
    return true;
  };
  if (!await held()) return { lines: ['the control bucket is not there, so nothing was deleted'], good: false };
  const lines = [];
  let good = true;
  for (const item of [...resources].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))) {
    const done = await remove(item);
    good &&= done.good;
    lines.push(`${item.kind} ${item.name}: ${done.result}`);
  }
  const after = await held();
  lines.push('control bucket ' + control + ': ' + (after ? 'still there' : 'NOT read, so no read back counts'));
  return { lines, good: good && after };
}

const [verb, ...args] = process.argv.slice(2);
if (verb === 'answers') {
  const { line, good } = await answers(args[0], args[1], Number(args[2]));
  console.log(JSON.stringify(line));
  process.exitCode = good ? 0 : 1;
} else if (verb === 'cleanup') {
  const { lines, good } = await cleanup(args[0], args[1]);
  console.log(JSON.stringify(lines));
  process.exitCode = good ? 0 : 1;
} else throw new Error('Unknown verb');
