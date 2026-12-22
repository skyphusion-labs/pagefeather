var Qn=Object.defineProperty;var er=(e,t)=>{for(var n in t)Qn(e,n,{get:t[n],enumerable:!0})};var ze={};er(ze,{net:()=>ht});var tr=Object.defineProperty,de=(e,t)=>{for(var n in t)tr(e,n,{get:t[n],enumerable:!0})},ht={};de(ht,{http:()=>St,ip:()=>yt,socketAddr:()=>Et,tcp:()=>gt});var gt={};de(gt,{bind:()=>Be,isTcpListener:()=>Ue,toString:()=>sr,unstable_local_addr:()=>kt,unstable_new:()=>Pe});var ft=e=>(e=e.toLowerCase(),e.includes("ios")?"iOS":e==="android"?"Android":e==="darwin"?"MacOS":e==="win32"?"Windows":e==="freebsd"?"FreeBSD":e==="openbsd"?"OpenBSD":e==="linux"?"Linux":e?`Other:${e}`:"Unknown"),je=()=>{if(typeof Bunny<"u")return{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"bunny",runtime_version:"unknown"};if(typeof Deno<"u"&&Deno.build!=null)return{_tag:"_Platform",version:"0.13.0",name:ft(Deno.build.os),runtime:"deno",runtime_version:typeof Deno.version=="string"?Deno.version:Deno.version?.deno??"unknown"};let e=globalThis.process;return Object.prototype.toString.call(typeof e<"u"?e:0)==="[object process]"?{_tag:"_Platform",version:"0.13.0",name:ft(e.platform),runtime:"node",runtime_version:e.version}:{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"unknown",runtime_version:"unknown"}},Et={};de(Et,{InvalidAddr:()=>ar,isV4:()=>At,v4:()=>Q});var Q={};de(Q,{ip:()=>rr,port:()=>nr,tryFromString:()=>or});var yt={};de(yt,{toString:()=>bt,tryParseFromString:()=>wt});function bt(e){return`${e[0]}.${e[1]}.${e[2]}.${e[3]}`}function wt(e){let t=e.split(".").map(Number);return t.length!==4||t.some(n=>isNaN(n)||n<0||n>255)?new SyntaxError("Invalid IP address"):[t[0],t[1],t[2],t[3]]}function nr(e){return e.port}function rr(e){return e.ip}function or(e){let t=e.split(":");if(t.length!==2)return new SyntaxError("Invalid SocketAddrV4 address");let n=wt(t[0]);if(n instanceof SyntaxError)return n;let i=Number(t[1]);return isNaN(i)||i<0||i>65535?new SyntaxError("Invalid Port"):{_tag:"SocketAddrV4",port:i,ip:n}}function At(e){return e._tag==="SocketAddrV4"}var ir=Symbol("invalidAddr"),ar=class extends Error{_guard=ir;constructor(e){super(e),this.name="InvalidAddr"}toString(){return`${this.name}: ${this.message}`}};function Ue(e){return e instanceof Object&&e._tag==="TcpListener"}function kt(e){return e.addr}function sr(e){switch(e.addr._tag){case"SocketAddrV4":return`${Q.ip(e.addr).join(".")}:${Q.port(e.addr)}`;case"NoAddr":return"No addr associated to this listener. You should be running in a controlled environment."}}function Pe(){switch(je().runtime){case"bunny":return{_tag:"TcpListener",addr:{_tag:"NoAddr"}};default:return{_tag:"TcpListener",addr:{_tag:"SocketAddrV4",port:8080,ip:[127,0,0,1]}}}}function Be(e){return{_tag:"TcpListener",addr:e}}var St={};de(St,{internal_buildPullZoneHandler:()=>_t,serve:()=>Nt,servePullZone:()=>dr});var cr={get:()=>{}},yo=new Proxy({},cr);function Ae(e){return e instanceof Response}function mt(e){return e instanceof Request}function _t(e,t,n="node"){let i=async(o,d)=>{let f={status:o.status,statusText:o.statusText,headers:d};if(n==="node"&&d.get("content-type")==="text/html"&&o.body!==null){let l=await o.text();return d.delete("content-encoding"),new Response(l,f)}return new Response(o.body,f)};return async o=>{let d=new URL(o.url),f=new URL(e);d.protocol=f.protocol,d.hostname=f.hostname,d.port=f.port;let l=new Request(d,o);for(let b of t.onClientRequest){let w=await b({request:l});if(Ae(w))return w;mt(w)&&(l=w)}let p,h=!1;for(let b of t.onOriginRequest){let w=await b({request:l});if(Ae(w)){p=w,h=!0;break}mt(w)&&(l=w)}p===void 0&&(p=await fetch(l));let g=new Headers;for(let[b,w]of p.headers.entries())g.set(b,w);let y=await i(p,g);if(!h)for(let b of t.onOriginResponse){let w=await b({request:l,response:y});Ae(w)&&(y=w)}for(let b of t.onClientResponse){let w=await b({request:l,response:y});Ae(w)&&(y=w)}return y}}function Tt(e){if(typeof e=="object"&&e!==null){let t=e.port;return t!==void 0&&typeof t=="number"&&e.hostname!==void 0}return!1}function Nt(e,t){let n,i;if(Tt(e)){let d=Q.tryFromString(`${e.hostname}:${e.port}`);if(d instanceof Error)throw d;i=Be(d),n=t}else Ue(e)?(n=t,i=e):(n=e,i=Pe());if(n===void 0)throw new Error("An issue happened.");switch(je().runtime){case"bunny":return Bunny.v1.serve(n),{};case"node":return(void 0)(i,n);case"deno":{let d=kt(i);if(!At(d))throw new Error("An issue happened with the addr.");let f=Q.port(d),l=bt(Q.ip(d));return Deno.serve({port:f,hostname:l},n),{}}case"unknown":return{}}}function dr(e,t){let n,i={url:"https://bunny.net"};if(t&&(i=t),Tt(e)){let g=Q.tryFromString(`${e.hostname}:${e.port}`);if(g instanceof Error)throw g;n=Be(g)}else Ue(e)?n=e:(e&&(i=e),n=Pe());let o=[],d=[],f=[],l=[],p=je();switch(p.runtime){case"bunny":{Bunny.v1.registerMiddlewares({onOriginRequest:o,onOriginResponse:d,onClientRequest:f,onClientResponse:l});break}default:{let g=_t(i.url,{onClientRequest:f,onOriginRequest:o,onOriginResponse:d,onClientResponse:l},p.runtime==="node"?"node":"deno");Nt(n,g)}}let h={};return h.onOriginResponse=g=>(d.push(g),h),h.onOriginRequest=g=>(o.push(g),h),h.onClientResponse=g=>(l.push(g),h),h.onClientRequest=g=>(f.push(g),h),h}var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),ke=Object.freeze([N.packagesWrite,N.testChange]),pe=Object.freeze([N.write,N.restore,N.remove,N.deleteData]),lr=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData]]);function Rt(e){try{return lr.get(JSON.parse(e)?.command)??null}catch{return null}}var ur=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function fe(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:ur.has(e.error?.kind)?e.error.kind:"execution"}),t}async function vt(e,t,n,i){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let o=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),d=Array.from(new Uint8Array(o),f=>f.toString(16).padStart(2,"0")).join("");return await $t(e,d,n,i)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function $t(e,t,{tenant:n,site:i,action:o},d){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(d??Date.now()))return{allowed:!1,kind:"unauthenticated"};let l=p=>typeof p=="string"&&p.length>0;return!l(f.tenant)||!l(f.principal)||!Array.isArray(f.grants)||f.grants.some(p=>!p||typeof p!="object"||!l(p.action)||!(p.site===null||l(p.site)))?{allowed:!1,kind:"store_unavailable"}:!l(n)||f.tenant!==n||!l(o)||!(i===null||l(i))||!f.grants.some(p=>p.action===o&&p.site===i)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}var Ot=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Dt=String.raw`export const TEXT_LIMIT = 200;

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
`,xt=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,It=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var Ct="([A-Za-z0-9_-]{1,256})";var Lt=new RegExp("^/passkeys/register/"+Ct+"/"+Ct+"$");function Mt(e,t,{limit:n=50,cursor:i=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let o=null;if(i!==null){if(typeof i!="string"||i.length>256||!/^[A-Za-z0-9_-]+$/.test(i))throw new Error("Invalid cursor");try{o=JSON.parse(atob(i.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(o)||o.length!==2||!Number.isSafeInteger(o[0])||typeof o[1]!="string"||!/^[a-f0-9-]{36}$/.test(o[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(o?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...o?[o[0],o[0],o[1]]:[],n+1],page(d){let f=d.slice(0,n),l=f.at(-1);return{operations:f,nextCursor:d.length<=n?null:btoa(JSON.stringify([l.created,l.id])).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"")}}}}function Ht(e,t=""){return{async lookup(n){let i=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(i.length!==1)return null;let o=i[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(o,f)))throw new Error("Invalid token row");let d=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[o.tenant,o.principal]);return{tenant:o.tenant,principal:o.principal,expiresAt:o.expires_at,revokedAt:o.revoked_at,grants:d}}}}var W=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function Se(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new W("unavailable",{cause:new Error("Invalid statement")});return e}var Wt=new WeakSet;function u(e,...t){let n=e[0],i=[];t.forEach((d,f)=>{if(d!==null&&typeof d=="object"){if(!Wt.has(d))throw new Error("Invalid SQL value");n+=d.sql,i.push(...d.params)}else n+="?",i.push(d);n+=e[f+1]});let o=Object.freeze({sql:n,params:Object.freeze(i)});return Wt.add(o),o}var R=u`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,pr=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/g;function fr(e){let t=Se(e).sql.replace(pr," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new W("unavailable",{cause:new Error("This statement is not a read")});return e}function Xe(e,t){return Object.freeze({read:async n=>e.read(fr(n)),atomic:async n=>{if(t!==!0)throw new W("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var qt=e=>Xe(e,!1),Ft=e=>/constraint/i.test(e)?"unavailable":"unknown";var G=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),mr=5,hr=20,gr=60,Er=5,yr=15,jt=36e5,br=10,Xt=Object.values(N),wr=[N.operationsRead,N.siteRead,N.preflight,N.approve],Ar=Xt.filter(e=>!wr.includes(e)),kr=["completed","refused","failed","partial"],Sr={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",action:e=>Xt.includes(e),writeAction:e=>Ar.includes(e),outcome:e=>kr.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function S(e,t){for(let[n,i]of Object.entries(t))if(!Sr[i](e?.[n]))throw new Error("Invalid store input: "+n)}function le(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return u`${R} + ${e}`}async function Ne(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function Je(e){return(await Ne(e)).slice(0,16).match(/.{4}/g).join("-")}var Ut=e=>Ne(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),_r=(e,t)=>Ne(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),V=()=>crypto.randomUUID(),K=(...e)=>e.reduce((t,n)=>u`${t} AND ${n}`),me=({token:e,tenant:t,principal:n,site:i,action:o})=>u`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${R} AND g.site = ${i} AND g.action = ${o})`,Pt=e=>u`(SELECT principal FROM tokens WHERE digest = ${e})`,Ge=me({token:u`o.requester_token`,tenant:u`o.tenant`,principal:u`o.principal`,site:u`o.site`,action:u`o.required_action`}),Tr=u`(${ke[0]}, ${ke[1]})`,Bt=u`o.required_action IN (${pe[0]}, ${pe[1]},
  ${pe[2]}, ${pe[3]})`,Nr=u`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,_e=u`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Tr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Te=u`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${R}`,zt=u`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Gt(e,{storeId:t,generation:n}){let i=await Ke(e,{storeId:t,generation:n}).writers.get();return i?.store_id===t&&i.generation===n}function Ke(e,{storeId:t,generation:n}){S({storeId:t,generation:n},{storeId:"id",generation:"positive"});let i=u`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,o=async a=>(await e.read(a)).rows,d=async a=>(await o(a))[0]??null;async function f({claimId:a,event:s,tenant:r=null,site:c=null,subject:m,actor:E},A,T,_){S({claimId:a},{claimId:"uuid"}),typeof E=="string"?(S({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let D=await Ut({claim_id:a,event:s,tenant:r,site:c,subject:m,actor:E}),F=u`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${a})`,M=[u`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${a}, ${r}, ${c}, ${s}, ${m}, ${E}, ${R}, ${D},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${_} AND ${A}`,u`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${F}`];for(let j of T(F,a)){if(j.optional){M.push(j.optional);continue}M.push(j,u`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${F}`)}let Z;try{Z=await e.atomic(M)}catch(j){if(!(j instanceof W)||j.kind!=="unavailable")return{kind:"unknown",claimId:a};try{return{kind:(await d(u`SELECT digest FROM audit WHERE claim_id = ${a}`))?.digest===D?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:a}}}let z=Array.isArray(Z)&&Z.length===M.length?Z[0]?.changes:null;return z===1?{kind:"won",claimId:a}:z===0?{kind:"refused"}:{kind:"unknown",claimId:a}}async function l(a,s,r,c=i){let m=await f(a,s,r,c);return m.kind==="stored"?{kind:"unknown",claimId:a.claimId}:m}let p={tenant:"id",site:"id"},h=(a,s,r,c)=>u`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${s} AND ${c})`,g={add({claimId:a,actor:s,tenant:r}){return S({actor:s,tenant:r},{actor:"id",tenant:"id"}),l({claimId:a,event:"tenant.add",tenant:r,subject:r,actor:s},u`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,c=>[u`INSERT INTO tenants (id) SELECT ${r} WHERE ${c}`])},list:()=>o(u`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${R}) AS tokens
      FROM tenants t ORDER BY t.id`)},y=a=>u`EXISTS (SELECT 1 FROM tenants WHERE id = ${a})`,b={add({claimId:a,actor:s,tenant:r,principal:c}){return S({actor:s,tenant:r,principal:c},{actor:"id",tenant:"id",principal:"id"}),l({claimId:a,event:"principal.add",tenant:r,subject:c,actor:s},u`${y(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})`,m=>[u`INSERT INTO principals (tenant, id) SELECT ${r}, ${c} WHERE ${m}`])}},w={add({claimId:a,actor:s,tenant:r,site:c}){return S({actor:s,tenant:r,site:c},{actor:"id",...p}),l({claimId:a,event:"site.add",tenant:r,site:c,subject:c,actor:s},u`${y(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})`,m=>[u`INSERT INTO sites (tenant, id) SELECT ${r}, ${c} WHERE ${m}`])},list:a=>o(u`SELECT tenant, id FROM sites WHERE tenant = ${a} ORDER BY id`)},$={issue({claimId:a,actor:s,tenant:r,principal:c,digest:m,ttl:E}){S({actor:s,tenant:r,principal:c,digest:m},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let A=le(E,G.token);return l({claimId:a,event:"token.issue",tenant:r,subject:m,actor:s},u`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${m})`,T=>[u`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${m}, ${r}, ${c}, ${A} WHERE ${T}`])},revoke({claimId:a,actor:s,tenant:r,digest:c}){return S({actor:s,tenant:r,digest:c},{actor:"id",tenant:"id",digest:"digest"}),l({claimId:a,event:"token.revoke",tenant:r,subject:c,actor:s},u`EXISTS (SELECT 1 FROM tokens WHERE digest = ${c} AND tenant = ${r} AND revoked_at IS NULL)`,m=>[u`UPDATE tokens SET revoked_at = ${R} WHERE digest = ${c} AND ${m}`])},list:a=>o(u`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${a} ORDER BY t.principal, t.digest`)};function v({actor:a,tenant:s,principal:r,site:c,action:m}){return S({actor:a,tenant:s,principal:r,action:m},{actor:"id",tenant:"id",principal:"id",action:"action"}),c!==null&&S({site:c},{site:"id"}),{subject:JSON.stringify([r,c,m]),match:u`tenant = ${s} AND principal = ${r} AND site IS ${c} AND action = ${m}`}}let q={list:(a,s)=>o(u`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${a} AND site IS ${s} ORDER BY principal, action`),add(a){let{claimId:s,actor:r,tenant:c,principal:m,site:E,action:A}=a,{subject:T,match:_}=v(a);return l({claimId:s,event:"grant.add",tenant:c,site:E,subject:T,actor:r},u`EXISTS (SELECT 1 FROM principals WHERE tenant = ${c} AND id = ${m})
          AND (${E} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${c} AND id = ${E}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${_})`,D=>[u`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${c}, ${m}, ${E}, ${A} WHERE ${D}`])},remove(a){let{claimId:s,actor:r,tenant:c,site:m}=a,{subject:E,match:A}=v(a);return l({claimId:s,event:"grant.remove",tenant:c,site:m,subject:E,actor:r},u`EXISTS (SELECT 1 FROM grants WHERE ${A})`,T=>[u`DELETE FROM grants WHERE ${A} AND ${T}`])}},L={get:(a,s)=>d(u`SELECT * FROM enrollments WHERE tenant = ${a} AND site = ${s}`),set({claimId:a,actor:s,tenant:r,site:c,adminOrigin:m,state:E,expectedRevision:A,resume:T=!1}){if(S({actor:s,tenant:r,site:c,adminOrigin:m,expectedRevision:A},{actor:"id",...p,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||T&&E!=="active")throw new Error("Invalid store input: state");return l({claimId:a,event:"enrollment."+(T?"resumed":E),tenant:r,site:c,subject:m,actor:s},K(u`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${c}), 0) = ${A}`,...T?[u`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${c}
            AND state = 'suspended' AND admin_origin = ${m})`]:[]),_=>[u`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${c}, ${m}, 1, ${E} WHERE ${_}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},P={get:(a,s)=>d(u`SELECT * FROM policies WHERE tenant = ${a} AND site = ${s}`),set({claimId:a,actor:s,tenant:r,site:c,selfConfirm:m,expectedRevision:E}){return S({actor:s,tenant:r,site:c,selfConfirm:m,expectedRevision:E},{actor:"id",...p,selfConfirm:"flag",expectedRevision:"count"}),l({claimId:a,event:"policy.set",tenant:r,site:c,subject:"self_confirm="+m,actor:s},u`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${c}), 0) = ${E}`,A=>[u`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${c}, 1, ${Number(m)} WHERE ${A}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},x={get:(a,s,r)=>d(u`SELECT * FROM operations WHERE tenant = ${a} AND site = ${s} AND id = ${r}`),async historyPage(a,s,r){let c=Mt(a,s,r);return c.page(await o(c))},async submit({claimId:a,tenant:s,site:r,key:c,request:m,action:E,requesterDigest:A,ttl:T,changeId:_=null,enrollmentRevision:D=null,policyRevision:F=null}){S({tenant:s,site:r,key:c,request:m,action:E,requesterDigest:A},{...p,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let M=ke.includes(E);if(Rt(m)!==(M?null:E))throw new Error("Invalid store input: action");if(M)S({changeId:_,enrollmentRevision:D,policyRevision:F},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(_!==null||D!==null||F!==null)throw new Error("Invalid store input: changeId");let Z=le(T,G.operation),z=await Ne(JSON.stringify([r,m])),j=Pt(A),Y=me({token:A,tenant:s,principal:j,site:r,action:E}),qe=[Y,u`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND principal = ${j} AND key = ${c})`];M&&qe.push(u`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND site = ${r} AND change_id = ${_})`,u`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${s} AND site = ${r}
            AND state = 'active' AND revision = ${D})`,u`EXISTS (SELECT 1 FROM policies WHERE tenant = ${s} AND site = ${r} AND revision = ${F})`);let st=u`tenant = ${s} AND state = 'queued' AND expires_at > ${R}`,ct=u`tenant = ${s} AND created > ${R} - ${jt}`,dt=u`principal = ${j}`,lt=u`expires_at - ${R}`,ut=u`created + ${jt} - ${R}`,pt=[[st,lt,hr],[ct,ut,gr],[K(st,dt),lt,Er],[K(ct,dt),ut,yr]],Jn=K(...pt.map(([X,,be])=>u`(SELECT count(*) FROM operations WHERE ${X}) < ${be}`)),[Kn,Vn,Zn,Yn]=pt.map(([X,be,we])=>u`coalesce((SELECT ${be} FROM operations WHERE ${X} ORDER BY 1 DESC LIMIT 1 OFFSET ${we-1}), 0)`);await x.completeLeftTest({tenant:s,site:r});let ce=await f({claimId:a,event:"operation.submit",tenant:s,site:r,subject:a,actor:{kind:"token",name:A}},K(...qe,Jn),X=>[u`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${a}, ${s}, ${j}, ${r}, ${c}, ${z}, 'queued', ${R}, ${R},
          ${m}, ${E}, ${A}, ${Z}, ${_}, ${D}, ${F}
        WHERE ${X}`],i);if(!["refused","stored"].includes(ce.kind))return ce;let Fe=ce.kind==="stored"?{kind:"unknown",claimId:a}:ce;try{let X=await d(u`SELECT * FROM operations WHERE tenant = ${s} AND principal = ${j}
          AND key = ${c} AND ${Y}`);if(!X){let we=ce.kind==="refused"&&await d(u`SELECT max(${Kn}, ${Vn}, ${Zn}, ${Yn}) AS wait WHERE ${K(...qe)}`);return we?.wait>0?{kind:"limited",retryAfter:we.wait}:Fe}return X.digest===z&&X.required_action===E&&X.requester_token===A&&X.change_id===_?{kind:"existing",operation:X}:{kind:"conflict"}}catch{return Fe===ce?{kind:"unavailable"}:Fe}},cancel({claimId:a,tenant:s,site:r,operationId:c,requesterDigest:m}){S({tenant:s,site:r,operationId:c,requesterDigest:m},{...p,operationId:"uuid",requesterDigest:"digest"});let E=me({token:m,tenant:s,principal:u`o.principal`,site:r,action:u`o.required_action`});return l({claimId:a,event:"operation.cancel",tenant:s,site:r,subject:c,actor:{kind:"token",name:m}},h(s,r,c,u`o.state = 'queued' AND ${E}`),A=>[u`UPDATE operations SET state = 'cancelled', updated = ${R} WHERE id = ${c} AND ${A}`])},expire({claimId:a,actor:s,tenant:r,site:c,operationId:m}){return S({actor:s,tenant:r,site:c,operationId:m},{actor:"id",...p,operationId:"uuid"}),l({claimId:a,event:"operation.expire",tenant:r,site:c,subject:m,actor:s},h(r,c,m,u`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${R})`),E=>[u`UPDATE operations SET state = 'expired', updated = ${R} WHERE id = ${m} AND ${E}`])},claim({claimId:a,tenant:s,site:r,operationId:c,approvalId:m,configRevision:E}){S({tenant:s,site:r,operationId:c,approvalId:m,configRevision:E},{...p,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let A=me({token:u`a.approver_token`,tenant:u`a.tenant`,principal:u`a.approver`,site:u`a.site`,action:N.approve});return l({claimId:a,event:"operation.claim",tenant:s,site:r,subject:c,actor:{kind:"approval",name:m}},h(s,r,c,K(Bt,Te,Ge,_e,zt,u`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${m} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${R}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${A})`)),T=>[u`UPDATE approvals SET consumed_at = ${R}, consumed_claim = ${a}
          WHERE id = ${m} AND consumed_at IS NULL AND ${T}`,u`UPDATE operations SET state = 'running', run_claim = ${a}, updated = ${R}
          WHERE id = ${c} AND state = 'queued' AND ${T}`])},finish({claimId:a,actor:s,tenant:r,site:c,operationId:m,runClaimId:E,state:A,result:T}){return S({actor:s,tenant:r,site:c,operationId:m,runClaimId:E},{actor:"id",...p,operationId:"uuid",runClaimId:"uuid"}),A!=="unknown"&&S({state:A},{state:"outcome"}),l({claimId:a,event:"operation."+A,tenant:r,site:c,subject:m,actor:s},h(r,c,m,u`o.state = 'running' AND o.run_claim = ${E}`),_=>[u`UPDATE operations SET state = ${A}, result = ${JSON.stringify(fe(T))}, updated = ${R}
          WHERE id = ${m} AND state = 'running' AND ${_}`])},completeTest({claimId:a,tenant:s,site:r,operationId:c,runClaimId:m}){return S({tenant:s,site:r,operationId:c,runClaimId:m},{...p,operationId:"uuid",runClaimId:"uuid"}),l({claimId:a,event:"operation.completed",tenant:s,site:r,subject:c,actor:{kind:"service",name:"test-change"}},h(s,r,c,u`o.state = 'running' AND o.run_claim = ${m}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[u`UPDATE operations SET state = 'completed', result = ${JSON.stringify(fe({code:0,ok:!0}))},
        updated = ${R} WHERE id = ${c} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:a,site:s}){S({tenant:a,site:s},p);try{let r=await d(u`SELECT id, run_claim FROM operations WHERE tenant = ${a} AND site = ${s}
          AND state = 'running' AND required_action = ${N.testChange}`);return r?await x.completeTest({claimId:V(),tenant:a,site:s,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:a,actor:s,tenant:r,site:c,operationId:m}){return S({actor:s,tenant:r,site:c,operationId:m},{actor:"id",...p,operationId:"uuid"}),l({claimId:a,event:"operation.recover",tenant:r,site:c,subject:m,actor:s},h(r,c,m,u`o.state = 'running'`),E=>[u`UPDATE operations SET state = 'unknown', updated = ${R}
          WHERE id = ${m} AND state = 'running' AND ${E}`])},settle({claimId:a,actor:s,tenant:r,site:c,operationId:m,state:E}){return S({actor:s,tenant:r,site:c,operationId:m,state:E},{actor:"id",...p,operationId:"uuid",state:"outcome"}),l({claimId:a,event:"operation.settle",tenant:r,site:c,subject:m,actor:s},h(r,c,m,u`o.state = 'unknown'`),A=>[u`UPDATE operations SET state = ${E}, updated = ${R}
          WHERE id = ${m} AND state = 'unknown' AND ${A}`])}},C={issue({claimId:a,tenant:s,site:r,operationId:c,approverDigest:m,configRevision:E,ttl:A}){S({tenant:s,site:r,operationId:c,approverDigest:m,configRevision:E},{...p,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let T=le(A,G.approval),_=Pt(m);return l({claimId:a,event:"approval.issue",tenant:s,site:r,subject:c,actor:{kind:"token",name:m}},h(s,r,c,K(Te,Bt,Ge,_e,me({token:m,tenant:s,principal:_,site:r,action:N.approve}),u`${_} <> o.principal`)),D=>[u`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${a}, ${_}, o.principal, o.tenant, o.site, o.id, ${T},
            o.digest, ${E}, o.required_action, o.requester_token, ${m}
          FROM operations o WHERE o.id = ${c} AND ${D}`])}},I=(a,s,r)=>u`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${a} AND e.site = ${s} AND e.state = 'active' AND e.revision = ${r})`,O=(a,s,r)=>u`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${a} AND l.site = ${s} AND l.used_claim IS NULL
      AND l.expires_at > ${R} AND ${I(a,s,u`l.enrollment_revision`)})`,B=(a,s,r)=>u`UPDATE challenges SET used_claim = ${s}
    WHERE digest = ${a} AND used_claim IS NULL AND ${r}`;function Ee(a,s){let{claimId:r,tenant:c,site:m,operationId:E,challengeDigest:A,credentialId:T,signCount:_,backupState:D}=s;S({tenant:c,site:m,operationId:E,challengeDigest:A,credentialId:T,signCount:_,backupState:D},{...p,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let F=a==="confirm",M=u`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${T} AND k.enabled = 1
      AND (${_} > k.sign_count OR (${_} = 0 AND k.sign_count = 0)))`,Z=u`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${A}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${a} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${R})`,z=[Te,_e,M,Z],j=u`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${T} AND g.action = o.required_action)`;return F&&z.push(Nr,j,Ge,zt),l({claimId:r,event:"operation."+a,tenant:c,site:m,subject:E,actor:{kind:"passkey",name:T}},h(c,m,E,K(...z)),Y=>[B(A,r,Y),u`UPDATE passkeys SET sign_count = ${_}, backup_state = ${Number(D)}
        WHERE tenant = ${c} AND site = ${m} AND credential_id = ${T} AND ${Y}`,F?u`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${R}
          WHERE id = ${E} AND state = 'queued' AND ${Y}`:u`UPDATE operations SET state = 'refused', updated = ${R}
          WHERE id = ${E} AND state = 'queued' AND ${Y}`])}let ye=a=>u`${a} AND used_claim IS NULL AND expires_at > ${R}`,ne=a=>u`(SELECT count(*) FROM challenges WHERE ${ye(a)}) < ${mr}`,re=a=>({optional:u`DELETE FROM challenges WHERE ${a} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${R} ORDER BY expires_at LIMIT ${br})`}),Pn={issue({claimId:a,actor:s,tenant:r,site:c,purpose:m,digest:E,ttl:A,operationId:T=null,linkDigest:_=null}){S({actor:s,tenant:r,site:c,digest:E},{actor:"id",...p,digest:"digest"});let D=le(A,G.challenge),F={claimId:a,event:"challenge."+m,tenant:r,site:c,subject:E,actor:{kind:"page",name:s}};if(m==="register"&&T===null)return S({linkDigest:_},{linkDigest:"digest"}),l(F,u`${O(r,c,_)} AND ${ne(u`link_digest = ${_}`)}`,M=>[re(M),u`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${m}, l.digest, l.enrollment_revision, ${D}
            FROM registration_links l WHERE l.digest = ${_} AND ${M}`]);if(!["confirm","refuse"].includes(m)||_!==null)throw new Error("Invalid store input: purpose");return S({operationId:T},{operationId:"uuid"}),l(F,h(r,c,T,K(Te,_e,u`o.enrollment_revision IS NOT NULL`,ne(u`operation_id = ${T}`))),M=>[re(M),u`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${m}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${D}
          FROM operations o WHERE o.id = ${T} AND ${M}`])},async retryAfter(a,s,{operationId:r=null,linkDigest:c=null}){if(S({tenant:a,site:s},p),r===null==(c===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?S({linkDigest:c},{linkDigest:"digest"}):S({operationId:r},{operationId:"uuid"});let m=r===null?u`link_digest = ${c}`:u`operation_id = ${r}`;return(await d(u`SELECT min(expires_at) - ${R} AS wait FROM challenges
        WHERE tenant = ${a} AND site = ${s} AND ${ye(m)} AND NOT ${ne(m)}`)).wait},async startedWith({tenant:a,site:s,operationId:r,challengeDigest:c,credentialId:m}){return S({tenant:a,site:s,operationId:r,challengeDigest:c,credentialId:m},{...p,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await d(u`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${a} AND o.site = ${s}
          AND c.digest = ${c}
          AND a.actor = ${"passkey:"+m}`)!=null},confirm:a=>Ee("confirm",a),refuse:a=>Ee("refuse",a)},at=(a,s,r,c)=>u`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${a} AND r.site = ${s} AND r.state = 'pending' AND ${c})`,Bn={get:(a,s,r)=>d(u`SELECT * FROM passkeys WHERE tenant = ${a}
      AND site = ${s} AND credential_id = ${r}`),list:(a,s)=>o(u`SELECT * FROM passkeys WHERE tenant = ${a} AND site = ${s} ORDER BY created, credential_id`),pending:(a,s)=>o(u`SELECT * FROM pending_registrations WHERE tenant = ${a} AND site = ${s}
      AND state = 'pending' AND expires_at > ${R} ORDER BY expires_at, id`),issueLink({claimId:a,actor:s,tenant:r,site:c,principal:m,digest:E,ttl:A}){S({actor:s,tenant:r,site:c,principal:m,digest:E},{actor:"id",...p,principal:"id",digest:"digest"});let T=le(A,G.link);return l({claimId:a,event:"passkey.link",tenant:r,site:c,subject:E,actor:s},u`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${m})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${c} AND state = 'active')`,_=>[u`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${m}, e.revision, ${T}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${c} AND ${_}`])},async register({claimId:a,tenant:s,site:r,linkDigest:c,challengeDigest:m,credentialId:E,publicKey:A,signCount:T,backupEligible:_,backupState:D,ttl:F}){S({tenant:s,site:r,linkDigest:c,challengeDigest:m,credentialId:E,publicKey:A,signCount:T,backupEligible:_,backupState:D},{...p,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let M=le(F,G.registration),Z=await Je(A);return l({claimId:a,event:"passkey.register",tenant:s,site:r,subject:a,actor:{kind:"link",name:c}},K(O(s,r,c),u`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${m}
        AND c.purpose = 'register' AND c.link_digest = ${c} AND c.tenant = ${s} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${R})`),z=>[B(m,a,z),u`UPDATE registration_links SET used_claim = ${a}
          WHERE digest = ${c} AND used_claim IS NULL AND ${z}`,u`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${a}, l.digest, l.tenant, l.site, l.principal, ${E}, ${A}, ${Z},
            ${T}, ${Number(_)}, ${Number(D)}, l.enrollment_revision, ${M}, 'pending'
          FROM registration_links l WHERE l.digest = ${c} AND ${z}`])},accept({claimId:a,actor:s,tenant:r,site:c,pendingId:m,code:E}){return S({actor:s,tenant:r,site:c,pendingId:m,code:E},{actor:"id",...p,pendingId:"uuid",code:"id"}),l({claimId:a,event:"passkey.accept",tenant:r,site:c,subject:m,actor:s},at(r,c,m,u`r.short_code = ${E} AND r.expires_at > ${R}
          AND ${I(r,c,u`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),A=>[u`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${m} AND state = 'pending' AND ${A}`,u`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${R}
            FROM pending_registrations r WHERE r.id = ${m} AND ${A}`])},refuse({claimId:a,actor:s,tenant:r,site:c,pendingId:m}){return S({actor:s,tenant:r,site:c,pendingId:m},{actor:"id",...p,pendingId:"uuid"}),l({claimId:a,event:"passkey.refuse",tenant:r,site:c,subject:m,actor:s},at(r,c,m,u`1 = 1`),E=>[u`UPDATE pending_registrations SET state = 'refused' WHERE id = ${m} AND ${E}`])},disable({claimId:a,actor:s,tenant:r,site:c,credentialId:m}){S({actor:s,tenant:r,site:c,credentialId:m},{actor:"id",...p,credentialId:"blob"});let E=u`tenant = ${r} AND site = ${c} AND credential_id = ${m}`;return l({claimId:a,event:"passkey.disable",tenant:r,site:c,subject:m,actor:s},u`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,A=>[u`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${A}`])}},zn={get:()=>d(u`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:a,actor:s}){return S({actor:s},{actor:"id"}),l({claimId:a,event:"writer.initialize",subject:t+"/1",actor:s},u`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[u`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],u`1 = 1`)},advance({claimId:a,actor:s,phase:r}){if(S({actor:s},{actor:"id"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return l({claimId:a,event:"writer."+r,subject:t+"/"+(n+1),actor:s},u`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})`,c=>[u`UPDATE writer_authority SET generation = ${n+1}, phase = ${r}
          WHERE singleton = 1 AND ${c}`],u`1 = 1`)}};async function Xn(a){S({claimId:a},{claimId:"uuid"});try{let s=await d(u`SELECT event, subject FROM audit WHERE claim_id = ${a}`);return s?{kind:"won",claimId:a,event:s.event,subject:s.subject}:{kind:"unknown",claimId:a}}catch{return{kind:"unknown",claimId:a}}}let Gn={list:a=>o(u`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${a} ORDER BY a.seq`),async verify({pageSize:a=500,count:s=null}={}){S({pageSize:a},{pageSize:"positive"}),s!==null&&S({count:s},{count:"positive"});let r=0,c=0,m=null,E=null;for(;;){let A=s===null?a:Math.min(a,s-r),T=await o(u`SELECT * FROM audit WHERE seq > ${c} ORDER BY seq LIMIT ${A}`);for(let _ of T){let D=_.previous!==m?"previous":_.digest!==await Ut(_)?"digest":null;if(D)return{ok:!1,seq:_.seq,claimId:_.claim_id,reason:D};({seq:c,digest:m}=_),E=await _r(E,_),r++}if(r===s)return{ok:!0,count:r,last:m,full:E};if(T.length<A)return s!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,count:r,last:m,full:E}}}};return{auth:Ht((a,s)=>o({sql:a,params:s})," AND expires_at > "+R.sql),tenants:g,principals:b,sites:w,tokens:$,grants:q,enrollments:L,policies:P,operations:x,approvals:C,challenges:Pn,passkeys:Bn,writers:zn,audit:Gn,resolve:Xn}}async function Jt(e,{tenant:t,site:n,operationId:i}){try{let o=await e.operations.get(t,n,i);if(o?.required_action!==N.testChange)return{kind:"refused"};if(o.state==="completed")return{kind:"completed"};if(o.state!=="running")return{kind:"refused"};let{kind:d}=await e.operations.completeTest({claimId:V(),tenant:t,site:n,operationId:i,runClaimId:o.run_claim});return d==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,i)).state==="completed"?"completed":d}}catch{return{kind:"unavailable"}}}var ee=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},k=(e,t)=>{if(!e)throw new ee(t)};function ie(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"")}function oe(e){k(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return k(ie(t)===e,"malformed"),t}var Vt=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),Ze=(e,t)=>e.length===t.length&&e.every((n,i)=>n===t[i]);function Re(e,t,n){k(n<8&&t<e.length,"malformed");let i=e[t]>>5,o=e[t]&31,d=t+1,f=o;if(i===7)return k(o>=20&&o<=22,"malformed"),[[!1,!0,null][o-20],d];if(o>=24){k(o<=26,"malformed");let h=1<<o-24;k(d+h<=e.length,"malformed"),f=0;for(let g of e.subarray(d,d+h))f=f*256+g;k(f>=[24,256,65536][o-24],"malformed"),d+=h}if(i===0)return[f,d];if(i===1)return[-1-f,d];if(i===2||i===3){k(f<=e.length-d,"malformed");let h=e.subarray(d,d+f);return[i===2?h:Yt(h),d+f]}k(i!==6,"malformed");let l=()=>{let[h,g]=Re(e,d,n+1);return d=g,h};if(i===4){let h=[];for(let g=0;g<f;g++)h.push(l());return[h,d]}let p=new Map;for(let h=0;h<f;h++){let g=l();k(["string","number"].includes(typeof g)&&!p.has(g),"malformed"),p.set(g,l())}return[p,d]}function Zt(e){let[t,n]=Re(e,0,0);return k(n===e.length,"malformed"),t}function Yt(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new ee("malformed")}}function Qt(e,{type:t,challenge:n,origin:i}){let o=Yt(e),d;try{d=JSON.parse(o)}catch{throw new ee("malformed")}k(d!==null&&typeof d=="object"&&!Array.isArray(d)&&JSON.stringify(d)===o.replaceAll("\\/","/"),"malformed"),k(d.type===t,"type"),k(typeof n=="string"&&n.length>0&&d.challenge===n,"challenge"),k(typeof i=="string"&&d.origin===i,"origin"),k((d.crossOrigin===void 0||d.crossOrigin===!1)&&d.topOrigin===void 0,"cross_origin")}async function en(e,t,n){k(e.length>=37,"malformed"),k(typeof t=="string"&&t.length>0&&Ze(e.subarray(0,32),await Vt(new TextEncoder().encode(t))),"rp_id");let i=e[32];k(i&1,"user_presence"),k(i&4,"user_verification");let o=!!(i&8),d=!!(i&16);k(o||!d,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);k(!!(i&64)===n,"malformed");let l={signCount:f,backupEligible:o,backupState:d},p=37;if(n){k(e.length>=55,"malformed");let h=e[53]*256+e[54];p=55+h,k(h>=1&&h<=1023&&p<e.length,"credential_id"),l.credentialId=e.subarray(55,p);let[,g]=Re(e,p,0);l.publicKey=e.subarray(p,g),p=g}if(i&128){let[h,g]=Re(e,p,0);k(h instanceof Map,"malformed"),p=g}return k(p===e.length,"malformed"),l}var Ve=2n**256n-2n**224n+2n**192n+2n**96n-1n,Rr=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,Kt=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function vr(e,t){return e<Ve&&t<Ve&&(t*t-e*e*e+3n*e-Rr)%Ve===0n}async function tn(e){let t=Zt(e);k(t instanceof Map,"public_key");let n=(p,h)=>{let g=t.get(p);return k(g instanceof Uint8Array&&(h===void 0||g.length===h),"public_key"),g},i=t.get(3);k(i===-7||i===-257,"algorithm");let o,d,f,l;if(i===-7){k(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let p=n(-2,32),h=n(-3,32);k(vr(Kt(p),Kt(h)),"public_key"),o="raw",d=Uint8Array.from([4,...p,...h]),f={name:"ECDSA",namedCurve:"P-256"}}else{let p=n(-1),h=n(-2);l=p.length,k(t.size===4&&t.get(1)===3&&p.length>=256&&p.length<=512&&p[0]>=(p.length===256?128:1)&&p.at(-1)%2===1&&Ze(h,[1,0,1]),"public_key"),o="jwk",d={kty:"RSA",n:ie(p),e:ie(h)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:i,signatureLength:l,key:await crypto.subtle.importKey(o,d,f,!1,["verify"])}}catch{throw new ee("public_key")}}function $r(e){let t=new Uint8Array(64);k(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let i of[32,64]){let o=e[n+1],d=e.subarray(n+2,n+2+o);k(e[n]===2&&o>=1&&o<=33&&d.length===o,"signature");let f=d[0]===0;k(d[0]<128&&(f?o>1&&d[1]>=128:o<=32),"signature");let l=f?d.subarray(1):d;t.set(l,i-l.length),n+=2+o}return k(n===e.length,"signature"),t}async function Or(e,t,n){let{algorithm:i,signatureLength:o,key:d}=await tn(e),f;i===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},d,$r(t),n):(k(t.length===o,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",d,t,n)),k(f===!0,"signature")}async function nn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:i,origin:o,rpId:d}){Qt(oe(t),{type:"webauthn.create",challenge:i,origin:o});let f=Zt(oe(n));k(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let l=await en(f.get("authData"),d,!0);return k(Ze(l.credentialId,oe(e)),"credential_id"),await tn(l.publicKey),{credentialId:e,publicKey:ie(l.publicKey),signCount:l.signCount,backupEligible:l.backupEligible,backupState:l.backupState}}async function rn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:i,challenge:o,origin:d,rpId:f,passkey:l}){k(typeof l?.credentialId=="string"&&e===l.credentialId,"credential_id");let p=oe(t),h=oe(n);Qt(p,{type:"webauthn.get",challenge:o,origin:d});let{signCount:g,backupEligible:y,backupState:b}=await en(h,f,!1);k(y===l.backupEligible,"backup_flags");let w=new Uint8Array(h.length+32);return w.set(h),w.set(await Vt(p),h.length),await Or(oe(l.publicKey),oe(i),w),k(g>l.signCount||g===0&&l.signCount===0,"counter"),{signCount:g,backupState:b}}var Dr=Object.freeze(["register","confirm","refuse"]),xr=Dr.slice(1),Ye=()=>ie(crypto.getRandomValues(new Uint8Array(32))),an=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ae=async e=>Array.from(await an(e),t=>t.toString(16).padStart(2,"0")).join(""),ve=/^[A-Za-z0-9_-]{43}$/,on=/^[A-Za-z0-9_-]{1,256}$/,Ir=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Qe(e,t,...n){return ie(await an(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Cr(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var De=class extends Error{},U=(e,t)=>{if(!e)throw new De(t)},$e=e=>async t=>{try{return await e(t)}catch(n){return n instanceof De?{kind:"refused",reason:n.message}:n instanceof ee?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function sn({store:e,origin:t,rpId:n,accepts:i=[N.testChange]}){let o=new URL(t);if(o.origin!==t||o.hostname!==n||o.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function d(g){let y=await g;return y.kind==="unknown"&&(y=await e.resolve(y.claimId)),y.kind}async function f(g,y,b,w){let $=await d(g);if($==="won")return null;if($!=="refused")return{kind:$};let v=await e.challenges.retryAfter(y,b,w);return U(v!==null,"store"),{kind:"limited",retryAfter:v}}async function l(g,y){U(on.test(g)&&on.test(y),"input");let b=await e.enrollments.get(g,y);return U(b?.state==="active","enrollment"),U(Cr(b.admin_origin,n),"admin_host"),b}async function p(g,y,b,w){U(xr.includes(w),"purpose"),U(Ir.test(b),"input");let $=await e.operations.get(g,y,b);return U($&&i.includes($.required_action),"operation"),$}let h=(g,y,b)=>Qe(g,y,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:$e(async({tenant:g,site:y,link:b})=>{U(ve.test(b),"input");let w=await l(g,y),$=Ye(),v=await ae(b),q=await Qe($,"register",g,y,v),L=await f(e.challenges.issue({claimId:V(),actor:"passkey-page",tenant:g,site:y,purpose:"register",digest:await ae(q),linkDigest:v,ttl:G.challenge}),g,y,{linkDigest:v});return L||{kind:"ok",nonce:$,adminOrigin:w.admin_origin,options:{challenge:q,rp:{id:n,name:"Pagefeather management at "+o.host},user:{id:Ye(),name:y,displayName:y},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:G.challenge}}}),finishRegistration:$e(async({tenant:g,site:y,link:b,nonce:w,credentialId:$,clientDataJSON:v,attestationObject:q})=>{U(ve.test(b)&&ve.test(w),"input"),await l(g,y);let L=await ae(b),P=await Qe(w,"register",g,y,L),x=await nn({credentialId:$,clientDataJSON:v,attestationObject:q,challenge:P,origin:t,rpId:n}),C=V(),I=await d(e.passkeys.register({claimId:C,tenant:g,site:y,linkDigest:L,challengeDigest:await ae(P),...x,ttl:G.registration}));return U(I!=="refused","store"),I!=="won"?{kind:I}:{kind:"ok",pendingId:C,shortCode:await Je(x.publicKey)}}),beginDecision:$e(async({tenant:g,site:y,operationId:b,purpose:w})=>{let $=await l(g,y),v=await p(g,y,b,w),q=await e.policies.get(g,y),L=Ye(),P=await h(L,w,v),x=await f(e.challenges.issue({claimId:V(),actor:"passkey-page",tenant:g,site:y,purpose:w,digest:await ae(P),operationId:b,ttl:G.challenge}),g,y,{operationId:b});return x||{kind:"ok",nonce:L,options:{challenge:P,rpId:n,allowCredentials:[],userVerification:"required",timeout:G.challenge},change:{operationId:b,changeId:v.change_id,action:v.required_action,request:JSON.parse(v.request),digest:v.digest,created:v.created,expiresAt:v.expires_at,adminOrigin:$.admin_origin,onePersonConfirms:q?.self_confirm===1}}}),finishDecision:$e(async({tenant:g,site:y,operationId:b,purpose:w,nonce:$,credentialId:v,clientDataJSON:q,authenticatorData:L,signature:P})=>{U(ve.test($),"input");let x=await l(g,y),C=await p(g,y,b,w),I=await e.passkeys.get(g,y,v);U(I?.enabled===1,"passkey");let O=await h($,w,C),B=w==="confirm"&&C.required_action===N.testChange&&["running","completed"].includes(C.state),{signCount:Ee,backupState:ye}=await rn({credentialId:v,clientDataJSON:q,authenticatorData:L,signature:P,challenge:O,origin:t,rpId:n,passkey:{credentialId:I.credential_id,publicKey:I.public_key,signCount:B?0:I.sign_count,backupEligible:I.backup_eligible===1}});if(B)U(await e.challenges.startedWith({tenant:g,site:y,operationId:b,challengeDigest:await ae(O),credentialId:v}),"store");else{w==="confirm"&&await e.operations.completeLeftTest({tenant:g,site:y});let re=await d(e.challenges[w]({claimId:V(),tenant:g,site:y,operationId:b,challengeDigest:await ae(O),credentialId:v,signCount:Ee,backupState:ye}));if(U(re!=="refused","store"),re!=="won")return{kind:re}}let ne="refused";return w==="confirm"&&(ne=(await Jt(e,{tenant:g,site:y,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:C.change_id,state:ne,final:ne!=="running",adminOrigin:x.admin_origin}})})}var Lr={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},cn=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),te=(e,t)=>cn(Lr[e],{error:{kind:e,retryAfter:t}}),Mr=16384;async function Hr(e){let t=e.body?.getReader(),n=[],i=0;for(;t;){let{done:f,value:l}=await t.read();if(f)break;if(i+=l.length,i>Mr)return t.cancel().catch(()=>{}),null;n.push(l)}let o=new Uint8Array(i),d=0;for(let f of n)o.set(f,d),d+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(o)}var Oe=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(i,{flow:o,params:{tenant:d,site:f}}){if(i.method!=="POST")return te("method_not_allowed");if(i.headers.has("authorization")||new URL(i.url).search)return te("invalid_request");if(i.headers.get("sec-fetch-site")!=="same-origin"||i.headers.get("origin")!==o.origin)return te("wrong_origin");if(i.headers.get("content-type")!=="application/json")return te("unsupported_media_type");let l;try{let y=await Hr(i);if(y===null)return te("too_large");if(l=JSON.parse(y),JSON.stringify(l)!==y||Object.keys(l).sort().join()!==[...n].sort().join()||!Object.values(l).every(b=>typeof b=="string"))return te("invalid_request")}catch{return te("invalid_request")}let p=await o[t]({...l,tenant:d,site:f});if(p.kind!=="ok")return te(p.kind,p.retryAfter);let{kind:h,...g}=p;return cn(200,g)}}),dn=Object.freeze([Oe("registration/begin","beginRegistration",["link"]),Oe("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Oe("decision/begin","beginDecision",["operationId","purpose"]),Oe("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var Wr=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),et="text/javascript; charset=utf-8",qr=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",Ot]],["/assets/pages/ui.js",[et,Dt]],["/assets/pages/register.js",[et,xt]],["/assets/pages/confirm.js",[et,It]]]),Fr={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},se=e=>String(e).replace(/[&<>"']/g,t=>Fr[t]);function un({title:e,module:t,data:n,main:i}){let o=Object.entries(n).map(([d,f])=>" data-"+d+'="'+se(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${se(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${se(t)}"><\/script>
</head>
<body>
<main${o.join("")}>
<h1>${se(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${i}
</main>
</body>
</html>
`}var pn=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",fn=(e,t)=>`<dt>Tenant</dt><dd class="stored">${se(e)}</dd>
<dt>Site</dt><dd class="stored">${se(t)}</dd>`,jr=(e,t,n)=>un({title:"Register a passkey",module:"register.js",data:{api:pn(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${se(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${fn(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),Ur=(e,t,n)=>un({title:"Confirm a change",module:"confirm.js",data:{api:pn(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${fn(e,t)}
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
</section>`}),xe="([A-Za-z0-9_-]{1,256})",Pr="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Br=new RegExp("^/changes/"+xe+"/"+xe+"/"+Pr+"$"),zr=dn.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",xe).replace("{site}",xe)+"$")})),mn=(e,t)=>new Response(t,{headers:{...Wr,"content-type":e}}),ln=e=>mn("text/html; charset=utf-8",e);function hn({flow:e}){return async t=>{let n=new URL(t.url).pathname;for(let{route:d,pattern:f}of zr){let l=f.exec(n);if(l)return await d.handle(t,{flow:e,params:{tenant:l[1],site:l[2]}})}if(t.method!=="GET")return null;let i=qr.get(n);if(i)return mn(...i);let o=Lt.exec(n);return o?ln(jr(e,o[1],o[2])):(o=Br.exec(n),o?ln(Ur(o[1],o[2],o[3])):null)}}var he=Object.freeze(['{"command":"test-change"}']),Ie=1024,Xr=36e5,J=(e,t)=>[e,{error:{kind:t}}];async function Gr(e){let t=e.body?.getReader(),n=new Uint8Array(Ie),i=0;for(;t;){let{done:o,value:d}=await t.read();if(o)break;if(i+d.length>Ie)return t.cancel().catch(()=>{}),null;n.set(d,i),i+=d.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,i))}async function gn(e,t){if(new URL(e.url).search)return J(400,"invalid_query");let n;try{n=await Gr(e)}catch{return J(400,"invalid_request")}return n===null?J(413,"too_large"):t.includes(n)?null:J(400,"invalid_request")}async function Jr(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),i=>i.toString(16).padStart(2,"0")).join("")}async function En(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var tt=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function yn(e,{tenant:t,site:n,caller:i,request:o}){if(o.headers.get("content-type")!=="application/json")return J(415,"unsupported_media_type");let d=await gn(o,he);if(d)return d;let f=o.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return J(400,"invalid_idempotency_key");let l=await e.enrollments.get(t,n),p=await e.policies.get(t,n),h=await En(e,e.operations.submit({claimId:V(),tenant:t,site:n,key:f,request:he[0],action:N.testChange,requesterDigest:i.digest,ttl:Xr,changeId:await Jr(i.principal,f),enrollmentRevision:l?.revision??1,policyRevision:p?.revision??1}));if(h.kind==="won")return[201,{operationId:h.claimId,state:"queued"}];if(h.kind==="existing")return[200,{operationId:h.operation.id,state:h.operation.state}];if(h.kind==="limited")return[...J(429,"limited"),{"retry-after":String(Math.ceil(h.retryAfter/1e3))}];let g={conflict:409,refused:409}[h.kind];return g?J(g,h.kind):J(503,"store_unavailable")}async function bn(e,{tenant:t,site:n,id:i,caller:o,request:d}){let f=await gn(d,[""]);if(f)return f;let l=await e.operations.get(t,n,i);if(!tt(l,o))return J(404,"not_found");let p=[200,{operationId:i,state:"cancelled"}];if(l.state==="cancelled")return p;let{kind:h}=await En(e,e.operations.cancel({claimId:V(),tenant:t,site:n,operationId:i,requesterDigest:o.digest}));return h==="won"?p:h==="refused"?J(409,"refused"):J(503,"store_unavailable")}var kn=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead}],Kr={operationId:{type:"string"},state:{type:"string"}},wn={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+Ie+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},nt=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Kr}}}}),Vr=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+he.join(" or "),enum:he.map(e=>JSON.parse(e))}}}},responses:{...wn,200:nt("The operation of an earlier request with this key"),201:nt("Queued. A passkey must confirm it"),409:{description:"Refused, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...wn,200:nt("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function Zr({writes:e=!1}={}){let t={};for(let n of kn){let i=[...n.path.matchAll(/\{(\w+)\}/g)].map(o=>({name:o[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&i.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:i,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:i,...o}of e?Vr:[]){let d=[...n.matchAll(/\{(\w+)\}/g)].map(f=>({name:f[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...d,...i],security:[{bearer:[]}],...o}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function An(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?fe(JSON.parse(e.result)):null),n}function H(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function Sn({auth:e,operations:t,siteStatus:n,writeStore:i,origin:o}){let d=i&&o?.rpId?hn({flow:sn({store:i,origin:o.origin,rpId:o.rpId})}):void 0,f=async(p,h,g,y)=>{let b=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(p.headers.get("authorization")??"")?.[1];return vt(e,b,{tenant:h,site:g,action:y})},l=({kind:p})=>H({unauthenticated:401,forbidden:403,store_unavailable:503}[p]??503,{error:{kind:p}});return async p=>{let h=await d?.(p);if(h)return h;let g=new URL(p.url).pathname;if(p.method==="GET"&&g==="/api/v1/health")return H(200,{version:"1",status:"ok"});if(p.method==="GET"&&g==="/api/v1/openapi.json")return H(200,Zr({writes:!!i}));let y=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(g);if(p.method==="GET"&&y){let[,x,C]=y,I=kn.find(B=>B.path.endsWith("/status")),O=await f(p,x,C,I.action);if(!O.allowed)return l(O);if(new URL(p.url).search||p.body)return H(400,{error:{kind:"invalid_query"}});if(!n)return H(503,{error:{kind:"unavailable"}});try{let B=await n(x,C,{signal:p.signal,principal:O.principal,digest:O.digest});return B.kind==="not_found"?H(404,{error:{kind:"not_found"}}):B.kind!=="status"?H(503,{error:{kind:B.kind}}):H(200,B)}catch{return H(503,{error:{kind:"unavailable"}})}}let b=i&&p.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(g);if(b){let[,x,C,I]=b,O=await f(p,x,C,N.testChange);if(!O.allowed)return l(O);try{return H(...await(I?bn:yn)(i,{tenant:x,site:C,id:I,caller:O,request:p}))}catch{return H(503,{error:{kind:"store_unavailable"}})}}let w=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(g);if(p.method!=="GET"||!w)return H(404,{error:{kind:"not_found"}});let[,$,v,q]=w,L=await f(p,$,v,N.operationsRead),P=i&&q&&L.kind==="forbidden"?await f(p,$,v,N.testChange):L;if(!P.allowed)return l(P);try{if(q){let O=await t.get($,v,q);return O&&(L.allowed||tt(O,P))?H(200,An(O,!0)):H(404,{error:{kind:"not_found"}})}let x=new URL(p.url).searchParams,C=x.get("limit");if([...x.keys()].some(O=>!["limit","cursor"].includes(O))||C!==null&&!/^[0-9]{1,3}$/.test(C))return H(400,{error:{kind:"invalid_query"}});let I;try{I=await t.historyPage($,v,{limit:C===null?50:Number(C),cursor:x.get("cursor")})}catch(O){if(["Invalid limit","Invalid cursor"].includes(O.message))return H(400,{error:{kind:"invalid_query"}});throw O}return H(200,{operations:I.operations.map(O=>An(O)),nextCursor:I.nextCursor})}catch{return H(503,{error:{kind:"store_unavailable"}})}}}function _n(e,{share:t=!0}={}){let n=new Map;return async(i,o,{signal:d,principal:f,digest:l}={})=>{let p=JSON.stringify([i,o]);if(d?.aborted)return{kind:"unknown"};let h=n.get(p);if(!h){let b=[...n.values()].filter(w=>w.tenant===i).length;if(n.size>=4||b>=2)return{kind:"busy"};h=Object.assign(new Set,{tenant:i}),n.set(p,h)}if(h.size>=32||[...h].some(b=>b.controller.signal.aborted))return{kind:"busy"};let g=t?h.values().next().value:void 0;if(!g){let b=new AbortController,w=Promise.resolve().then(()=>e(i,o,{signal:b.signal,principal:f,digest:l})).finally(()=>{h.delete(g),h.size===0&&n.delete(p)});g={controller:b,promise:w,callers:0},h.add(g)}g.callers++;let y;try{if(!d)return await g.promise;let b=new Promise(w=>{y=()=>w({kind:"unknown"}),d.addEventListener("abort",y,{once:!0}),d.aborted&&y()});return await Promise.race([g.promise,b])}finally{y&&d.removeEventListener("abort",y),g.callers--,g.callers===0&&d?.aborted&&g.controller.abort()}}}var Yr=["completed","failed","refused","partial"],Qr=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function Tn(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Yr[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Qr.includes(n.error?.kind)))return{kind:"unknown"};let i={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(i.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:i}}var eo=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function Nn({auth:e,operations:t,executor:n,revision:i,writeStore:o,origin:d}={}){let f=eo(i)&&typeof n?.status=="function"?_n(async(p,h,{signal:g,principal:y,digest:b})=>{let w=await n.status({tenant:p,site:h,principal:y,digest:b,command:"site status",revision:i},{signal:g});return Tn(w,h)},{share:!1}):void 0;return Sn({auth:e,operations:t,siteStatus:f&&((p,h,g)=>f(p,h,{...g,signal:AbortSignal.any([g.signal,AbortSignal.timeout(12e3)])})),writeStore:o,origin:d})}var to="private, no-store, no-cache, max-age=0",no={"cache-control":to,"cdn-cache-control":"no-store","surrogate-control":"no-store"},ro={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},Ce="PF_MANAGEMENT_WRITES",rt="test-change",ge=e=>e===rt,Rn=(e,t)=>!e||ge(t)?e:qt(e),oo=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function Le(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!oo.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function vn(e){let t=new Headers(e.headers);for(let[n,i]of Object.entries(no))t.set(n,i);t.set("x-content-type-options","nosniff");for(let[n,i]of Object.entries(ro))t.has(n)||t.set(n,i);return new Response(e.body,{status:e.status,headers:t})}function ue(e,t){return vn(Response.json({error:{kind:t}},{status:e}))}function $n({origin:e,handler:t,accepts:n=()=>!0}){return async i=>{if(!e)return ue(503,"origin_not_configured");let o=null;try{o=new URL(i.url).origin}catch{}if(o!==e.origin||!n(i))return ue(421,"wrong_origin");try{return vn(await t(i))}catch{return ue(503,"unavailable")}}}function On(e,t){return e&&t?t(e):{}}var Me="PF_MANAGEMENT_STORE_ID",He="PF_MANAGEMENT_GENERATION";var Dn=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var xn=e=>Dn(e)||e.some(t=>/^BUNNY[A-Z0-9_]*KEY$/i.test(t)),In="PF_MANAGEMENT_DB_URL",Cn="PF_MANAGEMENT_DB_TOKEN";function io({origin:e,driver:t,createStore:n,writes:i,environmentNames:o,...d}={}){if(!Array.isArray(o))return()=>Promise.resolve(ue(503,"environment_unreadable"));if(xn(o))return()=>Promise.resolve(ue(503,"forbidden_credential"));let f={...d,...On(Rn(t,i),n)},l=Le(e);return $n({origin:l,handler:Nn({...f,origin:l,writeStore:ge(i)?f:void 0})})}function Ln(e,t){return e.net.http.serve(io(t))}var ao=!1,Hn=e=>Xe(uo(e),ao),so=15e3,We=e=>({type:"ok",step:e}),co=e=>e===null?{type:"null"}:typeof e=="string"?{type:"text",value:e}:{type:"integer",value:String(e)};function lo(e){if(e?.type==="null")return null;if(e?.type==="text"&&typeof e.value=="string")return e.value;let t=e?.type==="integer"?Number(e.value):NaN;if(!Number.isSafeInteger(t))throw new Error("Invalid SQL value");return t}function Mn(e){if(!Array.isArray(e?.cols)||!Array.isArray(e.rows)||!Number.isSafeInteger(e.affected_row_count))throw new Error("Invalid SQL result");return{rows:e.rows.map(t=>Object.fromEntries(e.cols.map((n,i)=>[n.name,lo(t[i])]))),changes:e.cols.length?0:e.affected_row_count}}function uo({endpoint:e,token:t,fetcher:n=fetch,timeout:i=so}){let o=new URL(e);if(o.protocol!=="https:"||o.port||o.username||o.password||o.search||o.hash||o.pathname!=="/v2/pipeline"||!/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(o.hostname)||!t)throw new Error("Invalid Bunny database configuration");async function d(f,l,p){let h=[{stmt:{sql:f}}];for(let{sql:q,params:L}of l)h.push({condition:We(h.length-1),stmt:{sql:q,args:L.map(co)}});let g=h.length;h.push({condition:We(g-1),stmt:{sql:p}}),p==="COMMIT"&&h.push({condition:{type:"and",conds:[We(0),{type:"not",cond:We(g)}]},stmt:{sql:"ROLLBACK"}});let y=await n(o,{method:"POST",redirect:"error",signal:AbortSignal.timeout(i),headers:{authorization:"Bearer "+t,"content-type":"application/json"},body:JSON.stringify({baton:null,requests:[{type:"batch",batch:{steps:h}},{type:"close"}]})});if(y.status===401||y.status===403)throw new W("unavailable");if(!y.ok)throw new Error("Database unavailable");let b=await y.json(),w=b.results?.[0]?.type==="ok"&&b.results[0].response?.type==="batch"?b.results[0].response.result:null,{step_results:$,step_errors:v}=w??{};if($?.length!==h.length||v?.length!==h.length)throw new Error("Invalid SQL result");return{results:$,errors:v,last:g}}return{async atomic(f){if(!Array.isArray(f)||!f.length)throw new W("unavailable");f.forEach(Se);try{let{results:l,errors:p,last:h}=await d("BEGIN IMMEDIATE",f,"COMMIT");if(l[h])return l.slice(1,h).map(Mn);if(p[h])throw new Error("Commit failed");let g=p.find(Boolean);throw g?new W(Ft("constraint "+g.message),{cause:g}):new Error("Invalid SQL result")}catch(l){throw l instanceof W?l:new W("unknown",{cause:l})}},async read(f){Se(f);try{let{results:l,last:p}=await d("BEGIN",[f],"ROLLBACK");if(!l[1]||!l[p])throw new Error("Read failed");return{rows:Mn(l[1]).rows,changes:0}}catch(l){throw l instanceof W?l:new W("unavailable",{cause:l})}}}}var ot=2,po="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",fo=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),mo=`SELECT type, name, tbl_name, trim(replace(replace(replace(${fo}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function ho(e){let{rows:t}=await e.read({sql:mo+" ORDER BY type, name",params:[]});if(!t.length)throw new W("unavailable");let n=t.map(o=>[o.type,o.name,o.tbl_name,o.sql]),i=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(i),o=>o.toString(16).padStart(2,"0")).join("")}async function Wn(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function qn(e){if(await ho(e)!==po)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+ot)}async function go(e,{storeId:t,generation:n}){if(await Wn(e)!==ot)throw new Error("unsupported_schema");if(await qn(e),!await Gt(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function Fn({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let i;try{i=Ke(n,{storeId:e,generation:Number(t)})}catch{return{}}let o,d=()=>o??=go(n,{storeId:e,generation:Number(t)}).catch(l=>{throw o=void 0,l}),f=(l,p)=>typeof l[p]!="function"?Object.fromEntries(Object.keys(l[p]).map(h=>[h,f(l[p],h)])):async(...h)=>(await d(),l[p](...h));return Object.fromEntries(Object.keys(i).map(l=>[l,f(i,l)]))}}function jn(e,{fetcher:t}={}){let n;try{let i=new URL(e(In)).hostname.toLowerCase();n=Hn({endpoint:`https://${i}/v2/pipeline`,token:e(Cn),fetcher:t})}catch{}return{driver:n,createStore:Fn({storeId:e(Me),generation:e(He)})}}var Un=null;try{Un=Object.keys(Deno.env.toObject())}catch{}var it=e=>{try{return Deno.env.get(e)}catch{return}};Ln(ze,{origin:it("PF_MANAGEMENT_ORIGIN"),writes:it(Ce),environmentNames:Un,...jn(it)});
