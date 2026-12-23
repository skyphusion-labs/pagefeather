import{readFile as ia}from"node:fs/promises";import{lstat as Ur,readFile as qr,readdir as Br}from"node:fs/promises";import{isAbsolute as ft,join as pt}from"node:path";import{pathToFileURL as zr}from"node:url";import{fileURLToPath as vr}from"node:url";import{isAbsolute as Rr}from"node:path";var $r=new Set(["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"]);function Or(e,t){return Object.hasOwn(e,"HOME")?Object.keys(e).length===1&&e.HOME===t&&!t.includes("\0"):Object.entries(e).every(([n,r])=>$r.has(n)&&typeof r=="string"&&!r.includes("\0"))}var Dr=0;function xr(e,t){let n;try{n=JSON.parse(e)}catch{return{kind:"invalid_result"}}return!n||n.schema!==1||![0,1,2,3].includes(t)||n.code!==t||n.ok!==(t===0)||typeof n.command!="string"&&!(n.command===null&&t===2&&n.error?.kind==="refused")||t!==0&&typeof n.error?.kind!="string"?{kind:"invalid_result"}:{kind:"result",result:n}}async function Mt(e){let{node:t,entry:n,args:r,cwd:i,env:o,timeout:p=3e4,maxBytes:g=1048576,signal:h}=e??{};if(!o||typeof o!="object"||Array.isArray(o))return{kind:"invalid_configuration"};let b={...o};if(![t,n,i].every(x=>typeof x=="string"&&Rr(x))||!Array.isArray(r)||r.some(x=>typeof x!="string"||x.includes("\0"))||!Or(b,i)||!Number.isSafeInteger(p)||p<1||p>36e5||!Number.isSafeInteger(g)||g<1||g>16777216)return{kind:"invalid_configuration"};if(h?.aborted)return{kind:"unknown"};let u;try{if(!(await Deno.stat(n)).isFile)return{kind:"spawn_failed"};if(h?.aborted)return{kind:"unknown"};let x=vr(new URL("./node-runner.mjs",import.meta.url));Dr++,u=new Deno.Command(t,{args:[x,String(p),n,...r],cwd:i,clearEnv:!0,env:b,stdin:"null",stdout:"piped",stderr:"piped"}).spawn()}catch{return{kind:"spawn_failed"}}let m=[],y=!1,S,R,D=new Promise(x=>{let I=()=>{if(y)return;y=!0;try{u.kill("SIGTERM")}catch{}for(let U of m)U.cancel().catch(()=>{});let C=setTimeout(()=>{try{u.kill("SIGKILL")}catch{}},1e3);u.status.then(()=>{clearTimeout(C),x({kind:"unknown"})},()=>{clearTimeout(C),x({kind:"unknown"})})};S=setTimeout(I,p+1e3),R=I}),j=()=>R();h?.addEventListener("abort",j,{once:!0}),h?.aborted&&j();async function L(x,I){let C=x.getReader();m.push(C);let U=[],W=0;for(;;){let{done:k,value:v}=await C.read();if(k)break;if(W+=v.length,W>g)return R(),"";I&&U.push(v)}if(!I||y)return"";let F=new Uint8Array(W),B=0;for(let k of U)F.set(k,B),B+=k.length;return new TextDecoder().decode(F)}async function H(){try{let[x,,I]=await Promise.all([L(u.stdout,!0),L(u.stderr,!1),u.status]);if(y||!I.success&&I.code>=124||I.signal)return{kind:"unknown"};let C=xr(x,I.code);return C.kind==="result"?C:{kind:"unknown"}}catch{return R(),await D}}try{return await Promise.race([H(),D])}finally{clearTimeout(S),h?.removeEventListener("abort",j)}}function it(){let e=new Map,t=0;return{take(n){let r=e.get(n)??0;if(t>=4||r>=2)return null;t++,e.set(n,r+1);let i=!1;return()=>{i||(i=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function Ht(e,{share:t=!0,pool:n=it()}={}){let r=new Map;return async(i,o,{signal:p,principal:g,digest:h}={})=>{let b=JSON.stringify([i,o]);if(p?.aborted)return{kind:"unknown"};let u=r.get(b);if(!u){let S=n.take(i);if(!S)return{kind:"busy"};u=Object.assign(new Set,{release:S}),r.set(b,u)}if(u.size>=32||[...u].some(S=>S.controller.signal.aborted))return{kind:"busy"};let m=t?u.values().next().value:void 0;if(!m){let S=new AbortController,R=Promise.resolve().then(()=>e(i,o,{signal:S.signal,principal:g,digest:h})).finally(()=>{u.delete(m),u.size===0&&(r.delete(b),u.release())});m={controller:S,promise:R,callers:0},u.add(m)}m.callers++;let y;try{if(!p)return await m.promise;let S=new Promise(R=>{y=()=>R({kind:"unknown"}),p.addEventListener("abort",y,{once:!0}),p.aborted&&y()});return await Promise.race([m.promise,S])}finally{y&&p.removeEventListener("abort",y),m.callers--,m.callers===0&&p?.aborted&&m.controller.abort()}}}var at=["completed","failed","refused","partial"],Ir=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function jt(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==at[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Ir.includes(n.error?.kind)))return{kind:"unknown"};let r={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(r.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:r}}var ot=new Map([["read-checks-passed",0],...["missing-credential","malformed-credential","account-mismatch","account-unverified","read-checks-failed","authentication-rejected","permission-denied"].map(e=>[e,2])]),st=new Map([["workers.dev subdomain","workers-subdomain"]]),Wt=new Set(["verified","unverified","authentication-rejected","permission-denied","not-found"]),Cr=new Set(["none","unverified"]),je=Object.freeze({states:Object.freeze(["ready",...[...ot.keys()].filter(e=>e!=="read-checks-passed"),"unknown"]),checkIds:Object.freeze([...st.values()]),checkStates:Object.freeze([...Wt])}),ct=e=>({site:e,state:"unknown",checks:[]});function Ft(e,t){let n=ct(t);if(e?.command!=="site add"||e.site!==t)return n;let r=e.result?.report;if(r?.scope!=="worker"||r.operation!=="add"||!ot.has(r.state)||e.code!==ot.get(r.state)||e.ok!==(e.code===0)||!Cr.has(r.writes)||!Array.isArray(r.checks)||r.checks.length>st.size)return n;let i=[];for(let o of r.checks){let p=st.get(o?.check);if(!p||!Wt.has(o.state)||i.some(g=>g.id===p))return n;i.push({id:p,state:o.state})}return r.state!=="read-checks-passed"?{site:t,state:r.state,checks:i}:i.length&&i.every(o=>o.state==="verified")?{site:t,state:"ready",checks:i}:n}function Pt(e){let t=[],n=()=>{let r=e();return t=t.filter(i=>r-i.at<6e4)};return{full(r){let i=n();return i.length>=30||i.filter(o=>o.tenant===r).length>=10},started(r){t.push({tenant:r,at:e()})}}}import{lstat as zt,realpath as Lr}from"node:fs/promises";import{basename as Mr,dirname as Ut,isAbsolute as Hr,join as jr,sep as qt}from"node:path";var Bt=["tenant","accountId","tokenEnv","stateDir"],Wr=e=>e&&Object.keys(e).every(t=>Bt.includes(t))&&Bt.every(t=>typeof e[t]=="string")&&/^[a-z0-9][a-z0-9-]*$/.test(e.tenant)&&/^[a-f0-9]{32}$/i.test(e.accountId)&&/^[A-Z][A-Z0-9_]*$/.test(e.tokenEnv)&&Te.test(e.stateDir),Te=/^\/[^\x00-\x1f\x7f]*$/,dt=Symbol("unknown folder"),Xt=e=>e.normalize("NFC").toLowerCase();async function Fr(e){try{return await zt(e),!1}catch(t){return t?.code==="ENOENT"}}async function lt(e){let t=e,n=[];for(;;)try{return Xt(jr(await Lr(t),...n))}catch{if(!await Fr(t)||Ut(t)===t)return dt;n=[Mr(t),...n],t=Ut(t)}}var We=(e,t)=>e===t||e.startsWith(t.endsWith(qt)?t:t+qt);async function Gt(e,t){let[n,r]=await Promise.all([e,t].map(async i=>{let o=await lt(i);return o===dt?Xt(i):o}));return We(n,r)||We(r,n)}async function Pr(e){try{let t=await zt(e);return t.isDirectory()&&!t.isSymbolicLink()&&(t.mode&63)===0}catch{return!1}}async function ut(e,t,n){let r=new Map,i=async(h,{accountId:b,tokenEnv:u,stateDir:m})=>{let y=r.get(h)??[];r.set(h,y),y.push({accountId:String(b).toLowerCase(),tokenEnv:String(u),dir:typeof m=="string"&&Hr(m)?await lt(m):null})};for(let h of e)typeof h?.tenant=="string"&&await i(h.tenant,h);for(let h of t)await i(h.tenant,h);let o=h=>[...r].some(([b,u])=>b!==h&&r.get(h).some(m=>u.some(y=>m.accountId===y.accountId||m.tokenEnv===y.tokenEnv||typeof m.dir=="string"&&typeof y.dir=="string"&&(We(m.dir,y.dir)||We(y.dir,m.dir))))),p=new Map,g=[...r.values()].flat().some(h=>h.dir===dt);for(let h of e){let b=()=>t.filter(u=>u.tenant===h.tenant).every(u=>u.accountId.toLowerCase()===h.accountId.toLowerCase()&&u.tokenEnv===h.tokenEnv&&u.stateDir===h.stateDir);!Wr(h)||e.filter(u=>u?.tenant===h.tenant).length!==1?n("preflight_profile_invalid"):g?n("preflight_state_folder_unknown"):o(h.tenant)?n("preflight_profile_shared"):b()?await Pr(h.stateDir)?p.set(h.tenant,{...h,real:await lt(h.stateDir)}):n("preflight_state_folder_refused"):n("preflight_site_disagrees")}return p}var pe="site status",ce="site add preflight",Zt=e=>(e&&typeof e=="object"&&!(e instanceof RegExp)&&Object.values(e).forEach(Zt),Object.freeze(e)),Yt=/^[a-z0-9][a-z0-9-]*$/,Xr=/^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/,Jt=["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"],ue=Zt({[pe]:{input:["site"],argv:["site","status",{value:"name"},"--edge","cloudflare","--state",{value:"stateDir"},"--json"],values:{name:Yt,stateDir:Te},timeout:1e4,maxBytes:65536,environment:Jt,project:(e,t)=>jt({kind:"status",siteId:t,outcome:at[e.code],cli:{...e,error:e.error??null,state:e.result?.report?.state}},t)},[ce]:{input:["name"],argv:["site","add",{value:"name"},"--edge","cloudflare","--state",{value:"stateDir"},"--preflight","--json"],values:{name:Xr,stateDir:Te},timeout:3e4,maxBytes:65536,environment:Jt,project:Ft}});function Gr(e,t){if(!Object.hasOwn(ue,e))return!1;let n=ue[e];return Array.isArray(t)&&t.length===n.argv.length&&n.argv.every((r,i)=>{let o=t[i];return typeof r=="string"?o===r:typeof o=="string"&&n.values[r.value].test(o)})}function Jr(e){let t=o=>{let p=e?.commands?.find(g=>g.id===o);return{command:p,variants:p?.capability?.variants?.filter(g=>g.edge==="cloudflare")??[]}},n=t("site status"),r=t("site add"),i=new Set;return n.command?.exposure==="remote"&&n.variants.some(o=>o.exposure==="remote")&&i.add(pe),r.variants.some(o=>o.preflightExposure==="remote-preflight")&&i.add(ce),i}function Kr(e){let t=ue[ce],n={type:"string",pattern:t.values.name.source},r=i=>({type:"object",additionalProperties:!1,required:Object.keys(i),properties:i});return{summary:e.description+" (preflight)",request:r(Object.fromEntries(t.input.map(i=>[i,n]))),response:r({kind:{const:"preflight"},site:n,state:{enum:je.states},checks:{type:"array",items:r({id:{enum:je.checkIds},state:{enum:je.checkStates}})}})}}function Vt(e){let t=e.preflightSchema();return t&&{schema:t,available:n=>e.available(ce,n),run:(n,r,i)=>e.run(ce,n,r,i)}}async function Kt(e){if(typeof e!="string"||!ft(e))return!1;try{let t=await Ur(e);return t.isDirectory()&&!t.isSymbolicLink()&&(t.mode&63)===0&&t.uid===process.getuid()&&!(await Br(e)).length}catch{return!1}}async function mt({packageRoot:e,version:t,node:n,sites:r,profiles:i=[],preflight:o=!1,workDir:p,environment:g=process.env,now:h=Date.now,log:b=console.error}){if(![e,n].every(k=>typeof k=="string"&&ft(k)))throw new Error("Invalid CLI configuration");let u=JSON.parse(await qr(pt(e,"package.json"),"utf8"));if(u.name!=="pagefeather"||u.version!==t||u.bin?.pagefeather!=="bin/pagefeather.mjs")throw new Error("Unexpected CLI package");let m=k=>import(zr(pt(e,k)).href),y=await m("deploy/provision/grammar.mjs"),{cloudflare:S}=await m("deploy/provision/cloudflare-edges.mjs"),{metadataDocument:R}=await m("deploy/provision/discovery.mjs"),D=await R(),j=Jr(D);if(!y.SITE_VERBS?.includes("status")||!Array.isArray(y.WRITE_VERBS)||y.WRITE_VERBS.includes("status")||!S.verbs.status||!j.has(pe))throw new Error("CLI status metadata unavailable");let L=new Map;for(let k of r){if(![k.tenant,k.id,k.name].every(M=>typeof M=="string"&&Yt.test(M))||typeof k.stateDir!="string"||!Te.test(k.stateDir)||k.edge!=="cloudflare"||!/^[A-Z][A-Z0-9_]*$/.test(k.tokenEnv)||!/^[a-f0-9]{32}$/i.test(k.accountId))throw new Error("Invalid site configuration");let v=JSON.stringify([k.tenant,k.id]);if(L.has(v))throw new Error("Duplicate site configuration");L.set(v,{...k})}let H=k=>b("pagefeather management: "+k);if(p!==void 0){if(!await Kt(p))throw new Error("The work folder must be an empty private folder of the service user");let k=[e,...[...L.values(),...i].map(v=>v?.stateDir)];for(let v of k.filter(M=>typeof M=="string"&&ft(M)))if(await Gt(p,v))throw new Error("The work folder must be apart from the package and each state folder")}let x=new Map;o===!0&&(j.has(ce)?p===void 0?H("preflight_work_folder_missing"):x=await ut(i,[...L.values()],H):H("preflight_cli_unavailable"));let I=it(),C=Pt(h),U=({tokenEnv:k,accountId:v})=>{let M=g[k];return typeof M=="string"&&M?{CLOUDFLARE_API_TOKEN:M,CLOUDFLARE_ACCOUNT_ID:v}:null},W=async(k,v,M,z)=>{let G=ue[k],V=G.argv.map(oe=>typeof oe=="string"?oe:v[oe.value]);return Gr(k,V)?p!==void 0&&!await Kt(p)?(H("work_folder_refused"),{kind:"work_folder_refused"}):Mt({node:n,entry:pt(e,"bin/pagefeather.mjs"),cwd:p??e,args:V,env:Object.fromEntries(G.environment.map(oe=>[oe,M[oe]])),timeout:G.timeout,maxBytes:G.maxBytes,signal:z}):{kind:"invalid_configuration"}},F=Ht(async(k,v,{signal:M})=>{let z=L.get(JSON.stringify([k,v]));if(!z)return{kind:"not_found"};let G=U(z);if(!G)return{kind:"unavailable"};let V=await W(pe,{name:z.name,stateDir:z.stateDir},G,M);return V.kind==="work_folder_refused"?{kind:"unavailable"}:V.kind!=="result"?{kind:"unknown"}:ue[pe].project(V.result,v)},{pool:I});async function B(k,v,M){let z=x.get(k),G=z&&U(z);if(!G)return{kind:"unavailable"};if(C.full(k))return{kind:"limited"};let V=I.take(k);if(!V)return{kind:"busy"};try{if((await ut(i,[...L.values()],()=>{})).get(k)?.real!==z.real)return H("preflight_state_folder_changed"),{kind:"unavailable"};C.started(k);let Ie=await W(ce,{name:v,stateDir:z.stateDir},G,M);return{kind:"preflight",result:Ie.kind==="result"?ue[ce].project(Ie.result,v):ct(v)}}finally{V()}}return{preflightSchema(){if(!(o!==!0||!j.has(ce)))return Kr(D.commands.find(k=>k.id==="site add"))},available:(k,v)=>j.has(k)&&(k!==ce||x.has(v)),async run(k,v,M,{signal:z}={}){if(!Object.hasOwn(ue,k))return{kind:"unknown_command"};let G=ue[k];return typeof v!="string"||!M||Object.keys(M).length!==G.input.length||!G.input.every(V=>typeof M[V]=="string")?{kind:"invalid_input"}:k===pe?F(v,M.site,{signal:z}):G.values.name.test(M.name)?B(v,M.name,z):{kind:"invalid_input"}}}}var Qt=e=>(t,n,{signal:r}={})=>e.run(pe,t,{site:n},{signal:r});import{DatabaseSync as Zr}from"node:sqlite";function Fe(e,t=""){return{async sites(n){return(await e("SELECT id FROM sites WHERE tenant = ? ORDER BY id",[n])).map(r=>r.id)},async lookup(n){let r=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(r.length!==1)return null;let i=r[0];if(!["tenant","principal","expires_at","revoked_at"].every(p=>Object.hasOwn(i,p)))throw new Error("Invalid token row");let o=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[i.tenant,i.principal]);return{tenant:i.tenant,principal:i.principal,expiresAt:i.expires_at,revokedAt:i.revoked_at,grants:o}}}}var me=Object.freeze({any:"any",testChange:"test-change"}),te=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function tn(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new te("unavailable",{cause:new Error("Invalid statement")});return e}var en=new WeakSet;function d(e,...t){let n=e[0],r=[];t.forEach((o,p)=>{if(o!==null&&typeof o=="object"){if(!en.has(o))throw new Error("Invalid SQL value");n+=o.sql,r.push(...o.params)}else n+="?",r.push(o);n+=e[p+1]});let i=Object.freeze({sql:n,params:Object.freeze(r)});return en.add(i),i}var $=d`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`;function nn(e){let t=new Zr(e);return t.exec("PRAGMA foreign_keys = ON"),{db:t,...Fe((n,r)=>t.prepare(n).all(...r)),close:()=>t.close()}}function Ne(e){e.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");function t(n){let{sql:r,params:i}=tn(n),o=e.prepare(r);return o.columns().length?{rows:o.all(...i).map(p=>({...p})),changes:0}:{rows:[],changes:Number(o.run(...i).changes)}}return{work:me.any,async atomic(n){if(!Array.isArray(n)||!n.length||e.isTransaction)throw new te("unavailable");let r=!1;try{e.exec("BEGIN IMMEDIATE");let i=n.map(t);return r=!0,e.exec("COMMIT"),i}catch(i){let o=e.isTransaction;try{o&&e.exec("ROLLBACK")}catch{throw new te("unknown",{cause:i})}throw new te(r&&!o?"unknown":"unavailable",{cause:i})}},async read(n){try{return{rows:t(n).rows,changes:0}}catch(r){throw new te("unavailable",{cause:r})}}}}function Pe(e,t,{limit:n=50,cursor:r=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let i=null;if(r!==null){if(typeof r!="string"||r.length>256||!/^[A-Za-z0-9_-]+$/.test(r))throw new Error("Invalid cursor");try{i=JSON.parse(atob(r.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(i)||i.length!==2||!Number.isSafeInteger(i[0])||typeof i[1]!="string"||!/^[a-f0-9-]{36}$/.test(i[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(i?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...i?[i[0],i[0],i[1]]:[],n+1],page(o){let p=o.slice(0,n),g=p.at(-1);return{operations:p,nextCursor:o.length<=n?null:btoa(JSON.stringify([g.created,g.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function rn(e){let t=e.prepare("SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?");return{get(n,r,i){return t.get(n,r,i)??null},historyPage(n,r,i){let o=Pe(n,r,i);return o.page(e.prepare(o.sql).all(...o.params))}}}var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),Ue=Object.freeze([N.packagesWrite,N.testChange]),_e=Object.freeze([N.write,N.restore,N.remove,N.deleteData]),ve=JSON.stringify({command:"test-change"}),Yr=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData]]);function an(e){try{return Yr.get(JSON.parse(e)?.command)??null}catch{return null}}var Vr=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function Re(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Vr.has(e.error?.kind)?e.error.kind:"execution"}),t}async function $e(e,t,n,r){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let i=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),o=Array.from(new Uint8Array(i),p=>p.toString(16).padStart(2,"0")).join("");return await Qr(e,o,n,r)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function on(e,t,n,r){let i,o=await $e({async lookup(p){let g=await e.lookup(p);return i=g?.grants,Array.isArray(i)?{...g,grants:[...i,{site:null,action:"caller"}]}:g}},t,{tenant:n,site:null,action:"caller"},r);return o.allowed?{...o,grants:i}:o}async function Qr(e,t,{tenant:n,site:r,action:i},o){let p;try{p=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!p||p.revokedAt!==null||!Number.isFinite(p.expiresAt)||p.expiresAt<=(o??Date.now()))return{allowed:!1,kind:"unauthenticated"};let g=h=>typeof h=="string"&&h.length>0;return!g(p.tenant)||!g(p.principal)||!Array.isArray(p.grants)||p.grants.some(h=>!h||typeof h!="object"||!g(h.action)||!(h.site===null||g(h.site)))?{allowed:!1,kind:"store_unavailable"}:!g(n)||p.tenant!==n||!g(i)||!(r===null||g(r))||!p.grants.some(h=>h.action===i&&h.site===r)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:p.principal,tenant:p.tenant}}var ne=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),ei=5,ti=20,ni=60,ri=5,ii=15,sn=36e5,ai=10,oi=864e5,si=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),mn=Object.values(N),ci=[N.operationsRead,N.siteRead,N.preflight,N.approve],li=mn.filter(e=>!ci.includes(e)),di=["completed","refused","failed","partial"],ui={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:si,action:e=>mn.includes(e),writeAction:e=>li.includes(e),outcome:e=>di.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function A(e,t){for(let[n,r]of Object.entries(t))if(!ui[r](e?.[n]))throw new Error("Invalid store input: "+n)}function we(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return d`${$} + ${e}`}async function Ge(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function Et(e){return(await Ge(e)).slice(0,16).match(/.{4}/g).join("-")}var hn=e=>Ge(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),pi=(e,t)=>Ge(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),fi=Object.freeze({count:0,last:null,full:null});async function mi({count:e,last:t,full:n},r){return r.previous!==t?{reason:"previous"}:r.digest!==await hn(r)?{reason:"digest"}:{count:e+1,last:r.digest,full:await pi(n,r)}}var gt=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),gn=e=>d([`(${e.map(t=>`'${t}'`).join(", ")})`]),Xe=d`(SELECT event FROM audit WHERE event IN ${gn(Object.keys(gt))} ORDER BY seq DESC LIMIT 1)`,cn=d`COALESCE(${Xe}, 'none') NOT IN ${gn(Object.keys(gt).filter(e=>gt[e]))}`,ln=d`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,dn=e=>({optional:d`UPDATE tokens SET revoked_at = ${$} WHERE revoked_at IS NULL AND ${e}`}),qe=e=>d`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,ae=()=>crypto.randomUUID(),ie=(...e)=>e.reduce((t,n)=>d`${t} AND ${n}`),Oe=({token:e,tenant:t,principal:n,site:r,action:i})=>d`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${$} AND g.site = ${r} AND g.action = ${i})`,un=e=>d`(SELECT principal FROM tokens WHERE digest = ${e})`,ht=Oe({token:d`o.requester_token`,tenant:d`o.tenant`,principal:d`o.principal`,site:d`o.site`,action:d`o.required_action`}),hi=d`(${Ue[0]}, ${Ue[1]})`,pn=d`o.required_action IN (${_e[0]}, ${_e[1]},
  ${_e[2]}, ${_e[3]})`,gi=d`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Be=d`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${hi}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,ze=d`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${$}`,fn=d`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function En(e,{storeId:t,generation:n}){let r=await Je(e,{storeId:t,generation:n}).writers.get();return r?.store_id===t&&r.generation===n}function Ei(e,{storeId:t,generation:n}){A({storeId:t,generation:n},{storeId:"id",generation:"positive"});let r=d`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:i}=e,o=(c,s)=>i===me.any||i===me.testChange&&c===N.testChange&&s===ve,p=i===me.any?d`1 = 1`:i===me.testChange?d`o.required_action = ${N.testChange} AND o.request = ${ve}`:d`1 = 0`,g=async c=>(await e.read(c)).rows,h=async c=>(await g(c))[0]??null;async function b({claimId:c,event:s,tenant:a=null,site:l=null,subject:f,actor:E},w,T,O){A({claimId:c},{claimId:"uuid"}),typeof E=="string"?(A({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let P=await hn({claim_id:c,event:s,tenant:a,site:l,subject:f,actor:E}),J=d`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${c})`,X=[d`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${c}, ${a}, ${l}, ${s}, ${f}, ${E}, ${$}, ${P},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${O} AND ${w}`,d`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${J}`];for(let K of T(J,c)){if(K.optional){X.push(K.optional);continue}X.push(K,d`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${J}`)}let se;try{se=await e.atomic(X)}catch(K){if(!(K instanceof te)||K.kind!=="unavailable")return{kind:"unknown",claimId:c};try{return{kind:(await h(d`SELECT digest FROM audit WHERE claim_id = ${c}`))?.digest===P?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:c}}}let Q=Array.isArray(se)&&se.length===X.length?se[0]?.changes:null;return Q===1?{kind:"won",claimId:c}:Q===0?{kind:"refused"}:{kind:"unknown",claimId:c}}async function u(c,s,a,l=r){let f=await b(c,s,a,l);return f.kind==="stored"?{kind:"unknown",claimId:c.claimId}:f}let m={tenant:"id",site:"id"},y=(c,s,a,l)=>d`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${a} AND o.tenant = ${c} AND o.site = ${s} AND ${l})`,S={add({claimId:c,actor:s,tenant:a}){return A({actor:s,tenant:a},{actor:"id",tenant:"id"}),u({claimId:c,event:"tenant.add",tenant:a,subject:a,actor:s},d`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${a})`,l=>[d`INSERT INTO tenants (id) SELECT ${a} WHERE ${l}`])},list:()=>g(d`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${$}) AS tokens
      FROM tenants t ORDER BY t.id`)},R=c=>d`EXISTS (SELECT 1 FROM tenants WHERE id = ${c})`,D={add({claimId:c,actor:s,tenant:a,principal:l}){return A({actor:s,tenant:a,principal:l},{actor:"id",tenant:"id",principal:"id"}),u({claimId:c,event:"principal.add",tenant:a,subject:l,actor:s},d`${R(a)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${a} AND id = ${l})`,f=>[d`INSERT INTO principals (tenant, id) SELECT ${a}, ${l} WHERE ${f}`])}},j={add({claimId:c,actor:s,tenant:a,site:l}){return A({actor:s,tenant:a,site:l},{actor:"id",...m}),u({claimId:c,event:"site.add",tenant:a,site:l,subject:l,actor:s},d`${R(a)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${a} AND id = ${l})`,f=>[d`INSERT INTO sites (tenant, id) SELECT ${a}, ${l} WHERE ${f}`])},list:c=>g(d`SELECT tenant, id FROM sites WHERE tenant = ${c} ORDER BY id`)},L={issue({claimId:c,actor:s,tenant:a,principal:l,digest:f,ttl:E}){A({actor:s,tenant:a,principal:l,digest:f},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let w=we(E,ne.token);return u({claimId:c,event:"token.issue",tenant:a,subject:f,actor:s},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${a} AND id = ${l})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${f})`,T=>[d`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${f}, ${a}, ${l}, ${w} WHERE ${T}`])},revoke({claimId:c,actor:s,tenant:a,digest:l}){return A({actor:s,tenant:a,digest:l},{actor:"id",tenant:"id",digest:"digest"}),u({claimId:c,event:"token.revoke",tenant:a,subject:l,actor:s},d`EXISTS (SELECT 1 FROM tokens WHERE digest = ${l} AND tenant = ${a} AND revoked_at IS NULL)`,f=>[d`UPDATE tokens SET revoked_at = ${$} WHERE digest = ${l} AND ${f}`])},list:c=>g(d`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${c} ORDER BY t.principal, t.digest`)};function H({actor:c,tenant:s,principal:a,site:l,action:f}){return A({actor:c,tenant:s,principal:a,action:f},{actor:"id",tenant:"id",principal:"id",action:"action"}),l!==null&&A({site:l},{site:"id"}),{subject:JSON.stringify([a,l,f]),match:d`tenant = ${s} AND principal = ${a} AND site IS ${l} AND action = ${f}`}}let x={list:(c,s)=>g(d`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${c} AND site IS ${s} ORDER BY principal, action`),add(c){let{claimId:s,actor:a,tenant:l,principal:f,site:E,action:w}=c,{subject:T,match:O}=H(c);return u({claimId:s,event:"grant.add",tenant:l,site:E,subject:T,actor:a},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${l} AND id = ${f})
          AND (${E} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${l} AND id = ${E}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${O})`,P=>[d`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${l}, ${f}, ${E}, ${w} WHERE ${P}`])},remove(c){let{claimId:s,actor:a,tenant:l,site:f}=c,{subject:E,match:w}=H(c);return u({claimId:s,event:"grant.remove",tenant:l,site:f,subject:E,actor:a},d`EXISTS (SELECT 1 FROM grants WHERE ${w})`,T=>[d`DELETE FROM grants WHERE ${w} AND ${T}`])}},I={get:(c,s)=>h(d`SELECT * FROM enrollments WHERE tenant = ${c} AND site = ${s}`),set({claimId:c,actor:s,tenant:a,site:l,adminOrigin:f,state:E,expectedRevision:w,resume:T=!1}){if(A({actor:s,tenant:a,site:l,adminOrigin:f,expectedRevision:w},{actor:"id",...m,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||T&&E!=="active")throw new Error("Invalid store input: state");return u({claimId:c,event:"enrollment."+(T?"resumed":E),tenant:a,site:l,subject:f,actor:s},ie(d`EXISTS (SELECT 1 FROM sites WHERE tenant = ${a} AND id = ${l})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${a} AND site = ${l}), 0) = ${w}`,...T?[d`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${a} AND site = ${l}
            AND state = 'suspended' AND admin_origin = ${f})`]:[]),O=>[d`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${a}, ${l}, ${f}, 1, ${E} WHERE ${O}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},C={get:(c,s)=>h(d`SELECT * FROM policies WHERE tenant = ${c} AND site = ${s}`),set({claimId:c,actor:s,tenant:a,site:l,selfConfirm:f,expectedRevision:E}){return A({actor:s,tenant:a,site:l,selfConfirm:f,expectedRevision:E},{actor:"id",...m,selfConfirm:"flag",expectedRevision:"count"}),u({claimId:c,event:"policy.set",tenant:a,site:l,subject:"self_confirm="+f,actor:s},d`EXISTS (SELECT 1 FROM sites WHERE tenant = ${a} AND id = ${l})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${a} AND site = ${l}), 0) = ${E}`,w=>[d`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${a}, ${l}, 1, ${Number(f)} WHERE ${w}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},U={get:(c,s,a)=>h(d`SELECT * FROM operations WHERE tenant = ${c} AND site = ${s} AND id = ${a}`),async historyPage(c,s,a){let l=Pe(c,s,a);return l.page(await g(l))},async submit({claimId:c,tenant:s,site:a,key:l,request:f,action:E,requesterDigest:w,ttl:T,changeId:O=null,enrollmentRevision:P=null,policyRevision:J=null}){A({tenant:s,site:a,key:l,request:f,action:E,requesterDigest:w},{...m,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let X=Ue.includes(E);if(an(f)!==(X?null:E))throw new Error("Invalid store input: action");if(X)A({changeId:O,enrollmentRevision:P,policyRevision:J},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(O!==null||P!==null||J!==null)throw new Error("Invalid store input: changeId");let se=we(T,ne.operation);if(!o(E,f))return{kind:"unsupported"};let Q=await Ge(JSON.stringify([a,f])),K=un(w),de=Oe({token:w,tenant:s,principal:K,site:a,action:E}),nt=[de,d`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND principal = ${K} AND key = ${l})`];X&&nt.push(d`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND site = ${a} AND change_id = ${O})`,d`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${s} AND site = ${a}
            AND state = 'active' AND revision = ${P})`,d`EXISTS (SELECT 1 FROM policies WHERE tenant = ${s} AND site = ${a} AND revision = ${J})`);let Ot=d`tenant = ${s} AND state = 'queued' AND expires_at > ${$}`,Dt=d`tenant = ${s} AND created > ${$} - ${sn}`,xt=d`principal = ${K}`,It=d`expires_at - ${$}`,Ct=d`created + ${sn} - ${$}`,Lt=[[Ot,It,ti],[Dt,Ct,ni],[ie(Ot,xt),It,ri],[ie(Dt,xt),Ct,ii]],Sr=ie(...Lt.map(([ee,,Me])=>d`(SELECT count(*) FROM operations WHERE ${ee}) < ${Me}`)),[Ar,Tr,Nr,_r]=Lt.map(([ee,Me,He])=>d`coalesce((SELECT ${Me} FROM operations WHERE ${ee} ORDER BY 1 DESC LIMIT 1 OFFSET ${He-1}), 0)`);await U.completeLeftTest({tenant:s,site:a});let ke=await b({claimId:c,event:"operation.submit",tenant:s,site:a,subject:c,actor:{kind:"token",name:w}},ie(...nt,Sr),ee=>[d`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${c}, ${s}, ${K}, ${a}, ${l}, ${Q}, 'queued', ${$}, ${$},
          ${f}, ${E}, ${w}, ${se}, ${O}, ${P}, ${J}
        WHERE ${ee}`],r);if(!["refused","stored"].includes(ke.kind))return ke;let rt=ke.kind==="stored"?{kind:"unknown",claimId:c}:ke;try{let ee=await h(d`SELECT * FROM operations WHERE tenant = ${s} AND principal = ${K}
          AND key = ${l} AND ${de}`);if(!ee){let He=ke.kind==="refused"&&await h(d`SELECT max(${Ar}, ${Tr}, ${Nr}, ${_r}) AS wait WHERE ${ie(...nt)}`);return He?.wait>0?{kind:"limited",retryAfter:He.wait}:rt}return ee.digest===Q&&ee.required_action===E&&ee.requester_token===w&&ee.change_id===O?{kind:"existing",operation:ee}:{kind:"conflict"}}catch{return rt===ke?{kind:"unavailable"}:rt}},cancel({claimId:c,tenant:s,site:a,operationId:l,requesterDigest:f}){A({tenant:s,site:a,operationId:l,requesterDigest:f},{...m,operationId:"uuid",requesterDigest:"digest"});let E=Oe({token:f,tenant:s,principal:d`o.principal`,site:a,action:d`o.required_action`});return u({claimId:c,event:"operation.cancel",tenant:s,site:a,subject:l,actor:{kind:"token",name:f}},y(s,a,l,d`o.state = 'queued' AND ${E}`),w=>[d`UPDATE operations SET state = 'cancelled', updated = ${$} WHERE id = ${l} AND ${w}`])},expire({claimId:c,actor:s,tenant:a,site:l,operationId:f}){return A({actor:s,tenant:a,site:l,operationId:f},{actor:"id",...m,operationId:"uuid"}),u({claimId:c,event:"operation.expire",tenant:a,site:l,subject:f,actor:s},y(a,l,f,d`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${$})`),E=>[d`UPDATE operations SET state = 'expired', updated = ${$} WHERE id = ${f} AND ${E}`])},claim({claimId:c,tenant:s,site:a,operationId:l,approvalId:f,configRevision:E}){A({tenant:s,site:a,operationId:l,approvalId:f,configRevision:E},{...m,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let w=Oe({token:d`a.approver_token`,tenant:d`a.tenant`,principal:d`a.approver`,site:d`a.site`,action:N.approve});return u({claimId:c,event:"operation.claim",tenant:s,site:a,subject:l,actor:{kind:"approval",name:f}},y(s,a,l,ie(p,pn,ze,ht,Be,fn,d`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${f} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${$}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${w})`)),T=>[d`UPDATE approvals SET consumed_at = ${$}, consumed_claim = ${c}
          WHERE id = ${f} AND consumed_at IS NULL AND ${T}`,d`UPDATE operations SET state = 'running', run_claim = ${c}, updated = ${$}
          WHERE id = ${l} AND state = 'queued' AND ${T}`])},finish({claimId:c,actor:s,tenant:a,site:l,operationId:f,runClaimId:E,state:w,result:T}){return A({actor:s,tenant:a,site:l,operationId:f,runClaimId:E},{actor:"id",...m,operationId:"uuid",runClaimId:"uuid"}),w!=="unknown"&&A({state:w},{state:"outcome"}),u({claimId:c,event:"operation."+w,tenant:a,site:l,subject:f,actor:s},y(a,l,f,d`o.state = 'running' AND o.run_claim = ${E}`),O=>[d`UPDATE operations SET state = ${w}, result = ${JSON.stringify(Re(T))}, updated = ${$}
          WHERE id = ${f} AND state = 'running' AND ${O}`])},completeTest({claimId:c,tenant:s,site:a,operationId:l,runClaimId:f}){return A({tenant:s,site:a,operationId:l,runClaimId:f},{...m,operationId:"uuid",runClaimId:"uuid"}),u({claimId:c,event:"operation.completed",tenant:s,site:a,subject:l,actor:{kind:"service",name:"test-change"}},y(s,a,l,d`o.state = 'running' AND o.run_claim = ${f}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[d`UPDATE operations SET state = 'completed', result = ${JSON.stringify(Re({code:0,ok:!0}))},
        updated = ${$} WHERE id = ${l} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:c,site:s}){A({tenant:c,site:s},m);try{let a=await h(d`SELECT id, run_claim FROM operations WHERE tenant = ${c} AND site = ${s}
          AND state = 'running' AND required_action = ${N.testChange}`);return a?await U.completeTest({claimId:ae(),tenant:c,site:s,operationId:a.id,runClaimId:a.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:c,actor:s,tenant:a,site:l,operationId:f}){return A({actor:s,tenant:a,site:l,operationId:f},{actor:"id",...m,operationId:"uuid"}),u({claimId:c,event:"operation.recover",tenant:a,site:l,subject:f,actor:s},y(a,l,f,d`o.state = 'running'`),E=>[d`UPDATE operations SET state = 'unknown', updated = ${$}
          WHERE id = ${f} AND state = 'running' AND ${E}`])},settle({claimId:c,actor:s,tenant:a,site:l,operationId:f,state:E}){return A({actor:s,tenant:a,site:l,operationId:f,state:E},{actor:"id",...m,operationId:"uuid",state:"outcome"}),u({claimId:c,event:"operation.settle",tenant:a,site:l,subject:f,actor:s},y(a,l,f,d`o.state = 'unknown'`),w=>[d`UPDATE operations SET state = ${E}, updated = ${$}
          WHERE id = ${f} AND state = 'unknown' AND ${w}`])}},W={issue({claimId:c,tenant:s,site:a,operationId:l,approverDigest:f,configRevision:E,ttl:w}){A({tenant:s,site:a,operationId:l,approverDigest:f,configRevision:E},{...m,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let T=we(w,ne.approval),O=un(f);return u({claimId:c,event:"approval.issue",tenant:s,site:a,subject:l,actor:{kind:"token",name:f}},y(s,a,l,ie(p,ze,pn,ht,Be,Oe({token:f,tenant:s,principal:O,site:a,action:N.approve}),d`${O} <> o.principal`)),P=>[d`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${c}, ${O}, o.principal, o.tenant, o.site, o.id, ${T},
            o.digest, ${E}, o.required_action, o.requester_token, ${f}
          FROM operations o WHERE o.id = ${l} AND ${P}`])}},F=(c,s,a)=>d`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${c} AND e.site = ${s} AND e.state = 'active' AND e.revision = ${a})`,B=(c,s,a)=>d`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${a} AND l.tenant = ${c} AND l.site = ${s} AND l.used_claim IS NULL
      AND l.expires_at > ${$} AND ${F(c,s,d`l.enrollment_revision`)})`,k=(c,s,a)=>d`UPDATE challenges SET used_claim = ${s}
    WHERE digest = ${c} AND used_claim IS NULL AND ${a}`;function v(c,s){let{claimId:a,tenant:l,site:f,operationId:E,challengeDigest:w,credentialId:T,signCount:O,backupState:P}=s;A({tenant:l,site:f,operationId:E,challengeDigest:w,credentialId:T,signCount:O,backupState:P},{...m,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let J=c==="confirm",X=d`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${T} AND k.enabled = 1
      AND (${O} > k.sign_count OR (${O} = 0 AND k.sign_count = 0)))`,se=d`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${w}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${c} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${$})`,Q=[ze,Be,X,se],K=d`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${T} AND g.action = o.required_action)`;return J&&Q.push(p,gi,K,ht,fn),u({claimId:a,event:"operation."+c,tenant:l,site:f,subject:E,actor:{kind:"passkey",name:T}},y(l,f,E,ie(...Q)),de=>[k(w,a,de),d`UPDATE passkeys SET sign_count = ${O}, backup_state = ${Number(P)}
        WHERE tenant = ${l} AND site = ${f} AND credential_id = ${T} AND ${de}`,J?d`UPDATE operations SET state = 'running', run_claim = ${a}, updated = ${$}
          WHERE id = ${E} AND state = 'queued' AND ${de}`:d`UPDATE operations SET state = 'refused', updated = ${$}
          WHERE id = ${E} AND state = 'queued' AND ${de}`])}let M=c=>d`${c} AND used_claim IS NULL AND expires_at > ${$}`,z=c=>d`(SELECT count(*) FROM challenges WHERE ${M(c)}) < ${ei}`,G=c=>({optional:d`DELETE FROM challenges WHERE ${c} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${$} ORDER BY expires_at LIMIT ${ai})`}),V={issue({claimId:c,actor:s,tenant:a,site:l,purpose:f,digest:E,ttl:w,operationId:T=null,linkDigest:O=null}){A({actor:s,tenant:a,site:l,digest:E},{actor:"id",...m,digest:"digest"});let P=we(w,ne.challenge),J={claimId:c,event:"challenge."+f,tenant:a,site:l,subject:E,actor:{kind:"page",name:s}};if(f==="register"&&T===null)return A({linkDigest:O},{linkDigest:"digest"}),u(J,d`${B(a,l,O)} AND ${z(d`link_digest = ${O}`)}`,X=>[G(X),d`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${f}, l.digest, l.enrollment_revision, ${P}
            FROM registration_links l WHERE l.digest = ${O} AND ${X}`]);if(!["confirm","refuse"].includes(f)||O!==null)throw new Error("Invalid store input: purpose");return A({operationId:T},{operationId:"uuid"}),u(J,y(a,l,T,ie(ze,Be,d`o.enrollment_revision IS NOT NULL`,z(d`operation_id = ${T}`))),X=>[G(X),d`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${f}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${P}
          FROM operations o WHERE o.id = ${T} AND ${X}`])},async retryAfter(c,s,{operationId:a=null,linkDigest:l=null}){if(A({tenant:c,site:s},m),a===null==(l===null))throw new Error("Invalid store input: operationId or linkDigest");a===null?A({linkDigest:l},{linkDigest:"digest"}):A({operationId:a},{operationId:"uuid"});let f=a===null?d`link_digest = ${l}`:d`operation_id = ${a}`;return(await h(d`SELECT min(expires_at) - ${$} AS wait FROM challenges
        WHERE tenant = ${c} AND site = ${s} AND ${M(f)} AND NOT ${z(f)}`)).wait},async startedWith({tenant:c,site:s,operationId:a,challengeDigest:l,credentialId:f}){return A({tenant:c,site:s,operationId:a,challengeDigest:l,credentialId:f},{...m,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await h(d`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${a} AND o.tenant = ${c} AND o.site = ${s}
          AND c.digest = ${l}
          AND a.actor = ${"passkey:"+f}`)!=null},confirm:c=>v("confirm",c),refuse:c=>v("refuse",c)},oe=(c,s,a,l)=>d`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${a} AND r.tenant = ${c} AND r.site = ${s} AND r.state = 'pending' AND ${l})`,Ie={get:(c,s,a)=>h(d`SELECT * FROM passkeys WHERE tenant = ${c}
      AND site = ${s} AND credential_id = ${a}`),list:(c,s)=>g(d`SELECT * FROM passkeys WHERE tenant = ${c} AND site = ${s} ORDER BY created, credential_id`),pending:(c,s)=>g(d`SELECT * FROM pending_registrations WHERE tenant = ${c} AND site = ${s}
      AND state = 'pending' AND expires_at > ${$} ORDER BY expires_at, id`),issueLink({claimId:c,actor:s,tenant:a,site:l,principal:f,digest:E,ttl:w}){A({actor:s,tenant:a,site:l,principal:f,digest:E},{actor:"id",...m,principal:"id",digest:"digest"});let T=we(w,ne.link);return u({claimId:c,event:"passkey.link",tenant:a,site:l,subject:E,actor:s},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${a} AND id = ${f})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${a} AND site = ${l} AND state = 'active')`,O=>[d`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${f}, e.revision, ${T}
          FROM enrollments e WHERE e.tenant = ${a} AND e.site = ${l} AND ${O}`])},async register({claimId:c,tenant:s,site:a,linkDigest:l,challengeDigest:f,credentialId:E,publicKey:w,signCount:T,backupEligible:O,backupState:P,ttl:J}){A({tenant:s,site:a,linkDigest:l,challengeDigest:f,credentialId:E,publicKey:w,signCount:T,backupEligible:O,backupState:P},{...m,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let X=we(J,ne.registration),se=await Et(w);return u({claimId:c,event:"passkey.register",tenant:s,site:a,subject:c,actor:{kind:"link",name:l}},ie(B(s,a,l),d`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${f}
        AND c.purpose = 'register' AND c.link_digest = ${l} AND c.tenant = ${s} AND c.site = ${a}
        AND c.used_claim IS NULL AND c.expires_at > ${$})`),Q=>[k(f,c,Q),d`UPDATE registration_links SET used_claim = ${c}
          WHERE digest = ${l} AND used_claim IS NULL AND ${Q}`,d`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${c}, l.digest, l.tenant, l.site, l.principal, ${E}, ${w}, ${se},
            ${T}, ${Number(O)}, ${Number(P)}, l.enrollment_revision, ${X}, 'pending'
          FROM registration_links l WHERE l.digest = ${l} AND ${Q}`])},accept({claimId:c,actor:s,tenant:a,site:l,pendingId:f,code:E}){return A({actor:s,tenant:a,site:l,pendingId:f,code:E},{actor:"id",...m,pendingId:"uuid",code:"id"}),u({claimId:c,event:"passkey.accept",tenant:a,site:l,subject:f,actor:s},oe(a,l,f,d`r.short_code = ${E} AND r.expires_at > ${$}
          AND ${F(a,l,d`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),w=>[d`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${f} AND state = 'pending' AND ${w}`,d`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${$}
            FROM pending_registrations r WHERE r.id = ${f} AND ${w}`])},refuse({claimId:c,actor:s,tenant:a,site:l,pendingId:f}){return A({actor:s,tenant:a,site:l,pendingId:f},{actor:"id",...m,pendingId:"uuid"}),u({claimId:c,event:"passkey.refuse",tenant:a,site:l,subject:f,actor:s},oe(a,l,f,d`1 = 1`),E=>[d`UPDATE pending_registrations SET state = 'refused' WHERE id = ${f} AND ${E}`])},disable({claimId:c,actor:s,tenant:a,site:l,credentialId:f}){A({actor:s,tenant:a,site:l,credentialId:f},{actor:"id",...m,credentialId:"blob"});let E=d`tenant = ${a} AND site = ${l} AND credential_id = ${f}`;return u({claimId:c,event:"passkey.disable",tenant:a,site:l,subject:f,actor:s},d`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,w=>[d`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${w}`])},enable({claimId:c,actor:s,tenant:a,site:l,credentialId:f,host:E}){A({actor:s,tenant:a,site:l,credentialId:f,host:E},{actor:"id",...m,credentialId:"blob",host:"host"});let w=d`k.tenant = ${a} AND k.site = ${l} AND k.credential_id = ${f}`,T=d`json_extract(r.subject, '$[2]')`;return u({claimId:c,event:"passkey.enable",tenant:a,site:l,subject:f,actor:s},d`EXISTS (SELECT 1 FROM passkeys k WHERE ${w} AND k.enabled = 0
          AND (SELECT ${T} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${E}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${T} <> ${E}
            AND r.at > k.created - ${oi})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,O=>[d`UPDATE passkeys AS k SET enabled = 1 WHERE ${w} AND ${O}`])}},Ce=c=>d`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${c})`,Ae=(c,s)=>d`UPDATE writer_authority SET generation = ${n+1}, phase = ${c}
    WHERE singleton = 1 AND ${s}`,Le=(c,s)=>{if(A({other:c,snapshot:s},{other:"id",snapshot:"digest"}),c===t)throw new Error("Invalid store input: other");return JSON.stringify([c,s])},yr={get:()=>h(d`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:c,actor:s}){return A({actor:s},{actor:"id"}),u({claimId:c,event:"writer.initialize",subject:t+"/1",actor:s},d`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,a=>[d`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${a}`],d`1 = 1`)},advance({claimId:c,actor:s,phase:a,idle:l=!1}){if(A({actor:s,idle:l},{actor:"id",idle:"flag"}),!["active","paused"].includes(a))throw new Error("Invalid store input: phase");return u({claimId:c,event:"writer."+a,subject:t+"/"+(n+1),actor:s},d`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${cn} AND (${+!l} = 1 OR ${ln})`,f=>[Ae(a,f)],d`1 = 1`)}},br={retire({claimId:c,actor:s,destination:a,snapshot:l,last:f}){return A({actor:s,last:f},{actor:"id",last:"digest"}),u({claimId:c,event:"writer.moved",subject:Le(a,l),actor:s},d`${cn} AND ${ln} AND ${qe(f)}`,E=>[Ae("paused",E),dn(E)],Ce("paused"))},open({claimId:c,actor:s,source:a,snapshot:l,last:f}){return A({actor:s,last:f},{actor:"id",last:"digest"}),u({claimId:c,event:"writer.open",subject:Le(a,l),actor:s},d`${Xe} = 'store.restore' AND ${qe(f)}`,E=>[Ae("active",E)],Ce("paused"))},abandon({claimId:c,actor:s,source:a,snapshot:l,last:f,phase:E}){return A({actor:s,last:f},{actor:"id",last:"digest"}),u({claimId:c,event:"writer.abandoned",subject:Le(a,l),actor:s},d`${Xe} IN ('store.restore', 'writer.open') AND ${qe(f)}`,w=>[Ae("paused",w),dn(w)],Ce(E))},reclaim({claimId:c,actor:s,destination:a,snapshot:l,last:f}){return A({actor:s,last:f},{actor:"id",last:"digest"}),u({claimId:c,event:"writer.reclaimed",subject:Le(a,l),actor:s},d`${Xe} = 'writer.moved' AND ${qe(f)}`,E=>[Ae("active",E)],Ce("paused"))}};async function kr(c){A({claimId:c},{claimId:"uuid"});try{let s=await h(d`SELECT event, subject FROM audit WHERE claim_id = ${c}`);return s?{kind:"won",claimId:c,event:s.event,subject:s.subject}:{kind:"unknown",claimId:c}}catch{return{kind:"unknown",claimId:c}}}let wr={list:c=>g(d`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${c} ORDER BY a.seq`),async verify({pageSize:c=500,count:s=null}={}){A({pageSize:c},{pageSize:"positive"}),s!==null&&A({count:s},{count:"positive"});let a=fi,l=0;for(;;){let f=s===null?c:Math.min(c,s-a.count),E=await g(d`SELECT * FROM audit WHERE seq > ${l} ORDER BY seq LIMIT ${f}`);for(let w of E){let T=await mi(a,w);if(T.reason)return{ok:!1,seq:w.seq,claimId:w.claim_id,reason:T.reason};a=T,l=w.seq}if(a.count===s)return{ok:!0,...a};if(E.length<f)return s!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...a}}}};return{steps:br,store:{auth:Fe((c,s)=>g({sql:c,params:s})," AND expires_at > "+$.sql),tenants:S,principals:D,sites:j,tokens:L,grants:x,enrollments:I,policies:C,operations:U,approvals:W,challenges:V,passkeys:Ie,writers:yr,audit:wr,resolve:kr}}}var Je=(e,t)=>Ei(e,t).store;var De=Object.freeze([ve]),he=1024,yi=36e5,re=(e,t)=>[e,{error:{kind:t}}];async function yt(e){let t=e.body?.getReader(),n=new Uint8Array(he),r=0;for(;t;){let{done:i,value:o}=await t.read();if(i)break;if(r+o.length>he)return t.cancel().catch(()=>{}),null;n.set(o,r),r+=o.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,r))}async function yn(e,t){if(new URL(e.url).search)return re(400,"invalid_query");let n;try{n=await yt(e)}catch{return re(400,"invalid_request")}return n===null?re(413,"too_large"):t.includes(n)?null:re(400,"invalid_request")}async function bi(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),r=>r.toString(16).padStart(2,"0")).join("")}async function bn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var bt=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function kn(e,{tenant:t,site:n,caller:r,request:i}){if(i.headers.get("content-type")!=="application/json")return re(415,"unsupported_media_type");let o=await yn(i,De);if(o)return o;let p=i.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(p))return re(400,"invalid_idempotency_key");let g=await e.enrollments.get(t,n),h=await e.policies.get(t,n),b=await bn(e,e.operations.submit({claimId:ae(),tenant:t,site:n,key:p,request:De[0],action:N.testChange,requesterDigest:r.digest,ttl:yi,changeId:await bi(r.principal,p),enrollmentRevision:g?.revision??1,policyRevision:h?.revision??1}));if(b.kind==="won")return[201,{operationId:b.claimId,state:"queued"}];if(b.kind==="existing")return[200,{operationId:b.operation.id,state:b.operation.state}];if(b.kind==="limited")return[...re(429,"limited"),{"retry-after":String(Math.ceil(b.retryAfter/1e3))}];let u={conflict:409,refused:409,unsupported:409}[b.kind];return u?re(u,b.kind):re(503,"store_unavailable")}async function wn(e,{tenant:t,site:n,id:r,caller:i,request:o}){let p=await yn(o,[""]);if(p)return p;let g=await e.operations.get(t,n,r);if(!bt(g,i))return re(404,"not_found");let h=[200,{operationId:r,state:"cancelled"}];if(g.state==="cancelled")return h;let{kind:b}=await bn(e,e.operations.cancel({claimId:ae(),tenant:t,site:n,operationId:r,requesterDigest:i.digest}));return b==="won"?h:b==="refused"?re(409,"refused"):re(503,"store_unavailable")}var ki=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,wi={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},Si=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function _n(e){let t=ki.exec(new URL(e.url).pathname);if(!(!t||e.method!==wi[t[2]]))return{tenant:t[1],name:t[2]}}var Sn=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],kt=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],Z=(e,t)=>[e,{error:{kind:t}}],vn=(e,t)=>{let n=e.filter(r=>r.action===t);return{tenantWide:n.some(r=>r.site===null),sites:[...new Set(n.map(r=>r.site).filter(r=>r!==null))].sort()}};function Ai(e,t,{auth:n,siteStatus:r,writeStore:i,preflight:o}){let p={[N.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!r,"site"]],[N.preflight]:[["site.add.preflight",!!o?.available(t),"tenant"]],[N.operationsRead]:[["operations.read",!0,"site"]],[N.testChange]:[["operations.test_change",!!i,"site"]]},g=[];for(let h of[...new Set(e.map(b=>b.action))].sort()){let b=vn(e,h);for(let[u,m,y]of p[h]??[[h,!1]]){let S=m?y==="tenant"&&!b.tenantWide?"tenant_grant_needed":y==="site"&&!b.sites.length?"site_grant_needed":void 0:"not_served";g.push({capability:u,action:h,...b,support:S?"unavailable":"available",...S&&{reason:S}})}}return{capabilities:g}}async function Ti(e,t,n){if(new URL(e.url).search)return Z(400,"invalid_query");if(!n?.available(t))return Z(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return Z(415,"unsupported_media_type");let r,i;try{r=await yt(e)}catch{return Z(400,"invalid_input")}if(r===null)return[413,{error:{kind:"too_large",limit:he}}];if(!Si.test(r))return Z(400,"invalid_input");try{i=JSON.parse(r)}catch{return Z(400,"invalid_input")}let o=await n.run(t,{name:i.name},{signal:e.signal});return o.kind==="preflight"?[200,{kind:"preflight",...o.result}]:o.kind==="invalid_input"?Z(400,"invalid_input"):o.kind==="limited"?Z(429,"limited"):Z(503,o.kind==="busy"?"busy":"unavailable")}async function Rn(e,t,n){let{auth:r,preflight:i,ready:o}=n,{tenant:p,name:g}=e;try{await o()}catch{return Z(503,"store_unavailable")}if(g==="preflights/site-add"){let u=await $e(r,Sn(t),{tenant:p,site:null,action:N.preflight});if(!u.allowed)return kt(u);try{return await Ti(t,p,i)}catch{return Z(503,"unavailable")}}let h=await on(r,Sn(t),p);if(!h.allowed)return kt(h);let b=vn(h.grants,N.siteRead);if(g==="sites"&&!b.tenantWide&&!b.sites.length)return kt({kind:"forbidden"});if(new URL(t.url).search||t.body)return Z(400,"invalid_query");if(g==="capabilities")return[200,Ai(h.grants,p,n)];if(typeof r.sites!="function")return Z(501,"capability_unavailable");try{return[200,{sites:(await r.sites(p)).filter(m=>b.tenantWide||b.sites.includes(m)).map(m=>({siteId:m}))}]}catch{return Z(503,"store_unavailable")}}var xe={type:"string"},wt=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),An=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),Tn={403:{description:"Refused"},503:{description:"Store unavailable"}},Nn={name:"tenant",in:"path",required:!0,schema:xe};function $n(e){let t="/api/v1/tenants/{tenant}/",n=(i,o)=>({get:{operationId:i,parameters:[Nn],security:[{bearer:[]}],responses:{200:An("Success",o),400:{description:"Unexpected query or request body"},...Tn}}}),r={[t+"capabilities"]:n("listCapabilities",wt({capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:xe,action:xe,tenantWide:{type:"boolean"},sites:{type:"array",items:xe},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}})),[t+"sites"]:n("listSites",wt({sites:{type:"array",items:wt({siteId:xe})}}))};return e&&(r[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[Nn],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:An("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...Tn,413:{description:"Body above "+he+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),r}var On=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Dn=String.raw`export const TEXT_LIMIT = 200;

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
`,xn=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,In=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var Cn="([A-Za-z0-9_-]{1,256})";var Ln=new RegExp("^/passkeys/register/"+Cn+"/"+Cn+"$");async function Mn(e,{tenant:t,site:n,operationId:r}){try{let i=await e.operations.get(t,n,r);if(i?.required_action!==N.testChange)return{kind:"refused"};if(i.state==="completed")return{kind:"completed"};if(i.state!=="running")return{kind:"refused"};let{kind:o}=await e.operations.completeTest({claimId:ae(),tenant:t,site:n,operationId:r,runClaimId:i.run_claim});return o==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,r)).state==="completed"?"completed":o}}catch{return{kind:"unavailable"}}}var fe=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},_=(e,t)=>{if(!e)throw new fe(t)};function Ee(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function ge(e){_(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return _(Ee(t)===e,"malformed"),t}var jn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),At=(e,t)=>e.length===t.length&&e.every((n,r)=>n===t[r]);function Ke(e,t,n){_(n<8&&t<e.length,"malformed");let r=e[t]>>5,i=e[t]&31,o=t+1,p=i;if(r===7)return _(i>=20&&i<=22,"malformed"),[[!1,!0,null][i-20],o];if(i>=24){_(i<=26,"malformed");let b=1<<i-24;_(o+b<=e.length,"malformed"),p=0;for(let u of e.subarray(o,o+b))p=p*256+u;_(p>=[24,256,65536][i-24],"malformed"),o+=b}if(r===0)return[p,o];if(r===1)return[-1-p,o];if(r===2||r===3){_(p<=e.length-o,"malformed");let b=e.subarray(o,o+p);return[r===2?b:Fn(b),o+p]}_(r!==6,"malformed");let g=()=>{let[b,u]=Ke(e,o,n+1);return o=u,b};if(r===4){let b=[];for(let u=0;u<p;u++)b.push(g());return[b,o]}let h=new Map;for(let b=0;b<p;b++){let u=g();_(["string","number"].includes(typeof u)&&!h.has(u),"malformed"),h.set(u,g())}return[h,o]}function Wn(e){let[t,n]=Ke(e,0,0);return _(n===e.length,"malformed"),t}function Fn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new fe("malformed")}}function Pn(e,{type:t,challenge:n,origin:r}){let i=Fn(e),o;try{o=JSON.parse(i)}catch{throw new fe("malformed")}_(o!==null&&typeof o=="object"&&!Array.isArray(o)&&JSON.stringify(o)===i.replaceAll("\\/","/"),"malformed"),_(o.type===t,"type"),_(typeof n=="string"&&n.length>0&&o.challenge===n,"challenge"),_(typeof r=="string"&&o.origin===r,"origin"),_((o.crossOrigin===void 0||o.crossOrigin===!1)&&o.topOrigin===void 0,"cross_origin")}async function Un(e,t,n){_(e.length>=37,"malformed"),_(typeof t=="string"&&t.length>0&&At(e.subarray(0,32),await jn(new TextEncoder().encode(t))),"rp_id");let r=e[32];_(r&1,"user_presence"),_(r&4,"user_verification");let i=!!(r&8),o=!!(r&16);_(i||!o,"backup_flags");let p=new DataView(e.buffer,e.byteOffset).getUint32(33);_(!!(r&64)===n,"malformed");let g={signCount:p,backupEligible:i,backupState:o},h=37;if(n){_(e.length>=55,"malformed");let b=e[53]*256+e[54];h=55+b,_(b>=1&&b<=1023&&h<e.length,"credential_id"),g.credentialId=e.subarray(55,h);let[,u]=Ke(e,h,0);g.publicKey=e.subarray(h,u),h=u}if(r&128){let[b,u]=Ke(e,h,0);_(b instanceof Map,"malformed"),h=u}return _(h===e.length,"malformed"),g}var St=2n**256n-2n**224n+2n**192n+2n**96n-1n,Ni=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,Hn=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function _i(e,t){return e<St&&t<St&&(t*t-e*e*e+3n*e-Ni)%St===0n}async function qn(e){let t=Wn(e);_(t instanceof Map,"public_key");let n=(h,b)=>{let u=t.get(h);return _(u instanceof Uint8Array&&(b===void 0||u.length===b),"public_key"),u},r=t.get(3);_(r===-7||r===-257,"algorithm");let i,o,p,g;if(r===-7){_(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let h=n(-2,32),b=n(-3,32);_(_i(Hn(h),Hn(b)),"public_key"),i="raw",o=Uint8Array.from([4,...h,...b]),p={name:"ECDSA",namedCurve:"P-256"}}else{let h=n(-1),b=n(-2);g=h.length,_(t.size===4&&t.get(1)===3&&h.length>=256&&h.length<=512&&h[0]>=(h.length===256?128:1)&&h.at(-1)%2===1&&At(b,[1,0,1]),"public_key"),i="jwk",o={kty:"RSA",n:Ee(h),e:Ee(b)},p={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:r,signatureLength:g,key:await crypto.subtle.importKey(i,o,p,!1,["verify"])}}catch{throw new fe("public_key")}}function vi(e){let t=new Uint8Array(64);_(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let r of[32,64]){let i=e[n+1],o=e.subarray(n+2,n+2+i);_(e[n]===2&&i>=1&&i<=33&&o.length===i,"signature");let p=o[0]===0;_(o[0]<128&&(p?i>1&&o[1]>=128:i<=32),"signature");let g=p?o.subarray(1):o;t.set(g,r-g.length),n+=2+i}return _(n===e.length,"signature"),t}async function Ri(e,t,n){let{algorithm:r,signatureLength:i,key:o}=await qn(e),p;r===-7?p=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},o,vi(t),n):(_(t.length===i,"signature"),p=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",o,t,n)),_(p===!0,"signature")}async function Bn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:r,origin:i,rpId:o}){Pn(ge(t),{type:"webauthn.create",challenge:r,origin:i});let p=Wn(ge(n));_(p instanceof Map&&p.size===3&&typeof p.get("fmt")=="string"&&p.get("attStmt")instanceof Map&&p.get("authData")instanceof Uint8Array,"malformed");let g=await Un(p.get("authData"),o,!0);return _(At(g.credentialId,ge(e)),"credential_id"),await qn(g.publicKey),{credentialId:e,publicKey:Ee(g.publicKey),signCount:g.signCount,backupEligible:g.backupEligible,backupState:g.backupState}}async function zn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:r,challenge:i,origin:o,rpId:p,passkey:g}){_(typeof g?.credentialId=="string"&&e===g.credentialId,"credential_id");let h=ge(t),b=ge(n);Pn(h,{type:"webauthn.get",challenge:i,origin:o});let{signCount:u,backupEligible:m,backupState:y}=await Un(b,p,!1);_(m===g.backupEligible,"backup_flags");let S=new Uint8Array(b.length+32);return S.set(b),S.set(await jn(h),b.length),await Ri(ge(g.publicKey),ge(r),S),_(u>g.signCount||u===0&&g.signCount===0,"counter"),{signCount:u,backupState:y}}var $i=Object.freeze(["register","confirm","refuse"]),Oi=$i.slice(1),Tt=()=>Ee(crypto.getRandomValues(new Uint8Array(32))),Gn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ye=async e=>Array.from(await Gn(e),t=>t.toString(16).padStart(2,"0")).join(""),Ze=/^[A-Za-z0-9_-]{43}$/,Xn=/^[A-Za-z0-9_-]{1,256}$/,Di=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Nt(e,t,...n){return Ee(await Gn(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function xi(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var Qe=class extends Error{},Y=(e,t)=>{if(!e)throw new Qe(t)},Ye=e=>async t=>{try{return await e(t)}catch(n){return n instanceof Qe?{kind:"refused",reason:n.message}:n instanceof fe?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Jn({store:e,origin:t,rpId:n,accepts:r=[N.testChange]}){let i=new URL(t);if(i.origin!==t||i.hostname!==n||i.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function o(u){let m=await u;return m.kind==="unknown"&&(m=await e.resolve(m.claimId)),m.kind}async function p(u,m,y,S){let R=await o(u);if(R==="won")return null;if(R!=="refused")return{kind:R};let D=await e.challenges.retryAfter(m,y,S);return Y(D!==null,"store"),{kind:"limited",retryAfter:D}}async function g(u,m){Y(Xn.test(u)&&Xn.test(m),"input");let y=await e.enrollments.get(u,m);return Y(y?.state==="active","enrollment"),Y(xi(y.admin_origin,n),"admin_host"),y}async function h(u,m,y,S){Y(Oi.includes(S),"purpose"),Y(Di.test(y),"input");let R=await e.operations.get(u,m,y);return Y(R&&r.includes(R.required_action),"operation"),R}let b=(u,m,y)=>Nt(u,m,y.tenant,y.site,y.id,y.digest,y.enrollment_revision,y.policy_revision);return Object.freeze({origin:t,beginRegistration:Ye(async({tenant:u,site:m,link:y})=>{Y(Ze.test(y),"input");let S=await g(u,m),R=Tt(),D=await ye(y),j=await Nt(R,"register",u,m,D),L=await p(e.challenges.issue({claimId:ae(),actor:"passkey-page",tenant:u,site:m,purpose:"register",digest:await ye(j),linkDigest:D,ttl:ne.challenge}),u,m,{linkDigest:D});return L||{kind:"ok",nonce:R,adminOrigin:S.admin_origin,options:{challenge:j,rp:{id:n,name:"Pagefeather management at "+i.host},user:{id:Tt(),name:m,displayName:m},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:ne.challenge}}}),finishRegistration:Ye(async({tenant:u,site:m,link:y,nonce:S,credentialId:R,clientDataJSON:D,attestationObject:j})=>{Y(Ze.test(y)&&Ze.test(S),"input"),await g(u,m);let L=await ye(y),H=await Nt(S,"register",u,m,L),x=await Bn({credentialId:R,clientDataJSON:D,attestationObject:j,challenge:H,origin:t,rpId:n}),I=ae(),C=await o(e.passkeys.register({claimId:I,tenant:u,site:m,linkDigest:L,challengeDigest:await ye(H),...x,ttl:ne.registration}));return Y(C!=="refused","store"),C!=="won"?{kind:C}:{kind:"ok",pendingId:I,shortCode:await Et(x.publicKey)}}),beginDecision:Ye(async({tenant:u,site:m,operationId:y,purpose:S})=>{let R=await g(u,m),D=await h(u,m,y,S),j=await e.policies.get(u,m),L=Tt(),H=await b(L,S,D),x=await p(e.challenges.issue({claimId:ae(),actor:"passkey-page",tenant:u,site:m,purpose:S,digest:await ye(H),operationId:y,ttl:ne.challenge}),u,m,{operationId:y});return x||{kind:"ok",nonce:L,options:{challenge:H,rpId:n,allowCredentials:[],userVerification:"required",timeout:ne.challenge},change:{operationId:y,changeId:D.change_id,action:D.required_action,request:JSON.parse(D.request),digest:D.digest,created:D.created,expiresAt:D.expires_at,adminOrigin:R.admin_origin,onePersonConfirms:j?.self_confirm===1}}}),finishDecision:Ye(async({tenant:u,site:m,operationId:y,purpose:S,nonce:R,credentialId:D,clientDataJSON:j,authenticatorData:L,signature:H})=>{Y(Ze.test(R),"input");let x=await g(u,m),I=await h(u,m,y,S),C=await e.passkeys.get(u,m,D);Y(C?.enabled===1,"passkey");let U=await b(R,S,I),W=S==="confirm"&&I.required_action===N.testChange&&["running","completed"].includes(I.state),{signCount:F,backupState:B}=await zn({credentialId:D,clientDataJSON:j,authenticatorData:L,signature:H,challenge:U,origin:t,rpId:n,passkey:{credentialId:C.credential_id,publicKey:C.public_key,signCount:W?0:C.sign_count,backupEligible:C.backup_eligible===1}});if(W)Y(await e.challenges.startedWith({tenant:u,site:m,operationId:y,challengeDigest:await ye(U),credentialId:D}),"store");else{S==="confirm"&&await e.operations.completeLeftTest({tenant:u,site:m});let v=await o(e.challenges[S]({claimId:ae(),tenant:u,site:m,operationId:y,challengeDigest:await ye(U),credentialId:D,signCount:F,backupState:B}));if(Y(v!=="refused","store"),v!=="won")return{kind:v}}let k="refused";return S==="confirm"&&(k=(await Mn(e,{tenant:u,site:m,operationId:y})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:y,changeId:I.change_id,state:k,final:k!=="running",adminOrigin:x.admin_origin}})})}var Ii={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Kn=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),le=(e,t)=>Kn(Ii[e],{error:{kind:e,retryAfter:t}}),Zn=()=>le("unavailable"),Ci=16384;async function Li(e){let t=e.body?.getReader(),n=[],r=0;for(;t;){let{done:p,value:g}=await t.read();if(p)break;if(r+=g.length,r>Ci)return t.cancel().catch(()=>{}),null;n.push(g)}let i=new Uint8Array(r),o=0;for(let p of n)i.set(p,o),o+=p.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(i)}var Ve=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(r,{flow:i,params:{tenant:o,site:p}}){if(r.method!=="POST")return le("method_not_allowed");if(r.headers.has("authorization")||new URL(r.url).search)return le("invalid_request");if(r.headers.get("sec-fetch-site")!=="same-origin"||r.headers.get("origin")!==i.origin)return le("wrong_origin");if(r.headers.get("content-type")!=="application/json")return le("unsupported_media_type");let g;try{let m=await Li(r);if(m===null)return le("too_large");if(g=JSON.parse(m),JSON.stringify(g)!==m||Object.keys(g).sort().join()!==[...n].sort().join()||!Object.values(g).every(y=>typeof y=="string"))return le("invalid_request")}catch{return le("invalid_request")}let h=await i[t]({...g,tenant:o,site:p});if(h.kind!=="ok")return le(h.kind,h.retryAfter);let{kind:b,...u}=h;return Kn(200,u)}}),Yn=Object.freeze([Ve("registration/begin","beginRegistration",["link"]),Ve("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Ve("decision/begin","beginDecision",["operationId","purpose"]),Ve("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var Mi=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),_t="text/javascript; charset=utf-8",Hi=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",On]],["/assets/pages/ui.js",[_t,Dn]],["/assets/pages/register.js",[_t,xn]],["/assets/pages/confirm.js",[_t,In]]]),ji={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},be=e=>String(e).replace(/[&<>"']/g,t=>ji[t]);function Qn({title:e,module:t,data:n,main:r}){let i=Object.entries(n).map(([o,p])=>" data-"+o+'="'+be(p)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${be(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${be(t)}"><\/script>
</head>
<body>
<main${i.join("")}>
<h1>${be(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${r}
</main>
</body>
</html>
`}var er=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",tr=(e,t)=>`<dt>Tenant</dt><dd class="stored">${be(e)}</dd>
<dt>Site</dt><dd class="stored">${be(t)}</dd>`,Wi=(e,t,n)=>Qn({title:"Register a passkey",module:"register.js",data:{api:er(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${be(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${tr(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),Fi=(e,t,n)=>Qn({title:"Confirm a change",module:"confirm.js",data:{api:er(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${tr(e,t)}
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
</section>`}),et="([A-Za-z0-9_-]{1,256})",Pi="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Ui=new RegExp("^/changes/"+et+"/"+et+"/"+Pi+"$"),qi=Yn.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",et).replace("{site}",et)+"$")})),nr=(e,t)=>new Response(t,{headers:{...Mi,"content-type":e}}),Vn=e=>nr("text/html; charset=utf-8",e);function rr({flow:e,ready:t=async()=>{}}){return async n=>{let r=new URL(n.url).pathname;for(let{route:p,pattern:g}of qi){let h=g.exec(r);if(h){try{await t()}catch{return Zn()}return await p.handle(n,{flow:e,params:{tenant:h[1],site:h[2]}})}}if(n.method!=="GET")return null;let i=Hi.get(r);if(i)return nr(...i);let o=Ln.exec(r);return o?Vn(Wi(e,o[1],o[2])):(o=Ui.exec(r),o?Vn(Fi(o[1],o[2],o[3])):null)}}var or=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead,operationId:"getOperation"}],Bi={operationId:{type:"string"},state:{type:"string"}},ir={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+he+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},vt=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Bi}}}}),zi=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+De.join(" or "),enum:De.map(e=>JSON.parse(e))}}}},responses:{...ir,200:vt("The operation of an earlier request with this key"),201:vt("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...ir,200:vt("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function Xi({writes:e=!1,preflight:t}={}){let n={};for(let r of or){let i=[...r.path.matchAll(/\{(\w+)\}/g)].map(o=>({name:o[1],in:"path",required:!0,schema:{type:"string"}}));r.path.endsWith("/operations")&&i.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),n[r.path]={[r.method.toLowerCase()]:{operationId:r.operationId,parameters:i,security:r.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}n["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(n,$n(t));for(let{path:r,parameters:i,...o}of e?zi:[]){let p=[...r.matchAll(/\{(\w+)\}/g)].map(g=>({name:g[1],in:"path",required:!0,schema:{type:"string"}}));n[r]={...n[r],post:{parameters:[...p,...i],security:[{bearer:[]}],...o}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:n}}function ar(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?Re(JSON.parse(e.result)):null),n}function q(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function sr({auth:e,operations:t,siteStatus:n,preflight:r,writeStore:i,origin:o,ready:p=async()=>{}}){let g=i&&o?.rpId?rr({flow:Jn({store:i,origin:o.origin,rpId:o.rpId}),ready:p}):void 0,h=async(m,y,S,R)=>{let D=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(m.headers.get("authorization")??"")?.[1];return $e(e,D,{tenant:y,site:S,action:R})},b=async(...m)=>{try{await p()}catch{return{allowed:!1,kind:"store_unavailable"}}return h(...m)},u=({kind:m})=>q({unauthenticated:401,forbidden:403,store_unavailable:503}[m]??503,{error:{kind:m}});return async m=>{let y=await g?.(m);if(y)return y;let S=new URL(m.url).pathname;if(m.method==="GET"&&S==="/api/v1/health")return q(200,{version:"1",status:"ok"});if(m.method==="GET"&&S==="/api/v1/openapi.json")return q(200,Xi({writes:!!i,preflight:r?.schema}));let R=_n(m);if(R)return q(...await Rn(R,m,{auth:e,siteStatus:n,writeStore:i,preflight:r,ready:p}));let D=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(S);if(m.method==="GET"&&D){let[,W,F]=D,B=or.find(v=>v.path.endsWith("/status")),k=await b(m,W,F,B.action);if(!k.allowed)return u(k);if(new URL(m.url).search||m.body)return q(400,{error:{kind:"invalid_query"}});if(!n)return q(503,{error:{kind:"unavailable"}});try{let v=await n(W,F,{signal:m.signal,principal:k.principal,digest:k.digest});return v.kind==="not_found"?q(404,{error:{kind:"not_found"}}):v.kind!=="status"?q(503,{error:{kind:v.kind}}):q(200,v)}catch{return q(503,{error:{kind:"unavailable"}})}}let j=i&&m.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(S);if(j){let[,W,F,B]=j,k=await b(m,W,F,N.testChange);if(!k.allowed)return u(k);try{return q(...await(B?wn:kn)(i,{tenant:W,site:F,id:B,caller:k,request:m}))}catch{return q(503,{error:{kind:"store_unavailable"}})}}let L=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(S);if(m.method!=="GET"||!L)return q(404,{error:{kind:"not_found"}});let[,H,x,I]=L,C=await b(m,H,x,N.operationsRead),U=i&&I&&C.kind==="forbidden"?await h(m,H,x,N.testChange):C;if(!U.allowed)return u(U);try{if(I){let k=await t.get(H,x,I);return k&&(C.allowed||bt(k,U))?q(200,ar(k,!0)):q(404,{error:{kind:"not_found"}})}let W=new URL(m.url).searchParams,F=W.get("limit");if([...W.keys()].some(k=>!["limit","cursor"].includes(k))||F!==null&&!/^[0-9]{1,3}$/.test(F))return q(400,{error:{kind:"invalid_query"}});let B;try{B=await t.historyPage(H,x,{limit:F===null?50:Number(F),cursor:W.get("cursor")})}catch(k){if(["Invalid limit","Invalid cursor"].includes(k.message))return q(400,{error:{kind:"invalid_query"}});throw k}return q(200,{operations:B.operations.map(k=>ar(k)),nextCursor:B.nextCursor})}catch{return q(503,{error:{kind:"store_unavailable"}})}}}var Se=2,Gi="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",Ji=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Ki=`SELECT type, name, tbl_name, trim(replace(replace(replace(${Ji}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Zi(e){let{rows:t}=await e.read({sql:Ki+" ORDER BY type, name",params:[]});if(!t.length)throw new te("unavailable");let n=t.map(i=>[i.type,i.name,i.tbl_name,i.sql]),r=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(r),i=>i.toString(16).padStart(2,"0")).join("")}async function cr(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function tt(e){if(await Zi(e)!==Gi)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+Se)}async function Yi(e){if(await cr(e)!==Se)throw new Error("unsupported_schema");await tt(e)}async function Rt(e,{storeId:t,generation:n}){if(!await En(e,{storeId:t,generation:n}))throw new Error("wrong_store")}async function lr(e,t){await Yi(e),await Rt(e,t)}var Vi="private, no-store, no-cache, max-age=0",Qi={"cache-control":Vi,"cdn-cache-control":"no-store","surrogate-control":"no-store"},ea={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},ta="max-age=31536000",dr="PF_MANAGEMENT_WRITES",na="test-change",ur=e=>e===na;var ra=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function pr(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!ra.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function fr(e,t=!1){let n=new Headers(e.headers);for(let[r,i]of Object.entries(Qi))n.set(r,i);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",ta);for(let[r,i]of Object.entries(ea))n.has(r)||n.set(r,i);return new Response(e.body,{status:e.status,headers:n})}function $t(e,t,n){return fr(Response.json({error:{kind:t}},{status:e}),n)}function mr({origin:e,handler:t,accepts:n=()=>!0}){let r=e?.origin.startsWith("http:");return async i=>{if(!e)return $t(503,"origin_not_configured");let o=null;try{o=new URL(i.url).origin}catch{}if(o!==e.origin||!n(i))return $t(421,"wrong_origin",r);try{return fr(await t(i),r)}catch{return $t(503,"unavailable",r)}}}var hr="127.0.0.1";function aa(e,t){let n=pr(e??new URL("http://"+hr+":"+t).origin,{localPort:t});if(!n)throw new Error("Invalid PF_MANAGEMENT_ORIGIN: use http://127.0.0.1 or http://localhost with the listening port");return n}function oa({origin:e,auth:t,operations:n,siteStatus:r,preflight:i,writeStore:o,ready:p}){return mr({origin:e,handler:sr({auth:t,operations:n,siteStatus:r,preflight:i,writeStore:o,origin:e,ready:p}),accepts:g=>g.headers.get("host")===e?.host})}function gr(e){let t=e("PF_MANAGEMENT_STORE_ID"),n=e("PF_MANAGEMENT_GENERATION");if(!t||!/^[1-9][0-9]{0,14}$/.test(n??""))throw new Error("The service and its write routes need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION: the store and the generation of the database, readable by the service");return{storeId:t,generation:Number(n)}}function sa(e,t=n=>Deno.env.get(n)){let n;try{n=t(dr)}catch{return}if(ur(n))return Je(Ne(e),gr(t))}function ca(e,t){let{packageRoot:n,version:r,node:i,sites:o,preflight:p,profiles:g,workDir:h}=e,b=[...o,...p===!0?g??[]:[]],u=Object.fromEntries(b.map(m=>[m.tokenEnv,t(m.tokenEnv)]));return mt({packageRoot:n,version:r,node:i,sites:o,preflight:p,profiles:g,workDir:h,environment:u})}async function Er(){let e=Deno.env.get("PF_MANAGEMENT_SQLITE");if(!e)throw new Error("Set PF_MANAGEMENT_SQLITE to the initialized database path");let t=nn(e);try{let y=t.db.prepare("SELECT version FROM schema_version LIMIT 2").all();if(y.length!==1||y[0].version!==Se)throw new Error("Unexpected version marker");await tt(Ne(t.db))}catch(y){throw t.close(),new Error("Unsupported management schema. Expected version "+Se+". For a version 1 store, stop the service, make a backup, then run management/migrate.mjs",{cause:y})}let n=Number(Deno.env.get("PF_MANAGEMENT_PORT")??"8080");if(!Number.isInteger(n)||n<1||n>65535)throw new Error("Invalid port");let r=aa(Deno.env.get("PF_MANAGEMENT_ORIGIN"),n),i=Deno.env.get("PF_MANAGEMENT_STATUS_CONFIG"),o,p;if(i){let y=JSON.parse(await ia(i,"utf8")),S=await ca(y,R=>Deno.env.get(R));o=Qt(S),p=Vt(S)}let g=y=>{try{return Deno.env.get(y)}catch{return}},h;try{h=gr(g)}catch(y){throw t.close(),y}try{await lr(Ne(t.db),h)}catch(y){throw t.close(),new Error("The store is not the one of PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION",{cause:y})}let b=rn(t.db),u=sa(t.db),m=()=>Rt(Ne(t.db),h);return Deno.serve({hostname:hr,port:n},oa({origin:r,auth:t,operations:b,siteStatus:o,preflight:p,writeStore:u,ready:m}))}await Er();
