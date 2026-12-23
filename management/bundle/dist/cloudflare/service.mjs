var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),Se=Object.freeze([N.packagesWrite,N.testChange]),fe=Object.freeze([N.write,N.restore,N.remove,N.deleteData]),he=JSON.stringify({command:"test-change"}),Bn=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData]]);function ht(e){try{return Bn.get(JSON.parse(e)?.command)??null}catch{return null}}var zn=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function ge(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:zn.has(e.error?.kind)?e.error.kind:"execution"}),t}async function gt(e,t,n,c){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let l=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),u=Array.from(new Uint8Array(l),f=>f.toString(16).padStart(2,"0")).join("");return await Et(e,u,n,c)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Et(e,t,{tenant:n,site:c,action:l},u){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(u??Date.now()))return{allowed:!1,kind:"unauthenticated"};let E=m=>typeof m=="string"&&m.length>0;return!E(f.tenant)||!E(f.principal)||!Array.isArray(f.grants)||f.grants.some(m=>!m||typeof m!="object"||!E(m.action)||!(m.site===null||E(m.site)))?{allowed:!1,kind:"store_unavailable"}:!E(n)||f.tenant!==n||!E(l)||!(c===null||E(c))||!f.grants.some(m=>m.action===l&&m.site===c)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}var mt=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,yt=String.raw`export const TEXT_LIMIT = 200;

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
`,bt=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,kt=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var At="([A-Za-z0-9_-]{1,256})";var wt=new RegExp("^/passkeys/register/"+At+"/"+At+"$");function St(e,t,{limit:n=50,cursor:c=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let l=null;if(c!==null){if(typeof c!="string"||c.length>256||!/^[A-Za-z0-9_-]+$/.test(c))throw new Error("Invalid cursor");try{l=JSON.parse(atob(c.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(l)||l.length!==2||!Number.isSafeInteger(l[0])||typeof l[1]!="string"||!/^[a-f0-9-]{36}$/.test(l[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(l?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...l?[l[0],l[0],l[1]]:[],n+1],page(u){let f=u.slice(0,n),E=f.at(-1);return{operations:f,nextCursor:u.length<=n?null:btoa(JSON.stringify([E.created,E.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function Tt(e,t=""){return{async lookup(n){let c=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(c.length!==1)return null;let l=c[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(l,f)))throw new Error("Invalid token row");let u=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[l.tenant,l.principal]);return{tenant:l.tenant,principal:l.principal,expiresAt:l.expires_at,revokedAt:l.revoked_at,grants:u}}}}var ie=Object.freeze({any:"any",testChange:"test-change"}),W=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function qe(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new W("unavailable",{cause:new Error("Invalid statement")});return e}var Nt=new WeakSet;function s(e,...t){let n=e[0],c=[];t.forEach((u,f)=>{if(u!==null&&typeof u=="object"){if(!Nt.has(u))throw new Error("Invalid SQL value");n+=u.sql,c.push(...u.params)}else n+="?",c.push(u);n+=e[f+1]});let l=Object.freeze({sql:n,params:Object.freeze(c)});return Nt.add(l),l}var _=s`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,Xn=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function Jn(e){let t=qe(e).sql.replace(Xn," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new W("unavailable",{cause:new Error("This statement is not a read")});return e}function Ue(e,t){return Object.freeze({work:e.work,read:async n=>e.read(Jn(n)),atomic:async n=>{if(t!==!0)throw new W("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var _t=e=>Ue(e,!1),$t=e=>/constraint/i.test(e)?"unavailable":"unknown";var G=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Gn=5,Kn=20,Yn=60,Vn=5,Zn=15,Rt=36e5,Qn=10,er=864e5,tr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),Lt=Object.values(N),nr=[N.operationsRead,N.siteRead,N.preflight,N.approve],rr=Lt.filter(e=>!nr.includes(e)),ir=["completed","refused","failed","partial"],ar={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:tr,action:e=>Lt.includes(e),writeAction:e=>rr.includes(e),outcome:e=>ir.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function A(e,t){for(let[n,c]of Object.entries(t))if(!ar[c](e?.[n]))throw new Error("Invalid store input: "+n)}function ue(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return s`${_} + ${e}`}async function Re(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function ze(e){return(await Re(e)).slice(0,16).match(/.{4}/g).join("-")}var Mt=e=>Re(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),or=(e,t)=>Re(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),sr=Object.freeze({count:0,last:null,full:null});async function cr({count:e,last:t,full:n},c){return c.previous!==t?{reason:"previous"}:c.digest!==await Mt(c)?{reason:"digest"}:{count:e+1,last:c.digest,full:await or(n,c)}}var Be=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),Ht=e=>s([`(${e.map(t=>`'${t}'`).join(", ")})`]),$e=s`(SELECT event FROM audit WHERE event IN ${Ht(Object.keys(Be))} ORDER BY seq DESC LIMIT 1)`,Dt=s`COALESCE(${$e}, 'none') NOT IN ${Ht(Object.keys(Be).filter(e=>Be[e]))}`,vt=s`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,Ot=e=>({optional:s`UPDATE tokens SET revoked_at = ${_} WHERE revoked_at IS NULL AND ${e}`}),Te=e=>s`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,Z=()=>crypto.randomUUID(),V=(...e)=>e.reduce((t,n)=>s`${t} AND ${n}`),Ee=({token:e,tenant:t,principal:n,site:c,action:l})=>s`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${_} AND g.site = ${c} AND g.action = ${l})`,xt=e=>s`(SELECT principal FROM tokens WHERE digest = ${e})`,Pe=Ee({token:s`o.requester_token`,tenant:s`o.tenant`,principal:s`o.principal`,site:s`o.site`,action:s`o.required_action`}),dr=s`(${Se[0]}, ${Se[1]})`,It=s`o.required_action IN (${fe[0]}, ${fe[1]},
  ${fe[2]}, ${fe[3]})`,lr=s`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Ne=s`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${dr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,_e=s`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${_}`,Ct=s`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Wt(e,{storeId:t,generation:n}){let c=await Xe(e,{storeId:t,generation:n}).writers.get();return c?.store_id===t&&c.generation===n}function ur(e,{storeId:t,generation:n}){A({storeId:t,generation:n},{storeId:"id",generation:"positive"});let c=s`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:l}=e,u=(a,i)=>l===ie.any||l===ie.testChange&&a===N.testChange&&i===he,f=l===ie.any?s`1 = 1`:l===ie.testChange?s`o.required_action = ${N.testChange} AND o.request = ${he}`:s`1 = 0`,E=async a=>(await e.read(a)).rows,m=async a=>(await E(a))[0]??null;async function y({claimId:a,event:i,tenant:r=null,site:o=null,subject:p,actor:g},k,w,$){A({claimId:a},{claimId:"uuid"}),typeof g=="string"?(A({actor:g},{actor:"id"}),g="operator:"+g):g=g.kind+":"+g.name;let x=await Mt({claim_id:a,event:i,tenant:r,site:o,subject:p,actor:g}),H=s`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${a})`,C=[s`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${a}, ${r}, ${o}, ${i}, ${p}, ${g}, ${_}, ${x},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${$} AND ${k}`,s`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${H}`];for(let q of w(H,a)){if(q.optional){C.push(q.optional);continue}C.push(q,s`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${H}`)}let Q;try{Q=await e.atomic(C)}catch(q){if(!(q instanceof W)||q.kind!=="unavailable")return{kind:"unknown",claimId:a};try{return{kind:(await m(s`SELECT digest FROM audit WHERE claim_id = ${a}`))?.digest===x?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:a}}}let X=Array.isArray(Q)&&Q.length===C.length?Q[0]?.changes:null;return X===1?{kind:"won",claimId:a}:X===0?{kind:"refused"}:{kind:"unknown",claimId:a}}async function d(a,i,r,o=c){let p=await y(a,i,r,o);return p.kind==="stored"?{kind:"unknown",claimId:a.claimId}:p}let h={tenant:"id",site:"id"},b=(a,i,r,o)=>s`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${i} AND ${o})`,T={add({claimId:a,actor:i,tenant:r}){return A({actor:i,tenant:r},{actor:"id",tenant:"id"}),d({claimId:a,event:"tenant.add",tenant:r,subject:r,actor:i},s`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,o=>[s`INSERT INTO tenants (id) SELECT ${r} WHERE ${o}`])},list:()=>E(s`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${_}) AS tokens
      FROM tenants t ORDER BY t.id`)},R=a=>s`EXISTS (SELECT 1 FROM tenants WHERE id = ${a})`,D={add({claimId:a,actor:i,tenant:r,principal:o}){return A({actor:i,tenant:r,principal:o},{actor:"id",tenant:"id",principal:"id"}),d({claimId:a,event:"principal.add",tenant:r,subject:o,actor:i},s`${R(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${o})`,p=>[s`INSERT INTO principals (tenant, id) SELECT ${r}, ${o} WHERE ${p}`])}},j={add({claimId:a,actor:i,tenant:r,site:o}){return A({actor:i,tenant:r,site:o},{actor:"id",...h}),d({claimId:a,event:"site.add",tenant:r,site:o,subject:o,actor:i},s`${R(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${o})`,p=>[s`INSERT INTO sites (tenant, id) SELECT ${r}, ${o} WHERE ${p}`])},list:a=>E(s`SELECT tenant, id FROM sites WHERE tenant = ${a} ORDER BY id`)},M={issue({claimId:a,actor:i,tenant:r,principal:o,digest:p,ttl:g}){A({actor:i,tenant:r,principal:o,digest:p},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let k=ue(g,G.token);return d({claimId:a,event:"token.issue",tenant:r,subject:p,actor:i},s`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${o})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${p})`,w=>[s`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${p}, ${r}, ${o}, ${k} WHERE ${w}`])},revoke({claimId:a,actor:i,tenant:r,digest:o}){return A({actor:i,tenant:r,digest:o},{actor:"id",tenant:"id",digest:"digest"}),d({claimId:a,event:"token.revoke",tenant:r,subject:o,actor:i},s`EXISTS (SELECT 1 FROM tokens WHERE digest = ${o} AND tenant = ${r} AND revoked_at IS NULL)`,p=>[s`UPDATE tokens SET revoked_at = ${_} WHERE digest = ${o} AND ${p}`])},list:a=>E(s`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${a} ORDER BY t.principal, t.digest`)};function F({actor:a,tenant:i,principal:r,site:o,action:p}){return A({actor:a,tenant:i,principal:r,action:p},{actor:"id",tenant:"id",principal:"id",action:"action"}),o!==null&&A({site:o},{site:"id"}),{subject:JSON.stringify([r,o,p]),match:s`tenant = ${i} AND principal = ${r} AND site IS ${o} AND action = ${p}`}}let P={list:(a,i)=>E(s`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${a} AND site IS ${i} ORDER BY principal, action`),add(a){let{claimId:i,actor:r,tenant:o,principal:p,site:g,action:k}=a,{subject:w,match:$}=F(a);return d({claimId:i,event:"grant.add",tenant:o,site:g,subject:w,actor:r},s`EXISTS (SELECT 1 FROM principals WHERE tenant = ${o} AND id = ${p})
          AND (${g} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${o} AND id = ${g}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${$})`,x=>[s`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${o}, ${p}, ${g}, ${k} WHERE ${x}`])},remove(a){let{claimId:i,actor:r,tenant:o,site:p}=a,{subject:g,match:k}=F(a);return d({claimId:i,event:"grant.remove",tenant:o,site:p,subject:g,actor:r},s`EXISTS (SELECT 1 FROM grants WHERE ${k})`,w=>[s`DELETE FROM grants WHERE ${k} AND ${w}`])}},B={get:(a,i)=>m(s`SELECT * FROM enrollments WHERE tenant = ${a} AND site = ${i}`),set({claimId:a,actor:i,tenant:r,site:o,adminOrigin:p,state:g,expectedRevision:k,resume:w=!1}){if(A({actor:i,tenant:r,site:o,adminOrigin:p,expectedRevision:k},{actor:"id",...h,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(g)||w&&g!=="active")throw new Error("Invalid store input: state");return d({claimId:a,event:"enrollment."+(w?"resumed":g),tenant:r,site:o,subject:p,actor:i},V(s`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${o})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${o}), 0) = ${k}`,...w?[s`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${o}
            AND state = 'suspended' AND admin_origin = ${p})`]:[]),$=>[s`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${o}, ${p}, 1, ${g} WHERE ${$}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},O={get:(a,i)=>m(s`SELECT * FROM policies WHERE tenant = ${a} AND site = ${i}`),set({claimId:a,actor:i,tenant:r,site:o,selfConfirm:p,expectedRevision:g}){return A({actor:i,tenant:r,site:o,selfConfirm:p,expectedRevision:g},{actor:"id",...h,selfConfirm:"flag",expectedRevision:"count"}),d({claimId:a,event:"policy.set",tenant:r,site:o,subject:"self_confirm="+p,actor:i},s`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${o})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${o}), 0) = ${g}`,k=>[s`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${o}, 1, ${Number(p)} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},I={get:(a,i,r)=>m(s`SELECT * FROM operations WHERE tenant = ${a} AND site = ${i} AND id = ${r}`),async historyPage(a,i,r){let o=St(a,i,r);return o.page(await E(o))},async submit({claimId:a,tenant:i,site:r,key:o,request:p,action:g,requesterDigest:k,ttl:w,changeId:$=null,enrollmentRevision:x=null,policyRevision:H=null}){A({tenant:i,site:r,key:o,request:p,action:g,requesterDigest:k},{...h,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let C=Se.includes(g);if(ht(p)!==(C?null:g))throw new Error("Invalid store input: action");if(C)A({changeId:$,enrollmentRevision:x,policyRevision:H},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if($!==null||x!==null||H!==null)throw new Error("Invalid store input: changeId");let Q=ue(w,G.operation);if(!u(g,p))return{kind:"unsupported"};let X=await Re(JSON.stringify([r,p])),q=xt(k),te=Ee({token:k,tenant:i,principal:q,site:r,action:g}),je=[te,s`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND principal = ${q} AND key = ${o})`];C&&je.push(s`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND site = ${r} AND change_id = ${$})`,s`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${r}
            AND state = 'active' AND revision = ${x})`,s`EXISTS (SELECT 1 FROM policies WHERE tenant = ${i} AND site = ${r} AND revision = ${H})`);let ct=s`tenant = ${i} AND state = 'queued' AND expires_at > ${_}`,dt=s`tenant = ${i} AND created > ${_} - ${Rt}`,lt=s`principal = ${q}`,ut=s`expires_at - ${_}`,pt=s`created + ${Rt} - ${_}`,ft=[[ct,ut,Kn],[dt,pt,Yn],[V(ct,lt),ut,Vn],[V(dt,lt),pt,Zn]],jn=V(...ft.map(([J,,Ae])=>s`(SELECT count(*) FROM operations WHERE ${J}) < ${Ae}`)),[Fn,qn,Un,Pn]=ft.map(([J,Ae,we])=>s`coalesce((SELECT ${Ae} FROM operations WHERE ${J} ORDER BY 1 DESC LIMIT 1 OFFSET ${we-1}), 0)`);await I.completeLeftTest({tenant:i,site:r});let le=await y({claimId:a,event:"operation.submit",tenant:i,site:r,subject:a,actor:{kind:"token",name:k}},V(...je,jn),J=>[s`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${a}, ${i}, ${q}, ${r}, ${o}, ${X}, 'queued', ${_}, ${_},
          ${p}, ${g}, ${k}, ${Q}, ${$}, ${x}, ${H}
        WHERE ${J}`],c);if(!["refused","stored"].includes(le.kind))return le;let Fe=le.kind==="stored"?{kind:"unknown",claimId:a}:le;try{let J=await m(s`SELECT * FROM operations WHERE tenant = ${i} AND principal = ${q}
          AND key = ${o} AND ${te}`);if(!J){let we=le.kind==="refused"&&await m(s`SELECT max(${Fn}, ${qn}, ${Un}, ${Pn}) AS wait WHERE ${V(...je)}`);return we?.wait>0?{kind:"limited",retryAfter:we.wait}:Fe}return J.digest===X&&J.required_action===g&&J.requester_token===k&&J.change_id===$?{kind:"existing",operation:J}:{kind:"conflict"}}catch{return Fe===le?{kind:"unavailable"}:Fe}},cancel({claimId:a,tenant:i,site:r,operationId:o,requesterDigest:p}){A({tenant:i,site:r,operationId:o,requesterDigest:p},{...h,operationId:"uuid",requesterDigest:"digest"});let g=Ee({token:p,tenant:i,principal:s`o.principal`,site:r,action:s`o.required_action`});return d({claimId:a,event:"operation.cancel",tenant:i,site:r,subject:o,actor:{kind:"token",name:p}},b(i,r,o,s`o.state = 'queued' AND ${g}`),k=>[s`UPDATE operations SET state = 'cancelled', updated = ${_} WHERE id = ${o} AND ${k}`])},expire({claimId:a,actor:i,tenant:r,site:o,operationId:p}){return A({actor:i,tenant:r,site:o,operationId:p},{actor:"id",...h,operationId:"uuid"}),d({claimId:a,event:"operation.expire",tenant:r,site:o,subject:p,actor:i},b(r,o,p,s`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${_})`),g=>[s`UPDATE operations SET state = 'expired', updated = ${_} WHERE id = ${p} AND ${g}`])},claim({claimId:a,tenant:i,site:r,operationId:o,approvalId:p,configRevision:g}){A({tenant:i,site:r,operationId:o,approvalId:p,configRevision:g},{...h,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let k=Ee({token:s`a.approver_token`,tenant:s`a.tenant`,principal:s`a.approver`,site:s`a.site`,action:N.approve});return d({claimId:a,event:"operation.claim",tenant:i,site:r,subject:o,actor:{kind:"approval",name:p}},b(i,r,o,V(f,It,_e,Pe,Ne,Ct,s`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${p} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${_}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${g}
          AND ${k})`)),w=>[s`UPDATE approvals SET consumed_at = ${_}, consumed_claim = ${a}
          WHERE id = ${p} AND consumed_at IS NULL AND ${w}`,s`UPDATE operations SET state = 'running', run_claim = ${a}, updated = ${_}
          WHERE id = ${o} AND state = 'queued' AND ${w}`])},finish({claimId:a,actor:i,tenant:r,site:o,operationId:p,runClaimId:g,state:k,result:w}){return A({actor:i,tenant:r,site:o,operationId:p,runClaimId:g},{actor:"id",...h,operationId:"uuid",runClaimId:"uuid"}),k!=="unknown"&&A({state:k},{state:"outcome"}),d({claimId:a,event:"operation."+k,tenant:r,site:o,subject:p,actor:i},b(r,o,p,s`o.state = 'running' AND o.run_claim = ${g}`),$=>[s`UPDATE operations SET state = ${k}, result = ${JSON.stringify(ge(w))}, updated = ${_}
          WHERE id = ${p} AND state = 'running' AND ${$}`])},completeTest({claimId:a,tenant:i,site:r,operationId:o,runClaimId:p}){return A({tenant:i,site:r,operationId:o,runClaimId:p},{...h,operationId:"uuid",runClaimId:"uuid"}),d({claimId:a,event:"operation.completed",tenant:i,site:r,subject:o,actor:{kind:"service",name:"test-change"}},b(i,r,o,s`o.state = 'running' AND o.run_claim = ${p}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),g=>[s`UPDATE operations SET state = 'completed', result = ${JSON.stringify(ge({code:0,ok:!0}))},
        updated = ${_} WHERE id = ${o} AND state = 'running' AND ${g}`])},async completeLeftTest({tenant:a,site:i}){A({tenant:a,site:i},h);try{let r=await m(s`SELECT id, run_claim FROM operations WHERE tenant = ${a} AND site = ${i}
          AND state = 'running' AND required_action = ${N.testChange}`);return r?await I.completeTest({claimId:Z(),tenant:a,site:i,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:a,actor:i,tenant:r,site:o,operationId:p}){return A({actor:i,tenant:r,site:o,operationId:p},{actor:"id",...h,operationId:"uuid"}),d({claimId:a,event:"operation.recover",tenant:r,site:o,subject:p,actor:i},b(r,o,p,s`o.state = 'running'`),g=>[s`UPDATE operations SET state = 'unknown', updated = ${_}
          WHERE id = ${p} AND state = 'running' AND ${g}`])},settle({claimId:a,actor:i,tenant:r,site:o,operationId:p,state:g}){return A({actor:i,tenant:r,site:o,operationId:p,state:g},{actor:"id",...h,operationId:"uuid",state:"outcome"}),d({claimId:a,event:"operation.settle",tenant:r,site:o,subject:p,actor:i},b(r,o,p,s`o.state = 'unknown'`),k=>[s`UPDATE operations SET state = ${g}, updated = ${_}
          WHERE id = ${p} AND state = 'unknown' AND ${k}`])}},z={issue({claimId:a,tenant:i,site:r,operationId:o,approverDigest:p,configRevision:g,ttl:k}){A({tenant:i,site:r,operationId:o,approverDigest:p,configRevision:g},{...h,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let w=ue(k,G.approval),$=xt(p);return d({claimId:a,event:"approval.issue",tenant:i,site:r,subject:o,actor:{kind:"token",name:p}},b(i,r,o,V(f,_e,It,Pe,Ne,Ee({token:p,tenant:i,principal:$,site:r,action:N.approve}),s`${$} <> o.principal`)),x=>[s`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${a}, ${$}, o.principal, o.tenant, o.site, o.id, ${w},
            o.digest, ${g}, o.required_action, o.requester_token, ${p}
          FROM operations o WHERE o.id = ${o} AND ${x}`])}},v=(a,i,r)=>s`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${a} AND e.site = ${i} AND e.state = 'active' AND e.revision = ${r})`,Y=(a,i,r)=>s`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${a} AND l.site = ${i} AND l.used_claim IS NULL
      AND l.expires_at > ${_} AND ${v(a,i,s`l.enrollment_revision`)})`,de=(a,i,r)=>s`UPDATE challenges SET used_claim = ${i}
    WHERE digest = ${a} AND used_claim IS NULL AND ${r}`;function re(a,i){let{claimId:r,tenant:o,site:p,operationId:g,challengeDigest:k,credentialId:w,signCount:$,backupState:x}=i;A({tenant:o,site:p,operationId:g,challengeDigest:k,credentialId:w,signCount:$,backupState:x},{...h,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let H=a==="confirm",C=s`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${w} AND k.enabled = 1
      AND (${$} > k.sign_count OR (${$} = 0 AND k.sign_count = 0)))`,Q=s`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${k}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${a} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${_})`,X=[_e,Ne,C,Q],q=s`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${w} AND g.action = o.required_action)`;return H&&X.push(f,lr,q,Pe,Ct),d({claimId:r,event:"operation."+a,tenant:o,site:p,subject:g,actor:{kind:"passkey",name:w}},b(o,p,g,V(...X)),te=>[de(k,r,te),s`UPDATE passkeys SET sign_count = ${$}, backup_state = ${Number(x)}
        WHERE tenant = ${o} AND site = ${p} AND credential_id = ${w} AND ${te}`,H?s`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${_}
          WHERE id = ${g} AND state = 'queued' AND ${te}`:s`UPDATE operations SET state = 'refused', updated = ${_}
          WHERE id = ${g} AND state = 'queued' AND ${te}`])}let at=a=>s`${a} AND used_claim IS NULL AND expires_at > ${_}`,We=a=>s`(SELECT count(*) FROM challenges WHERE ${at(a)}) < ${Gn}`,ot=a=>({optional:s`DELETE FROM challenges WHERE ${a} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${_} ORDER BY expires_at LIMIT ${Qn})`}),In={issue({claimId:a,actor:i,tenant:r,site:o,purpose:p,digest:g,ttl:k,operationId:w=null,linkDigest:$=null}){A({actor:i,tenant:r,site:o,digest:g},{actor:"id",...h,digest:"digest"});let x=ue(k,G.challenge),H={claimId:a,event:"challenge."+p,tenant:r,site:o,subject:g,actor:{kind:"page",name:i}};if(p==="register"&&w===null)return A({linkDigest:$},{linkDigest:"digest"}),d(H,s`${Y(r,o,$)} AND ${We(s`link_digest = ${$}`)}`,C=>[ot(C),s`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${g}, l.tenant, l.site, ${p}, l.digest, l.enrollment_revision, ${x}
            FROM registration_links l WHERE l.digest = ${$} AND ${C}`]);if(!["confirm","refuse"].includes(p)||$!==null)throw new Error("Invalid store input: purpose");return A({operationId:w},{operationId:"uuid"}),d(H,b(r,o,w,V(_e,Ne,s`o.enrollment_revision IS NOT NULL`,We(s`operation_id = ${w}`))),C=>[ot(C),s`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${g}, o.tenant, o.site, ${p}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${x}
          FROM operations o WHERE o.id = ${w} AND ${C}`])},async retryAfter(a,i,{operationId:r=null,linkDigest:o=null}){if(A({tenant:a,site:i},h),r===null==(o===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?A({linkDigest:o},{linkDigest:"digest"}):A({operationId:r},{operationId:"uuid"});let p=r===null?s`link_digest = ${o}`:s`operation_id = ${r}`;return(await m(s`SELECT min(expires_at) - ${_} AS wait FROM challenges
        WHERE tenant = ${a} AND site = ${i} AND ${at(p)} AND NOT ${We(p)}`)).wait},async startedWith({tenant:a,site:i,operationId:r,challengeDigest:o,credentialId:p}){return A({tenant:a,site:i,operationId:r,challengeDigest:o,credentialId:p},{...h,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await m(s`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${i}
          AND c.digest = ${o}
          AND a.actor = ${"passkey:"+p}`)!=null},confirm:a=>re("confirm",a),refuse:a=>re("refuse",a)},st=(a,i,r,o)=>s`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${a} AND r.site = ${i} AND r.state = 'pending' AND ${o})`,Cn={get:(a,i,r)=>m(s`SELECT * FROM passkeys WHERE tenant = ${a}
      AND site = ${i} AND credential_id = ${r}`),list:(a,i)=>E(s`SELECT * FROM passkeys WHERE tenant = ${a} AND site = ${i} ORDER BY created, credential_id`),pending:(a,i)=>E(s`SELECT * FROM pending_registrations WHERE tenant = ${a} AND site = ${i}
      AND state = 'pending' AND expires_at > ${_} ORDER BY expires_at, id`),issueLink({claimId:a,actor:i,tenant:r,site:o,principal:p,digest:g,ttl:k}){A({actor:i,tenant:r,site:o,principal:p,digest:g},{actor:"id",...h,principal:"id",digest:"digest"});let w=ue(k,G.link);return d({claimId:a,event:"passkey.link",tenant:r,site:o,subject:g,actor:i},s`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${p})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${o} AND state = 'active')`,$=>[s`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${g}, e.tenant, e.site, ${p}, e.revision, ${w}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${o} AND ${$}`])},async register({claimId:a,tenant:i,site:r,linkDigest:o,challengeDigest:p,credentialId:g,publicKey:k,signCount:w,backupEligible:$,backupState:x,ttl:H}){A({tenant:i,site:r,linkDigest:o,challengeDigest:p,credentialId:g,publicKey:k,signCount:w,backupEligible:$,backupState:x},{...h,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let C=ue(H,G.registration),Q=await ze(k);return d({claimId:a,event:"passkey.register",tenant:i,site:r,subject:a,actor:{kind:"link",name:o}},V(Y(i,r,o),s`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${p}
        AND c.purpose = 'register' AND c.link_digest = ${o} AND c.tenant = ${i} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${_})`),X=>[de(p,a,X),s`UPDATE registration_links SET used_claim = ${a}
          WHERE digest = ${o} AND used_claim IS NULL AND ${X}`,s`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${a}, l.digest, l.tenant, l.site, l.principal, ${g}, ${k}, ${Q},
            ${w}, ${Number($)}, ${Number(x)}, l.enrollment_revision, ${C}, 'pending'
          FROM registration_links l WHERE l.digest = ${o} AND ${X}`])},accept({claimId:a,actor:i,tenant:r,site:o,pendingId:p,code:g}){return A({actor:i,tenant:r,site:o,pendingId:p,code:g},{actor:"id",...h,pendingId:"uuid",code:"id"}),d({claimId:a,event:"passkey.accept",tenant:r,site:o,subject:p,actor:i},st(r,o,p,s`r.short_code = ${g} AND r.expires_at > ${_}
          AND ${v(r,o,s`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),k=>[s`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${p} AND state = 'pending' AND ${k}`,s`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${_}
            FROM pending_registrations r WHERE r.id = ${p} AND ${k}`])},refuse({claimId:a,actor:i,tenant:r,site:o,pendingId:p}){return A({actor:i,tenant:r,site:o,pendingId:p},{actor:"id",...h,pendingId:"uuid"}),d({claimId:a,event:"passkey.refuse",tenant:r,site:o,subject:p,actor:i},st(r,o,p,s`1 = 1`),g=>[s`UPDATE pending_registrations SET state = 'refused' WHERE id = ${p} AND ${g}`])},disable({claimId:a,actor:i,tenant:r,site:o,credentialId:p}){A({actor:i,tenant:r,site:o,credentialId:p},{actor:"id",...h,credentialId:"blob"});let g=s`tenant = ${r} AND site = ${o} AND credential_id = ${p}`;return d({claimId:a,event:"passkey.disable",tenant:r,site:o,subject:p,actor:i},s`EXISTS (SELECT 1 FROM passkeys WHERE ${g} AND enabled = 1)`,k=>[s`UPDATE passkeys SET enabled = 0 WHERE ${g} AND ${k}`])},enable({claimId:a,actor:i,tenant:r,site:o,credentialId:p,host:g}){A({actor:i,tenant:r,site:o,credentialId:p,host:g},{actor:"id",...h,credentialId:"blob",host:"host"});let k=s`k.tenant = ${r} AND k.site = ${o} AND k.credential_id = ${p}`,w=s`json_extract(r.subject, '$[2]')`;return d({claimId:a,event:"passkey.enable",tenant:r,site:o,subject:p,actor:i},s`EXISTS (SELECT 1 FROM passkeys k WHERE ${k} AND k.enabled = 0
          AND (SELECT ${w} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${g}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${w} <> ${g}
            AND r.at > k.created - ${er})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,$=>[s`UPDATE passkeys AS k SET enabled = 1 WHERE ${k} AND ${$}`])}},be=a=>s`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${a})`,pe=(a,i)=>s`UPDATE writer_authority SET generation = ${n+1}, phase = ${a}
    WHERE singleton = 1 AND ${i}`,ke=(a,i)=>{if(A({other:a,snapshot:i},{other:"id",snapshot:"digest"}),a===t)throw new Error("Invalid store input: other");return JSON.stringify([a,i])},Ln={get:()=>m(s`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:a,actor:i}){return A({actor:i},{actor:"id"}),d({claimId:a,event:"writer.initialize",subject:t+"/1",actor:i},s`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[s`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],s`1 = 1`)},advance({claimId:a,actor:i,phase:r,idle:o=!1}){if(A({actor:i,idle:o},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return d({claimId:a,event:"writer."+r,subject:t+"/"+(n+1),actor:i},s`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Dt} AND (${+!o} = 1 OR ${vt})`,p=>[pe(r,p)],s`1 = 1`)}},Mn={retire({claimId:a,actor:i,destination:r,snapshot:o,last:p}){return A({actor:i,last:p},{actor:"id",last:"digest"}),d({claimId:a,event:"writer.moved",subject:ke(r,o),actor:i},s`${Dt} AND ${vt} AND ${Te(p)}`,g=>[pe("paused",g),Ot(g)],be("paused"))},open({claimId:a,actor:i,source:r,snapshot:o,last:p}){return A({actor:i,last:p},{actor:"id",last:"digest"}),d({claimId:a,event:"writer.open",subject:ke(r,o),actor:i},s`${$e} = 'store.restore' AND ${Te(p)}`,g=>[pe("active",g)],be("paused"))},abandon({claimId:a,actor:i,source:r,snapshot:o,last:p,phase:g}){return A({actor:i,last:p},{actor:"id",last:"digest"}),d({claimId:a,event:"writer.abandoned",subject:ke(r,o),actor:i},s`${$e} IN ('store.restore', 'writer.open') AND ${Te(p)}`,k=>[pe("paused",k),Ot(k)],be(g))},reclaim({claimId:a,actor:i,destination:r,snapshot:o,last:p}){return A({actor:i,last:p},{actor:"id",last:"digest"}),d({claimId:a,event:"writer.reclaimed",subject:ke(r,o),actor:i},s`${$e} = 'writer.moved' AND ${Te(p)}`,g=>[pe("active",g)],be("paused"))}};async function Hn(a){A({claimId:a},{claimId:"uuid"});try{let i=await m(s`SELECT event, subject FROM audit WHERE claim_id = ${a}`);return i?{kind:"won",claimId:a,event:i.event,subject:i.subject}:{kind:"unknown",claimId:a}}catch{return{kind:"unknown",claimId:a}}}let Wn={list:a=>E(s`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${a} ORDER BY a.seq`),async verify({pageSize:a=500,count:i=null}={}){A({pageSize:a},{pageSize:"positive"}),i!==null&&A({count:i},{count:"positive"});let r=sr,o=0;for(;;){let p=i===null?a:Math.min(a,i-r.count),g=await E(s`SELECT * FROM audit WHERE seq > ${o} ORDER BY seq LIMIT ${p}`);for(let k of g){let w=await cr(r,k);if(w.reason)return{ok:!1,seq:k.seq,claimId:k.claim_id,reason:w.reason};r=w,o=k.seq}if(r.count===i)return{ok:!0,...r};if(g.length<p)return i!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:Mn,store:{auth:Tt((a,i)=>E({sql:a,params:i})," AND expires_at > "+_.sql),tenants:T,principals:D,sites:j,tokens:M,grants:P,enrollments:B,policies:O,operations:I,approvals:z,challenges:In,passkeys:Cn,writers:Ln,audit:Wn,resolve:Hn}}}var Xe=(e,t)=>ur(e,t).store;async function jt(e,{tenant:t,site:n,operationId:c}){try{let l=await e.operations.get(t,n,c);if(l?.required_action!==N.testChange)return{kind:"refused"};if(l.state==="completed")return{kind:"completed"};if(l.state!=="running")return{kind:"refused"};let{kind:u}=await e.operations.completeTest({claimId:Z(),tenant:t,site:n,operationId:c,runClaimId:l.run_claim});return u==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,c)).state==="completed"?"completed":u}}catch{return{kind:"unavailable"}}}var ne=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},S=(e,t)=>{if(!e)throw new ne(t)};function oe(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function ae(e){S(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return S(oe(t)===e,"malformed"),t}var qt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),Ge=(e,t)=>e.length===t.length&&e.every((n,c)=>n===t[c]);function De(e,t,n){S(n<8&&t<e.length,"malformed");let c=e[t]>>5,l=e[t]&31,u=t+1,f=l;if(c===7)return S(l>=20&&l<=22,"malformed"),[[!1,!0,null][l-20],u];if(l>=24){S(l<=26,"malformed");let y=1<<l-24;S(u+y<=e.length,"malformed"),f=0;for(let d of e.subarray(u,u+y))f=f*256+d;S(f>=[24,256,65536][l-24],"malformed"),u+=y}if(c===0)return[f,u];if(c===1)return[-1-f,u];if(c===2||c===3){S(f<=e.length-u,"malformed");let y=e.subarray(u,u+f);return[c===2?y:Pt(y),u+f]}S(c!==6,"malformed");let E=()=>{let[y,d]=De(e,u,n+1);return u=d,y};if(c===4){let y=[];for(let d=0;d<f;d++)y.push(E());return[y,u]}let m=new Map;for(let y=0;y<f;y++){let d=E();S(["string","number"].includes(typeof d)&&!m.has(d),"malformed"),m.set(d,E())}return[m,u]}function Ut(e){let[t,n]=De(e,0,0);return S(n===e.length,"malformed"),t}function Pt(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new ne("malformed")}}function Bt(e,{type:t,challenge:n,origin:c}){let l=Pt(e),u;try{u=JSON.parse(l)}catch{throw new ne("malformed")}S(u!==null&&typeof u=="object"&&!Array.isArray(u)&&JSON.stringify(u)===l.replaceAll("\\/","/"),"malformed"),S(u.type===t,"type"),S(typeof n=="string"&&n.length>0&&u.challenge===n,"challenge"),S(typeof c=="string"&&u.origin===c,"origin"),S((u.crossOrigin===void 0||u.crossOrigin===!1)&&u.topOrigin===void 0,"cross_origin")}async function zt(e,t,n){S(e.length>=37,"malformed"),S(typeof t=="string"&&t.length>0&&Ge(e.subarray(0,32),await qt(new TextEncoder().encode(t))),"rp_id");let c=e[32];S(c&1,"user_presence"),S(c&4,"user_verification");let l=!!(c&8),u=!!(c&16);S(l||!u,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);S(!!(c&64)===n,"malformed");let E={signCount:f,backupEligible:l,backupState:u},m=37;if(n){S(e.length>=55,"malformed");let y=e[53]*256+e[54];m=55+y,S(y>=1&&y<=1023&&m<e.length,"credential_id"),E.credentialId=e.subarray(55,m);let[,d]=De(e,m,0);E.publicKey=e.subarray(m,d),m=d}if(c&128){let[y,d]=De(e,m,0);S(y instanceof Map,"malformed"),m=d}return S(m===e.length,"malformed"),E}var Je=2n**256n-2n**224n+2n**192n+2n**96n-1n,pr=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,Ft=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function fr(e,t){return e<Je&&t<Je&&(t*t-e*e*e+3n*e-pr)%Je===0n}async function Xt(e){let t=Ut(e);S(t instanceof Map,"public_key");let n=(m,y)=>{let d=t.get(m);return S(d instanceof Uint8Array&&(y===void 0||d.length===y),"public_key"),d},c=t.get(3);S(c===-7||c===-257,"algorithm");let l,u,f,E;if(c===-7){S(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let m=n(-2,32),y=n(-3,32);S(fr(Ft(m),Ft(y)),"public_key"),l="raw",u=Uint8Array.from([4,...m,...y]),f={name:"ECDSA",namedCurve:"P-256"}}else{let m=n(-1),y=n(-2);E=m.length,S(t.size===4&&t.get(1)===3&&m.length>=256&&m.length<=512&&m[0]>=(m.length===256?128:1)&&m.at(-1)%2===1&&Ge(y,[1,0,1]),"public_key"),l="jwk",u={kty:"RSA",n:oe(m),e:oe(y)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:c,signatureLength:E,key:await crypto.subtle.importKey(l,u,f,!1,["verify"])}}catch{throw new ne("public_key")}}function hr(e){let t=new Uint8Array(64);S(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let c of[32,64]){let l=e[n+1],u=e.subarray(n+2,n+2+l);S(e[n]===2&&l>=1&&l<=33&&u.length===l,"signature");let f=u[0]===0;S(u[0]<128&&(f?l>1&&u[1]>=128:l<=32),"signature");let E=f?u.subarray(1):u;t.set(E,c-E.length),n+=2+l}return S(n===e.length,"signature"),t}async function gr(e,t,n){let{algorithm:c,signatureLength:l,key:u}=await Xt(e),f;c===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},u,hr(t),n):(S(t.length===l,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",u,t,n)),S(f===!0,"signature")}async function Jt({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:c,origin:l,rpId:u}){Bt(ae(t),{type:"webauthn.create",challenge:c,origin:l});let f=Ut(ae(n));S(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let E=await zt(f.get("authData"),u,!0);return S(Ge(E.credentialId,ae(e)),"credential_id"),await Xt(E.publicKey),{credentialId:e,publicKey:oe(E.publicKey),signCount:E.signCount,backupEligible:E.backupEligible,backupState:E.backupState}}async function Gt({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:c,challenge:l,origin:u,rpId:f,passkey:E}){S(typeof E?.credentialId=="string"&&e===E.credentialId,"credential_id");let m=ae(t),y=ae(n);Bt(m,{type:"webauthn.get",challenge:l,origin:u});let{signCount:d,backupEligible:h,backupState:b}=await zt(y,f,!1);S(h===E.backupEligible,"backup_flags");let T=new Uint8Array(y.length+32);return T.set(y),T.set(await qt(m),y.length),await gr(ae(E.publicKey),ae(c),T),S(d>E.signCount||d===0&&E.signCount===0,"counter"),{signCount:d,backupState:b}}var Er=Object.freeze(["register","confirm","refuse"]),mr=Er.slice(1),Ke=()=>oe(crypto.getRandomValues(new Uint8Array(32))),Yt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),se=async e=>Array.from(await Yt(e),t=>t.toString(16).padStart(2,"0")).join(""),ve=/^[A-Za-z0-9_-]{43}$/,Kt=/^[A-Za-z0-9_-]{1,256}$/,yr=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Ye(e,t,...n){return oe(await Yt(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function br(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var Ie=class extends Error{},U=(e,t)=>{if(!e)throw new Ie(t)},Oe=e=>async t=>{try{return await e(t)}catch(n){return n instanceof Ie?{kind:"refused",reason:n.message}:n instanceof ne?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Vt({store:e,origin:t,rpId:n,accepts:c=[N.testChange]}){let l=new URL(t);if(l.origin!==t||l.hostname!==n||l.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function u(d){let h=await d;return h.kind==="unknown"&&(h=await e.resolve(h.claimId)),h.kind}async function f(d,h,b,T){let R=await u(d);if(R==="won")return null;if(R!=="refused")return{kind:R};let D=await e.challenges.retryAfter(h,b,T);return U(D!==null,"store"),{kind:"limited",retryAfter:D}}async function E(d,h){U(Kt.test(d)&&Kt.test(h),"input");let b=await e.enrollments.get(d,h);return U(b?.state==="active","enrollment"),U(br(b.admin_origin,n),"admin_host"),b}async function m(d,h,b,T){U(mr.includes(T),"purpose"),U(yr.test(b),"input");let R=await e.operations.get(d,h,b);return U(R&&c.includes(R.required_action),"operation"),R}let y=(d,h,b)=>Ye(d,h,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Oe(async({tenant:d,site:h,link:b})=>{U(ve.test(b),"input");let T=await E(d,h),R=Ke(),D=await se(b),j=await Ye(R,"register",d,h,D),M=await f(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:d,site:h,purpose:"register",digest:await se(j),linkDigest:D,ttl:G.challenge}),d,h,{linkDigest:D});return M||{kind:"ok",nonce:R,adminOrigin:T.admin_origin,options:{challenge:j,rp:{id:n,name:"Pagefeather management at "+l.host},user:{id:Ke(),name:h,displayName:h},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:G.challenge}}}),finishRegistration:Oe(async({tenant:d,site:h,link:b,nonce:T,credentialId:R,clientDataJSON:D,attestationObject:j})=>{U(ve.test(b)&&ve.test(T),"input"),await E(d,h);let M=await se(b),F=await Ye(T,"register",d,h,M),P=await Jt({credentialId:R,clientDataJSON:D,attestationObject:j,challenge:F,origin:t,rpId:n}),B=Z(),O=await u(e.passkeys.register({claimId:B,tenant:d,site:h,linkDigest:M,challengeDigest:await se(F),...P,ttl:G.registration}));return U(O!=="refused","store"),O!=="won"?{kind:O}:{kind:"ok",pendingId:B,shortCode:await ze(P.publicKey)}}),beginDecision:Oe(async({tenant:d,site:h,operationId:b,purpose:T})=>{let R=await E(d,h),D=await m(d,h,b,T),j=await e.policies.get(d,h),M=Ke(),F=await y(M,T,D),P=await f(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:d,site:h,purpose:T,digest:await se(F),operationId:b,ttl:G.challenge}),d,h,{operationId:b});return P||{kind:"ok",nonce:M,options:{challenge:F,rpId:n,allowCredentials:[],userVerification:"required",timeout:G.challenge},change:{operationId:b,changeId:D.change_id,action:D.required_action,request:JSON.parse(D.request),digest:D.digest,created:D.created,expiresAt:D.expires_at,adminOrigin:R.admin_origin,onePersonConfirms:j?.self_confirm===1}}}),finishDecision:Oe(async({tenant:d,site:h,operationId:b,purpose:T,nonce:R,credentialId:D,clientDataJSON:j,authenticatorData:M,signature:F})=>{U(ve.test(R),"input");let P=await E(d,h),B=await m(d,h,b,T),O=await e.passkeys.get(d,h,D);U(O?.enabled===1,"passkey");let I=await y(R,T,B),z=T==="confirm"&&B.required_action===N.testChange&&["running","completed"].includes(B.state),{signCount:v,backupState:Y}=await Gt({credentialId:D,clientDataJSON:j,authenticatorData:M,signature:F,challenge:I,origin:t,rpId:n,passkey:{credentialId:O.credential_id,publicKey:O.public_key,signCount:z?0:O.sign_count,backupEligible:O.backup_eligible===1}});if(z)U(await e.challenges.startedWith({tenant:d,site:h,operationId:b,challengeDigest:await se(I),credentialId:D}),"store");else{T==="confirm"&&await e.operations.completeLeftTest({tenant:d,site:h});let re=await u(e.challenges[T]({claimId:Z(),tenant:d,site:h,operationId:b,challengeDigest:await se(I),credentialId:D,signCount:v,backupState:Y}));if(U(re!=="refused","store"),re!=="won")return{kind:re}}let de="refused";return T==="confirm"&&(de=(await jt(e,{tenant:d,site:h,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:B.change_id,state:de,final:de!=="running",adminOrigin:P.admin_origin}})})}var kr={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Zt=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ee=(e,t)=>Zt(kr[e],{error:{kind:e,retryAfter:t}}),Qt=()=>ee("unavailable"),Ar=16384;async function wr(e){let t=e.body?.getReader(),n=[],c=0;for(;t;){let{done:f,value:E}=await t.read();if(f)break;if(c+=E.length,c>Ar)return t.cancel().catch(()=>{}),null;n.push(E)}let l=new Uint8Array(c),u=0;for(let f of n)l.set(f,u),u+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(l)}var xe=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(c,{flow:l,params:{tenant:u,site:f}}){if(c.method!=="POST")return ee("method_not_allowed");if(c.headers.has("authorization")||new URL(c.url).search)return ee("invalid_request");if(c.headers.get("sec-fetch-site")!=="same-origin"||c.headers.get("origin")!==l.origin)return ee("wrong_origin");if(c.headers.get("content-type")!=="application/json")return ee("unsupported_media_type");let E;try{let h=await wr(c);if(h===null)return ee("too_large");if(E=JSON.parse(h),JSON.stringify(E)!==h||Object.keys(E).sort().join()!==[...n].sort().join()||!Object.values(E).every(b=>typeof b=="string"))return ee("invalid_request")}catch{return ee("invalid_request")}let m=await l[t]({...E,tenant:u,site:f});if(m.kind!=="ok")return ee(m.kind,m.retryAfter);let{kind:y,...d}=m;return Zt(200,d)}}),en=Object.freeze([xe("registration/begin","beginRegistration",["link"]),xe("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),xe("decision/begin","beginDecision",["operationId","purpose"]),xe("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var Sr=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),Ve="text/javascript; charset=utf-8",Tr=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",mt]],["/assets/pages/ui.js",[Ve,yt]],["/assets/pages/register.js",[Ve,bt]],["/assets/pages/confirm.js",[Ve,kt]]]),Nr={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},ce=e=>String(e).replace(/[&<>"']/g,t=>Nr[t]);function nn({title:e,module:t,data:n,main:c}){let l=Object.entries(n).map(([u,f])=>" data-"+u+'="'+ce(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${ce(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${ce(t)}"><\/script>
</head>
<body>
<main${l.join("")}>
<h1>${ce(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${c}
</main>
</body>
</html>
`}var rn=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",an=(e,t)=>`<dt>Tenant</dt><dd class="stored">${ce(e)}</dd>
<dt>Site</dt><dd class="stored">${ce(t)}</dd>`,_r=(e,t,n)=>nn({title:"Register a passkey",module:"register.js",data:{api:rn(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${ce(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${an(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),$r=(e,t,n)=>nn({title:"Confirm a change",module:"confirm.js",data:{api:rn(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${an(e,t)}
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
</section>`}),Ce="([A-Za-z0-9_-]{1,256})",Rr="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Dr=new RegExp("^/changes/"+Ce+"/"+Ce+"/"+Rr+"$"),vr=en.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",Ce).replace("{site}",Ce)+"$")})),on=(e,t)=>new Response(t,{headers:{...Sr,"content-type":e}}),tn=e=>on("text/html; charset=utf-8",e);function sn({flow:e,ready:t=async()=>{}}){return async n=>{let c=new URL(n.url).pathname;for(let{route:f,pattern:E}of vr){let m=E.exec(c);if(m){try{await t()}catch{return Qt()}return await f.handle(n,{flow:e,params:{tenant:m[1],site:m[2]}})}}if(n.method!=="GET")return null;let l=Tr.get(c);if(l)return on(...l);let u=wt.exec(c);return u?tn(_r(e,u[1],u[2])):(u=Dr.exec(c),u?tn($r(u[1],u[2],u[3])):null)}}var me=Object.freeze([he]),Le=1024,Or=36e5,K=(e,t)=>[e,{error:{kind:t}}];async function xr(e){let t=e.body?.getReader(),n=new Uint8Array(Le),c=0;for(;t;){let{done:l,value:u}=await t.read();if(l)break;if(c+u.length>Le)return t.cancel().catch(()=>{}),null;n.set(u,c),c+=u.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,c))}async function cn(e,t){if(new URL(e.url).search)return K(400,"invalid_query");let n;try{n=await xr(e)}catch{return K(400,"invalid_request")}return n===null?K(413,"too_large"):t.includes(n)?null:K(400,"invalid_request")}async function Ir(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),c=>c.toString(16).padStart(2,"0")).join("")}async function dn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var Ze=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function ln(e,{tenant:t,site:n,caller:c,request:l}){if(l.headers.get("content-type")!=="application/json")return K(415,"unsupported_media_type");let u=await cn(l,me);if(u)return u;let f=l.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return K(400,"invalid_idempotency_key");let E=await e.enrollments.get(t,n),m=await e.policies.get(t,n),y=await dn(e,e.operations.submit({claimId:Z(),tenant:t,site:n,key:f,request:me[0],action:N.testChange,requesterDigest:c.digest,ttl:Or,changeId:await Ir(c.principal,f),enrollmentRevision:E?.revision??1,policyRevision:m?.revision??1}));if(y.kind==="won")return[201,{operationId:y.claimId,state:"queued"}];if(y.kind==="existing")return[200,{operationId:y.operation.id,state:y.operation.state}];if(y.kind==="limited")return[...K(429,"limited"),{"retry-after":String(Math.ceil(y.retryAfter/1e3))}];let d={conflict:409,refused:409,unsupported:409}[y.kind];return d?K(d,y.kind):K(503,"store_unavailable")}async function un(e,{tenant:t,site:n,id:c,caller:l,request:u}){let f=await cn(u,[""]);if(f)return f;let E=await e.operations.get(t,n,c);if(!Ze(E,l))return K(404,"not_found");let m=[200,{operationId:c,state:"cancelled"}];if(E.state==="cancelled")return m;let{kind:y}=await dn(e,e.operations.cancel({claimId:Z(),tenant:t,site:n,operationId:c,requesterDigest:l.digest}));return y==="won"?m:y==="refused"?K(409,"refused"):K(503,"store_unavailable")}var hn=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead}],Cr={operationId:{type:"string"},state:{type:"string"}},pn={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+Le+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},Qe=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Cr}}}}),Lr=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+me.join(" or "),enum:me.map(e=>JSON.parse(e))}}}},responses:{...pn,200:Qe("The operation of an earlier request with this key"),201:Qe("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...pn,200:Qe("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function Mr({writes:e=!1}={}){let t={};for(let n of hn){let c=[...n.path.matchAll(/\{(\w+)\}/g)].map(l=>({name:l[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&c.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:c,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:c,...l}of e?Lr:[]){let u=[...n.matchAll(/\{(\w+)\}/g)].map(f=>({name:f[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...u,...c],security:[{bearer:[]}],...l}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function fn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?ge(JSON.parse(e.result)):null),n}function L(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function gn({auth:e,operations:t,siteStatus:n,writeStore:c,origin:l,ready:u=async()=>{}}){let f=c&&l?.rpId?sn({flow:Vt({store:c,origin:l.origin,rpId:l.rpId}),ready:u}):void 0,E=async(d,h,b,T)=>{let R=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(d.headers.get("authorization")??"")?.[1];return gt(e,R,{tenant:h,site:b,action:T})},m=async(...d)=>{try{await u()}catch{return{allowed:!1,kind:"store_unavailable"}}return E(...d)},y=({kind:d})=>L({unauthenticated:401,forbidden:403,store_unavailable:503}[d]??503,{error:{kind:d}});return async d=>{let h=await f?.(d);if(h)return h;let b=new URL(d.url).pathname;if(d.method==="GET"&&b==="/api/v1/health")return L(200,{version:"1",status:"ok"});if(d.method==="GET"&&b==="/api/v1/openapi.json")return L(200,Mr({writes:!!c}));let T=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(b);if(d.method==="GET"&&T){let[,O,I]=T,z=hn.find(Y=>Y.path.endsWith("/status")),v=await m(d,O,I,z.action);if(!v.allowed)return y(v);if(new URL(d.url).search||d.body)return L(400,{error:{kind:"invalid_query"}});if(!n)return L(503,{error:{kind:"unavailable"}});try{let Y=await n(O,I,{signal:d.signal,principal:v.principal,digest:v.digest});return Y.kind==="not_found"?L(404,{error:{kind:"not_found"}}):Y.kind!=="status"?L(503,{error:{kind:Y.kind}}):L(200,Y)}catch{return L(503,{error:{kind:"unavailable"}})}}let R=c&&d.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(b);if(R){let[,O,I,z]=R,v=await m(d,O,I,N.testChange);if(!v.allowed)return y(v);try{return L(...await(z?un:ln)(c,{tenant:O,site:I,id:z,caller:v,request:d}))}catch{return L(503,{error:{kind:"store_unavailable"}})}}let D=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(b);if(d.method!=="GET"||!D)return L(404,{error:{kind:"not_found"}});let[,j,M,F]=D,P=await m(d,j,M,N.operationsRead),B=c&&F&&P.kind==="forbidden"?await E(d,j,M,N.testChange):P;if(!B.allowed)return y(B);try{if(F){let v=await t.get(j,M,F);return v&&(P.allowed||Ze(v,B))?L(200,fn(v,!0)):L(404,{error:{kind:"not_found"}})}let O=new URL(d.url).searchParams,I=O.get("limit");if([...O.keys()].some(v=>!["limit","cursor"].includes(v))||I!==null&&!/^[0-9]{1,3}$/.test(I))return L(400,{error:{kind:"invalid_query"}});let z;try{z=await t.historyPage(j,M,{limit:I===null?50:Number(I),cursor:O.get("cursor")})}catch(v){if(["Invalid limit","Invalid cursor"].includes(v.message))return L(400,{error:{kind:"invalid_query"}});throw v}return L(200,{operations:z.operations.map(v=>fn(v)),nextCursor:z.nextCursor})}catch{return L(503,{error:{kind:"store_unavailable"}})}}}function Hr(){let e=new Map,t=0;return{take(n){let c=e.get(n)??0;if(t>=4||c>=2)return null;t++,e.set(n,c+1);let l=!1;return()=>{l||(l=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function En(e,{share:t=!0,pool:n=Hr()}={}){let c=new Map;return async(l,u,{signal:f,principal:E,digest:m}={})=>{let y=JSON.stringify([l,u]);if(f?.aborted)return{kind:"unknown"};let d=c.get(y);if(!d){let T=n.take(l);if(!T)return{kind:"busy"};d=Object.assign(new Set,{release:T}),c.set(y,d)}if(d.size>=32||[...d].some(T=>T.controller.signal.aborted))return{kind:"busy"};let h=t?d.values().next().value:void 0;if(!h){let T=new AbortController,R=Promise.resolve().then(()=>e(l,u,{signal:T.signal,principal:E,digest:m})).finally(()=>{d.delete(h),d.size===0&&(c.delete(y),d.release())});h={controller:T,promise:R,callers:0},d.add(h)}h.callers++;let b;try{if(!f)return await h.promise;let T=new Promise(R=>{b=()=>R({kind:"unknown"}),f.addEventListener("abort",b,{once:!0}),f.aborted&&b()});return await Promise.race([h.promise,T])}finally{b&&f.removeEventListener("abort",b),h.callers--,h.callers===0&&f?.aborted&&h.controller.abort()}}}var Wr=["completed","failed","refused","partial"],jr=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function mn(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Wr[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!jr.includes(n.error?.kind)))return{kind:"unknown"};let c={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(c.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:c}}var Fr=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function et({auth:e,operations:t,executor:n,revision:c,writeStore:l,origin:u,ready:f}={}){let E=Fr(c)&&typeof n?.status=="function"?En(async(y,d,{signal:h,principal:b,digest:T})=>{let R=await n.status({tenant:y,site:d,principal:b,digest:T,command:"site status",revision:c},{signal:h});return mn(R,d)},{share:!1}):void 0;return gn({auth:e,operations:t,siteStatus:E&&((y,d,h)=>E(y,d,{...h,signal:AbortSignal.any([h.signal,AbortSignal.timeout(12e3)])})),writeStore:l,origin:u,ready:f})}var qr="private, no-store, no-cache, max-age=0",Ur={"cache-control":qr,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Pr={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},Br="max-age=31536000",Me="PF_MANAGEMENT_WRITES",yn="test-change",He=e=>e===yn,bn=(e,t)=>!e||He(t)?e:_t(e),zr=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function tt(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!zr.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function kn(e,t=!1){let n=new Headers(e.headers);for(let[c,l]of Object.entries(Ur))n.set(c,l);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",Br);for(let[c,l]of Object.entries(Pr))n.has(c)||n.set(c,l);return new Response(e.body,{status:e.status,headers:n})}function ye(e,t,n){return kn(Response.json({error:{kind:t}},{status:e}),n)}function An({origin:e,handler:t,accepts:n=()=>!0}){let c=e?.origin.startsWith("http:");return async l=>{if(!e)return ye(503,"origin_not_configured");let u=null;try{u=new URL(l.url).origin}catch{}if(u!==e.origin||!n(l))return ye(421,"wrong_origin",c);try{return kn(await t(l),c)}catch{return ye(503,"unavailable",c)}}}function wn(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function Sn(e,t){return e&&t?wn(t(e)):{}}var Xr="self-checked";function Tn({ready:e,...t}){return e===Xr?t:wn({...t,ready:e})}var nt="PF_MANAGEMENT_STORE_ID",rt="PF_MANAGEMENT_GENERATION";var Nn="DB",_n="PF_MANAGEMENT_ORIGIN",$n=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var it=2,Jr="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",Gr=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Kr=`SELECT type, name, tbl_name, trim(replace(replace(replace(${Gr}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Yr(e){let{rows:t}=await e.read({sql:Kr+" ORDER BY type, name",params:[]});if(!t.length)throw new W("unavailable");let n=t.map(l=>[l.type,l.name,l.tbl_name,l.sql]),c=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(c),l=>l.toString(16).padStart(2,"0")).join("")}async function Rn(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Dn(e){if(await Yr(e)!==Jr)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+it)}async function Vr(e){if(await Rn(e)!==it)throw new Error("unsupported_schema");await Dn(e)}async function Zr(e,{storeId:t,generation:n}){if(!await Wt(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function vn({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let c;try{c=Xe(n,{storeId:e,generation:Number(t)})}catch{return{}}let l,u,f=async()=>{await(l??=Vr(n).catch(d=>{throw l=void 0,d})),await Zr(n,{storeId:e,generation:Number(t)})},E=()=>u=f().catch(d=>{throw u=void 0,d}),m=()=>u??E(),y=(d,h)=>typeof d[h]!="function"?Object.fromEntries(Object.keys(d[h]).map(b=>[b,y(d[h],b)])):async(...b)=>(await m(),d[h](...b));return{...Object.fromEntries(Object.keys(c).map(d=>[d,y(c,d)])),ready:E}}}var Qr=!0,xn=e=>Ue(ti(e),Qr),ei=15e3;async function On(e,t){let n,c=new Promise((l,u)=>{n=setTimeout(()=>u(new Error("D1 gave no reply in time")),t)});try{return await Promise.race([e,c])}finally{clearTimeout(n)}}function ti(e,t=ei){let n=l=>{let{sql:u,params:f}=qe(l);return e.prepare(u).bind(...f)},c=l=>{if(l?.success!==!0||!Array.isArray(l.results)||!Number.isSafeInteger(l.meta?.changes))throw new Error("Invalid D1 result");return{rows:l.results.map(u=>({...u})),changes:l.meta.changes}};return{work:ie.any,async atomic(l){if(!Array.isArray(l)||!l.length)throw new W("unavailable");let u;try{u=l.map(n)}catch(f){throw new W("unavailable",{cause:f})}try{let f=await On(e.batch(u),t);if(f.length!==l.length)throw new Error("Invalid D1 result");return f.map(c)}catch(f){throw new W($t(String(f?.message)),{cause:f})}},async read(l){let u;try{u=await On(n(l).all(),t)}catch(f){throw new W("unavailable",{cause:f})}if(u?.meta?.changed_db!==!1||u.meta.rows_written!==0)throw new W("unknown",{cause:new Error("D1 does not report this as a read")});try{return{rows:c(u).rows,changes:0}}catch(f){throw new W("unavailable",{cause:f})}}}}function ni({createDriver:e=xn,createStore:t}={}){let n=new WeakMap,c=et(),l=(u,f)=>{let E=He(u[Me]),m=u.CONTROLLER&&typeof u.CONTROLLER=="object"?u.CONTROLLER:u;n.has(m)||n.set(m,new Map);let y=n.get(m),d=E+" "+f.origin;if(!y.has(d)){let h=u[Nn],b=m===u.CONTROLLER?Tn(m):Sn(bn(h&&e(h),u[Me]),t??vn({storeId:u[nt],generation:u[rt]}));y.set(d,E||b.auth||b.executor?et({...b,origin:f,writeStore:E?b:void 0}):c)}return y.get(d)};return{fetch(u,f={}){if($n(Object.keys(f)))return Promise.resolve(ye(503,"forbidden_credential"));let E=tt(f[_n]);return An({origin:E,handler:m=>l(f,E)(m)})(u)}}}var fa=ni();export{ni as cloudflareHost,fa as default};
