import{readFile as wr}from"node:fs/promises";var Ie=["completed","failed","refused","partial"],En=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function Qe(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Ie[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!En.includes(n.error?.kind)))return{kind:"unknown"};let o={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(o.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:o}}function et(e,{share:t=!0}={}){let n=new Map;return async(o,i,{signal:d,principal:g,digest:m}={})=>{let p=JSON.stringify([o,i]);if(d?.aborted)return{kind:"unknown"};let h=n.get(p);if(!h){let b=[...n.values()].filter(w=>w.tenant===o).length;if(n.size>=4||b>=2)return{kind:"busy"};h=Object.assign(new Set,{tenant:o}),n.set(p,h)}if(h.size>=32||[...h].some(b=>b.controller.signal.aborted))return{kind:"busy"};let f=t?h.values().next().value:void 0;if(!f){let b=new AbortController,w=Promise.resolve().then(()=>e(o,i,{signal:b.signal,principal:g,digest:m})).finally(()=>{h.delete(f),h.size===0&&n.delete(p)});f={controller:b,promise:w,callers:0},h.add(f)}f.callers++;let y;try{if(!d)return await f.promise;let b=new Promise(w=>{y=()=>w({kind:"unknown"}),d.addEventListener("abort",y,{once:!0}),d.aborted&&y()});return await Promise.race([f.promise,b])}finally{y&&d.removeEventListener("abort",y),f.callers--,f.callers===0&&d?.aborted&&f.controller.abort()}}}import{readFile as Tn}from"node:fs/promises";import{isAbsolute as nt,join as Ce}from"node:path";import{pathToFileURL as Sn}from"node:url";import{fileURLToPath as yn}from"node:url";import{isAbsolute as bn}from"node:path";var kn=new Set(["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"]);function wn(e,t){return Object.hasOwn(e,"HOME")?Object.keys(e).length===1&&e.HOME===t&&!t.includes("\0"):Object.entries(e).every(([n,o])=>kn.has(n)&&typeof o=="string"&&!o.includes("\0"))}function An(e,t){let n;try{n=JSON.parse(e)}catch{return{kind:"invalid_result"}}return!n||n.schema!==1||![0,1,2,3].includes(t)||n.code!==t||n.ok!==(t===0)||typeof n.command!="string"&&!(n.command===null&&t===2&&n.error?.kind==="refused")||t!==0&&typeof n.error?.kind!="string"?{kind:"invalid_result"}:{kind:"result",result:n}}async function tt(e){let{node:t,entry:n,args:o,cwd:i,env:d,timeout:g=3e4,maxBytes:m=1048576,signal:p}=e??{};if(!d||typeof d!="object"||Array.isArray(d))return{kind:"invalid_configuration"};let h={...d};if(![t,n,i].every(_=>typeof _=="string"&&bn(_))||!Array.isArray(o)||o.some(_=>typeof _!="string"||_.includes("\0"))||!wn(h,i)||!Number.isSafeInteger(g)||g<1||g>36e5||!Number.isSafeInteger(m)||m<1||m>16777216)return{kind:"invalid_configuration"};if(p?.aborted)return{kind:"unknown"};let f;try{if(!(await Deno.stat(n)).isFile)return{kind:"spawn_failed"};if(p?.aborted)return{kind:"unknown"};let _=yn(new URL("./node-runner.mjs",import.meta.url));f=new Deno.Command(t,{args:[_,String(g),n,...o],cwd:i,clearEnv:!0,env:h,stdin:"null",stdout:"piped",stderr:"piped"}).spawn()}catch{return{kind:"spawn_failed"}}let y=[],b=!1,w,D,R=new Promise(_=>{let O=()=>{if(b)return;b=!0;try{f.kill("SIGTERM")}catch{}for(let x of y)x.cancel().catch(()=>{});let I=setTimeout(()=>{try{f.kill("SIGKILL")}catch{}},1e3);f.status.then(()=>{clearTimeout(I),_({kind:"unknown"})},()=>{clearTimeout(I),_({kind:"unknown"})})};w=setTimeout(O,g+1e3),D=O}),M=()=>D();p?.addEventListener("abort",M,{once:!0}),p?.aborted&&M();async function C(_,O){let I=_.getReader();y.push(I);let x=[],F=0;for(;;){let{done:B,value:Y}=await I.read();if(B)break;if(F+=Y.length,F>m)return D(),"";O&&x.push(Y)}if(!O||b)return"";let re=new Uint8Array(F),ie=0;for(let B of x)re.set(B,ie),ie+=B.length;return new TextDecoder().decode(re)}async function q(){try{let[_,,O]=await Promise.all([C(f.stdout,!0),C(f.stderr,!1),f.status]);if(b||!O.success&&O.code>=124||O.signal)return{kind:"unknown"};let I=An(_,O.code);return I.kind==="result"?I:{kind:"unknown"}}catch{return D(),await R}}try{return await Promise.race([q(),R])}finally{clearTimeout(w),p?.removeEventListener("abort",M)}}async function rt({packageRoot:e,version:t,node:n,sites:o,environment:i=process.env}){if(![e,n].every(f=>typeof f=="string"&&nt(f)))throw new Error("Invalid CLI configuration");let d=JSON.parse(await Tn(Ce(e,"package.json"),"utf8"));if(d.name!=="pagefeather"||d.version!==t||d.bin?.pagefeather!=="bin/pagefeather.mjs")throw new Error("Unexpected CLI package");let g=f=>import(Sn(Ce(e,f)).href),m=await g("deploy/provision/grammar.mjs"),{cloudflare:p}=await g("deploy/provision/cloudflare-edges.mjs");if(!m.SITE_VERBS?.includes("status")||!Array.isArray(m.WRITE_VERBS)||m.WRITE_VERBS.includes("status")||!p.verbs.status)throw new Error("CLI status metadata unavailable");let h=new Map;for(let f of o){if(![f.tenant,f.id,f.name].every(b=>typeof b=="string"&&/^[a-z0-9][a-z0-9-]*$/.test(b))||!nt(f.stateDir)||f.edge!=="cloudflare"||!/^[A-Z][A-Z0-9_]*$/.test(f.tokenEnv)||!/^[a-f0-9]{32}$/i.test(f.accountId))throw new Error("Invalid site configuration");let y=JSON.stringify([f.tenant,f.id]);if(h.has(y))throw new Error("Duplicate site configuration");h.set(y,{...f})}return et(async(f,y,{signal:b})=>{let w=h.get(JSON.stringify([f,y]));if(!w)return{kind:"not_found"};let D=i[w.tokenEnv];if(typeof D!="string"||!D)return{kind:"unavailable"};let R={CLOUDFLARE_API_TOKEN:D,CLOUDFLARE_ACCOUNT_ID:w.accountId},M=await tt({node:n,entry:Ce(e,"bin/pagefeather.mjs"),cwd:e,args:["site","status",w.name,"--edge",w.edge,"--state",w.stateDir,"--json"],env:R,timeout:1e4,maxBytes:65536,signal:b});if(M.kind!=="result")return{kind:"unknown"};let C=M.result;return Qe({kind:"status",siteId:y,outcome:Ie[C.code],cli:{...C,error:C.error??null,state:C.result?.report?.state}},y)})}import{DatabaseSync as Nn}from"node:sqlite";function Ee(e,t=""){return{async lookup(n){let o=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(o.length!==1)return null;let i=o[0];if(!["tenant","principal","expires_at","revoked_at"].every(g=>Object.hasOwn(i,g)))throw new Error("Invalid token row");let d=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[i.tenant,i.principal]);return{tenant:i.tenant,principal:i.principal,expiresAt:i.expires_at,revokedAt:i.revoked_at,grants:d}}}}var J=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function ot(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new J("unavailable",{cause:new Error("Invalid statement")});return e}var it=new WeakSet;function l(e,...t){let n=e[0],o=[];t.forEach((d,g)=>{if(d!==null&&typeof d=="object"){if(!it.has(d))throw new Error("Invalid SQL value");n+=d.sql,o.push(...d.params)}else n+="?",o.push(d);n+=e[g+1]});let i=Object.freeze({sql:n,params:Object.freeze(o)});return it.add(i),i}var v=l`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`;function at(e){let t=new Nn(e);return t.exec("PRAGMA foreign_keys = ON"),{db:t,...Ee((n,o)=>t.prepare(n).all(...o)),close:()=>t.close()}}function Le(e){e.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");function t(n){let{sql:o,params:i}=ot(n),d=e.prepare(o);return d.columns().length?{rows:d.all(...i).map(g=>({...g})),changes:0}:{rows:[],changes:Number(d.run(...i).changes)}}return{async atomic(n){if(!Array.isArray(n)||!n.length||e.isTransaction)throw new J("unavailable");let o=!1;try{e.exec("BEGIN IMMEDIATE");let i=n.map(t);return o=!0,e.exec("COMMIT"),i}catch(i){let d=e.isTransaction;try{d&&e.exec("ROLLBACK")}catch{throw new J("unknown",{cause:i})}throw new J(o&&!d?"unknown":"unavailable",{cause:i})}},async read(n){try{return{rows:t(n).rows,changes:0}}catch(o){throw new J("unavailable",{cause:o})}}}}function ye(e,t,{limit:n=50,cursor:o=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let i=null;if(o!==null){if(typeof o!="string"||o.length>256||!/^[A-Za-z0-9_-]+$/.test(o))throw new Error("Invalid cursor");try{i=JSON.parse(atob(o.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(i)||i.length!==2||!Number.isSafeInteger(i[0])||typeof i[1]!="string"||!/^[a-f0-9-]{36}$/.test(i[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(i?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...i?[i[0],i[0],i[1]]:[],n+1],page(d){let g=d.slice(0,n),m=g.at(-1);return{operations:g,nextCursor:d.length<=n?null:btoa(JSON.stringify([m.created,m.id])).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"")}}}}function st(e){let t=e.prepare("SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?");return{get(n,o,i){return t.get(n,o,i)??null},historyPage(n,o,i){let d=ye(n,o,i);return d.page(e.prepare(d.sql).all(...d.params))}}}var $=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),be=Object.freeze([$.packagesWrite,$.testChange]),ue=Object.freeze([$.write,$.restore,$.remove,$.deleteData]),_n=new Map([["write",$.write],["restore",$.restore],["remove",$.remove],["delete_data",$.deleteData]]);function ct(e){try{return _n.get(JSON.parse(e)?.command)??null}catch{return null}}var $n=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function pe(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:$n.has(e.error?.kind)?e.error.kind:"execution"}),t}async function lt(e,t,n,o){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let i=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),d=Array.from(new Uint8Array(i),g=>g.toString(16).padStart(2,"0")).join("");return await Rn(e,d,n,o)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Rn(e,t,{tenant:n,site:o,action:i},d){let g;try{g=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!g||g.revokedAt!==null||!Number.isFinite(g.expiresAt)||g.expiresAt<=(d??Date.now()))return{allowed:!1,kind:"unauthenticated"};let m=p=>typeof p=="string"&&p.length>0;return!m(g.tenant)||!m(g.principal)||!Array.isArray(g.grants)||g.grants.some(p=>!p||typeof p!="object"||!m(p.action)||!(p.site===null||m(p.site)))?{allowed:!1,kind:"store_unavailable"}:!m(n)||g.tenant!==n||!m(i)||!(o===null||m(o))||!g.grants.some(p=>p.action===i&&p.site===o)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:g.principal,tenant:g.tenant}}var dt=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,ut=String.raw`export const TEXT_LIMIT = 200;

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
`,pt=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,ft=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var mt="([A-Za-z0-9_-]{1,256})",gt=new RegExp("^/passkeys/register/"+mt+"/"+mt+"$");var G=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),vn=5,Dn=20,On=60,xn=5,In=15,ht=36e5,Cn=10,wt=Object.values($),Ln=[$.operationsRead,$.siteRead,$.preflight,$.approve],Mn=wt.filter(e=>!Ln.includes(e)),Hn=["completed","refused","failed","partial"],Wn={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",action:e=>wt.includes(e),writeAction:e=>Mn.includes(e),outcome:e=>Hn.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function T(e,t){for(let[n,o]of Object.entries(t))if(!Wn[o](e?.[n]))throw new Error("Invalid store input: "+n)}function de(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return l`${v} + ${e}`}async function Ae(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function He(e){return(await Ae(e)).slice(0,16).match(/.{4}/g).join("-")}var Et=e=>Ae(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),Fn=(e,t)=>Ae(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),K=()=>crypto.randomUUID(),Q=(...e)=>e.reduce((t,n)=>l`${t} AND ${n}`),fe=({token:e,tenant:t,principal:n,site:o,action:i})=>l`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${v} AND g.site = ${o} AND g.action = ${i})`,yt=e=>l`(SELECT principal FROM tokens WHERE digest = ${e})`,Me=fe({token:l`o.requester_token`,tenant:l`o.tenant`,principal:l`o.principal`,site:l`o.site`,action:l`o.required_action`}),jn=l`(${be[0]}, ${be[1]})`,bt=l`o.required_action IN (${ue[0]}, ${ue[1]},
  ${ue[2]}, ${ue[3]})`,qn=l`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,ke=l`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${jn}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,we=l`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${v}`,kt=l`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;function At(e,{storeId:t,generation:n}){T({storeId:t,generation:n},{storeId:"id",generation:"positive"});let o=l`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,i=async a=>(await e.read(a)).rows,d=async a=>(await i(a))[0]??null;async function g({claimId:a,event:s,tenant:r=null,site:c=null,subject:u,actor:E},k,N,S){T({claimId:a},{claimId:"uuid"}),typeof E=="string"?(T({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let L=await Et({claim_id:a,event:s,tenant:r,site:c,subject:u,actor:E}),j=l`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${a})`,H=[l`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${a}, ${r}, ${c}, ${s}, ${u}, ${E}, ${v}, ${L},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${S} AND ${k}`,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${j}`];for(let U of N(j,a)){if(U.optional){H.push(U.optional);continue}H.push(U,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${j}`)}let V;try{V=await e.atomic(H)}catch(U){if(!(U instanceof J)||U.kind!=="unavailable")return{kind:"unknown",claimId:a};try{return{kind:(await d(l`SELECT digest FROM audit WHERE claim_id = ${a}`))?.digest===L?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:a}}}let z=Array.isArray(V)&&V.length===H.length?V[0]?.changes:null;return z===1?{kind:"won",claimId:a}:z===0?{kind:"refused"}:{kind:"unknown",claimId:a}}async function m(a,s,r,c=o){let u=await g(a,s,r,c);return u.kind==="stored"?{kind:"unknown",claimId:a.claimId}:u}let p={tenant:"id",site:"id"},h=(a,s,r,c)=>l`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${s} AND ${c})`,f={add({claimId:a,actor:s,tenant:r}){return T({actor:s,tenant:r},{actor:"id",tenant:"id"}),m({claimId:a,event:"tenant.add",tenant:r,subject:r,actor:s},l`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,c=>[l`INSERT INTO tenants (id) SELECT ${r} WHERE ${c}`])}},y=a=>l`EXISTS (SELECT 1 FROM tenants WHERE id = ${a})`,b={add({claimId:a,actor:s,tenant:r,principal:c}){return T({actor:s,tenant:r,principal:c},{actor:"id",tenant:"id",principal:"id"}),m({claimId:a,event:"principal.add",tenant:r,subject:c,actor:s},l`${y(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})`,u=>[l`INSERT INTO principals (tenant, id) SELECT ${r}, ${c} WHERE ${u}`])}},w={add({claimId:a,actor:s,tenant:r,site:c}){return T({actor:s,tenant:r,site:c},{actor:"id",...p}),m({claimId:a,event:"site.add",tenant:r,site:c,subject:c,actor:s},l`${y(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})`,u=>[l`INSERT INTO sites (tenant, id) SELECT ${r}, ${c} WHERE ${u}`])},list:a=>i(l`SELECT tenant, id FROM sites WHERE tenant = ${a} ORDER BY id`)},D={issue({claimId:a,actor:s,tenant:r,principal:c,digest:u,ttl:E}){T({actor:s,tenant:r,principal:c,digest:u},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let k=de(E,G.token);return m({claimId:a,event:"token.issue",tenant:r,subject:u,actor:s},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${u})`,N=>[l`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${u}, ${r}, ${c}, ${k} WHERE ${N}`])},revoke({claimId:a,actor:s,tenant:r,digest:c}){return T({actor:s,tenant:r,digest:c},{actor:"id",tenant:"id",digest:"digest"}),m({claimId:a,event:"token.revoke",tenant:r,subject:c,actor:s},l`EXISTS (SELECT 1 FROM tokens WHERE digest = ${c} AND tenant = ${r} AND revoked_at IS NULL)`,u=>[l`UPDATE tokens SET revoked_at = ${v} WHERE digest = ${c} AND ${u}`])},list:a=>i(l`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${a} ORDER BY t.principal, t.digest`)};function R({actor:a,tenant:s,principal:r,site:c,action:u}){return T({actor:a,tenant:s,principal:r,action:u},{actor:"id",tenant:"id",principal:"id",action:"action"}),c!==null&&T({site:c},{site:"id"}),{subject:JSON.stringify([r,c,u]),match:l`tenant = ${s} AND principal = ${r} AND site IS ${c} AND action = ${u}`}}let M={list:(a,s)=>i(l`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${a} AND site IS ${s} ORDER BY principal, action`),add(a){let{claimId:s,actor:r,tenant:c,principal:u,site:E,action:k}=a,{subject:N,match:S}=R(a);return m({claimId:s,event:"grant.add",tenant:c,site:E,subject:N,actor:r},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${c} AND id = ${u})
          AND (${E} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${c} AND id = ${E}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${S})`,L=>[l`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${c}, ${u}, ${E}, ${k} WHERE ${L}`])},remove(a){let{claimId:s,actor:r,tenant:c,site:u}=a,{subject:E,match:k}=R(a);return m({claimId:s,event:"grant.remove",tenant:c,site:u,subject:E,actor:r},l`EXISTS (SELECT 1 FROM grants WHERE ${k})`,N=>[l`DELETE FROM grants WHERE ${k} AND ${N}`])}},C={get:(a,s)=>d(l`SELECT * FROM enrollments WHERE tenant = ${a} AND site = ${s}`),set({claimId:a,actor:s,tenant:r,site:c,adminOrigin:u,state:E,expectedRevision:k}){if(T({actor:s,tenant:r,site:c,adminOrigin:u,expectedRevision:k},{actor:"id",...p,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E))throw new Error("Invalid store input: state");return m({claimId:a,event:"enrollment."+E,tenant:r,site:c,subject:u,actor:s},l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${c}), 0) = ${k}`,N=>[l`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${c}, ${u}, 1, ${E} WHERE ${N}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},q={get:(a,s)=>d(l`SELECT * FROM policies WHERE tenant = ${a} AND site = ${s}`),set({claimId:a,actor:s,tenant:r,site:c,selfConfirm:u,expectedRevision:E}){return T({actor:s,tenant:r,site:c,selfConfirm:u,expectedRevision:E},{actor:"id",...p,selfConfirm:"flag",expectedRevision:"count"}),m({claimId:a,event:"policy.set",tenant:r,site:c,subject:"self_confirm="+u,actor:s},l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${c}), 0) = ${E}`,k=>[l`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${c}, 1, ${Number(u)} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},_={get:(a,s,r)=>d(l`SELECT * FROM operations WHERE tenant = ${a} AND site = ${s} AND id = ${r}`),async historyPage(a,s,r){let c=ye(a,s,r);return c.page(await i(c))},async submit({claimId:a,tenant:s,site:r,key:c,request:u,action:E,requesterDigest:k,ttl:N,changeId:S=null,enrollmentRevision:L=null,policyRevision:j=null}){T({tenant:s,site:r,key:c,request:u,action:E,requesterDigest:k},{...p,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let H=be.includes(E);if(ct(u)!==(H?null:E))throw new Error("Invalid store input: action");if(H)T({changeId:S,enrollmentRevision:L,policyRevision:j},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(S!==null||L!==null||j!==null)throw new Error("Invalid store input: changeId");let V=de(N,G.operation),z=await Ae(JSON.stringify([r,u])),U=yt(k),ee=fe({token:k,tenant:s,principal:U,site:r,action:E}),Oe=[ee,l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND principal = ${U} AND key = ${c})`];H&&Oe.push(l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND site = ${r} AND change_id = ${S})`,l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${s} AND site = ${r}
            AND state = 'active' AND revision = ${L})`,l`EXISTS (SELECT 1 FROM policies WHERE tenant = ${s} AND site = ${r} AND revision = ${j})`);let Je=l`tenant = ${s} AND state = 'queued' AND expires_at > ${v}`,Ge=l`tenant = ${s} AND created > ${v} - ${ht}`,Ze=l`principal = ${U}`,Ke=l`expires_at - ${v}`,Ye=l`created + ${ht} - ${v}`,Ve=[[Je,Ke,Dn],[Ge,Ye,On],[Q(Je,Ze),Ke,xn],[Q(Ge,Ze),Ye,In]],pn=Q(...Ve.map(([X,,ge])=>l`(SELECT count(*) FROM operations WHERE ${X}) < ${ge}`)),[fn,mn,gn,hn]=Ve.map(([X,ge,he])=>l`coalesce((SELECT ${ge} FROM operations WHERE ${X} ORDER BY 1 DESC LIMIT 1 OFFSET ${he-1}), 0)`);await _.completeLeftTest({tenant:s,site:r});let le=await g({claimId:a,event:"operation.submit",tenant:s,site:r,subject:a,actor:{kind:"token",name:k}},Q(...Oe,pn),X=>[l`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${a}, ${s}, ${U}, ${r}, ${c}, ${z}, 'queued', ${v}, ${v},
          ${u}, ${E}, ${k}, ${V}, ${S}, ${L}, ${j}
        WHERE ${X}`],o);if(!["refused","stored"].includes(le.kind))return le;let xe=le.kind==="stored"?{kind:"unknown",claimId:a}:le;try{let X=await d(l`SELECT * FROM operations WHERE tenant = ${s} AND principal = ${U}
          AND key = ${c} AND ${ee}`);if(!X){let he=le.kind==="refused"&&await d(l`SELECT max(${fn}, ${mn}, ${gn}, ${hn}) AS wait WHERE ${Q(...Oe)}`);return he?.wait>0?{kind:"limited",retryAfter:he.wait}:xe}return X.digest===z&&X.required_action===E&&X.requester_token===k&&X.change_id===S?{kind:"existing",operation:X}:{kind:"conflict"}}catch{return xe===le?{kind:"unavailable"}:xe}},cancel({claimId:a,tenant:s,site:r,operationId:c,requesterDigest:u}){T({tenant:s,site:r,operationId:c,requesterDigest:u},{...p,operationId:"uuid",requesterDigest:"digest"});let E=fe({token:u,tenant:s,principal:l`o.principal`,site:r,action:l`o.required_action`});return m({claimId:a,event:"operation.cancel",tenant:s,site:r,subject:c,actor:{kind:"token",name:u}},h(s,r,c,l`o.state = 'queued' AND ${E}`),k=>[l`UPDATE operations SET state = 'cancelled', updated = ${v} WHERE id = ${c} AND ${k}`])},expire({claimId:a,actor:s,tenant:r,site:c,operationId:u}){return T({actor:s,tenant:r,site:c,operationId:u},{actor:"id",...p,operationId:"uuid"}),m({claimId:a,event:"operation.expire",tenant:r,site:c,subject:u,actor:s},h(r,c,u,l`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${v})`),E=>[l`UPDATE operations SET state = 'expired', updated = ${v} WHERE id = ${u} AND ${E}`])},claim({claimId:a,tenant:s,site:r,operationId:c,approvalId:u,configRevision:E}){T({tenant:s,site:r,operationId:c,approvalId:u,configRevision:E},{...p,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let k=fe({token:l`a.approver_token`,tenant:l`a.tenant`,principal:l`a.approver`,site:l`a.site`,action:$.approve});return m({claimId:a,event:"operation.claim",tenant:s,site:r,subject:c,actor:{kind:"approval",name:u}},h(s,r,c,Q(bt,we,Me,ke,kt,l`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${u} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${v}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${k})`)),N=>[l`UPDATE approvals SET consumed_at = ${v}, consumed_claim = ${a}
          WHERE id = ${u} AND consumed_at IS NULL AND ${N}`,l`UPDATE operations SET state = 'running', run_claim = ${a}, updated = ${v}
          WHERE id = ${c} AND state = 'queued' AND ${N}`])},finish({claimId:a,actor:s,tenant:r,site:c,operationId:u,runClaimId:E,state:k,result:N}){return T({actor:s,tenant:r,site:c,operationId:u,runClaimId:E},{actor:"id",...p,operationId:"uuid",runClaimId:"uuid"}),k!=="unknown"&&T({state:k},{state:"outcome"}),m({claimId:a,event:"operation."+k,tenant:r,site:c,subject:u,actor:s},h(r,c,u,l`o.state = 'running' AND o.run_claim = ${E}`),S=>[l`UPDATE operations SET state = ${k}, result = ${JSON.stringify(pe(N))}, updated = ${v}
          WHERE id = ${u} AND state = 'running' AND ${S}`])},completeTest({claimId:a,tenant:s,site:r,operationId:c,runClaimId:u}){return T({tenant:s,site:r,operationId:c,runClaimId:u},{...p,operationId:"uuid",runClaimId:"uuid"}),m({claimId:a,event:"operation.completed",tenant:s,site:r,subject:c,actor:{kind:"service",name:"test-change"}},h(s,r,c,l`o.state = 'running' AND o.run_claim = ${u}
        AND o.required_action = ${$.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[l`UPDATE operations SET state = 'completed', result = ${JSON.stringify(pe({code:0,ok:!0}))},
        updated = ${v} WHERE id = ${c} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:a,site:s}){T({tenant:a,site:s},p);try{let r=await d(l`SELECT id, run_claim FROM operations WHERE tenant = ${a} AND site = ${s}
          AND state = 'running' AND required_action = ${$.testChange}`);return r?await _.completeTest({claimId:K(),tenant:a,site:s,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:a,actor:s,tenant:r,site:c,operationId:u}){return T({actor:s,tenant:r,site:c,operationId:u},{actor:"id",...p,operationId:"uuid"}),m({claimId:a,event:"operation.recover",tenant:r,site:c,subject:u,actor:s},h(r,c,u,l`o.state = 'running'`),E=>[l`UPDATE operations SET state = 'unknown', updated = ${v}
          WHERE id = ${u} AND state = 'running' AND ${E}`])},settle({claimId:a,actor:s,tenant:r,site:c,operationId:u,state:E}){return T({actor:s,tenant:r,site:c,operationId:u,state:E},{actor:"id",...p,operationId:"uuid",state:"outcome"}),m({claimId:a,event:"operation.settle",tenant:r,site:c,subject:u,actor:s},h(r,c,u,l`o.state = 'unknown'`),k=>[l`UPDATE operations SET state = ${E}, updated = ${v}
          WHERE id = ${u} AND state = 'unknown' AND ${k}`])}},O={issue({claimId:a,tenant:s,site:r,operationId:c,approverDigest:u,configRevision:E,ttl:k}){T({tenant:s,site:r,operationId:c,approverDigest:u,configRevision:E},{...p,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let N=de(k,G.approval),S=yt(u);return m({claimId:a,event:"approval.issue",tenant:s,site:r,subject:c,actor:{kind:"token",name:u}},h(s,r,c,Q(we,bt,Me,ke,fe({token:u,tenant:s,principal:S,site:r,action:$.approve}),l`${S} <> o.principal`)),L=>[l`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${a}, ${S}, o.principal, o.tenant, o.site, o.id, ${N},
            o.digest, ${E}, o.required_action, o.requester_token, ${u}
          FROM operations o WHERE o.id = ${c} AND ${L}`])}},I=(a,s,r)=>l`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${a} AND e.site = ${s} AND e.state = 'active' AND e.revision = ${r})`,x=(a,s,r)=>l`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${a} AND l.site = ${s} AND l.used_claim IS NULL
      AND l.expires_at > ${v} AND ${I(a,s,l`l.enrollment_revision`)})`,F=(a,s,r)=>l`UPDATE challenges SET used_claim = ${s}
    WHERE digest = ${a} AND used_claim IS NULL AND ${r}`;function re(a,s){let{claimId:r,tenant:c,site:u,operationId:E,challengeDigest:k,credentialId:N,signCount:S,backupState:L}=s;T({tenant:c,site:u,operationId:E,challengeDigest:k,credentialId:N,signCount:S,backupState:L},{...p,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let j=a==="confirm",H=l`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${N} AND k.enabled = 1
      AND (${S} > k.sign_count OR (${S} = 0 AND k.sign_count = 0)))`,V=l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${k}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${a} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${v})`,z=[we,ke,H,V],U=l`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${N} AND g.action = o.required_action)`;return j&&z.push(qn,U,Me,kt),m({claimId:r,event:"operation."+a,tenant:c,site:u,subject:E,actor:{kind:"passkey",name:N}},h(c,u,E,Q(...z)),ee=>[F(k,r,ee),l`UPDATE passkeys SET sign_count = ${S}, backup_state = ${Number(L)}
        WHERE tenant = ${c} AND site = ${u} AND credential_id = ${N} AND ${ee}`,j?l`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${v}
          WHERE id = ${E} AND state = 'queued' AND ${ee}`:l`UPDATE operations SET state = 'refused', updated = ${v}
          WHERE id = ${E} AND state = 'queued' AND ${ee}`])}let ie=a=>l`${a} AND used_claim IS NULL AND expires_at > ${v}`,B=a=>l`(SELECT count(*) FROM challenges WHERE ${ie(a)}) < ${vn}`,Y=a=>({optional:l`DELETE FROM challenges WHERE ${a} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${v} ORDER BY expires_at LIMIT ${Cn})`}),sn={issue({claimId:a,actor:s,tenant:r,site:c,purpose:u,digest:E,ttl:k,operationId:N=null,linkDigest:S=null}){T({actor:s,tenant:r,site:c,digest:E},{actor:"id",...p,digest:"digest"});let L=de(k,G.challenge),j={claimId:a,event:"challenge."+u,tenant:r,site:c,subject:E,actor:{kind:"page",name:s}};if(u==="register"&&N===null)return T({linkDigest:S},{linkDigest:"digest"}),m(j,l`${x(r,c,S)} AND ${B(l`link_digest = ${S}`)}`,H=>[Y(H),l`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${u}, l.digest, l.enrollment_revision, ${L}
            FROM registration_links l WHERE l.digest = ${S} AND ${H}`]);if(!["confirm","refuse"].includes(u)||S!==null)throw new Error("Invalid store input: purpose");return T({operationId:N},{operationId:"uuid"}),m(j,h(r,c,N,Q(we,ke,l`o.enrollment_revision IS NOT NULL`,B(l`operation_id = ${N}`))),H=>[Y(H),l`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${u}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${L}
          FROM operations o WHERE o.id = ${N} AND ${H}`])},async retryAfter(a,s,{operationId:r=null,linkDigest:c=null}){if(T({tenant:a,site:s},p),r===null==(c===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?T({linkDigest:c},{linkDigest:"digest"}):T({operationId:r},{operationId:"uuid"});let u=r===null?l`link_digest = ${c}`:l`operation_id = ${r}`;return(await d(l`SELECT min(expires_at) - ${v} AS wait FROM challenges
        WHERE tenant = ${a} AND site = ${s} AND ${ie(u)} AND NOT ${B(u)}`)).wait},async startedWith({tenant:a,site:s,operationId:r,challengeDigest:c,credentialId:u}){return T({tenant:a,site:s,operationId:r,challengeDigest:c,credentialId:u},{...p,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await d(l`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${s}
          AND c.digest = ${c}
          AND a.actor = ${"passkey:"+u}`)!=null},confirm:a=>re("confirm",a),refuse:a=>re("refuse",a)},Xe=(a,s,r,c)=>l`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${a} AND r.site = ${s} AND r.state = 'pending' AND ${c})`,cn={get:(a,s,r)=>d(l`SELECT * FROM passkeys WHERE tenant = ${a}
      AND site = ${s} AND credential_id = ${r}`),list:(a,s)=>i(l`SELECT * FROM passkeys WHERE tenant = ${a} AND site = ${s} ORDER BY created, credential_id`),pending:(a,s)=>i(l`SELECT * FROM pending_registrations WHERE tenant = ${a} AND site = ${s}
      AND state = 'pending' AND expires_at > ${v} ORDER BY expires_at, id`),issueLink({claimId:a,actor:s,tenant:r,site:c,principal:u,digest:E,ttl:k}){T({actor:s,tenant:r,site:c,principal:u,digest:E},{actor:"id",...p,principal:"id",digest:"digest"});let N=de(k,G.link);return m({claimId:a,event:"passkey.link",tenant:r,site:c,subject:E,actor:s},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${u})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${c} AND state = 'active')`,S=>[l`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${u}, e.revision, ${N}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${c} AND ${S}`])},async register({claimId:a,tenant:s,site:r,linkDigest:c,challengeDigest:u,credentialId:E,publicKey:k,signCount:N,backupEligible:S,backupState:L,ttl:j}){T({tenant:s,site:r,linkDigest:c,challengeDigest:u,credentialId:E,publicKey:k,signCount:N,backupEligible:S,backupState:L},{...p,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let H=de(j,G.registration),V=await He(k);return m({claimId:a,event:"passkey.register",tenant:s,site:r,subject:a,actor:{kind:"link",name:c}},Q(x(s,r,c),l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${u}
        AND c.purpose = 'register' AND c.link_digest = ${c} AND c.tenant = ${s} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${v})`),z=>[F(u,a,z),l`UPDATE registration_links SET used_claim = ${a}
          WHERE digest = ${c} AND used_claim IS NULL AND ${z}`,l`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${a}, l.digest, l.tenant, l.site, l.principal, ${E}, ${k}, ${V},
            ${N}, ${Number(S)}, ${Number(L)}, l.enrollment_revision, ${H}, 'pending'
          FROM registration_links l WHERE l.digest = ${c} AND ${z}`])},accept({claimId:a,actor:s,tenant:r,site:c,pendingId:u,code:E}){return T({actor:s,tenant:r,site:c,pendingId:u,code:E},{actor:"id",...p,pendingId:"uuid",code:"id"}),m({claimId:a,event:"passkey.accept",tenant:r,site:c,subject:u,actor:s},Xe(r,c,u,l`r.short_code = ${E} AND r.expires_at > ${v}
          AND ${I(r,c,l`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),k=>[l`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${u} AND state = 'pending' AND ${k}`,l`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${v}
            FROM pending_registrations r WHERE r.id = ${u} AND ${k}`])},refuse({claimId:a,actor:s,tenant:r,site:c,pendingId:u}){return T({actor:s,tenant:r,site:c,pendingId:u},{actor:"id",...p,pendingId:"uuid"}),m({claimId:a,event:"passkey.refuse",tenant:r,site:c,subject:u,actor:s},Xe(r,c,u,l`1 = 1`),E=>[l`UPDATE pending_registrations SET state = 'refused' WHERE id = ${u} AND ${E}`])},disable({claimId:a,actor:s,tenant:r,site:c,credentialId:u}){T({actor:s,tenant:r,site:c,credentialId:u},{actor:"id",...p,credentialId:"blob"});let E=l`tenant = ${r} AND site = ${c} AND credential_id = ${u}`;return m({claimId:a,event:"passkey.disable",tenant:r,site:c,subject:u,actor:s},l`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,k=>[l`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${k}`])}},ln={get:()=>d(l`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:a,actor:s}){return T({actor:s},{actor:"id"}),m({claimId:a,event:"writer.initialize",subject:t+"/1",actor:s},l`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[l`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],l`1 = 1`)},advance({claimId:a,actor:s,phase:r}){if(T({actor:s},{actor:"id"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return m({claimId:a,event:"writer."+r,subject:t+"/"+(n+1),actor:s},l`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})`,c=>[l`UPDATE writer_authority SET generation = ${n+1}, phase = ${r}
          WHERE singleton = 1 AND ${c}`],l`1 = 1`)}};async function dn(a){T({claimId:a},{claimId:"uuid"});try{let s=await d(l`SELECT event, subject FROM audit WHERE claim_id = ${a}`);return s?{kind:"won",claimId:a,event:s.event,subject:s.subject}:{kind:"unknown",claimId:a}}catch{return{kind:"unknown",claimId:a}}}let un={list:a=>i(l`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${a} ORDER BY a.seq`),async verify({pageSize:a=500,count:s=null}={}){T({pageSize:a},{pageSize:"positive"}),s!==null&&T({count:s},{count:"positive"});let r=0,c=0,u=null,E=null;for(;;){let k=s===null?a:Math.min(a,s-r),N=await i(l`SELECT * FROM audit WHERE seq > ${c} ORDER BY seq LIMIT ${k}`);for(let S of N){let L=S.previous!==u?"previous":S.digest!==await Et(S)?"digest":null;if(L)return{ok:!1,seq:S.seq,claimId:S.claim_id,reason:L};({seq:c,digest:u}=S),E=await Fn(E,S),r++}if(r===s)return{ok:!0,count:r,last:u,full:E};if(N.length<k)return s!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,count:r,last:u,full:E}}}};return{auth:Ee((a,s)=>i({sql:a,params:s})," AND expires_at > "+v.sql),tenants:f,principals:b,sites:w,tokens:D,grants:M,enrollments:C,policies:q,operations:_,approvals:O,challenges:sn,passkeys:cn,writers:ln,audit:un,resolve:dn}}async function Tt(e,{tenant:t,site:n,operationId:o}){try{let i=await e.operations.get(t,n,o);if(i?.required_action!==$.testChange)return{kind:"refused"};if(i.state==="completed")return{kind:"completed"};if(i.state!=="running")return{kind:"refused"};let{kind:d}=await e.operations.completeTest({claimId:K(),tenant:t,site:n,operationId:o,runClaimId:i.run_claim});return d==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,o)).state==="completed"?"completed":d}}catch{return{kind:"unavailable"}}}var te=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},A=(e,t)=>{if(!e)throw new te(t)};function ae(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"")}function oe(e){A(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return A(ae(t)===e,"malformed"),t}var Nt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),Fe=(e,t)=>e.length===t.length&&e.every((n,o)=>n===t[o]);function Te(e,t,n){A(n<8&&t<e.length,"malformed");let o=e[t]>>5,i=e[t]&31,d=t+1,g=i;if(o===7)return A(i>=20&&i<=22,"malformed"),[[!1,!0,null][i-20],d];if(i>=24){A(i<=26,"malformed");let h=1<<i-24;A(d+h<=e.length,"malformed"),g=0;for(let f of e.subarray(d,d+h))g=g*256+f;A(g>=[24,256,65536][i-24],"malformed"),d+=h}if(o===0)return[g,d];if(o===1)return[-1-g,d];if(o===2||o===3){A(g<=e.length-d,"malformed");let h=e.subarray(d,d+g);return[o===2?h:$t(h),d+g]}A(o!==6,"malformed");let m=()=>{let[h,f]=Te(e,d,n+1);return d=f,h};if(o===4){let h=[];for(let f=0;f<g;f++)h.push(m());return[h,d]}let p=new Map;for(let h=0;h<g;h++){let f=m();A(["string","number"].includes(typeof f)&&!p.has(f),"malformed"),p.set(f,m())}return[p,d]}function _t(e){let[t,n]=Te(e,0,0);return A(n===e.length,"malformed"),t}function $t(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new te("malformed")}}function Rt(e,{type:t,challenge:n,origin:o}){let i=$t(e),d;try{d=JSON.parse(i)}catch{throw new te("malformed")}A(d!==null&&typeof d=="object"&&!Array.isArray(d)&&JSON.stringify(d)===i.replaceAll("\\/","/"),"malformed"),A(d.type===t,"type"),A(typeof n=="string"&&n.length>0&&d.challenge===n,"challenge"),A(typeof o=="string"&&d.origin===o,"origin"),A((d.crossOrigin===void 0||d.crossOrigin===!1)&&d.topOrigin===void 0,"cross_origin")}async function vt(e,t,n){A(e.length>=37,"malformed"),A(typeof t=="string"&&t.length>0&&Fe(e.subarray(0,32),await Nt(new TextEncoder().encode(t))),"rp_id");let o=e[32];A(o&1,"user_presence"),A(o&4,"user_verification");let i=!!(o&8),d=!!(o&16);A(i||!d,"backup_flags");let g=new DataView(e.buffer,e.byteOffset).getUint32(33);A(!!(o&64)===n,"malformed");let m={signCount:g,backupEligible:i,backupState:d},p=37;if(n){A(e.length>=55,"malformed");let h=e[53]*256+e[54];p=55+h,A(h>=1&&h<=1023&&p<e.length,"credential_id"),m.credentialId=e.subarray(55,p);let[,f]=Te(e,p,0);m.publicKey=e.subarray(p,f),p=f}if(o&128){let[h,f]=Te(e,p,0);A(h instanceof Map,"malformed"),p=f}return A(p===e.length,"malformed"),m}var We=2n**256n-2n**224n+2n**192n+2n**96n-1n,Un=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,St=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Pn(e,t){return e<We&&t<We&&(t*t-e*e*e+3n*e-Un)%We===0n}async function Dt(e){let t=_t(e);A(t instanceof Map,"public_key");let n=(p,h)=>{let f=t.get(p);return A(f instanceof Uint8Array&&(h===void 0||f.length===h),"public_key"),f},o=t.get(3);A(o===-7||o===-257,"algorithm");let i,d,g,m;if(o===-7){A(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let p=n(-2,32),h=n(-3,32);A(Pn(St(p),St(h)),"public_key"),i="raw",d=Uint8Array.from([4,...p,...h]),g={name:"ECDSA",namedCurve:"P-256"}}else{let p=n(-1),h=n(-2);m=p.length,A(t.size===4&&t.get(1)===3&&p.length>=256&&p.length<=512&&p[0]>=(p.length===256?128:1)&&p.at(-1)%2===1&&Fe(h,[1,0,1]),"public_key"),i="jwk",d={kty:"RSA",n:ae(p),e:ae(h)},g={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:o,signatureLength:m,key:await crypto.subtle.importKey(i,d,g,!1,["verify"])}}catch{throw new te("public_key")}}function Bn(e){let t=new Uint8Array(64);A(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let o of[32,64]){let i=e[n+1],d=e.subarray(n+2,n+2+i);A(e[n]===2&&i>=1&&i<=33&&d.length===i,"signature");let g=d[0]===0;A(d[0]<128&&(g?i>1&&d[1]>=128:i<=32),"signature");let m=g?d.subarray(1):d;t.set(m,o-m.length),n+=2+i}return A(n===e.length,"signature"),t}async function zn(e,t,n){let{algorithm:o,signatureLength:i,key:d}=await Dt(e),g;o===-7?g=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},d,Bn(t),n):(A(t.length===i,"signature"),g=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",d,t,n)),A(g===!0,"signature")}async function Ot({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:o,origin:i,rpId:d}){Rt(oe(t),{type:"webauthn.create",challenge:o,origin:i});let g=_t(oe(n));A(g instanceof Map&&g.size===3&&typeof g.get("fmt")=="string"&&g.get("attStmt")instanceof Map&&g.get("authData")instanceof Uint8Array,"malformed");let m=await vt(g.get("authData"),d,!0);return A(Fe(m.credentialId,oe(e)),"credential_id"),await Dt(m.publicKey),{credentialId:e,publicKey:ae(m.publicKey),signCount:m.signCount,backupEligible:m.backupEligible,backupState:m.backupState}}async function xt({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:o,challenge:i,origin:d,rpId:g,passkey:m}){A(typeof m?.credentialId=="string"&&e===m.credentialId,"credential_id");let p=oe(t),h=oe(n);Rt(p,{type:"webauthn.get",challenge:i,origin:d});let{signCount:f,backupEligible:y,backupState:b}=await vt(h,g,!1);A(y===m.backupEligible,"backup_flags");let w=new Uint8Array(h.length+32);return w.set(h),w.set(await Nt(p),h.length),await zn(oe(m.publicKey),oe(o),w),A(f>m.signCount||f===0&&m.signCount===0,"counter"),{signCount:f,backupState:b}}var Xn=Object.freeze(["register","confirm","refuse"]),Jn=Xn.slice(1),je=()=>ae(crypto.getRandomValues(new Uint8Array(32))),Ct=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),se=async e=>Array.from(await Ct(e),t=>t.toString(16).padStart(2,"0")).join(""),Se=/^[A-Za-z0-9_-]{43}$/,It=/^[A-Za-z0-9_-]{1,256}$/,Gn=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function qe(e,t,...n){return ae(await Ct(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Zn(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var $e=class extends Error{},P=(e,t)=>{if(!e)throw new $e(t)},Ne=e=>async t=>{try{return await e(t)}catch(n){return n instanceof $e?{kind:"refused",reason:n.message}:n instanceof te?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Lt({store:e,origin:t,rpId:n,accepts:o=[$.testChange]}){let i=new URL(t);if(i.origin!==t||i.hostname!==n||i.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function d(f){let y=await f;return y.kind==="unknown"&&(y=await e.resolve(y.claimId)),y.kind}async function g(f,y,b,w){let D=await d(f);if(D==="won")return null;if(D!=="refused")return{kind:D};let R=await e.challenges.retryAfter(y,b,w);return P(R!==null,"store"),{kind:"limited",retryAfter:R}}async function m(f,y){P(It.test(f)&&It.test(y),"input");let b=await e.enrollments.get(f,y);return P(b?.state==="active","enrollment"),P(Zn(b.admin_origin,n),"admin_host"),b}async function p(f,y,b,w){P(Jn.includes(w),"purpose"),P(Gn.test(b),"input");let D=await e.operations.get(f,y,b);return P(D&&o.includes(D.required_action),"operation"),D}let h=(f,y,b)=>qe(f,y,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Ne(async({tenant:f,site:y,link:b})=>{P(Se.test(b),"input");let w=await m(f,y),D=je(),R=await se(b),M=await qe(D,"register",f,y,R),C=await g(e.challenges.issue({claimId:K(),actor:"passkey-page",tenant:f,site:y,purpose:"register",digest:await se(M),linkDigest:R,ttl:G.challenge}),f,y,{linkDigest:R});return C||{kind:"ok",nonce:D,adminOrigin:w.admin_origin,options:{challenge:M,rp:{id:n,name:"Pagefeather management at "+i.host},user:{id:je(),name:y,displayName:y},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:G.challenge}}}),finishRegistration:Ne(async({tenant:f,site:y,link:b,nonce:w,credentialId:D,clientDataJSON:R,attestationObject:M})=>{P(Se.test(b)&&Se.test(w),"input"),await m(f,y);let C=await se(b),q=await qe(w,"register",f,y,C),_=await Ot({credentialId:D,clientDataJSON:R,attestationObject:M,challenge:q,origin:t,rpId:n}),O=K(),I=await d(e.passkeys.register({claimId:O,tenant:f,site:y,linkDigest:C,challengeDigest:await se(q),..._,ttl:G.registration}));return P(I!=="refused","store"),I!=="won"?{kind:I}:{kind:"ok",pendingId:O,shortCode:await He(_.publicKey)}}),beginDecision:Ne(async({tenant:f,site:y,operationId:b,purpose:w})=>{let D=await m(f,y),R=await p(f,y,b,w),M=await e.policies.get(f,y),C=je(),q=await h(C,w,R),_=await g(e.challenges.issue({claimId:K(),actor:"passkey-page",tenant:f,site:y,purpose:w,digest:await se(q),operationId:b,ttl:G.challenge}),f,y,{operationId:b});return _||{kind:"ok",nonce:C,options:{challenge:q,rpId:n,allowCredentials:[],userVerification:"required",timeout:G.challenge},change:{operationId:b,changeId:R.change_id,action:R.required_action,request:JSON.parse(R.request),digest:R.digest,created:R.created,expiresAt:R.expires_at,adminOrigin:D.admin_origin,onePersonConfirms:M?.self_confirm===1}}}),finishDecision:Ne(async({tenant:f,site:y,operationId:b,purpose:w,nonce:D,credentialId:R,clientDataJSON:M,authenticatorData:C,signature:q})=>{P(Se.test(D),"input");let _=await m(f,y),O=await p(f,y,b,w),I=await e.passkeys.get(f,y,R);P(I?.enabled===1,"passkey");let x=await h(D,w,O),F=w==="confirm"&&O.required_action===$.testChange&&["running","completed"].includes(O.state),{signCount:re,backupState:ie}=await xt({credentialId:R,clientDataJSON:M,authenticatorData:C,signature:q,challenge:x,origin:t,rpId:n,passkey:{credentialId:I.credential_id,publicKey:I.public_key,signCount:F?0:I.sign_count,backupEligible:I.backup_eligible===1}});if(F)P(await e.challenges.startedWith({tenant:f,site:y,operationId:b,challengeDigest:await se(x),credentialId:R}),"store");else{w==="confirm"&&await e.operations.completeLeftTest({tenant:f,site:y});let Y=await d(e.challenges[w]({claimId:K(),tenant:f,site:y,operationId:b,challengeDigest:await se(x),credentialId:R,signCount:re,backupState:ie}));if(P(Y!=="refused","store"),Y!=="won")return{kind:Y}}let B="refused";return w==="confirm"&&(B=(await Tt(e,{tenant:f,site:y,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:O.change_id,state:B,final:B!=="running",adminOrigin:_.admin_origin}})})}var Kn={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Mt=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ne=(e,t)=>Mt(Kn[e],{error:{kind:e,retryAfter:t}}),Yn=16384;async function Vn(e){let t=e.body?.getReader(),n=[],o=0;for(;t;){let{done:g,value:m}=await t.read();if(g)break;if(o+=m.length,o>Yn)return t.cancel().catch(()=>{}),null;n.push(m)}let i=new Uint8Array(o),d=0;for(let g of n)i.set(g,d),d+=g.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(i)}var _e=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(o,{flow:i,params:{tenant:d,site:g}}){if(o.method!=="POST")return ne("method_not_allowed");if(o.headers.has("authorization")||new URL(o.url).search)return ne("invalid_request");if(o.headers.get("sec-fetch-site")!=="same-origin"||o.headers.get("origin")!==i.origin)return ne("wrong_origin");if(o.headers.get("content-type")!=="application/json")return ne("unsupported_media_type");let m;try{let y=await Vn(o);if(y===null)return ne("too_large");if(m=JSON.parse(y),JSON.stringify(m)!==y||Object.keys(m).sort().join()!==[...n].sort().join()||!Object.values(m).every(b=>typeof b=="string"))return ne("invalid_request")}catch{return ne("invalid_request")}let p=await i[t]({...m,tenant:d,site:g});if(p.kind!=="ok")return ne(p.kind,p.retryAfter);let{kind:h,...f}=p;return Mt(200,f)}}),Ht=Object.freeze([_e("registration/begin","beginRegistration",["link"]),_e("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),_e("decision/begin","beginDecision",["operationId","purpose"]),_e("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var Qn=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),Ue="text/javascript; charset=utf-8",er=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",dt]],["/assets/pages/ui.js",[Ue,ut]],["/assets/pages/register.js",[Ue,pt]],["/assets/pages/confirm.js",[Ue,ft]]]),tr={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},ce=e=>String(e).replace(/[&<>"']/g,t=>tr[t]);function Ft({title:e,module:t,data:n,main:o}){let i=Object.entries(n).map(([d,g])=>" data-"+d+'="'+ce(g)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${ce(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${ce(t)}"><\/script>
</head>
<body>
<main${i.join("")}>
<h1>${ce(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${o}
</main>
</body>
</html>
`}var jt=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",qt=(e,t)=>`<dt>Tenant</dt><dd class="stored">${ce(e)}</dd>
<dt>Site</dt><dd class="stored">${ce(t)}</dd>`,nr=(e,t,n)=>Ft({title:"Register a passkey",module:"register.js",data:{api:jt(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${ce(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${qt(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),rr=(e,t,n)=>Ft({title:"Confirm a change",module:"confirm.js",data:{api:jt(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${qt(e,t)}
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
</section>`}),Re="([A-Za-z0-9_-]{1,256})",ir="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",or=new RegExp("^/changes/"+Re+"/"+Re+"/"+ir+"$"),ar=Ht.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",Re).replace("{site}",Re)+"$")})),Ut=(e,t)=>new Response(t,{headers:{...Qn,"content-type":e}}),Wt=e=>Ut("text/html; charset=utf-8",e);function Pt({flow:e}){return async t=>{let n=new URL(t.url).pathname;for(let{route:d,pattern:g}of ar){let m=g.exec(n);if(m)return await d.handle(t,{flow:e,params:{tenant:m[1],site:m[2]}})}if(t.method!=="GET")return null;let o=er.get(n);if(o)return Ut(...o);let i=gt.exec(n);return i?Wt(nr(e,i[1],i[2])):(i=or.exec(n),i?Wt(rr(i[1],i[2],i[3])):null)}}var me=Object.freeze(['{"command":"test-change"}']),ve=1024,sr=36e5,Z=(e,t)=>[e,{error:{kind:t}}];async function cr(e){let t=e.body?.getReader(),n=new Uint8Array(ve),o=0;for(;t;){let{done:i,value:d}=await t.read();if(i)break;if(o+d.length>ve)return t.cancel().catch(()=>{}),null;n.set(d,o),o+=d.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,o))}async function Bt(e,t){if(new URL(e.url).search)return Z(400,"invalid_query");let n;try{n=await cr(e)}catch{return Z(400,"invalid_request")}return n===null?Z(413,"too_large"):t.includes(n)?null:Z(400,"invalid_request")}async function lr(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),o=>o.toString(16).padStart(2,"0")).join("")}async function zt(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var Pe=(e,t)=>e?.required_action===$.testChange&&e.principal===t.principal;async function Xt(e,{tenant:t,site:n,caller:o,request:i}){if(i.headers.get("content-type")!=="application/json")return Z(415,"unsupported_media_type");let d=await Bt(i,me);if(d)return d;let g=i.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(g))return Z(400,"invalid_idempotency_key");let m=await e.enrollments.get(t,n),p=await e.policies.get(t,n),h=await zt(e,e.operations.submit({claimId:K(),tenant:t,site:n,key:g,request:me[0],action:$.testChange,requesterDigest:o.digest,ttl:sr,changeId:await lr(o.principal,g),enrollmentRevision:m?.revision??1,policyRevision:p?.revision??1}));if(h.kind==="won")return[201,{operationId:h.claimId,state:"queued"}];if(h.kind==="existing")return[200,{operationId:h.operation.id,state:h.operation.state}];if(h.kind==="limited")return[...Z(429,"limited"),{"retry-after":String(Math.ceil(h.retryAfter/1e3))}];let f={conflict:409,refused:409}[h.kind];return f?Z(f,h.kind):Z(503,"store_unavailable")}async function Jt(e,{tenant:t,site:n,id:o,caller:i,request:d}){let g=await Bt(d,[""]);if(g)return g;let m=await e.operations.get(t,n,o);if(!Pe(m,i))return Z(404,"not_found");let p=[200,{operationId:o,state:"cancelled"}];if(m.state==="cancelled")return p;let{kind:h}=await zt(e,e.operations.cancel({claimId:K(),tenant:t,site:n,operationId:o,requesterDigest:i.digest}));return h==="won"?p:h==="refused"?Z(409,"refused"):Z(503,"store_unavailable")}var Kt=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:$.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:$.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:$.operationsRead}],dr={operationId:{type:"string"},state:{type:"string"}},Gt={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+ve+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},Be=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:dr}}}}),ur=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+me.join(" or "),enum:me.map(e=>JSON.parse(e))}}}},responses:{...Gt,200:Be("The operation of an earlier request with this key"),201:Be("Queued. A passkey must confirm it"),409:{description:"Refused, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Gt,200:Be("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function pr({writes:e=!1}={}){let t={};for(let n of Kt){let o=[...n.path.matchAll(/\{(\w+)\}/g)].map(i=>({name:i[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&o.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:o,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:o,...i}of e?ur:[]){let d=[...n.matchAll(/\{(\w+)\}/g)].map(g=>({name:g[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...d,...o],security:[{bearer:[]}],...i}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function Zt(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?pe(JSON.parse(e.result)):null),n}function W(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function Yt({auth:e,operations:t,siteStatus:n,writeStore:o,origin:i}){let d=o&&i?.rpId?Pt({flow:Lt({store:o,origin:i.origin,rpId:i.rpId})}):void 0,g=async(p,h,f,y)=>{let b=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(p.headers.get("authorization")??"")?.[1];return lt(e,b,{tenant:h,site:f,action:y})},m=({kind:p})=>W({unauthenticated:401,forbidden:403,store_unavailable:503}[p]??503,{error:{kind:p}});return async p=>{let h=await d?.(p);if(h)return h;let f=new URL(p.url).pathname;if(p.method==="GET"&&f==="/api/v1/health")return W(200,{version:"1",status:"ok"});if(p.method==="GET"&&f==="/api/v1/openapi.json")return W(200,pr({writes:!!o}));let y=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(f);if(p.method==="GET"&&y){let[,_,O]=y,I=Kt.find(F=>F.path.endsWith("/status")),x=await g(p,_,O,I.action);if(!x.allowed)return m(x);if(new URL(p.url).search||p.body)return W(400,{error:{kind:"invalid_query"}});if(!n)return W(503,{error:{kind:"unavailable"}});try{let F=await n(_,O,{signal:p.signal,principal:x.principal,digest:x.digest});return F.kind==="not_found"?W(404,{error:{kind:"not_found"}}):F.kind!=="status"?W(503,{error:{kind:F.kind}}):W(200,F)}catch{return W(503,{error:{kind:"unavailable"}})}}let b=o&&p.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(f);if(b){let[,_,O,I]=b,x=await g(p,_,O,$.testChange);if(!x.allowed)return m(x);try{return W(...await(I?Jt:Xt)(o,{tenant:_,site:O,id:I,caller:x,request:p}))}catch{return W(503,{error:{kind:"store_unavailable"}})}}let w=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(f);if(p.method!=="GET"||!w)return W(404,{error:{kind:"not_found"}});let[,D,R,M]=w,C=await g(p,D,R,$.operationsRead),q=o&&M&&C.kind==="forbidden"?await g(p,D,R,$.testChange):C;if(!q.allowed)return m(q);try{if(M){let x=await t.get(D,R,M);return x&&(C.allowed||Pe(x,q))?W(200,Zt(x,!0)):W(404,{error:{kind:"not_found"}})}let _=new URL(p.url).searchParams,O=_.get("limit");if([..._.keys()].some(x=>!["limit","cursor"].includes(x))||O!==null&&!/^[0-9]{1,3}$/.test(O))return W(400,{error:{kind:"invalid_query"}});let I;try{I=await t.historyPage(D,R,{limit:O===null?50:Number(O),cursor:_.get("cursor")})}catch(x){if(["Invalid limit","Invalid cursor"].includes(x.message))return W(400,{error:{kind:"invalid_query"}});throw x}return W(200,{operations:I.operations.map(x=>Zt(x)),nextCursor:I.nextCursor})}catch{return W(503,{error:{kind:"store_unavailable"}})}}}var De=2,fr="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",mr=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),gr=`SELECT type, name, tbl_name, trim(replace(replace(replace(${mr}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function hr(e){let{rows:t}=await e.read({sql:gr+" ORDER BY type, name",params:[]});if(!t.length)throw new J("unavailable");let n=t.map(i=>[i.type,i.name,i.tbl_name,i.sql]),o=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(o),i=>i.toString(16).padStart(2,"0")).join("")}async function Vt(e){if(await hr(e)!==fr)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+De)}var Er={"cache-control":"private, no-store, no-cache, max-age=0","cdn-cache-control":"no-store","surrogate-control":"no-store"},yr={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},Qt="PF_MANAGEMENT_WRITES",br="test-change",en=e=>e===br,kr=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function tn(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!kr.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function nn(e){let t=new Headers(e.headers);for(let[n,o]of Object.entries(Er))t.set(n,o);t.set("x-content-type-options","nosniff");for(let[n,o]of Object.entries(yr))t.has(n)||t.set(n,o);return new Response(e.body,{status:e.status,headers:t})}function ze(e,t){return nn(Response.json({error:{kind:t}},{status:e}))}function rn({origin:e,handler:t,accepts:n=()=>!0}){return async o=>{if(!e)return ze(503,"origin_not_configured");let i=null;try{i=new URL(o.url).origin}catch{}if(i!==e.origin||!n(o))return ze(421,"wrong_origin");try{return nn(await t(o))}catch{return ze(503,"unavailable")}}}var on="127.0.0.1";function Ar(e,t){let n=tn(e??new URL("http://"+on+":"+t).origin,{localPort:t});if(!n)throw new Error("Invalid PF_MANAGEMENT_ORIGIN: use http://127.0.0.1 or http://localhost with the listening port");return n}function Tr({origin:e,auth:t,operations:n,siteStatus:o,writeStore:i}){return rn({origin:e,handler:Yt({auth:t,operations:n,siteStatus:o,writeStore:i,origin:e}),accepts:d=>d.headers.get("host")===e?.host})}function Sr(e,t=n=>Deno.env.get(n)){let n;try{n=t(Qt)}catch{return}if(!en(n))return;let o=t("PF_MANAGEMENT_STORE_ID"),i=t("PF_MANAGEMENT_GENERATION");if(!o||!/^[1-9][0-9]{0,14}$/.test(i??""))throw new Error("The write routes need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION");return At(Le(e),{storeId:o,generation:Number(i)})}async function an(){let e=Deno.env.get("PF_MANAGEMENT_SQLITE");if(!e)throw new Error("Set PF_MANAGEMENT_SQLITE to the initialized database path");let t=at(e);try{let p=t.db.prepare("SELECT version FROM schema_version LIMIT 2").all();if(p.length!==1||p[0].version!==De)throw new Error("Unexpected version marker");await Vt(Le(t.db))}catch(p){throw t.close(),new Error("Unsupported management schema. Expected version "+De+". For a version 1 store, stop the service, make a backup, then run management/migrate.mjs",{cause:p})}let n=Number(Deno.env.get("PF_MANAGEMENT_PORT")??"8080");if(!Number.isInteger(n)||n<1||n>65535)throw new Error("Invalid port");let o=Ar(Deno.env.get("PF_MANAGEMENT_ORIGIN"),n),i=Deno.env.get("PF_MANAGEMENT_STATUS_CONFIG"),d;if(i){let p=JSON.parse(await wr(i,"utf8")),h=Object.fromEntries(p.sites.map(f=>[f.tokenEnv,Deno.env.get(f.tokenEnv)]));d=await rt({...p,environment:h})}let g=st(t.db),m=Sr(t.db);return Deno.serve({hostname:on,port:n},Tr({origin:o,auth:t,operations:g,siteStatus:d,writeStore:m}))}await an();
