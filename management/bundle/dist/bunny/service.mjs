var yr=Object.defineProperty;var br=(e,t)=>{for(var n in t)yr(e,n,{get:t[n],enumerable:!0})};var Qe={};br(Qe,{net:()=>Tt});var wr=Object.defineProperty,pe=(e,t)=>{for(var n in t)wr(e,n,{get:t[n],enumerable:!0})},Tt={};pe(Tt,{http:()=>Ct,ip:()=>vt,socketAddr:()=>$t,tcp:()=>Rt});var Rt={};pe(Rt,{bind:()=>Ze,isTcpListener:()=>Ve,toString:()=>Tr,unstable_local_addr:()=>It,unstable_new:()=>Ye});var _t=e=>(e=e.toLowerCase(),e.includes("ios")?"iOS":e==="android"?"Android":e==="darwin"?"MacOS":e==="win32"?"Windows":e==="freebsd"?"FreeBSD":e==="openbsd"?"OpenBSD":e==="linux"?"Linux":e?`Other:${e}`:"Unknown"),Ke=()=>{if(typeof Bunny<"u")return{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"bunny",runtime_version:"unknown"};if(typeof Deno<"u"&&Deno.build!=null)return{_tag:"_Platform",version:"0.13.0",name:_t(Deno.build.os),runtime:"deno",runtime_version:typeof Deno.version=="string"?Deno.version:Deno.version?.deno??"unknown"};let e=globalThis.process;return Object.prototype.toString.call(typeof e<"u"?e:0)==="[object process]"?{_tag:"_Platform",version:"0.13.0",name:_t(e.platform),runtime:"node",runtime_version:e.version}:{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"unknown",runtime_version:"unknown"}},$t={};pe($t,{InvalidAddr:()=>Nr,isV4:()=>xt,v4:()=>ne});var ne={};pe(ne,{ip:()=>kr,port:()=>Ar,tryFromString:()=>Sr});var vt={};pe(vt,{toString:()=>Dt,tryParseFromString:()=>Ot});function Dt(e){return`${e[0]}.${e[1]}.${e[2]}.${e[3]}`}function Ot(e){let t=e.split(".").map(Number);return t.length!==4||t.some(n=>isNaN(n)||n<0||n>255)?new SyntaxError("Invalid IP address"):[t[0],t[1],t[2],t[3]]}function Ar(e){return e.port}function kr(e){return e.ip}function Sr(e){let t=e.split(":");if(t.length!==2)return new SyntaxError("Invalid SocketAddrV4 address");let n=Ot(t[0]);if(n instanceof SyntaxError)return n;let a=Number(t[1]);return isNaN(a)||a<0||a>65535?new SyntaxError("Invalid Port"):{_tag:"SocketAddrV4",port:a,ip:n}}function xt(e){return e._tag==="SocketAddrV4"}var _r=Symbol("invalidAddr"),Nr=class extends Error{_guard=_r;constructor(e){super(e),this.name="InvalidAddr"}toString(){return`${this.name}: ${this.message}`}};function Ve(e){return e instanceof Object&&e._tag==="TcpListener"}function It(e){return e.addr}function Tr(e){switch(e.addr._tag){case"SocketAddrV4":return`${ne.ip(e.addr).join(".")}:${ne.port(e.addr)}`;case"NoAddr":return"No addr associated to this listener. You should be running in a controlled environment."}}function Ye(){switch(Ke().runtime){case"bunny":return{_tag:"TcpListener",addr:{_tag:"NoAddr"}};default:return{_tag:"TcpListener",addr:{_tag:"SocketAddrV4",port:8080,ip:[127,0,0,1]}}}}function Ze(e){return{_tag:"TcpListener",addr:e}}var Ct={};pe(Ct,{internal_buildPullZoneHandler:()=>Lt,serve:()=>Ht,servePullZone:()=>$r});var Rr={get:()=>{}},zo=new Proxy({},Rr);function Te(e){return e instanceof Response}function Nt(e){return e instanceof Request}function Lt(e,t,n="node"){let a=async(l,u)=>{let f={status:l.status,statusText:l.statusText,headers:u};if(n==="node"&&u.get("content-type")==="text/html"&&l.body!==null){let h=await l.text();return u.delete("content-encoding"),new Response(h,f)}return new Response(l.body,f)};return async l=>{let u=new URL(l.url),f=new URL(e);u.protocol=f.protocol,u.hostname=f.hostname,u.port=f.port;let h=new Request(u,l);for(let b of t.onClientRequest){let A=await b({request:h});if(Te(A))return A;Nt(A)&&(h=A)}let E,m=!1;for(let b of t.onOriginRequest){let A=await b({request:h});if(Te(A)){E=A,m=!0;break}Nt(A)&&(h=A)}E===void 0&&(E=await fetch(h));let s=new Headers;for(let[b,A]of E.headers.entries())s.set(b,A);let g=await a(E,s);if(!m)for(let b of t.onOriginResponse){let A=await b({request:h,response:g});Te(A)&&(g=A)}for(let b of t.onClientResponse){let A=await b({request:h,response:g});Te(A)&&(g=A)}return g}}function Mt(e){if(typeof e=="object"&&e!==null){let t=e.port;return t!==void 0&&typeof t=="number"&&e.hostname!==void 0}return!1}function Ht(e,t){let n,a;if(Mt(e)){let u=ne.tryFromString(`${e.hostname}:${e.port}`);if(u instanceof Error)throw u;a=Ze(u),n=t}else Ve(e)?(n=t,a=e):(n=e,a=Ye());if(n===void 0)throw new Error("An issue happened.");switch(Ke().runtime){case"bunny":return Bunny.v1.serve(n),{};case"node":return(void 0)(a,n);case"deno":{let u=It(a);if(!xt(u))throw new Error("An issue happened with the addr.");let f=ne.port(u),h=Dt(ne.ip(u));return Deno.serve({port:f,hostname:h},n),{}}case"unknown":return{}}}function $r(e,t){let n,a={url:"https://bunny.net"};if(t&&(a=t),Mt(e)){let s=ne.tryFromString(`${e.hostname}:${e.port}`);if(s instanceof Error)throw s;n=Ze(s)}else Ve(e)?n=e:(e&&(a=e),n=Ye());let l=[],u=[],f=[],h=[],E=Ke();switch(E.runtime){case"bunny":{Bunny.v1.registerMiddlewares({onOriginRequest:l,onOriginResponse:u,onClientRequest:f,onClientResponse:h});break}default:{let s=Lt(a.url,{onClientRequest:f,onOriginRequest:l,onOriginResponse:u,onClientResponse:h},E.runtime==="node"?"node":"deno");Ht(n,s)}}let m={};return m.onOriginResponse=s=>(u.push(s),m),m.onOriginRequest=s=>(l.push(s),m),m.onClientResponse=s=>(h.push(s),m),m.onClientRequest=s=>(f.push(s),m),m}var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),Re=Object.freeze([N.packagesWrite,N.testChange]),ge=Object.freeze([N.write,N.restore,N.remove,N.deleteData]),Ee=JSON.stringify({command:"test-change"}),vr=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData]]);function Wt(e){try{return vr.get(JSON.parse(e)?.command)??null}catch{return null}}var Dr=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function ye(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Dr.has(e.error?.kind)?e.error.kind:"execution"}),t}async function jt(e,t,n,a){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let l=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),u=Array.from(new Uint8Array(l),f=>f.toString(16).padStart(2,"0")).join("");return await qt(e,u,n,a)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function qt(e,t,{tenant:n,site:a,action:l},u){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(u??Date.now()))return{allowed:!1,kind:"unauthenticated"};let h=E=>typeof E=="string"&&E.length>0;return!h(f.tenant)||!h(f.principal)||!Array.isArray(f.grants)||f.grants.some(E=>!E||typeof E!="object"||!h(E.action)||!(E.site===null||h(E.site)))?{allowed:!1,kind:"store_unavailable"}:!h(n)||f.tenant!==n||!h(l)||!(a===null||h(a))||!f.grants.some(E=>E.action===l&&E.site===a)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}var Ft=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Ut=String.raw`export const TEXT_LIMIT = 200;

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
`,Pt=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,Bt=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var zt="([A-Za-z0-9_-]{1,256})";var Xt=new RegExp("^/passkeys/register/"+zt+"/"+zt+"$");function Gt(e,t,{limit:n=50,cursor:a=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let l=null;if(a!==null){if(typeof a!="string"||a.length>256||!/^[A-Za-z0-9_-]+$/.test(a))throw new Error("Invalid cursor");try{l=JSON.parse(atob(a.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(l)||l.length!==2||!Number.isSafeInteger(l[0])||typeof l[1]!="string"||!/^[a-f0-9-]{36}$/.test(l[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(l?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...l?[l[0],l[0],l[1]]:[],n+1],page(u){let f=u.slice(0,n),h=f.at(-1);return{operations:f,nextCursor:u.length<=n?null:btoa(JSON.stringify([h.created,h.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function Jt(e,t=""){return{async lookup(n){let a=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(a.length!==1)return null;let l=a[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(l,f)))throw new Error("Invalid token row");let u=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[l.tenant,l.principal]);return{tenant:l.tenant,principal:l.principal,expiresAt:l.expires_at,revokedAt:l.revoked_at,grants:u}}}}var ie=Object.freeze({any:"any",testChange:"test-change"}),W=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function $e(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new W("unavailable",{cause:new Error("Invalid statement")});return e}var Kt=new WeakSet;function d(e,...t){let n=e[0],a=[];t.forEach((u,f)=>{if(u!==null&&typeof u=="object"){if(!Kt.has(u))throw new Error("Invalid SQL value");n+=u.sql,a.push(...u.params)}else n+="?",a.push(u);n+=e[f+1]});let l=Object.freeze({sql:n,params:Object.freeze(a)});return Kt.add(l),l}var T=d`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,Or=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function xr(e){let t=$e(e).sql.replace(Or," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new W("unavailable",{cause:new Error("This statement is not a read")});return e}function et(e,t){return Object.freeze({work:e.work,read:async n=>e.read(xr(n)),atomic:async n=>{if(t!==!0)throw new W("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var Vt=e=>et(e,!1),Yt=e=>/constraint/i.test(e)?"unavailable":"unknown";var J=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Ir=5,Cr=20,Lr=60,Mr=5,Hr=15,Zt=36e5,Wr=10,jr=864e5,qr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),sn=Object.values(N),Fr=[N.operationsRead,N.siteRead,N.preflight,N.approve],Ur=sn.filter(e=>!Fr.includes(e)),Pr=["completed","refused","failed","partial"],Br={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:qr,action:e=>sn.includes(e),writeAction:e=>Ur.includes(e),outcome:e=>Pr.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function k(e,t){for(let[n,a]of Object.entries(t))if(!Br[a](e?.[n]))throw new Error("Invalid store input: "+n)}function fe(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return d`${T} + ${e}`}async function Ie(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function rt(e){return(await Ie(e)).slice(0,16).match(/.{4}/g).join("-")}var an=e=>Ie(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),zr=(e,t)=>Ie(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),Xr=Object.freeze({count:0,last:null,full:null});async function Gr({count:e,last:t,full:n},a){return a.previous!==t?{reason:"previous"}:a.digest!==await an(a)?{reason:"digest"}:{count:e+1,last:a.digest,full:await zr(n,a)}}var nt=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),cn=e=>d([`(${e.map(t=>`'${t}'`).join(", ")})`]),xe=d`(SELECT event FROM audit WHERE event IN ${cn(Object.keys(nt))} ORDER BY seq DESC LIMIT 1)`,Qt=d`COALESCE(${xe}, 'none') NOT IN ${cn(Object.keys(nt).filter(e=>nt[e]))}`,en=d`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,tn=e=>({optional:d`UPDATE tokens SET revoked_at = ${T} WHERE revoked_at IS NULL AND ${e}`}),ve=e=>d`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,Z=()=>crypto.randomUUID(),Y=(...e)=>e.reduce((t,n)=>d`${t} AND ${n}`),be=({token:e,tenant:t,principal:n,site:a,action:l})=>d`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${T} AND g.site = ${a} AND g.action = ${l})`,nn=e=>d`(SELECT principal FROM tokens WHERE digest = ${e})`,tt=be({token:d`o.requester_token`,tenant:d`o.tenant`,principal:d`o.principal`,site:d`o.site`,action:d`o.required_action`}),Jr=d`(${Re[0]}, ${Re[1]})`,rn=d`o.required_action IN (${ge[0]}, ${ge[1]},
  ${ge[2]}, ${ge[3]})`,Kr=d`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,De=d`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Jr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Oe=d`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${T}`,on=d`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function dn(e,{storeId:t,generation:n}){let a=await ot(e,{storeId:t,generation:n}).writers.get();return a?.store_id===t&&a.generation===n}function Vr(e,{storeId:t,generation:n}){k({storeId:t,generation:n},{storeId:"id",generation:"positive"});let a=d`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:l}=e,u=(i,o)=>l===ie.any||l===ie.testChange&&i===N.testChange&&o===Ee,f=l===ie.any?d`1 = 1`:l===ie.testChange?d`o.required_action = ${N.testChange} AND o.request = ${Ee}`:d`1 = 0`,h=async i=>(await e.read(i)).rows,E=async i=>(await h(i))[0]??null;async function m({claimId:i,event:o,tenant:r=null,site:c=null,subject:p,actor:y},w,S,R){k({claimId:i},{claimId:"uuid"}),typeof y=="string"?(k({actor:y},{actor:"id"}),y="operator:"+y):y=y.kind+":"+y.name;let x=await an({claim_id:i,event:o,tenant:r,site:c,subject:p,actor:y}),j=d`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${i})`,L=[d`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${i}, ${r}, ${c}, ${o}, ${p}, ${y}, ${T}, ${x},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${R} AND ${w}`,d`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${j}`];for(let F of S(j,i)){if(F.optional){L.push(F.optional);continue}L.push(F,d`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${j}`)}let Q;try{Q=await e.atomic(L)}catch(F){if(!(F instanceof W)||F.kind!=="unavailable")return{kind:"unknown",claimId:i};try{return{kind:(await E(d`SELECT digest FROM audit WHERE claim_id = ${i}`))?.digest===x?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:i}}}let X=Array.isArray(Q)&&Q.length===L.length?Q[0]?.changes:null;return X===1?{kind:"won",claimId:i}:X===0?{kind:"refused"}:{kind:"unknown",claimId:i}}async function s(i,o,r,c=a){let p=await m(i,o,r,c);return p.kind==="stored"?{kind:"unknown",claimId:i.claimId}:p}let g={tenant:"id",site:"id"},b=(i,o,r,c)=>d`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${i} AND o.site = ${o} AND ${c})`,A={add({claimId:i,actor:o,tenant:r}){return k({actor:o,tenant:r},{actor:"id",tenant:"id"}),s({claimId:i,event:"tenant.add",tenant:r,subject:r,actor:o},d`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,c=>[d`INSERT INTO tenants (id) SELECT ${r} WHERE ${c}`])},list:()=>h(d`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${T}) AS tokens
      FROM tenants t ORDER BY t.id`)},$=i=>d`EXISTS (SELECT 1 FROM tenants WHERE id = ${i})`,v={add({claimId:i,actor:o,tenant:r,principal:c}){return k({actor:o,tenant:r,principal:c},{actor:"id",tenant:"id",principal:"id"}),s({claimId:i,event:"principal.add",tenant:r,subject:c,actor:o},d`${$(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})`,p=>[d`INSERT INTO principals (tenant, id) SELECT ${r}, ${c} WHERE ${p}`])}},H={add({claimId:i,actor:o,tenant:r,site:c}){return k({actor:o,tenant:r,site:c},{actor:"id",...g}),s({claimId:i,event:"site.add",tenant:r,site:c,subject:c,actor:o},d`${$(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})`,p=>[d`INSERT INTO sites (tenant, id) SELECT ${r}, ${c} WHERE ${p}`])},list:i=>h(d`SELECT tenant, id FROM sites WHERE tenant = ${i} ORDER BY id`)},I={issue({claimId:i,actor:o,tenant:r,principal:c,digest:p,ttl:y}){k({actor:o,tenant:r,principal:c,digest:p},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let w=fe(y,J.token);return s({claimId:i,event:"token.issue",tenant:r,subject:p,actor:o},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${p})`,S=>[d`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${p}, ${r}, ${c}, ${w} WHERE ${S}`])},revoke({claimId:i,actor:o,tenant:r,digest:c}){return k({actor:o,tenant:r,digest:c},{actor:"id",tenant:"id",digest:"digest"}),s({claimId:i,event:"token.revoke",tenant:r,subject:c,actor:o},d`EXISTS (SELECT 1 FROM tokens WHERE digest = ${c} AND tenant = ${r} AND revoked_at IS NULL)`,p=>[d`UPDATE tokens SET revoked_at = ${T} WHERE digest = ${c} AND ${p}`])},list:i=>h(d`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${i} ORDER BY t.principal, t.digest`)};function q({actor:i,tenant:o,principal:r,site:c,action:p}){return k({actor:i,tenant:o,principal:r,action:p},{actor:"id",tenant:"id",principal:"id",action:"action"}),c!==null&&k({site:c},{site:"id"}),{subject:JSON.stringify([r,c,p]),match:d`tenant = ${o} AND principal = ${r} AND site IS ${c} AND action = ${p}`}}let P={list:(i,o)=>h(d`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${i} AND site IS ${o} ORDER BY principal, action`),add(i){let{claimId:o,actor:r,tenant:c,principal:p,site:y,action:w}=i,{subject:S,match:R}=q(i);return s({claimId:o,event:"grant.add",tenant:c,site:y,subject:S,actor:r},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${c} AND id = ${p})
          AND (${y} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${c} AND id = ${y}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${R})`,x=>[d`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${c}, ${p}, ${y}, ${w} WHERE ${x}`])},remove(i){let{claimId:o,actor:r,tenant:c,site:p}=i,{subject:y,match:w}=q(i);return s({claimId:o,event:"grant.remove",tenant:c,site:p,subject:y,actor:r},d`EXISTS (SELECT 1 FROM grants WHERE ${w})`,S=>[d`DELETE FROM grants WHERE ${w} AND ${S}`])}},B={get:(i,o)=>E(d`SELECT * FROM enrollments WHERE tenant = ${i} AND site = ${o}`),set({claimId:i,actor:o,tenant:r,site:c,adminOrigin:p,state:y,expectedRevision:w,resume:S=!1}){if(k({actor:o,tenant:r,site:c,adminOrigin:p,expectedRevision:w},{actor:"id",...g,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(y)||S&&y!=="active")throw new Error("Invalid store input: state");return s({claimId:i,event:"enrollment."+(S?"resumed":y),tenant:r,site:c,subject:p,actor:o},Y(d`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${c}), 0) = ${w}`,...S?[d`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${c}
            AND state = 'suspended' AND admin_origin = ${p})`]:[]),R=>[d`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${c}, ${p}, 1, ${y} WHERE ${R}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},O={get:(i,o)=>E(d`SELECT * FROM policies WHERE tenant = ${i} AND site = ${o}`),set({claimId:i,actor:o,tenant:r,site:c,selfConfirm:p,expectedRevision:y}){return k({actor:o,tenant:r,site:c,selfConfirm:p,expectedRevision:y},{actor:"id",...g,selfConfirm:"flag",expectedRevision:"count"}),s({claimId:i,event:"policy.set",tenant:r,site:c,subject:"self_confirm="+p,actor:o},d`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${c}), 0) = ${y}`,w=>[d`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${c}, 1, ${Number(p)} WHERE ${w}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},C={get:(i,o,r)=>E(d`SELECT * FROM operations WHERE tenant = ${i} AND site = ${o} AND id = ${r}`),async historyPage(i,o,r){let c=Gt(i,o,r);return c.page(await h(c))},async submit({claimId:i,tenant:o,site:r,key:c,request:p,action:y,requesterDigest:w,ttl:S,changeId:R=null,enrollmentRevision:x=null,policyRevision:j=null}){k({tenant:o,site:r,key:c,request:p,action:y,requesterDigest:w},{...g,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let L=Re.includes(y);if(Wt(p)!==(L?null:y))throw new Error("Invalid store input: action");if(L)k({changeId:R,enrollmentRevision:x,policyRevision:j},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(R!==null||x!==null||j!==null)throw new Error("Invalid store input: changeId");let Q=fe(S,J.operation);if(!u(y,p))return{kind:"unsupported"};let X=await Ie(JSON.stringify([r,p])),F=nn(w),te=be({token:w,tenant:o,principal:F,site:r,action:y}),Ge=[te,d`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${o} AND principal = ${F} AND key = ${c})`];L&&Ge.push(d`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${o} AND site = ${r} AND change_id = ${R})`,d`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${o} AND site = ${r}
            AND state = 'active' AND revision = ${x})`,d`EXISTS (SELECT 1 FROM policies WHERE tenant = ${o} AND site = ${r} AND revision = ${j})`);let yt=d`tenant = ${o} AND state = 'queued' AND expires_at > ${T}`,bt=d`tenant = ${o} AND created > ${T} - ${Zt}`,wt=d`principal = ${F}`,At=d`expires_at - ${T}`,kt=d`created + ${Zt} - ${T}`,St=[[yt,At,Cr],[bt,kt,Lr],[Y(yt,wt),At,Mr],[Y(bt,wt),kt,Hr]],fr=Y(...St.map(([G,,_e])=>d`(SELECT count(*) FROM operations WHERE ${G}) < ${_e}`)),[hr,mr,gr,Er]=St.map(([G,_e,Ne])=>d`coalesce((SELECT ${_e} FROM operations WHERE ${G} ORDER BY 1 DESC LIMIT 1 OFFSET ${Ne-1}), 0)`);await C.completeLeftTest({tenant:o,site:r});let ue=await m({claimId:i,event:"operation.submit",tenant:o,site:r,subject:i,actor:{kind:"token",name:w}},Y(...Ge,fr),G=>[d`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${i}, ${o}, ${F}, ${r}, ${c}, ${X}, 'queued', ${T}, ${T},
          ${p}, ${y}, ${w}, ${Q}, ${R}, ${x}, ${j}
        WHERE ${G}`],a);if(!["refused","stored"].includes(ue.kind))return ue;let Je=ue.kind==="stored"?{kind:"unknown",claimId:i}:ue;try{let G=await E(d`SELECT * FROM operations WHERE tenant = ${o} AND principal = ${F}
          AND key = ${c} AND ${te}`);if(!G){let Ne=ue.kind==="refused"&&await E(d`SELECT max(${hr}, ${mr}, ${gr}, ${Er}) AS wait WHERE ${Y(...Ge)}`);return Ne?.wait>0?{kind:"limited",retryAfter:Ne.wait}:Je}return G.digest===X&&G.required_action===y&&G.requester_token===w&&G.change_id===R?{kind:"existing",operation:G}:{kind:"conflict"}}catch{return Je===ue?{kind:"unavailable"}:Je}},cancel({claimId:i,tenant:o,site:r,operationId:c,requesterDigest:p}){k({tenant:o,site:r,operationId:c,requesterDigest:p},{...g,operationId:"uuid",requesterDigest:"digest"});let y=be({token:p,tenant:o,principal:d`o.principal`,site:r,action:d`o.required_action`});return s({claimId:i,event:"operation.cancel",tenant:o,site:r,subject:c,actor:{kind:"token",name:p}},b(o,r,c,d`o.state = 'queued' AND ${y}`),w=>[d`UPDATE operations SET state = 'cancelled', updated = ${T} WHERE id = ${c} AND ${w}`])},expire({claimId:i,actor:o,tenant:r,site:c,operationId:p}){return k({actor:o,tenant:r,site:c,operationId:p},{actor:"id",...g,operationId:"uuid"}),s({claimId:i,event:"operation.expire",tenant:r,site:c,subject:p,actor:o},b(r,c,p,d`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${T})`),y=>[d`UPDATE operations SET state = 'expired', updated = ${T} WHERE id = ${p} AND ${y}`])},claim({claimId:i,tenant:o,site:r,operationId:c,approvalId:p,configRevision:y}){k({tenant:o,site:r,operationId:c,approvalId:p,configRevision:y},{...g,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let w=be({token:d`a.approver_token`,tenant:d`a.tenant`,principal:d`a.approver`,site:d`a.site`,action:N.approve});return s({claimId:i,event:"operation.claim",tenant:o,site:r,subject:c,actor:{kind:"approval",name:p}},b(o,r,c,Y(f,rn,Oe,tt,De,on,d`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${p} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${T}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${y}
          AND ${w})`)),S=>[d`UPDATE approvals SET consumed_at = ${T}, consumed_claim = ${i}
          WHERE id = ${p} AND consumed_at IS NULL AND ${S}`,d`UPDATE operations SET state = 'running', run_claim = ${i}, updated = ${T}
          WHERE id = ${c} AND state = 'queued' AND ${S}`])},finish({claimId:i,actor:o,tenant:r,site:c,operationId:p,runClaimId:y,state:w,result:S}){return k({actor:o,tenant:r,site:c,operationId:p,runClaimId:y},{actor:"id",...g,operationId:"uuid",runClaimId:"uuid"}),w!=="unknown"&&k({state:w},{state:"outcome"}),s({claimId:i,event:"operation."+w,tenant:r,site:c,subject:p,actor:o},b(r,c,p,d`o.state = 'running' AND o.run_claim = ${y}`),R=>[d`UPDATE operations SET state = ${w}, result = ${JSON.stringify(ye(S))}, updated = ${T}
          WHERE id = ${p} AND state = 'running' AND ${R}`])},completeTest({claimId:i,tenant:o,site:r,operationId:c,runClaimId:p}){return k({tenant:o,site:r,operationId:c,runClaimId:p},{...g,operationId:"uuid",runClaimId:"uuid"}),s({claimId:i,event:"operation.completed",tenant:o,site:r,subject:c,actor:{kind:"service",name:"test-change"}},b(o,r,c,d`o.state = 'running' AND o.run_claim = ${p}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),y=>[d`UPDATE operations SET state = 'completed', result = ${JSON.stringify(ye({code:0,ok:!0}))},
        updated = ${T} WHERE id = ${c} AND state = 'running' AND ${y}`])},async completeLeftTest({tenant:i,site:o}){k({tenant:i,site:o},g);try{let r=await E(d`SELECT id, run_claim FROM operations WHERE tenant = ${i} AND site = ${o}
          AND state = 'running' AND required_action = ${N.testChange}`);return r?await C.completeTest({claimId:Z(),tenant:i,site:o,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:i,actor:o,tenant:r,site:c,operationId:p}){return k({actor:o,tenant:r,site:c,operationId:p},{actor:"id",...g,operationId:"uuid"}),s({claimId:i,event:"operation.recover",tenant:r,site:c,subject:p,actor:o},b(r,c,p,d`o.state = 'running'`),y=>[d`UPDATE operations SET state = 'unknown', updated = ${T}
          WHERE id = ${p} AND state = 'running' AND ${y}`])},settle({claimId:i,actor:o,tenant:r,site:c,operationId:p,state:y}){return k({actor:o,tenant:r,site:c,operationId:p,state:y},{actor:"id",...g,operationId:"uuid",state:"outcome"}),s({claimId:i,event:"operation.settle",tenant:r,site:c,subject:p,actor:o},b(r,c,p,d`o.state = 'unknown'`),w=>[d`UPDATE operations SET state = ${y}, updated = ${T}
          WHERE id = ${p} AND state = 'unknown' AND ${w}`])}},z={issue({claimId:i,tenant:o,site:r,operationId:c,approverDigest:p,configRevision:y,ttl:w}){k({tenant:o,site:r,operationId:c,approverDigest:p,configRevision:y},{...g,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let S=fe(w,J.approval),R=nn(p);return s({claimId:i,event:"approval.issue",tenant:o,site:r,subject:c,actor:{kind:"token",name:p}},b(o,r,c,Y(f,Oe,rn,tt,De,be({token:p,tenant:o,principal:R,site:r,action:N.approve}),d`${R} <> o.principal`)),x=>[d`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${i}, ${R}, o.principal, o.tenant, o.site, o.id, ${S},
            o.digest, ${y}, o.required_action, o.requester_token, ${p}
          FROM operations o WHERE o.id = ${c} AND ${x}`])}},D=(i,o,r)=>d`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${i} AND e.site = ${o} AND e.state = 'active' AND e.revision = ${r})`,V=(i,o,r)=>d`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${i} AND l.site = ${o} AND l.used_claim IS NULL
      AND l.expires_at > ${T} AND ${D(i,o,d`l.enrollment_revision`)})`,le=(i,o,r)=>d`UPDATE challenges SET used_claim = ${o}
    WHERE digest = ${i} AND used_claim IS NULL AND ${r}`;function oe(i,o){let{claimId:r,tenant:c,site:p,operationId:y,challengeDigest:w,credentialId:S,signCount:R,backupState:x}=o;k({tenant:c,site:p,operationId:y,challengeDigest:w,credentialId:S,signCount:R,backupState:x},{...g,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let j=i==="confirm",L=d`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${S} AND k.enabled = 1
      AND (${R} > k.sign_count OR (${R} = 0 AND k.sign_count = 0)))`,Q=d`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${w}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${i} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${T})`,X=[Oe,De,L,Q],F=d`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${S} AND g.action = o.required_action)`;return j&&X.push(f,Kr,F,tt,on),s({claimId:r,event:"operation."+i,tenant:c,site:p,subject:y,actor:{kind:"passkey",name:S}},b(c,p,y,Y(...X)),te=>[le(w,r,te),d`UPDATE passkeys SET sign_count = ${R}, backup_state = ${Number(x)}
        WHERE tenant = ${c} AND site = ${p} AND credential_id = ${S} AND ${te}`,j?d`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${T}
          WHERE id = ${y} AND state = 'queued' AND ${te}`:d`UPDATE operations SET state = 'refused', updated = ${T}
          WHERE id = ${y} AND state = 'queued' AND ${te}`])}let mt=i=>d`${i} AND used_claim IS NULL AND expires_at > ${T}`,Xe=i=>d`(SELECT count(*) FROM challenges WHERE ${mt(i)}) < ${Ir}`,gt=i=>({optional:d`DELETE FROM challenges WHERE ${i} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${T} ORDER BY expires_at LIMIT ${Wr})`}),ar={issue({claimId:i,actor:o,tenant:r,site:c,purpose:p,digest:y,ttl:w,operationId:S=null,linkDigest:R=null}){k({actor:o,tenant:r,site:c,digest:y},{actor:"id",...g,digest:"digest"});let x=fe(w,J.challenge),j={claimId:i,event:"challenge."+p,tenant:r,site:c,subject:y,actor:{kind:"page",name:o}};if(p==="register"&&S===null)return k({linkDigest:R},{linkDigest:"digest"}),s(j,d`${V(r,c,R)} AND ${Xe(d`link_digest = ${R}`)}`,L=>[gt(L),d`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${y}, l.tenant, l.site, ${p}, l.digest, l.enrollment_revision, ${x}
            FROM registration_links l WHERE l.digest = ${R} AND ${L}`]);if(!["confirm","refuse"].includes(p)||R!==null)throw new Error("Invalid store input: purpose");return k({operationId:S},{operationId:"uuid"}),s(j,b(r,c,S,Y(Oe,De,d`o.enrollment_revision IS NOT NULL`,Xe(d`operation_id = ${S}`))),L=>[gt(L),d`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${y}, o.tenant, o.site, ${p}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${x}
          FROM operations o WHERE o.id = ${S} AND ${L}`])},async retryAfter(i,o,{operationId:r=null,linkDigest:c=null}){if(k({tenant:i,site:o},g),r===null==(c===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?k({linkDigest:c},{linkDigest:"digest"}):k({operationId:r},{operationId:"uuid"});let p=r===null?d`link_digest = ${c}`:d`operation_id = ${r}`;return(await E(d`SELECT min(expires_at) - ${T} AS wait FROM challenges
        WHERE tenant = ${i} AND site = ${o} AND ${mt(p)} AND NOT ${Xe(p)}`)).wait},async startedWith({tenant:i,site:o,operationId:r,challengeDigest:c,credentialId:p}){return k({tenant:i,site:o,operationId:r,challengeDigest:c,credentialId:p},{...g,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await E(d`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${i} AND o.site = ${o}
          AND c.digest = ${c}
          AND a.actor = ${"passkey:"+p}`)!=null},confirm:i=>oe("confirm",i),refuse:i=>oe("refuse",i)},Et=(i,o,r,c)=>d`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${i} AND r.site = ${o} AND r.state = 'pending' AND ${c})`,cr={get:(i,o,r)=>E(d`SELECT * FROM passkeys WHERE tenant = ${i}
      AND site = ${o} AND credential_id = ${r}`),list:(i,o)=>h(d`SELECT * FROM passkeys WHERE tenant = ${i} AND site = ${o} ORDER BY created, credential_id`),pending:(i,o)=>h(d`SELECT * FROM pending_registrations WHERE tenant = ${i} AND site = ${o}
      AND state = 'pending' AND expires_at > ${T} ORDER BY expires_at, id`),issueLink({claimId:i,actor:o,tenant:r,site:c,principal:p,digest:y,ttl:w}){k({actor:o,tenant:r,site:c,principal:p,digest:y},{actor:"id",...g,principal:"id",digest:"digest"});let S=fe(w,J.link);return s({claimId:i,event:"passkey.link",tenant:r,site:c,subject:y,actor:o},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${p})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${c} AND state = 'active')`,R=>[d`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${y}, e.tenant, e.site, ${p}, e.revision, ${S}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${c} AND ${R}`])},async register({claimId:i,tenant:o,site:r,linkDigest:c,challengeDigest:p,credentialId:y,publicKey:w,signCount:S,backupEligible:R,backupState:x,ttl:j}){k({tenant:o,site:r,linkDigest:c,challengeDigest:p,credentialId:y,publicKey:w,signCount:S,backupEligible:R,backupState:x},{...g,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let L=fe(j,J.registration),Q=await rt(w);return s({claimId:i,event:"passkey.register",tenant:o,site:r,subject:i,actor:{kind:"link",name:c}},Y(V(o,r,c),d`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${p}
        AND c.purpose = 'register' AND c.link_digest = ${c} AND c.tenant = ${o} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${T})`),X=>[le(p,i,X),d`UPDATE registration_links SET used_claim = ${i}
          WHERE digest = ${c} AND used_claim IS NULL AND ${X}`,d`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${i}, l.digest, l.tenant, l.site, l.principal, ${y}, ${w}, ${Q},
            ${S}, ${Number(R)}, ${Number(x)}, l.enrollment_revision, ${L}, 'pending'
          FROM registration_links l WHERE l.digest = ${c} AND ${X}`])},accept({claimId:i,actor:o,tenant:r,site:c,pendingId:p,code:y}){return k({actor:o,tenant:r,site:c,pendingId:p,code:y},{actor:"id",...g,pendingId:"uuid",code:"id"}),s({claimId:i,event:"passkey.accept",tenant:r,site:c,subject:p,actor:o},Et(r,c,p,d`r.short_code = ${y} AND r.expires_at > ${T}
          AND ${D(r,c,d`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),w=>[d`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${p} AND state = 'pending' AND ${w}`,d`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${T}
            FROM pending_registrations r WHERE r.id = ${p} AND ${w}`])},refuse({claimId:i,actor:o,tenant:r,site:c,pendingId:p}){return k({actor:o,tenant:r,site:c,pendingId:p},{actor:"id",...g,pendingId:"uuid"}),s({claimId:i,event:"passkey.refuse",tenant:r,site:c,subject:p,actor:o},Et(r,c,p,d`1 = 1`),y=>[d`UPDATE pending_registrations SET state = 'refused' WHERE id = ${p} AND ${y}`])},disable({claimId:i,actor:o,tenant:r,site:c,credentialId:p}){k({actor:o,tenant:r,site:c,credentialId:p},{actor:"id",...g,credentialId:"blob"});let y=d`tenant = ${r} AND site = ${c} AND credential_id = ${p}`;return s({claimId:i,event:"passkey.disable",tenant:r,site:c,subject:p,actor:o},d`EXISTS (SELECT 1 FROM passkeys WHERE ${y} AND enabled = 1)`,w=>[d`UPDATE passkeys SET enabled = 0 WHERE ${y} AND ${w}`])},enable({claimId:i,actor:o,tenant:r,site:c,credentialId:p,host:y}){k({actor:o,tenant:r,site:c,credentialId:p,host:y},{actor:"id",...g,credentialId:"blob",host:"host"});let w=d`k.tenant = ${r} AND k.site = ${c} AND k.credential_id = ${p}`,S=d`json_extract(r.subject, '$[2]')`;return s({claimId:i,event:"passkey.enable",tenant:r,site:c,subject:p,actor:o},d`EXISTS (SELECT 1 FROM passkeys k WHERE ${w} AND k.enabled = 0
          AND (SELECT ${S} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${y}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${S} <> ${y}
            AND r.at > k.created - ${jr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,R=>[d`UPDATE passkeys AS k SET enabled = 1 WHERE ${w} AND ${R}`])}},ke=i=>d`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${i})`,me=(i,o)=>d`UPDATE writer_authority SET generation = ${n+1}, phase = ${i}
    WHERE singleton = 1 AND ${o}`,Se=(i,o)=>{if(k({other:i,snapshot:o},{other:"id",snapshot:"digest"}),i===t)throw new Error("Invalid store input: other");return JSON.stringify([i,o])},dr={get:()=>E(d`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:i,actor:o}){return k({actor:o},{actor:"id"}),s({claimId:i,event:"writer.initialize",subject:t+"/1",actor:o},d`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[d`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],d`1 = 1`)},advance({claimId:i,actor:o,phase:r,idle:c=!1}){if(k({actor:o,idle:c},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return s({claimId:i,event:"writer."+r,subject:t+"/"+(n+1),actor:o},d`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Qt} AND (${+!c} = 1 OR ${en})`,p=>[me(r,p)],d`1 = 1`)}},lr={retire({claimId:i,actor:o,destination:r,snapshot:c,last:p}){return k({actor:o,last:p},{actor:"id",last:"digest"}),s({claimId:i,event:"writer.moved",subject:Se(r,c),actor:o},d`${Qt} AND ${en} AND ${ve(p)}`,y=>[me("paused",y),tn(y)],ke("paused"))},open({claimId:i,actor:o,source:r,snapshot:c,last:p}){return k({actor:o,last:p},{actor:"id",last:"digest"}),s({claimId:i,event:"writer.open",subject:Se(r,c),actor:o},d`${xe} = 'store.restore' AND ${ve(p)}`,y=>[me("active",y)],ke("paused"))},abandon({claimId:i,actor:o,source:r,snapshot:c,last:p,phase:y}){return k({actor:o,last:p},{actor:"id",last:"digest"}),s({claimId:i,event:"writer.abandoned",subject:Se(r,c),actor:o},d`${xe} IN ('store.restore', 'writer.open') AND ${ve(p)}`,w=>[me("paused",w),tn(w)],ke(y))},reclaim({claimId:i,actor:o,destination:r,snapshot:c,last:p}){return k({actor:o,last:p},{actor:"id",last:"digest"}),s({claimId:i,event:"writer.reclaimed",subject:Se(r,c),actor:o},d`${xe} = 'writer.moved' AND ${ve(p)}`,y=>[me("active",y)],ke("paused"))}};async function ur(i){k({claimId:i},{claimId:"uuid"});try{let o=await E(d`SELECT event, subject FROM audit WHERE claim_id = ${i}`);return o?{kind:"won",claimId:i,event:o.event,subject:o.subject}:{kind:"unknown",claimId:i}}catch{return{kind:"unknown",claimId:i}}}let pr={list:i=>h(d`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${i} ORDER BY a.seq`),async verify({pageSize:i=500,count:o=null}={}){k({pageSize:i},{pageSize:"positive"}),o!==null&&k({count:o},{count:"positive"});let r=Xr,c=0;for(;;){let p=o===null?i:Math.min(i,o-r.count),y=await h(d`SELECT * FROM audit WHERE seq > ${c} ORDER BY seq LIMIT ${p}`);for(let w of y){let S=await Gr(r,w);if(S.reason)return{ok:!1,seq:w.seq,claimId:w.claim_id,reason:S.reason};r=S,c=w.seq}if(r.count===o)return{ok:!0,...r};if(y.length<p)return o!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:lr,store:{auth:Jt((i,o)=>h({sql:i,params:o})," AND expires_at > "+T.sql),tenants:A,principals:v,sites:H,tokens:I,grants:P,enrollments:B,policies:O,operations:C,approvals:z,challenges:ar,passkeys:cr,writers:dr,audit:pr,resolve:ur}}}var ot=(e,t)=>Vr(e,t).store;async function ln(e,{tenant:t,site:n,operationId:a}){try{let l=await e.operations.get(t,n,a);if(l?.required_action!==N.testChange)return{kind:"refused"};if(l.state==="completed")return{kind:"completed"};if(l.state!=="running")return{kind:"refused"};let{kind:u}=await e.operations.completeTest({claimId:Z(),tenant:t,site:n,operationId:a,runClaimId:l.run_claim});return u==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,a)).state==="completed"?"completed":u}}catch{return{kind:"unavailable"}}}var re=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},_=(e,t)=>{if(!e)throw new re(t)};function ae(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function se(e){_(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return _(ae(t)===e,"malformed"),t}var pn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),st=(e,t)=>e.length===t.length&&e.every((n,a)=>n===t[a]);function Ce(e,t,n){_(n<8&&t<e.length,"malformed");let a=e[t]>>5,l=e[t]&31,u=t+1,f=l;if(a===7)return _(l>=20&&l<=22,"malformed"),[[!1,!0,null][l-20],u];if(l>=24){_(l<=26,"malformed");let m=1<<l-24;_(u+m<=e.length,"malformed"),f=0;for(let s of e.subarray(u,u+m))f=f*256+s;_(f>=[24,256,65536][l-24],"malformed"),u+=m}if(a===0)return[f,u];if(a===1)return[-1-f,u];if(a===2||a===3){_(f<=e.length-u,"malformed");let m=e.subarray(u,u+f);return[a===2?m:hn(m),u+f]}_(a!==6,"malformed");let h=()=>{let[m,s]=Ce(e,u,n+1);return u=s,m};if(a===4){let m=[];for(let s=0;s<f;s++)m.push(h());return[m,u]}let E=new Map;for(let m=0;m<f;m++){let s=h();_(["string","number"].includes(typeof s)&&!E.has(s),"malformed"),E.set(s,h())}return[E,u]}function fn(e){let[t,n]=Ce(e,0,0);return _(n===e.length,"malformed"),t}function hn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new re("malformed")}}function mn(e,{type:t,challenge:n,origin:a}){let l=hn(e),u;try{u=JSON.parse(l)}catch{throw new re("malformed")}_(u!==null&&typeof u=="object"&&!Array.isArray(u)&&JSON.stringify(u)===l.replaceAll("\\/","/"),"malformed"),_(u.type===t,"type"),_(typeof n=="string"&&n.length>0&&u.challenge===n,"challenge"),_(typeof a=="string"&&u.origin===a,"origin"),_((u.crossOrigin===void 0||u.crossOrigin===!1)&&u.topOrigin===void 0,"cross_origin")}async function gn(e,t,n){_(e.length>=37,"malformed"),_(typeof t=="string"&&t.length>0&&st(e.subarray(0,32),await pn(new TextEncoder().encode(t))),"rp_id");let a=e[32];_(a&1,"user_presence"),_(a&4,"user_verification");let l=!!(a&8),u=!!(a&16);_(l||!u,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);_(!!(a&64)===n,"malformed");let h={signCount:f,backupEligible:l,backupState:u},E=37;if(n){_(e.length>=55,"malformed");let m=e[53]*256+e[54];E=55+m,_(m>=1&&m<=1023&&E<e.length,"credential_id"),h.credentialId=e.subarray(55,E);let[,s]=Ce(e,E,0);h.publicKey=e.subarray(E,s),E=s}if(a&128){let[m,s]=Ce(e,E,0);_(m instanceof Map,"malformed"),E=s}return _(E===e.length,"malformed"),h}var it=2n**256n-2n**224n+2n**192n+2n**96n-1n,Yr=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,un=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Zr(e,t){return e<it&&t<it&&(t*t-e*e*e+3n*e-Yr)%it===0n}async function En(e){let t=fn(e);_(t instanceof Map,"public_key");let n=(E,m)=>{let s=t.get(E);return _(s instanceof Uint8Array&&(m===void 0||s.length===m),"public_key"),s},a=t.get(3);_(a===-7||a===-257,"algorithm");let l,u,f,h;if(a===-7){_(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let E=n(-2,32),m=n(-3,32);_(Zr(un(E),un(m)),"public_key"),l="raw",u=Uint8Array.from([4,...E,...m]),f={name:"ECDSA",namedCurve:"P-256"}}else{let E=n(-1),m=n(-2);h=E.length,_(t.size===4&&t.get(1)===3&&E.length>=256&&E.length<=512&&E[0]>=(E.length===256?128:1)&&E.at(-1)%2===1&&st(m,[1,0,1]),"public_key"),l="jwk",u={kty:"RSA",n:ae(E),e:ae(m)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:a,signatureLength:h,key:await crypto.subtle.importKey(l,u,f,!1,["verify"])}}catch{throw new re("public_key")}}function Qr(e){let t=new Uint8Array(64);_(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let a of[32,64]){let l=e[n+1],u=e.subarray(n+2,n+2+l);_(e[n]===2&&l>=1&&l<=33&&u.length===l,"signature");let f=u[0]===0;_(u[0]<128&&(f?l>1&&u[1]>=128:l<=32),"signature");let h=f?u.subarray(1):u;t.set(h,a-h.length),n+=2+l}return _(n===e.length,"signature"),t}async function eo(e,t,n){let{algorithm:a,signatureLength:l,key:u}=await En(e),f;a===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},u,Qr(t),n):(_(t.length===l,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",u,t,n)),_(f===!0,"signature")}async function yn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:a,origin:l,rpId:u}){mn(se(t),{type:"webauthn.create",challenge:a,origin:l});let f=fn(se(n));_(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let h=await gn(f.get("authData"),u,!0);return _(st(h.credentialId,se(e)),"credential_id"),await En(h.publicKey),{credentialId:e,publicKey:ae(h.publicKey),signCount:h.signCount,backupEligible:h.backupEligible,backupState:h.backupState}}async function bn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:a,challenge:l,origin:u,rpId:f,passkey:h}){_(typeof h?.credentialId=="string"&&e===h.credentialId,"credential_id");let E=se(t),m=se(n);mn(E,{type:"webauthn.get",challenge:l,origin:u});let{signCount:s,backupEligible:g,backupState:b}=await gn(m,f,!1);_(g===h.backupEligible,"backup_flags");let A=new Uint8Array(m.length+32);return A.set(m),A.set(await pn(E),m.length),await eo(se(h.publicKey),se(a),A),_(s>h.signCount||s===0&&h.signCount===0,"counter"),{signCount:s,backupState:b}}var to=Object.freeze(["register","confirm","refuse"]),no=to.slice(1),at=()=>ae(crypto.getRandomValues(new Uint8Array(32))),An=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ce=async e=>Array.from(await An(e),t=>t.toString(16).padStart(2,"0")).join(""),Le=/^[A-Za-z0-9_-]{43}$/,wn=/^[A-Za-z0-9_-]{1,256}$/,ro=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function ct(e,t,...n){return ae(await An(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function oo(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var We=class extends Error{},U=(e,t)=>{if(!e)throw new We(t)},Me=e=>async t=>{try{return await e(t)}catch(n){return n instanceof We?{kind:"refused",reason:n.message}:n instanceof re?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function kn({store:e,origin:t,rpId:n,accepts:a=[N.testChange]}){let l=new URL(t);if(l.origin!==t||l.hostname!==n||l.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function u(s){let g=await s;return g.kind==="unknown"&&(g=await e.resolve(g.claimId)),g.kind}async function f(s,g,b,A){let $=await u(s);if($==="won")return null;if($!=="refused")return{kind:$};let v=await e.challenges.retryAfter(g,b,A);return U(v!==null,"store"),{kind:"limited",retryAfter:v}}async function h(s,g){U(wn.test(s)&&wn.test(g),"input");let b=await e.enrollments.get(s,g);return U(b?.state==="active","enrollment"),U(oo(b.admin_origin,n),"admin_host"),b}async function E(s,g,b,A){U(no.includes(A),"purpose"),U(ro.test(b),"input");let $=await e.operations.get(s,g,b);return U($&&a.includes($.required_action),"operation"),$}let m=(s,g,b)=>ct(s,g,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Me(async({tenant:s,site:g,link:b})=>{U(Le.test(b),"input");let A=await h(s,g),$=at(),v=await ce(b),H=await ct($,"register",s,g,v),I=await f(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:s,site:g,purpose:"register",digest:await ce(H),linkDigest:v,ttl:J.challenge}),s,g,{linkDigest:v});return I||{kind:"ok",nonce:$,adminOrigin:A.admin_origin,options:{challenge:H,rp:{id:n,name:"Pagefeather management at "+l.host},user:{id:at(),name:g,displayName:g},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:J.challenge}}}),finishRegistration:Me(async({tenant:s,site:g,link:b,nonce:A,credentialId:$,clientDataJSON:v,attestationObject:H})=>{U(Le.test(b)&&Le.test(A),"input"),await h(s,g);let I=await ce(b),q=await ct(A,"register",s,g,I),P=await yn({credentialId:$,clientDataJSON:v,attestationObject:H,challenge:q,origin:t,rpId:n}),B=Z(),O=await u(e.passkeys.register({claimId:B,tenant:s,site:g,linkDigest:I,challengeDigest:await ce(q),...P,ttl:J.registration}));return U(O!=="refused","store"),O!=="won"?{kind:O}:{kind:"ok",pendingId:B,shortCode:await rt(P.publicKey)}}),beginDecision:Me(async({tenant:s,site:g,operationId:b,purpose:A})=>{let $=await h(s,g),v=await E(s,g,b,A),H=await e.policies.get(s,g),I=at(),q=await m(I,A,v),P=await f(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:s,site:g,purpose:A,digest:await ce(q),operationId:b,ttl:J.challenge}),s,g,{operationId:b});return P||{kind:"ok",nonce:I,options:{challenge:q,rpId:n,allowCredentials:[],userVerification:"required",timeout:J.challenge},change:{operationId:b,changeId:v.change_id,action:v.required_action,request:JSON.parse(v.request),digest:v.digest,created:v.created,expiresAt:v.expires_at,adminOrigin:$.admin_origin,onePersonConfirms:H?.self_confirm===1}}}),finishDecision:Me(async({tenant:s,site:g,operationId:b,purpose:A,nonce:$,credentialId:v,clientDataJSON:H,authenticatorData:I,signature:q})=>{U(Le.test($),"input");let P=await h(s,g),B=await E(s,g,b,A),O=await e.passkeys.get(s,g,v);U(O?.enabled===1,"passkey");let C=await m($,A,B),z=A==="confirm"&&B.required_action===N.testChange&&["running","completed"].includes(B.state),{signCount:D,backupState:V}=await bn({credentialId:v,clientDataJSON:H,authenticatorData:I,signature:q,challenge:C,origin:t,rpId:n,passkey:{credentialId:O.credential_id,publicKey:O.public_key,signCount:z?0:O.sign_count,backupEligible:O.backup_eligible===1}});if(z)U(await e.challenges.startedWith({tenant:s,site:g,operationId:b,challengeDigest:await ce(C),credentialId:v}),"store");else{A==="confirm"&&await e.operations.completeLeftTest({tenant:s,site:g});let oe=await u(e.challenges[A]({claimId:Z(),tenant:s,site:g,operationId:b,challengeDigest:await ce(C),credentialId:v,signCount:D,backupState:V}));if(U(oe!=="refused","store"),oe!=="won")return{kind:oe}}let le="refused";return A==="confirm"&&(le=(await ln(e,{tenant:s,site:g,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:B.change_id,state:le,final:le!=="running",adminOrigin:P.admin_origin}})})}var io={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Sn=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ee=(e,t)=>Sn(io[e],{error:{kind:e,retryAfter:t}}),_n=()=>ee("unavailable"),so=16384;async function ao(e){let t=e.body?.getReader(),n=[],a=0;for(;t;){let{done:f,value:h}=await t.read();if(f)break;if(a+=h.length,a>so)return t.cancel().catch(()=>{}),null;n.push(h)}let l=new Uint8Array(a),u=0;for(let f of n)l.set(f,u),u+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(l)}var He=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(a,{flow:l,params:{tenant:u,site:f}}){if(a.method!=="POST")return ee("method_not_allowed");if(a.headers.has("authorization")||new URL(a.url).search)return ee("invalid_request");if(a.headers.get("sec-fetch-site")!=="same-origin"||a.headers.get("origin")!==l.origin)return ee("wrong_origin");if(a.headers.get("content-type")!=="application/json")return ee("unsupported_media_type");let h;try{let g=await ao(a);if(g===null)return ee("too_large");if(h=JSON.parse(g),JSON.stringify(h)!==g||Object.keys(h).sort().join()!==[...n].sort().join()||!Object.values(h).every(b=>typeof b=="string"))return ee("invalid_request")}catch{return ee("invalid_request")}let E=await l[t]({...h,tenant:u,site:f});if(E.kind!=="ok")return ee(E.kind,E.retryAfter);let{kind:m,...s}=E;return Sn(200,s)}}),Nn=Object.freeze([He("registration/begin","beginRegistration",["link"]),He("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),He("decision/begin","beginDecision",["operationId","purpose"]),He("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var co=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),dt="text/javascript; charset=utf-8",lo=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",Ft]],["/assets/pages/ui.js",[dt,Ut]],["/assets/pages/register.js",[dt,Pt]],["/assets/pages/confirm.js",[dt,Bt]]]),uo={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},de=e=>String(e).replace(/[&<>"']/g,t=>uo[t]);function Rn({title:e,module:t,data:n,main:a}){let l=Object.entries(n).map(([u,f])=>" data-"+u+'="'+de(f)+'"');return`<!doctype html>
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
`}var $n=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",vn=(e,t)=>`<dt>Tenant</dt><dd class="stored">${de(e)}</dd>
<dt>Site</dt><dd class="stored">${de(t)}</dd>`,po=(e,t,n)=>Rn({title:"Register a passkey",module:"register.js",data:{api:$n(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${de(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${vn(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),fo=(e,t,n)=>Rn({title:"Confirm a change",module:"confirm.js",data:{api:$n(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${vn(e,t)}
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
</section>`}),je="([A-Za-z0-9_-]{1,256})",ho="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",mo=new RegExp("^/changes/"+je+"/"+je+"/"+ho+"$"),go=Nn.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",je).replace("{site}",je)+"$")})),Dn=(e,t)=>new Response(t,{headers:{...co,"content-type":e}}),Tn=e=>Dn("text/html; charset=utf-8",e);function On({flow:e,ready:t=async()=>{}}){return async n=>{let a=new URL(n.url).pathname;for(let{route:f,pattern:h}of go){let E=h.exec(a);if(E){try{await t()}catch{return _n()}return await f.handle(n,{flow:e,params:{tenant:E[1],site:E[2]}})}}if(n.method!=="GET")return null;let l=lo.get(a);if(l)return Dn(...l);let u=Xt.exec(a);return u?Tn(po(e,u[1],u[2])):(u=mo.exec(a),u?Tn(fo(u[1],u[2],u[3])):null)}}var we=Object.freeze([Ee]),qe=1024,Eo=36e5,K=(e,t)=>[e,{error:{kind:t}}];async function yo(e){let t=e.body?.getReader(),n=new Uint8Array(qe),a=0;for(;t;){let{done:l,value:u}=await t.read();if(l)break;if(a+u.length>qe)return t.cancel().catch(()=>{}),null;n.set(u,a),a+=u.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,a))}async function xn(e,t){if(new URL(e.url).search)return K(400,"invalid_query");let n;try{n=await yo(e)}catch{return K(400,"invalid_request")}return n===null?K(413,"too_large"):t.includes(n)?null:K(400,"invalid_request")}async function bo(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),a=>a.toString(16).padStart(2,"0")).join("")}async function In(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var lt=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function Cn(e,{tenant:t,site:n,caller:a,request:l}){if(l.headers.get("content-type")!=="application/json")return K(415,"unsupported_media_type");let u=await xn(l,we);if(u)return u;let f=l.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return K(400,"invalid_idempotency_key");let h=await e.enrollments.get(t,n),E=await e.policies.get(t,n),m=await In(e,e.operations.submit({claimId:Z(),tenant:t,site:n,key:f,request:we[0],action:N.testChange,requesterDigest:a.digest,ttl:Eo,changeId:await bo(a.principal,f),enrollmentRevision:h?.revision??1,policyRevision:E?.revision??1}));if(m.kind==="won")return[201,{operationId:m.claimId,state:"queued"}];if(m.kind==="existing")return[200,{operationId:m.operation.id,state:m.operation.state}];if(m.kind==="limited")return[...K(429,"limited"),{"retry-after":String(Math.ceil(m.retryAfter/1e3))}];let s={conflict:409,refused:409,unsupported:409}[m.kind];return s?K(s,m.kind):K(503,"store_unavailable")}async function Ln(e,{tenant:t,site:n,id:a,caller:l,request:u}){let f=await xn(u,[""]);if(f)return f;let h=await e.operations.get(t,n,a);if(!lt(h,l))return K(404,"not_found");let E=[200,{operationId:a,state:"cancelled"}];if(h.state==="cancelled")return E;let{kind:m}=await In(e,e.operations.cancel({claimId:Z(),tenant:t,site:n,operationId:a,requesterDigest:l.digest}));return m==="won"?E:m==="refused"?K(409,"refused"):K(503,"store_unavailable")}var Wn=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead}],wo={operationId:{type:"string"},state:{type:"string"}},Mn={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+qe+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},ut=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:wo}}}}),Ao=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+we.join(" or "),enum:we.map(e=>JSON.parse(e))}}}},responses:{...Mn,200:ut("The operation of an earlier request with this key"),201:ut("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Mn,200:ut("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function ko({writes:e=!1}={}){let t={};for(let n of Wn){let a=[...n.path.matchAll(/\{(\w+)\}/g)].map(l=>({name:l[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&a.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:a,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:a,...l}of e?Ao:[]){let u=[...n.matchAll(/\{(\w+)\}/g)].map(f=>({name:f[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...u,...a],security:[{bearer:[]}],...l}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function Hn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?ye(JSON.parse(e.result)):null),n}function M(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function jn({auth:e,operations:t,siteStatus:n,writeStore:a,origin:l,ready:u=async()=>{}}){let f=a&&l?.rpId?On({flow:kn({store:a,origin:l.origin,rpId:l.rpId}),ready:u}):void 0,h=async(s,g,b,A)=>{let $=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(s.headers.get("authorization")??"")?.[1];return jt(e,$,{tenant:g,site:b,action:A})},E=async(...s)=>{try{await u()}catch{return{allowed:!1,kind:"store_unavailable"}}return h(...s)},m=({kind:s})=>M({unauthenticated:401,forbidden:403,store_unavailable:503}[s]??503,{error:{kind:s}});return async s=>{let g=await f?.(s);if(g)return g;let b=new URL(s.url).pathname;if(s.method==="GET"&&b==="/api/v1/health")return M(200,{version:"1",status:"ok"});if(s.method==="GET"&&b==="/api/v1/openapi.json")return M(200,ko({writes:!!a}));let A=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(b);if(s.method==="GET"&&A){let[,O,C]=A,z=Wn.find(V=>V.path.endsWith("/status")),D=await E(s,O,C,z.action);if(!D.allowed)return m(D);if(new URL(s.url).search||s.body)return M(400,{error:{kind:"invalid_query"}});if(!n)return M(503,{error:{kind:"unavailable"}});try{let V=await n(O,C,{signal:s.signal,principal:D.principal,digest:D.digest});return V.kind==="not_found"?M(404,{error:{kind:"not_found"}}):V.kind!=="status"?M(503,{error:{kind:V.kind}}):M(200,V)}catch{return M(503,{error:{kind:"unavailable"}})}}let $=a&&s.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(b);if($){let[,O,C,z]=$,D=await E(s,O,C,N.testChange);if(!D.allowed)return m(D);try{return M(...await(z?Ln:Cn)(a,{tenant:O,site:C,id:z,caller:D,request:s}))}catch{return M(503,{error:{kind:"store_unavailable"}})}}let v=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(b);if(s.method!=="GET"||!v)return M(404,{error:{kind:"not_found"}});let[,H,I,q]=v,P=await E(s,H,I,N.operationsRead),B=a&&q&&P.kind==="forbidden"?await h(s,H,I,N.testChange):P;if(!B.allowed)return m(B);try{if(q){let D=await t.get(H,I,q);return D&&(P.allowed||lt(D,B))?M(200,Hn(D,!0)):M(404,{error:{kind:"not_found"}})}let O=new URL(s.url).searchParams,C=O.get("limit");if([...O.keys()].some(D=>!["limit","cursor"].includes(D))||C!==null&&!/^[0-9]{1,3}$/.test(C))return M(400,{error:{kind:"invalid_query"}});let z;try{z=await t.historyPage(H,I,{limit:C===null?50:Number(C),cursor:O.get("cursor")})}catch(D){if(["Invalid limit","Invalid cursor"].includes(D.message))return M(400,{error:{kind:"invalid_query"}});throw D}return M(200,{operations:z.operations.map(D=>Hn(D)),nextCursor:z.nextCursor})}catch{return M(503,{error:{kind:"store_unavailable"}})}}}function qn(e,{share:t=!0}={}){let n=new Map;return async(a,l,{signal:u,principal:f,digest:h}={})=>{let E=JSON.stringify([a,l]);if(u?.aborted)return{kind:"unknown"};let m=n.get(E);if(!m){let b=[...n.values()].filter(A=>A.tenant===a).length;if(n.size>=4||b>=2)return{kind:"busy"};m=Object.assign(new Set,{tenant:a}),n.set(E,m)}if(m.size>=32||[...m].some(b=>b.controller.signal.aborted))return{kind:"busy"};let s=t?m.values().next().value:void 0;if(!s){let b=new AbortController,A=Promise.resolve().then(()=>e(a,l,{signal:b.signal,principal:f,digest:h})).finally(()=>{m.delete(s),m.size===0&&n.delete(E)});s={controller:b,promise:A,callers:0},m.add(s)}s.callers++;let g;try{if(!u)return await s.promise;let b=new Promise(A=>{g=()=>A({kind:"unknown"}),u.addEventListener("abort",g,{once:!0}),u.aborted&&g()});return await Promise.race([s.promise,b])}finally{g&&u.removeEventListener("abort",g),s.callers--,s.callers===0&&u?.aborted&&s.controller.abort()}}}var So=["completed","failed","refused","partial"],_o=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function Fn(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==So[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!_o.includes(n.error?.kind)))return{kind:"unknown"};let a={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(a.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:a}}var No=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function Un({auth:e,operations:t,executor:n,revision:a,writeStore:l,origin:u,ready:f}={}){let h=No(a)&&typeof n?.status=="function"?qn(async(m,s,{signal:g,principal:b,digest:A})=>{let $=await n.status({tenant:m,site:s,principal:b,digest:A,command:"site status",revision:a},{signal:g});return Fn($,s)},{share:!1}):void 0;return jn({auth:e,operations:t,siteStatus:h&&((m,s,g)=>h(m,s,{...g,signal:AbortSignal.any([g.signal,AbortSignal.timeout(12e3)])})),writeStore:l,origin:u,ready:f})}var To="private, no-store, no-cache, max-age=0",Ro={"cache-control":To,"cdn-cache-control":"no-store","surrogate-control":"no-store"},$o={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},vo="max-age=31536000",Fe="PF_MANAGEMENT_WRITES",pt="test-change",Ae=e=>e===pt,Pn=(e,t)=>!e||Ae(t)?e:Vt(e),Do=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function Ue(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Do.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function Bn(e,t=!1){let n=new Headers(e.headers);for(let[a,l]of Object.entries(Ro))n.set(a,l);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",vo);for(let[a,l]of Object.entries($o))n.has(a)||n.set(a,l);return new Response(e.body,{status:e.status,headers:n})}function he(e,t,n){return Bn(Response.json({error:{kind:t}},{status:e}),n)}function zn({origin:e,handler:t,accepts:n=()=>!0}){let a=e?.origin.startsWith("http:");return async l=>{if(!e)return he(503,"origin_not_configured");let u=null;try{u=new URL(l.url).origin}catch{}if(u!==e.origin||!n(l))return he(421,"wrong_origin",a);try{return Bn(await t(l),a)}catch{return he(503,"unavailable",a)}}}function Xn(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function Gn(e,t){return e&&t?Xn(t(e)):{}}var Oo="self-checked";function Jn({ready:e,...t}){return e===Oo?t:Xn({...t,ready:e})}var Pe="PF_MANAGEMENT_STORE_ID",Be="PF_MANAGEMENT_GENERATION";var Kn=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var Vn=e=>Kn(e)||e.some(t=>/^BUNNY[A-Z0-9_]*KEY$/i.test(t)),Yn="PF_MANAGEMENT_DB_URL",Zn="PF_MANAGEMENT_DB_TOKEN";function xo({origin:e,driver:t,createStore:n,writes:a,environmentNames:l,...u}={}){if(!Array.isArray(l))return()=>Promise.resolve(he(503,"environment_unreadable"));if(Vn(l))return()=>Promise.resolve(he(503,"forbidden_credential"));if(u.auth&&(t||n))throw new TypeError("two_stores");let f={...Jn(u),...Gn(Pn(t,a),n)},h=Ue(e);return zn({origin:h,handler:Un({...f,origin:h,writeStore:Ae(a)?f:void 0})})}function Qn(e,t){return e.net.http.serve(xo(t))}var Io=!0,tr=e=>et(Ho(e),Io),Co=15e3,ze=e=>({type:"ok",step:e}),Lo=e=>e===null?{type:"null"}:typeof e=="string"?{type:"text",value:e}:{type:"integer",value:String(e)};function Mo(e){if(e?.type==="null")return null;if(e?.type==="text"&&typeof e.value=="string")return e.value;let t=e?.type==="integer"?Number(e.value):NaN;if(!Number.isSafeInteger(t))throw new Error("Invalid SQL value");return t}function er(e){if(!Array.isArray(e?.cols)||!Array.isArray(e.rows)||!Number.isSafeInteger(e.affected_row_count))throw new Error("Invalid SQL result");return{rows:e.rows.map(t=>Object.fromEntries(e.cols.map((n,a)=>[n.name,Mo(t[a])]))),changes:e.cols.length?0:e.affected_row_count}}function Ho({endpoint:e,token:t,fetcher:n=fetch,timeout:a=Co}){let l=new URL(e);if(l.protocol!=="https:"||l.port||l.username||l.password||l.search||l.hash||l.pathname!=="/v2/pipeline"||!/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(l.hostname)||!t)throw new Error("Invalid Bunny database configuration");async function u(f,h,E){let m=[{stmt:{sql:f}}];for(let{sql:H,params:I}of h)m.push({condition:ze(m.length-1),stmt:{sql:H,args:I.map(Lo)}});let s=m.length;m.push({condition:ze(s-1),stmt:{sql:E}}),E==="COMMIT"&&m.push({condition:{type:"and",conds:[ze(0),{type:"not",cond:ze(s)}]},stmt:{sql:"ROLLBACK"}});let g=await n(l,{method:"POST",redirect:"error",signal:AbortSignal.timeout(a),headers:{authorization:"Bearer "+t,"content-type":"application/json"},body:JSON.stringify({baton:null,requests:[{type:"batch",batch:{steps:m}},{type:"close"}]})});if(g.status===401||g.status===403)throw new W("unavailable");if(!g.ok)throw new Error("Database unavailable");let b=await g.json(),A=b.results?.[0]?.type==="ok"&&b.results[0].response?.type==="batch"?b.results[0].response.result:null,{step_results:$,step_errors:v}=A??{};if($?.length!==m.length||v?.length!==m.length)throw new Error("Invalid SQL result");return{results:$,errors:v,last:s}}return{work:ie.testChange,async atomic(f){if(!Array.isArray(f)||!f.length)throw new W("unavailable");f.forEach($e);try{let{results:h,errors:E,last:m}=await u("BEGIN IMMEDIATE",f,"COMMIT");if(h[m])return h.slice(1,m).map(er);if(E[m])throw new Error("Commit failed");let s=E.find(Boolean);throw s?new W(Yt("constraint "+s.message),{cause:s}):new Error("Invalid SQL result")}catch(h){throw h instanceof W?h:new W("unknown",{cause:h})}},async read(f){$e(f);try{let{results:h,last:E}=await u("BEGIN",[f],"ROLLBACK");if(!h[1]||!h[E])throw new Error("Read failed");return{rows:er(h[1]).rows,changes:0}}catch(h){throw h instanceof W?h:new W("unavailable",{cause:h})}}}}var ft=2,Wo="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",jo=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),qo=`SELECT type, name, tbl_name, trim(replace(replace(replace(${jo}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Fo(e){let{rows:t}=await e.read({sql:qo+" ORDER BY type, name",params:[]});if(!t.length)throw new W("unavailable");let n=t.map(l=>[l.type,l.name,l.tbl_name,l.sql]),a=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(a),l=>l.toString(16).padStart(2,"0")).join("")}async function nr(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function rr(e){if(await Fo(e)!==Wo)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+ft)}async function Uo(e){if(await nr(e)!==ft)throw new Error("unsupported_schema");await rr(e)}async function Po(e,{storeId:t,generation:n}){if(!await dn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function or({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let a;try{a=ot(n,{storeId:e,generation:Number(t)})}catch{return{}}let l,u,f=async()=>{await(l??=Uo(n).catch(s=>{throw l=void 0,s})),await Po(n,{storeId:e,generation:Number(t)})},h=()=>u=f().catch(s=>{throw u=void 0,s}),E=()=>u??h(),m=(s,g)=>typeof s[g]!="function"?Object.fromEntries(Object.keys(s[g]).map(b=>[b,m(s[g],b)])):async(...b)=>(await E(),s[g](...b));return{...Object.fromEntries(Object.keys(a).map(s=>[s,m(a,s)])),ready:h}}}function ir(e,{fetcher:t}={}){let n;try{let a=new URL(e(Yn)).hostname.toLowerCase();n=tr({endpoint:`https://${a}/v2/pipeline`,token:e(Zn),fetcher:t})}catch{}return{driver:n,createStore:or({storeId:e(Pe),generation:e(Be)})}}var sr=null;try{sr=Object.keys(Deno.env.toObject())}catch{}var ht=e=>{try{return Deno.env.get(e)}catch{return}};Qn(Qe,{origin:ht("PF_MANAGEMENT_ORIGIN"),writes:ht(Fe),environmentNames:sr,...ir(ht)});
