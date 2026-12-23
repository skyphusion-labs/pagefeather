import{readFile as Lo}from"node:fs/promises";import{lstat as br,readFile as Ar,readdir as Sr}from"node:fs/promises";import{isAbsolute as et,join as Qe}from"node:path";import{pathToFileURL as Tr}from"node:url";import{fileURLToPath as ir}from"node:url";import{isAbsolute as ar}from"node:path";var sr=new Set(["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"]);function cr(e,t){return Object.hasOwn(e,"HOME")?Object.keys(e).length===1&&e.HOME===t&&!t.includes("\0"):Object.entries(e).every(([n,r])=>sr.has(n)&&typeof r=="string"&&!r.includes("\0"))}var lr=0;function dr(e,t){let n;try{n=JSON.parse(e)}catch{return{kind:"invalid_result"}}return!n||n.schema!==1||![0,1,2,3].includes(t)||n.code!==t||n.ok!==(t===0)||typeof n.command!="string"&&!(n.command===null&&t===2&&n.error?.kind==="refused")||t!==0&&typeof n.error?.kind!="string"?{kind:"invalid_result"}:{kind:"result",result:n}}async function wt(e){let{node:t,entry:n,args:r,cwd:s,env:u,timeout:f=3e4,maxBytes:m=1048576,signal:E}=e??{};if(!u||typeof u!="object"||Array.isArray(u))return{kind:"invalid_configuration"};let y={...u};if(![t,n,s].every(x=>typeof x=="string"&&ar(x))||!Array.isArray(r)||r.some(x=>typeof x!="string"||x.includes("\0"))||!cr(y,s)||!Number.isSafeInteger(f)||f<1||f>36e5||!Number.isSafeInteger(m)||m<1||m>16777216)return{kind:"invalid_configuration"};if(E?.aborted)return{kind:"unknown"};let d;try{if(!(await Deno.stat(n)).isFile)return{kind:"spawn_failed"};if(E?.aborted)return{kind:"unknown"};let x=ir(new URL("./node-runner.mjs",import.meta.url));lr++,d=new Deno.Command(t,{args:[x,String(f),n,...r],cwd:s,clearEnv:!0,env:y,stdin:"null",stdout:"piped",stderr:"piped"}).spawn()}catch{return{kind:"spawn_failed"}}let h=[],k=!1,A,v,D=new Promise(x=>{let M=()=>{if(k)return;k=!0;try{d.kill("SIGTERM")}catch{}for(let H of h)H.cancel().catch(()=>{});let O=setTimeout(()=>{try{d.kill("SIGKILL")}catch{}},1e3);d.status.then(()=>{clearTimeout(O),x({kind:"unknown"})},()=>{clearTimeout(O),x({kind:"unknown"})})};A=setTimeout(M,f+1e3),v=M}),W=()=>v();E?.addEventListener("abort",W,{once:!0}),E?.aborted&&W();async function j(x,M){let O=x.getReader();h.push(O);let H=[],P=0;for(;;){let{done:I,value:C}=await O.read();if(I)break;if(P+=C.length,P>m)return v(),"";M&&H.push(C)}if(!M||k)return"";let L=new Uint8Array(P),b=0;for(let I of H)L.set(I,b),b+=I.length;return new TextDecoder().decode(L)}async function F(){try{let[x,,M]=await Promise.all([j(d.stdout,!0),j(d.stderr,!1),d.status]);if(k||!M.success&&M.code>=124||M.signal)return{kind:"unknown"};let O=dr(x,M.code);return O.kind==="result"?O:{kind:"unknown"}}catch{return v(),await D}}try{return await Promise.race([F(),D])}finally{clearTimeout(A),E?.removeEventListener("abort",W)}}function Ze(){let e=new Map,t=0;return{take(n){let r=e.get(n)??0;if(t>=4||r>=2)return null;t++,e.set(n,r+1);let s=!1;return()=>{s||(s=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function bt(e,{share:t=!0,pool:n=Ze()}={}){let r=new Map;return async(s,u,{signal:f,principal:m,digest:E}={})=>{let y=JSON.stringify([s,u]);if(f?.aborted)return{kind:"unknown"};let d=r.get(y);if(!d){let A=n.take(s);if(!A)return{kind:"busy"};d=Object.assign(new Set,{release:A}),r.set(y,d)}if(d.size>=32||[...d].some(A=>A.controller.signal.aborted))return{kind:"busy"};let h=t?d.values().next().value:void 0;if(!h){let A=new AbortController,v=Promise.resolve().then(()=>e(s,u,{signal:A.signal,principal:m,digest:E})).finally(()=>{d.delete(h),d.size===0&&(r.delete(y),d.release())});h={controller:A,promise:v,callers:0},d.add(h)}h.callers++;let k;try{if(!f)return await h.promise;let A=new Promise(v=>{k=()=>v({kind:"unknown"}),f.addEventListener("abort",k,{once:!0}),f.aborted&&k()});return await Promise.race([h.promise,A])}finally{k&&f.removeEventListener("abort",k),h.callers--,h.callers===0&&f?.aborted&&h.controller.abort()}}}var Ye=["completed","failed","refused","partial"],ur=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function At(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Ye[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!ur.includes(n.error?.kind)))return{kind:"unknown"};let r={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(r.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:r}}var St=new Map([["read-checks-passed",0],...["missing-credential","malformed-credential","account-mismatch","account-unverified","read-checks-failed","authentication-rejected","permission-denied"].map(e=>[e,2])]),Tt=new Map([["workers.dev subdomain","workers-subdomain"]]),pr=new Set(["verified","unverified","authentication-rejected","permission-denied","not-found"]),fr=new Set(["none","unverified"]),Ve=e=>({site:e,state:"unknown",checks:[]});function Nt(e,t){let n=Ve(t);if(e?.command!=="site add"||e.site!==t)return n;let r=e.result?.report;if(r?.scope!=="worker"||r.operation!=="add"||!St.has(r.state)||e.code!==St.get(r.state)||e.ok!==(e.code===0)||!fr.has(r.writes)||!Array.isArray(r.checks)||r.checks.length>Tt.size)return n;let s=[];for(let u of r.checks){let f=Tt.get(u?.check);if(!f||!pr.has(u.state)||s.some(m=>m.id===f))return n;s.push({id:f,state:u.state})}return r.state!=="read-checks-passed"?{site:t,state:r.state,checks:s}:s.length&&s.every(u=>u.state==="verified")?{site:t,state:"ready",checks:s}:n}function _t(e){let t=[],n=()=>{let r=e();return t=t.filter(s=>r-s.at<6e4)};return{full(r){let s=n();return s.length>=30||s.filter(u=>u.tenant===r).length>=10},started(r){t.push({tenant:r,at:e()})}}}import{lstat as mr,realpath as hr}from"node:fs/promises";import{basename as gr,dirname as vt,isAbsolute as Ot,join as Er,sep as Rt}from"node:path";var $t=["tenant","accountId","tokenEnv","stateDir"],yr=e=>e&&Object.keys(e).every(t=>$t.includes(t))&&$t.every(t=>typeof e[t]=="string")&&/^[a-z0-9][a-z0-9-]*$/.test(e.tenant)&&/^[a-f0-9]{32}$/i.test(e.accountId)&&/^[A-Z][A-Z0-9_]*$/.test(e.tokenEnv)&&Ot(e.stateDir);async function kr(e){let t=e,n=[];for(;;)try{return Er(await hr(t),...n).normalize("NFC").toLowerCase()}catch{if(vt(t)===t)return e.normalize("NFC").toLowerCase();n=[gr(t),...n],t=vt(t)}}var Dt=(e,t)=>e===t||e.startsWith(t.endsWith(Rt)?t:t+Rt);async function wr(e){try{let t=await mr(e);return t.isDirectory()&&!t.isSymbolicLink()&&(t.mode&63)===0}catch{return!1}}async function xt(e,t,n){let r=new Map,s=async(m,{accountId:E,tokenEnv:y,stateDir:d})=>{let h=r.get(m)??[];r.set(m,h),h.push({accountId:String(E).toLowerCase(),tokenEnv:String(y),dir:typeof d=="string"&&Ot(d)?await kr(d):null})};for(let m of e)typeof m?.tenant=="string"&&await s(m.tenant,m);for(let m of t)await s(m.tenant,m);let u=m=>[...r].some(([E,y])=>E!==m&&r.get(m).some(d=>y.some(h=>d.accountId===h.accountId||d.tokenEnv===h.tokenEnv||d.dir!==null&&h.dir!==null&&(Dt(d.dir,h.dir)||Dt(h.dir,d.dir))))),f=new Map;for(let m of e){let E=()=>t.filter(y=>y.tenant===m.tenant).every(y=>y.accountId.toLowerCase()===m.accountId.toLowerCase()&&y.tokenEnv===m.tokenEnv&&y.stateDir===m.stateDir);!yr(m)||e.filter(y=>y?.tenant===m.tenant).length!==1?n("preflight_profile_invalid"):u(m.tenant)?n("preflight_profile_shared"):E()?await wr(m.stateDir)?f.set(m.tenant,{...m}):n("preflight_state_folder_refused"):n("preflight_site_disagrees")}return f}var ce="site status",Ee="site add preflight",Lt=e=>(e&&typeof e=="object"&&!(e instanceof RegExp)&&Object.values(e).forEach(Lt),Object.freeze(e)),Mt=/^[a-z0-9][a-z0-9-]*$/,Nr=/^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/,It=/^\/[^\x00-\x1f\x7f]*$/,Ct=["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"],de=Lt({[ce]:{input:["site"],argv:["site","status",{value:"name"},"--edge","cloudflare","--state",{value:"stateDir"},"--json"],values:{name:Mt,stateDir:It},timeout:1e4,maxBytes:65536,environment:Ct,project:(e,t)=>At({kind:"status",siteId:t,outcome:Ye[e.code],cli:{...e,error:e.error??null,state:e.result?.report?.state}},t)},[Ee]:{input:["name"],argv:["site","add",{value:"name"},"--edge","cloudflare","--state",{value:"stateDir"},"--preflight","--json"],values:{name:Nr,stateDir:It},timeout:3e4,maxBytes:65536,environment:Ct,project:Nt}});function _r(e,t){if(!Object.hasOwn(de,e))return!1;let n=de[e];return Array.isArray(t)&&t.length===n.argv.length&&n.argv.every((r,s)=>{let u=t[s];return typeof r=="string"?u===r:typeof u=="string"&&n.values[r.value].test(u)})}function vr(e){let t=u=>{let f=e?.commands?.find(m=>m.id===u);return{command:f,variants:f?.capability?.variants?.filter(m=>m.edge==="cloudflare")??[]}},n=t("site status"),r=t("site add"),s=new Set;return n.command?.exposure==="remote"&&n.variants.some(u=>u.exposure==="remote")&&s.add(ce),r.variants.some(u=>u.preflightExposure==="remote-preflight")&&s.add(Ee),s}async function Rr(e){if(typeof e!="string"||!et(e))return!1;try{let t=await br(e);return t.isDirectory()&&!t.isSymbolicLink()&&(t.mode&63)===0&&!(await Sr(e)).length}catch{return!1}}async function Ht({packageRoot:e,version:t,node:n,sites:r,profiles:s=[],preflight:u=!1,workDir:f,environment:m=process.env,now:E=Date.now,log:y=console.error}){if(![e,n].every(b=>typeof b=="string"&&et(b)))throw new Error("Invalid CLI configuration");let d=JSON.parse(await Ar(Qe(e,"package.json"),"utf8"));if(d.name!=="pagefeather"||d.version!==t||d.bin?.pagefeather!=="bin/pagefeather.mjs")throw new Error("Unexpected CLI package");let h=b=>import(Tr(Qe(e,b)).href),k=await h("deploy/provision/grammar.mjs"),{cloudflare:A}=await h("deploy/provision/cloudflare-edges.mjs"),{metadataDocument:v}=await h("deploy/provision/discovery.mjs"),D=vr(await v());if(!k.SITE_VERBS?.includes("status")||!Array.isArray(k.WRITE_VERBS)||k.WRITE_VERBS.includes("status")||!A.verbs.status||!D.has(ce))throw new Error("CLI status metadata unavailable");let W=new Map;for(let b of r){if(![b.tenant,b.id,b.name].every(C=>typeof C=="string"&&Mt.test(C))||!et(b.stateDir)||b.edge!=="cloudflare"||!/^[A-Z][A-Z0-9_]*$/.test(b.tokenEnv)||!/^[a-f0-9]{32}$/i.test(b.accountId))throw new Error("Invalid site configuration");let I=JSON.stringify([b.tenant,b.id]);if(W.has(I))throw new Error("Duplicate site configuration");W.set(I,{...b})}let j=b=>y("pagefeather management: "+b);if(f!==void 0&&!await Rr(f))throw new Error("The work folder must be an empty private folder");let F=new Map;u===!0&&(D.has(Ee)?f===void 0?j("preflight_work_folder_missing"):F=await xt(s,[...W.values()],j):j("preflight_cli_unavailable"));let x=Ze(),M=_t(E),O=({tokenEnv:b,accountId:I})=>{let C=m[b];return typeof C=="string"&&C?{CLOUDFLARE_API_TOKEN:C,CLOUDFLARE_ACCOUNT_ID:I}:null},H=async(b,I,C,X)=>{let U=de[b],Z=U.argv.map(ne=>typeof ne=="string"?ne:I[ne.value]);return _r(b,Z)?wt({node:n,entry:Qe(e,"bin/pagefeather.mjs"),cwd:f??e,args:Z,env:Object.fromEntries(U.environment.map(ne=>[ne,C[ne]])),timeout:U.timeout,maxBytes:U.maxBytes,signal:X}):{kind:"invalid_configuration"}},P=bt(async(b,I,{signal:C})=>{let X=W.get(JSON.stringify([b,I]));if(!X)return{kind:"not_found"};let U=O(X);if(!U)return{kind:"unavailable"};let Z=await H(ce,{name:X.name,stateDir:X.stateDir},U,C);return Z.kind!=="result"?{kind:"unknown"}:de[ce].project(Z.result,I)},{pool:x});async function L(b,I,C){let X=F.get(b),U=X&&O(X);if(!U)return{kind:"unavailable"};if(M.full(b))return{kind:"limited"};let Z=x.take(b);if(!Z)return{kind:"busy"};try{M.started(b);let ne=await H(Ee,{name:I,stateDir:X.stateDir},U,C);return{kind:"preflight",result:ne.kind==="result"?de[Ee].project(ne.result,I):Ve(I)}}finally{Z()}}return{available:(b,I)=>D.has(b)&&(b!==Ee||F.has(I)),async run(b,I,C,{signal:X}={}){if(!Object.hasOwn(de,b))return{kind:"unknown_command"};let U=de[b];return typeof I!="string"||!C||Object.keys(C).length!==U.input.length||!U.input.every(Z=>typeof C[Z]=="string")?{kind:"invalid_input"}:b===ce?P(I,C.site,{signal:X}):U.values.name.test(C.name)?L(I,C.name,X):{kind:"invalid_input"}}}}var $r=e=>(t,n,{signal:r}={})=>e.run(ce,t,{site:n},{signal:r});async function Wt(e){return $r(await Ht(e))}import{DatabaseSync as Dr}from"node:sqlite";function Oe(e,t=""){return{async lookup(n){let r=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(r.length!==1)return null;let s=r[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(s,f)))throw new Error("Invalid token row");let u=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[s.tenant,s.principal]);return{tenant:s.tenant,principal:s.principal,expiresAt:s.expires_at,revokedAt:s.revoked_at,grants:u}}}}var ue=Object.freeze({any:"any",testChange:"test-change"}),Q=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function Ft(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new Q("unavailable",{cause:new Error("Invalid statement")});return e}var jt=new WeakSet;function l(e,...t){let n=e[0],r=[];t.forEach((u,f)=>{if(u!==null&&typeof u=="object"){if(!jt.has(u))throw new Error("Invalid SQL value");n+=u.sql,r.push(...u.params)}else n+="?",r.push(u);n+=e[f+1]});let s=Object.freeze({sql:n,params:Object.freeze(r)});return jt.add(s),s}var R=l`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`;function qt(e){let t=new Dr(e);return t.exec("PRAGMA foreign_keys = ON"),{db:t,...Oe((n,r)=>t.prepare(n).all(...r)),close:()=>t.close()}}function be(e){e.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");function t(n){let{sql:r,params:s}=Ft(n),u=e.prepare(r);return u.columns().length?{rows:u.all(...s).map(f=>({...f})),changes:0}:{rows:[],changes:Number(u.run(...s).changes)}}return{work:ue.any,async atomic(n){if(!Array.isArray(n)||!n.length||e.isTransaction)throw new Q("unavailable");let r=!1;try{e.exec("BEGIN IMMEDIATE");let s=n.map(t);return r=!0,e.exec("COMMIT"),s}catch(s){let u=e.isTransaction;try{u&&e.exec("ROLLBACK")}catch{throw new Q("unknown",{cause:s})}throw new Q(r&&!u?"unknown":"unavailable",{cause:s})}},async read(n){try{return{rows:t(n).rows,changes:0}}catch(r){throw new Q("unavailable",{cause:r})}}}}function xe(e,t,{limit:n=50,cursor:r=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let s=null;if(r!==null){if(typeof r!="string"||r.length>256||!/^[A-Za-z0-9_-]+$/.test(r))throw new Error("Invalid cursor");try{s=JSON.parse(atob(r.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(s)||s.length!==2||!Number.isSafeInteger(s[0])||typeof s[1]!="string"||!/^[a-f0-9-]{36}$/.test(s[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(s?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...s?[s[0],s[0],s[1]]:[],n+1],page(u){let f=u.slice(0,n),m=f.at(-1);return{operations:f,nextCursor:u.length<=n?null:btoa(JSON.stringify([m.created,m.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function Pt(e){let t=e.prepare("SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?");return{get(n,r,s){return t.get(n,r,s)??null},historyPage(n,r,s){let u=xe(n,r,s);return u.page(e.prepare(u.sql).all(...u.params))}}}var _=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),Ie=Object.freeze([_.packagesWrite,_.testChange]),Ae=Object.freeze([_.write,_.restore,_.remove,_.deleteData]),Se=JSON.stringify({command:"test-change"}),Or=new Map([["write",_.write],["restore",_.restore],["remove",_.remove],["delete_data",_.deleteData]]);function Ut(e){try{return Or.get(JSON.parse(e)?.command)??null}catch{return null}}var xr=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function Te(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:xr.has(e.error?.kind)?e.error.kind:"execution"}),t}async function Bt(e,t,n,r){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let s=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),u=Array.from(new Uint8Array(s),f=>f.toString(16).padStart(2,"0")).join("");return await Ir(e,u,n,r)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Ir(e,t,{tenant:n,site:r,action:s},u){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(u??Date.now()))return{allowed:!1,kind:"unauthenticated"};let m=E=>typeof E=="string"&&E.length>0;return!m(f.tenant)||!m(f.principal)||!Array.isArray(f.grants)||f.grants.some(E=>!E||typeof E!="object"||!m(E.action)||!(E.site===null||m(E.site)))?{allowed:!1,kind:"store_unavailable"}:!m(n)||f.tenant!==n||!m(s)||!(r===null||m(r))||!f.grants.some(E=>E.action===s&&E.site===r)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}var zt=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Xt=String.raw`export const TEXT_LIMIT = 200;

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
`,Gt=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,Jt=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var Kt="([A-Za-z0-9_-]{1,256})";var Zt=new RegExp("^/passkeys/register/"+Kt+"/"+Kt+"$");var ee=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Cr=5,Lr=20,Mr=60,Hr=5,Wr=15,Yt=36e5,jr=10,Fr=864e5,qr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),on=Object.values(_),Pr=[_.operationsRead,_.siteRead,_.preflight,_.approve],Ur=on.filter(e=>!Pr.includes(e)),Br=["completed","refused","failed","partial"],zr={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:qr,action:e=>on.includes(e),writeAction:e=>Ur.includes(e),outcome:e=>Br.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function S(e,t){for(let[n,r]of Object.entries(t))if(!zr[r](e?.[n]))throw new Error("Invalid store input: "+n)}function ye(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return l`${R} + ${e}`}async function We(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function rt(e){return(await We(e)).slice(0,16).match(/.{4}/g).join("-")}var an=e=>We(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),Xr=(e,t)=>We(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),Gr=Object.freeze({count:0,last:null,full:null});async function Jr({count:e,last:t,full:n},r){return r.previous!==t?{reason:"previous"}:r.digest!==await an(r)?{reason:"digest"}:{count:e+1,last:r.digest,full:await Xr(n,r)}}var nt=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),sn=e=>l([`(${e.map(t=>`'${t}'`).join(", ")})`]),He=l`(SELECT event FROM audit WHERE event IN ${sn(Object.keys(nt))} ORDER BY seq DESC LIMIT 1)`,Vt=l`COALESCE(${He}, 'none') NOT IN ${sn(Object.keys(nt).filter(e=>nt[e]))}`,Qt=l`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,en=e=>({optional:l`UPDATE tokens SET revoked_at = ${R} WHERE revoked_at IS NULL AND ${e}`}),Ce=e=>l`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,oe=()=>crypto.randomUUID(),re=(...e)=>e.reduce((t,n)=>l`${t} AND ${n}`),Ne=({token:e,tenant:t,principal:n,site:r,action:s})=>l`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${R} AND g.site = ${r} AND g.action = ${s})`,tn=e=>l`(SELECT principal FROM tokens WHERE digest = ${e})`,tt=Ne({token:l`o.requester_token`,tenant:l`o.tenant`,principal:l`o.principal`,site:l`o.site`,action:l`o.required_action`}),Kr=l`(${Ie[0]}, ${Ie[1]})`,nn=l`o.required_action IN (${Ae[0]}, ${Ae[1]},
  ${Ae[2]}, ${Ae[3]})`,Zr=l`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Le=l`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Kr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Me=l`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${R}`,rn=l`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function cn(e,{storeId:t,generation:n}){let r=await je(e,{storeId:t,generation:n}).writers.get();return r?.store_id===t&&r.generation===n}function Yr(e,{storeId:t,generation:n}){S({storeId:t,generation:n},{storeId:"id",generation:"positive"});let r=l`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:s}=e,u=(a,i)=>s===ue.any||s===ue.testChange&&a===_.testChange&&i===Se,f=s===ue.any?l`1 = 1`:s===ue.testChange?l`o.required_action = ${_.testChange} AND o.request = ${Se}`:l`1 = 0`,m=async a=>(await e.read(a)).rows,E=async a=>(await m(a))[0]??null;async function y({claimId:a,event:i,tenant:o=null,site:c=null,subject:p,actor:g},w,T,$){S({claimId:a},{claimId:"uuid"}),typeof g=="string"?(S({actor:g},{actor:"id"}),g="operator:"+g):g=g.kind+":"+g.name;let q=await an({claim_id:a,event:i,tenant:o,site:c,subject:p,actor:g}),G=l`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${a})`,B=[l`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${a}, ${o}, ${c}, ${i}, ${p}, ${g}, ${R}, ${q},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${$} AND ${w}`,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${G}`];for(let J of T(G,a)){if(J.optional){B.push(J.optional);continue}B.push(J,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${G}`)}let ie;try{ie=await e.atomic(B)}catch(J){if(!(J instanceof Q)||J.kind!=="unavailable")return{kind:"unknown",claimId:a};try{return{kind:(await E(l`SELECT digest FROM audit WHERE claim_id = ${a}`))?.digest===q?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:a}}}let Y=Array.isArray(ie)&&ie.length===B.length?ie[0]?.changes:null;return Y===1?{kind:"won",claimId:a}:Y===0?{kind:"refused"}:{kind:"unknown",claimId:a}}async function d(a,i,o,c=r){let p=await y(a,i,o,c);return p.kind==="stored"?{kind:"unknown",claimId:a.claimId}:p}let h={tenant:"id",site:"id"},k=(a,i,o,c)=>l`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${o} AND o.tenant = ${a} AND o.site = ${i} AND ${c})`,A={add({claimId:a,actor:i,tenant:o}){return S({actor:i,tenant:o},{actor:"id",tenant:"id"}),d({claimId:a,event:"tenant.add",tenant:o,subject:o,actor:i},l`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${o})`,c=>[l`INSERT INTO tenants (id) SELECT ${o} WHERE ${c}`])},list:()=>m(l`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${R}) AS tokens
      FROM tenants t ORDER BY t.id`)},v=a=>l`EXISTS (SELECT 1 FROM tenants WHERE id = ${a})`,D={add({claimId:a,actor:i,tenant:o,principal:c}){return S({actor:i,tenant:o,principal:c},{actor:"id",tenant:"id",principal:"id"}),d({claimId:a,event:"principal.add",tenant:o,subject:c,actor:i},l`${v(o)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${o} AND id = ${c})`,p=>[l`INSERT INTO principals (tenant, id) SELECT ${o}, ${c} WHERE ${p}`])}},W={add({claimId:a,actor:i,tenant:o,site:c}){return S({actor:i,tenant:o,site:c},{actor:"id",...h}),d({claimId:a,event:"site.add",tenant:o,site:c,subject:c,actor:i},l`${v(o)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${o} AND id = ${c})`,p=>[l`INSERT INTO sites (tenant, id) SELECT ${o}, ${c} WHERE ${p}`])},list:a=>m(l`SELECT tenant, id FROM sites WHERE tenant = ${a} ORDER BY id`)},j={issue({claimId:a,actor:i,tenant:o,principal:c,digest:p,ttl:g}){S({actor:i,tenant:o,principal:c,digest:p},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let w=ye(g,ee.token);return d({claimId:a,event:"token.issue",tenant:o,subject:p,actor:i},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${o} AND id = ${c})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${p})`,T=>[l`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${p}, ${o}, ${c}, ${w} WHERE ${T}`])},revoke({claimId:a,actor:i,tenant:o,digest:c}){return S({actor:i,tenant:o,digest:c},{actor:"id",tenant:"id",digest:"digest"}),d({claimId:a,event:"token.revoke",tenant:o,subject:c,actor:i},l`EXISTS (SELECT 1 FROM tokens WHERE digest = ${c} AND tenant = ${o} AND revoked_at IS NULL)`,p=>[l`UPDATE tokens SET revoked_at = ${R} WHERE digest = ${c} AND ${p}`])},list:a=>m(l`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${a} ORDER BY t.principal, t.digest`)};function F({actor:a,tenant:i,principal:o,site:c,action:p}){return S({actor:a,tenant:i,principal:o,action:p},{actor:"id",tenant:"id",principal:"id",action:"action"}),c!==null&&S({site:c},{site:"id"}),{subject:JSON.stringify([o,c,p]),match:l`tenant = ${i} AND principal = ${o} AND site IS ${c} AND action = ${p}`}}let x={list:(a,i)=>m(l`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${a} AND site IS ${i} ORDER BY principal, action`),add(a){let{claimId:i,actor:o,tenant:c,principal:p,site:g,action:w}=a,{subject:T,match:$}=F(a);return d({claimId:i,event:"grant.add",tenant:c,site:g,subject:T,actor:o},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${c} AND id = ${p})
          AND (${g} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${c} AND id = ${g}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${$})`,q=>[l`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${c}, ${p}, ${g}, ${w} WHERE ${q}`])},remove(a){let{claimId:i,actor:o,tenant:c,site:p}=a,{subject:g,match:w}=F(a);return d({claimId:i,event:"grant.remove",tenant:c,site:p,subject:g,actor:o},l`EXISTS (SELECT 1 FROM grants WHERE ${w})`,T=>[l`DELETE FROM grants WHERE ${w} AND ${T}`])}},M={get:(a,i)=>E(l`SELECT * FROM enrollments WHERE tenant = ${a} AND site = ${i}`),set({claimId:a,actor:i,tenant:o,site:c,adminOrigin:p,state:g,expectedRevision:w,resume:T=!1}){if(S({actor:i,tenant:o,site:c,adminOrigin:p,expectedRevision:w},{actor:"id",...h,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(g)||T&&g!=="active")throw new Error("Invalid store input: state");return d({claimId:a,event:"enrollment."+(T?"resumed":g),tenant:o,site:c,subject:p,actor:i},re(l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${o} AND id = ${c})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${o} AND site = ${c}), 0) = ${w}`,...T?[l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${o} AND site = ${c}
            AND state = 'suspended' AND admin_origin = ${p})`]:[]),$=>[l`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${o}, ${c}, ${p}, 1, ${g} WHERE ${$}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},O={get:(a,i)=>E(l`SELECT * FROM policies WHERE tenant = ${a} AND site = ${i}`),set({claimId:a,actor:i,tenant:o,site:c,selfConfirm:p,expectedRevision:g}){return S({actor:i,tenant:o,site:c,selfConfirm:p,expectedRevision:g},{actor:"id",...h,selfConfirm:"flag",expectedRevision:"count"}),d({claimId:a,event:"policy.set",tenant:o,site:c,subject:"self_confirm="+p,actor:i},l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${o} AND id = ${c})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${o} AND site = ${c}), 0) = ${g}`,w=>[l`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${o}, ${c}, 1, ${Number(p)} WHERE ${w}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},H={get:(a,i,o)=>E(l`SELECT * FROM operations WHERE tenant = ${a} AND site = ${i} AND id = ${o}`),async historyPage(a,i,o){let c=xe(a,i,o);return c.page(await m(c))},async submit({claimId:a,tenant:i,site:o,key:c,request:p,action:g,requesterDigest:w,ttl:T,changeId:$=null,enrollmentRevision:q=null,policyRevision:G=null}){S({tenant:i,site:o,key:c,request:p,action:g,requesterDigest:w},{...h,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let B=Ie.includes(g);if(Ut(p)!==(B?null:g))throw new Error("Invalid store input: action");if(B)S({changeId:$,enrollmentRevision:q,policyRevision:G},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if($!==null||q!==null||G!==null)throw new Error("Invalid store input: changeId");let ie=ye(T,ee.operation);if(!u(g,p))return{kind:"unsupported"};let Y=await We(JSON.stringify([o,p])),J=tn(w),se=Ne({token:w,tenant:i,principal:J,site:o,action:g}),Je=[se,l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND principal = ${J} AND key = ${c})`];B&&Je.push(l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND site = ${o} AND change_id = ${$})`,l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${o}
            AND state = 'active' AND revision = ${q})`,l`EXISTS (SELECT 1 FROM policies WHERE tenant = ${i} AND site = ${o} AND revision = ${G})`);let mt=l`tenant = ${i} AND state = 'queued' AND expires_at > ${R}`,ht=l`tenant = ${i} AND created > ${R} - ${Yt}`,gt=l`principal = ${J}`,Et=l`expires_at - ${R}`,yt=l`created + ${Yt} - ${R}`,kt=[[mt,Et,Lr],[ht,yt,Mr],[re(mt,gt),Et,Hr],[re(ht,gt),yt,Wr]],er=re(...kt.map(([V,,$e])=>l`(SELECT count(*) FROM operations WHERE ${V}) < ${$e}`)),[tr,nr,rr,or]=kt.map(([V,$e,De])=>l`coalesce((SELECT ${$e} FROM operations WHERE ${V} ORDER BY 1 DESC LIMIT 1 OFFSET ${De-1}), 0)`);await H.completeLeftTest({tenant:i,site:o});let ge=await y({claimId:a,event:"operation.submit",tenant:i,site:o,subject:a,actor:{kind:"token",name:w}},re(...Je,er),V=>[l`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${a}, ${i}, ${J}, ${o}, ${c}, ${Y}, 'queued', ${R}, ${R},
          ${p}, ${g}, ${w}, ${ie}, ${$}, ${q}, ${G}
        WHERE ${V}`],r);if(!["refused","stored"].includes(ge.kind))return ge;let Ke=ge.kind==="stored"?{kind:"unknown",claimId:a}:ge;try{let V=await E(l`SELECT * FROM operations WHERE tenant = ${i} AND principal = ${J}
          AND key = ${c} AND ${se}`);if(!V){let De=ge.kind==="refused"&&await E(l`SELECT max(${tr}, ${nr}, ${rr}, ${or}) AS wait WHERE ${re(...Je)}`);return De?.wait>0?{kind:"limited",retryAfter:De.wait}:Ke}return V.digest===Y&&V.required_action===g&&V.requester_token===w&&V.change_id===$?{kind:"existing",operation:V}:{kind:"conflict"}}catch{return Ke===ge?{kind:"unavailable"}:Ke}},cancel({claimId:a,tenant:i,site:o,operationId:c,requesterDigest:p}){S({tenant:i,site:o,operationId:c,requesterDigest:p},{...h,operationId:"uuid",requesterDigest:"digest"});let g=Ne({token:p,tenant:i,principal:l`o.principal`,site:o,action:l`o.required_action`});return d({claimId:a,event:"operation.cancel",tenant:i,site:o,subject:c,actor:{kind:"token",name:p}},k(i,o,c,l`o.state = 'queued' AND ${g}`),w=>[l`UPDATE operations SET state = 'cancelled', updated = ${R} WHERE id = ${c} AND ${w}`])},expire({claimId:a,actor:i,tenant:o,site:c,operationId:p}){return S({actor:i,tenant:o,site:c,operationId:p},{actor:"id",...h,operationId:"uuid"}),d({claimId:a,event:"operation.expire",tenant:o,site:c,subject:p,actor:i},k(o,c,p,l`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${R})`),g=>[l`UPDATE operations SET state = 'expired', updated = ${R} WHERE id = ${p} AND ${g}`])},claim({claimId:a,tenant:i,site:o,operationId:c,approvalId:p,configRevision:g}){S({tenant:i,site:o,operationId:c,approvalId:p,configRevision:g},{...h,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let w=Ne({token:l`a.approver_token`,tenant:l`a.tenant`,principal:l`a.approver`,site:l`a.site`,action:_.approve});return d({claimId:a,event:"operation.claim",tenant:i,site:o,subject:c,actor:{kind:"approval",name:p}},k(i,o,c,re(f,nn,Me,tt,Le,rn,l`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${p} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${R}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${g}
          AND ${w})`)),T=>[l`UPDATE approvals SET consumed_at = ${R}, consumed_claim = ${a}
          WHERE id = ${p} AND consumed_at IS NULL AND ${T}`,l`UPDATE operations SET state = 'running', run_claim = ${a}, updated = ${R}
          WHERE id = ${c} AND state = 'queued' AND ${T}`])},finish({claimId:a,actor:i,tenant:o,site:c,operationId:p,runClaimId:g,state:w,result:T}){return S({actor:i,tenant:o,site:c,operationId:p,runClaimId:g},{actor:"id",...h,operationId:"uuid",runClaimId:"uuid"}),w!=="unknown"&&S({state:w},{state:"outcome"}),d({claimId:a,event:"operation."+w,tenant:o,site:c,subject:p,actor:i},k(o,c,p,l`o.state = 'running' AND o.run_claim = ${g}`),$=>[l`UPDATE operations SET state = ${w}, result = ${JSON.stringify(Te(T))}, updated = ${R}
          WHERE id = ${p} AND state = 'running' AND ${$}`])},completeTest({claimId:a,tenant:i,site:o,operationId:c,runClaimId:p}){return S({tenant:i,site:o,operationId:c,runClaimId:p},{...h,operationId:"uuid",runClaimId:"uuid"}),d({claimId:a,event:"operation.completed",tenant:i,site:o,subject:c,actor:{kind:"service",name:"test-change"}},k(i,o,c,l`o.state = 'running' AND o.run_claim = ${p}
        AND o.required_action = ${_.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),g=>[l`UPDATE operations SET state = 'completed', result = ${JSON.stringify(Te({code:0,ok:!0}))},
        updated = ${R} WHERE id = ${c} AND state = 'running' AND ${g}`])},async completeLeftTest({tenant:a,site:i}){S({tenant:a,site:i},h);try{let o=await E(l`SELECT id, run_claim FROM operations WHERE tenant = ${a} AND site = ${i}
          AND state = 'running' AND required_action = ${_.testChange}`);return o?await H.completeTest({claimId:oe(),tenant:a,site:i,operationId:o.id,runClaimId:o.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:a,actor:i,tenant:o,site:c,operationId:p}){return S({actor:i,tenant:o,site:c,operationId:p},{actor:"id",...h,operationId:"uuid"}),d({claimId:a,event:"operation.recover",tenant:o,site:c,subject:p,actor:i},k(o,c,p,l`o.state = 'running'`),g=>[l`UPDATE operations SET state = 'unknown', updated = ${R}
          WHERE id = ${p} AND state = 'running' AND ${g}`])},settle({claimId:a,actor:i,tenant:o,site:c,operationId:p,state:g}){return S({actor:i,tenant:o,site:c,operationId:p,state:g},{actor:"id",...h,operationId:"uuid",state:"outcome"}),d({claimId:a,event:"operation.settle",tenant:o,site:c,subject:p,actor:i},k(o,c,p,l`o.state = 'unknown'`),w=>[l`UPDATE operations SET state = ${g}, updated = ${R}
          WHERE id = ${p} AND state = 'unknown' AND ${w}`])}},P={issue({claimId:a,tenant:i,site:o,operationId:c,approverDigest:p,configRevision:g,ttl:w}){S({tenant:i,site:o,operationId:c,approverDigest:p,configRevision:g},{...h,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let T=ye(w,ee.approval),$=tn(p);return d({claimId:a,event:"approval.issue",tenant:i,site:o,subject:c,actor:{kind:"token",name:p}},k(i,o,c,re(f,Me,nn,tt,Le,Ne({token:p,tenant:i,principal:$,site:o,action:_.approve}),l`${$} <> o.principal`)),q=>[l`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${a}, ${$}, o.principal, o.tenant, o.site, o.id, ${T},
            o.digest, ${g}, o.required_action, o.requester_token, ${p}
          FROM operations o WHERE o.id = ${c} AND ${q}`])}},L=(a,i,o)=>l`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${a} AND e.site = ${i} AND e.state = 'active' AND e.revision = ${o})`,b=(a,i,o)=>l`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${o} AND l.tenant = ${a} AND l.site = ${i} AND l.used_claim IS NULL
      AND l.expires_at > ${R} AND ${L(a,i,l`l.enrollment_revision`)})`,I=(a,i,o)=>l`UPDATE challenges SET used_claim = ${i}
    WHERE digest = ${a} AND used_claim IS NULL AND ${o}`;function C(a,i){let{claimId:o,tenant:c,site:p,operationId:g,challengeDigest:w,credentialId:T,signCount:$,backupState:q}=i;S({tenant:c,site:p,operationId:g,challengeDigest:w,credentialId:T,signCount:$,backupState:q},{...h,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let G=a==="confirm",B=l`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${T} AND k.enabled = 1
      AND (${$} > k.sign_count OR (${$} = 0 AND k.sign_count = 0)))`,ie=l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${w}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${a} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${R})`,Y=[Me,Le,B,ie],J=l`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${T} AND g.action = o.required_action)`;return G&&Y.push(f,Zr,J,tt,rn),d({claimId:o,event:"operation."+a,tenant:c,site:p,subject:g,actor:{kind:"passkey",name:T}},k(c,p,g,re(...Y)),se=>[I(w,o,se),l`UPDATE passkeys SET sign_count = ${$}, backup_state = ${Number(q)}
        WHERE tenant = ${c} AND site = ${p} AND credential_id = ${T} AND ${se}`,G?l`UPDATE operations SET state = 'running', run_claim = ${o}, updated = ${R}
          WHERE id = ${g} AND state = 'queued' AND ${se}`:l`UPDATE operations SET state = 'refused', updated = ${R}
          WHERE id = ${g} AND state = 'queued' AND ${se}`])}let X=a=>l`${a} AND used_claim IS NULL AND expires_at > ${R}`,U=a=>l`(SELECT count(*) FROM challenges WHERE ${X(a)}) < ${Cr}`,Z=a=>({optional:l`DELETE FROM challenges WHERE ${a} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${R} ORDER BY expires_at LIMIT ${jr})`}),ne={issue({claimId:a,actor:i,tenant:o,site:c,purpose:p,digest:g,ttl:w,operationId:T=null,linkDigest:$=null}){S({actor:i,tenant:o,site:c,digest:g},{actor:"id",...h,digest:"digest"});let q=ye(w,ee.challenge),G={claimId:a,event:"challenge."+p,tenant:o,site:c,subject:g,actor:{kind:"page",name:i}};if(p==="register"&&T===null)return S({linkDigest:$},{linkDigest:"digest"}),d(G,l`${b(o,c,$)} AND ${U(l`link_digest = ${$}`)}`,B=>[Z(B),l`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${g}, l.tenant, l.site, ${p}, l.digest, l.enrollment_revision, ${q}
            FROM registration_links l WHERE l.digest = ${$} AND ${B}`]);if(!["confirm","refuse"].includes(p)||$!==null)throw new Error("Invalid store input: purpose");return S({operationId:T},{operationId:"uuid"}),d(G,k(o,c,T,re(Me,Le,l`o.enrollment_revision IS NOT NULL`,U(l`operation_id = ${T}`))),B=>[Z(B),l`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${g}, o.tenant, o.site, ${p}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${q}
          FROM operations o WHERE o.id = ${T} AND ${B}`])},async retryAfter(a,i,{operationId:o=null,linkDigest:c=null}){if(S({tenant:a,site:i},h),o===null==(c===null))throw new Error("Invalid store input: operationId or linkDigest");o===null?S({linkDigest:c},{linkDigest:"digest"}):S({operationId:o},{operationId:"uuid"});let p=o===null?l`link_digest = ${c}`:l`operation_id = ${o}`;return(await E(l`SELECT min(expires_at) - ${R} AS wait FROM challenges
        WHERE tenant = ${a} AND site = ${i} AND ${X(p)} AND NOT ${U(p)}`)).wait},async startedWith({tenant:a,site:i,operationId:o,challengeDigest:c,credentialId:p}){return S({tenant:a,site:i,operationId:o,challengeDigest:c,credentialId:p},{...h,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await E(l`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${o} AND o.tenant = ${a} AND o.site = ${i}
          AND c.digest = ${c}
          AND a.actor = ${"passkey:"+p}`)!=null},confirm:a=>C("confirm",a),refuse:a=>C("refuse",a)},ft=(a,i,o,c)=>l`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${o} AND r.tenant = ${a} AND r.site = ${i} AND r.state = 'pending' AND ${c})`,Kn={get:(a,i,o)=>E(l`SELECT * FROM passkeys WHERE tenant = ${a}
      AND site = ${i} AND credential_id = ${o}`),list:(a,i)=>m(l`SELECT * FROM passkeys WHERE tenant = ${a} AND site = ${i} ORDER BY created, credential_id`),pending:(a,i)=>m(l`SELECT * FROM pending_registrations WHERE tenant = ${a} AND site = ${i}
      AND state = 'pending' AND expires_at > ${R} ORDER BY expires_at, id`),issueLink({claimId:a,actor:i,tenant:o,site:c,principal:p,digest:g,ttl:w}){S({actor:i,tenant:o,site:c,principal:p,digest:g},{actor:"id",...h,principal:"id",digest:"digest"});let T=ye(w,ee.link);return d({claimId:a,event:"passkey.link",tenant:o,site:c,subject:g,actor:i},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${o} AND id = ${p})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${o} AND site = ${c} AND state = 'active')`,$=>[l`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${g}, e.tenant, e.site, ${p}, e.revision, ${T}
          FROM enrollments e WHERE e.tenant = ${o} AND e.site = ${c} AND ${$}`])},async register({claimId:a,tenant:i,site:o,linkDigest:c,challengeDigest:p,credentialId:g,publicKey:w,signCount:T,backupEligible:$,backupState:q,ttl:G}){S({tenant:i,site:o,linkDigest:c,challengeDigest:p,credentialId:g,publicKey:w,signCount:T,backupEligible:$,backupState:q},{...h,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let B=ye(G,ee.registration),ie=await rt(w);return d({claimId:a,event:"passkey.register",tenant:i,site:o,subject:a,actor:{kind:"link",name:c}},re(b(i,o,c),l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${p}
        AND c.purpose = 'register' AND c.link_digest = ${c} AND c.tenant = ${i} AND c.site = ${o}
        AND c.used_claim IS NULL AND c.expires_at > ${R})`),Y=>[I(p,a,Y),l`UPDATE registration_links SET used_claim = ${a}
          WHERE digest = ${c} AND used_claim IS NULL AND ${Y}`,l`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${a}, l.digest, l.tenant, l.site, l.principal, ${g}, ${w}, ${ie},
            ${T}, ${Number($)}, ${Number(q)}, l.enrollment_revision, ${B}, 'pending'
          FROM registration_links l WHERE l.digest = ${c} AND ${Y}`])},accept({claimId:a,actor:i,tenant:o,site:c,pendingId:p,code:g}){return S({actor:i,tenant:o,site:c,pendingId:p,code:g},{actor:"id",...h,pendingId:"uuid",code:"id"}),d({claimId:a,event:"passkey.accept",tenant:o,site:c,subject:p,actor:i},ft(o,c,p,l`r.short_code = ${g} AND r.expires_at > ${R}
          AND ${L(o,c,l`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),w=>[l`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${p} AND state = 'pending' AND ${w}`,l`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${R}
            FROM pending_registrations r WHERE r.id = ${p} AND ${w}`])},refuse({claimId:a,actor:i,tenant:o,site:c,pendingId:p}){return S({actor:i,tenant:o,site:c,pendingId:p},{actor:"id",...h,pendingId:"uuid"}),d({claimId:a,event:"passkey.refuse",tenant:o,site:c,subject:p,actor:i},ft(o,c,p,l`1 = 1`),g=>[l`UPDATE pending_registrations SET state = 'refused' WHERE id = ${p} AND ${g}`])},disable({claimId:a,actor:i,tenant:o,site:c,credentialId:p}){S({actor:i,tenant:o,site:c,credentialId:p},{actor:"id",...h,credentialId:"blob"});let g=l`tenant = ${o} AND site = ${c} AND credential_id = ${p}`;return d({claimId:a,event:"passkey.disable",tenant:o,site:c,subject:p,actor:i},l`EXISTS (SELECT 1 FROM passkeys WHERE ${g} AND enabled = 1)`,w=>[l`UPDATE passkeys SET enabled = 0 WHERE ${g} AND ${w}`])},enable({claimId:a,actor:i,tenant:o,site:c,credentialId:p,host:g}){S({actor:i,tenant:o,site:c,credentialId:p,host:g},{actor:"id",...h,credentialId:"blob",host:"host"});let w=l`k.tenant = ${o} AND k.site = ${c} AND k.credential_id = ${p}`,T=l`json_extract(r.subject, '$[2]')`;return d({claimId:a,event:"passkey.enable",tenant:o,site:c,subject:p,actor:i},l`EXISTS (SELECT 1 FROM passkeys k WHERE ${w} AND k.enabled = 0
          AND (SELECT ${T} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${g}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${T} <> ${g}
            AND r.at > k.created - ${Fr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,$=>[l`UPDATE passkeys AS k SET enabled = 1 WHERE ${w} AND ${$}`])}},ve=a=>l`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${a})`,we=(a,i)=>l`UPDATE writer_authority SET generation = ${n+1}, phase = ${a}
    WHERE singleton = 1 AND ${i}`,Re=(a,i)=>{if(S({other:a,snapshot:i},{other:"id",snapshot:"digest"}),a===t)throw new Error("Invalid store input: other");return JSON.stringify([a,i])},Zn={get:()=>E(l`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:a,actor:i}){return S({actor:i},{actor:"id"}),d({claimId:a,event:"writer.initialize",subject:t+"/1",actor:i},l`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,o=>[l`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${o}`],l`1 = 1`)},advance({claimId:a,actor:i,phase:o,idle:c=!1}){if(S({actor:i,idle:c},{actor:"id",idle:"flag"}),!["active","paused"].includes(o))throw new Error("Invalid store input: phase");return d({claimId:a,event:"writer."+o,subject:t+"/"+(n+1),actor:i},l`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Vt} AND (${+!c} = 1 OR ${Qt})`,p=>[we(o,p)],l`1 = 1`)}},Yn={retire({claimId:a,actor:i,destination:o,snapshot:c,last:p}){return S({actor:i,last:p},{actor:"id",last:"digest"}),d({claimId:a,event:"writer.moved",subject:Re(o,c),actor:i},l`${Vt} AND ${Qt} AND ${Ce(p)}`,g=>[we("paused",g),en(g)],ve("paused"))},open({claimId:a,actor:i,source:o,snapshot:c,last:p}){return S({actor:i,last:p},{actor:"id",last:"digest"}),d({claimId:a,event:"writer.open",subject:Re(o,c),actor:i},l`${He} = 'store.restore' AND ${Ce(p)}`,g=>[we("active",g)],ve("paused"))},abandon({claimId:a,actor:i,source:o,snapshot:c,last:p,phase:g}){return S({actor:i,last:p},{actor:"id",last:"digest"}),d({claimId:a,event:"writer.abandoned",subject:Re(o,c),actor:i},l`${He} IN ('store.restore', 'writer.open') AND ${Ce(p)}`,w=>[we("paused",w),en(w)],ve(g))},reclaim({claimId:a,actor:i,destination:o,snapshot:c,last:p}){return S({actor:i,last:p},{actor:"id",last:"digest"}),d({claimId:a,event:"writer.reclaimed",subject:Re(o,c),actor:i},l`${He} = 'writer.moved' AND ${Ce(p)}`,g=>[we("active",g)],ve("paused"))}};async function Vn(a){S({claimId:a},{claimId:"uuid"});try{let i=await E(l`SELECT event, subject FROM audit WHERE claim_id = ${a}`);return i?{kind:"won",claimId:a,event:i.event,subject:i.subject}:{kind:"unknown",claimId:a}}catch{return{kind:"unknown",claimId:a}}}let Qn={list:a=>m(l`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${a} ORDER BY a.seq`),async verify({pageSize:a=500,count:i=null}={}){S({pageSize:a},{pageSize:"positive"}),i!==null&&S({count:i},{count:"positive"});let o=Gr,c=0;for(;;){let p=i===null?a:Math.min(a,i-o.count),g=await m(l`SELECT * FROM audit WHERE seq > ${c} ORDER BY seq LIMIT ${p}`);for(let w of g){let T=await Jr(o,w);if(T.reason)return{ok:!1,seq:w.seq,claimId:w.claim_id,reason:T.reason};o=T,c=w.seq}if(o.count===i)return{ok:!0,...o};if(g.length<p)return i!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...o}}}};return{steps:Yn,store:{auth:Oe((a,i)=>m({sql:a,params:i})," AND expires_at > "+R.sql),tenants:A,principals:D,sites:W,tokens:j,grants:x,enrollments:M,policies:O,operations:H,approvals:P,challenges:ne,passkeys:Kn,writers:Zn,audit:Qn,resolve:Vn}}}var je=(e,t)=>Yr(e,t).store;async function ln(e,{tenant:t,site:n,operationId:r}){try{let s=await e.operations.get(t,n,r);if(s?.required_action!==_.testChange)return{kind:"refused"};if(s.state==="completed")return{kind:"completed"};if(s.state!=="running")return{kind:"refused"};let{kind:u}=await e.operations.completeTest({claimId:oe(),tenant:t,site:n,operationId:r,runClaimId:s.run_claim});return u==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,r)).state==="completed"?"completed":u}}catch{return{kind:"unavailable"}}}var le=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},N=(e,t)=>{if(!e)throw new le(t)};function fe(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function pe(e){N(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return N(fe(t)===e,"malformed"),t}var un=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),it=(e,t)=>e.length===t.length&&e.every((n,r)=>n===t[r]);function Fe(e,t,n){N(n<8&&t<e.length,"malformed");let r=e[t]>>5,s=e[t]&31,u=t+1,f=s;if(r===7)return N(s>=20&&s<=22,"malformed"),[[!1,!0,null][s-20],u];if(s>=24){N(s<=26,"malformed");let y=1<<s-24;N(u+y<=e.length,"malformed"),f=0;for(let d of e.subarray(u,u+y))f=f*256+d;N(f>=[24,256,65536][s-24],"malformed"),u+=y}if(r===0)return[f,u];if(r===1)return[-1-f,u];if(r===2||r===3){N(f<=e.length-u,"malformed");let y=e.subarray(u,u+f);return[r===2?y:fn(y),u+f]}N(r!==6,"malformed");let m=()=>{let[y,d]=Fe(e,u,n+1);return u=d,y};if(r===4){let y=[];for(let d=0;d<f;d++)y.push(m());return[y,u]}let E=new Map;for(let y=0;y<f;y++){let d=m();N(["string","number"].includes(typeof d)&&!E.has(d),"malformed"),E.set(d,m())}return[E,u]}function pn(e){let[t,n]=Fe(e,0,0);return N(n===e.length,"malformed"),t}function fn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new le("malformed")}}function mn(e,{type:t,challenge:n,origin:r}){let s=fn(e),u;try{u=JSON.parse(s)}catch{throw new le("malformed")}N(u!==null&&typeof u=="object"&&!Array.isArray(u)&&JSON.stringify(u)===s.replaceAll("\\/","/"),"malformed"),N(u.type===t,"type"),N(typeof n=="string"&&n.length>0&&u.challenge===n,"challenge"),N(typeof r=="string"&&u.origin===r,"origin"),N((u.crossOrigin===void 0||u.crossOrigin===!1)&&u.topOrigin===void 0,"cross_origin")}async function hn(e,t,n){N(e.length>=37,"malformed"),N(typeof t=="string"&&t.length>0&&it(e.subarray(0,32),await un(new TextEncoder().encode(t))),"rp_id");let r=e[32];N(r&1,"user_presence"),N(r&4,"user_verification");let s=!!(r&8),u=!!(r&16);N(s||!u,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);N(!!(r&64)===n,"malformed");let m={signCount:f,backupEligible:s,backupState:u},E=37;if(n){N(e.length>=55,"malformed");let y=e[53]*256+e[54];E=55+y,N(y>=1&&y<=1023&&E<e.length,"credential_id"),m.credentialId=e.subarray(55,E);let[,d]=Fe(e,E,0);m.publicKey=e.subarray(E,d),E=d}if(r&128){let[y,d]=Fe(e,E,0);N(y instanceof Map,"malformed"),E=d}return N(E===e.length,"malformed"),m}var ot=2n**256n-2n**224n+2n**192n+2n**96n-1n,Vr=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,dn=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Qr(e,t){return e<ot&&t<ot&&(t*t-e*e*e+3n*e-Vr)%ot===0n}async function gn(e){let t=pn(e);N(t instanceof Map,"public_key");let n=(E,y)=>{let d=t.get(E);return N(d instanceof Uint8Array&&(y===void 0||d.length===y),"public_key"),d},r=t.get(3);N(r===-7||r===-257,"algorithm");let s,u,f,m;if(r===-7){N(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let E=n(-2,32),y=n(-3,32);N(Qr(dn(E),dn(y)),"public_key"),s="raw",u=Uint8Array.from([4,...E,...y]),f={name:"ECDSA",namedCurve:"P-256"}}else{let E=n(-1),y=n(-2);m=E.length,N(t.size===4&&t.get(1)===3&&E.length>=256&&E.length<=512&&E[0]>=(E.length===256?128:1)&&E.at(-1)%2===1&&it(y,[1,0,1]),"public_key"),s="jwk",u={kty:"RSA",n:fe(E),e:fe(y)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:r,signatureLength:m,key:await crypto.subtle.importKey(s,u,f,!1,["verify"])}}catch{throw new le("public_key")}}function eo(e){let t=new Uint8Array(64);N(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let r of[32,64]){let s=e[n+1],u=e.subarray(n+2,n+2+s);N(e[n]===2&&s>=1&&s<=33&&u.length===s,"signature");let f=u[0]===0;N(u[0]<128&&(f?s>1&&u[1]>=128:s<=32),"signature");let m=f?u.subarray(1):u;t.set(m,r-m.length),n+=2+s}return N(n===e.length,"signature"),t}async function to(e,t,n){let{algorithm:r,signatureLength:s,key:u}=await gn(e),f;r===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},u,eo(t),n):(N(t.length===s,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",u,t,n)),N(f===!0,"signature")}async function En({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:r,origin:s,rpId:u}){mn(pe(t),{type:"webauthn.create",challenge:r,origin:s});let f=pn(pe(n));N(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let m=await hn(f.get("authData"),u,!0);return N(it(m.credentialId,pe(e)),"credential_id"),await gn(m.publicKey),{credentialId:e,publicKey:fe(m.publicKey),signCount:m.signCount,backupEligible:m.backupEligible,backupState:m.backupState}}async function yn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:r,challenge:s,origin:u,rpId:f,passkey:m}){N(typeof m?.credentialId=="string"&&e===m.credentialId,"credential_id");let E=pe(t),y=pe(n);mn(E,{type:"webauthn.get",challenge:s,origin:u});let{signCount:d,backupEligible:h,backupState:k}=await hn(y,f,!1);N(h===m.backupEligible,"backup_flags");let A=new Uint8Array(y.length+32);return A.set(y),A.set(await un(E),y.length),await to(pe(m.publicKey),pe(r),A),N(d>m.signCount||d===0&&m.signCount===0,"counter"),{signCount:d,backupState:k}}var no=Object.freeze(["register","confirm","refuse"]),ro=no.slice(1),at=()=>fe(crypto.getRandomValues(new Uint8Array(32))),wn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),me=async e=>Array.from(await wn(e),t=>t.toString(16).padStart(2,"0")).join(""),qe=/^[A-Za-z0-9_-]{43}$/,kn=/^[A-Za-z0-9_-]{1,256}$/,oo=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function st(e,t,...n){return fe(await wn(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function io(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var Be=class extends Error{},K=(e,t)=>{if(!e)throw new Be(t)},Pe=e=>async t=>{try{return await e(t)}catch(n){return n instanceof Be?{kind:"refused",reason:n.message}:n instanceof le?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function bn({store:e,origin:t,rpId:n,accepts:r=[_.testChange]}){let s=new URL(t);if(s.origin!==t||s.hostname!==n||s.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function u(d){let h=await d;return h.kind==="unknown"&&(h=await e.resolve(h.claimId)),h.kind}async function f(d,h,k,A){let v=await u(d);if(v==="won")return null;if(v!=="refused")return{kind:v};let D=await e.challenges.retryAfter(h,k,A);return K(D!==null,"store"),{kind:"limited",retryAfter:D}}async function m(d,h){K(kn.test(d)&&kn.test(h),"input");let k=await e.enrollments.get(d,h);return K(k?.state==="active","enrollment"),K(io(k.admin_origin,n),"admin_host"),k}async function E(d,h,k,A){K(ro.includes(A),"purpose"),K(oo.test(k),"input");let v=await e.operations.get(d,h,k);return K(v&&r.includes(v.required_action),"operation"),v}let y=(d,h,k)=>st(d,h,k.tenant,k.site,k.id,k.digest,k.enrollment_revision,k.policy_revision);return Object.freeze({origin:t,beginRegistration:Pe(async({tenant:d,site:h,link:k})=>{K(qe.test(k),"input");let A=await m(d,h),v=at(),D=await me(k),W=await st(v,"register",d,h,D),j=await f(e.challenges.issue({claimId:oe(),actor:"passkey-page",tenant:d,site:h,purpose:"register",digest:await me(W),linkDigest:D,ttl:ee.challenge}),d,h,{linkDigest:D});return j||{kind:"ok",nonce:v,adminOrigin:A.admin_origin,options:{challenge:W,rp:{id:n,name:"Pagefeather management at "+s.host},user:{id:at(),name:h,displayName:h},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:ee.challenge}}}),finishRegistration:Pe(async({tenant:d,site:h,link:k,nonce:A,credentialId:v,clientDataJSON:D,attestationObject:W})=>{K(qe.test(k)&&qe.test(A),"input"),await m(d,h);let j=await me(k),F=await st(A,"register",d,h,j),x=await En({credentialId:v,clientDataJSON:D,attestationObject:W,challenge:F,origin:t,rpId:n}),M=oe(),O=await u(e.passkeys.register({claimId:M,tenant:d,site:h,linkDigest:j,challengeDigest:await me(F),...x,ttl:ee.registration}));return K(O!=="refused","store"),O!=="won"?{kind:O}:{kind:"ok",pendingId:M,shortCode:await rt(x.publicKey)}}),beginDecision:Pe(async({tenant:d,site:h,operationId:k,purpose:A})=>{let v=await m(d,h),D=await E(d,h,k,A),W=await e.policies.get(d,h),j=at(),F=await y(j,A,D),x=await f(e.challenges.issue({claimId:oe(),actor:"passkey-page",tenant:d,site:h,purpose:A,digest:await me(F),operationId:k,ttl:ee.challenge}),d,h,{operationId:k});return x||{kind:"ok",nonce:j,options:{challenge:F,rpId:n,allowCredentials:[],userVerification:"required",timeout:ee.challenge},change:{operationId:k,changeId:D.change_id,action:D.required_action,request:JSON.parse(D.request),digest:D.digest,created:D.created,expiresAt:D.expires_at,adminOrigin:v.admin_origin,onePersonConfirms:W?.self_confirm===1}}}),finishDecision:Pe(async({tenant:d,site:h,operationId:k,purpose:A,nonce:v,credentialId:D,clientDataJSON:W,authenticatorData:j,signature:F})=>{K(qe.test(v),"input");let x=await m(d,h),M=await E(d,h,k,A),O=await e.passkeys.get(d,h,D);K(O?.enabled===1,"passkey");let H=await y(v,A,M),P=A==="confirm"&&M.required_action===_.testChange&&["running","completed"].includes(M.state),{signCount:L,backupState:b}=await yn({credentialId:D,clientDataJSON:W,authenticatorData:j,signature:F,challenge:H,origin:t,rpId:n,passkey:{credentialId:O.credential_id,publicKey:O.public_key,signCount:P?0:O.sign_count,backupEligible:O.backup_eligible===1}});if(P)K(await e.challenges.startedWith({tenant:d,site:h,operationId:k,challengeDigest:await me(H),credentialId:D}),"store");else{A==="confirm"&&await e.operations.completeLeftTest({tenant:d,site:h});let C=await u(e.challenges[A]({claimId:oe(),tenant:d,site:h,operationId:k,challengeDigest:await me(H),credentialId:D,signCount:L,backupState:b}));if(K(C!=="refused","store"),C!=="won")return{kind:C}}let I="refused";return A==="confirm"&&(I=(await ln(e,{tenant:d,site:h,operationId:k})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:k,changeId:M.change_id,state:I,final:I!=="running",adminOrigin:x.admin_origin}})})}var ao={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},An=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ae=(e,t)=>An(ao[e],{error:{kind:e,retryAfter:t}}),Sn=()=>ae("unavailable"),so=16384;async function co(e){let t=e.body?.getReader(),n=[],r=0;for(;t;){let{done:f,value:m}=await t.read();if(f)break;if(r+=m.length,r>so)return t.cancel().catch(()=>{}),null;n.push(m)}let s=new Uint8Array(r),u=0;for(let f of n)s.set(f,u),u+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(s)}var Ue=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(r,{flow:s,params:{tenant:u,site:f}}){if(r.method!=="POST")return ae("method_not_allowed");if(r.headers.has("authorization")||new URL(r.url).search)return ae("invalid_request");if(r.headers.get("sec-fetch-site")!=="same-origin"||r.headers.get("origin")!==s.origin)return ae("wrong_origin");if(r.headers.get("content-type")!=="application/json")return ae("unsupported_media_type");let m;try{let h=await co(r);if(h===null)return ae("too_large");if(m=JSON.parse(h),JSON.stringify(m)!==h||Object.keys(m).sort().join()!==[...n].sort().join()||!Object.values(m).every(k=>typeof k=="string"))return ae("invalid_request")}catch{return ae("invalid_request")}let E=await s[t]({...m,tenant:u,site:f});if(E.kind!=="ok")return ae(E.kind,E.retryAfter);let{kind:y,...d}=E;return An(200,d)}}),Tn=Object.freeze([Ue("registration/begin","beginRegistration",["link"]),Ue("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Ue("decision/begin","beginDecision",["operationId","purpose"]),Ue("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var lo=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),ct="text/javascript; charset=utf-8",uo=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",zt]],["/assets/pages/ui.js",[ct,Xt]],["/assets/pages/register.js",[ct,Gt]],["/assets/pages/confirm.js",[ct,Jt]]]),po={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},he=e=>String(e).replace(/[&<>"']/g,t=>po[t]);function _n({title:e,module:t,data:n,main:r}){let s=Object.entries(n).map(([u,f])=>" data-"+u+'="'+he(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${he(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${he(t)}"><\/script>
</head>
<body>
<main${s.join("")}>
<h1>${he(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${r}
</main>
</body>
</html>
`}var vn=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",Rn=(e,t)=>`<dt>Tenant</dt><dd class="stored">${he(e)}</dd>
<dt>Site</dt><dd class="stored">${he(t)}</dd>`,fo=(e,t,n)=>_n({title:"Register a passkey",module:"register.js",data:{api:vn(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${he(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${Rn(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),mo=(e,t,n)=>_n({title:"Confirm a change",module:"confirm.js",data:{api:vn(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${Rn(e,t)}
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
</section>`}),ze="([A-Za-z0-9_-]{1,256})",ho="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",go=new RegExp("^/changes/"+ze+"/"+ze+"/"+ho+"$"),Eo=Tn.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",ze).replace("{site}",ze)+"$")})),$n=(e,t)=>new Response(t,{headers:{...lo,"content-type":e}}),Nn=e=>$n("text/html; charset=utf-8",e);function Dn({flow:e,ready:t=async()=>{}}){return async n=>{let r=new URL(n.url).pathname;for(let{route:f,pattern:m}of Eo){let E=m.exec(r);if(E){try{await t()}catch{return Sn()}return await f.handle(n,{flow:e,params:{tenant:E[1],site:E[2]}})}}if(n.method!=="GET")return null;let s=uo.get(r);if(s)return $n(...s);let u=Zt.exec(r);return u?Nn(fo(e,u[1],u[2])):(u=go.exec(r),u?Nn(mo(u[1],u[2],u[3])):null)}}var _e=Object.freeze([Se]),Xe=1024,yo=36e5,te=(e,t)=>[e,{error:{kind:t}}];async function ko(e){let t=e.body?.getReader(),n=new Uint8Array(Xe),r=0;for(;t;){let{done:s,value:u}=await t.read();if(s)break;if(r+u.length>Xe)return t.cancel().catch(()=>{}),null;n.set(u,r),r+=u.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,r))}async function On(e,t){if(new URL(e.url).search)return te(400,"invalid_query");let n;try{n=await ko(e)}catch{return te(400,"invalid_request")}return n===null?te(413,"too_large"):t.includes(n)?null:te(400,"invalid_request")}async function wo(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),r=>r.toString(16).padStart(2,"0")).join("")}async function xn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var lt=(e,t)=>e?.required_action===_.testChange&&e.principal===t.principal;async function In(e,{tenant:t,site:n,caller:r,request:s}){if(s.headers.get("content-type")!=="application/json")return te(415,"unsupported_media_type");let u=await On(s,_e);if(u)return u;let f=s.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return te(400,"invalid_idempotency_key");let m=await e.enrollments.get(t,n),E=await e.policies.get(t,n),y=await xn(e,e.operations.submit({claimId:oe(),tenant:t,site:n,key:f,request:_e[0],action:_.testChange,requesterDigest:r.digest,ttl:yo,changeId:await wo(r.principal,f),enrollmentRevision:m?.revision??1,policyRevision:E?.revision??1}));if(y.kind==="won")return[201,{operationId:y.claimId,state:"queued"}];if(y.kind==="existing")return[200,{operationId:y.operation.id,state:y.operation.state}];if(y.kind==="limited")return[...te(429,"limited"),{"retry-after":String(Math.ceil(y.retryAfter/1e3))}];let d={conflict:409,refused:409,unsupported:409}[y.kind];return d?te(d,y.kind):te(503,"store_unavailable")}async function Cn(e,{tenant:t,site:n,id:r,caller:s,request:u}){let f=await On(u,[""]);if(f)return f;let m=await e.operations.get(t,n,r);if(!lt(m,s))return te(404,"not_found");let E=[200,{operationId:r,state:"cancelled"}];if(m.state==="cancelled")return E;let{kind:y}=await xn(e,e.operations.cancel({claimId:oe(),tenant:t,site:n,operationId:r,requesterDigest:s.digest}));return y==="won"?E:y==="refused"?te(409,"refused"):te(503,"store_unavailable")}var Hn=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:_.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:_.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:_.operationsRead}],bo={operationId:{type:"string"},state:{type:"string"}},Ln={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+Xe+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},dt=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:bo}}}}),Ao=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+_e.join(" or "),enum:_e.map(e=>JSON.parse(e))}}}},responses:{...Ln,200:dt("The operation of an earlier request with this key"),201:dt("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Ln,200:dt("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function So({writes:e=!1}={}){let t={};for(let n of Hn){let r=[...n.path.matchAll(/\{(\w+)\}/g)].map(s=>({name:s[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&r.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:r,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:r,...s}of e?Ao:[]){let u=[...n.matchAll(/\{(\w+)\}/g)].map(f=>({name:f[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...u,...r],security:[{bearer:[]}],...s}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function Mn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?Te(JSON.parse(e.result)):null),n}function z(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function Wn({auth:e,operations:t,siteStatus:n,writeStore:r,origin:s,ready:u=async()=>{}}){let f=r&&s?.rpId?Dn({flow:bn({store:r,origin:s.origin,rpId:s.rpId}),ready:u}):void 0,m=async(d,h,k,A)=>{let v=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(d.headers.get("authorization")??"")?.[1];return Bt(e,v,{tenant:h,site:k,action:A})},E=async(...d)=>{try{await u()}catch{return{allowed:!1,kind:"store_unavailable"}}return m(...d)},y=({kind:d})=>z({unauthenticated:401,forbidden:403,store_unavailable:503}[d]??503,{error:{kind:d}});return async d=>{let h=await f?.(d);if(h)return h;let k=new URL(d.url).pathname;if(d.method==="GET"&&k==="/api/v1/health")return z(200,{version:"1",status:"ok"});if(d.method==="GET"&&k==="/api/v1/openapi.json")return z(200,So({writes:!!r}));let A=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(k);if(d.method==="GET"&&A){let[,O,H]=A,P=Hn.find(b=>b.path.endsWith("/status")),L=await E(d,O,H,P.action);if(!L.allowed)return y(L);if(new URL(d.url).search||d.body)return z(400,{error:{kind:"invalid_query"}});if(!n)return z(503,{error:{kind:"unavailable"}});try{let b=await n(O,H,{signal:d.signal,principal:L.principal,digest:L.digest});return b.kind==="not_found"?z(404,{error:{kind:"not_found"}}):b.kind!=="status"?z(503,{error:{kind:b.kind}}):z(200,b)}catch{return z(503,{error:{kind:"unavailable"}})}}let v=r&&d.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(k);if(v){let[,O,H,P]=v,L=await E(d,O,H,_.testChange);if(!L.allowed)return y(L);try{return z(...await(P?Cn:In)(r,{tenant:O,site:H,id:P,caller:L,request:d}))}catch{return z(503,{error:{kind:"store_unavailable"}})}}let D=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(k);if(d.method!=="GET"||!D)return z(404,{error:{kind:"not_found"}});let[,W,j,F]=D,x=await E(d,W,j,_.operationsRead),M=r&&F&&x.kind==="forbidden"?await m(d,W,j,_.testChange):x;if(!M.allowed)return y(M);try{if(F){let L=await t.get(W,j,F);return L&&(x.allowed||lt(L,M))?z(200,Mn(L,!0)):z(404,{error:{kind:"not_found"}})}let O=new URL(d.url).searchParams,H=O.get("limit");if([...O.keys()].some(L=>!["limit","cursor"].includes(L))||H!==null&&!/^[0-9]{1,3}$/.test(H))return z(400,{error:{kind:"invalid_query"}});let P;try{P=await t.historyPage(W,j,{limit:H===null?50:Number(H),cursor:O.get("cursor")})}catch(L){if(["Invalid limit","Invalid cursor"].includes(L.message))return z(400,{error:{kind:"invalid_query"}});throw L}return z(200,{operations:P.operations.map(L=>Mn(L)),nextCursor:P.nextCursor})}catch{return z(503,{error:{kind:"store_unavailable"}})}}}var ke=2,To="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",No=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),_o=`SELECT type, name, tbl_name, trim(replace(replace(replace(${No}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function vo(e){let{rows:t}=await e.read({sql:_o+" ORDER BY type, name",params:[]});if(!t.length)throw new Q("unavailable");let n=t.map(s=>[s.type,s.name,s.tbl_name,s.sql]),r=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(r),s=>s.toString(16).padStart(2,"0")).join("")}async function jn(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Ge(e){if(await vo(e)!==To)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+ke)}async function Ro(e){if(await jn(e)!==ke)throw new Error("unsupported_schema");await Ge(e)}async function ut(e,{storeId:t,generation:n}){if(!await cn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}async function Fn(e,t){await Ro(e),await ut(e,t)}var $o="private, no-store, no-cache, max-age=0",Do={"cache-control":$o,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Oo={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},xo="max-age=31536000",qn="PF_MANAGEMENT_WRITES",Io="test-change",Pn=e=>e===Io;var Co=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function Un(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Co.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function Bn(e,t=!1){let n=new Headers(e.headers);for(let[r,s]of Object.entries(Do))n.set(r,s);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",xo);for(let[r,s]of Object.entries(Oo))n.has(r)||n.set(r,s);return new Response(e.body,{status:e.status,headers:n})}function pt(e,t,n){return Bn(Response.json({error:{kind:t}},{status:e}),n)}function zn({origin:e,handler:t,accepts:n=()=>!0}){let r=e?.origin.startsWith("http:");return async s=>{if(!e)return pt(503,"origin_not_configured");let u=null;try{u=new URL(s.url).origin}catch{}if(u!==e.origin||!n(s))return pt(421,"wrong_origin",r);try{return Bn(await t(s),r)}catch{return pt(503,"unavailable",r)}}}var Xn="127.0.0.1";function Mo(e,t){let n=Un(e??new URL("http://"+Xn+":"+t).origin,{localPort:t});if(!n)throw new Error("Invalid PF_MANAGEMENT_ORIGIN: use http://127.0.0.1 or http://localhost with the listening port");return n}function Ho({origin:e,auth:t,operations:n,siteStatus:r,writeStore:s,ready:u}){return zn({origin:e,handler:Wn({auth:t,operations:n,siteStatus:r,writeStore:s,origin:e,ready:u}),accepts:f=>f.headers.get("host")===e?.host})}function Gn(e){let t=e("PF_MANAGEMENT_STORE_ID"),n=e("PF_MANAGEMENT_GENERATION");if(!t||!/^[1-9][0-9]{0,14}$/.test(n??""))throw new Error("The service and its write routes need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION: the store and the generation of the database, readable by the service");return{storeId:t,generation:Number(n)}}function Wo(e,t=n=>Deno.env.get(n)){let n;try{n=t(qn)}catch{return}if(Pn(n))return je(be(e),Gn(t))}async function Jn(){let e=Deno.env.get("PF_MANAGEMENT_SQLITE");if(!e)throw new Error("Set PF_MANAGEMENT_SQLITE to the initialized database path");let t=qt(e);try{let h=t.db.prepare("SELECT version FROM schema_version LIMIT 2").all();if(h.length!==1||h[0].version!==ke)throw new Error("Unexpected version marker");await Ge(be(t.db))}catch(h){throw t.close(),new Error("Unsupported management schema. Expected version "+ke+". For a version 1 store, stop the service, make a backup, then run management/migrate.mjs",{cause:h})}let n=Number(Deno.env.get("PF_MANAGEMENT_PORT")??"8080");if(!Number.isInteger(n)||n<1||n>65535)throw new Error("Invalid port");let r=Mo(Deno.env.get("PF_MANAGEMENT_ORIGIN"),n),s=Deno.env.get("PF_MANAGEMENT_STATUS_CONFIG"),u;if(s){let h=JSON.parse(await Lo(s,"utf8")),k=Object.fromEntries(h.sites.map(A=>[A.tokenEnv,Deno.env.get(A.tokenEnv)]));u=await Wt({...h,environment:k})}let f=h=>{try{return Deno.env.get(h)}catch{return}},m;try{m=Gn(f)}catch(h){throw t.close(),h}try{await Fn(be(t.db),m)}catch(h){throw t.close(),new Error("The store is not the one of PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION",{cause:h})}let E=Pt(t.db),y=Wo(t.db),d=()=>ut(be(t.db),m);return Deno.serve({hostname:Xn,port:n},Ho({origin:r,auth:t,operations:E,siteStatus:u,writeStore:y,ready:d}))}await Jn();
