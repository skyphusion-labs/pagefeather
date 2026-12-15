// before/after of the boot's file-node step: eager (the old loop) against the lazy tree mount, on a REAL php-wasm MEMFS.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
const B2 = process.argv[2];
const require = createRequire(B2 + "/package.json");
globalThis.require ??= require;
const { loadPHPRuntime, PHP, __private__dont__use } = require("@php-wasm/universal");
const { createLfs } = await import(B2 + "/index/lazy-fs.mjs");
const P = await import(B2 + "/index/packs.mjs");
const d = mkdtempSync(tmpdir() + "/nb-"); writeFileSync(d + "/l.mjs", readFileSync(B2 + "/vendor/php_8_3.js", "utf8"));
const wasm = new WebAssembly.Module(readFileSync(B2 + "/vendor/php_8_3.wasm"));
const loader = await import(d + "/l.mjs");
async function fresh() {
  const id = await loadPHPRuntime(loader, { ENV: {}, instantiateWasm(i, done) { const inst = new WebAssembly.Instance(wasm, i); done(inst, wasm); return inst.exports; } });
  return new PHP(id);
}
const NS = +process.env.NS || 6800, NO = +process.env.NO || 1550;
const nm = (n, pre) => Array.from({ length: n }, (_, i) => pre + "/d" + (i % 60) + "/sub" + (i % 20) + "/f" + i + ".php");
const SITE = { dirs: ["wordpress", "wordpress/empty"], files: Object.fromEntries(nm(NS, "wordpress/wp-content/plugins").map((n) => [n, [0, 5000]])) };
const OC = { files: Object.fromEntries(nm(NO, "wordpress").map((n) => [n + ".bin", [0, 9000]])) };
const OCD = "/internal/shared/opcache";
const mode = process.argv[3];
const reps = +process.env.REPS || 5;
const out = [];
for (let r = 0; r < reps; r++) {
  const php = await fresh();
  const FS = php[__private__dont__use].FS;
  php.mkdir("/internal/shared");
  const stats = { inflates: 0, inflateBytes: 0, reinflates: 0, lazyWrites: 0, opRewrites: 0 };
  const lfs = createLfs(() => ({}));
  const packs = { remotePacks: { seg: () => null, data: () => null }, sitePacks: { data: () => null }, siteHooks: { pinMode: () => "read" }, segFiles: new Map() };
  const made = new Set();
  const mkdirp = (dir) => { if (made.has(dir)) return; php.mkdir(dir); made.add(dir); };
  const h0 = process.memoryUsage().heapUsed;
  const c0 = process.cpuUsage(); const t0 = performance.now();
  if (mode === "eager") {
    for (const d2 of SITE.dirs) mkdirp("/" + d2);
    for (const [name, [, size]] of Object.entries(SITE.files)) { const full = "/" + name; mkdirp(full.slice(0, full.lastIndexOf("/"))); P.remoteSiteFile(FS, full, name, size, packs, lfs, stats); }
    for (const [name, [, size]] of Object.entries(OC.files)) { const full = OCD + "/" + name; mkdirp(full.slice(0, full.lastIndexOf("/"))); P.remoteFile(FS, full, name, size, packs, lfs, stats); }
  } else {
    P.mountRemoteSite(FS, SITE, packs, lfs, stats);
    mkdirp(OCD);
    P.mountRemoteOpcache(FS, OCD, OC, packs, lfs, stats);
  }
  const t1 = performance.now(); const c1 = process.cpuUsage(c0);
  // a request's share: look up and stat about a quarter of the site files and 1 in 5 OPcache files
  let touched = 0;
  const sn = Object.keys(SITE.files), on = Object.keys(OC.files);
  for (let i = 0; i < sn.length; i += 4) { FS.stat("/" + sn[i]); touched++; }
  for (let i = 0; i < on.length; i += 5) { FS.stat(OCD + "/" + on[i]); touched++; }
  const t2 = performance.now(); const c2 = process.cpuUsage(c0);
  out.push({ r, mountMs: +(t1 - t0).toFixed(1), mountCpuMs: +((c1.user + c1.system) / 1000).toFixed(1), touchCpuMs: +(((c2.user + c2.system) - (c1.user + c1.system)) / 1000).toFixed(1), touched, heapKiB: Math.round((process.memoryUsage().heapUsed - h0) / 1024) });
}
const med = (k) => out.map((o) => o[k]).sort((a, b) => a - b)[Math.floor(out.length / 2)];
console.log(JSON.stringify({ mode, NS, NO, runs: out.map((o) => o.mountMs), cpu: out.map((o) => o.mountCpuMs), minMountCpuMs: Math.min(...out.map((o) => o.mountCpuMs)), medianMountCpuMs: med("mountCpuMs"), medianTouchCpuMs: med("touchCpuMs"), medianHeapKiB: med("heapKiB") }));
