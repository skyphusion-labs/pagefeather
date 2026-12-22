import{readFile as Zr}from"node:fs/promises";var Be=["completed","failed","refused","partial"],jn=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function ft(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Be[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!jn.includes(n.error?.kind)))return{kind:"unknown"};let a={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(a.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:a}}function ht(e,{share:t=!0}={}){let n=new Map;return async(a,l,{signal:p,principal:f,digest:E}={})=>{let g=JSON.stringify([a,l]);if(p?.aborted)return{kind:"unknown"};let y=n.get(g);if(!y){let b=[...n.values()].filter(A=>A.tenant===a).length;if(n.size>=4||b>=2)return{kind:"busy"};y=Object.assign(new Set,{tenant:a}),n.set(g,y)}if(y.size>=32||[...y].some(b=>b.controller.signal.aborted))return{kind:"busy"};let d=t?y.values().next().value:void 0;if(!d){let b=new AbortController,A=Promise.resolve().then(()=>e(a,l,{signal:b.signal,principal:f,digest:E})).finally(()=>{y.delete(d),y.size===0&&n.delete(g)});d={controller:b,promise:A,callers:0},y.add(d)}d.callers++;let h;try{if(!p)return await d.promise;let b=new Promise(A=>{h=()=>A({kind:"unknown"}),p.addEventListener("abort",h,{once:!0}),p.aborted&&h()});return await Promise.race([d.promise,b])}finally{h&&p.removeEventListener("abort",h),d.callers--,d.callers===0&&p?.aborted&&d.controller.abort()}}}import{readFile as zn}from"node:fs/promises";import{isAbsolute as Et,join as ze}from"node:path";import{pathToFileURL as Xn}from"node:url";import{fileURLToPath as Fn}from"node:url";import{isAbsolute as qn}from"node:path";var Un=new Set(["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"]);function Pn(e,t){return Object.hasOwn(e,"HOME")?Object.keys(e).length===1&&e.HOME===t&&!t.includes("\0"):Object.entries(e).every(([n,a])=>Un.has(n)&&typeof a=="string"&&!a.includes("\0"))}function Bn(e,t){let n;try{n=JSON.parse(e)}catch{return{kind:"invalid_result"}}return!n||n.schema!==1||![0,1,2,3].includes(t)||n.code!==t||n.ok!==(t===0)||typeof n.command!="string"&&!(n.command===null&&t===2&&n.error?.kind==="refused")||t!==0&&typeof n.error?.kind!="string"?{kind:"invalid_result"}:{kind:"result",result:n}}async function mt(e){let{node:t,entry:n,args:a,cwd:l,env:p,timeout:f=3e4,maxBytes:E=1048576,signal:g}=e??{};if(!p||typeof p!="object"||Array.isArray(p))return{kind:"invalid_configuration"};let y={...p};if(![t,n,l].every(O=>typeof O=="string"&&qn(O))||!Array.isArray(a)||a.some(O=>typeof O!="string"||O.includes("\0"))||!Pn(y,l)||!Number.isSafeInteger(f)||f<1||f>36e5||!Number.isSafeInteger(E)||E<1||E>16777216)return{kind:"invalid_configuration"};if(g?.aborted)return{kind:"unknown"};let d;try{if(!(await Deno.stat(n)).isFile)return{kind:"spawn_failed"};if(g?.aborted)return{kind:"unknown"};let O=Fn(new URL("./node-runner.mjs",import.meta.url));d=new Deno.Command(t,{args:[O,String(f),n,...a],cwd:l,clearEnv:!0,env:y,stdin:"null",stdout:"piped",stderr:"piped"}).spawn()}catch{return{kind:"spawn_failed"}}let h=[],b=!1,A,R,v=new Promise(O=>{let C=()=>{if(b)return;b=!0;try{d.kill("SIGTERM")}catch{}for(let L of h)L.cancel().catch(()=>{});let D=setTimeout(()=>{try{d.kill("SIGKILL")}catch{}},1e3);d.status.then(()=>{clearTimeout(D),O({kind:"unknown"})},()=>{clearTimeout(D),O({kind:"unknown"})})};A=setTimeout(C,f+1e3),R=C}),M=()=>R();g?.addEventListener("abort",M,{once:!0}),g?.aborted&&M();async function I(O,C){let D=O.getReader();h.push(D);let L=[],F=0;for(;;){let{done:Z,value:ee}=await D.read();if(Z)break;if(F+=ee.length,F>E)return R(),"";C&&L.push(ee)}if(!C||b)return"";let x=new Uint8Array(F),P=0;for(let Z of L)x.set(Z,P),P+=Z.length;return new TextDecoder().decode(x)}async function q(){try{let[O,,C]=await Promise.all([I(d.stdout,!0),I(d.stderr,!1),d.status]);if(b||!C.success&&C.code>=124||C.signal)return{kind:"unknown"};let D=Bn(O,C.code);return D.kind==="result"?D:{kind:"unknown"}}catch{return R(),await v}}try{return await Promise.race([q(),v])}finally{clearTimeout(A),g?.removeEventListener("abort",M)}}async function gt({packageRoot:e,version:t,node:n,sites:a,environment:l=process.env}){if(![e,n].every(d=>typeof d=="string"&&Et(d)))throw new Error("Invalid CLI configuration");let p=JSON.parse(await zn(ze(e,"package.json"),"utf8"));if(p.name!=="pagefeather"||p.version!==t||p.bin?.pagefeather!=="bin/pagefeather.mjs")throw new Error("Unexpected CLI package");let f=d=>import(Xn(ze(e,d)).href),E=await f("deploy/provision/grammar.mjs"),{cloudflare:g}=await f("deploy/provision/cloudflare-edges.mjs");if(!E.SITE_VERBS?.includes("status")||!Array.isArray(E.WRITE_VERBS)||E.WRITE_VERBS.includes("status")||!g.verbs.status)throw new Error("CLI status metadata unavailable");let y=new Map;for(let d of a){if(![d.tenant,d.id,d.name].every(b=>typeof b=="string"&&/^[a-z0-9][a-z0-9-]*$/.test(b))||!Et(d.stateDir)||d.edge!=="cloudflare"||!/^[A-Z][A-Z0-9_]*$/.test(d.tokenEnv)||!/^[a-f0-9]{32}$/i.test(d.accountId))throw new Error("Invalid site configuration");let h=JSON.stringify([d.tenant,d.id]);if(y.has(h))throw new Error("Duplicate site configuration");y.set(h,{...d})}return ht(async(d,h,{signal:b})=>{let A=y.get(JSON.stringify([d,h]));if(!A)return{kind:"not_found"};let R=l[A.tokenEnv];if(typeof R!="string"||!R)return{kind:"unavailable"};let v={CLOUDFLARE_API_TOKEN:R,CLOUDFLARE_ACCOUNT_ID:A.accountId},M=await mt({node:n,entry:ze(e,"bin/pagefeather.mjs"),cwd:e,args:["site","status",A.name,"--edge",A.edge,"--state",A.stateDir,"--json"],env:v,timeout:1e4,maxBytes:65536,signal:b});if(M.kind!=="result")return{kind:"unknown"};let I=M.result;return ft({kind:"status",siteId:h,outcome:Be[I.code],cli:{...I,error:I.error??null,state:I.result?.report?.state}},h)})}import{DatabaseSync as Gn}from"node:sqlite";function Te(e,t=""){return{async lookup(n){let a=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(a.length!==1)return null;let l=a[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(l,f)))throw new Error("Invalid token row");let p=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[l.tenant,l.principal]);return{tenant:l.tenant,principal:l.principal,expiresAt:l.expires_at,revokedAt:l.revoked_at,grants:p}}}}var oe=Object.freeze({any:"any",testChange:"test-change"}),J=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function bt(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new J("unavailable",{cause:new Error("Invalid statement")});return e}var yt=new WeakSet;function c(e,...t){let n=e[0],a=[];t.forEach((p,f)=>{if(p!==null&&typeof p=="object"){if(!yt.has(p))throw new Error("Invalid SQL value");n+=p.sql,a.push(...p.params)}else n+="?",a.push(p);n+=e[f+1]});let l=Object.freeze({sql:n,params:Object.freeze(a)});return yt.add(l),l}var _=c`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`;function kt(e){let t=new Gn(e);return t.exec("PRAGMA foreign_keys = ON"),{db:t,...Te((n,a)=>t.prepare(n).all(...a)),close:()=>t.close()}}function he(e){e.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");function t(n){let{sql:a,params:l}=bt(n),p=e.prepare(a);return p.columns().length?{rows:p.all(...l).map(f=>({...f})),changes:0}:{rows:[],changes:Number(p.run(...l).changes)}}return{work:oe.any,async atomic(n){if(!Array.isArray(n)||!n.length||e.isTransaction)throw new J("unavailable");let a=!1;try{e.exec("BEGIN IMMEDIATE");let l=n.map(t);return a=!0,e.exec("COMMIT"),l}catch(l){let p=e.isTransaction;try{p&&e.exec("ROLLBACK")}catch{throw new J("unknown",{cause:l})}throw new J(a&&!p?"unknown":"unavailable",{cause:l})}},async read(n){try{return{rows:t(n).rows,changes:0}}catch(a){throw new J("unavailable",{cause:a})}}}}function Ne(e,t,{limit:n=50,cursor:a=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let l=null;if(a!==null){if(typeof a!="string"||a.length>256||!/^[A-Za-z0-9_-]+$/.test(a))throw new Error("Invalid cursor");try{l=JSON.parse(atob(a.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(l)||l.length!==2||!Number.isSafeInteger(l[0])||typeof l[1]!="string"||!/^[a-f0-9-]{36}$/.test(l[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(l?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...l?[l[0],l[0],l[1]]:[],n+1],page(p){let f=p.slice(0,n),E=f.at(-1);return{operations:f,nextCursor:p.length<=n?null:btoa(JSON.stringify([E.created,E.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function At(e){let t=e.prepare("SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?");return{get(n,a,l){return t.get(n,a,l)??null},historyPage(n,a,l){let p=Ne(n,a,l);return p.page(e.prepare(p.sql).all(...p.params))}}}var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),_e=Object.freeze([N.packagesWrite,N.testChange]),me=Object.freeze([N.write,N.restore,N.remove,N.deleteData]),Ee=JSON.stringify({command:"test-change"}),Jn=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData]]);function wt(e){try{return Jn.get(JSON.parse(e)?.command)??null}catch{return null}}var Kn=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function ge(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Kn.has(e.error?.kind)?e.error.kind:"execution"}),t}async function St(e,t,n,a){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let l=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),p=Array.from(new Uint8Array(l),f=>f.toString(16).padStart(2,"0")).join("");return await Yn(e,p,n,a)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Yn(e,t,{tenant:n,site:a,action:l},p){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(p??Date.now()))return{allowed:!1,kind:"unauthenticated"};let E=g=>typeof g=="string"&&g.length>0;return!E(f.tenant)||!E(f.principal)||!Array.isArray(f.grants)||f.grants.some(g=>!g||typeof g!="object"||!E(g.action)||!(g.site===null||E(g.site)))?{allowed:!1,kind:"store_unavailable"}:!E(n)||f.tenant!==n||!E(l)||!(a===null||E(a))||!f.grants.some(g=>g.action===l&&g.site===a)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}var Tt=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Nt=String.raw`export const TEXT_LIMIT = 200;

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
`,_t=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,$t=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var Rt="([A-Za-z0-9_-]{1,256})";var vt=new RegExp("^/passkeys/register/"+Rt+"/"+Rt+"$");var K=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Zn=5,Vn=20,Qn=60,er=5,tr=15,Dt=36e5,nr=10,rr=864e5,ir=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),Ht=Object.values(N),or=[N.operationsRead,N.siteRead,N.preflight,N.approve],ar=Ht.filter(e=>!or.includes(e)),sr=["completed","refused","failed","partial"],cr={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:ir,action:e=>Ht.includes(e),writeAction:e=>ar.includes(e),outcome:e=>sr.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function w(e,t){for(let[n,a]of Object.entries(t))if(!cr[a](e?.[n]))throw new Error("Invalid store input: "+n)}function ue(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return c`${_} + ${e}`}async function Oe(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function Je(e){return(await Oe(e)).slice(0,16).match(/.{4}/g).join("-")}var Wt=e=>Oe(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),dr=(e,t)=>Oe(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),lr=Object.freeze({count:0,last:null,full:null});async function ur({count:e,last:t,full:n},a){return a.previous!==t?{reason:"previous"}:a.digest!==await Wt(a)?{reason:"digest"}:{count:e+1,last:a.digest,full:await dr(n,a)}}var Ge=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),jt=e=>c([`(${e.map(t=>`'${t}'`).join(", ")})`]),De=c`(SELECT event FROM audit WHERE event IN ${jt(Object.keys(Ge))} ORDER BY seq DESC LIMIT 1)`,Ot=c`COALESCE(${De}, 'none') NOT IN ${jt(Object.keys(Ge).filter(e=>Ge[e]))}`,xt=c`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,It=e=>({optional:c`UPDATE tokens SET revoked_at = ${_} WHERE revoked_at IS NULL AND ${e}`}),$e=e=>c`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,Q=()=>crypto.randomUUID(),V=(...e)=>e.reduce((t,n)=>c`${t} AND ${n}`),ye=({token:e,tenant:t,principal:n,site:a,action:l})=>c`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${_} AND g.site = ${a} AND g.action = ${l})`,Ct=e=>c`(SELECT principal FROM tokens WHERE digest = ${e})`,Xe=ye({token:c`o.requester_token`,tenant:c`o.tenant`,principal:c`o.principal`,site:c`o.site`,action:c`o.required_action`}),pr=c`(${_e[0]}, ${_e[1]})`,Lt=c`o.required_action IN (${me[0]}, ${me[1]},
  ${me[2]}, ${me[3]})`,fr=c`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Re=c`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${pr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,ve=c`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${_}`,Mt=c`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Ft(e,{storeId:t,generation:n}){let a=await xe(e,{storeId:t,generation:n}).writers.get();return a?.store_id===t&&a.generation===n}function hr(e,{storeId:t,generation:n}){w({storeId:t,generation:n},{storeId:"id",generation:"positive"});let a=c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:l}=e,p=(o,i)=>l===oe.any||l===oe.testChange&&o===N.testChange&&i===Ee,f=l===oe.any?c`1 = 1`:l===oe.testChange?c`o.required_action = ${N.testChange} AND o.request = ${Ee}`:c`1 = 0`,E=async o=>(await e.read(o)).rows,g=async o=>(await E(o))[0]??null;async function y({claimId:o,event:i,tenant:r=null,site:s=null,subject:u,actor:m},k,S,$){w({claimId:o},{claimId:"uuid"}),typeof m=="string"?(w({actor:m},{actor:"id"}),m="operator:"+m):m=m.kind+":"+m.name;let H=await Wt({claim_id:o,event:i,tenant:r,site:s,subject:u,actor:m}),U=c`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${o})`,W=[c`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${o}, ${r}, ${s}, ${i}, ${u}, ${m}, ${_}, ${H},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${$} AND ${k}`,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${U}`];for(let B of S(U,o)){if(B.optional){W.push(B.optional);continue}W.push(B,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${U}`)}let te;try{te=await e.atomic(W)}catch(B){if(!(B instanceof J)||B.kind!=="unavailable")return{kind:"unknown",claimId:o};try{return{kind:(await g(c`SELECT digest FROM audit WHERE claim_id = ${o}`))?.digest===H?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:o}}}let X=Array.isArray(te)&&te.length===W.length?te[0]?.changes:null;return X===1?{kind:"won",claimId:o}:X===0?{kind:"refused"}:{kind:"unknown",claimId:o}}async function d(o,i,r,s=a){let u=await y(o,i,r,s);return u.kind==="stored"?{kind:"unknown",claimId:o.claimId}:u}let h={tenant:"id",site:"id"},b=(o,i,r,s)=>c`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${o} AND o.site = ${i} AND ${s})`,A={add({claimId:o,actor:i,tenant:r}){return w({actor:i,tenant:r},{actor:"id",tenant:"id"}),d({claimId:o,event:"tenant.add",tenant:r,subject:r,actor:i},c`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,s=>[c`INSERT INTO tenants (id) SELECT ${r} WHERE ${s}`])},list:()=>E(c`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${_}) AS tokens
      FROM tenants t ORDER BY t.id`)},R=o=>c`EXISTS (SELECT 1 FROM tenants WHERE id = ${o})`,v={add({claimId:o,actor:i,tenant:r,principal:s}){return w({actor:i,tenant:r,principal:s},{actor:"id",tenant:"id",principal:"id"}),d({claimId:o,event:"principal.add",tenant:r,subject:s,actor:i},c`${R(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${s})`,u=>[c`INSERT INTO principals (tenant, id) SELECT ${r}, ${s} WHERE ${u}`])}},M={add({claimId:o,actor:i,tenant:r,site:s}){return w({actor:i,tenant:r,site:s},{actor:"id",...h}),d({claimId:o,event:"site.add",tenant:r,site:s,subject:s,actor:i},c`${R(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${s})`,u=>[c`INSERT INTO sites (tenant, id) SELECT ${r}, ${s} WHERE ${u}`])},list:o=>E(c`SELECT tenant, id FROM sites WHERE tenant = ${o} ORDER BY id`)},I={issue({claimId:o,actor:i,tenant:r,principal:s,digest:u,ttl:m}){w({actor:i,tenant:r,principal:s,digest:u},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let k=ue(m,K.token);return d({claimId:o,event:"token.issue",tenant:r,subject:u,actor:i},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${s})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${u})`,S=>[c`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${u}, ${r}, ${s}, ${k} WHERE ${S}`])},revoke({claimId:o,actor:i,tenant:r,digest:s}){return w({actor:i,tenant:r,digest:s},{actor:"id",tenant:"id",digest:"digest"}),d({claimId:o,event:"token.revoke",tenant:r,subject:s,actor:i},c`EXISTS (SELECT 1 FROM tokens WHERE digest = ${s} AND tenant = ${r} AND revoked_at IS NULL)`,u=>[c`UPDATE tokens SET revoked_at = ${_} WHERE digest = ${s} AND ${u}`])},list:o=>E(c`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${o} ORDER BY t.principal, t.digest`)};function q({actor:o,tenant:i,principal:r,site:s,action:u}){return w({actor:o,tenant:i,principal:r,action:u},{actor:"id",tenant:"id",principal:"id",action:"action"}),s!==null&&w({site:s},{site:"id"}),{subject:JSON.stringify([r,s,u]),match:c`tenant = ${i} AND principal = ${r} AND site IS ${s} AND action = ${u}`}}let O={list:(o,i)=>E(c`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${o} AND site IS ${i} ORDER BY principal, action`),add(o){let{claimId:i,actor:r,tenant:s,principal:u,site:m,action:k}=o,{subject:S,match:$}=q(o);return d({claimId:i,event:"grant.add",tenant:s,site:m,subject:S,actor:r},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${s} AND id = ${u})
          AND (${m} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${s} AND id = ${m}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${$})`,H=>[c`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${s}, ${u}, ${m}, ${k} WHERE ${H}`])},remove(o){let{claimId:i,actor:r,tenant:s,site:u}=o,{subject:m,match:k}=q(o);return d({claimId:i,event:"grant.remove",tenant:s,site:u,subject:m,actor:r},c`EXISTS (SELECT 1 FROM grants WHERE ${k})`,S=>[c`DELETE FROM grants WHERE ${k} AND ${S}`])}},C={get:(o,i)=>g(c`SELECT * FROM enrollments WHERE tenant = ${o} AND site = ${i}`),set({claimId:o,actor:i,tenant:r,site:s,adminOrigin:u,state:m,expectedRevision:k,resume:S=!1}){if(w({actor:i,tenant:r,site:s,adminOrigin:u,expectedRevision:k},{actor:"id",...h,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(m)||S&&m!=="active")throw new Error("Invalid store input: state");return d({claimId:o,event:"enrollment."+(S?"resumed":m),tenant:r,site:s,subject:u,actor:i},V(c`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${s})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${s}), 0) = ${k}`,...S?[c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${s}
            AND state = 'suspended' AND admin_origin = ${u})`]:[]),$=>[c`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${s}, ${u}, 1, ${m} WHERE ${$}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},D={get:(o,i)=>g(c`SELECT * FROM policies WHERE tenant = ${o} AND site = ${i}`),set({claimId:o,actor:i,tenant:r,site:s,selfConfirm:u,expectedRevision:m}){return w({actor:i,tenant:r,site:s,selfConfirm:u,expectedRevision:m},{actor:"id",...h,selfConfirm:"flag",expectedRevision:"count"}),d({claimId:o,event:"policy.set",tenant:r,site:s,subject:"self_confirm="+u,actor:i},c`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${s})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${s}), 0) = ${m}`,k=>[c`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${s}, 1, ${Number(u)} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},L={get:(o,i,r)=>g(c`SELECT * FROM operations WHERE tenant = ${o} AND site = ${i} AND id = ${r}`),async historyPage(o,i,r){let s=Ne(o,i,r);return s.page(await E(s))},async submit({claimId:o,tenant:i,site:r,key:s,request:u,action:m,requesterDigest:k,ttl:S,changeId:$=null,enrollmentRevision:H=null,policyRevision:U=null}){w({tenant:i,site:r,key:s,request:u,action:m,requesterDigest:k},{...h,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let W=_e.includes(m);if(wt(u)!==(W?null:m))throw new Error("Invalid store input: action");if(W)w({changeId:$,enrollmentRevision:H,policyRevision:U},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if($!==null||H!==null||U!==null)throw new Error("Invalid store input: changeId");let te=ue(S,K.operation);if(!p(m,u))return{kind:"unsupported"};let X=await Oe(JSON.stringify([r,u])),B=Ct(k),re=ye({token:k,tenant:i,principal:B,site:r,action:m}),Ue=[re,c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND principal = ${B} AND key = ${s})`];W&&Ue.push(c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND site = ${r} AND change_id = ${$})`,c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${r}
            AND state = 'active' AND revision = ${H})`,c`EXISTS (SELECT 1 FROM policies WHERE tenant = ${i} AND site = ${r} AND revision = ${U})`);let st=c`tenant = ${i} AND state = 'queued' AND expires_at > ${_}`,ct=c`tenant = ${i} AND created > ${_} - ${Dt}`,dt=c`principal = ${B}`,lt=c`expires_at - ${_}`,ut=c`created + ${Dt} - ${_}`,pt=[[st,lt,Vn],[ct,ut,Qn],[V(st,dt),lt,er],[V(ct,dt),ut,tr]],Cn=V(...pt.map(([G,,we])=>c`(SELECT count(*) FROM operations WHERE ${G}) < ${we}`)),[Ln,Mn,Hn,Wn]=pt.map(([G,we,Se])=>c`coalesce((SELECT ${we} FROM operations WHERE ${G} ORDER BY 1 DESC LIMIT 1 OFFSET ${Se-1}), 0)`);await L.completeLeftTest({tenant:i,site:r});let le=await y({claimId:o,event:"operation.submit",tenant:i,site:r,subject:o,actor:{kind:"token",name:k}},V(...Ue,Cn),G=>[c`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${o}, ${i}, ${B}, ${r}, ${s}, ${X}, 'queued', ${_}, ${_},
          ${u}, ${m}, ${k}, ${te}, ${$}, ${H}, ${U}
        WHERE ${G}`],a);if(!["refused","stored"].includes(le.kind))return le;let Pe=le.kind==="stored"?{kind:"unknown",claimId:o}:le;try{let G=await g(c`SELECT * FROM operations WHERE tenant = ${i} AND principal = ${B}
          AND key = ${s} AND ${re}`);if(!G){let Se=le.kind==="refused"&&await g(c`SELECT max(${Ln}, ${Mn}, ${Hn}, ${Wn}) AS wait WHERE ${V(...Ue)}`);return Se?.wait>0?{kind:"limited",retryAfter:Se.wait}:Pe}return G.digest===X&&G.required_action===m&&G.requester_token===k&&G.change_id===$?{kind:"existing",operation:G}:{kind:"conflict"}}catch{return Pe===le?{kind:"unavailable"}:Pe}},cancel({claimId:o,tenant:i,site:r,operationId:s,requesterDigest:u}){w({tenant:i,site:r,operationId:s,requesterDigest:u},{...h,operationId:"uuid",requesterDigest:"digest"});let m=ye({token:u,tenant:i,principal:c`o.principal`,site:r,action:c`o.required_action`});return d({claimId:o,event:"operation.cancel",tenant:i,site:r,subject:s,actor:{kind:"token",name:u}},b(i,r,s,c`o.state = 'queued' AND ${m}`),k=>[c`UPDATE operations SET state = 'cancelled', updated = ${_} WHERE id = ${s} AND ${k}`])},expire({claimId:o,actor:i,tenant:r,site:s,operationId:u}){return w({actor:i,tenant:r,site:s,operationId:u},{actor:"id",...h,operationId:"uuid"}),d({claimId:o,event:"operation.expire",tenant:r,site:s,subject:u,actor:i},b(r,s,u,c`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${_})`),m=>[c`UPDATE operations SET state = 'expired', updated = ${_} WHERE id = ${u} AND ${m}`])},claim({claimId:o,tenant:i,site:r,operationId:s,approvalId:u,configRevision:m}){w({tenant:i,site:r,operationId:s,approvalId:u,configRevision:m},{...h,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let k=ye({token:c`a.approver_token`,tenant:c`a.tenant`,principal:c`a.approver`,site:c`a.site`,action:N.approve});return d({claimId:o,event:"operation.claim",tenant:i,site:r,subject:s,actor:{kind:"approval",name:u}},b(i,r,s,V(f,Lt,ve,Xe,Re,Mt,c`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${u} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${_}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${m}
          AND ${k})`)),S=>[c`UPDATE approvals SET consumed_at = ${_}, consumed_claim = ${o}
          WHERE id = ${u} AND consumed_at IS NULL AND ${S}`,c`UPDATE operations SET state = 'running', run_claim = ${o}, updated = ${_}
          WHERE id = ${s} AND state = 'queued' AND ${S}`])},finish({claimId:o,actor:i,tenant:r,site:s,operationId:u,runClaimId:m,state:k,result:S}){return w({actor:i,tenant:r,site:s,operationId:u,runClaimId:m},{actor:"id",...h,operationId:"uuid",runClaimId:"uuid"}),k!=="unknown"&&w({state:k},{state:"outcome"}),d({claimId:o,event:"operation."+k,tenant:r,site:s,subject:u,actor:i},b(r,s,u,c`o.state = 'running' AND o.run_claim = ${m}`),$=>[c`UPDATE operations SET state = ${k}, result = ${JSON.stringify(ge(S))}, updated = ${_}
          WHERE id = ${u} AND state = 'running' AND ${$}`])},completeTest({claimId:o,tenant:i,site:r,operationId:s,runClaimId:u}){return w({tenant:i,site:r,operationId:s,runClaimId:u},{...h,operationId:"uuid",runClaimId:"uuid"}),d({claimId:o,event:"operation.completed",tenant:i,site:r,subject:s,actor:{kind:"service",name:"test-change"}},b(i,r,s,c`o.state = 'running' AND o.run_claim = ${u}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),m=>[c`UPDATE operations SET state = 'completed', result = ${JSON.stringify(ge({code:0,ok:!0}))},
        updated = ${_} WHERE id = ${s} AND state = 'running' AND ${m}`])},async completeLeftTest({tenant:o,site:i}){w({tenant:o,site:i},h);try{let r=await g(c`SELECT id, run_claim FROM operations WHERE tenant = ${o} AND site = ${i}
          AND state = 'running' AND required_action = ${N.testChange}`);return r?await L.completeTest({claimId:Q(),tenant:o,site:i,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:o,actor:i,tenant:r,site:s,operationId:u}){return w({actor:i,tenant:r,site:s,operationId:u},{actor:"id",...h,operationId:"uuid"}),d({claimId:o,event:"operation.recover",tenant:r,site:s,subject:u,actor:i},b(r,s,u,c`o.state = 'running'`),m=>[c`UPDATE operations SET state = 'unknown', updated = ${_}
          WHERE id = ${u} AND state = 'running' AND ${m}`])},settle({claimId:o,actor:i,tenant:r,site:s,operationId:u,state:m}){return w({actor:i,tenant:r,site:s,operationId:u,state:m},{actor:"id",...h,operationId:"uuid",state:"outcome"}),d({claimId:o,event:"operation.settle",tenant:r,site:s,subject:u,actor:i},b(r,s,u,c`o.state = 'unknown'`),k=>[c`UPDATE operations SET state = ${m}, updated = ${_}
          WHERE id = ${u} AND state = 'unknown' AND ${k}`])}},F={issue({claimId:o,tenant:i,site:r,operationId:s,approverDigest:u,configRevision:m,ttl:k}){w({tenant:i,site:r,operationId:s,approverDigest:u,configRevision:m},{...h,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let S=ue(k,K.approval),$=Ct(u);return d({claimId:o,event:"approval.issue",tenant:i,site:r,subject:s,actor:{kind:"token",name:u}},b(i,r,s,V(f,ve,Lt,Xe,Re,ye({token:u,tenant:i,principal:$,site:r,action:N.approve}),c`${$} <> o.principal`)),H=>[c`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${o}, ${$}, o.principal, o.tenant, o.site, o.id, ${S},
            o.digest, ${m}, o.required_action, o.requester_token, ${u}
          FROM operations o WHERE o.id = ${s} AND ${H}`])}},x=(o,i,r)=>c`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${o} AND e.site = ${i} AND e.state = 'active' AND e.revision = ${r})`,P=(o,i,r)=>c`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${o} AND l.site = ${i} AND l.used_claim IS NULL
      AND l.expires_at > ${_} AND ${x(o,i,c`l.enrollment_revision`)})`,Z=(o,i,r)=>c`UPDATE challenges SET used_claim = ${i}
    WHERE digest = ${o} AND used_claim IS NULL AND ${r}`;function ee(o,i){let{claimId:r,tenant:s,site:u,operationId:m,challengeDigest:k,credentialId:S,signCount:$,backupState:H}=i;w({tenant:s,site:u,operationId:m,challengeDigest:k,credentialId:S,signCount:$,backupState:H},{...h,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let U=o==="confirm",W=c`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${S} AND k.enabled = 1
      AND (${$} > k.sign_count OR (${$} = 0 AND k.sign_count = 0)))`,te=c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${k}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${o} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${_})`,X=[ve,Re,W,te],B=c`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${S} AND g.action = o.required_action)`;return U&&X.push(f,fr,B,Xe,Mt),d({claimId:r,event:"operation."+o,tenant:s,site:u,subject:m,actor:{kind:"passkey",name:S}},b(s,u,m,V(...X)),re=>[Z(k,r,re),c`UPDATE passkeys SET sign_count = ${$}, backup_state = ${Number(H)}
        WHERE tenant = ${s} AND site = ${u} AND credential_id = ${S} AND ${re}`,U?c`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${_}
          WHERE id = ${m} AND state = 'queued' AND ${re}`:c`UPDATE operations SET state = 'refused', updated = ${_}
          WHERE id = ${m} AND state = 'queued' AND ${re}`])}let it=o=>c`${o} AND used_claim IS NULL AND expires_at > ${_}`,qe=o=>c`(SELECT count(*) FROM challenges WHERE ${it(o)}) < ${Zn}`,ot=o=>({optional:c`DELETE FROM challenges WHERE ${o} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${_} ORDER BY expires_at LIMIT ${nr})`}),Rn={issue({claimId:o,actor:i,tenant:r,site:s,purpose:u,digest:m,ttl:k,operationId:S=null,linkDigest:$=null}){w({actor:i,tenant:r,site:s,digest:m},{actor:"id",...h,digest:"digest"});let H=ue(k,K.challenge),U={claimId:o,event:"challenge."+u,tenant:r,site:s,subject:m,actor:{kind:"page",name:i}};if(u==="register"&&S===null)return w({linkDigest:$},{linkDigest:"digest"}),d(U,c`${P(r,s,$)} AND ${qe(c`link_digest = ${$}`)}`,W=>[ot(W),c`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${m}, l.tenant, l.site, ${u}, l.digest, l.enrollment_revision, ${H}
            FROM registration_links l WHERE l.digest = ${$} AND ${W}`]);if(!["confirm","refuse"].includes(u)||$!==null)throw new Error("Invalid store input: purpose");return w({operationId:S},{operationId:"uuid"}),d(U,b(r,s,S,V(ve,Re,c`o.enrollment_revision IS NOT NULL`,qe(c`operation_id = ${S}`))),W=>[ot(W),c`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${m}, o.tenant, o.site, ${u}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${H}
          FROM operations o WHERE o.id = ${S} AND ${W}`])},async retryAfter(o,i,{operationId:r=null,linkDigest:s=null}){if(w({tenant:o,site:i},h),r===null==(s===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?w({linkDigest:s},{linkDigest:"digest"}):w({operationId:r},{operationId:"uuid"});let u=r===null?c`link_digest = ${s}`:c`operation_id = ${r}`;return(await g(c`SELECT min(expires_at) - ${_} AS wait FROM challenges
        WHERE tenant = ${o} AND site = ${i} AND ${it(u)} AND NOT ${qe(u)}`)).wait},async startedWith({tenant:o,site:i,operationId:r,challengeDigest:s,credentialId:u}){return w({tenant:o,site:i,operationId:r,challengeDigest:s,credentialId:u},{...h,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await g(c`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${o} AND o.site = ${i}
          AND c.digest = ${s}
          AND a.actor = ${"passkey:"+u}`)!=null},confirm:o=>ee("confirm",o),refuse:o=>ee("refuse",o)},at=(o,i,r,s)=>c`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${o} AND r.site = ${i} AND r.state = 'pending' AND ${s})`,vn={get:(o,i,r)=>g(c`SELECT * FROM passkeys WHERE tenant = ${o}
      AND site = ${i} AND credential_id = ${r}`),list:(o,i)=>E(c`SELECT * FROM passkeys WHERE tenant = ${o} AND site = ${i} ORDER BY created, credential_id`),pending:(o,i)=>E(c`SELECT * FROM pending_registrations WHERE tenant = ${o} AND site = ${i}
      AND state = 'pending' AND expires_at > ${_} ORDER BY expires_at, id`),issueLink({claimId:o,actor:i,tenant:r,site:s,principal:u,digest:m,ttl:k}){w({actor:i,tenant:r,site:s,principal:u,digest:m},{actor:"id",...h,principal:"id",digest:"digest"});let S=ue(k,K.link);return d({claimId:o,event:"passkey.link",tenant:r,site:s,subject:m,actor:i},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${u})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${s} AND state = 'active')`,$=>[c`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${m}, e.tenant, e.site, ${u}, e.revision, ${S}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${s} AND ${$}`])},async register({claimId:o,tenant:i,site:r,linkDigest:s,challengeDigest:u,credentialId:m,publicKey:k,signCount:S,backupEligible:$,backupState:H,ttl:U}){w({tenant:i,site:r,linkDigest:s,challengeDigest:u,credentialId:m,publicKey:k,signCount:S,backupEligible:$,backupState:H},{...h,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let W=ue(U,K.registration),te=await Je(k);return d({claimId:o,event:"passkey.register",tenant:i,site:r,subject:o,actor:{kind:"link",name:s}},V(P(i,r,s),c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${u}
        AND c.purpose = 'register' AND c.link_digest = ${s} AND c.tenant = ${i} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${_})`),X=>[Z(u,o,X),c`UPDATE registration_links SET used_claim = ${o}
          WHERE digest = ${s} AND used_claim IS NULL AND ${X}`,c`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${o}, l.digest, l.tenant, l.site, l.principal, ${m}, ${k}, ${te},
            ${S}, ${Number($)}, ${Number(H)}, l.enrollment_revision, ${W}, 'pending'
          FROM registration_links l WHERE l.digest = ${s} AND ${X}`])},accept({claimId:o,actor:i,tenant:r,site:s,pendingId:u,code:m}){return w({actor:i,tenant:r,site:s,pendingId:u,code:m},{actor:"id",...h,pendingId:"uuid",code:"id"}),d({claimId:o,event:"passkey.accept",tenant:r,site:s,subject:u,actor:i},at(r,s,u,c`r.short_code = ${m} AND r.expires_at > ${_}
          AND ${x(r,s,c`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),k=>[c`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${u} AND state = 'pending' AND ${k}`,c`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${_}
            FROM pending_registrations r WHERE r.id = ${u} AND ${k}`])},refuse({claimId:o,actor:i,tenant:r,site:s,pendingId:u}){return w({actor:i,tenant:r,site:s,pendingId:u},{actor:"id",...h,pendingId:"uuid"}),d({claimId:o,event:"passkey.refuse",tenant:r,site:s,subject:u,actor:i},at(r,s,u,c`1 = 1`),m=>[c`UPDATE pending_registrations SET state = 'refused' WHERE id = ${u} AND ${m}`])},disable({claimId:o,actor:i,tenant:r,site:s,credentialId:u}){w({actor:i,tenant:r,site:s,credentialId:u},{actor:"id",...h,credentialId:"blob"});let m=c`tenant = ${r} AND site = ${s} AND credential_id = ${u}`;return d({claimId:o,event:"passkey.disable",tenant:r,site:s,subject:u,actor:i},c`EXISTS (SELECT 1 FROM passkeys WHERE ${m} AND enabled = 1)`,k=>[c`UPDATE passkeys SET enabled = 0 WHERE ${m} AND ${k}`])},enable({claimId:o,actor:i,tenant:r,site:s,credentialId:u,host:m}){w({actor:i,tenant:r,site:s,credentialId:u,host:m},{actor:"id",...h,credentialId:"blob",host:"host"});let k=c`k.tenant = ${r} AND k.site = ${s} AND k.credential_id = ${u}`,S=c`json_extract(r.subject, '$[2]')`;return d({claimId:o,event:"passkey.enable",tenant:r,site:s,subject:u,actor:i},c`EXISTS (SELECT 1 FROM passkeys k WHERE ${k} AND k.enabled = 0
          AND (SELECT ${S} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${m}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${S} <> ${m}
            AND r.at > k.created - ${rr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,$=>[c`UPDATE passkeys AS k SET enabled = 1 WHERE ${k} AND ${$}`])}},ke=o=>c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${o})`,fe=(o,i)=>c`UPDATE writer_authority SET generation = ${n+1}, phase = ${o}
    WHERE singleton = 1 AND ${i}`,Ae=(o,i)=>{if(w({other:o,snapshot:i},{other:"id",snapshot:"digest"}),o===t)throw new Error("Invalid store input: other");return JSON.stringify([o,i])},Dn={get:()=>g(c`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:o,actor:i}){return w({actor:i},{actor:"id"}),d({claimId:o,event:"writer.initialize",subject:t+"/1",actor:i},c`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[c`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],c`1 = 1`)},advance({claimId:o,actor:i,phase:r,idle:s=!1}){if(w({actor:i,idle:s},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return d({claimId:o,event:"writer."+r,subject:t+"/"+(n+1),actor:i},c`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Ot} AND (${+!s} = 1 OR ${xt})`,u=>[fe(r,u)],c`1 = 1`)}},On={retire({claimId:o,actor:i,destination:r,snapshot:s,last:u}){return w({actor:i,last:u},{actor:"id",last:"digest"}),d({claimId:o,event:"writer.moved",subject:Ae(r,s),actor:i},c`${Ot} AND ${xt} AND ${$e(u)}`,m=>[fe("paused",m),It(m)],ke("paused"))},open({claimId:o,actor:i,source:r,snapshot:s,last:u}){return w({actor:i,last:u},{actor:"id",last:"digest"}),d({claimId:o,event:"writer.open",subject:Ae(r,s),actor:i},c`${De} = 'store.restore' AND ${$e(u)}`,m=>[fe("active",m)],ke("paused"))},abandon({claimId:o,actor:i,source:r,snapshot:s,last:u,phase:m}){return w({actor:i,last:u},{actor:"id",last:"digest"}),d({claimId:o,event:"writer.abandoned",subject:Ae(r,s),actor:i},c`${De} IN ('store.restore', 'writer.open') AND ${$e(u)}`,k=>[fe("paused",k),It(k)],ke(m))},reclaim({claimId:o,actor:i,destination:r,snapshot:s,last:u}){return w({actor:i,last:u},{actor:"id",last:"digest"}),d({claimId:o,event:"writer.reclaimed",subject:Ae(r,s),actor:i},c`${De} = 'writer.moved' AND ${$e(u)}`,m=>[fe("active",m)],ke("paused"))}};async function xn(o){w({claimId:o},{claimId:"uuid"});try{let i=await g(c`SELECT event, subject FROM audit WHERE claim_id = ${o}`);return i?{kind:"won",claimId:o,event:i.event,subject:i.subject}:{kind:"unknown",claimId:o}}catch{return{kind:"unknown",claimId:o}}}let In={list:o=>E(c`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${o} ORDER BY a.seq`),async verify({pageSize:o=500,count:i=null}={}){w({pageSize:o},{pageSize:"positive"}),i!==null&&w({count:i},{count:"positive"});let r=lr,s=0;for(;;){let u=i===null?o:Math.min(o,i-r.count),m=await E(c`SELECT * FROM audit WHERE seq > ${s} ORDER BY seq LIMIT ${u}`);for(let k of m){let S=await ur(r,k);if(S.reason)return{ok:!1,seq:k.seq,claimId:k.claim_id,reason:S.reason};r=S,s=k.seq}if(r.count===i)return{ok:!0,...r};if(m.length<u)return i!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:On,store:{auth:Te((o,i)=>E({sql:o,params:i})," AND expires_at > "+_.sql),tenants:A,principals:v,sites:M,tokens:I,grants:O,enrollments:C,policies:D,operations:L,approvals:F,challenges:Rn,passkeys:vn,writers:Dn,audit:In,resolve:xn}}}var xe=(e,t)=>hr(e,t).store;async function qt(e,{tenant:t,site:n,operationId:a}){try{let l=await e.operations.get(t,n,a);if(l?.required_action!==N.testChange)return{kind:"refused"};if(l.state==="completed")return{kind:"completed"};if(l.state!=="running")return{kind:"refused"};let{kind:p}=await e.operations.completeTest({claimId:Q(),tenant:t,site:n,operationId:a,runClaimId:l.run_claim});return p==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,a)).state==="completed"?"completed":p}}catch{return{kind:"unavailable"}}}var ie=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},T=(e,t)=>{if(!e)throw new ie(t)};function se(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function ae(e){T(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return T(se(t)===e,"malformed"),t}var Pt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),Ye=(e,t)=>e.length===t.length&&e.every((n,a)=>n===t[a]);function Ie(e,t,n){T(n<8&&t<e.length,"malformed");let a=e[t]>>5,l=e[t]&31,p=t+1,f=l;if(a===7)return T(l>=20&&l<=22,"malformed"),[[!1,!0,null][l-20],p];if(l>=24){T(l<=26,"malformed");let y=1<<l-24;T(p+y<=e.length,"malformed"),f=0;for(let d of e.subarray(p,p+y))f=f*256+d;T(f>=[24,256,65536][l-24],"malformed"),p+=y}if(a===0)return[f,p];if(a===1)return[-1-f,p];if(a===2||a===3){T(f<=e.length-p,"malformed");let y=e.subarray(p,p+f);return[a===2?y:zt(y),p+f]}T(a!==6,"malformed");let E=()=>{let[y,d]=Ie(e,p,n+1);return p=d,y};if(a===4){let y=[];for(let d=0;d<f;d++)y.push(E());return[y,p]}let g=new Map;for(let y=0;y<f;y++){let d=E();T(["string","number"].includes(typeof d)&&!g.has(d),"malformed"),g.set(d,E())}return[g,p]}function Bt(e){let[t,n]=Ie(e,0,0);return T(n===e.length,"malformed"),t}function zt(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new ie("malformed")}}function Xt(e,{type:t,challenge:n,origin:a}){let l=zt(e),p;try{p=JSON.parse(l)}catch{throw new ie("malformed")}T(p!==null&&typeof p=="object"&&!Array.isArray(p)&&JSON.stringify(p)===l.replaceAll("\\/","/"),"malformed"),T(p.type===t,"type"),T(typeof n=="string"&&n.length>0&&p.challenge===n,"challenge"),T(typeof a=="string"&&p.origin===a,"origin"),T((p.crossOrigin===void 0||p.crossOrigin===!1)&&p.topOrigin===void 0,"cross_origin")}async function Gt(e,t,n){T(e.length>=37,"malformed"),T(typeof t=="string"&&t.length>0&&Ye(e.subarray(0,32),await Pt(new TextEncoder().encode(t))),"rp_id");let a=e[32];T(a&1,"user_presence"),T(a&4,"user_verification");let l=!!(a&8),p=!!(a&16);T(l||!p,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);T(!!(a&64)===n,"malformed");let E={signCount:f,backupEligible:l,backupState:p},g=37;if(n){T(e.length>=55,"malformed");let y=e[53]*256+e[54];g=55+y,T(y>=1&&y<=1023&&g<e.length,"credential_id"),E.credentialId=e.subarray(55,g);let[,d]=Ie(e,g,0);E.publicKey=e.subarray(g,d),g=d}if(a&128){let[y,d]=Ie(e,g,0);T(y instanceof Map,"malformed"),g=d}return T(g===e.length,"malformed"),E}var Ke=2n**256n-2n**224n+2n**192n+2n**96n-1n,mr=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,Ut=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Er(e,t){return e<Ke&&t<Ke&&(t*t-e*e*e+3n*e-mr)%Ke===0n}async function Jt(e){let t=Bt(e);T(t instanceof Map,"public_key");let n=(g,y)=>{let d=t.get(g);return T(d instanceof Uint8Array&&(y===void 0||d.length===y),"public_key"),d},a=t.get(3);T(a===-7||a===-257,"algorithm");let l,p,f,E;if(a===-7){T(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let g=n(-2,32),y=n(-3,32);T(Er(Ut(g),Ut(y)),"public_key"),l="raw",p=Uint8Array.from([4,...g,...y]),f={name:"ECDSA",namedCurve:"P-256"}}else{let g=n(-1),y=n(-2);E=g.length,T(t.size===4&&t.get(1)===3&&g.length>=256&&g.length<=512&&g[0]>=(g.length===256?128:1)&&g.at(-1)%2===1&&Ye(y,[1,0,1]),"public_key"),l="jwk",p={kty:"RSA",n:se(g),e:se(y)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:a,signatureLength:E,key:await crypto.subtle.importKey(l,p,f,!1,["verify"])}}catch{throw new ie("public_key")}}function gr(e){let t=new Uint8Array(64);T(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let a of[32,64]){let l=e[n+1],p=e.subarray(n+2,n+2+l);T(e[n]===2&&l>=1&&l<=33&&p.length===l,"signature");let f=p[0]===0;T(p[0]<128&&(f?l>1&&p[1]>=128:l<=32),"signature");let E=f?p.subarray(1):p;t.set(E,a-E.length),n+=2+l}return T(n===e.length,"signature"),t}async function yr(e,t,n){let{algorithm:a,signatureLength:l,key:p}=await Jt(e),f;a===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},p,gr(t),n):(T(t.length===l,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",p,t,n)),T(f===!0,"signature")}async function Kt({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:a,origin:l,rpId:p}){Xt(ae(t),{type:"webauthn.create",challenge:a,origin:l});let f=Bt(ae(n));T(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let E=await Gt(f.get("authData"),p,!0);return T(Ye(E.credentialId,ae(e)),"credential_id"),await Jt(E.publicKey),{credentialId:e,publicKey:se(E.publicKey),signCount:E.signCount,backupEligible:E.backupEligible,backupState:E.backupState}}async function Yt({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:a,challenge:l,origin:p,rpId:f,passkey:E}){T(typeof E?.credentialId=="string"&&e===E.credentialId,"credential_id");let g=ae(t),y=ae(n);Xt(g,{type:"webauthn.get",challenge:l,origin:p});let{signCount:d,backupEligible:h,backupState:b}=await Gt(y,f,!1);T(h===E.backupEligible,"backup_flags");let A=new Uint8Array(y.length+32);return A.set(y),A.set(await Pt(g),y.length),await yr(ae(E.publicKey),ae(a),A),T(d>E.signCount||d===0&&E.signCount===0,"counter"),{signCount:d,backupState:b}}var br=Object.freeze(["register","confirm","refuse"]),kr=br.slice(1),Ze=()=>se(crypto.getRandomValues(new Uint8Array(32))),Vt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ce=async e=>Array.from(await Vt(e),t=>t.toString(16).padStart(2,"0")).join(""),Ce=/^[A-Za-z0-9_-]{43}$/,Zt=/^[A-Za-z0-9_-]{1,256}$/,Ar=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Ve(e,t,...n){return se(await Vt(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function wr(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var He=class extends Error{},z=(e,t)=>{if(!e)throw new He(t)},Le=e=>async t=>{try{return await e(t)}catch(n){return n instanceof He?{kind:"refused",reason:n.message}:n instanceof ie?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Qt({store:e,origin:t,rpId:n,accepts:a=[N.testChange]}){let l=new URL(t);if(l.origin!==t||l.hostname!==n||l.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function p(d){let h=await d;return h.kind==="unknown"&&(h=await e.resolve(h.claimId)),h.kind}async function f(d,h,b,A){let R=await p(d);if(R==="won")return null;if(R!=="refused")return{kind:R};let v=await e.challenges.retryAfter(h,b,A);return z(v!==null,"store"),{kind:"limited",retryAfter:v}}async function E(d,h){z(Zt.test(d)&&Zt.test(h),"input");let b=await e.enrollments.get(d,h);return z(b?.state==="active","enrollment"),z(wr(b.admin_origin,n),"admin_host"),b}async function g(d,h,b,A){z(kr.includes(A),"purpose"),z(Ar.test(b),"input");let R=await e.operations.get(d,h,b);return z(R&&a.includes(R.required_action),"operation"),R}let y=(d,h,b)=>Ve(d,h,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Le(async({tenant:d,site:h,link:b})=>{z(Ce.test(b),"input");let A=await E(d,h),R=Ze(),v=await ce(b),M=await Ve(R,"register",d,h,v),I=await f(e.challenges.issue({claimId:Q(),actor:"passkey-page",tenant:d,site:h,purpose:"register",digest:await ce(M),linkDigest:v,ttl:K.challenge}),d,h,{linkDigest:v});return I||{kind:"ok",nonce:R,adminOrigin:A.admin_origin,options:{challenge:M,rp:{id:n,name:"Pagefeather management at "+l.host},user:{id:Ze(),name:h,displayName:h},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:K.challenge}}}),finishRegistration:Le(async({tenant:d,site:h,link:b,nonce:A,credentialId:R,clientDataJSON:v,attestationObject:M})=>{z(Ce.test(b)&&Ce.test(A),"input"),await E(d,h);let I=await ce(b),q=await Ve(A,"register",d,h,I),O=await Kt({credentialId:R,clientDataJSON:v,attestationObject:M,challenge:q,origin:t,rpId:n}),C=Q(),D=await p(e.passkeys.register({claimId:C,tenant:d,site:h,linkDigest:I,challengeDigest:await ce(q),...O,ttl:K.registration}));return z(D!=="refused","store"),D!=="won"?{kind:D}:{kind:"ok",pendingId:C,shortCode:await Je(O.publicKey)}}),beginDecision:Le(async({tenant:d,site:h,operationId:b,purpose:A})=>{let R=await E(d,h),v=await g(d,h,b,A),M=await e.policies.get(d,h),I=Ze(),q=await y(I,A,v),O=await f(e.challenges.issue({claimId:Q(),actor:"passkey-page",tenant:d,site:h,purpose:A,digest:await ce(q),operationId:b,ttl:K.challenge}),d,h,{operationId:b});return O||{kind:"ok",nonce:I,options:{challenge:q,rpId:n,allowCredentials:[],userVerification:"required",timeout:K.challenge},change:{operationId:b,changeId:v.change_id,action:v.required_action,request:JSON.parse(v.request),digest:v.digest,created:v.created,expiresAt:v.expires_at,adminOrigin:R.admin_origin,onePersonConfirms:M?.self_confirm===1}}}),finishDecision:Le(async({tenant:d,site:h,operationId:b,purpose:A,nonce:R,credentialId:v,clientDataJSON:M,authenticatorData:I,signature:q})=>{z(Ce.test(R),"input");let O=await E(d,h),C=await g(d,h,b,A),D=await e.passkeys.get(d,h,v);z(D?.enabled===1,"passkey");let L=await y(R,A,C),F=A==="confirm"&&C.required_action===N.testChange&&["running","completed"].includes(C.state),{signCount:x,backupState:P}=await Yt({credentialId:v,clientDataJSON:M,authenticatorData:I,signature:q,challenge:L,origin:t,rpId:n,passkey:{credentialId:D.credential_id,publicKey:D.public_key,signCount:F?0:D.sign_count,backupEligible:D.backup_eligible===1}});if(F)z(await e.challenges.startedWith({tenant:d,site:h,operationId:b,challengeDigest:await ce(L),credentialId:v}),"store");else{A==="confirm"&&await e.operations.completeLeftTest({tenant:d,site:h});let ee=await p(e.challenges[A]({claimId:Q(),tenant:d,site:h,operationId:b,challengeDigest:await ce(L),credentialId:v,signCount:x,backupState:P}));if(z(ee!=="refused","store"),ee!=="won")return{kind:ee}}let Z="refused";return A==="confirm"&&(Z=(await qt(e,{tenant:d,site:h,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:C.change_id,state:Z,final:Z!=="running",adminOrigin:O.admin_origin}})})}var Sr={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},en=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ne=(e,t)=>en(Sr[e],{error:{kind:e,retryAfter:t}}),tn=()=>ne("unavailable"),Tr=16384;async function Nr(e){let t=e.body?.getReader(),n=[],a=0;for(;t;){let{done:f,value:E}=await t.read();if(f)break;if(a+=E.length,a>Tr)return t.cancel().catch(()=>{}),null;n.push(E)}let l=new Uint8Array(a),p=0;for(let f of n)l.set(f,p),p+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(l)}var Me=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(a,{flow:l,params:{tenant:p,site:f}}){if(a.method!=="POST")return ne("method_not_allowed");if(a.headers.has("authorization")||new URL(a.url).search)return ne("invalid_request");if(a.headers.get("sec-fetch-site")!=="same-origin"||a.headers.get("origin")!==l.origin)return ne("wrong_origin");if(a.headers.get("content-type")!=="application/json")return ne("unsupported_media_type");let E;try{let h=await Nr(a);if(h===null)return ne("too_large");if(E=JSON.parse(h),JSON.stringify(E)!==h||Object.keys(E).sort().join()!==[...n].sort().join()||!Object.values(E).every(b=>typeof b=="string"))return ne("invalid_request")}catch{return ne("invalid_request")}let g=await l[t]({...E,tenant:p,site:f});if(g.kind!=="ok")return ne(g.kind,g.retryAfter);let{kind:y,...d}=g;return en(200,d)}}),nn=Object.freeze([Me("registration/begin","beginRegistration",["link"]),Me("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Me("decision/begin","beginDecision",["operationId","purpose"]),Me("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var _r=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),Qe="text/javascript; charset=utf-8",$r=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",Tt]],["/assets/pages/ui.js",[Qe,Nt]],["/assets/pages/register.js",[Qe,_t]],["/assets/pages/confirm.js",[Qe,$t]]]),Rr={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},de=e=>String(e).replace(/[&<>"']/g,t=>Rr[t]);function on({title:e,module:t,data:n,main:a}){let l=Object.entries(n).map(([p,f])=>" data-"+p+'="'+de(f)+'"');return`<!doctype html>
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
`}var an=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",sn=(e,t)=>`<dt>Tenant</dt><dd class="stored">${de(e)}</dd>
<dt>Site</dt><dd class="stored">${de(t)}</dd>`,vr=(e,t,n)=>on({title:"Register a passkey",module:"register.js",data:{api:an(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${de(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${sn(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),Dr=(e,t,n)=>on({title:"Confirm a change",module:"confirm.js",data:{api:an(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${sn(e,t)}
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
</section>`}),We="([A-Za-z0-9_-]{1,256})",Or="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",xr=new RegExp("^/changes/"+We+"/"+We+"/"+Or+"$"),Ir=nn.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",We).replace("{site}",We)+"$")})),cn=(e,t)=>new Response(t,{headers:{..._r,"content-type":e}}),rn=e=>cn("text/html; charset=utf-8",e);function dn({flow:e,ready:t=async()=>{}}){return async n=>{let a=new URL(n.url).pathname;for(let{route:f,pattern:E}of Ir){let g=E.exec(a);if(g){try{await t()}catch{return tn()}return await f.handle(n,{flow:e,params:{tenant:g[1],site:g[2]}})}}if(n.method!=="GET")return null;let l=$r.get(a);if(l)return cn(...l);let p=vt.exec(a);return p?rn(vr(e,p[1],p[2])):(p=xr.exec(a),p?rn(Dr(p[1],p[2],p[3])):null)}}var be=Object.freeze([Ee]),je=1024,Cr=36e5,Y=(e,t)=>[e,{error:{kind:t}}];async function Lr(e){let t=e.body?.getReader(),n=new Uint8Array(je),a=0;for(;t;){let{done:l,value:p}=await t.read();if(l)break;if(a+p.length>je)return t.cancel().catch(()=>{}),null;n.set(p,a),a+=p.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,a))}async function ln(e,t){if(new URL(e.url).search)return Y(400,"invalid_query");let n;try{n=await Lr(e)}catch{return Y(400,"invalid_request")}return n===null?Y(413,"too_large"):t.includes(n)?null:Y(400,"invalid_request")}async function Mr(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),a=>a.toString(16).padStart(2,"0")).join("")}async function un(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var et=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function pn(e,{tenant:t,site:n,caller:a,request:l}){if(l.headers.get("content-type")!=="application/json")return Y(415,"unsupported_media_type");let p=await ln(l,be);if(p)return p;let f=l.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return Y(400,"invalid_idempotency_key");let E=await e.enrollments.get(t,n),g=await e.policies.get(t,n),y=await un(e,e.operations.submit({claimId:Q(),tenant:t,site:n,key:f,request:be[0],action:N.testChange,requesterDigest:a.digest,ttl:Cr,changeId:await Mr(a.principal,f),enrollmentRevision:E?.revision??1,policyRevision:g?.revision??1}));if(y.kind==="won")return[201,{operationId:y.claimId,state:"queued"}];if(y.kind==="existing")return[200,{operationId:y.operation.id,state:y.operation.state}];if(y.kind==="limited")return[...Y(429,"limited"),{"retry-after":String(Math.ceil(y.retryAfter/1e3))}];let d={conflict:409,refused:409,unsupported:409}[y.kind];return d?Y(d,y.kind):Y(503,"store_unavailable")}async function fn(e,{tenant:t,site:n,id:a,caller:l,request:p}){let f=await ln(p,[""]);if(f)return f;let E=await e.operations.get(t,n,a);if(!et(E,l))return Y(404,"not_found");let g=[200,{operationId:a,state:"cancelled"}];if(E.state==="cancelled")return g;let{kind:y}=await un(e,e.operations.cancel({claimId:Q(),tenant:t,site:n,operationId:a,requesterDigest:l.digest}));return y==="won"?g:y==="refused"?Y(409,"refused"):Y(503,"store_unavailable")}var En=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead}],Hr={operationId:{type:"string"},state:{type:"string"}},hn={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+je+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},tt=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Hr}}}}),Wr=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+be.join(" or "),enum:be.map(e=>JSON.parse(e))}}}},responses:{...hn,200:tt("The operation of an earlier request with this key"),201:tt("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...hn,200:tt("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function jr({writes:e=!1}={}){let t={};for(let n of En){let a=[...n.path.matchAll(/\{(\w+)\}/g)].map(l=>({name:l[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&a.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:a,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:a,...l}of e?Wr:[]){let p=[...n.matchAll(/\{(\w+)\}/g)].map(f=>({name:f[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...p,...a],security:[{bearer:[]}],...l}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function mn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?ge(JSON.parse(e.result)):null),n}function j(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function gn({auth:e,operations:t,siteStatus:n,writeStore:a,origin:l,ready:p=async()=>{}}){let f=a&&l?.rpId?dn({flow:Qt({store:a,origin:l.origin,rpId:l.rpId}),ready:p}):void 0,E=async(d,h,b,A)=>{let R=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(d.headers.get("authorization")??"")?.[1];return St(e,R,{tenant:h,site:b,action:A})},g=async(...d)=>{try{await p()}catch{return{allowed:!1,kind:"store_unavailable"}}return E(...d)},y=({kind:d})=>j({unauthenticated:401,forbidden:403,store_unavailable:503}[d]??503,{error:{kind:d}});return async d=>{let h=await f?.(d);if(h)return h;let b=new URL(d.url).pathname;if(d.method==="GET"&&b==="/api/v1/health")return j(200,{version:"1",status:"ok"});if(d.method==="GET"&&b==="/api/v1/openapi.json")return j(200,jr({writes:!!a}));let A=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(b);if(d.method==="GET"&&A){let[,D,L]=A,F=En.find(P=>P.path.endsWith("/status")),x=await g(d,D,L,F.action);if(!x.allowed)return y(x);if(new URL(d.url).search||d.body)return j(400,{error:{kind:"invalid_query"}});if(!n)return j(503,{error:{kind:"unavailable"}});try{let P=await n(D,L,{signal:d.signal,principal:x.principal,digest:x.digest});return P.kind==="not_found"?j(404,{error:{kind:"not_found"}}):P.kind!=="status"?j(503,{error:{kind:P.kind}}):j(200,P)}catch{return j(503,{error:{kind:"unavailable"}})}}let R=a&&d.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(b);if(R){let[,D,L,F]=R,x=await g(d,D,L,N.testChange);if(!x.allowed)return y(x);try{return j(...await(F?fn:pn)(a,{tenant:D,site:L,id:F,caller:x,request:d}))}catch{return j(503,{error:{kind:"store_unavailable"}})}}let v=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(b);if(d.method!=="GET"||!v)return j(404,{error:{kind:"not_found"}});let[,M,I,q]=v,O=await g(d,M,I,N.operationsRead),C=a&&q&&O.kind==="forbidden"?await E(d,M,I,N.testChange):O;if(!C.allowed)return y(C);try{if(q){let x=await t.get(M,I,q);return x&&(O.allowed||et(x,C))?j(200,mn(x,!0)):j(404,{error:{kind:"not_found"}})}let D=new URL(d.url).searchParams,L=D.get("limit");if([...D.keys()].some(x=>!["limit","cursor"].includes(x))||L!==null&&!/^[0-9]{1,3}$/.test(L))return j(400,{error:{kind:"invalid_query"}});let F;try{F=await t.historyPage(M,I,{limit:L===null?50:Number(L),cursor:D.get("cursor")})}catch(x){if(["Invalid limit","Invalid cursor"].includes(x.message))return j(400,{error:{kind:"invalid_query"}});throw x}return j(200,{operations:F.operations.map(x=>mn(x)),nextCursor:F.nextCursor})}catch{return j(503,{error:{kind:"store_unavailable"}})}}}var pe=2,Fr="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",qr=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Ur=`SELECT type, name, tbl_name, trim(replace(replace(replace(${qr}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Pr(e){let{rows:t}=await e.read({sql:Ur+" ORDER BY type, name",params:[]});if(!t.length)throw new J("unavailable");let n=t.map(l=>[l.type,l.name,l.tbl_name,l.sql]),a=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(a),l=>l.toString(16).padStart(2,"0")).join("")}async function yn(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Fe(e){if(await Pr(e)!==Fr)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+pe)}async function Br(e){if(await yn(e)!==pe)throw new Error("unsupported_schema");await Fe(e)}async function nt(e,{storeId:t,generation:n}){if(!await Ft(e,{storeId:t,generation:n}))throw new Error("wrong_store")}async function bn(e,t){await Br(e),await nt(e,t)}var zr="private, no-store, no-cache, max-age=0",Xr={"cache-control":zr,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Gr={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},Jr="max-age=31536000",kn="PF_MANAGEMENT_WRITES",Kr="test-change",An=e=>e===Kr;var Yr=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function wn(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Yr.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function Sn(e,t=!1){let n=new Headers(e.headers);for(let[a,l]of Object.entries(Xr))n.set(a,l);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",Jr);for(let[a,l]of Object.entries(Gr))n.has(a)||n.set(a,l);return new Response(e.body,{status:e.status,headers:n})}function rt(e,t,n){return Sn(Response.json({error:{kind:t}},{status:e}),n)}function Tn({origin:e,handler:t,accepts:n=()=>!0}){let a=e?.origin.startsWith("http:");return async l=>{if(!e)return rt(503,"origin_not_configured");let p=null;try{p=new URL(l.url).origin}catch{}if(p!==e.origin||!n(l))return rt(421,"wrong_origin",a);try{return Sn(await t(l),a)}catch{return rt(503,"unavailable",a)}}}var Nn="127.0.0.1";function Vr(e,t){let n=wn(e??new URL("http://"+Nn+":"+t).origin,{localPort:t});if(!n)throw new Error("Invalid PF_MANAGEMENT_ORIGIN: use http://127.0.0.1 or http://localhost with the listening port");return n}function Qr({origin:e,auth:t,operations:n,siteStatus:a,writeStore:l,ready:p}){return Tn({origin:e,handler:gn({auth:t,operations:n,siteStatus:a,writeStore:l,origin:e,ready:p}),accepts:f=>f.headers.get("host")===e?.host})}function _n(e){let t=e("PF_MANAGEMENT_STORE_ID"),n=e("PF_MANAGEMENT_GENERATION");if(!t||!/^[1-9][0-9]{0,14}$/.test(n??""))throw new Error("The service and its write routes need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION: the store and the generation of the database, readable by the service");return{storeId:t,generation:Number(n)}}function ei(e,t=n=>Deno.env.get(n)){let n;try{n=t(kn)}catch{return}if(An(n))return xe(he(e),_n(t))}async function $n(){let e=Deno.env.get("PF_MANAGEMENT_SQLITE");if(!e)throw new Error("Set PF_MANAGEMENT_SQLITE to the initialized database path");let t=kt(e);try{let h=t.db.prepare("SELECT version FROM schema_version LIMIT 2").all();if(h.length!==1||h[0].version!==pe)throw new Error("Unexpected version marker");await Fe(he(t.db))}catch(h){throw t.close(),new Error("Unsupported management schema. Expected version "+pe+". For a version 1 store, stop the service, make a backup, then run management/migrate.mjs",{cause:h})}let n=Number(Deno.env.get("PF_MANAGEMENT_PORT")??"8080");if(!Number.isInteger(n)||n<1||n>65535)throw new Error("Invalid port");let a=Vr(Deno.env.get("PF_MANAGEMENT_ORIGIN"),n),l=Deno.env.get("PF_MANAGEMENT_STATUS_CONFIG"),p;if(l){let h=JSON.parse(await Zr(l,"utf8")),b=Object.fromEntries(h.sites.map(A=>[A.tokenEnv,Deno.env.get(A.tokenEnv)]));p=await gt({...h,environment:b})}let f=h=>{try{return Deno.env.get(h)}catch{return}},E;try{E=_n(f)}catch(h){throw t.close(),h}try{await bn(he(t.db),E)}catch(h){throw t.close(),new Error("The store is not the one of PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION",{cause:h})}let g=At(t.db),y=ei(t.db),d=()=>nt(he(t.db),E);return Deno.serve({hostname:Nn,port:n},Qr({origin:a,auth:t,operations:g,siteStatus:p,writeStore:y,ready:d}))}await $n();
