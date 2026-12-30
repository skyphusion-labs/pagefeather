// Provisioning core, the idempotent operations (#154). Each op is a pure
// Cloudflare API call built on cf.mjs, safe to re-run for the same site, and
// callable identically from a node CLI or from inside a provisioning Worker.
// A ctx is { acct, token, fetchImpl? }.
import {
  cfFetch, sha256Hex, opError, assetContentHash, bytesToBase64,
  R2_ITEM_READ, R2_ITEM_WRITE, r2BucketResource,
} from './cf.mjs';
import { staticContentType } from './static-paths.mjs';

export { assetContentHash };

// 1. R2 bucket. Create one; an already-existing bucket is success (idempotent).
export async function createR2Bucket(ctx, name) {
  const r = await cfFetch(ctx.token, 'POST', `/accounts/${ctx.acct}/r2/buckets`,
    { body: { name }, fetchImpl: ctx.fetchImpl, idempotent: true }); // #2078: marked, an existing bucket (10004 or 409) is success below
  if (r.ok) return { name, created: true };
  // 10004 = bucket already exists; a 409 is the same case.
  // #1481: 10073 is also a 409 but means the NAME was deleted less than 60 s ago and cannot be re-created yet (measured
  // 2026-11-28: "same-name recreation is blocked until <time>"). It is not "exists": swallowing it left no bucket, and the
  // script upload then failed with 10085. Throw it, with the unblock time in the message.
  if (r.errors.some((e) => e.code === 10073)) throw opError('createR2Bucket', name, r);
  if (r.status === 409 || r.errors.some((e) => e.code === 10004)) return { name, created: false, existed: true };
  throw opError('createR2Bucket', name, r);
}

// 2. A scoped R2 token for Litestream: read + write on EXACTLY one bucket.
// Returns the S3 cred pair. accessKeyId is the token id; secretAccessKey is
// SHA-256(token value) with no trailing newline (cf.sha256Hex enforces it, the
// #154 finding). Minting is not idempotent (each call makes a new token), so a
// re-provision reuses the registry's stored id or rotates deliberately.
export async function mintScopedR2Token(ctx, { name, bucket }) {
  // Idempotent by NAME (#182 hardening, grok residual 4). A retry after a
  // created-but-uncommitted mint would otherwise leave a zombie token not in the
  // registry. If a token with this name already exists, ROLL its value (same id,
  // no zombie) and reuse it; else create one. The secret value is returned only
  // by the create or the roll, so a roll is how we recover a usable value.
  const existingId = await findTokenIdByName(ctx, name);
  if (existingId) {
    const roll = await cfFetch(ctx.token, 'PUT', `/accounts/${ctx.acct}/tokens/${existingId}/value`,
      { fetchImpl: ctx.fetchImpl });
    const value = roll.result && (typeof roll.result === 'string' ? roll.result : roll.result.value);
    if (!roll.ok || !value) throw opError('mintScopedR2Token roll', name, roll);
    return { tokenId: existingId, accessKeyId: existingId, secretAccessKey: await sha256Hex(value) };
  }
  const body = {
    name,
    policies: [{
      effect: 'allow',
      permission_groups: [{ id: R2_ITEM_READ }, { id: R2_ITEM_WRITE }],
      resources: { [r2BucketResource(ctx.acct, bucket)]: '*' },
    }],
  };
  const r = await cfFetch(ctx.token, 'POST', `/accounts/${ctx.acct}/tokens`,
    { body, fetchImpl: ctx.fetchImpl });
  if (!r.ok || !r.result || !r.result.value) throw opError('mintScopedR2Token', name, r);
  return {
    tokenId: r.result.id,
    accessKeyId: r.result.id,
    secretAccessKey: await sha256Hex(r.result.value),
  };
}

// List account tokens and find one by EXACT name; null if none, or if listing is
// not permitted (the caller then falls through to create, no worse than before).
async function findTokenIdByName(ctx, name) {
  const r = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/tokens`, { fetchImpl: ctx.fetchImpl });
  if (!r.ok) return null;
  const list = Array.isArray(r.result) ? r.result : [];
  const found = list.find((t) => t && t.name === name);
  return found ? found.id : null;
}

// Does a script already exist? (#182 hardening, grok residual 2.) 200 = present,
// 404 = absent. Used to REFUSE a deploy that would clobber a script NOT in our
// registry: idempotency protects a hostname already in the KV map, but a name can
// still collide with a foreign namespace script (site-<name>) or a foreign
// standalone Worker (/workers/scripts/c1-<name>). Conservative: a 200 is "exists"
// and any non-404 non-200 throws, so we never clobber on uncertainty.
export async function scriptExists(ctx, { name, ns }) {
  const path = ns
    ? `/accounts/${ctx.acct}/workers/dispatch/namespaces/${ns}/scripts/${name}`
    : `/accounts/${ctx.acct}/workers/scripts/${name}`;
  const r = await cfFetch(ctx.token, 'GET', path, { fetchImpl: ctx.fetchImpl });
  if (r.status === 404) return false;
  // A dispatch-namespace GET returns 200 with result.script === null for a
  // script that does NOT exist (a "ghost", #158). Treat that as absent, or every
  // fresh name false-positives the anti-clobber and no site can be provisioned.
  if (r.ok) {
    if (ns && r.result && r.result.script === null) return false;
    return true;
  }
  throw opError('scriptExists', name, r);
}

// #782: the bindings of a namespace user Worker, read back the way deploy/wfp does
// (bindings.py GET .../scripts/site-<name>/bindings). Null when the script is absent.
// A non-list answer throws: an update must not upload when it cannot see what to keep.
export async function namespaceScriptBindings(ctx, { ns, name }) {
  const r = await cfFetch(ctx.token, 'GET',
    `/accounts/${ctx.acct}/workers/dispatch/namespaces/${ns}/scripts/${name}/bindings`,
    { fetchImpl: ctx.fetchImpl });
  if (r.status === 404) return null;
  if (!r.ok || !Array.isArray(r.result)) throw opError('namespaceScriptBindings', name, r);
  return r.result;
}

// #782: compatibility_date and compatibility_flags of a dispatch-namespace script.
// Script details (the metadata), not GET .../settings: a settings read can answer
// an older version (#1063). The registry entry recorded at add does not store
// these fields.
// GET /accounts/{account_id}/workers/dispatch/namespaces/{ns}/scripts/{name}
// https://developers.cloudflare.com/api/resources/workers_for_platforms/subresources/dispatch/subresources/namespaces/subresources/scripts/methods/get/
// Fields: result.script.compatibility_date and result.script.compatibility_flags.
// Null when the script is absent (404, or the ghost result.script === null).
export async function namespaceScriptCompat(ctx, { ns, name }) {
  const r = await cfFetch(ctx.token, 'GET',
    `/accounts/${ctx.acct}/workers/dispatch/namespaces/${ns}/scripts/${name}`,
    { fetchImpl: ctx.fetchImpl });
  if (r.status === 404) return null;
  if (!r.ok) throw opError('namespaceScriptCompat', name, r);
  const script = r.result && r.result.script;
  if (!script || typeof script !== 'object') return null;
  return {
    compatibilityDate: script.compatibility_date,
    compatibilityFlags: script.compatibility_flags,
  };
}

// 3. A Worker secret. Namespace script when ns is set, else a standalone Worker.
// PUT replaces, so it is idempotent.
export async function putSecret(ctx, { script, ns, name, text }) {
  const base = ns
    ? `/accounts/${ctx.acct}/workers/dispatch/namespaces/${ns}/scripts/${script}`
    : `/accounts/${ctx.acct}/workers/scripts/${script}`;
  const r = await cfFetch(ctx.token, 'PUT', `${base}/secrets`,
    { body: { name, text, type: 'secret_text' }, fetchImpl: ctx.fetchImpl });
  if (!r.ok) throw opError('putSecret', name, r);
  return { name };
}

// 4. The KV site-map entry (hostname -> { script, kind, ... }). The value is
// sent verbatim as the KV value (not JSON-wrapped by the API); PUT replaces, so
// it is idempotent.
export async function writeKVMapEntry(ctx, { kvId, key, value }) {
  const r = await cfFetch(ctx.token, 'PUT',
    `/accounts/${ctx.acct}/storage/kv/namespaces/${kvId}/values/${encodeURIComponent(key)}`,
    { body: JSON.stringify(value), headers: { 'content-type': 'text/plain' }, fetchImpl: ctx.fetchImpl });
  if (!r.ok) throw opError('writeKVMapEntry', key, r);
  return { key };
}

// The remote packs (#1036), on a dispatch-namespace script. Session, then one POST per bucket,
// then the completion jwt for the script upload. files: [{ path, bytes, hash? }]. path is /_pf/... (a pack) or a path
// static-paths.mjs allows (a WordPress static file, pagefeather#4489), which is served with its own content type.
// An empty bucket list means Cloudflare already has every file: the session jwt is the completion token.
// https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/static-assets/
// (read 2026-11-20).
// ns unset: the assets session is on the account script path (a standalone Worker, `worker add --kind a`, #2280).
export async function uploadDispatchAssets(ctx, { ns, name, files, runWorkerFirst = ['/_pf/*'], publicFiles = false, headers }) {
  if (!files || !files.length) throw new Error('uploadDispatchAssets: no files');
  const manifest = {};
  const ready = [];
  for (const f of files) {
    const pack = typeof f?.path === 'string' && f.path.startsWith('/_pf/') && !f.path.includes('..');
    const type = pack ? 'application/octet-stream' : staticContentType(f?.path);
    if (!type || Object.hasOwn(manifest, f.path)) {
      throw new Error(`uploadDispatchAssets: bad path ${f && f.path}`);
    }
    const hash = await assetContentHash(f.bytes, f.path);
    if (f.hash && f.hash !== hash) throw new Error(`uploadDispatchAssets: ${f.path} hash does not match its bytes`);
    manifest[f.path] = { hash, size: f.bytes.byteLength };
    ready.push({ path: f.path, bytes: f.bytes, hash, type });
  }
  // pagefeather#4489: a pack is read by the Worker only. A list that leaves /_pf/ out would make it public.
  if (Array.isArray(runWorkerFirst) && !runWorkerFirst.includes('/_pf/*') && ready.some((f) => f.path.startsWith('/_pf/'))) {
    throw new Error('uploadDispatchAssets: runWorkerFirst does not hold /_pf/*');
  }
  const session = await cfFetch(ctx.token, 'POST',
    `${ns ? `/accounts/${ctx.acct}/workers/dispatch/namespaces/${ns}/scripts/${name}` : `/accounts/${ctx.acct}/workers/scripts/${name}`}/assets-upload-session`,
    { body: { manifest }, fetchImpl: ctx.fetchImpl, idempotent: true }); // #2078: marked, the same manifest opens the same session
  if (!session.ok || !session.result || !session.result.jwt) throw opError('uploadDispatchAssets session', name, session);
  let jwt = session.result.jwt;
  const byHash = new Map(ready.map((f) => [f.hash, f]));
  for (const bucket of session.result.buckets || []) {
    const form = new FormData();
    for (const hash of bucket) {
      const f = byHash.get(hash);
      if (!f) throw new Error(`uploadDispatchAssets: bucket hash ${hash} is not in the manifest`);
      form.append(hash, new Blob([bytesToBase64(f.bytes)], { type: f.type }));
    }
    const up = await cfFetch(jwt, 'POST', `/accounts/${ctx.acct}/workers/assets/upload?base64=true`,
      { body: form, fetchImpl: ctx.fetchImpl, idempotent: true }); // #2078: marked, assets are stored by content hash
    if (!up.ok) throw opError('uploadDispatchAssets upload', name, up);
    if (up.result && up.result.jwt) jwt = up.result.jwt;
  }
  return { jwt, runWorkerFirst, publicFiles, headers };
}

// #1778: the Workers Cache config of a namespace script, exactly what wrangler 4.107.0 puts in the
// upload metadata for the [cache] enabled = true and [exports.default] / [exports.Pages] blocks that
// deploy/provision/wrangler-toml.mjs renders for deploy/wfp/site (createWorkerUploadForm: cache_options
// from config.cache, exports from the worker-type exports). Only the Pages entrypoint is cached; the
// default entrypoint is the gateway. Both the kind wp (index.js) and kind a (index-a.js) bundles export
// Pages. Without it a site has no page cache (the live script settings carry no cache_options).
export function pageCacheMetadata() {
  return {
    cache_options: { enabled: true },
    exports: {
      default: { type: 'worker', cache: { enabled: false } },
      Pages: { type: 'worker', cache: { enabled: true } },
    },
  };
}

// The assets part of the script upload metadata and the ASSETS binding, shared by the namespace upload and `worker add --kind a`.
export const ASSETS_BINDING = { type: 'assets', name: 'ASSETS' };
export const assetsMetadata = (assets) => ({
  jwt: assets.jwt,
  config: {
    not_found_handling: 'none',
    // /_pf/* goes to the Worker first, whatever the caller gives.
    run_worker_first: assets.runWorkerFirst === true || [...new Set(['/_pf/*', ...(assets.runWorkerFirst || [])])],
    // pagefeather#4489: with static files, each path is served as it is spelled, under the cache rules of the archive.
    ...(assets.publicFiles ? { html_handling: 'none', ...(assets.headers ? { _headers: assets.headers } : {}) } : {}),
  },
});

// 5. wp / b-dosql: upload the user Worker into the dispatch namespace. The
// b-dosql code is in the uploaded bundle (modules), so there is NO build. PUT
// replaces the script, so it is idempotent.
export async function deployNamespaceScript(ctx, {
  ns, name, mainModule, modules, bindings = [], compatibilityDate, compatibilityFlags = [],
  migrations, placement, assets, pageCache = false,
}) {
  let bound = bindings;
  const metadata = {
    main_module: mainModule,
    compatibility_date: compatibilityDate,
    compatibility_flags: compatibilityFlags,
  };
  // #1063: where the Worker runs, next to its database ({mode: 'targeted', region}, the shape wrangler sends).
  // Measured live 2026-11-20: a dispatched namespace user Worker with it runs in that region (SEA for
  // azure:westus2), and without it next to the visitor.
  if (placement) metadata.placement = placement;
  if (pageCache) Object.assign(metadata, pageCacheMetadata());
  // #1036: packs under /_pf/ are static assets. The completion jwt comes from uploadDispatchAssets.
  // run_worker_first keeps the asset router from serving the packs (PHP source and compiled PHP).
  if (assets && assets.jwt) {
    metadata.assets = assetsMetadata(assets);
    bound = [...bindings, ASSETS_BINDING];
  }
  metadata.bindings = bound;
  // A SQLite Durable Object class binding is REJECTED (API 10061) unless a
  // migration declares the class. The b-dosql wp site binds PhpRuntime, so the
  // migration is not optional: without it the deploy throws and no site exists
  // (measured live, #158). Only set it when classes are given, so a site with
  // no DO class uploads unchanged.
  if (migrations && migrations.new_sqlite_classes && migrations.new_sqlite_classes.length) {
    metadata.migrations = { new_tag: migrations.new_tag || 'v1', new_sqlite_classes: migrations.new_sqlite_classes };
  }
  const form = buildScriptForm(metadata, modules);
  const r = await cfFetch(ctx.token, 'PUT',
    `/accounts/${ctx.acct}/workers/dispatch/namespaces/${ns}/scripts/${name}`,
    { body: form, fetchImpl: ctx.fetchImpl });
  if (!r.ok) throw opError('deployNamespaceScript', name, r);
  return { name, ns };
}

// #782: re-upload a namespace user Worker. The caller passes the live non-secret
// bindings and keepBindings (the probe: ["secret_text"] keeps every secret of that
// type, and the secret values are not sent). No migrations block: re-sending the
// applied tag is refused (412, 10079), and omitting it keeps the Durable Object data.
export async function updateNamespaceScript(ctx, {
  ns, name, mainModule, modules, bindings = [], compatibilityDate, compatibilityFlags = [],
  keepBindings, placement, pageCache = false, assets,
}) {
  const metadata = {
    main_module: mainModule,
    compatibility_date: compatibilityDate,
    compatibility_flags: compatibilityFlags,
    bindings,
  };
  // pagefeather#4472: the /_pf/ packs of this upload, as at deployNamespaceScript. The completion jwt comes from uploadDispatchAssets.
  if (assets && assets.jwt) {
    metadata.assets = assetsMetadata(assets);
    metadata.bindings = [...bindings, ASSETS_BINDING];
  }
  if (keepBindings && keepBindings.length) metadata.keep_bindings = keepBindings;
  if (placement) metadata.placement = placement;
  if (pageCache) Object.assign(metadata, pageCacheMetadata());
  const form = buildScriptForm(metadata, modules);
  const r = await cfFetch(ctx.token, 'PUT',
    `/accounts/${ctx.acct}/workers/dispatch/namespaces/${ns}/scripts/${name}`,
    { body: form, fetchImpl: ctx.fetchImpl });
  if (!r.ok) throw opError('updateNamespaceScript', name, r);
  return { name, ns };
}

// Instance resources, keyed by the friendly instance type. The live API stores
// explicit vcpu/memory/disk (instance_type comes back null), so the create
// sends them explicitly. 'basic' is the measured working shape (#154 c1).
export const INSTANCE_RESOURCES = {
  dev: { vcpu: 0.0625, memory_mib: 256, disk_mb: 2000 },
  basic: { vcpu: 0.25, memory_mib: 1024, disk_mb: 4000 },
  'standard-1': { vcpu: 0.5, memory_mib: 4096, disk_mb: 8000 },
  'standard-2': { vcpu: 1, memory_mib: 6144, disk_mb: 12000 },
  'standard-3': { vcpu: 2, memory_mib: 8192, disk_mb: 16000 },
  'standard-4': { vcpu: 4, memory_mib: 12288, disk_mb: 20000 },
};

// Enable the <name>.<subdomain>.workers.dev route for a standalone script. A
// raw script PUT does NOT enable it (unlike `wrangler deploy`), so a shop is
// otherwise deployed but unreachable (#158). Idempotent: already-enabled is ok.
// #1063: the bindings of a script's ACTIVE version: the newest deployment's version at 100%, then that version's
// resources. GET .../settings can answer an older version's bindings for a while after a deploy, so a deploy is never
// verified through it.
export async function activeVersionBindings(ctx, name, op = 'activeVersionBindings') {
  return (await activeWorkerVersion(ctx, name, op)).bindings;
}

export async function activeWorkerVersion(ctx, name, op) {
  const base = `/accounts/${ctx.acct}/workers/scripts/${name}`;
  const dep = await cfFetch(ctx.token, 'GET', `${base}/deployments`, { fetchImpl: ctx.fetchImpl });
  if (!dep.ok) throw opError(`${op} deployments`, name, dep);
  // The newest deployment by created_on, compared as times: the API's list order is not trusted (the lead's review).
  const deps = (dep.result && dep.result.deployments) || [];
  if (deps.some((d) => !Number.isFinite(Date.parse(d && d.created_on)))) throw new Error(`${op}(${name}): a deployment has no readable created_on`);
  const latest = deps.reduce((a, d) => (!a || Date.parse(d.created_on) > Date.parse(a.created_on) ? d : a), null);
  const v = latest && (latest.versions || []).find((x) => Number(x.percentage) === 100);
  if (!v || !v.version_id) {
    // pagefeather#4602 and #4636: a split and an empty list are marked, so a caller can give advice for it without reading the text.
    throw Object.assign(new Error(`${op}(${name}): no active version at 100% in the newest deployment`), {
      gradual: (latest?.versions?.length || 0) > 1,
      // pagefeather#4636: true only when the read said success and answered with an empty list. A missing list is not that fact.
      noDeployment: dep.json?.success === true && Array.isArray(dep.result?.deployments) && dep.result.deployments.length === 0,
    });
  }
  const ver = await cfFetch(ctx.token, 'GET', `${base}/versions/${v.version_id}`, { fetchImpl: ctx.fetchImpl });
  if (!ver.ok) throw opError(`${op} versions`, name, ver);
  const bindings = ver.result?.resources?.bindings;
  if (!Array.isArray(bindings)) throw new Error(`${op}(${name}): the active version did not return a binding list`);
  return { id: v.version_id, bindings, deploymentId: latest.id || null, deployedAt: latest.created_on };
}

export async function enableWorkersDevSubdomain(ctx, name) {
  const r = await cfFetch(ctx.token, 'POST', `/accounts/${ctx.acct}/workers/scripts/${name}/subdomain`,
    { body: { enabled: true }, fetchImpl: ctx.fetchImpl, idempotent: true }); // #2078: marked, sets the same value
  if (!r.ok) throw opError('enableWorkersDevSubdomain', name, r);
  return { subdomain: name };
}

// 6. shop / c1: deploy a standalone container Worker that REFERENCES an
// already-pushed image by digest. imageRef is a Cloudflare managed-registry
// digest (registry.cloudflare.com/<acct>/<repo>@sha256:<digest>), so there is
// NO Docker build at provision time (the #147/#154 hinge, proven live).
//
// A raw script PUT is NOT enough to run a container: it defines the class but
// does not create the container APPLICATION, so the Worker returns 500 with no
// container (measured live, #158). `wrangler deploy` does the extra step. So
// this op: (1) PUTs the script with the SQLite migration for the container
// class, (2) reads back the class's Durable Object namespace id, (3) creates or
// updates the container application against that namespace with the image and
// instance resources. Idempotent: an existing application is updated (rolling
// the image) rather than recreated.
export async function deployContainerWorkerFromDigest(ctx, {
  name, mainModule, modules, bindings = [], compatibilityDate, compatibilityFlags = [],
  containerClass, imageRef, instanceType = 'basic', migrationTag = 'v1',
  appName, schedulingPolicy = 'default', maxInstances = 1, constraints = { tiers: [1, 2] },
}) {
  if (!/^[^:]+(:[^@]+)?@sha256:[0-9a-f]{64}$/.test(imageRef) && !imageRef.startsWith('registry.cloudflare.com/')) {
    throw new Error(`deployContainerWorkerFromDigest(${name}): imageRef must be a pushed registry digest, got ${imageRef}`);
  }
  const metadata = {
    main_module: mainModule,
    compatibility_date: compatibilityDate,
    compatibility_flags: compatibilityFlags,
    bindings,
    migrations: { new_tag: migrationTag, new_sqlite_classes: [containerClass] },
    // The `containers` metadata is what CONTAINER-ENABLES the DO class. Without
    // it the migration makes a plain SQLite DO and the application create fails
    // with 1607 DURABLE_OBJECT_NOT_CONTAINER_ENABLED (measured live, #158). It
    // is omitted from the public multipart-metadata allowlist but the API
    // accepts it, and `wrangler deploy` sends exactly this (captured from a
    // trace deploy). The application itself is still created below; this only
    // enables the class.
    containers: [{ class_name: containerClass, image: imageRef, instance_type: instanceType, max_instances: maxInstances }],
  };
  const form = buildScriptForm(metadata, modules);
  const put = await cfFetch(ctx.token, 'PUT', `/accounts/${ctx.acct}/workers/scripts/${name}`,
    { body: form, fetchImpl: ctx.fetchImpl });
  if (!put.ok) throw opError('deployContainerWorkerFromDigest', name, put);

  // Resolve the container class's DO namespace id from the deployed script: from its ACTIVE version, never from
  // /settings, which can answer an older version's bindings right after a deploy (#1063, measured on cf759hx).
  const live = await activeVersionBindings(ctx, name, 'deployContainerWorkerFromDigest');
  const doBinding = live.find((b) => b.type === 'durable_object_namespace' && b.class_name === containerClass);
  const namespaceId = doBinding && doBinding.namespace_id;
  if (!namespaceId) throw new Error(`deployContainerWorkerFromDigest(${name}): no DO namespace for class ${containerClass} after deploy (migration did not create it)`);

  // Create or update the container application against that namespace. The
  // body matches what `wrangler deploy` sends (captured from a trace deploy):
  // instances 0, instance_type in the configuration (the API expands it to
  // vcpu/memory/disk), and the tier constraints.
  const application = appName || `${name}-store`;
  const body = {
    name: application, scheduling_policy: schedulingPolicy,
    instances: 0, max_instances: maxInstances,
    durable_objects: { namespace_id: namespaceId },
    configuration: { image: imageRef, instance_type: instanceType },
    constraints,
  };
  const list = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/containers/applications`, { fetchImpl: ctx.fetchImpl });
  const existing = list.ok && (list.result || []).find((a) => a.name === application);
  let appResp;
  if (existing) {
    appResp = await cfFetch(ctx.token, 'PATCH', `/accounts/${ctx.acct}/containers/applications/${existing.id}`,
      { body: { max_instances: maxInstances, configuration: body.configuration, constraints }, fetchImpl: ctx.fetchImpl, idempotent: true }); // #2078: marked, sets the same values
  } else {
    appResp = await cfFetch(ctx.token, 'POST', `/accounts/${ctx.acct}/containers/applications`,
      { body, fetchImpl: ctx.fetchImpl });
  }
  if (!appResp.ok) throw opError('deployContainerWorkerFromDigest application', application, appResp);

  return { name, imageRef, application, namespaceId, applicationId: (appResp.result && appResp.result.id) || (existing && existing.id) };
}

// Routing: a proxied originless record (AAAA 100::) so a hostname enters the
// SaaS zone and the */* dispatcher runs on it. Idempotent: an already-present
// record (81053/81057) is success. The dispatcher routes by Host through KV, so
// the record carries no origin of its own.
export async function ensureProxiedHostname(ctx, { zoneId, hostname }) {
  const r = await cfFetch(ctx.token, 'POST', `/zones/${zoneId}/dns_records`,
    { body: { type: 'AAAA', name: hostname, content: '100::', proxied: true }, fetchImpl: ctx.fetchImpl, idempotent: true }); // #2078: marked, an existing record (81053, 81057) is success below
  if (!r.ok && !r.errors.some((e) => e.code === 81053 || e.code === 81057)) throw opError('ensureProxiedHostname', hostname, r);
  return { routed: hostname, zone: zoneId };
}

// #1063: re-place a LIVE namespace user Worker, with no re-upload: PATCH its settings with placement. Measured
// live 2026-11-20 (#1063): the calls after it ran in the region (SEA for azure:westus2) and a var binding was
// kept. A GET of the settings afterwards read placement {} while traffic was placed, so the PATCH ANSWER is
// the check: it must echo the placement.
export async function placeNamespaceScript(ctx, { ns, name, placement }) {
  const form = new FormData();
  form.append('settings', new Blob([JSON.stringify({ placement })], { type: 'application/json' }));
  const r = await cfFetch(ctx.token, 'PATCH',
    `/accounts/${ctx.acct}/workers/dispatch/namespaces/${ns}/scripts/${name}/settings`,
    { body: form, fetchImpl: ctx.fetchImpl, idempotent: true }); // #2078: marked, sets the same placement and the caller reads the echo
  if (!r.ok) throw opError('placeNamespaceScript', name, r);
  const got = (r.result && r.result.placement) || {};
  if (got.region !== placement.region) throw opError('placeNamespaceScript', name, { status: 200, errors: [{ code: 0, message: 'the answer did not echo the placement' }] });
  return { name, ns, placement: got };
}

// A modules-format script upload body: one JSON metadata part plus each module
// file. Shared by the namespace and standalone deploys.
export function buildScriptForm(metadata, modules) {
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  for (const m of modules) {
    form.append(m.name, new Blob([m.content], { type: m.type || 'application/javascript+module' }), m.name);
  }
  return form;
}


// 7. Custom hostname (Cloudflare for SaaS): attach an end-user vanity domain to
// the SaaS zone's dispatcher. TWO ownership modes, differing ONLY in who places
// the DNS records. The anti-hostage property is the point: the customer keeps
// their domain and registrar, CNAMEs to us, and can repoint away at any time;
// we never hold their domain.
//   mode 'managed'  : the customer's zone is on an account we control
//                     (custZoneId). The op places the CNAME + DCV record via the
//                     API, hands-off. This is the agency-holds-the-domain case.
//   mode 'delegated': the CUSTOMER holds the domain. The op touches NONE of
//                     their DNS; it returns the exact records for them to add
//                     (the CNAME target + the DCV name/value), then polls.
//   dcvDelegation (delegated): also emit the ONE-TIME _acme-challenge delegation
//                     CNAME, so certificate RENEWALS auto-validate without the
//                     customer re-doing DNS each cycle.
// Returns { id, hostname, mode, dcvDelegation, records, status }. `records` is
// structured so a CLI prints it and a provisioning Worker hands it to a customer
// UI. In managed mode the op has already placed them.
export async function addCustomHostname(ctx, {
  saasZoneId, hostname, fallbackHostname, mode, dcvDelegation = false,
  custZoneId, dcvMethod = 'txt', minTls = '1.2', pollMs = 0, intervalMs = 5000,
}) {
  if (mode !== 'managed' && mode !== 'delegated') throw new Error(`addCustomHostname: unknown mode ${mode}`);
  const create = await cfFetch(ctx.token, 'POST', `/zones/${saasZoneId}/custom_hostnames`,
    { body: { hostname, ssl: { method: dcvMethod, type: 'dv', settings: { min_tls_version: minTls } } }, fetchImpl: ctx.fetchImpl });
  if (!create.ok || !create.result) throw opError('addCustomHostname', hostname, create);
  const ch = create.result;
  const dcv = (ch.ssl && ch.ssl.validation_records && ch.ssl.validation_records[0]) || {};
  const records = [
    { kind: 'cname', name: hostname, value: fallbackHostname, note: 'point the domain at the SaaS zone (grey cloud at the customer)' },
  ];
  if (dcv.txt_name) records.push({ kind: 'txt', name: dcv.txt_name, value: dcv.txt_value, note: 'DCV: proves control for the certificate' });
  if (ch.ownership_verification && ch.ownership_verification.name) {
    records.push({ kind: ch.ownership_verification.type === 'cname' ? 'cname' : 'txt', name: ch.ownership_verification.name, value: ch.ownership_verification.value, note: 'hostname ownership' });
  }
  if (dcvDelegation) {
    const u = await cfFetch(ctx.token, 'GET', `/zones/${saasZoneId}/dcv_delegation/uuid`, { fetchImpl: ctx.fetchImpl });
    const uuid = u.result && u.result.uuid;
    if (uuid) records.push({ kind: 'cname', name: `_acme-challenge.${hostname}`, value: `${hostname}.${uuid}.dcv.cloudflare.com`, note: 'one-time DCV delegation: cert RENEWALS auto-validate, no customer action each cycle' });
  }
  if (mode === 'managed') {
    if (!custZoneId) throw new Error('addCustomHostname(managed): custZoneId (the zone we control for the customer domain) is required');
    for (const r of records) {
      const resp = await cfFetch(ctx.token, 'POST', `/zones/${custZoneId}/dns_records`, { body: dnsRecordBody(r), fetchImpl: ctx.fetchImpl, idempotent: true }); // #2078: marked, an existing record (81053, 81057) is success below
      if (!resp.ok && !resp.errors.some((e) => e.code === 81053 || e.code === 81057)) throw opError('addCustomHostname placeRecord', r.name, resp);
    }
  }
  // delegated: place NOTHING on the customer DNS (the anti-hostage guarantee).
  let status = { hostname: ch.status, ssl: ch.ssl && ch.ssl.status, active: ch.status === 'active' && ch.ssl && ch.ssl.status === 'active' };
  if (pollMs > 0) status = await pollCustomHostname(ctx, { saasZoneId, id: ch.id, pollMs, intervalMs });
  return { id: ch.id, hostname, mode, dcvDelegation, records, status };
}

function dnsRecordBody(r) {
  if (r.kind === 'cname') return { type: 'CNAME', name: r.name, content: r.value, proxied: false };
  return { type: 'TXT', name: r.name, content: r.value };
}

async function pollCustomHostname(ctx, { saasZoneId, id, pollMs, intervalMs = 5000 }) {
  const t0 = Date.now();
  for (;;) {
    const r = await cfFetch(ctx.token, 'GET', `/zones/${saasZoneId}/custom_hostnames/${id}`, { fetchImpl: ctx.fetchImpl });
    const st = { hostname: r.result && r.result.status, ssl: r.result && r.result.ssl && r.result.ssl.status };
    st.active = st.hostname === 'active' && st.ssl === 'active';
    if (st.active) return st;
    if (Date.now() - t0 >= pollMs) return { ...st, timedOut: true };
    await new Promise((res) => setTimeout(res, intervalMs));
  }
}


// ---- Demo teardown ops (#182 Path B reaper) ---------------------------------
// Each reverses one resource a demo site created, so the reaper can fully tear a
// demo down. All are idempotent: a 404 (already gone) is success.

// Delete a dispatch-namespace script (the demo Worker).
export async function deleteNamespaceScript(ctx, { ns, name }) {
  const r = await cfFetch(ctx.token, 'DELETE',
    `/accounts/${ctx.acct}/workers/dispatch/namespaces/${ns}/scripts/${name}`, { fetchImpl: ctx.fetchImpl });
  if (r.ok || r.status === 404) return { deleted: name };
  throw opError('deleteNamespaceScript', name, r);
}

// Empty then delete an R2 bucket (R2 refuses to delete a non-empty bucket). The
// drain is a bounded loop so a paging or delete hiccup cannot spin forever.
export async function deleteR2Bucket(ctx, name) {
  for (let i = 0; i < 20; i++) {
    const list = await cfFetch(ctx.token, 'GET',
      `/accounts/${ctx.acct}/r2/buckets/${name}/objects?per_page=1000`, { fetchImpl: ctx.fetchImpl });
    if (list.status === 404) return { deleted: name, existed: false };
    if (!list.ok) throw opError('deleteR2Bucket list', name, list);
    const objs = (list.result && (list.result.objects || (Array.isArray(list.result) ? list.result : []))) || [];
    if (!objs.length) break;
    for (const o of objs) {
      const key = o.key || o.name;
      const d = await cfFetch(ctx.token, 'DELETE',
        `/accounts/${ctx.acct}/r2/buckets/${name}/objects/${encodeURIComponent(key)}`, { fetchImpl: ctx.fetchImpl });
      if (!d.ok && d.status !== 404) throw opError('deleteR2Bucket object', key, d);
    }
  }
  const del = await cfFetch(ctx.token, 'DELETE', `/accounts/${ctx.acct}/r2/buckets/${name}`, { fetchImpl: ctx.fetchImpl });
  if (del.ok || del.status === 404) return { deleted: name };
  throw opError('deleteR2Bucket', name, del);
}

// Delete the proxied originless routing record(s) for a hostname on the SaaS zone.
// #782: delete a site's Cloudflare for SaaS custom hostname by its id. Absent (404) is done.
// One resource of a site, by the name or the id that a reading of the account gave (#4331).
// The reply is not the proof: the caller reads the account again.
export async function deleteSiteResource(ctx, { kind, name, id }) {
  if (kind === 'bucket') return void await deleteR2Bucket(ctx, name);
  const account = `/accounts/${ctx.acct}`;
  const path = {
    worker: `${account}/workers/scripts/${name}`, probe: `${account}/workers/scripts/${name}`,
    reservation: `${account}/workers/workers/${id}`, kv: `${account}/storage/kv/namespaces/${id}`,
  }[kind];
  await cfFetch(ctx.token, 'DELETE', path, { fetchImpl: ctx.fetchImpl });
}

export async function deleteCustomHostname(ctx, { saasZoneId, id }) {
  const r = await cfFetch(ctx.token, 'DELETE', `/zones/${saasZoneId}/custom_hostnames/${id}`, { fetchImpl: ctx.fetchImpl });
  if (r.ok || r.status === 404) return { customHostname: id, deleted: r.ok };
  throw opError('deleteCustomHostname', id, r);
}

// #782: delete a site's Vectorize index by name (the vectorize-search descriptor makes it). Absent (404) is done.
export async function deleteVectorizeIndex(ctx, name) {
  const r = await cfFetch(ctx.token, 'DELETE', `/accounts/${ctx.acct}/vectorize/v2/indexes/${name}`, { fetchImpl: ctx.fetchImpl });
  if (r.ok || r.status === 404) return { vectorizeIndex: name, deleted: r.ok };
  throw opError('deleteVectorizeIndex', name, r);
}

// TM-NP1209-22: delete only the record `ensureProxiedHostname` makes: type AAAA, this exact name, content 100::, proxied.
// A record of the same name with other content (or not proxied) is someone else's and stays; it is never listed for deletion.
const isOurRoutingRecord = (rec, hostname) => Boolean(rec) && typeof rec.id === 'string' && rec.id !== ''
  && rec.type === 'AAAA' && typeof rec.name === 'string' && rec.name.toLowerCase() === String(hostname).toLowerCase()
  && rec.content === '100::' && rec.proxied === true;
export async function deleteProxiedHostname(ctx, { zoneId, hostname }) {
  const list = await cfFetch(ctx.token, 'GET',
    `/zones/${zoneId}/dns_records?type=AAAA&name=${encodeURIComponent(hostname)}&content=${encodeURIComponent('100::')}`, { fetchImpl: ctx.fetchImpl });
  if (list.status === 404) return { deleted: hostname, count: 0 };
  if (!list.ok) throw opError('deleteProxiedHostname list', hostname, list);
  const recs = (Array.isArray(list.result) ? list.result : []).filter((rec) => isOurRoutingRecord(rec, hostname));
  for (const rec of recs) {
    const d = await cfFetch(ctx.token, 'DELETE', `/zones/${zoneId}/dns_records/${rec.id}`, { fetchImpl: ctx.fetchImpl });
    if (!d.ok && d.status !== 404) throw opError('deleteProxiedHostname', hostname, d);
  }
  return { deleted: hostname, count: recs.length };
}

// ---- WordPress install (#215) ------------------------------------------------
// Seed the WP install so a provisioned site is READY (not stuck at
// /wp-admin/install.php). This is a request to the site itself, NOT a Cloudflare
// API call, authorized by the site's own SPIKE_TOKEN secret, so it needs NO new
// token scope.
//
// PRIMARY path: the dispatch-namespace BINDING (env.DISPATCHER.get(scriptName)).
// It routes DIRECTLY to the namespace script the instant it is deployed, bypassing
// public DNS + the KV->dispatcher propagation window (which 530s for ~30-60s right
// after a deploy, the #215 deploy-gate bug). FALLBACK: a public HTTP POST to the
// hostname, for the node CLI (which has no dispatch binding); its retries bridge
// the propagation window.
//
// AUTH: the site's /_install handler checks the `x-spike-token` header against its
// SPIKE_TOKEN secret (runtime/index.js), so that is the header sent
// (NOT an Authorization: Bearer, which the handler does not read). The admin
// password (>= 12 chars) seeds the 'admin' user. Idempotent server-side
// (is_blog_installed() -> {installed:'already'}). Response envelope { out, ms }
// where `out` is the install JSON.
// pagefeather#4516: the refusals of runtime/install-wordpress.mjs that come before wp_install. Only they prove that this
// request stored no password. Every other installed: false, new_install true or false, may follow wp_install.
const REFUSED_BEFORE_INSTALL = ['admin password missing or shorter than 12', 'site title missing'];

// secrets: the values this install sends. They are removed from the site's error text (pagefeather#4567).
async function parseInstallResponse(res, secrets) {
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  let inner = null;
  try { inner = body && typeof body.out === 'string' ? JSON.parse(body.out) : null; } catch { inner = null; }
  // pagefeather#4514: PHP can print error HTML before the installer's answer. A failure is read from the end of the
  // output, for its text only; success still needs the output to be the answer alone.
  const said = inner || lastInstallAnswer(body);
  if (inner && (inner.installed === true || inner.installed === 'already')) {
    // pagefeather#4032: password_set false says the stored admin password is not the one this request sent.
    const notSet = inner.password_set === false;
    return { ok: true, result: { installed: true, already: inner.installed === 'already' || notSet, userId: inner.user_id, ...(notSet ? { notSet } : {}) } };
  }
  const failed = said && said.installed === false ? said : null;
  return { ok: false, siteAnswered: Boolean(failed), refusedBeforeInstall: REFUSED_BEFORE_INSTALL.includes(failed?.error), newInstall: failed?.new_install === true,
    error: cleanInstallError((failed && failed.error) || (inner && inner.error) || (body && body.errors), secrets) || `HTTP ${res && res.status}` };
}

function lastInstallAnswer(body) {
  const out = body && typeof body.out === 'string' ? body.out : '';
  const at = out.lastIndexOf('{"installed":');
  if (at < 0) return null;
  try { return JSON.parse(out.slice(at)); } catch { return null; }
}

// TM-FR1208-ERNST 21: the error a site answers is shown, but capped (300 chars, #4514) and without control characters.
// pagefeather#4517: cleaned as site_said in deploy/install.sh cleans it: every character that Python does not print (the
// Unicode C and Z categories) is a space, the ends are trimmed, and the cap counts characters, not UTF-16 units. The two
// differ for an error that is not a non-empty string (site_said then says nothing); the installer only sends strings.
// pagefeather#4567: as there, the secrets are replaced first, so the cap cannot cut one in two and leave a part.
function cleanInstallError(v, secrets = []) {
  if (v === undefined || v === null || v === '') return '';
  let t = Array.isArray(v) ? v.map((e) => (e && typeof e === 'object' ? [e.code, e.message] : [e]).filter((x) => x !== undefined && x !== null).join(' ')).join('; ') : String(v);
  for (const secret of secrets) if (secret) t = t.replaceAll(secret, '[redacted]');
  return Array.from(t.replace(/[\p{C}\p{Z}]/gu, ' ').trim()).slice(0, 300).join('');
}

// #3807: a new workers.dev address answers and then refuses for a while after the route goes on (measured 2026-12-29: the
// last refusal came 48 s after). The refusal is Cloudflare's and the Worker did not get the request: 404 with error_code
// 1042, or 500 with error_code 1104 ("the Worker script could not be found"), in a JSON body with cloudflare_error true.
// That body comes only for accept: application/json; without it the edge sends a page with no code. The plain text
// "error code: 1042" with 404 is the same refusal. Only these answers let the caller send a single write again.
const EDGE_WAIT_MS = 90_000;
const EDGE_PAUSE_MS = 2_000;
export function isEdgeRefusal(status, text) {
  if (status === 404 && text.replace(/\r?\n$/, '') === 'error code: 1042') return true;
  let body;
  try { body = JSON.parse(text); } catch { return false; }
  return body?.cloudflare_error === true && ((status === 404 && body.error_code === 1042) || (status === 500 && body.error_code === 1104));
}
export const EDGE_UNSTABLE = `The new address did not become stable: Cloudflare still refused the request after ${EDGE_WAIT_MS / 1000} s of retries.`;
// One limit for one run, in real time: the answers count as the pauses do. Only a request that was asked again uses it up,
// so a long import does not take the time of the read after it.
export function edgeWait({ sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now } = {}) {
  let spent = 0;
  return {
    // Asks, and asks again while again(answer) is true and there is time. The last answer is returned.
    async repeat(ask, again) {
      const start = now();
      let answer = await ask(), repeated = false;
      while (again(answer) && spent + (now() - start) + EDGE_PAUSE_MS <= EDGE_WAIT_MS) {
        await sleep(EDGE_PAUSE_MS);
        repeated = true;
        answer = await ask();
      }
      if (repeated) spent += now() - start;
      return answer;
    },
  };
}
// Sends until the answer is not the edge refusal, or until the limit. text is read for a 404 or a 500; for another status
// it is null and the body is left to the caller.
export function sendThroughEdge(send, wait) {
  return wait.repeat(async () => {
    const res = await send();
    return { res, text: res.status === 404 || res.status === 500 ? await res.text().catch(() => '') : null };
  }, ({ res, text }) => text !== null && isEdgeRefusal(res.status, text));
}
// What a stopped run shows of an answer: the short, cleaned body and the cf-ray value. Never a request header.
export async function answerDetail(res, text, secrets = []) {
  const read = text ?? await res.text?.().catch(() => '') ?? '';
  const body = cleanInstallError(read, secrets);
  const ray = cleanInstallError(res.headers?.get?.('cf-ray'), secrets);
  return `${isEdgeRefusal(res.status, read) ? ` ${EDGE_UNSTABLE}` : ''}${body ? ` Answer: ${body}` : ''}${ray ? ` (cf-ray ${ray})` : ''}`;
}

// #1815 (TM-FR1208-ERNST 20): the dispatcher's OWN no-site answer: 404, x-wfp-error no-site and its exact body
// (deploy/wfp/dispatcher/worker.js, fail(404, 'no-site', 'No site at this address.')). Anything else is not it.
// The body is read from a clone, so the install parse still gets the response.
export const INSTALL_NO_SITE_WAIT_MS = 90_000; // KV caches a missing key for about 60 s; this is longer than that
// #2572: a fresh workers.dev Worker answers 404, 500 and 503 for a while after the upload. On the HTTP path the install
// waits out a 404 or 5xx for this long (a time budget, not a try count), backing off from the interval up to the cap.
export const INSTALL_HTTP_BUDGET_MS = 120_000;
export const INSTALL_BACKOFF_CAP_MS = 10_000;
async function isDispatcherNoSite(res) {
  try {
    if (!res || res.status !== 404 || !res.headers || typeof res.headers.get !== 'function' || typeof res.clone !== 'function') return false;
    if (res.headers.get('x-wfp-error') !== 'no-site') return false;
    return (await res.clone().text()) === 'No site at this address.\n';
  } catch { return false; }
}
// A fixed reason per class, never a header or a body.
const installReason = (status, noSite) => noSite ? 'the site map entry has not reached this edge yet' : status === 401 || status === 403 ? 'the site refused the token' : status === 404 ? 'the site is not ready yet (normal while a new site starts)' : status >= 300 && status < 400 ? 'the site answered with a redirect, which is not followed' : status >= 500 ? 'server error' : status ? 'unexpected answer' : 'no answer';

// pagefeather#4024: the one line an operator sees when the install is done but /_install kept answering 503.
// pagefeather#4029: the reader has nothing to do. Every stored entry has a TTL of at most OC_L2_TTL_CEILING_S (24 hours).
export const INSTALL_CACHE_WARNING = 'WordPress is installed, but old object cache entries could not be dropped. You do not need to do anything: the old entries expire on their own in at most 24 hours.';
// pagefeather#4030: when the last try was refused or redirected, the warning says so. null when there is nothing to warn about.
export const installCacheWarning = (install) => !(install && install.cacheNotDropped) ? null
  : install.cacheNotDroppedReason ? `${INSTALL_CACHE_WARNING} The last try got no install answer: ${install.cacheNotDroppedReason}.` : INSTALL_CACHE_WARNING;
// pagefeather#4031: shown with a password that may or may not work. It names what the reader can do.
export const PASSWORD_UNCONFIRMED_NOTE = 'It is not known if this password was set. Try to sign in with it. If it does not work, use "Lost your password?" on the sign-in page (the site must be able to send email).';
// pagefeather#4516: the install failed, but wp_install may have stored the password. No sign-in is suggested.
export const PASSWORD_MAY_BE_STORED_NOTE = 'The install did not finish, but this password may already be set on the site. Keep it.';

// One install header. Empty, too long, or a control character is omitted. The
// worker then uses the site name, or the hostname. Never a product name.
function installHeader(value) {
  if (typeof value !== 'string') return '';
  const t = value.trim();
  if (!t || t.length > 200 || /[\u0000-\u001F\u007F]/.test(t)) return '';
  return t;
}

export async function installWordPress({
  dispatcher, scriptName, hostname, spikeToken, adminPassword,
  title, siteName,
  retries = 6, intervalMs = 2000, fetchImpl = fetch,
  noSiteWaitMs = INSTALL_NO_SITE_WAIT_MS, budgetMs = INSTALL_HTTP_BUDGET_MS, log, clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
}) {
  if (!spikeToken) throw new Error(`installWordPress(${scriptName || hostname}): no SPIKE_TOKEN to authorize the install`);
  if (!adminPassword || adminPassword.length < 12) throw new Error(`installWordPress(${scriptName || hostname}): admin password must be at least 12 chars`);
  const viaDispatch = Boolean(dispatcher && scriptName && typeof dispatcher.get === 'function');
  if (!viaDispatch && !hostname) throw new Error('installWordPress: need a dispatcher binding (+ scriptName) or a hostname');
  const headers = { 'x-spike-token': spikeToken, 'x-admin-password': adminPassword };
  // #1098: the title, or the site name when no title was chosen. The worker
  // also reads SITE_TITLE and SITE_NAME. A header wins for this install only.
  // A control character is omitted here, so it cannot split the request headers.
  const titleHeader = installHeader(title);
  const nameHeader = installHeader(siteName);
  if (titleHeader) headers['x-site-title'] = titleHeader;
  if (nameHeader) headers['x-site-name'] = nameHeader;
  let last = 'no attempt';
  // pagefeather#4514: what the try that ran the install said. Later tries only see the database it left.
  let newInstallError = null;
  let earlierReplyUncertain = false;
  // pagefeather#4516: the same, without a 2xx reply in which the installer said installed: false. That reply was not lost.
  let replyLost = false;
  // Another fact: wp_install may have stored this run's password, so the caller must keep it.
  let passwordMayBeStored = false;
  // pagefeather#4024: /_install answers 503 with installed true or "already" when it could not change the object cache token. That
  // is asked again. setHere is the answer of a try that installed (so this call set the password); uncached is the last such 503.
  let setHere = null, uncached = null, refused = null;
  const done = (result, cacheNotDropped) => {
    const already = !setHere && result.already;
    return {
      installed: true, already, userId: (setHere || result).userId,
      via: viaDispatch ? 'dispatch' : 'http',
      // notSet is the site's proof that the password does not work, so nothing is uncertain then (pagefeather#4032).
      ...(already && earlierReplyUncertain && !result.notSet ? { earlierReplyUncertain } : {}),
      ...(cacheNotDropped ? { cacheNotDropped, ...(refused ? { cacheNotDroppedReason: refused } : {}) } : {}),
    };
  };
  // The short budget (retries) counts every answer except the dispatcher's no-site 404; that one is waited out for
  // noSiteWaitMs from its first answer (#1815). 401, 403, another 404 and 5xx never extend the wait.
  // #2572: on the HTTP path the other answers (404, 5xx, no answer) are waited out for budgetMs from the first try, with the
  // wait growing from intervalMs to INSTALL_BACKOFF_CAP_MS. 401, 403 and a redirect fail at once. The dispatch path keeps the count.
  let others = 0, tries = 0, firstNoSite = null, delay = intervalMs;
  const startedAt = clock.now();
  while (true) {
    tries++;
    let noSite = false, status = 0, answered = false, siteAnswered = false, refusedBeforeInstall = false;
    try {
      let res;
      if (viaDispatch) {
        // The dispatch binding routes to site-<name> directly (no DNS/KV race).
        res = await dispatcher.get(scriptName).fetch(new Request('https://internal/_install', { method: 'POST', headers }));
      } else {
        res = await fetchImpl(`https://${hostname}/_install`, { method: 'POST', headers, redirect: 'manual' }); // the token and password go here: never follow
      }
      status = (res && res.status) || 0;
      if (status >= 300 && status < 400) throw new Error(`HTTP ${status}, a redirect; it is never followed (the request carries the site token and the admin password)`);
      noSite = !viaDispatch && await isDispatcherNoSite(res);
      const parsed = await parseInstallResponse(res, [spikeToken, adminPassword]);
      if (parsed.ok) {
        if (!parsed.result.already) setHere ??= parsed.result;
        if (status < 500) return done(parsed.result, false);
        answered = true;
        uncached = parsed.result;
        last = `HTTP ${status}, installed, but the object cache entries were not dropped`;
      } else {
        last = parsed.error;
        siteAnswered = parsed.siteAnswered;
        refusedBeforeInstall = parsed.refusedBeforeInstall;
        if (parsed.newInstall) newInstallError = parsed.error;
      }
    } catch (e) { last = (e && e.message) || String(e); }
    if (noSite) { if (firstNoSite === null) firstNoSite = clock.now(); } else others++;
    // An install may have committed before it returned an unreadable reply, on either path (pagefeather#4031).
    if (!answered && (status === 0 || (status >= 200 && status < 300) || status >= 500)) {
      earlierReplyUncertain = true;
      // A later "already" still counts the failed answer above: wp_install may have run before the failure.
      if (!(siteAnswered && status >= 200 && status < 300)) replyLost = true;
    }
    if (siteAnswered && !refusedBeforeInstall) passwordMayBeStored = true;
    const fatal = status === 401 || status === 403 || (status >= 300 && status < 400);
    refused = fatal ? installReason(status, noSite) : null;
    const wait = noSite ? intervalMs : delay; // the no-site wait keeps its fixed step (#1815)
    let more;
    if (viaDispatch) more = others < retries;
    else if (fatal) more = false;
    else if (noSite) more = clock.now() - firstNoSite + wait <= noSiteWaitMs;
    else more = clock.now() - startedAt + wait < budgetMs;
    if (!viaDispatch && !noSite && !fatal && !more) last = `${last} (still failing after the ${Math.round(budgetMs / 1000)} s install budget)`;
    if (typeof log === 'function') log(`install: try ${tries}: ${status ? `HTTP ${status}` : 'no answer'}, ${installReason(status, noSite)}${more ? `; trying again in ${Math.round(wait / 1000)}s` : ''}`);
    if (!more) break;
    await clock.sleep(wait);
    if (!viaDispatch) delay = Math.min(Math.max(delay * 2, intervalMs), Math.max(INSTALL_BACKOFF_CAP_MS, intervalMs));
  }
  if (uncached) return done(uncached, true); // installed: a throw here would lose the password this call set
  const failed = new Error(`installWordPress(${scriptName || hostname}) failed after ${tries} tries (${viaDispatch ? 'dispatch' : 'http'}): ${newInstallError ?? last}`);
  failed.earlierReplyUncertain = replyLost;
  failed.passwordMayBeStored = replyLost || passwordMayBeStored; // pagefeather#4031: the caller must not drop a password that may be set
  throw failed;
}

// #734: the options versions table for an approach-A site that renders OBJECT_CACHE_VERSIONS=on, which no provision
// installed before (#722 made the var a default). The same transport as installWordPress. A status read first: a
// complete table is never re-installed (install drops and re-makes the triggers). Otherwise install, then read back.
// Returns { complete, installed, versioned?, reason? }. Throws on a transport or HTTP failure.
export async function ensureCacheVersions({
  dispatcher, scriptName, hostname, spikeToken, fetchImpl = fetch,
  statusRetries = 0, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, newBuild = false,
}) {
  if (!spikeToken) throw new Error('ensureCacheVersions: no SPIKE_TOKEN');
  const viaDispatch = Boolean(dispatcher && scriptName && typeof dispatcher.get === 'function');
  // #3807: the edge names its refusal only for accept: application/json.
  const headers = { 'x-spike-token': spikeToken, accept: 'application/json' };
  const request = (method, op) => viaDispatch
    ? dispatcher.get(scriptName).fetch(new Request(`https://internal/_ocversions?op=${op}`, { method, headers }))
    : fetchImpl(`https://${hostname}/_ocversions?op=${op}`, { method, headers, redirect: 'manual' });
  const edge = edgeWait({ sleep, now });
  const call = async (method, op) => {
    // #3807: the edge refusal did not reach the Worker, so it is the one answer after which the install is sent again. The
    // dispatch binding has no public address and no edge in front: it asks once. A Worker that calls a workers.dev address
    // of its own account gets 1042 every time, so no caller inside a Worker may use the address.
    const send = viaDispatch ? async () => ({ res: await request(method, op), text: null })
      : () => sendThroughEdge(() => request(method, op), edge);
    let { res, text } = await send();
    // The workers.dev route and the new Worker can take time to answer.
    // Read readiness again without repeating the installation write.
    for (let attempt = 0; op === 'status' && attempt < statusRetries && !isEdgeRefusal(res.status, text ?? '') && (res.status === 404 || res.status >= 500); attempt++) {
      if (text === null) await res.body?.cancel();
      await sleep(2_000);
      ({ res, text } = await send());
    }
    if (res.status >= 300 && res.status < 400) throw new Error(`/_ocversions?op=${op}: HTTP ${res.status}, a redirect; it is never followed`);
    if (!res.ok) throw new Error(`/_ocversions?op=${op}: HTTP ${res.status}.${await answerDetail(res, text, [spikeToken])}`);
    return res.json();
  };
  let before = await call('GET', 'status');
  // pagefeather#5067: right after an upload the old build can still answer, and it calls its own triggers complete. Only a
  // build that knows the trigger bodies sends the list `stale`.
  for (let attempt = 0; newBuild && !Array.isArray(before?.stale) && attempt < statusRetries; attempt++) {
    await sleep(2_000);
    before = await call('GET', 'status');
  }
  if (newBuild && !Array.isArray(before?.stale)) throw new Error('/_ocversions: the site answers with a build that does not report trigger bodies (the previous build, or an older bundle)');
  if (before && before.complete === true) return { complete: true, installed: false };
  const inst = await call('POST', 'install');
  if (inst && inst.versioned === false) {
    // pagefeather#5067: a trigger with no table makes every option write fail, so that is a failure and not an inert state.
    const left = await call('GET', 'status');
    if (left && left.table === false && left.triggers?.length) throw new Error('/_ocversions: triggers with no versions table, so option writes fail; run the deploy again');
    const reason = String(inst.reason || '').slice(0, 200);
    return { complete: false, installed: false, versioned: false, ...(inst.busy ? { busy: true, reason: `a long transaction held the table; run the deploy again (${reason})` } : { reason }) };
  }
  const after = await call('GET', 'status');
  return { complete: Boolean(after && after.complete === true), installed: true };
}

// ---- Approach A (#218): the per-site object-cache L2 KV namespace ------------
// Approach A binds a per-site OC_KV namespace (the object-cache L2, so a cold
// isolate reads KV instead of crossing the Hyperdrive hop to MySQL). Unlike the
// media bucket, a KV namespace id is ASSIGNED by Cloudflare at create time, so it
// cannot be derived from the site name; provisionSite creates it here, then
// injects the returned id into the OC_KV binding. Idempotent by TITLE: a retry
// after a created-but-uncommitted namespace reuses the existing one (found in the
// list) rather than creating a duplicate.
export async function ensureKVNamespace(ctx, title) {
  const r = await cfFetch(ctx.token, 'POST', `/accounts/${ctx.acct}/storage/kv/namespaces`,
    { body: { title }, fetchImpl: ctx.fetchImpl, idempotent: true }); // #2078: marked, an existing title (10014 or 409) is found and reused below
  if (r.ok && r.result && r.result.id) return { id: r.result.id, title, created: true };
  // 10014 = a namespace with this title already exists. A 409 is the same case.
  // Find it by title in the list and reuse it (idempotent, no duplicate).
  if (r.status === 409 || r.errors.some((e) => e.code === 10014)) {
    const id = await findKVNamespaceIdByTitle(ctx, title);
    if (id) return { id, title, created: false, existed: true };
  }
  throw opError('ensureKVNamespace', title, r);
}

// List KV namespaces and find one by EXACT title; null if none or if listing is
// not permitted. Paginates (100/page) so a title past the first page is still
// found; bounded so a paging hiccup cannot spin forever.
async function findKVNamespaceIdByTitle(ctx, title) {
  for (let page = 1; page <= 50; page++) {
    const r = await cfFetch(ctx.token, 'GET',
      `/accounts/${ctx.acct}/storage/kv/namespaces?per_page=100&page=${page}`, { fetchImpl: ctx.fetchImpl });
    if (!r.ok) return null;
    const list = Array.isArray(r.result) ? r.result : [];
    const found = list.find((n) => n && n.title === title);
    if (found) return found.id;
    if (list.length < 100) break;
  }
  return null;
}


// Delete a KV namespace by EXACT title. Absent (no such title, or a 404 on the
// delete) is success: teardown is re-run until it completes, so it must be
// idempotent. A list that is refused THROWS rather than reading as absent, because
// "could not look" and "not there" are different answers for a delete.
export async function deleteKVNamespaceByTitle(ctx, title) {
  const id = await findKVNamespaceIdByTitleStrict(ctx, title);
  if (!id) return { kvNamespace: title, deleted: false, existed: false };
  const r = await cfFetch(ctx.token, 'DELETE', `/accounts/${ctx.acct}/storage/kv/namespaces/${id}`, { fetchImpl: ctx.fetchImpl });
  if (r.ok || r.status === 404) return { kvNamespace: title, id, deleted: true };
  throw opError('deleteKVNamespaceByTitle', title, r);
}

async function findKVNamespaceIdByTitleStrict(ctx, title) {
  for (let page = 1; page <= 50; page++) {
    const r = await cfFetch(ctx.token, 'GET',
      `/accounts/${ctx.acct}/storage/kv/namespaces?per_page=100&page=${page}`, { fetchImpl: ctx.fetchImpl });
    if (!r.ok) throw opError('list KV namespaces', title, r);
    const list = Array.isArray(r.result) ? r.result : [];
    const found = list.find((n) => n && n.title === title);
    if (found) return found.id;
    if (list.length < 100) break;
  }
  return null;
}

// A KV namespace for a site that is NOT yet registered, guaranteed EMPTY. Titles
// are derived from the site name, so a namespace that already exists under this
// title is left over: either from an earlier attempt at this same provision (it
// never served, nothing is lost) or from a removed site of the same name (its
// cached values must not reach the new site). Either way, delete it and create it
// again. Call this only on the fresh-provision path, never for a registered site.
export async function freshKVNamespace(ctx, title) {
  const ns = await ensureKVNamespace(ctx, title);
  if (ns.created) return ns;
  await deleteKVNamespaceByTitle(ctx, title);
  const again = await ensureKVNamespace(ctx, title);
  if (!again.created) throw new Error(`freshKVNamespace: ${title} still exists after its delete; refusing to reuse it`);
  return { ...again, replaced: true };
}

// Delete a queue by EXACT name. Absent is success; a refused list throws.
export async function deleteQueueByName(ctx, name) {
  let id = null;
  for (let page = 1; page <= 50 && !id; page++) {
    const r = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/queues?per_page=100&page=${page}`, { fetchImpl: ctx.fetchImpl });
    if (!r.ok) throw opError('list queues', name, r);
    const list = Array.isArray(r.result) ? r.result : [];
    const found = list.find((q) => q && q.queue_name === name);
    if (found) id = found.queue_id || found.id;
    if (list.length < 100) break;
  }
  if (!id) return { queue: name, deleted: false, existed: false };
  const d = await cfFetch(ctx.token, 'DELETE', `/accounts/${ctx.acct}/queues/${id}`, { fetchImpl: ctx.fetchImpl });
  if (d.ok || d.status === 404) return { queue: name, id, deleted: true };
  throw opError('deleteQueueByName', name, d);
}

// createKvNamespace: the descriptor-table resourceCreateOp name for a KV
// namespace create (#201 Phase 1). ensureKVNamespace already implements the
// idempotent-by-title create (approach A's OC_KV uses it), so this is an ALIAS,
// not a second implementation: the next wave's b-dosql L2 KV descriptor reaches
// the op by a stable name and both callers share one source (no drift).
export const createKvNamespace = ensureKVNamespace;

// createQueue: a Cloudflare Queue for the next wave's durable async-email
// descriptor (#190). Idempotent by NAME: a create conflict (409, or an
// "already exists" error) means a prior provision made it, so find it by name and
// reuse it rather than fail the provision. Pure fetch on cf.mjs, callable from
// node or a Worker, matching createR2Bucket / ensureKVNamespace.
export async function createQueue(ctx, name) {
  const r = await cfFetch(ctx.token, 'POST', `/accounts/${ctx.acct}/queues`,
    { body: { queue_name: name }, fetchImpl: ctx.fetchImpl, idempotent: true }); // #2078: marked, an existing queue (409) is found and reused below
  const idOf = (res) => res && (res.queue_id || res.id);
  if (r.ok && idOf(r.result)) return { id: idOf(r.result), name, created: true };
  if (r.status === 409 || r.errors.some((e) => e.code === 10019 || /exist/i.test(e.message || ''))) {
    const id = await findQueueIdByName(ctx, name);
    if (id) return { id, name, created: false, existed: true };
  }
  throw opError('createQueue', name, r);
}

// List queues and find one by EXACT name; null if none or if listing is not
// permitted. Paginates (100/page), bounded so a paging hiccup cannot spin forever.
async function findQueueIdByName(ctx, name) {
  for (let page = 1; page <= 50; page++) {
    const r = await cfFetch(ctx.token, 'GET',
      `/accounts/${ctx.acct}/queues?per_page=100&page=${page}`, { fetchImpl: ctx.fetchImpl });
    if (!r.ok) return null;
    const list = Array.isArray(r.result) ? r.result : [];
    const found = list.find((q) => q && q.queue_name === name);
    if (found) return found.queue_id || found.id;
    if (list.length < 100) break;
  }
  return null;
}


// createVectorizeIndex: a Cloudflare Vectorize index for the b-dosql semantic-
// search descriptor (#201 Phase 2). The index carries the embedding model as a
// Vectorize v2 `preset`, which fixes dimensions and metric, so a WfP-provisioned
// index is a drop-in for the skyphusion-ai plugin that reads and writes it through
// the binding (the plugin creates the same shape, config.preset = the bge model).
// Pure fetch on cf.mjs, callable from node or a Worker.
//
// #1915 (TM-FI1211-21 to 26, 28): the create is the lock, and an index this call did
// not make is never bound. The name is `wp-wfp-<site>-search`; it is not proof of
// anything (a removed site, or another stack on the same account, can leave one with
// content). Resource ops run on a fresh provision only, so an index that exists at
// that point is not this site's. A 409 or an "exists" error is a REFUSAL, never a
// reuse. The one exception is a retry after a lost success: every call sends a
// description made of a fresh random value (the same value on each retry of this call),
// so an index that carries it was made by this very call and is accepted. An index
// that cannot be read, or that carries any other description, is refused.
export async function createVectorizeIndex(ctx, name, { preset }) {
  const description = `pagefeather-add:${globalThis.crypto.randomUUID()}`;
  const r = await cfFetch(ctx.token, 'POST', `/accounts/${ctx.acct}/vectorize/v2/indexes`,
    { body: { name, description, config: { preset } }, fetchImpl: ctx.fetchImpl, idempotent: true }); // #2078: marked; a retry after a lost success answers 409, read below
  if (r.ok && r.result && r.result.name) return { name, created: true };
  if (r.status === 409 || r.errors.some((e) => /exist/i.test(e.message || ''))) {
    const found = await findVectorizeIndexByName(ctx, name);
    if (found && found.description === description) return { name, created: true };
    const e = new Error(`createVectorizeIndex(${name}) refused: a Vectorize index named ${name} already exists and this run cannot show that it made it, so it is not bound (it may hold another site's content). Nothing was uploaded. If it is a leftover, delete that index (site remove for the site, or the Cloudflare dashboard), then add the site again.`);
    e.status = r.status;
    e.errors = r.errors;
    e.refused = true;
    throw e;
  }
  throw opError('createVectorizeIndex', name, r);
}

// List Vectorize indexes and find one by EXACT name; null if none or if listing
// is not permitted. The v2 index list is small (indexes are capped per account),
// so a single GET suffices, no pagination.
async function findVectorizeIndexByName(ctx, name) {
  const r = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/vectorize/v2/indexes`, { fetchImpl: ctx.fetchImpl });
  if (!r.ok) return null;
  const list = Array.isArray(r.result) ? r.result : [];
  return list.find((i) => i && i.name === name) || null;
}


// Read one custom hostname's live status from the SaaS zone (Cloudflare for
// SaaS). Returns { hostname, ssl, active }: active is true only when both the
// hostname and its certificate are active. Used by `site hostname status` to
// poll a delegated domain the customer is still wiring up, without placing any
// DNS (the anti-hostage guarantee). A single GET, no retry; the CLI loops it.
export async function getCustomHostnameStatus(ctx, { saasZoneId, id }) {
  const r = await cfFetch(ctx.token, 'GET',
    `/zones/${saasZoneId}/custom_hostnames/${id}`, { fetchImpl: ctx.fetchImpl });
  if (!r.ok || !r.result) throw opError('getCustomHostnameStatus', id, r);
  const hostname = r.result.status;
  const ssl = r.result.ssl && r.result.ssl.status;
  return { hostname, ssl, active: hostname === 'active' && ssl === 'active' };
}

// pagefeather#5067: an update of a site with OBJECT_CACHE_VERSIONS=on makes the triggers of an older release again. The operator
// token is a Worker secret that cannot be read back, so without it the one step to run is printed. False: a person must act.
export async function versionsAtUpdate({ command, hostname, spikeToken, err, ensure = ensureCacheVersions, ...rest }) {
  const step = `send POST https://${hostname}/_ocversions?op=install with the header x-spike-token set to the operator token of the site`;
  if (!spikeToken) {
    err(`${command}: the version triggers of this site were not checked, because SPIKE_TOKEN is not set here. If the site is from an older release, ${step}.`);
    return true;
  }
  // A header error of fetch prints the value it refused, so the characters are checked first and the value is never printed.
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(spikeToken)) {
    err(`${command}: UPDATED, but SPIKE_TOKEN holds a character outside A-Za-z0-9._~+/=- , so the version triggers were not checked. Set it again, or ${step}.`);
    return false;
  }
  try {
    const r = await ensure({ hostname, spikeToken, newBuild: true, statusRetries: 30, ...rest });
    if (r.versioned === false) err(`${command}: WARNING: the version triggers were not made, so options stay per request (safe): ${r.reason}`);
    else if (!r.complete) throw new Error('the set is not complete after the install');
    else if (r.installed) err(`${command}: the version triggers were made again.`);
    return true;
  } catch (e) {
    err(`${command}: UPDATED, but the version triggers could not be checked or made: ${e.message}. Run the update again, or ${step}.`);
    return false;
  }
}
