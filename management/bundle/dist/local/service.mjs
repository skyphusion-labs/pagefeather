import{readFile as ii}from"node:fs/promises";import{lstat as qr,readFile as Br,readdir as zr}from"node:fs/promises";import{isAbsolute as pt,join as ut}from"node:path";import{pathToFileURL as Xr}from"node:url";import{fileURLToPath as Rr}from"node:url";import{isAbsolute as $r}from"node:path";var Or=new Set(["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"]);function Dr(e,t){return Object.hasOwn(e,"HOME")?Object.keys(e).length===1&&e.HOME===t&&!t.includes("\0"):Object.entries(e).every(([n,r])=>Or.has(n)&&typeof r=="string"&&!r.includes("\0"))}var xr=0;function Ir(e,t){let n;try{n=JSON.parse(e)}catch{return{kind:"invalid_result"}}return!n||n.schema!==1||![0,1,2,3].includes(t)||n.code!==t||n.ok!==(t===0)||typeof n.command!="string"&&!(n.command===null&&t===2&&n.error?.kind==="refused")||t!==0&&typeof n.error?.kind!="string"?{kind:"invalid_result"}:{kind:"result",result:n}}async function Lt(e){let{node:t,entry:n,args:r,cwd:a,env:o,timeout:p=3e4,maxBytes:g=1048576,signal:h}=e??{};if(!o||typeof o!="object"||Array.isArray(o))return{kind:"invalid_configuration"};let b={...o};if(![t,n,a].every(x=>typeof x=="string"&&$r(x))||!Array.isArray(r)||r.some(x=>typeof x!="string"||x.includes("\0"))||!Dr(b,a)||!Number.isSafeInteger(p)||p<1||p>36e5||!Number.isSafeInteger(g)||g<1||g>16777216)return{kind:"invalid_configuration"};if(h?.aborted)return{kind:"unknown"};let u;try{if(!(await Deno.stat(n)).isFile)return{kind:"spawn_failed"};if(h?.aborted)return{kind:"unknown"};let x=Rr(new URL("./node-runner.mjs",import.meta.url));xr++,u=new Deno.Command(t,{args:[x,String(p),n,...r],cwd:a,clearEnv:!0,env:b,stdin:"null",stdout:"piped",stderr:"piped"}).spawn()}catch{return{kind:"spawn_failed"}}let m=[],y=!1,S,R,D=new Promise(x=>{let I=()=>{if(y)return;y=!0;try{u.kill("SIGTERM")}catch{}for(let U of m)U.cancel().catch(()=>{});let C=setTimeout(()=>{try{u.kill("SIGKILL")}catch{}},1e3);u.status.then(()=>{clearTimeout(C),x({kind:"unknown"})},()=>{clearTimeout(C),x({kind:"unknown"})})};S=setTimeout(I,p+1e3),R=I}),j=()=>R();h?.addEventListener("abort",j,{once:!0}),h?.aborted&&j();async function L(x,I){let C=x.getReader();m.push(C);let U=[],W=0;for(;;){let{done:k,value:v}=await C.read();if(k)break;if(W+=v.length,W>g)return R(),"";I&&U.push(v)}if(!I||y)return"";let F=new Uint8Array(W),B=0;for(let k of U)F.set(k,B),B+=k.length;return new TextDecoder().decode(F)}async function H(){try{let[x,,I]=await Promise.all([L(u.stdout,!0),L(u.stderr,!1),u.status]);if(y||!I.success&&I.code>=124||I.signal)return{kind:"unknown"};let C=Ir(x,I.code);return C.kind==="result"?C:{kind:"unknown"}}catch{return R(),await D}}try{return await Promise.race([H(),D])}finally{clearTimeout(S),h?.removeEventListener("abort",j)}}function at(){let e=new Map,t=0;return{take(n){let r=e.get(n)??0;if(t>=4||r>=2)return null;t++,e.set(n,r+1);let a=!1;return()=>{a||(a=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function Mt(e,{share:t=!0,pool:n=at()}={}){let r=new Map;return async(a,o,{signal:p,principal:g,digest:h}={})=>{let b=JSON.stringify([a,o]);if(p?.aborted)return{kind:"unknown"};let u=r.get(b);if(!u){let S=n.take(a);if(!S)return{kind:"busy"};u=Object.assign(new Set,{release:S}),r.set(b,u)}if(u.size>=32||[...u].some(S=>S.controller.signal.aborted))return{kind:"busy"};let m=t?u.values().next().value:void 0;if(!m){let S=new AbortController,R=Promise.resolve().then(()=>e(a,o,{signal:S.signal,principal:g,digest:h})).finally(()=>{u.delete(m),u.size===0&&(r.delete(b),u.release())});m={controller:S,promise:R,callers:0},u.add(m)}m.callers++;let y;try{if(!p)return await m.promise;let S=new Promise(R=>{y=()=>R({kind:"unknown"}),p.addEventListener("abort",y,{once:!0}),p.aborted&&y()});return await Promise.race([m.promise,S])}finally{y&&p.removeEventListener("abort",y),m.callers--,m.callers===0&&p?.aborted&&m.controller.abort()}}}var it=["completed","failed","refused","partial"],Cr=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function Ht(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==it[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Cr.includes(n.error?.kind)))return{kind:"unknown"};let r={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(r.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:r}}var ot=new Map([["read-checks-passed",0],...["missing-credential","malformed-credential","account-mismatch","account-unverified","read-checks-failed","authentication-rejected","permission-denied"].map(e=>[e,2])]),st=new Map([["workers.dev subdomain","workers-subdomain"]]),jt=new Set(["verified","unverified","authentication-rejected","permission-denied","not-found"]),Lr=new Set(["none","unverified"]),je=Object.freeze({states:Object.freeze(["ready",...[...ot.keys()].filter(e=>e!=="read-checks-passed"),"unknown"]),checkIds:Object.freeze([...st.values()]),checkStates:Object.freeze([...jt])}),ct=e=>({site:e,state:"unknown",checks:[]});function Wt(e,t){let n=ct(t);if(e?.command!=="site add"||e.site!==t)return n;let r=e.result?.report;if(r?.scope!=="worker"||r.operation!=="add"||!ot.has(r.state)||e.code!==ot.get(r.state)||e.ok!==(e.code===0)||!Lr.has(r.writes)||!Array.isArray(r.checks)||r.checks.length>st.size)return n;let a=[];for(let o of r.checks){let p=st.get(o?.check);if(!p||!jt.has(o.state)||a.some(g=>g.id===p))return n;a.push({id:p,state:o.state})}return r.state!=="read-checks-passed"?{site:t,state:r.state,checks:a}:a.length&&a.every(o=>o.state==="verified")?{site:t,state:"ready",checks:a}:n}function Ft(e){let t=[],n=()=>{let r=e();return t=t.filter(a=>r-a.at<6e4)};return{full(r){let a=n();return a.length>=30||a.filter(o=>o.tenant===r).length>=10},started(r){t.push({tenant:r,at:e()})}}}import{lstat as Bt,realpath as zt}from"node:fs/promises";import{basename as Mr,dirname as Pt,isAbsolute as Hr,join as jr,sep as Ut}from"node:path";var qt=["tenant","accountId","tokenEnv","stateDir"],Wr=e=>e&&Object.keys(e).every(t=>qt.includes(t))&&qt.every(t=>typeof e[t]=="string")&&/^[a-z0-9][a-z0-9-]*$/.test(e.tenant)&&/^[a-f0-9]{32}$/i.test(e.accountId)&&/^[A-Z][A-Z0-9_]*$/.test(e.tokenEnv)&&Te.test(e.stateDir),Te=/^\/[^\x00-\x1f\x7f]*$/,lt=Symbol("unknown folder"),Xt=e=>e.normalize("NFC").toLowerCase();async function Fr(e){try{return await Bt(e),!1}catch(t){return t?.code==="ENOENT"}}async function Gt(e){let t=e,n=[];for(;;)try{return Xt(jr(await zt(t),...n))}catch{if(!await Fr(t)||Pt(t)===t)return lt;n=[Mr(t),...n],t=Pt(t)}}var Pr=e=>zt(e).catch(()=>Symbol("unread folder")),We=(e,t)=>e===t||e.startsWith(t.endsWith(Ut)?t:t+Ut);async function Jt(e,t){let[n,r]=await Promise.all([e,t].map(async a=>{let o=await Gt(a);return o===lt?Xt(a):o}));return We(n,r)||We(r,n)}async function Ur(e){try{let t=await Bt(e);return t.isDirectory()&&!t.isSymbolicLink()&&(t.mode&63)===0}catch{return!1}}async function dt(e,t,n){let r=new Map,a=async(h,{accountId:b,tokenEnv:u,stateDir:m})=>{let y=r.get(h)??[];r.set(h,y),y.push({accountId:String(b).toLowerCase(),tokenEnv:String(u),dir:typeof m=="string"&&Hr(m)?await Gt(m):null})};for(let h of e)typeof h?.tenant=="string"&&await a(h.tenant,h);for(let h of t)await a(h.tenant,h);let o=h=>[...r].some(([b,u])=>b!==h&&r.get(h).some(m=>u.some(y=>m.accountId===y.accountId||m.tokenEnv===y.tokenEnv||typeof m.dir=="string"&&typeof y.dir=="string"&&(We(m.dir,y.dir)||We(y.dir,m.dir))))),p=new Map,g=[...r.values()].flat().some(h=>h.dir===lt);for(let h of e){let b=()=>t.filter(u=>u.tenant===h.tenant).every(u=>u.accountId.toLowerCase()===h.accountId.toLowerCase()&&u.tokenEnv===h.tokenEnv&&u.stateDir===h.stateDir);!Wr(h)||e.filter(u=>u?.tenant===h.tenant).length!==1?n("preflight_profile_invalid"):g?n("preflight_state_folder_unknown"):o(h.tenant)?n("preflight_profile_shared"):b()?await Ur(h.stateDir)?p.set(h.tenant,{...h,real:await Pr(h.stateDir)}):n("preflight_state_folder_refused"):n("preflight_site_disagrees")}return p}var pe="site status",ce="site add preflight",Yt=e=>(e&&typeof e=="object"&&!(e instanceof RegExp)&&Object.values(e).forEach(Yt),Object.freeze(e)),Vt=/^[a-z0-9][a-z0-9-]*$/,Gr=/^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/,Kt=["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"],ue=Yt({[pe]:{input:["site"],argv:["site","status",{value:"name"},"--edge","cloudflare","--state",{value:"stateDir"},"--json"],values:{name:Vt,stateDir:Te},timeout:1e4,maxBytes:65536,environment:Kt,project:(e,t)=>Ht({kind:"status",siteId:t,outcome:it[e.code],cli:{...e,error:e.error??null,state:e.result?.report?.state}},t)},[ce]:{input:["name"],argv:["site","add",{value:"name"},"--edge","cloudflare","--state",{value:"stateDir"},"--preflight","--json"],values:{name:Gr,stateDir:Te},timeout:3e4,maxBytes:65536,environment:Kt,project:Wt}});function Jr(e,t){if(!Object.hasOwn(ue,e))return!1;let n=ue[e];return Array.isArray(t)&&t.length===n.argv.length&&n.argv.every((r,a)=>{let o=t[a];return typeof r=="string"?o===r:typeof o=="string"&&n.values[r.value].test(o)})}function Kr(e){let t=o=>{let p=e?.commands?.find(g=>g.id===o);return{command:p,variants:p?.capability?.variants?.filter(g=>g.edge==="cloudflare")??[]}},n=t("site status"),r=t("site add"),a=new Set;return n.command?.exposure==="remote"&&n.variants.some(o=>o.exposure==="remote")&&a.add(pe),r.variants.some(o=>o.preflightExposure==="remote-preflight")&&a.add(ce),a}function Zr(e){let t=ue[ce],n={type:"string",pattern:t.values.name.source},r=a=>({type:"object",additionalProperties:!1,required:Object.keys(a),properties:a});return{summary:e.description+" (preflight)",request:r(Object.fromEntries(t.input.map(a=>[a,n]))),response:r({kind:{const:"preflight"},site:n,state:{enum:je.states},checks:{type:"array",items:r({id:{enum:je.checkIds},state:{enum:je.checkStates}})}})}}function Qt(e){let t=e.preflightSchema();return t&&{schema:t,available:n=>e.available(ce,n),run:(n,r,a)=>e.run(ce,n,r,a)}}async function Zt(e){if(typeof e!="string"||!pt(e))return!1;try{let t=await qr(e);return t.isDirectory()&&!t.isSymbolicLink()&&(t.mode&63)===0&&t.uid===process.getuid()&&!(await zr(e)).length}catch{return!1}}async function ft({packageRoot:e,version:t,node:n,sites:r,profiles:a=[],preflight:o=!1,workDir:p,environment:g=process.env,now:h=Date.now,log:b=console.error}){if(![e,n].every(k=>typeof k=="string"&&pt(k)))throw new Error("Invalid CLI configuration");let u=JSON.parse(await Br(ut(e,"package.json"),"utf8"));if(u.name!=="pagefeather"||u.version!==t||u.bin?.pagefeather!=="bin/pagefeather.mjs")throw new Error("Unexpected CLI package");let m=k=>import(Xr(ut(e,k)).href),y=await m("deploy/provision/grammar.mjs"),{cloudflare:S}=await m("deploy/provision/cloudflare-edges.mjs"),{metadataDocument:R}=await m("deploy/provision/discovery.mjs"),D=await R(),j=Kr(D);if(!y.SITE_VERBS?.includes("status")||!Array.isArray(y.WRITE_VERBS)||y.WRITE_VERBS.includes("status")||!S.verbs.status||!j.has(pe))throw new Error("CLI status metadata unavailable");let L=new Map;for(let k of r){if(![k.tenant,k.id,k.name].every(M=>typeof M=="string"&&Vt.test(M))||typeof k.stateDir!="string"||!Te.test(k.stateDir)||k.edge!=="cloudflare"||!/^[A-Z][A-Z0-9_]*$/.test(k.tokenEnv)||!/^[a-f0-9]{32}$/i.test(k.accountId))throw new Error("Invalid site configuration");let v=JSON.stringify([k.tenant,k.id]);if(L.has(v))throw new Error("Duplicate site configuration");L.set(v,{...k})}let H=k=>b("pagefeather management: "+k);if(p!==void 0){if(!await Zt(p))throw new Error("The work folder must be an empty private folder of the service user");let k=[e,...[...L.values(),...a].map(v=>v?.stateDir)];for(let v of k.filter(M=>typeof M=="string"&&pt(M)))if(await Jt(p,v))throw new Error("The work folder must be apart from the package and each state folder")}let x=new Map;o===!0&&(j.has(ce)?p===void 0?H("preflight_work_folder_missing"):x=await dt(a,[...L.values()],H):H("preflight_cli_unavailable"));let I=at(),C=Ft(h),U=({tokenEnv:k,accountId:v})=>{let M=g[k];return typeof M=="string"&&M?{CLOUDFLARE_API_TOKEN:M,CLOUDFLARE_ACCOUNT_ID:v}:null},W=async(k,v,M,z)=>{let G=ue[k],V=G.argv.map(oe=>typeof oe=="string"?oe:v[oe.value]);return Jr(k,V)?p!==void 0&&!await Zt(p)?(H("work_folder_refused"),{kind:"work_folder_refused"}):Lt({node:n,entry:ut(e,"bin/pagefeather.mjs"),cwd:p??e,args:V,env:Object.fromEntries(G.environment.map(oe=>[oe,M[oe]])),timeout:G.timeout,maxBytes:G.maxBytes,signal:z}):{kind:"invalid_configuration"}},F=Mt(async(k,v,{signal:M})=>{let z=L.get(JSON.stringify([k,v]));if(!z)return{kind:"not_found"};let G=U(z);if(!G)return{kind:"unavailable"};let V=await W(pe,{name:z.name,stateDir:z.stateDir},G,M);return V.kind==="work_folder_refused"?{kind:"unavailable"}:V.kind!=="result"?{kind:"unknown"}:ue[pe].project(V.result,v)},{pool:I});async function B(k,v,M){let z=x.get(k),G=z&&U(z);if(!G)return{kind:"unavailable"};if(C.full(k))return{kind:"limited"};let V=I.take(k);if(!V)return{kind:"busy"};try{if(C.started(k),(await dt(a,[...L.values()],()=>{})).get(k)?.real!==z.real)return H("preflight_state_folder_changed"),{kind:"unavailable"};let Ie=await W(ce,{name:v,stateDir:z.stateDir},G,M);return{kind:"preflight",result:Ie.kind==="result"?ue[ce].project(Ie.result,v):ct(v)}}finally{V()}}return{preflightSchema(){if(!(o!==!0||!j.has(ce)))return Zr(D.commands.find(k=>k.id==="site add"))},available:(k,v)=>j.has(k)&&(k!==ce||x.has(v)),async run(k,v,M,{signal:z}={}){if(!Object.hasOwn(ue,k))return{kind:"unknown_command"};let G=ue[k];return typeof v!="string"||!M||Object.keys(M).length!==G.input.length||!G.input.every(V=>typeof M[V]=="string")?{kind:"invalid_input"}:k===pe?F(v,M.site,{signal:z}):G.values.name.test(M.name)?B(v,M.name,z):{kind:"invalid_input"}}}}var en=e=>(t,n,{signal:r}={})=>e.run(pe,t,{site:n},{signal:r});import{DatabaseSync as Yr}from"node:sqlite";function Fe(e,t=""){return{async sites(n){return(await e("SELECT id FROM sites WHERE tenant = ? ORDER BY id",[n])).map(r=>r.id)},async lookup(n){let r=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(r.length!==1)return null;let a=r[0];if(!["tenant","principal","expires_at","revoked_at"].every(p=>Object.hasOwn(a,p)))throw new Error("Invalid token row");let o=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[a.tenant,a.principal]);return{tenant:a.tenant,principal:a.principal,expiresAt:a.expires_at,revokedAt:a.revoked_at,grants:o}}}}var me=Object.freeze({any:"any",testChange:"test-change"}),te=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function nn(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new te("unavailable",{cause:new Error("Invalid statement")});return e}var tn=new WeakSet;function d(e,...t){let n=e[0],r=[];t.forEach((o,p)=>{if(o!==null&&typeof o=="object"){if(!tn.has(o))throw new Error("Invalid SQL value");n+=o.sql,r.push(...o.params)}else n+="?",r.push(o);n+=e[p+1]});let a=Object.freeze({sql:n,params:Object.freeze(r)});return tn.add(a),a}var $=d`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`;function rn(e){let t=new Yr(e);return t.exec("PRAGMA foreign_keys = ON"),{db:t,...Fe((n,r)=>t.prepare(n).all(...r)),close:()=>t.close()}}function Ne(e){e.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");function t(n){let{sql:r,params:a}=nn(n),o=e.prepare(r);return o.columns().length?{rows:o.all(...a).map(p=>({...p})),changes:0}:{rows:[],changes:Number(o.run(...a).changes)}}return{work:me.any,async atomic(n){if(!Array.isArray(n)||!n.length||e.isTransaction)throw new te("unavailable");let r=!1;try{e.exec("BEGIN IMMEDIATE");let a=n.map(t);return r=!0,e.exec("COMMIT"),a}catch(a){let o=e.isTransaction;try{o&&e.exec("ROLLBACK")}catch{throw new te("unknown",{cause:a})}throw new te(r&&!o?"unknown":"unavailable",{cause:a})}},async read(n){try{return{rows:t(n).rows,changes:0}}catch(r){throw new te("unavailable",{cause:r})}}}}function Pe(e,t,{limit:n=50,cursor:r=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let a=null;if(r!==null){if(typeof r!="string"||r.length>256||!/^[A-Za-z0-9_-]+$/.test(r))throw new Error("Invalid cursor");try{a=JSON.parse(atob(r.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(a)||a.length!==2||!Number.isSafeInteger(a[0])||typeof a[1]!="string"||!/^[a-f0-9-]{36}$/.test(a[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(a?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...a?[a[0],a[0],a[1]]:[],n+1],page(o){let p=o.slice(0,n),g=p.at(-1);return{operations:p,nextCursor:o.length<=n?null:btoa(JSON.stringify([g.created,g.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function an(e){let t=e.prepare("SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?");return{get(n,r,a){return t.get(n,r,a)??null},historyPage(n,r,a){let o=Pe(n,r,a);return o.page(e.prepare(o.sql).all(...o.params))}}}var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),Ue=Object.freeze([N.packagesWrite,N.testChange]),_e=Object.freeze([N.write,N.restore,N.remove,N.deleteData]),ve=JSON.stringify({command:"test-change"}),Vr=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData]]);function on(e){try{return Vr.get(JSON.parse(e)?.command)??null}catch{return null}}var Qr=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function Re(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Qr.has(e.error?.kind)?e.error.kind:"execution"}),t}async function $e(e,t,n,r){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let a=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),o=Array.from(new Uint8Array(a),p=>p.toString(16).padStart(2,"0")).join("");return await ea(e,o,n,r)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function sn(e,t,n,r){let a,o=await $e({async lookup(p){let g=await e.lookup(p);return a=g?.grants,Array.isArray(a)?{...g,grants:[...a,{site:null,action:"caller"}]}:g}},t,{tenant:n,site:null,action:"caller"},r);return o.allowed?{...o,grants:a}:o}async function ea(e,t,{tenant:n,site:r,action:a},o){let p;try{p=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!p||p.revokedAt!==null||!Number.isFinite(p.expiresAt)||p.expiresAt<=(o??Date.now()))return{allowed:!1,kind:"unauthenticated"};let g=h=>typeof h=="string"&&h.length>0;return!g(p.tenant)||!g(p.principal)||!Array.isArray(p.grants)||p.grants.some(h=>!h||typeof h!="object"||!g(h.action)||!(h.site===null||g(h.site)))?{allowed:!1,kind:"store_unavailable"}:!g(n)||p.tenant!==n||!g(a)||!(r===null||g(r))||!p.grants.some(h=>h.action===a&&h.site===r)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:p.principal,tenant:p.tenant}}var ne=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),ta=5,na=20,ra=60,aa=5,ia=15,cn=36e5,oa=10,sa=864e5,ca=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),hn=Object.values(N),la=[N.operationsRead,N.siteRead,N.preflight,N.approve],da=hn.filter(e=>!la.includes(e)),ua=["completed","refused","failed","partial"],pa={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:ca,action:e=>hn.includes(e),writeAction:e=>da.includes(e),outcome:e=>ua.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function A(e,t){for(let[n,r]of Object.entries(t))if(!pa[r](e?.[n]))throw new Error("Invalid store input: "+n)}function we(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return d`${$} + ${e}`}async function Ge(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function gt(e){return(await Ge(e)).slice(0,16).match(/.{4}/g).join("-")}var gn=e=>Ge(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),fa=(e,t)=>Ge(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),ma=Object.freeze({count:0,last:null,full:null});async function ha({count:e,last:t,full:n},r){return r.previous!==t?{reason:"previous"}:r.digest!==await gn(r)?{reason:"digest"}:{count:e+1,last:r.digest,full:await fa(n,r)}}var ht=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),En=e=>d([`(${e.map(t=>`'${t}'`).join(", ")})`]),Xe=d`(SELECT event FROM audit WHERE event IN ${En(Object.keys(ht))} ORDER BY seq DESC LIMIT 1)`,ln=d`COALESCE(${Xe}, 'none') NOT IN ${En(Object.keys(ht).filter(e=>ht[e]))}`,dn=d`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,un=e=>({optional:d`UPDATE tokens SET revoked_at = ${$} WHERE revoked_at IS NULL AND ${e}`}),qe=e=>d`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,ie=()=>crypto.randomUUID(),ae=(...e)=>e.reduce((t,n)=>d`${t} AND ${n}`),Oe=({token:e,tenant:t,principal:n,site:r,action:a})=>d`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${$} AND g.site = ${r} AND g.action = ${a})`,pn=e=>d`(SELECT principal FROM tokens WHERE digest = ${e})`,mt=Oe({token:d`o.requester_token`,tenant:d`o.tenant`,principal:d`o.principal`,site:d`o.site`,action:d`o.required_action`}),ga=d`(${Ue[0]}, ${Ue[1]})`,fn=d`o.required_action IN (${_e[0]}, ${_e[1]},
  ${_e[2]}, ${_e[3]})`,Ea=d`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Be=d`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${ga}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,ze=d`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${$}`,mn=d`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function yn(e,{storeId:t,generation:n}){let r=await Je(e,{storeId:t,generation:n}).writers.get();return r?.store_id===t&&r.generation===n}function ya(e,{storeId:t,generation:n}){A({storeId:t,generation:n},{storeId:"id",generation:"positive"});let r=d`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:a}=e,o=(c,s)=>a===me.any||a===me.testChange&&c===N.testChange&&s===ve,p=a===me.any?d`1 = 1`:a===me.testChange?d`o.required_action = ${N.testChange} AND o.request = ${ve}`:d`1 = 0`,g=async c=>(await e.read(c)).rows,h=async c=>(await g(c))[0]??null;async function b({claimId:c,event:s,tenant:i=null,site:l=null,subject:f,actor:E},w,T,O){A({claimId:c},{claimId:"uuid"}),typeof E=="string"?(A({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let P=await gn({claim_id:c,event:s,tenant:i,site:l,subject:f,actor:E}),J=d`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${c})`,X=[d`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${c}, ${i}, ${l}, ${s}, ${f}, ${E}, ${$}, ${P},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${O} AND ${w}`,d`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${J}`];for(let K of T(J,c)){if(K.optional){X.push(K.optional);continue}X.push(K,d`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${J}`)}let se;try{se=await e.atomic(X)}catch(K){if(!(K instanceof te)||K.kind!=="unavailable")return{kind:"unknown",claimId:c};try{return{kind:(await h(d`SELECT digest FROM audit WHERE claim_id = ${c}`))?.digest===P?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:c}}}let Q=Array.isArray(se)&&se.length===X.length?se[0]?.changes:null;return Q===1?{kind:"won",claimId:c}:Q===0?{kind:"refused"}:{kind:"unknown",claimId:c}}async function u(c,s,i,l=r){let f=await b(c,s,i,l);return f.kind==="stored"?{kind:"unknown",claimId:c.claimId}:f}let m={tenant:"id",site:"id"},y=(c,s,i,l)=>d`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${i} AND o.tenant = ${c} AND o.site = ${s} AND ${l})`,S={add({claimId:c,actor:s,tenant:i}){return A({actor:s,tenant:i},{actor:"id",tenant:"id"}),u({claimId:c,event:"tenant.add",tenant:i,subject:i,actor:s},d`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${i})`,l=>[d`INSERT INTO tenants (id) SELECT ${i} WHERE ${l}`])},list:()=>g(d`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${$}) AS tokens
      FROM tenants t ORDER BY t.id`)},R=c=>d`EXISTS (SELECT 1 FROM tenants WHERE id = ${c})`,D={add({claimId:c,actor:s,tenant:i,principal:l}){return A({actor:s,tenant:i,principal:l},{actor:"id",tenant:"id",principal:"id"}),u({claimId:c,event:"principal.add",tenant:i,subject:l,actor:s},d`${R(i)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${l})`,f=>[d`INSERT INTO principals (tenant, id) SELECT ${i}, ${l} WHERE ${f}`])}},j={add({claimId:c,actor:s,tenant:i,site:l}){return A({actor:s,tenant:i,site:l},{actor:"id",...m}),u({claimId:c,event:"site.add",tenant:i,site:l,subject:l,actor:s},d`${R(i)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${l})`,f=>[d`INSERT INTO sites (tenant, id) SELECT ${i}, ${l} WHERE ${f}`])},list:c=>g(d`SELECT tenant, id FROM sites WHERE tenant = ${c} ORDER BY id`)},L={issue({claimId:c,actor:s,tenant:i,principal:l,digest:f,ttl:E}){A({actor:s,tenant:i,principal:l,digest:f},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let w=we(E,ne.token);return u({claimId:c,event:"token.issue",tenant:i,subject:f,actor:s},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${l})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${f})`,T=>[d`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${f}, ${i}, ${l}, ${w} WHERE ${T}`])},revoke({claimId:c,actor:s,tenant:i,digest:l}){return A({actor:s,tenant:i,digest:l},{actor:"id",tenant:"id",digest:"digest"}),u({claimId:c,event:"token.revoke",tenant:i,subject:l,actor:s},d`EXISTS (SELECT 1 FROM tokens WHERE digest = ${l} AND tenant = ${i} AND revoked_at IS NULL)`,f=>[d`UPDATE tokens SET revoked_at = ${$} WHERE digest = ${l} AND ${f}`])},list:c=>g(d`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${c} ORDER BY t.principal, t.digest`)};function H({actor:c,tenant:s,principal:i,site:l,action:f}){return A({actor:c,tenant:s,principal:i,action:f},{actor:"id",tenant:"id",principal:"id",action:"action"}),l!==null&&A({site:l},{site:"id"}),{subject:JSON.stringify([i,l,f]),match:d`tenant = ${s} AND principal = ${i} AND site IS ${l} AND action = ${f}`}}let x={list:(c,s)=>g(d`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${c} AND site IS ${s} ORDER BY principal, action`),add(c){let{claimId:s,actor:i,tenant:l,principal:f,site:E,action:w}=c,{subject:T,match:O}=H(c);return u({claimId:s,event:"grant.add",tenant:l,site:E,subject:T,actor:i},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${l} AND id = ${f})
          AND (${E} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${l} AND id = ${E}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${O})`,P=>[d`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${l}, ${f}, ${E}, ${w} WHERE ${P}`])},remove(c){let{claimId:s,actor:i,tenant:l,site:f}=c,{subject:E,match:w}=H(c);return u({claimId:s,event:"grant.remove",tenant:l,site:f,subject:E,actor:i},d`EXISTS (SELECT 1 FROM grants WHERE ${w})`,T=>[d`DELETE FROM grants WHERE ${w} AND ${T}`])}},I={get:(c,s)=>h(d`SELECT * FROM enrollments WHERE tenant = ${c} AND site = ${s}`),set({claimId:c,actor:s,tenant:i,site:l,adminOrigin:f,state:E,expectedRevision:w,resume:T=!1}){if(A({actor:s,tenant:i,site:l,adminOrigin:f,expectedRevision:w},{actor:"id",...m,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||T&&E!=="active")throw new Error("Invalid store input: state");return u({claimId:c,event:"enrollment."+(T?"resumed":E),tenant:i,site:l,subject:f,actor:s},ae(d`EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${l})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${i} AND site = ${l}), 0) = ${w}`,...T?[d`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${l}
            AND state = 'suspended' AND admin_origin = ${f})`]:[]),O=>[d`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${i}, ${l}, ${f}, 1, ${E} WHERE ${O}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},C={get:(c,s)=>h(d`SELECT * FROM policies WHERE tenant = ${c} AND site = ${s}`),set({claimId:c,actor:s,tenant:i,site:l,selfConfirm:f,expectedRevision:E}){return A({actor:s,tenant:i,site:l,selfConfirm:f,expectedRevision:E},{actor:"id",...m,selfConfirm:"flag",expectedRevision:"count"}),u({claimId:c,event:"policy.set",tenant:i,site:l,subject:"self_confirm="+f,actor:s},d`EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${l})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${i} AND site = ${l}), 0) = ${E}`,w=>[d`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${i}, ${l}, 1, ${Number(f)} WHERE ${w}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},U={get:(c,s,i)=>h(d`SELECT * FROM operations WHERE tenant = ${c} AND site = ${s} AND id = ${i}`),async historyPage(c,s,i){let l=Pe(c,s,i);return l.page(await g(l))},async submit({claimId:c,tenant:s,site:i,key:l,request:f,action:E,requesterDigest:w,ttl:T,changeId:O=null,enrollmentRevision:P=null,policyRevision:J=null}){A({tenant:s,site:i,key:l,request:f,action:E,requesterDigest:w},{...m,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let X=Ue.includes(E);if(on(f)!==(X?null:E))throw new Error("Invalid store input: action");if(X)A({changeId:O,enrollmentRevision:P,policyRevision:J},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(O!==null||P!==null||J!==null)throw new Error("Invalid store input: changeId");let se=we(T,ne.operation);if(!o(E,f))return{kind:"unsupported"};let Q=await Ge(JSON.stringify([i,f])),K=pn(w),de=Oe({token:w,tenant:s,principal:K,site:i,action:E}),nt=[de,d`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND principal = ${K} AND key = ${l})`];X&&nt.push(d`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND site = ${i} AND change_id = ${O})`,d`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${s} AND site = ${i}
            AND state = 'active' AND revision = ${P})`,d`EXISTS (SELECT 1 FROM policies WHERE tenant = ${s} AND site = ${i} AND revision = ${J})`);let $t=d`tenant = ${s} AND state = 'queued' AND expires_at > ${$}`,Ot=d`tenant = ${s} AND created > ${$} - ${cn}`,Dt=d`principal = ${K}`,xt=d`expires_at - ${$}`,It=d`created + ${cn} - ${$}`,Ct=[[$t,xt,na],[Ot,It,ra],[ae($t,Dt),xt,aa],[ae(Ot,Dt),It,ia]],Ar=ae(...Ct.map(([ee,,Me])=>d`(SELECT count(*) FROM operations WHERE ${ee}) < ${Me}`)),[Tr,Nr,_r,vr]=Ct.map(([ee,Me,He])=>d`coalesce((SELECT ${Me} FROM operations WHERE ${ee} ORDER BY 1 DESC LIMIT 1 OFFSET ${He-1}), 0)`);await U.completeLeftTest({tenant:s,site:i});let ke=await b({claimId:c,event:"operation.submit",tenant:s,site:i,subject:c,actor:{kind:"token",name:w}},ae(...nt,Ar),ee=>[d`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${c}, ${s}, ${K}, ${i}, ${l}, ${Q}, 'queued', ${$}, ${$},
          ${f}, ${E}, ${w}, ${se}, ${O}, ${P}, ${J}
        WHERE ${ee}`],r);if(!["refused","stored"].includes(ke.kind))return ke;let rt=ke.kind==="stored"?{kind:"unknown",claimId:c}:ke;try{let ee=await h(d`SELECT * FROM operations WHERE tenant = ${s} AND principal = ${K}
          AND key = ${l} AND ${de}`);if(!ee){let He=ke.kind==="refused"&&await h(d`SELECT max(${Tr}, ${Nr}, ${_r}, ${vr}) AS wait WHERE ${ae(...nt)}`);return He?.wait>0?{kind:"limited",retryAfter:He.wait}:rt}return ee.digest===Q&&ee.required_action===E&&ee.requester_token===w&&ee.change_id===O?{kind:"existing",operation:ee}:{kind:"conflict"}}catch{return rt===ke?{kind:"unavailable"}:rt}},cancel({claimId:c,tenant:s,site:i,operationId:l,requesterDigest:f}){A({tenant:s,site:i,operationId:l,requesterDigest:f},{...m,operationId:"uuid",requesterDigest:"digest"});let E=Oe({token:f,tenant:s,principal:d`o.principal`,site:i,action:d`o.required_action`});return u({claimId:c,event:"operation.cancel",tenant:s,site:i,subject:l,actor:{kind:"token",name:f}},y(s,i,l,d`o.state = 'queued' AND ${E}`),w=>[d`UPDATE operations SET state = 'cancelled', updated = ${$} WHERE id = ${l} AND ${w}`])},expire({claimId:c,actor:s,tenant:i,site:l,operationId:f}){return A({actor:s,tenant:i,site:l,operationId:f},{actor:"id",...m,operationId:"uuid"}),u({claimId:c,event:"operation.expire",tenant:i,site:l,subject:f,actor:s},y(i,l,f,d`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${$})`),E=>[d`UPDATE operations SET state = 'expired', updated = ${$} WHERE id = ${f} AND ${E}`])},claim({claimId:c,tenant:s,site:i,operationId:l,approvalId:f,configRevision:E}){A({tenant:s,site:i,operationId:l,approvalId:f,configRevision:E},{...m,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let w=Oe({token:d`a.approver_token`,tenant:d`a.tenant`,principal:d`a.approver`,site:d`a.site`,action:N.approve});return u({claimId:c,event:"operation.claim",tenant:s,site:i,subject:l,actor:{kind:"approval",name:f}},y(s,i,l,ae(p,fn,ze,mt,Be,mn,d`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${f} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${$}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${w})`)),T=>[d`UPDATE approvals SET consumed_at = ${$}, consumed_claim = ${c}
          WHERE id = ${f} AND consumed_at IS NULL AND ${T}`,d`UPDATE operations SET state = 'running', run_claim = ${c}, updated = ${$}
          WHERE id = ${l} AND state = 'queued' AND ${T}`])},finish({claimId:c,actor:s,tenant:i,site:l,operationId:f,runClaimId:E,state:w,result:T}){return A({actor:s,tenant:i,site:l,operationId:f,runClaimId:E},{actor:"id",...m,operationId:"uuid",runClaimId:"uuid"}),w!=="unknown"&&A({state:w},{state:"outcome"}),u({claimId:c,event:"operation."+w,tenant:i,site:l,subject:f,actor:s},y(i,l,f,d`o.state = 'running' AND o.run_claim = ${E}`),O=>[d`UPDATE operations SET state = ${w}, result = ${JSON.stringify(Re(T))}, updated = ${$}
          WHERE id = ${f} AND state = 'running' AND ${O}`])},completeTest({claimId:c,tenant:s,site:i,operationId:l,runClaimId:f}){return A({tenant:s,site:i,operationId:l,runClaimId:f},{...m,operationId:"uuid",runClaimId:"uuid"}),u({claimId:c,event:"operation.completed",tenant:s,site:i,subject:l,actor:{kind:"service",name:"test-change"}},y(s,i,l,d`o.state = 'running' AND o.run_claim = ${f}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[d`UPDATE operations SET state = 'completed', result = ${JSON.stringify(Re({code:0,ok:!0}))},
        updated = ${$} WHERE id = ${l} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:c,site:s}){A({tenant:c,site:s},m);try{let i=await h(d`SELECT id, run_claim FROM operations WHERE tenant = ${c} AND site = ${s}
          AND state = 'running' AND required_action = ${N.testChange}`);return i?await U.completeTest({claimId:ie(),tenant:c,site:s,operationId:i.id,runClaimId:i.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:c,actor:s,tenant:i,site:l,operationId:f}){return A({actor:s,tenant:i,site:l,operationId:f},{actor:"id",...m,operationId:"uuid"}),u({claimId:c,event:"operation.recover",tenant:i,site:l,subject:f,actor:s},y(i,l,f,d`o.state = 'running'`),E=>[d`UPDATE operations SET state = 'unknown', updated = ${$}
          WHERE id = ${f} AND state = 'running' AND ${E}`])},settle({claimId:c,actor:s,tenant:i,site:l,operationId:f,state:E}){return A({actor:s,tenant:i,site:l,operationId:f,state:E},{actor:"id",...m,operationId:"uuid",state:"outcome"}),u({claimId:c,event:"operation.settle",tenant:i,site:l,subject:f,actor:s},y(i,l,f,d`o.state = 'unknown'`),w=>[d`UPDATE operations SET state = ${E}, updated = ${$}
          WHERE id = ${f} AND state = 'unknown' AND ${w}`])}},W={issue({claimId:c,tenant:s,site:i,operationId:l,approverDigest:f,configRevision:E,ttl:w}){A({tenant:s,site:i,operationId:l,approverDigest:f,configRevision:E},{...m,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let T=we(w,ne.approval),O=pn(f);return u({claimId:c,event:"approval.issue",tenant:s,site:i,subject:l,actor:{kind:"token",name:f}},y(s,i,l,ae(p,ze,fn,mt,Be,Oe({token:f,tenant:s,principal:O,site:i,action:N.approve}),d`${O} <> o.principal`)),P=>[d`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${c}, ${O}, o.principal, o.tenant, o.site, o.id, ${T},
            o.digest, ${E}, o.required_action, o.requester_token, ${f}
          FROM operations o WHERE o.id = ${l} AND ${P}`])}},F=(c,s,i)=>d`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${c} AND e.site = ${s} AND e.state = 'active' AND e.revision = ${i})`,B=(c,s,i)=>d`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${i} AND l.tenant = ${c} AND l.site = ${s} AND l.used_claim IS NULL
      AND l.expires_at > ${$} AND ${F(c,s,d`l.enrollment_revision`)})`,k=(c,s,i)=>d`UPDATE challenges SET used_claim = ${s}
    WHERE digest = ${c} AND used_claim IS NULL AND ${i}`;function v(c,s){let{claimId:i,tenant:l,site:f,operationId:E,challengeDigest:w,credentialId:T,signCount:O,backupState:P}=s;A({tenant:l,site:f,operationId:E,challengeDigest:w,credentialId:T,signCount:O,backupState:P},{...m,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let J=c==="confirm",X=d`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${T} AND k.enabled = 1
      AND (${O} > k.sign_count OR (${O} = 0 AND k.sign_count = 0)))`,se=d`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${w}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${c} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${$})`,Q=[ze,Be,X,se],K=d`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${T} AND g.action = o.required_action)`;return J&&Q.push(p,Ea,K,mt,mn),u({claimId:i,event:"operation."+c,tenant:l,site:f,subject:E,actor:{kind:"passkey",name:T}},y(l,f,E,ae(...Q)),de=>[k(w,i,de),d`UPDATE passkeys SET sign_count = ${O}, backup_state = ${Number(P)}
        WHERE tenant = ${l} AND site = ${f} AND credential_id = ${T} AND ${de}`,J?d`UPDATE operations SET state = 'running', run_claim = ${i}, updated = ${$}
          WHERE id = ${E} AND state = 'queued' AND ${de}`:d`UPDATE operations SET state = 'refused', updated = ${$}
          WHERE id = ${E} AND state = 'queued' AND ${de}`])}let M=c=>d`${c} AND used_claim IS NULL AND expires_at > ${$}`,z=c=>d`(SELECT count(*) FROM challenges WHERE ${M(c)}) < ${ta}`,G=c=>({optional:d`DELETE FROM challenges WHERE ${c} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${$} ORDER BY expires_at LIMIT ${oa})`}),V={issue({claimId:c,actor:s,tenant:i,site:l,purpose:f,digest:E,ttl:w,operationId:T=null,linkDigest:O=null}){A({actor:s,tenant:i,site:l,digest:E},{actor:"id",...m,digest:"digest"});let P=we(w,ne.challenge),J={claimId:c,event:"challenge."+f,tenant:i,site:l,subject:E,actor:{kind:"page",name:s}};if(f==="register"&&T===null)return A({linkDigest:O},{linkDigest:"digest"}),u(J,d`${B(i,l,O)} AND ${z(d`link_digest = ${O}`)}`,X=>[G(X),d`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${f}, l.digest, l.enrollment_revision, ${P}
            FROM registration_links l WHERE l.digest = ${O} AND ${X}`]);if(!["confirm","refuse"].includes(f)||O!==null)throw new Error("Invalid store input: purpose");return A({operationId:T},{operationId:"uuid"}),u(J,y(i,l,T,ae(ze,Be,d`o.enrollment_revision IS NOT NULL`,z(d`operation_id = ${T}`))),X=>[G(X),d`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${f}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${P}
          FROM operations o WHERE o.id = ${T} AND ${X}`])},async retryAfter(c,s,{operationId:i=null,linkDigest:l=null}){if(A({tenant:c,site:s},m),i===null==(l===null))throw new Error("Invalid store input: operationId or linkDigest");i===null?A({linkDigest:l},{linkDigest:"digest"}):A({operationId:i},{operationId:"uuid"});let f=i===null?d`link_digest = ${l}`:d`operation_id = ${i}`;return(await h(d`SELECT min(expires_at) - ${$} AS wait FROM challenges
        WHERE tenant = ${c} AND site = ${s} AND ${M(f)} AND NOT ${z(f)}`)).wait},async startedWith({tenant:c,site:s,operationId:i,challengeDigest:l,credentialId:f}){return A({tenant:c,site:s,operationId:i,challengeDigest:l,credentialId:f},{...m,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await h(d`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${i} AND o.tenant = ${c} AND o.site = ${s}
          AND c.digest = ${l}
          AND a.actor = ${"passkey:"+f}`)!=null},confirm:c=>v("confirm",c),refuse:c=>v("refuse",c)},oe=(c,s,i,l)=>d`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${i} AND r.tenant = ${c} AND r.site = ${s} AND r.state = 'pending' AND ${l})`,Ie={get:(c,s,i)=>h(d`SELECT * FROM passkeys WHERE tenant = ${c}
      AND site = ${s} AND credential_id = ${i}`),list:(c,s)=>g(d`SELECT * FROM passkeys WHERE tenant = ${c} AND site = ${s} ORDER BY created, credential_id`),pending:(c,s)=>g(d`SELECT * FROM pending_registrations WHERE tenant = ${c} AND site = ${s}
      AND state = 'pending' AND expires_at > ${$} ORDER BY expires_at, id`),issueLink({claimId:c,actor:s,tenant:i,site:l,principal:f,digest:E,ttl:w}){A({actor:s,tenant:i,site:l,principal:f,digest:E},{actor:"id",...m,principal:"id",digest:"digest"});let T=we(w,ne.link);return u({claimId:c,event:"passkey.link",tenant:i,site:l,subject:E,actor:s},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${f})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${l} AND state = 'active')`,O=>[d`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${f}, e.revision, ${T}
          FROM enrollments e WHERE e.tenant = ${i} AND e.site = ${l} AND ${O}`])},async register({claimId:c,tenant:s,site:i,linkDigest:l,challengeDigest:f,credentialId:E,publicKey:w,signCount:T,backupEligible:O,backupState:P,ttl:J}){A({tenant:s,site:i,linkDigest:l,challengeDigest:f,credentialId:E,publicKey:w,signCount:T,backupEligible:O,backupState:P},{...m,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let X=we(J,ne.registration),se=await gt(w);return u({claimId:c,event:"passkey.register",tenant:s,site:i,subject:c,actor:{kind:"link",name:l}},ae(B(s,i,l),d`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${f}
        AND c.purpose = 'register' AND c.link_digest = ${l} AND c.tenant = ${s} AND c.site = ${i}
        AND c.used_claim IS NULL AND c.expires_at > ${$})`),Q=>[k(f,c,Q),d`UPDATE registration_links SET used_claim = ${c}
          WHERE digest = ${l} AND used_claim IS NULL AND ${Q}`,d`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${c}, l.digest, l.tenant, l.site, l.principal, ${E}, ${w}, ${se},
            ${T}, ${Number(O)}, ${Number(P)}, l.enrollment_revision, ${X}, 'pending'
          FROM registration_links l WHERE l.digest = ${l} AND ${Q}`])},accept({claimId:c,actor:s,tenant:i,site:l,pendingId:f,code:E}){return A({actor:s,tenant:i,site:l,pendingId:f,code:E},{actor:"id",...m,pendingId:"uuid",code:"id"}),u({claimId:c,event:"passkey.accept",tenant:i,site:l,subject:f,actor:s},oe(i,l,f,d`r.short_code = ${E} AND r.expires_at > ${$}
          AND ${F(i,l,d`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),w=>[d`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${f} AND state = 'pending' AND ${w}`,d`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${$}
            FROM pending_registrations r WHERE r.id = ${f} AND ${w}`])},refuse({claimId:c,actor:s,tenant:i,site:l,pendingId:f}){return A({actor:s,tenant:i,site:l,pendingId:f},{actor:"id",...m,pendingId:"uuid"}),u({claimId:c,event:"passkey.refuse",tenant:i,site:l,subject:f,actor:s},oe(i,l,f,d`1 = 1`),E=>[d`UPDATE pending_registrations SET state = 'refused' WHERE id = ${f} AND ${E}`])},disable({claimId:c,actor:s,tenant:i,site:l,credentialId:f}){A({actor:s,tenant:i,site:l,credentialId:f},{actor:"id",...m,credentialId:"blob"});let E=d`tenant = ${i} AND site = ${l} AND credential_id = ${f}`;return u({claimId:c,event:"passkey.disable",tenant:i,site:l,subject:f,actor:s},d`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,w=>[d`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${w}`])},enable({claimId:c,actor:s,tenant:i,site:l,credentialId:f,host:E}){A({actor:s,tenant:i,site:l,credentialId:f,host:E},{actor:"id",...m,credentialId:"blob",host:"host"});let w=d`k.tenant = ${i} AND k.site = ${l} AND k.credential_id = ${f}`,T=d`json_extract(r.subject, '$[2]')`;return u({claimId:c,event:"passkey.enable",tenant:i,site:l,subject:f,actor:s},d`EXISTS (SELECT 1 FROM passkeys k WHERE ${w} AND k.enabled = 0
          AND (SELECT ${T} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${E}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${T} <> ${E}
            AND r.at > k.created - ${sa})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,O=>[d`UPDATE passkeys AS k SET enabled = 1 WHERE ${w} AND ${O}`])}},Ce=c=>d`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${c})`,Ae=(c,s)=>d`UPDATE writer_authority SET generation = ${n+1}, phase = ${c}
    WHERE singleton = 1 AND ${s}`,Le=(c,s)=>{if(A({other:c,snapshot:s},{other:"id",snapshot:"digest"}),c===t)throw new Error("Invalid store input: other");return JSON.stringify([c,s])},br={get:()=>h(d`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:c,actor:s}){return A({actor:s},{actor:"id"}),u({claimId:c,event:"writer.initialize",subject:t+"/1",actor:s},d`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,i=>[d`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${i}`],d`1 = 1`)},advance({claimId:c,actor:s,phase:i,idle:l=!1}){if(A({actor:s,idle:l},{actor:"id",idle:"flag"}),!["active","paused"].includes(i))throw new Error("Invalid store input: phase");return u({claimId:c,event:"writer."+i,subject:t+"/"+(n+1),actor:s},d`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${ln} AND (${+!l} = 1 OR ${dn})`,f=>[Ae(i,f)],d`1 = 1`)}},kr={retire({claimId:c,actor:s,destination:i,snapshot:l,last:f}){return A({actor:s,last:f},{actor:"id",last:"digest"}),u({claimId:c,event:"writer.moved",subject:Le(i,l),actor:s},d`${ln} AND ${dn} AND ${qe(f)}`,E=>[Ae("paused",E),un(E)],Ce("paused"))},open({claimId:c,actor:s,source:i,snapshot:l,last:f}){return A({actor:s,last:f},{actor:"id",last:"digest"}),u({claimId:c,event:"writer.open",subject:Le(i,l),actor:s},d`${Xe} = 'store.restore' AND ${qe(f)}`,E=>[Ae("active",E)],Ce("paused"))},abandon({claimId:c,actor:s,source:i,snapshot:l,last:f,phase:E}){return A({actor:s,last:f},{actor:"id",last:"digest"}),u({claimId:c,event:"writer.abandoned",subject:Le(i,l),actor:s},d`${Xe} IN ('store.restore', 'writer.open') AND ${qe(f)}`,w=>[Ae("paused",w),un(w)],Ce(E))},reclaim({claimId:c,actor:s,destination:i,snapshot:l,last:f}){return A({actor:s,last:f},{actor:"id",last:"digest"}),u({claimId:c,event:"writer.reclaimed",subject:Le(i,l),actor:s},d`${Xe} = 'writer.moved' AND ${qe(f)}`,E=>[Ae("active",E)],Ce("paused"))}};async function wr(c){A({claimId:c},{claimId:"uuid"});try{let s=await h(d`SELECT event, subject FROM audit WHERE claim_id = ${c}`);return s?{kind:"won",claimId:c,event:s.event,subject:s.subject}:{kind:"unknown",claimId:c}}catch{return{kind:"unknown",claimId:c}}}let Sr={list:c=>g(d`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${c} ORDER BY a.seq`),async verify({pageSize:c=500,count:s=null}={}){A({pageSize:c},{pageSize:"positive"}),s!==null&&A({count:s},{count:"positive"});let i=ma,l=0;for(;;){let f=s===null?c:Math.min(c,s-i.count),E=await g(d`SELECT * FROM audit WHERE seq > ${l} ORDER BY seq LIMIT ${f}`);for(let w of E){let T=await ha(i,w);if(T.reason)return{ok:!1,seq:w.seq,claimId:w.claim_id,reason:T.reason};i=T,l=w.seq}if(i.count===s)return{ok:!0,...i};if(E.length<f)return s!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...i}}}};return{steps:kr,store:{auth:Fe((c,s)=>g({sql:c,params:s})," AND expires_at > "+$.sql),tenants:S,principals:D,sites:j,tokens:L,grants:x,enrollments:I,policies:C,operations:U,approvals:W,challenges:V,passkeys:Ie,writers:br,audit:Sr,resolve:wr}}}var Je=(e,t)=>ya(e,t).store;var De=Object.freeze([ve]),he=1024,ba=36e5,re=(e,t)=>[e,{error:{kind:t}}];async function Et(e){let t=e.body?.getReader(),n=new Uint8Array(he),r=0;for(;t;){let{done:a,value:o}=await t.read();if(a)break;if(r+o.length>he)return t.cancel().catch(()=>{}),null;n.set(o,r),r+=o.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,r))}async function bn(e,t){if(new URL(e.url).search)return re(400,"invalid_query");let n;try{n=await Et(e)}catch{return re(400,"invalid_request")}return n===null?re(413,"too_large"):t.includes(n)?null:re(400,"invalid_request")}async function ka(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),r=>r.toString(16).padStart(2,"0")).join("")}async function kn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var yt=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function wn(e,{tenant:t,site:n,caller:r,request:a}){if(a.headers.get("content-type")!=="application/json")return re(415,"unsupported_media_type");let o=await bn(a,De);if(o)return o;let p=a.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(p))return re(400,"invalid_idempotency_key");let g=await e.enrollments.get(t,n),h=await e.policies.get(t,n),b=await kn(e,e.operations.submit({claimId:ie(),tenant:t,site:n,key:p,request:De[0],action:N.testChange,requesterDigest:r.digest,ttl:ba,changeId:await ka(r.principal,p),enrollmentRevision:g?.revision??1,policyRevision:h?.revision??1}));if(b.kind==="won")return[201,{operationId:b.claimId,state:"queued"}];if(b.kind==="existing")return[200,{operationId:b.operation.id,state:b.operation.state}];if(b.kind==="limited")return[...re(429,"limited"),{"retry-after":String(Math.ceil(b.retryAfter/1e3))}];let u={conflict:409,refused:409,unsupported:409}[b.kind];return u?re(u,b.kind):re(503,"store_unavailable")}async function Sn(e,{tenant:t,site:n,id:r,caller:a,request:o}){let p=await bn(o,[""]);if(p)return p;let g=await e.operations.get(t,n,r);if(!yt(g,a))return re(404,"not_found");let h=[200,{operationId:r,state:"cancelled"}];if(g.state==="cancelled")return h;let{kind:b}=await kn(e,e.operations.cancel({claimId:ie(),tenant:t,site:n,operationId:r,requesterDigest:a.digest}));return b==="won"?h:b==="refused"?re(409,"refused"):re(503,"store_unavailable")}var wa=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,Sa={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},Aa=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function vn(e){let t=wa.exec(new URL(e.url).pathname);if(!(!t||e.method!==Sa[t[2]]))return{tenant:t[1],name:t[2]}}var An=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],bt=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],Z=(e,t)=>[e,{error:{kind:t}}],Rn=(e,t)=>{let n=e.filter(r=>r.action===t);return{tenantWide:n.some(r=>r.site===null),sites:[...new Set(n.map(r=>r.site).filter(r=>r!==null))].sort()}};function Ta(e,t,{auth:n,siteStatus:r,writeStore:a,preflight:o}){let p={[N.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!r,"site"]],[N.preflight]:[["site.add.preflight",!!o?.available(t),"tenant"]],[N.operationsRead]:[["operations.read",!0,"site"]],[N.testChange]:[["operations.test_change",!!a,"site"]]},g=[];for(let h of[...new Set(e.map(b=>b.action))].sort()){let b=Rn(e,h);for(let[u,m,y]of p[h]??[[h,!1]]){let S=m?y==="tenant"&&!b.tenantWide?"tenant_grant_needed":y==="site"&&!b.sites.length?"site_grant_needed":void 0:"not_served";g.push({capability:u,action:h,...b,support:S?"unavailable":"available",...S&&{reason:S}})}}return{capabilities:g}}async function Na(e,t,n){if(new URL(e.url).search)return Z(400,"invalid_query");if(!n?.available(t))return Z(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return Z(415,"unsupported_media_type");let r,a;try{r=await Et(e)}catch{return Z(400,"invalid_input")}if(r===null)return[413,{error:{kind:"too_large",limit:he}}];if(!Aa.test(r))return Z(400,"invalid_input");try{a=JSON.parse(r)}catch{return Z(400,"invalid_input")}let o=await n.run(t,{name:a.name},{signal:e.signal});return o.kind==="preflight"?[200,{kind:"preflight",...o.result}]:o.kind==="invalid_input"?Z(400,"invalid_input"):o.kind==="limited"?Z(429,"limited"):Z(503,o.kind==="busy"?"busy":"unavailable")}async function $n(e,t,n){let{auth:r,preflight:a,ready:o}=n,{tenant:p,name:g}=e;try{await o()}catch{return Z(503,"store_unavailable")}if(g==="preflights/site-add"){let u=await $e(r,An(t),{tenant:p,site:null,action:N.preflight});if(!u.allowed)return bt(u);try{return await Na(t,p,a)}catch{return Z(503,"unavailable")}}let h=await sn(r,An(t),p);if(!h.allowed)return bt(h);let b=Rn(h.grants,N.siteRead);if(g==="sites"&&!b.tenantWide&&!b.sites.length)return bt({kind:"forbidden"});if(new URL(t.url).search||t.body)return Z(400,"invalid_query");if(g==="capabilities")return[200,Ta(h.grants,p,n)];if(typeof r.sites!="function")return Z(501,"capability_unavailable");try{return[200,{sites:(await r.sites(p)).filter(m=>b.tenantWide||b.sites.includes(m)).map(m=>({siteId:m}))}]}catch{return Z(503,"store_unavailable")}}var xe={type:"string"},kt=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),Tn=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),Nn={403:{description:"Refused"},503:{description:"Store unavailable"}},_n={name:"tenant",in:"path",required:!0,schema:xe};function On(e){let t="/api/v1/tenants/{tenant}/",n=(a,o)=>({get:{operationId:a,parameters:[_n],security:[{bearer:[]}],responses:{200:Tn("Success",o),400:{description:"Unexpected query or request body"},...Nn}}}),r={[t+"capabilities"]:n("listCapabilities",kt({capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:xe,action:xe,tenantWide:{type:"boolean"},sites:{type:"array",items:xe},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}})),[t+"sites"]:n("listSites",kt({sites:{type:"array",items:kt({siteId:xe})}}))};return e&&(r[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[_n],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:Tn("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...Nn,413:{description:"Body above "+he+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),r}var Dn=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,xn=String.raw`export const TEXT_LIMIT = 200;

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
`,In=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,Cn=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var Ln="([A-Za-z0-9_-]{1,256})";var Mn=new RegExp("^/passkeys/register/"+Ln+"/"+Ln+"$");async function Hn(e,{tenant:t,site:n,operationId:r}){try{let a=await e.operations.get(t,n,r);if(a?.required_action!==N.testChange)return{kind:"refused"};if(a.state==="completed")return{kind:"completed"};if(a.state!=="running")return{kind:"refused"};let{kind:o}=await e.operations.completeTest({claimId:ie(),tenant:t,site:n,operationId:r,runClaimId:a.run_claim});return o==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,r)).state==="completed"?"completed":o}}catch{return{kind:"unavailable"}}}var fe=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},_=(e,t)=>{if(!e)throw new fe(t)};function Ee(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function ge(e){_(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return _(Ee(t)===e,"malformed"),t}var Wn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),St=(e,t)=>e.length===t.length&&e.every((n,r)=>n===t[r]);function Ke(e,t,n){_(n<8&&t<e.length,"malformed");let r=e[t]>>5,a=e[t]&31,o=t+1,p=a;if(r===7)return _(a>=20&&a<=22,"malformed"),[[!1,!0,null][a-20],o];if(a>=24){_(a<=26,"malformed");let b=1<<a-24;_(o+b<=e.length,"malformed"),p=0;for(let u of e.subarray(o,o+b))p=p*256+u;_(p>=[24,256,65536][a-24],"malformed"),o+=b}if(r===0)return[p,o];if(r===1)return[-1-p,o];if(r===2||r===3){_(p<=e.length-o,"malformed");let b=e.subarray(o,o+p);return[r===2?b:Pn(b),o+p]}_(r!==6,"malformed");let g=()=>{let[b,u]=Ke(e,o,n+1);return o=u,b};if(r===4){let b=[];for(let u=0;u<p;u++)b.push(g());return[b,o]}let h=new Map;for(let b=0;b<p;b++){let u=g();_(["string","number"].includes(typeof u)&&!h.has(u),"malformed"),h.set(u,g())}return[h,o]}function Fn(e){let[t,n]=Ke(e,0,0);return _(n===e.length,"malformed"),t}function Pn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new fe("malformed")}}function Un(e,{type:t,challenge:n,origin:r}){let a=Pn(e),o;try{o=JSON.parse(a)}catch{throw new fe("malformed")}_(o!==null&&typeof o=="object"&&!Array.isArray(o)&&JSON.stringify(o)===a.replaceAll("\\/","/"),"malformed"),_(o.type===t,"type"),_(typeof n=="string"&&n.length>0&&o.challenge===n,"challenge"),_(typeof r=="string"&&o.origin===r,"origin"),_((o.crossOrigin===void 0||o.crossOrigin===!1)&&o.topOrigin===void 0,"cross_origin")}async function qn(e,t,n){_(e.length>=37,"malformed"),_(typeof t=="string"&&t.length>0&&St(e.subarray(0,32),await Wn(new TextEncoder().encode(t))),"rp_id");let r=e[32];_(r&1,"user_presence"),_(r&4,"user_verification");let a=!!(r&8),o=!!(r&16);_(a||!o,"backup_flags");let p=new DataView(e.buffer,e.byteOffset).getUint32(33);_(!!(r&64)===n,"malformed");let g={signCount:p,backupEligible:a,backupState:o},h=37;if(n){_(e.length>=55,"malformed");let b=e[53]*256+e[54];h=55+b,_(b>=1&&b<=1023&&h<e.length,"credential_id"),g.credentialId=e.subarray(55,h);let[,u]=Ke(e,h,0);g.publicKey=e.subarray(h,u),h=u}if(r&128){let[b,u]=Ke(e,h,0);_(b instanceof Map,"malformed"),h=u}return _(h===e.length,"malformed"),g}var wt=2n**256n-2n**224n+2n**192n+2n**96n-1n,_a=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,jn=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function va(e,t){return e<wt&&t<wt&&(t*t-e*e*e+3n*e-_a)%wt===0n}async function Bn(e){let t=Fn(e);_(t instanceof Map,"public_key");let n=(h,b)=>{let u=t.get(h);return _(u instanceof Uint8Array&&(b===void 0||u.length===b),"public_key"),u},r=t.get(3);_(r===-7||r===-257,"algorithm");let a,o,p,g;if(r===-7){_(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let h=n(-2,32),b=n(-3,32);_(va(jn(h),jn(b)),"public_key"),a="raw",o=Uint8Array.from([4,...h,...b]),p={name:"ECDSA",namedCurve:"P-256"}}else{let h=n(-1),b=n(-2);g=h.length,_(t.size===4&&t.get(1)===3&&h.length>=256&&h.length<=512&&h[0]>=(h.length===256?128:1)&&h.at(-1)%2===1&&St(b,[1,0,1]),"public_key"),a="jwk",o={kty:"RSA",n:Ee(h),e:Ee(b)},p={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:r,signatureLength:g,key:await crypto.subtle.importKey(a,o,p,!1,["verify"])}}catch{throw new fe("public_key")}}function Ra(e){let t=new Uint8Array(64);_(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let r of[32,64]){let a=e[n+1],o=e.subarray(n+2,n+2+a);_(e[n]===2&&a>=1&&a<=33&&o.length===a,"signature");let p=o[0]===0;_(o[0]<128&&(p?a>1&&o[1]>=128:a<=32),"signature");let g=p?o.subarray(1):o;t.set(g,r-g.length),n+=2+a}return _(n===e.length,"signature"),t}async function $a(e,t,n){let{algorithm:r,signatureLength:a,key:o}=await Bn(e),p;r===-7?p=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},o,Ra(t),n):(_(t.length===a,"signature"),p=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",o,t,n)),_(p===!0,"signature")}async function zn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:r,origin:a,rpId:o}){Un(ge(t),{type:"webauthn.create",challenge:r,origin:a});let p=Fn(ge(n));_(p instanceof Map&&p.size===3&&typeof p.get("fmt")=="string"&&p.get("attStmt")instanceof Map&&p.get("authData")instanceof Uint8Array,"malformed");let g=await qn(p.get("authData"),o,!0);return _(St(g.credentialId,ge(e)),"credential_id"),await Bn(g.publicKey),{credentialId:e,publicKey:Ee(g.publicKey),signCount:g.signCount,backupEligible:g.backupEligible,backupState:g.backupState}}async function Xn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:r,challenge:a,origin:o,rpId:p,passkey:g}){_(typeof g?.credentialId=="string"&&e===g.credentialId,"credential_id");let h=ge(t),b=ge(n);Un(h,{type:"webauthn.get",challenge:a,origin:o});let{signCount:u,backupEligible:m,backupState:y}=await qn(b,p,!1);_(m===g.backupEligible,"backup_flags");let S=new Uint8Array(b.length+32);return S.set(b),S.set(await Wn(h),b.length),await $a(ge(g.publicKey),ge(r),S),_(u>g.signCount||u===0&&g.signCount===0,"counter"),{signCount:u,backupState:y}}var Oa=Object.freeze(["register","confirm","refuse"]),Da=Oa.slice(1),At=()=>Ee(crypto.getRandomValues(new Uint8Array(32))),Jn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ye=async e=>Array.from(await Jn(e),t=>t.toString(16).padStart(2,"0")).join(""),Ze=/^[A-Za-z0-9_-]{43}$/,Gn=/^[A-Za-z0-9_-]{1,256}$/,xa=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Tt(e,t,...n){return Ee(await Jn(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Ia(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var Qe=class extends Error{},Y=(e,t)=>{if(!e)throw new Qe(t)},Ye=e=>async t=>{try{return await e(t)}catch(n){return n instanceof Qe?{kind:"refused",reason:n.message}:n instanceof fe?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Kn({store:e,origin:t,rpId:n,accepts:r=[N.testChange]}){let a=new URL(t);if(a.origin!==t||a.hostname!==n||a.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function o(u){let m=await u;return m.kind==="unknown"&&(m=await e.resolve(m.claimId)),m.kind}async function p(u,m,y,S){let R=await o(u);if(R==="won")return null;if(R!=="refused")return{kind:R};let D=await e.challenges.retryAfter(m,y,S);return Y(D!==null,"store"),{kind:"limited",retryAfter:D}}async function g(u,m){Y(Gn.test(u)&&Gn.test(m),"input");let y=await e.enrollments.get(u,m);return Y(y?.state==="active","enrollment"),Y(Ia(y.admin_origin,n),"admin_host"),y}async function h(u,m,y,S){Y(Da.includes(S),"purpose"),Y(xa.test(y),"input");let R=await e.operations.get(u,m,y);return Y(R&&r.includes(R.required_action),"operation"),R}let b=(u,m,y)=>Tt(u,m,y.tenant,y.site,y.id,y.digest,y.enrollment_revision,y.policy_revision);return Object.freeze({origin:t,beginRegistration:Ye(async({tenant:u,site:m,link:y})=>{Y(Ze.test(y),"input");let S=await g(u,m),R=At(),D=await ye(y),j=await Tt(R,"register",u,m,D),L=await p(e.challenges.issue({claimId:ie(),actor:"passkey-page",tenant:u,site:m,purpose:"register",digest:await ye(j),linkDigest:D,ttl:ne.challenge}),u,m,{linkDigest:D});return L||{kind:"ok",nonce:R,adminOrigin:S.admin_origin,options:{challenge:j,rp:{id:n,name:"Pagefeather management at "+a.host},user:{id:At(),name:m,displayName:m},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:ne.challenge}}}),finishRegistration:Ye(async({tenant:u,site:m,link:y,nonce:S,credentialId:R,clientDataJSON:D,attestationObject:j})=>{Y(Ze.test(y)&&Ze.test(S),"input"),await g(u,m);let L=await ye(y),H=await Tt(S,"register",u,m,L),x=await zn({credentialId:R,clientDataJSON:D,attestationObject:j,challenge:H,origin:t,rpId:n}),I=ie(),C=await o(e.passkeys.register({claimId:I,tenant:u,site:m,linkDigest:L,challengeDigest:await ye(H),...x,ttl:ne.registration}));return Y(C!=="refused","store"),C!=="won"?{kind:C}:{kind:"ok",pendingId:I,shortCode:await gt(x.publicKey)}}),beginDecision:Ye(async({tenant:u,site:m,operationId:y,purpose:S})=>{let R=await g(u,m),D=await h(u,m,y,S),j=await e.policies.get(u,m),L=At(),H=await b(L,S,D),x=await p(e.challenges.issue({claimId:ie(),actor:"passkey-page",tenant:u,site:m,purpose:S,digest:await ye(H),operationId:y,ttl:ne.challenge}),u,m,{operationId:y});return x||{kind:"ok",nonce:L,options:{challenge:H,rpId:n,allowCredentials:[],userVerification:"required",timeout:ne.challenge},change:{operationId:y,changeId:D.change_id,action:D.required_action,request:JSON.parse(D.request),digest:D.digest,created:D.created,expiresAt:D.expires_at,adminOrigin:R.admin_origin,onePersonConfirms:j?.self_confirm===1}}}),finishDecision:Ye(async({tenant:u,site:m,operationId:y,purpose:S,nonce:R,credentialId:D,clientDataJSON:j,authenticatorData:L,signature:H})=>{Y(Ze.test(R),"input");let x=await g(u,m),I=await h(u,m,y,S),C=await e.passkeys.get(u,m,D);Y(C?.enabled===1,"passkey");let U=await b(R,S,I),W=S==="confirm"&&I.required_action===N.testChange&&["running","completed"].includes(I.state),{signCount:F,backupState:B}=await Xn({credentialId:D,clientDataJSON:j,authenticatorData:L,signature:H,challenge:U,origin:t,rpId:n,passkey:{credentialId:C.credential_id,publicKey:C.public_key,signCount:W?0:C.sign_count,backupEligible:C.backup_eligible===1}});if(W)Y(await e.challenges.startedWith({tenant:u,site:m,operationId:y,challengeDigest:await ye(U),credentialId:D}),"store");else{S==="confirm"&&await e.operations.completeLeftTest({tenant:u,site:m});let v=await o(e.challenges[S]({claimId:ie(),tenant:u,site:m,operationId:y,challengeDigest:await ye(U),credentialId:D,signCount:F,backupState:B}));if(Y(v!=="refused","store"),v!=="won")return{kind:v}}let k="refused";return S==="confirm"&&(k=(await Hn(e,{tenant:u,site:m,operationId:y})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:y,changeId:I.change_id,state:k,final:k!=="running",adminOrigin:x.admin_origin}})})}var Ca={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Zn=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),le=(e,t)=>Zn(Ca[e],{error:{kind:e,retryAfter:t}}),Yn=()=>le("unavailable"),La=16384;async function Ma(e){let t=e.body?.getReader(),n=[],r=0;for(;t;){let{done:p,value:g}=await t.read();if(p)break;if(r+=g.length,r>La)return t.cancel().catch(()=>{}),null;n.push(g)}let a=new Uint8Array(r),o=0;for(let p of n)a.set(p,o),o+=p.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(a)}var Ve=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(r,{flow:a,params:{tenant:o,site:p}}){if(r.method!=="POST")return le("method_not_allowed");if(r.headers.has("authorization")||new URL(r.url).search)return le("invalid_request");if(r.headers.get("sec-fetch-site")!=="same-origin"||r.headers.get("origin")!==a.origin)return le("wrong_origin");if(r.headers.get("content-type")!=="application/json")return le("unsupported_media_type");let g;try{let m=await Ma(r);if(m===null)return le("too_large");if(g=JSON.parse(m),JSON.stringify(g)!==m||Object.keys(g).sort().join()!==[...n].sort().join()||!Object.values(g).every(y=>typeof y=="string"))return le("invalid_request")}catch{return le("invalid_request")}let h=await a[t]({...g,tenant:o,site:p});if(h.kind!=="ok")return le(h.kind,h.retryAfter);let{kind:b,...u}=h;return Zn(200,u)}}),Vn=Object.freeze([Ve("registration/begin","beginRegistration",["link"]),Ve("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Ve("decision/begin","beginDecision",["operationId","purpose"]),Ve("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var Ha=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),Nt="text/javascript; charset=utf-8",ja=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",Dn]],["/assets/pages/ui.js",[Nt,xn]],["/assets/pages/register.js",[Nt,In]],["/assets/pages/confirm.js",[Nt,Cn]]]),Wa={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},be=e=>String(e).replace(/[&<>"']/g,t=>Wa[t]);function er({title:e,module:t,data:n,main:r}){let a=Object.entries(n).map(([o,p])=>" data-"+o+'="'+be(p)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${be(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${be(t)}"><\/script>
</head>
<body>
<main${a.join("")}>
<h1>${be(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${r}
</main>
</body>
</html>
`}var tr=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",nr=(e,t)=>`<dt>Tenant</dt><dd class="stored">${be(e)}</dd>
<dt>Site</dt><dd class="stored">${be(t)}</dd>`,Fa=(e,t,n)=>er({title:"Register a passkey",module:"register.js",data:{api:tr(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${be(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${nr(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),Pa=(e,t,n)=>er({title:"Confirm a change",module:"confirm.js",data:{api:tr(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${nr(e,t)}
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
</section>`}),et="([A-Za-z0-9_-]{1,256})",Ua="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",qa=new RegExp("^/changes/"+et+"/"+et+"/"+Ua+"$"),Ba=Vn.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",et).replace("{site}",et)+"$")})),rr=(e,t)=>new Response(t,{headers:{...Ha,"content-type":e}}),Qn=e=>rr("text/html; charset=utf-8",e);function ar({flow:e,ready:t=async()=>{}}){return async n=>{let r=new URL(n.url).pathname;for(let{route:p,pattern:g}of Ba){let h=g.exec(r);if(h){try{await t()}catch{return Yn()}return await p.handle(n,{flow:e,params:{tenant:h[1],site:h[2]}})}}if(n.method!=="GET")return null;let a=ja.get(r);if(a)return rr(...a);let o=Mn.exec(r);return o?Qn(Fa(e,o[1],o[2])):(o=qa.exec(r),o?Qn(Pa(o[1],o[2],o[3])):null)}}var sr=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead,operationId:"getOperation"}],za={operationId:{type:"string"},state:{type:"string"}},ir={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+he+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},_t=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:za}}}}),Xa=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+De.join(" or "),enum:De.map(e=>JSON.parse(e))}}}},responses:{...ir,200:_t("The operation of an earlier request with this key"),201:_t("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...ir,200:_t("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function Ga({writes:e=!1,preflight:t}={}){let n={};for(let r of sr){let a=[...r.path.matchAll(/\{(\w+)\}/g)].map(o=>({name:o[1],in:"path",required:!0,schema:{type:"string"}}));r.path.endsWith("/operations")&&a.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),n[r.path]={[r.method.toLowerCase()]:{operationId:r.operationId,parameters:a,security:r.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}n["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(n,On(t));for(let{path:r,parameters:a,...o}of e?Xa:[]){let p=[...r.matchAll(/\{(\w+)\}/g)].map(g=>({name:g[1],in:"path",required:!0,schema:{type:"string"}}));n[r]={...n[r],post:{parameters:[...p,...a],security:[{bearer:[]}],...o}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:n}}function or(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?Re(JSON.parse(e.result)):null),n}function q(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function cr({auth:e,operations:t,siteStatus:n,preflight:r,writeStore:a,origin:o,ready:p=async()=>{}}){let g=a&&o?.rpId?ar({flow:Kn({store:a,origin:o.origin,rpId:o.rpId}),ready:p}):void 0,h=async(m,y,S,R)=>{let D=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(m.headers.get("authorization")??"")?.[1];return $e(e,D,{tenant:y,site:S,action:R})},b=async(...m)=>{try{await p()}catch{return{allowed:!1,kind:"store_unavailable"}}return h(...m)},u=({kind:m})=>q({unauthenticated:401,forbidden:403,store_unavailable:503}[m]??503,{error:{kind:m}});return async m=>{let y=await g?.(m);if(y)return y;let S=new URL(m.url).pathname;if(m.method==="GET"&&S==="/api/v1/health")return q(200,{version:"1",status:"ok"});if(m.method==="GET"&&S==="/api/v1/openapi.json")return q(200,Ga({writes:!!a,preflight:r?.schema}));let R=vn(m);if(R)return q(...await $n(R,m,{auth:e,siteStatus:n,writeStore:a,preflight:r,ready:p}));let D=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(S);if(m.method==="GET"&&D){let[,W,F]=D,B=sr.find(v=>v.path.endsWith("/status")),k=await b(m,W,F,B.action);if(!k.allowed)return u(k);if(new URL(m.url).search||m.body)return q(400,{error:{kind:"invalid_query"}});if(!n)return q(503,{error:{kind:"unavailable"}});try{let v=await n(W,F,{signal:m.signal,principal:k.principal,digest:k.digest});return v.kind==="not_found"?q(404,{error:{kind:"not_found"}}):v.kind!=="status"?q(503,{error:{kind:v.kind}}):q(200,v)}catch{return q(503,{error:{kind:"unavailable"}})}}let j=a&&m.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(S);if(j){let[,W,F,B]=j,k=await b(m,W,F,N.testChange);if(!k.allowed)return u(k);try{return q(...await(B?Sn:wn)(a,{tenant:W,site:F,id:B,caller:k,request:m}))}catch{return q(503,{error:{kind:"store_unavailable"}})}}let L=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(S);if(m.method!=="GET"||!L)return q(404,{error:{kind:"not_found"}});let[,H,x,I]=L,C=await b(m,H,x,N.operationsRead),U=a&&I&&C.kind==="forbidden"?await h(m,H,x,N.testChange):C;if(!U.allowed)return u(U);try{if(I){let k=await t.get(H,x,I);return k&&(C.allowed||yt(k,U))?q(200,or(k,!0)):q(404,{error:{kind:"not_found"}})}let W=new URL(m.url).searchParams,F=W.get("limit");if([...W.keys()].some(k=>!["limit","cursor"].includes(k))||F!==null&&!/^[0-9]{1,3}$/.test(F))return q(400,{error:{kind:"invalid_query"}});let B;try{B=await t.historyPage(H,x,{limit:F===null?50:Number(F),cursor:W.get("cursor")})}catch(k){if(["Invalid limit","Invalid cursor"].includes(k.message))return q(400,{error:{kind:"invalid_query"}});throw k}return q(200,{operations:B.operations.map(k=>or(k)),nextCursor:B.nextCursor})}catch{return q(503,{error:{kind:"store_unavailable"}})}}}var Se=2,Ja="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",Ka=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Za=`SELECT type, name, tbl_name, trim(replace(replace(replace(${Ka}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Ya(e){let{rows:t}=await e.read({sql:Za+" ORDER BY type, name",params:[]});if(!t.length)throw new te("unavailable");let n=t.map(a=>[a.type,a.name,a.tbl_name,a.sql]),r=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(r),a=>a.toString(16).padStart(2,"0")).join("")}async function lr(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function tt(e){if(await Ya(e)!==Ja)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+Se)}async function Va(e){if(await lr(e)!==Se)throw new Error("unsupported_schema");await tt(e)}async function vt(e,{storeId:t,generation:n}){if(!await yn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}async function dr(e,t){await Va(e),await vt(e,t)}var Qa="private, no-store, no-cache, max-age=0",ei={"cache-control":Qa,"cdn-cache-control":"no-store","surrogate-control":"no-store"},ti={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},ni="max-age=31536000",ur="PF_MANAGEMENT_WRITES",ri="test-change",pr=e=>e===ri;var ai=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function fr(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!ai.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function mr(e,t=!1){let n=new Headers(e.headers);for(let[r,a]of Object.entries(ei))n.set(r,a);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",ni);for(let[r,a]of Object.entries(ti))n.has(r)||n.set(r,a);return new Response(e.body,{status:e.status,headers:n})}function Rt(e,t,n){return mr(Response.json({error:{kind:t}},{status:e}),n)}function hr({origin:e,handler:t,accepts:n=()=>!0}){let r=e?.origin.startsWith("http:");return async a=>{if(!e)return Rt(503,"origin_not_configured");let o=null;try{o=new URL(a.url).origin}catch{}if(o!==e.origin||!n(a))return Rt(421,"wrong_origin",r);try{return mr(await t(a),r)}catch{return Rt(503,"unavailable",r)}}}var gr="127.0.0.1";function oi(e,t){let n=fr(e??new URL("http://"+gr+":"+t).origin,{localPort:t});if(!n)throw new Error("Invalid PF_MANAGEMENT_ORIGIN: use http://127.0.0.1 or http://localhost with the listening port");return n}function si({origin:e,auth:t,operations:n,siteStatus:r,preflight:a,writeStore:o,ready:p}){return hr({origin:e,handler:cr({auth:t,operations:n,siteStatus:r,preflight:a,writeStore:o,origin:e,ready:p}),accepts:g=>g.headers.get("host")===e?.host})}function Er(e){let t=e("PF_MANAGEMENT_STORE_ID"),n=e("PF_MANAGEMENT_GENERATION");if(!t||!/^[1-9][0-9]{0,14}$/.test(n??""))throw new Error("The service and its write routes need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION: the store and the generation of the database, readable by the service");return{storeId:t,generation:Number(n)}}function ci(e,t=n=>Deno.env.get(n)){let n;try{n=t(ur)}catch{return}if(pr(n))return Je(Ne(e),Er(t))}function li(e,t){let{packageRoot:n,version:r,node:a,sites:o,preflight:p,profiles:g,workDir:h}=e,b=[...o,...p===!0?g??[]:[]],u=Object.fromEntries(b.map(m=>[m.tokenEnv,t(m.tokenEnv)]));return ft({packageRoot:n,version:r,node:a,sites:o,preflight:p,profiles:g,workDir:h,environment:u})}async function yr(){let e=Deno.env.get("PF_MANAGEMENT_SQLITE");if(!e)throw new Error("Set PF_MANAGEMENT_SQLITE to the initialized database path");let t=rn(e);try{let y=t.db.prepare("SELECT version FROM schema_version LIMIT 2").all();if(y.length!==1||y[0].version!==Se)throw new Error("Unexpected version marker");await tt(Ne(t.db))}catch(y){throw t.close(),new Error("Unsupported management schema. Expected version "+Se+". For a version 1 store, stop the service, make a backup, then run management/migrate.mjs",{cause:y})}let n=Number(Deno.env.get("PF_MANAGEMENT_PORT")??"8080");if(!Number.isInteger(n)||n<1||n>65535)throw new Error("Invalid port");let r=oi(Deno.env.get("PF_MANAGEMENT_ORIGIN"),n),a=Deno.env.get("PF_MANAGEMENT_STATUS_CONFIG"),o,p;if(a){let y=JSON.parse(await ii(a,"utf8")),S=await li(y,R=>Deno.env.get(R));o=en(S),p=Qt(S)}let g=y=>{try{return Deno.env.get(y)}catch{return}},h;try{h=Er(g)}catch(y){throw t.close(),y}try{await dr(Ne(t.db),h)}catch(y){throw t.close(),new Error("The store is not the one of PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION",{cause:y})}let b=an(t.db),u=ci(t.db),m=()=>vt(Ne(t.db),h);return Deno.serve({hostname:gr,port:n},si({origin:r,auth:t,operations:b,siteStatus:o,preflight:p,writeStore:u,ready:m}))}await yr();
