var hr=Object.defineProperty;var mr=(e,t)=>{for(var n in t)hr(e,n,{get:t[n],enumerable:!0})};var Qe={};mr(Qe,{net:()=>_t});var Er=Object.defineProperty,le=(e,t)=>{for(var n in t)Er(e,n,{get:t[n],enumerable:!0})},_t={};le(_t,{http:()=>Ct,ip:()=>vt,socketAddr:()=>$t,tcp:()=>Rt});var Rt={};le(Rt,{bind:()=>Ze,isTcpListener:()=>Ve,toString:()=>kr,unstable_local_addr:()=>It,unstable_new:()=>Ye});var Nt=e=>(e=e.toLowerCase(),e.includes("ios")?"iOS":e==="android"?"Android":e==="darwin"?"MacOS":e==="win32"?"Windows":e==="freebsd"?"FreeBSD":e==="openbsd"?"OpenBSD":e==="linux"?"Linux":e?`Other:${e}`:"Unknown"),Ke=()=>{if(typeof Bunny<"u")return{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"bunny",runtime_version:"unknown"};if(typeof Deno<"u"&&Deno.build!=null)return{_tag:"_Platform",version:"0.13.0",name:Nt(Deno.build.os),runtime:"deno",runtime_version:typeof Deno.version=="string"?Deno.version:Deno.version?.deno??"unknown"};let e=globalThis.process;return Object.prototype.toString.call(typeof e<"u"?e:0)==="[object process]"?{_tag:"_Platform",version:"0.13.0",name:Nt(e.platform),runtime:"node",runtime_version:e.version}:{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"unknown",runtime_version:"unknown"}},$t={};le($t,{InvalidAddr:()=>Sr,isV4:()=>xt,v4:()=>Q});var Q={};le(Q,{ip:()=>br,port:()=>yr,tryFromString:()=>wr});var vt={};le(vt,{toString:()=>Dt,tryParseFromString:()=>Ot});function Dt(e){return`${e[0]}.${e[1]}.${e[2]}.${e[3]}`}function Ot(e){let t=e.split(".").map(Number);return t.length!==4||t.some(n=>isNaN(n)||n<0||n>255)?new SyntaxError("Invalid IP address"):[t[0],t[1],t[2],t[3]]}function yr(e){return e.port}function br(e){return e.ip}function wr(e){let t=e.split(":");if(t.length!==2)return new SyntaxError("Invalid SocketAddrV4 address");let n=Ot(t[0]);if(n instanceof SyntaxError)return n;let s=Number(t[1]);return isNaN(s)||s<0||s>65535?new SyntaxError("Invalid Port"):{_tag:"SocketAddrV4",port:s,ip:n}}function xt(e){return e._tag==="SocketAddrV4"}var Ar=Symbol("invalidAddr"),Sr=class extends Error{_guard=Ar;constructor(e){super(e),this.name="InvalidAddr"}toString(){return`${this.name}: ${this.message}`}};function Ve(e){return e instanceof Object&&e._tag==="TcpListener"}function It(e){return e.addr}function kr(e){switch(e.addr._tag){case"SocketAddrV4":return`${Q.ip(e.addr).join(".")}:${Q.port(e.addr)}`;case"NoAddr":return"No addr associated to this listener. You should be running in a controlled environment."}}function Ye(){switch(Ke().runtime){case"bunny":return{_tag:"TcpListener",addr:{_tag:"NoAddr"}};default:return{_tag:"TcpListener",addr:{_tag:"SocketAddrV4",port:8080,ip:[127,0,0,1]}}}}function Ze(e){return{_tag:"TcpListener",addr:e}}var Ct={};le(Ct,{internal_buildPullZoneHandler:()=>Lt,serve:()=>Ht,servePullZone:()=>Tr});var Nr={get:()=>{}},qo=new Proxy({},Nr);function _e(e){return e instanceof Response}function Tt(e){return e instanceof Request}function Lt(e,t,n="node"){let s=async(a,p)=>{let g={status:a.status,statusText:a.statusText,headers:p};if(n==="node"&&p.get("content-type")==="text/html"&&a.body!==null){let f=await a.text();return p.delete("content-encoding"),new Response(f,g)}return new Response(a.body,g)};return async a=>{let p=new URL(a.url),g=new URL(e);p.protocol=g.protocol,p.hostname=g.hostname,p.port=g.port;let f=new Request(p,a);for(let b of t.onClientRequest){let A=await b({request:f});if(_e(A))return A;Tt(A)&&(f=A)}let h,m=!1;for(let b of t.onOriginRequest){let A=await b({request:f});if(_e(A)){h=A,m=!0;break}Tt(A)&&(f=A)}h===void 0&&(h=await fetch(f));let l=new Headers;for(let[b,A]of h.headers.entries())l.set(b,A);let y=await s(h,l);if(!m)for(let b of t.onOriginResponse){let A=await b({request:f,response:y});_e(A)&&(y=A)}for(let b of t.onClientResponse){let A=await b({request:f,response:y});_e(A)&&(y=A)}return y}}function Mt(e){if(typeof e=="object"&&e!==null){let t=e.port;return t!==void 0&&typeof t=="number"&&e.hostname!==void 0}return!1}function Ht(e,t){let n,s;if(Mt(e)){let p=Q.tryFromString(`${e.hostname}:${e.port}`);if(p instanceof Error)throw p;s=Ze(p),n=t}else Ve(e)?(n=t,s=e):(n=e,s=Ye());if(n===void 0)throw new Error("An issue happened.");switch(Ke().runtime){case"bunny":return Bunny.v1.serve(n),{};case"node":return(void 0)(s,n);case"deno":{let p=It(s);if(!xt(p))throw new Error("An issue happened with the addr.");let g=Q.port(p),f=Dt(Q.ip(p));return Deno.serve({port:g,hostname:f},n),{}}case"unknown":return{}}}function Tr(e,t){let n,s={url:"https://bunny.net"};if(t&&(s=t),Mt(e)){let l=Q.tryFromString(`${e.hostname}:${e.port}`);if(l instanceof Error)throw l;n=Ze(l)}else Ve(e)?n=e:(e&&(s=e),n=Ye());let a=[],p=[],g=[],f=[],h=Ke();switch(h.runtime){case"bunny":{Bunny.v1.registerMiddlewares({onOriginRequest:a,onOriginResponse:p,onClientRequest:g,onClientResponse:f});break}default:{let l=Lt(s.url,{onClientRequest:g,onOriginRequest:a,onOriginResponse:p,onClientResponse:f},h.runtime==="node"?"node":"deno");Ht(n,l)}}let m={};return m.onOriginResponse=l=>(p.push(l),m),m.onOriginRequest=l=>(a.push(l),m),m.onClientResponse=l=>(f.push(l),m),m.onClientRequest=l=>(g.push(l),m),m}var T=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),Re=Object.freeze([T.packagesWrite,T.testChange]),ge=Object.freeze([T.write,T.restore,T.remove,T.deleteData]),he=JSON.stringify({command:"test-change"}),_r=new Map([["write",T.write],["restore",T.restore],["remove",T.remove],["delete_data",T.deleteData]]);function Wt(e){try{return _r.get(JSON.parse(e)?.command)??null}catch{return null}}var Rr=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function me(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Rr.has(e.error?.kind)?e.error.kind:"execution"}),t}async function jt(e,t,n,s){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let a=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),p=Array.from(new Uint8Array(a),g=>g.toString(16).padStart(2,"0")).join("");return await qt(e,p,n,s)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function qt(e,t,{tenant:n,site:s,action:a},p){let g;try{g=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!g||g.revokedAt!==null||!Number.isFinite(g.expiresAt)||g.expiresAt<=(p??Date.now()))return{allowed:!1,kind:"unauthenticated"};let f=h=>typeof h=="string"&&h.length>0;return!f(g.tenant)||!f(g.principal)||!Array.isArray(g.grants)||g.grants.some(h=>!h||typeof h!="object"||!f(h.action)||!(h.site===null||f(h.site)))?{allowed:!1,kind:"store_unavailable"}:!f(n)||g.tenant!==n||!f(a)||!(s===null||f(s))||!g.grants.some(h=>h.action===a&&h.site===s)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:g.principal,tenant:g.tenant}}var Ft=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`;var zt="([A-Za-z0-9_-]{1,256})";var Xt=new RegExp("^/passkeys/register/"+zt+"/"+zt+"$");function Gt(e,t,{limit:n=50,cursor:s=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let a=null;if(s!==null){if(typeof s!="string"||s.length>256||!/^[A-Za-z0-9_-]+$/.test(s))throw new Error("Invalid cursor");try{a=JSON.parse(atob(s.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(a)||a.length!==2||!Number.isSafeInteger(a[0])||typeof a[1]!="string"||!/^[a-f0-9-]{36}$/.test(a[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(a?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...a?[a[0],a[0],a[1]]:[],n+1],page(p){let g=p.slice(0,n),f=g.at(-1);return{operations:g,nextCursor:p.length<=n?null:btoa(JSON.stringify([f.created,f.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function Jt(e,t=""){return{async lookup(n){let s=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(s.length!==1)return null;let a=s[0];if(!["tenant","principal","expires_at","revoked_at"].every(g=>Object.hasOwn(a,g)))throw new Error("Invalid token row");let p=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[a.tenant,a.principal]);return{tenant:a.tenant,principal:a.principal,expiresAt:a.expires_at,revokedAt:a.revoked_at,grants:p}}}}var re=Object.freeze({any:"any",testChange:"test-change"}),W=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function $e(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new W("unavailable",{cause:new Error("Invalid statement")});return e}var Kt=new WeakSet;function d(e,...t){let n=e[0],s=[];t.forEach((p,g)=>{if(p!==null&&typeof p=="object"){if(!Kt.has(p))throw new Error("Invalid SQL value");n+=p.sql,s.push(...p.params)}else n+="?",s.push(p);n+=e[g+1]});let a=Object.freeze({sql:n,params:Object.freeze(s)});return Kt.add(a),a}var _=d`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,$r=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function vr(e){let t=$e(e).sql.replace($r," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new W("unavailable",{cause:new Error("This statement is not a read")});return e}function et(e,t){return Object.freeze({work:e.work,read:async n=>e.read(vr(n)),atomic:async n=>{if(t!==!0)throw new W("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var Vt=e=>et(e,!1),Yt=e=>/constraint/i.test(e)?"unavailable":"unknown";var X=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Dr=5,Or=20,xr=60,Ir=5,Cr=15,Zt=36e5,Lr=10,Mr=864e5,Hr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),sn=Object.values(T),Wr=[T.operationsRead,T.siteRead,T.preflight,T.approve],jr=sn.filter(e=>!Wr.includes(e)),qr=["completed","refused","failed","partial"],Fr={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:Hr,action:e=>sn.includes(e),writeAction:e=>jr.includes(e),outcome:e=>qr.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function S(e,t){for(let[n,s]of Object.entries(t))if(!Fr[s](e?.[n]))throw new Error("Invalid store input: "+n)}function ue(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return d`${_} + ${e}`}async function Ie(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function rt(e){return(await Ie(e)).slice(0,16).match(/.{4}/g).join("-")}var an=e=>Ie(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),Ur=(e,t)=>Ie(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),Pr=Object.freeze({count:0,last:null,full:null});async function Br({count:e,last:t,full:n},s){return s.previous!==t?{reason:"previous"}:s.digest!==await an(s)?{reason:"digest"}:{count:e+1,last:s.digest,full:await Ur(n,s)}}var nt=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),cn=e=>d([`(${e.map(t=>`'${t}'`).join(", ")})`]),xe=d`(SELECT event FROM audit WHERE event IN ${cn(Object.keys(nt))} ORDER BY seq DESC LIMIT 1)`,Qt=d`COALESCE(${xe}, 'none') NOT IN ${cn(Object.keys(nt).filter(e=>nt[e]))}`,en=d`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,tn=e=>({optional:d`UPDATE tokens SET revoked_at = ${_} WHERE revoked_at IS NULL AND ${e}`}),ve=e=>d`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,V=()=>crypto.randomUUID(),K=(...e)=>e.reduce((t,n)=>d`${t} AND ${n}`),Ee=({token:e,tenant:t,principal:n,site:s,action:a})=>d`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${_} AND g.site = ${s} AND g.action = ${a})`,nn=e=>d`(SELECT principal FROM tokens WHERE digest = ${e})`,tt=Ee({token:d`o.requester_token`,tenant:d`o.tenant`,principal:d`o.principal`,site:d`o.site`,action:d`o.required_action`}),zr=d`(${Re[0]}, ${Re[1]})`,rn=d`o.required_action IN (${ge[0]}, ${ge[1]},
  ${ge[2]}, ${ge[3]})`,Xr=d`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,De=d`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${zr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Oe=d`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${_}`,on=d`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function dn(e,{storeId:t,generation:n}){let s=await ot(e,{storeId:t,generation:n}).writers.get();return s?.store_id===t&&s.generation===n}function Gr(e,{storeId:t,generation:n}){S({storeId:t,generation:n},{storeId:"id",generation:"positive"});let s=d`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:a}=e,p=(i,o)=>a===re.any||a===re.testChange&&i===T.testChange&&o===he,g=a===re.any?d`1 = 1`:a===re.testChange?d`o.required_action = ${T.testChange} AND o.request = ${he}`:d`1 = 0`,f=async i=>(await e.read(i)).rows,h=async i=>(await f(i))[0]??null;async function m({claimId:i,event:o,tenant:r=null,site:c=null,subject:u,actor:E},w,k,R){S({claimId:i},{claimId:"uuid"}),typeof E=="string"?(S({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let I=await an({claim_id:i,event:o,tenant:r,site:c,subject:u,actor:E}),q=d`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${i})`,M=[d`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${i}, ${r}, ${c}, ${o}, ${u}, ${E}, ${_}, ${I},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${R} AND ${w}`,d`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${q}`];for(let U of k(q,i)){if(U.optional){M.push(U.optional);continue}M.push(U,d`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${q}`)}let Y;try{Y=await e.atomic(M)}catch(U){if(!(U instanceof W)||U.kind!=="unavailable")return{kind:"unknown",claimId:i};try{return{kind:(await h(d`SELECT digest FROM audit WHERE claim_id = ${i}`))?.digest===I?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:i}}}let B=Array.isArray(Y)&&Y.length===M.length?Y[0]?.changes:null;return B===1?{kind:"won",claimId:i}:B===0?{kind:"refused"}:{kind:"unknown",claimId:i}}async function l(i,o,r,c=s){let u=await m(i,o,r,c);return u.kind==="stored"?{kind:"unknown",claimId:i.claimId}:u}let y={tenant:"id",site:"id"},b=(i,o,r,c)=>d`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${i} AND o.site = ${o} AND ${c})`,A={add({claimId:i,actor:o,tenant:r}){return S({actor:o,tenant:r},{actor:"id",tenant:"id"}),l({claimId:i,event:"tenant.add",tenant:r,subject:r,actor:o},d`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,c=>[d`INSERT INTO tenants (id) SELECT ${r} WHERE ${c}`])},list:()=>f(d`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${_}) AS tokens
      FROM tenants t ORDER BY t.id`)},v=i=>d`EXISTS (SELECT 1 FROM tenants WHERE id = ${i})`,$={add({claimId:i,actor:o,tenant:r,principal:c}){return S({actor:o,tenant:r,principal:c},{actor:"id",tenant:"id",principal:"id"}),l({claimId:i,event:"principal.add",tenant:r,subject:c,actor:o},d`${v(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})`,u=>[d`INSERT INTO principals (tenant, id) SELECT ${r}, ${c} WHERE ${u}`])}},j={add({claimId:i,actor:o,tenant:r,site:c}){return S({actor:o,tenant:r,site:c},{actor:"id",...y}),l({claimId:i,event:"site.add",tenant:r,site:c,subject:c,actor:o},d`${v(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})`,u=>[d`INSERT INTO sites (tenant, id) SELECT ${r}, ${c} WHERE ${u}`])},list:i=>f(d`SELECT tenant, id FROM sites WHERE tenant = ${i} ORDER BY id`)},L={issue({claimId:i,actor:o,tenant:r,principal:c,digest:u,ttl:E}){S({actor:o,tenant:r,principal:c,digest:u},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let w=ue(E,X.token);return l({claimId:i,event:"token.issue",tenant:r,subject:u,actor:o},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${u})`,k=>[d`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${u}, ${r}, ${c}, ${w} WHERE ${k}`])},revoke({claimId:i,actor:o,tenant:r,digest:c}){return S({actor:o,tenant:r,digest:c},{actor:"id",tenant:"id",digest:"digest"}),l({claimId:i,event:"token.revoke",tenant:r,subject:c,actor:o},d`EXISTS (SELECT 1 FROM tokens WHERE digest = ${c} AND tenant = ${r} AND revoked_at IS NULL)`,u=>[d`UPDATE tokens SET revoked_at = ${_} WHERE digest = ${c} AND ${u}`])},list:i=>f(d`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${i} ORDER BY t.principal, t.digest`)};function F({actor:i,tenant:o,principal:r,site:c,action:u}){return S({actor:i,tenant:o,principal:r,action:u},{actor:"id",tenant:"id",principal:"id",action:"action"}),c!==null&&S({site:c},{site:"id"}),{subject:JSON.stringify([r,c,u]),match:d`tenant = ${o} AND principal = ${r} AND site IS ${c} AND action = ${u}`}}let C={list:(i,o)=>f(d`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${i} AND site IS ${o} ORDER BY principal, action`),add(i){let{claimId:o,actor:r,tenant:c,principal:u,site:E,action:w}=i,{subject:k,match:R}=F(i);return l({claimId:o,event:"grant.add",tenant:c,site:E,subject:k,actor:r},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${c} AND id = ${u})
          AND (${E} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${c} AND id = ${E}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${R})`,I=>[d`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${c}, ${u}, ${E}, ${w} WHERE ${I}`])},remove(i){let{claimId:o,actor:r,tenant:c,site:u}=i,{subject:E,match:w}=F(i);return l({claimId:o,event:"grant.remove",tenant:c,site:u,subject:E,actor:r},d`EXISTS (SELECT 1 FROM grants WHERE ${w})`,k=>[d`DELETE FROM grants WHERE ${w} AND ${k}`])}},O={get:(i,o)=>h(d`SELECT * FROM enrollments WHERE tenant = ${i} AND site = ${o}`),set({claimId:i,actor:o,tenant:r,site:c,adminOrigin:u,state:E,expectedRevision:w,resume:k=!1}){if(S({actor:o,tenant:r,site:c,adminOrigin:u,expectedRevision:w},{actor:"id",...y,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||k&&E!=="active")throw new Error("Invalid store input: state");return l({claimId:i,event:"enrollment."+(k?"resumed":E),tenant:r,site:c,subject:u,actor:o},K(d`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${c}), 0) = ${w}`,...k?[d`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${c}
            AND state = 'suspended' AND admin_origin = ${u})`]:[]),R=>[d`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${c}, ${u}, 1, ${E} WHERE ${R}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},x={get:(i,o)=>h(d`SELECT * FROM policies WHERE tenant = ${i} AND site = ${o}`),set({claimId:i,actor:o,tenant:r,site:c,selfConfirm:u,expectedRevision:E}){return S({actor:o,tenant:r,site:c,selfConfirm:u,expectedRevision:E},{actor:"id",...y,selfConfirm:"flag",expectedRevision:"count"}),l({claimId:i,event:"policy.set",tenant:r,site:c,subject:"self_confirm="+u,actor:o},d`EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${c}), 0) = ${E}`,w=>[d`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${c}, 1, ${Number(u)} WHERE ${w}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},D={get:(i,o,r)=>h(d`SELECT * FROM operations WHERE tenant = ${i} AND site = ${o} AND id = ${r}`),async historyPage(i,o,r){let c=Gt(i,o,r);return c.page(await f(c))},async submit({claimId:i,tenant:o,site:r,key:c,request:u,action:E,requesterDigest:w,ttl:k,changeId:R=null,enrollmentRevision:I=null,policyRevision:q=null}){S({tenant:o,site:r,key:c,request:u,action:E,requesterDigest:w},{...y,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let M=Re.includes(E);if(Wt(u)!==(M?null:E))throw new Error("Invalid store input: action");if(M)S({changeId:R,enrollmentRevision:I,policyRevision:q},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(R!==null||I!==null||q!==null)throw new Error("Invalid store input: changeId");let Y=ue(k,X.operation);if(!p(E,u))return{kind:"unsupported"};let B=await Ie(JSON.stringify([r,u])),U=nn(w),Z=Ee({token:w,tenant:o,principal:U,site:r,action:E}),Ge=[Z,d`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${o} AND principal = ${U} AND key = ${c})`];M&&Ge.push(d`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${o} AND site = ${r} AND change_id = ${R})`,d`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${o} AND site = ${r}
            AND state = 'active' AND revision = ${I})`,d`EXISTS (SELECT 1 FROM policies WHERE tenant = ${o} AND site = ${r} AND revision = ${q})`);let yt=d`tenant = ${o} AND state = 'queued' AND expires_at > ${_}`,bt=d`tenant = ${o} AND created > ${_} - ${Zt}`,wt=d`principal = ${U}`,At=d`expires_at - ${_}`,St=d`created + ${Zt} - ${_}`,kt=[[yt,At,Or],[bt,St,xr],[K(yt,wt),At,Ir],[K(bt,wt),St,Cr]],lr=K(...kt.map(([z,,Ne])=>d`(SELECT count(*) FROM operations WHERE ${z}) < ${Ne}`)),[ur,pr,fr,gr]=kt.map(([z,Ne,Te])=>d`coalesce((SELECT ${Ne} FROM operations WHERE ${z} ORDER BY 1 DESC LIMIT 1 OFFSET ${Te-1}), 0)`);await D.completeLeftTest({tenant:o,site:r});let de=await m({claimId:i,event:"operation.submit",tenant:o,site:r,subject:i,actor:{kind:"token",name:w}},K(...Ge,lr),z=>[d`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${i}, ${o}, ${U}, ${r}, ${c}, ${B}, 'queued', ${_}, ${_},
          ${u}, ${E}, ${w}, ${Y}, ${R}, ${I}, ${q}
        WHERE ${z}`],s);if(!["refused","stored"].includes(de.kind))return de;let Je=de.kind==="stored"?{kind:"unknown",claimId:i}:de;try{let z=await h(d`SELECT * FROM operations WHERE tenant = ${o} AND principal = ${U}
          AND key = ${c} AND ${Z}`);if(!z){let Te=de.kind==="refused"&&await h(d`SELECT max(${ur}, ${pr}, ${fr}, ${gr}) AS wait WHERE ${K(...Ge)}`);return Te?.wait>0?{kind:"limited",retryAfter:Te.wait}:Je}return z.digest===B&&z.required_action===E&&z.requester_token===w&&z.change_id===R?{kind:"existing",operation:z}:{kind:"conflict"}}catch{return Je===de?{kind:"unavailable"}:Je}},cancel({claimId:i,tenant:o,site:r,operationId:c,requesterDigest:u}){S({tenant:o,site:r,operationId:c,requesterDigest:u},{...y,operationId:"uuid",requesterDigest:"digest"});let E=Ee({token:u,tenant:o,principal:d`o.principal`,site:r,action:d`o.required_action`});return l({claimId:i,event:"operation.cancel",tenant:o,site:r,subject:c,actor:{kind:"token",name:u}},b(o,r,c,d`o.state = 'queued' AND ${E}`),w=>[d`UPDATE operations SET state = 'cancelled', updated = ${_} WHERE id = ${c} AND ${w}`])},expire({claimId:i,actor:o,tenant:r,site:c,operationId:u}){return S({actor:o,tenant:r,site:c,operationId:u},{actor:"id",...y,operationId:"uuid"}),l({claimId:i,event:"operation.expire",tenant:r,site:c,subject:u,actor:o},b(r,c,u,d`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${_})`),E=>[d`UPDATE operations SET state = 'expired', updated = ${_} WHERE id = ${u} AND ${E}`])},claim({claimId:i,tenant:o,site:r,operationId:c,approvalId:u,configRevision:E}){S({tenant:o,site:r,operationId:c,approvalId:u,configRevision:E},{...y,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let w=Ee({token:d`a.approver_token`,tenant:d`a.tenant`,principal:d`a.approver`,site:d`a.site`,action:T.approve});return l({claimId:i,event:"operation.claim",tenant:o,site:r,subject:c,actor:{kind:"approval",name:u}},b(o,r,c,K(g,rn,Oe,tt,De,on,d`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${u} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${_}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${w})`)),k=>[d`UPDATE approvals SET consumed_at = ${_}, consumed_claim = ${i}
          WHERE id = ${u} AND consumed_at IS NULL AND ${k}`,d`UPDATE operations SET state = 'running', run_claim = ${i}, updated = ${_}
          WHERE id = ${c} AND state = 'queued' AND ${k}`])},finish({claimId:i,actor:o,tenant:r,site:c,operationId:u,runClaimId:E,state:w,result:k}){return S({actor:o,tenant:r,site:c,operationId:u,runClaimId:E},{actor:"id",...y,operationId:"uuid",runClaimId:"uuid"}),w!=="unknown"&&S({state:w},{state:"outcome"}),l({claimId:i,event:"operation."+w,tenant:r,site:c,subject:u,actor:o},b(r,c,u,d`o.state = 'running' AND o.run_claim = ${E}`),R=>[d`UPDATE operations SET state = ${w}, result = ${JSON.stringify(me(k))}, updated = ${_}
          WHERE id = ${u} AND state = 'running' AND ${R}`])},completeTest({claimId:i,tenant:o,site:r,operationId:c,runClaimId:u}){return S({tenant:o,site:r,operationId:c,runClaimId:u},{...y,operationId:"uuid",runClaimId:"uuid"}),l({claimId:i,event:"operation.completed",tenant:o,site:r,subject:c,actor:{kind:"service",name:"test-change"}},b(o,r,c,d`o.state = 'running' AND o.run_claim = ${u}
        AND o.required_action = ${T.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[d`UPDATE operations SET state = 'completed', result = ${JSON.stringify(me({code:0,ok:!0}))},
        updated = ${_} WHERE id = ${c} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:i,site:o}){S({tenant:i,site:o},y);try{let r=await h(d`SELECT id, run_claim FROM operations WHERE tenant = ${i} AND site = ${o}
          AND state = 'running' AND required_action = ${T.testChange}`);return r?await D.completeTest({claimId:V(),tenant:i,site:o,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:i,actor:o,tenant:r,site:c,operationId:u}){return S({actor:o,tenant:r,site:c,operationId:u},{actor:"id",...y,operationId:"uuid"}),l({claimId:i,event:"operation.recover",tenant:r,site:c,subject:u,actor:o},b(r,c,u,d`o.state = 'running'`),E=>[d`UPDATE operations SET state = 'unknown', updated = ${_}
          WHERE id = ${u} AND state = 'running' AND ${E}`])},settle({claimId:i,actor:o,tenant:r,site:c,operationId:u,state:E}){return S({actor:o,tenant:r,site:c,operationId:u,state:E},{actor:"id",...y,operationId:"uuid",state:"outcome"}),l({claimId:i,event:"operation.settle",tenant:r,site:c,subject:u,actor:o},b(r,c,u,d`o.state = 'unknown'`),w=>[d`UPDATE operations SET state = ${E}, updated = ${_}
          WHERE id = ${u} AND state = 'unknown' AND ${w}`])}},J={issue({claimId:i,tenant:o,site:r,operationId:c,approverDigest:u,configRevision:E,ttl:w}){S({tenant:o,site:r,operationId:c,approverDigest:u,configRevision:E},{...y,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let k=ue(w,X.approval),R=nn(u);return l({claimId:i,event:"approval.issue",tenant:o,site:r,subject:c,actor:{kind:"token",name:u}},b(o,r,c,K(g,Oe,rn,tt,De,Ee({token:u,tenant:o,principal:R,site:r,action:T.approve}),d`${R} <> o.principal`)),I=>[d`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${i}, ${R}, o.principal, o.tenant, o.site, o.id, ${k},
            o.digest, ${E}, o.required_action, o.requester_token, ${u}
          FROM operations o WHERE o.id = ${c} AND ${I}`])}},we=(i,o,r)=>d`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${i} AND e.site = ${o} AND e.state = 'active' AND e.revision = ${r})`,Ae=(i,o,r)=>d`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${i} AND l.site = ${o} AND l.used_claim IS NULL
      AND l.expires_at > ${_} AND ${we(i,o,d`l.enrollment_revision`)})`,ce=(i,o,r)=>d`UPDATE challenges SET used_claim = ${o}
    WHERE digest = ${i} AND used_claim IS NULL AND ${r}`;function ne(i,o){let{claimId:r,tenant:c,site:u,operationId:E,challengeDigest:w,credentialId:k,signCount:R,backupState:I}=o;S({tenant:c,site:u,operationId:E,challengeDigest:w,credentialId:k,signCount:R,backupState:I},{...y,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let q=i==="confirm",M=d`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${k} AND k.enabled = 1
      AND (${R} > k.sign_count OR (${R} = 0 AND k.sign_count = 0)))`,Y=d`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${w}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${i} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${_})`,B=[Oe,De,M,Y],U=d`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${k} AND g.action = o.required_action)`;return q&&B.push(g,Xr,U,tt,on),l({claimId:r,event:"operation."+i,tenant:c,site:u,subject:E,actor:{kind:"passkey",name:k}},b(c,u,E,K(...B)),Z=>[ce(w,r,Z),d`UPDATE passkeys SET sign_count = ${R}, backup_state = ${Number(I)}
        WHERE tenant = ${c} AND site = ${u} AND credential_id = ${k} AND ${Z}`,q?d`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${_}
          WHERE id = ${E} AND state = 'queued' AND ${Z}`:d`UPDATE operations SET state = 'refused', updated = ${_}
          WHERE id = ${E} AND state = 'queued' AND ${Z}`])}let ht=i=>d`${i} AND used_claim IS NULL AND expires_at > ${_}`,Xe=i=>d`(SELECT count(*) FROM challenges WHERE ${ht(i)}) < ${Dr}`,mt=i=>({optional:d`DELETE FROM challenges WHERE ${i} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${_} ORDER BY expires_at LIMIT ${Lr})`}),or={issue({claimId:i,actor:o,tenant:r,site:c,purpose:u,digest:E,ttl:w,operationId:k=null,linkDigest:R=null}){S({actor:o,tenant:r,site:c,digest:E},{actor:"id",...y,digest:"digest"});let I=ue(w,X.challenge),q={claimId:i,event:"challenge."+u,tenant:r,site:c,subject:E,actor:{kind:"page",name:o}};if(u==="register"&&k===null)return S({linkDigest:R},{linkDigest:"digest"}),l(q,d`${Ae(r,c,R)} AND ${Xe(d`link_digest = ${R}`)}`,M=>[mt(M),d`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${u}, l.digest, l.enrollment_revision, ${I}
            FROM registration_links l WHERE l.digest = ${R} AND ${M}`]);if(!["confirm","refuse"].includes(u)||R!==null)throw new Error("Invalid store input: purpose");return S({operationId:k},{operationId:"uuid"}),l(q,b(r,c,k,K(Oe,De,d`o.enrollment_revision IS NOT NULL`,Xe(d`operation_id = ${k}`))),M=>[mt(M),d`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${u}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${I}
          FROM operations o WHERE o.id = ${k} AND ${M}`])},async retryAfter(i,o,{operationId:r=null,linkDigest:c=null}){if(S({tenant:i,site:o},y),r===null==(c===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?S({linkDigest:c},{linkDigest:"digest"}):S({operationId:r},{operationId:"uuid"});let u=r===null?d`link_digest = ${c}`:d`operation_id = ${r}`;return(await h(d`SELECT min(expires_at) - ${_} AS wait FROM challenges
        WHERE tenant = ${i} AND site = ${o} AND ${ht(u)} AND NOT ${Xe(u)}`)).wait},async startedWith({tenant:i,site:o,operationId:r,challengeDigest:c,credentialId:u}){return S({tenant:i,site:o,operationId:r,challengeDigest:c,credentialId:u},{...y,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await h(d`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${i} AND o.site = ${o}
          AND c.digest = ${c}
          AND a.actor = ${"passkey:"+u}`)!=null},confirm:i=>ne("confirm",i),refuse:i=>ne("refuse",i)},Et=(i,o,r,c)=>d`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${i} AND r.site = ${o} AND r.state = 'pending' AND ${c})`,ir={get:(i,o,r)=>h(d`SELECT * FROM passkeys WHERE tenant = ${i}
      AND site = ${o} AND credential_id = ${r}`),list:(i,o)=>f(d`SELECT * FROM passkeys WHERE tenant = ${i} AND site = ${o} ORDER BY created, credential_id`),pending:(i,o)=>f(d`SELECT * FROM pending_registrations WHERE tenant = ${i} AND site = ${o}
      AND state = 'pending' AND expires_at > ${_} ORDER BY expires_at, id`),issueLink({claimId:i,actor:o,tenant:r,site:c,principal:u,digest:E,ttl:w}){S({actor:o,tenant:r,site:c,principal:u,digest:E},{actor:"id",...y,principal:"id",digest:"digest"});let k=ue(w,X.link);return l({claimId:i,event:"passkey.link",tenant:r,site:c,subject:E,actor:o},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${u})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${c} AND state = 'active')`,R=>[d`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${u}, e.revision, ${k}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${c} AND ${R}`])},async register({claimId:i,tenant:o,site:r,linkDigest:c,challengeDigest:u,credentialId:E,publicKey:w,signCount:k,backupEligible:R,backupState:I,ttl:q}){S({tenant:o,site:r,linkDigest:c,challengeDigest:u,credentialId:E,publicKey:w,signCount:k,backupEligible:R,backupState:I},{...y,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let M=ue(q,X.registration),Y=await rt(w);return l({claimId:i,event:"passkey.register",tenant:o,site:r,subject:i,actor:{kind:"link",name:c}},K(Ae(o,r,c),d`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${u}
        AND c.purpose = 'register' AND c.link_digest = ${c} AND c.tenant = ${o} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${_})`),B=>[ce(u,i,B),d`UPDATE registration_links SET used_claim = ${i}
          WHERE digest = ${c} AND used_claim IS NULL AND ${B}`,d`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${i}, l.digest, l.tenant, l.site, l.principal, ${E}, ${w}, ${Y},
            ${k}, ${Number(R)}, ${Number(I)}, l.enrollment_revision, ${M}, 'pending'
          FROM registration_links l WHERE l.digest = ${c} AND ${B}`])},accept({claimId:i,actor:o,tenant:r,site:c,pendingId:u,code:E}){return S({actor:o,tenant:r,site:c,pendingId:u,code:E},{actor:"id",...y,pendingId:"uuid",code:"id"}),l({claimId:i,event:"passkey.accept",tenant:r,site:c,subject:u,actor:o},Et(r,c,u,d`r.short_code = ${E} AND r.expires_at > ${_}
          AND ${we(r,c,d`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),w=>[d`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${u} AND state = 'pending' AND ${w}`,d`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${_}
            FROM pending_registrations r WHERE r.id = ${u} AND ${w}`])},refuse({claimId:i,actor:o,tenant:r,site:c,pendingId:u}){return S({actor:o,tenant:r,site:c,pendingId:u},{actor:"id",...y,pendingId:"uuid"}),l({claimId:i,event:"passkey.refuse",tenant:r,site:c,subject:u,actor:o},Et(r,c,u,d`1 = 1`),E=>[d`UPDATE pending_registrations SET state = 'refused' WHERE id = ${u} AND ${E}`])},disable({claimId:i,actor:o,tenant:r,site:c,credentialId:u}){S({actor:o,tenant:r,site:c,credentialId:u},{actor:"id",...y,credentialId:"blob"});let E=d`tenant = ${r} AND site = ${c} AND credential_id = ${u}`;return l({claimId:i,event:"passkey.disable",tenant:r,site:c,subject:u,actor:o},d`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,w=>[d`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${w}`])},enable({claimId:i,actor:o,tenant:r,site:c,credentialId:u,host:E}){S({actor:o,tenant:r,site:c,credentialId:u,host:E},{actor:"id",...y,credentialId:"blob",host:"host"});let w=d`k.tenant = ${r} AND k.site = ${c} AND k.credential_id = ${u}`,k=d`json_extract(r.subject, '$[2]')`;return l({claimId:i,event:"passkey.enable",tenant:r,site:c,subject:u,actor:o},d`EXISTS (SELECT 1 FROM passkeys k WHERE ${w} AND k.enabled = 0
          AND (SELECT ${k} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${E}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${k} <> ${E}
            AND r.at > k.created - ${Mr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,R=>[d`UPDATE passkeys AS k SET enabled = 1 WHERE ${w} AND ${R}`])}},Se=i=>d`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${i})`,fe=(i,o)=>d`UPDATE writer_authority SET generation = ${n+1}, phase = ${i}
    WHERE singleton = 1 AND ${o}`,ke=(i,o)=>{if(S({other:i,snapshot:o},{other:"id",snapshot:"digest"}),i===t)throw new Error("Invalid store input: other");return JSON.stringify([i,o])},sr={get:()=>h(d`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:i,actor:o}){return S({actor:o},{actor:"id"}),l({claimId:i,event:"writer.initialize",subject:t+"/1",actor:o},d`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[d`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],d`1 = 1`)},advance({claimId:i,actor:o,phase:r,idle:c=!1}){if(S({actor:o,idle:c},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return l({claimId:i,event:"writer."+r,subject:t+"/"+(n+1),actor:o},d`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Qt} AND (${+!c} = 1 OR ${en})`,u=>[fe(r,u)],d`1 = 1`)}},ar={retire({claimId:i,actor:o,destination:r,snapshot:c,last:u}){return S({actor:o,last:u},{actor:"id",last:"digest"}),l({claimId:i,event:"writer.moved",subject:ke(r,c),actor:o},d`${Qt} AND ${en} AND ${ve(u)}`,E=>[fe("paused",E),tn(E)],Se("paused"))},open({claimId:i,actor:o,source:r,snapshot:c,last:u}){return S({actor:o,last:u},{actor:"id",last:"digest"}),l({claimId:i,event:"writer.open",subject:ke(r,c),actor:o},d`${xe} = 'store.restore' AND ${ve(u)}`,E=>[fe("active",E)],Se("paused"))},abandon({claimId:i,actor:o,source:r,snapshot:c,last:u,phase:E}){return S({actor:o,last:u},{actor:"id",last:"digest"}),l({claimId:i,event:"writer.abandoned",subject:ke(r,c),actor:o},d`${xe} IN ('store.restore', 'writer.open') AND ${ve(u)}`,w=>[fe("paused",w),tn(w)],Se(E))},reclaim({claimId:i,actor:o,destination:r,snapshot:c,last:u}){return S({actor:o,last:u},{actor:"id",last:"digest"}),l({claimId:i,event:"writer.reclaimed",subject:ke(r,c),actor:o},d`${xe} = 'writer.moved' AND ${ve(u)}`,E=>[fe("active",E)],Se("paused"))}};async function cr(i){S({claimId:i},{claimId:"uuid"});try{let o=await h(d`SELECT event, subject FROM audit WHERE claim_id = ${i}`);return o?{kind:"won",claimId:i,event:o.event,subject:o.subject}:{kind:"unknown",claimId:i}}catch{return{kind:"unknown",claimId:i}}}let dr={list:i=>f(d`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${i} ORDER BY a.seq`),async verify({pageSize:i=500,count:o=null}={}){S({pageSize:i},{pageSize:"positive"}),o!==null&&S({count:o},{count:"positive"});let r=Pr,c=0;for(;;){let u=o===null?i:Math.min(i,o-r.count),E=await f(d`SELECT * FROM audit WHERE seq > ${c} ORDER BY seq LIMIT ${u}`);for(let w of E){let k=await Br(r,w);if(k.reason)return{ok:!1,seq:w.seq,claimId:w.claim_id,reason:k.reason};r=k,c=w.seq}if(r.count===o)return{ok:!0,...r};if(E.length<u)return o!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:ar,store:{auth:Jt((i,o)=>f({sql:i,params:o})," AND expires_at > "+_.sql),tenants:A,principals:$,sites:j,tokens:L,grants:C,enrollments:O,policies:x,operations:D,approvals:J,challenges:or,passkeys:ir,writers:sr,audit:dr,resolve:cr}}}var ot=(e,t)=>Gr(e,t).store;async function ln(e,{tenant:t,site:n,operationId:s}){try{let a=await e.operations.get(t,n,s);if(a?.required_action!==T.testChange)return{kind:"refused"};if(a.state==="completed")return{kind:"completed"};if(a.state!=="running")return{kind:"refused"};let{kind:p}=await e.operations.completeTest({claimId:V(),tenant:t,site:n,operationId:s,runClaimId:a.run_claim});return p==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,s)).state==="completed"?"completed":p}}catch{return{kind:"unavailable"}}}var ee=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},N=(e,t)=>{if(!e)throw new ee(t)};function ie(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function oe(e){N(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return N(ie(t)===e,"malformed"),t}var pn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),st=(e,t)=>e.length===t.length&&e.every((n,s)=>n===t[s]);function Ce(e,t,n){N(n<8&&t<e.length,"malformed");let s=e[t]>>5,a=e[t]&31,p=t+1,g=a;if(s===7)return N(a>=20&&a<=22,"malformed"),[[!1,!0,null][a-20],p];if(a>=24){N(a<=26,"malformed");let m=1<<a-24;N(p+m<=e.length,"malformed"),g=0;for(let l of e.subarray(p,p+m))g=g*256+l;N(g>=[24,256,65536][a-24],"malformed"),p+=m}if(s===0)return[g,p];if(s===1)return[-1-g,p];if(s===2||s===3){N(g<=e.length-p,"malformed");let m=e.subarray(p,p+g);return[s===2?m:gn(m),p+g]}N(s!==6,"malformed");let f=()=>{let[m,l]=Ce(e,p,n+1);return p=l,m};if(s===4){let m=[];for(let l=0;l<g;l++)m.push(f());return[m,p]}let h=new Map;for(let m=0;m<g;m++){let l=f();N(["string","number"].includes(typeof l)&&!h.has(l),"malformed"),h.set(l,f())}return[h,p]}function fn(e){let[t,n]=Ce(e,0,0);return N(n===e.length,"malformed"),t}function gn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new ee("malformed")}}function hn(e,{type:t,challenge:n,origin:s}){let a=gn(e),p;try{p=JSON.parse(a)}catch{throw new ee("malformed")}N(p!==null&&typeof p=="object"&&!Array.isArray(p)&&JSON.stringify(p)===a.replaceAll("\\/","/"),"malformed"),N(p.type===t,"type"),N(typeof n=="string"&&n.length>0&&p.challenge===n,"challenge"),N(typeof s=="string"&&p.origin===s,"origin"),N((p.crossOrigin===void 0||p.crossOrigin===!1)&&p.topOrigin===void 0,"cross_origin")}async function mn(e,t,n){N(e.length>=37,"malformed"),N(typeof t=="string"&&t.length>0&&st(e.subarray(0,32),await pn(new TextEncoder().encode(t))),"rp_id");let s=e[32];N(s&1,"user_presence"),N(s&4,"user_verification");let a=!!(s&8),p=!!(s&16);N(a||!p,"backup_flags");let g=new DataView(e.buffer,e.byteOffset).getUint32(33);N(!!(s&64)===n,"malformed");let f={signCount:g,backupEligible:a,backupState:p},h=37;if(n){N(e.length>=55,"malformed");let m=e[53]*256+e[54];h=55+m,N(m>=1&&m<=1023&&h<e.length,"credential_id"),f.credentialId=e.subarray(55,h);let[,l]=Ce(e,h,0);f.publicKey=e.subarray(h,l),h=l}if(s&128){let[m,l]=Ce(e,h,0);N(m instanceof Map,"malformed"),h=l}return N(h===e.length,"malformed"),f}var it=2n**256n-2n**224n+2n**192n+2n**96n-1n,Jr=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,un=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Kr(e,t){return e<it&&t<it&&(t*t-e*e*e+3n*e-Jr)%it===0n}async function En(e){let t=fn(e);N(t instanceof Map,"public_key");let n=(h,m)=>{let l=t.get(h);return N(l instanceof Uint8Array&&(m===void 0||l.length===m),"public_key"),l},s=t.get(3);N(s===-7||s===-257,"algorithm");let a,p,g,f;if(s===-7){N(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let h=n(-2,32),m=n(-3,32);N(Kr(un(h),un(m)),"public_key"),a="raw",p=Uint8Array.from([4,...h,...m]),g={name:"ECDSA",namedCurve:"P-256"}}else{let h=n(-1),m=n(-2);f=h.length,N(t.size===4&&t.get(1)===3&&h.length>=256&&h.length<=512&&h[0]>=(h.length===256?128:1)&&h.at(-1)%2===1&&st(m,[1,0,1]),"public_key"),a="jwk",p={kty:"RSA",n:ie(h),e:ie(m)},g={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:s,signatureLength:f,key:await crypto.subtle.importKey(a,p,g,!1,["verify"])}}catch{throw new ee("public_key")}}function Vr(e){let t=new Uint8Array(64);N(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let s of[32,64]){let a=e[n+1],p=e.subarray(n+2,n+2+a);N(e[n]===2&&a>=1&&a<=33&&p.length===a,"signature");let g=p[0]===0;N(p[0]<128&&(g?a>1&&p[1]>=128:a<=32),"signature");let f=g?p.subarray(1):p;t.set(f,s-f.length),n+=2+a}return N(n===e.length,"signature"),t}async function Yr(e,t,n){let{algorithm:s,signatureLength:a,key:p}=await En(e),g;s===-7?g=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},p,Vr(t),n):(N(t.length===a,"signature"),g=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",p,t,n)),N(g===!0,"signature")}async function yn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:s,origin:a,rpId:p}){hn(oe(t),{type:"webauthn.create",challenge:s,origin:a});let g=fn(oe(n));N(g instanceof Map&&g.size===3&&typeof g.get("fmt")=="string"&&g.get("attStmt")instanceof Map&&g.get("authData")instanceof Uint8Array,"malformed");let f=await mn(g.get("authData"),p,!0);return N(st(f.credentialId,oe(e)),"credential_id"),await En(f.publicKey),{credentialId:e,publicKey:ie(f.publicKey),signCount:f.signCount,backupEligible:f.backupEligible,backupState:f.backupState}}async function bn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:s,challenge:a,origin:p,rpId:g,passkey:f}){N(typeof f?.credentialId=="string"&&e===f.credentialId,"credential_id");let h=oe(t),m=oe(n);hn(h,{type:"webauthn.get",challenge:a,origin:p});let{signCount:l,backupEligible:y,backupState:b}=await mn(m,g,!1);N(y===f.backupEligible,"backup_flags");let A=new Uint8Array(m.length+32);return A.set(m),A.set(await pn(h),m.length),await Yr(oe(f.publicKey),oe(s),A),N(l>f.signCount||l===0&&f.signCount===0,"counter"),{signCount:l,backupState:b}}var Zr=Object.freeze(["register","confirm","refuse"]),Qr=Zr.slice(1),at=()=>ie(crypto.getRandomValues(new Uint8Array(32))),An=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),se=async e=>Array.from(await An(e),t=>t.toString(16).padStart(2,"0")).join(""),Le=/^[A-Za-z0-9_-]{43}$/,wn=/^[A-Za-z0-9_-]{1,256}$/,eo=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function ct(e,t,...n){return ie(await An(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function to(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var We=class extends Error{},P=(e,t)=>{if(!e)throw new We(t)},Me=e=>async t=>{try{return await e(t)}catch(n){return n instanceof We?{kind:"refused",reason:n.message}:n instanceof ee?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Sn({store:e,origin:t,rpId:n,accepts:s=[T.testChange]}){let a=new URL(t);if(a.origin!==t||a.hostname!==n||a.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function p(l){let y=await l;return y.kind==="unknown"&&(y=await e.resolve(y.claimId)),y.kind}async function g(l,y,b,A){let v=await p(l);if(v==="won")return null;if(v!=="refused")return{kind:v};let $=await e.challenges.retryAfter(y,b,A);return P($!==null,"store"),{kind:"limited",retryAfter:$}}async function f(l,y){P(wn.test(l)&&wn.test(y),"input");let b=await e.enrollments.get(l,y);return P(b?.state==="active","enrollment"),P(to(b.admin_origin,n),"admin_host"),b}async function h(l,y,b,A){P(Qr.includes(A),"purpose"),P(eo.test(b),"input");let v=await e.operations.get(l,y,b);return P(v&&s.includes(v.required_action),"operation"),v}let m=(l,y,b)=>ct(l,y,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Me(async({tenant:l,site:y,link:b})=>{P(Le.test(b),"input");let A=await f(l,y),v=at(),$=await se(b),j=await ct(v,"register",l,y,$),L=await g(e.challenges.issue({claimId:V(),actor:"passkey-page",tenant:l,site:y,purpose:"register",digest:await se(j),linkDigest:$,ttl:X.challenge}),l,y,{linkDigest:$});return L||{kind:"ok",nonce:v,adminOrigin:A.admin_origin,options:{challenge:j,rp:{id:n,name:"Pagefeather management at "+a.host},user:{id:at(),name:y,displayName:y},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:X.challenge}}}),finishRegistration:Me(async({tenant:l,site:y,link:b,nonce:A,credentialId:v,clientDataJSON:$,attestationObject:j})=>{P(Le.test(b)&&Le.test(A),"input"),await f(l,y);let L=await se(b),F=await ct(A,"register",l,y,L),C=await yn({credentialId:v,clientDataJSON:$,attestationObject:j,challenge:F,origin:t,rpId:n}),O=V(),x=await p(e.passkeys.register({claimId:O,tenant:l,site:y,linkDigest:L,challengeDigest:await se(F),...C,ttl:X.registration}));return P(x!=="refused","store"),x!=="won"?{kind:x}:{kind:"ok",pendingId:O,shortCode:await rt(C.publicKey)}}),beginDecision:Me(async({tenant:l,site:y,operationId:b,purpose:A})=>{let v=await f(l,y),$=await h(l,y,b,A),j=await e.policies.get(l,y),L=at(),F=await m(L,A,$),C=await g(e.challenges.issue({claimId:V(),actor:"passkey-page",tenant:l,site:y,purpose:A,digest:await se(F),operationId:b,ttl:X.challenge}),l,y,{operationId:b});return C||{kind:"ok",nonce:L,options:{challenge:F,rpId:n,allowCredentials:[],userVerification:"required",timeout:X.challenge},change:{operationId:b,changeId:$.change_id,action:$.required_action,request:JSON.parse($.request),digest:$.digest,created:$.created,expiresAt:$.expires_at,adminOrigin:v.admin_origin,onePersonConfirms:j?.self_confirm===1}}}),finishDecision:Me(async({tenant:l,site:y,operationId:b,purpose:A,nonce:v,credentialId:$,clientDataJSON:j,authenticatorData:L,signature:F})=>{P(Le.test(v),"input");let C=await f(l,y),O=await h(l,y,b,A),x=await e.passkeys.get(l,y,$);P(x?.enabled===1,"passkey");let D=await m(v,A,O),J=A==="confirm"&&O.required_action===T.testChange&&["running","completed"].includes(O.state),{signCount:we,backupState:Ae}=await bn({credentialId:$,clientDataJSON:j,authenticatorData:L,signature:F,challenge:D,origin:t,rpId:n,passkey:{credentialId:x.credential_id,publicKey:x.public_key,signCount:J?0:x.sign_count,backupEligible:x.backup_eligible===1}});if(J)P(await e.challenges.startedWith({tenant:l,site:y,operationId:b,challengeDigest:await se(D),credentialId:$}),"store");else{A==="confirm"&&await e.operations.completeLeftTest({tenant:l,site:y});let ne=await p(e.challenges[A]({claimId:V(),tenant:l,site:y,operationId:b,challengeDigest:await se(D),credentialId:$,signCount:we,backupState:Ae}));if(P(ne!=="refused","store"),ne!=="won")return{kind:ne}}let ce="refused";return A==="confirm"&&(ce=(await ln(e,{tenant:l,site:y,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:O.change_id,state:ce,final:ce!=="running",adminOrigin:C.admin_origin}})})}var no={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},kn=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),te=(e,t)=>kn(no[e],{error:{kind:e,retryAfter:t}}),ro=16384;async function oo(e){let t=e.body?.getReader(),n=[],s=0;for(;t;){let{done:g,value:f}=await t.read();if(g)break;if(s+=f.length,s>ro)return t.cancel().catch(()=>{}),null;n.push(f)}let a=new Uint8Array(s),p=0;for(let g of n)a.set(g,p),p+=g.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(a)}var He=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(s,{flow:a,params:{tenant:p,site:g}}){if(s.method!=="POST")return te("method_not_allowed");if(s.headers.has("authorization")||new URL(s.url).search)return te("invalid_request");if(s.headers.get("sec-fetch-site")!=="same-origin"||s.headers.get("origin")!==a.origin)return te("wrong_origin");if(s.headers.get("content-type")!=="application/json")return te("unsupported_media_type");let f;try{let y=await oo(s);if(y===null)return te("too_large");if(f=JSON.parse(y),JSON.stringify(f)!==y||Object.keys(f).sort().join()!==[...n].sort().join()||!Object.values(f).every(b=>typeof b=="string"))return te("invalid_request")}catch{return te("invalid_request")}let h=await a[t]({...f,tenant:p,site:g});if(h.kind!=="ok")return te(h.kind,h.retryAfter);let{kind:m,...l}=h;return kn(200,l)}}),Nn=Object.freeze([He("registration/begin","beginRegistration",["link"]),He("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),He("decision/begin","beginDecision",["operationId","purpose"]),He("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var io=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),dt="text/javascript; charset=utf-8",so=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",Ft]],["/assets/pages/ui.js",[dt,Ut]],["/assets/pages/register.js",[dt,Pt]],["/assets/pages/confirm.js",[dt,Bt]]]),ao={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},ae=e=>String(e).replace(/[&<>"']/g,t=>ao[t]);function _n({title:e,module:t,data:n,main:s}){let a=Object.entries(n).map(([p,g])=>" data-"+p+'="'+ae(g)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${ae(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${ae(t)}"><\/script>
</head>
<body>
<main${a.join("")}>
<h1>${ae(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${s}
</main>
</body>
</html>
`}var Rn=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",$n=(e,t)=>`<dt>Tenant</dt><dd class="stored">${ae(e)}</dd>
<dt>Site</dt><dd class="stored">${ae(t)}</dd>`,co=(e,t,n)=>_n({title:"Register a passkey",module:"register.js",data:{api:Rn(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${ae(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${$n(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),lo=(e,t,n)=>_n({title:"Confirm a change",module:"confirm.js",data:{api:Rn(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${$n(e,t)}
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
</section>`}),je="([A-Za-z0-9_-]{1,256})",uo="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",po=new RegExp("^/changes/"+je+"/"+je+"/"+uo+"$"),fo=Nn.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",je).replace("{site}",je)+"$")})),vn=(e,t)=>new Response(t,{headers:{...io,"content-type":e}}),Tn=e=>vn("text/html; charset=utf-8",e);function Dn({flow:e}){return async t=>{let n=new URL(t.url).pathname;for(let{route:p,pattern:g}of fo){let f=g.exec(n);if(f)return await p.handle(t,{flow:e,params:{tenant:f[1],site:f[2]}})}if(t.method!=="GET")return null;let s=so.get(n);if(s)return vn(...s);let a=Xt.exec(n);return a?Tn(co(e,a[1],a[2])):(a=po.exec(n),a?Tn(lo(a[1],a[2],a[3])):null)}}var ye=Object.freeze([he]),qe=1024,go=36e5,G=(e,t)=>[e,{error:{kind:t}}];async function ho(e){let t=e.body?.getReader(),n=new Uint8Array(qe),s=0;for(;t;){let{done:a,value:p}=await t.read();if(a)break;if(s+p.length>qe)return t.cancel().catch(()=>{}),null;n.set(p,s),s+=p.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,s))}async function On(e,t){if(new URL(e.url).search)return G(400,"invalid_query");let n;try{n=await ho(e)}catch{return G(400,"invalid_request")}return n===null?G(413,"too_large"):t.includes(n)?null:G(400,"invalid_request")}async function mo(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),s=>s.toString(16).padStart(2,"0")).join("")}async function xn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var lt=(e,t)=>e?.required_action===T.testChange&&e.principal===t.principal;async function In(e,{tenant:t,site:n,caller:s,request:a}){if(a.headers.get("content-type")!=="application/json")return G(415,"unsupported_media_type");let p=await On(a,ye);if(p)return p;let g=a.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(g))return G(400,"invalid_idempotency_key");let f=await e.enrollments.get(t,n),h=await e.policies.get(t,n),m=await xn(e,e.operations.submit({claimId:V(),tenant:t,site:n,key:g,request:ye[0],action:T.testChange,requesterDigest:s.digest,ttl:go,changeId:await mo(s.principal,g),enrollmentRevision:f?.revision??1,policyRevision:h?.revision??1}));if(m.kind==="won")return[201,{operationId:m.claimId,state:"queued"}];if(m.kind==="existing")return[200,{operationId:m.operation.id,state:m.operation.state}];if(m.kind==="limited")return[...G(429,"limited"),{"retry-after":String(Math.ceil(m.retryAfter/1e3))}];let l={conflict:409,refused:409,unsupported:409}[m.kind];return l?G(l,m.kind):G(503,"store_unavailable")}async function Cn(e,{tenant:t,site:n,id:s,caller:a,request:p}){let g=await On(p,[""]);if(g)return g;let f=await e.operations.get(t,n,s);if(!lt(f,a))return G(404,"not_found");let h=[200,{operationId:s,state:"cancelled"}];if(f.state==="cancelled")return h;let{kind:m}=await xn(e,e.operations.cancel({claimId:V(),tenant:t,site:n,operationId:s,requesterDigest:a.digest}));return m==="won"?h:m==="refused"?G(409,"refused"):G(503,"store_unavailable")}var Hn=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:T.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:T.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:T.operationsRead}],Eo={operationId:{type:"string"},state:{type:"string"}},Ln={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+qe+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},ut=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Eo}}}}),yo=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+ye.join(" or "),enum:ye.map(e=>JSON.parse(e))}}}},responses:{...Ln,200:ut("The operation of an earlier request with this key"),201:ut("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Ln,200:ut("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function bo({writes:e=!1}={}){let t={};for(let n of Hn){let s=[...n.path.matchAll(/\{(\w+)\}/g)].map(a=>({name:a[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&s.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:s,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:s,...a}of e?yo:[]){let p=[...n.matchAll(/\{(\w+)\}/g)].map(g=>({name:g[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...p,...s],security:[{bearer:[]}],...a}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function Mn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?me(JSON.parse(e.result)):null),n}function H(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function Wn({auth:e,operations:t,siteStatus:n,writeStore:s,origin:a}){let p=s&&a?.rpId?Dn({flow:Sn({store:s,origin:a.origin,rpId:a.rpId})}):void 0,g=async(h,m,l,y)=>{let b=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(h.headers.get("authorization")??"")?.[1];return jt(e,b,{tenant:m,site:l,action:y})},f=({kind:h})=>H({unauthenticated:401,forbidden:403,store_unavailable:503}[h]??503,{error:{kind:h}});return async h=>{let m=await p?.(h);if(m)return m;let l=new URL(h.url).pathname;if(h.method==="GET"&&l==="/api/v1/health")return H(200,{version:"1",status:"ok"});if(h.method==="GET"&&l==="/api/v1/openapi.json")return H(200,bo({writes:!!s}));let y=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(l);if(h.method==="GET"&&y){let[,C,O]=y,x=Hn.find(J=>J.path.endsWith("/status")),D=await g(h,C,O,x.action);if(!D.allowed)return f(D);if(new URL(h.url).search||h.body)return H(400,{error:{kind:"invalid_query"}});if(!n)return H(503,{error:{kind:"unavailable"}});try{let J=await n(C,O,{signal:h.signal,principal:D.principal,digest:D.digest});return J.kind==="not_found"?H(404,{error:{kind:"not_found"}}):J.kind!=="status"?H(503,{error:{kind:J.kind}}):H(200,J)}catch{return H(503,{error:{kind:"unavailable"}})}}let b=s&&h.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(l);if(b){let[,C,O,x]=b,D=await g(h,C,O,T.testChange);if(!D.allowed)return f(D);try{return H(...await(x?Cn:In)(s,{tenant:C,site:O,id:x,caller:D,request:h}))}catch{return H(503,{error:{kind:"store_unavailable"}})}}let A=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(l);if(h.method!=="GET"||!A)return H(404,{error:{kind:"not_found"}});let[,v,$,j]=A,L=await g(h,v,$,T.operationsRead),F=s&&j&&L.kind==="forbidden"?await g(h,v,$,T.testChange):L;if(!F.allowed)return f(F);try{if(j){let D=await t.get(v,$,j);return D&&(L.allowed||lt(D,F))?H(200,Mn(D,!0)):H(404,{error:{kind:"not_found"}})}let C=new URL(h.url).searchParams,O=C.get("limit");if([...C.keys()].some(D=>!["limit","cursor"].includes(D))||O!==null&&!/^[0-9]{1,3}$/.test(O))return H(400,{error:{kind:"invalid_query"}});let x;try{x=await t.historyPage(v,$,{limit:O===null?50:Number(O),cursor:C.get("cursor")})}catch(D){if(["Invalid limit","Invalid cursor"].includes(D.message))return H(400,{error:{kind:"invalid_query"}});throw D}return H(200,{operations:x.operations.map(D=>Mn(D)),nextCursor:x.nextCursor})}catch{return H(503,{error:{kind:"store_unavailable"}})}}}function jn(e,{share:t=!0}={}){let n=new Map;return async(s,a,{signal:p,principal:g,digest:f}={})=>{let h=JSON.stringify([s,a]);if(p?.aborted)return{kind:"unknown"};let m=n.get(h);if(!m){let b=[...n.values()].filter(A=>A.tenant===s).length;if(n.size>=4||b>=2)return{kind:"busy"};m=Object.assign(new Set,{tenant:s}),n.set(h,m)}if(m.size>=32||[...m].some(b=>b.controller.signal.aborted))return{kind:"busy"};let l=t?m.values().next().value:void 0;if(!l){let b=new AbortController,A=Promise.resolve().then(()=>e(s,a,{signal:b.signal,principal:g,digest:f})).finally(()=>{m.delete(l),m.size===0&&n.delete(h)});l={controller:b,promise:A,callers:0},m.add(l)}l.callers++;let y;try{if(!p)return await l.promise;let b=new Promise(A=>{y=()=>A({kind:"unknown"}),p.addEventListener("abort",y,{once:!0}),p.aborted&&y()});return await Promise.race([l.promise,b])}finally{y&&p.removeEventListener("abort",y),l.callers--,l.callers===0&&p?.aborted&&l.controller.abort()}}}var wo=["completed","failed","refused","partial"],Ao=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function qn(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==wo[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Ao.includes(n.error?.kind)))return{kind:"unknown"};let s={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(s.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:s}}var So=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function Fn({auth:e,operations:t,executor:n,revision:s,writeStore:a,origin:p}={}){let g=So(s)&&typeof n?.status=="function"?jn(async(h,m,{signal:l,principal:y,digest:b})=>{let A=await n.status({tenant:h,site:m,principal:y,digest:b,command:"site status",revision:s},{signal:l});return qn(A,m)},{share:!1}):void 0;return Wn({auth:e,operations:t,siteStatus:g&&((h,m,l)=>g(h,m,{...l,signal:AbortSignal.any([l.signal,AbortSignal.timeout(12e3)])})),writeStore:a,origin:p})}var ko="private, no-store, no-cache, max-age=0",No={"cache-control":ko,"cdn-cache-control":"no-store","surrogate-control":"no-store"},To={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},_o="max-age=31536000",Fe="PF_MANAGEMENT_WRITES",pt="test-change",be=e=>e===pt,Un=(e,t)=>!e||be(t)?e:Vt(e),Ro=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function Ue(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Ro.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function Pn(e,t=!1){let n=new Headers(e.headers);for(let[s,a]of Object.entries(No))n.set(s,a);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",_o);for(let[s,a]of Object.entries(To))n.has(s)||n.set(s,a);return new Response(e.body,{status:e.status,headers:n})}function pe(e,t,n){return Pn(Response.json({error:{kind:t}},{status:e}),n)}function Bn({origin:e,handler:t,accepts:n=()=>!0}){let s=e?.origin.startsWith("http:");return async a=>{if(!e)return pe(503,"origin_not_configured");let p=null;try{p=new URL(a.url).origin}catch{}if(p!==e.origin||!n(a))return pe(421,"wrong_origin",s);try{return Pn(await t(a),s)}catch{return pe(503,"unavailable",s)}}}function zn(e,t){return e&&t?t(e):{}}var Pe="PF_MANAGEMENT_STORE_ID",Be="PF_MANAGEMENT_GENERATION";var Xn=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var Gn=e=>Xn(e)||e.some(t=>/^BUNNY[A-Z0-9_]*KEY$/i.test(t)),Jn="PF_MANAGEMENT_DB_URL",Kn="PF_MANAGEMENT_DB_TOKEN";function $o({origin:e,driver:t,createStore:n,writes:s,environmentNames:a,...p}={}){if(!Array.isArray(a))return()=>Promise.resolve(pe(503,"environment_unreadable"));if(Gn(a))return()=>Promise.resolve(pe(503,"forbidden_credential"));let g={...p,...zn(Un(t,s),n)},f=Ue(e);return Bn({origin:f,handler:Fn({...g,origin:f,writeStore:be(s)?g:void 0})})}function Vn(e,t){return e.net.http.serve($o(t))}var vo=!0,Zn=e=>et(Io(e),vo),Do=15e3,ze=e=>({type:"ok",step:e}),Oo=e=>e===null?{type:"null"}:typeof e=="string"?{type:"text",value:e}:{type:"integer",value:String(e)};function xo(e){if(e?.type==="null")return null;if(e?.type==="text"&&typeof e.value=="string")return e.value;let t=e?.type==="integer"?Number(e.value):NaN;if(!Number.isSafeInteger(t))throw new Error("Invalid SQL value");return t}function Yn(e){if(!Array.isArray(e?.cols)||!Array.isArray(e.rows)||!Number.isSafeInteger(e.affected_row_count))throw new Error("Invalid SQL result");return{rows:e.rows.map(t=>Object.fromEntries(e.cols.map((n,s)=>[n.name,xo(t[s])]))),changes:e.cols.length?0:e.affected_row_count}}function Io({endpoint:e,token:t,fetcher:n=fetch,timeout:s=Do}){let a=new URL(e);if(a.protocol!=="https:"||a.port||a.username||a.password||a.search||a.hash||a.pathname!=="/v2/pipeline"||!/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(a.hostname)||!t)throw new Error("Invalid Bunny database configuration");async function p(g,f,h){let m=[{stmt:{sql:g}}];for(let{sql:j,params:L}of f)m.push({condition:ze(m.length-1),stmt:{sql:j,args:L.map(Oo)}});let l=m.length;m.push({condition:ze(l-1),stmt:{sql:h}}),h==="COMMIT"&&m.push({condition:{type:"and",conds:[ze(0),{type:"not",cond:ze(l)}]},stmt:{sql:"ROLLBACK"}});let y=await n(a,{method:"POST",redirect:"error",signal:AbortSignal.timeout(s),headers:{authorization:"Bearer "+t,"content-type":"application/json"},body:JSON.stringify({baton:null,requests:[{type:"batch",batch:{steps:m}},{type:"close"}]})});if(y.status===401||y.status===403)throw new W("unavailable");if(!y.ok)throw new Error("Database unavailable");let b=await y.json(),A=b.results?.[0]?.type==="ok"&&b.results[0].response?.type==="batch"?b.results[0].response.result:null,{step_results:v,step_errors:$}=A??{};if(v?.length!==m.length||$?.length!==m.length)throw new Error("Invalid SQL result");return{results:v,errors:$,last:l}}return{work:re.testChange,async atomic(g){if(!Array.isArray(g)||!g.length)throw new W("unavailable");g.forEach($e);try{let{results:f,errors:h,last:m}=await p("BEGIN IMMEDIATE",g,"COMMIT");if(f[m])return f.slice(1,m).map(Yn);if(h[m])throw new Error("Commit failed");let l=h.find(Boolean);throw l?new W(Yt("constraint "+l.message),{cause:l}):new Error("Invalid SQL result")}catch(f){throw f instanceof W?f:new W("unknown",{cause:f})}},async read(g){$e(g);try{let{results:f,last:h}=await p("BEGIN",[g],"ROLLBACK");if(!f[1]||!f[h])throw new Error("Read failed");return{rows:Yn(f[1]).rows,changes:0}}catch(f){throw f instanceof W?f:new W("unavailable",{cause:f})}}}}var ft=2,Co="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",Lo=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Mo=`SELECT type, name, tbl_name, trim(replace(replace(replace(${Lo}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Ho(e){let{rows:t}=await e.read({sql:Mo+" ORDER BY type, name",params:[]});if(!t.length)throw new W("unavailable");let n=t.map(a=>[a.type,a.name,a.tbl_name,a.sql]),s=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(s),a=>a.toString(16).padStart(2,"0")).join("")}async function Qn(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function er(e){if(await Ho(e)!==Co)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+ft)}async function Wo(e,{storeId:t,generation:n}){if(await Qn(e)!==ft)throw new Error("unsupported_schema");if(await er(e),!await dn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function tr({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let s;try{s=ot(n,{storeId:e,generation:Number(t)})}catch{return{}}let a,p=()=>a??=Wo(n,{storeId:e,generation:Number(t)}).catch(f=>{throw a=void 0,f}),g=(f,h)=>typeof f[h]!="function"?Object.fromEntries(Object.keys(f[h]).map(m=>[m,g(f[h],m)])):async(...m)=>(await p(),f[h](...m));return Object.fromEntries(Object.keys(s).map(f=>[f,g(s,f)]))}}function nr(e,{fetcher:t}={}){let n;try{let s=new URL(e(Jn)).hostname.toLowerCase();n=Zn({endpoint:`https://${s}/v2/pipeline`,token:e(Kn),fetcher:t})}catch{}return{driver:n,createStore:tr({storeId:e(Pe),generation:e(Be)})}}var rr=null;try{rr=Object.keys(Deno.env.toObject())}catch{}var gt=e=>{try{return Deno.env.get(e)}catch{return}};Vn(Qe,{origin:gt("PF_MANAGEMENT_ORIGIN"),writes:gt(Fe),environmentNames:rr,...nr(gt)});
