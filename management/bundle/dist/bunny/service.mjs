var yr=Object.defineProperty;var br=(e,t)=>{for(var n in t)yr(e,n,{get:t[n],enumerable:!0})};var Qe={};br(Qe,{net:()=>Tt});var wr=Object.defineProperty,pe=(e,t)=>{for(var n in t)wr(e,n,{get:t[n],enumerable:!0})},Tt={};pe(Tt,{http:()=>Ct,ip:()=>vt,socketAddr:()=>$t,tcp:()=>Rt});var Rt={};pe(Rt,{bind:()=>Ze,isTcpListener:()=>Ve,toString:()=>Tr,unstable_local_addr:()=>It,unstable_new:()=>Ye});var _t=e=>(e=e.toLowerCase(),e.includes("ios")?"iOS":e==="android"?"Android":e==="darwin"?"MacOS":e==="win32"?"Windows":e==="freebsd"?"FreeBSD":e==="openbsd"?"OpenBSD":e==="linux"?"Linux":e?`Other:${e}`:"Unknown"),Ke=()=>{if(typeof Bunny<"u")return{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"bunny",runtime_version:"unknown"};if(typeof Deno<"u"&&Deno.build!=null)return{_tag:"_Platform",version:"0.13.0",name:_t(Deno.build.os),runtime:"deno",runtime_version:typeof Deno.version=="string"?Deno.version:Deno.version?.deno??"unknown"};let e=globalThis.process;return Object.prototype.toString.call(typeof e<"u"?e:0)==="[object process]"?{_tag:"_Platform",version:"0.13.0",name:_t(e.platform),runtime:"node",runtime_version:e.version}:{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"unknown",runtime_version:"unknown"}},$t={};pe($t,{InvalidAddr:()=>Nr,isV4:()=>xt,v4:()=>ne});var ne={};pe(ne,{ip:()=>kr,port:()=>Ar,tryFromString:()=>Sr});var vt={};pe(vt,{toString:()=>Dt,tryParseFromString:()=>Ot});function Dt(e){return`${e[0]}.${e[1]}.${e[2]}.${e[3]}`}function Ot(e){let t=e.split(".").map(Number);return t.length!==4||t.some(n=>isNaN(n)||n<0||n>255)?new SyntaxError("Invalid IP address"):[t[0],t[1],t[2],t[3]]}function Ar(e){return e.port}function kr(e){return e.ip}function Sr(e){let t=e.split(":");if(t.length!==2)return new SyntaxError("Invalid SocketAddrV4 address");let n=Ot(t[0]);if(n instanceof SyntaxError)return n;let s=Number(t[1]);return isNaN(s)||s<0||s>65535?new SyntaxError("Invalid Port"):{_tag:"SocketAddrV4",port:s,ip:n}}function xt(e){return e._tag==="SocketAddrV4"}var _r=Symbol("invalidAddr"),Nr=class extends Error{_guard=_r;constructor(e){super(e),this.name="InvalidAddr"}toString(){return`${this.name}: ${this.message}`}};function Ve(e){return e instanceof Object&&e._tag==="TcpListener"}function It(e){return e.addr}function Tr(e){switch(e.addr._tag){case"SocketAddrV4":return`${ne.ip(e.addr).join(".")}:${ne.port(e.addr)}`;case"NoAddr":return"No addr associated to this listener. You should be running in a controlled environment."}}function Ye(){switch(Ke().runtime){case"bunny":return{_tag:"TcpListener",addr:{_tag:"NoAddr"}};default:return{_tag:"TcpListener",addr:{_tag:"SocketAddrV4",port:8080,ip:[127,0,0,1]}}}}function Ze(e){return{_tag:"TcpListener",addr:e}}var Ct={};pe(Ct,{internal_buildPullZoneHandler:()=>Lt,serve:()=>Ht,servePullZone:()=>$r});var Rr={get:()=>{}},Xo=new Proxy({},Rr);function Te(e){return e instanceof Response}function Nt(e){return e instanceof Request}function Lt(e,t,n="node"){let s=async(c,u)=>{let f={status:c.status,statusText:c.statusText,headers:u};if(n==="node"&&u.get("content-type")==="text/html"&&c.body!==null){let h=await c.text();return u.delete("content-encoding"),new Response(h,f)}return new Response(c.body,f)};return async c=>{let u=new URL(c.url),f=new URL(e);u.protocol=f.protocol,u.hostname=f.hostname,u.port=f.port;let h=new Request(u,c);for(let b of t.onClientRequest){let w=await b({request:h});if(Te(w))return w;Nt(w)&&(h=w)}let g,y=!1;for(let b of t.onOriginRequest){let w=await b({request:h});if(Te(w)){g=w,y=!0;break}Nt(w)&&(h=w)}g===void 0&&(g=await fetch(h));let a=new Headers;for(let[b,w]of g.headers.entries())a.set(b,w);let m=await s(g,a);if(!y)for(let b of t.onOriginResponse){let w=await b({request:h,response:m});Te(w)&&(m=w)}for(let b of t.onClientResponse){let w=await b({request:h,response:m});Te(w)&&(m=w)}return m}}function Mt(e){if(typeof e=="object"&&e!==null){let t=e.port;return t!==void 0&&typeof t=="number"&&e.hostname!==void 0}return!1}function Ht(e,t){let n,s;if(Mt(e)){let u=ne.tryFromString(`${e.hostname}:${e.port}`);if(u instanceof Error)throw u;s=Ze(u),n=t}else Ve(e)?(n=t,s=e):(n=e,s=Ye());if(n===void 0)throw new Error("An issue happened.");switch(Ke().runtime){case"bunny":return Bunny.v1.serve(n),{};case"node":return(void 0)(s,n);case"deno":{let u=It(s);if(!xt(u))throw new Error("An issue happened with the addr.");let f=ne.port(u),h=Dt(ne.ip(u));return Deno.serve({port:f,hostname:h},n),{}}case"unknown":return{}}}function $r(e,t){let n,s={url:"https://bunny.net"};if(t&&(s=t),Mt(e)){let a=ne.tryFromString(`${e.hostname}:${e.port}`);if(a instanceof Error)throw a;n=Ze(a)}else Ve(e)?n=e:(e&&(s=e),n=Ye());let c=[],u=[],f=[],h=[],g=Ke();switch(g.runtime){case"bunny":{Bunny.v1.registerMiddlewares({onOriginRequest:c,onOriginResponse:u,onClientRequest:f,onClientResponse:h});break}default:{let a=Lt(s.url,{onClientRequest:f,onOriginRequest:c,onOriginResponse:u,onClientResponse:h},g.runtime==="node"?"node":"deno");Ht(n,a)}}let y={};return y.onOriginResponse=a=>(u.push(a),y),y.onOriginRequest=a=>(c.push(a),y),y.onClientResponse=a=>(h.push(a),y),y.onClientRequest=a=>(f.push(a),y),y}var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),Re=Object.freeze([N.packagesWrite,N.testChange]),ge=Object.freeze([N.write,N.restore,N.remove,N.deleteData]),Ee=JSON.stringify({command:"test-change"}),vr=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData]]);function Wt(e){try{return vr.get(JSON.parse(e)?.command)??null}catch{return null}}var Dr=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function ye(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Dr.has(e.error?.kind)?e.error.kind:"execution"}),t}async function jt(e,t,n,s){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let c=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),u=Array.from(new Uint8Array(c),f=>f.toString(16).padStart(2,"0")).join("");return await qt(e,u,n,s)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function qt(e,t,{tenant:n,site:s,action:c},u){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(u??Date.now()))return{allowed:!1,kind:"unauthenticated"};let h=g=>typeof g=="string"&&g.length>0;return!h(f.tenant)||!h(f.principal)||!Array.isArray(f.grants)||f.grants.some(g=>!g||typeof g!="object"||!h(g.action)||!(g.site===null||h(g.site)))?{allowed:!1,kind:"store_unavailable"}:!h(n)||f.tenant!==n||!h(c)||!(s===null||h(s))||!f.grants.some(g=>g.action===c&&g.site===s)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}var Ft=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`;var zt="([A-Za-z0-9_-]{1,256})";var Xt=new RegExp("^/passkeys/register/"+zt+"/"+zt+"$");function Gt(e,t,{limit:n=50,cursor:s=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let c=null;if(s!==null){if(typeof s!="string"||s.length>256||!/^[A-Za-z0-9_-]+$/.test(s))throw new Error("Invalid cursor");try{c=JSON.parse(atob(s.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(c)||c.length!==2||!Number.isSafeInteger(c[0])||typeof c[1]!="string"||!/^[a-f0-9-]{36}$/.test(c[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(c?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...c?[c[0],c[0],c[1]]:[],n+1],page(u){let f=u.slice(0,n),h=f.at(-1);return{operations:f,nextCursor:u.length<=n?null:btoa(JSON.stringify([h.created,h.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function Jt(e,t=""){return{async lookup(n){let s=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(s.length!==1)return null;let c=s[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(c,f)))throw new Error("Invalid token row");let u=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[c.tenant,c.principal]);return{tenant:c.tenant,principal:c.principal,expiresAt:c.expires_at,revokedAt:c.revoked_at,grants:u}}}}var ie=Object.freeze({any:"any",testChange:"test-change"}),W=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function $e(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new W("unavailable",{cause:new Error("Invalid statement")});return e}var Kt=new WeakSet;function l(e,...t){let n=e[0],s=[];t.forEach((u,f)=>{if(u!==null&&typeof u=="object"){if(!Kt.has(u))throw new Error("Invalid SQL value");n+=u.sql,s.push(...u.params)}else n+="?",s.push(u);n+=e[f+1]});let c=Object.freeze({sql:n,params:Object.freeze(s)});return Kt.add(c),c}var T=l`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,Or=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function xr(e){let t=$e(e).sql.replace(Or," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new W("unavailable",{cause:new Error("This statement is not a read")});return e}function et(e,t){return Object.freeze({work:e.work,read:async n=>e.read(xr(n)),atomic:async n=>{if(t!==!0)throw new W("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var Vt=e=>et(e,!1),Yt=e=>/constraint/i.test(e)?"unavailable":"unknown";var J=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Ir=5,Cr=20,Lr=60,Mr=5,Hr=15,Zt=36e5,Wr=10,jr=864e5,qr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),sn=Object.values(N),Fr=[N.operationsRead,N.siteRead,N.preflight,N.approve],Ur=sn.filter(e=>!Fr.includes(e)),Pr=["completed","refused","failed","partial"],Br={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:qr,action:e=>sn.includes(e),writeAction:e=>Ur.includes(e),outcome:e=>Pr.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function k(e,t){for(let[n,s]of Object.entries(t))if(!Br[s](e?.[n]))throw new Error("Invalid store input: "+n)}function fe(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return l`${T} + ${e}`}async function Ie(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function rt(e){return(await Ie(e)).slice(0,16).match(/.{4}/g).join("-")}var an=e=>Ie(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),zr=(e,t)=>Ie(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),Xr=Object.freeze({count:0,last:null,full:null});async function Gr({count:e,last:t,full:n},s){return s.previous!==t?{reason:"previous"}:s.digest!==await an(s)?{reason:"digest"}:{count:e+1,last:s.digest,full:await zr(n,s)}}var nt=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),cn=e=>l([`(${e.map(t=>`'${t}'`).join(", ")})`]),xe=l`(SELECT event FROM audit WHERE event IN ${cn(Object.keys(nt))} ORDER BY seq DESC LIMIT 1)`,Qt=l`COALESCE(${xe}, 'none') NOT IN ${cn(Object.keys(nt).filter(e=>nt[e]))}`,en=l`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,tn=e=>({optional:l`UPDATE tokens SET revoked_at = ${T} WHERE revoked_at IS NULL AND ${e}`}),ve=e=>l`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,Z=()=>crypto.randomUUID(),Y=(...e)=>e.reduce((t,n)=>l`${t} AND ${n}`),be=({token:e,tenant:t,principal:n,site:s,action:c})=>l`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${T} AND g.site = ${s} AND g.action = ${c})`,nn=e=>l`(SELECT principal FROM tokens WHERE digest = ${e})`,tt=be({token:l`o.requester_token`,tenant:l`o.tenant`,principal:l`o.principal`,site:l`o.site`,action:l`o.required_action`}),Jr=l`(${Re[0]}, ${Re[1]})`,rn=l`o.required_action IN (${ge[0]}, ${ge[1]},
  ${ge[2]}, ${ge[3]})`,Kr=l`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,De=l`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Jr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Oe=l`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${T}`,on=l`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function dn(e,{storeId:t,generation:n}){let s=await ot(e,{storeId:t,generation:n}).writers.get();return s?.store_id===t&&s.generation===n}function Vr(e,{storeId:t,generation:n}){k({storeId:t,generation:n},{storeId:"id",generation:"positive"});let s=l`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:c}=e,u=(i,o)=>c===ie.any||c===ie.testChange&&i===N.testChange&&o===Ee,f=c===ie.any?l`1 = 1`:c===ie.testChange?l`o.required_action = ${N.testChange} AND o.request = ${Ee}`:l`1 = 0`,h=async i=>(await e.read(i)).rows,g=async i=>(await h(i))[0]??null;async function y({claimId:i,event:o,tenant:r=null,site:d=null,subject:p,actor:E},A,S,R){k({claimId:i},{claimId:"uuid"}),typeof E=="string"?(k({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let x=await an({claim_id:i,event:o,tenant:r,site:d,subject:p,actor:E}),j=l`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${i})`,L=[l`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${i}, ${r}, ${d}, ${o}, ${p}, ${E}, ${T}, ${x},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${R} AND ${A}`,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${j}`];for(let F of S(j,i)){if(F.optional){L.push(F.optional);continue}L.push(F,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${j}`)}let Q;try{Q=await e.atomic(L)}catch(F){if(!(F instanceof W)||F.kind!=="unavailable")return{kind:"unknown",claimId:i};try{return{kind:(await g(l`SELECT digest FROM audit WHERE claim_id = ${i}`))?.digest===x?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:i}}}let X=Array.isArray(Q)&&Q.length===L.length?Q[0]?.changes:null;return X===1?{kind:"won",claimId:i}:X===0?{kind:"refused"}:{kind:"unknown",claimId:i}}async function a(i,o,r,d=s){let p=await y(i,o,r,d);return p.kind==="stored"?{kind:"unknown",claimId:i.claimId}:p}let m={tenant:"id",site:"id"},b=(i,o,r,d)=>l`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${i} AND o.site = ${o} AND ${d})`,w={add({claimId:i,actor:o,tenant:r}){return k({actor:o,tenant:r},{actor:"id",tenant:"id"}),a({claimId:i,event:"tenant.add",tenant:r,subject:r,actor:o},l`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,d=>[l`INSERT INTO tenants (id) SELECT ${r} WHERE ${d}`])},list:()=>h(l`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${T}) AS tokens
      FROM tenants t ORDER BY t.id`)},$=i=>l`EXISTS (SELECT 1 FROM tenants WHERE id = ${i})`,v={add({claimId:i,actor:o,tenant:r,principal:d}){return k({actor:o,tenant:r,principal:d},{actor:"id",tenant:"id",principal:"id"}),a({claimId:i,event:"principal.add",tenant:r,subject:d,actor:o},l`${$(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${d})`,p=>[l`INSERT INTO principals (tenant, id) SELECT ${r}, ${d} WHERE ${p}`])}},H={add({claimId:i,actor:o,tenant:r,site:d}){return k({actor:o,tenant:r,site:d},{actor:"id",...m}),a({claimId:i,event:"site.add",tenant:r,site:d,subject:d,actor:o},l`${$(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${d})`,p=>[l`INSERT INTO sites (tenant, id) SELECT ${r}, ${d} WHERE ${p}`])},list:i=>h(l`SELECT tenant, id FROM sites WHERE tenant = ${i} ORDER BY id`)},I={issue({claimId:i,actor:o,tenant:r,principal:d,digest:p,ttl:E}){k({actor:o,tenant:r,principal:d,digest:p},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let A=fe(E,J.token);return a({claimId:i,event:"token.issue",tenant:r,subject:p,actor:o},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${d})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${p})`,S=>[l`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${p}, ${r}, ${d}, ${A} WHERE ${S}`])},revoke({claimId:i,actor:o,tenant:r,digest:d}){return k({actor:o,tenant:r,digest:d},{actor:"id",tenant:"id",digest:"digest"}),a({claimId:i,event:"token.revoke",tenant:r,subject:d,actor:o},l`EXISTS (SELECT 1 FROM tokens WHERE digest = ${d} AND tenant = ${r} AND revoked_at IS NULL)`,p=>[l`UPDATE tokens SET revoked_at = ${T} WHERE digest = ${d} AND ${p}`])},list:i=>h(l`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${i} ORDER BY t.principal, t.digest`)};function q({actor:i,tenant:o,principal:r,site:d,action:p}){return k({actor:i,tenant:o,principal:r,action:p},{actor:"id",tenant:"id",principal:"id",action:"action"}),d!==null&&k({site:d},{site:"id"}),{subject:JSON.stringify([r,d,p]),match:l`tenant = ${o} AND principal = ${r} AND site IS ${d} AND action = ${p}`}}let P={list:(i,o)=>h(l`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${i} AND site IS ${o} ORDER BY principal, action`),add(i){let{claimId:o,actor:r,tenant:d,principal:p,site:E,action:A}=i,{subject:S,match:R}=q(i);return a({claimId:o,event:"grant.add",tenant:d,site:E,subject:S,actor:r},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${d} AND id = ${p})
          AND (${E} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${d} AND id = ${E}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${R})`,x=>[l`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${d}, ${p}, ${E}, ${A} WHERE ${x}`])},remove(i){let{claimId:o,actor:r,tenant:d,site:p}=i,{subject:E,match:A}=q(i);return a({claimId:o,event:"grant.remove",tenant:d,site:p,subject:E,actor:r},l`EXISTS (SELECT 1 FROM grants WHERE ${A})`,S=>[l`DELETE FROM grants WHERE ${A} AND ${S}`])}},B={get:(i,o)=>g(l`SELECT * FROM enrollments WHERE tenant = ${i} AND site = ${o}`),set({claimId:i,actor:o,tenant:r,site:d,adminOrigin:p,state:E,expectedRevision:A,resume:S=!1}){if(k({actor:o,tenant:r,site:d,adminOrigin:p,expectedRevision:A},{actor:"id",...m,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||S&&E!=="active")throw new Error("Invalid store input: state");return a({claimId:i,event:"enrollment."+(S?"resumed":E),tenant:r,site:d,subject:p,actor:o},Y(l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${d})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${d}), 0) = ${A}`,...S?[l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${d}
            AND state = 'suspended' AND admin_origin = ${p})`]:[]),R=>[l`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${d}, ${p}, 1, ${E} WHERE ${R}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},O={get:(i,o)=>g(l`SELECT * FROM policies WHERE tenant = ${i} AND site = ${o}`),set({claimId:i,actor:o,tenant:r,site:d,selfConfirm:p,expectedRevision:E}){return k({actor:o,tenant:r,site:d,selfConfirm:p,expectedRevision:E},{actor:"id",...m,selfConfirm:"flag",expectedRevision:"count"}),a({claimId:i,event:"policy.set",tenant:r,site:d,subject:"self_confirm="+p,actor:o},l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${d})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${d}), 0) = ${E}`,A=>[l`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${d}, 1, ${Number(p)} WHERE ${A}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},C={get:(i,o,r)=>g(l`SELECT * FROM operations WHERE tenant = ${i} AND site = ${o} AND id = ${r}`),async historyPage(i,o,r){let d=Gt(i,o,r);return d.page(await h(d))},async submit({claimId:i,tenant:o,site:r,key:d,request:p,action:E,requesterDigest:A,ttl:S,changeId:R=null,enrollmentRevision:x=null,policyRevision:j=null}){k({tenant:o,site:r,key:d,request:p,action:E,requesterDigest:A},{...m,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let L=Re.includes(E);if(Wt(p)!==(L?null:E))throw new Error("Invalid store input: action");if(L)k({changeId:R,enrollmentRevision:x,policyRevision:j},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(R!==null||x!==null||j!==null)throw new Error("Invalid store input: changeId");let Q=fe(S,J.operation);if(!u(E,p))return{kind:"unsupported"};let X=await Ie(JSON.stringify([r,p])),F=nn(A),te=be({token:A,tenant:o,principal:F,site:r,action:E}),Ge=[te,l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${o} AND principal = ${F} AND key = ${d})`];L&&Ge.push(l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${o} AND site = ${r} AND change_id = ${R})`,l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${o} AND site = ${r}
            AND state = 'active' AND revision = ${x})`,l`EXISTS (SELECT 1 FROM policies WHERE tenant = ${o} AND site = ${r} AND revision = ${j})`);let yt=l`tenant = ${o} AND state = 'queued' AND expires_at > ${T}`,bt=l`tenant = ${o} AND created > ${T} - ${Zt}`,wt=l`principal = ${F}`,At=l`expires_at - ${T}`,kt=l`created + ${Zt} - ${T}`,St=[[yt,At,Cr],[bt,kt,Lr],[Y(yt,wt),At,Mr],[Y(bt,wt),kt,Hr]],fr=Y(...St.map(([G,,_e])=>l`(SELECT count(*) FROM operations WHERE ${G}) < ${_e}`)),[hr,mr,gr,Er]=St.map(([G,_e,Ne])=>l`coalesce((SELECT ${_e} FROM operations WHERE ${G} ORDER BY 1 DESC LIMIT 1 OFFSET ${Ne-1}), 0)`);await C.completeLeftTest({tenant:o,site:r});let ue=await y({claimId:i,event:"operation.submit",tenant:o,site:r,subject:i,actor:{kind:"token",name:A}},Y(...Ge,fr),G=>[l`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${i}, ${o}, ${F}, ${r}, ${d}, ${X}, 'queued', ${T}, ${T},
          ${p}, ${E}, ${A}, ${Q}, ${R}, ${x}, ${j}
        WHERE ${G}`],s);if(!["refused","stored"].includes(ue.kind))return ue;let Je=ue.kind==="stored"?{kind:"unknown",claimId:i}:ue;try{let G=await g(l`SELECT * FROM operations WHERE tenant = ${o} AND principal = ${F}
          AND key = ${d} AND ${te}`);if(!G){let Ne=ue.kind==="refused"&&await g(l`SELECT max(${hr}, ${mr}, ${gr}, ${Er}) AS wait WHERE ${Y(...Ge)}`);return Ne?.wait>0?{kind:"limited",retryAfter:Ne.wait}:Je}return G.digest===X&&G.required_action===E&&G.requester_token===A&&G.change_id===R?{kind:"existing",operation:G}:{kind:"conflict"}}catch{return Je===ue?{kind:"unavailable"}:Je}},cancel({claimId:i,tenant:o,site:r,operationId:d,requesterDigest:p}){k({tenant:o,site:r,operationId:d,requesterDigest:p},{...m,operationId:"uuid",requesterDigest:"digest"});let E=be({token:p,tenant:o,principal:l`o.principal`,site:r,action:l`o.required_action`});return a({claimId:i,event:"operation.cancel",tenant:o,site:r,subject:d,actor:{kind:"token",name:p}},b(o,r,d,l`o.state = 'queued' AND ${E}`),A=>[l`UPDATE operations SET state = 'cancelled', updated = ${T} WHERE id = ${d} AND ${A}`])},expire({claimId:i,actor:o,tenant:r,site:d,operationId:p}){return k({actor:o,tenant:r,site:d,operationId:p},{actor:"id",...m,operationId:"uuid"}),a({claimId:i,event:"operation.expire",tenant:r,site:d,subject:p,actor:o},b(r,d,p,l`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${T})`),E=>[l`UPDATE operations SET state = 'expired', updated = ${T} WHERE id = ${p} AND ${E}`])},claim({claimId:i,tenant:o,site:r,operationId:d,approvalId:p,configRevision:E}){k({tenant:o,site:r,operationId:d,approvalId:p,configRevision:E},{...m,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let A=be({token:l`a.approver_token`,tenant:l`a.tenant`,principal:l`a.approver`,site:l`a.site`,action:N.approve});return a({claimId:i,event:"operation.claim",tenant:o,site:r,subject:d,actor:{kind:"approval",name:p}},b(o,r,d,Y(f,rn,Oe,tt,De,on,l`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${p} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${T}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${A})`)),S=>[l`UPDATE approvals SET consumed_at = ${T}, consumed_claim = ${i}
          WHERE id = ${p} AND consumed_at IS NULL AND ${S}`,l`UPDATE operations SET state = 'running', run_claim = ${i}, updated = ${T}
          WHERE id = ${d} AND state = 'queued' AND ${S}`])},finish({claimId:i,actor:o,tenant:r,site:d,operationId:p,runClaimId:E,state:A,result:S}){return k({actor:o,tenant:r,site:d,operationId:p,runClaimId:E},{actor:"id",...m,operationId:"uuid",runClaimId:"uuid"}),A!=="unknown"&&k({state:A},{state:"outcome"}),a({claimId:i,event:"operation."+A,tenant:r,site:d,subject:p,actor:o},b(r,d,p,l`o.state = 'running' AND o.run_claim = ${E}`),R=>[l`UPDATE operations SET state = ${A}, result = ${JSON.stringify(ye(S))}, updated = ${T}
          WHERE id = ${p} AND state = 'running' AND ${R}`])},completeTest({claimId:i,tenant:o,site:r,operationId:d,runClaimId:p}){return k({tenant:o,site:r,operationId:d,runClaimId:p},{...m,operationId:"uuid",runClaimId:"uuid"}),a({claimId:i,event:"operation.completed",tenant:o,site:r,subject:d,actor:{kind:"service",name:"test-change"}},b(o,r,d,l`o.state = 'running' AND o.run_claim = ${p}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[l`UPDATE operations SET state = 'completed', result = ${JSON.stringify(ye({code:0,ok:!0}))},
        updated = ${T} WHERE id = ${d} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:i,site:o}){k({tenant:i,site:o},m);try{let r=await g(l`SELECT id, run_claim FROM operations WHERE tenant = ${i} AND site = ${o}
          AND state = 'running' AND required_action = ${N.testChange}`);return r?await C.completeTest({claimId:Z(),tenant:i,site:o,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:i,actor:o,tenant:r,site:d,operationId:p}){return k({actor:o,tenant:r,site:d,operationId:p},{actor:"id",...m,operationId:"uuid"}),a({claimId:i,event:"operation.recover",tenant:r,site:d,subject:p,actor:o},b(r,d,p,l`o.state = 'running'`),E=>[l`UPDATE operations SET state = 'unknown', updated = ${T}
          WHERE id = ${p} AND state = 'running' AND ${E}`])},settle({claimId:i,actor:o,tenant:r,site:d,operationId:p,state:E}){return k({actor:o,tenant:r,site:d,operationId:p,state:E},{actor:"id",...m,operationId:"uuid",state:"outcome"}),a({claimId:i,event:"operation.settle",tenant:r,site:d,subject:p,actor:o},b(r,d,p,l`o.state = 'unknown'`),A=>[l`UPDATE operations SET state = ${E}, updated = ${T}
          WHERE id = ${p} AND state = 'unknown' AND ${A}`])}},z={issue({claimId:i,tenant:o,site:r,operationId:d,approverDigest:p,configRevision:E,ttl:A}){k({tenant:o,site:r,operationId:d,approverDigest:p,configRevision:E},{...m,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let S=fe(A,J.approval),R=nn(p);return a({claimId:i,event:"approval.issue",tenant:o,site:r,subject:d,actor:{kind:"token",name:p}},b(o,r,d,Y(f,Oe,rn,tt,De,be({token:p,tenant:o,principal:R,site:r,action:N.approve}),l`${R} <> o.principal`)),x=>[l`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${i}, ${R}, o.principal, o.tenant, o.site, o.id, ${S},
            o.digest, ${E}, o.required_action, o.requester_token, ${p}
          FROM operations o WHERE o.id = ${d} AND ${x}`])}},D=(i,o,r)=>l`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${i} AND e.site = ${o} AND e.state = 'active' AND e.revision = ${r})`,V=(i,o,r)=>l`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${i} AND l.site = ${o} AND l.used_claim IS NULL
      AND l.expires_at > ${T} AND ${D(i,o,l`l.enrollment_revision`)})`,le=(i,o,r)=>l`UPDATE challenges SET used_claim = ${o}
    WHERE digest = ${i} AND used_claim IS NULL AND ${r}`;function oe(i,o){let{claimId:r,tenant:d,site:p,operationId:E,challengeDigest:A,credentialId:S,signCount:R,backupState:x}=o;k({tenant:d,site:p,operationId:E,challengeDigest:A,credentialId:S,signCount:R,backupState:x},{...m,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let j=i==="confirm",L=l`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${S} AND k.enabled = 1
      AND (${R} > k.sign_count OR (${R} = 0 AND k.sign_count = 0)))`,Q=l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${A}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${i} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${T})`,X=[Oe,De,L,Q],F=l`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${S} AND g.action = o.required_action)`;return j&&X.push(f,Kr,F,tt,on),a({claimId:r,event:"operation."+i,tenant:d,site:p,subject:E,actor:{kind:"passkey",name:S}},b(d,p,E,Y(...X)),te=>[le(A,r,te),l`UPDATE passkeys SET sign_count = ${R}, backup_state = ${Number(x)}
        WHERE tenant = ${d} AND site = ${p} AND credential_id = ${S} AND ${te}`,j?l`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${T}
          WHERE id = ${E} AND state = 'queued' AND ${te}`:l`UPDATE operations SET state = 'refused', updated = ${T}
          WHERE id = ${E} AND state = 'queued' AND ${te}`])}let mt=i=>l`${i} AND used_claim IS NULL AND expires_at > ${T}`,Xe=i=>l`(SELECT count(*) FROM challenges WHERE ${mt(i)}) < ${Ir}`,gt=i=>({optional:l`DELETE FROM challenges WHERE ${i} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${T} ORDER BY expires_at LIMIT ${Wr})`}),ar={issue({claimId:i,actor:o,tenant:r,site:d,purpose:p,digest:E,ttl:A,operationId:S=null,linkDigest:R=null}){k({actor:o,tenant:r,site:d,digest:E},{actor:"id",...m,digest:"digest"});let x=fe(A,J.challenge),j={claimId:i,event:"challenge."+p,tenant:r,site:d,subject:E,actor:{kind:"page",name:o}};if(p==="register"&&S===null)return k({linkDigest:R},{linkDigest:"digest"}),a(j,l`${V(r,d,R)} AND ${Xe(l`link_digest = ${R}`)}`,L=>[gt(L),l`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${p}, l.digest, l.enrollment_revision, ${x}
            FROM registration_links l WHERE l.digest = ${R} AND ${L}`]);if(!["confirm","refuse"].includes(p)||R!==null)throw new Error("Invalid store input: purpose");return k({operationId:S},{operationId:"uuid"}),a(j,b(r,d,S,Y(Oe,De,l`o.enrollment_revision IS NOT NULL`,Xe(l`operation_id = ${S}`))),L=>[gt(L),l`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${p}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${x}
          FROM operations o WHERE o.id = ${S} AND ${L}`])},async retryAfter(i,o,{operationId:r=null,linkDigest:d=null}){if(k({tenant:i,site:o},m),r===null==(d===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?k({linkDigest:d},{linkDigest:"digest"}):k({operationId:r},{operationId:"uuid"});let p=r===null?l`link_digest = ${d}`:l`operation_id = ${r}`;return(await g(l`SELECT min(expires_at) - ${T} AS wait FROM challenges
        WHERE tenant = ${i} AND site = ${o} AND ${mt(p)} AND NOT ${Xe(p)}`)).wait},async startedWith({tenant:i,site:o,operationId:r,challengeDigest:d,credentialId:p}){return k({tenant:i,site:o,operationId:r,challengeDigest:d,credentialId:p},{...m,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await g(l`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${i} AND o.site = ${o}
          AND c.digest = ${d}
          AND a.actor = ${"passkey:"+p}`)!=null},confirm:i=>oe("confirm",i),refuse:i=>oe("refuse",i)},Et=(i,o,r,d)=>l`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${i} AND r.site = ${o} AND r.state = 'pending' AND ${d})`,cr={get:(i,o,r)=>g(l`SELECT * FROM passkeys WHERE tenant = ${i}
      AND site = ${o} AND credential_id = ${r}`),list:(i,o)=>h(l`SELECT * FROM passkeys WHERE tenant = ${i} AND site = ${o} ORDER BY created, credential_id`),pending:(i,o)=>h(l`SELECT * FROM pending_registrations WHERE tenant = ${i} AND site = ${o}
      AND state = 'pending' AND expires_at > ${T} ORDER BY expires_at, id`),issueLink({claimId:i,actor:o,tenant:r,site:d,principal:p,digest:E,ttl:A}){k({actor:o,tenant:r,site:d,principal:p,digest:E},{actor:"id",...m,principal:"id",digest:"digest"});let S=fe(A,J.link);return a({claimId:i,event:"passkey.link",tenant:r,site:d,subject:E,actor:o},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${p})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${d} AND state = 'active')`,R=>[l`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${p}, e.revision, ${S}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${d} AND ${R}`])},async register({claimId:i,tenant:o,site:r,linkDigest:d,challengeDigest:p,credentialId:E,publicKey:A,signCount:S,backupEligible:R,backupState:x,ttl:j}){k({tenant:o,site:r,linkDigest:d,challengeDigest:p,credentialId:E,publicKey:A,signCount:S,backupEligible:R,backupState:x},{...m,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let L=fe(j,J.registration),Q=await rt(A);return a({claimId:i,event:"passkey.register",tenant:o,site:r,subject:i,actor:{kind:"link",name:d}},Y(V(o,r,d),l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${p}
        AND c.purpose = 'register' AND c.link_digest = ${d} AND c.tenant = ${o} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${T})`),X=>[le(p,i,X),l`UPDATE registration_links SET used_claim = ${i}
          WHERE digest = ${d} AND used_claim IS NULL AND ${X}`,l`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${i}, l.digest, l.tenant, l.site, l.principal, ${E}, ${A}, ${Q},
            ${S}, ${Number(R)}, ${Number(x)}, l.enrollment_revision, ${L}, 'pending'
          FROM registration_links l WHERE l.digest = ${d} AND ${X}`])},accept({claimId:i,actor:o,tenant:r,site:d,pendingId:p,code:E}){return k({actor:o,tenant:r,site:d,pendingId:p,code:E},{actor:"id",...m,pendingId:"uuid",code:"id"}),a({claimId:i,event:"passkey.accept",tenant:r,site:d,subject:p,actor:o},Et(r,d,p,l`r.short_code = ${E} AND r.expires_at > ${T}
          AND ${D(r,d,l`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),A=>[l`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${p} AND state = 'pending' AND ${A}`,l`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${T}
            FROM pending_registrations r WHERE r.id = ${p} AND ${A}`])},refuse({claimId:i,actor:o,tenant:r,site:d,pendingId:p}){return k({actor:o,tenant:r,site:d,pendingId:p},{actor:"id",...m,pendingId:"uuid"}),a({claimId:i,event:"passkey.refuse",tenant:r,site:d,subject:p,actor:o},Et(r,d,p,l`1 = 1`),E=>[l`UPDATE pending_registrations SET state = 'refused' WHERE id = ${p} AND ${E}`])},disable({claimId:i,actor:o,tenant:r,site:d,credentialId:p}){k({actor:o,tenant:r,site:d,credentialId:p},{actor:"id",...m,credentialId:"blob"});let E=l`tenant = ${r} AND site = ${d} AND credential_id = ${p}`;return a({claimId:i,event:"passkey.disable",tenant:r,site:d,subject:p,actor:o},l`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,A=>[l`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${A}`])},enable({claimId:i,actor:o,tenant:r,site:d,credentialId:p,host:E}){k({actor:o,tenant:r,site:d,credentialId:p,host:E},{actor:"id",...m,credentialId:"blob",host:"host"});let A=l`k.tenant = ${r} AND k.site = ${d} AND k.credential_id = ${p}`,S=l`json_extract(r.subject, '$[2]')`;return a({claimId:i,event:"passkey.enable",tenant:r,site:d,subject:p,actor:o},l`EXISTS (SELECT 1 FROM passkeys k WHERE ${A} AND k.enabled = 0
          AND (SELECT ${S} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${E}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${S} <> ${E}
            AND r.at > k.created - ${jr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,R=>[l`UPDATE passkeys AS k SET enabled = 1 WHERE ${A} AND ${R}`])}},ke=i=>l`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${i})`,me=(i,o)=>l`UPDATE writer_authority SET generation = ${n+1}, phase = ${i}
    WHERE singleton = 1 AND ${o}`,Se=(i,o)=>{if(k({other:i,snapshot:o},{other:"id",snapshot:"digest"}),i===t)throw new Error("Invalid store input: other");return JSON.stringify([i,o])},dr={get:()=>g(l`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:i,actor:o}){return k({actor:o},{actor:"id"}),a({claimId:i,event:"writer.initialize",subject:t+"/1",actor:o},l`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[l`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],l`1 = 1`)},advance({claimId:i,actor:o,phase:r,idle:d=!1}){if(k({actor:o,idle:d},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return a({claimId:i,event:"writer."+r,subject:t+"/"+(n+1),actor:o},l`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Qt} AND (${+!d} = 1 OR ${en})`,p=>[me(r,p)],l`1 = 1`)}},lr={retire({claimId:i,actor:o,destination:r,snapshot:d,last:p}){return k({actor:o,last:p},{actor:"id",last:"digest"}),a({claimId:i,event:"writer.moved",subject:Se(r,d),actor:o},l`${Qt} AND ${en} AND ${ve(p)}`,E=>[me("paused",E),tn(E)],ke("paused"))},open({claimId:i,actor:o,source:r,snapshot:d,last:p}){return k({actor:o,last:p},{actor:"id",last:"digest"}),a({claimId:i,event:"writer.open",subject:Se(r,d),actor:o},l`${xe} = 'store.restore' AND ${ve(p)}`,E=>[me("active",E)],ke("paused"))},abandon({claimId:i,actor:o,source:r,snapshot:d,last:p,phase:E}){return k({actor:o,last:p},{actor:"id",last:"digest"}),a({claimId:i,event:"writer.abandoned",subject:Se(r,d),actor:o},l`${xe} IN ('store.restore', 'writer.open') AND ${ve(p)}`,A=>[me("paused",A),tn(A)],ke(E))},reclaim({claimId:i,actor:o,destination:r,snapshot:d,last:p}){return k({actor:o,last:p},{actor:"id",last:"digest"}),a({claimId:i,event:"writer.reclaimed",subject:Se(r,d),actor:o},l`${xe} = 'writer.moved' AND ${ve(p)}`,E=>[me("active",E)],ke("paused"))}};async function ur(i){k({claimId:i},{claimId:"uuid"});try{let o=await g(l`SELECT event, subject FROM audit WHERE claim_id = ${i}`);return o?{kind:"won",claimId:i,event:o.event,subject:o.subject}:{kind:"unknown",claimId:i}}catch{return{kind:"unknown",claimId:i}}}let pr={list:i=>h(l`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${i} ORDER BY a.seq`),async verify({pageSize:i=500,count:o=null}={}){k({pageSize:i},{pageSize:"positive"}),o!==null&&k({count:o},{count:"positive"});let r=Xr,d=0;for(;;){let p=o===null?i:Math.min(i,o-r.count),E=await h(l`SELECT * FROM audit WHERE seq > ${d} ORDER BY seq LIMIT ${p}`);for(let A of E){let S=await Gr(r,A);if(S.reason)return{ok:!1,seq:A.seq,claimId:A.claim_id,reason:S.reason};r=S,d=A.seq}if(r.count===o)return{ok:!0,...r};if(E.length<p)return o!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:lr,store:{auth:Jt((i,o)=>h({sql:i,params:o})," AND expires_at > "+T.sql),tenants:w,principals:v,sites:H,tokens:I,grants:P,enrollments:B,policies:O,operations:C,approvals:z,challenges:ar,passkeys:cr,writers:dr,audit:pr,resolve:ur}}}var ot=(e,t)=>Vr(e,t).store;async function ln(e,{tenant:t,site:n,operationId:s}){try{let c=await e.operations.get(t,n,s);if(c?.required_action!==N.testChange)return{kind:"refused"};if(c.state==="completed")return{kind:"completed"};if(c.state!=="running")return{kind:"refused"};let{kind:u}=await e.operations.completeTest({claimId:Z(),tenant:t,site:n,operationId:s,runClaimId:c.run_claim});return u==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,s)).state==="completed"?"completed":u}}catch{return{kind:"unavailable"}}}var re=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},_=(e,t)=>{if(!e)throw new re(t)};function ae(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function se(e){_(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return _(ae(t)===e,"malformed"),t}var pn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),st=(e,t)=>e.length===t.length&&e.every((n,s)=>n===t[s]);function Ce(e,t,n){_(n<8&&t<e.length,"malformed");let s=e[t]>>5,c=e[t]&31,u=t+1,f=c;if(s===7)return _(c>=20&&c<=22,"malformed"),[[!1,!0,null][c-20],u];if(c>=24){_(c<=26,"malformed");let y=1<<c-24;_(u+y<=e.length,"malformed"),f=0;for(let a of e.subarray(u,u+y))f=f*256+a;_(f>=[24,256,65536][c-24],"malformed"),u+=y}if(s===0)return[f,u];if(s===1)return[-1-f,u];if(s===2||s===3){_(f<=e.length-u,"malformed");let y=e.subarray(u,u+f);return[s===2?y:hn(y),u+f]}_(s!==6,"malformed");let h=()=>{let[y,a]=Ce(e,u,n+1);return u=a,y};if(s===4){let y=[];for(let a=0;a<f;a++)y.push(h());return[y,u]}let g=new Map;for(let y=0;y<f;y++){let a=h();_(["string","number"].includes(typeof a)&&!g.has(a),"malformed"),g.set(a,h())}return[g,u]}function fn(e){let[t,n]=Ce(e,0,0);return _(n===e.length,"malformed"),t}function hn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new re("malformed")}}function mn(e,{type:t,challenge:n,origin:s}){let c=hn(e),u;try{u=JSON.parse(c)}catch{throw new re("malformed")}_(u!==null&&typeof u=="object"&&!Array.isArray(u)&&JSON.stringify(u)===c.replaceAll("\\/","/"),"malformed"),_(u.type===t,"type"),_(typeof n=="string"&&n.length>0&&u.challenge===n,"challenge"),_(typeof s=="string"&&u.origin===s,"origin"),_((u.crossOrigin===void 0||u.crossOrigin===!1)&&u.topOrigin===void 0,"cross_origin")}async function gn(e,t,n){_(e.length>=37,"malformed"),_(typeof t=="string"&&t.length>0&&st(e.subarray(0,32),await pn(new TextEncoder().encode(t))),"rp_id");let s=e[32];_(s&1,"user_presence"),_(s&4,"user_verification");let c=!!(s&8),u=!!(s&16);_(c||!u,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);_(!!(s&64)===n,"malformed");let h={signCount:f,backupEligible:c,backupState:u},g=37;if(n){_(e.length>=55,"malformed");let y=e[53]*256+e[54];g=55+y,_(y>=1&&y<=1023&&g<e.length,"credential_id"),h.credentialId=e.subarray(55,g);let[,a]=Ce(e,g,0);h.publicKey=e.subarray(g,a),g=a}if(s&128){let[y,a]=Ce(e,g,0);_(y instanceof Map,"malformed"),g=a}return _(g===e.length,"malformed"),h}var it=2n**256n-2n**224n+2n**192n+2n**96n-1n,Yr=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,un=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Zr(e,t){return e<it&&t<it&&(t*t-e*e*e+3n*e-Yr)%it===0n}async function En(e){let t=fn(e);_(t instanceof Map,"public_key");let n=(g,y)=>{let a=t.get(g);return _(a instanceof Uint8Array&&(y===void 0||a.length===y),"public_key"),a},s=t.get(3);_(s===-7||s===-257,"algorithm");let c,u,f,h;if(s===-7){_(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let g=n(-2,32),y=n(-3,32);_(Zr(un(g),un(y)),"public_key"),c="raw",u=Uint8Array.from([4,...g,...y]),f={name:"ECDSA",namedCurve:"P-256"}}else{let g=n(-1),y=n(-2);h=g.length,_(t.size===4&&t.get(1)===3&&g.length>=256&&g.length<=512&&g[0]>=(g.length===256?128:1)&&g.at(-1)%2===1&&st(y,[1,0,1]),"public_key"),c="jwk",u={kty:"RSA",n:ae(g),e:ae(y)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:s,signatureLength:h,key:await crypto.subtle.importKey(c,u,f,!1,["verify"])}}catch{throw new re("public_key")}}function Qr(e){let t=new Uint8Array(64);_(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let s of[32,64]){let c=e[n+1],u=e.subarray(n+2,n+2+c);_(e[n]===2&&c>=1&&c<=33&&u.length===c,"signature");let f=u[0]===0;_(u[0]<128&&(f?c>1&&u[1]>=128:c<=32),"signature");let h=f?u.subarray(1):u;t.set(h,s-h.length),n+=2+c}return _(n===e.length,"signature"),t}async function eo(e,t,n){let{algorithm:s,signatureLength:c,key:u}=await En(e),f;s===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},u,Qr(t),n):(_(t.length===c,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",u,t,n)),_(f===!0,"signature")}async function yn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:s,origin:c,rpId:u}){mn(se(t),{type:"webauthn.create",challenge:s,origin:c});let f=fn(se(n));_(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let h=await gn(f.get("authData"),u,!0);return _(st(h.credentialId,se(e)),"credential_id"),await En(h.publicKey),{credentialId:e,publicKey:ae(h.publicKey),signCount:h.signCount,backupEligible:h.backupEligible,backupState:h.backupState}}async function bn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:s,challenge:c,origin:u,rpId:f,passkey:h}){_(typeof h?.credentialId=="string"&&e===h.credentialId,"credential_id");let g=se(t),y=se(n);mn(g,{type:"webauthn.get",challenge:c,origin:u});let{signCount:a,backupEligible:m,backupState:b}=await gn(y,f,!1);_(m===h.backupEligible,"backup_flags");let w=new Uint8Array(y.length+32);return w.set(y),w.set(await pn(g),y.length),await eo(se(h.publicKey),se(s),w),_(a>h.signCount||a===0&&h.signCount===0,"counter"),{signCount:a,backupState:b}}var to=Object.freeze(["register","confirm","refuse"]),no=to.slice(1),at=()=>ae(crypto.getRandomValues(new Uint8Array(32))),An=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ce=async e=>Array.from(await An(e),t=>t.toString(16).padStart(2,"0")).join(""),Le=/^[A-Za-z0-9_-]{43}$/,wn=/^[A-Za-z0-9_-]{1,256}$/,ro=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function ct(e,t,...n){return ae(await An(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function oo(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var We=class extends Error{},U=(e,t)=>{if(!e)throw new We(t)},Me=e=>async t=>{try{return await e(t)}catch(n){return n instanceof We?{kind:"refused",reason:n.message}:n instanceof re?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function kn({store:e,origin:t,rpId:n,accepts:s=[N.testChange]}){let c=new URL(t);if(c.origin!==t||c.hostname!==n||c.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function u(a){let m=await a;return m.kind==="unknown"&&(m=await e.resolve(m.claimId)),m.kind}async function f(a,m,b,w){let $=await u(a);if($==="won")return null;if($!=="refused")return{kind:$};let v=await e.challenges.retryAfter(m,b,w);return U(v!==null,"store"),{kind:"limited",retryAfter:v}}async function h(a,m){U(wn.test(a)&&wn.test(m),"input");let b=await e.enrollments.get(a,m);return U(b?.state==="active","enrollment"),U(oo(b.admin_origin,n),"admin_host"),b}async function g(a,m,b,w){U(no.includes(w),"purpose"),U(ro.test(b),"input");let $=await e.operations.get(a,m,b);return U($&&s.includes($.required_action),"operation"),$}let y=(a,m,b)=>ct(a,m,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Me(async({tenant:a,site:m,link:b})=>{U(Le.test(b),"input");let w=await h(a,m),$=at(),v=await ce(b),H=await ct($,"register",a,m,v),I=await f(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:a,site:m,purpose:"register",digest:await ce(H),linkDigest:v,ttl:J.challenge}),a,m,{linkDigest:v});return I||{kind:"ok",nonce:$,adminOrigin:w.admin_origin,options:{challenge:H,rp:{id:n,name:"Pagefeather management at "+c.host},user:{id:at(),name:m,displayName:m},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:J.challenge}}}),finishRegistration:Me(async({tenant:a,site:m,link:b,nonce:w,credentialId:$,clientDataJSON:v,attestationObject:H})=>{U(Le.test(b)&&Le.test(w),"input"),await h(a,m);let I=await ce(b),q=await ct(w,"register",a,m,I),P=await yn({credentialId:$,clientDataJSON:v,attestationObject:H,challenge:q,origin:t,rpId:n}),B=Z(),O=await u(e.passkeys.register({claimId:B,tenant:a,site:m,linkDigest:I,challengeDigest:await ce(q),...P,ttl:J.registration}));return U(O!=="refused","store"),O!=="won"?{kind:O}:{kind:"ok",pendingId:B,shortCode:await rt(P.publicKey)}}),beginDecision:Me(async({tenant:a,site:m,operationId:b,purpose:w})=>{let $=await h(a,m),v=await g(a,m,b,w),H=await e.policies.get(a,m),I=at(),q=await y(I,w,v),P=await f(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:a,site:m,purpose:w,digest:await ce(q),operationId:b,ttl:J.challenge}),a,m,{operationId:b});return P||{kind:"ok",nonce:I,options:{challenge:q,rpId:n,allowCredentials:[],userVerification:"required",timeout:J.challenge},change:{operationId:b,changeId:v.change_id,action:v.required_action,request:JSON.parse(v.request),digest:v.digest,created:v.created,expiresAt:v.expires_at,adminOrigin:$.admin_origin,onePersonConfirms:H?.self_confirm===1}}}),finishDecision:Me(async({tenant:a,site:m,operationId:b,purpose:w,nonce:$,credentialId:v,clientDataJSON:H,authenticatorData:I,signature:q})=>{U(Le.test($),"input");let P=await h(a,m),B=await g(a,m,b,w),O=await e.passkeys.get(a,m,v);U(O?.enabled===1,"passkey");let C=await y($,w,B),z=w==="confirm"&&B.required_action===N.testChange&&["running","completed"].includes(B.state),{signCount:D,backupState:V}=await bn({credentialId:v,clientDataJSON:H,authenticatorData:I,signature:q,challenge:C,origin:t,rpId:n,passkey:{credentialId:O.credential_id,publicKey:O.public_key,signCount:z?0:O.sign_count,backupEligible:O.backup_eligible===1}});if(z)U(await e.challenges.startedWith({tenant:a,site:m,operationId:b,challengeDigest:await ce(C),credentialId:v}),"store");else{w==="confirm"&&await e.operations.completeLeftTest({tenant:a,site:m});let oe=await u(e.challenges[w]({claimId:Z(),tenant:a,site:m,operationId:b,challengeDigest:await ce(C),credentialId:v,signCount:D,backupState:V}));if(U(oe!=="refused","store"),oe!=="won")return{kind:oe}}let le="refused";return w==="confirm"&&(le=(await ln(e,{tenant:a,site:m,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:B.change_id,state:le,final:le!=="running",adminOrigin:P.admin_origin}})})}var io={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Sn=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ee=(e,t)=>Sn(io[e],{error:{kind:e,retryAfter:t}}),_n=()=>ee("unavailable"),so=16384;async function ao(e){let t=e.body?.getReader(),n=[],s=0;for(;t;){let{done:f,value:h}=await t.read();if(f)break;if(s+=h.length,s>so)return t.cancel().catch(()=>{}),null;n.push(h)}let c=new Uint8Array(s),u=0;for(let f of n)c.set(f,u),u+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(c)}var He=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(s,{flow:c,params:{tenant:u,site:f}}){if(s.method!=="POST")return ee("method_not_allowed");if(s.headers.has("authorization")||new URL(s.url).search)return ee("invalid_request");if(s.headers.get("sec-fetch-site")!=="same-origin"||s.headers.get("origin")!==c.origin)return ee("wrong_origin");if(s.headers.get("content-type")!=="application/json")return ee("unsupported_media_type");let h;try{let m=await ao(s);if(m===null)return ee("too_large");if(h=JSON.parse(m),JSON.stringify(h)!==m||Object.keys(h).sort().join()!==[...n].sort().join()||!Object.values(h).every(b=>typeof b=="string"))return ee("invalid_request")}catch{return ee("invalid_request")}let g=await c[t]({...h,tenant:u,site:f});if(g.kind!=="ok")return ee(g.kind,g.retryAfter);let{kind:y,...a}=g;return Sn(200,a)}}),Nn=Object.freeze([He("registration/begin","beginRegistration",["link"]),He("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),He("decision/begin","beginDecision",["operationId","purpose"]),He("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var co=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),dt="text/javascript; charset=utf-8",lo=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",Ft]],["/assets/pages/ui.js",[dt,Ut]],["/assets/pages/register.js",[dt,Pt]],["/assets/pages/confirm.js",[dt,Bt]]]),uo={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},de=e=>String(e).replace(/[&<>"']/g,t=>uo[t]);function Rn({title:e,module:t,data:n,main:s}){let c=Object.entries(n).map(([u,f])=>" data-"+u+'="'+de(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${de(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${de(t)}"><\/script>
</head>
<body>
<main${c.join("")}>
<h1>${de(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${s}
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
</section>`}),je="([A-Za-z0-9_-]{1,256})",ho="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",mo=new RegExp("^/changes/"+je+"/"+je+"/"+ho+"$"),go=Nn.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",je).replace("{site}",je)+"$")})),Dn=(e,t)=>new Response(t,{headers:{...co,"content-type":e}}),Tn=e=>Dn("text/html; charset=utf-8",e);function On({flow:e,ready:t=async()=>{}}){return async n=>{let s=new URL(n.url).pathname;for(let{route:f,pattern:h}of go){let g=h.exec(s);if(g){try{await t()}catch{return _n()}return await f.handle(n,{flow:e,params:{tenant:g[1],site:g[2]}})}}if(n.method!=="GET")return null;let c=lo.get(s);if(c)return Dn(...c);let u=Xt.exec(s);return u?Tn(po(e,u[1],u[2])):(u=mo.exec(s),u?Tn(fo(u[1],u[2],u[3])):null)}}var we=Object.freeze([Ee]),qe=1024,Eo=36e5,K=(e,t)=>[e,{error:{kind:t}}];async function yo(e){let t=e.body?.getReader(),n=new Uint8Array(qe),s=0;for(;t;){let{done:c,value:u}=await t.read();if(c)break;if(s+u.length>qe)return t.cancel().catch(()=>{}),null;n.set(u,s),s+=u.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,s))}async function xn(e,t){if(new URL(e.url).search)return K(400,"invalid_query");let n;try{n=await yo(e)}catch{return K(400,"invalid_request")}return n===null?K(413,"too_large"):t.includes(n)?null:K(400,"invalid_request")}async function bo(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),s=>s.toString(16).padStart(2,"0")).join("")}async function In(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var lt=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function Cn(e,{tenant:t,site:n,caller:s,request:c}){if(c.headers.get("content-type")!=="application/json")return K(415,"unsupported_media_type");let u=await xn(c,we);if(u)return u;let f=c.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return K(400,"invalid_idempotency_key");let h=await e.enrollments.get(t,n),g=await e.policies.get(t,n),y=await In(e,e.operations.submit({claimId:Z(),tenant:t,site:n,key:f,request:we[0],action:N.testChange,requesterDigest:s.digest,ttl:Eo,changeId:await bo(s.principal,f),enrollmentRevision:h?.revision??1,policyRevision:g?.revision??1}));if(y.kind==="won")return[201,{operationId:y.claimId,state:"queued"}];if(y.kind==="existing")return[200,{operationId:y.operation.id,state:y.operation.state}];if(y.kind==="limited")return[...K(429,"limited"),{"retry-after":String(Math.ceil(y.retryAfter/1e3))}];let a={conflict:409,refused:409,unsupported:409}[y.kind];return a?K(a,y.kind):K(503,"store_unavailable")}async function Ln(e,{tenant:t,site:n,id:s,caller:c,request:u}){let f=await xn(u,[""]);if(f)return f;let h=await e.operations.get(t,n,s);if(!lt(h,c))return K(404,"not_found");let g=[200,{operationId:s,state:"cancelled"}];if(h.state==="cancelled")return g;let{kind:y}=await In(e,e.operations.cancel({claimId:Z(),tenant:t,site:n,operationId:s,requesterDigest:c.digest}));return y==="won"?g:y==="refused"?K(409,"refused"):K(503,"store_unavailable")}var Wn=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead}],wo={operationId:{type:"string"},state:{type:"string"}},Mn={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+qe+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},ut=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:wo}}}}),Ao=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+we.join(" or "),enum:we.map(e=>JSON.parse(e))}}}},responses:{...Mn,200:ut("The operation of an earlier request with this key"),201:ut("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Mn,200:ut("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function ko({writes:e=!1}={}){let t={};for(let n of Wn){let s=[...n.path.matchAll(/\{(\w+)\}/g)].map(c=>({name:c[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&s.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:s,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:s,...c}of e?Ao:[]){let u=[...n.matchAll(/\{(\w+)\}/g)].map(f=>({name:f[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...u,...s],security:[{bearer:[]}],...c}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function Hn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?ye(JSON.parse(e.result)):null),n}function M(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function jn({auth:e,operations:t,siteStatus:n,writeStore:s,origin:c,ready:u=async()=>{}}){let f=s&&c?.rpId?On({flow:kn({store:s,origin:c.origin,rpId:c.rpId}),ready:u}):void 0,h=async(a,m,b,w)=>{let $=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(a.headers.get("authorization")??"")?.[1];return jt(e,$,{tenant:m,site:b,action:w})},g=async(...a)=>{try{await u()}catch{return{allowed:!1,kind:"store_unavailable"}}return h(...a)},y=({kind:a})=>M({unauthenticated:401,forbidden:403,store_unavailable:503}[a]??503,{error:{kind:a}});return async a=>{let m=await f?.(a);if(m)return m;let b=new URL(a.url).pathname;if(a.method==="GET"&&b==="/api/v1/health")return M(200,{version:"1",status:"ok"});if(a.method==="GET"&&b==="/api/v1/openapi.json")return M(200,ko({writes:!!s}));let w=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(b);if(a.method==="GET"&&w){let[,O,C]=w,z=Wn.find(V=>V.path.endsWith("/status")),D=await g(a,O,C,z.action);if(!D.allowed)return y(D);if(new URL(a.url).search||a.body)return M(400,{error:{kind:"invalid_query"}});if(!n)return M(503,{error:{kind:"unavailable"}});try{let V=await n(O,C,{signal:a.signal,principal:D.principal,digest:D.digest});return V.kind==="not_found"?M(404,{error:{kind:"not_found"}}):V.kind!=="status"?M(503,{error:{kind:V.kind}}):M(200,V)}catch{return M(503,{error:{kind:"unavailable"}})}}let $=s&&a.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(b);if($){let[,O,C,z]=$,D=await g(a,O,C,N.testChange);if(!D.allowed)return y(D);try{return M(...await(z?Ln:Cn)(s,{tenant:O,site:C,id:z,caller:D,request:a}))}catch{return M(503,{error:{kind:"store_unavailable"}})}}let v=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(b);if(a.method!=="GET"||!v)return M(404,{error:{kind:"not_found"}});let[,H,I,q]=v,P=await g(a,H,I,N.operationsRead),B=s&&q&&P.kind==="forbidden"?await h(a,H,I,N.testChange):P;if(!B.allowed)return y(B);try{if(q){let D=await t.get(H,I,q);return D&&(P.allowed||lt(D,B))?M(200,Hn(D,!0)):M(404,{error:{kind:"not_found"}})}let O=new URL(a.url).searchParams,C=O.get("limit");if([...O.keys()].some(D=>!["limit","cursor"].includes(D))||C!==null&&!/^[0-9]{1,3}$/.test(C))return M(400,{error:{kind:"invalid_query"}});let z;try{z=await t.historyPage(H,I,{limit:C===null?50:Number(C),cursor:O.get("cursor")})}catch(D){if(["Invalid limit","Invalid cursor"].includes(D.message))return M(400,{error:{kind:"invalid_query"}});throw D}return M(200,{operations:z.operations.map(D=>Hn(D)),nextCursor:z.nextCursor})}catch{return M(503,{error:{kind:"store_unavailable"}})}}}function So(){let e=new Map,t=0;return{take(n){let s=e.get(n)??0;if(t>=4||s>=2)return null;t++,e.set(n,s+1);let c=!1;return()=>{c||(c=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function qn(e,{share:t=!0,pool:n=So()}={}){let s=new Map;return async(c,u,{signal:f,principal:h,digest:g}={})=>{let y=JSON.stringify([c,u]);if(f?.aborted)return{kind:"unknown"};let a=s.get(y);if(!a){let w=n.take(c);if(!w)return{kind:"busy"};a=Object.assign(new Set,{release:w}),s.set(y,a)}if(a.size>=32||[...a].some(w=>w.controller.signal.aborted))return{kind:"busy"};let m=t?a.values().next().value:void 0;if(!m){let w=new AbortController,$=Promise.resolve().then(()=>e(c,u,{signal:w.signal,principal:h,digest:g})).finally(()=>{a.delete(m),a.size===0&&(s.delete(y),a.release())});m={controller:w,promise:$,callers:0},a.add(m)}m.callers++;let b;try{if(!f)return await m.promise;let w=new Promise($=>{b=()=>$({kind:"unknown"}),f.addEventListener("abort",b,{once:!0}),f.aborted&&b()});return await Promise.race([m.promise,w])}finally{b&&f.removeEventListener("abort",b),m.callers--,m.callers===0&&f?.aborted&&m.controller.abort()}}}var _o=["completed","failed","refused","partial"],No=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function Fn(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==_o[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!No.includes(n.error?.kind)))return{kind:"unknown"};let s={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(s.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:s}}var To=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function Un({auth:e,operations:t,executor:n,revision:s,writeStore:c,origin:u,ready:f}={}){let h=To(s)&&typeof n?.status=="function"?qn(async(y,a,{signal:m,principal:b,digest:w})=>{let $=await n.status({tenant:y,site:a,principal:b,digest:w,command:"site status",revision:s},{signal:m});return Fn($,a)},{share:!1}):void 0;return jn({auth:e,operations:t,siteStatus:h&&((y,a,m)=>h(y,a,{...m,signal:AbortSignal.any([m.signal,AbortSignal.timeout(12e3)])})),writeStore:c,origin:u,ready:f})}var Ro="private, no-store, no-cache, max-age=0",$o={"cache-control":Ro,"cdn-cache-control":"no-store","surrogate-control":"no-store"},vo={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},Do="max-age=31536000",Fe="PF_MANAGEMENT_WRITES",pt="test-change",Ae=e=>e===pt,Pn=(e,t)=>!e||Ae(t)?e:Vt(e),Oo=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function Ue(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Oo.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function Bn(e,t=!1){let n=new Headers(e.headers);for(let[s,c]of Object.entries($o))n.set(s,c);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",Do);for(let[s,c]of Object.entries(vo))n.has(s)||n.set(s,c);return new Response(e.body,{status:e.status,headers:n})}function he(e,t,n){return Bn(Response.json({error:{kind:t}},{status:e}),n)}function zn({origin:e,handler:t,accepts:n=()=>!0}){let s=e?.origin.startsWith("http:");return async c=>{if(!e)return he(503,"origin_not_configured");let u=null;try{u=new URL(c.url).origin}catch{}if(u!==e.origin||!n(c))return he(421,"wrong_origin",s);try{return Bn(await t(c),s)}catch{return he(503,"unavailable",s)}}}function Xn(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function Gn(e,t){return e&&t?Xn(t(e)):{}}var xo="self-checked";function Jn({ready:e,...t}){return e===xo?t:Xn({...t,ready:e})}var Pe="PF_MANAGEMENT_STORE_ID",Be="PF_MANAGEMENT_GENERATION";var Kn=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var Vn=e=>Kn(e)||e.some(t=>/^BUNNY[A-Z0-9_]*KEY$/i.test(t)),Yn="PF_MANAGEMENT_DB_URL",Zn="PF_MANAGEMENT_DB_TOKEN";function Io({origin:e,driver:t,createStore:n,writes:s,environmentNames:c,...u}={}){if(!Array.isArray(c))return()=>Promise.resolve(he(503,"environment_unreadable"));if(Vn(c))return()=>Promise.resolve(he(503,"forbidden_credential"));if(u.auth&&(t||n))throw new TypeError("two_stores");let f={...Jn(u),...Gn(Pn(t,s),n)},h=Ue(e);return zn({origin:h,handler:Un({...f,origin:h,writeStore:Ae(s)?f:void 0})})}function Qn(e,t){return e.net.http.serve(Io(t))}var Co=!0,tr=e=>et(Wo(e),Co),Lo=15e3,ze=e=>({type:"ok",step:e}),Mo=e=>e===null?{type:"null"}:typeof e=="string"?{type:"text",value:e}:{type:"integer",value:String(e)};function Ho(e){if(e?.type==="null")return null;if(e?.type==="text"&&typeof e.value=="string")return e.value;let t=e?.type==="integer"?Number(e.value):NaN;if(!Number.isSafeInteger(t))throw new Error("Invalid SQL value");return t}function er(e){if(!Array.isArray(e?.cols)||!Array.isArray(e.rows)||!Number.isSafeInteger(e.affected_row_count))throw new Error("Invalid SQL result");return{rows:e.rows.map(t=>Object.fromEntries(e.cols.map((n,s)=>[n.name,Ho(t[s])]))),changes:e.cols.length?0:e.affected_row_count}}function Wo({endpoint:e,token:t,fetcher:n=fetch,timeout:s=Lo}){let c=new URL(e);if(c.protocol!=="https:"||c.port||c.username||c.password||c.search||c.hash||c.pathname!=="/v2/pipeline"||!/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(c.hostname)||!t)throw new Error("Invalid Bunny database configuration");async function u(f,h,g){let y=[{stmt:{sql:f}}];for(let{sql:H,params:I}of h)y.push({condition:ze(y.length-1),stmt:{sql:H,args:I.map(Mo)}});let a=y.length;y.push({condition:ze(a-1),stmt:{sql:g}}),g==="COMMIT"&&y.push({condition:{type:"and",conds:[ze(0),{type:"not",cond:ze(a)}]},stmt:{sql:"ROLLBACK"}});let m=await n(c,{method:"POST",redirect:"error",signal:AbortSignal.timeout(s),headers:{authorization:"Bearer "+t,"content-type":"application/json"},body:JSON.stringify({baton:null,requests:[{type:"batch",batch:{steps:y}},{type:"close"}]})});if(m.status===401||m.status===403)throw new W("unavailable");if(!m.ok)throw new Error("Database unavailable");let b=await m.json(),w=b.results?.[0]?.type==="ok"&&b.results[0].response?.type==="batch"?b.results[0].response.result:null,{step_results:$,step_errors:v}=w??{};if($?.length!==y.length||v?.length!==y.length)throw new Error("Invalid SQL result");return{results:$,errors:v,last:a}}return{work:ie.testChange,async atomic(f){if(!Array.isArray(f)||!f.length)throw new W("unavailable");f.forEach($e);try{let{results:h,errors:g,last:y}=await u("BEGIN IMMEDIATE",f,"COMMIT");if(h[y])return h.slice(1,y).map(er);if(g[y])throw new Error("Commit failed");let a=g.find(Boolean);throw a?new W(Yt("constraint "+a.message),{cause:a}):new Error("Invalid SQL result")}catch(h){throw h instanceof W?h:new W("unknown",{cause:h})}},async read(f){$e(f);try{let{results:h,last:g}=await u("BEGIN",[f],"ROLLBACK");if(!h[1]||!h[g])throw new Error("Read failed");return{rows:er(h[1]).rows,changes:0}}catch(h){throw h instanceof W?h:new W("unavailable",{cause:h})}}}}var ft=2,jo="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",qo=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Fo=`SELECT type, name, tbl_name, trim(replace(replace(replace(${qo}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Uo(e){let{rows:t}=await e.read({sql:Fo+" ORDER BY type, name",params:[]});if(!t.length)throw new W("unavailable");let n=t.map(c=>[c.type,c.name,c.tbl_name,c.sql]),s=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(s),c=>c.toString(16).padStart(2,"0")).join("")}async function nr(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function rr(e){if(await Uo(e)!==jo)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+ft)}async function Po(e){if(await nr(e)!==ft)throw new Error("unsupported_schema");await rr(e)}async function Bo(e,{storeId:t,generation:n}){if(!await dn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function or({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let s;try{s=ot(n,{storeId:e,generation:Number(t)})}catch{return{}}let c,u,f=async()=>{await(c??=Po(n).catch(a=>{throw c=void 0,a})),await Bo(n,{storeId:e,generation:Number(t)})},h=()=>u=f().catch(a=>{throw u=void 0,a}),g=()=>u??h(),y=(a,m)=>typeof a[m]!="function"?Object.fromEntries(Object.keys(a[m]).map(b=>[b,y(a[m],b)])):async(...b)=>(await g(),a[m](...b));return{...Object.fromEntries(Object.keys(s).map(a=>[a,y(s,a)])),ready:h}}}function ir(e,{fetcher:t}={}){let n;try{let s=new URL(e(Yn)).hostname.toLowerCase();n=tr({endpoint:`https://${s}/v2/pipeline`,token:e(Zn),fetcher:t})}catch{}return{driver:n,createStore:or({storeId:e(Pe),generation:e(Be)})}}var sr=null;try{sr=Object.keys(Deno.env.toObject())}catch{}var ht=e=>{try{return Deno.env.get(e)}catch{return}};Qn(Qe,{origin:ht("PF_MANAGEMENT_ORIGIN"),writes:ht(Fe),environmentNames:sr,...ir(ht)});
