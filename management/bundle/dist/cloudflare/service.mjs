var T=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),Ne=Object.freeze([T.packagesWrite,T.testChange]),ue=Object.freeze([T.write,T.restore,T.remove,T.deleteData]),pe=JSON.stringify({command:"test-change"}),Pn=new Map([["write",T.write],["restore",T.restore],["remove",T.remove],["delete_data",T.deleteData]]);function gt(e){try{return Pn.get(JSON.parse(e)?.command)??null}catch{return null}}var Bn=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function fe(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Bn.has(e.error?.kind)?e.error.kind:"execution"}),t}async function ht(e,t,n,d){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let c=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),u=Array.from(new Uint8Array(c),f=>f.toString(16).padStart(2,"0")).join("");return await Et(e,u,n,d)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Et(e,t,{tenant:n,site:d,action:c},u){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(u??Date.now()))return{allowed:!1,kind:"unauthenticated"};let h=g=>typeof g=="string"&&g.length>0;return!h(f.tenant)||!h(f.principal)||!Array.isArray(f.grants)||f.grants.some(g=>!g||typeof g!="object"||!h(g.action)||!(g.site===null||h(g.site)))?{allowed:!1,kind:"store_unavailable"}:!h(n)||f.tenant!==n||!h(c)||!(d===null||h(d))||!f.grants.some(g=>g.action===c&&g.site===d)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}var mt=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`;var At="([A-Za-z0-9_-]{1,256})";var wt=new RegExp("^/passkeys/register/"+At+"/"+At+"$");function St(e,t,{limit:n=50,cursor:d=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let c=null;if(d!==null){if(typeof d!="string"||d.length>256||!/^[A-Za-z0-9_-]+$/.test(d))throw new Error("Invalid cursor");try{c=JSON.parse(atob(d.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(c)||c.length!==2||!Number.isSafeInteger(c[0])||typeof c[1]!="string"||!/^[a-f0-9-]{36}$/.test(c[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(c?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...c?[c[0],c[0],c[1]]:[],n+1],page(u){let f=u.slice(0,n),h=f.at(-1);return{operations:f,nextCursor:u.length<=n?null:btoa(JSON.stringify([h.created,h.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function Tt(e,t=""){return{async lookup(n){let d=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(d.length!==1)return null;let c=d[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(c,f)))throw new Error("Invalid token row");let u=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[c.tenant,c.principal]);return{tenant:c.tenant,principal:c.principal,expiresAt:c.expires_at,revokedAt:c.revoked_at,grants:u}}}}var ne=Object.freeze({any:"any",testChange:"test-change"}),j=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function Pe(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new j("unavailable",{cause:new Error("Invalid statement")});return e}var Nt=new WeakSet;function s(e,...t){let n=e[0],d=[];t.forEach((u,f)=>{if(u!==null&&typeof u=="object"){if(!Nt.has(u))throw new Error("Invalid SQL value");n+=u.sql,d.push(...u.params)}else n+="?",d.push(u);n+=e[f+1]});let c=Object.freeze({sql:n,params:Object.freeze(d)});return Nt.add(c),c}var $=s`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,zn=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function Xn(e){let t=Pe(e).sql.replace(zn," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new j("unavailable",{cause:new Error("This statement is not a read")});return e}function Be(e,t){return Object.freeze({work:e.work,read:async n=>e.read(Xn(n)),atomic:async n=>{if(t!==!0)throw new j("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var $t=e=>Be(e,!1),Rt=e=>/constraint/i.test(e)?"unavailable":"unknown";var X=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Jn=5,Gn=20,Kn=60,Yn=5,Zn=15,_t=36e5,Vn=10,Qn=864e5,er=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),Lt=Object.values(T),tr=[T.operationsRead,T.siteRead,T.preflight,T.approve],nr=Lt.filter(e=>!tr.includes(e)),rr=["completed","refused","failed","partial"],ir={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:er,action:e=>Lt.includes(e),writeAction:e=>nr.includes(e),outcome:e=>rr.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function A(e,t){for(let[n,d]of Object.entries(t))if(!ir[d](e?.[n]))throw new Error("Invalid store input: "+n)}function de(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return s`${$} + ${e}`}async function Oe(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function Je(e){return(await Oe(e)).slice(0,16).match(/.{4}/g).join("-")}var Mt=e=>Oe(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),ar=(e,t)=>Oe(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),or=Object.freeze({count:0,last:null,full:null});async function sr({count:e,last:t,full:n},d){return d.previous!==t?{reason:"previous"}:d.digest!==await Mt(d)?{reason:"digest"}:{count:e+1,last:d.digest,full:await ar(n,d)}}var Xe=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),Ht=e=>s([`(${e.map(t=>`'${t}'`).join(", ")})`]),De=s`(SELECT event FROM audit WHERE event IN ${Ht(Object.keys(Xe))} ORDER BY seq DESC LIMIT 1)`,Dt=s`COALESCE(${De}, 'none') NOT IN ${Ht(Object.keys(Xe).filter(e=>Xe[e]))}`,Ot=s`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,vt=e=>({optional:s`UPDATE tokens SET revoked_at = ${$} WHERE revoked_at IS NULL AND ${e}`}),$e=e=>s`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,Y=()=>crypto.randomUUID(),K=(...e)=>e.reduce((t,n)=>s`${t} AND ${n}`),ge=({token:e,tenant:t,principal:n,site:d,action:c})=>s`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${$} AND g.site = ${d} AND g.action = ${c})`,xt=e=>s`(SELECT principal FROM tokens WHERE digest = ${e})`,ze=ge({token:s`o.requester_token`,tenant:s`o.tenant`,principal:s`o.principal`,site:s`o.site`,action:s`o.required_action`}),cr=s`(${Ne[0]}, ${Ne[1]})`,It=s`o.required_action IN (${ue[0]}, ${ue[1]},
  ${ue[2]}, ${ue[3]})`,dr=s`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Re=s`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${cr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,_e=s`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${$}`,Ct=s`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Wt(e,{storeId:t,generation:n}){let d=await Ge(e,{storeId:t,generation:n}).writers.get();return d?.store_id===t&&d.generation===n}function lr(e,{storeId:t,generation:n}){A({storeId:t,generation:n},{storeId:"id",generation:"positive"});let d=s`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:c}=e,u=(a,i)=>c===ne.any||c===ne.testChange&&a===T.testChange&&i===pe,f=c===ne.any?s`1 = 1`:c===ne.testChange?s`o.required_action = ${T.testChange} AND o.request = ${pe}`:s`1 = 0`,h=async a=>(await e.read(a)).rows,g=async a=>(await h(a))[0]??null;async function m({claimId:a,event:i,tenant:r=null,site:o=null,subject:l,actor:E},k,w,R){A({claimId:a},{claimId:"uuid"}),typeof E=="string"?(A({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let I=await Mt({claim_id:a,event:i,tenant:r,site:o,subject:l,actor:E}),W=s`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${a})`,L=[s`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${a}, ${r}, ${o}, ${i}, ${l}, ${E}, ${$}, ${I},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${R} AND ${k}`,s`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${W}`];for(let U of w(W,a)){if(U.optional){L.push(U.optional);continue}L.push(U,s`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${W}`)}let Z;try{Z=await e.atomic(L)}catch(U){if(!(U instanceof j)||U.kind!=="unavailable")return{kind:"unknown",claimId:a};try{return{kind:(await g(s`SELECT digest FROM audit WHERE claim_id = ${a}`))?.digest===I?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:a}}}let B=Array.isArray(Z)&&Z.length===L.length?Z[0]?.changes:null;return B===1?{kind:"won",claimId:a}:B===0?{kind:"refused"}:{kind:"unknown",claimId:a}}async function p(a,i,r,o=d){let l=await m(a,i,r,o);return l.kind==="stored"?{kind:"unknown",claimId:a.claimId}:l}let y={tenant:"id",site:"id"},b=(a,i,r,o)=>s`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${i} AND ${o})`,N={add({claimId:a,actor:i,tenant:r}){return A({actor:i,tenant:r},{actor:"id",tenant:"id"}),p({claimId:a,event:"tenant.add",tenant:r,subject:r,actor:i},s`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,o=>[s`INSERT INTO tenants (id) SELECT ${r} WHERE ${o}`])},list:()=>h(s`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${$}) AS tokens
      FROM tenants t ORDER BY t.id`)},O=a=>s`EXISTS (SELECT 1 FROM tenants WHERE id = ${a})`,_={add({claimId:a,actor:i,tenant:r,principal:o}){return A({actor:i,tenant:r,principal:o},{actor:"id",tenant:"id",principal:"id"}),p({claimId:a,event:"principal.add",tenant:r,subject:o,actor:i},s`${O(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${o})`,l=>[s`INSERT INTO principals (tenant, id) SELECT ${r}, ${o} WHERE ${l}`])}},F={add({claimId:a,actor:i,tenant:r,site:o}){return A({actor:i,tenant:r,site:o},{actor:"id",...y}),p({claimId:a,event:"site.add",tenant:r,site:o,subject:o,actor:i},s`${O(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${o})`,l=>[s`INSERT INTO sites (tenant, id) SELECT ${r}, ${o} WHERE ${l}`])},list:a=>h(s`SELECT tenant, id FROM sites WHERE tenant = ${a} ORDER BY id`)},H={issue({claimId:a,actor:i,tenant:r,principal:o,digest:l,ttl:E}){A({actor:i,tenant:r,principal:o,digest:l},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let k=de(E,X.token);return p({claimId:a,event:"token.issue",tenant:r,subject:l,actor:i},s`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${o})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${l})`,w=>[s`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${l}, ${r}, ${o}, ${k} WHERE ${w}`])},revoke({claimId:a,actor:i,tenant:r,digest:o}){return A({actor:i,tenant:r,digest:o},{actor:"id",tenant:"id",digest:"digest"}),p({claimId:a,event:"token.revoke",tenant:r,subject:o,actor:i},s`EXISTS (SELECT 1 FROM tokens WHERE digest = ${o} AND tenant = ${r} AND revoked_at IS NULL)`,l=>[s`UPDATE tokens SET revoked_at = ${$} WHERE digest = ${o} AND ${l}`])},list:a=>h(s`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${a} ORDER BY t.principal, t.digest`)};function q({actor:a,tenant:i,principal:r,site:o,action:l}){return A({actor:a,tenant:i,principal:r,action:l},{actor:"id",tenant:"id",principal:"id",action:"action"}),o!==null&&A({site:o},{site:"id"}),{subject:JSON.stringify([r,o,l]),match:s`tenant = ${i} AND principal = ${r} AND site IS ${o} AND action = ${l}`}}let C={list:(a,i)=>h(s`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${a} AND site IS ${i} ORDER BY principal, action`),add(a){let{claimId:i,actor:r,tenant:o,principal:l,site:E,action:k}=a,{subject:w,match:R}=q(a);return p({claimId:i,event:"grant.add",tenant:o,site:E,subject:w,actor:r},s`EXISTS (SELECT 1 FROM principals WHERE tenant = ${o} AND id = ${l})
          AND (${E} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${o} AND id = ${E}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${R})`,I=>[s`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${o}, ${l}, ${E}, ${k} WHERE ${I}`])},remove(a){let{claimId:i,actor:r,tenant:o,site:l}=a,{subject:E,match:k}=q(a);return p({claimId:i,event:"grant.remove",tenant:o,site:l,subject:E,actor:r},s`EXISTS (SELECT 1 FROM grants WHERE ${k})`,w=>[s`DELETE FROM grants WHERE ${k} AND ${w}`])}},v={get:(a,i)=>g(s`SELECT * FROM enrollments WHERE tenant = ${a} AND site = ${i}`),set({claimId:a,actor:i,tenant:r,site:o,adminOrigin:l,state:E,expectedRevision:k,resume:w=!1}){if(A({actor:i,tenant:r,site:o,adminOrigin:l,expectedRevision:k},{actor:"id",...y,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||w&&E!=="active")throw new Error("Invalid store input: state");return p({claimId:a,event:"enrollment."+(w?"resumed":E),tenant:r,site:o,subject:l,actor:i},K(s`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${o})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${o}), 0) = ${k}`,...w?[s`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${o}
            AND state = 'suspended' AND admin_origin = ${l})`]:[]),R=>[s`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${o}, ${l}, 1, ${E} WHERE ${R}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},x={get:(a,i)=>g(s`SELECT * FROM policies WHERE tenant = ${a} AND site = ${i}`),set({claimId:a,actor:i,tenant:r,site:o,selfConfirm:l,expectedRevision:E}){return A({actor:i,tenant:r,site:o,selfConfirm:l,expectedRevision:E},{actor:"id",...y,selfConfirm:"flag",expectedRevision:"count"}),p({claimId:a,event:"policy.set",tenant:r,site:o,subject:"self_confirm="+l,actor:i},s`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${o})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${o}), 0) = ${E}`,k=>[s`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${o}, 1, ${Number(l)} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},D={get:(a,i,r)=>g(s`SELECT * FROM operations WHERE tenant = ${a} AND site = ${i} AND id = ${r}`),async historyPage(a,i,r){let o=St(a,i,r);return o.page(await h(o))},async submit({claimId:a,tenant:i,site:r,key:o,request:l,action:E,requesterDigest:k,ttl:w,changeId:R=null,enrollmentRevision:I=null,policyRevision:W=null}){A({tenant:i,site:r,key:o,request:l,action:E,requesterDigest:k},{...y,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let L=Ne.includes(E);if(gt(l)!==(L?null:E))throw new Error("Invalid store input: action");if(L)A({changeId:R,enrollmentRevision:I,policyRevision:W},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(R!==null||I!==null||W!==null)throw new Error("Invalid store input: changeId");let Z=de(w,X.operation);if(!u(E,l))return{kind:"unsupported"};let B=await Oe(JSON.stringify([r,l])),U=xt(k),V=ge({token:k,tenant:i,principal:U,site:r,action:E}),qe=[V,s`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND principal = ${U} AND key = ${o})`];L&&qe.push(s`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND site = ${r} AND change_id = ${R})`,s`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${r}
            AND state = 'active' AND revision = ${I})`,s`EXISTS (SELECT 1 FROM policies WHERE tenant = ${i} AND site = ${r} AND revision = ${W})`);let ct=s`tenant = ${i} AND state = 'queued' AND expires_at > ${$}`,dt=s`tenant = ${i} AND created > ${$} - ${_t}`,lt=s`principal = ${U}`,ut=s`expires_at - ${$}`,pt=s`created + ${_t} - ${$}`,ft=[[ct,ut,Gn],[dt,pt,Kn],[K(ct,lt),ut,Yn],[K(dt,lt),pt,Zn]],Wn=K(...ft.map(([z,,Se])=>s`(SELECT count(*) FROM operations WHERE ${z}) < ${Se}`)),[jn,Fn,qn,Un]=ft.map(([z,Se,Te])=>s`coalesce((SELECT ${Se} FROM operations WHERE ${z} ORDER BY 1 DESC LIMIT 1 OFFSET ${Te-1}), 0)`);await D.completeLeftTest({tenant:i,site:r});let ce=await m({claimId:a,event:"operation.submit",tenant:i,site:r,subject:a,actor:{kind:"token",name:k}},K(...qe,Wn),z=>[s`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${a}, ${i}, ${U}, ${r}, ${o}, ${B}, 'queued', ${$}, ${$},
          ${l}, ${E}, ${k}, ${Z}, ${R}, ${I}, ${W}
        WHERE ${z}`],d);if(!["refused","stored"].includes(ce.kind))return ce;let Ue=ce.kind==="stored"?{kind:"unknown",claimId:a}:ce;try{let z=await g(s`SELECT * FROM operations WHERE tenant = ${i} AND principal = ${U}
          AND key = ${o} AND ${V}`);if(!z){let Te=ce.kind==="refused"&&await g(s`SELECT max(${jn}, ${Fn}, ${qn}, ${Un}) AS wait WHERE ${K(...qe)}`);return Te?.wait>0?{kind:"limited",retryAfter:Te.wait}:Ue}return z.digest===B&&z.required_action===E&&z.requester_token===k&&z.change_id===R?{kind:"existing",operation:z}:{kind:"conflict"}}catch{return Ue===ce?{kind:"unavailable"}:Ue}},cancel({claimId:a,tenant:i,site:r,operationId:o,requesterDigest:l}){A({tenant:i,site:r,operationId:o,requesterDigest:l},{...y,operationId:"uuid",requesterDigest:"digest"});let E=ge({token:l,tenant:i,principal:s`o.principal`,site:r,action:s`o.required_action`});return p({claimId:a,event:"operation.cancel",tenant:i,site:r,subject:o,actor:{kind:"token",name:l}},b(i,r,o,s`o.state = 'queued' AND ${E}`),k=>[s`UPDATE operations SET state = 'cancelled', updated = ${$} WHERE id = ${o} AND ${k}`])},expire({claimId:a,actor:i,tenant:r,site:o,operationId:l}){return A({actor:i,tenant:r,site:o,operationId:l},{actor:"id",...y,operationId:"uuid"}),p({claimId:a,event:"operation.expire",tenant:r,site:o,subject:l,actor:i},b(r,o,l,s`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${$})`),E=>[s`UPDATE operations SET state = 'expired', updated = ${$} WHERE id = ${l} AND ${E}`])},claim({claimId:a,tenant:i,site:r,operationId:o,approvalId:l,configRevision:E}){A({tenant:i,site:r,operationId:o,approvalId:l,configRevision:E},{...y,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let k=ge({token:s`a.approver_token`,tenant:s`a.tenant`,principal:s`a.approver`,site:s`a.site`,action:T.approve});return p({claimId:a,event:"operation.claim",tenant:i,site:r,subject:o,actor:{kind:"approval",name:l}},b(i,r,o,K(f,It,_e,ze,Re,Ct,s`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${l} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${$}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${k})`)),w=>[s`UPDATE approvals SET consumed_at = ${$}, consumed_claim = ${a}
          WHERE id = ${l} AND consumed_at IS NULL AND ${w}`,s`UPDATE operations SET state = 'running', run_claim = ${a}, updated = ${$}
          WHERE id = ${o} AND state = 'queued' AND ${w}`])},finish({claimId:a,actor:i,tenant:r,site:o,operationId:l,runClaimId:E,state:k,result:w}){return A({actor:i,tenant:r,site:o,operationId:l,runClaimId:E},{actor:"id",...y,operationId:"uuid",runClaimId:"uuid"}),k!=="unknown"&&A({state:k},{state:"outcome"}),p({claimId:a,event:"operation."+k,tenant:r,site:o,subject:l,actor:i},b(r,o,l,s`o.state = 'running' AND o.run_claim = ${E}`),R=>[s`UPDATE operations SET state = ${k}, result = ${JSON.stringify(fe(w))}, updated = ${$}
          WHERE id = ${l} AND state = 'running' AND ${R}`])},completeTest({claimId:a,tenant:i,site:r,operationId:o,runClaimId:l}){return A({tenant:i,site:r,operationId:o,runClaimId:l},{...y,operationId:"uuid",runClaimId:"uuid"}),p({claimId:a,event:"operation.completed",tenant:i,site:r,subject:o,actor:{kind:"service",name:"test-change"}},b(i,r,o,s`o.state = 'running' AND o.run_claim = ${l}
        AND o.required_action = ${T.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[s`UPDATE operations SET state = 'completed', result = ${JSON.stringify(fe({code:0,ok:!0}))},
        updated = ${$} WHERE id = ${o} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:a,site:i}){A({tenant:a,site:i},y);try{let r=await g(s`SELECT id, run_claim FROM operations WHERE tenant = ${a} AND site = ${i}
          AND state = 'running' AND required_action = ${T.testChange}`);return r?await D.completeTest({claimId:Y(),tenant:a,site:i,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:a,actor:i,tenant:r,site:o,operationId:l}){return A({actor:i,tenant:r,site:o,operationId:l},{actor:"id",...y,operationId:"uuid"}),p({claimId:a,event:"operation.recover",tenant:r,site:o,subject:l,actor:i},b(r,o,l,s`o.state = 'running'`),E=>[s`UPDATE operations SET state = 'unknown', updated = ${$}
          WHERE id = ${l} AND state = 'running' AND ${E}`])},settle({claimId:a,actor:i,tenant:r,site:o,operationId:l,state:E}){return A({actor:i,tenant:r,site:o,operationId:l,state:E},{actor:"id",...y,operationId:"uuid",state:"outcome"}),p({claimId:a,event:"operation.settle",tenant:r,site:o,subject:l,actor:i},b(r,o,l,s`o.state = 'unknown'`),k=>[s`UPDATE operations SET state = ${E}, updated = ${$}
          WHERE id = ${l} AND state = 'unknown' AND ${k}`])}},G={issue({claimId:a,tenant:i,site:r,operationId:o,approverDigest:l,configRevision:E,ttl:k}){A({tenant:i,site:r,operationId:o,approverDigest:l,configRevision:E},{...y,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let w=de(k,X.approval),R=xt(l);return p({claimId:a,event:"approval.issue",tenant:i,site:r,subject:o,actor:{kind:"token",name:l}},b(i,r,o,K(f,_e,It,ze,Re,ge({token:l,tenant:i,principal:R,site:r,action:T.approve}),s`${R} <> o.principal`)),I=>[s`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${a}, ${R}, o.principal, o.tenant, o.site, o.id, ${w},
            o.digest, ${E}, o.required_action, o.requester_token, ${l}
          FROM operations o WHERE o.id = ${o} AND ${I}`])}},be=(a,i,r)=>s`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${a} AND e.site = ${i} AND e.state = 'active' AND e.revision = ${r})`,ke=(a,i,r)=>s`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${a} AND l.site = ${i} AND l.used_claim IS NULL
      AND l.expires_at > ${$} AND ${be(a,i,s`l.enrollment_revision`)})`,se=(a,i,r)=>s`UPDATE challenges SET used_claim = ${i}
    WHERE digest = ${a} AND used_claim IS NULL AND ${r}`;function te(a,i){let{claimId:r,tenant:o,site:l,operationId:E,challengeDigest:k,credentialId:w,signCount:R,backupState:I}=i;A({tenant:o,site:l,operationId:E,challengeDigest:k,credentialId:w,signCount:R,backupState:I},{...y,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let W=a==="confirm",L=s`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${w} AND k.enabled = 1
      AND (${R} > k.sign_count OR (${R} = 0 AND k.sign_count = 0)))`,Z=s`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${k}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${a} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${$})`,B=[_e,Re,L,Z],U=s`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${w} AND g.action = o.required_action)`;return W&&B.push(f,dr,U,ze,Ct),p({claimId:r,event:"operation."+a,tenant:o,site:l,subject:E,actor:{kind:"passkey",name:w}},b(o,l,E,K(...B)),V=>[se(k,r,V),s`UPDATE passkeys SET sign_count = ${R}, backup_state = ${Number(I)}
        WHERE tenant = ${o} AND site = ${l} AND credential_id = ${w} AND ${V}`,W?s`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${$}
          WHERE id = ${E} AND state = 'queued' AND ${V}`:s`UPDATE operations SET state = 'refused', updated = ${$}
          WHERE id = ${E} AND state = 'queued' AND ${V}`])}let at=a=>s`${a} AND used_claim IS NULL AND expires_at > ${$}`,Fe=a=>s`(SELECT count(*) FROM challenges WHERE ${at(a)}) < ${Jn}`,ot=a=>({optional:s`DELETE FROM challenges WHERE ${a} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${$} ORDER BY expires_at LIMIT ${Vn})`}),xn={issue({claimId:a,actor:i,tenant:r,site:o,purpose:l,digest:E,ttl:k,operationId:w=null,linkDigest:R=null}){A({actor:i,tenant:r,site:o,digest:E},{actor:"id",...y,digest:"digest"});let I=de(k,X.challenge),W={claimId:a,event:"challenge."+l,tenant:r,site:o,subject:E,actor:{kind:"page",name:i}};if(l==="register"&&w===null)return A({linkDigest:R},{linkDigest:"digest"}),p(W,s`${ke(r,o,R)} AND ${Fe(s`link_digest = ${R}`)}`,L=>[ot(L),s`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${l}, l.digest, l.enrollment_revision, ${I}
            FROM registration_links l WHERE l.digest = ${R} AND ${L}`]);if(!["confirm","refuse"].includes(l)||R!==null)throw new Error("Invalid store input: purpose");return A({operationId:w},{operationId:"uuid"}),p(W,b(r,o,w,K(_e,Re,s`o.enrollment_revision IS NOT NULL`,Fe(s`operation_id = ${w}`))),L=>[ot(L),s`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${l}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${I}
          FROM operations o WHERE o.id = ${w} AND ${L}`])},async retryAfter(a,i,{operationId:r=null,linkDigest:o=null}){if(A({tenant:a,site:i},y),r===null==(o===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?A({linkDigest:o},{linkDigest:"digest"}):A({operationId:r},{operationId:"uuid"});let l=r===null?s`link_digest = ${o}`:s`operation_id = ${r}`;return(await g(s`SELECT min(expires_at) - ${$} AS wait FROM challenges
        WHERE tenant = ${a} AND site = ${i} AND ${at(l)} AND NOT ${Fe(l)}`)).wait},async startedWith({tenant:a,site:i,operationId:r,challengeDigest:o,credentialId:l}){return A({tenant:a,site:i,operationId:r,challengeDigest:o,credentialId:l},{...y,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await g(s`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${i}
          AND c.digest = ${o}
          AND a.actor = ${"passkey:"+l}`)!=null},confirm:a=>te("confirm",a),refuse:a=>te("refuse",a)},st=(a,i,r,o)=>s`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${a} AND r.site = ${i} AND r.state = 'pending' AND ${o})`,In={get:(a,i,r)=>g(s`SELECT * FROM passkeys WHERE tenant = ${a}
      AND site = ${i} AND credential_id = ${r}`),list:(a,i)=>h(s`SELECT * FROM passkeys WHERE tenant = ${a} AND site = ${i} ORDER BY created, credential_id`),pending:(a,i)=>h(s`SELECT * FROM pending_registrations WHERE tenant = ${a} AND site = ${i}
      AND state = 'pending' AND expires_at > ${$} ORDER BY expires_at, id`),issueLink({claimId:a,actor:i,tenant:r,site:o,principal:l,digest:E,ttl:k}){A({actor:i,tenant:r,site:o,principal:l,digest:E},{actor:"id",...y,principal:"id",digest:"digest"});let w=de(k,X.link);return p({claimId:a,event:"passkey.link",tenant:r,site:o,subject:E,actor:i},s`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${l})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${o} AND state = 'active')`,R=>[s`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${l}, e.revision, ${w}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${o} AND ${R}`])},async register({claimId:a,tenant:i,site:r,linkDigest:o,challengeDigest:l,credentialId:E,publicKey:k,signCount:w,backupEligible:R,backupState:I,ttl:W}){A({tenant:i,site:r,linkDigest:o,challengeDigest:l,credentialId:E,publicKey:k,signCount:w,backupEligible:R,backupState:I},{...y,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let L=de(W,X.registration),Z=await Je(k);return p({claimId:a,event:"passkey.register",tenant:i,site:r,subject:a,actor:{kind:"link",name:o}},K(ke(i,r,o),s`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${l}
        AND c.purpose = 'register' AND c.link_digest = ${o} AND c.tenant = ${i} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${$})`),B=>[se(l,a,B),s`UPDATE registration_links SET used_claim = ${a}
          WHERE digest = ${o} AND used_claim IS NULL AND ${B}`,s`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${a}, l.digest, l.tenant, l.site, l.principal, ${E}, ${k}, ${Z},
            ${w}, ${Number(R)}, ${Number(I)}, l.enrollment_revision, ${L}, 'pending'
          FROM registration_links l WHERE l.digest = ${o} AND ${B}`])},accept({claimId:a,actor:i,tenant:r,site:o,pendingId:l,code:E}){return A({actor:i,tenant:r,site:o,pendingId:l,code:E},{actor:"id",...y,pendingId:"uuid",code:"id"}),p({claimId:a,event:"passkey.accept",tenant:r,site:o,subject:l,actor:i},st(r,o,l,s`r.short_code = ${E} AND r.expires_at > ${$}
          AND ${be(r,o,s`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),k=>[s`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${l} AND state = 'pending' AND ${k}`,s`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${$}
            FROM pending_registrations r WHERE r.id = ${l} AND ${k}`])},refuse({claimId:a,actor:i,tenant:r,site:o,pendingId:l}){return A({actor:i,tenant:r,site:o,pendingId:l},{actor:"id",...y,pendingId:"uuid"}),p({claimId:a,event:"passkey.refuse",tenant:r,site:o,subject:l,actor:i},st(r,o,l,s`1 = 1`),E=>[s`UPDATE pending_registrations SET state = 'refused' WHERE id = ${l} AND ${E}`])},disable({claimId:a,actor:i,tenant:r,site:o,credentialId:l}){A({actor:i,tenant:r,site:o,credentialId:l},{actor:"id",...y,credentialId:"blob"});let E=s`tenant = ${r} AND site = ${o} AND credential_id = ${l}`;return p({claimId:a,event:"passkey.disable",tenant:r,site:o,subject:l,actor:i},s`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,k=>[s`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${k}`])},enable({claimId:a,actor:i,tenant:r,site:o,credentialId:l,host:E}){A({actor:i,tenant:r,site:o,credentialId:l,host:E},{actor:"id",...y,credentialId:"blob",host:"host"});let k=s`k.tenant = ${r} AND k.site = ${o} AND k.credential_id = ${l}`,w=s`json_extract(r.subject, '$[2]')`;return p({claimId:a,event:"passkey.enable",tenant:r,site:o,subject:l,actor:i},s`EXISTS (SELECT 1 FROM passkeys k WHERE ${k} AND k.enabled = 0
          AND (SELECT ${w} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${E}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${w} <> ${E}
            AND r.at > k.created - ${Qn})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,R=>[s`UPDATE passkeys AS k SET enabled = 1 WHERE ${k} AND ${R}`])}},Ae=a=>s`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${a})`,le=(a,i)=>s`UPDATE writer_authority SET generation = ${n+1}, phase = ${a}
    WHERE singleton = 1 AND ${i}`,we=(a,i)=>{if(A({other:a,snapshot:i},{other:"id",snapshot:"digest"}),a===t)throw new Error("Invalid store input: other");return JSON.stringify([a,i])},Cn={get:()=>g(s`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:a,actor:i}){return A({actor:i},{actor:"id"}),p({claimId:a,event:"writer.initialize",subject:t+"/1",actor:i},s`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[s`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],s`1 = 1`)},advance({claimId:a,actor:i,phase:r,idle:o=!1}){if(A({actor:i,idle:o},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return p({claimId:a,event:"writer."+r,subject:t+"/"+(n+1),actor:i},s`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Dt} AND (${+!o} = 1 OR ${Ot})`,l=>[le(r,l)],s`1 = 1`)}},Ln={retire({claimId:a,actor:i,destination:r,snapshot:o,last:l}){return A({actor:i,last:l},{actor:"id",last:"digest"}),p({claimId:a,event:"writer.moved",subject:we(r,o),actor:i},s`${Dt} AND ${Ot} AND ${$e(l)}`,E=>[le("paused",E),vt(E)],Ae("paused"))},open({claimId:a,actor:i,source:r,snapshot:o,last:l}){return A({actor:i,last:l},{actor:"id",last:"digest"}),p({claimId:a,event:"writer.open",subject:we(r,o),actor:i},s`${De} = 'store.restore' AND ${$e(l)}`,E=>[le("active",E)],Ae("paused"))},abandon({claimId:a,actor:i,source:r,snapshot:o,last:l,phase:E}){return A({actor:i,last:l},{actor:"id",last:"digest"}),p({claimId:a,event:"writer.abandoned",subject:we(r,o),actor:i},s`${De} IN ('store.restore', 'writer.open') AND ${$e(l)}`,k=>[le("paused",k),vt(k)],Ae(E))},reclaim({claimId:a,actor:i,destination:r,snapshot:o,last:l}){return A({actor:i,last:l},{actor:"id",last:"digest"}),p({claimId:a,event:"writer.reclaimed",subject:we(r,o),actor:i},s`${De} = 'writer.moved' AND ${$e(l)}`,E=>[le("active",E)],Ae("paused"))}};async function Mn(a){A({claimId:a},{claimId:"uuid"});try{let i=await g(s`SELECT event, subject FROM audit WHERE claim_id = ${a}`);return i?{kind:"won",claimId:a,event:i.event,subject:i.subject}:{kind:"unknown",claimId:a}}catch{return{kind:"unknown",claimId:a}}}let Hn={list:a=>h(s`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${a} ORDER BY a.seq`),async verify({pageSize:a=500,count:i=null}={}){A({pageSize:a},{pageSize:"positive"}),i!==null&&A({count:i},{count:"positive"});let r=or,o=0;for(;;){let l=i===null?a:Math.min(a,i-r.count),E=await h(s`SELECT * FROM audit WHERE seq > ${o} ORDER BY seq LIMIT ${l}`);for(let k of E){let w=await sr(r,k);if(w.reason)return{ok:!1,seq:k.seq,claimId:k.claim_id,reason:w.reason};r=w,o=k.seq}if(r.count===i)return{ok:!0,...r};if(E.length<l)return i!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:Ln,store:{auth:Tt((a,i)=>h({sql:a,params:i})," AND expires_at > "+$.sql),tenants:N,principals:_,sites:F,tokens:H,grants:C,enrollments:v,policies:x,operations:D,approvals:G,challenges:xn,passkeys:In,writers:Cn,audit:Hn,resolve:Mn}}}var Ge=(e,t)=>lr(e,t).store;async function jt(e,{tenant:t,site:n,operationId:d}){try{let c=await e.operations.get(t,n,d);if(c?.required_action!==T.testChange)return{kind:"refused"};if(c.state==="completed")return{kind:"completed"};if(c.state!=="running")return{kind:"refused"};let{kind:u}=await e.operations.completeTest({claimId:Y(),tenant:t,site:n,operationId:d,runClaimId:c.run_claim});return u==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,d)).state==="completed"?"completed":u}}catch{return{kind:"unavailable"}}}var Q=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},S=(e,t)=>{if(!e)throw new Q(t)};function ie(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function re(e){S(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return S(ie(t)===e,"malformed"),t}var qt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),Ye=(e,t)=>e.length===t.length&&e.every((n,d)=>n===t[d]);function ve(e,t,n){S(n<8&&t<e.length,"malformed");let d=e[t]>>5,c=e[t]&31,u=t+1,f=c;if(d===7)return S(c>=20&&c<=22,"malformed"),[[!1,!0,null][c-20],u];if(c>=24){S(c<=26,"malformed");let m=1<<c-24;S(u+m<=e.length,"malformed"),f=0;for(let p of e.subarray(u,u+m))f=f*256+p;S(f>=[24,256,65536][c-24],"malformed"),u+=m}if(d===0)return[f,u];if(d===1)return[-1-f,u];if(d===2||d===3){S(f<=e.length-u,"malformed");let m=e.subarray(u,u+f);return[d===2?m:Pt(m),u+f]}S(d!==6,"malformed");let h=()=>{let[m,p]=ve(e,u,n+1);return u=p,m};if(d===4){let m=[];for(let p=0;p<f;p++)m.push(h());return[m,u]}let g=new Map;for(let m=0;m<f;m++){let p=h();S(["string","number"].includes(typeof p)&&!g.has(p),"malformed"),g.set(p,h())}return[g,u]}function Ut(e){let[t,n]=ve(e,0,0);return S(n===e.length,"malformed"),t}function Pt(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new Q("malformed")}}function Bt(e,{type:t,challenge:n,origin:d}){let c=Pt(e),u;try{u=JSON.parse(c)}catch{throw new Q("malformed")}S(u!==null&&typeof u=="object"&&!Array.isArray(u)&&JSON.stringify(u)===c.replaceAll("\\/","/"),"malformed"),S(u.type===t,"type"),S(typeof n=="string"&&n.length>0&&u.challenge===n,"challenge"),S(typeof d=="string"&&u.origin===d,"origin"),S((u.crossOrigin===void 0||u.crossOrigin===!1)&&u.topOrigin===void 0,"cross_origin")}async function zt(e,t,n){S(e.length>=37,"malformed"),S(typeof t=="string"&&t.length>0&&Ye(e.subarray(0,32),await qt(new TextEncoder().encode(t))),"rp_id");let d=e[32];S(d&1,"user_presence"),S(d&4,"user_verification");let c=!!(d&8),u=!!(d&16);S(c||!u,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);S(!!(d&64)===n,"malformed");let h={signCount:f,backupEligible:c,backupState:u},g=37;if(n){S(e.length>=55,"malformed");let m=e[53]*256+e[54];g=55+m,S(m>=1&&m<=1023&&g<e.length,"credential_id"),h.credentialId=e.subarray(55,g);let[,p]=ve(e,g,0);h.publicKey=e.subarray(g,p),g=p}if(d&128){let[m,p]=ve(e,g,0);S(m instanceof Map,"malformed"),g=p}return S(g===e.length,"malformed"),h}var Ke=2n**256n-2n**224n+2n**192n+2n**96n-1n,ur=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,Ft=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function pr(e,t){return e<Ke&&t<Ke&&(t*t-e*e*e+3n*e-ur)%Ke===0n}async function Xt(e){let t=Ut(e);S(t instanceof Map,"public_key");let n=(g,m)=>{let p=t.get(g);return S(p instanceof Uint8Array&&(m===void 0||p.length===m),"public_key"),p},d=t.get(3);S(d===-7||d===-257,"algorithm");let c,u,f,h;if(d===-7){S(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let g=n(-2,32),m=n(-3,32);S(pr(Ft(g),Ft(m)),"public_key"),c="raw",u=Uint8Array.from([4,...g,...m]),f={name:"ECDSA",namedCurve:"P-256"}}else{let g=n(-1),m=n(-2);h=g.length,S(t.size===4&&t.get(1)===3&&g.length>=256&&g.length<=512&&g[0]>=(g.length===256?128:1)&&g.at(-1)%2===1&&Ye(m,[1,0,1]),"public_key"),c="jwk",u={kty:"RSA",n:ie(g),e:ie(m)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:d,signatureLength:h,key:await crypto.subtle.importKey(c,u,f,!1,["verify"])}}catch{throw new Q("public_key")}}function fr(e){let t=new Uint8Array(64);S(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let d of[32,64]){let c=e[n+1],u=e.subarray(n+2,n+2+c);S(e[n]===2&&c>=1&&c<=33&&u.length===c,"signature");let f=u[0]===0;S(u[0]<128&&(f?c>1&&u[1]>=128:c<=32),"signature");let h=f?u.subarray(1):u;t.set(h,d-h.length),n+=2+c}return S(n===e.length,"signature"),t}async function gr(e,t,n){let{algorithm:d,signatureLength:c,key:u}=await Xt(e),f;d===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},u,fr(t),n):(S(t.length===c,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",u,t,n)),S(f===!0,"signature")}async function Jt({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:d,origin:c,rpId:u}){Bt(re(t),{type:"webauthn.create",challenge:d,origin:c});let f=Ut(re(n));S(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let h=await zt(f.get("authData"),u,!0);return S(Ye(h.credentialId,re(e)),"credential_id"),await Xt(h.publicKey),{credentialId:e,publicKey:ie(h.publicKey),signCount:h.signCount,backupEligible:h.backupEligible,backupState:h.backupState}}async function Gt({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:d,challenge:c,origin:u,rpId:f,passkey:h}){S(typeof h?.credentialId=="string"&&e===h.credentialId,"credential_id");let g=re(t),m=re(n);Bt(g,{type:"webauthn.get",challenge:c,origin:u});let{signCount:p,backupEligible:y,backupState:b}=await zt(m,f,!1);S(y===h.backupEligible,"backup_flags");let N=new Uint8Array(m.length+32);return N.set(m),N.set(await qt(g),m.length),await gr(re(h.publicKey),re(d),N),S(p>h.signCount||p===0&&h.signCount===0,"counter"),{signCount:p,backupState:b}}var hr=Object.freeze(["register","confirm","refuse"]),Er=hr.slice(1),Ze=()=>ie(crypto.getRandomValues(new Uint8Array(32))),Yt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ae=async e=>Array.from(await Yt(e),t=>t.toString(16).padStart(2,"0")).join(""),xe=/^[A-Za-z0-9_-]{43}$/,Kt=/^[A-Za-z0-9_-]{1,256}$/,mr=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Ve(e,t,...n){return ie(await Yt(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function yr(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var Le=class extends Error{},P=(e,t)=>{if(!e)throw new Le(t)},Ie=e=>async t=>{try{return await e(t)}catch(n){return n instanceof Le?{kind:"refused",reason:n.message}:n instanceof Q?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Zt({store:e,origin:t,rpId:n,accepts:d=[T.testChange]}){let c=new URL(t);if(c.origin!==t||c.hostname!==n||c.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function u(p){let y=await p;return y.kind==="unknown"&&(y=await e.resolve(y.claimId)),y.kind}async function f(p,y,b,N){let O=await u(p);if(O==="won")return null;if(O!=="refused")return{kind:O};let _=await e.challenges.retryAfter(y,b,N);return P(_!==null,"store"),{kind:"limited",retryAfter:_}}async function h(p,y){P(Kt.test(p)&&Kt.test(y),"input");let b=await e.enrollments.get(p,y);return P(b?.state==="active","enrollment"),P(yr(b.admin_origin,n),"admin_host"),b}async function g(p,y,b,N){P(Er.includes(N),"purpose"),P(mr.test(b),"input");let O=await e.operations.get(p,y,b);return P(O&&d.includes(O.required_action),"operation"),O}let m=(p,y,b)=>Ve(p,y,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Ie(async({tenant:p,site:y,link:b})=>{P(xe.test(b),"input");let N=await h(p,y),O=Ze(),_=await ae(b),F=await Ve(O,"register",p,y,_),H=await f(e.challenges.issue({claimId:Y(),actor:"passkey-page",tenant:p,site:y,purpose:"register",digest:await ae(F),linkDigest:_,ttl:X.challenge}),p,y,{linkDigest:_});return H||{kind:"ok",nonce:O,adminOrigin:N.admin_origin,options:{challenge:F,rp:{id:n,name:"Pagefeather management at "+c.host},user:{id:Ze(),name:y,displayName:y},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:X.challenge}}}),finishRegistration:Ie(async({tenant:p,site:y,link:b,nonce:N,credentialId:O,clientDataJSON:_,attestationObject:F})=>{P(xe.test(b)&&xe.test(N),"input"),await h(p,y);let H=await ae(b),q=await Ve(N,"register",p,y,H),C=await Jt({credentialId:O,clientDataJSON:_,attestationObject:F,challenge:q,origin:t,rpId:n}),v=Y(),x=await u(e.passkeys.register({claimId:v,tenant:p,site:y,linkDigest:H,challengeDigest:await ae(q),...C,ttl:X.registration}));return P(x!=="refused","store"),x!=="won"?{kind:x}:{kind:"ok",pendingId:v,shortCode:await Je(C.publicKey)}}),beginDecision:Ie(async({tenant:p,site:y,operationId:b,purpose:N})=>{let O=await h(p,y),_=await g(p,y,b,N),F=await e.policies.get(p,y),H=Ze(),q=await m(H,N,_),C=await f(e.challenges.issue({claimId:Y(),actor:"passkey-page",tenant:p,site:y,purpose:N,digest:await ae(q),operationId:b,ttl:X.challenge}),p,y,{operationId:b});return C||{kind:"ok",nonce:H,options:{challenge:q,rpId:n,allowCredentials:[],userVerification:"required",timeout:X.challenge},change:{operationId:b,changeId:_.change_id,action:_.required_action,request:JSON.parse(_.request),digest:_.digest,created:_.created,expiresAt:_.expires_at,adminOrigin:O.admin_origin,onePersonConfirms:F?.self_confirm===1}}}),finishDecision:Ie(async({tenant:p,site:y,operationId:b,purpose:N,nonce:O,credentialId:_,clientDataJSON:F,authenticatorData:H,signature:q})=>{P(xe.test(O),"input");let C=await h(p,y),v=await g(p,y,b,N),x=await e.passkeys.get(p,y,_);P(x?.enabled===1,"passkey");let D=await m(O,N,v),G=N==="confirm"&&v.required_action===T.testChange&&["running","completed"].includes(v.state),{signCount:be,backupState:ke}=await Gt({credentialId:_,clientDataJSON:F,authenticatorData:H,signature:q,challenge:D,origin:t,rpId:n,passkey:{credentialId:x.credential_id,publicKey:x.public_key,signCount:G?0:x.sign_count,backupEligible:x.backup_eligible===1}});if(G)P(await e.challenges.startedWith({tenant:p,site:y,operationId:b,challengeDigest:await ae(D),credentialId:_}),"store");else{N==="confirm"&&await e.operations.completeLeftTest({tenant:p,site:y});let te=await u(e.challenges[N]({claimId:Y(),tenant:p,site:y,operationId:b,challengeDigest:await ae(D),credentialId:_,signCount:be,backupState:ke}));if(P(te!=="refused","store"),te!=="won")return{kind:te}}let se="refused";return N==="confirm"&&(se=(await jt(e,{tenant:p,site:y,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:v.change_id,state:se,final:se!=="running",adminOrigin:C.admin_origin}})})}var br={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Vt=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ee=(e,t)=>Vt(br[e],{error:{kind:e,retryAfter:t}}),kr=16384;async function Ar(e){let t=e.body?.getReader(),n=[],d=0;for(;t;){let{done:f,value:h}=await t.read();if(f)break;if(d+=h.length,d>kr)return t.cancel().catch(()=>{}),null;n.push(h)}let c=new Uint8Array(d),u=0;for(let f of n)c.set(f,u),u+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(c)}var Ce=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(d,{flow:c,params:{tenant:u,site:f}}){if(d.method!=="POST")return ee("method_not_allowed");if(d.headers.has("authorization")||new URL(d.url).search)return ee("invalid_request");if(d.headers.get("sec-fetch-site")!=="same-origin"||d.headers.get("origin")!==c.origin)return ee("wrong_origin");if(d.headers.get("content-type")!=="application/json")return ee("unsupported_media_type");let h;try{let y=await Ar(d);if(y===null)return ee("too_large");if(h=JSON.parse(y),JSON.stringify(h)!==y||Object.keys(h).sort().join()!==[...n].sort().join()||!Object.values(h).every(b=>typeof b=="string"))return ee("invalid_request")}catch{return ee("invalid_request")}let g=await c[t]({...h,tenant:u,site:f});if(g.kind!=="ok")return ee(g.kind,g.retryAfter);let{kind:m,...p}=g;return Vt(200,p)}}),Qt=Object.freeze([Ce("registration/begin","beginRegistration",["link"]),Ce("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Ce("decision/begin","beginDecision",["operationId","purpose"]),Ce("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var wr=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),Qe="text/javascript; charset=utf-8",Sr=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",mt]],["/assets/pages/ui.js",[Qe,yt]],["/assets/pages/register.js",[Qe,bt]],["/assets/pages/confirm.js",[Qe,kt]]]),Tr={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},oe=e=>String(e).replace(/[&<>"']/g,t=>Tr[t]);function tn({title:e,module:t,data:n,main:d}){let c=Object.entries(n).map(([u,f])=>" data-"+u+'="'+oe(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${oe(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${oe(t)}"><\/script>
</head>
<body>
<main${c.join("")}>
<h1>${oe(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${d}
</main>
</body>
</html>
`}var nn=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",rn=(e,t)=>`<dt>Tenant</dt><dd class="stored">${oe(e)}</dd>
<dt>Site</dt><dd class="stored">${oe(t)}</dd>`,Nr=(e,t,n)=>tn({title:"Register a passkey",module:"register.js",data:{api:nn(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${oe(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${rn(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),$r=(e,t,n)=>tn({title:"Confirm a change",module:"confirm.js",data:{api:nn(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${rn(e,t)}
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
</section>`}),Me="([A-Za-z0-9_-]{1,256})",Rr="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",_r=new RegExp("^/changes/"+Me+"/"+Me+"/"+Rr+"$"),Dr=Qt.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",Me).replace("{site}",Me)+"$")})),an=(e,t)=>new Response(t,{headers:{...wr,"content-type":e}}),en=e=>an("text/html; charset=utf-8",e);function on({flow:e}){return async t=>{let n=new URL(t.url).pathname;for(let{route:u,pattern:f}of Dr){let h=f.exec(n);if(h)return await u.handle(t,{flow:e,params:{tenant:h[1],site:h[2]}})}if(t.method!=="GET")return null;let d=Sr.get(n);if(d)return an(...d);let c=wt.exec(n);return c?en(Nr(e,c[1],c[2])):(c=_r.exec(n),c?en($r(c[1],c[2],c[3])):null)}}var he=Object.freeze([pe]),He=1024,Or=36e5,J=(e,t)=>[e,{error:{kind:t}}];async function vr(e){let t=e.body?.getReader(),n=new Uint8Array(He),d=0;for(;t;){let{done:c,value:u}=await t.read();if(c)break;if(d+u.length>He)return t.cancel().catch(()=>{}),null;n.set(u,d),d+=u.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,d))}async function sn(e,t){if(new URL(e.url).search)return J(400,"invalid_query");let n;try{n=await vr(e)}catch{return J(400,"invalid_request")}return n===null?J(413,"too_large"):t.includes(n)?null:J(400,"invalid_request")}async function xr(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),d=>d.toString(16).padStart(2,"0")).join("")}async function cn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var et=(e,t)=>e?.required_action===T.testChange&&e.principal===t.principal;async function dn(e,{tenant:t,site:n,caller:d,request:c}){if(c.headers.get("content-type")!=="application/json")return J(415,"unsupported_media_type");let u=await sn(c,he);if(u)return u;let f=c.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return J(400,"invalid_idempotency_key");let h=await e.enrollments.get(t,n),g=await e.policies.get(t,n),m=await cn(e,e.operations.submit({claimId:Y(),tenant:t,site:n,key:f,request:he[0],action:T.testChange,requesterDigest:d.digest,ttl:Or,changeId:await xr(d.principal,f),enrollmentRevision:h?.revision??1,policyRevision:g?.revision??1}));if(m.kind==="won")return[201,{operationId:m.claimId,state:"queued"}];if(m.kind==="existing")return[200,{operationId:m.operation.id,state:m.operation.state}];if(m.kind==="limited")return[...J(429,"limited"),{"retry-after":String(Math.ceil(m.retryAfter/1e3))}];let p={conflict:409,refused:409,unsupported:409}[m.kind];return p?J(p,m.kind):J(503,"store_unavailable")}async function ln(e,{tenant:t,site:n,id:d,caller:c,request:u}){let f=await sn(u,[""]);if(f)return f;let h=await e.operations.get(t,n,d);if(!et(h,c))return J(404,"not_found");let g=[200,{operationId:d,state:"cancelled"}];if(h.state==="cancelled")return g;let{kind:m}=await cn(e,e.operations.cancel({claimId:Y(),tenant:t,site:n,operationId:d,requesterDigest:c.digest}));return m==="won"?g:m==="refused"?J(409,"refused"):J(503,"store_unavailable")}var fn=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:T.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:T.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:T.operationsRead}],Ir={operationId:{type:"string"},state:{type:"string"}},un={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+He+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},tt=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Ir}}}}),Cr=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+he.join(" or "),enum:he.map(e=>JSON.parse(e))}}}},responses:{...un,200:tt("The operation of an earlier request with this key"),201:tt("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...un,200:tt("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function Lr({writes:e=!1}={}){let t={};for(let n of fn){let d=[...n.path.matchAll(/\{(\w+)\}/g)].map(c=>({name:c[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&d.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:d,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:d,...c}of e?Cr:[]){let u=[...n.matchAll(/\{(\w+)\}/g)].map(f=>({name:f[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...u,...d],security:[{bearer:[]}],...c}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function pn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?fe(JSON.parse(e.result)):null),n}function M(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function gn({auth:e,operations:t,siteStatus:n,writeStore:d,origin:c}){let u=d&&c?.rpId?on({flow:Zt({store:d,origin:c.origin,rpId:c.rpId})}):void 0,f=async(g,m,p,y)=>{let b=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(g.headers.get("authorization")??"")?.[1];return ht(e,b,{tenant:m,site:p,action:y})},h=({kind:g})=>M({unauthenticated:401,forbidden:403,store_unavailable:503}[g]??503,{error:{kind:g}});return async g=>{let m=await u?.(g);if(m)return m;let p=new URL(g.url).pathname;if(g.method==="GET"&&p==="/api/v1/health")return M(200,{version:"1",status:"ok"});if(g.method==="GET"&&p==="/api/v1/openapi.json")return M(200,Lr({writes:!!d}));let y=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(p);if(g.method==="GET"&&y){let[,C,v]=y,x=fn.find(G=>G.path.endsWith("/status")),D=await f(g,C,v,x.action);if(!D.allowed)return h(D);if(new URL(g.url).search||g.body)return M(400,{error:{kind:"invalid_query"}});if(!n)return M(503,{error:{kind:"unavailable"}});try{let G=await n(C,v,{signal:g.signal,principal:D.principal,digest:D.digest});return G.kind==="not_found"?M(404,{error:{kind:"not_found"}}):G.kind!=="status"?M(503,{error:{kind:G.kind}}):M(200,G)}catch{return M(503,{error:{kind:"unavailable"}})}}let b=d&&g.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(p);if(b){let[,C,v,x]=b,D=await f(g,C,v,T.testChange);if(!D.allowed)return h(D);try{return M(...await(x?ln:dn)(d,{tenant:C,site:v,id:x,caller:D,request:g}))}catch{return M(503,{error:{kind:"store_unavailable"}})}}let N=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(p);if(g.method!=="GET"||!N)return M(404,{error:{kind:"not_found"}});let[,O,_,F]=N,H=await f(g,O,_,T.operationsRead),q=d&&F&&H.kind==="forbidden"?await f(g,O,_,T.testChange):H;if(!q.allowed)return h(q);try{if(F){let D=await t.get(O,_,F);return D&&(H.allowed||et(D,q))?M(200,pn(D,!0)):M(404,{error:{kind:"not_found"}})}let C=new URL(g.url).searchParams,v=C.get("limit");if([...C.keys()].some(D=>!["limit","cursor"].includes(D))||v!==null&&!/^[0-9]{1,3}$/.test(v))return M(400,{error:{kind:"invalid_query"}});let x;try{x=await t.historyPage(O,_,{limit:v===null?50:Number(v),cursor:C.get("cursor")})}catch(D){if(["Invalid limit","Invalid cursor"].includes(D.message))return M(400,{error:{kind:"invalid_query"}});throw D}return M(200,{operations:x.operations.map(D=>pn(D)),nextCursor:x.nextCursor})}catch{return M(503,{error:{kind:"store_unavailable"}})}}}function hn(e,{share:t=!0}={}){let n=new Map;return async(d,c,{signal:u,principal:f,digest:h}={})=>{let g=JSON.stringify([d,c]);if(u?.aborted)return{kind:"unknown"};let m=n.get(g);if(!m){let b=[...n.values()].filter(N=>N.tenant===d).length;if(n.size>=4||b>=2)return{kind:"busy"};m=Object.assign(new Set,{tenant:d}),n.set(g,m)}if(m.size>=32||[...m].some(b=>b.controller.signal.aborted))return{kind:"busy"};let p=t?m.values().next().value:void 0;if(!p){let b=new AbortController,N=Promise.resolve().then(()=>e(d,c,{signal:b.signal,principal:f,digest:h})).finally(()=>{m.delete(p),m.size===0&&n.delete(g)});p={controller:b,promise:N,callers:0},m.add(p)}p.callers++;let y;try{if(!u)return await p.promise;let b=new Promise(N=>{y=()=>N({kind:"unknown"}),u.addEventListener("abort",y,{once:!0}),u.aborted&&y()});return await Promise.race([p.promise,b])}finally{y&&u.removeEventListener("abort",y),p.callers--,p.callers===0&&u?.aborted&&p.controller.abort()}}}var Mr=["completed","failed","refused","partial"],Hr=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function En(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Mr[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Hr.includes(n.error?.kind)))return{kind:"unknown"};let d={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(d.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:d}}var Wr=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function nt({auth:e,operations:t,executor:n,revision:d,writeStore:c,origin:u}={}){let f=Wr(d)&&typeof n?.status=="function"?hn(async(g,m,{signal:p,principal:y,digest:b})=>{let N=await n.status({tenant:g,site:m,principal:y,digest:b,command:"site status",revision:d},{signal:p});return En(N,m)},{share:!1}):void 0;return gn({auth:e,operations:t,siteStatus:f&&((g,m,p)=>f(g,m,{...p,signal:AbortSignal.any([p.signal,AbortSignal.timeout(12e3)])})),writeStore:c,origin:u})}var jr="private, no-store, no-cache, max-age=0",Fr={"cache-control":jr,"cdn-cache-control":"no-store","surrogate-control":"no-store"},qr={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},Ur="max-age=31536000",me="PF_MANAGEMENT_WRITES",mn="test-change",ye=e=>e===mn,yn=(e,t)=>!e||ye(t)?e:$t(e),Pr=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function rt(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Pr.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function bn(e,t=!1){let n=new Headers(e.headers);for(let[d,c]of Object.entries(Fr))n.set(d,c);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",Ur);for(let[d,c]of Object.entries(qr))n.has(d)||n.set(d,c);return new Response(e.body,{status:e.status,headers:n})}function Ee(e,t,n){return bn(Response.json({error:{kind:t}},{status:e}),n)}function kn({origin:e,handler:t,accepts:n=()=>!0}){let d=e?.origin.startsWith("http:");return async c=>{if(!e)return Ee(503,"origin_not_configured");let u=null;try{u=new URL(c.url).origin}catch{}if(u!==e.origin||!n(c))return Ee(421,"wrong_origin",d);try{return bn(await t(c),d)}catch{return Ee(503,"unavailable",d)}}}function An(e,t){return e&&t?t(e):{}}var We="PF_MANAGEMENT_STORE_ID",je="PF_MANAGEMENT_GENERATION",wn="x-pagefeather-settings";async function Sn({storeId:e,generation:t,writes:n}){if(!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(e??""))return null;let d=`${e}/${t}/${n?"on":"off"}`;return[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(d))).slice(0,6)].map(u=>u.toString(16).padStart(2,"0")).join("")}var Tn="DB",Nn="PF_MANAGEMENT_ORIGIN",$n=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var it=2,Br="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",zr=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Xr=`SELECT type, name, tbl_name, trim(replace(replace(replace(${zr}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Jr(e){let{rows:t}=await e.read({sql:Xr+" ORDER BY type, name",params:[]});if(!t.length)throw new j("unavailable");let n=t.map(c=>[c.type,c.name,c.tbl_name,c.sql]),d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(d),c=>c.toString(16).padStart(2,"0")).join("")}async function Rn(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function _n(e){if(await Jr(e)!==Br)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+it)}async function Gr(e,{storeId:t,generation:n}){if(await Rn(e)!==it)throw new Error("unsupported_schema");if(await _n(e),!await Wt(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function Dn({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let d;try{d=Ge(n,{storeId:e,generation:Number(t)})}catch{return{}}let c,u=()=>c??=Gr(n,{storeId:e,generation:Number(t)}).catch(h=>{throw c=void 0,h}),f=(h,g)=>typeof h[g]!="function"?Object.fromEntries(Object.keys(h[g]).map(m=>[m,f(h[g],m)])):async(...m)=>(await u(),h[g](...m));return Object.fromEntries(Object.keys(d).map(h=>[h,f(d,h)]))}}var Kr=!0,vn=e=>Be(Zr(e),Kr),Yr=15e3;async function On(e,t){let n,d=new Promise((c,u)=>{n=setTimeout(()=>u(new Error("D1 gave no reply in time")),t)});try{return await Promise.race([e,d])}finally{clearTimeout(n)}}function Zr(e,t=Yr){let n=c=>{let{sql:u,params:f}=Pe(c);return e.prepare(u).bind(...f)},d=c=>{if(c?.success!==!0||!Array.isArray(c.results)||!Number.isSafeInteger(c.meta?.changes))throw new Error("Invalid D1 result");return{rows:c.results.map(u=>({...u})),changes:c.meta.changes}};return{work:ne.any,async atomic(c){if(!Array.isArray(c)||!c.length)throw new j("unavailable");let u;try{u=c.map(n)}catch(f){throw new j("unavailable",{cause:f})}try{let f=await On(e.batch(u),t);if(f.length!==c.length)throw new Error("Invalid D1 result");return f.map(d)}catch(f){throw new j(Rt(String(f?.message)),{cause:f})}},async read(c){let u;try{u=await On(n(c).all(),t)}catch(f){throw new j("unavailable",{cause:f})}if(u?.meta?.changed_db!==!1||u.meta.rows_written!==0)throw new j("unknown",{cause:new Error("D1 does not report this as a read")});try{return{rows:d(u).rows,changes:0}}catch(f){throw new j("unavailable",{cause:f})}}}}function Vr({createDriver:e=vn,createStore:t}={}){let n=new WeakMap,d=nt(),c=(u,f)=>{let h=ye(u[me]),g=u.CONTROLLER&&typeof u.CONTROLLER=="object"?u.CONTROLLER:u;n.has(g)||n.set(g,new Map);let m=n.get(g),p=h+" "+f.origin;if(!m.has(p)){let y=u[Tn],b=g===u.CONTROLLER?g:An(yn(y&&e(y),u[me]),t??Dn({storeId:u[We],generation:u[je]}));m.set(p,h||b.auth||b.executor?nt({...b,origin:f,writeStore:h?b:void 0}):d)}return m.get(p)};return{async fetch(u,f={}){if($n(Object.keys(f)))return Ee(503,"forbidden_credential");let h=rt(f[Nn]),g=await kn({origin:h,handler:p=>c(f,h)(p)})(u),m=await Sn({storeId:f[We],generation:f[je],writes:ye(f[me])});return m&&g.headers.set(wn,m),g}}}var da=Vr();export{Vr as cloudflareHost,da as default};
