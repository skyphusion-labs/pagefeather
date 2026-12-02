// hb1202 #1607: the arena is ON by default, so every scripted provisioning path must be able to turn it OFF.
// aVars and aBindings render LAZY_ARENA only when asked, "on" or "off"; anything else is refused before any IO.
//   node deploy/provision/tests/lazy-arena-test.mjs
const m = await import('../wp-site-config.mjs');
const vend = await import('../../oneclick/vendor/provision/wp-site-config.mjs');
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const text = (bs, n) => { const b = (bs || []).find((x) => x && x.type === 'plain_text' && x.name === n); return b ? b.text : null; };
const render = (mod, env) => mod.aBindings({ mediaBucket: 'b', hyperdriveId: 'HDID', siteOrigin: 'https://s.example', ...mod.lazyArenaInputs(env) });
const tryRender = (mod, env) => { try { return render(mod, env); } catch (e) { return { error: e.message }; } };
for (const [label, mod] of [['provision', m], ['vendored copy', vend]]) {
  let r = tryRender(mod, {});
  ok(`${label}: unset adds no LAZY_ARENA (the Worker default, on)`, !r.error && text(r, 'LAZY_ARENA') === null);
  r = tryRender(mod, { LAZY_ARENA: '' });
  ok(`${label}: empty adds no LAZY_ARENA`, !r.error && text(r, 'LAZY_ARENA') === null);
  r = tryRender(mod, { LAZY_ARENA: 'off' });
  ok(`${label}: off renders LAZY_ARENA = off`, !r.error && text(r, 'LAZY_ARENA') === 'off');
  r = tryRender(mod, { LAZY_ARENA: 'on' });
  ok(`${label}: on renders LAZY_ARENA = on`, !r.error && text(r, 'LAZY_ARENA') === 'on');
  for (const bad of ['yes', 'ON', '1', 'false', ' off']) {
    r = tryRender(mod, { LAZY_ARENA: bad });
    ok(`${label}: ${JSON.stringify(bad)} is refused and names the setting`, !!r.error && /LAZY_ARENA must be on, off or unset/.test(r.error));
  }
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
