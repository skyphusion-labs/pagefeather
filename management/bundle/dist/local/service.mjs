import{readFile as Jr}from"node:fs/promises";var Be=["completed","failed","refused","partial"],Hn=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function pt(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Be[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Hn.includes(n.error?.kind)))return{kind:"unknown"};let a={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(a.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:a}}function ft(e,{share:t=!0}={}){let n=new Map;return async(a,l,{signal:p,principal:f,digest:E}={})=>{let h=JSON.stringify([a,l]);if(p?.aborted)return{kind:"unknown"};let y=n.get(h);if(!y){let b=[...n.values()].filter(w=>w.tenant===a).length;if(n.size>=4||b>=2)return{kind:"busy"};y=Object.assign(new Set,{tenant:a}),n.set(h,y)}if(y.size>=32||[...y].some(b=>b.controller.signal.aborted))return{kind:"busy"};let d=t?y.values().next().value:void 0;if(!d){let b=new AbortController,w=Promise.resolve().then(()=>e(a,l,{signal:b.signal,principal:f,digest:E})).finally(()=>{y.delete(d),y.size===0&&n.delete(h)});d={controller:b,promise:w,callers:0},y.add(d)}d.callers++;let g;try{if(!p)return await d.promise;let b=new Promise(w=>{g=()=>w({kind:"unknown"}),p.addEventListener("abort",g,{once:!0}),p.aborted&&g()});return await Promise.race([d.promise,b])}finally{g&&p.removeEventListener("abort",g),d.callers--,d.callers===0&&p?.aborted&&d.controller.abort()}}}import{readFile as Pn}from"node:fs/promises";import{isAbsolute as mt,join as ze}from"node:path";import{pathToFileURL as Bn}from"node:url";import{fileURLToPath as Wn}from"node:url";import{isAbsolute as jn}from"node:path";var Fn=new Set(["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"]);function qn(e,t){return Object.hasOwn(e,"HOME")?Object.keys(e).length===1&&e.HOME===t&&!t.includes("\0"):Object.entries(e).every(([n,a])=>Fn.has(n)&&typeof a=="string"&&!a.includes("\0"))}function Un(e,t){let n;try{n=JSON.parse(e)}catch{return{kind:"invalid_result"}}return!n||n.schema!==1||![0,1,2,3].includes(t)||n.code!==t||n.ok!==(t===0)||typeof n.command!="string"&&!(n.command===null&&t===2&&n.error?.kind==="refused")||t!==0&&typeof n.error?.kind!="string"?{kind:"invalid_result"}:{kind:"result",result:n}}async function ht(e){let{node:t,entry:n,args:a,cwd:l,env:p,timeout:f=3e4,maxBytes:E=1048576,signal:h}=e??{};if(!p||typeof p!="object"||Array.isArray(p))return{kind:"invalid_configuration"};let y={...p};if(![t,n,l].every(v=>typeof v=="string"&&jn(v))||!Array.isArray(a)||a.some(v=>typeof v!="string"||v.includes("\0"))||!qn(y,l)||!Number.isSafeInteger(f)||f<1||f>36e5||!Number.isSafeInteger(E)||E<1||E>16777216)return{kind:"invalid_configuration"};if(h?.aborted)return{kind:"unknown"};let d;try{if(!(await Deno.stat(n)).isFile)return{kind:"spawn_failed"};if(h?.aborted)return{kind:"unknown"};let v=Wn(new URL("./node-runner.mjs",import.meta.url));d=new Deno.Command(t,{args:[v,String(f),n,...a],cwd:l,clearEnv:!0,env:y,stdin:"null",stdout:"piped",stderr:"piped"}).spawn()}catch{return{kind:"spawn_failed"}}let g=[],b=!1,w,R,D=new Promise(v=>{let x=()=>{if(b)return;b=!0;try{d.kill("SIGTERM")}catch{}for(let O of g)O.cancel().catch(()=>{});let I=setTimeout(()=>{try{d.kill("SIGKILL")}catch{}},1e3);d.status.then(()=>{clearTimeout(I),v({kind:"unknown"})},()=>{clearTimeout(I),v({kind:"unknown"})})};w=setTimeout(x,f+1e3),R=x}),L=()=>R();h?.addEventListener("abort",L,{once:!0}),h?.aborted&&L();async function C(v,x){let I=v.getReader();g.push(I);let O=[],q=0;for(;;){let{done:K,value:V}=await I.read();if(K)break;if(q+=V.length,q>E)return R(),"";x&&O.push(V)}if(!x||b)return"";let re=new Uint8Array(q),ie=0;for(let K of O)re.set(K,ie),ie+=K.length;return new TextDecoder().decode(re)}async function j(){try{let[v,,x]=await Promise.all([C(d.stdout,!0),C(d.stderr,!1),d.status]);if(b||!x.success&&x.code>=124||x.signal)return{kind:"unknown"};let I=Un(v,x.code);return I.kind==="result"?I:{kind:"unknown"}}catch{return R(),await D}}try{return await Promise.race([j(),D])}finally{clearTimeout(w),h?.removeEventListener("abort",L)}}async function Et({packageRoot:e,version:t,node:n,sites:a,environment:l=process.env}){if(![e,n].every(d=>typeof d=="string"&&mt(d)))throw new Error("Invalid CLI configuration");let p=JSON.parse(await Pn(ze(e,"package.json"),"utf8"));if(p.name!=="pagefeather"||p.version!==t||p.bin?.pagefeather!=="bin/pagefeather.mjs")throw new Error("Unexpected CLI package");let f=d=>import(Bn(ze(e,d)).href),E=await f("deploy/provision/grammar.mjs"),{cloudflare:h}=await f("deploy/provision/cloudflare-edges.mjs");if(!E.SITE_VERBS?.includes("status")||!Array.isArray(E.WRITE_VERBS)||E.WRITE_VERBS.includes("status")||!h.verbs.status)throw new Error("CLI status metadata unavailable");let y=new Map;for(let d of a){if(![d.tenant,d.id,d.name].every(b=>typeof b=="string"&&/^[a-z0-9][a-z0-9-]*$/.test(b))||!mt(d.stateDir)||d.edge!=="cloudflare"||!/^[A-Z][A-Z0-9_]*$/.test(d.tokenEnv)||!/^[a-f0-9]{32}$/i.test(d.accountId))throw new Error("Invalid site configuration");let g=JSON.stringify([d.tenant,d.id]);if(y.has(g))throw new Error("Duplicate site configuration");y.set(g,{...d})}return ft(async(d,g,{signal:b})=>{let w=y.get(JSON.stringify([d,g]));if(!w)return{kind:"not_found"};let R=l[w.tokenEnv];if(typeof R!="string"||!R)return{kind:"unavailable"};let D={CLOUDFLARE_API_TOKEN:R,CLOUDFLARE_ACCOUNT_ID:w.accountId},L=await ht({node:n,entry:ze(e,"bin/pagefeather.mjs"),cwd:e,args:["site","status",w.name,"--edge",w.edge,"--state",w.stateDir,"--json"],env:D,timeout:1e4,maxBytes:65536,signal:b});if(L.kind!=="result")return{kind:"unknown"};let C=L.result;return pt({kind:"status",siteId:g,outcome:Be[C.code],cli:{...C,error:C.error??null,state:C.result?.report?.state}},g)})}import{DatabaseSync as zn}from"node:sqlite";function Se(e,t=""){return{async lookup(n){let a=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(a.length!==1)return null;let l=a[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(l,f)))throw new Error("Invalid token row");let p=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[l.tenant,l.principal]);return{tenant:l.tenant,principal:l.principal,expiresAt:l.expires_at,revokedAt:l.revoked_at,grants:p}}}}var oe=Object.freeze({any:"any",testChange:"test-change"}),X=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function yt(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new X("unavailable",{cause:new Error("Invalid statement")});return e}var gt=new WeakSet;function c(e,...t){let n=e[0],a=[];t.forEach((p,f)=>{if(p!==null&&typeof p=="object"){if(!gt.has(p))throw new Error("Invalid SQL value");n+=p.sql,a.push(...p.params)}else n+="?",a.push(p);n+=e[f+1]});let l=Object.freeze({sql:n,params:Object.freeze(a)});return gt.add(l),l}var _=c`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`;function bt(e){let t=new zn(e);return t.exec("PRAGMA foreign_keys = ON"),{db:t,...Se((n,a)=>t.prepare(n).all(...a)),close:()=>t.close()}}function Te(e){e.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");function t(n){let{sql:a,params:l}=yt(n),p=e.prepare(a);return p.columns().length?{rows:p.all(...l).map(f=>({...f})),changes:0}:{rows:[],changes:Number(p.run(...l).changes)}}return{work:oe.any,async atomic(n){if(!Array.isArray(n)||!n.length||e.isTransaction)throw new X("unavailable");let a=!1;try{e.exec("BEGIN IMMEDIATE");let l=n.map(t);return a=!0,e.exec("COMMIT"),l}catch(l){let p=e.isTransaction;try{p&&e.exec("ROLLBACK")}catch{throw new X("unknown",{cause:l})}throw new X(a&&!p?"unknown":"unavailable",{cause:l})}},async read(n){try{return{rows:t(n).rows,changes:0}}catch(a){throw new X("unavailable",{cause:a})}}}}function Ne(e,t,{limit:n=50,cursor:a=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let l=null;if(a!==null){if(typeof a!="string"||a.length>256||!/^[A-Za-z0-9_-]+$/.test(a))throw new Error("Invalid cursor");try{l=JSON.parse(atob(a.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(l)||l.length!==2||!Number.isSafeInteger(l[0])||typeof l[1]!="string"||!/^[a-f0-9-]{36}$/.test(l[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(l?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...l?[l[0],l[0],l[1]]:[],n+1],page(p){let f=p.slice(0,n),E=f.at(-1);return{operations:f,nextCursor:p.length<=n?null:btoa(JSON.stringify([E.created,E.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function kt(e){let t=e.prepare("SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?");return{get(n,a,l){return t.get(n,a,l)??null},historyPage(n,a,l){let p=Ne(n,a,l);return p.page(e.prepare(p.sql).all(...p.params))}}}var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),_e=Object.freeze([N.packagesWrite,N.testChange]),he=Object.freeze([N.write,N.restore,N.remove,N.deleteData]),me=JSON.stringify({command:"test-change"}),Xn=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData]]);function At(e){try{return Xn.get(JSON.parse(e)?.command)??null}catch{return null}}var Gn=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function Ee(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Gn.has(e.error?.kind)?e.error.kind:"execution"}),t}async function wt(e,t,n,a){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let l=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),p=Array.from(new Uint8Array(l),f=>f.toString(16).padStart(2,"0")).join("");return await Jn(e,p,n,a)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Jn(e,t,{tenant:n,site:a,action:l},p){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(p??Date.now()))return{allowed:!1,kind:"unauthenticated"};let E=h=>typeof h=="string"&&h.length>0;return!E(f.tenant)||!E(f.principal)||!Array.isArray(f.grants)||f.grants.some(h=>!h||typeof h!="object"||!E(h.action)||!(h.site===null||E(h.site)))?{allowed:!1,kind:"store_unavailable"}:!E(n)||f.tenant!==n||!E(l)||!(a===null||E(a))||!f.grants.some(h=>h.action===l&&h.site===a)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}var St=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Tt=String.raw`export const TEXT_LIMIT = 200;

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
`,Nt=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,_t=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var $t="([A-Za-z0-9_-]{1,256})";var Rt=new RegExp("^/passkeys/register/"+$t+"/"+$t+"$");var G=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Kn=5,Yn=20,Zn=60,Vn=5,Qn=15,vt=36e5,er=10,tr=864e5,nr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),Mt=Object.values(N),rr=[N.operationsRead,N.siteRead,N.preflight,N.approve],ir=Mt.filter(e=>!rr.includes(e)),or=["completed","refused","failed","partial"],ar={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:nr,action:e=>Mt.includes(e),writeAction:e=>ir.includes(e),outcome:e=>or.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function A(e,t){for(let[n,a]of Object.entries(t))if(!ar[a](e?.[n]))throw new Error("Invalid store input: "+n)}function ue(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return c`${_} + ${e}`}async function Oe(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function Je(e){return(await Oe(e)).slice(0,16).match(/.{4}/g).join("-")}var Ht=e=>Oe(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),sr=(e,t)=>Oe(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),cr=Object.freeze({count:0,last:null,full:null});async function dr({count:e,last:t,full:n},a){return a.previous!==t?{reason:"previous"}:a.digest!==await Ht(a)?{reason:"digest"}:{count:e+1,last:a.digest,full:await sr(n,a)}}var Ge=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),Wt=e=>c([`(${e.map(t=>`'${t}'`).join(", ")})`]),De=c`(SELECT event FROM audit WHERE event IN ${Wt(Object.keys(Ge))} ORDER BY seq DESC LIMIT 1)`,Dt=c`COALESCE(${De}, 'none') NOT IN ${Wt(Object.keys(Ge).filter(e=>Ge[e]))}`,Ot=c`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,xt=e=>({optional:c`UPDATE tokens SET revoked_at = ${_} WHERE revoked_at IS NULL AND ${e}`}),$e=e=>c`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,Z=()=>crypto.randomUUID(),Y=(...e)=>e.reduce((t,n)=>c`${t} AND ${n}`),ge=({token:e,tenant:t,principal:n,site:a,action:l})=>c`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${_} AND g.site = ${a} AND g.action = ${l})`,It=e=>c`(SELECT principal FROM tokens WHERE digest = ${e})`,Xe=ge({token:c`o.requester_token`,tenant:c`o.tenant`,principal:c`o.principal`,site:c`o.site`,action:c`o.required_action`}),lr=c`(${_e[0]}, ${_e[1]})`,Ct=c`o.required_action IN (${he[0]}, ${he[1]},
  ${he[2]}, ${he[3]})`,ur=c`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Re=c`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${lr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,ve=c`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${_}`,Lt=c`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function jt(e,{storeId:t,generation:n}){let a=await xe(e,{storeId:t,generation:n}).writers.get();return a?.store_id===t&&a.generation===n}function pr(e,{storeId:t,generation:n}){A({storeId:t,generation:n},{storeId:"id",generation:"positive"});let a=c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:l}=e,p=(o,i)=>l===oe.any||l===oe.testChange&&o===N.testChange&&i===me,f=l===oe.any?c`1 = 1`:l===oe.testChange?c`o.required_action = ${N.testChange} AND o.request = ${me}`:c`1 = 0`,E=async o=>(await e.read(o)).rows,h=async o=>(await E(o))[0]??null;async function y({claimId:o,event:i,tenant:r=null,site:s=null,subject:u,actor:m},k,S,$){A({claimId:o},{claimId:"uuid"}),typeof m=="string"?(A({actor:m},{actor:"id"}),m="operator:"+m):m=m.kind+":"+m.name;let M=await Ht({claim_id:o,event:i,tenant:r,site:s,subject:u,actor:m}),F=c`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${o})`,H=[c`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${o}, ${r}, ${s}, ${i}, ${u}, ${m}, ${_}, ${M},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${$} AND ${k}`,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${F}`];for(let U of S(F,o)){if(U.optional){H.push(U.optional);continue}H.push(U,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${F}`)}let Q;try{Q=await e.atomic(H)}catch(U){if(!(U instanceof X)||U.kind!=="unavailable")return{kind:"unknown",claimId:o};try{return{kind:(await h(c`SELECT digest FROM audit WHERE claim_id = ${o}`))?.digest===M?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:o}}}let B=Array.isArray(Q)&&Q.length===H.length?Q[0]?.changes:null;return B===1?{kind:"won",claimId:o}:B===0?{kind:"refused"}:{kind:"unknown",claimId:o}}async function d(o,i,r,s=a){let u=await y(o,i,r,s);return u.kind==="stored"?{kind:"unknown",claimId:o.claimId}:u}let g={tenant:"id",site:"id"},b=(o,i,r,s)=>c`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${o} AND o.site = ${i} AND ${s})`,w={add({claimId:o,actor:i,tenant:r}){return A({actor:i,tenant:r},{actor:"id",tenant:"id"}),d({claimId:o,event:"tenant.add",tenant:r,subject:r,actor:i},c`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,s=>[c`INSERT INTO tenants (id) SELECT ${r} WHERE ${s}`])},list:()=>E(c`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${_}) AS tokens
      FROM tenants t ORDER BY t.id`)},R=o=>c`EXISTS (SELECT 1 FROM tenants WHERE id = ${o})`,D={add({claimId:o,actor:i,tenant:r,principal:s}){return A({actor:i,tenant:r,principal:s},{actor:"id",tenant:"id",principal:"id"}),d({claimId:o,event:"principal.add",tenant:r,subject:s,actor:i},c`${R(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${s})`,u=>[c`INSERT INTO principals (tenant, id) SELECT ${r}, ${s} WHERE ${u}`])}},L={add({claimId:o,actor:i,tenant:r,site:s}){return A({actor:i,tenant:r,site:s},{actor:"id",...g}),d({claimId:o,event:"site.add",tenant:r,site:s,subject:s,actor:i},c`${R(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${s})`,u=>[c`INSERT INTO sites (tenant, id) SELECT ${r}, ${s} WHERE ${u}`])},list:o=>E(c`SELECT tenant, id FROM sites WHERE tenant = ${o} ORDER BY id`)},C={issue({claimId:o,actor:i,tenant:r,principal:s,digest:u,ttl:m}){A({actor:i,tenant:r,principal:s,digest:u},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let k=ue(m,G.token);return d({claimId:o,event:"token.issue",tenant:r,subject:u,actor:i},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${s})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${u})`,S=>[c`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${u}, ${r}, ${s}, ${k} WHERE ${S}`])},revoke({claimId:o,actor:i,tenant:r,digest:s}){return A({actor:i,tenant:r,digest:s},{actor:"id",tenant:"id",digest:"digest"}),d({claimId:o,event:"token.revoke",tenant:r,subject:s,actor:i},c`EXISTS (SELECT 1 FROM tokens WHERE digest = ${s} AND tenant = ${r} AND revoked_at IS NULL)`,u=>[c`UPDATE tokens SET revoked_at = ${_} WHERE digest = ${s} AND ${u}`])},list:o=>E(c`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${o} ORDER BY t.principal, t.digest`)};function j({actor:o,tenant:i,principal:r,site:s,action:u}){return A({actor:o,tenant:i,principal:r,action:u},{actor:"id",tenant:"id",principal:"id",action:"action"}),s!==null&&A({site:s},{site:"id"}),{subject:JSON.stringify([r,s,u]),match:c`tenant = ${i} AND principal = ${r} AND site IS ${s} AND action = ${u}`}}let v={list:(o,i)=>E(c`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${o} AND site IS ${i} ORDER BY principal, action`),add(o){let{claimId:i,actor:r,tenant:s,principal:u,site:m,action:k}=o,{subject:S,match:$}=j(o);return d({claimId:i,event:"grant.add",tenant:s,site:m,subject:S,actor:r},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${s} AND id = ${u})
          AND (${m} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${s} AND id = ${m}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${$})`,M=>[c`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${s}, ${u}, ${m}, ${k} WHERE ${M}`])},remove(o){let{claimId:i,actor:r,tenant:s,site:u}=o,{subject:m,match:k}=j(o);return d({claimId:i,event:"grant.remove",tenant:s,site:u,subject:m,actor:r},c`EXISTS (SELECT 1 FROM grants WHERE ${k})`,S=>[c`DELETE FROM grants WHERE ${k} AND ${S}`])}},x={get:(o,i)=>h(c`SELECT * FROM enrollments WHERE tenant = ${o} AND site = ${i}`),set({claimId:o,actor:i,tenant:r,site:s,adminOrigin:u,state:m,expectedRevision:k,resume:S=!1}){if(A({actor:i,tenant:r,site:s,adminOrigin:u,expectedRevision:k},{actor:"id",...g,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(m)||S&&m!=="active")throw new Error("Invalid store input: state");return d({claimId:o,event:"enrollment."+(S?"resumed":m),tenant:r,site:s,subject:u,actor:i},Y(c`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${s})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${s}), 0) = ${k}`,...S?[c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${s}
            AND state = 'suspended' AND admin_origin = ${u})`]:[]),$=>[c`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${s}, ${u}, 1, ${m} WHERE ${$}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},I={get:(o,i)=>h(c`SELECT * FROM policies WHERE tenant = ${o} AND site = ${i}`),set({claimId:o,actor:i,tenant:r,site:s,selfConfirm:u,expectedRevision:m}){return A({actor:i,tenant:r,site:s,selfConfirm:u,expectedRevision:m},{actor:"id",...g,selfConfirm:"flag",expectedRevision:"count"}),d({claimId:o,event:"policy.set",tenant:r,site:s,subject:"self_confirm="+u,actor:i},c`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${s})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${s}), 0) = ${m}`,k=>[c`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${s}, 1, ${Number(u)} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},O={get:(o,i,r)=>h(c`SELECT * FROM operations WHERE tenant = ${o} AND site = ${i} AND id = ${r}`),async historyPage(o,i,r){let s=Ne(o,i,r);return s.page(await E(s))},async submit({claimId:o,tenant:i,site:r,key:s,request:u,action:m,requesterDigest:k,ttl:S,changeId:$=null,enrollmentRevision:M=null,policyRevision:F=null}){A({tenant:i,site:r,key:s,request:u,action:m,requesterDigest:k},{...g,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let H=_e.includes(m);if(At(u)!==(H?null:m))throw new Error("Invalid store input: action");if(H)A({changeId:$,enrollmentRevision:M,policyRevision:F},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if($!==null||M!==null||F!==null)throw new Error("Invalid store input: changeId");let Q=ue(S,G.operation);if(!p(m,u))return{kind:"unsupported"};let B=await Oe(JSON.stringify([r,u])),U=It(k),ee=ge({token:k,tenant:i,principal:U,site:r,action:m}),Ue=[ee,c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND principal = ${U} AND key = ${s})`];H&&Ue.push(c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND site = ${r} AND change_id = ${$})`,c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${r}
            AND state = 'active' AND revision = ${M})`,c`EXISTS (SELECT 1 FROM policies WHERE tenant = ${i} AND site = ${r} AND revision = ${F})`);let at=c`tenant = ${i} AND state = 'queued' AND expires_at > ${_}`,st=c`tenant = ${i} AND created > ${_} - ${vt}`,ct=c`principal = ${U}`,dt=c`expires_at - ${_}`,lt=c`created + ${vt} - ${_}`,ut=[[at,dt,Yn],[st,lt,Zn],[Y(at,ct),dt,Vn],[Y(st,ct),lt,Qn]],xn=Y(...ut.map(([z,,Ae])=>c`(SELECT count(*) FROM operations WHERE ${z}) < ${Ae}`)),[In,Cn,Ln,Mn]=ut.map(([z,Ae,we])=>c`coalesce((SELECT ${Ae} FROM operations WHERE ${z} ORDER BY 1 DESC LIMIT 1 OFFSET ${we-1}), 0)`);await O.completeLeftTest({tenant:i,site:r});let le=await y({claimId:o,event:"operation.submit",tenant:i,site:r,subject:o,actor:{kind:"token",name:k}},Y(...Ue,xn),z=>[c`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${o}, ${i}, ${U}, ${r}, ${s}, ${B}, 'queued', ${_}, ${_},
          ${u}, ${m}, ${k}, ${Q}, ${$}, ${M}, ${F}
        WHERE ${z}`],a);if(!["refused","stored"].includes(le.kind))return le;let Pe=le.kind==="stored"?{kind:"unknown",claimId:o}:le;try{let z=await h(c`SELECT * FROM operations WHERE tenant = ${i} AND principal = ${U}
          AND key = ${s} AND ${ee}`);if(!z){let we=le.kind==="refused"&&await h(c`SELECT max(${In}, ${Cn}, ${Ln}, ${Mn}) AS wait WHERE ${Y(...Ue)}`);return we?.wait>0?{kind:"limited",retryAfter:we.wait}:Pe}return z.digest===B&&z.required_action===m&&z.requester_token===k&&z.change_id===$?{kind:"existing",operation:z}:{kind:"conflict"}}catch{return Pe===le?{kind:"unavailable"}:Pe}},cancel({claimId:o,tenant:i,site:r,operationId:s,requesterDigest:u}){A({tenant:i,site:r,operationId:s,requesterDigest:u},{...g,operationId:"uuid",requesterDigest:"digest"});let m=ge({token:u,tenant:i,principal:c`o.principal`,site:r,action:c`o.required_action`});return d({claimId:o,event:"operation.cancel",tenant:i,site:r,subject:s,actor:{kind:"token",name:u}},b(i,r,s,c`o.state = 'queued' AND ${m}`),k=>[c`UPDATE operations SET state = 'cancelled', updated = ${_} WHERE id = ${s} AND ${k}`])},expire({claimId:o,actor:i,tenant:r,site:s,operationId:u}){return A({actor:i,tenant:r,site:s,operationId:u},{actor:"id",...g,operationId:"uuid"}),d({claimId:o,event:"operation.expire",tenant:r,site:s,subject:u,actor:i},b(r,s,u,c`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${_})`),m=>[c`UPDATE operations SET state = 'expired', updated = ${_} WHERE id = ${u} AND ${m}`])},claim({claimId:o,tenant:i,site:r,operationId:s,approvalId:u,configRevision:m}){A({tenant:i,site:r,operationId:s,approvalId:u,configRevision:m},{...g,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let k=ge({token:c`a.approver_token`,tenant:c`a.tenant`,principal:c`a.approver`,site:c`a.site`,action:N.approve});return d({claimId:o,event:"operation.claim",tenant:i,site:r,subject:s,actor:{kind:"approval",name:u}},b(i,r,s,Y(f,Ct,ve,Xe,Re,Lt,c`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${u} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${_}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${m}
          AND ${k})`)),S=>[c`UPDATE approvals SET consumed_at = ${_}, consumed_claim = ${o}
          WHERE id = ${u} AND consumed_at IS NULL AND ${S}`,c`UPDATE operations SET state = 'running', run_claim = ${o}, updated = ${_}
          WHERE id = ${s} AND state = 'queued' AND ${S}`])},finish({claimId:o,actor:i,tenant:r,site:s,operationId:u,runClaimId:m,state:k,result:S}){return A({actor:i,tenant:r,site:s,operationId:u,runClaimId:m},{actor:"id",...g,operationId:"uuid",runClaimId:"uuid"}),k!=="unknown"&&A({state:k},{state:"outcome"}),d({claimId:o,event:"operation."+k,tenant:r,site:s,subject:u,actor:i},b(r,s,u,c`o.state = 'running' AND o.run_claim = ${m}`),$=>[c`UPDATE operations SET state = ${k}, result = ${JSON.stringify(Ee(S))}, updated = ${_}
          WHERE id = ${u} AND state = 'running' AND ${$}`])},completeTest({claimId:o,tenant:i,site:r,operationId:s,runClaimId:u}){return A({tenant:i,site:r,operationId:s,runClaimId:u},{...g,operationId:"uuid",runClaimId:"uuid"}),d({claimId:o,event:"operation.completed",tenant:i,site:r,subject:s,actor:{kind:"service",name:"test-change"}},b(i,r,s,c`o.state = 'running' AND o.run_claim = ${u}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),m=>[c`UPDATE operations SET state = 'completed', result = ${JSON.stringify(Ee({code:0,ok:!0}))},
        updated = ${_} WHERE id = ${s} AND state = 'running' AND ${m}`])},async completeLeftTest({tenant:o,site:i}){A({tenant:o,site:i},g);try{let r=await h(c`SELECT id, run_claim FROM operations WHERE tenant = ${o} AND site = ${i}
          AND state = 'running' AND required_action = ${N.testChange}`);return r?await O.completeTest({claimId:Z(),tenant:o,site:i,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:o,actor:i,tenant:r,site:s,operationId:u}){return A({actor:i,tenant:r,site:s,operationId:u},{actor:"id",...g,operationId:"uuid"}),d({claimId:o,event:"operation.recover",tenant:r,site:s,subject:u,actor:i},b(r,s,u,c`o.state = 'running'`),m=>[c`UPDATE operations SET state = 'unknown', updated = ${_}
          WHERE id = ${u} AND state = 'running' AND ${m}`])},settle({claimId:o,actor:i,tenant:r,site:s,operationId:u,state:m}){return A({actor:i,tenant:r,site:s,operationId:u,state:m},{actor:"id",...g,operationId:"uuid",state:"outcome"}),d({claimId:o,event:"operation.settle",tenant:r,site:s,subject:u,actor:i},b(r,s,u,c`o.state = 'unknown'`),k=>[c`UPDATE operations SET state = ${m}, updated = ${_}
          WHERE id = ${u} AND state = 'unknown' AND ${k}`])}},q={issue({claimId:o,tenant:i,site:r,operationId:s,approverDigest:u,configRevision:m,ttl:k}){A({tenant:i,site:r,operationId:s,approverDigest:u,configRevision:m},{...g,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let S=ue(k,G.approval),$=It(u);return d({claimId:o,event:"approval.issue",tenant:i,site:r,subject:s,actor:{kind:"token",name:u}},b(i,r,s,Y(f,ve,Ct,Xe,Re,ge({token:u,tenant:i,principal:$,site:r,action:N.approve}),c`${$} <> o.principal`)),M=>[c`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${o}, ${$}, o.principal, o.tenant, o.site, o.id, ${S},
            o.digest, ${m}, o.required_action, o.requester_token, ${u}
          FROM operations o WHERE o.id = ${s} AND ${M}`])}},re=(o,i,r)=>c`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${o} AND e.site = ${i} AND e.state = 'active' AND e.revision = ${r})`,ie=(o,i,r)=>c`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${o} AND l.site = ${i} AND l.used_claim IS NULL
      AND l.expires_at > ${_} AND ${re(o,i,c`l.enrollment_revision`)})`,K=(o,i,r)=>c`UPDATE challenges SET used_claim = ${i}
    WHERE digest = ${o} AND used_claim IS NULL AND ${r}`;function V(o,i){let{claimId:r,tenant:s,site:u,operationId:m,challengeDigest:k,credentialId:S,signCount:$,backupState:M}=i;A({tenant:s,site:u,operationId:m,challengeDigest:k,credentialId:S,signCount:$,backupState:M},{...g,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let F=o==="confirm",H=c`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${S} AND k.enabled = 1
      AND (${$} > k.sign_count OR (${$} = 0 AND k.sign_count = 0)))`,Q=c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${k}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${o} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${_})`,B=[ve,Re,H,Q],U=c`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${S} AND g.action = o.required_action)`;return F&&B.push(f,ur,U,Xe,Lt),d({claimId:r,event:"operation."+o,tenant:s,site:u,subject:m,actor:{kind:"passkey",name:S}},b(s,u,m,Y(...B)),ee=>[K(k,r,ee),c`UPDATE passkeys SET sign_count = ${$}, backup_state = ${Number(M)}
        WHERE tenant = ${s} AND site = ${u} AND credential_id = ${S} AND ${ee}`,F?c`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${_}
          WHERE id = ${m} AND state = 'queued' AND ${ee}`:c`UPDATE operations SET state = 'refused', updated = ${_}
          WHERE id = ${m} AND state = 'queued' AND ${ee}`])}let rt=o=>c`${o} AND used_claim IS NULL AND expires_at > ${_}`,qe=o=>c`(SELECT count(*) FROM challenges WHERE ${rt(o)}) < ${Kn}`,it=o=>({optional:c`DELETE FROM challenges WHERE ${o} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${_} ORDER BY expires_at LIMIT ${er})`}),_n={issue({claimId:o,actor:i,tenant:r,site:s,purpose:u,digest:m,ttl:k,operationId:S=null,linkDigest:$=null}){A({actor:i,tenant:r,site:s,digest:m},{actor:"id",...g,digest:"digest"});let M=ue(k,G.challenge),F={claimId:o,event:"challenge."+u,tenant:r,site:s,subject:m,actor:{kind:"page",name:i}};if(u==="register"&&S===null)return A({linkDigest:$},{linkDigest:"digest"}),d(F,c`${ie(r,s,$)} AND ${qe(c`link_digest = ${$}`)}`,H=>[it(H),c`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${m}, l.tenant, l.site, ${u}, l.digest, l.enrollment_revision, ${M}
            FROM registration_links l WHERE l.digest = ${$} AND ${H}`]);if(!["confirm","refuse"].includes(u)||$!==null)throw new Error("Invalid store input: purpose");return A({operationId:S},{operationId:"uuid"}),d(F,b(r,s,S,Y(ve,Re,c`o.enrollment_revision IS NOT NULL`,qe(c`operation_id = ${S}`))),H=>[it(H),c`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${m}, o.tenant, o.site, ${u}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${M}
          FROM operations o WHERE o.id = ${S} AND ${H}`])},async retryAfter(o,i,{operationId:r=null,linkDigest:s=null}){if(A({tenant:o,site:i},g),r===null==(s===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?A({linkDigest:s},{linkDigest:"digest"}):A({operationId:r},{operationId:"uuid"});let u=r===null?c`link_digest = ${s}`:c`operation_id = ${r}`;return(await h(c`SELECT min(expires_at) - ${_} AS wait FROM challenges
        WHERE tenant = ${o} AND site = ${i} AND ${rt(u)} AND NOT ${qe(u)}`)).wait},async startedWith({tenant:o,site:i,operationId:r,challengeDigest:s,credentialId:u}){return A({tenant:o,site:i,operationId:r,challengeDigest:s,credentialId:u},{...g,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await h(c`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${o} AND o.site = ${i}
          AND c.digest = ${s}
          AND a.actor = ${"passkey:"+u}`)!=null},confirm:o=>V("confirm",o),refuse:o=>V("refuse",o)},ot=(o,i,r,s)=>c`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${o} AND r.site = ${i} AND r.state = 'pending' AND ${s})`,$n={get:(o,i,r)=>h(c`SELECT * FROM passkeys WHERE tenant = ${o}
      AND site = ${i} AND credential_id = ${r}`),list:(o,i)=>E(c`SELECT * FROM passkeys WHERE tenant = ${o} AND site = ${i} ORDER BY created, credential_id`),pending:(o,i)=>E(c`SELECT * FROM pending_registrations WHERE tenant = ${o} AND site = ${i}
      AND state = 'pending' AND expires_at > ${_} ORDER BY expires_at, id`),issueLink({claimId:o,actor:i,tenant:r,site:s,principal:u,digest:m,ttl:k}){A({actor:i,tenant:r,site:s,principal:u,digest:m},{actor:"id",...g,principal:"id",digest:"digest"});let S=ue(k,G.link);return d({claimId:o,event:"passkey.link",tenant:r,site:s,subject:m,actor:i},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${u})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${s} AND state = 'active')`,$=>[c`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${m}, e.tenant, e.site, ${u}, e.revision, ${S}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${s} AND ${$}`])},async register({claimId:o,tenant:i,site:r,linkDigest:s,challengeDigest:u,credentialId:m,publicKey:k,signCount:S,backupEligible:$,backupState:M,ttl:F}){A({tenant:i,site:r,linkDigest:s,challengeDigest:u,credentialId:m,publicKey:k,signCount:S,backupEligible:$,backupState:M},{...g,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let H=ue(F,G.registration),Q=await Je(k);return d({claimId:o,event:"passkey.register",tenant:i,site:r,subject:o,actor:{kind:"link",name:s}},Y(ie(i,r,s),c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${u}
        AND c.purpose = 'register' AND c.link_digest = ${s} AND c.tenant = ${i} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${_})`),B=>[K(u,o,B),c`UPDATE registration_links SET used_claim = ${o}
          WHERE digest = ${s} AND used_claim IS NULL AND ${B}`,c`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${o}, l.digest, l.tenant, l.site, l.principal, ${m}, ${k}, ${Q},
            ${S}, ${Number($)}, ${Number(M)}, l.enrollment_revision, ${H}, 'pending'
          FROM registration_links l WHERE l.digest = ${s} AND ${B}`])},accept({claimId:o,actor:i,tenant:r,site:s,pendingId:u,code:m}){return A({actor:i,tenant:r,site:s,pendingId:u,code:m},{actor:"id",...g,pendingId:"uuid",code:"id"}),d({claimId:o,event:"passkey.accept",tenant:r,site:s,subject:u,actor:i},ot(r,s,u,c`r.short_code = ${m} AND r.expires_at > ${_}
          AND ${re(r,s,c`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),k=>[c`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${u} AND state = 'pending' AND ${k}`,c`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${_}
            FROM pending_registrations r WHERE r.id = ${u} AND ${k}`])},refuse({claimId:o,actor:i,tenant:r,site:s,pendingId:u}){return A({actor:i,tenant:r,site:s,pendingId:u},{actor:"id",...g,pendingId:"uuid"}),d({claimId:o,event:"passkey.refuse",tenant:r,site:s,subject:u,actor:i},ot(r,s,u,c`1 = 1`),m=>[c`UPDATE pending_registrations SET state = 'refused' WHERE id = ${u} AND ${m}`])},disable({claimId:o,actor:i,tenant:r,site:s,credentialId:u}){A({actor:i,tenant:r,site:s,credentialId:u},{actor:"id",...g,credentialId:"blob"});let m=c`tenant = ${r} AND site = ${s} AND credential_id = ${u}`;return d({claimId:o,event:"passkey.disable",tenant:r,site:s,subject:u,actor:i},c`EXISTS (SELECT 1 FROM passkeys WHERE ${m} AND enabled = 1)`,k=>[c`UPDATE passkeys SET enabled = 0 WHERE ${m} AND ${k}`])},enable({claimId:o,actor:i,tenant:r,site:s,credentialId:u,host:m}){A({actor:i,tenant:r,site:s,credentialId:u,host:m},{actor:"id",...g,credentialId:"blob",host:"host"});let k=c`k.tenant = ${r} AND k.site = ${s} AND k.credential_id = ${u}`,S=c`json_extract(r.subject, '$[2]')`;return d({claimId:o,event:"passkey.enable",tenant:r,site:s,subject:u,actor:i},c`EXISTS (SELECT 1 FROM passkeys k WHERE ${k} AND k.enabled = 0
          AND (SELECT ${S} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${m}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${S} <> ${m}
            AND r.at > k.created - ${tr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,$=>[c`UPDATE passkeys AS k SET enabled = 1 WHERE ${k} AND ${$}`])}},be=o=>c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${o})`,fe=(o,i)=>c`UPDATE writer_authority SET generation = ${n+1}, phase = ${o}
    WHERE singleton = 1 AND ${i}`,ke=(o,i)=>{if(A({other:o,snapshot:i},{other:"id",snapshot:"digest"}),o===t)throw new Error("Invalid store input: other");return JSON.stringify([o,i])},Rn={get:()=>h(c`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:o,actor:i}){return A({actor:i},{actor:"id"}),d({claimId:o,event:"writer.initialize",subject:t+"/1",actor:i},c`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[c`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],c`1 = 1`)},advance({claimId:o,actor:i,phase:r,idle:s=!1}){if(A({actor:i,idle:s},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return d({claimId:o,event:"writer."+r,subject:t+"/"+(n+1),actor:i},c`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Dt} AND (${+!s} = 1 OR ${Ot})`,u=>[fe(r,u)],c`1 = 1`)}},vn={retire({claimId:o,actor:i,destination:r,snapshot:s,last:u}){return A({actor:i,last:u},{actor:"id",last:"digest"}),d({claimId:o,event:"writer.moved",subject:ke(r,s),actor:i},c`${Dt} AND ${Ot} AND ${$e(u)}`,m=>[fe("paused",m),xt(m)],be("paused"))},open({claimId:o,actor:i,source:r,snapshot:s,last:u}){return A({actor:i,last:u},{actor:"id",last:"digest"}),d({claimId:o,event:"writer.open",subject:ke(r,s),actor:i},c`${De} = 'store.restore' AND ${$e(u)}`,m=>[fe("active",m)],be("paused"))},abandon({claimId:o,actor:i,source:r,snapshot:s,last:u,phase:m}){return A({actor:i,last:u},{actor:"id",last:"digest"}),d({claimId:o,event:"writer.abandoned",subject:ke(r,s),actor:i},c`${De} IN ('store.restore', 'writer.open') AND ${$e(u)}`,k=>[fe("paused",k),xt(k)],be(m))},reclaim({claimId:o,actor:i,destination:r,snapshot:s,last:u}){return A({actor:i,last:u},{actor:"id",last:"digest"}),d({claimId:o,event:"writer.reclaimed",subject:ke(r,s),actor:i},c`${De} = 'writer.moved' AND ${$e(u)}`,m=>[fe("active",m)],be("paused"))}};async function Dn(o){A({claimId:o},{claimId:"uuid"});try{let i=await h(c`SELECT event, subject FROM audit WHERE claim_id = ${o}`);return i?{kind:"won",claimId:o,event:i.event,subject:i.subject}:{kind:"unknown",claimId:o}}catch{return{kind:"unknown",claimId:o}}}let On={list:o=>E(c`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${o} ORDER BY a.seq`),async verify({pageSize:o=500,count:i=null}={}){A({pageSize:o},{pageSize:"positive"}),i!==null&&A({count:i},{count:"positive"});let r=cr,s=0;for(;;){let u=i===null?o:Math.min(o,i-r.count),m=await E(c`SELECT * FROM audit WHERE seq > ${s} ORDER BY seq LIMIT ${u}`);for(let k of m){let S=await dr(r,k);if(S.reason)return{ok:!1,seq:k.seq,claimId:k.claim_id,reason:S.reason};r=S,s=k.seq}if(r.count===i)return{ok:!0,...r};if(m.length<u)return i!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:vn,store:{auth:Se((o,i)=>E({sql:o,params:i})," AND expires_at > "+_.sql),tenants:w,principals:D,sites:L,tokens:C,grants:v,enrollments:x,policies:I,operations:O,approvals:q,challenges:_n,passkeys:$n,writers:Rn,audit:On,resolve:Dn}}}var xe=(e,t)=>pr(e,t).store;async function Ft(e,{tenant:t,site:n,operationId:a}){try{let l=await e.operations.get(t,n,a);if(l?.required_action!==N.testChange)return{kind:"refused"};if(l.state==="completed")return{kind:"completed"};if(l.state!=="running")return{kind:"refused"};let{kind:p}=await e.operations.completeTest({claimId:Z(),tenant:t,site:n,operationId:a,runClaimId:l.run_claim});return p==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,a)).state==="completed"?"completed":p}}catch{return{kind:"unavailable"}}}var te=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},T=(e,t)=>{if(!e)throw new te(t)};function se(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function ae(e){T(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return T(se(t)===e,"malformed"),t}var Ut=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),Ye=(e,t)=>e.length===t.length&&e.every((n,a)=>n===t[a]);function Ie(e,t,n){T(n<8&&t<e.length,"malformed");let a=e[t]>>5,l=e[t]&31,p=t+1,f=l;if(a===7)return T(l>=20&&l<=22,"malformed"),[[!1,!0,null][l-20],p];if(l>=24){T(l<=26,"malformed");let y=1<<l-24;T(p+y<=e.length,"malformed"),f=0;for(let d of e.subarray(p,p+y))f=f*256+d;T(f>=[24,256,65536][l-24],"malformed"),p+=y}if(a===0)return[f,p];if(a===1)return[-1-f,p];if(a===2||a===3){T(f<=e.length-p,"malformed");let y=e.subarray(p,p+f);return[a===2?y:Bt(y),p+f]}T(a!==6,"malformed");let E=()=>{let[y,d]=Ie(e,p,n+1);return p=d,y};if(a===4){let y=[];for(let d=0;d<f;d++)y.push(E());return[y,p]}let h=new Map;for(let y=0;y<f;y++){let d=E();T(["string","number"].includes(typeof d)&&!h.has(d),"malformed"),h.set(d,E())}return[h,p]}function Pt(e){let[t,n]=Ie(e,0,0);return T(n===e.length,"malformed"),t}function Bt(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new te("malformed")}}function zt(e,{type:t,challenge:n,origin:a}){let l=Bt(e),p;try{p=JSON.parse(l)}catch{throw new te("malformed")}T(p!==null&&typeof p=="object"&&!Array.isArray(p)&&JSON.stringify(p)===l.replaceAll("\\/","/"),"malformed"),T(p.type===t,"type"),T(typeof n=="string"&&n.length>0&&p.challenge===n,"challenge"),T(typeof a=="string"&&p.origin===a,"origin"),T((p.crossOrigin===void 0||p.crossOrigin===!1)&&p.topOrigin===void 0,"cross_origin")}async function Xt(e,t,n){T(e.length>=37,"malformed"),T(typeof t=="string"&&t.length>0&&Ye(e.subarray(0,32),await Ut(new TextEncoder().encode(t))),"rp_id");let a=e[32];T(a&1,"user_presence"),T(a&4,"user_verification");let l=!!(a&8),p=!!(a&16);T(l||!p,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);T(!!(a&64)===n,"malformed");let E={signCount:f,backupEligible:l,backupState:p},h=37;if(n){T(e.length>=55,"malformed");let y=e[53]*256+e[54];h=55+y,T(y>=1&&y<=1023&&h<e.length,"credential_id"),E.credentialId=e.subarray(55,h);let[,d]=Ie(e,h,0);E.publicKey=e.subarray(h,d),h=d}if(a&128){let[y,d]=Ie(e,h,0);T(y instanceof Map,"malformed"),h=d}return T(h===e.length,"malformed"),E}var Ke=2n**256n-2n**224n+2n**192n+2n**96n-1n,fr=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,qt=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function hr(e,t){return e<Ke&&t<Ke&&(t*t-e*e*e+3n*e-fr)%Ke===0n}async function Gt(e){let t=Pt(e);T(t instanceof Map,"public_key");let n=(h,y)=>{let d=t.get(h);return T(d instanceof Uint8Array&&(y===void 0||d.length===y),"public_key"),d},a=t.get(3);T(a===-7||a===-257,"algorithm");let l,p,f,E;if(a===-7){T(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let h=n(-2,32),y=n(-3,32);T(hr(qt(h),qt(y)),"public_key"),l="raw",p=Uint8Array.from([4,...h,...y]),f={name:"ECDSA",namedCurve:"P-256"}}else{let h=n(-1),y=n(-2);E=h.length,T(t.size===4&&t.get(1)===3&&h.length>=256&&h.length<=512&&h[0]>=(h.length===256?128:1)&&h.at(-1)%2===1&&Ye(y,[1,0,1]),"public_key"),l="jwk",p={kty:"RSA",n:se(h),e:se(y)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:a,signatureLength:E,key:await crypto.subtle.importKey(l,p,f,!1,["verify"])}}catch{throw new te("public_key")}}function mr(e){let t=new Uint8Array(64);T(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let a of[32,64]){let l=e[n+1],p=e.subarray(n+2,n+2+l);T(e[n]===2&&l>=1&&l<=33&&p.length===l,"signature");let f=p[0]===0;T(p[0]<128&&(f?l>1&&p[1]>=128:l<=32),"signature");let E=f?p.subarray(1):p;t.set(E,a-E.length),n+=2+l}return T(n===e.length,"signature"),t}async function Er(e,t,n){let{algorithm:a,signatureLength:l,key:p}=await Gt(e),f;a===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},p,mr(t),n):(T(t.length===l,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",p,t,n)),T(f===!0,"signature")}async function Jt({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:a,origin:l,rpId:p}){zt(ae(t),{type:"webauthn.create",challenge:a,origin:l});let f=Pt(ae(n));T(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let E=await Xt(f.get("authData"),p,!0);return T(Ye(E.credentialId,ae(e)),"credential_id"),await Gt(E.publicKey),{credentialId:e,publicKey:se(E.publicKey),signCount:E.signCount,backupEligible:E.backupEligible,backupState:E.backupState}}async function Kt({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:a,challenge:l,origin:p,rpId:f,passkey:E}){T(typeof E?.credentialId=="string"&&e===E.credentialId,"credential_id");let h=ae(t),y=ae(n);zt(h,{type:"webauthn.get",challenge:l,origin:p});let{signCount:d,backupEligible:g,backupState:b}=await Xt(y,f,!1);T(g===E.backupEligible,"backup_flags");let w=new Uint8Array(y.length+32);return w.set(y),w.set(await Ut(h),y.length),await Er(ae(E.publicKey),ae(a),w),T(d>E.signCount||d===0&&E.signCount===0,"counter"),{signCount:d,backupState:b}}var gr=Object.freeze(["register","confirm","refuse"]),yr=gr.slice(1),Ze=()=>se(crypto.getRandomValues(new Uint8Array(32))),Zt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ce=async e=>Array.from(await Zt(e),t=>t.toString(16).padStart(2,"0")).join(""),Ce=/^[A-Za-z0-9_-]{43}$/,Yt=/^[A-Za-z0-9_-]{1,256}$/,br=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Ve(e,t,...n){return se(await Zt(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function kr(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var He=class extends Error{},P=(e,t)=>{if(!e)throw new He(t)},Le=e=>async t=>{try{return await e(t)}catch(n){return n instanceof He?{kind:"refused",reason:n.message}:n instanceof te?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Vt({store:e,origin:t,rpId:n,accepts:a=[N.testChange]}){let l=new URL(t);if(l.origin!==t||l.hostname!==n||l.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function p(d){let g=await d;return g.kind==="unknown"&&(g=await e.resolve(g.claimId)),g.kind}async function f(d,g,b,w){let R=await p(d);if(R==="won")return null;if(R!=="refused")return{kind:R};let D=await e.challenges.retryAfter(g,b,w);return P(D!==null,"store"),{kind:"limited",retryAfter:D}}async function E(d,g){P(Yt.test(d)&&Yt.test(g),"input");let b=await e.enrollments.get(d,g);return P(b?.state==="active","enrollment"),P(kr(b.admin_origin,n),"admin_host"),b}async function h(d,g,b,w){P(yr.includes(w),"purpose"),P(br.test(b),"input");let R=await e.operations.get(d,g,b);return P(R&&a.includes(R.required_action),"operation"),R}let y=(d,g,b)=>Ve(d,g,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Le(async({tenant:d,site:g,link:b})=>{P(Ce.test(b),"input");let w=await E(d,g),R=Ze(),D=await ce(b),L=await Ve(R,"register",d,g,D),C=await f(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:d,site:g,purpose:"register",digest:await ce(L),linkDigest:D,ttl:G.challenge}),d,g,{linkDigest:D});return C||{kind:"ok",nonce:R,adminOrigin:w.admin_origin,options:{challenge:L,rp:{id:n,name:"Pagefeather management at "+l.host},user:{id:Ze(),name:g,displayName:g},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:G.challenge}}}),finishRegistration:Le(async({tenant:d,site:g,link:b,nonce:w,credentialId:R,clientDataJSON:D,attestationObject:L})=>{P(Ce.test(b)&&Ce.test(w),"input"),await E(d,g);let C=await ce(b),j=await Ve(w,"register",d,g,C),v=await Jt({credentialId:R,clientDataJSON:D,attestationObject:L,challenge:j,origin:t,rpId:n}),x=Z(),I=await p(e.passkeys.register({claimId:x,tenant:d,site:g,linkDigest:C,challengeDigest:await ce(j),...v,ttl:G.registration}));return P(I!=="refused","store"),I!=="won"?{kind:I}:{kind:"ok",pendingId:x,shortCode:await Je(v.publicKey)}}),beginDecision:Le(async({tenant:d,site:g,operationId:b,purpose:w})=>{let R=await E(d,g),D=await h(d,g,b,w),L=await e.policies.get(d,g),C=Ze(),j=await y(C,w,D),v=await f(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:d,site:g,purpose:w,digest:await ce(j),operationId:b,ttl:G.challenge}),d,g,{operationId:b});return v||{kind:"ok",nonce:C,options:{challenge:j,rpId:n,allowCredentials:[],userVerification:"required",timeout:G.challenge},change:{operationId:b,changeId:D.change_id,action:D.required_action,request:JSON.parse(D.request),digest:D.digest,created:D.created,expiresAt:D.expires_at,adminOrigin:R.admin_origin,onePersonConfirms:L?.self_confirm===1}}}),finishDecision:Le(async({tenant:d,site:g,operationId:b,purpose:w,nonce:R,credentialId:D,clientDataJSON:L,authenticatorData:C,signature:j})=>{P(Ce.test(R),"input");let v=await E(d,g),x=await h(d,g,b,w),I=await e.passkeys.get(d,g,D);P(I?.enabled===1,"passkey");let O=await y(R,w,x),q=w==="confirm"&&x.required_action===N.testChange&&["running","completed"].includes(x.state),{signCount:re,backupState:ie}=await Kt({credentialId:D,clientDataJSON:L,authenticatorData:C,signature:j,challenge:O,origin:t,rpId:n,passkey:{credentialId:I.credential_id,publicKey:I.public_key,signCount:q?0:I.sign_count,backupEligible:I.backup_eligible===1}});if(q)P(await e.challenges.startedWith({tenant:d,site:g,operationId:b,challengeDigest:await ce(O),credentialId:D}),"store");else{w==="confirm"&&await e.operations.completeLeftTest({tenant:d,site:g});let V=await p(e.challenges[w]({claimId:Z(),tenant:d,site:g,operationId:b,challengeDigest:await ce(O),credentialId:D,signCount:re,backupState:ie}));if(P(V!=="refused","store"),V!=="won")return{kind:V}}let K="refused";return w==="confirm"&&(K=(await Ft(e,{tenant:d,site:g,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:x.change_id,state:K,final:K!=="running",adminOrigin:v.admin_origin}})})}var Ar={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Qt=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ne=(e,t)=>Qt(Ar[e],{error:{kind:e,retryAfter:t}}),wr=16384;async function Sr(e){let t=e.body?.getReader(),n=[],a=0;for(;t;){let{done:f,value:E}=await t.read();if(f)break;if(a+=E.length,a>wr)return t.cancel().catch(()=>{}),null;n.push(E)}let l=new Uint8Array(a),p=0;for(let f of n)l.set(f,p),p+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(l)}var Me=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(a,{flow:l,params:{tenant:p,site:f}}){if(a.method!=="POST")return ne("method_not_allowed");if(a.headers.has("authorization")||new URL(a.url).search)return ne("invalid_request");if(a.headers.get("sec-fetch-site")!=="same-origin"||a.headers.get("origin")!==l.origin)return ne("wrong_origin");if(a.headers.get("content-type")!=="application/json")return ne("unsupported_media_type");let E;try{let g=await Sr(a);if(g===null)return ne("too_large");if(E=JSON.parse(g),JSON.stringify(E)!==g||Object.keys(E).sort().join()!==[...n].sort().join()||!Object.values(E).every(b=>typeof b=="string"))return ne("invalid_request")}catch{return ne("invalid_request")}let h=await l[t]({...E,tenant:p,site:f});if(h.kind!=="ok")return ne(h.kind,h.retryAfter);let{kind:y,...d}=h;return Qt(200,d)}}),en=Object.freeze([Me("registration/begin","beginRegistration",["link"]),Me("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Me("decision/begin","beginDecision",["operationId","purpose"]),Me("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var Tr=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),Qe="text/javascript; charset=utf-8",Nr=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",St]],["/assets/pages/ui.js",[Qe,Tt]],["/assets/pages/register.js",[Qe,Nt]],["/assets/pages/confirm.js",[Qe,_t]]]),_r={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},de=e=>String(e).replace(/[&<>"']/g,t=>_r[t]);function nn({title:e,module:t,data:n,main:a}){let l=Object.entries(n).map(([p,f])=>" data-"+p+'="'+de(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${de(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${de(t)}"><\/script>
</head>
<body>
<main${l.join("")}>
<h1>${de(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${a}
</main>
</body>
</html>
`}var rn=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",on=(e,t)=>`<dt>Tenant</dt><dd class="stored">${de(e)}</dd>
<dt>Site</dt><dd class="stored">${de(t)}</dd>`,$r=(e,t,n)=>nn({title:"Register a passkey",module:"register.js",data:{api:rn(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${de(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${on(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),Rr=(e,t,n)=>nn({title:"Confirm a change",module:"confirm.js",data:{api:rn(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${on(e,t)}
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
</section>`}),We="([A-Za-z0-9_-]{1,256})",vr="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Dr=new RegExp("^/changes/"+We+"/"+We+"/"+vr+"$"),Or=en.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",We).replace("{site}",We)+"$")})),an=(e,t)=>new Response(t,{headers:{...Tr,"content-type":e}}),tn=e=>an("text/html; charset=utf-8",e);function sn({flow:e}){return async t=>{let n=new URL(t.url).pathname;for(let{route:p,pattern:f}of Or){let E=f.exec(n);if(E)return await p.handle(t,{flow:e,params:{tenant:E[1],site:E[2]}})}if(t.method!=="GET")return null;let a=Nr.get(n);if(a)return an(...a);let l=Rt.exec(n);return l?tn($r(e,l[1],l[2])):(l=Dr.exec(n),l?tn(Rr(l[1],l[2],l[3])):null)}}var ye=Object.freeze([me]),je=1024,xr=36e5,J=(e,t)=>[e,{error:{kind:t}}];async function Ir(e){let t=e.body?.getReader(),n=new Uint8Array(je),a=0;for(;t;){let{done:l,value:p}=await t.read();if(l)break;if(a+p.length>je)return t.cancel().catch(()=>{}),null;n.set(p,a),a+=p.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,a))}async function cn(e,t){if(new URL(e.url).search)return J(400,"invalid_query");let n;try{n=await Ir(e)}catch{return J(400,"invalid_request")}return n===null?J(413,"too_large"):t.includes(n)?null:J(400,"invalid_request")}async function Cr(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),a=>a.toString(16).padStart(2,"0")).join("")}async function dn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var et=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function ln(e,{tenant:t,site:n,caller:a,request:l}){if(l.headers.get("content-type")!=="application/json")return J(415,"unsupported_media_type");let p=await cn(l,ye);if(p)return p;let f=l.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return J(400,"invalid_idempotency_key");let E=await e.enrollments.get(t,n),h=await e.policies.get(t,n),y=await dn(e,e.operations.submit({claimId:Z(),tenant:t,site:n,key:f,request:ye[0],action:N.testChange,requesterDigest:a.digest,ttl:xr,changeId:await Cr(a.principal,f),enrollmentRevision:E?.revision??1,policyRevision:h?.revision??1}));if(y.kind==="won")return[201,{operationId:y.claimId,state:"queued"}];if(y.kind==="existing")return[200,{operationId:y.operation.id,state:y.operation.state}];if(y.kind==="limited")return[...J(429,"limited"),{"retry-after":String(Math.ceil(y.retryAfter/1e3))}];let d={conflict:409,refused:409,unsupported:409}[y.kind];return d?J(d,y.kind):J(503,"store_unavailable")}async function un(e,{tenant:t,site:n,id:a,caller:l,request:p}){let f=await cn(p,[""]);if(f)return f;let E=await e.operations.get(t,n,a);if(!et(E,l))return J(404,"not_found");let h=[200,{operationId:a,state:"cancelled"}];if(E.state==="cancelled")return h;let{kind:y}=await dn(e,e.operations.cancel({claimId:Z(),tenant:t,site:n,operationId:a,requesterDigest:l.digest}));return y==="won"?h:y==="refused"?J(409,"refused"):J(503,"store_unavailable")}var hn=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead}],Lr={operationId:{type:"string"},state:{type:"string"}},pn={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+je+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},tt=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Lr}}}}),Mr=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+ye.join(" or "),enum:ye.map(e=>JSON.parse(e))}}}},responses:{...pn,200:tt("The operation of an earlier request with this key"),201:tt("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...pn,200:tt("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function Hr({writes:e=!1}={}){let t={};for(let n of hn){let a=[...n.path.matchAll(/\{(\w+)\}/g)].map(l=>({name:l[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&a.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:a,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:a,...l}of e?Mr:[]){let p=[...n.matchAll(/\{(\w+)\}/g)].map(f=>({name:f[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...p,...a],security:[{bearer:[]}],...l}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function fn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?Ee(JSON.parse(e.result)):null),n}function W(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function mn({auth:e,operations:t,siteStatus:n,writeStore:a,origin:l}){let p=a&&l?.rpId?sn({flow:Vt({store:a,origin:l.origin,rpId:l.rpId})}):void 0,f=async(h,y,d,g)=>{let b=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(h.headers.get("authorization")??"")?.[1];return wt(e,b,{tenant:y,site:d,action:g})},E=({kind:h})=>W({unauthenticated:401,forbidden:403,store_unavailable:503}[h]??503,{error:{kind:h}});return async h=>{let y=await p?.(h);if(y)return y;let d=new URL(h.url).pathname;if(h.method==="GET"&&d==="/api/v1/health")return W(200,{version:"1",status:"ok"});if(h.method==="GET"&&d==="/api/v1/openapi.json")return W(200,Hr({writes:!!a}));let g=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(d);if(h.method==="GET"&&g){let[,v,x]=g,I=hn.find(q=>q.path.endsWith("/status")),O=await f(h,v,x,I.action);if(!O.allowed)return E(O);if(new URL(h.url).search||h.body)return W(400,{error:{kind:"invalid_query"}});if(!n)return W(503,{error:{kind:"unavailable"}});try{let q=await n(v,x,{signal:h.signal,principal:O.principal,digest:O.digest});return q.kind==="not_found"?W(404,{error:{kind:"not_found"}}):q.kind!=="status"?W(503,{error:{kind:q.kind}}):W(200,q)}catch{return W(503,{error:{kind:"unavailable"}})}}let b=a&&h.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(d);if(b){let[,v,x,I]=b,O=await f(h,v,x,N.testChange);if(!O.allowed)return E(O);try{return W(...await(I?un:ln)(a,{tenant:v,site:x,id:I,caller:O,request:h}))}catch{return W(503,{error:{kind:"store_unavailable"}})}}let w=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(d);if(h.method!=="GET"||!w)return W(404,{error:{kind:"not_found"}});let[,R,D,L]=w,C=await f(h,R,D,N.operationsRead),j=a&&L&&C.kind==="forbidden"?await f(h,R,D,N.testChange):C;if(!j.allowed)return E(j);try{if(L){let O=await t.get(R,D,L);return O&&(C.allowed||et(O,j))?W(200,fn(O,!0)):W(404,{error:{kind:"not_found"}})}let v=new URL(h.url).searchParams,x=v.get("limit");if([...v.keys()].some(O=>!["limit","cursor"].includes(O))||x!==null&&!/^[0-9]{1,3}$/.test(x))return W(400,{error:{kind:"invalid_query"}});let I;try{I=await t.historyPage(R,D,{limit:x===null?50:Number(x),cursor:v.get("cursor")})}catch(O){if(["Invalid limit","Invalid cursor"].includes(O.message))return W(400,{error:{kind:"invalid_query"}});throw O}return W(200,{operations:I.operations.map(O=>fn(O)),nextCursor:I.nextCursor})}catch{return W(503,{error:{kind:"store_unavailable"}})}}}var pe=2,Wr="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",jr=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Fr=`SELECT type, name, tbl_name, trim(replace(replace(replace(${jr}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function qr(e){let{rows:t}=await e.read({sql:Fr+" ORDER BY type, name",params:[]});if(!t.length)throw new X("unavailable");let n=t.map(l=>[l.type,l.name,l.tbl_name,l.sql]),a=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(a),l=>l.toString(16).padStart(2,"0")).join("")}async function En(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Fe(e){if(await qr(e)!==Wr)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+pe)}async function gn(e,{storeId:t,generation:n}){if(await En(e)!==pe)throw new Error("unsupported_schema");if(await Fe(e),!await jt(e,{storeId:t,generation:n}))throw new Error("wrong_store")}var Ur="private, no-store, no-cache, max-age=0",Pr={"cache-control":Ur,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Br={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},zr="max-age=31536000",yn="PF_MANAGEMENT_WRITES",Xr="test-change",bn=e=>e===Xr;var Gr=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function kn(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Gr.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function An(e,t=!1){let n=new Headers(e.headers);for(let[a,l]of Object.entries(Pr))n.set(a,l);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",zr);for(let[a,l]of Object.entries(Br))n.has(a)||n.set(a,l);return new Response(e.body,{status:e.status,headers:n})}function nt(e,t,n){return An(Response.json({error:{kind:t}},{status:e}),n)}function wn({origin:e,handler:t,accepts:n=()=>!0}){let a=e?.origin.startsWith("http:");return async l=>{if(!e)return nt(503,"origin_not_configured");let p=null;try{p=new URL(l.url).origin}catch{}if(p!==e.origin||!n(l))return nt(421,"wrong_origin",a);try{return An(await t(l),a)}catch{return nt(503,"unavailable",a)}}}var Sn="127.0.0.1";function Kr(e,t){let n=kn(e??new URL("http://"+Sn+":"+t).origin,{localPort:t});if(!n)throw new Error("Invalid PF_MANAGEMENT_ORIGIN: use http://127.0.0.1 or http://localhost with the listening port");return n}function Yr({origin:e,auth:t,operations:n,siteStatus:a,writeStore:l}){return wn({origin:e,handler:mn({auth:t,operations:n,siteStatus:a,writeStore:l,origin:e}),accepts:p=>p.headers.get("host")===e?.host})}function Tn(e){let t=e("PF_MANAGEMENT_STORE_ID"),n=e("PF_MANAGEMENT_GENERATION");if(!t||!/^[1-9][0-9]{0,14}$/.test(n??""))throw new Error("The service and its write routes need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION: the store and the generation of the database, readable by the service");return{storeId:t,generation:Number(n)}}function Zr(e,t=n=>Deno.env.get(n)){let n;try{n=t(yn)}catch{return}if(bn(n))return xe(Te(e),Tn(t))}async function Nn(){let e=Deno.env.get("PF_MANAGEMENT_SQLITE");if(!e)throw new Error("Set PF_MANAGEMENT_SQLITE to the initialized database path");let t=bt(e);try{let d=t.db.prepare("SELECT version FROM schema_version LIMIT 2").all();if(d.length!==1||d[0].version!==pe)throw new Error("Unexpected version marker");await Fe(Te(t.db))}catch(d){throw t.close(),new Error("Unsupported management schema. Expected version "+pe+". For a version 1 store, stop the service, make a backup, then run management/migrate.mjs",{cause:d})}let n=Number(Deno.env.get("PF_MANAGEMENT_PORT")??"8080");if(!Number.isInteger(n)||n<1||n>65535)throw new Error("Invalid port");let a=Kr(Deno.env.get("PF_MANAGEMENT_ORIGIN"),n),l=Deno.env.get("PF_MANAGEMENT_STATUS_CONFIG"),p;if(l){let d=JSON.parse(await Jr(l,"utf8")),g=Object.fromEntries(d.sites.map(b=>[b.tokenEnv,Deno.env.get(b.tokenEnv)]));p=await Et({...d,environment:g})}let f=d=>{try{return Deno.env.get(d)}catch{return}},E;try{E=Tn(f)}catch(d){throw t.close(),d}try{await gn(Te(t.db),E)}catch(d){throw t.close(),new Error("The store is not the one of PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION",{cause:d})}let h=kt(t.db),y=Zr(t.db);return Deno.serve({hostname:Sn,port:n},Yr({origin:a,auth:t,operations:h,siteStatus:p,writeStore:y}))}await Nn();
