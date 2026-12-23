import{readFile as jo}from"node:fs/promises";import{lstat as _r,readFile as vr,readdir as Rr}from"node:fs/promises";import{isAbsolute as rt,join as nt}from"node:path";import{pathToFileURL as $r}from"node:url";import{fileURLToPath as dr}from"node:url";import{isAbsolute as ur}from"node:path";var pr=new Set(["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"]);function fr(e,t){return Object.hasOwn(e,"HOME")?Object.keys(e).length===1&&e.HOME===t&&!t.includes("\0"):Object.entries(e).every(([n,r])=>pr.has(n)&&typeof r=="string"&&!r.includes("\0"))}var mr=0;function hr(e,t){let n;try{n=JSON.parse(e)}catch{return{kind:"invalid_result"}}return!n||n.schema!==1||![0,1,2,3].includes(t)||n.code!==t||n.ok!==(t===0)||typeof n.command!="string"&&!(n.command===null&&t===2&&n.error?.kind==="refused")||t!==0&&typeof n.error?.kind!="string"?{kind:"invalid_result"}:{kind:"result",result:n}}async function St(e){let{node:t,entry:n,args:r,cwd:i,env:d,timeout:f=3e4,maxBytes:g=1048576,signal:h}=e??{};if(!d||typeof d!="object"||Array.isArray(d))return{kind:"invalid_configuration"};let k={...d};if(![t,n,i].every(C=>typeof C=="string"&&ur(C))||!Array.isArray(r)||r.some(C=>typeof C!="string"||C.includes("\0"))||!fr(k,i)||!Number.isSafeInteger(f)||f<1||f>36e5||!Number.isSafeInteger(g)||g<1||g>16777216)return{kind:"invalid_configuration"};if(h?.aborted)return{kind:"unknown"};let u;try{if(!(await Deno.stat(n)).isFile)return{kind:"spawn_failed"};if(h?.aborted)return{kind:"unknown"};let C=dr(new URL("./node-runner.mjs",import.meta.url));mr++,u=new Deno.Command(t,{args:[C,String(f),n,...r],cwd:i,clearEnv:!0,env:k,stdin:"null",stdout:"piped",stderr:"piped"}).spawn()}catch{return{kind:"spawn_failed"}}let m=[],y=!1,S,v,O=new Promise(C=>{let M=()=>{if(y)return;y=!0;try{u.kill("SIGTERM")}catch{}for(let H of m)H.cancel().catch(()=>{});let x=setTimeout(()=>{try{u.kill("SIGKILL")}catch{}},1e3);u.status.then(()=>{clearTimeout(x),C({kind:"unknown"})},()=>{clearTimeout(x),C({kind:"unknown"})})};S=setTimeout(M,f+1e3),v=M}),W=()=>v();h?.addEventListener("abort",W,{once:!0}),h?.aborted&&W();async function j(C,M){let x=C.getReader();m.push(x);let H=[],P=0;for(;;){let{done:$,value:I}=await x.read();if($)break;if(P+=I.length,P>g)return v(),"";M&&H.push(I)}if(!M||y)return"";let L=new Uint8Array(P),b=0;for(let $ of H)L.set($,b),b+=$.length;return new TextDecoder().decode(L)}async function F(){try{let[C,,M]=await Promise.all([j(u.stdout,!0),j(u.stderr,!1),u.status]);if(y||!M.success&&M.code>=124||M.signal)return{kind:"unknown"};let x=hr(C,M.code);return x.kind==="result"?x:{kind:"unknown"}}catch{return v(),await O}}try{return await Promise.race([F(),O])}finally{clearTimeout(S),h?.removeEventListener("abort",W)}}function Ve(){let e=new Map,t=0;return{take(n){let r=e.get(n)??0;if(t>=4||r>=2)return null;t++,e.set(n,r+1);let i=!1;return()=>{i||(i=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function Tt(e,{share:t=!0,pool:n=Ve()}={}){let r=new Map;return async(i,d,{signal:f,principal:g,digest:h}={})=>{let k=JSON.stringify([i,d]);if(f?.aborted)return{kind:"unknown"};let u=r.get(k);if(!u){let S=n.take(i);if(!S)return{kind:"busy"};u=Object.assign(new Set,{release:S}),r.set(k,u)}if(u.size>=32||[...u].some(S=>S.controller.signal.aborted))return{kind:"busy"};let m=t?u.values().next().value:void 0;if(!m){let S=new AbortController,v=Promise.resolve().then(()=>e(i,d,{signal:S.signal,principal:g,digest:h})).finally(()=>{u.delete(m),u.size===0&&(r.delete(k),u.release())});m={controller:S,promise:v,callers:0},u.add(m)}m.callers++;let y;try{if(!f)return await m.promise;let S=new Promise(v=>{y=()=>v({kind:"unknown"}),f.addEventListener("abort",y,{once:!0}),f.aborted&&y()});return await Promise.race([m.promise,S])}finally{y&&f.removeEventListener("abort",y),m.callers--,m.callers===0&&f?.aborted&&m.controller.abort()}}}var Qe=["completed","failed","refused","partial"],gr=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function Nt(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Qe[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!gr.includes(n.error?.kind)))return{kind:"unknown"};let r={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(r.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:r}}var _t=new Map([["read-checks-passed",0],...["missing-credential","malformed-credential","account-mismatch","account-unverified","read-checks-failed","authentication-rejected","permission-denied"].map(e=>[e,2])]),vt=new Map([["workers.dev subdomain","workers-subdomain"]]),Er=new Set(["verified","unverified","authentication-rejected","permission-denied","not-found"]),yr=new Set(["none","unverified"]),et=e=>({site:e,state:"unknown",checks:[]});function Rt(e,t){let n=et(t);if(e?.command!=="site add"||e.site!==t)return n;let r=e.result?.report;if(r?.scope!=="worker"||r.operation!=="add"||!_t.has(r.state)||e.code!==_t.get(r.state)||e.ok!==(e.code===0)||!yr.has(r.writes)||!Array.isArray(r.checks)||r.checks.length>vt.size)return n;let i=[];for(let d of r.checks){let f=vt.get(d?.check);if(!f||!Er.has(d.state)||i.some(g=>g.id===f))return n;i.push({id:f,state:d.state})}return r.state!=="read-checks-passed"?{site:t,state:r.state,checks:i}:i.length&&i.every(d=>d.state==="verified")?{site:t,state:"ready",checks:i}:n}function $t(e){let t=[],n=()=>{let r=e();return t=t.filter(i=>r-i.at<6e4)};return{full(r){let i=n();return i.length>=30||i.filter(d=>d.tenant===r).length>=10},started(r){t.push({tenant:r,at:e()})}}}import{lstat as It,realpath as kr}from"node:fs/promises";import{basename as wr,dirname as Dt,isAbsolute as br,join as Ar,sep as Ot}from"node:path";var xt=["tenant","accountId","tokenEnv","stateDir"],Sr=e=>e&&Object.keys(e).every(t=>xt.includes(t))&&xt.every(t=>typeof e[t]=="string")&&/^[a-z0-9][a-z0-9-]*$/.test(e.tenant)&&/^[a-f0-9]{32}$/i.test(e.accountId)&&/^[A-Z][A-Z0-9_]*$/.test(e.tokenEnv)&&be.test(e.stateDir),be=/^\/[^\x00-\x1f\x7f]*$/,tt=Symbol("unknown folder"),Ct=e=>e.normalize("NFC").toLowerCase();async function Tr(e){try{return await It(e),!1}catch(t){return t?.code==="ENOENT"}}async function Lt(e){let t=e,n=[];for(;;)try{return Ct(Ar(await kr(t),...n))}catch{if(!await Tr(t)||Dt(t)===t)return tt;n=[wr(t),...n],t=Dt(t)}}var xe=(e,t)=>e===t||e.startsWith(t.endsWith(Ot)?t:t+Ot);async function Mt(e,t){let[n,r]=await Promise.all([e,t].map(async i=>{let d=await Lt(i);return d===tt?Ct(i):d}));return xe(n,r)||xe(r,n)}async function Nr(e){try{let t=await It(e);return t.isDirectory()&&!t.isSymbolicLink()&&(t.mode&63)===0}catch{return!1}}async function Ht(e,t,n){let r=new Map,i=async(h,{accountId:k,tokenEnv:u,stateDir:m})=>{let y=r.get(h)??[];r.set(h,y),y.push({accountId:String(k).toLowerCase(),tokenEnv:String(u),dir:typeof m=="string"&&br(m)?await Lt(m):null})};for(let h of e)typeof h?.tenant=="string"&&await i(h.tenant,h);for(let h of t)await i(h.tenant,h);let d=h=>[...r].some(([k,u])=>k!==h&&r.get(h).some(m=>u.some(y=>m.accountId===y.accountId||m.tokenEnv===y.tokenEnv||typeof m.dir=="string"&&typeof y.dir=="string"&&(xe(m.dir,y.dir)||xe(y.dir,m.dir))))),f=new Map,g=[...r.values()].flat().some(h=>h.dir===tt);for(let h of e){let k=()=>t.filter(u=>u.tenant===h.tenant).every(u=>u.accountId.toLowerCase()===h.accountId.toLowerCase()&&u.tokenEnv===h.tokenEnv&&u.stateDir===h.stateDir);!Sr(h)||e.filter(u=>u?.tenant===h.tenant).length!==1?n("preflight_profile_invalid"):g?n("preflight_state_folder_unknown"):d(h.tenant)?n("preflight_profile_shared"):k()?await Nr(h.stateDir)?f.set(h.tenant,{...h}):n("preflight_state_folder_refused"):n("preflight_site_disagrees")}return f}var ce="site status",Ee="site add preflight",Ft=e=>(e&&typeof e=="object"&&!(e instanceof RegExp)&&Object.values(e).forEach(Ft),Object.freeze(e)),qt=/^[a-z0-9][a-z0-9-]*$/,Dr=/^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/,Wt=["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"],de=Ft({[ce]:{input:["site"],argv:["site","status",{value:"name"},"--edge","cloudflare","--state",{value:"stateDir"},"--json"],values:{name:qt,stateDir:be},timeout:1e4,maxBytes:65536,environment:Wt,project:(e,t)=>Nt({kind:"status",siteId:t,outcome:Qe[e.code],cli:{...e,error:e.error??null,state:e.result?.report?.state}},t)},[Ee]:{input:["name"],argv:["site","add",{value:"name"},"--edge","cloudflare","--state",{value:"stateDir"},"--preflight","--json"],values:{name:Dr,stateDir:be},timeout:3e4,maxBytes:65536,environment:Wt,project:Rt}});function Or(e,t){if(!Object.hasOwn(de,e))return!1;let n=de[e];return Array.isArray(t)&&t.length===n.argv.length&&n.argv.every((r,i)=>{let d=t[i];return typeof r=="string"?d===r:typeof d=="string"&&n.values[r.value].test(d)})}function xr(e){let t=d=>{let f=e?.commands?.find(g=>g.id===d);return{command:f,variants:f?.capability?.variants?.filter(g=>g.edge==="cloudflare")??[]}},n=t("site status"),r=t("site add"),i=new Set;return n.command?.exposure==="remote"&&n.variants.some(d=>d.exposure==="remote")&&i.add(ce),r.variants.some(d=>d.preflightExposure==="remote-preflight")&&i.add(Ee),i}async function jt(e){if(typeof e!="string"||!rt(e))return!1;try{let t=await _r(e);return t.isDirectory()&&!t.isSymbolicLink()&&(t.mode&63)===0&&t.uid===process.getuid()&&!(await Rr(e)).length}catch{return!1}}async function Pt({packageRoot:e,version:t,node:n,sites:r,profiles:i=[],preflight:d=!1,workDir:f,environment:g=process.env,now:h=Date.now,log:k=console.error}){if(![e,n].every(b=>typeof b=="string"&&rt(b)))throw new Error("Invalid CLI configuration");let u=JSON.parse(await vr(nt(e,"package.json"),"utf8"));if(u.name!=="pagefeather"||u.version!==t||u.bin?.pagefeather!=="bin/pagefeather.mjs")throw new Error("Unexpected CLI package");let m=b=>import($r(nt(e,b)).href),y=await m("deploy/provision/grammar.mjs"),{cloudflare:S}=await m("deploy/provision/cloudflare-edges.mjs"),{metadataDocument:v}=await m("deploy/provision/discovery.mjs"),O=xr(await v());if(!y.SITE_VERBS?.includes("status")||!Array.isArray(y.WRITE_VERBS)||y.WRITE_VERBS.includes("status")||!S.verbs.status||!O.has(ce))throw new Error("CLI status metadata unavailable");let W=new Map;for(let b of r){if(![b.tenant,b.id,b.name].every(I=>typeof I=="string"&&qt.test(I))||typeof b.stateDir!="string"||!be.test(b.stateDir)||b.edge!=="cloudflare"||!/^[A-Z][A-Z0-9_]*$/.test(b.tokenEnv)||!/^[a-f0-9]{32}$/i.test(b.accountId))throw new Error("Invalid site configuration");let $=JSON.stringify([b.tenant,b.id]);if(W.has($))throw new Error("Duplicate site configuration");W.set($,{...b})}let j=b=>k("pagefeather management: "+b);if(f!==void 0){if(!await jt(f))throw new Error("The work folder must be an empty private folder of the service user");let b=[e,...[...W.values(),...i].map($=>$?.stateDir)];for(let $ of b.filter(I=>typeof I=="string"&&rt(I)))if(await Mt(f,$))throw new Error("The work folder must be apart from the package and each state folder")}let F=new Map;d===!0&&(O.has(Ee)?f===void 0?j("preflight_work_folder_missing"):F=await Ht(i,[...W.values()],j):j("preflight_cli_unavailable"));let C=Ve(),M=$t(h),x=({tokenEnv:b,accountId:$})=>{let I=g[b];return typeof I=="string"&&I?{CLOUDFLARE_API_TOKEN:I,CLOUDFLARE_ACCOUNT_ID:$}:null},H=async(b,$,I,X)=>{let U=de[b],J=U.argv.map(ne=>typeof ne=="string"?ne:$[ne.value]);return Or(b,J)?f!==void 0&&!await jt(f)?(j("work_folder_refused"),{kind:"work_folder_refused"}):St({node:n,entry:nt(e,"bin/pagefeather.mjs"),cwd:f??e,args:J,env:Object.fromEntries(U.environment.map(ne=>[ne,I[ne]])),timeout:U.timeout,maxBytes:U.maxBytes,signal:X}):{kind:"invalid_configuration"}},P=Tt(async(b,$,{signal:I})=>{let X=W.get(JSON.stringify([b,$]));if(!X)return{kind:"not_found"};let U=x(X);if(!U)return{kind:"unavailable"};let J=await H(ce,{name:X.name,stateDir:X.stateDir},U,I);return J.kind==="work_folder_refused"?{kind:"unavailable"}:J.kind!=="result"?{kind:"unknown"}:de[ce].project(J.result,$)},{pool:C});async function L(b,$,I){let X=F.get(b),U=X&&x(X);if(!U)return{kind:"unavailable"};if(M.full(b))return{kind:"limited"};let J=C.take(b);if(!J)return{kind:"busy"};try{M.started(b);let ne=await H(Ee,{name:$,stateDir:X.stateDir},U,I);return{kind:"preflight",result:ne.kind==="result"?de[Ee].project(ne.result,$):et($)}}finally{J()}}return{available:(b,$)=>O.has(b)&&(b!==Ee||F.has($)),async run(b,$,I,{signal:X}={}){if(!Object.hasOwn(de,b))return{kind:"unknown_command"};let U=de[b];return typeof $!="string"||!I||Object.keys(I).length!==U.input.length||!U.input.every(J=>typeof I[J]=="string")?{kind:"invalid_input"}:b===ce?P($,I.site,{signal:X}):U.values.name.test(I.name)?L($,I.name,X):{kind:"invalid_input"}}}}var Ir=e=>(t,n,{signal:r}={})=>e.run(ce,t,{site:n},{signal:r});async function Ut(e){return Ir(await Pt(e))}import{DatabaseSync as Cr}from"node:sqlite";function Ie(e,t=""){return{async lookup(n){let r=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(r.length!==1)return null;let i=r[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(i,f)))throw new Error("Invalid token row");let d=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[i.tenant,i.principal]);return{tenant:i.tenant,principal:i.principal,expiresAt:i.expires_at,revokedAt:i.revoked_at,grants:d}}}}var ue=Object.freeze({any:"any",testChange:"test-change"}),Q=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function zt(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new Q("unavailable",{cause:new Error("Invalid statement")});return e}var Bt=new WeakSet;function l(e,...t){let n=e[0],r=[];t.forEach((d,f)=>{if(d!==null&&typeof d=="object"){if(!Bt.has(d))throw new Error("Invalid SQL value");n+=d.sql,r.push(...d.params)}else n+="?",r.push(d);n+=e[f+1]});let i=Object.freeze({sql:n,params:Object.freeze(r)});return Bt.add(i),i}var R=l`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`;function Xt(e){let t=new Cr(e);return t.exec("PRAGMA foreign_keys = ON"),{db:t,...Ie((n,r)=>t.prepare(n).all(...r)),close:()=>t.close()}}function Ae(e){e.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");function t(n){let{sql:r,params:i}=zt(n),d=e.prepare(r);return d.columns().length?{rows:d.all(...i).map(f=>({...f})),changes:0}:{rows:[],changes:Number(d.run(...i).changes)}}return{work:ue.any,async atomic(n){if(!Array.isArray(n)||!n.length||e.isTransaction)throw new Q("unavailable");let r=!1;try{e.exec("BEGIN IMMEDIATE");let i=n.map(t);return r=!0,e.exec("COMMIT"),i}catch(i){let d=e.isTransaction;try{d&&e.exec("ROLLBACK")}catch{throw new Q("unknown",{cause:i})}throw new Q(r&&!d?"unknown":"unavailable",{cause:i})}},async read(n){try{return{rows:t(n).rows,changes:0}}catch(r){throw new Q("unavailable",{cause:r})}}}}function Ce(e,t,{limit:n=50,cursor:r=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let i=null;if(r!==null){if(typeof r!="string"||r.length>256||!/^[A-Za-z0-9_-]+$/.test(r))throw new Error("Invalid cursor");try{i=JSON.parse(atob(r.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(i)||i.length!==2||!Number.isSafeInteger(i[0])||typeof i[1]!="string"||!/^[a-f0-9-]{36}$/.test(i[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(i?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...i?[i[0],i[0],i[1]]:[],n+1],page(d){let f=d.slice(0,n),g=f.at(-1);return{operations:f,nextCursor:d.length<=n?null:btoa(JSON.stringify([g.created,g.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function Gt(e){let t=e.prepare("SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?");return{get(n,r,i){return t.get(n,r,i)??null},historyPage(n,r,i){let d=Ce(n,r,i);return d.page(e.prepare(d.sql).all(...d.params))}}}var _=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),Le=Object.freeze([_.packagesWrite,_.testChange]),Se=Object.freeze([_.write,_.restore,_.remove,_.deleteData]),Te=JSON.stringify({command:"test-change"}),Lr=new Map([["write",_.write],["restore",_.restore],["remove",_.remove],["delete_data",_.deleteData]]);function Jt(e){try{return Lr.get(JSON.parse(e)?.command)??null}catch{return null}}var Mr=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function Ne(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Mr.has(e.error?.kind)?e.error.kind:"execution"}),t}async function Kt(e,t,n,r){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let i=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),d=Array.from(new Uint8Array(i),f=>f.toString(16).padStart(2,"0")).join("");return await Hr(e,d,n,r)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Hr(e,t,{tenant:n,site:r,action:i},d){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(d??Date.now()))return{allowed:!1,kind:"unauthenticated"};let g=h=>typeof h=="string"&&h.length>0;return!g(f.tenant)||!g(f.principal)||!Array.isArray(f.grants)||f.grants.some(h=>!h||typeof h!="object"||!g(h.action)||!(h.site===null||g(h.site)))?{allowed:!1,kind:"store_unavailable"}:!g(n)||f.tenant!==n||!g(i)||!(r===null||g(r))||!f.grants.some(h=>h.action===i&&h.site===r)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}var Zt=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Yt=String.raw`export const TEXT_LIMIT = 200;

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
`,Vt=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,Qt=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var en="([A-Za-z0-9_-]{1,256})";var tn=new RegExp("^/passkeys/register/"+en+"/"+en+"$");var ee=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Wr=5,jr=20,Fr=60,qr=5,Pr=15,nn=36e5,Ur=10,Br=864e5,zr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),dn=Object.values(_),Xr=[_.operationsRead,_.siteRead,_.preflight,_.approve],Gr=dn.filter(e=>!Xr.includes(e)),Jr=["completed","refused","failed","partial"],Kr={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:zr,action:e=>dn.includes(e),writeAction:e=>Gr.includes(e),outcome:e=>Jr.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function A(e,t){for(let[n,r]of Object.entries(t))if(!Kr[r](e?.[n]))throw new Error("Invalid store input: "+n)}function ye(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return l`${R} + ${e}`}async function Fe(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function at(e){return(await Fe(e)).slice(0,16).match(/.{4}/g).join("-")}var un=e=>Fe(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),Zr=(e,t)=>Fe(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),Yr=Object.freeze({count:0,last:null,full:null});async function Vr({count:e,last:t,full:n},r){return r.previous!==t?{reason:"previous"}:r.digest!==await un(r)?{reason:"digest"}:{count:e+1,last:r.digest,full:await Zr(n,r)}}var it=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),pn=e=>l([`(${e.map(t=>`'${t}'`).join(", ")})`]),je=l`(SELECT event FROM audit WHERE event IN ${pn(Object.keys(it))} ORDER BY seq DESC LIMIT 1)`,rn=l`COALESCE(${je}, 'none') NOT IN ${pn(Object.keys(it).filter(e=>it[e]))}`,on=l`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,an=e=>({optional:l`UPDATE tokens SET revoked_at = ${R} WHERE revoked_at IS NULL AND ${e}`}),Me=e=>l`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,oe=()=>crypto.randomUUID(),re=(...e)=>e.reduce((t,n)=>l`${t} AND ${n}`),_e=({token:e,tenant:t,principal:n,site:r,action:i})=>l`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${R} AND g.site = ${r} AND g.action = ${i})`,sn=e=>l`(SELECT principal FROM tokens WHERE digest = ${e})`,ot=_e({token:l`o.requester_token`,tenant:l`o.tenant`,principal:l`o.principal`,site:l`o.site`,action:l`o.required_action`}),Qr=l`(${Le[0]}, ${Le[1]})`,cn=l`o.required_action IN (${Se[0]}, ${Se[1]},
  ${Se[2]}, ${Se[3]})`,eo=l`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,He=l`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Qr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,We=l`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${R}`,ln=l`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function fn(e,{storeId:t,generation:n}){let r=await qe(e,{storeId:t,generation:n}).writers.get();return r?.store_id===t&&r.generation===n}function to(e,{storeId:t,generation:n}){A({storeId:t,generation:n},{storeId:"id",generation:"positive"});let r=l`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:i}=e,d=(s,a)=>i===ue.any||i===ue.testChange&&s===_.testChange&&a===Te,f=i===ue.any?l`1 = 1`:i===ue.testChange?l`o.required_action = ${_.testChange} AND o.request = ${Te}`:l`1 = 0`,g=async s=>(await e.read(s)).rows,h=async s=>(await g(s))[0]??null;async function k({claimId:s,event:a,tenant:o=null,site:c=null,subject:p,actor:E},w,T,D){A({claimId:s},{claimId:"uuid"}),typeof E=="string"?(A({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let q=await un({claim_id:s,event:a,tenant:o,site:c,subject:p,actor:E}),G=l`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${s})`,B=[l`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${s}, ${o}, ${c}, ${a}, ${p}, ${E}, ${R}, ${q},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${D} AND ${w}`,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${G}`];for(let K of T(G,s)){if(K.optional){B.push(K.optional);continue}B.push(K,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${G}`)}let ie;try{ie=await e.atomic(B)}catch(K){if(!(K instanceof Q)||K.kind!=="unavailable")return{kind:"unknown",claimId:s};try{return{kind:(await h(l`SELECT digest FROM audit WHERE claim_id = ${s}`))?.digest===q?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:s}}}let Y=Array.isArray(ie)&&ie.length===B.length?ie[0]?.changes:null;return Y===1?{kind:"won",claimId:s}:Y===0?{kind:"refused"}:{kind:"unknown",claimId:s}}async function u(s,a,o,c=r){let p=await k(s,a,o,c);return p.kind==="stored"?{kind:"unknown",claimId:s.claimId}:p}let m={tenant:"id",site:"id"},y=(s,a,o,c)=>l`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${o} AND o.tenant = ${s} AND o.site = ${a} AND ${c})`,S={add({claimId:s,actor:a,tenant:o}){return A({actor:a,tenant:o},{actor:"id",tenant:"id"}),u({claimId:s,event:"tenant.add",tenant:o,subject:o,actor:a},l`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${o})`,c=>[l`INSERT INTO tenants (id) SELECT ${o} WHERE ${c}`])},list:()=>g(l`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${R}) AS tokens
      FROM tenants t ORDER BY t.id`)},v=s=>l`EXISTS (SELECT 1 FROM tenants WHERE id = ${s})`,O={add({claimId:s,actor:a,tenant:o,principal:c}){return A({actor:a,tenant:o,principal:c},{actor:"id",tenant:"id",principal:"id"}),u({claimId:s,event:"principal.add",tenant:o,subject:c,actor:a},l`${v(o)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${o} AND id = ${c})`,p=>[l`INSERT INTO principals (tenant, id) SELECT ${o}, ${c} WHERE ${p}`])}},W={add({claimId:s,actor:a,tenant:o,site:c}){return A({actor:a,tenant:o,site:c},{actor:"id",...m}),u({claimId:s,event:"site.add",tenant:o,site:c,subject:c,actor:a},l`${v(o)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${o} AND id = ${c})`,p=>[l`INSERT INTO sites (tenant, id) SELECT ${o}, ${c} WHERE ${p}`])},list:s=>g(l`SELECT tenant, id FROM sites WHERE tenant = ${s} ORDER BY id`)},j={issue({claimId:s,actor:a,tenant:o,principal:c,digest:p,ttl:E}){A({actor:a,tenant:o,principal:c,digest:p},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let w=ye(E,ee.token);return u({claimId:s,event:"token.issue",tenant:o,subject:p,actor:a},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${o} AND id = ${c})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${p})`,T=>[l`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${p}, ${o}, ${c}, ${w} WHERE ${T}`])},revoke({claimId:s,actor:a,tenant:o,digest:c}){return A({actor:a,tenant:o,digest:c},{actor:"id",tenant:"id",digest:"digest"}),u({claimId:s,event:"token.revoke",tenant:o,subject:c,actor:a},l`EXISTS (SELECT 1 FROM tokens WHERE digest = ${c} AND tenant = ${o} AND revoked_at IS NULL)`,p=>[l`UPDATE tokens SET revoked_at = ${R} WHERE digest = ${c} AND ${p}`])},list:s=>g(l`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${s} ORDER BY t.principal, t.digest`)};function F({actor:s,tenant:a,principal:o,site:c,action:p}){return A({actor:s,tenant:a,principal:o,action:p},{actor:"id",tenant:"id",principal:"id",action:"action"}),c!==null&&A({site:c},{site:"id"}),{subject:JSON.stringify([o,c,p]),match:l`tenant = ${a} AND principal = ${o} AND site IS ${c} AND action = ${p}`}}let C={list:(s,a)=>g(l`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${s} AND site IS ${a} ORDER BY principal, action`),add(s){let{claimId:a,actor:o,tenant:c,principal:p,site:E,action:w}=s,{subject:T,match:D}=F(s);return u({claimId:a,event:"grant.add",tenant:c,site:E,subject:T,actor:o},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${c} AND id = ${p})
          AND (${E} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${c} AND id = ${E}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${D})`,q=>[l`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${c}, ${p}, ${E}, ${w} WHERE ${q}`])},remove(s){let{claimId:a,actor:o,tenant:c,site:p}=s,{subject:E,match:w}=F(s);return u({claimId:a,event:"grant.remove",tenant:c,site:p,subject:E,actor:o},l`EXISTS (SELECT 1 FROM grants WHERE ${w})`,T=>[l`DELETE FROM grants WHERE ${w} AND ${T}`])}},M={get:(s,a)=>h(l`SELECT * FROM enrollments WHERE tenant = ${s} AND site = ${a}`),set({claimId:s,actor:a,tenant:o,site:c,adminOrigin:p,state:E,expectedRevision:w,resume:T=!1}){if(A({actor:a,tenant:o,site:c,adminOrigin:p,expectedRevision:w},{actor:"id",...m,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||T&&E!=="active")throw new Error("Invalid store input: state");return u({claimId:s,event:"enrollment."+(T?"resumed":E),tenant:o,site:c,subject:p,actor:a},re(l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${o} AND id = ${c})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${o} AND site = ${c}), 0) = ${w}`,...T?[l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${o} AND site = ${c}
            AND state = 'suspended' AND admin_origin = ${p})`]:[]),D=>[l`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${o}, ${c}, ${p}, 1, ${E} WHERE ${D}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},x={get:(s,a)=>h(l`SELECT * FROM policies WHERE tenant = ${s} AND site = ${a}`),set({claimId:s,actor:a,tenant:o,site:c,selfConfirm:p,expectedRevision:E}){return A({actor:a,tenant:o,site:c,selfConfirm:p,expectedRevision:E},{actor:"id",...m,selfConfirm:"flag",expectedRevision:"count"}),u({claimId:s,event:"policy.set",tenant:o,site:c,subject:"self_confirm="+p,actor:a},l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${o} AND id = ${c})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${o} AND site = ${c}), 0) = ${E}`,w=>[l`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${o}, ${c}, 1, ${Number(p)} WHERE ${w}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},H={get:(s,a,o)=>h(l`SELECT * FROM operations WHERE tenant = ${s} AND site = ${a} AND id = ${o}`),async historyPage(s,a,o){let c=Ce(s,a,o);return c.page(await g(c))},async submit({claimId:s,tenant:a,site:o,key:c,request:p,action:E,requesterDigest:w,ttl:T,changeId:D=null,enrollmentRevision:q=null,policyRevision:G=null}){A({tenant:a,site:o,key:c,request:p,action:E,requesterDigest:w},{...m,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let B=Le.includes(E);if(Jt(p)!==(B?null:E))throw new Error("Invalid store input: action");if(B)A({changeId:D,enrollmentRevision:q,policyRevision:G},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(D!==null||q!==null||G!==null)throw new Error("Invalid store input: changeId");let ie=ye(T,ee.operation);if(!d(E,p))return{kind:"unsupported"};let Y=await Fe(JSON.stringify([o,p])),K=sn(w),se=_e({token:w,tenant:a,principal:K,site:o,action:E}),Ze=[se,l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND principal = ${K} AND key = ${c})`];B&&Ze.push(l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND site = ${o} AND change_id = ${D})`,l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${a} AND site = ${o}
            AND state = 'active' AND revision = ${q})`,l`EXISTS (SELECT 1 FROM policies WHERE tenant = ${a} AND site = ${o} AND revision = ${G})`);let Et=l`tenant = ${a} AND state = 'queued' AND expires_at > ${R}`,yt=l`tenant = ${a} AND created > ${R} - ${nn}`,kt=l`principal = ${K}`,wt=l`expires_at - ${R}`,bt=l`created + ${nn} - ${R}`,At=[[Et,wt,jr],[yt,bt,Fr],[re(Et,kt),wt,qr],[re(yt,kt),bt,Pr]],ir=re(...At.map(([V,,De])=>l`(SELECT count(*) FROM operations WHERE ${V}) < ${De}`)),[ar,sr,cr,lr]=At.map(([V,De,Oe])=>l`coalesce((SELECT ${De} FROM operations WHERE ${V} ORDER BY 1 DESC LIMIT 1 OFFSET ${Oe-1}), 0)`);await H.completeLeftTest({tenant:a,site:o});let ge=await k({claimId:s,event:"operation.submit",tenant:a,site:o,subject:s,actor:{kind:"token",name:w}},re(...Ze,ir),V=>[l`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${s}, ${a}, ${K}, ${o}, ${c}, ${Y}, 'queued', ${R}, ${R},
          ${p}, ${E}, ${w}, ${ie}, ${D}, ${q}, ${G}
        WHERE ${V}`],r);if(!["refused","stored"].includes(ge.kind))return ge;let Ye=ge.kind==="stored"?{kind:"unknown",claimId:s}:ge;try{let V=await h(l`SELECT * FROM operations WHERE tenant = ${a} AND principal = ${K}
          AND key = ${c} AND ${se}`);if(!V){let Oe=ge.kind==="refused"&&await h(l`SELECT max(${ar}, ${sr}, ${cr}, ${lr}) AS wait WHERE ${re(...Ze)}`);return Oe?.wait>0?{kind:"limited",retryAfter:Oe.wait}:Ye}return V.digest===Y&&V.required_action===E&&V.requester_token===w&&V.change_id===D?{kind:"existing",operation:V}:{kind:"conflict"}}catch{return Ye===ge?{kind:"unavailable"}:Ye}},cancel({claimId:s,tenant:a,site:o,operationId:c,requesterDigest:p}){A({tenant:a,site:o,operationId:c,requesterDigest:p},{...m,operationId:"uuid",requesterDigest:"digest"});let E=_e({token:p,tenant:a,principal:l`o.principal`,site:o,action:l`o.required_action`});return u({claimId:s,event:"operation.cancel",tenant:a,site:o,subject:c,actor:{kind:"token",name:p}},y(a,o,c,l`o.state = 'queued' AND ${E}`),w=>[l`UPDATE operations SET state = 'cancelled', updated = ${R} WHERE id = ${c} AND ${w}`])},expire({claimId:s,actor:a,tenant:o,site:c,operationId:p}){return A({actor:a,tenant:o,site:c,operationId:p},{actor:"id",...m,operationId:"uuid"}),u({claimId:s,event:"operation.expire",tenant:o,site:c,subject:p,actor:a},y(o,c,p,l`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${R})`),E=>[l`UPDATE operations SET state = 'expired', updated = ${R} WHERE id = ${p} AND ${E}`])},claim({claimId:s,tenant:a,site:o,operationId:c,approvalId:p,configRevision:E}){A({tenant:a,site:o,operationId:c,approvalId:p,configRevision:E},{...m,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let w=_e({token:l`a.approver_token`,tenant:l`a.tenant`,principal:l`a.approver`,site:l`a.site`,action:_.approve});return u({claimId:s,event:"operation.claim",tenant:a,site:o,subject:c,actor:{kind:"approval",name:p}},y(a,o,c,re(f,cn,We,ot,He,ln,l`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${p} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${R}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${w})`)),T=>[l`UPDATE approvals SET consumed_at = ${R}, consumed_claim = ${s}
          WHERE id = ${p} AND consumed_at IS NULL AND ${T}`,l`UPDATE operations SET state = 'running', run_claim = ${s}, updated = ${R}
          WHERE id = ${c} AND state = 'queued' AND ${T}`])},finish({claimId:s,actor:a,tenant:o,site:c,operationId:p,runClaimId:E,state:w,result:T}){return A({actor:a,tenant:o,site:c,operationId:p,runClaimId:E},{actor:"id",...m,operationId:"uuid",runClaimId:"uuid"}),w!=="unknown"&&A({state:w},{state:"outcome"}),u({claimId:s,event:"operation."+w,tenant:o,site:c,subject:p,actor:a},y(o,c,p,l`o.state = 'running' AND o.run_claim = ${E}`),D=>[l`UPDATE operations SET state = ${w}, result = ${JSON.stringify(Ne(T))}, updated = ${R}
          WHERE id = ${p} AND state = 'running' AND ${D}`])},completeTest({claimId:s,tenant:a,site:o,operationId:c,runClaimId:p}){return A({tenant:a,site:o,operationId:c,runClaimId:p},{...m,operationId:"uuid",runClaimId:"uuid"}),u({claimId:s,event:"operation.completed",tenant:a,site:o,subject:c,actor:{kind:"service",name:"test-change"}},y(a,o,c,l`o.state = 'running' AND o.run_claim = ${p}
        AND o.required_action = ${_.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[l`UPDATE operations SET state = 'completed', result = ${JSON.stringify(Ne({code:0,ok:!0}))},
        updated = ${R} WHERE id = ${c} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:s,site:a}){A({tenant:s,site:a},m);try{let o=await h(l`SELECT id, run_claim FROM operations WHERE tenant = ${s} AND site = ${a}
          AND state = 'running' AND required_action = ${_.testChange}`);return o?await H.completeTest({claimId:oe(),tenant:s,site:a,operationId:o.id,runClaimId:o.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:s,actor:a,tenant:o,site:c,operationId:p}){return A({actor:a,tenant:o,site:c,operationId:p},{actor:"id",...m,operationId:"uuid"}),u({claimId:s,event:"operation.recover",tenant:o,site:c,subject:p,actor:a},y(o,c,p,l`o.state = 'running'`),E=>[l`UPDATE operations SET state = 'unknown', updated = ${R}
          WHERE id = ${p} AND state = 'running' AND ${E}`])},settle({claimId:s,actor:a,tenant:o,site:c,operationId:p,state:E}){return A({actor:a,tenant:o,site:c,operationId:p,state:E},{actor:"id",...m,operationId:"uuid",state:"outcome"}),u({claimId:s,event:"operation.settle",tenant:o,site:c,subject:p,actor:a},y(o,c,p,l`o.state = 'unknown'`),w=>[l`UPDATE operations SET state = ${E}, updated = ${R}
          WHERE id = ${p} AND state = 'unknown' AND ${w}`])}},P={issue({claimId:s,tenant:a,site:o,operationId:c,approverDigest:p,configRevision:E,ttl:w}){A({tenant:a,site:o,operationId:c,approverDigest:p,configRevision:E},{...m,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let T=ye(w,ee.approval),D=sn(p);return u({claimId:s,event:"approval.issue",tenant:a,site:o,subject:c,actor:{kind:"token",name:p}},y(a,o,c,re(f,We,cn,ot,He,_e({token:p,tenant:a,principal:D,site:o,action:_.approve}),l`${D} <> o.principal`)),q=>[l`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${s}, ${D}, o.principal, o.tenant, o.site, o.id, ${T},
            o.digest, ${E}, o.required_action, o.requester_token, ${p}
          FROM operations o WHERE o.id = ${c} AND ${q}`])}},L=(s,a,o)=>l`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${s} AND e.site = ${a} AND e.state = 'active' AND e.revision = ${o})`,b=(s,a,o)=>l`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${o} AND l.tenant = ${s} AND l.site = ${a} AND l.used_claim IS NULL
      AND l.expires_at > ${R} AND ${L(s,a,l`l.enrollment_revision`)})`,$=(s,a,o)=>l`UPDATE challenges SET used_claim = ${a}
    WHERE digest = ${s} AND used_claim IS NULL AND ${o}`;function I(s,a){let{claimId:o,tenant:c,site:p,operationId:E,challengeDigest:w,credentialId:T,signCount:D,backupState:q}=a;A({tenant:c,site:p,operationId:E,challengeDigest:w,credentialId:T,signCount:D,backupState:q},{...m,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let G=s==="confirm",B=l`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${T} AND k.enabled = 1
      AND (${D} > k.sign_count OR (${D} = 0 AND k.sign_count = 0)))`,ie=l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${w}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${s} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${R})`,Y=[We,He,B,ie],K=l`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${T} AND g.action = o.required_action)`;return G&&Y.push(f,eo,K,ot,ln),u({claimId:o,event:"operation."+s,tenant:c,site:p,subject:E,actor:{kind:"passkey",name:T}},y(c,p,E,re(...Y)),se=>[$(w,o,se),l`UPDATE passkeys SET sign_count = ${D}, backup_state = ${Number(q)}
        WHERE tenant = ${c} AND site = ${p} AND credential_id = ${T} AND ${se}`,G?l`UPDATE operations SET state = 'running', run_claim = ${o}, updated = ${R}
          WHERE id = ${E} AND state = 'queued' AND ${se}`:l`UPDATE operations SET state = 'refused', updated = ${R}
          WHERE id = ${E} AND state = 'queued' AND ${se}`])}let X=s=>l`${s} AND used_claim IS NULL AND expires_at > ${R}`,U=s=>l`(SELECT count(*) FROM challenges WHERE ${X(s)}) < ${Wr}`,J=s=>({optional:l`DELETE FROM challenges WHERE ${s} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${R} ORDER BY expires_at LIMIT ${Ur})`}),ne={issue({claimId:s,actor:a,tenant:o,site:c,purpose:p,digest:E,ttl:w,operationId:T=null,linkDigest:D=null}){A({actor:a,tenant:o,site:c,digest:E},{actor:"id",...m,digest:"digest"});let q=ye(w,ee.challenge),G={claimId:s,event:"challenge."+p,tenant:o,site:c,subject:E,actor:{kind:"page",name:a}};if(p==="register"&&T===null)return A({linkDigest:D},{linkDigest:"digest"}),u(G,l`${b(o,c,D)} AND ${U(l`link_digest = ${D}`)}`,B=>[J(B),l`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${p}, l.digest, l.enrollment_revision, ${q}
            FROM registration_links l WHERE l.digest = ${D} AND ${B}`]);if(!["confirm","refuse"].includes(p)||D!==null)throw new Error("Invalid store input: purpose");return A({operationId:T},{operationId:"uuid"}),u(G,y(o,c,T,re(We,He,l`o.enrollment_revision IS NOT NULL`,U(l`operation_id = ${T}`))),B=>[J(B),l`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${p}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${q}
          FROM operations o WHERE o.id = ${T} AND ${B}`])},async retryAfter(s,a,{operationId:o=null,linkDigest:c=null}){if(A({tenant:s,site:a},m),o===null==(c===null))throw new Error("Invalid store input: operationId or linkDigest");o===null?A({linkDigest:c},{linkDigest:"digest"}):A({operationId:o},{operationId:"uuid"});let p=o===null?l`link_digest = ${c}`:l`operation_id = ${o}`;return(await h(l`SELECT min(expires_at) - ${R} AS wait FROM challenges
        WHERE tenant = ${s} AND site = ${a} AND ${X(p)} AND NOT ${U(p)}`)).wait},async startedWith({tenant:s,site:a,operationId:o,challengeDigest:c,credentialId:p}){return A({tenant:s,site:a,operationId:o,challengeDigest:c,credentialId:p},{...m,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await h(l`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${o} AND o.tenant = ${s} AND o.site = ${a}
          AND c.digest = ${c}
          AND a.actor = ${"passkey:"+p}`)!=null},confirm:s=>I("confirm",s),refuse:s=>I("refuse",s)},gt=(s,a,o,c)=>l`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${o} AND r.tenant = ${s} AND r.site = ${a} AND r.state = 'pending' AND ${c})`,er={get:(s,a,o)=>h(l`SELECT * FROM passkeys WHERE tenant = ${s}
      AND site = ${a} AND credential_id = ${o}`),list:(s,a)=>g(l`SELECT * FROM passkeys WHERE tenant = ${s} AND site = ${a} ORDER BY created, credential_id`),pending:(s,a)=>g(l`SELECT * FROM pending_registrations WHERE tenant = ${s} AND site = ${a}
      AND state = 'pending' AND expires_at > ${R} ORDER BY expires_at, id`),issueLink({claimId:s,actor:a,tenant:o,site:c,principal:p,digest:E,ttl:w}){A({actor:a,tenant:o,site:c,principal:p,digest:E},{actor:"id",...m,principal:"id",digest:"digest"});let T=ye(w,ee.link);return u({claimId:s,event:"passkey.link",tenant:o,site:c,subject:E,actor:a},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${o} AND id = ${p})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${o} AND site = ${c} AND state = 'active')`,D=>[l`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${p}, e.revision, ${T}
          FROM enrollments e WHERE e.tenant = ${o} AND e.site = ${c} AND ${D}`])},async register({claimId:s,tenant:a,site:o,linkDigest:c,challengeDigest:p,credentialId:E,publicKey:w,signCount:T,backupEligible:D,backupState:q,ttl:G}){A({tenant:a,site:o,linkDigest:c,challengeDigest:p,credentialId:E,publicKey:w,signCount:T,backupEligible:D,backupState:q},{...m,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let B=ye(G,ee.registration),ie=await at(w);return u({claimId:s,event:"passkey.register",tenant:a,site:o,subject:s,actor:{kind:"link",name:c}},re(b(a,o,c),l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${p}
        AND c.purpose = 'register' AND c.link_digest = ${c} AND c.tenant = ${a} AND c.site = ${o}
        AND c.used_claim IS NULL AND c.expires_at > ${R})`),Y=>[$(p,s,Y),l`UPDATE registration_links SET used_claim = ${s}
          WHERE digest = ${c} AND used_claim IS NULL AND ${Y}`,l`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${s}, l.digest, l.tenant, l.site, l.principal, ${E}, ${w}, ${ie},
            ${T}, ${Number(D)}, ${Number(q)}, l.enrollment_revision, ${B}, 'pending'
          FROM registration_links l WHERE l.digest = ${c} AND ${Y}`])},accept({claimId:s,actor:a,tenant:o,site:c,pendingId:p,code:E}){return A({actor:a,tenant:o,site:c,pendingId:p,code:E},{actor:"id",...m,pendingId:"uuid",code:"id"}),u({claimId:s,event:"passkey.accept",tenant:o,site:c,subject:p,actor:a},gt(o,c,p,l`r.short_code = ${E} AND r.expires_at > ${R}
          AND ${L(o,c,l`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),w=>[l`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${p} AND state = 'pending' AND ${w}`,l`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${R}
            FROM pending_registrations r WHERE r.id = ${p} AND ${w}`])},refuse({claimId:s,actor:a,tenant:o,site:c,pendingId:p}){return A({actor:a,tenant:o,site:c,pendingId:p},{actor:"id",...m,pendingId:"uuid"}),u({claimId:s,event:"passkey.refuse",tenant:o,site:c,subject:p,actor:a},gt(o,c,p,l`1 = 1`),E=>[l`UPDATE pending_registrations SET state = 'refused' WHERE id = ${p} AND ${E}`])},disable({claimId:s,actor:a,tenant:o,site:c,credentialId:p}){A({actor:a,tenant:o,site:c,credentialId:p},{actor:"id",...m,credentialId:"blob"});let E=l`tenant = ${o} AND site = ${c} AND credential_id = ${p}`;return u({claimId:s,event:"passkey.disable",tenant:o,site:c,subject:p,actor:a},l`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,w=>[l`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${w}`])},enable({claimId:s,actor:a,tenant:o,site:c,credentialId:p,host:E}){A({actor:a,tenant:o,site:c,credentialId:p,host:E},{actor:"id",...m,credentialId:"blob",host:"host"});let w=l`k.tenant = ${o} AND k.site = ${c} AND k.credential_id = ${p}`,T=l`json_extract(r.subject, '$[2]')`;return u({claimId:s,event:"passkey.enable",tenant:o,site:c,subject:p,actor:a},l`EXISTS (SELECT 1 FROM passkeys k WHERE ${w} AND k.enabled = 0
          AND (SELECT ${T} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${E}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${T} <> ${E}
            AND r.at > k.created - ${Br})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,D=>[l`UPDATE passkeys AS k SET enabled = 1 WHERE ${w} AND ${D}`])}},Re=s=>l`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${s})`,we=(s,a)=>l`UPDATE writer_authority SET generation = ${n+1}, phase = ${s}
    WHERE singleton = 1 AND ${a}`,$e=(s,a)=>{if(A({other:s,snapshot:a},{other:"id",snapshot:"digest"}),s===t)throw new Error("Invalid store input: other");return JSON.stringify([s,a])},tr={get:()=>h(l`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:s,actor:a}){return A({actor:a},{actor:"id"}),u({claimId:s,event:"writer.initialize",subject:t+"/1",actor:a},l`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,o=>[l`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${o}`],l`1 = 1`)},advance({claimId:s,actor:a,phase:o,idle:c=!1}){if(A({actor:a,idle:c},{actor:"id",idle:"flag"}),!["active","paused"].includes(o))throw new Error("Invalid store input: phase");return u({claimId:s,event:"writer."+o,subject:t+"/"+(n+1),actor:a},l`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${rn} AND (${+!c} = 1 OR ${on})`,p=>[we(o,p)],l`1 = 1`)}},nr={retire({claimId:s,actor:a,destination:o,snapshot:c,last:p}){return A({actor:a,last:p},{actor:"id",last:"digest"}),u({claimId:s,event:"writer.moved",subject:$e(o,c),actor:a},l`${rn} AND ${on} AND ${Me(p)}`,E=>[we("paused",E),an(E)],Re("paused"))},open({claimId:s,actor:a,source:o,snapshot:c,last:p}){return A({actor:a,last:p},{actor:"id",last:"digest"}),u({claimId:s,event:"writer.open",subject:$e(o,c),actor:a},l`${je} = 'store.restore' AND ${Me(p)}`,E=>[we("active",E)],Re("paused"))},abandon({claimId:s,actor:a,source:o,snapshot:c,last:p,phase:E}){return A({actor:a,last:p},{actor:"id",last:"digest"}),u({claimId:s,event:"writer.abandoned",subject:$e(o,c),actor:a},l`${je} IN ('store.restore', 'writer.open') AND ${Me(p)}`,w=>[we("paused",w),an(w)],Re(E))},reclaim({claimId:s,actor:a,destination:o,snapshot:c,last:p}){return A({actor:a,last:p},{actor:"id",last:"digest"}),u({claimId:s,event:"writer.reclaimed",subject:$e(o,c),actor:a},l`${je} = 'writer.moved' AND ${Me(p)}`,E=>[we("active",E)],Re("paused"))}};async function rr(s){A({claimId:s},{claimId:"uuid"});try{let a=await h(l`SELECT event, subject FROM audit WHERE claim_id = ${s}`);return a?{kind:"won",claimId:s,event:a.event,subject:a.subject}:{kind:"unknown",claimId:s}}catch{return{kind:"unknown",claimId:s}}}let or={list:s=>g(l`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${s} ORDER BY a.seq`),async verify({pageSize:s=500,count:a=null}={}){A({pageSize:s},{pageSize:"positive"}),a!==null&&A({count:a},{count:"positive"});let o=Yr,c=0;for(;;){let p=a===null?s:Math.min(s,a-o.count),E=await g(l`SELECT * FROM audit WHERE seq > ${c} ORDER BY seq LIMIT ${p}`);for(let w of E){let T=await Vr(o,w);if(T.reason)return{ok:!1,seq:w.seq,claimId:w.claim_id,reason:T.reason};o=T,c=w.seq}if(o.count===a)return{ok:!0,...o};if(E.length<p)return a!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...o}}}};return{steps:nr,store:{auth:Ie((s,a)=>g({sql:s,params:a})," AND expires_at > "+R.sql),tenants:S,principals:O,sites:W,tokens:j,grants:C,enrollments:M,policies:x,operations:H,approvals:P,challenges:ne,passkeys:er,writers:tr,audit:or,resolve:rr}}}var qe=(e,t)=>to(e,t).store;async function mn(e,{tenant:t,site:n,operationId:r}){try{let i=await e.operations.get(t,n,r);if(i?.required_action!==_.testChange)return{kind:"refused"};if(i.state==="completed")return{kind:"completed"};if(i.state!=="running")return{kind:"refused"};let{kind:d}=await e.operations.completeTest({claimId:oe(),tenant:t,site:n,operationId:r,runClaimId:i.run_claim});return d==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,r)).state==="completed"?"completed":d}}catch{return{kind:"unavailable"}}}var le=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},N=(e,t)=>{if(!e)throw new le(t)};function fe(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function pe(e){N(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return N(fe(t)===e,"malformed"),t}var gn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),ct=(e,t)=>e.length===t.length&&e.every((n,r)=>n===t[r]);function Pe(e,t,n){N(n<8&&t<e.length,"malformed");let r=e[t]>>5,i=e[t]&31,d=t+1,f=i;if(r===7)return N(i>=20&&i<=22,"malformed"),[[!1,!0,null][i-20],d];if(i>=24){N(i<=26,"malformed");let k=1<<i-24;N(d+k<=e.length,"malformed"),f=0;for(let u of e.subarray(d,d+k))f=f*256+u;N(f>=[24,256,65536][i-24],"malformed"),d+=k}if(r===0)return[f,d];if(r===1)return[-1-f,d];if(r===2||r===3){N(f<=e.length-d,"malformed");let k=e.subarray(d,d+f);return[r===2?k:yn(k),d+f]}N(r!==6,"malformed");let g=()=>{let[k,u]=Pe(e,d,n+1);return d=u,k};if(r===4){let k=[];for(let u=0;u<f;u++)k.push(g());return[k,d]}let h=new Map;for(let k=0;k<f;k++){let u=g();N(["string","number"].includes(typeof u)&&!h.has(u),"malformed"),h.set(u,g())}return[h,d]}function En(e){let[t,n]=Pe(e,0,0);return N(n===e.length,"malformed"),t}function yn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new le("malformed")}}function kn(e,{type:t,challenge:n,origin:r}){let i=yn(e),d;try{d=JSON.parse(i)}catch{throw new le("malformed")}N(d!==null&&typeof d=="object"&&!Array.isArray(d)&&JSON.stringify(d)===i.replaceAll("\\/","/"),"malformed"),N(d.type===t,"type"),N(typeof n=="string"&&n.length>0&&d.challenge===n,"challenge"),N(typeof r=="string"&&d.origin===r,"origin"),N((d.crossOrigin===void 0||d.crossOrigin===!1)&&d.topOrigin===void 0,"cross_origin")}async function wn(e,t,n){N(e.length>=37,"malformed"),N(typeof t=="string"&&t.length>0&&ct(e.subarray(0,32),await gn(new TextEncoder().encode(t))),"rp_id");let r=e[32];N(r&1,"user_presence"),N(r&4,"user_verification");let i=!!(r&8),d=!!(r&16);N(i||!d,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);N(!!(r&64)===n,"malformed");let g={signCount:f,backupEligible:i,backupState:d},h=37;if(n){N(e.length>=55,"malformed");let k=e[53]*256+e[54];h=55+k,N(k>=1&&k<=1023&&h<e.length,"credential_id"),g.credentialId=e.subarray(55,h);let[,u]=Pe(e,h,0);g.publicKey=e.subarray(h,u),h=u}if(r&128){let[k,u]=Pe(e,h,0);N(k instanceof Map,"malformed"),h=u}return N(h===e.length,"malformed"),g}var st=2n**256n-2n**224n+2n**192n+2n**96n-1n,no=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,hn=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function ro(e,t){return e<st&&t<st&&(t*t-e*e*e+3n*e-no)%st===0n}async function bn(e){let t=En(e);N(t instanceof Map,"public_key");let n=(h,k)=>{let u=t.get(h);return N(u instanceof Uint8Array&&(k===void 0||u.length===k),"public_key"),u},r=t.get(3);N(r===-7||r===-257,"algorithm");let i,d,f,g;if(r===-7){N(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let h=n(-2,32),k=n(-3,32);N(ro(hn(h),hn(k)),"public_key"),i="raw",d=Uint8Array.from([4,...h,...k]),f={name:"ECDSA",namedCurve:"P-256"}}else{let h=n(-1),k=n(-2);g=h.length,N(t.size===4&&t.get(1)===3&&h.length>=256&&h.length<=512&&h[0]>=(h.length===256?128:1)&&h.at(-1)%2===1&&ct(k,[1,0,1]),"public_key"),i="jwk",d={kty:"RSA",n:fe(h),e:fe(k)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:r,signatureLength:g,key:await crypto.subtle.importKey(i,d,f,!1,["verify"])}}catch{throw new le("public_key")}}function oo(e){let t=new Uint8Array(64);N(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let r of[32,64]){let i=e[n+1],d=e.subarray(n+2,n+2+i);N(e[n]===2&&i>=1&&i<=33&&d.length===i,"signature");let f=d[0]===0;N(d[0]<128&&(f?i>1&&d[1]>=128:i<=32),"signature");let g=f?d.subarray(1):d;t.set(g,r-g.length),n+=2+i}return N(n===e.length,"signature"),t}async function io(e,t,n){let{algorithm:r,signatureLength:i,key:d}=await bn(e),f;r===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},d,oo(t),n):(N(t.length===i,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",d,t,n)),N(f===!0,"signature")}async function An({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:r,origin:i,rpId:d}){kn(pe(t),{type:"webauthn.create",challenge:r,origin:i});let f=En(pe(n));N(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let g=await wn(f.get("authData"),d,!0);return N(ct(g.credentialId,pe(e)),"credential_id"),await bn(g.publicKey),{credentialId:e,publicKey:fe(g.publicKey),signCount:g.signCount,backupEligible:g.backupEligible,backupState:g.backupState}}async function Sn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:r,challenge:i,origin:d,rpId:f,passkey:g}){N(typeof g?.credentialId=="string"&&e===g.credentialId,"credential_id");let h=pe(t),k=pe(n);kn(h,{type:"webauthn.get",challenge:i,origin:d});let{signCount:u,backupEligible:m,backupState:y}=await wn(k,f,!1);N(m===g.backupEligible,"backup_flags");let S=new Uint8Array(k.length+32);return S.set(k),S.set(await gn(h),k.length),await io(pe(g.publicKey),pe(r),S),N(u>g.signCount||u===0&&g.signCount===0,"counter"),{signCount:u,backupState:y}}var ao=Object.freeze(["register","confirm","refuse"]),so=ao.slice(1),lt=()=>fe(crypto.getRandomValues(new Uint8Array(32))),Nn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),me=async e=>Array.from(await Nn(e),t=>t.toString(16).padStart(2,"0")).join(""),Ue=/^[A-Za-z0-9_-]{43}$/,Tn=/^[A-Za-z0-9_-]{1,256}$/,co=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function dt(e,t,...n){return fe(await Nn(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function lo(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var Xe=class extends Error{},Z=(e,t)=>{if(!e)throw new Xe(t)},Be=e=>async t=>{try{return await e(t)}catch(n){return n instanceof Xe?{kind:"refused",reason:n.message}:n instanceof le?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function _n({store:e,origin:t,rpId:n,accepts:r=[_.testChange]}){let i=new URL(t);if(i.origin!==t||i.hostname!==n||i.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function d(u){let m=await u;return m.kind==="unknown"&&(m=await e.resolve(m.claimId)),m.kind}async function f(u,m,y,S){let v=await d(u);if(v==="won")return null;if(v!=="refused")return{kind:v};let O=await e.challenges.retryAfter(m,y,S);return Z(O!==null,"store"),{kind:"limited",retryAfter:O}}async function g(u,m){Z(Tn.test(u)&&Tn.test(m),"input");let y=await e.enrollments.get(u,m);return Z(y?.state==="active","enrollment"),Z(lo(y.admin_origin,n),"admin_host"),y}async function h(u,m,y,S){Z(so.includes(S),"purpose"),Z(co.test(y),"input");let v=await e.operations.get(u,m,y);return Z(v&&r.includes(v.required_action),"operation"),v}let k=(u,m,y)=>dt(u,m,y.tenant,y.site,y.id,y.digest,y.enrollment_revision,y.policy_revision);return Object.freeze({origin:t,beginRegistration:Be(async({tenant:u,site:m,link:y})=>{Z(Ue.test(y),"input");let S=await g(u,m),v=lt(),O=await me(y),W=await dt(v,"register",u,m,O),j=await f(e.challenges.issue({claimId:oe(),actor:"passkey-page",tenant:u,site:m,purpose:"register",digest:await me(W),linkDigest:O,ttl:ee.challenge}),u,m,{linkDigest:O});return j||{kind:"ok",nonce:v,adminOrigin:S.admin_origin,options:{challenge:W,rp:{id:n,name:"Pagefeather management at "+i.host},user:{id:lt(),name:m,displayName:m},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:ee.challenge}}}),finishRegistration:Be(async({tenant:u,site:m,link:y,nonce:S,credentialId:v,clientDataJSON:O,attestationObject:W})=>{Z(Ue.test(y)&&Ue.test(S),"input"),await g(u,m);let j=await me(y),F=await dt(S,"register",u,m,j),C=await An({credentialId:v,clientDataJSON:O,attestationObject:W,challenge:F,origin:t,rpId:n}),M=oe(),x=await d(e.passkeys.register({claimId:M,tenant:u,site:m,linkDigest:j,challengeDigest:await me(F),...C,ttl:ee.registration}));return Z(x!=="refused","store"),x!=="won"?{kind:x}:{kind:"ok",pendingId:M,shortCode:await at(C.publicKey)}}),beginDecision:Be(async({tenant:u,site:m,operationId:y,purpose:S})=>{let v=await g(u,m),O=await h(u,m,y,S),W=await e.policies.get(u,m),j=lt(),F=await k(j,S,O),C=await f(e.challenges.issue({claimId:oe(),actor:"passkey-page",tenant:u,site:m,purpose:S,digest:await me(F),operationId:y,ttl:ee.challenge}),u,m,{operationId:y});return C||{kind:"ok",nonce:j,options:{challenge:F,rpId:n,allowCredentials:[],userVerification:"required",timeout:ee.challenge},change:{operationId:y,changeId:O.change_id,action:O.required_action,request:JSON.parse(O.request),digest:O.digest,created:O.created,expiresAt:O.expires_at,adminOrigin:v.admin_origin,onePersonConfirms:W?.self_confirm===1}}}),finishDecision:Be(async({tenant:u,site:m,operationId:y,purpose:S,nonce:v,credentialId:O,clientDataJSON:W,authenticatorData:j,signature:F})=>{Z(Ue.test(v),"input");let C=await g(u,m),M=await h(u,m,y,S),x=await e.passkeys.get(u,m,O);Z(x?.enabled===1,"passkey");let H=await k(v,S,M),P=S==="confirm"&&M.required_action===_.testChange&&["running","completed"].includes(M.state),{signCount:L,backupState:b}=await Sn({credentialId:O,clientDataJSON:W,authenticatorData:j,signature:F,challenge:H,origin:t,rpId:n,passkey:{credentialId:x.credential_id,publicKey:x.public_key,signCount:P?0:x.sign_count,backupEligible:x.backup_eligible===1}});if(P)Z(await e.challenges.startedWith({tenant:u,site:m,operationId:y,challengeDigest:await me(H),credentialId:O}),"store");else{S==="confirm"&&await e.operations.completeLeftTest({tenant:u,site:m});let I=await d(e.challenges[S]({claimId:oe(),tenant:u,site:m,operationId:y,challengeDigest:await me(H),credentialId:O,signCount:L,backupState:b}));if(Z(I!=="refused","store"),I!=="won")return{kind:I}}let $="refused";return S==="confirm"&&($=(await mn(e,{tenant:u,site:m,operationId:y})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:y,changeId:M.change_id,state:$,final:$!=="running",adminOrigin:C.admin_origin}})})}var uo={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},vn=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ae=(e,t)=>vn(uo[e],{error:{kind:e,retryAfter:t}}),Rn=()=>ae("unavailable"),po=16384;async function fo(e){let t=e.body?.getReader(),n=[],r=0;for(;t;){let{done:f,value:g}=await t.read();if(f)break;if(r+=g.length,r>po)return t.cancel().catch(()=>{}),null;n.push(g)}let i=new Uint8Array(r),d=0;for(let f of n)i.set(f,d),d+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(i)}var ze=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(r,{flow:i,params:{tenant:d,site:f}}){if(r.method!=="POST")return ae("method_not_allowed");if(r.headers.has("authorization")||new URL(r.url).search)return ae("invalid_request");if(r.headers.get("sec-fetch-site")!=="same-origin"||r.headers.get("origin")!==i.origin)return ae("wrong_origin");if(r.headers.get("content-type")!=="application/json")return ae("unsupported_media_type");let g;try{let m=await fo(r);if(m===null)return ae("too_large");if(g=JSON.parse(m),JSON.stringify(g)!==m||Object.keys(g).sort().join()!==[...n].sort().join()||!Object.values(g).every(y=>typeof y=="string"))return ae("invalid_request")}catch{return ae("invalid_request")}let h=await i[t]({...g,tenant:d,site:f});if(h.kind!=="ok")return ae(h.kind,h.retryAfter);let{kind:k,...u}=h;return vn(200,u)}}),$n=Object.freeze([ze("registration/begin","beginRegistration",["link"]),ze("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),ze("decision/begin","beginDecision",["operationId","purpose"]),ze("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var mo=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),ut="text/javascript; charset=utf-8",ho=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",Zt]],["/assets/pages/ui.js",[ut,Yt]],["/assets/pages/register.js",[ut,Vt]],["/assets/pages/confirm.js",[ut,Qt]]]),go={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},he=e=>String(e).replace(/[&<>"']/g,t=>go[t]);function On({title:e,module:t,data:n,main:r}){let i=Object.entries(n).map(([d,f])=>" data-"+d+'="'+he(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${he(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${he(t)}"><\/script>
</head>
<body>
<main${i.join("")}>
<h1>${he(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${r}
</main>
</body>
</html>
`}var xn=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",In=(e,t)=>`<dt>Tenant</dt><dd class="stored">${he(e)}</dd>
<dt>Site</dt><dd class="stored">${he(t)}</dd>`,Eo=(e,t,n)=>On({title:"Register a passkey",module:"register.js",data:{api:xn(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${he(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${In(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),yo=(e,t,n)=>On({title:"Confirm a change",module:"confirm.js",data:{api:xn(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${In(e,t)}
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
</section>`}),Ge="([A-Za-z0-9_-]{1,256})",ko="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",wo=new RegExp("^/changes/"+Ge+"/"+Ge+"/"+ko+"$"),bo=$n.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",Ge).replace("{site}",Ge)+"$")})),Cn=(e,t)=>new Response(t,{headers:{...mo,"content-type":e}}),Dn=e=>Cn("text/html; charset=utf-8",e);function Ln({flow:e,ready:t=async()=>{}}){return async n=>{let r=new URL(n.url).pathname;for(let{route:f,pattern:g}of bo){let h=g.exec(r);if(h){try{await t()}catch{return Rn()}return await f.handle(n,{flow:e,params:{tenant:h[1],site:h[2]}})}}if(n.method!=="GET")return null;let i=ho.get(r);if(i)return Cn(...i);let d=tn.exec(r);return d?Dn(Eo(e,d[1],d[2])):(d=wo.exec(r),d?Dn(yo(d[1],d[2],d[3])):null)}}var ve=Object.freeze([Te]),Je=1024,Ao=36e5,te=(e,t)=>[e,{error:{kind:t}}];async function So(e){let t=e.body?.getReader(),n=new Uint8Array(Je),r=0;for(;t;){let{done:i,value:d}=await t.read();if(i)break;if(r+d.length>Je)return t.cancel().catch(()=>{}),null;n.set(d,r),r+=d.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,r))}async function Mn(e,t){if(new URL(e.url).search)return te(400,"invalid_query");let n;try{n=await So(e)}catch{return te(400,"invalid_request")}return n===null?te(413,"too_large"):t.includes(n)?null:te(400,"invalid_request")}async function To(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),r=>r.toString(16).padStart(2,"0")).join("")}async function Hn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var pt=(e,t)=>e?.required_action===_.testChange&&e.principal===t.principal;async function Wn(e,{tenant:t,site:n,caller:r,request:i}){if(i.headers.get("content-type")!=="application/json")return te(415,"unsupported_media_type");let d=await Mn(i,ve);if(d)return d;let f=i.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return te(400,"invalid_idempotency_key");let g=await e.enrollments.get(t,n),h=await e.policies.get(t,n),k=await Hn(e,e.operations.submit({claimId:oe(),tenant:t,site:n,key:f,request:ve[0],action:_.testChange,requesterDigest:r.digest,ttl:Ao,changeId:await To(r.principal,f),enrollmentRevision:g?.revision??1,policyRevision:h?.revision??1}));if(k.kind==="won")return[201,{operationId:k.claimId,state:"queued"}];if(k.kind==="existing")return[200,{operationId:k.operation.id,state:k.operation.state}];if(k.kind==="limited")return[...te(429,"limited"),{"retry-after":String(Math.ceil(k.retryAfter/1e3))}];let u={conflict:409,refused:409,unsupported:409}[k.kind];return u?te(u,k.kind):te(503,"store_unavailable")}async function jn(e,{tenant:t,site:n,id:r,caller:i,request:d}){let f=await Mn(d,[""]);if(f)return f;let g=await e.operations.get(t,n,r);if(!pt(g,i))return te(404,"not_found");let h=[200,{operationId:r,state:"cancelled"}];if(g.state==="cancelled")return h;let{kind:k}=await Hn(e,e.operations.cancel({claimId:oe(),tenant:t,site:n,operationId:r,requesterDigest:i.digest}));return k==="won"?h:k==="refused"?te(409,"refused"):te(503,"store_unavailable")}var Pn=[{method:"GET",path:"/api/v1/health",public:!0},{method:"GET",path:"/api/v1/openapi.json",public:!0},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:_.siteRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:_.operationsRead},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:_.operationsRead}],No={operationId:{type:"string"},state:{type:"string"}},Fn={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+Je+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},ft=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:No}}}}),_o=[{path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+ve.join(" or "),enum:ve.map(e=>JSON.parse(e))}}}},responses:{...Fn,200:ft("The operation of an earlier request with this key"),201:ft("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Fn,200:ft("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function vo({writes:e=!1}={}){let t={};for(let n of Pn){let r=[...n.path.matchAll(/\{(\w+)\}/g)].map(i=>({name:i[1],in:"path",required:!0,schema:{type:"string"}}));n.path.endsWith("/operations")&&r.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),t[n.path]={[n.method.toLowerCase()]:{parameters:r,security:n.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}t["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}};for(let{path:n,parameters:r,...i}of e?_o:[]){let d=[...n.matchAll(/\{(\w+)\}/g)].map(f=>({name:f[1],in:"path",required:!0,schema:{type:"string"}}));t[n]={...t[n],post:{parameters:[...d,...r],security:[{bearer:[]}],...i}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:t}}function qn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?Ne(JSON.parse(e.result)):null),n}function z(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function Un({auth:e,operations:t,siteStatus:n,writeStore:r,origin:i,ready:d=async()=>{}}){let f=r&&i?.rpId?Ln({flow:_n({store:r,origin:i.origin,rpId:i.rpId}),ready:d}):void 0,g=async(u,m,y,S)=>{let v=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(u.headers.get("authorization")??"")?.[1];return Kt(e,v,{tenant:m,site:y,action:S})},h=async(...u)=>{try{await d()}catch{return{allowed:!1,kind:"store_unavailable"}}return g(...u)},k=({kind:u})=>z({unauthenticated:401,forbidden:403,store_unavailable:503}[u]??503,{error:{kind:u}});return async u=>{let m=await f?.(u);if(m)return m;let y=new URL(u.url).pathname;if(u.method==="GET"&&y==="/api/v1/health")return z(200,{version:"1",status:"ok"});if(u.method==="GET"&&y==="/api/v1/openapi.json")return z(200,vo({writes:!!r}));let S=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(y);if(u.method==="GET"&&S){let[,x,H]=S,P=Pn.find(b=>b.path.endsWith("/status")),L=await h(u,x,H,P.action);if(!L.allowed)return k(L);if(new URL(u.url).search||u.body)return z(400,{error:{kind:"invalid_query"}});if(!n)return z(503,{error:{kind:"unavailable"}});try{let b=await n(x,H,{signal:u.signal,principal:L.principal,digest:L.digest});return b.kind==="not_found"?z(404,{error:{kind:"not_found"}}):b.kind!=="status"?z(503,{error:{kind:b.kind}}):z(200,b)}catch{return z(503,{error:{kind:"unavailable"}})}}let v=r&&u.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(y);if(v){let[,x,H,P]=v,L=await h(u,x,H,_.testChange);if(!L.allowed)return k(L);try{return z(...await(P?jn:Wn)(r,{tenant:x,site:H,id:P,caller:L,request:u}))}catch{return z(503,{error:{kind:"store_unavailable"}})}}let O=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(y);if(u.method!=="GET"||!O)return z(404,{error:{kind:"not_found"}});let[,W,j,F]=O,C=await h(u,W,j,_.operationsRead),M=r&&F&&C.kind==="forbidden"?await g(u,W,j,_.testChange):C;if(!M.allowed)return k(M);try{if(F){let L=await t.get(W,j,F);return L&&(C.allowed||pt(L,M))?z(200,qn(L,!0)):z(404,{error:{kind:"not_found"}})}let x=new URL(u.url).searchParams,H=x.get("limit");if([...x.keys()].some(L=>!["limit","cursor"].includes(L))||H!==null&&!/^[0-9]{1,3}$/.test(H))return z(400,{error:{kind:"invalid_query"}});let P;try{P=await t.historyPage(W,j,{limit:H===null?50:Number(H),cursor:x.get("cursor")})}catch(L){if(["Invalid limit","Invalid cursor"].includes(L.message))return z(400,{error:{kind:"invalid_query"}});throw L}return z(200,{operations:P.operations.map(L=>qn(L)),nextCursor:P.nextCursor})}catch{return z(503,{error:{kind:"store_unavailable"}})}}}var ke=2,Ro="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",$o=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Do=`SELECT type, name, tbl_name, trim(replace(replace(replace(${$o}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Oo(e){let{rows:t}=await e.read({sql:Do+" ORDER BY type, name",params:[]});if(!t.length)throw new Q("unavailable");let n=t.map(i=>[i.type,i.name,i.tbl_name,i.sql]),r=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(r),i=>i.toString(16).padStart(2,"0")).join("")}async function Bn(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Ke(e){if(await Oo(e)!==Ro)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+ke)}async function xo(e){if(await Bn(e)!==ke)throw new Error("unsupported_schema");await Ke(e)}async function mt(e,{storeId:t,generation:n}){if(!await fn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}async function zn(e,t){await xo(e),await mt(e,t)}var Io="private, no-store, no-cache, max-age=0",Co={"cache-control":Io,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Lo={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},Mo="max-age=31536000",Xn="PF_MANAGEMENT_WRITES",Ho="test-change",Gn=e=>e===Ho;var Wo=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function Jn(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Wo.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function Kn(e,t=!1){let n=new Headers(e.headers);for(let[r,i]of Object.entries(Co))n.set(r,i);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",Mo);for(let[r,i]of Object.entries(Lo))n.has(r)||n.set(r,i);return new Response(e.body,{status:e.status,headers:n})}function ht(e,t,n){return Kn(Response.json({error:{kind:t}},{status:e}),n)}function Zn({origin:e,handler:t,accepts:n=()=>!0}){let r=e?.origin.startsWith("http:");return async i=>{if(!e)return ht(503,"origin_not_configured");let d=null;try{d=new URL(i.url).origin}catch{}if(d!==e.origin||!n(i))return ht(421,"wrong_origin",r);try{return Kn(await t(i),r)}catch{return ht(503,"unavailable",r)}}}var Yn="127.0.0.1";function Fo(e,t){let n=Jn(e??new URL("http://"+Yn+":"+t).origin,{localPort:t});if(!n)throw new Error("Invalid PF_MANAGEMENT_ORIGIN: use http://127.0.0.1 or http://localhost with the listening port");return n}function qo({origin:e,auth:t,operations:n,siteStatus:r,writeStore:i,ready:d}){return Zn({origin:e,handler:Un({auth:t,operations:n,siteStatus:r,writeStore:i,origin:e,ready:d}),accepts:f=>f.headers.get("host")===e?.host})}function Vn(e){let t=e("PF_MANAGEMENT_STORE_ID"),n=e("PF_MANAGEMENT_GENERATION");if(!t||!/^[1-9][0-9]{0,14}$/.test(n??""))throw new Error("The service and its write routes need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION: the store and the generation of the database, readable by the service");return{storeId:t,generation:Number(n)}}function Po(e,t=n=>Deno.env.get(n)){let n;try{n=t(Xn)}catch{return}if(Gn(n))return qe(Ae(e),Vn(t))}function Uo(e,t){let{packageRoot:n,version:r,node:i,sites:d}=e,f=Object.fromEntries(d.map(g=>[g.tokenEnv,t(g.tokenEnv)]));return Ut({packageRoot:n,version:r,node:i,sites:d,environment:f})}async function Qn(){let e=Deno.env.get("PF_MANAGEMENT_SQLITE");if(!e)throw new Error("Set PF_MANAGEMENT_SQLITE to the initialized database path");let t=Xt(e);try{let m=t.db.prepare("SELECT version FROM schema_version LIMIT 2").all();if(m.length!==1||m[0].version!==ke)throw new Error("Unexpected version marker");await Ke(Ae(t.db))}catch(m){throw t.close(),new Error("Unsupported management schema. Expected version "+ke+". For a version 1 store, stop the service, make a backup, then run management/migrate.mjs",{cause:m})}let n=Number(Deno.env.get("PF_MANAGEMENT_PORT")??"8080");if(!Number.isInteger(n)||n<1||n>65535)throw new Error("Invalid port");let r=Fo(Deno.env.get("PF_MANAGEMENT_ORIGIN"),n),i=Deno.env.get("PF_MANAGEMENT_STATUS_CONFIG"),d;if(i){let m=JSON.parse(await jo(i,"utf8"));d=await Uo(m,y=>Deno.env.get(y))}let f=m=>{try{return Deno.env.get(m)}catch{return}},g;try{g=Vn(f)}catch(m){throw t.close(),m}try{await zn(Ae(t.db),g)}catch(m){throw t.close(),new Error("The store is not the one of PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION",{cause:m})}let h=Gt(t.db),k=Po(t.db),u=()=>mt(Ae(t.db),g);return Deno.serve({hostname:Yn,port:n},qo({origin:r,auth:t,operations:h,siteStatus:d,writeStore:k,ready:u}))}await Qn();
