import{readFile as wa}from"node:fs/promises";import{lstat as ei,readFile as ti,readdir as ni}from"node:fs/promises";import{isAbsolute as At,join as yt}from"node:path";import{pathToFileURL as ri}from"node:url";import{fileURLToPath as jr}from"node:url";import{isAbsolute as Fr}from"node:path";var qr=new Set(["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"]);function Ur(e,t){return Object.hasOwn(e,"HOME")?Object.keys(e).length===1&&e.HOME===t&&!t.includes("\0"):Object.entries(e).every(([n,r])=>qr.has(n)&&typeof r=="string"&&!r.includes("\0"))}var Pr=0;function zr(e,t){let n;try{n=JSON.parse(e)}catch{return{kind:"invalid_result"}}return!n||n.schema!==1||![0,1,2,3].includes(t)||n.code!==t||n.ok!==(t===0)||typeof n.command!="string"&&!(n.command===null&&t===2&&n.error?.kind==="refused")||t!==0&&typeof n.error?.kind!="string"?{kind:"invalid_result"}:{kind:"result",result:n}}async function qt(e){let{node:t,entry:n,args:r,cwd:a,env:d,timeout:p=3e4,maxBytes:y=1048576,signal:m}=e??{};if(!d||typeof d!="object"||Array.isArray(d))return{kind:"invalid_configuration"};let A={...d};if(![t,n,a].every(x=>typeof x=="string"&&Fr(x))||!Array.isArray(r)||r.some(x=>typeof x!="string"||x.includes("\0"))||!Ur(A,a)||!Number.isSafeInteger(p)||p<1||p>36e5||!Number.isSafeInteger(y)||y<1||y>16777216)return{kind:"invalid_configuration"};if(m?.aborted)return{kind:"unknown"};let f;try{if(!(await Deno.stat(n)).isFile)return{kind:"spawn_failed"};if(m?.aborted)return{kind:"unknown"};let x=jr(new URL("./node-runner.mjs",import.meta.url));Pr++,f=new Deno.Command(t,{args:[x,String(p),n,...r],cwd:a,clearEnv:!0,env:A,stdin:"null",stdout:"piped",stderr:"piped"}).spawn()}catch{return{kind:"spawn_failed"}}let g=[],h=!1,b,_,O=new Promise(x=>{let I=()=>{if(h)return;h=!0;try{f.kill("SIGTERM")}catch{}for(let G of g)G.cancel().catch(()=>{});let L=setTimeout(()=>{try{f.kill("SIGKILL")}catch{}},1e3);f.status.then(()=>{clearTimeout(L),x({kind:"unknown"})},()=>{clearTimeout(L),x({kind:"unknown"})})};b=setTimeout(I,p+1e3),_=I}),W=()=>_();m?.addEventListener("abort",W,{once:!0}),m?.aborted&&W();async function C(x,I){let L=x.getReader();g.push(L);let G=[],F=0;for(;;){let{done:k,value:v}=await L.read();if(k)break;if(F+=v.length,F>y)return _(),"";I&&G.push(v)}if(!I||h)return"";let U=new Uint8Array(F),B=0;for(let k of G)U.set(k,B),B+=k.length;return new TextDecoder().decode(U)}async function j(){try{let[x,,I]=await Promise.all([C(f.stdout,!0),C(f.stderr,!1),f.status]);if(h||!I.success&&I.code>=124||I.signal)return{kind:"unknown"};let L=zr(x,I.code);return L.kind==="result"?L:{kind:"unknown"}}catch{return _(),await O}}try{return await Promise.race([j(),O])}finally{clearTimeout(b),m?.removeEventListener("abort",W)}}function ut(){let e=new Map,t=0;return{take(n){let r=e.get(n)??0;if(t>=4||r>=2)return null;t++,e.set(n,r+1);let a=!1;return()=>{a||(a=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function Ut(e,{share:t=!0,pool:n=ut()}={}){let r=new Map;return async(a,d,{signal:p,principal:y,digest:m}={})=>{let A=JSON.stringify([a,d]);if(p?.aborted)return{kind:"unknown"};let f=r.get(A);if(!f){let b=n.take(a);if(!b)return{kind:"busy"};f=Object.assign(new Set,{release:b}),r.set(A,f)}if(f.size>=32||[...f].some(b=>b.controller.signal.aborted))return{kind:"busy"};let g=t?f.values().next().value:void 0;if(!g){let b=new AbortController,_=Promise.resolve().then(()=>e(a,d,{signal:b.signal,principal:y,digest:m})).finally(()=>{f.delete(g),f.size===0&&(r.delete(A),f.release())});g={controller:b,promise:_,callers:0},f.add(g)}g.callers++;let h;try{if(!p)return await g.promise;let b=new Promise(_=>{h=()=>_({kind:"unknown"}),p.addEventListener("abort",h,{once:!0}),p.aborted&&h()});return await Promise.race([g.promise,b])}finally{h&&p.removeEventListener("abort",h),g.callers--,g.callers===0&&p?.aborted&&g.controller.abort()}}}var pt=["completed","failed","refused","partial"],Br=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function Pt(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==pt[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Br.includes(n.error?.kind)))return{kind:"unknown"};let r={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(r.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:r}}var ft=new Map([["read-checks-passed",0],...["missing-credential","malformed-credential","account-mismatch","account-unverified","read-checks-failed","authentication-rejected","permission-denied"].map(e=>[e,2])]),mt=new Map([["workers.dev subdomain","workers-subdomain"]]),zt=new Set(["verified","unverified","authentication-rejected","permission-denied","not-found"]),Xr=new Set(["none","unverified"]),Ue=Object.freeze({states:Object.freeze(["ready",...[...ft.keys()].filter(e=>e!=="read-checks-passed"),"unknown"]),checkIds:Object.freeze([...mt.values()]),checkStates:Object.freeze([...zt])}),ht=e=>({site:e,state:"unknown",checks:[]});function Bt(e,t){let n=ht(t);if(e?.command!=="site add"||e.site!==t)return n;let r=e.result?.report;if(r?.scope!=="worker"||r.operation!=="add"||!ft.has(r.state)||e.code!==ft.get(r.state)||e.ok!==(e.code===0)||!Xr.has(r.writes)||!Array.isArray(r.checks)||r.checks.length>mt.size)return n;let a=[];for(let d of r.checks){let p=mt.get(d?.check);if(!p||!zt.has(d.state)||a.some(y=>y.id===p))return n;a.push({id:p,state:d.state})}return r.state!=="read-checks-passed"?{site:t,state:r.state,checks:a}:a.length&&a.every(d=>d.state==="verified")?{site:t,state:"ready",checks:a}:n}function Xt(e){let t=[],n=()=>{let r=e();return t=t.filter(a=>r-a.at<6e4)};return{full(r){let a=n();return a.length>=30||a.filter(d=>d.tenant===r).length>=10},started(r){t.push({tenant:r,at:e()})}}}import{lstat as Yt,realpath as Zt}from"node:fs/promises";import{basename as Gr,dirname as Gt,isAbsolute as Jr,join as Kr,sep as Jt}from"node:path";var Kt=["tenant","accountId","tokenEnv","stateDir"],Yr=e=>e&&Object.keys(e).every(t=>Kt.includes(t))&&Kt.every(t=>typeof e[t]=="string")&&/^[a-z0-9][a-z0-9-]*$/.test(e.tenant)&&/^[a-f0-9]{32}$/i.test(e.accountId)&&/^[A-Z][A-Z0-9_]*$/.test(e.tokenEnv)&&$e.test(e.stateDir),$e=/^\/[^\x00-\x1f\x7f]*$/,gt=Symbol("unknown folder"),Vt=e=>e.normalize("NFC").toLowerCase();async function Zr(e){try{return await Yt(e),!1}catch(t){return t?.code==="ENOENT"}}async function Qt(e){let t=e,n=[];for(;;)try{return Vt(Kr(await Zt(t),...n))}catch{if(!await Zr(t)||Gt(t)===t)return gt;n=[Gr(t),...n],t=Gt(t)}}var Vr=e=>Zt(e).catch(()=>Symbol("unread folder")),Pe=(e,t)=>e===t||e.startsWith(t.endsWith(Jt)?t:t+Jt);async function en(e,t){let[n,r]=await Promise.all([e,t].map(async a=>{let d=await Qt(a);return d===gt?Vt(a):d}));return Pe(n,r)||Pe(r,n)}async function Qr(e){try{let t=await Yt(e);return t.isDirectory()&&!t.isSymbolicLink()&&(t.mode&63)===0}catch{return!1}}async function Et(e,t,n){let r=new Map,a=async(m,{accountId:A,tokenEnv:f,stateDir:g})=>{let h=r.get(m)??[];r.set(m,h),h.push({accountId:String(A).toLowerCase(),tokenEnv:String(f),dir:typeof g=="string"&&Jr(g)?await Qt(g):null})};for(let m of e)typeof m?.tenant=="string"&&await a(m.tenant,m);for(let m of t)await a(m.tenant,m);let d=m=>[...r].some(([A,f])=>A!==m&&r.get(m).some(g=>f.some(h=>g.accountId===h.accountId||g.tokenEnv===h.tokenEnv||typeof g.dir=="string"&&typeof h.dir=="string"&&(Pe(g.dir,h.dir)||Pe(h.dir,g.dir))))),p=new Map,y=[...r.values()].flat().some(m=>m.dir===gt);for(let m of e){let A=()=>t.filter(f=>f.tenant===m.tenant).every(f=>f.accountId.toLowerCase()===m.accountId.toLowerCase()&&f.tokenEnv===m.tokenEnv&&f.stateDir===m.stateDir);!Yr(m)||e.filter(f=>f?.tenant===m.tenant).length!==1?n("preflight_profile_invalid"):y?n("preflight_state_folder_unknown"):d(m.tenant)?n("preflight_profile_shared"):A()?await Qr(m.stateDir)?p.set(m.tenant,{...m,real:await Vr(m.stateDir)}):n("preflight_state_folder_refused"):n("preflight_site_disagrees")}return p}var pe="site status",de="site add preflight",rn=e=>(e&&typeof e=="object"&&!(e instanceof RegExp)&&Object.values(e).forEach(rn),Object.freeze(e)),an=/^[a-z0-9][a-z0-9-]*$/,ii=/^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/,tn=["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"],ue=rn({[pe]:{input:["site"],argv:["site","status",{value:"name"},"--edge","cloudflare","--state",{value:"stateDir"},"--json"],values:{name:an,stateDir:$e},timeout:1e4,maxBytes:65536,environment:tn,project:(e,t)=>Pt({kind:"status",siteId:t,outcome:pt[e.code],cli:{...e,error:e.error??null,state:e.result?.report?.state}},t)},[de]:{input:["name"],argv:["site","add",{value:"name"},"--edge","cloudflare","--state",{value:"stateDir"},"--preflight","--json"],values:{name:ii,stateDir:$e},timeout:3e4,maxBytes:65536,environment:tn,project:Bt}});function ai(e,t){if(!Object.hasOwn(ue,e))return!1;let n=ue[e];return Array.isArray(t)&&t.length===n.argv.length&&n.argv.every((r,a)=>{let d=t[a];return typeof r=="string"?d===r:typeof d=="string"&&n.values[r.value].test(d)})}function si(e){let t=d=>{let p=e?.commands?.find(y=>y.id===d);return{command:p,variants:p?.capability?.variants?.filter(y=>y.edge==="cloudflare")??[]}},n=t("site status"),r=t("site add"),a=new Set;return n.command?.exposure==="remote"&&n.variants.some(d=>d.exposure==="remote")&&a.add(pe),r.variants.some(d=>d.preflightExposure==="remote-preflight")&&a.add(de),a}function oi(e){let t=ue[de],n={type:"string",pattern:t.values.name.source},r=a=>({type:"object",additionalProperties:!1,required:Object.keys(a),properties:a});return{summary:e.description+" (preflight)",request:r(Object.fromEntries(t.input.map(a=>[a,n]))),response:r({kind:{const:"preflight"},site:n,state:{enum:Ue.states},checks:{type:"array",items:r({id:{enum:Ue.checkIds},state:{enum:Ue.checkStates}})}})}}function sn(e){let t=e.preflightSchema();return t&&{schema:t,available:n=>e.available(de,n),run:(n,r,a)=>e.run(de,n,r,a)}}async function nn(e){if(typeof e!="string"||!At(e))return!1;try{let t=await ei(e);return t.isDirectory()&&!t.isSymbolicLink()&&(t.mode&63)===0&&t.uid===process.getuid()&&!(await ni(e)).length}catch{return!1}}async function bt({packageRoot:e,version:t,node:n,sites:r,profiles:a=[],preflight:d=!1,workDir:p,environment:y=process.env,now:m=Date.now,log:A=console.error}){if(![e,n].every(k=>typeof k=="string"&&At(k)))throw new Error("Invalid CLI configuration");let f=JSON.parse(await ti(yt(e,"package.json"),"utf8"));if(f.name!=="pagefeather"||f.version!==t||f.bin?.pagefeather!=="bin/pagefeather.mjs")throw new Error("Unexpected CLI package");let g=k=>import(ri(yt(e,k)).href),h=await g("deploy/provision/grammar.mjs"),{cloudflare:b}=await g("deploy/provision/cloudflare-edges.mjs"),{metadataDocument:_}=await g("deploy/provision/discovery.mjs"),O=await _(),W=si(O);if(!h.SITE_VERBS?.includes("status")||!Array.isArray(h.WRITE_VERBS)||h.WRITE_VERBS.includes("status")||!b.verbs.status||!W.has(pe))throw new Error("CLI status metadata unavailable");let C=new Map;for(let k of r){if(![k.tenant,k.id,k.name].every(H=>typeof H=="string"&&an.test(H))||typeof k.stateDir!="string"||!$e.test(k.stateDir)||k.edge!=="cloudflare"||!/^[A-Z][A-Z0-9_]*$/.test(k.tokenEnv)||!/^[a-f0-9]{32}$/i.test(k.accountId))throw new Error("Invalid site configuration");let v=JSON.stringify([k.tenant,k.id]);if(C.has(v))throw new Error("Duplicate site configuration");C.set(v,{...k})}let j=k=>A("pagefeather management: "+k);if(p!==void 0){if(!await nn(p))throw new Error("The work folder must be an empty private folder of the service user");let k=[e,...[...C.values(),...a].map(v=>v?.stateDir)];for(let v of k.filter(H=>typeof H=="string"&&At(H)))if(await en(p,v))throw new Error("The work folder must be apart from the package and each state folder")}let x=new Map;d===!0&&(W.has(de)?p===void 0?j("preflight_work_folder_missing"):x=await Et(a,[...C.values()],j):j("preflight_cli_unavailable"));let I=ut(),L=Xt(m),G=({tokenEnv:k,accountId:v})=>{let H=y[k];return typeof H=="string"&&H?{CLOUDFLARE_API_TOKEN:H,CLOUDFLARE_ACCOUNT_ID:v}:null},F=async(k,v,H,J)=>{let K=ue[k],Y=K.argv.map(ce=>typeof ce=="string"?ce:v[ce.value]);return ai(k,Y)?p!==void 0&&!await nn(p)?(j("work_folder_refused"),{kind:"work_folder_refused"}):qt({node:n,entry:yt(e,"bin/pagefeather.mjs"),cwd:p??e,args:Y,env:Object.fromEntries(K.environment.map(ce=>[ce,H[ce]])),timeout:K.timeout,maxBytes:K.maxBytes,signal:J}):{kind:"invalid_configuration"}},U=Ut(async(k,v,{signal:H})=>{let J=C.get(JSON.stringify([k,v]));if(!J)return{kind:"not_found"};let K=G(J);if(!K)return{kind:"unavailable"};let Y=await F(pe,{name:J.name,stateDir:J.stateDir},K,H);return Y.kind==="work_folder_refused"?{kind:"unavailable"}:Y.kind!=="result"?{kind:"unknown"}:ue[pe].project(Y.result,v)},{pool:I});async function B(k,v,H){let J=x.get(k),K=J&&G(J);if(!K)return{kind:"unavailable"};if(L.full(k))return{kind:"limited"};let Y=I.take(k);if(!Y)return{kind:"busy"};try{if(L.started(k),(await Et(a,[...C.values()],()=>{})).get(k)?.real!==J.real)return j("preflight_state_folder_changed"),{kind:"unavailable"};let _e=await F(de,{name:v,stateDir:J.stateDir},K,H);return{kind:"preflight",result:_e.kind==="result"?ue[de].project(_e.result,v):ht(v)}}finally{Y()}}return{preflightSchema(){if(!(d!==!0||!W.has(de)))return oi(O.commands.find(k=>k.id==="site add"))},available:(k,v)=>W.has(k)&&(k!==de||x.has(v)),async run(k,v,H,{signal:J}={}){if(!Object.hasOwn(ue,k))return{kind:"unknown_command"};let K=ue[k];return typeof v!="string"||!H||Object.keys(H).length!==K.input.length||!K.input.every(Y=>typeof H[Y]=="string")?{kind:"invalid_input"}:k===pe?U(v,H.site,{signal:J}):K.values.name.test(H.name)?B(v,H.name,J):{kind:"invalid_input"}}}}var on=e=>(t,n,{signal:r}={})=>e.run(pe,t,{site:n},{signal:r});import{DatabaseSync as ci}from"node:sqlite";function ze(e,t=""){return{async sites(n){return(await e("SELECT id FROM sites WHERE tenant = ? ORDER BY id",[n])).map(r=>r.id)},async lookup(n){let r=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(r.length!==1)return null;let a=r[0];if(!["tenant","principal","expires_at","revoked_at"].every(p=>Object.hasOwn(a,p)))throw new Error("Invalid token row");let d=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[a.tenant,a.principal]);return{tenant:a.tenant,principal:a.principal,expiresAt:a.expires_at,revokedAt:a.revoked_at,grants:d}}}}var me=Object.freeze({any:"any",testChange:"test-change"}),ne=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function dn(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new ne("unavailable",{cause:new Error("Invalid statement")});return e}var cn=new WeakSet;function c(e,...t){let n=e[0],r=[];t.forEach((d,p)=>{if(d!==null&&typeof d=="object"){if(!cn.has(d))throw new Error("Invalid SQL value");n+=d.sql,r.push(...d.params)}else n+="?",r.push(d);n+=e[p+1]});let a=Object.freeze({sql:n,params:Object.freeze(r)});return cn.add(a),a}var D=c`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`;function ln(e){let t=new ci(e);return t.exec("PRAGMA foreign_keys = ON"),{db:t,...ze((n,r)=>t.prepare(n).all(...r)),close:()=>t.close()}}function De(e){e.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");function t(n){let{sql:r,params:a}=dn(n),d=e.prepare(r);return d.columns().length?{rows:d.all(...a).map(p=>({...p})),changes:0}:{rows:[],changes:Number(d.run(...a).changes)}}return{work:me.any,async atomic(n){if(!Array.isArray(n)||!n.length||e.isTransaction)throw new ne("unavailable");let r=!1;try{e.exec("BEGIN IMMEDIATE");let a=n.map(t);return r=!0,e.exec("COMMIT"),a}catch(a){let d=e.isTransaction;try{d&&e.exec("ROLLBACK")}catch{throw new ne("unknown",{cause:a})}throw new ne(r&&!d?"unknown":"unavailable",{cause:a})}},async read(n){try{return{rows:t(n).rows,changes:0}}catch(r){throw new ne("unavailable",{cause:r})}}}}function Be(e,t,{limit:n=50,cursor:r=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let a=null;if(r!==null){if(typeof r!="string"||r.length>256||!/^[A-Za-z0-9_-]+$/.test(r))throw new Error("Invalid cursor");try{a=JSON.parse(atob(r.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(a)||a.length!==2||!Number.isSafeInteger(a[0])||typeof a[1]!="string"||!/^[a-f0-9-]{36}$/.test(a[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(a?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...a?[a[0],a[0],a[1]]:[],n+1],page(d){let p=d.slice(0,n),y=p.at(-1);return{operations:p,nextCursor:d.length<=n?null:btoa(JSON.stringify([y.created,y.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function un(e){let t=e.prepare("SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?");return{get(n,r,a){return t.get(n,r,a)??null},historyPage(n,r,a){let d=Be(n,r,a);return d.page(e.prepare(d.sql).all(...d.params))}}}var S=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change",siteAdd:"sites.add",siteAddApprove:"sites.add.approve"}),Xe=Object.freeze([S.siteAdd,S.siteAddApprove]),Ge=Object.freeze([S.packagesWrite,S.testChange]),Se=Object.freeze([S.write,S.restore,S.remove,S.deleteData,S.siteAdd]),Oe=JSON.stringify({command:"test-change"}),pn=e=>JSON.stringify({command:"site-add",name:e}),di=new Map([["write",S.write],["restore",S.restore],["remove",S.remove],["delete_data",S.deleteData],["site-add",S.siteAdd]]);function fn(e){try{return di.get(JSON.parse(e)?.command)??null}catch{return null}}var li=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function xe(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:li.has(e.error?.kind)?e.error.kind:"execution"}),t}var mn=Object.freeze(["probe","reservation","database","bucket","kv","packs","script","route","install"]);function hn(e,t,n){let r=n?.steps;return!n||Object.keys(n).length!==1||!Array.isArray(r)||new Set(r).size!==r.length||!r.every(a=>mn.includes(a))?null:{site:e,state:t,steps:mn.filter(a=>r.includes(a))}}async function Ie(e,t,n,r){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let a=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),d=Array.from(new Uint8Array(a),p=>p.toString(16).padStart(2,"0")).join("");return await ui(e,d,n,r)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function gn(e,t,n,r){let a,d=await Ie({async lookup(p){let y=await e.lookup(p);return a=y?.grants,Array.isArray(a)?{...y,grants:[...a,{site:null,action:"caller"}]}:y}},t,{tenant:n,site:null,action:"caller"},r);return d.allowed?{...d,grants:a}:d}async function ui(e,t,{tenant:n,site:r,action:a},d){let p;try{p=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!p||p.revokedAt!==null||!Number.isFinite(p.expiresAt)||p.expiresAt<=(d??Date.now()))return{allowed:!1,kind:"unauthenticated"};let y=m=>typeof m=="string"&&m.length>0;return!y(p.tenant)||!y(p.principal)||!Array.isArray(p.grants)||p.grants.some(m=>!m||typeof m!="object"||!y(m.action)||!(m.site===null||y(m.site)))?{allowed:!1,kind:"store_unavailable"}:!y(n)||p.tenant!==n||!y(a)||!(r===null||y(r))||!p.grants.some(m=>m.action===a&&m.site===r)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:p.principal,tenant:p.tenant}}var re=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),pi=5,fi=20,mi=60,hi=5,gi=15,En=36e5,Ei=10,yi=5,Ai=2,bi=Object.freeze(["site-add"]),yn=Object.freeze({nothing_left:Object.freeze(["refused","failed"]),site_answers:Object.freeze(["completed"]),left_as_named:Object.freeze(["refused","failed","partial"])}),wi=10,ki=864e5,Si=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),_n=Object.values(S),Ni=[S.operationsRead,S.siteRead,S.preflight,S.approve,S.siteAddApprove],Ti=_n.filter(e=>!Ni.includes(e)),_i=["completed","refused","failed","partial"],vi={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:Si,action:e=>_n.includes(e),writeAction:e=>Ti.includes(e),outcome:e=>_i.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function T(e,t){for(let[n,r]of Object.entries(t))if(!vi[r](e?.[n]))throw new Error("Invalid store input: "+n)}function Ne(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return c`${D} + ${e}`}async function Ve(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function St(e){return(await Ve(e)).slice(0,16).match(/.{4}/g).join("-")}var vn=e=>Ve(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),Ri=(e,t)=>Ve(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),$i=Object.freeze({count:0,last:null,full:null});async function Di({count:e,last:t,full:n},r){return r.previous!==t?{reason:"previous"}:r.digest!==await vn(r)?{reason:"digest"}:{count:e+1,last:r.digest,full:await Ri(n,r)}}var kt=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),Rn=e=>c([`(${e.map(t=>`'${t}'`).join(", ")})`]),Ze=c`(SELECT event FROM audit WHERE event IN ${Rn(Object.keys(kt))} ORDER BY seq DESC LIMIT 1)`,An=c`COALESCE(${Ze}, 'none') NOT IN ${Rn(Object.keys(kt).filter(e=>kt[e]))}`,bn=c`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,wn=e=>({optional:c`UPDATE tokens SET revoked_at = ${D} WHERE revoked_at IS NULL AND ${e}`}),Je=e=>c`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,te=()=>crypto.randomUUID(),V=(...e)=>e.reduce((t,n)=>c`${t} AND ${n}`),$n=c`(${Xe[0]}, ${Xe[1]})`,kn=e=>c`CASE ${e} WHEN ${S.siteAdd} THEN ${S.siteAddApprove}
  ELSE ${S.approve} END`,he=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s
  WHERE s.tenant = ${e} AND s.id = ${t} AND s.state = ${n})`,Le=({token:e,tenant:t,principal:n,site:r,action:a})=>c`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${D} AND g.action = ${a}
    AND CASE WHEN g.action IN ${$n} THEN g.site IS NULL ELSE g.site = ${r} END)`,Sn=e=>c`(SELECT principal FROM tokens WHERE digest = ${e})`,wt=Le({token:c`o.requester_token`,tenant:c`o.tenant`,principal:c`o.principal`,site:c`o.site`,action:c`o.required_action`}),Oi=c`(${Ge[0]}, ${Ge[1]})`,Nn=c`o.required_action IN (${Se[0]}, ${Se[1]},
  ${Se[2]}, ${Se[3]}, ${Se[4]})`,xi=c`CASE o.required_action WHEN ${S.siteAdd}
  THEN ${he(c`o.tenant`,c`o.site`,"pending")}
    AND NOT EXISTS (SELECT 1 FROM operations r WHERE r.tenant = o.tenant AND r.state = 'running'
      AND r.required_action = ${S.siteAdd})
    AND (SELECT count(*) FROM operations r WHERE r.state = 'running'
      AND r.required_action = ${S.siteAdd}) < ${Ai}
  ELSE ${he(c`o.tenant`,c`o.site`,"active")} END`,Ii=c`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Ke=c`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Oi}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Ye=c`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${D}`,Tn=c`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Dn(e,{storeId:t,generation:n}){let r=await Qe(e,{storeId:t,generation:n}).writers.get();return r?.store_id===t&&r.generation===n}function Li(e,{storeId:t,generation:n,commands:r=[]}){if(T({storeId:t,generation:n},{storeId:"id",generation:"positive"}),!Array.isArray(r)||!r.every(o=>bi.includes(o)))throw new Error("Invalid store input: commands");let a=Number(r.includes("site-add")),d=c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:p}=e,y=(o,s)=>p===me.any||p===me.testChange&&o===S.testChange&&s===Oe,m=p===me.any?c`(o.required_action <> ${S.siteAdd} OR ${a} = 1)`:p===me.testChange?c`o.required_action = ${S.testChange} AND o.request = ${Oe}`:c`1 = 0`,A=async o=>(await e.read(o)).rows,f=async o=>(await A(o))[0]??null;async function g({claimId:o,event:s,tenant:i=null,site:l=null,subject:u,actor:E},w,N,$){T({claimId:o},{claimId:"uuid"}),typeof E=="string"?(T({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let M=await vn({claim_id:o,event:s,tenant:i,site:l,subject:u,actor:E}),P=c`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${o})`,q=[c`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${o}, ${i}, ${l}, ${s}, ${u}, ${E}, ${D}, ${M},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${$} AND ${w}`,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${P}`];for(let se of N(P,o)){if(se.optional){q.push(se.optional);continue}q.push(se,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${P}`)}let Z;try{Z=await e.atomic(q)}catch(se){if(!(se instanceof ne)||se.kind!=="unavailable")return{kind:"unknown",claimId:o};try{return{kind:(await f(c`SELECT digest FROM audit WHERE claim_id = ${o}`))?.digest===M?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:o}}}let ae=Array.isArray(Z)&&Z.length===q.length?Z[0]?.changes:null;return ae===1?{kind:"won",claimId:o}:ae===0?{kind:"refused"}:{kind:"unknown",claimId:o}}async function h(o,s,i,l=d){let u=await g(o,s,i,l);return u.kind==="stored"?{kind:"unknown",claimId:o.claimId}:u}let b={tenant:"id",site:"id"},_=(o,s,i,l)=>c`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${i} AND o.tenant = ${o} AND o.site = ${s} AND ${l})`,O={add({claimId:o,actor:s,tenant:i}){return T({actor:s,tenant:i},{actor:"id",tenant:"id"}),h({claimId:o,event:"tenant.add",tenant:i,subject:i,actor:s},c`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${i})`,l=>[c`INSERT INTO tenants (id) SELECT ${i} WHERE ${l}`])},list:()=>A(c`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${D}) AS tokens
      FROM tenants t ORDER BY t.id`)},W=o=>c`EXISTS (SELECT 1 FROM tenants WHERE id = ${o})`,C={add({claimId:o,actor:s,tenant:i,principal:l}){return T({actor:s,tenant:i,principal:l},{actor:"id",tenant:"id",principal:"id"}),h({claimId:o,event:"principal.add",tenant:i,subject:l,actor:s},c`${W(i)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${l})`,u=>[c`INSERT INTO principals (tenant, id) SELECT ${i}, ${l} WHERE ${u}`])}},j={add({claimId:o,actor:s,tenant:i,site:l}){return T({actor:s,tenant:i,site:l},{actor:"id",...b}),h({claimId:o,event:"site.add",tenant:i,site:l,subject:l,actor:s},c`${W(i)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${l})`,u=>[c`INSERT INTO sites (tenant, id) SELECT ${i}, ${l} WHERE ${u}`])},list:o=>A(c`SELECT tenant, id, state FROM sites WHERE tenant = ${o} ORDER BY id`)},x={issue({claimId:o,actor:s,tenant:i,principal:l,digest:u,ttl:E}){T({actor:s,tenant:i,principal:l,digest:u},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let w=Ne(E,re.token);return h({claimId:o,event:"token.issue",tenant:i,subject:u,actor:s},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${l})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${u})`,N=>[c`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${u}, ${i}, ${l}, ${w} WHERE ${N}`])},revoke({claimId:o,actor:s,tenant:i,digest:l}){return T({actor:s,tenant:i,digest:l},{actor:"id",tenant:"id",digest:"digest"}),h({claimId:o,event:"token.revoke",tenant:i,subject:l,actor:s},c`EXISTS (SELECT 1 FROM tokens WHERE digest = ${l} AND tenant = ${i} AND revoked_at IS NULL)`,u=>[c`UPDATE tokens SET revoked_at = ${D} WHERE digest = ${l} AND ${u}`])},list:o=>A(c`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${o} ORDER BY t.principal, t.digest`)};function I({actor:o,tenant:s,principal:i,site:l,action:u}){return T({actor:o,tenant:s,principal:i,action:u},{actor:"id",tenant:"id",principal:"id",action:"action"}),l!==null&&T({site:l},{site:"id"}),{subject:JSON.stringify([i,l,u]),match:c`tenant = ${s} AND principal = ${i} AND site IS ${l} AND action = ${u}`}}let L={list:(o,s)=>A(c`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${o} AND site IS ${s} ORDER BY principal, action`),add(o){let{claimId:s,actor:i,tenant:l,principal:u,site:E,action:w}=o,{subject:N,match:$}=I(o);return h({claimId:s,event:"grant.add",tenant:l,site:E,subject:N,actor:i},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${l} AND id = ${u})
          AND (${E} IS NULL OR ${he(l,E,"active")})
          AND ${+(E===null||!Xe.includes(w))} = 1
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${$})`,M=>[c`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${l}, ${u}, ${E}, ${w} WHERE ${M}`])},remove(o){let{claimId:s,actor:i,tenant:l,site:u}=o,{subject:E,match:w}=I(o);return h({claimId:s,event:"grant.remove",tenant:l,site:u,subject:E,actor:i},c`EXISTS (SELECT 1 FROM grants WHERE ${w})`,N=>[c`DELETE FROM grants WHERE ${w} AND ${N}`])}},G={get:(o,s)=>f(c`SELECT * FROM enrollments WHERE tenant = ${o} AND site = ${s}`),set({claimId:o,actor:s,tenant:i,site:l,adminOrigin:u,state:E,expectedRevision:w,resume:N=!1}){if(T({actor:s,tenant:i,site:l,adminOrigin:u,expectedRevision:w},{actor:"id",...b,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||N&&E!=="active")throw new Error("Invalid store input: state");return h({claimId:o,event:"enrollment."+(N?"resumed":E),tenant:i,site:l,subject:u,actor:s},V(c`${he(i,l,"active")}
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${i} AND site = ${l}), 0) = ${w}`,...N?[c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${l}
            AND state = 'suspended' AND admin_origin = ${u})`]:[]),$=>[c`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${i}, ${l}, ${u}, 1, ${E} WHERE ${$}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},F={get:(o,s)=>f(c`SELECT * FROM policies WHERE tenant = ${o} AND site = ${s}`),set({claimId:o,actor:s,tenant:i,site:l,selfConfirm:u,expectedRevision:E}){return T({actor:s,tenant:i,site:l,selfConfirm:u,expectedRevision:E},{actor:"id",...b,selfConfirm:"flag",expectedRevision:"count"}),h({claimId:o,event:"policy.set",tenant:i,site:l,subject:"self_confirm="+u,actor:s},c`${he(i,l,"active")}
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${i} AND site = ${l}), 0) = ${E}`,w=>[c`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${i}, ${l}, 1, ${Number(u)} WHERE ${w}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},U=(o,s,i,l)=>({optional:c`DELETE FROM sites
    WHERE tenant = ${o} AND id = ${s} AND state = 'pending' AND ${l}
      AND EXISTS (SELECT 1 FROM operations o WHERE o.id = ${i}
        AND o.required_action = ${S.siteAdd} AND o.run_claim IS NULL)`}),B=({claimId:o,actor:s,tenant:i,site:l,operationId:u})=>h({claimId:o,event:"operation.expire",tenant:i,site:l,subject:u,actor:s},_(i,l,u,c`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${D})`),E=>[c`UPDATE operations SET state = 'expired', updated = ${D} WHERE id = ${u} AND ${E}`,U(i,l,u,E)]);async function k(o,s){try{let i=await f(c`SELECT id FROM operations WHERE tenant = ${o} AND site = ${s}
        AND state = 'queued' AND required_action = ${S.siteAdd} AND expires_at <= ${D}`);i&&await B({claimId:te(),actor:{kind:"service",name:"site-add"},tenant:o,site:s,operationId:i.id})}catch{}}let v={get:(o,s,i)=>f(c`SELECT * FROM operations WHERE tenant = ${o} AND site = ${s} AND id = ${i}`),async historyPage(o,s,i){let l=Be(o,s,i);return l.page(await A(l))},async submit({claimId:o,tenant:s,site:i,key:l,request:u,action:E,requesterDigest:w,ttl:N,changeId:$=null,enrollmentRevision:M=null,policyRevision:P=null}){T({tenant:s,site:i,key:l,request:u,action:E,requesterDigest:w},{...b,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let q=Ge.includes(E);if(fn(u)!==(q?null:E))throw new Error("Invalid store input: action");if(q)T({changeId:$,enrollmentRevision:M,policyRevision:P},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if($!==null||M!==null||P!==null)throw new Error("Invalid store input: changeId");let Z=E===S.siteAdd;if(Z&&u!==pn(i))throw new Error("Invalid store input: request");let ae=Ne(N,re.operation);if(!y(E,u))return{kind:"unsupported"};let se=await Ve(JSON.stringify([i,u])),oe=Sn(w),Wt=Le({token:w,tenant:s,principal:oe,site:i,action:E}),Re=[Wt,c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND principal = ${oe} AND key = ${l})`];Z?Re.push(c`${a} = 1`,c`NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${s} AND id = ${i})`):Re.push(he(s,i,"active")),q&&Re.push(c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND site = ${i} AND change_id = ${$})`,c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${s} AND site = ${i}
            AND state = 'active' AND revision = ${M})`,c`EXISTS (SELECT 1 FROM policies WHERE tenant = ${s} AND site = ${i} AND revision = ${P})`);let jt=c`tenant = ${s} AND state = 'queued' AND expires_at > ${D}`,je=c`tenant = ${s} AND created > ${D} - ${En}`,ct=c`principal = ${oe}`,Ft=c`expires_at - ${D}`,Fe=c`created + ${En} - ${D}`,dt=[[jt,Ft,fi],[je,Fe,mi],[V(jt,ct),Ft,hi],[V(je,ct),Fe,gi]];if(Z){let X=c`required_action = ${S.siteAdd}`;dt.push([V(je,X),Fe,Ei],[V(je,ct,X),Fe,yi])}let Hr=V(...dt.map(([X,,ke])=>c`(SELECT count(*) FROM operations WHERE ${X}) < ${ke}`)),Wr=dt.map(([X,ke,qe])=>c`coalesce((SELECT ${ke} FROM operations WHERE ${X} ORDER BY 1 DESC LIMIT 1 OFFSET ${qe-1}), 0)`).reduce((X,ke)=>c`${X}, ${ke}`);await v.completeLeftTest({tenant:s,site:i}),Z&&await k(s,i);let we=await g({claimId:o,event:"operation.submit",tenant:s,site:i,subject:o,actor:{kind:"token",name:w}},V(...Re,Hr),X=>[...Z?[c`INSERT INTO sites (tenant, id, state) SELECT ${s}, ${i}, 'pending' WHERE ${X}`]:[],c`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${o}, ${s}, ${oe}, ${i}, ${l}, ${se}, 'queued', ${D}, ${D},
          ${u}, ${E}, ${w}, ${ae}, ${$}, ${M}, ${P}
        WHERE ${X}`],d);if(!["refused","stored"].includes(we.kind))return we;let lt=we.kind==="stored"?{kind:"unknown",claimId:o}:we;try{let X=await f(c`SELECT * FROM operations WHERE tenant = ${s} AND principal = ${oe}
          AND key = ${l} AND ${Wt}`);if(!X){let qe=we.kind==="refused"&&await f(c`SELECT max(${Wr}) AS wait WHERE ${V(...Re)}`);return qe?.wait>0?{kind:"limited",retryAfter:qe.wait}:lt}return X.digest===se&&X.required_action===E&&X.requester_token===w&&X.change_id===$?{kind:"existing",operation:X}:{kind:"conflict"}}catch{return lt===we?{kind:"unavailable"}:lt}},cancel({claimId:o,tenant:s,site:i,operationId:l,requesterDigest:u}){T({tenant:s,site:i,operationId:l,requesterDigest:u},{...b,operationId:"uuid",requesterDigest:"digest"});let E=Le({token:u,tenant:s,principal:c`o.principal`,site:i,action:c`o.required_action`});return h({claimId:o,event:"operation.cancel",tenant:s,site:i,subject:l,actor:{kind:"token",name:u}},_(s,i,l,c`o.state = 'queued' AND ${E}`),w=>[c`UPDATE operations SET state = 'cancelled', updated = ${D} WHERE id = ${l} AND ${w}`,U(s,i,l,w)])},expire({claimId:o,actor:s,tenant:i,site:l,operationId:u}){return T({actor:s,tenant:i,site:l,operationId:u},{actor:"id",...b,operationId:"uuid"}),B({claimId:o,actor:s,tenant:i,site:l,operationId:u})},claim({claimId:o,tenant:s,site:i,operationId:l,approvalId:u,configRevision:E}){T({tenant:s,site:i,operationId:l,approvalId:u,configRevision:E},{...b,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let w=Le({token:c`a.approver_token`,tenant:c`a.tenant`,principal:c`a.approver`,site:c`a.site`,action:kn(c`a.action`)});return h({claimId:o,event:"operation.claim",tenant:s,site:i,subject:l,actor:{kind:"approval",name:u}},_(s,i,l,V(m,Nn,Ye,wt,Ke,Tn,xi,c`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${u} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${D}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${w})`)),N=>[c`UPDATE approvals SET consumed_at = ${D}, consumed_claim = ${o}
          WHERE id = ${u} AND consumed_at IS NULL AND ${N}`,c`UPDATE operations SET state = 'running', run_claim = ${o}, updated = ${D}
          WHERE id = ${l} AND state = 'queued' AND ${N}`])},finish({claimId:o,actor:s,tenant:i,site:l,operationId:u,runClaimId:E,state:w,result:N}){T({actor:s,tenant:i,site:l,operationId:u,runClaimId:E},{actor:"id",...b,operationId:"uuid",runClaimId:"uuid"}),w!=="unknown"&&T({state:w},{state:"outcome"});let $=N!==null&&typeof N=="object"&&"steps"in N&&!("code"in N),M=$?hn(l,w,N):xe(N);if($&&!M)throw new Error("Invalid store input: result");let P=$?c`o.required_action = ${S.siteAdd}`:N===null&&w==="unknown"?c`1 = 1`:c`o.required_action <> ${S.siteAdd}`;return h({claimId:o,event:"operation."+w,tenant:i,site:l,subject:u,actor:s},_(i,l,u,c`o.state = 'running' AND o.run_claim = ${E} AND ${P}`),q=>[c`UPDATE operations SET state = ${w}, result = ${JSON.stringify(M)}, updated = ${D}
          WHERE id = ${u} AND state = 'running' AND ${q}`,...$&&w==="completed"?[c`UPDATE sites SET state = 'active'
            WHERE tenant = ${i} AND id = ${l} AND ${q}`]:[]])},completeTest({claimId:o,tenant:s,site:i,operationId:l,runClaimId:u}){return T({tenant:s,site:i,operationId:l,runClaimId:u},{...b,operationId:"uuid",runClaimId:"uuid"}),h({claimId:o,event:"operation.completed",tenant:s,site:i,subject:l,actor:{kind:"service",name:"test-change"}},_(s,i,l,c`o.state = 'running' AND o.run_claim = ${u}
        AND o.required_action = ${S.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[c`UPDATE operations SET state = 'completed', result = ${JSON.stringify(xe({code:0,ok:!0}))},
        updated = ${D} WHERE id = ${l} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:o,site:s}){T({tenant:o,site:s},b);try{let i=await f(c`SELECT id, run_claim FROM operations WHERE tenant = ${o} AND site = ${s}
          AND state = 'running' AND required_action = ${S.testChange}`);return i?await v.completeTest({claimId:te(),tenant:o,site:s,operationId:i.id,runClaimId:i.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:o,actor:s,tenant:i,site:l,operationId:u}){return T({actor:s,tenant:i,site:l,operationId:u},{actor:"id",...b,operationId:"uuid"}),h({claimId:o,event:"operation.recover",tenant:i,site:l,subject:u,actor:s},_(i,l,u,c`o.state = 'running'`),E=>[c`UPDATE operations SET state = 'unknown', updated = ${D}
          WHERE id = ${u} AND state = 'running' AND ${E}`])},async recoverAdds({actor:o}){T({actor:o},{actor:"id"});let s;try{s=await A(c`SELECT tenant, site, id FROM operations WHERE state = 'running'
          AND required_action = ${S.siteAdd} ORDER BY created, id`)}catch{return{kind:"unavailable"}}let i=[],l=[];for(let{tenant:u,site:E,id:w}of s){let{kind:N}=await v.recover({claimId:te(),actor:o,tenant:u,site:E,operationId:w});(N==="won"?i:l).push(w)}return{kind:"done",recovered:i,left:l}},settle({claimId:o,actor:s,tenant:i,site:l,operationId:u,state:E,evidence:w=null}){if(T({actor:s,tenant:i,site:l,operationId:u,state:E},{actor:"id",...b,operationId:"uuid",state:"outcome"}),w===null)return h({claimId:o,event:"operation.settle",tenant:i,site:l,subject:u,actor:s},_(i,l,u,c`o.state = 'unknown' AND o.required_action IS NOT ${S.siteAdd}`),$=>[c`UPDATE operations SET state = ${E}, updated = ${D}
            WHERE id = ${u} AND state = 'unknown' AND ${$}`]);if(!Object.hasOwn(yn,w)||!yn[w].includes(E))throw new Error("Invalid store input: evidence");let N=c`NOT EXISTS (SELECT 1 FROM audit e WHERE e.subject = o.id
        AND e.event IN ('operation.settle.refused.nothing_left', 'operation.settle.failed.nothing_left'))`;return h({claimId:o,event:"operation.settle."+E+"."+w,tenant:i,site:l,subject:u,actor:s},_(i,l,u,V(c`o.required_action = ${S.siteAdd}
        AND o.state IN ('unknown', 'refused', 'failed', 'partial')`,he(c`o.tenant`,c`o.site`,"pending"),N)),$=>[c`UPDATE operations SET state = ${E}, updated = ${D},
          result = CASE WHEN result IS NULL OR result = 'null' THEN result ELSE json_set(result, '$.state', ${E}) END
          WHERE id = ${u} AND ${$}`,...w==="nothing_left"?[c`DELETE FROM sites
          WHERE tenant = ${i} AND id = ${l} AND state = 'pending' AND ${$}`]:[],...w==="site_answers"?[c`UPDATE sites SET state = 'active'
          WHERE tenant = ${i} AND id = ${l} AND ${$}`]:[]])},async getAdd({tenant:o,operationId:s,callerDigest:i}){return T({tenant:o,operationId:s,callerDigest:i},{tenant:"id",operationId:"uuid",callerDigest:"digest"}),f(c`SELECT o.id, o.tenant, o.site, o.state, o.digest, o.request, o.result, o.created, o.updated, o.expires_at
        FROM operations o WHERE o.id = ${s} AND o.tenant = ${o} AND o.required_action = ${S.siteAdd}
          AND EXISTS (SELECT 1 FROM tokens t WHERE t.digest = ${i} AND t.tenant = o.tenant
            AND t.revoked_at IS NULL AND t.expires_at > ${D}
            AND (t.principal = o.principal OR EXISTS (SELECT 1 FROM grants g WHERE g.tenant = t.tenant
              AND g.principal = t.principal AND g.site IS NULL AND g.action IN ${$n})))`)}},H={issue({claimId:o,tenant:s,site:i,operationId:l,approverDigest:u,configRevision:E,ttl:w,digest:N=null}){T({tenant:s,site:i,operationId:l,approverDigest:u,configRevision:E},{...b,operationId:"uuid",approverDigest:"digest",configRevision:"id"}),N!==null&&T({digest:N},{digest:"digest"});let $=Ne(w,re.approval),M=Sn(u);return h({claimId:o,event:"approval.issue",tenant:s,site:i,subject:l,actor:{kind:"token",name:u}},_(s,i,l,V(m,Ye,Nn,wt,Ke,Le({token:u,tenant:s,principal:M,site:i,action:kn(c`o.required_action`)}),c`${M} <> o.principal`,c`(o.digest = ${N} OR (${N} IS NULL AND o.required_action <> ${S.siteAdd}))`)),P=>[c`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${o}, ${M}, o.principal, o.tenant, o.site, o.id, ${$},
            o.digest, ${E}, o.required_action, o.requester_token, ${u}
          FROM operations o WHERE o.id = ${l} AND ${P}`])}},J=(o,s,i)=>c`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${o} AND e.site = ${s} AND e.state = 'active' AND e.revision = ${i})`,K=(o,s,i)=>c`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${i} AND l.tenant = ${o} AND l.site = ${s} AND l.used_claim IS NULL
      AND l.expires_at > ${D} AND ${J(o,s,c`l.enrollment_revision`)})`,Y=(o,s,i)=>c`UPDATE challenges SET used_claim = ${s}
    WHERE digest = ${o} AND used_claim IS NULL AND ${i}`;function ce(o,s){let{claimId:i,tenant:l,site:u,operationId:E,challengeDigest:w,credentialId:N,signCount:$,backupState:M}=s;T({tenant:l,site:u,operationId:E,challengeDigest:w,credentialId:N,signCount:$,backupState:M},{...b,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let P=o==="confirm",q=c`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${N} AND k.enabled = 1
      AND (${$} > k.sign_count OR (${$} = 0 AND k.sign_count = 0)))`,Z=c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${w}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${o} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${D})`,ae=[Ye,Ke,q,Z],se=c`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${N} AND g.action = o.required_action)`;return P&&ae.push(m,Ii,se,wt,Tn),h({claimId:i,event:"operation."+o,tenant:l,site:u,subject:E,actor:{kind:"passkey",name:N}},_(l,u,E,V(...ae)),oe=>[Y(w,i,oe),c`UPDATE passkeys SET sign_count = ${$}, backup_state = ${Number(M)}
        WHERE tenant = ${l} AND site = ${u} AND credential_id = ${N} AND ${oe}`,P?c`UPDATE operations SET state = 'running', run_claim = ${i}, updated = ${D}
          WHERE id = ${E} AND state = 'queued' AND ${oe}`:c`UPDATE operations SET state = 'refused', updated = ${D}
          WHERE id = ${E} AND state = 'queued' AND ${oe}`])}let _e=o=>c`${o} AND used_claim IS NULL AND expires_at > ${D}`,ot=o=>c`(SELECT count(*) FROM challenges WHERE ${_e(o)}) < ${pi}`,Mt=o=>({optional:c`DELETE FROM challenges WHERE ${o} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${D} ORDER BY expires_at LIMIT ${wi})`}),Or={issue({claimId:o,actor:s,tenant:i,site:l,purpose:u,digest:E,ttl:w,operationId:N=null,linkDigest:$=null}){T({actor:s,tenant:i,site:l,digest:E},{actor:"id",...b,digest:"digest"});let M=Ne(w,re.challenge),P={claimId:o,event:"challenge."+u,tenant:i,site:l,subject:E,actor:{kind:"page",name:s}};if(u==="register"&&N===null)return T({linkDigest:$},{linkDigest:"digest"}),h(P,c`${K(i,l,$)} AND ${ot(c`link_digest = ${$}`)}`,q=>[Mt(q),c`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${u}, l.digest, l.enrollment_revision, ${M}
            FROM registration_links l WHERE l.digest = ${$} AND ${q}`]);if(!["confirm","refuse"].includes(u)||$!==null)throw new Error("Invalid store input: purpose");return T({operationId:N},{operationId:"uuid"}),h(P,_(i,l,N,V(Ye,Ke,c`o.enrollment_revision IS NOT NULL`,ot(c`operation_id = ${N}`))),q=>[Mt(q),c`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${u}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${M}
          FROM operations o WHERE o.id = ${N} AND ${q}`])},async retryAfter(o,s,{operationId:i=null,linkDigest:l=null}){if(T({tenant:o,site:s},b),i===null==(l===null))throw new Error("Invalid store input: operationId or linkDigest");i===null?T({linkDigest:l},{linkDigest:"digest"}):T({operationId:i},{operationId:"uuid"});let u=i===null?c`link_digest = ${l}`:c`operation_id = ${i}`;return(await f(c`SELECT min(expires_at) - ${D} AS wait FROM challenges
        WHERE tenant = ${o} AND site = ${s} AND ${_e(u)} AND NOT ${ot(u)}`)).wait},async startedWith({tenant:o,site:s,operationId:i,challengeDigest:l,credentialId:u}){return T({tenant:o,site:s,operationId:i,challengeDigest:l,credentialId:u},{...b,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await f(c`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${i} AND o.tenant = ${o} AND o.site = ${s}
          AND c.digest = ${l}
          AND a.actor = ${"passkey:"+u}`)!=null},confirm:o=>ce("confirm",o),refuse:o=>ce("refuse",o)},Ht=(o,s,i,l)=>c`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${i} AND r.tenant = ${o} AND r.site = ${s} AND r.state = 'pending' AND ${l})`,xr={get:(o,s,i)=>f(c`SELECT * FROM passkeys WHERE tenant = ${o}
      AND site = ${s} AND credential_id = ${i}`),list:(o,s)=>A(c`SELECT * FROM passkeys WHERE tenant = ${o} AND site = ${s} ORDER BY created, credential_id`),pending:(o,s)=>A(c`SELECT * FROM pending_registrations WHERE tenant = ${o} AND site = ${s}
      AND state = 'pending' AND expires_at > ${D} ORDER BY expires_at, id`),issueLink({claimId:o,actor:s,tenant:i,site:l,principal:u,digest:E,ttl:w}){T({actor:s,tenant:i,site:l,principal:u,digest:E},{actor:"id",...b,principal:"id",digest:"digest"});let N=Ne(w,re.link);return h({claimId:o,event:"passkey.link",tenant:i,site:l,subject:E,actor:s},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${u})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${l} AND state = 'active')`,$=>[c`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${u}, e.revision, ${N}
          FROM enrollments e WHERE e.tenant = ${i} AND e.site = ${l} AND ${$}`])},async register({claimId:o,tenant:s,site:i,linkDigest:l,challengeDigest:u,credentialId:E,publicKey:w,signCount:N,backupEligible:$,backupState:M,ttl:P}){T({tenant:s,site:i,linkDigest:l,challengeDigest:u,credentialId:E,publicKey:w,signCount:N,backupEligible:$,backupState:M},{...b,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let q=Ne(P,re.registration),Z=await St(w);return h({claimId:o,event:"passkey.register",tenant:s,site:i,subject:o,actor:{kind:"link",name:l}},V(K(s,i,l),c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${u}
        AND c.purpose = 'register' AND c.link_digest = ${l} AND c.tenant = ${s} AND c.site = ${i}
        AND c.used_claim IS NULL AND c.expires_at > ${D})`),ae=>[Y(u,o,ae),c`UPDATE registration_links SET used_claim = ${o}
          WHERE digest = ${l} AND used_claim IS NULL AND ${ae}`,c`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${o}, l.digest, l.tenant, l.site, l.principal, ${E}, ${w}, ${Z},
            ${N}, ${Number($)}, ${Number(M)}, l.enrollment_revision, ${q}, 'pending'
          FROM registration_links l WHERE l.digest = ${l} AND ${ae}`])},accept({claimId:o,actor:s,tenant:i,site:l,pendingId:u,code:E}){return T({actor:s,tenant:i,site:l,pendingId:u,code:E},{actor:"id",...b,pendingId:"uuid",code:"id"}),h({claimId:o,event:"passkey.accept",tenant:i,site:l,subject:u,actor:s},Ht(i,l,u,c`r.short_code = ${E} AND r.expires_at > ${D}
          AND ${J(i,l,c`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),w=>[c`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${u} AND state = 'pending' AND ${w}`,c`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${D}
            FROM pending_registrations r WHERE r.id = ${u} AND ${w}`])},refuse({claimId:o,actor:s,tenant:i,site:l,pendingId:u}){return T({actor:s,tenant:i,site:l,pendingId:u},{actor:"id",...b,pendingId:"uuid"}),h({claimId:o,event:"passkey.refuse",tenant:i,site:l,subject:u,actor:s},Ht(i,l,u,c`1 = 1`),E=>[c`UPDATE pending_registrations SET state = 'refused' WHERE id = ${u} AND ${E}`])},disable({claimId:o,actor:s,tenant:i,site:l,credentialId:u}){T({actor:s,tenant:i,site:l,credentialId:u},{actor:"id",...b,credentialId:"blob"});let E=c`tenant = ${i} AND site = ${l} AND credential_id = ${u}`;return h({claimId:o,event:"passkey.disable",tenant:i,site:l,subject:u,actor:s},c`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,w=>[c`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${w}`])},enable({claimId:o,actor:s,tenant:i,site:l,credentialId:u,host:E}){T({actor:s,tenant:i,site:l,credentialId:u,host:E},{actor:"id",...b,credentialId:"blob",host:"host"});let w=c`k.tenant = ${i} AND k.site = ${l} AND k.credential_id = ${u}`,N=c`json_extract(r.subject, '$[2]')`;return h({claimId:o,event:"passkey.enable",tenant:i,site:l,subject:u,actor:s},c`EXISTS (SELECT 1 FROM passkeys k WHERE ${w} AND k.enabled = 0
          AND (SELECT ${N} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${E}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${N} <> ${E}
            AND r.at > k.created - ${ki})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,$=>[c`UPDATE passkeys AS k SET enabled = 1 WHERE ${w} AND ${$}`])}},He=o=>c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${o})`,ve=(o,s)=>c`UPDATE writer_authority SET generation = ${n+1}, phase = ${o}
    WHERE singleton = 1 AND ${s}`,We=(o,s)=>{if(T({other:o,snapshot:s},{other:"id",snapshot:"digest"}),o===t)throw new Error("Invalid store input: other");return JSON.stringify([o,s])},Ir={get:()=>f(c`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:o,actor:s}){return T({actor:s},{actor:"id"}),h({claimId:o,event:"writer.initialize",subject:t+"/1",actor:s},c`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,i=>[c`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${i}`],c`1 = 1`)},advance({claimId:o,actor:s,phase:i,idle:l=!1}){if(T({actor:s,idle:l},{actor:"id",idle:"flag"}),!["active","paused"].includes(i))throw new Error("Invalid store input: phase");return h({claimId:o,event:"writer."+i,subject:t+"/"+(n+1),actor:s},c`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${An} AND (${+!l} = 1 OR ${bn})`,u=>[ve(i,u)],c`1 = 1`)}},Lr={retire({claimId:o,actor:s,destination:i,snapshot:l,last:u}){return T({actor:s,last:u},{actor:"id",last:"digest"}),h({claimId:o,event:"writer.moved",subject:We(i,l),actor:s},c`${An} AND ${bn} AND ${Je(u)}`,E=>[ve("paused",E),wn(E)],He("paused"))},open({claimId:o,actor:s,source:i,snapshot:l,last:u}){return T({actor:s,last:u},{actor:"id",last:"digest"}),h({claimId:o,event:"writer.open",subject:We(i,l),actor:s},c`${Ze} = 'store.restore' AND ${Je(u)}`,E=>[ve("active",E)],He("paused"))},abandon({claimId:o,actor:s,source:i,snapshot:l,last:u,phase:E}){return T({actor:s,last:u},{actor:"id",last:"digest"}),h({claimId:o,event:"writer.abandoned",subject:We(i,l),actor:s},c`${Ze} IN ('store.restore', 'writer.open') AND ${Je(u)}`,w=>[ve("paused",w),wn(w)],He(E))},reclaim({claimId:o,actor:s,destination:i,snapshot:l,last:u}){return T({actor:s,last:u},{actor:"id",last:"digest"}),h({claimId:o,event:"writer.reclaimed",subject:We(i,l),actor:s},c`${Ze} = 'writer.moved' AND ${Je(u)}`,E=>[ve("active",E)],He("paused"))}};async function Cr(o){T({claimId:o},{claimId:"uuid"});try{let s=await f(c`SELECT event, subject FROM audit WHERE claim_id = ${o}`);return s?{kind:"won",claimId:o,event:s.event,subject:s.subject}:{kind:"unknown",claimId:o}}catch{return{kind:"unknown",claimId:o}}}let Mr={list:o=>A(c`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${o} ORDER BY a.seq`),async verify({pageSize:o=500,count:s=null}={}){T({pageSize:o},{pageSize:"positive"}),s!==null&&T({count:s},{count:"positive"});let i=$i,l=0;for(;;){let u=s===null?o:Math.min(o,s-i.count),E=await A(c`SELECT * FROM audit WHERE seq > ${l} ORDER BY seq LIMIT ${u}`);for(let w of E){let N=await Di(i,w);if(N.reason)return{ok:!1,seq:w.seq,claimId:w.claim_id,reason:N.reason};i=N,l=w.seq}if(i.count===s)return{ok:!0,...i};if(E.length<u)return s!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...i}}}};return{steps:Lr,store:{auth:ze((o,s)=>A({sql:o,params:s})," AND expires_at > "+D.sql),tenants:O,principals:C,sites:j,tokens:x,grants:L,enrollments:G,policies:F,operations:v,approvals:H,challenges:Or,passkeys:xr,writers:Ir,audit:Mr,resolve:Cr}}}var Qe=(e,t)=>Li(e,t).store;var Ce=Object.freeze([Oe]),ge=1024,Ci=36e5,ie=(e,t)=>[e,{error:{kind:t}}];async function Nt(e){let t=e.body?.getReader(),n=new Uint8Array(ge),r=0;for(;t;){let{done:a,value:d}=await t.read();if(a)break;if(r+d.length>ge)return t.cancel().catch(()=>{}),null;n.set(d,r),r+=d.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,r))}async function On(e,t){if(new URL(e.url).search)return ie(400,"invalid_query");let n;try{n=await Nt(e)}catch{return ie(400,"invalid_request")}return n===null?ie(413,"too_large"):t.includes(n)?null:ie(400,"invalid_request")}async function Mi(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),r=>r.toString(16).padStart(2,"0")).join("")}async function xn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var Tt=(e,t)=>e?.required_action===S.testChange&&e.principal===t.principal;async function In(e,{tenant:t,site:n,caller:r,request:a}){if(a.headers.get("content-type")!=="application/json")return ie(415,"unsupported_media_type");let d=await On(a,Ce);if(d)return d;let p=a.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(p))return ie(400,"invalid_idempotency_key");let y=await e.enrollments.get(t,n),m=await e.policies.get(t,n),A=await xn(e,e.operations.submit({claimId:te(),tenant:t,site:n,key:p,request:Ce[0],action:S.testChange,requesterDigest:r.digest,ttl:Ci,changeId:await Mi(r.principal,p),enrollmentRevision:y?.revision??1,policyRevision:m?.revision??1}));if(A.kind==="won")return[201,{operationId:A.claimId,state:"queued"}];if(A.kind==="existing")return[200,{operationId:A.operation.id,state:A.operation.state}];if(A.kind==="limited")return[...ie(429,"limited"),{"retry-after":String(Math.ceil(A.retryAfter/1e3))}];let f={conflict:409,refused:409,unsupported:409}[A.kind];return f?ie(f,A.kind):ie(503,"store_unavailable")}async function Ln(e,{tenant:t,site:n,id:r,caller:a,request:d}){let p=await On(d,[""]);if(p)return p;let y=await e.operations.get(t,n,r);if(!Tt(y,a))return ie(404,"not_found");let m=[200,{operationId:r,state:"cancelled"}];if(y.state==="cancelled")return m;let{kind:A}=await xn(e,e.operations.cancel({claimId:te(),tenant:t,site:n,operationId:r,requesterDigest:a.digest}));return A==="won"?m:A==="refused"?ie(409,"refused"):ie(503,"store_unavailable")}var Hi=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,Wi={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},ji=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function jn(e){let t=Hi.exec(new URL(e.url).pathname);if(!(!t||e.method!==Wi[t[2]]))return{tenant:t[1],name:t[2]}}var Cn=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],_t=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],Q=(e,t)=>[e,{error:{kind:t}}],Fn=(e,t)=>{let n=e.filter(r=>r.action===t);return{tenantWide:n.some(r=>r.site===null),sites:[...new Set(n.map(r=>r.site).filter(r=>r!==null))].sort()}};function Fi(e,t,{auth:n,siteStatus:r,writeStore:a,preflight:d}){let p={[S.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!r,"site"]],[S.preflight]:[["site.add.preflight",!!d?.available(t),"tenant"]],[S.operationsRead]:[["operations.read",!0,"site"]],[S.testChange]:[["operations.test_change",!!a,"site"]]},y=[];for(let m of[...new Set(e.map(A=>A.action))].sort()){let A=Fn(e,m);for(let[f,g,h]of p[m]??[[m,!1]]){let b=g?h==="tenant"&&!A.tenantWide?"tenant_grant_needed":h==="site"&&!A.sites.length?"site_grant_needed":void 0:"not_served";y.push({capability:f,action:m,...A,support:b?"unavailable":"available",...b&&{reason:b}})}}return{capabilities:y}}async function qi(e,t,n){if(new URL(e.url).search)return Q(400,"invalid_query");if(!n?.available(t))return Q(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return Q(415,"unsupported_media_type");let r,a;try{r=await Nt(e)}catch{return Q(400,"invalid_input")}if(r===null)return[413,{error:{kind:"too_large",limit:ge}}];if(!ji.test(r))return Q(400,"invalid_input");try{a=JSON.parse(r)}catch{return Q(400,"invalid_input")}let d=await n.run(t,{name:a.name},{signal:e.signal});return d.kind==="preflight"?[200,{kind:"preflight",...d.result}]:d.kind==="invalid_input"?Q(400,"invalid_input"):d.kind==="limited"?Q(429,"limited"):Q(503,d.kind==="busy"?"busy":"unavailable")}async function qn(e,t,n){let{auth:r,preflight:a,ready:d}=n,{tenant:p,name:y}=e;try{await d()}catch{return Q(503,"store_unavailable")}if(y==="preflights/site-add"){let f=await Ie(r,Cn(t),{tenant:p,site:null,action:S.preflight});if(!f.allowed)return _t(f);try{return await qi(t,p,a)}catch{return Q(503,"unavailable")}}let m=await gn(r,Cn(t),p);if(!m.allowed)return _t(m);let A=Fn(m.grants,S.siteRead);if(y==="sites"&&!A.tenantWide&&!A.sites.length)return _t({kind:"forbidden"});if(new URL(t.url).search||t.body)return Q(400,"invalid_query");if(y==="capabilities")return[200,Fi(m.grants,p,n)];if(typeof r.sites!="function")return Q(501,"capability_unavailable");try{return[200,{sites:(await r.sites(p)).filter(g=>A.tenantWide||A.sites.includes(g)).map(g=>({siteId:g}))}]}catch{return Q(503,"store_unavailable")}}var Me={type:"string"},vt=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),Mn=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),Hn={403:{description:"Refused"},503:{description:"Store unavailable"}},Wn={name:"tenant",in:"path",required:!0,schema:Me};function Un(e){let t="/api/v1/tenants/{tenant}/",n=(a,d)=>({get:{operationId:a,parameters:[Wn],security:[{bearer:[]}],responses:{200:Mn("Success",d),400:{description:"Unexpected query or request body"},...Hn}}}),r={[t+"capabilities"]:n("listCapabilities",vt({capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:Me,action:Me,tenantWide:{type:"boolean"},sites:{type:"array",items:Me},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}})),[t+"sites"]:n("listSites",vt({sites:{type:"array",items:vt({siteId:Me})}}))};return e&&(r[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[Wn],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:Mn("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...Hn,413:{description:"Body above "+ge+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),r}var Pn=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,zn=String.raw`export const TEXT_LIMIT = 200;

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
`,Bn=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,Xn=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var Gn="([A-Za-z0-9_-]{1,256})";var Jn=new RegExp("^/passkeys/register/"+Gn+"/"+Gn+"$");async function Kn(e,{tenant:t,site:n,operationId:r}){try{let a=await e.operations.get(t,n,r);if(a?.required_action!==S.testChange)return{kind:"refused"};if(a.state==="completed")return{kind:"completed"};if(a.state!=="running")return{kind:"refused"};let{kind:d}=await e.operations.completeTest({claimId:te(),tenant:t,site:n,operationId:r,runClaimId:a.run_claim});return d==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,r)).state==="completed"?"completed":d}}catch{return{kind:"unavailable"}}}var fe=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},R=(e,t)=>{if(!e)throw new fe(t)};function ye(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function Ee(e){R(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return R(ye(t)===e,"malformed"),t}var Zn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),$t=(e,t)=>e.length===t.length&&e.every((n,r)=>n===t[r]);function et(e,t,n){R(n<8&&t<e.length,"malformed");let r=e[t]>>5,a=e[t]&31,d=t+1,p=a;if(r===7)return R(a>=20&&a<=22,"malformed"),[[!1,!0,null][a-20],d];if(a>=24){R(a<=26,"malformed");let A=1<<a-24;R(d+A<=e.length,"malformed"),p=0;for(let f of e.subarray(d,d+A))p=p*256+f;R(p>=[24,256,65536][a-24],"malformed"),d+=A}if(r===0)return[p,d];if(r===1)return[-1-p,d];if(r===2||r===3){R(p<=e.length-d,"malformed");let A=e.subarray(d,d+p);return[r===2?A:Qn(A),d+p]}R(r!==6,"malformed");let y=()=>{let[A,f]=et(e,d,n+1);return d=f,A};if(r===4){let A=[];for(let f=0;f<p;f++)A.push(y());return[A,d]}let m=new Map;for(let A=0;A<p;A++){let f=y();R(["string","number"].includes(typeof f)&&!m.has(f),"malformed"),m.set(f,y())}return[m,d]}function Vn(e){let[t,n]=et(e,0,0);return R(n===e.length,"malformed"),t}function Qn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new fe("malformed")}}function er(e,{type:t,challenge:n,origin:r}){let a=Qn(e),d;try{d=JSON.parse(a)}catch{throw new fe("malformed")}R(d!==null&&typeof d=="object"&&!Array.isArray(d)&&JSON.stringify(d)===a.replaceAll("\\/","/"),"malformed"),R(d.type===t,"type"),R(typeof n=="string"&&n.length>0&&d.challenge===n,"challenge"),R(typeof r=="string"&&d.origin===r,"origin"),R((d.crossOrigin===void 0||d.crossOrigin===!1)&&d.topOrigin===void 0,"cross_origin")}async function tr(e,t,n){R(e.length>=37,"malformed"),R(typeof t=="string"&&t.length>0&&$t(e.subarray(0,32),await Zn(new TextEncoder().encode(t))),"rp_id");let r=e[32];R(r&1,"user_presence"),R(r&4,"user_verification");let a=!!(r&8),d=!!(r&16);R(a||!d,"backup_flags");let p=new DataView(e.buffer,e.byteOffset).getUint32(33);R(!!(r&64)===n,"malformed");let y={signCount:p,backupEligible:a,backupState:d},m=37;if(n){R(e.length>=55,"malformed");let A=e[53]*256+e[54];m=55+A,R(A>=1&&A<=1023&&m<e.length,"credential_id"),y.credentialId=e.subarray(55,m);let[,f]=et(e,m,0);y.publicKey=e.subarray(m,f),m=f}if(r&128){let[A,f]=et(e,m,0);R(A instanceof Map,"malformed"),m=f}return R(m===e.length,"malformed"),y}var Rt=2n**256n-2n**224n+2n**192n+2n**96n-1n,Ui=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,Yn=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Pi(e,t){return e<Rt&&t<Rt&&(t*t-e*e*e+3n*e-Ui)%Rt===0n}async function nr(e){let t=Vn(e);R(t instanceof Map,"public_key");let n=(m,A)=>{let f=t.get(m);return R(f instanceof Uint8Array&&(A===void 0||f.length===A),"public_key"),f},r=t.get(3);R(r===-7||r===-257,"algorithm");let a,d,p,y;if(r===-7){R(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let m=n(-2,32),A=n(-3,32);R(Pi(Yn(m),Yn(A)),"public_key"),a="raw",d=Uint8Array.from([4,...m,...A]),p={name:"ECDSA",namedCurve:"P-256"}}else{let m=n(-1),A=n(-2);y=m.length,R(t.size===4&&t.get(1)===3&&m.length>=256&&m.length<=512&&m[0]>=(m.length===256?128:1)&&m.at(-1)%2===1&&$t(A,[1,0,1]),"public_key"),a="jwk",d={kty:"RSA",n:ye(m),e:ye(A)},p={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:r,signatureLength:y,key:await crypto.subtle.importKey(a,d,p,!1,["verify"])}}catch{throw new fe("public_key")}}function zi(e){let t=new Uint8Array(64);R(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let r of[32,64]){let a=e[n+1],d=e.subarray(n+2,n+2+a);R(e[n]===2&&a>=1&&a<=33&&d.length===a,"signature");let p=d[0]===0;R(d[0]<128&&(p?a>1&&d[1]>=128:a<=32),"signature");let y=p?d.subarray(1):d;t.set(y,r-y.length),n+=2+a}return R(n===e.length,"signature"),t}async function Bi(e,t,n){let{algorithm:r,signatureLength:a,key:d}=await nr(e),p;r===-7?p=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},d,zi(t),n):(R(t.length===a,"signature"),p=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",d,t,n)),R(p===!0,"signature")}async function rr({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:r,origin:a,rpId:d}){er(Ee(t),{type:"webauthn.create",challenge:r,origin:a});let p=Vn(Ee(n));R(p instanceof Map&&p.size===3&&typeof p.get("fmt")=="string"&&p.get("attStmt")instanceof Map&&p.get("authData")instanceof Uint8Array,"malformed");let y=await tr(p.get("authData"),d,!0);return R($t(y.credentialId,Ee(e)),"credential_id"),await nr(y.publicKey),{credentialId:e,publicKey:ye(y.publicKey),signCount:y.signCount,backupEligible:y.backupEligible,backupState:y.backupState}}async function ir({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:r,challenge:a,origin:d,rpId:p,passkey:y}){R(typeof y?.credentialId=="string"&&e===y.credentialId,"credential_id");let m=Ee(t),A=Ee(n);er(m,{type:"webauthn.get",challenge:a,origin:d});let{signCount:f,backupEligible:g,backupState:h}=await tr(A,p,!1);R(g===y.backupEligible,"backup_flags");let b=new Uint8Array(A.length+32);return b.set(A),b.set(await Zn(m),A.length),await Bi(Ee(y.publicKey),Ee(r),b),R(f>y.signCount||f===0&&y.signCount===0,"counter"),{signCount:f,backupState:h}}var Xi=Object.freeze(["register","confirm","refuse"]),Gi=Xi.slice(1),Dt=()=>ye(crypto.getRandomValues(new Uint8Array(32))),sr=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),Ae=async e=>Array.from(await sr(e),t=>t.toString(16).padStart(2,"0")).join(""),tt=/^[A-Za-z0-9_-]{43}$/,ar=/^[A-Za-z0-9_-]{1,256}$/,Ji=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Ot(e,t,...n){return ye(await sr(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Ki(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var it=class extends Error{},ee=(e,t)=>{if(!e)throw new it(t)},nt=e=>async t=>{try{return await e(t)}catch(n){return n instanceof it?{kind:"refused",reason:n.message}:n instanceof fe?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function or({store:e,origin:t,rpId:n,accepts:r=[S.testChange]}){let a=new URL(t);if(a.origin!==t||a.hostname!==n||a.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function d(f){let g=await f;return g.kind==="unknown"&&(g=await e.resolve(g.claimId)),g.kind}async function p(f,g,h,b){let _=await d(f);if(_==="won")return null;if(_!=="refused")return{kind:_};let O=await e.challenges.retryAfter(g,h,b);return ee(O!==null,"store"),{kind:"limited",retryAfter:O}}async function y(f,g){ee(ar.test(f)&&ar.test(g),"input");let h=await e.enrollments.get(f,g);return ee(h?.state==="active","enrollment"),ee(Ki(h.admin_origin,n),"admin_host"),h}async function m(f,g,h,b){ee(Gi.includes(b),"purpose"),ee(Ji.test(h),"input");let _=await e.operations.get(f,g,h);return ee(_&&r.includes(_.required_action),"operation"),_}let A=(f,g,h)=>Ot(f,g,h.tenant,h.site,h.id,h.digest,h.enrollment_revision,h.policy_revision);return Object.freeze({origin:t,beginRegistration:nt(async({tenant:f,site:g,link:h})=>{ee(tt.test(h),"input");let b=await y(f,g),_=Dt(),O=await Ae(h),W=await Ot(_,"register",f,g,O),C=await p(e.challenges.issue({claimId:te(),actor:"passkey-page",tenant:f,site:g,purpose:"register",digest:await Ae(W),linkDigest:O,ttl:re.challenge}),f,g,{linkDigest:O});return C||{kind:"ok",nonce:_,adminOrigin:b.admin_origin,options:{challenge:W,rp:{id:n,name:"Pagefeather management at "+a.host},user:{id:Dt(),name:g,displayName:g},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:re.challenge}}}),finishRegistration:nt(async({tenant:f,site:g,link:h,nonce:b,credentialId:_,clientDataJSON:O,attestationObject:W})=>{ee(tt.test(h)&&tt.test(b),"input"),await y(f,g);let C=await Ae(h),j=await Ot(b,"register",f,g,C),x=await rr({credentialId:_,clientDataJSON:O,attestationObject:W,challenge:j,origin:t,rpId:n}),I=te(),L=await d(e.passkeys.register({claimId:I,tenant:f,site:g,linkDigest:C,challengeDigest:await Ae(j),...x,ttl:re.registration}));return ee(L!=="refused","store"),L!=="won"?{kind:L}:{kind:"ok",pendingId:I,shortCode:await St(x.publicKey)}}),beginDecision:nt(async({tenant:f,site:g,operationId:h,purpose:b})=>{let _=await y(f,g),O=await m(f,g,h,b),W=await e.policies.get(f,g),C=Dt(),j=await A(C,b,O),x=await p(e.challenges.issue({claimId:te(),actor:"passkey-page",tenant:f,site:g,purpose:b,digest:await Ae(j),operationId:h,ttl:re.challenge}),f,g,{operationId:h});return x||{kind:"ok",nonce:C,options:{challenge:j,rpId:n,allowCredentials:[],userVerification:"required",timeout:re.challenge},change:{operationId:h,changeId:O.change_id,action:O.required_action,request:JSON.parse(O.request),digest:O.digest,created:O.created,expiresAt:O.expires_at,adminOrigin:_.admin_origin,onePersonConfirms:W?.self_confirm===1}}}),finishDecision:nt(async({tenant:f,site:g,operationId:h,purpose:b,nonce:_,credentialId:O,clientDataJSON:W,authenticatorData:C,signature:j})=>{ee(tt.test(_),"input");let x=await y(f,g),I=await m(f,g,h,b),L=await e.passkeys.get(f,g,O);ee(L?.enabled===1,"passkey");let G=await A(_,b,I),F=b==="confirm"&&I.required_action===S.testChange&&["running","completed"].includes(I.state),{signCount:U,backupState:B}=await ir({credentialId:O,clientDataJSON:W,authenticatorData:C,signature:j,challenge:G,origin:t,rpId:n,passkey:{credentialId:L.credential_id,publicKey:L.public_key,signCount:F?0:L.sign_count,backupEligible:L.backup_eligible===1}});if(F)ee(await e.challenges.startedWith({tenant:f,site:g,operationId:h,challengeDigest:await Ae(G),credentialId:O}),"store");else{b==="confirm"&&await e.operations.completeLeftTest({tenant:f,site:g});let v=await d(e.challenges[b]({claimId:te(),tenant:f,site:g,operationId:h,challengeDigest:await Ae(G),credentialId:O,signCount:U,backupState:B}));if(ee(v!=="refused","store"),v!=="won")return{kind:v}}let k="refused";return b==="confirm"&&(k=(await Kn(e,{tenant:f,site:g,operationId:h})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:h,changeId:I.change_id,state:k,final:k!=="running",adminOrigin:x.admin_origin}})})}var Yi={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},cr=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),le=(e,t)=>cr(Yi[e],{error:{kind:e,retryAfter:t}}),dr=()=>le("unavailable"),Zi=16384;async function Vi(e){let t=e.body?.getReader(),n=[],r=0;for(;t;){let{done:p,value:y}=await t.read();if(p)break;if(r+=y.length,r>Zi)return t.cancel().catch(()=>{}),null;n.push(y)}let a=new Uint8Array(r),d=0;for(let p of n)a.set(p,d),d+=p.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(a)}var rt=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(r,{flow:a,params:{tenant:d,site:p}}){if(r.method!=="POST")return le("method_not_allowed");if(r.headers.has("authorization")||new URL(r.url).search)return le("invalid_request");if(r.headers.get("sec-fetch-site")!=="same-origin"||r.headers.get("origin")!==a.origin)return le("wrong_origin");if(r.headers.get("content-type")!=="application/json")return le("unsupported_media_type");let y;try{let g=await Vi(r);if(g===null)return le("too_large");if(y=JSON.parse(g),JSON.stringify(y)!==g||Object.keys(y).sort().join()!==[...n].sort().join()||!Object.values(y).every(h=>typeof h=="string"))return le("invalid_request")}catch{return le("invalid_request")}let m=await a[t]({...y,tenant:d,site:p});if(m.kind!=="ok")return le(m.kind,m.retryAfter);let{kind:A,...f}=m;return cr(200,f)}}),lr=Object.freeze([rt("registration/begin","beginRegistration",["link"]),rt("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),rt("decision/begin","beginDecision",["operationId","purpose"]),rt("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var Qi=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),xt="text/javascript; charset=utf-8",ea=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",Pn]],["/assets/pages/ui.js",[xt,zn]],["/assets/pages/register.js",[xt,Bn]],["/assets/pages/confirm.js",[xt,Xn]]]),ta={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},be=e=>String(e).replace(/[&<>"']/g,t=>ta[t]);function pr({title:e,module:t,data:n,main:r}){let a=Object.entries(n).map(([d,p])=>" data-"+d+'="'+be(p)+'"');return`<!doctype html>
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
`}var fr=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",mr=(e,t)=>`<dt>Tenant</dt><dd class="stored">${be(e)}</dd>
<dt>Site</dt><dd class="stored">${be(t)}</dd>`,na=(e,t,n)=>pr({title:"Register a passkey",module:"register.js",data:{api:fr(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${be(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${mr(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),ra=(e,t,n)=>pr({title:"Confirm a change",module:"confirm.js",data:{api:fr(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${mr(e,t)}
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
</section>`}),at="([A-Za-z0-9_-]{1,256})",ia="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",aa=new RegExp("^/changes/"+at+"/"+at+"/"+ia+"$"),sa=lr.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",at).replace("{site}",at)+"$")})),hr=(e,t)=>new Response(t,{headers:{...Qi,"content-type":e}}),ur=e=>hr("text/html; charset=utf-8",e);function gr({flow:e,ready:t=async()=>{}}){return async n=>{let r=new URL(n.url).pathname;for(let{route:p,pattern:y}of sa){let m=y.exec(r);if(m){try{await t()}catch{return dr()}return await p.handle(n,{flow:e,params:{tenant:m[1],site:m[2]}})}}if(n.method!=="GET")return null;let a=ea.get(r);if(a)return hr(...a);let d=Jn.exec(r);return d?ur(na(e,d[1],d[2])):(d=aa.exec(r),d?ur(ra(d[1],d[2],d[3])):null)}}var Ar=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:S.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:S.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:S.operationsRead,operationId:"getOperation"}],oa={operationId:{type:"string"},state:{type:"string"}},Er={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+ge+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},It=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:oa}}}}),ca=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+Ce.join(" or "),enum:Ce.map(e=>JSON.parse(e))}}}},responses:{...Er,200:It("The operation of an earlier request with this key"),201:It("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Er,200:It("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function da({writes:e=!1,preflight:t}={}){let n={};for(let r of Ar){let a=[...r.path.matchAll(/\{(\w+)\}/g)].map(d=>({name:d[1],in:"path",required:!0,schema:{type:"string"}}));r.path.endsWith("/operations")&&a.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),n[r.path]={[r.method.toLowerCase()]:{operationId:r.operationId,parameters:a,security:r.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}n["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(n,Un(t));for(let{path:r,parameters:a,...d}of e?ca:[]){let p=[...r.matchAll(/\{(\w+)\}/g)].map(y=>({name:y[1],in:"path",required:!0,schema:{type:"string"}}));n[r]={...n[r],post:{parameters:[...p,...a],security:[{bearer:[]}],...d}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:n}}function yr(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?xe(JSON.parse(e.result)):null),n}function z(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function br({auth:e,operations:t,siteStatus:n,preflight:r,writeStore:a,origin:d,ready:p=async()=>{}}){let y=a&&d?.rpId?gr({flow:or({store:a,origin:d.origin,rpId:d.rpId}),ready:p}):void 0,m=async(g,h,b,_)=>{let O=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(g.headers.get("authorization")??"")?.[1];return Ie(e,O,{tenant:h,site:b,action:_})},A=async(...g)=>{try{await p()}catch{return{allowed:!1,kind:"store_unavailable"}}return m(...g)},f=({kind:g})=>z({unauthenticated:401,forbidden:403,store_unavailable:503}[g]??503,{error:{kind:g}});return async g=>{let h=await y?.(g);if(h)return h;let b=new URL(g.url).pathname;if(g.method==="GET"&&b==="/api/v1/health")return z(200,{version:"1",status:"ok"});if(g.method==="GET"&&b==="/api/v1/openapi.json")return z(200,da({writes:!!a,preflight:r?.schema}));let _=jn(g);if(_)return z(...await qn(_,g,{auth:e,siteStatus:n,writeStore:a,preflight:r,ready:p}));let O=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(b);if(g.method==="GET"&&O){let[,F,U]=O,B=Ar.find(v=>v.path.endsWith("/status")),k=await A(g,F,U,B.action);if(!k.allowed)return f(k);if(new URL(g.url).search||g.body)return z(400,{error:{kind:"invalid_query"}});if(!n)return z(503,{error:{kind:"unavailable"}});try{let v=await n(F,U,{signal:g.signal,principal:k.principal,digest:k.digest});return v.kind==="not_found"?z(404,{error:{kind:"not_found"}}):v.kind!=="status"?z(503,{error:{kind:v.kind}}):z(200,v)}catch{return z(503,{error:{kind:"unavailable"}})}}let W=a&&g.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(b);if(W){let[,F,U,B]=W,k=await A(g,F,U,S.testChange);if(!k.allowed)return f(k);try{return z(...await(B?Ln:In)(a,{tenant:F,site:U,id:B,caller:k,request:g}))}catch{return z(503,{error:{kind:"store_unavailable"}})}}let C=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(b);if(g.method!=="GET"||!C)return z(404,{error:{kind:"not_found"}});let[,j,x,I]=C,L=await A(g,j,x,S.operationsRead),G=a&&I&&L.kind==="forbidden"?await m(g,j,x,S.testChange):L;if(!G.allowed)return f(G);try{if(I){let k=await t.get(j,x,I);return k&&(L.allowed||Tt(k,G))?z(200,yr(k,!0)):z(404,{error:{kind:"not_found"}})}let F=new URL(g.url).searchParams,U=F.get("limit");if([...F.keys()].some(k=>!["limit","cursor"].includes(k))||U!==null&&!/^[0-9]{1,3}$/.test(U))return z(400,{error:{kind:"invalid_query"}});let B;try{B=await t.historyPage(j,x,{limit:U===null?50:Number(U),cursor:F.get("cursor")})}catch(k){if(["Invalid limit","Invalid cursor"].includes(k.message))return z(400,{error:{kind:"invalid_query"}});throw k}return z(200,{operations:B.operations.map(k=>yr(k)),nextCursor:B.nextCursor})}catch{return z(503,{error:{kind:"store_unavailable"}})}}}var Te=3,la="5491401441bd3b55c698dc300abe143175b91dc7e3b6e5a53db1a8d3f7c1eeb9",ua=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),pa=`SELECT type, name, tbl_name, trim(replace(replace(replace(${ua}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function fa(e){let{rows:t}=await e.read({sql:pa+" ORDER BY type, name",params:[]});if(!t.length)throw new ne("unavailable");let n=t.map(a=>[a.type,a.name,a.tbl_name,a.sql]),r=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(r),a=>a.toString(16).padStart(2,"0")).join("")}async function wr(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function st(e){if(await fa(e)!==la)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+Te)}async function ma(e){if(await wr(e)!==Te)throw new Error("unsupported_schema");await st(e)}async function Lt(e,{storeId:t,generation:n}){if(!await Dn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}async function kr(e,t){await ma(e),await Lt(e,t)}var ha="private, no-store, no-cache, max-age=0",ga={"cache-control":ha,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Ea={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},ya="max-age=31536000",Sr="PF_MANAGEMENT_WRITES",Aa="test-change",Nr=e=>e===Aa;var ba=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function Tr(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!ba.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function _r(e,t=!1){let n=new Headers(e.headers);for(let[r,a]of Object.entries(ga))n.set(r,a);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",ya);for(let[r,a]of Object.entries(Ea))n.has(r)||n.set(r,a);return new Response(e.body,{status:e.status,headers:n})}function Ct(e,t,n){return _r(Response.json({error:{kind:t}},{status:e}),n)}function vr({origin:e,handler:t,accepts:n=()=>!0}){let r=e?.origin.startsWith("http:");return async a=>{if(!e)return Ct(503,"origin_not_configured");let d=null;try{d=new URL(a.url).origin}catch{}if(d!==e.origin||!n(a))return Ct(421,"wrong_origin",r);try{return _r(await t(a),r)}catch{return Ct(503,"unavailable",r)}}}var Rr="127.0.0.1";function ka(e,t){let n=Tr(e??new URL("http://"+Rr+":"+t).origin,{localPort:t});if(!n)throw new Error("Invalid PF_MANAGEMENT_ORIGIN: use http://127.0.0.1 or http://localhost with the listening port");return n}function Sa({origin:e,auth:t,operations:n,siteStatus:r,preflight:a,writeStore:d,ready:p}){return vr({origin:e,handler:br({auth:t,operations:n,siteStatus:r,preflight:a,writeStore:d,origin:e,ready:p}),accepts:y=>y.headers.get("host")===e?.host})}function $r(e){let t=e("PF_MANAGEMENT_STORE_ID"),n=e("PF_MANAGEMENT_GENERATION");if(!t||!/^[1-9][0-9]{0,14}$/.test(n??""))throw new Error("The service and its write routes need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION: the store and the generation of the database, readable by the service");return{storeId:t,generation:Number(n)}}function Na(e,t=n=>Deno.env.get(n)){let n;try{n=t(Sr)}catch{return}if(Nr(n))return Qe(De(e),$r(t))}function Ta(e,t){let{packageRoot:n,version:r,node:a,sites:d,preflight:p,profiles:y,workDir:m}=e,A=[...d,...p===!0?y??[]:[]],f=Object.fromEntries(A.map(g=>[g.tokenEnv,t(g.tokenEnv)]));return bt({packageRoot:n,version:r,node:a,sites:d,preflight:p,profiles:y,workDir:m,environment:f})}async function Dr(){let e=Deno.env.get("PF_MANAGEMENT_SQLITE");if(!e)throw new Error("Set PF_MANAGEMENT_SQLITE to the initialized database path");let t=ln(e);try{let h=t.db.prepare("SELECT version FROM schema_version LIMIT 2").all();if(h.length!==1||h[0].version!==Te)throw new Error("Unexpected version marker");await st(De(t.db))}catch(h){throw t.close(),new Error("Unsupported management schema. Expected version "+Te+". For a version 1 or 2 store, stop the service, make a backup, then run management/migrate.mjs",{cause:h})}let n=Number(Deno.env.get("PF_MANAGEMENT_PORT")??"8080");if(!Number.isInteger(n)||n<1||n>65535)throw new Error("Invalid port");let r=ka(Deno.env.get("PF_MANAGEMENT_ORIGIN"),n),a=Deno.env.get("PF_MANAGEMENT_STATUS_CONFIG"),d,p;if(a){let h=JSON.parse(await wa(a,"utf8")),b=await Ta(h,_=>Deno.env.get(_));d=on(b),p=sn(b)}let y=h=>{try{return Deno.env.get(h)}catch{return}},m;try{m=$r(y)}catch(h){throw t.close(),h}try{await kr(De(t.db),m)}catch(h){throw t.close(),new Error("The store is not the one of PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION",{cause:h})}let A=un(t.db),f=Na(t.db),g=()=>Lt(De(t.db),m);return Deno.serve({hostname:Rr,port:n},Sa({origin:r,auth:t,operations:A,siteStatus:d,preflight:p,writeStore:f,ready:g}))}await Dr();
