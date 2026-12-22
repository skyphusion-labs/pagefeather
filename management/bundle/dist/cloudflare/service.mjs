var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),Ne=Object.freeze([N.packagesWrite,N.testChange]),fe=Object.freeze([N.write,N.restore,N.remove,N.deleteData]),he=JSON.stringify({command:"test-change"}),Bn=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData]]);function ht(e){try{return Bn.get(JSON.parse(e)?.command)??null}catch{return null}}var zn=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function ge(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:zn.has(e.error?.kind)?e.error.kind:"execution"}),t}async function gt(e,t,n,c){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let u=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),l=Array.from(new Uint8Array(u),f=>f.toString(16).padStart(2,"0")).join("");return await Et(e,l,n,c)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Et(e,t,{tenant:n,site:c,action:u},l){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(l??Date.now()))return{allowed:!1,kind:"unauthenticated"};let m=E=>typeof E=="string"&&E.length>0;return!m(f.tenant)||!m(f.principal)||!Array.isArray(f.grants)||f.grants.some(E=>!E||typeof E!="object"||!m(E.action)||!(E.site===null||m(E.site)))?{allowed:!1,kind:"store_unavailable"}:!m(n)||f.tenant!==n||!m(u)||!(c===null||m(c))||!f.grants.some(E=>E.action===u&&E.site===c)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}var mt=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`;var At="([A-Za-z0-9_-]{1,256})";var wt=new RegExp("^/passkeys/register/"+At+"/"+At+"$");function St(e,t,{limit:n=50,cursor:c=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let u=null;if(c!==null){if(typeof c!="string"||c.length>256||!/^[A-Za-z0-9_-]+$/.test(c))throw new Error("Invalid cursor");try{u=JSON.parse(atob(c.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(u)||u.length!==2||!Number.isSafeInteger(u[0])||typeof u[1]!="string"||!/^[a-f0-9-]{36}$/.test(u[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(u?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...u?[u[0],u[0],u[1]]:[],n+1],page(l){let f=l.slice(0,n),m=f.at(-1);return{operations:f,nextCursor:l.length<=n?null:btoa(JSON.stringify([m.created,m.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function Tt(e,t=""){return{async lookup(n){let c=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(c.length!==1)return null;let u=c[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(u,f)))throw new Error("Invalid token row");let l=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[u.tenant,u.principal]);return{tenant:u.tenant,principal:u.principal,expiresAt:u.expires_at,revokedAt:u.revoked_at,grants:l}}}}var ae=Object.freeze({any:"any",testChange:"test-change"}),W=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function Pe(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new W("unavailable",{cause:new Error("Invalid statement")});return e}var Nt=new WeakSet;function s(e,...t){let n=e[0],c=[];t.forEach((l,f)=>{if(l!==null&&typeof l=="object"){if(!Nt.has(l))throw new Error("Invalid SQL value");n+=l.sql,c.push(...l.params)}else n+="?",c.push(l);n+=e[f+1]});let u=Object.freeze({sql:n,params:Object.freeze(c)});return Nt.add(u),u}var $=s`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,Xn=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function Jn(e){let t=Pe(e).sql.replace(Xn," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new W("unavailable",{cause:new Error("This statement is not a read")});return e}function Be(e,t){return Object.freeze({work:e.work,read:async n=>e.read(Jn(n)),atomic:async n=>{if(t!==!0)throw new W("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var $t=e=>Be(e,!1),Rt=e=>/constraint/i.test(e)?"unavailable":"unknown";var G=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Gn=5,Kn=20,Yn=60,Vn=5,Zn=15,_t=36e5,Qn=10,er=864e5,tr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),Lt=Object.values(N),nr=[N.operationsRead,N.siteRead,N.preflight,N.approve],rr=Lt.filter(e=>!nr.includes(e)),ar=["completed","refused","failed","partial"],ir={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:tr,action:e=>Lt.includes(e),writeAction:e=>rr.includes(e),outcome:e=>ar.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function A(e,t){for(let[n,c]of Object.entries(t))if(!ir[c](e?.[n]))throw new Error("Invalid store input: "+n)}function ue(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return s`${$} + ${e}`}async function Oe(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function Je(e){return(await Oe(e)).slice(0,16).match(/.{4}/g).join("-")}var Mt=e=>Oe(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),or=(e,t)=>Oe(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),sr=Object.freeze({count:0,last:null,full:null});async function cr({count:e,last:t,full:n},c){return c.previous!==t?{reason:"previous"}:c.digest!==await Mt(c)?{reason:"digest"}:{count:e+1,last:c.digest,full:await or(n,c)}}var Xe=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),Ht=e=>s([`(${e.map(t=>`'${t}'`).join(", ")})`]),De=s`(SELECT event FROM audit WHERE event IN ${Ht(Object.keys(Xe))} ORDER BY seq DESC LIMIT 1)`,Dt=s`COALESCE(${De}, 'none') NOT IN ${Ht(Object.keys(Xe).filter(e=>Xe[e]))}`,Ot=s`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,vt=e=>({optional:s`UPDATE tokens SET revoked_at = ${$} WHERE revoked_at IS NULL AND ${e}`}),$e=e=>s`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,Z=()=>crypto.randomUUID(),V=(...e)=>e.reduce((t,n)=>s`${t} AND ${n}`),Ee=({token:e,tenant:t,principal:n,site:c,action:u})=>s`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${$} AND g.site = ${c} AND g.action = ${u})`,xt=e=>s`(SELECT principal FROM tokens WHERE digest = ${e})`,ze=Ee({token:s`o.requester_token`,tenant:s`o.tenant`,principal:s`o.principal`,site:s`o.site`,action:s`o.required_action`}),dr=s`(${Ne[0]}, ${Ne[1]})`,It=s`o.required_action IN (${fe[0]}, ${fe[1]},
  ${fe[2]}, ${fe[3]})`,lr=s`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Re=s`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${dr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,_e=s`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${$}`,Ct=s`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Wt(e,{storeId:t,generation:n}){let c=await Ge(e,{storeId:t,generation:n}).writers.get();return c?.store_id===t&&c.generation===n}function ur(e,{storeId:t,generation:n}){A({storeId:t,generation:n},{storeId:"id",generation:"positive"});let c=s`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:u}=e,l=(i,a)=>u===ae.any||u===ae.testChange&&i===N.testChange&&a===he,f=u===ae.any?s`1 = 1`:u===ae.testChange?s`o.required_action = ${N.testChange} AND o.request = ${he}`:s`1 = 0`,m=async i=>(await e.read(i)).rows,E=async i=>(await m(i))[0]??null;async function y({claimId:i,event:a,tenant:r=null,site:o=null,subject:p,actor:h},k,w,R){A({claimId:i},{claimId:"uuid"}),typeof h=="string"?(A({actor:h},{actor:"id"}),h="operator:"+h):h=h.kind+":"+h.name;let x=await Mt({claim_id:i,event:a,tenant:r,site:o,subject:p,actor:h}),H=s`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${i})`,C=[s`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${i}, ${r}, ${o}, ${a}, ${p}, ${h}, ${$}, ${x},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${R} AND ${k}`,s`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${H}`];for(let q of w(H,i)){if(q.optional){C.push(q.optional);continue}C.push(q,s`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${H}`)}let Q;try{Q=await e.atomic(C)}catch(q){if(!(q instanceof W)||q.kind!=="unavailable")return{kind:"unknown",claimId:i};try{return{kind:(await E(s`SELECT digest FROM audit WHERE claim_id = ${i}`))?.digest===x?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:i}}}let X=Array.isArray(Q)&&Q.length===C.length?Q[0]?.changes:null;return X===1?{kind:"won",claimId:i}:X===0?{kind:"refused"}:{kind:"unknown",claimId:i}}async function d(i,a,r,o=c){let p=await y(i,a,r,o);return p.kind==="stored"?{kind:"unknown",claimId:i.claimId}:p}let g={tenant:"id",site:"id"},b=(i,a,r,o)=>s`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${i} AND o.site = ${a} AND ${o})`,T={add({claimId:i,actor:a,tenant:r}){return A({actor:a,tenant:r},{actor:"id",tenant:"id"}),d({claimId:i,event:"tenant.add",tenant:r,subject:r,actor:a},s`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,o=>[s`INSERT INTO tenants (id) SELECT ${r} WHERE ${o}`])},list:()=>m(s`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${$}) AS tokens
      FROM tenants t ORDER BY t.id`)},_=i=>s`EXISTS (SELECT 1 FROM tenants WHERE id = ${i})`,D={add({claimId:i,actor:a,tenant:r,principal:o}){return A({actor:a,tenant:r,principal:o},{actor:"id",tenant:"id",principal:"id"}),d({claimId:i,event:"principal.add",tenant:r,subject:o,actor:a},s`${_(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${o})`,p=>[s`INSERT INTO principals (tenant, id) SELECT ${r}, ${o} WHERE ${p}`])}},j={add({claimId:i,actor:a,tenant:r,site:o}){return A({actor:a,tenant:r,site:o},{actor:"id",...g}),d({claimId:i,event:"site.add",tenant:r,site:o,subject:o,actor:a},s`${_(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${o})`,p=>[s`INSERT INTO sites (tenant, id) SELECT ${r}, ${o} WHERE ${p}`])},list:i=>m(s`SELECT tenant, id FROM sites WHERE tenant = ${i} ORDER BY id`)},M={issue({claimId:i,actor:a,tenant:r,principal:o,digest:p,ttl:h}){A({actor:a,tenant:r,principal:o,digest:p},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let k=ue(h,G.token);return d({claimId:i,event:"token.issue",tenant:r,subject:p,actor:a},s`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${o})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${p})`,w=>[s`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${p}, ${r}, ${o}, ${k} WHERE ${w}`])},revoke({claimId:i,actor:a,tenant:r,digest:o}){return A({actor:a,tenant:r,digest:o},{actor:"id",tenant:"id",digest:"digest"}),d({claimId:i,event:"token.revoke",tenant:r,subject:o,actor:a},s`EXISTS (SELECT 1 FROM tokens WHERE digest = ${o} AND tenant = ${r} AND revoked_at IS NULL)`,p=>[s`UPDATE tokens SET revoked_at = ${$} WHERE digest = ${o} AND ${p}`])},list:i=>m(s`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${i} ORDER BY t.principal, t.digest`)};function F({actor:i,tenant:a,principal:r,site:o,action:p}){return A({actor:i,tenant:a,principal:r,action:p},{actor:"id",tenant:"id",principal:"id",action:"action"}),o!==null&&A({site:o},{site:"id"}),{subject:JSON.stringify([r,o,p]),match:s`tenant = ${a} AND principal = ${r} AND site IS ${o} AND action = ${p}`}}let P={list:(i,a)=>m(s`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${i} AND site IS ${a} ORDER BY principal, action`),add(i){let{claimId:a,actor:r,tenant:o,principal:p,site:h,action:k}=i,{subject:w,match:R}=F(i);return d({claimId:a,event:"grant.add",tenant:o,site:h,subject:w,actor:r},s`EXISTS (SELECT 1 FROM principals WHERE tenant = ${o} AND id = ${p})
          AND (${h} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${o} AND id = ${h}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${R})`,x=>[s`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${o}, ${p}, ${h}, ${k} WHERE ${x}`])},remove(i){let{claimId:a,actor:r,tenant:o,site:p}=i,{subject:h,match:k}=F(i);return d({claimId:a,event:"grant.remove",tenant:o,site:p,subject:h,actor:r},s`EXISTS (SELECT 1 FROM grants WHERE ${k})`,w=>[s`DELETE FROM grants WHERE ${k} AND ${w}`])}},B={get:(i,a)=>E(s`SELECT * FROM enrollments WHERE tenant = ${i} AND site = ${a}`),set({claimId:i,actor:a,tenant:r,site:o,adminOrigin:p,state:h,expectedRevision:k,resume:w=!1}){if(A({actor:a,tenant:r,site:o,adminOrigin:p,expectedRevision:k},{actor:"id",...g,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(h)||w&&h!=="active")throw new Error("Invalid store input: state");return d({claimId:i,event:"enrollment."+(w?"resumed":h),tenant:r,site:o,subject:p,actor:a},V(s`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${o})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${o}), 0) = ${k}`,...w?[s`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${o}
            AND state = 'suspended' AND admin_origin = ${p})`]:[]),R=>[s`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${o}, ${p}, 1, ${h} WHERE ${R}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},v={get:(i,a)=>E(s`SELECT * FROM policies WHERE tenant = ${i} AND site = ${a}`),set({claimId:i,actor:a,tenant:r,site:o,selfConfirm:p,expectedRevision:h}){return A({actor:a,tenant:r,site:o,selfConfirm:p,expectedRevision:h},{actor:"id",...g,selfConfirm:"flag",expectedRevision:"count"}),d({claimId:i,event:"policy.set",tenant:r,site:o,subject:"self_confirm="+p,actor:a},s`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${o})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${o}), 0) = ${h}`,k=>[s`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${o}, 1, ${Number(p)} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},I={get:(i,a,r)=>E(s`SELECT * FROM operations WHERE tenant = ${i} AND site = ${a} AND id = ${r}`),async historyPage(i,a,r){let o=St(i,a,r);return o.page(await m(o))},async submit({claimId:i,tenant:a,site:r,key:o,request:p,action:h,requesterDigest:k,ttl:w,changeId:R=null,enrollmentRevision:x=null,policyRevision:H=null}){A({tenant:a,site:r,key:o,request:p,action:h,requesterDigest:k},{...g,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let C=Ne.includes(h);if(ht(p)!==(C?null:h))throw new Error("Invalid store input: action");if(C)A({changeId:R,enrollmentRevision:x,policyRevision:H},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(R!==null||x!==null||H!==null)throw new Error("Invalid store input: changeId");let Q=ue(w,G.operation);if(!l(h,p))return{kind:"unsupported"};let X=await Oe(JSON.stringify([r,p])),q=xt(k),te=Ee({token:k,tenant:a,principal:q,site:r,action:h}),qe=[te,s`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND principal = ${q} AND key = ${o})`];C&&qe.push(s`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND site = ${r} AND change_id = ${R})`,s`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${a} AND site = ${r}
            AND state = 'active' AND revision = ${x})`,s`EXISTS (SELECT 1 FROM policies WHERE tenant = ${a} AND site = ${r} AND revision = ${H})`);let ct=s`tenant = ${a} AND state = 'queued' AND expires_at > ${$}`,dt=s`tenant = ${a} AND created > ${$} - ${_t}`,lt=s`principal = ${q}`,ut=s`expires_at - ${$}`,pt=s`created + ${_t} - ${$}`,ft=[[ct,ut,Kn],[dt,pt,Yn],[V(ct,lt),ut,Vn],[V(dt,lt),pt,Zn]],jn=V(...ft.map(([J,,Se])=>s`(SELECT count(*) FROM operations WHERE ${J}) < ${Se}`)),[Fn,qn,Un,Pn]=ft.map(([J,Se,Te])=>s`coalesce((SELECT ${Se} FROM operations WHERE ${J} ORDER BY 1 DESC LIMIT 1 OFFSET ${Te-1}), 0)`);await I.completeLeftTest({tenant:a,site:r});let le=await y({claimId:i,event:"operation.submit",tenant:a,site:r,subject:i,actor:{kind:"token",name:k}},V(...qe,jn),J=>[s`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${i}, ${a}, ${q}, ${r}, ${o}, ${X}, 'queued', ${$}, ${$},
          ${p}, ${h}, ${k}, ${Q}, ${R}, ${x}, ${H}
        WHERE ${J}`],c);if(!["refused","stored"].includes(le.kind))return le;let Ue=le.kind==="stored"?{kind:"unknown",claimId:i}:le;try{let J=await E(s`SELECT * FROM operations WHERE tenant = ${a} AND principal = ${q}
          AND key = ${o} AND ${te}`);if(!J){let Te=le.kind==="refused"&&await E(s`SELECT max(${Fn}, ${qn}, ${Un}, ${Pn}) AS wait WHERE ${V(...qe)}`);return Te?.wait>0?{kind:"limited",retryAfter:Te.wait}:Ue}return J.digest===X&&J.required_action===h&&J.requester_token===k&&J.change_id===R?{kind:"existing",operation:J}:{kind:"conflict"}}catch{return Ue===le?{kind:"unavailable"}:Ue}},cancel({claimId:i,tenant:a,site:r,operationId:o,requesterDigest:p}){A({tenant:a,site:r,operationId:o,requesterDigest:p},{...g,operationId:"uuid",requesterDigest:"digest"});let h=Ee({token:p,tenant:a,principal:s`o.principal`,site:r,action:s`o.required_action`});return d({claimId:i,event:"operation.cancel",tenant:a,site:r,subject:o,actor:{kind:"token",name:p}},b(a,r,o,s`o.state = 'queued' AND ${h}`),k=>[s`UPDATE operations SET state = 'cancelled', updated = ${$} WHERE id = ${o} AND ${k}`])},expire({claimId:i,actor:a,tenant:r,site:o,operationId:p}){return A({actor:a,tenant:r,site:o,operationId:p},{actor:"id",...g,operationId:"uuid"}),d({claimId:i,event:"operation.expire",tenant:r,site:o,subject:p,actor:a},b(r,o,p,s`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${$})`),h=>[s`UPDATE operations SET state = 'expired', updated = ${$} WHERE id = ${p} AND ${h}`])},claim({claimId:i,tenant:a,site:r,operationId:o,approvalId:p,configRevision:h}){A({tenant:a,site:r,operationId:o,approvalId:p,configRevision:h},{...g,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let k=Ee({token:s`a.approver_token`,tenant:s`a.tenant`,principal:s`a.approver`,site:s`a.site`,action:N.approve});return d({claimId:i,event:"operation.claim",tenant:a,site:r,subject:o,actor:{kind:"approval",name:p}},b(a,r,o,V(f,It,_e,ze,Re,Ct,s`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${p} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${$}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${h}
          AND ${k})`)),w=>[s`UPDATE approvals SET consumed_at = ${$}, consumed_claim = ${i}
          WHERE id = ${p} AND consumed_at IS NULL AND ${w}`,s`UPDATE operations SET state = 'running', run_claim = ${i}, updated = ${$}
          WHERE id = ${o} AND state = 'queued' AND ${w}`])},finish({claimId:i,actor:a,tenant:r,site:o,operationId:p,runClaimId:h,state:k,result:w}){return A({actor:a,tenant:r,site:o,operationId:p,runClaimId:h},{actor:"id",...g,operationId:"uuid",runClaimId:"uuid"}),k!=="unknown"&&A({state:k},{state:"outcome"}),d({claimId:i,event:"operation."+k,tenant:r,site:o,subject:p,actor:a},b(r,o,p,s`o.state = 'running' AND o.run_claim = ${h}`),R=>[s`UPDATE operations SET state = ${k}, result = ${JSON.stringify(ge(w))}, updated = ${$}
          WHERE id = ${p} AND state = 'running' AND ${R}`])},completeTest({claimId:i,tenant:a,site:r,operationId:o,runClaimId:p}){return A({tenant:a,site:r,operationId:o,runClaimId:p},{...g,operationId:"uuid",runClaimId:"uuid"}),d({claimId:i,event:"operation.completed",tenant:a,site:r,subject:o,actor:{kind:"service",name:"test-change"}},b(a,r,o,s`o.state = 'running' AND o.run_claim = ${p}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),h=>[s`UPDATE operations SET state = 'completed', result = ${JSON.stringify(ge({code:0,ok:!0}))},
        updated = ${$} WHERE id = ${o} AND state = 'running' AND ${h}`])},async completeLeftTest({tenant:i,site:a}){A({tenant:i,site:a},g);try{let r=await E(s`SELECT id, run_claim FROM operations WHERE tenant = ${i} AND site = ${a}
          AND state = 'running' AND required_action = ${N.testChange}`);return r?await I.completeTest({claimId:Z(),tenant:i,site:a,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:i,actor:a,tenant:r,site:o,operationId:p}){return A({actor:a,tenant:r,site:o,operationId:p},{actor:"id",...g,operationId:"uuid"}),d({claimId:i,event:"operation.recover",tenant:r,site:o,subject:p,actor:a},b(r,o,p,s`o.state = 'running'`),h=>[s`UPDATE operations SET state = 'unknown', updated = ${$}
          WHERE id = ${p} AND state = 'running' AND ${h}`])},settle({claimId:i,actor:a,tenant:r,site:o,operationId:p,state:h}){return A({actor:a,tenant:r,site:o,operationId:p,state:h},{actor:"id",...g,operationId:"uuid",state:"outcome"}),d({claimId:i,event:"operation.settle",tenant:r,site:o,subject:p,actor:a},b(r,o,p,s`o.state = 'unknown'`),k=>[s`UPDATE operations SET state = ${h}, updated = ${$}
          WHERE id = ${p} AND state = 'unknown' AND ${k}`])}},z={issue({claimId:i,tenant:a,site:r,operationId:o,approverDigest:p,configRevision:h,ttl:k}){A({tenant:a,site:r,operationId:o,approverDigest:p,configRevision:h},{...g,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let w=ue(k,G.approval),R=xt(p);return d({claimId:i,event:"approval.issue",tenant:a,site:r,subject:o,actor:{kind:"token",name:p}},b(a,r,o,V(f,_e,It,ze,Re,Ee({token:p,tenant:a,principal:R,site:r,action:N.approve}),s`${R} <> o.principal`)),x=>[s`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${i}, ${R}, o.principal, o.tenant, o.site, o.id, ${w},
            o.digest, ${h}, o.required_action, o.requester_token, ${p}
          FROM operations o WHERE o.id = ${o} AND ${x}`])}},O=(i,a,r)=>s`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${i} AND e.site = ${a} AND e.state = 'active' AND e.revision = ${r})`,Y=(i,a,r)=>s`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${i} AND l.site = ${a} AND l.used_claim IS NULL
      AND l.expires_at > ${$} AND ${O(i,a,s`l.enrollment_revision`)})`,de=(i,a,r)=>s`UPDATE challenges SET used_claim = ${a}
    WHERE digest = ${i} AND used_claim IS NULL AND ${r}`;function re(i,a){let{claimId:r,tenant:o,site:p,operationId:h,challengeDigest:k,credentialId:w,signCount:R,backupState:x}=a;A({tenant:o,site:p,operationId:h,challengeDigest:k,credentialId:w,signCount:R,backupState:x},{...g,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let H=i==="confirm",C=s`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${w} AND k.enabled = 1
      AND (${R} > k.sign_count OR (${R} = 0 AND k.sign_count = 0)))`,Q=s`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${k}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${i} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${$})`,X=[_e,Re,C,Q],q=s`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${w} AND g.action = o.required_action)`;return H&&X.push(f,lr,q,ze,Ct),d({claimId:r,event:"operation."+i,tenant:o,site:p,subject:h,actor:{kind:"passkey",name:w}},b(o,p,h,V(...X)),te=>[de(k,r,te),s`UPDATE passkeys SET sign_count = ${R}, backup_state = ${Number(x)}
        WHERE tenant = ${o} AND site = ${p} AND credential_id = ${w} AND ${te}`,H?s`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${$}
          WHERE id = ${h} AND state = 'queued' AND ${te}`:s`UPDATE operations SET state = 'refused', updated = ${$}
          WHERE id = ${h} AND state = 'queued' AND ${te}`])}let it=i=>s`${i} AND used_claim IS NULL AND expires_at > ${$}`,Fe=i=>s`(SELECT count(*) FROM challenges WHERE ${it(i)}) < ${Gn}`,ot=i=>({optional:s`DELETE FROM challenges WHERE ${i} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${$} ORDER BY expires_at LIMIT ${Qn})`}),In={issue({claimId:i,actor:a,tenant:r,site:o,purpose:p,digest:h,ttl:k,operationId:w=null,linkDigest:R=null}){A({actor:a,tenant:r,site:o,digest:h},{actor:"id",...g,digest:"digest"});let x=ue(k,G.challenge),H={claimId:i,event:"challenge."+p,tenant:r,site:o,subject:h,actor:{kind:"page",name:a}};if(p==="register"&&w===null)return A({linkDigest:R},{linkDigest:"digest"}),d(H,s`${Y(r,o,R)} AND ${Fe(s`link_digest = ${R}`)}`,C=>[ot(C),s`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${h}, l.tenant, l.site, ${p}, l.digest, l.enrollment_revision, ${x}
            FROM registration_links l WHERE l.digest = ${R} AND ${C}`]);if(!["confirm","refuse"].includes(p)||R!==null)throw new Error("Invalid store input: purpose");return A({operationId:w},{operationId:"uuid"}),d(H,b(r,o,w,V(_e,Re,s`o.enrollment_revision IS NOT NULL`,Fe(s`operation_id = ${w}`))),C=>[ot(C),s`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${h}, o.tenant, o.site, ${p}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${x}
          FROM operations o WHERE o.id = ${w} AND ${C}`])},async retryAfter(i,a,{operationId:r=null,linkDigest:o=null}){if(A({tenant:i,site:a},g),r===null==(o===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?A({linkDigest:o},{linkDigest:"digest"}):A({operationId:r},{operationId:"uuid"});let p=r===null?s`link_digest = ${o}`:s`operation_id = ${r}`;return(await E(s`SELECT min(expires_at) - ${$} AS wait FROM challenges
        WHERE tenant = ${i} AND site = ${a} AND ${it(p)} AND NOT ${Fe(p)}`)).wait},async startedWith({tenant:i,site:a,operationId:r,challengeDigest:o,credentialId:p}){return A({tenant:i,site:a,operationId:r,challengeDigest:o,credentialId:p},{...g,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await E(s`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${i} AND o.site = ${a}
          AND c.digest = ${o}
          AND a.actor = ${"passkey:"+p}`)!=null},confirm:i=>re("confirm",i),refuse:i=>re("refuse",i)},st=(i,a,r,o)=>s`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${i} AND r.site = ${a} AND r.state = 'pending' AND ${o})`,Cn={get:(i,a,r)=>E(s`SELECT * FROM passkeys WHERE tenant = ${i}
      AND site = ${a} AND credential_id = ${r}`),list:(i,a)=>m(s`SELECT * FROM passkeys WHERE tenant = ${i} AND site = ${a} ORDER BY created, credential_id`),pending:(i,a)=>m(s`SELECT * FROM pending_registrations WHERE tenant = ${i} AND site = ${a}
      AND state = 'pending' AND expires_at > ${$} ORDER BY expires_at, id`),issueLink({claimId:i,actor:a,tenant:r,site:o,principal:p,digest:h,ttl:k}){A({actor:a,tenant:r,site:o,principal:p,digest:h},{actor:"id",...g,principal:"id",digest:"digest"});let w=ue(k,G.link);return d({claimId:i,event:"passkey.link",tenant:r,site:o,subject:h,actor:a},s`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${p})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${o} AND state = 'active')`,R=>[s`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${h}, e.tenant, e.site, ${p}, e.revision, ${w}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${o} AND ${R}`])},async register({claimId:i,tenant:a,site:r,linkDigest:o,challengeDigest:p,credentialId:h,publicKey:k,signCount:w,backupEligible:R,backupState:x,ttl:H}){A({tenant:a,site:r,linkDigest:o,challengeDigest:p,credentialId:h,publicKey:k,signCount:w,backupEligible:R,backupState:x},{...g,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let C=ue(H,G.registration),Q=await Je(k);return d({claimId:i,event:"passkey.register",tenant:a,site:r,subject:i,actor:{kind:"link",name:o}},V(Y(a,r,o),s`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${p}
        AND c.purpose = 'register' AND c.link_digest = ${o} AND c.tenant = ${a} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${$})`),X=>[de(p,i,X),s`UPDATE registration_links SET used_claim = ${i}
          WHERE digest = ${o} AND used_claim IS NULL AND ${X}`,s`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${i}, l.digest, l.tenant, l.site, l.principal, ${h}, ${k}, ${Q},
            ${w}, ${Number(R)}, ${Number(x)}, l.enrollment_revision, ${C}, 'pending'
          FROM registration_links l WHERE l.digest = ${o} AND ${X}`])},accept({claimId:i,actor:a,tenant:r,site:o,pendingId:p,code:h}){return A({actor:a,tenant:r,site:o,pendingId:p,code:h},{actor:"id",...g,pendingId:"uuid",code:"id"}),d({claimId:i,event:"passkey.accept",tenant:r,site:o,subject:p,actor:a},st(r,o,p,s`r.short_code = ${h} AND r.expires_at > ${$}
          AND ${O(r,o,s`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),k=>[s`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${p} AND state = 'pending' AND ${k}`,s`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${$}
            FROM pending_registrations r WHERE r.id = ${p} AND ${k}`])},refuse({claimId:i,actor:a,tenant:r,site:o,pendingId:p}){return A({actor:a,tenant:r,site:o,pendingId:p},{actor:"id",...g,pendingId:"uuid"}),d({claimId:i,event:"passkey.refuse",tenant:r,site:o,subject:p,actor:a},st(r,o,p,s`1 = 1`),h=>[s`UPDATE pending_registrations SET state = 'refused' WHERE id = ${p} AND ${h}`])},disable({claimId:i,actor:a,tenant:r,site:o,credentialId:p}){A({actor:a,tenant:r,site:o,credentialId:p},{actor:"id",...g,credentialId:"blob"});let h=s`tenant = ${r} AND site = ${o} AND credential_id = ${p}`;return d({claimId:i,event:"passkey.disable",tenant:r,site:o,subject:p,actor:a},s`EXISTS (SELECT 1 FROM passkeys WHERE ${h} AND enabled = 1)`,k=>[s`UPDATE passkeys SET enabled = 0 WHERE ${h} AND ${k}`])},enable({claimId:i,actor:a,tenant:r,site:o,credentialId:p,host:h}){A({actor:a,tenant:r,site:o,credentialId:p,host:h},{actor:"id",...g,credentialId:"blob",host:"host"});let k=s`k.tenant = ${r} AND k.site = ${o} AND k.credential_id = ${p}`,w=s`json_extract(r.subject, '$[2]')`;return d({claimId:i,event:"passkey.enable",tenant:r,site:o,subject:p,actor:a},s`EXISTS (SELECT 1 FROM passkeys k WHERE ${k} AND k.enabled = 0
          AND (SELECT ${w} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${h}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${w} <> ${h}
            AND r.at > k.created - ${er})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,R=>[s`UPDATE passkeys AS k SET enabled = 1 WHERE ${k} AND ${R}`])}},Ae=i=>s`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${i})`,pe=(i,a)=>s`UPDATE writer_authority SET generation = ${n+1}, phase = ${i}
    WHERE singleton = 1 AND ${a}`,we=(i,a)=>{if(A({other:i,snapshot:a},{other:"id",snapshot:"digest"}),i===t)throw new Error("Invalid store input: other");return JSON.stringify([i,a])},Ln={get:()=>E(s`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:i,actor:a}){return A({actor:a},{actor:"id"}),d({claimId:i,event:"writer.initialize",subject:t+"/1",actor:a},s`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[s`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],s`1 = 1`)},advance({claimId:i,actor:a,phase:r,idle:o=!1}){if(A({actor:a,idle:o},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return d({claimId:i,event:"writer."+r,subject:t+"/"+(n+1),actor:a},s`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Dt} AND (${+!o} = 1 OR ${Ot})`,p=>[pe(r,p)],s`1 = 1`)}},Mn={retire({claimId:i,actor:a,destination:r,snapshot:o,last:p}){return A({actor:a,last:p},{actor:"id",last:"digest"}),d({claimId:i,event:"writer.moved",subject:we(r,o),actor:a},s`${Dt} AND ${Ot} AND ${$e(p)}`,h=>[pe("paused",h),vt(h)],Ae("paused"))},open({claimId:i,actor:a,source:r,snapshot:o,last:p}){return A({actor:a,last:p},{actor:"id",last:"digest"}),d({claimId:i,event:"writer.open",subject:we(r,o),actor:a},s`${De} = 'store.restore' AND ${$e(p)}`,h=>[pe("active",h)],Ae("paused"))},abandon({claimId:i,actor:a,source:r,snapshot:o,last:p,phase:h}){return A({actor:a,last:p},{actor:"id",last:"digest"}),d({claimId:i,event:"writer.abandoned",subject:we(r,o),actor:a},s`${De} IN ('store.restore', 'writer.open') AND ${$e(p)}`,k=>[pe("paused",k),vt(k)],Ae(h))},reclaim({claimId:i,actor:a,destination:r,snapshot:o,last:p}){return A({actor:a,last:p},{actor:"id",last:"digest"}),d({claimId:i,event:"writer.reclaimed",subject:we(r,o),actor:a},s`${De} = 'writer.moved' AND ${$e(p)}`,h=>[pe("active",h)],Ae("paused"))}};async function Hn(i){A({claimId:i},{claimId:"uuid"});try{let a=await E(s`SELECT event, subject FROM audit WHERE claim_id = ${i}`);return a?{kind:"won",claimId:i,event:a.event,subject:a.subject}:{kind:"unknown",claimId:i}}catch{return{kind:"unknown",claimId:i}}}let Wn={list:i=>m(s`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${i} ORDER BY a.seq`),async verify({pageSize:i=500,count:a=null}={}){A({pageSize:i},{pageSize:"positive"}),a!==null&&A({count:a},{count:"positive"});let r=sr,o=0;for(;;){let p=a===null?i:Math.min(i,a-r.count),h=await m(s`SELECT * FROM audit WHERE seq > ${o} ORDER BY seq LIMIT ${p}`);for(let k of h){let w=await cr(r,k);if(w.reason)return{ok:!1,seq:k.seq,claimId:k.claim_id,reason:w.reason};r=w,o=k.seq}if(r.count===a)return{ok:!0,...r};if(h.length<p)return a!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:Mn,store:{auth:Tt((i,a)=>m({sql:i,params:a})," AND expires_at > "+$.sql),tenants:T,principals:D,sites:j,tokens:M,grants:P,enrollments:B,policies:v,operations:I,approvals:z,challenges:In,passkeys:Cn,writers:Ln,audit:Wn,resolve:Hn}}}var Ge=(e,t)=>ur(e,t).store;async function jt(e,{tenant:t,site:n,operationId:c}){try{let u=await e.operations.get(t,n,c);if(u?.required_action!==N.testChange)return{kind:"refused"};if(u.state==="completed")return{kind:"completed"};if(u.state!=="running")return{kind:"refused"};let{kind:l}=await e.operations.completeTest({claimId:Z(),tenant:t,site:n,operationId:c,runClaimId:u.run_claim});return l==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,c)).state==="completed"?"completed":l}}catch{return{kind:"unavailable"}}}var ne=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},S=(e,t)=>{if(!e)throw new ne(t)};function oe(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function ie(e){S(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return S(oe(t)===e,"malformed"),t}var qt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),Ye=(e,t)=>e.length===t.length&&e.every((n,c)=>n===t[c]);function ve(e,t,n){S(n<8&&t<e.length,"malformed");let c=e[t]>>5,u=e[t]&31,l=t+1,f=u;if(c===7)return S(u>=20&&u<=22,"malformed"),[[!1,!0,null][u-20],l];if(u>=24){S(u<=26,"malformed");let y=1<<u-24;S(l+y<=e.length,"malformed"),f=0;for(let d of e.subarray(l,l+y))f=f*256+d;S(f>=[24,256,65536][u-24],"malformed"),l+=y}if(c===0)return[f,l];if(c===1)return[-1-f,l];if(c===2||c===3){S(f<=e.length-l,"malformed");let y=e.subarray(l,l+f);return[c===2?y:Pt(y),l+f]}S(c!==6,"malformed");let m=()=>{let[y,d]=ve(e,l,n+1);return l=d,y};if(c===4){let y=[];for(let d=0;d<f;d++)y.push(m());return[y,l]}let E=new Map;for(let y=0;y<f;y++){let d=m();S(["string","number"].includes(typeof d)&&!E.has(d),"malformed"),E.set(d,m())}return[E,l]}function Ut(e){let[t,n]=ve(e,0,0);return S(n===e.length,"malformed"),t}function Pt(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new ne("malformed")}}function Bt(e,{type:t,challenge:n,origin:c}){let u=Pt(e),l;try{l=JSON.parse(u)}catch{throw new ne("malformed")}S(l!==null&&typeof l=="object"&&!Array.isArray(l)&&JSON.stringify(l)===u.replaceAll("\\/","/"),"malformed"),S(l.type===t,"type"),S(typeof n=="string"&&n.length>0&&l.challenge===n,"challenge"),S(typeof c=="string"&&l.origin===c,"origin"),S((l.crossOrigin===void 0||l.crossOrigin===!1)&&l.topOrigin===void 0,"cross_origin")}async function zt(e,t,n){S(e.length>=37,"malformed"),S(typeof t=="string"&&t.length>0&&Ye(e.subarray(0,32),await qt(new TextEncoder().encode(t))),"rp_id");let c=e[32];S(c&1,"user_presence"),S(c&4,"user_verification");let u=!!(c&8),l=!!(c&16);S(u||!l,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);S(!!(c&64)===n,"malformed");let m={signCount:f,backupEligible:u,backupState:l},E=37;if(n){S(e.length>=55,"malformed");let y=e[53]*256+e[54];E=55+y,S(y>=1&&y<=1023&&E<e.length,"credential_id"),m.credentialId=e.subarray(55,E);let[,d]=ve(e,E,0);m.publicKey=e.subarray(E,d),E=d}if(c&128){let[y,d]=ve(e,E,0);S(y instanceof Map,"malformed"),E=d}return S(E===e.length,"malformed"),m}var Ke=2n**256n-2n**224n+2n**192n+2n**96n-1n,pr=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,Ft=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function fr(e,t){return e<Ke&&t<Ke&&(t*t-e*e*e+3n*e-pr)%Ke===0n}async function Xt(e){let t=Ut(e);S(t instanceof Map,"public_key");let n=(E,y)=>{let d=t.get(E);return S(d instanceof Uint8Array&&(y===void 0||d.length===y),"public_key"),d},c=t.get(3);S(c===-7||c===-257,"algorithm");let u,l,f,m;if(c===-7){S(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let E=n(-2,32),y=n(-3,32);S(fr(Ft(E),Ft(y)),"public_key"),u="raw",l=Uint8Array.from([4,...E,...y]),f={name:"ECDSA",namedCurve:"P-256"}}else{let E=n(-1),y=n(-2);m=E.length,S(t.size===4&&t.get(1)===3&&E.length>=256&&E.length<=512&&E[0]>=(E.length===256?128:1)&&E.at(-1)%2===1&&Ye(y,[1,0,1]),"public_key"),u="jwk",l={kty:"RSA",n:oe(E),e:oe(y)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:c,signatureLength:m,key:await crypto.subtle.importKey(u,l,f,!1,["verify"])}}catch{throw new ne("public_key")}}function hr(e){let t=new Uint8Array(64);S(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let c of[32,64]){let u=e[n+1],l=e.subarray(n+2,n+2+u);S(e[n]===2&&u>=1&&u<=33&&l.length===u,"signature");let f=l[0]===0;S(l[0]<128&&(f?u>1&&l[1]>=128:u<=32),"signature");let m=f?l.subarray(1):l;t.set(m,c-m.length),n+=2+u}return S(n===e.length,"signature"),t}async function gr(e,t,n){let{algorithm:c,signatureLength:u,key:l}=await Xt(e),f;c===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},l,hr(t),n):(S(t.length===u,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",l,t,n)),S(f===!0,"signature")}async function Jt({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:c,origin:u,rpId:l}){Bt(ie(t),{type:"webauthn.create",challenge:c,origin:u});let f=Ut(ie(n));S(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let m=await zt(f.get("authData"),l,!0);return S(Ye(m.credentialId,ie(e)),"credential_id"),await Xt(m.publicKey),{credentialId:e,publicKey:oe(m.publicKey),signCount:m.signCount,backupEligible:m.backupEligible,backupState:m.backupState}}async function Gt({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:c,challenge:u,origin:l,rpId:f,passkey:m}){S(typeof m?.credentialId=="string"&&e===m.credentialId,"credential_id");let E=ie(t),y=ie(n);Bt(E,{type:"webauthn.get",challenge:u,origin:l});let{signCount:d,backupEligible:g,backupState:b}=await zt(y,f,!1);S(g===m.backupEligible,"backup_flags");let T=new Uint8Array(y.length+32);return T.set(y),T.set(await qt(E),y.length),await gr(ie(m.publicKey),ie(c),T),S(d>m.signCount||d===0&&m.signCount===0,"counter"),{signCount:d,backupState:b}}var Er=Object.freeze(["register","confirm","refuse"]),mr=Er.slice(1),Ve=()=>oe(crypto.getRandomValues(new Uint8Array(32))),Yt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),se=async e=>Array.from(await Yt(e),t=>t.toString(16).padStart(2,"0")).join(""),xe=/^[A-Za-z0-9_-]{43}$/,Kt=/^[A-Za-z0-9_-]{1,256}$/,yr=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Ze(e,t,...n){return oe(await Yt(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function br(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var Le=class extends Error{},U=(e,t)=>{if(!e)throw new Le(t)},Ie=e=>async t=>{try{return await e(t)}catch(n){return n instanceof Le?{kind:"refused",reason:n.message}:n instanceof ne?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Vt({store:e,origin:t,rpId:n,accepts:c=[N.testChange]}){let u=new URL(t);if(u.origin!==t||u.hostname!==n||u.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function l(d){let g=await d;return g.kind==="unknown"&&(g=await e.resolve(g.claimId)),g.kind}async function f(d,g,b,T){let _=await l(d);if(_==="won")return null;if(_!=="refused")return{kind:_};let D=await e.challenges.retryAfter(g,b,T);return U(D!==null,"store"),{kind:"limited",retryAfter:D}}async function m(d,g){U(Kt.test(d)&&Kt.test(g),"input");let b=await e.enrollments.get(d,g);return U(b?.state==="active","enrollment"),U(br(b.admin_origin,n),"admin_host"),b}async function E(d,g,b,T){U(mr.includes(T),"purpose"),U(yr.test(b),"input");let _=await e.operations.get(d,g,b);return U(_&&c.includes(_.required_action),"operation"),_}let y=(d,g,b)=>Ze(d,g,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Ie(async({tenant:d,site:g,link:b})=>{U(xe.test(b),"input");let T=await m(d,g),_=Ve(),D=await se(b),j=await Ze(_,"register",d,g,D),M=await f(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:d,site:g,purpose:"register",digest:await se(j),linkDigest:D,ttl:G.challenge}),d,g,{linkDigest:D});return M||{kind:"ok",nonce:_,adminOrigin:T.admin_origin,options:{challenge:j,rp:{id:n,name:"Pagefeather management at "+u.host},user:{id:Ve(),name:g,displayName:g},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:G.challenge}}}),finishRegistration:Ie(async({tenant:d,site:g,link:b,nonce:T,credentialId:_,clientDataJSON:D,attestationObject:j})=>{U(xe.test(b)&&xe.test(T),"input"),await m(d,g);let M=await se(b),F=await Ze(T,"register",d,g,M),P=await Jt({credentialId:_,clientDataJSON:D,attestationObject:j,challenge:F,origin:t,rpId:n}),B=Z(),v=await l(e.passkeys.register({claimId:B,tenant:d,site:g,linkDigest:M,challengeDigest:await se(F),...P,ttl:G.registration}));return U(v!=="refused","store"),v!=="won"?{kind:v}:{kind:"ok",pendingId:B,shortCode:await Je(P.publicKey)}}),beginDecision:Ie(async({tenant:d,site:g,operationId:b,purpose:T})=>{let _=await m(d,g),D=await E(d,g,b,T),j=await e.policies.get(d,g),M=Ve(),F=await y(M,T,D),P=await f(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:d,site:g,purpose:T,digest:await se(F),operationId:b,ttl:G.challenge}),d,g,{operationId:b});return P||{kind:"ok",nonce:M,options:{challenge:F,rpId:n,allowCredentials:[],userVerification:"required",timeout:G.challenge},change:{operationId:b,changeId:D.change_id,action:D.required_action,request:JSON.parse(D.request),digest:D.digest,created:D.created,expiresAt:D.expires_at,adminOrigin:_.admin_origin,onePersonConfirms:j?.self_confirm===1}}}),finishDecision:Ie(async({tenant:d,site:g,operationId:b,purpose:T,nonce:_,credentialId:D,clientDataJSON:j,authenticatorData:M,signature:F})=>{U(xe.test(_),"input");let P=await m(d,g),B=await E(d,g,b,T),v=await e.passkeys.get(d,g,D);U(v?.enabled===1,"passkey");let I=await y(_,T,B),z=T==="confirm"&&B.required_action===N.testChange&&["running","completed"].includes(B.state),{signCount:O,backupState:Y}=await Gt({credentialId:D,clientDataJSON:j,authenticatorData:M,signature:F,challenge:I,origin:t,rpId:n,passkey:{credentialId:v.credential_id,publicKey:v.public_key,signCount:z?0:v.sign_count,backupEligible:v.backup_eligible===1}});if(z)U(await e.challenges.startedWith({tenant:d,site:g,operationId:b,challengeDigest:await se(I),credentialId:D}),"store");else{T==="confirm"&&await e.operations.completeLeftTest({tenant:d,site:g});let re=await l(e.challenges[T]({claimId:Z(),tenant:d,site:g,operationId:b,challengeDigest:await se(I),credentialId:D,signCount:O,backupState:Y}));if(U(re!=="refused","store"),re!=="won")return{kind:re}}let de="refused";return T==="confirm"&&(de=(await jt(e,{tenant:d,site:g,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:B.change_id,state:de,final:de!=="running",adminOrigin:P.admin_origin}})})}var kr={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Zt=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ee=(e,t)=>Zt(kr[e],{error:{kind:e,retryAfter:t}}),Qt=()=>ee("unavailable"),Ar=16384;async function wr(e){let t=e.body?.getReader(),n=[],c=0;for(;t;){let{done:f,value:m}=await t.read();if(f)break;if(c+=m.length,c>Ar)return t.cancel().catch(()=>{}),null;n.push(m)}let u=new Uint8Array(c),l=0;for(let f of n)u.set(f,l),l+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(u)}var Ce=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(c,{flow:u,params:{tenant:l,site:f}}){if(c.method!=="POST")return ee("method_not_allowed");if(c.headers.has("authorization")||new URL(c.url).search)return ee("invalid_request");if(c.headers.get("sec-fetch-site")!=="same-origin"||c.headers.get("origin")!==u.origin)return ee("wrong_origin");if(c.headers.get("content-type")!=="application/json")return ee("unsupported_media_type");let m;try{let g=await wr(c);if(g===null)return ee("too_large");if(m=JSON.parse(g),JSON.stringify(m)!==g||Object.keys(m).sort().join()!==[...n].sort().join()||!Object.values(m).every(b=>typeof b=="string"))return ee("invalid_request")}catch{return ee("invalid_request")}let E=await u[t]({...m,tenant:l,site:f});if(E.kind!=="ok")return ee(E.kind,E.retryAfter);let{kind:y,...d}=E;return Zt(200,d)}}),en=Object.freeze([Ce("registration/begin","beginRegistration",["link"]),Ce("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Ce("decision/begin","beginDecision",["operationId","purpose"]),Ce("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var Sr=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),Qe="text/javascript; charset=utf-8",Tr=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",mt]],["/assets/pages/ui.js",[Qe,yt]],["/assets/pages/register.js",[Qe,bt]],["/assets/pages/confirm.js",[Qe,kt]]]),Nr={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},ce=e=>String(e).replace(/[&<>"']/g,t=>Nr[t]);function nn({title:e,module:t,data:n,main:c}){let u=Object.entries(n).map(([l,f])=>" data-"+l+'="'+ce(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${ce(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${ce(t)}"><\/script>
</head>
<body>
<main${u.join("")}>
<h1>${ce(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${c}
</main>
</body>
</html>
`}var rn=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",an=(e,t)=>`<dt>Tenant</dt><dd class="stored">${ce(e)}</dd>
<dt>Site</dt><dd class="stored">${ce(t)}</dd>`,$r=(e,t,n)=>nn({title:"Register a passkey",module:"register.js",data:{api:rn(t,n)},main:`<p class="note">This passkey is tied to the host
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
</section>`}),Rr=(e,t,n)=>nn({title:"Confirm a change",module:"confirm.js",data:{api:rn(e,t),operation:n},main:`<div id="change" hidden>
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
</section>`}),Me="([A-Za-z0-9_-]{1,256})",_r="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Dr=new RegExp("^/changes/"+Me+"/"+Me+"/"+_r+"$"),Or=en.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",Me).replace("{site}",Me)+"$")})),on=(e,t)=>new Response(t,{headers:{...Sr,"content-type":e}}),tn=e=>on("text/html; charset=utf-8",e);function sn({flow:e,ready:t=async()=>{}}){return async n=>{let c=new URL(n.url).pathname;for(let{route:f,pattern:m}of Or){let E=m.exec(c);if(E){try{await t()}catch{return Qt()}return await f.handle(n,{flow:e,params:{tenant:E[1],site:E[2]}})}}if(n.method!=="GET")return null;let u=Tr.get(c);if(u)return on(...u);let l=wt.exec(c);return l?tn($r(e,l[1],l[2])):(l=Dr.exec(c),l?tn(Rr(l[1],l[2],l[3])):null)}}var me=Object.freeze([he]),He=1024,vr=36e5,K=(e,t)=>[e,{error:{kind:t}}];async function xr(e){let t=e.body?.getReader(),n=new Uint8Array(He),c=0;for(;t;){let{done:u,value:l}=await t.read();if(u)break;if(c+l.length>He)return t.cancel().catch(()=>{}),null;n.set(l,c),c+=l.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,c))}async function cn(e,t){if(new URL(e.url).search)return K(400,"invalid_query");let n;try{n=await xr(e)}catch{return K(400,"invalid_request")}return n===null?K(413,"too_large"):t.includes(n)?null:K(400,"invalid_request")}async function Ir(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),c=>c.toString(16).padStart(2,"0")).join("")}async function dn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var et=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function ln(e,{tenant:t,site:n,caller:c,request:u}){if(u.headers.get("content-type")!=="application/json")return K(415,"unsupported_media_type");let l=await cn(u,me);if(l)return l;let f=u.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return K(400,"invalid_idempotency_key");let m=await e.enrollments.get(t,n),E=await e.policies.get(t,n),y=await dn(e,e.operations.submit({claimId:Z(),tenant:t,site:n,key:f,request:me[0],action:N.testChange,requesterDigest:c.digest,ttl:vr,changeId:await Ir(c.principal,f),enrollmentRevision:m?.revision??1,policyRevision:E?.revision??1}));if(y.kind==="won")return[201,{operationId:y.claimId,state:"queued"}];if(y.kind==="existing")return[200,{operationId:y.operation.id,state:y.operation.state}];if(y.kind==="limited")return[...K(429,"limited"),{"retry-after":String(Math.ceil(y.retryAfter/1e3))}];let d={conflict:409,refused:409,unsupported:409}[y.kind];return d?K(d,y.kind):K(503,"store_unavailable")}async function un(e,{tenant:t,site:n,id:c,caller:u,request:l}){let f=await cn(l,[""]);if(f)return f;let m=await e.operations.get(t,n,c);if(!et(m,u))return K(404,"not_found");let E=[200,{operationId:c,state:"cancelled"}];if(m.state==="cancelled")return E;let{kind:y}=await dn(e,e.operations.cancel({claimId:Z(),tenant:t,site:n,operationId:c,requesterDigest:u.digest}));return y==="won"?E:y==="refused"?K(409,"refused"):K(503,"store_unavailable")}var hn=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead}],Cr={operationId:{type:"string"},state:{type:"string"}},pn={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+He+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},tt=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Cr}}}}),Lr=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+me.join(" or "),enum:me.map(e=>JSON.parse(e))}}}},responses:{...pn,200:tt("The operation of an earlier request with this key"),201:tt("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...pn,200:tt("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function Mr({writes:e=!1}={}){let t={};for(let n of hn){let c=[...n.path.matchAll(/\{(\w+)\}/g)].map(u=>({name:u[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&c.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:c,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:c,...u}of e?Lr:[]){let l=[...n.matchAll(/\{(\w+)\}/g)].map(f=>({name:f[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...l,...c],security:[{bearer:[]}],...u}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function fn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?ge(JSON.parse(e.result)):null),n}function L(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function gn({auth:e,operations:t,siteStatus:n,writeStore:c,origin:u,ready:l=async()=>{}}){let f=c&&u?.rpId?sn({flow:Vt({store:c,origin:u.origin,rpId:u.rpId}),ready:l}):void 0,m=async(d,g,b,T)=>{let _=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(d.headers.get("authorization")??"")?.[1];return gt(e,_,{tenant:g,site:b,action:T})},E=async(...d)=>{try{await l()}catch{return{allowed:!1,kind:"store_unavailable"}}return m(...d)},y=({kind:d})=>L({unauthenticated:401,forbidden:403,store_unavailable:503}[d]??503,{error:{kind:d}});return async d=>{let g=await f?.(d);if(g)return g;let b=new URL(d.url).pathname;if(d.method==="GET"&&b==="/api/v1/health")return L(200,{version:"1",status:"ok"});if(d.method==="GET"&&b==="/api/v1/openapi.json")return L(200,Mr({writes:!!c}));let T=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(b);if(d.method==="GET"&&T){let[,v,I]=T,z=hn.find(Y=>Y.path.endsWith("/status")),O=await E(d,v,I,z.action);if(!O.allowed)return y(O);if(new URL(d.url).search||d.body)return L(400,{error:{kind:"invalid_query"}});if(!n)return L(503,{error:{kind:"unavailable"}});try{let Y=await n(v,I,{signal:d.signal,principal:O.principal,digest:O.digest});return Y.kind==="not_found"?L(404,{error:{kind:"not_found"}}):Y.kind!=="status"?L(503,{error:{kind:Y.kind}}):L(200,Y)}catch{return L(503,{error:{kind:"unavailable"}})}}let _=c&&d.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(b);if(_){let[,v,I,z]=_,O=await E(d,v,I,N.testChange);if(!O.allowed)return y(O);try{return L(...await(z?un:ln)(c,{tenant:v,site:I,id:z,caller:O,request:d}))}catch{return L(503,{error:{kind:"store_unavailable"}})}}let D=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(b);if(d.method!=="GET"||!D)return L(404,{error:{kind:"not_found"}});let[,j,M,F]=D,P=await E(d,j,M,N.operationsRead),B=c&&F&&P.kind==="forbidden"?await m(d,j,M,N.testChange):P;if(!B.allowed)return y(B);try{if(F){let O=await t.get(j,M,F);return O&&(P.allowed||et(O,B))?L(200,fn(O,!0)):L(404,{error:{kind:"not_found"}})}let v=new URL(d.url).searchParams,I=v.get("limit");if([...v.keys()].some(O=>!["limit","cursor"].includes(O))||I!==null&&!/^[0-9]{1,3}$/.test(I))return L(400,{error:{kind:"invalid_query"}});let z;try{z=await t.historyPage(j,M,{limit:I===null?50:Number(I),cursor:v.get("cursor")})}catch(O){if(["Invalid limit","Invalid cursor"].includes(O.message))return L(400,{error:{kind:"invalid_query"}});throw O}return L(200,{operations:z.operations.map(O=>fn(O)),nextCursor:z.nextCursor})}catch{return L(503,{error:{kind:"store_unavailable"}})}}}function En(e,{share:t=!0}={}){let n=new Map;return async(c,u,{signal:l,principal:f,digest:m}={})=>{let E=JSON.stringify([c,u]);if(l?.aborted)return{kind:"unknown"};let y=n.get(E);if(!y){let b=[...n.values()].filter(T=>T.tenant===c).length;if(n.size>=4||b>=2)return{kind:"busy"};y=Object.assign(new Set,{tenant:c}),n.set(E,y)}if(y.size>=32||[...y].some(b=>b.controller.signal.aborted))return{kind:"busy"};let d=t?y.values().next().value:void 0;if(!d){let b=new AbortController,T=Promise.resolve().then(()=>e(c,u,{signal:b.signal,principal:f,digest:m})).finally(()=>{y.delete(d),y.size===0&&n.delete(E)});d={controller:b,promise:T,callers:0},y.add(d)}d.callers++;let g;try{if(!l)return await d.promise;let b=new Promise(T=>{g=()=>T({kind:"unknown"}),l.addEventListener("abort",g,{once:!0}),l.aborted&&g()});return await Promise.race([d.promise,b])}finally{g&&l.removeEventListener("abort",g),d.callers--,d.callers===0&&l?.aborted&&d.controller.abort()}}}var Hr=["completed","failed","refused","partial"],Wr=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function mn(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Hr[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Wr.includes(n.error?.kind)))return{kind:"unknown"};let c={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(c.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:c}}var jr=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function nt({auth:e,operations:t,executor:n,revision:c,writeStore:u,origin:l,ready:f}={}){let m=jr(c)&&typeof n?.status=="function"?En(async(y,d,{signal:g,principal:b,digest:T})=>{let _=await n.status({tenant:y,site:d,principal:b,digest:T,command:"site status",revision:c},{signal:g});return mn(_,d)},{share:!1}):void 0;return gn({auth:e,operations:t,siteStatus:m&&((y,d,g)=>m(y,d,{...g,signal:AbortSignal.any([g.signal,AbortSignal.timeout(12e3)])})),writeStore:u,origin:l,ready:f})}var Fr="private, no-store, no-cache, max-age=0",qr={"cache-control":Fr,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Ur={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},Pr="max-age=31536000",be="PF_MANAGEMENT_WRITES",yn="test-change",ke=e=>e===yn,bn=(e,t)=>!e||ke(t)?e:$t(e),Br=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function rt(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Br.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function kn(e,t=!1){let n=new Headers(e.headers);for(let[c,u]of Object.entries(qr))n.set(c,u);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",Pr);for(let[c,u]of Object.entries(Ur))n.has(c)||n.set(c,u);return new Response(e.body,{status:e.status,headers:n})}function ye(e,t,n){return kn(Response.json({error:{kind:t}},{status:e}),n)}function An({origin:e,handler:t,accepts:n=()=>!0}){let c=e?.origin.startsWith("http:");return async u=>{if(!e)return ye(503,"origin_not_configured");let l=null;try{l=new URL(u.url).origin}catch{}if(l!==e.origin||!n(u))return ye(421,"wrong_origin",c);try{return kn(await t(u),c)}catch{return ye(503,"unavailable",c)}}}function wn(e,t){return e&&t?t(e):{}}var We="PF_MANAGEMENT_STORE_ID",je="PF_MANAGEMENT_GENERATION",Sn="x-pagefeather-settings";async function Tn({storeId:e,generation:t,writes:n}){if(!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(e??""))return null;let c=`${e}/${t}/${n?"on":"off"}`;return[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(c))).slice(0,6)].map(l=>l.toString(16).padStart(2,"0")).join("")}var Nn="DB",$n="PF_MANAGEMENT_ORIGIN",Rn=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var at=2,zr="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",Xr=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Jr=`SELECT type, name, tbl_name, trim(replace(replace(replace(${Xr}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Gr(e){let{rows:t}=await e.read({sql:Jr+" ORDER BY type, name",params:[]});if(!t.length)throw new W("unavailable");let n=t.map(u=>[u.type,u.name,u.tbl_name,u.sql]),c=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(c),u=>u.toString(16).padStart(2,"0")).join("")}async function _n(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Dn(e){if(await Gr(e)!==zr)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+at)}async function Kr(e){if(await _n(e)!==at)throw new Error("unsupported_schema");await Dn(e)}async function Yr(e,{storeId:t,generation:n}){if(!await Wt(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function On({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let c;try{c=Ge(n,{storeId:e,generation:Number(t)})}catch{return{}}let u,l,f=async()=>{await(u??=Kr(n).catch(d=>{throw u=void 0,d})),await Yr(n,{storeId:e,generation:Number(t)})},m=()=>l=f().catch(d=>{throw l=void 0,d}),E=()=>l??m(),y=(d,g)=>typeof d[g]!="function"?Object.fromEntries(Object.keys(d[g]).map(b=>[b,y(d[g],b)])):async(...b)=>(await E(),d[g](...b));return{...Object.fromEntries(Object.keys(c).map(d=>[d,y(c,d)])),ready:m}}}var Vr=!0,xn=e=>Be(Qr(e),Vr),Zr=15e3;async function vn(e,t){let n,c=new Promise((u,l)=>{n=setTimeout(()=>l(new Error("D1 gave no reply in time")),t)});try{return await Promise.race([e,c])}finally{clearTimeout(n)}}function Qr(e,t=Zr){let n=u=>{let{sql:l,params:f}=Pe(u);return e.prepare(l).bind(...f)},c=u=>{if(u?.success!==!0||!Array.isArray(u.results)||!Number.isSafeInteger(u.meta?.changes))throw new Error("Invalid D1 result");return{rows:u.results.map(l=>({...l})),changes:u.meta.changes}};return{work:ae.any,async atomic(u){if(!Array.isArray(u)||!u.length)throw new W("unavailable");let l;try{l=u.map(n)}catch(f){throw new W("unavailable",{cause:f})}try{let f=await vn(e.batch(l),t);if(f.length!==u.length)throw new Error("Invalid D1 result");return f.map(c)}catch(f){throw new W(Rt(String(f?.message)),{cause:f})}},async read(u){let l;try{l=await vn(n(u).all(),t)}catch(f){throw new W("unavailable",{cause:f})}if(l?.meta?.changed_db!==!1||l.meta.rows_written!==0)throw new W("unknown",{cause:new Error("D1 does not report this as a read")});try{return{rows:c(l).rows,changes:0}}catch(f){throw new W("unavailable",{cause:f})}}}}function ea({createDriver:e=xn,createStore:t}={}){let n=new WeakMap,c=nt(),u=(l,f)=>{let m=ke(l[be]),E=l.CONTROLLER&&typeof l.CONTROLLER=="object"?l.CONTROLLER:l;n.has(E)||n.set(E,new Map);let y=n.get(E),d=m+" "+f.origin;if(!y.has(d)){let g=l[Nn],b=E===l.CONTROLLER?E:wn(bn(g&&e(g),l[be]),t??On({storeId:l[We],generation:l[je]}));y.set(d,m||b.auth||b.executor?nt({...b,origin:f,writeStore:m?b:void 0}):c)}return y.get(d)};return{async fetch(l,f={}){if(Rn(Object.keys(f)))return ye(503,"forbidden_credential");let m=rt(f[$n]),E=await An({origin:m,handler:d=>u(f,m)(d)})(l),y=await Tn({storeId:f[We],generation:f[je],writes:ke(f[be])});return y&&E.headers.set(Sn,y),E}}}var ui=ea();export{ea as cloudflareHost,ui as default};
