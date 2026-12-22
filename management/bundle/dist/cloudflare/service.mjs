var _=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),ye=Object.freeze([_.packagesWrite,_.testChange]),de=Object.freeze([_.write,_.restore,_.remove,_.deleteData]),Nn=new Map([["write",_.write],["restore",_.restore],["remove",_.remove],["delete_data",_.deleteData]]);function rt(e){try{return Nn.get(JSON.parse(e)?.command)??null}catch{return null}}var _n=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function le(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:_n.has(e.error?.kind)?e.error.kind:"execution"}),t}async function it(e,t,n,d){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let i=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),c=Array.from(new Uint8Array(i),f=>f.toString(16).padStart(2,"0")).join("");return await at(e,c,n,d)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function at(e,t,{tenant:n,site:d,action:i},c){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(c??Date.now()))return{allowed:!1,kind:"unauthenticated"};let h=p=>typeof p=="string"&&p.length>0;return!h(f.tenant)||!h(f.principal)||!Array.isArray(f.grants)||f.grants.some(p=>!p||typeof p!="object"||!h(p.action)||!(p.site===null||h(p.site)))?{allowed:!1,kind:"store_unavailable"}:!h(n)||f.tenant!==n||!h(i)||!(d===null||h(d))||!f.grants.some(p=>p.action===i&&p.site===d)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}var ot=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,st=String.raw`export const TEXT_LIMIT = 200;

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
`,ct=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,dt=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var lt="([A-Za-z0-9_-]{1,256})";var ut=new RegExp("^/passkeys/register/"+lt+"/"+lt+"$");function pt(e,t,{limit:n=50,cursor:d=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let i=null;if(d!==null){if(typeof d!="string"||d.length>256||!/^[A-Za-z0-9_-]+$/.test(d))throw new Error("Invalid cursor");try{i=JSON.parse(atob(d.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(i)||i.length!==2||!Number.isSafeInteger(i[0])||typeof i[1]!="string"||!/^[a-f0-9-]{36}$/.test(i[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(i?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...i?[i[0],i[0],i[1]]:[],n+1],page(c){let f=c.slice(0,n),h=f.at(-1);return{operations:f,nextCursor:c.length<=n?null:btoa(JSON.stringify([h.created,h.id])).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"")}}}}function ft(e,t=""){return{async lookup(n){let d=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(d.length!==1)return null;let i=d[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(i,f)))throw new Error("Invalid token row");let c=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[i.tenant,i.principal]);return{tenant:i.tenant,principal:i.principal,expiresAt:i.expires_at,revokedAt:i.revoked_at,grants:c}}}}var j=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function Ie(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new j("unavailable",{cause:new Error("Invalid statement")});return e}var ht=new WeakSet;function l(e,...t){let n=e[0],d=[];t.forEach((c,f)=>{if(c!==null&&typeof c=="object"){if(!ht.has(c))throw new Error("Invalid SQL value");n+=c.sql,d.push(...c.params)}else n+="?",d.push(c);n+=e[f+1]});let i=Object.freeze({sql:n,params:Object.freeze(d)});return ht.add(i),i}var R=l`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,Rn=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/g;function $n(e){let t=Ie(e).sql.replace(Rn," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new j("unavailable",{cause:new Error("This statement is not a read")});return e}function Ce(e,t){return Object.freeze({read:async n=>e.read($n(n)),atomic:async n=>{if(t!==!0)throw new j("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var gt=e=>Ce(e,!1),mt=e=>/constraint/i.test(e)?"unavailable":"unknown";var J=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Dn=5,vn=20,On=60,xn=5,In=15,Et=36e5,Cn=10,At=Object.values(_),Ln=[_.operationsRead,_.siteRead,_.preflight,_.approve],Mn=At.filter(e=>!Ln.includes(e)),Hn=["completed","refused","failed","partial"],Wn={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",action:e=>At.includes(e),writeAction:e=>Mn.includes(e),outcome:e=>Hn.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function A(e,t){for(let[n,d]of Object.entries(t))if(!Wn[d](e?.[n]))throw new Error("Invalid store input: "+n)}function ce(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return l`${R} + ${e}`}async function we(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function Me(e){return(await we(e)).slice(0,16).match(/.{4}/g).join("-")}var yt=e=>we(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),jn=(e,t)=>we(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),Y=()=>crypto.randomUUID(),K=(...e)=>e.reduce((t,n)=>l`${t} AND ${n}`),ue=({token:e,tenant:t,principal:n,site:d,action:i})=>l`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${R} AND g.site = ${d} AND g.action = ${i})`,bt=e=>l`(SELECT principal FROM tokens WHERE digest = ${e})`,Le=ue({token:l`o.requester_token`,tenant:l`o.tenant`,principal:l`o.principal`,site:l`o.site`,action:l`o.required_action`}),Fn=l`(${ye[0]}, ${ye[1]})`,kt=l`o.required_action IN (${de[0]}, ${de[1]},
  ${de[2]}, ${de[3]})`,qn=l`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,be=l`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Fn}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,ke=l`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${R}`,wt=l`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function St(e,{storeId:t,generation:n}){let d=await He(e,{storeId:t,generation:n}).writers.get();return d?.store_id===t&&d.generation===n}function He(e,{storeId:t,generation:n}){A({storeId:t,generation:n},{storeId:"id",generation:"positive"});let d=l`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,i=async a=>(await e.read(a)).rows,c=async a=>(await i(a))[0]??null;async function f({claimId:a,event:o,tenant:r=null,site:s=null,subject:u,actor:E},k,T,S){A({claimId:a},{claimId:"uuid"}),typeof E=="string"?(A({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let O=await yt({claim_id:a,event:o,tenant:r,site:s,subject:u,actor:E}),W=l`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${a})`,L=[l`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${a}, ${r}, ${s}, ${o}, ${u}, ${E}, ${R}, ${O},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${S} AND ${k}`,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${W}`];for(let q of T(W,a)){if(q.optional){L.push(q.optional);continue}L.push(q,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${W}`)}let Z;try{Z=await e.atomic(L)}catch(q){if(!(q instanceof j)||q.kind!=="unavailable")return{kind:"unknown",claimId:a};try{return{kind:(await c(l`SELECT digest FROM audit WHERE claim_id = ${a}`))?.digest===O?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:a}}}let X=Array.isArray(Z)&&Z.length===L.length?Z[0]?.changes:null;return X===1?{kind:"won",claimId:a}:X===0?{kind:"refused"}:{kind:"unknown",claimId:a}}async function h(a,o,r,s=d){let u=await f(a,o,r,s);return u.kind==="stored"?{kind:"unknown",claimId:a.claimId}:u}let p={tenant:"id",site:"id"},m=(a,o,r,s)=>l`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${o} AND ${s})`,g={add({claimId:a,actor:o,tenant:r}){return A({actor:o,tenant:r},{actor:"id",tenant:"id"}),h({claimId:a,event:"tenant.add",tenant:r,subject:r,actor:o},l`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,s=>[l`INSERT INTO tenants (id) SELECT ${r} WHERE ${s}`])},list:()=>i(l`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${R}) AS tokens
      FROM tenants t ORDER BY t.id`)},y=a=>l`EXISTS (SELECT 1 FROM tenants WHERE id = ${a})`,b={add({claimId:a,actor:o,tenant:r,principal:s}){return A({actor:o,tenant:r,principal:s},{actor:"id",tenant:"id",principal:"id"}),h({claimId:a,event:"principal.add",tenant:r,subject:s,actor:o},l`${y(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${s})`,u=>[l`INSERT INTO principals (tenant, id) SELECT ${r}, ${s} WHERE ${u}`])}},N={add({claimId:a,actor:o,tenant:r,site:s}){return A({actor:o,tenant:r,site:s},{actor:"id",...p}),h({claimId:a,event:"site.add",tenant:r,site:s,subject:s,actor:o},l`${y(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${s})`,u=>[l`INSERT INTO sites (tenant, id) SELECT ${r}, ${s} WHERE ${u}`])},list:a=>i(l`SELECT tenant, id FROM sites WHERE tenant = ${a} ORDER BY id`)},v={issue({claimId:a,actor:o,tenant:r,principal:s,digest:u,ttl:E}){A({actor:o,tenant:r,principal:s,digest:u},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let k=ce(E,J.token);return h({claimId:a,event:"token.issue",tenant:r,subject:u,actor:o},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${s})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${u})`,T=>[l`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${u}, ${r}, ${s}, ${k} WHERE ${T}`])},revoke({claimId:a,actor:o,tenant:r,digest:s}){return A({actor:o,tenant:r,digest:s},{actor:"id",tenant:"id",digest:"digest"}),h({claimId:a,event:"token.revoke",tenant:r,subject:s,actor:o},l`EXISTS (SELECT 1 FROM tokens WHERE digest = ${s} AND tenant = ${r} AND revoked_at IS NULL)`,u=>[l`UPDATE tokens SET revoked_at = ${R} WHERE digest = ${s} AND ${u}`])},list:a=>i(l`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${a} ORDER BY t.principal, t.digest`)};function $({actor:a,tenant:o,principal:r,site:s,action:u}){return A({actor:a,tenant:o,principal:r,action:u},{actor:"id",tenant:"id",principal:"id",action:"action"}),s!==null&&A({site:s},{site:"id"}),{subject:JSON.stringify([r,s,u]),match:l`tenant = ${o} AND principal = ${r} AND site IS ${s} AND action = ${u}`}}let F={list:(a,o)=>i(l`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${a} AND site IS ${o} ORDER BY principal, action`),add(a){let{claimId:o,actor:r,tenant:s,principal:u,site:E,action:k}=a,{subject:T,match:S}=$(a);return h({claimId:o,event:"grant.add",tenant:s,site:E,subject:T,actor:r},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${s} AND id = ${u})
          AND (${E} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${s} AND id = ${E}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${S})`,O=>[l`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${s}, ${u}, ${E}, ${k} WHERE ${O}`])},remove(a){let{claimId:o,actor:r,tenant:s,site:u}=a,{subject:E,match:k}=$(a);return h({claimId:o,event:"grant.remove",tenant:s,site:u,subject:E,actor:r},l`EXISTS (SELECT 1 FROM grants WHERE ${k})`,T=>[l`DELETE FROM grants WHERE ${k} AND ${T}`])}},H={get:(a,o)=>c(l`SELECT * FROM enrollments WHERE tenant = ${a} AND site = ${o}`),set({claimId:a,actor:o,tenant:r,site:s,adminOrigin:u,state:E,expectedRevision:k,resume:T=!1}){if(A({actor:o,tenant:r,site:s,adminOrigin:u,expectedRevision:k},{actor:"id",...p,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||T&&E!=="active")throw new Error("Invalid store input: state");return h({claimId:a,event:"enrollment."+(T?"resumed":E),tenant:r,site:s,subject:u,actor:o},K(l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${s})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${s}), 0) = ${k}`,...T?[l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${s}
            AND state = 'suspended' AND admin_origin = ${u})`]:[]),S=>[l`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${s}, ${u}, 1, ${E} WHERE ${S}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},P={get:(a,o)=>c(l`SELECT * FROM policies WHERE tenant = ${a} AND site = ${o}`),set({claimId:a,actor:o,tenant:r,site:s,selfConfirm:u,expectedRevision:E}){return A({actor:o,tenant:r,site:s,selfConfirm:u,expectedRevision:E},{actor:"id",...p,selfConfirm:"flag",expectedRevision:"count"}),h({claimId:a,event:"policy.set",tenant:r,site:s,subject:"self_confirm="+u,actor:o},l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${s})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${s}), 0) = ${E}`,k=>[l`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${s}, 1, ${Number(u)} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},x={get:(a,o,r)=>c(l`SELECT * FROM operations WHERE tenant = ${a} AND site = ${o} AND id = ${r}`),async historyPage(a,o,r){let s=pt(a,o,r);return s.page(await i(s))},async submit({claimId:a,tenant:o,site:r,key:s,request:u,action:E,requesterDigest:k,ttl:T,changeId:S=null,enrollmentRevision:O=null,policyRevision:W=null}){A({tenant:o,site:r,key:s,request:u,action:E,requesterDigest:k},{...p,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let L=ye.includes(E);if(rt(u)!==(L?null:E))throw new Error("Invalid store input: action");if(L)A({changeId:S,enrollmentRevision:O,policyRevision:W},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(S!==null||O!==null||W!==null)throw new Error("Invalid store input: changeId");let Z=ce(T,J.operation),X=await we(JSON.stringify([r,u])),q=bt(k),V=ue({token:k,tenant:o,principal:q,site:r,action:E}),Oe=[V,l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${o} AND principal = ${q} AND key = ${s})`];L&&Oe.push(l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${o} AND site = ${r} AND change_id = ${S})`,l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${o} AND site = ${r}
            AND state = 'active' AND revision = ${O})`,l`EXISTS (SELECT 1 FROM policies WHERE tenant = ${o} AND site = ${r} AND revision = ${W})`);let Ze=l`tenant = ${o} AND state = 'queued' AND expires_at > ${R}`,Ve=l`tenant = ${o} AND created > ${R} - ${Et}`,Qe=l`principal = ${q}`,et=l`expires_at - ${R}`,tt=l`created + ${Et} - ${R}`,nt=[[Ze,et,vn],[Ve,tt,On],[K(Ze,Qe),et,xn],[K(Ve,Qe),tt,In]],kn=K(...nt.map(([z,,me])=>l`(SELECT count(*) FROM operations WHERE ${z}) < ${me}`)),[wn,An,Sn,Tn]=nt.map(([z,me,Ee])=>l`coalesce((SELECT ${me} FROM operations WHERE ${z} ORDER BY 1 DESC LIMIT 1 OFFSET ${Ee-1}), 0)`);await x.completeLeftTest({tenant:o,site:r});let se=await f({claimId:a,event:"operation.submit",tenant:o,site:r,subject:a,actor:{kind:"token",name:k}},K(...Oe,kn),z=>[l`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${a}, ${o}, ${q}, ${r}, ${s}, ${X}, 'queued', ${R}, ${R},
          ${u}, ${E}, ${k}, ${Z}, ${S}, ${O}, ${W}
        WHERE ${z}`],d);if(!["refused","stored"].includes(se.kind))return se;let xe=se.kind==="stored"?{kind:"unknown",claimId:a}:se;try{let z=await c(l`SELECT * FROM operations WHERE tenant = ${o} AND principal = ${q}
          AND key = ${s} AND ${V}`);if(!z){let Ee=se.kind==="refused"&&await c(l`SELECT max(${wn}, ${An}, ${Sn}, ${Tn}) AS wait WHERE ${K(...Oe)}`);return Ee?.wait>0?{kind:"limited",retryAfter:Ee.wait}:xe}return z.digest===X&&z.required_action===E&&z.requester_token===k&&z.change_id===S?{kind:"existing",operation:z}:{kind:"conflict"}}catch{return xe===se?{kind:"unavailable"}:xe}},cancel({claimId:a,tenant:o,site:r,operationId:s,requesterDigest:u}){A({tenant:o,site:r,operationId:s,requesterDigest:u},{...p,operationId:"uuid",requesterDigest:"digest"});let E=ue({token:u,tenant:o,principal:l`o.principal`,site:r,action:l`o.required_action`});return h({claimId:a,event:"operation.cancel",tenant:o,site:r,subject:s,actor:{kind:"token",name:u}},m(o,r,s,l`o.state = 'queued' AND ${E}`),k=>[l`UPDATE operations SET state = 'cancelled', updated = ${R} WHERE id = ${s} AND ${k}`])},expire({claimId:a,actor:o,tenant:r,site:s,operationId:u}){return A({actor:o,tenant:r,site:s,operationId:u},{actor:"id",...p,operationId:"uuid"}),h({claimId:a,event:"operation.expire",tenant:r,site:s,subject:u,actor:o},m(r,s,u,l`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${R})`),E=>[l`UPDATE operations SET state = 'expired', updated = ${R} WHERE id = ${u} AND ${E}`])},claim({claimId:a,tenant:o,site:r,operationId:s,approvalId:u,configRevision:E}){A({tenant:o,site:r,operationId:s,approvalId:u,configRevision:E},{...p,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let k=ue({token:l`a.approver_token`,tenant:l`a.tenant`,principal:l`a.approver`,site:l`a.site`,action:_.approve});return h({claimId:a,event:"operation.claim",tenant:o,site:r,subject:s,actor:{kind:"approval",name:u}},m(o,r,s,K(kt,ke,Le,be,wt,l`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${u} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${R}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${k})`)),T=>[l`UPDATE approvals SET consumed_at = ${R}, consumed_claim = ${a}
          WHERE id = ${u} AND consumed_at IS NULL AND ${T}`,l`UPDATE operations SET state = 'running', run_claim = ${a}, updated = ${R}
          WHERE id = ${s} AND state = 'queued' AND ${T}`])},finish({claimId:a,actor:o,tenant:r,site:s,operationId:u,runClaimId:E,state:k,result:T}){return A({actor:o,tenant:r,site:s,operationId:u,runClaimId:E},{actor:"id",...p,operationId:"uuid",runClaimId:"uuid"}),k!=="unknown"&&A({state:k},{state:"outcome"}),h({claimId:a,event:"operation."+k,tenant:r,site:s,subject:u,actor:o},m(r,s,u,l`o.state = 'running' AND o.run_claim = ${E}`),S=>[l`UPDATE operations SET state = ${k}, result = ${JSON.stringify(le(T))}, updated = ${R}
          WHERE id = ${u} AND state = 'running' AND ${S}`])},completeTest({claimId:a,tenant:o,site:r,operationId:s,runClaimId:u}){return A({tenant:o,site:r,operationId:s,runClaimId:u},{...p,operationId:"uuid",runClaimId:"uuid"}),h({claimId:a,event:"operation.completed",tenant:o,site:r,subject:s,actor:{kind:"service",name:"test-change"}},m(o,r,s,l`o.state = 'running' AND o.run_claim = ${u}
        AND o.required_action = ${_.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[l`UPDATE operations SET state = 'completed', result = ${JSON.stringify(le({code:0,ok:!0}))},
        updated = ${R} WHERE id = ${s} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:a,site:o}){A({tenant:a,site:o},p);try{let r=await c(l`SELECT id, run_claim FROM operations WHERE tenant = ${a} AND site = ${o}
          AND state = 'running' AND required_action = ${_.testChange}`);return r?await x.completeTest({claimId:Y(),tenant:a,site:o,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:a,actor:o,tenant:r,site:s,operationId:u}){return A({actor:o,tenant:r,site:s,operationId:u},{actor:"id",...p,operationId:"uuid"}),h({claimId:a,event:"operation.recover",tenant:r,site:s,subject:u,actor:o},m(r,s,u,l`o.state = 'running'`),E=>[l`UPDATE operations SET state = 'unknown', updated = ${R}
          WHERE id = ${u} AND state = 'running' AND ${E}`])},settle({claimId:a,actor:o,tenant:r,site:s,operationId:u,state:E}){return A({actor:o,tenant:r,site:s,operationId:u,state:E},{actor:"id",...p,operationId:"uuid",state:"outcome"}),h({claimId:a,event:"operation.settle",tenant:r,site:s,subject:u,actor:o},m(r,s,u,l`o.state = 'unknown'`),k=>[l`UPDATE operations SET state = ${E}, updated = ${R}
          WHERE id = ${u} AND state = 'unknown' AND ${k}`])}},C={issue({claimId:a,tenant:o,site:r,operationId:s,approverDigest:u,configRevision:E,ttl:k}){A({tenant:o,site:r,operationId:s,approverDigest:u,configRevision:E},{...p,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let T=ce(k,J.approval),S=bt(u);return h({claimId:a,event:"approval.issue",tenant:o,site:r,subject:s,actor:{kind:"token",name:u}},m(o,r,s,K(ke,kt,Le,be,ue({token:u,tenant:o,principal:S,site:r,action:_.approve}),l`${S} <> o.principal`)),O=>[l`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${a}, ${S}, o.principal, o.tenant, o.site, o.id, ${T},
            o.digest, ${E}, o.required_action, o.requester_token, ${u}
          FROM operations o WHERE o.id = ${s} AND ${O}`])}},I=(a,o,r)=>l`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${a} AND e.site = ${o} AND e.state = 'active' AND e.revision = ${r})`,D=(a,o,r)=>l`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${a} AND l.site = ${o} AND l.used_claim IS NULL
      AND l.expires_at > ${R} AND ${I(a,o,l`l.enrollment_revision`)})`,B=(a,o,r)=>l`UPDATE challenges SET used_claim = ${o}
    WHERE digest = ${a} AND used_claim IS NULL AND ${r}`;function he(a,o){let{claimId:r,tenant:s,site:u,operationId:E,challengeDigest:k,credentialId:T,signCount:S,backupState:O}=o;A({tenant:s,site:u,operationId:E,challengeDigest:k,credentialId:T,signCount:S,backupState:O},{...p,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let W=a==="confirm",L=l`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${T} AND k.enabled = 1
      AND (${S} > k.sign_count OR (${S} = 0 AND k.sign_count = 0)))`,Z=l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${k}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${a} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${R})`,X=[ke,be,L,Z],q=l`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${T} AND g.action = o.required_action)`;return W&&X.push(qn,q,Le,wt),h({claimId:r,event:"operation."+a,tenant:s,site:u,subject:E,actor:{kind:"passkey",name:T}},m(s,u,E,K(...X)),V=>[B(k,r,V),l`UPDATE passkeys SET sign_count = ${S}, backup_state = ${Number(O)}
        WHERE tenant = ${s} AND site = ${u} AND credential_id = ${T} AND ${V}`,W?l`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${R}
          WHERE id = ${E} AND state = 'queued' AND ${V}`:l`UPDATE operations SET state = 'refused', updated = ${R}
          WHERE id = ${E} AND state = 'queued' AND ${V}`])}let ge=a=>l`${a} AND used_claim IS NULL AND expires_at > ${R}`,te=a=>l`(SELECT count(*) FROM challenges WHERE ${ge(a)}) < ${Dn}`,ne=a=>({optional:l`DELETE FROM challenges WHERE ${a} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${R} ORDER BY expires_at LIMIT ${Cn})`}),gn={issue({claimId:a,actor:o,tenant:r,site:s,purpose:u,digest:E,ttl:k,operationId:T=null,linkDigest:S=null}){A({actor:o,tenant:r,site:s,digest:E},{actor:"id",...p,digest:"digest"});let O=ce(k,J.challenge),W={claimId:a,event:"challenge."+u,tenant:r,site:s,subject:E,actor:{kind:"page",name:o}};if(u==="register"&&T===null)return A({linkDigest:S},{linkDigest:"digest"}),h(W,l`${D(r,s,S)} AND ${te(l`link_digest = ${S}`)}`,L=>[ne(L),l`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${u}, l.digest, l.enrollment_revision, ${O}
            FROM registration_links l WHERE l.digest = ${S} AND ${L}`]);if(!["confirm","refuse"].includes(u)||S!==null)throw new Error("Invalid store input: purpose");return A({operationId:T},{operationId:"uuid"}),h(W,m(r,s,T,K(ke,be,l`o.enrollment_revision IS NOT NULL`,te(l`operation_id = ${T}`))),L=>[ne(L),l`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${u}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${O}
          FROM operations o WHERE o.id = ${T} AND ${L}`])},async retryAfter(a,o,{operationId:r=null,linkDigest:s=null}){if(A({tenant:a,site:o},p),r===null==(s===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?A({linkDigest:s},{linkDigest:"digest"}):A({operationId:r},{operationId:"uuid"});let u=r===null?l`link_digest = ${s}`:l`operation_id = ${r}`;return(await c(l`SELECT min(expires_at) - ${R} AS wait FROM challenges
        WHERE tenant = ${a} AND site = ${o} AND ${ge(u)} AND NOT ${te(u)}`)).wait},async startedWith({tenant:a,site:o,operationId:r,challengeDigest:s,credentialId:u}){return A({tenant:a,site:o,operationId:r,challengeDigest:s,credentialId:u},{...p,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await c(l`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${o}
          AND c.digest = ${s}
          AND a.actor = ${"passkey:"+u}`)!=null},confirm:a=>he("confirm",a),refuse:a=>he("refuse",a)},Ye=(a,o,r,s)=>l`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${a} AND r.site = ${o} AND r.state = 'pending' AND ${s})`,mn={get:(a,o,r)=>c(l`SELECT * FROM passkeys WHERE tenant = ${a}
      AND site = ${o} AND credential_id = ${r}`),list:(a,o)=>i(l`SELECT * FROM passkeys WHERE tenant = ${a} AND site = ${o} ORDER BY created, credential_id`),pending:(a,o)=>i(l`SELECT * FROM pending_registrations WHERE tenant = ${a} AND site = ${o}
      AND state = 'pending' AND expires_at > ${R} ORDER BY expires_at, id`),issueLink({claimId:a,actor:o,tenant:r,site:s,principal:u,digest:E,ttl:k}){A({actor:o,tenant:r,site:s,principal:u,digest:E},{actor:"id",...p,principal:"id",digest:"digest"});let T=ce(k,J.link);return h({claimId:a,event:"passkey.link",tenant:r,site:s,subject:E,actor:o},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${u})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${s} AND state = 'active')`,S=>[l`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${u}, e.revision, ${T}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${s} AND ${S}`])},async register({claimId:a,tenant:o,site:r,linkDigest:s,challengeDigest:u,credentialId:E,publicKey:k,signCount:T,backupEligible:S,backupState:O,ttl:W}){A({tenant:o,site:r,linkDigest:s,challengeDigest:u,credentialId:E,publicKey:k,signCount:T,backupEligible:S,backupState:O},{...p,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let L=ce(W,J.registration),Z=await Me(k);return h({claimId:a,event:"passkey.register",tenant:o,site:r,subject:a,actor:{kind:"link",name:s}},K(D(o,r,s),l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${u}
        AND c.purpose = 'register' AND c.link_digest = ${s} AND c.tenant = ${o} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${R})`),X=>[B(u,a,X),l`UPDATE registration_links SET used_claim = ${a}
          WHERE digest = ${s} AND used_claim IS NULL AND ${X}`,l`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${a}, l.digest, l.tenant, l.site, l.principal, ${E}, ${k}, ${Z},
            ${T}, ${Number(S)}, ${Number(O)}, l.enrollment_revision, ${L}, 'pending'
          FROM registration_links l WHERE l.digest = ${s} AND ${X}`])},accept({claimId:a,actor:o,tenant:r,site:s,pendingId:u,code:E}){return A({actor:o,tenant:r,site:s,pendingId:u,code:E},{actor:"id",...p,pendingId:"uuid",code:"id"}),h({claimId:a,event:"passkey.accept",tenant:r,site:s,subject:u,actor:o},Ye(r,s,u,l`r.short_code = ${E} AND r.expires_at > ${R}
          AND ${I(r,s,l`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),k=>[l`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${u} AND state = 'pending' AND ${k}`,l`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${R}
            FROM pending_registrations r WHERE r.id = ${u} AND ${k}`])},refuse({claimId:a,actor:o,tenant:r,site:s,pendingId:u}){return A({actor:o,tenant:r,site:s,pendingId:u},{actor:"id",...p,pendingId:"uuid"}),h({claimId:a,event:"passkey.refuse",tenant:r,site:s,subject:u,actor:o},Ye(r,s,u,l`1 = 1`),E=>[l`UPDATE pending_registrations SET state = 'refused' WHERE id = ${u} AND ${E}`])},disable({claimId:a,actor:o,tenant:r,site:s,credentialId:u}){A({actor:o,tenant:r,site:s,credentialId:u},{actor:"id",...p,credentialId:"blob"});let E=l`tenant = ${r} AND site = ${s} AND credential_id = ${u}`;return h({claimId:a,event:"passkey.disable",tenant:r,site:s,subject:u,actor:o},l`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,k=>[l`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${k}`])}},En={get:()=>c(l`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:a,actor:o}){return A({actor:o},{actor:"id"}),h({claimId:a,event:"writer.initialize",subject:t+"/1",actor:o},l`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[l`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],l`1 = 1`)},advance({claimId:a,actor:o,phase:r}){if(A({actor:o},{actor:"id"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return h({claimId:a,event:"writer."+r,subject:t+"/"+(n+1),actor:o},l`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})`,s=>[l`UPDATE writer_authority SET generation = ${n+1}, phase = ${r}
          WHERE singleton = 1 AND ${s}`],l`1 = 1`)}};async function yn(a){A({claimId:a},{claimId:"uuid"});try{let o=await c(l`SELECT event, subject FROM audit WHERE claim_id = ${a}`);return o?{kind:"won",claimId:a,event:o.event,subject:o.subject}:{kind:"unknown",claimId:a}}catch{return{kind:"unknown",claimId:a}}}let bn={list:a=>i(l`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${a} ORDER BY a.seq`),async verify({pageSize:a=500,count:o=null}={}){A({pageSize:a},{pageSize:"positive"}),o!==null&&A({count:o},{count:"positive"});let r=0,s=0,u=null,E=null;for(;;){let k=o===null?a:Math.min(a,o-r),T=await i(l`SELECT * FROM audit WHERE seq > ${s} ORDER BY seq LIMIT ${k}`);for(let S of T){let O=S.previous!==u?"previous":S.digest!==await yt(S)?"digest":null;if(O)return{ok:!1,seq:S.seq,claimId:S.claim_id,reason:O};({seq:s,digest:u}=S),E=await jn(E,S),r++}if(r===o)return{ok:!0,count:r,last:u,full:E};if(T.length<k)return o!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,count:r,last:u,full:E}}}};return{auth:ft((a,o)=>i({sql:a,params:o})," AND expires_at > "+R.sql),tenants:g,principals:b,sites:N,tokens:v,grants:F,enrollments:H,policies:P,operations:x,approvals:C,challenges:gn,passkeys:mn,writers:En,audit:bn,resolve:yn}}async function Tt(e,{tenant:t,site:n,operationId:d}){try{let i=await e.operations.get(t,n,d);if(i?.required_action!==_.testChange)return{kind:"refused"};if(i.state==="completed")return{kind:"completed"};if(i.state!=="running")return{kind:"refused"};let{kind:c}=await e.operations.completeTest({claimId:Y(),tenant:t,site:n,operationId:d,runClaimId:i.run_claim});return c==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,d)).state==="completed"?"completed":c}}catch{return{kind:"unavailable"}}}var Q=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},w=(e,t)=>{if(!e)throw new Q(t)};function ie(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"")}function re(e){w(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return w(ie(t)===e,"malformed"),t}var _t=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),je=(e,t)=>e.length===t.length&&e.every((n,d)=>n===t[d]);function Ae(e,t,n){w(n<8&&t<e.length,"malformed");let d=e[t]>>5,i=e[t]&31,c=t+1,f=i;if(d===7)return w(i>=20&&i<=22,"malformed"),[[!1,!0,null][i-20],c];if(i>=24){w(i<=26,"malformed");let m=1<<i-24;w(c+m<=e.length,"malformed"),f=0;for(let g of e.subarray(c,c+m))f=f*256+g;w(f>=[24,256,65536][i-24],"malformed"),c+=m}if(d===0)return[f,c];if(d===1)return[-1-f,c];if(d===2||d===3){w(f<=e.length-c,"malformed");let m=e.subarray(c,c+f);return[d===2?m:$t(m),c+f]}w(d!==6,"malformed");let h=()=>{let[m,g]=Ae(e,c,n+1);return c=g,m};if(d===4){let m=[];for(let g=0;g<f;g++)m.push(h());return[m,c]}let p=new Map;for(let m=0;m<f;m++){let g=h();w(["string","number"].includes(typeof g)&&!p.has(g),"malformed"),p.set(g,h())}return[p,c]}function Rt(e){let[t,n]=Ae(e,0,0);return w(n===e.length,"malformed"),t}function $t(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new Q("malformed")}}function Dt(e,{type:t,challenge:n,origin:d}){let i=$t(e),c;try{c=JSON.parse(i)}catch{throw new Q("malformed")}w(c!==null&&typeof c=="object"&&!Array.isArray(c)&&JSON.stringify(c)===i.replaceAll("\\/","/"),"malformed"),w(c.type===t,"type"),w(typeof n=="string"&&n.length>0&&c.challenge===n,"challenge"),w(typeof d=="string"&&c.origin===d,"origin"),w((c.crossOrigin===void 0||c.crossOrigin===!1)&&c.topOrigin===void 0,"cross_origin")}async function vt(e,t,n){w(e.length>=37,"malformed"),w(typeof t=="string"&&t.length>0&&je(e.subarray(0,32),await _t(new TextEncoder().encode(t))),"rp_id");let d=e[32];w(d&1,"user_presence"),w(d&4,"user_verification");let i=!!(d&8),c=!!(d&16);w(i||!c,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);w(!!(d&64)===n,"malformed");let h={signCount:f,backupEligible:i,backupState:c},p=37;if(n){w(e.length>=55,"malformed");let m=e[53]*256+e[54];p=55+m,w(m>=1&&m<=1023&&p<e.length,"credential_id"),h.credentialId=e.subarray(55,p);let[,g]=Ae(e,p,0);h.publicKey=e.subarray(p,g),p=g}if(d&128){let[m,g]=Ae(e,p,0);w(m instanceof Map,"malformed"),p=g}return w(p===e.length,"malformed"),h}var We=2n**256n-2n**224n+2n**192n+2n**96n-1n,Un=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,Nt=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Pn(e,t){return e<We&&t<We&&(t*t-e*e*e+3n*e-Un)%We===0n}async function Ot(e){let t=Rt(e);w(t instanceof Map,"public_key");let n=(p,m)=>{let g=t.get(p);return w(g instanceof Uint8Array&&(m===void 0||g.length===m),"public_key"),g},d=t.get(3);w(d===-7||d===-257,"algorithm");let i,c,f,h;if(d===-7){w(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let p=n(-2,32),m=n(-3,32);w(Pn(Nt(p),Nt(m)),"public_key"),i="raw",c=Uint8Array.from([4,...p,...m]),f={name:"ECDSA",namedCurve:"P-256"}}else{let p=n(-1),m=n(-2);h=p.length,w(t.size===4&&t.get(1)===3&&p.length>=256&&p.length<=512&&p[0]>=(p.length===256?128:1)&&p.at(-1)%2===1&&je(m,[1,0,1]),"public_key"),i="jwk",c={kty:"RSA",n:ie(p),e:ie(m)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:d,signatureLength:h,key:await crypto.subtle.importKey(i,c,f,!1,["verify"])}}catch{throw new Q("public_key")}}function Bn(e){let t=new Uint8Array(64);w(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let d of[32,64]){let i=e[n+1],c=e.subarray(n+2,n+2+i);w(e[n]===2&&i>=1&&i<=33&&c.length===i,"signature");let f=c[0]===0;w(c[0]<128&&(f?i>1&&c[1]>=128:i<=32),"signature");let h=f?c.subarray(1):c;t.set(h,d-h.length),n+=2+i}return w(n===e.length,"signature"),t}async function Xn(e,t,n){let{algorithm:d,signatureLength:i,key:c}=await Ot(e),f;d===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},c,Bn(t),n):(w(t.length===i,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",c,t,n)),w(f===!0,"signature")}async function xt({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:d,origin:i,rpId:c}){Dt(re(t),{type:"webauthn.create",challenge:d,origin:i});let f=Rt(re(n));w(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let h=await vt(f.get("authData"),c,!0);return w(je(h.credentialId,re(e)),"credential_id"),await Ot(h.publicKey),{credentialId:e,publicKey:ie(h.publicKey),signCount:h.signCount,backupEligible:h.backupEligible,backupState:h.backupState}}async function It({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:d,challenge:i,origin:c,rpId:f,passkey:h}){w(typeof h?.credentialId=="string"&&e===h.credentialId,"credential_id");let p=re(t),m=re(n);Dt(p,{type:"webauthn.get",challenge:i,origin:c});let{signCount:g,backupEligible:y,backupState:b}=await vt(m,f,!1);w(y===h.backupEligible,"backup_flags");let N=new Uint8Array(m.length+32);return N.set(m),N.set(await _t(p),m.length),await Xn(re(h.publicKey),re(d),N),w(g>h.signCount||g===0&&h.signCount===0,"counter"),{signCount:g,backupState:b}}var zn=Object.freeze(["register","confirm","refuse"]),Jn=zn.slice(1),Fe=()=>ie(crypto.getRandomValues(new Uint8Array(32))),Lt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ae=async e=>Array.from(await Lt(e),t=>t.toString(16).padStart(2,"0")).join(""),Se=/^[A-Za-z0-9_-]{43}$/,Ct=/^[A-Za-z0-9_-]{1,256}$/,Gn=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function qe(e,t,...n){return ie(await Lt(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Kn(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var _e=class extends Error{},U=(e,t)=>{if(!e)throw new _e(t)},Te=e=>async t=>{try{return await e(t)}catch(n){return n instanceof _e?{kind:"refused",reason:n.message}:n instanceof Q?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Mt({store:e,origin:t,rpId:n,accepts:d=[_.testChange]}){let i=new URL(t);if(i.origin!==t||i.hostname!==n||i.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function c(g){let y=await g;return y.kind==="unknown"&&(y=await e.resolve(y.claimId)),y.kind}async function f(g,y,b,N){let v=await c(g);if(v==="won")return null;if(v!=="refused")return{kind:v};let $=await e.challenges.retryAfter(y,b,N);return U($!==null,"store"),{kind:"limited",retryAfter:$}}async function h(g,y){U(Ct.test(g)&&Ct.test(y),"input");let b=await e.enrollments.get(g,y);return U(b?.state==="active","enrollment"),U(Kn(b.admin_origin,n),"admin_host"),b}async function p(g,y,b,N){U(Jn.includes(N),"purpose"),U(Gn.test(b),"input");let v=await e.operations.get(g,y,b);return U(v&&d.includes(v.required_action),"operation"),v}let m=(g,y,b)=>qe(g,y,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Te(async({tenant:g,site:y,link:b})=>{U(Se.test(b),"input");let N=await h(g,y),v=Fe(),$=await ae(b),F=await qe(v,"register",g,y,$),H=await f(e.challenges.issue({claimId:Y(),actor:"passkey-page",tenant:g,site:y,purpose:"register",digest:await ae(F),linkDigest:$,ttl:J.challenge}),g,y,{linkDigest:$});return H||{kind:"ok",nonce:v,adminOrigin:N.admin_origin,options:{challenge:F,rp:{id:n,name:"Pagefeather management at "+i.host},user:{id:Fe(),name:y,displayName:y},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:J.challenge}}}),finishRegistration:Te(async({tenant:g,site:y,link:b,nonce:N,credentialId:v,clientDataJSON:$,attestationObject:F})=>{U(Se.test(b)&&Se.test(N),"input"),await h(g,y);let H=await ae(b),P=await qe(N,"register",g,y,H),x=await xt({credentialId:v,clientDataJSON:$,attestationObject:F,challenge:P,origin:t,rpId:n}),C=Y(),I=await c(e.passkeys.register({claimId:C,tenant:g,site:y,linkDigest:H,challengeDigest:await ae(P),...x,ttl:J.registration}));return U(I!=="refused","store"),I!=="won"?{kind:I}:{kind:"ok",pendingId:C,shortCode:await Me(x.publicKey)}}),beginDecision:Te(async({tenant:g,site:y,operationId:b,purpose:N})=>{let v=await h(g,y),$=await p(g,y,b,N),F=await e.policies.get(g,y),H=Fe(),P=await m(H,N,$),x=await f(e.challenges.issue({claimId:Y(),actor:"passkey-page",tenant:g,site:y,purpose:N,digest:await ae(P),operationId:b,ttl:J.challenge}),g,y,{operationId:b});return x||{kind:"ok",nonce:H,options:{challenge:P,rpId:n,allowCredentials:[],userVerification:"required",timeout:J.challenge},change:{operationId:b,changeId:$.change_id,action:$.required_action,request:JSON.parse($.request),digest:$.digest,created:$.created,expiresAt:$.expires_at,adminOrigin:v.admin_origin,onePersonConfirms:F?.self_confirm===1}}}),finishDecision:Te(async({tenant:g,site:y,operationId:b,purpose:N,nonce:v,credentialId:$,clientDataJSON:F,authenticatorData:H,signature:P})=>{U(Se.test(v),"input");let x=await h(g,y),C=await p(g,y,b,N),I=await e.passkeys.get(g,y,$);U(I?.enabled===1,"passkey");let D=await m(v,N,C),B=N==="confirm"&&C.required_action===_.testChange&&["running","completed"].includes(C.state),{signCount:he,backupState:ge}=await It({credentialId:$,clientDataJSON:F,authenticatorData:H,signature:P,challenge:D,origin:t,rpId:n,passkey:{credentialId:I.credential_id,publicKey:I.public_key,signCount:B?0:I.sign_count,backupEligible:I.backup_eligible===1}});if(B)U(await e.challenges.startedWith({tenant:g,site:y,operationId:b,challengeDigest:await ae(D),credentialId:$}),"store");else{N==="confirm"&&await e.operations.completeLeftTest({tenant:g,site:y});let ne=await c(e.challenges[N]({claimId:Y(),tenant:g,site:y,operationId:b,challengeDigest:await ae(D),credentialId:$,signCount:he,backupState:ge}));if(U(ne!=="refused","store"),ne!=="won")return{kind:ne}}let te="refused";return N==="confirm"&&(te=(await Tt(e,{tenant:g,site:y,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:C.change_id,state:te,final:te!=="running",adminOrigin:x.admin_origin}})})}var Yn={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Ht=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ee=(e,t)=>Ht(Yn[e],{error:{kind:e,retryAfter:t}}),Zn=16384;async function Vn(e){let t=e.body?.getReader(),n=[],d=0;for(;t;){let{done:f,value:h}=await t.read();if(f)break;if(d+=h.length,d>Zn)return t.cancel().catch(()=>{}),null;n.push(h)}let i=new Uint8Array(d),c=0;for(let f of n)i.set(f,c),c+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(i)}var Ne=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(d,{flow:i,params:{tenant:c,site:f}}){if(d.method!=="POST")return ee("method_not_allowed");if(d.headers.has("authorization")||new URL(d.url).search)return ee("invalid_request");if(d.headers.get("sec-fetch-site")!=="same-origin"||d.headers.get("origin")!==i.origin)return ee("wrong_origin");if(d.headers.get("content-type")!=="application/json")return ee("unsupported_media_type");let h;try{let y=await Vn(d);if(y===null)return ee("too_large");if(h=JSON.parse(y),JSON.stringify(h)!==y||Object.keys(h).sort().join()!==[...n].sort().join()||!Object.values(h).every(b=>typeof b=="string"))return ee("invalid_request")}catch{return ee("invalid_request")}let p=await i[t]({...h,tenant:c,site:f});if(p.kind!=="ok")return ee(p.kind,p.retryAfter);let{kind:m,...g}=p;return Ht(200,g)}}),Wt=Object.freeze([Ne("registration/begin","beginRegistration",["link"]),Ne("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Ne("decision/begin","beginDecision",["operationId","purpose"]),Ne("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var Qn=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),Ue="text/javascript; charset=utf-8",er=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",ot]],["/assets/pages/ui.js",[Ue,st]],["/assets/pages/register.js",[Ue,ct]],["/assets/pages/confirm.js",[Ue,dt]]]),tr={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},oe=e=>String(e).replace(/[&<>"']/g,t=>tr[t]);function Ft({title:e,module:t,data:n,main:d}){let i=Object.entries(n).map(([c,f])=>" data-"+c+'="'+oe(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${oe(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${oe(t)}"><\/script>
</head>
<body>
<main${i.join("")}>
<h1>${oe(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${d}
</main>
</body>
</html>
`}var qt=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",Ut=(e,t)=>`<dt>Tenant</dt><dd class="stored">${oe(e)}</dd>
<dt>Site</dt><dd class="stored">${oe(t)}</dd>`,nr=(e,t,n)=>Ft({title:"Register a passkey",module:"register.js",data:{api:qt(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${oe(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${Ut(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),rr=(e,t,n)=>Ft({title:"Confirm a change",module:"confirm.js",data:{api:qt(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${Ut(e,t)}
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
</section>`}),Re="([A-Za-z0-9_-]{1,256})",ir="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",ar=new RegExp("^/changes/"+Re+"/"+Re+"/"+ir+"$"),or=Wt.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",Re).replace("{site}",Re)+"$")})),Pt=(e,t)=>new Response(t,{headers:{...Qn,"content-type":e}}),jt=e=>Pt("text/html; charset=utf-8",e);function Bt({flow:e}){return async t=>{let n=new URL(t.url).pathname;for(let{route:c,pattern:f}of or){let h=f.exec(n);if(h)return await c.handle(t,{flow:e,params:{tenant:h[1],site:h[2]}})}if(t.method!=="GET")return null;let d=er.get(n);if(d)return Pt(...d);let i=ut.exec(n);return i?jt(nr(e,i[1],i[2])):(i=ar.exec(n),i?jt(rr(i[1],i[2],i[3])):null)}}var pe=Object.freeze(['{"command":"test-change"}']),$e=1024,sr=36e5,G=(e,t)=>[e,{error:{kind:t}}];async function cr(e){let t=e.body?.getReader(),n=new Uint8Array($e),d=0;for(;t;){let{done:i,value:c}=await t.read();if(i)break;if(d+c.length>$e)return t.cancel().catch(()=>{}),null;n.set(c,d),d+=c.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,d))}async function Xt(e,t){if(new URL(e.url).search)return G(400,"invalid_query");let n;try{n=await cr(e)}catch{return G(400,"invalid_request")}return n===null?G(413,"too_large"):t.includes(n)?null:G(400,"invalid_request")}async function dr(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),d=>d.toString(16).padStart(2,"0")).join("")}async function zt(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var Pe=(e,t)=>e?.required_action===_.testChange&&e.principal===t.principal;async function Jt(e,{tenant:t,site:n,caller:d,request:i}){if(i.headers.get("content-type")!=="application/json")return G(415,"unsupported_media_type");let c=await Xt(i,pe);if(c)return c;let f=i.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return G(400,"invalid_idempotency_key");let h=await e.enrollments.get(t,n),p=await e.policies.get(t,n),m=await zt(e,e.operations.submit({claimId:Y(),tenant:t,site:n,key:f,request:pe[0],action:_.testChange,requesterDigest:d.digest,ttl:sr,changeId:await dr(d.principal,f),enrollmentRevision:h?.revision??1,policyRevision:p?.revision??1}));if(m.kind==="won")return[201,{operationId:m.claimId,state:"queued"}];if(m.kind==="existing")return[200,{operationId:m.operation.id,state:m.operation.state}];if(m.kind==="limited")return[...G(429,"limited"),{"retry-after":String(Math.ceil(m.retryAfter/1e3))}];let g={conflict:409,refused:409}[m.kind];return g?G(g,m.kind):G(503,"store_unavailable")}async function Gt(e,{tenant:t,site:n,id:d,caller:i,request:c}){let f=await Xt(c,[""]);if(f)return f;let h=await e.operations.get(t,n,d);if(!Pe(h,i))return G(404,"not_found");let p=[200,{operationId:d,state:"cancelled"}];if(h.state==="cancelled")return p;let{kind:m}=await zt(e,e.operations.cancel({claimId:Y(),tenant:t,site:n,operationId:d,requesterDigest:i.digest}));return m==="won"?p:m==="refused"?G(409,"refused"):G(503,"store_unavailable")}var Zt=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:_.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:_.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:_.operationsRead}],lr={operationId:{type:"string"},state:{type:"string"}},Kt={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+$e+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},Be=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:lr}}}}),ur=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+pe.join(" or "),enum:pe.map(e=>JSON.parse(e))}}}},responses:{...Kt,200:Be("The operation of an earlier request with this key"),201:Be("Queued. A passkey must confirm it"),409:{description:"Refused, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Kt,200:Be("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function pr({writes:e=!1}={}){let t={};for(let n of Zt){let d=[...n.path.matchAll(/\{(\w+)\}/g)].map(i=>({name:i[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&d.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:d,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:d,...i}of e?ur:[]){let c=[...n.matchAll(/\{(\w+)\}/g)].map(f=>({name:f[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...c,...d],security:[{bearer:[]}],...i}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function Yt(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?le(JSON.parse(e.result)):null),n}function M(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function Vt({auth:e,operations:t,siteStatus:n,writeStore:d,origin:i}){let c=d&&i?.rpId?Bt({flow:Mt({store:d,origin:i.origin,rpId:i.rpId})}):void 0,f=async(p,m,g,y)=>{let b=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(p.headers.get("authorization")??"")?.[1];return it(e,b,{tenant:m,site:g,action:y})},h=({kind:p})=>M({unauthenticated:401,forbidden:403,store_unavailable:503}[p]??503,{error:{kind:p}});return async p=>{let m=await c?.(p);if(m)return m;let g=new URL(p.url).pathname;if(p.method==="GET"&&g==="/api/v1/health")return M(200,{version:"1",status:"ok"});if(p.method==="GET"&&g==="/api/v1/openapi.json")return M(200,pr({writes:!!d}));let y=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(g);if(p.method==="GET"&&y){let[,x,C]=y,I=Zt.find(B=>B.path.endsWith("/status")),D=await f(p,x,C,I.action);if(!D.allowed)return h(D);if(new URL(p.url).search||p.body)return M(400,{error:{kind:"invalid_query"}});if(!n)return M(503,{error:{kind:"unavailable"}});try{let B=await n(x,C,{signal:p.signal,principal:D.principal,digest:D.digest});return B.kind==="not_found"?M(404,{error:{kind:"not_found"}}):B.kind!=="status"?M(503,{error:{kind:B.kind}}):M(200,B)}catch{return M(503,{error:{kind:"unavailable"}})}}let b=d&&p.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(g);if(b){let[,x,C,I]=b,D=await f(p,x,C,_.testChange);if(!D.allowed)return h(D);try{return M(...await(I?Gt:Jt)(d,{tenant:x,site:C,id:I,caller:D,request:p}))}catch{return M(503,{error:{kind:"store_unavailable"}})}}let N=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(g);if(p.method!=="GET"||!N)return M(404,{error:{kind:"not_found"}});let[,v,$,F]=N,H=await f(p,v,$,_.operationsRead),P=d&&F&&H.kind==="forbidden"?await f(p,v,$,_.testChange):H;if(!P.allowed)return h(P);try{if(F){let D=await t.get(v,$,F);return D&&(H.allowed||Pe(D,P))?M(200,Yt(D,!0)):M(404,{error:{kind:"not_found"}})}let x=new URL(p.url).searchParams,C=x.get("limit");if([...x.keys()].some(D=>!["limit","cursor"].includes(D))||C!==null&&!/^[0-9]{1,3}$/.test(C))return M(400,{error:{kind:"invalid_query"}});let I;try{I=await t.historyPage(v,$,{limit:C===null?50:Number(C),cursor:x.get("cursor")})}catch(D){if(["Invalid limit","Invalid cursor"].includes(D.message))return M(400,{error:{kind:"invalid_query"}});throw D}return M(200,{operations:I.operations.map(D=>Yt(D)),nextCursor:I.nextCursor})}catch{return M(503,{error:{kind:"store_unavailable"}})}}}function Qt(e,{share:t=!0}={}){let n=new Map;return async(d,i,{signal:c,principal:f,digest:h}={})=>{let p=JSON.stringify([d,i]);if(c?.aborted)return{kind:"unknown"};let m=n.get(p);if(!m){let b=[...n.values()].filter(N=>N.tenant===d).length;if(n.size>=4||b>=2)return{kind:"busy"};m=Object.assign(new Set,{tenant:d}),n.set(p,m)}if(m.size>=32||[...m].some(b=>b.controller.signal.aborted))return{kind:"busy"};let g=t?m.values().next().value:void 0;if(!g){let b=new AbortController,N=Promise.resolve().then(()=>e(d,i,{signal:b.signal,principal:f,digest:h})).finally(()=>{m.delete(g),m.size===0&&n.delete(p)});g={controller:b,promise:N,callers:0},m.add(g)}g.callers++;let y;try{if(!c)return await g.promise;let b=new Promise(N=>{y=()=>N({kind:"unknown"}),c.addEventListener("abort",y,{once:!0}),c.aborted&&y()});return await Promise.race([g.promise,b])}finally{y&&c.removeEventListener("abort",y),g.callers--,g.callers===0&&c?.aborted&&g.controller.abort()}}}var fr=["completed","failed","refused","partial"],hr=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function en(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==fr[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!hr.includes(n.error?.kind)))return{kind:"unknown"};let d={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(d.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:d}}var gr=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function Xe({auth:e,operations:t,executor:n,revision:d,writeStore:i,origin:c}={}){let f=gr(d)&&typeof n?.status=="function"?Qt(async(p,m,{signal:g,principal:y,digest:b})=>{let N=await n.status({tenant:p,site:m,principal:y,digest:b,command:"site status",revision:d},{signal:g});return en(N,m)},{share:!1}):void 0;return Vt({auth:e,operations:t,siteStatus:f&&((p,m,g)=>f(p,m,{...g,signal:AbortSignal.any([g.signal,AbortSignal.timeout(12e3)])})),writeStore:i,origin:c})}var mr="private, no-store, no-cache, max-age=0",Er={"cache-control":mr,"cdn-cache-control":"no-store","surrogate-control":"no-store"},yr={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},De="PF_MANAGEMENT_WRITES",tn="test-change",ve=e=>e===tn,nn=(e,t)=>!e||ve(t)?e:gt(e),br=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function ze(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!br.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function rn(e){let t=new Headers(e.headers);for(let[n,d]of Object.entries(Er))t.set(n,d);t.set("x-content-type-options","nosniff");for(let[n,d]of Object.entries(yr))t.has(n)||t.set(n,d);return new Response(e.body,{status:e.status,headers:t})}function fe(e,t){return rn(Response.json({error:{kind:t}},{status:e}))}function an({origin:e,handler:t,accepts:n=()=>!0}){return async d=>{if(!e)return fe(503,"origin_not_configured");let i=null;try{i=new URL(d.url).origin}catch{}if(i!==e.origin||!n(d))return fe(421,"wrong_origin");try{return rn(await t(d))}catch{return fe(503,"unavailable")}}}function on(e,t){return e&&t?t(e):{}}var Je="PF_MANAGEMENT_STORE_ID",Ge="PF_MANAGEMENT_GENERATION";var sn="DB",cn="PF_MANAGEMENT_ORIGIN",dn=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var Ke=2,kr="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",wr=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Ar=`SELECT type, name, tbl_name, trim(replace(replace(replace(${wr}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Sr(e){let{rows:t}=await e.read({sql:Ar+" ORDER BY type, name",params:[]});if(!t.length)throw new j("unavailable");let n=t.map(i=>[i.type,i.name,i.tbl_name,i.sql]),d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(d),i=>i.toString(16).padStart(2,"0")).join("")}async function ln(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function un(e){if(await Sr(e)!==kr)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+Ke)}async function Tr(e,{storeId:t,generation:n}){if(await ln(e)!==Ke)throw new Error("unsupported_schema");if(await un(e),!await St(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function pn({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let d;try{d=He(n,{storeId:e,generation:Number(t)})}catch{return{}}let i,c=()=>i??=Tr(n,{storeId:e,generation:Number(t)}).catch(h=>{throw i=void 0,h}),f=(h,p)=>typeof h[p]!="function"?Object.fromEntries(Object.keys(h[p]).map(m=>[m,f(h[p],m)])):async(...m)=>(await c(),h[p](...m));return Object.fromEntries(Object.keys(d).map(h=>[h,f(d,h)]))}}var Nr=!1,hn=e=>Ce(Rr(e),Nr),_r=15e3;async function fn(e,t){let n,d=new Promise((i,c)=>{n=setTimeout(()=>c(new Error("D1 gave no reply in time")),t)});try{return await Promise.race([e,d])}finally{clearTimeout(n)}}function Rr(e,t=_r){let n=i=>{let{sql:c,params:f}=Ie(i);return e.prepare(c).bind(...f)},d=i=>{if(i?.success!==!0||!Array.isArray(i.results)||!Number.isSafeInteger(i.meta?.changes))throw new Error("Invalid D1 result");return{rows:i.results.map(c=>({...c})),changes:i.meta.changes}};return{async atomic(i){if(!Array.isArray(i)||!i.length)throw new j("unavailable");let c;try{c=i.map(n)}catch(f){throw new j("unavailable",{cause:f})}try{let f=await fn(e.batch(c),t);if(f.length!==i.length)throw new Error("Invalid D1 result");return f.map(d)}catch(f){throw new j(mt(String(f?.message)),{cause:f})}},async read(i){let c;try{c=await fn(n(i).all(),t)}catch(f){throw new j("unavailable",{cause:f})}if(c?.meta?.changed_db!==!1||c.meta.rows_written!==0)throw new j("unknown",{cause:new Error("D1 does not report this as a read")});try{return{rows:d(c).rows,changes:0}}catch(f){throw new j("unavailable",{cause:f})}}}}function $r({createDriver:e=hn,createStore:t}={}){let n=new WeakMap,d=Xe(),i=(c,f)=>{let h=ve(c[De]),p=c.CONTROLLER&&typeof c.CONTROLLER=="object"?c.CONTROLLER:c;n.has(p)||n.set(p,new Map);let m=n.get(p),g=h+" "+f.origin;if(!m.has(g)){let y=c[sn],b=p===c.CONTROLLER?p:on(nn(y&&e(y),c[De]),t??pn({storeId:c[Je],generation:c[Ge]}));m.set(g,h||b.auth||b.executor?Xe({...b,origin:f,writeStore:h?b:void 0}):d)}return m.get(g)};return{fetch(c,f={}){if(dn(Object.keys(f)))return Promise.resolve(fe(503,"forbidden_credential"));let h=ze(f[cn]);return an({origin:h,handler:p=>i(f,h)(p)})(c)}}}var ji=$r();export{$r as cloudflareHost,ji as default};
