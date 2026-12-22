import{readFile as _r}from"node:fs/promises";var Me=["completed","failed","refused","partial"],wn=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function tt(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Me[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!wn.includes(n.error?.kind)))return{kind:"unknown"};let i={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(i.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:i}}function nt(e,{share:t=!0}={}){let n=new Map;return async(i,o,{signal:d,principal:m,digest:h}={})=>{let f=JSON.stringify([i,o]);if(d?.aborted)return{kind:"unknown"};let g=n.get(f);if(!g){let b=[...n.values()].filter(w=>w.tenant===i).length;if(n.size>=4||b>=2)return{kind:"busy"};g=Object.assign(new Set,{tenant:i}),n.set(f,g)}if(g.size>=32||[...g].some(b=>b.controller.signal.aborted))return{kind:"busy"};let u=t?g.values().next().value:void 0;if(!u){let b=new AbortController,w=Promise.resolve().then(()=>e(i,o,{signal:b.signal,principal:m,digest:h})).finally(()=>{g.delete(u),g.size===0&&n.delete(f)});u={controller:b,promise:w,callers:0},g.add(u)}u.callers++;let y;try{if(!d)return await u.promise;let b=new Promise(w=>{y=()=>w({kind:"unknown"}),d.addEventListener("abort",y,{once:!0}),d.aborted&&y()});return await Promise.race([u.promise,b])}finally{y&&d.removeEventListener("abort",y),u.callers--,u.callers===0&&d?.aborted&&u.controller.abort()}}}import{readFile as $n}from"node:fs/promises";import{isAbsolute as it,join as He}from"node:path";import{pathToFileURL as Rn}from"node:url";import{fileURLToPath as An}from"node:url";import{isAbsolute as Sn}from"node:path";var Tn=new Set(["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"]);function Nn(e,t){return Object.hasOwn(e,"HOME")?Object.keys(e).length===1&&e.HOME===t&&!t.includes("\0"):Object.entries(e).every(([n,i])=>Tn.has(n)&&typeof i=="string"&&!i.includes("\0"))}function _n(e,t){let n;try{n=JSON.parse(e)}catch{return{kind:"invalid_result"}}return!n||n.schema!==1||![0,1,2,3].includes(t)||n.code!==t||n.ok!==(t===0)||typeof n.command!="string"&&!(n.command===null&&t===2&&n.error?.kind==="refused")||t!==0&&typeof n.error?.kind!="string"?{kind:"invalid_result"}:{kind:"result",result:n}}async function rt(e){let{node:t,entry:n,args:i,cwd:o,env:d,timeout:m=3e4,maxBytes:h=1048576,signal:f}=e??{};if(!d||typeof d!="object"||Array.isArray(d))return{kind:"invalid_configuration"};let g={...d};if(![t,n,o].every(_=>typeof _=="string"&&Sn(_))||!Array.isArray(i)||i.some(_=>typeof _!="string"||_.includes("\0"))||!Nn(g,o)||!Number.isSafeInteger(m)||m<1||m>36e5||!Number.isSafeInteger(h)||h<1||h>16777216)return{kind:"invalid_configuration"};if(f?.aborted)return{kind:"unknown"};let u;try{if(!(await Deno.stat(n)).isFile)return{kind:"spawn_failed"};if(f?.aborted)return{kind:"unknown"};let _=An(new URL("./node-runner.mjs",import.meta.url));u=new Deno.Command(t,{args:[_,String(m),n,...i],cwd:o,clearEnv:!0,env:g,stdin:"null",stdout:"piped",stderr:"piped"}).spawn()}catch{return{kind:"spawn_failed"}}let y=[],b=!1,w,D,v=new Promise(_=>{let O=()=>{if(b)return;b=!0;try{u.kill("SIGTERM")}catch{}for(let x of y)x.cancel().catch(()=>{});let I=setTimeout(()=>{try{u.kill("SIGKILL")}catch{}},1e3);u.status.then(()=>{clearTimeout(I),_({kind:"unknown"})},()=>{clearTimeout(I),_({kind:"unknown"})})};w=setTimeout(O,m+1e3),D=O}),M=()=>D();f?.addEventListener("abort",M,{once:!0}),f?.aborted&&M();async function C(_,O){let I=_.getReader();y.push(I);let x=[],F=0;for(;;){let{done:B,value:V}=await I.read();if(B)break;if(F+=V.length,F>h)return D(),"";O&&x.push(V)}if(!O||b)return"";let re=new Uint8Array(F),ie=0;for(let B of x)re.set(B,ie),ie+=B.length;return new TextDecoder().decode(re)}async function q(){try{let[_,,O]=await Promise.all([C(u.stdout,!0),C(u.stderr,!1),u.status]);if(b||!O.success&&O.code>=124||O.signal)return{kind:"unknown"};let I=_n(_,O.code);return I.kind==="result"?I:{kind:"unknown"}}catch{return D(),await v}}try{return await Promise.race([q(),v])}finally{clearTimeout(w),f?.removeEventListener("abort",M)}}async function ot({packageRoot:e,version:t,node:n,sites:i,environment:o=process.env}){if(![e,n].every(u=>typeof u=="string"&&it(u)))throw new Error("Invalid CLI configuration");let d=JSON.parse(await $n(He(e,"package.json"),"utf8"));if(d.name!=="pagefeather"||d.version!==t||d.bin?.pagefeather!=="bin/pagefeather.mjs")throw new Error("Unexpected CLI package");let m=u=>import(Rn(He(e,u)).href),h=await m("deploy/provision/grammar.mjs"),{cloudflare:f}=await m("deploy/provision/cloudflare-edges.mjs");if(!h.SITE_VERBS?.includes("status")||!Array.isArray(h.WRITE_VERBS)||h.WRITE_VERBS.includes("status")||!f.verbs.status)throw new Error("CLI status metadata unavailable");let g=new Map;for(let u of i){if(![u.tenant,u.id,u.name].every(b=>typeof b=="string"&&/^[a-z0-9][a-z0-9-]*$/.test(b))||!it(u.stateDir)||u.edge!=="cloudflare"||!/^[A-Z][A-Z0-9_]*$/.test(u.tokenEnv)||!/^[a-f0-9]{32}$/i.test(u.accountId))throw new Error("Invalid site configuration");let y=JSON.stringify([u.tenant,u.id]);if(g.has(y))throw new Error("Duplicate site configuration");g.set(y,{...u})}return nt(async(u,y,{signal:b})=>{let w=g.get(JSON.stringify([u,y]));if(!w)return{kind:"not_found"};let D=o[w.tokenEnv];if(typeof D!="string"||!D)return{kind:"unavailable"};let v={CLOUDFLARE_API_TOKEN:D,CLOUDFLARE_ACCOUNT_ID:w.accountId},M=await rt({node:n,entry:He(e,"bin/pagefeather.mjs"),cwd:e,args:["site","status",w.name,"--edge",w.edge,"--state",w.stateDir,"--json"],env:v,timeout:1e4,maxBytes:65536,signal:b});if(M.kind!=="result")return{kind:"unknown"};let C=M.result;return tt({kind:"status",siteId:y,outcome:Me[C.code],cli:{...C,error:C.error??null,state:C.result?.report?.state}},y)})}import{DatabaseSync as vn}from"node:sqlite";function ye(e,t=""){return{async lookup(n){let i=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(i.length!==1)return null;let o=i[0];if(!["tenant","principal","expires_at","revoked_at"].every(m=>Object.hasOwn(o,m)))throw new Error("Invalid token row");let d=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[o.tenant,o.principal]);return{tenant:o.tenant,principal:o.principal,expiresAt:o.expires_at,revokedAt:o.revoked_at,grants:d}}}}var G=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function st(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new G("unavailable",{cause:new Error("Invalid statement")});return e}var at=new WeakSet;function l(e,...t){let n=e[0],i=[];t.forEach((d,m)=>{if(d!==null&&typeof d=="object"){if(!at.has(d))throw new Error("Invalid SQL value");n+=d.sql,i.push(...d.params)}else n+="?",i.push(d);n+=e[m+1]});let o=Object.freeze({sql:n,params:Object.freeze(i)});return at.add(o),o}var $=l`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`;function ct(e){let t=new vn(e);return t.exec("PRAGMA foreign_keys = ON"),{db:t,...ye((n,i)=>t.prepare(n).all(...i)),close:()=>t.close()}}function be(e){e.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");function t(n){let{sql:i,params:o}=st(n),d=e.prepare(i);return d.columns().length?{rows:d.all(...o).map(m=>({...m})),changes:0}:{rows:[],changes:Number(d.run(...o).changes)}}return{async atomic(n){if(!Array.isArray(n)||!n.length||e.isTransaction)throw new G("unavailable");let i=!1;try{e.exec("BEGIN IMMEDIATE");let o=n.map(t);return i=!0,e.exec("COMMIT"),o}catch(o){let d=e.isTransaction;try{d&&e.exec("ROLLBACK")}catch{throw new G("unknown",{cause:o})}throw new G(i&&!d?"unknown":"unavailable",{cause:o})}},async read(n){try{return{rows:t(n).rows,changes:0}}catch(i){throw new G("unavailable",{cause:i})}}}}function ke(e,t,{limit:n=50,cursor:i=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let o=null;if(i!==null){if(typeof i!="string"||i.length>256||!/^[A-Za-z0-9_-]+$/.test(i))throw new Error("Invalid cursor");try{o=JSON.parse(atob(i.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(o)||o.length!==2||!Number.isSafeInteger(o[0])||typeof o[1]!="string"||!/^[a-f0-9-]{36}$/.test(o[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(o?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...o?[o[0],o[0],o[1]]:[],n+1],page(d){let m=d.slice(0,n),h=m.at(-1);return{operations:m,nextCursor:d.length<=n?null:btoa(JSON.stringify([h.created,h.id])).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"")}}}}function lt(e){let t=e.prepare("SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?");return{get(n,i,o){return t.get(n,i,o)??null},historyPage(n,i,o){let d=ke(n,i,o);return d.page(e.prepare(d.sql).all(...d.params))}}}var R=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),we=Object.freeze([R.packagesWrite,R.testChange]),pe=Object.freeze([R.write,R.restore,R.remove,R.deleteData]),Dn=new Map([["write",R.write],["restore",R.restore],["remove",R.remove],["delete_data",R.deleteData]]);function dt(e){try{return Dn.get(JSON.parse(e)?.command)??null}catch{return null}}var On=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function fe(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:On.has(e.error?.kind)?e.error.kind:"execution"}),t}async function ut(e,t,n,i){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let o=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),d=Array.from(new Uint8Array(o),m=>m.toString(16).padStart(2,"0")).join("");return await xn(e,d,n,i)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function xn(e,t,{tenant:n,site:i,action:o},d){let m;try{m=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!m||m.revokedAt!==null||!Number.isFinite(m.expiresAt)||m.expiresAt<=(d??Date.now()))return{allowed:!1,kind:"unauthenticated"};let h=f=>typeof f=="string"&&f.length>0;return!h(m.tenant)||!h(m.principal)||!Array.isArray(m.grants)||m.grants.some(f=>!f||typeof f!="object"||!h(f.action)||!(f.site===null||h(f.site)))?{allowed:!1,kind:"store_unavailable"}:!h(n)||m.tenant!==n||!h(o)||!(i===null||h(i))||!m.grants.some(f=>f.action===o&&f.site===i)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:m.principal,tenant:m.tenant}}var pt=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
@media (prefers-color-scheme: dark) { :root { --accent: #a8c7fa; --on-accent: #062e6f; } }
body { margin: 0; font: 1rem/1.5 system-ui, sans-serif; }
main { max-width: 40rem; margin: 0 auto; padding: 1rem; }
h1, h2 { line-height: 1.2; }
dt { font-weight: 600; margin-top: .75rem; }
dt, dd { overflow-wrap: anywhere; }
dd { margin: 0; }
/* A stored value is read only, so it has no box that looks like an input. */
.stored { padding-left: .75rem; white-space: pre-wrap; direction: ltr; unicode-bidi: isolate; }
.mark { padding-left: .75rem; font-size: .875rem; font-style: italic; }
.site { font-size: 1.75rem; font-weight: 700; line-height: 1.3; }
.note { border-left: .25rem solid var(--accent); padding-left: .75rem; }
.code { font: 700 1.5rem ui-monospace, monospace; }
button { font: inherit; padding: .6rem 1rem; margin: .5rem .5rem 0 0; cursor: pointer; color: inherit; background: transparent;
  border: 2px solid var(--accent); border-radius: .25rem; }
button.primary { background: var(--accent); color: var(--on-accent); }
button:disabled { cursor: progress; opacity: .6; }
a { color: var(--accent); }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
[hidden] { display: none !important; }
`,ft=String.raw`export const TEXT_LIMIT = 200;

// A character that a person cannot see, or cannot tell from a space. U+2800 and
// U+FFFC show as a blank or a box.
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\uFFFC]|(?! )\p{Zs}/gu;

function codePoint(char) {
  const hex = char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
  return hex.length > 4 ? '\\u{' + hex + '}' : '\\u' + hex;
}

// The text to show for a value. Each hidden character becomes its code point.
// cut and replaced say that the text is not exactly the value. spaced and
// decomposed say that a person can read it as a different value.
export function clean(value, limit = TEXT_LIMIT) {
  let replaced = false;
  const source = String(value);
  const all = Array.from(source.replace(HIDDEN, char => {
    replaced = true;
    return codePoint(char);
  }));
  const cut = all.length > limit;
  return { text: all.slice(0, limit).join(''), cut, replaced, spaced: /^ | $| {2}/.test(source),
    decomposed: source !== source.normalize('NFC') };
}

export const byId = id => document.getElementById(id);
export const say = text => { byId('status').textContent = text; };

// One row of a list. The marks stand outside the value, so no stored text can
// look like a mark. The result is false if the row does not show all of it exactly.
export function fact(list, label, value, stored = false, kind = '') {
  const name = clean(label, 64), shown = clean(value);
  const term = document.createElement('dt'), detail = document.createElement('dd');
  term.textContent = name.text;
  detail.textContent = shown.text;
  if (stored) detail.className = 'stored';
  list.append(term, detail);
  const either = flag => name[flag] || shown[flag];
  const doubts = [either('cut') && 'Cut. Not all of it is shown.', either('replaced') && 'Hidden characters are shown as codes.',
    either('spaced') && 'Has a space at an end, or two spaces together.',
    either('decomposed') && 'Has accents in an unusual form.'].filter(Boolean);
  const marks = [kind, ...doubts].filter(Boolean).join(' ');
  if (marks) {
    const mark = document.createElement('dd');
    mark.className = 'mark';
    mark.textContent = marks;
    list.append(mark);
  }
  return !doubts.length;
}

export const fromBase64 = text =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
export const toBase64 = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer)))
  .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

// One POST to a passkey route of this origin. 'lost' means that no reply arrived.
export async function post(api, step, body) {
  try {
    const response = await fetch(api + step, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), credentials: 'omit', cache: 'no-store', redirect: 'error' });
    const value = await response.json();
    return response.ok ? { ...value, kind: 'ok' } : { retryAfter: value.error.retryAfter, kind: value.error.kind };
  } catch { return { kind: 'lost' }; }
}

export const messages = Object.freeze({
  waiting: 'Wait. Follow the passkey request of your browser.',
  stopped: 'The passkey step did not finish. Nothing changed. You can try again.',
  refused: 'The service refused this. Nothing changed.',
  unavailable: 'The service did not answer. Nothing changed. You can try again.',
  unreadable: 'This page cannot read the reply of the service. Nothing changed. Load this page again.',
  unknown: 'The result is not known. Do not send it again. Ask the operator to read the state.',
});

// The service allows a few open requests only. retryAfter is in milliseconds.
// The page says when to try again and never tries by itself.
export function limitedText(retryAfter, action) {
  const wait = Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 300000 ? retryAfter : 300000;
  const seconds = Math.ceil(wait / 1000);
  const at = new Date(Date.now() + seconds * 1000).toISOString().slice(11, 19);
  return 'Too many passkey requests are open. Nothing changed. Wait ' + seconds + ' seconds, until ' + at +
    ' UTC, then ' + action + '.';
}

// The text for a failed step that writes. A lost reply can hide a change.
export function failureText(kind) {
  if (kind === 'lost' || kind === 'unknown') return messages.unknown;
  return kind === 'unavailable' ? messages.unavailable : messages.refused;
}
`,ht=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

const api = document.querySelector('main').dataset.api, button = byId('register');
const noLink = 'Open the one-time link that the operator gave you.';
const check = 'Check the WordPress admin address. Then press the button again.';
// Make a new challenge before the old one ends. The server decides expiry.
const FRESH = 240000;
let link = '', kept = null, shown = '';

function stop(text, again) {
  say(text);
  button.hidden = !again;
  button.disabled = false;
}

async function begin() {
  return { ...await post(api, 'registration/begin', { link }), at: performance.now() };
}

// The begin step adds no passkey, so a person can safely try it again.
function closed(begun) {
  if (begun.kind === 'limited') return stop(limitedText(begun.retryAfter, 'press the button again'), true);
  if (begun.kind === 'refused') return stop(messages.refused, false);
  return stop(messages.unavailable, true);
}

function show(begun) {
  shown = begun.adminOrigin;
  byId('site-address').textContent = clean(shown, 300).text;
  byId('address').hidden = false;
  kept = begun;
}

// The person sees the stored admin address before any passkey is made.
async function load() {
  say('');
  const begun = await begin();
  if (begun.kind !== 'ok') return closed(begun);
  show(begun);
  button.hidden = false;
}

// The secret is in the fragment, so the browser does not send it with the page
// request. Remove it from the address bar and the history at once.
function readLink() {
  const value = location.hash.slice(1);
  if (value) history.replaceState(null, '', location.pathname);
  link = /^[A-Za-z0-9_-]{43}$/.test(value) ? value : '';
  kept = null;
  shown = '';
  byId('address').hidden = true;
  button.hidden = true;
  button.disabled = false;
  if (link) return load();
  say(noLink);
}
addEventListener('hashchange', readLink);
readLink();

button.addEventListener('click', async () => {
  button.disabled = true;
  say(messages.waiting);
  const begun = kept && performance.now() - kept.at < FRESH ? kept : await begin();
  kept = null;
  if (begun.kind !== 'ok') return closed(begun);
  if (begun.adminOrigin !== shown) {
    show(begun);
    return stop(check, true);
  }
  let made;
  try {
    const options = begun.options;
    made = await navigator.credentials.create({ publicKey: { ...options, challenge: fromBase64(options.challenge),
      user: { ...options.user, id: fromBase64(options.user.id) } } });
  } catch { return stop(messages.stopped, true); }
  const done = await post(api, 'registration/finish', { link, nonce: begun.nonce, credentialId: toBase64(made.rawId),
    clientDataJSON: toBase64(made.response.clientDataJSON),
    attestationObject: toBase64(made.response.attestationObject) });
  if (done.kind !== 'ok') return stop(failureText(done.kind), done.kind !== 'lost' && done.kind !== 'unknown');
  link = '';
  button.hidden = true;
  say('');
  byId('code').textContent = done.shortCode;
  byId('done').hidden = false;
  byId('done-title').focus();
});
`,mt=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

const { api, operation: operationId } = document.querySelector('main').dataset;
const confirmButton = byId('confirm'), refuseButton = byId('refuse'), buttons = [confirmButton, refuseButton];
const TEST_ACTION = 'packages.test_change';
const MEMBER_LIMIT = 20;
// The waits before each repeat of a finish step that is not final. Then it stops.
const RETRY_WAITS = [1000, 2000, 4000];
// Make a new challenge before the old one ends. The server decides expiry.
const FRESH = 240000;
const gone = 'This change cannot be shown. It may have expired or been decided already, or this link is for a different site. Nothing changed.';
const changed = 'The stored change is not the same as the one shown. Read it again, then decide.';
let ceremony = null, shown = '';

const time = value => Number.isFinite(value) ? new Date(value).toISOString() : 'Unknown';
const enable = on => { for (const button of buttons) button.disabled = !on; };
const remove = () => { for (const button of buttons) button.hidden = true; };

// The members of the stored request, one row each.
function members(request) {
  return request && typeof request === 'object' && !Array.isArray(request)
    ? Object.entries(request) : [['value', request]];
}

function render(change) {
  shown = JSON.stringify(change);
  const test = change.action === TEST_ACTION, all = members(change.request);
  const address = clean(change.adminOrigin, 300);
  byId('site-address').textContent = address.text;
  // A request that is not a plain object has no names, so a row would need a made-up one.
  const object = Boolean(change.request) && typeof change.request === 'object' && !Array.isArray(change.request);
  let exact = object && !(address.cut || address.replaced);
  byId('items').textContent = test ? 'Packages in this change: 0' : 'Packages in this change: not shown';
  byId('test-note').hidden = !test;
  const request = byId('request');
  request.replaceChildren();
  for (const [name, value] of all.slice(0, MEMBER_LIMIT)) {
    // Text and data can read the same, so data has a mark.
    const data = typeof value !== 'string';
    exact = fact(request, name, data ? JSON.stringify(value) : value, true, data ? 'Data, not text.' : '') && exact;
  }
  const details = byId('details');
  details.replaceChildren();
  for (const [label, value] of [['Change ID', change.changeId], ['Operation ID', change.operationId],
    ['Action', change.action], ['SHA-256 of the stored change', change.digest]]) {
    exact = fact(details, label, value, true) && exact;
  }
  fact(details, 'Created (UTC)', time(change.created));
  fact(details, 'Expires (UTC)', time(change.expiresAt));
  // Show no confirm button for a change that this page cannot show in full.
  let blocked = '';
  if (!test || all.length > MEMBER_LIMIT) {
    blocked = 'This page cannot show all of this change, so you cannot confirm it here.';
  } else if (!exact) {
    blocked = 'This page cannot show this change exactly, so you cannot confirm it here.';
  } else if (!change.onePersonConfirms) {
    blocked = 'This site needs a second person. This service cannot record two yet, so you cannot confirm this change.';
  }
  byId('blocked').textContent = blocked;
  byId('blocked').hidden = !blocked;
  confirmButton.hidden = Boolean(blocked);
  refuseButton.hidden = false;
  byId('change').hidden = false;
}

async function begin(purpose) {
  let begun = await post(api, 'decision/begin', { operationId, purpose });
  if (begun.kind === 'ok' && !(begun.change && begun.options)) begun = { kind: 'unreadable' };
  return { ...begun, purpose, at: performance.now() };
}

function closed(begun) {
  if (begun.kind === 'limited') {
    say(limitedText(begun.retryAfter, shown ? 'press the button again' : 'load this page again'));
    enable(true);
  } else if (begun.kind === 'unreadable') {
    remove();
    say(messages.unreadable);
  } else if (begun.kind === 'refused') {
    remove();
    say(gone);
  } else {
    say(messages.unavailable);
    enable(true);
  }
}

function finished(purpose, done) {
  remove();
  say('');
  byId('done-title').textContent = purpose === 'confirm' ? 'Confirmed' : 'Refused';
  // Say what the service reported, not what the person asked for.
  let text = 'The service recorded your refusal. This change does not run.';
  if (purpose === 'confirm') {
    text = done.state === 'completed'
      ? 'The service recorded your confirmation. The test change is completed. It started no work.'
      : 'The service recorded your confirmation, but it did not report the end of the test change. ' +
        'The last reported state is running. Do not confirm it again. The next confirmation on this site ends it first.';
  }
  byId('done-text').textContent = text;
  // The address comes from the enrollment in the store, never from the page URL.
  let origin = '';
  try {
    const url = new URL(done.adminOrigin);
    if (url.origin === done.adminOrigin && url.protocol === 'https:') origin = url.origin;
  } catch { /* no link */ }
  const back = byId('back');
  back.hidden = !origin;
  if (origin) back.href = origin + '/?pagefeather_change=' + encodeURIComponent(done.changeId);
  byId('done').hidden = false;
  byId('done-title').focus();
}

// Not final: the confirmation counts, but its end is not stored yet. The same body
// sent again stores it, with no new passkey request. A failed repeat changes nothing.
async function settle(body, done) {
  say('Your confirmation is recorded. Wait. The service is ending the test change.');
  for (const wait of RETRY_WAITS) {
    if (done.final) break;
    await new Promise(resolve => setTimeout(resolve, wait));
    const again = await post(api, 'decision/finish', body);
    if (again.kind === 'ok') done = again;
  }
  return done;
}

async function decide(purpose) {
  enable(false);
  say(messages.waiting);
  const kept = ceremony;
  ceremony = null;
  const begun = kept?.purpose === purpose && performance.now() - kept.at < FRESH ? kept : await begin(purpose);
  if (begun.kind !== 'ok') return closed(begun);
  if (JSON.stringify(begun.change) !== shown) {
    render(begun.change);
    ceremony = begun;
    say(changed);
    return enable(true);
  }
  let assertion;
  try {
    const options = begun.options;
    assertion = await navigator.credentials.get({ publicKey: { ...options, challenge: fromBase64(options.challenge) } });
  } catch {
    ceremony = begun;
    say(messages.stopped);
    return enable(true);
  }
  const body = { operationId, purpose, nonce: begun.nonce,
    credentialId: toBase64(assertion.rawId), clientDataJSON: toBase64(assertion.response.clientDataJSON),
    authenticatorData: toBase64(assertion.response.authenticatorData),
    signature: toBase64(assertion.response.signature) };
  const done = await post(api, 'decision/finish', body);
  if (done.kind === 'ok') return finished(purpose, done.final ? done : await settle(body, done));
  if (done.kind === 'lost' || done.kind === 'unknown') remove();
  else enable(true);
  say(failureText(done.kind));
}

confirmButton.addEventListener('click', () => decide('confirm'));
refuseButton.addEventListener('click', () => decide('refuse'));

say('Reading the stored change.');
const first = await begin('confirm');
if (first.kind === 'ok') {
  ceremony = first;
  render(first.change);
  say('');
  enable(true);
} else {
  closed(first);
}
`;var gt="([A-Za-z0-9_-]{1,256})";var Et=new RegExp("^/passkeys/register/"+gt+"/"+gt+"$");var J=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),In=5,Cn=20,Ln=60,Mn=5,Hn=15,yt=36e5,Wn=10,St=Object.values(R),Fn=[R.operationsRead,R.siteRead,R.preflight,R.approve],jn=St.filter(e=>!Fn.includes(e)),qn=["completed","refused","failed","partial"],Un={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",action:e=>St.includes(e),writeAction:e=>jn.includes(e),outcome:e=>qn.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function S(e,t){for(let[n,i]of Object.entries(t))if(!Un[i](e?.[n]))throw new Error("Invalid store input: "+n)}function de(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return l`${$} + ${e}`}async function Te(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function Fe(e){return(await Te(e)).slice(0,16).match(/.{4}/g).join("-")}var bt=e=>Te(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),Pn=(e,t)=>Te(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),Y=()=>crypto.randomUUID(),K=(...e)=>e.reduce((t,n)=>l`${t} AND ${n}`),he=({token:e,tenant:t,principal:n,site:i,action:o})=>l`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${$} AND g.site = ${i} AND g.action = ${o})`,kt=e=>l`(SELECT principal FROM tokens WHERE digest = ${e})`,We=he({token:l`o.requester_token`,tenant:l`o.tenant`,principal:l`o.principal`,site:l`o.site`,action:l`o.required_action`}),Bn=l`(${we[0]}, ${we[1]})`,wt=l`o.required_action IN (${pe[0]}, ${pe[1]},
  ${pe[2]}, ${pe[3]})`,zn=l`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Ae=l`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Bn}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Se=l`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${$}`,At=l`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Tt(e,{storeId:t,generation:n}){let i=await Ne(e,{storeId:t,generation:n}).writers.get();return i?.store_id===t&&i.generation===n}function Ne(e,{storeId:t,generation:n}){S({storeId:t,generation:n},{storeId:"id",generation:"positive"});let i=l`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,o=async a=>(await e.read(a)).rows,d=async a=>(await o(a))[0]??null;async function m({claimId:a,event:s,tenant:r=null,site:c=null,subject:p,actor:E},k,N,T){S({claimId:a},{claimId:"uuid"}),typeof E=="string"?(S({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let L=await bt({claim_id:a,event:s,tenant:r,site:c,subject:p,actor:E}),j=l`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${a})`,H=[l`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${a}, ${r}, ${c}, ${s}, ${p}, ${E}, ${$}, ${L},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${T} AND ${k}`,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${j}`];for(let U of N(j,a)){if(U.optional){H.push(U.optional);continue}H.push(U,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${j}`)}let Q;try{Q=await e.atomic(H)}catch(U){if(!(U instanceof G)||U.kind!=="unavailable")return{kind:"unknown",claimId:a};try{return{kind:(await d(l`SELECT digest FROM audit WHERE claim_id = ${a}`))?.digest===L?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:a}}}let z=Array.isArray(Q)&&Q.length===H.length?Q[0]?.changes:null;return z===1?{kind:"won",claimId:a}:z===0?{kind:"refused"}:{kind:"unknown",claimId:a}}async function h(a,s,r,c=i){let p=await m(a,s,r,c);return p.kind==="stored"?{kind:"unknown",claimId:a.claimId}:p}let f={tenant:"id",site:"id"},g=(a,s,r,c)=>l`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${s} AND ${c})`,u={add({claimId:a,actor:s,tenant:r}){return S({actor:s,tenant:r},{actor:"id",tenant:"id"}),h({claimId:a,event:"tenant.add",tenant:r,subject:r,actor:s},l`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,c=>[l`INSERT INTO tenants (id) SELECT ${r} WHERE ${c}`])},list:()=>o(l`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${$}) AS tokens
      FROM tenants t ORDER BY t.id`)},y=a=>l`EXISTS (SELECT 1 FROM tenants WHERE id = ${a})`,b={add({claimId:a,actor:s,tenant:r,principal:c}){return S({actor:s,tenant:r,principal:c},{actor:"id",tenant:"id",principal:"id"}),h({claimId:a,event:"principal.add",tenant:r,subject:c,actor:s},l`${y(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})`,p=>[l`INSERT INTO principals (tenant, id) SELECT ${r}, ${c} WHERE ${p}`])}},w={add({claimId:a,actor:s,tenant:r,site:c}){return S({actor:s,tenant:r,site:c},{actor:"id",...f}),h({claimId:a,event:"site.add",tenant:r,site:c,subject:c,actor:s},l`${y(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})`,p=>[l`INSERT INTO sites (tenant, id) SELECT ${r}, ${c} WHERE ${p}`])},list:a=>o(l`SELECT tenant, id FROM sites WHERE tenant = ${a} ORDER BY id`)},D={issue({claimId:a,actor:s,tenant:r,principal:c,digest:p,ttl:E}){S({actor:s,tenant:r,principal:c,digest:p},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let k=de(E,J.token);return h({claimId:a,event:"token.issue",tenant:r,subject:p,actor:s},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${p})`,N=>[l`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${p}, ${r}, ${c}, ${k} WHERE ${N}`])},revoke({claimId:a,actor:s,tenant:r,digest:c}){return S({actor:s,tenant:r,digest:c},{actor:"id",tenant:"id",digest:"digest"}),h({claimId:a,event:"token.revoke",tenant:r,subject:c,actor:s},l`EXISTS (SELECT 1 FROM tokens WHERE digest = ${c} AND tenant = ${r} AND revoked_at IS NULL)`,p=>[l`UPDATE tokens SET revoked_at = ${$} WHERE digest = ${c} AND ${p}`])},list:a=>o(l`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${a} ORDER BY t.principal, t.digest`)};function v({actor:a,tenant:s,principal:r,site:c,action:p}){return S({actor:a,tenant:s,principal:r,action:p},{actor:"id",tenant:"id",principal:"id",action:"action"}),c!==null&&S({site:c},{site:"id"}),{subject:JSON.stringify([r,c,p]),match:l`tenant = ${s} AND principal = ${r} AND site IS ${c} AND action = ${p}`}}let M={list:(a,s)=>o(l`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${a} AND site IS ${s} ORDER BY principal, action`),add(a){let{claimId:s,actor:r,tenant:c,principal:p,site:E,action:k}=a,{subject:N,match:T}=v(a);return h({claimId:s,event:"grant.add",tenant:c,site:E,subject:N,actor:r},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${c} AND id = ${p})
          AND (${E} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${c} AND id = ${E}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${T})`,L=>[l`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${c}, ${p}, ${E}, ${k} WHERE ${L}`])},remove(a){let{claimId:s,actor:r,tenant:c,site:p}=a,{subject:E,match:k}=v(a);return h({claimId:s,event:"grant.remove",tenant:c,site:p,subject:E,actor:r},l`EXISTS (SELECT 1 FROM grants WHERE ${k})`,N=>[l`DELETE FROM grants WHERE ${k} AND ${N}`])}},C={get:(a,s)=>d(l`SELECT * FROM enrollments WHERE tenant = ${a} AND site = ${s}`),set({claimId:a,actor:s,tenant:r,site:c,adminOrigin:p,state:E,expectedRevision:k,resume:N=!1}){if(S({actor:s,tenant:r,site:c,adminOrigin:p,expectedRevision:k},{actor:"id",...f,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||N&&E!=="active")throw new Error("Invalid store input: state");return h({claimId:a,event:"enrollment."+(N?"resumed":E),tenant:r,site:c,subject:p,actor:s},K(l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${c}), 0) = ${k}`,...N?[l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${c}
            AND state = 'suspended' AND admin_origin = ${p})`]:[]),T=>[l`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${c}, ${p}, 1, ${E} WHERE ${T}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},q={get:(a,s)=>d(l`SELECT * FROM policies WHERE tenant = ${a} AND site = ${s}`),set({claimId:a,actor:s,tenant:r,site:c,selfConfirm:p,expectedRevision:E}){return S({actor:s,tenant:r,site:c,selfConfirm:p,expectedRevision:E},{actor:"id",...f,selfConfirm:"flag",expectedRevision:"count"}),h({claimId:a,event:"policy.set",tenant:r,site:c,subject:"self_confirm="+p,actor:s},l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${c}), 0) = ${E}`,k=>[l`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${c}, 1, ${Number(p)} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},_={get:(a,s,r)=>d(l`SELECT * FROM operations WHERE tenant = ${a} AND site = ${s} AND id = ${r}`),async historyPage(a,s,r){let c=ke(a,s,r);return c.page(await o(c))},async submit({claimId:a,tenant:s,site:r,key:c,request:p,action:E,requesterDigest:k,ttl:N,changeId:T=null,enrollmentRevision:L=null,policyRevision:j=null}){S({tenant:s,site:r,key:c,request:p,action:E,requesterDigest:k},{...f,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let H=we.includes(E);if(dt(p)!==(H?null:E))throw new Error("Invalid store input: action");if(H)S({changeId:T,enrollmentRevision:L,policyRevision:j},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(T!==null||L!==null||j!==null)throw new Error("Invalid store input: changeId");let Q=de(N,J.operation),z=await Te(JSON.stringify([r,p])),U=kt(k),ee=he({token:k,tenant:s,principal:U,site:r,action:E}),Ce=[ee,l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND principal = ${U} AND key = ${c})`];H&&Ce.push(l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND site = ${r} AND change_id = ${T})`,l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${s} AND site = ${r}
            AND state = 'active' AND revision = ${L})`,l`EXISTS (SELECT 1 FROM policies WHERE tenant = ${s} AND site = ${r} AND revision = ${j})`);let Ze=l`tenant = ${s} AND state = 'queued' AND expires_at > ${$}`,Ke=l`tenant = ${s} AND created > ${$} - ${yt}`,Ye=l`principal = ${U}`,Ve=l`expires_at - ${$}`,Qe=l`created + ${yt} - ${$}`,et=[[Ze,Ve,Cn],[Ke,Qe,Ln],[K(Ze,Ye),Ve,Mn],[K(Ke,Ye),Qe,Hn]],gn=K(...et.map(([X,,ge])=>l`(SELECT count(*) FROM operations WHERE ${X}) < ${ge}`)),[En,yn,bn,kn]=et.map(([X,ge,Ee])=>l`coalesce((SELECT ${ge} FROM operations WHERE ${X} ORDER BY 1 DESC LIMIT 1 OFFSET ${Ee-1}), 0)`);await _.completeLeftTest({tenant:s,site:r});let le=await m({claimId:a,event:"operation.submit",tenant:s,site:r,subject:a,actor:{kind:"token",name:k}},K(...Ce,gn),X=>[l`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${a}, ${s}, ${U}, ${r}, ${c}, ${z}, 'queued', ${$}, ${$},
          ${p}, ${E}, ${k}, ${Q}, ${T}, ${L}, ${j}
        WHERE ${X}`],i);if(!["refused","stored"].includes(le.kind))return le;let Le=le.kind==="stored"?{kind:"unknown",claimId:a}:le;try{let X=await d(l`SELECT * FROM operations WHERE tenant = ${s} AND principal = ${U}
          AND key = ${c} AND ${ee}`);if(!X){let Ee=le.kind==="refused"&&await d(l`SELECT max(${En}, ${yn}, ${bn}, ${kn}) AS wait WHERE ${K(...Ce)}`);return Ee?.wait>0?{kind:"limited",retryAfter:Ee.wait}:Le}return X.digest===z&&X.required_action===E&&X.requester_token===k&&X.change_id===T?{kind:"existing",operation:X}:{kind:"conflict"}}catch{return Le===le?{kind:"unavailable"}:Le}},cancel({claimId:a,tenant:s,site:r,operationId:c,requesterDigest:p}){S({tenant:s,site:r,operationId:c,requesterDigest:p},{...f,operationId:"uuid",requesterDigest:"digest"});let E=he({token:p,tenant:s,principal:l`o.principal`,site:r,action:l`o.required_action`});return h({claimId:a,event:"operation.cancel",tenant:s,site:r,subject:c,actor:{kind:"token",name:p}},g(s,r,c,l`o.state = 'queued' AND ${E}`),k=>[l`UPDATE operations SET state = 'cancelled', updated = ${$} WHERE id = ${c} AND ${k}`])},expire({claimId:a,actor:s,tenant:r,site:c,operationId:p}){return S({actor:s,tenant:r,site:c,operationId:p},{actor:"id",...f,operationId:"uuid"}),h({claimId:a,event:"operation.expire",tenant:r,site:c,subject:p,actor:s},g(r,c,p,l`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${$})`),E=>[l`UPDATE operations SET state = 'expired', updated = ${$} WHERE id = ${p} AND ${E}`])},claim({claimId:a,tenant:s,site:r,operationId:c,approvalId:p,configRevision:E}){S({tenant:s,site:r,operationId:c,approvalId:p,configRevision:E},{...f,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let k=he({token:l`a.approver_token`,tenant:l`a.tenant`,principal:l`a.approver`,site:l`a.site`,action:R.approve});return h({claimId:a,event:"operation.claim",tenant:s,site:r,subject:c,actor:{kind:"approval",name:p}},g(s,r,c,K(wt,Se,We,Ae,At,l`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${p} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${$}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${k})`)),N=>[l`UPDATE approvals SET consumed_at = ${$}, consumed_claim = ${a}
          WHERE id = ${p} AND consumed_at IS NULL AND ${N}`,l`UPDATE operations SET state = 'running', run_claim = ${a}, updated = ${$}
          WHERE id = ${c} AND state = 'queued' AND ${N}`])},finish({claimId:a,actor:s,tenant:r,site:c,operationId:p,runClaimId:E,state:k,result:N}){return S({actor:s,tenant:r,site:c,operationId:p,runClaimId:E},{actor:"id",...f,operationId:"uuid",runClaimId:"uuid"}),k!=="unknown"&&S({state:k},{state:"outcome"}),h({claimId:a,event:"operation."+k,tenant:r,site:c,subject:p,actor:s},g(r,c,p,l`o.state = 'running' AND o.run_claim = ${E}`),T=>[l`UPDATE operations SET state = ${k}, result = ${JSON.stringify(fe(N))}, updated = ${$}
          WHERE id = ${p} AND state = 'running' AND ${T}`])},completeTest({claimId:a,tenant:s,site:r,operationId:c,runClaimId:p}){return S({tenant:s,site:r,operationId:c,runClaimId:p},{...f,operationId:"uuid",runClaimId:"uuid"}),h({claimId:a,event:"operation.completed",tenant:s,site:r,subject:c,actor:{kind:"service",name:"test-change"}},g(s,r,c,l`o.state = 'running' AND o.run_claim = ${p}
        AND o.required_action = ${R.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[l`UPDATE operations SET state = 'completed', result = ${JSON.stringify(fe({code:0,ok:!0}))},
        updated = ${$} WHERE id = ${c} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:a,site:s}){S({tenant:a,site:s},f);try{let r=await d(l`SELECT id, run_claim FROM operations WHERE tenant = ${a} AND site = ${s}
          AND state = 'running' AND required_action = ${R.testChange}`);return r?await _.completeTest({claimId:Y(),tenant:a,site:s,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:a,actor:s,tenant:r,site:c,operationId:p}){return S({actor:s,tenant:r,site:c,operationId:p},{actor:"id",...f,operationId:"uuid"}),h({claimId:a,event:"operation.recover",tenant:r,site:c,subject:p,actor:s},g(r,c,p,l`o.state = 'running'`),E=>[l`UPDATE operations SET state = 'unknown', updated = ${$}
          WHERE id = ${p} AND state = 'running' AND ${E}`])},settle({claimId:a,actor:s,tenant:r,site:c,operationId:p,state:E}){return S({actor:s,tenant:r,site:c,operationId:p,state:E},{actor:"id",...f,operationId:"uuid",state:"outcome"}),h({claimId:a,event:"operation.settle",tenant:r,site:c,subject:p,actor:s},g(r,c,p,l`o.state = 'unknown'`),k=>[l`UPDATE operations SET state = ${E}, updated = ${$}
          WHERE id = ${p} AND state = 'unknown' AND ${k}`])}},O={issue({claimId:a,tenant:s,site:r,operationId:c,approverDigest:p,configRevision:E,ttl:k}){S({tenant:s,site:r,operationId:c,approverDigest:p,configRevision:E},{...f,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let N=de(k,J.approval),T=kt(p);return h({claimId:a,event:"approval.issue",tenant:s,site:r,subject:c,actor:{kind:"token",name:p}},g(s,r,c,K(Se,wt,We,Ae,he({token:p,tenant:s,principal:T,site:r,action:R.approve}),l`${T} <> o.principal`)),L=>[l`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${a}, ${T}, o.principal, o.tenant, o.site, o.id, ${N},
            o.digest, ${E}, o.required_action, o.requester_token, ${p}
          FROM operations o WHERE o.id = ${c} AND ${L}`])}},I=(a,s,r)=>l`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${a} AND e.site = ${s} AND e.state = 'active' AND e.revision = ${r})`,x=(a,s,r)=>l`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${a} AND l.site = ${s} AND l.used_claim IS NULL
      AND l.expires_at > ${$} AND ${I(a,s,l`l.enrollment_revision`)})`,F=(a,s,r)=>l`UPDATE challenges SET used_claim = ${s}
    WHERE digest = ${a} AND used_claim IS NULL AND ${r}`;function re(a,s){let{claimId:r,tenant:c,site:p,operationId:E,challengeDigest:k,credentialId:N,signCount:T,backupState:L}=s;S({tenant:c,site:p,operationId:E,challengeDigest:k,credentialId:N,signCount:T,backupState:L},{...f,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let j=a==="confirm",H=l`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${N} AND k.enabled = 1
      AND (${T} > k.sign_count OR (${T} = 0 AND k.sign_count = 0)))`,Q=l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${k}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${a} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${$})`,z=[Se,Ae,H,Q],U=l`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${N} AND g.action = o.required_action)`;return j&&z.push(zn,U,We,At),h({claimId:r,event:"operation."+a,tenant:c,site:p,subject:E,actor:{kind:"passkey",name:N}},g(c,p,E,K(...z)),ee=>[F(k,r,ee),l`UPDATE passkeys SET sign_count = ${T}, backup_state = ${Number(L)}
        WHERE tenant = ${c} AND site = ${p} AND credential_id = ${N} AND ${ee}`,j?l`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${$}
          WHERE id = ${E} AND state = 'queued' AND ${ee}`:l`UPDATE operations SET state = 'refused', updated = ${$}
          WHERE id = ${E} AND state = 'queued' AND ${ee}`])}let ie=a=>l`${a} AND used_claim IS NULL AND expires_at > ${$}`,B=a=>l`(SELECT count(*) FROM challenges WHERE ${ie(a)}) < ${In}`,V=a=>({optional:l`DELETE FROM challenges WHERE ${a} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${$} ORDER BY expires_at LIMIT ${Wn})`}),un={issue({claimId:a,actor:s,tenant:r,site:c,purpose:p,digest:E,ttl:k,operationId:N=null,linkDigest:T=null}){S({actor:s,tenant:r,site:c,digest:E},{actor:"id",...f,digest:"digest"});let L=de(k,J.challenge),j={claimId:a,event:"challenge."+p,tenant:r,site:c,subject:E,actor:{kind:"page",name:s}};if(p==="register"&&N===null)return S({linkDigest:T},{linkDigest:"digest"}),h(j,l`${x(r,c,T)} AND ${B(l`link_digest = ${T}`)}`,H=>[V(H),l`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${p}, l.digest, l.enrollment_revision, ${L}
            FROM registration_links l WHERE l.digest = ${T} AND ${H}`]);if(!["confirm","refuse"].includes(p)||T!==null)throw new Error("Invalid store input: purpose");return S({operationId:N},{operationId:"uuid"}),h(j,g(r,c,N,K(Se,Ae,l`o.enrollment_revision IS NOT NULL`,B(l`operation_id = ${N}`))),H=>[V(H),l`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${p}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${L}
          FROM operations o WHERE o.id = ${N} AND ${H}`])},async retryAfter(a,s,{operationId:r=null,linkDigest:c=null}){if(S({tenant:a,site:s},f),r===null==(c===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?S({linkDigest:c},{linkDigest:"digest"}):S({operationId:r},{operationId:"uuid"});let p=r===null?l`link_digest = ${c}`:l`operation_id = ${r}`;return(await d(l`SELECT min(expires_at) - ${$} AS wait FROM challenges
        WHERE tenant = ${a} AND site = ${s} AND ${ie(p)} AND NOT ${B(p)}`)).wait},async startedWith({tenant:a,site:s,operationId:r,challengeDigest:c,credentialId:p}){return S({tenant:a,site:s,operationId:r,challengeDigest:c,credentialId:p},{...f,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await d(l`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${s}
          AND c.digest = ${c}
          AND a.actor = ${"passkey:"+p}`)!=null},confirm:a=>re("confirm",a),refuse:a=>re("refuse",a)},Je=(a,s,r,c)=>l`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${a} AND r.site = ${s} AND r.state = 'pending' AND ${c})`,pn={get:(a,s,r)=>d(l`SELECT * FROM passkeys WHERE tenant = ${a}
      AND site = ${s} AND credential_id = ${r}`),list:(a,s)=>o(l`SELECT * FROM passkeys WHERE tenant = ${a} AND site = ${s} ORDER BY created, credential_id`),pending:(a,s)=>o(l`SELECT * FROM pending_registrations WHERE tenant = ${a} AND site = ${s}
      AND state = 'pending' AND expires_at > ${$} ORDER BY expires_at, id`),issueLink({claimId:a,actor:s,tenant:r,site:c,principal:p,digest:E,ttl:k}){S({actor:s,tenant:r,site:c,principal:p,digest:E},{actor:"id",...f,principal:"id",digest:"digest"});let N=de(k,J.link);return h({claimId:a,event:"passkey.link",tenant:r,site:c,subject:E,actor:s},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${p})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${c} AND state = 'active')`,T=>[l`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${p}, e.revision, ${N}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${c} AND ${T}`])},async register({claimId:a,tenant:s,site:r,linkDigest:c,challengeDigest:p,credentialId:E,publicKey:k,signCount:N,backupEligible:T,backupState:L,ttl:j}){S({tenant:s,site:r,linkDigest:c,challengeDigest:p,credentialId:E,publicKey:k,signCount:N,backupEligible:T,backupState:L},{...f,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let H=de(j,J.registration),Q=await Fe(k);return h({claimId:a,event:"passkey.register",tenant:s,site:r,subject:a,actor:{kind:"link",name:c}},K(x(s,r,c),l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${p}
        AND c.purpose = 'register' AND c.link_digest = ${c} AND c.tenant = ${s} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${$})`),z=>[F(p,a,z),l`UPDATE registration_links SET used_claim = ${a}
          WHERE digest = ${c} AND used_claim IS NULL AND ${z}`,l`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${a}, l.digest, l.tenant, l.site, l.principal, ${E}, ${k}, ${Q},
            ${N}, ${Number(T)}, ${Number(L)}, l.enrollment_revision, ${H}, 'pending'
          FROM registration_links l WHERE l.digest = ${c} AND ${z}`])},accept({claimId:a,actor:s,tenant:r,site:c,pendingId:p,code:E}){return S({actor:s,tenant:r,site:c,pendingId:p,code:E},{actor:"id",...f,pendingId:"uuid",code:"id"}),h({claimId:a,event:"passkey.accept",tenant:r,site:c,subject:p,actor:s},Je(r,c,p,l`r.short_code = ${E} AND r.expires_at > ${$}
          AND ${I(r,c,l`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),k=>[l`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${p} AND state = 'pending' AND ${k}`,l`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${$}
            FROM pending_registrations r WHERE r.id = ${p} AND ${k}`])},refuse({claimId:a,actor:s,tenant:r,site:c,pendingId:p}){return S({actor:s,tenant:r,site:c,pendingId:p},{actor:"id",...f,pendingId:"uuid"}),h({claimId:a,event:"passkey.refuse",tenant:r,site:c,subject:p,actor:s},Je(r,c,p,l`1 = 1`),E=>[l`UPDATE pending_registrations SET state = 'refused' WHERE id = ${p} AND ${E}`])},disable({claimId:a,actor:s,tenant:r,site:c,credentialId:p}){S({actor:s,tenant:r,site:c,credentialId:p},{actor:"id",...f,credentialId:"blob"});let E=l`tenant = ${r} AND site = ${c} AND credential_id = ${p}`;return h({claimId:a,event:"passkey.disable",tenant:r,site:c,subject:p,actor:s},l`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,k=>[l`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${k}`])}},fn={get:()=>d(l`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:a,actor:s}){return S({actor:s},{actor:"id"}),h({claimId:a,event:"writer.initialize",subject:t+"/1",actor:s},l`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[l`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],l`1 = 1`)},advance({claimId:a,actor:s,phase:r}){if(S({actor:s},{actor:"id"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return h({claimId:a,event:"writer."+r,subject:t+"/"+(n+1),actor:s},l`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})`,c=>[l`UPDATE writer_authority SET generation = ${n+1}, phase = ${r}
          WHERE singleton = 1 AND ${c}`],l`1 = 1`)}};async function hn(a){S({claimId:a},{claimId:"uuid"});try{let s=await d(l`SELECT event, subject FROM audit WHERE claim_id = ${a}`);return s?{kind:"won",claimId:a,event:s.event,subject:s.subject}:{kind:"unknown",claimId:a}}catch{return{kind:"unknown",claimId:a}}}let mn={list:a=>o(l`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${a} ORDER BY a.seq`),async verify({pageSize:a=500,count:s=null}={}){S({pageSize:a},{pageSize:"positive"}),s!==null&&S({count:s},{count:"positive"});let r=0,c=0,p=null,E=null;for(;;){let k=s===null?a:Math.min(a,s-r),N=await o(l`SELECT * FROM audit WHERE seq > ${c} ORDER BY seq LIMIT ${k}`);for(let T of N){let L=T.previous!==p?"previous":T.digest!==await bt(T)?"digest":null;if(L)return{ok:!1,seq:T.seq,claimId:T.claim_id,reason:L};({seq:c,digest:p}=T),E=await Pn(E,T),r++}if(r===s)return{ok:!0,count:r,last:p,full:E};if(N.length<k)return s!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,count:r,last:p,full:E}}}};return{auth:ye((a,s)=>o({sql:a,params:s})," AND expires_at > "+$.sql),tenants:u,principals:b,sites:w,tokens:D,grants:M,enrollments:C,policies:q,operations:_,approvals:O,challenges:un,passkeys:pn,writers:fn,audit:mn,resolve:hn}}async function Nt(e,{tenant:t,site:n,operationId:i}){try{let o=await e.operations.get(t,n,i);if(o?.required_action!==R.testChange)return{kind:"refused"};if(o.state==="completed")return{kind:"completed"};if(o.state!=="running")return{kind:"refused"};let{kind:d}=await e.operations.completeTest({claimId:Y(),tenant:t,site:n,operationId:i,runClaimId:o.run_claim});return d==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,i)).state==="completed"?"completed":d}}catch{return{kind:"unavailable"}}}var te=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},A=(e,t)=>{if(!e)throw new te(t)};function ae(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"")}function oe(e){A(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return A(ae(t)===e,"malformed"),t}var $t=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),qe=(e,t)=>e.length===t.length&&e.every((n,i)=>n===t[i]);function _e(e,t,n){A(n<8&&t<e.length,"malformed");let i=e[t]>>5,o=e[t]&31,d=t+1,m=o;if(i===7)return A(o>=20&&o<=22,"malformed"),[[!1,!0,null][o-20],d];if(o>=24){A(o<=26,"malformed");let g=1<<o-24;A(d+g<=e.length,"malformed"),m=0;for(let u of e.subarray(d,d+g))m=m*256+u;A(m>=[24,256,65536][o-24],"malformed"),d+=g}if(i===0)return[m,d];if(i===1)return[-1-m,d];if(i===2||i===3){A(m<=e.length-d,"malformed");let g=e.subarray(d,d+m);return[i===2?g:vt(g),d+m]}A(i!==6,"malformed");let h=()=>{let[g,u]=_e(e,d,n+1);return d=u,g};if(i===4){let g=[];for(let u=0;u<m;u++)g.push(h());return[g,d]}let f=new Map;for(let g=0;g<m;g++){let u=h();A(["string","number"].includes(typeof u)&&!f.has(u),"malformed"),f.set(u,h())}return[f,d]}function Rt(e){let[t,n]=_e(e,0,0);return A(n===e.length,"malformed"),t}function vt(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new te("malformed")}}function Dt(e,{type:t,challenge:n,origin:i}){let o=vt(e),d;try{d=JSON.parse(o)}catch{throw new te("malformed")}A(d!==null&&typeof d=="object"&&!Array.isArray(d)&&JSON.stringify(d)===o.replaceAll("\\/","/"),"malformed"),A(d.type===t,"type"),A(typeof n=="string"&&n.length>0&&d.challenge===n,"challenge"),A(typeof i=="string"&&d.origin===i,"origin"),A((d.crossOrigin===void 0||d.crossOrigin===!1)&&d.topOrigin===void 0,"cross_origin")}async function Ot(e,t,n){A(e.length>=37,"malformed"),A(typeof t=="string"&&t.length>0&&qe(e.subarray(0,32),await $t(new TextEncoder().encode(t))),"rp_id");let i=e[32];A(i&1,"user_presence"),A(i&4,"user_verification");let o=!!(i&8),d=!!(i&16);A(o||!d,"backup_flags");let m=new DataView(e.buffer,e.byteOffset).getUint32(33);A(!!(i&64)===n,"malformed");let h={signCount:m,backupEligible:o,backupState:d},f=37;if(n){A(e.length>=55,"malformed");let g=e[53]*256+e[54];f=55+g,A(g>=1&&g<=1023&&f<e.length,"credential_id"),h.credentialId=e.subarray(55,f);let[,u]=_e(e,f,0);h.publicKey=e.subarray(f,u),f=u}if(i&128){let[g,u]=_e(e,f,0);A(g instanceof Map,"malformed"),f=u}return A(f===e.length,"malformed"),h}var je=2n**256n-2n**224n+2n**192n+2n**96n-1n,Xn=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,_t=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Gn(e,t){return e<je&&t<je&&(t*t-e*e*e+3n*e-Xn)%je===0n}async function xt(e){let t=Rt(e);A(t instanceof Map,"public_key");let n=(f,g)=>{let u=t.get(f);return A(u instanceof Uint8Array&&(g===void 0||u.length===g),"public_key"),u},i=t.get(3);A(i===-7||i===-257,"algorithm");let o,d,m,h;if(i===-7){A(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let f=n(-2,32),g=n(-3,32);A(Gn(_t(f),_t(g)),"public_key"),o="raw",d=Uint8Array.from([4,...f,...g]),m={name:"ECDSA",namedCurve:"P-256"}}else{let f=n(-1),g=n(-2);h=f.length,A(t.size===4&&t.get(1)===3&&f.length>=256&&f.length<=512&&f[0]>=(f.length===256?128:1)&&f.at(-1)%2===1&&qe(g,[1,0,1]),"public_key"),o="jwk",d={kty:"RSA",n:ae(f),e:ae(g)},m={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:i,signatureLength:h,key:await crypto.subtle.importKey(o,d,m,!1,["verify"])}}catch{throw new te("public_key")}}function Jn(e){let t=new Uint8Array(64);A(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let i of[32,64]){let o=e[n+1],d=e.subarray(n+2,n+2+o);A(e[n]===2&&o>=1&&o<=33&&d.length===o,"signature");let m=d[0]===0;A(d[0]<128&&(m?o>1&&d[1]>=128:o<=32),"signature");let h=m?d.subarray(1):d;t.set(h,i-h.length),n+=2+o}return A(n===e.length,"signature"),t}async function Zn(e,t,n){let{algorithm:i,signatureLength:o,key:d}=await xt(e),m;i===-7?m=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},d,Jn(t),n):(A(t.length===o,"signature"),m=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",d,t,n)),A(m===!0,"signature")}async function It({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:i,origin:o,rpId:d}){Dt(oe(t),{type:"webauthn.create",challenge:i,origin:o});let m=Rt(oe(n));A(m instanceof Map&&m.size===3&&typeof m.get("fmt")=="string"&&m.get("attStmt")instanceof Map&&m.get("authData")instanceof Uint8Array,"malformed");let h=await Ot(m.get("authData"),d,!0);return A(qe(h.credentialId,oe(e)),"credential_id"),await xt(h.publicKey),{credentialId:e,publicKey:ae(h.publicKey),signCount:h.signCount,backupEligible:h.backupEligible,backupState:h.backupState}}async function Ct({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:i,challenge:o,origin:d,rpId:m,passkey:h}){A(typeof h?.credentialId=="string"&&e===h.credentialId,"credential_id");let f=oe(t),g=oe(n);Dt(f,{type:"webauthn.get",challenge:o,origin:d});let{signCount:u,backupEligible:y,backupState:b}=await Ot(g,m,!1);A(y===h.backupEligible,"backup_flags");let w=new Uint8Array(g.length+32);return w.set(g),w.set(await $t(f),g.length),await Zn(oe(h.publicKey),oe(i),w),A(u>h.signCount||u===0&&h.signCount===0,"counter"),{signCount:u,backupState:b}}var Kn=Object.freeze(["register","confirm","refuse"]),Yn=Kn.slice(1),Ue=()=>ae(crypto.getRandomValues(new Uint8Array(32))),Mt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),se=async e=>Array.from(await Mt(e),t=>t.toString(16).padStart(2,"0")).join(""),$e=/^[A-Za-z0-9_-]{43}$/,Lt=/^[A-Za-z0-9_-]{1,256}$/,Vn=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Pe(e,t,...n){return ae(await Mt(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Qn(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var De=class extends Error{},P=(e,t)=>{if(!e)throw new De(t)},Re=e=>async t=>{try{return await e(t)}catch(n){return n instanceof De?{kind:"refused",reason:n.message}:n instanceof te?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Ht({store:e,origin:t,rpId:n,accepts:i=[R.testChange]}){let o=new URL(t);if(o.origin!==t||o.hostname!==n||o.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function d(u){let y=await u;return y.kind==="unknown"&&(y=await e.resolve(y.claimId)),y.kind}async function m(u,y,b,w){let D=await d(u);if(D==="won")return null;if(D!=="refused")return{kind:D};let v=await e.challenges.retryAfter(y,b,w);return P(v!==null,"store"),{kind:"limited",retryAfter:v}}async function h(u,y){P(Lt.test(u)&&Lt.test(y),"input");let b=await e.enrollments.get(u,y);return P(b?.state==="active","enrollment"),P(Qn(b.admin_origin,n),"admin_host"),b}async function f(u,y,b,w){P(Yn.includes(w),"purpose"),P(Vn.test(b),"input");let D=await e.operations.get(u,y,b);return P(D&&i.includes(D.required_action),"operation"),D}let g=(u,y,b)=>Pe(u,y,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Re(async({tenant:u,site:y,link:b})=>{P($e.test(b),"input");let w=await h(u,y),D=Ue(),v=await se(b),M=await Pe(D,"register",u,y,v),C=await m(e.challenges.issue({claimId:Y(),actor:"passkey-page",tenant:u,site:y,purpose:"register",digest:await se(M),linkDigest:v,ttl:J.challenge}),u,y,{linkDigest:v});return C||{kind:"ok",nonce:D,adminOrigin:w.admin_origin,options:{challenge:M,rp:{id:n,name:"Pagefeather management at "+o.host},user:{id:Ue(),name:y,displayName:y},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:J.challenge}}}),finishRegistration:Re(async({tenant:u,site:y,link:b,nonce:w,credentialId:D,clientDataJSON:v,attestationObject:M})=>{P($e.test(b)&&$e.test(w),"input"),await h(u,y);let C=await se(b),q=await Pe(w,"register",u,y,C),_=await It({credentialId:D,clientDataJSON:v,attestationObject:M,challenge:q,origin:t,rpId:n}),O=Y(),I=await d(e.passkeys.register({claimId:O,tenant:u,site:y,linkDigest:C,challengeDigest:await se(q),..._,ttl:J.registration}));return P(I!=="refused","store"),I!=="won"?{kind:I}:{kind:"ok",pendingId:O,shortCode:await Fe(_.publicKey)}}),beginDecision:Re(async({tenant:u,site:y,operationId:b,purpose:w})=>{let D=await h(u,y),v=await f(u,y,b,w),M=await e.policies.get(u,y),C=Ue(),q=await g(C,w,v),_=await m(e.challenges.issue({claimId:Y(),actor:"passkey-page",tenant:u,site:y,purpose:w,digest:await se(q),operationId:b,ttl:J.challenge}),u,y,{operationId:b});return _||{kind:"ok",nonce:C,options:{challenge:q,rpId:n,allowCredentials:[],userVerification:"required",timeout:J.challenge},change:{operationId:b,changeId:v.change_id,action:v.required_action,request:JSON.parse(v.request),digest:v.digest,created:v.created,expiresAt:v.expires_at,adminOrigin:D.admin_origin,onePersonConfirms:M?.self_confirm===1}}}),finishDecision:Re(async({tenant:u,site:y,operationId:b,purpose:w,nonce:D,credentialId:v,clientDataJSON:M,authenticatorData:C,signature:q})=>{P($e.test(D),"input");let _=await h(u,y),O=await f(u,y,b,w),I=await e.passkeys.get(u,y,v);P(I?.enabled===1,"passkey");let x=await g(D,w,O),F=w==="confirm"&&O.required_action===R.testChange&&["running","completed"].includes(O.state),{signCount:re,backupState:ie}=await Ct({credentialId:v,clientDataJSON:M,authenticatorData:C,signature:q,challenge:x,origin:t,rpId:n,passkey:{credentialId:I.credential_id,publicKey:I.public_key,signCount:F?0:I.sign_count,backupEligible:I.backup_eligible===1}});if(F)P(await e.challenges.startedWith({tenant:u,site:y,operationId:b,challengeDigest:await se(x),credentialId:v}),"store");else{w==="confirm"&&await e.operations.completeLeftTest({tenant:u,site:y});let V=await d(e.challenges[w]({claimId:Y(),tenant:u,site:y,operationId:b,challengeDigest:await se(x),credentialId:v,signCount:re,backupState:ie}));if(P(V!=="refused","store"),V!=="won")return{kind:V}}let B="refused";return w==="confirm"&&(B=(await Nt(e,{tenant:u,site:y,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:O.change_id,state:B,final:B!=="running",adminOrigin:_.admin_origin}})})}var er={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Wt=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ne=(e,t)=>Wt(er[e],{error:{kind:e,retryAfter:t}}),tr=16384;async function nr(e){let t=e.body?.getReader(),n=[],i=0;for(;t;){let{done:m,value:h}=await t.read();if(m)break;if(i+=h.length,i>tr)return t.cancel().catch(()=>{}),null;n.push(h)}let o=new Uint8Array(i),d=0;for(let m of n)o.set(m,d),d+=m.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(o)}var ve=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(i,{flow:o,params:{tenant:d,site:m}}){if(i.method!=="POST")return ne("method_not_allowed");if(i.headers.has("authorization")||new URL(i.url).search)return ne("invalid_request");if(i.headers.get("sec-fetch-site")!=="same-origin"||i.headers.get("origin")!==o.origin)return ne("wrong_origin");if(i.headers.get("content-type")!=="application/json")return ne("unsupported_media_type");let h;try{let y=await nr(i);if(y===null)return ne("too_large");if(h=JSON.parse(y),JSON.stringify(h)!==y||Object.keys(h).sort().join()!==[...n].sort().join()||!Object.values(h).every(b=>typeof b=="string"))return ne("invalid_request")}catch{return ne("invalid_request")}let f=await o[t]({...h,tenant:d,site:m});if(f.kind!=="ok")return ne(f.kind,f.retryAfter);let{kind:g,...u}=f;return Wt(200,u)}}),Ft=Object.freeze([ve("registration/begin","beginRegistration",["link"]),ve("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),ve("decision/begin","beginDecision",["operationId","purpose"]),ve("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var rr=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),Be="text/javascript; charset=utf-8",ir=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",pt]],["/assets/pages/ui.js",[Be,ft]],["/assets/pages/register.js",[Be,ht]],["/assets/pages/confirm.js",[Be,mt]]]),or={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},ce=e=>String(e).replace(/[&<>"']/g,t=>or[t]);function qt({title:e,module:t,data:n,main:i}){let o=Object.entries(n).map(([d,m])=>" data-"+d+'="'+ce(m)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${ce(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${ce(t)}"><\/script>
</head>
<body>
<main${o.join("")}>
<h1>${ce(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${i}
</main>
</body>
</html>
`}var Ut=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",Pt=(e,t)=>`<dt>Tenant</dt><dd class="stored">${ce(e)}</dd>
<dt>Site</dt><dd class="stored">${ce(t)}</dd>`,ar=(e,t,n)=>qt({title:"Register a passkey",module:"register.js",data:{api:Ut(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${ce(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${Pt(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),sr=(e,t,n)=>qt({title:"Confirm a change",module:"confirm.js",data:{api:Ut(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${Pt(e,t)}
</dl>
<h2>Items</h2>
<p id="items"></p>
<p class="note" id="test-note" hidden>This is a test change. It has no package and starts no work.</p>
<h2>Stored request</h2>
<dl id="request"></dl>
<h2>Record</h2>
<dl id="details"></dl>
<p class="note" id="blocked" hidden></p>
</div>
<button type="button" class="primary" id="confirm" hidden disabled>Confirm with passkey</button>
<button type="button" id="refuse" hidden disabled>Refuse this change</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1"></h2>
<p id="done-text"></p>
<p><a id="back" rel="noreferrer" hidden>Return to the site</a></p>
</section>`}),Oe="([A-Za-z0-9_-]{1,256})",cr="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",lr=new RegExp("^/changes/"+Oe+"/"+Oe+"/"+cr+"$"),dr=Ft.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",Oe).replace("{site}",Oe)+"$")})),Bt=(e,t)=>new Response(t,{headers:{...rr,"content-type":e}}),jt=e=>Bt("text/html; charset=utf-8",e);function zt({flow:e}){return async t=>{let n=new URL(t.url).pathname;for(let{route:d,pattern:m}of dr){let h=m.exec(n);if(h)return await d.handle(t,{flow:e,params:{tenant:h[1],site:h[2]}})}if(t.method!=="GET")return null;let i=ir.get(n);if(i)return Bt(...i);let o=Et.exec(n);return o?jt(ar(e,o[1],o[2])):(o=lr.exec(n),o?jt(sr(o[1],o[2],o[3])):null)}}var me=Object.freeze(['{"command":"test-change"}']),xe=1024,ur=36e5,Z=(e,t)=>[e,{error:{kind:t}}];async function pr(e){let t=e.body?.getReader(),n=new Uint8Array(xe),i=0;for(;t;){let{done:o,value:d}=await t.read();if(o)break;if(i+d.length>xe)return t.cancel().catch(()=>{}),null;n.set(d,i),i+=d.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,i))}async function Xt(e,t){if(new URL(e.url).search)return Z(400,"invalid_query");let n;try{n=await pr(e)}catch{return Z(400,"invalid_request")}return n===null?Z(413,"too_large"):t.includes(n)?null:Z(400,"invalid_request")}async function fr(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),i=>i.toString(16).padStart(2,"0")).join("")}async function Gt(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var ze=(e,t)=>e?.required_action===R.testChange&&e.principal===t.principal;async function Jt(e,{tenant:t,site:n,caller:i,request:o}){if(o.headers.get("content-type")!=="application/json")return Z(415,"unsupported_media_type");let d=await Xt(o,me);if(d)return d;let m=o.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(m))return Z(400,"invalid_idempotency_key");let h=await e.enrollments.get(t,n),f=await e.policies.get(t,n),g=await Gt(e,e.operations.submit({claimId:Y(),tenant:t,site:n,key:m,request:me[0],action:R.testChange,requesterDigest:i.digest,ttl:ur,changeId:await fr(i.principal,m),enrollmentRevision:h?.revision??1,policyRevision:f?.revision??1}));if(g.kind==="won")return[201,{operationId:g.claimId,state:"queued"}];if(g.kind==="existing")return[200,{operationId:g.operation.id,state:g.operation.state}];if(g.kind==="limited")return[...Z(429,"limited"),{"retry-after":String(Math.ceil(g.retryAfter/1e3))}];let u={conflict:409,refused:409}[g.kind];return u?Z(u,g.kind):Z(503,"store_unavailable")}async function Zt(e,{tenant:t,site:n,id:i,caller:o,request:d}){let m=await Xt(d,[""]);if(m)return m;let h=await e.operations.get(t,n,i);if(!ze(h,o))return Z(404,"not_found");let f=[200,{operationId:i,state:"cancelled"}];if(h.state==="cancelled")return f;let{kind:g}=await Gt(e,e.operations.cancel({claimId:Y(),tenant:t,site:n,operationId:i,requesterDigest:o.digest}));return g==="won"?f:g==="refused"?Z(409,"refused"):Z(503,"store_unavailable")}var Vt=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:R.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:R.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:R.operationsRead}],hr={operationId:{type:"string"},state:{type:"string"}},Kt={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+xe+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},Xe=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:hr}}}}),mr=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+me.join(" or "),enum:me.map(e=>JSON.parse(e))}}}},responses:{...Kt,200:Xe("The operation of an earlier request with this key"),201:Xe("Queued. A passkey must confirm it"),409:{description:"Refused, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Kt,200:Xe("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function gr({writes:e=!1}={}){let t={};for(let n of Vt){let i=[...n.path.matchAll(/\{(\w+)\}/g)].map(o=>({name:o[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&i.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:i,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:i,...o}of e?mr:[]){let d=[...n.matchAll(/\{(\w+)\}/g)].map(m=>({name:m[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...d,...i],security:[{bearer:[]}],...o}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function Yt(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?fe(JSON.parse(e.result)):null),n}function W(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function Qt({auth:e,operations:t,siteStatus:n,writeStore:i,origin:o}){let d=i&&o?.rpId?zt({flow:Ht({store:i,origin:o.origin,rpId:o.rpId})}):void 0,m=async(f,g,u,y)=>{let b=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(f.headers.get("authorization")??"")?.[1];return ut(e,b,{tenant:g,site:u,action:y})},h=({kind:f})=>W({unauthenticated:401,forbidden:403,store_unavailable:503}[f]??503,{error:{kind:f}});return async f=>{let g=await d?.(f);if(g)return g;let u=new URL(f.url).pathname;if(f.method==="GET"&&u==="/api/v1/health")return W(200,{version:"1",status:"ok"});if(f.method==="GET"&&u==="/api/v1/openapi.json")return W(200,gr({writes:!!i}));let y=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(u);if(f.method==="GET"&&y){let[,_,O]=y,I=Vt.find(F=>F.path.endsWith("/status")),x=await m(f,_,O,I.action);if(!x.allowed)return h(x);if(new URL(f.url).search||f.body)return W(400,{error:{kind:"invalid_query"}});if(!n)return W(503,{error:{kind:"unavailable"}});try{let F=await n(_,O,{signal:f.signal,principal:x.principal,digest:x.digest});return F.kind==="not_found"?W(404,{error:{kind:"not_found"}}):F.kind!=="status"?W(503,{error:{kind:F.kind}}):W(200,F)}catch{return W(503,{error:{kind:"unavailable"}})}}let b=i&&f.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(u);if(b){let[,_,O,I]=b,x=await m(f,_,O,R.testChange);if(!x.allowed)return h(x);try{return W(...await(I?Zt:Jt)(i,{tenant:_,site:O,id:I,caller:x,request:f}))}catch{return W(503,{error:{kind:"store_unavailable"}})}}let w=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(u);if(f.method!=="GET"||!w)return W(404,{error:{kind:"not_found"}});let[,D,v,M]=w,C=await m(f,D,v,R.operationsRead),q=i&&M&&C.kind==="forbidden"?await m(f,D,v,R.testChange):C;if(!q.allowed)return h(q);try{if(M){let x=await t.get(D,v,M);return x&&(C.allowed||ze(x,q))?W(200,Yt(x,!0)):W(404,{error:{kind:"not_found"}})}let _=new URL(f.url).searchParams,O=_.get("limit");if([..._.keys()].some(x=>!["limit","cursor"].includes(x))||O!==null&&!/^[0-9]{1,3}$/.test(O))return W(400,{error:{kind:"invalid_query"}});let I;try{I=await t.historyPage(D,v,{limit:O===null?50:Number(O),cursor:_.get("cursor")})}catch(x){if(["Invalid limit","Invalid cursor"].includes(x.message))return W(400,{error:{kind:"invalid_query"}});throw x}return W(200,{operations:I.operations.map(x=>Yt(x)),nextCursor:I.nextCursor})}catch{return W(503,{error:{kind:"store_unavailable"}})}}}var ue=2,Er="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",yr=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),br=`SELECT type, name, tbl_name, trim(replace(replace(replace(${yr}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function kr(e){let{rows:t}=await e.read({sql:br+" ORDER BY type, name",params:[]});if(!t.length)throw new G("unavailable");let n=t.map(o=>[o.type,o.name,o.tbl_name,o.sql]),i=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(i),o=>o.toString(16).padStart(2,"0")).join("")}async function en(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Ie(e){if(await kr(e)!==Er)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+ue)}async function tn(e,{storeId:t,generation:n}){if(await en(e)!==ue)throw new Error("unsupported_schema");if(await Ie(e),!await Tt(e,{storeId:t,generation:n}))throw new Error("wrong_store")}var wr="private, no-store, no-cache, max-age=0",Ar={"cache-control":wr,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Sr={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},nn="PF_MANAGEMENT_WRITES",Tr="test-change",rn=e=>e===Tr;var Nr=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function on(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Nr.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function an(e){let t=new Headers(e.headers);for(let[n,i]of Object.entries(Ar))t.set(n,i);t.set("x-content-type-options","nosniff");for(let[n,i]of Object.entries(Sr))t.has(n)||t.set(n,i);return new Response(e.body,{status:e.status,headers:t})}function Ge(e,t){return an(Response.json({error:{kind:t}},{status:e}))}function sn({origin:e,handler:t,accepts:n=()=>!0}){return async i=>{if(!e)return Ge(503,"origin_not_configured");let o=null;try{o=new URL(i.url).origin}catch{}if(o!==e.origin||!n(i))return Ge(421,"wrong_origin");try{return an(await t(i))}catch{return Ge(503,"unavailable")}}}var cn="127.0.0.1";function $r(e,t){let n=on(e??new URL("http://"+cn+":"+t).origin,{localPort:t});if(!n)throw new Error("Invalid PF_MANAGEMENT_ORIGIN: use http://127.0.0.1 or http://localhost with the listening port");return n}function Rr({origin:e,auth:t,operations:n,siteStatus:i,writeStore:o}){return sn({origin:e,handler:Qt({auth:t,operations:n,siteStatus:i,writeStore:o,origin:e}),accepts:d=>d.headers.get("host")===e?.host})}function ln(e){let t=e("PF_MANAGEMENT_STORE_ID"),n=e("PF_MANAGEMENT_GENERATION");if(!t||!/^[1-9][0-9]{0,14}$/.test(n??""))throw new Error("The service and its write routes need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION: the store and the generation of the database, readable by the service");return{storeId:t,generation:Number(n)}}function vr(e,t=n=>Deno.env.get(n)){let n;try{n=t(nn)}catch{return}if(rn(n))return Ne(be(e),ln(t))}async function dn(){let e=Deno.env.get("PF_MANAGEMENT_SQLITE");if(!e)throw new Error("Set PF_MANAGEMENT_SQLITE to the initialized database path");let t=ct(e);try{let u=t.db.prepare("SELECT version FROM schema_version LIMIT 2").all();if(u.length!==1||u[0].version!==ue)throw new Error("Unexpected version marker");await Ie(be(t.db))}catch(u){throw t.close(),new Error("Unsupported management schema. Expected version "+ue+". For a version 1 store, stop the service, make a backup, then run management/migrate.mjs",{cause:u})}let n=Number(Deno.env.get("PF_MANAGEMENT_PORT")??"8080");if(!Number.isInteger(n)||n<1||n>65535)throw new Error("Invalid port");let i=$r(Deno.env.get("PF_MANAGEMENT_ORIGIN"),n),o=Deno.env.get("PF_MANAGEMENT_STATUS_CONFIG"),d;if(o){let u=JSON.parse(await _r(o,"utf8")),y=Object.fromEntries(u.sites.map(b=>[b.tokenEnv,Deno.env.get(b.tokenEnv)]));d=await ot({...u,environment:y})}let m=u=>{try{return Deno.env.get(u)}catch{return}},h;try{h=ln(m)}catch(u){throw t.close(),u}try{await tn(be(t.db),h)}catch(u){throw t.close(),new Error("The store is not the one of PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION",{cause:u})}let f=lt(t.db),g=vr(t.db);return Deno.serve({hostname:cn,port:n},Rr({origin:i,auth:t,operations:f,siteStatus:d,writeStore:g}))}await dn();
