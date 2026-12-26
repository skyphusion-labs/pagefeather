var pi=Object.defineProperty;var fi=(e,t)=>{for(var n in t)pi(e,n,{get:t[n],enumerable:!0})};var wt={};fi(wt,{net:()=>en});var hi=Object.defineProperty,_e=(e,t)=>{for(var n in t)hi(e,n,{get:t[n],enumerable:!0})},en={};_e(en,{http:()=>dn,ip:()=>rn,socketAddr:()=>nn,tcp:()=>tn});var tn={};_e(tn,{bind:()=>At,isTcpListener:()=>yt,toString:()=>Ai,unstable_local_addr:()=>cn,unstable_new:()=>bt});var Zt=e=>(e=e.toLowerCase(),e.includes("ios")?"iOS":e==="android"?"Android":e==="darwin"?"MacOS":e==="win32"?"Windows":e==="freebsd"?"FreeBSD":e==="openbsd"?"OpenBSD":e==="linux"?"Linux":e?`Other:${e}`:"Unknown"),Et=()=>{if(typeof Bunny<"u")return{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"bunny",runtime_version:"unknown"};if(typeof Deno<"u"&&Deno.build!=null)return{_tag:"_Platform",version:"0.13.0",name:Zt(Deno.build.os),runtime:"deno",runtime_version:typeof Deno.version=="string"?Deno.version:Deno.version?.deno??"unknown"};let e=globalThis.process;return Object.prototype.toString.call(typeof e<"u"?e:0)==="[object process]"?{_tag:"_Platform",version:"0.13.0",name:Zt(e.platform),runtime:"node",runtime_version:e.version}:{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"unknown",runtime_version:"unknown"}},nn={};_e(nn,{InvalidAddr:()=>bi,isV4:()=>sn,v4:()=>le});var le={};_e(le,{ip:()=>gi,port:()=>mi,tryFromString:()=>Ei});var rn={};_e(rn,{toString:()=>on,tryParseFromString:()=>an});function on(e){return`${e[0]}.${e[1]}.${e[2]}.${e[3]}`}function an(e){let t=e.split(".").map(Number);return t.length!==4||t.some(n=>isNaN(n)||n<0||n>255)?new SyntaxError("Invalid IP address"):[t[0],t[1],t[2],t[3]]}function mi(e){return e.port}function gi(e){return e.ip}function Ei(e){let t=e.split(":");if(t.length!==2)return new SyntaxError("Invalid SocketAddrV4 address");let n=an(t[0]);if(n instanceof SyntaxError)return n;let r=Number(t[1]);return isNaN(r)||r<0||r>65535?new SyntaxError("Invalid Port"):{_tag:"SocketAddrV4",port:r,ip:n}}function sn(e){return e._tag==="SocketAddrV4"}var yi=Symbol("invalidAddr"),bi=class extends Error{_guard=yi;constructor(e){super(e),this.name="InvalidAddr"}toString(){return`${this.name}: ${this.message}`}};function yt(e){return e instanceof Object&&e._tag==="TcpListener"}function cn(e){return e.addr}function Ai(e){switch(e.addr._tag){case"SocketAddrV4":return`${le.ip(e.addr).join(".")}:${le.port(e.addr)}`;case"NoAddr":return"No addr associated to this listener. You should be running in a controlled environment."}}function bt(){switch(Et().runtime){case"bunny":return{_tag:"TcpListener",addr:{_tag:"NoAddr"}};default:return{_tag:"TcpListener",addr:{_tag:"SocketAddrV4",port:8080,ip:[127,0,0,1]}}}}function At(e){return{_tag:"TcpListener",addr:e}}var dn={};_e(dn,{internal_buildPullZoneHandler:()=>ln,serve:()=>pn,servePullZone:()=>Ni});var wi={get:()=>{}},ta=new Proxy({},wi);function ze(e){return e instanceof Response}function Qt(e){return e instanceof Request}function ln(e,t,n="node"){let r=async(o,d)=>{let u={status:o.status,statusText:o.statusText,headers:d};if(n==="node"&&d.get("content-type")==="text/html"&&o.body!==null){let f=await o.text();return d.delete("content-encoding"),new Response(f,u)}return new Response(o.body,u)};return async o=>{let d=new URL(o.url),u=new URL(e);d.protocol=u.protocol,d.hostname=u.hostname,d.port=u.port;let f=new Request(d,o);for(let E of t.onClientRequest){let g=await E({request:f});if(ze(g))return g;Qt(g)&&(f=g)}let b,m=!1;for(let E of t.onOriginRequest){let g=await E({request:f});if(ze(g)){b=g,m=!0;break}Qt(g)&&(f=g)}b===void 0&&(b=await fetch(f));let h=new Headers;for(let[E,g]of b.headers.entries())h.set(E,g);let A=await r(b,h);if(!m)for(let E of t.onOriginResponse){let g=await E({request:f,response:A});ze(g)&&(A=g)}for(let E of t.onClientResponse){let g=await E({request:f,response:A});ze(g)&&(A=g)}return A}}function un(e){if(typeof e=="object"&&e!==null){let t=e.port;return t!==void 0&&typeof t=="number"&&e.hostname!==void 0}return!1}function pn(e,t){let n,r;if(un(e)){let d=le.tryFromString(`${e.hostname}:${e.port}`);if(d instanceof Error)throw d;r=At(d),n=t}else yt(e)?(n=t,r=e):(n=e,r=bt());if(n===void 0)throw new Error("An issue happened.");switch(Et().runtime){case"bunny":return Bunny.v1.serve(n),{};case"node":return(void 0)(r,n);case"deno":{let d=cn(r);if(!sn(d))throw new Error("An issue happened with the addr.");let u=le.port(d),f=on(le.ip(d));return Deno.serve({port:u,hostname:f},n),{}}case"unknown":return{}}}function Ni(e,t){let n,r={url:"https://bunny.net"};if(t&&(r=t),un(e)){let h=le.tryFromString(`${e.hostname}:${e.port}`);if(h instanceof Error)throw h;n=At(h)}else yt(e)?n=e:(e&&(r=e),n=bt());let o=[],d=[],u=[],f=[],b=Et();switch(b.runtime){case"bunny":{Bunny.v1.registerMiddlewares({onOriginRequest:o,onOriginResponse:d,onClientRequest:u,onClientResponse:f});break}default:{let h=ln(r.url,{onClientRequest:u,onOriginRequest:o,onOriginResponse:d,onClientResponse:f},b.runtime==="node"?"node":"deno");pn(n,h)}}let m={};return m.onOriginResponse=h=>(d.push(h),m),m.onOriginRequest=h=>(o.push(h),m),m.onClientResponse=h=>(f.push(h),m),m.onClientRequest=h=>(u.push(h),m),m}var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change",siteAdd:"sites.add",siteAddApprove:"sites.add.approve"}),xe=Object.freeze([N.siteAdd,N.siteAddApprove]),ra=Object.freeze([N.preflight,N.siteRead,...xe]),Xe=Object.freeze([N.packagesWrite,N.testChange]),Se=Object.freeze([N.write,N.restore,N.remove,N.deleteData,N.siteAdd]),Ie=JSON.stringify({command:"test-change"}),fn=e=>JSON.stringify({command:"site-add",name:e}),_i=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData],["site-add",N.siteAdd]]);function hn(e){try{return _i.get(JSON.parse(e)?.command)??null}catch{return null}}var ia=Object.freeze(["sites.update","sites.rollback","sites.backup","sites.rotate_secrets","sites.reset_password","sites.remove.approve","sites.delete_data.approve","sites.restore.approve"]);async function pe(e,t,n,r){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let o=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),d=Array.from(new Uint8Array(o),u=>u.toString(16).padStart(2,"0")).join("");return await mn(e,d,n,r)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Ge(e,t,n,r){let o,d=await pe({async lookup(u){let f=await e.lookup(u);return o=f?.grants,Array.isArray(o)?{...f,grants:[...o,{site:null,action:"caller"}]}:f}},t,{tenant:n,site:null,action:"caller"},r);return d.allowed?{...d,grants:o}:d}async function mn(e,t,{tenant:n,site:r,action:o},d){let u;try{u=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!u||u.revokedAt!==null||!Number.isFinite(u.expiresAt)||u.expiresAt<=(d??Date.now()))return{allowed:!1,kind:"unauthenticated"};let f=b=>typeof b=="string"&&b.length>0;return!f(u.tenant)||!f(u.principal)||!Array.isArray(u.grants)||u.grants.some(b=>!b||typeof b!="object"||!f(b.action)||!(b.site===null||f(b.site)))?{allowed:!1,kind:"store_unavailable"}:!f(n)||u.tenant!==n||!f(o)||!(r===null||f(r))||!u.grants.some(b=>b.action===o&&b.site===r)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:u.principal,tenant:u.tenant}}function gn(e,t,{limit:n=50,cursor:r=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let o=null;if(r!==null){if(typeof r!="string"||r.length>256||!/^[A-Za-z0-9_-]+$/.test(r))throw new Error("Invalid cursor");try{o=JSON.parse(atob(r.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(o)||o.length!==2||!Number.isSafeInteger(o[0])||typeof o[1]!="string"||!/^[a-f0-9-]{36}$/.test(o[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(o?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...o?[o[0],o[0],o[1]]:[],n+1],page(d){let u=d.slice(0,n),f=u.at(-1);return{operations:u,nextCursor:d.length<=n?null:btoa(JSON.stringify([f.created,f.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}var Si=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function Ce(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Si.has(e.error?.kind)?e.error.kind:"execution"}),t}var Je=Object.freeze(["probe","reservation","database","bucket","kv","packs","script","route","install"]);function En(e,t,n){let r=n?.steps;return!n||Object.keys(n).length!==1||!Array.isArray(r)||new Set(r).size!==r.length||!r.every(o=>Je.includes(o))?null:{site:e,state:t,steps:Je.filter(o=>r.includes(o))}}function yn(e,t=""){return{async sites(n){return(await e("SELECT id, state FROM sites WHERE tenant = ? AND state <> 'removed' ORDER BY id",[n])).map(({id:r,state:o})=>({id:r,state:o}))},async lookup(n){let r=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(r.length!==1)return null;let o=r[0];if(!["tenant","principal","expires_at","revoked_at"].every(u=>Object.hasOwn(o,u)))throw new Error("Invalid token row");let d=await e(`SELECT site, action FROM grants WHERE tenant = ? AND principal = ? AND (site IS NULL OR action = 'operations.read'
          OR NOT EXISTS (SELECT 1 FROM sites s WHERE s.tenant = grants.tenant AND s.id = grants.site AND s.state = 'removed'))`,[o.tenant,o.principal]);return{tenant:o.tenant,principal:o.principal,expiresAt:o.expires_at,revokedAt:o.revoked_at,grants:d}}}}var fe=Object.freeze({any:"any",testChange:"test-change"}),q=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function Ke(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new q("unavailable",{cause:new Error("Invalid statement")});return e}var bn=new WeakSet;function c(e,...t){let n=e[0],r=[];t.forEach((d,u)=>{if(d!==null&&typeof d=="object"){if(!bn.has(d))throw new Error("Invalid SQL value");n+=d.sql,r.push(...d.params)}else n+="?",r.push(d);n+=e[u+1]});let o=Object.freeze({sql:n,params:Object.freeze(r)});return bn.add(o),o}var v=c`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,ki=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function Ti(e){let t=Ke(e).sql.replace(ki," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new q("unavailable",{cause:new Error("This statement is not a read")});return e}function Nt(e,t){return Object.freeze({work:e.work,read:async n=>e.read(Ti(n)),atomic:async n=>{if(t!==!0)throw new q("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var An=e=>Nt(e,!1),wn=e=>/constraint/i.test(e)?"unavailable":"unknown";var V=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Ri=5,vi=20,$i=60,Di=5,Oi=15,Nn=36e5,xi=10,Ii=5,Ci=2,Li=Object.freeze(["site-add"]),_n=Object.freeze({nothing_left:Object.freeze(["refused","failed"]),site_answers:Object.freeze(["completed"]),left_as_named:Object.freeze(["refused","failed","partial"])}),Mi=10,Hi=864e5,Wi=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),xn=Object.values(N),ji=[N.operationsRead,N.siteRead,N.preflight,N.approve,N.siteAddApprove],qi=xn.filter(e=>!ji.includes(e)),Fi=["completed","refused","failed","partial"],Ui={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:Wi,action:e=>xn.includes(e),word:e=>typeof e=="string"&&/^[a-z][a-z0-9_.]{0,63}$/.test(e),writeAction:e=>qi.includes(e),outcome:e=>Fi.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function S(e,t){for(let[n,r]of Object.entries(t))if(!Ui[r](e?.[n]))throw new Error("Invalid store input: "+n)}function ke(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return c`${v} + ${e}`}async function et(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function kt(e){return(await et(e)).slice(0,16).match(/.{4}/g).join("-")}var In=e=>et(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),Pi=(e,t)=>et(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),Bi=Object.freeze({count:0,last:null,full:null});async function zi({count:e,last:t,full:n},r){return r.previous!==t?{reason:"previous"}:r.digest!==await In(r)?{reason:"digest"}:{count:e+1,last:r.digest,full:await Pi(n,r)}}var St=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),Cn=e=>c([`(${e.map(t=>`'${t}'`).join(", ")})`]),Qe=c`(SELECT event FROM audit WHERE event IN ${Cn(Object.keys(St))} ORDER BY seq DESC LIMIT 1)`,Sn=c`COALESCE(${Qe}, 'none') NOT IN ${Cn(Object.keys(St).filter(e=>St[e]))}`,kn=c`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,Tn=e=>({optional:c`UPDATE tokens SET revoked_at = ${v} WHERE revoked_at IS NULL AND ${e}`}),Ye=e=>c`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,J=()=>crypto.randomUUID(),B=(...e)=>e.reduce((t,n)=>c`${t} AND ${n}`),Ln=c`(${xe[0]}, ${xe[1]})`,Rn=e=>c`CASE ${e} WHEN ${N.siteAdd} THEN ${N.siteAddApprove}
  ELSE ${N.approve} END`,he=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s
  WHERE s.tenant = ${e} AND s.id = ${t} AND s.state = ${n})`,Xi=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s WHERE s.tenant = ${e} AND s.id = ${t}
  AND s.state = CASE ${n} WHEN ${N.siteAdd} THEN 'pending' ELSE 'active' END)`,Me=Xi(c`o.tenant`,c`o.site`,c`o.required_action`),vn=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s WHERE s.tenant = ${e} AND s.id = ${t}
  AND s.state = 'pending' AND (s.add_id IS NULL OR s.add_id = ${n}))`,Le=({token:e,tenant:t,principal:n,site:r,action:o})=>c`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${v} AND g.action = ${o}
    AND CASE WHEN g.action IN ${Ln} THEN g.site IS NULL ELSE g.site = ${r} END)`,$n=e=>c`(SELECT principal FROM tokens WHERE digest = ${e})`,_t=Le({token:c`o.requester_token`,tenant:c`o.tenant`,principal:c`o.principal`,site:c`o.site`,action:c`o.required_action`}),Gi=c`(${Xe[0]}, ${Xe[1]})`,Dn=c`o.required_action IN (${Se[0]}, ${Se[1]},
  ${Se[2]}, ${Se[3]}, ${Se[4]})`,Ji=c`CASE o.required_action WHEN ${N.siteAdd}
  THEN ${Me}
    AND NOT EXISTS (SELECT 1 FROM operations r WHERE r.tenant = o.tenant AND r.state IN ('running', 'unknown')
      AND r.required_action = ${N.siteAdd})
    AND (SELECT count(*) FROM operations r WHERE r.state = 'running'
      AND r.required_action = ${N.siteAdd}) < ${Ci}
  ELSE ${Me} END`,Ki=c`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Ve=c`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Gi}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Ze=c`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${v}`,On=c`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Mn(e,{storeId:t,generation:n}){let r=await Tt(e,{storeId:t,generation:n}).writers.get();return r?.store_id===t&&r.generation===n}function Yi(e,{storeId:t,generation:n,commands:r=[]}){if(S({storeId:t,generation:n},{storeId:"id",generation:"positive"}),!Array.isArray(r)||!r.every(s=>Li.includes(s)))throw new Error("Invalid store input: commands");let o=Number(r.includes("site-add")),d=c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:u}=e,f=(s,a)=>u===fe.any||u===fe.testChange&&s===N.testChange&&a===Ie,b=u===fe.any?c`(o.required_action <> ${N.siteAdd} OR ${o} = 1)`:u===fe.testChange?c`o.required_action = ${N.testChange} AND o.request = ${Ie}`:c`1 = 0`,m=async s=>(await e.read(s)).rows,h=async s=>(await m(s))[0]??null;async function A({claimId:s,event:a,tenant:i=null,site:l=null,subject:p,actor:y},w,_,R){S({claimId:s},{claimId:"uuid"}),typeof y=="string"?(S({actor:y},{actor:"id"}),y="operator:"+y):y=y.kind+":"+y.name;let D=await In({claim_id:s,event:a,tenant:i,site:l,subject:p,actor:y}),C=c`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${s})`,x=[c`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${s}, ${i}, ${l}, ${a}, ${p}, ${y}, ${v}, ${D},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${R} AND ${w}`,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${C}`];for(let ee of _(C,s)){if(ee.optional){x.push(ee.optional);continue}x.push(ee,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${C}`)}let P;try{P=await e.atomic(x)}catch(ee){if(!(ee instanceof q)||ee.kind!=="unavailable")return{kind:"unknown",claimId:s};try{return{kind:(await h(c`SELECT digest FROM audit WHERE claim_id = ${s}`))?.digest===D?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:s}}}let Q=Array.isArray(P)&&P.length===x.length?P[0]?.changes:null;return Q===1?{kind:"won",claimId:s}:Q===0?{kind:"refused"}:{kind:"unknown",claimId:s}}async function E(s,a,i,l=d){let p=await A(s,a,i,l);return p.kind==="stored"?{kind:"unknown",claimId:s.claimId}:p}let g={tenant:"id",site:"id"},k=(s,a,i,l)=>c`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${i} AND o.tenant = ${s} AND o.site = ${a} AND ${l})`,$={add({claimId:s,actor:a,tenant:i}){return S({actor:a,tenant:i},{actor:"id",tenant:"id"}),E({claimId:s,event:"tenant.add",tenant:i,subject:i,actor:a},c`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${i})`,l=>[c`INSERT INTO tenants (id) SELECT ${i} WHERE ${l}`])},list:()=>m(c`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id AND state <> 'removed') AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${v}) AS tokens
      FROM tenants t ORDER BY t.id`)},H=s=>c`EXISTS (SELECT 1 FROM tenants WHERE id = ${s})`,M={add({claimId:s,actor:a,tenant:i,principal:l}){return S({actor:a,tenant:i,principal:l},{actor:"id",tenant:"id",principal:"id"}),E({claimId:s,event:"principal.add",tenant:i,subject:l,actor:a},c`${H(i)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${l})`,p=>[c`INSERT INTO principals (tenant, id) SELECT ${i}, ${l} WHERE ${p}`])}},K={add({claimId:s,actor:a,tenant:i,site:l}){return S({actor:a,tenant:i,site:l},{actor:"id",...g}),E({claimId:s,event:"site.add",tenant:i,site:l,subject:l,actor:a},c`${H(i)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${l})`,p=>[c`INSERT INTO sites (tenant, id) SELECT ${i}, ${l} WHERE ${p}`])},list:s=>m(c`SELECT tenant, id, state FROM sites WHERE tenant = ${s} ORDER BY id`)},Y={issue({claimId:s,actor:a,tenant:i,principal:l,digest:p,ttl:y}){S({actor:a,tenant:i,principal:l,digest:p},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let w=ke(y,V.token);return E({claimId:s,event:"token.issue",tenant:i,subject:p,actor:a},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${l})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${p})`,_=>[c`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${p}, ${i}, ${l}, ${w} WHERE ${_}`])},revoke({claimId:s,actor:a,tenant:i,digest:l}){return S({actor:a,tenant:i,digest:l},{actor:"id",tenant:"id",digest:"digest"}),E({claimId:s,event:"token.revoke",tenant:i,subject:l,actor:a},c`EXISTS (SELECT 1 FROM tokens WHERE digest = ${l} AND tenant = ${i} AND revoked_at IS NULL)`,p=>[c`UPDATE tokens SET revoked_at = ${v} WHERE digest = ${l} AND ${p}`])},list:s=>m(c`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${s} ORDER BY t.principal, t.digest`)};function G({actor:s,tenant:a,principal:i,site:l,action:p},y="action"){return S({actor:s,tenant:a,principal:i,action:p},{actor:"id",tenant:"id",principal:"id",action:y}),l!==null&&S({site:l},{site:"id"}),{subject:JSON.stringify([i,l,p]),match:c`tenant = ${a} AND principal = ${i} AND site IS ${l} AND action = ${p}`}}let F={list:(s,a)=>m(c`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${s} AND site IS ${a} ORDER BY principal, action`),add(s){let{claimId:a,actor:i,tenant:l,principal:p,site:y,action:w}=s,{subject:_,match:R}=G(s);return E({claimId:a,event:"grant.add",tenant:l,site:y,subject:_,actor:i},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${l} AND id = ${p})
          AND (${y} IS NULL OR ${he(l,y,"active")})
          AND ${+(y===null||!xe.includes(w))} = 1
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${R})`,D=>[c`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${l}, ${p}, ${y}, ${w} WHERE ${D}`])},remove(s){let{claimId:a,actor:i,tenant:l,site:p}=s,{subject:y,match:w}=G(s,"word");return E({claimId:a,event:"grant.remove",tenant:l,site:p,subject:y,actor:i},c`EXISTS (SELECT 1 FROM grants WHERE ${w})`,_=>[c`DELETE FROM grants WHERE ${w} AND ${_}`])}},ne={get:(s,a)=>h(c`SELECT * FROM enrollments WHERE tenant = ${s} AND site = ${a}`),set({claimId:s,actor:a,tenant:i,site:l,adminOrigin:p,state:y,expectedRevision:w,resume:_=!1}){if(S({actor:a,tenant:i,site:l,adminOrigin:p,expectedRevision:w},{actor:"id",...g,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(y)||_&&y!=="active")throw new Error("Invalid store input: state");return E({claimId:s,event:"enrollment."+(_?"resumed":y),tenant:i,site:l,subject:p,actor:a},B(c`${he(i,l,"active")}
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${i} AND site = ${l}), 0) = ${w}`,..._?[c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${l}
            AND state = 'suspended' AND admin_origin = ${p})`]:[]),R=>[c`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${i}, ${l}, ${p}, 1, ${y} WHERE ${R}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},se={get:(s,a)=>h(c`SELECT * FROM policies WHERE tenant = ${s} AND site = ${a}`),set({claimId:s,actor:a,tenant:i,site:l,selfConfirm:p,expectedRevision:y}){return S({actor:a,tenant:i,site:l,selfConfirm:p,expectedRevision:y},{actor:"id",...g,selfConfirm:"flag",expectedRevision:"count"}),E({claimId:s,event:"policy.set",tenant:i,site:l,subject:"self_confirm="+p,actor:a},c`${he(i,l,"active")}
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${i} AND site = ${l}), 0) = ${y}`,w=>[c`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${i}, ${l}, 1, ${Number(p)} WHERE ${w}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},ce=(s,a,i,l)=>({optional:c`DELETE FROM sites
    WHERE tenant = ${s} AND id = ${a} AND state = 'pending' AND ${l}
      AND EXISTS (SELECT 1 FROM operations o WHERE o.id = ${i}
        AND o.required_action = ${N.siteAdd} AND o.run_claim IS NULL)`}),de=({claimId:s,actor:a,tenant:i,site:l,operationId:p})=>E({claimId:s,event:"operation.expire",tenant:i,site:l,subject:p,actor:a},k(i,l,p,c`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${v})`),y=>[c`UPDATE operations SET state = 'expired', updated = ${v} WHERE id = ${p} AND ${y}`,ce(i,l,p,y)]);async function U(s,a){try{let i=await h(c`SELECT id FROM operations WHERE tenant = ${s} AND site = ${a}
        AND state = 'queued' AND required_action = ${N.siteAdd} AND expires_at <= ${v}`);i&&await de({claimId:J(),actor:{kind:"service",name:"site-add"},tenant:s,site:a,operationId:i.id})}catch{}}let I={get:(s,a,i)=>h(c`SELECT * FROM operations WHERE tenant = ${s} AND site = ${a} AND id = ${i}`),async historyPage(s,a,i){let l=gn(s,a,i);return l.page(await m(l))},async submit({claimId:s,tenant:a,site:i,key:l,request:p,action:y,requesterDigest:w,ttl:_,changeId:R=null,enrollmentRevision:D=null,policyRevision:C=null}){S({tenant:a,site:i,key:l,request:p,action:y,requesterDigest:w},{...g,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let x=Xe.includes(y);if(hn(p)!==(x?null:y))throw new Error("Invalid store input: action");if(x)S({changeId:R,enrollmentRevision:D,policyRevision:C},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(R!==null||D!==null||C!==null)throw new Error("Invalid store input: changeId");let P=y===N.siteAdd;if(P&&p!==fn(i))throw new Error("Invalid store input: request");let Q=ke(_,V.operation);if(!f(y,p))return{kind:"unsupported"};let ee=await et(JSON.stringify([i,p])),te=$n(w),Kt=Le({token:w,tenant:a,principal:te,site:i,action:y}),Oe=[Kt,c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND principal = ${te} AND key = ${l})`];P?Oe.push(c`${o} = 1`,c`NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${a} AND id = ${i})`):Oe.push(he(a,i,"active")),x&&Oe.push(c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND site = ${i} AND change_id = ${R})`,c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${a} AND site = ${i}
            AND state = 'active' AND revision = ${D})`,c`EXISTS (SELECT 1 FROM policies WHERE tenant = ${a} AND site = ${i} AND revision = ${C})`);let Yt=c`tenant = ${a} AND state = 'queued' AND expires_at > ${v}`,Ue=c`tenant = ${a} AND created > ${v} - ${Nn}`,ht=c`principal = ${te}`,Vt=c`expires_at - ${v}`,Pe=c`created + ${Nn} - ${v}`,mt=[[Yt,Vt,vi],[Ue,Pe,$i],[B(Yt,ht),Vt,Di],[B(Ue,ht),Pe,Oi]];if(P){let W=c`required_action = ${N.siteAdd}`;mt.push([B(Ue,W),Pe,xi],[B(Ue,ht,W),Pe,Ii])}let li=B(...mt.map(([W,,Ne])=>c`(SELECT count(*) FROM operations WHERE ${W}) < ${Ne}`)),ui=mt.map(([W,Ne,Be])=>c`coalesce((SELECT ${Ne} FROM operations WHERE ${W} ORDER BY 1 DESC LIMIT 1 OFFSET ${Be-1}), 0)`).reduce((W,Ne)=>c`${W}, ${Ne}`);await I.completeLeftTest({tenant:a,site:i}),P&&await U(a,i);let we=await A({claimId:s,event:"operation.submit",tenant:a,site:i,subject:s,actor:{kind:"token",name:w}},B(...Oe,li),W=>[...P?[c`INSERT INTO sites (tenant, id, state, add_id) SELECT ${a}, ${i}, 'pending', ${s} WHERE ${W}`]:[],c`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${s}, ${a}, ${te}, ${i}, ${l}, ${ee}, 'queued', ${v}, ${v},
          ${p}, ${y}, ${w}, ${Q}, ${R}, ${D}, ${C}
        WHERE ${W}`],d);if(!["refused","stored"].includes(we.kind))return we;let gt=we.kind==="stored"?{kind:"unknown",claimId:s}:we;try{let W=await h(c`SELECT * FROM operations WHERE tenant = ${a} AND principal = ${te}
          AND key = ${l} AND ${Kt}`);if(!W){let Be=we.kind==="refused"&&await h(c`SELECT max(${ui}) AS wait WHERE ${B(...Oe)}`);return Be?.wait>0?{kind:"limited",retryAfter:Be.wait}:gt}return W.digest===ee&&W.required_action===y&&W.requester_token===w&&W.change_id===R?{kind:"existing",operation:W}:{kind:"conflict"}}catch{return gt===we?{kind:"unavailable"}:gt}},cancel({claimId:s,tenant:a,site:i,operationId:l,requesterDigest:p}){S({tenant:a,site:i,operationId:l,requesterDigest:p},{...g,operationId:"uuid",requesterDigest:"digest"});let y=Le({token:p,tenant:a,principal:c`o.principal`,site:i,action:c`o.required_action`});return E({claimId:s,event:"operation.cancel",tenant:a,site:i,subject:l,actor:{kind:"token",name:p}},k(a,i,l,c`o.state = 'queued' AND ${y}`),w=>[c`UPDATE operations SET state = 'cancelled', updated = ${v} WHERE id = ${l} AND ${w}`,ce(a,i,l,w)])},expire({claimId:s,actor:a,tenant:i,site:l,operationId:p}){return S({actor:a,tenant:i,site:l,operationId:p},{actor:"id",...g,operationId:"uuid"}),de({claimId:s,actor:a,tenant:i,site:l,operationId:p})},claim({claimId:s,tenant:a,site:i,operationId:l,approvalId:p,configRevision:y}){S({tenant:a,site:i,operationId:l,approvalId:p,configRevision:y},{...g,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let w=Le({token:c`a.approver_token`,tenant:c`a.tenant`,principal:c`a.approver`,site:c`a.site`,action:Rn(c`a.action`)});return E({claimId:s,event:"operation.claim",tenant:a,site:i,subject:l,actor:{kind:"approval",name:p}},k(a,i,l,B(b,Dn,Ze,_t,Ve,On,Ji,c`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${p} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${v}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${y}
          AND ${w})`)),_=>[c`UPDATE approvals SET consumed_at = ${v}, consumed_claim = ${s}
          WHERE id = ${p} AND consumed_at IS NULL AND ${_}`,c`UPDATE operations SET state = 'running', run_claim = ${s}, updated = ${v}
          WHERE id = ${l} AND state = 'queued' AND ${_}`])},finish({claimId:s,actor:a,tenant:i,site:l,operationId:p,runClaimId:y,state:w,result:_}){S({actor:a,tenant:i,site:l,operationId:p,runClaimId:y},{actor:"id",...g,operationId:"uuid",runClaimId:"uuid"}),w!=="unknown"&&S({state:w},{state:"outcome"});let R=_!==null&&typeof _=="object"&&"steps"in _&&!("code"in _),D=R?En(l,w,_):Ce(_);if(R&&!D)throw new Error("Invalid store input: result");if(R&&w!=="unknown"&&D.steps.length===0!=(w==="refused"||w==="failed"))throw new Error("Invalid store input: result");let C=R?c`o.required_action = ${N.siteAdd}`:_===null&&w==="unknown"?c`1 = 1`:c`o.required_action <> ${N.siteAdd}`;return E({claimId:s,event:"operation."+w,tenant:i,site:l,subject:p,actor:a},k(i,l,p,c`o.state = 'running' AND o.run_claim = ${y} AND ${C}
          AND ${R&&w==="completed"?vn(i,l,p):c`1 = 1`}`),x=>[c`UPDATE operations SET state = ${w}, result = ${JSON.stringify(D)}, updated = ${v}
          WHERE id = ${p} AND state = 'running' AND ${x}`,...R&&w==="completed"?[c`UPDATE sites SET state = 'active'
            WHERE tenant = ${i} AND id = ${l} AND state = 'pending'
              AND (add_id IS NULL OR add_id = ${p}) AND ${x}`]:[]])},completeTest({claimId:s,tenant:a,site:i,operationId:l,runClaimId:p}){return S({tenant:a,site:i,operationId:l,runClaimId:p},{...g,operationId:"uuid",runClaimId:"uuid"}),E({claimId:s,event:"operation.completed",tenant:a,site:i,subject:l,actor:{kind:"service",name:"test-change"}},k(a,i,l,c`o.state = 'running' AND o.run_claim = ${p}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),y=>[c`UPDATE operations SET state = 'completed', result = ${JSON.stringify(Ce({code:0,ok:!0}))},
        updated = ${v} WHERE id = ${l} AND state = 'running' AND ${y}`])},async completeLeftTest({tenant:s,site:a}){S({tenant:s,site:a},g);try{let i=await h(c`SELECT id, run_claim FROM operations WHERE tenant = ${s} AND site = ${a}
          AND state = 'running' AND required_action = ${N.testChange}`);return i?await I.completeTest({claimId:J(),tenant:s,site:a,operationId:i.id,runClaimId:i.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:s,actor:a,tenant:i,site:l,operationId:p}){return S({actor:a,tenant:i,site:l,operationId:p},{actor:"id",...g,operationId:"uuid"}),E({claimId:s,event:"operation.recover",tenant:i,site:l,subject:p,actor:a},k(i,l,p,c`o.state = 'running'`),y=>[c`UPDATE operations SET state = 'unknown', updated = ${v}
          WHERE id = ${p} AND state = 'running' AND ${y}`])},async recoverAdds({actor:s}){S({actor:s},{actor:"id"});let a;try{a=await m(c`SELECT tenant, site, id FROM operations WHERE state = 'running'
          AND required_action = ${N.siteAdd} ORDER BY created, id`)}catch{return{kind:"unavailable"}}let i=[],l=[];for(let{tenant:p,site:y,id:w}of a){let{kind:_}=await I.recover({claimId:J(),actor:s,tenant:p,site:y,operationId:w});(_==="won"?i:l).push(w)}return{kind:"done",recovered:i,left:l}},settle({claimId:s,actor:a,tenant:i,site:l,operationId:p,state:y,evidence:w=null}){if(S({actor:a,tenant:i,site:l,operationId:p,state:y},{actor:"id",...g,operationId:"uuid",state:"outcome"}),w===null)return E({claimId:s,event:"operation.settle",tenant:i,site:l,subject:p,actor:a},k(i,l,p,c`o.state = 'unknown' AND o.required_action IS NOT ${N.siteAdd}`),D=>[c`UPDATE operations SET state = ${y}, updated = ${v}
            WHERE id = ${p} AND state = 'unknown' AND ${D}`]);if(!Object.hasOwn(_n,w)||!_n[w].includes(y))throw new Error("Invalid store input: evidence");let _=c`NOT EXISTS (SELECT 1 FROM audit e WHERE e.subject = o.id
        AND e.event IN ('operation.settle.refused.nothing_left', 'operation.settle.failed.nothing_left'))`,R=vn(i,l,p);return E({claimId:s,event:"operation.settle."+y+"."+w,tenant:i,site:l,subject:p,actor:a},k(i,l,p,B(c`o.required_action = ${N.siteAdd}
        AND o.state IN ('unknown', 'refused', 'failed', 'partial')`,w==="left_as_named"?c`(o.state = 'unknown' OR ${R})`:R,_)),D=>[c`UPDATE operations SET state = ${y}, updated = ${v},
          result = CASE WHEN result IS NULL OR result = 'null' THEN result ELSE json_set(result, '$.state', ${y}) END
          WHERE id = ${p} AND ${D}`,...w==="nothing_left"?[c`DELETE FROM sites
          WHERE tenant = ${i} AND id = ${l} AND state = 'pending'
            AND (add_id IS NULL OR add_id = ${p}) AND ${D}`]:[],...w==="site_answers"?[c`UPDATE sites SET state = 'active'
          WHERE tenant = ${i} AND id = ${l} AND state = 'pending'
            AND (add_id IS NULL OR add_id = ${p}) AND ${D}`]:[]])},handOver({claimId:s,actor:a,tenant:i,site:l,operationId:p}){return S({actor:a,tenant:i,site:l,operationId:p},{actor:"id",...g,operationId:"uuid"}),E({claimId:s,event:"operation.handover",tenant:i,site:l,subject:p,actor:a},k(i,l,p,c`o.required_action = ${N.siteAdd}
          AND o.state IN ('completed', 'refused', 'failed')`),()=>[])},async getAdd({tenant:s,operationId:a,callerDigest:i}){return S({tenant:s,operationId:a,callerDigest:i},{tenant:"id",operationId:"uuid",callerDigest:"digest"}),h(c`SELECT o.id, o.tenant, o.site, o.state, o.digest, o.request, o.result, o.created, o.updated, o.expires_at
        FROM operations o WHERE o.id = ${a} AND o.tenant = ${s} AND o.required_action = ${N.siteAdd}
          AND EXISTS (SELECT 1 FROM tokens t WHERE t.digest = ${i} AND t.tenant = o.tenant
            AND t.revoked_at IS NULL AND t.expires_at > ${v}
            AND (t.principal = o.principal OR EXISTS (SELECT 1 FROM grants g WHERE g.tenant = t.tenant
              AND g.principal = t.principal AND g.site IS NULL AND g.action IN ${Ln})))`)}},re={issue({claimId:s,tenant:a,site:i,operationId:l,approverDigest:p,configRevision:y,ttl:w,digest:_=null}){S({tenant:a,site:i,operationId:l,approverDigest:p,configRevision:y},{...g,operationId:"uuid",approverDigest:"digest",configRevision:"id"}),_!==null&&S({digest:_},{digest:"digest"});let R=ke(w,V.approval),D=$n(p);return E({claimId:s,event:"approval.issue",tenant:a,site:i,subject:l,actor:{kind:"token",name:p}},k(a,i,l,B(b,Ze,Dn,_t,Ve,Me,Le({token:p,tenant:a,principal:D,site:i,action:Rn(c`o.required_action`)}),c`${D} <> o.principal`,c`(o.digest = ${_} OR (${_} IS NULL AND o.required_action <> ${N.siteAdd}))`)),C=>[c`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${s}, ${D}, o.principal, o.tenant, o.site, o.id, ${R},
            o.digest, ${y}, o.required_action, o.requester_token, ${p}
          FROM operations o WHERE o.id = ${l} AND ${C}`])}},O=(s,a,i)=>c`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${s} AND e.site = ${a} AND e.state = 'active' AND e.revision = ${i}
      AND ${he(s,a,"active")})`,oe=(s,a,i)=>c`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${i} AND l.tenant = ${s} AND l.site = ${a} AND l.used_claim IS NULL
      AND l.expires_at > ${v} AND ${O(s,a,c`l.enrollment_revision`)})`,Bt=(s,a,i)=>c`UPDATE challenges SET used_claim = ${a}
    WHERE digest = ${s} AND used_claim IS NULL AND ${i}`;function zt(s,a){let{claimId:i,tenant:l,site:p,operationId:y,challengeDigest:w,credentialId:_,signCount:R,backupState:D}=a;S({tenant:l,site:p,operationId:y,challengeDigest:w,credentialId:_,signCount:R,backupState:D},{...g,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let C=s==="confirm",x=c`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${_} AND k.enabled = 1
      AND (${R} > k.sign_count OR (${R} = 0 AND k.sign_count = 0)))`,P=c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${w}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${s} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${v})`,Q=[Ze,Ve,x,P],ee=c`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${_} AND g.action = o.required_action)`;return C&&Q.push(b,Ki,ee,_t,On,Me),E({claimId:i,event:"operation."+s,tenant:l,site:p,subject:y,actor:{kind:"passkey",name:_}},k(l,p,y,B(...Q)),te=>[Bt(w,i,te),c`UPDATE passkeys SET sign_count = ${R}, backup_state = ${Number(D)}
        WHERE tenant = ${l} AND site = ${p} AND credential_id = ${_} AND ${te}`,C?c`UPDATE operations SET state = 'running', run_claim = ${i}, updated = ${v}
          WHERE id = ${y} AND state = 'queued' AND ${te}`:c`UPDATE operations SET state = 'refused', updated = ${v}
          WHERE id = ${y} AND state = 'queued' AND ${te}`])}let Xt=s=>c`${s} AND used_claim IS NULL AND expires_at > ${v}`,ft=s=>c`(SELECT count(*) FROM challenges WHERE ${Xt(s)}) < ${Ri}`,Gt=s=>({optional:c`DELETE FROM challenges WHERE ${s} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${v} ORDER BY expires_at LIMIT ${Mi})`}),ii={issue({claimId:s,actor:a,tenant:i,site:l,purpose:p,digest:y,ttl:w,operationId:_=null,linkDigest:R=null}){S({actor:a,tenant:i,site:l,digest:y},{actor:"id",...g,digest:"digest"});let D=ke(w,V.challenge),C={claimId:s,event:"challenge."+p,tenant:i,site:l,subject:y,actor:{kind:"page",name:a}};if(p==="register"&&_===null)return S({linkDigest:R},{linkDigest:"digest"}),E(C,c`${oe(i,l,R)} AND ${ft(c`link_digest = ${R}`)}`,x=>[Gt(x),c`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${y}, l.tenant, l.site, ${p}, l.digest, l.enrollment_revision, ${D}
            FROM registration_links l WHERE l.digest = ${R} AND ${x}`]);if(!["confirm","refuse"].includes(p)||R!==null)throw new Error("Invalid store input: purpose");return S({operationId:_},{operationId:"uuid"}),E(C,k(i,l,_,B(Ze,Ve,c`o.enrollment_revision IS NOT NULL`,ft(c`operation_id = ${_}`),p==="confirm"?Me:c`1 = 1`)),x=>[Gt(x),c`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${y}, o.tenant, o.site, ${p}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${D}
          FROM operations o WHERE o.id = ${_} AND ${x}`])},async retryAfter(s,a,{operationId:i=null,linkDigest:l=null}){if(S({tenant:s,site:a},g),i===null==(l===null))throw new Error("Invalid store input: operationId or linkDigest");i===null?S({linkDigest:l},{linkDigest:"digest"}):S({operationId:i},{operationId:"uuid"});let p=i===null?c`link_digest = ${l}`:c`operation_id = ${i}`;return(await h(c`SELECT min(expires_at) - ${v} AS wait FROM challenges
        WHERE tenant = ${s} AND site = ${a} AND ${Xt(p)} AND NOT ${ft(p)}`)).wait},async startedWith({tenant:s,site:a,operationId:i,challengeDigest:l,credentialId:p}){return S({tenant:s,site:a,operationId:i,challengeDigest:l,credentialId:p},{...g,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await h(c`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${i} AND o.tenant = ${s} AND o.site = ${a}
          AND c.digest = ${l}
          AND a.actor = ${"passkey:"+p}`)!=null},confirm:s=>zt("confirm",s),refuse:s=>zt("refuse",s)},Jt=(s,a,i,l)=>c`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${i} AND r.tenant = ${s} AND r.site = ${a} AND r.state = 'pending' AND ${l})`,oi={get:(s,a,i)=>h(c`SELECT * FROM passkeys WHERE tenant = ${s}
      AND site = ${a} AND credential_id = ${i}`),list:(s,a)=>m(c`SELECT * FROM passkeys WHERE tenant = ${s} AND site = ${a} ORDER BY created, credential_id`),pending:(s,a)=>m(c`SELECT * FROM pending_registrations WHERE tenant = ${s} AND site = ${a}
      AND state = 'pending' AND expires_at > ${v} ORDER BY expires_at, id`),issueLink({claimId:s,actor:a,tenant:i,site:l,principal:p,digest:y,ttl:w}){S({actor:a,tenant:i,site:l,principal:p,digest:y},{actor:"id",...g,principal:"id",digest:"digest"});let _=ke(w,V.link);return E({claimId:s,event:"passkey.link",tenant:i,site:l,subject:y,actor:a},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${p})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${l} AND state = 'active')
          AND ${he(i,l,"active")}`,R=>[c`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${y}, e.tenant, e.site, ${p}, e.revision, ${_}
          FROM enrollments e WHERE e.tenant = ${i} AND e.site = ${l} AND ${R}`])},async register({claimId:s,tenant:a,site:i,linkDigest:l,challengeDigest:p,credentialId:y,publicKey:w,signCount:_,backupEligible:R,backupState:D,ttl:C}){S({tenant:a,site:i,linkDigest:l,challengeDigest:p,credentialId:y,publicKey:w,signCount:_,backupEligible:R,backupState:D},{...g,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let x=ke(C,V.registration),P=await kt(w);return E({claimId:s,event:"passkey.register",tenant:a,site:i,subject:s,actor:{kind:"link",name:l}},B(oe(a,i,l),c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${p}
        AND c.purpose = 'register' AND c.link_digest = ${l} AND c.tenant = ${a} AND c.site = ${i}
        AND c.used_claim IS NULL AND c.expires_at > ${v})`),Q=>[Bt(p,s,Q),c`UPDATE registration_links SET used_claim = ${s}
          WHERE digest = ${l} AND used_claim IS NULL AND ${Q}`,c`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${s}, l.digest, l.tenant, l.site, l.principal, ${y}, ${w}, ${P},
            ${_}, ${Number(R)}, ${Number(D)}, l.enrollment_revision, ${x}, 'pending'
          FROM registration_links l WHERE l.digest = ${l} AND ${Q}`])},accept({claimId:s,actor:a,tenant:i,site:l,pendingId:p,code:y}){return S({actor:a,tenant:i,site:l,pendingId:p,code:y},{actor:"id",...g,pendingId:"uuid",code:"id"}),E({claimId:s,event:"passkey.accept",tenant:i,site:l,subject:p,actor:a},Jt(i,l,p,c`r.short_code = ${y} AND r.expires_at > ${v}
          AND ${O(i,l,c`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),w=>[c`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${p} AND state = 'pending' AND ${w}`,c`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${v}
            FROM pending_registrations r WHERE r.id = ${p} AND ${w}`])},refuse({claimId:s,actor:a,tenant:i,site:l,pendingId:p}){return S({actor:a,tenant:i,site:l,pendingId:p},{actor:"id",...g,pendingId:"uuid"}),E({claimId:s,event:"passkey.refuse",tenant:i,site:l,subject:p,actor:a},Jt(i,l,p,c`1 = 1`),y=>[c`UPDATE pending_registrations SET state = 'refused' WHERE id = ${p} AND ${y}`])},disable({claimId:s,actor:a,tenant:i,site:l,credentialId:p}){S({actor:a,tenant:i,site:l,credentialId:p},{actor:"id",...g,credentialId:"blob"});let y=c`tenant = ${i} AND site = ${l} AND credential_id = ${p}`;return E({claimId:s,event:"passkey.disable",tenant:i,site:l,subject:p,actor:a},c`EXISTS (SELECT 1 FROM passkeys WHERE ${y} AND enabled = 1)`,w=>[c`UPDATE passkeys SET enabled = 0 WHERE ${y} AND ${w}`])},enable({claimId:s,actor:a,tenant:i,site:l,credentialId:p,host:y}){S({actor:a,tenant:i,site:l,credentialId:p,host:y},{actor:"id",...g,credentialId:"blob",host:"host"});let w=c`k.tenant = ${i} AND k.site = ${l} AND k.credential_id = ${p}`,_=c`json_extract(r.subject, '$[2]')`;return E({claimId:s,event:"passkey.enable",tenant:i,site:l,subject:p,actor:a},c`EXISTS (SELECT 1 FROM passkeys k WHERE ${w} AND k.enabled = 0 AND ${he(i,l,"active")}
          AND (SELECT ${_} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${y}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${_} <> ${y}
            AND r.at > k.created - ${Hi})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,R=>[c`UPDATE passkeys AS k SET enabled = 1 WHERE ${w} AND ${R}`])}},qe=s=>c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${s})`,De=(s,a)=>c`UPDATE writer_authority SET generation = ${n+1}, phase = ${s}
    WHERE singleton = 1 AND ${a}`,Fe=(s,a)=>{if(S({other:s,snapshot:a},{other:"id",snapshot:"digest"}),s===t)throw new Error("Invalid store input: other");return JSON.stringify([s,a])},ai={get:()=>h(c`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:s,actor:a}){return S({actor:a},{actor:"id"}),E({claimId:s,event:"writer.initialize",subject:t+"/1",actor:a},c`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,i=>[c`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${i}`],c`1 = 1`)},advance({claimId:s,actor:a,phase:i,idle:l=!1}){if(S({actor:a,idle:l},{actor:"id",idle:"flag"}),!["active","paused"].includes(i))throw new Error("Invalid store input: phase");return E({claimId:s,event:"writer."+i,subject:t+"/"+(n+1),actor:a},c`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Sn} AND (${+!l} = 1 OR ${kn})`,p=>[De(i,p)],c`1 = 1`)}},si={retire({claimId:s,actor:a,destination:i,snapshot:l,last:p}){return S({actor:a,last:p},{actor:"id",last:"digest"}),E({claimId:s,event:"writer.moved",subject:Fe(i,l),actor:a},c`${Sn} AND ${kn} AND ${Ye(p)}`,y=>[De("paused",y),Tn(y)],qe("paused"))},open({claimId:s,actor:a,source:i,snapshot:l,last:p}){return S({actor:a,last:p},{actor:"id",last:"digest"}),E({claimId:s,event:"writer.open",subject:Fe(i,l),actor:a},c`${Qe} = 'store.restore' AND ${Ye(p)}`,y=>[De("active",y)],qe("paused"))},abandon({claimId:s,actor:a,source:i,snapshot:l,last:p,phase:y}){return S({actor:a,last:p},{actor:"id",last:"digest"}),E({claimId:s,event:"writer.abandoned",subject:Fe(i,l),actor:a},c`${Qe} IN ('store.restore', 'writer.open') AND ${Ye(p)}`,w=>[De("paused",w),Tn(w)],qe(y))},reclaim({claimId:s,actor:a,destination:i,snapshot:l,last:p}){return S({actor:a,last:p},{actor:"id",last:"digest"}),E({claimId:s,event:"writer.reclaimed",subject:Fe(i,l),actor:a},c`${Qe} = 'writer.moved' AND ${Ye(p)}`,y=>[De("active",y)],qe("paused"))}};async function ci(s){S({claimId:s},{claimId:"uuid"});try{let a=await h(c`SELECT event, subject FROM audit WHERE claim_id = ${s}`);return a?{kind:"won",claimId:s,event:a.event,subject:a.subject}:{kind:"unknown",claimId:s}}catch{return{kind:"unknown",claimId:s}}}let di={list:s=>m(c`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${s} ORDER BY a.seq`),async verify({pageSize:s=500,count:a=null}={}){S({pageSize:s},{pageSize:"positive"}),a!==null&&S({count:a},{count:"positive"});let i=Bi,l=0;for(;;){let p=a===null?s:Math.min(s,a-i.count),y=await m(c`SELECT * FROM audit WHERE seq > ${l} ORDER BY seq LIMIT ${p}`);for(let w of y){let _=await zi(i,w);if(_.reason)return{ok:!1,seq:w.seq,claimId:w.claim_id,reason:_.reason};i=_,l=w.seq}if(i.count===a)return{ok:!0,...i};if(y.length<p)return a!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...i}}}};return{steps:si,store:{auth:yn((s,a)=>m({sql:s,params:a})," AND expires_at > "+v.sql),tenants:$,principals:M,sites:K,tokens:Y,grants:F,enrollments:ne,policies:se,operations:I,approvals:re,challenges:ii,passkeys:oi,writers:ai,audit:di,resolve:ci}}}var Tt=(e,t)=>Yi(e,t).store;var He=Object.freeze([Ie]),ie=1024,Vi=36e5,Z=(e,t)=>[e,{error:{kind:t}}];async function Te(e){let t=e.body?.getReader(),n=new Uint8Array(ie),r=0;for(;t;){let{done:o,value:d}=await t.read();if(o)break;if(r+d.length>ie)return t.cancel().catch(()=>{}),null;n.set(d,r),r+=d.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,r))}async function Hn(e,t){if(new URL(e.url).search)return Z(400,"invalid_query");let n;try{n=await Te(e)}catch{return Z(400,"invalid_request")}return n===null?Z(413,"too_large"):t.includes(n)?null:Z(400,"invalid_request")}async function Zi(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),r=>r.toString(16).padStart(2,"0")).join("")}async function Wn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var Rt=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function jn(e,{tenant:t,site:n,caller:r,request:o}){if(o.headers.get("content-type")!=="application/json")return Z(415,"unsupported_media_type");let d=await Hn(o,He);if(d)return d;let u=o.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(u))return Z(400,"invalid_idempotency_key");let f=await e.enrollments.get(t,n),b=await e.policies.get(t,n),m=await Wn(e,e.operations.submit({claimId:J(),tenant:t,site:n,key:u,request:He[0],action:N.testChange,requesterDigest:r.digest,ttl:Vi,changeId:await Zi(r.principal,u),enrollmentRevision:f?.revision??1,policyRevision:b?.revision??1}));if(m.kind==="won")return[201,{operationId:m.claimId,state:"queued"}];if(m.kind==="existing")return[200,{operationId:m.operation.id,state:m.operation.state}];if(m.kind==="limited")return[...Z(429,"limited"),{"retry-after":String(Math.ceil(m.retryAfter/1e3))}];let h={conflict:409,refused:409,unsupported:409}[m.kind];return h?Z(h,m.kind):Z(503,"store_unavailable")}async function qn(e,{tenant:t,site:n,id:r,caller:o,request:d}){let u=await Hn(d,[""]);if(u)return u;let f=await e.operations.get(t,n,r);if(!Rt(f,o))return Z(404,"not_found");let b=[200,{operationId:r,state:"cancelled"}];if(f.state==="cancelled")return b;let{kind:m}=await Wn(e,e.operations.cancel({claimId:J(),tenant:t,site:n,operationId:r,requesterDigest:o.digest}));return m==="won"?b:m==="refused"?Z(409,"refused"):Z(503,"store_unavailable")}var Qi=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,eo={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},$t=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function Xn(e){let t=Qi.exec(new URL(e.url).pathname);if(!(!t||e.method!==eo[t[2]]))return{tenant:t[1],name:t[2]}}var Fn=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],vt=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],z=(e,t)=>[e,{error:{kind:t}}],Gn=(e,t)=>{let n=e.filter(r=>r.action===t);return{tenantWide:n.some(r=>r.site===null),sites:[...new Set(n.map(r=>r.site).filter(r=>r!==null))].sort()}};function to(e,t,{auth:n,siteStatus:r,writeStore:o,preflight:d,siteAdd:u,versions:f}){let b={[N.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!r,"site"]],[N.preflight]:[["site.add.preflight",!!d?.available(t),"tenant"]],[N.operationsRead]:[["operations.read",!0,"site"]],[N.testChange]:[["operations.test_change",!!o,"site"]],[N.siteAdd]:[["site.add",!!u?.available(t),"tenant"]],[N.siteAddApprove]:[["site.add.approve",!!u?.available(t),"tenant"]]},m=[];for(let h of[...new Set(e.map(A=>A.action))].sort()){let A=Gn(e,h);for(let[E,g,k]of b[h]??[[h,!1]]){let $=g?k==="tenant"&&!A.tenantWide?"tenant_grant_needed":k==="site"&&!A.sites.length?"site_grant_needed":void 0:"not_served";m.push({capability:E,action:h,...A,support:$?"unavailable":"available",...$&&{reason:$}})}}return{capabilities:m,...f&&{versions:f}}}async function no(e,t,n){if(new URL(e.url).search)return z(400,"invalid_query");if(!n?.available(t))return z(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return z(415,"unsupported_media_type");let r,o;try{r=await Te(e)}catch{return z(400,"invalid_input")}if(r===null)return[413,{error:{kind:"too_large",limit:ie}}];if(!$t.test(r))return z(400,"invalid_input");try{o=JSON.parse(r)}catch{return z(400,"invalid_input")}let d=await n.run(t,{name:o.name},{signal:e.signal});return d.kind==="preflight"?[200,{kind:"preflight",...d.result}]:d.kind==="invalid_input"?z(400,"invalid_input"):d.kind==="limited"?z(429,"limited"):z(503,d.kind==="busy"?"busy":"unavailable")}async function Jn(e,t,n){let{auth:r,preflight:o,ready:d}=n,{tenant:u,name:f}=e;try{await d()}catch{return z(503,"store_unavailable")}if(f==="preflights/site-add"){let h=await pe(r,Fn(t),{tenant:u,site:null,action:N.preflight});if(!h.allowed)return vt(h);try{return await no(t,u,o)}catch{return z(503,"unavailable")}}let b=await Ge(r,Fn(t),u);if(!b.allowed)return vt(b);let m=Gn(b.grants,N.siteRead);if(f==="sites"&&!m.tenantWide&&!m.sites.length)return vt({kind:"forbidden"});if(new URL(t.url).search||t.body)return z(400,"invalid_query");if(f==="capabilities")return[200,to(b.grants,u,n)];if(typeof r.sites!="function")return z(501,"capability_unavailable");try{return[200,{sites:(await r.sites(u)).filter(({id:A})=>m.tenantWide||m.sites.includes(A)).map(({id:A,state:E})=>({siteId:A,state:E}))}]}catch{return z(503,"store_unavailable")}}var me={type:"string"},Un=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),Pn=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),Bn={403:{description:"Refused"},503:{description:"Store unavailable"}},zn={name:"tenant",in:"path",required:!0,schema:me};function Kn(e){let t="/api/v1/tenants/{tenant}/",n={type:"object",additionalProperties:!1,required:["cli"],properties:{cli:me,nodejs:me},description:"The pinned CLI version and the Node version. Only a host that runs the CLI gives them"},r=(d,u)=>({get:{operationId:d,parameters:[zn],security:[{bearer:[]}],responses:{200:Pn("Success",u),400:{description:"Unexpected query or request body"},...Bn}}}),o={[t+"capabilities"]:r("listCapabilities",{type:"object",additionalProperties:!1,required:["capabilities"],properties:{versions:n,capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:me,action:me,tenantWide:{type:"boolean"},sites:{type:"array",items:me},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}}}),[t+"sites"]:r("listSites",Un({sites:{type:"array",items:Un({siteId:me,state:{enum:["pending","active"],description:"pending: an add holds this name, and the site is not ready"}})}}))};return e&&(o[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[zn],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:Pn("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...Bn,413:{description:"Body above "+ie+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),o}var ro=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/site-adds(?:\/([a-zA-Z0-9_-]+)(?:\/(approve|cancel))?)?$/,io=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,oo=/^\s*\{\s*"digest"\s*:\s*"[0-9a-f]{64}"\s*\}\s*$/,tr=/^[A-Za-z0-9_-]{1,128}$/,It="from_operator";function nr(e){let t=ro.exec(new URL(e.url).pathname);if(!t)return;let[,n,r,o]=t,d=r===void 0?"submit":o??"lookup";return e.method===(d==="lookup"?"GET":"POST")?{tenant:n,id:r,name:d}:void 0}var ao=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],j=(e,t)=>[e,{error:{kind:t}}],Ct=()=>j(503,"store_unavailable"),ve=()=>j(404,"not_found");async function so(e,t,n){let{tenant:r,name:o}=e,d=ao(t);if(o==="submit"||o==="approve"){let f=o==="submit"?N.siteAdd:N.siteAddApprove,b=await pe(n,d,{tenant:r,site:null,action:f});return b.allowed?{digest:b.digest,holds:!0}:b.kind==="store_unavailable"?{reply:Ct()}:{reply:o==="submit"?j(403,"forbidden"):ve()}}let u=await Ge(n,d,r);return u.allowed?{digest:u.digest,holds:u.grants.some(f=>f.site===null&&(f.action===N.siteAdd||f.action===N.siteAddApprove))}:{reply:u.kind==="store_unavailable"?Ct():ve()}}async function Yn(e,t){if(e.headers.get("content-type")!=="application/json")return{reply:j(415,"unsupported_media_type")};let n;try{n=await Te(e)}catch{return{reply:j(400,"invalid_input")}}if(n===null)return{reply:[413,{error:{kind:"too_large",limit:ie}}]};if(!t.test(n))return{reply:j(400,"invalid_input")};try{return{body:JSON.parse(n)}}catch{return{reply:j(400,"invalid_input")}}}function Dt(e){return e==="invalid_input"?j(400,"invalid_input"):e==="not_found"?ve():["refused","conflict","unsupported"].includes(e)?j(409,e==="conflict"?"conflict":"refused"):j(503,e==="busy"||e==="unknown"?e:"unavailable")}var co={async submit({tenant:e},t,n,r){if(!n.available(e))return j(501,"capability_unavailable");let{body:o,reply:d}=await Yn(t,$t);if(d)return d;let u=t.headers.get("idempotency-key")??"";if(!tr.test(u))return j(400,"invalid_idempotency_key");let f=await n.submit(r,e,o.name,u);return f.kind==="limited"?[429,{error:{kind:"limited"}},{"retry-after":String(Math.ceil(f.retryAfter/1e3))}]:f.kind!=="submitted"&&f.kind!=="existing"?Dt(f.kind):[f.kind==="submitted"?201:200,{kind:f.kind,operationId:f.operationId,state:f.state,digest:f.digest}]},async approve({tenant:e,id:t},n,r,o){if(!r.available(e))return j(501,"capability_unavailable");if(!io.test(t))return ve();let{body:d,reply:u}=await Yn(n,oo);if(u)return u;let f=await r.approve(o,e,t,d.digest);return f.kind!=="started"?Dt(f.kind):[202,{kind:"started",operationId:f.operationId,credentials:It}]},async lookup({tenant:e,id:t},n,r,o){let d=await r.lookup(o,e,t);if(d.kind!=="add")return ve();let{operationId:u,site:f,state:b,steps:m,created:h,updated:A,expiresAt:E}=d;return[200,{kind:"add",operationId:u,site:f,state:b,digest:d.digest,steps:m,created:h,updated:A,expiresAt:E,credentials:It}]},async cancel({tenant:e,id:t},n,r,o){let d;try{d=await Te(n)}catch{return j(400,"invalid_input")}if(d!=="")return j(400,"invalid_input");let u=await r.cancel(o,e,t);return u.kind==="cancelled"?[200,{operationId:u.operationId,state:"cancelled"}]:Dt(u.kind)}};async function rr(e,t,{auth:n,siteAdd:r,ready:o}){try{await o()}catch{return Ct()}let d=await so(e,t,n);if(d.reply)return d.reply;if(new URL(t.url).search)return j(400,"invalid_query");if(!r)return d.holds?j(501,"capability_unavailable"):ve();try{return await co[e.name](e,t,r,d.digest)}catch{return j(503,e.name==="lookup"?"unavailable":"unknown")}}var ge={type:"string"},Ot={type:"string",pattern:"^[0-9a-f]{64}$"},Re=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),We=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),Vn=e=>({name:e,in:"path",required:!0,schema:ge}),Zn=e=>({required:!0,content:{"application/json":{schema:e}}}),tt={400:{description:"Unexpected query or input"},501:{description:"This service cannot run an add"},503:{description:"Service or store unavailable, busy, or the result is not known. After unknown, look up the operation or send the same key again"}},xt={description:"No such operation, no grant for it, or another tenant. One reply for all"},Qn={413:{description:"Body above "+ie+" bytes"},415:{description:"Content type is not application/json"}},er={const:It,description:"The operator gives the site URL and the credentials"};function ir(){let e="/api/v1/tenants/{tenant}/site-adds",t=(o,d,u,f)=>({operationId:o,parameters:[Vn("tenant"),...d],security:[{bearer:[]}],responses:u,...f}),n=Vn("operationId"),r=o=>Re({kind:{const:o},operationId:ge,state:ge,digest:Ot});return{[e]:{post:t("submitSiteAdd",[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:tr.source}}],{201:We("Queued. Another person must approve it",r("submitted")),200:We("The operation of an earlier request with this key",r("existing")),...tt,403:{description:"Refused"},...Qn,409:{description:"The name is taken or not allowed, or another request has this key"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}},{requestBody:Zn(Re({name:{type:"string",pattern:"^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$"}}))})},[e+"/{operationId}"]:{get:t("getSiteAdd",[n],{200:We("The state of the add",Re({kind:{const:"add"},operationId:ge,site:ge,state:{enum:["queued","running","completed","refused","failed","partial","unknown","cancelled","expired"]},digest:Ot,steps:{type:"array",items:{enum:Je},description:"What the run can have made at the provider"},created:{type:"integer"},updated:{type:"integer"},expiresAt:{type:["integer","null"]},credentials:er})),...tt,404:xt})},[e+"/{operationId}/approve"]:{post:t("approveSiteAdd",[n],{202:We("The run started. Look up its state",Re({kind:{const:"started"},operationId:ge,credentials:er})),...tt,404:xt,...Qn,409:{description:"Refused: the requester, a wrong digest, or not queued"}},{summary:"A second person approves the change with this digest",requestBody:Zn(Re({digest:Ot}))})},[e+"/{operationId}/cancel"]:{post:t("cancelSiteAdd",[n],{200:We("Cancelled. Nothing was started",Re({operationId:ge,state:{const:"cancelled"}})),...tt,404:xt,409:{description:"Refused: not queued, or not the requester. No signal goes to a run"}},{summary:"The requester stops a queued add. The body is empty"})}}}var or=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,ar=String.raw`export const TEXT_LIMIT = 200;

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
`,sr=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,cr=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var dr="([A-Za-z0-9_-]{1,256})";var lr=new RegExp("^/passkeys/register/"+dr+"/"+dr+"$");async function ur(e,{tenant:t,site:n,operationId:r}){try{let o=await e.operations.get(t,n,r);if(o?.required_action!==N.testChange)return{kind:"refused"};if(o.state==="completed")return{kind:"completed"};if(o.state!=="running")return{kind:"refused"};let{kind:d}=await e.operations.completeTest({claimId:J(),tenant:t,site:n,operationId:r,runClaimId:o.run_claim});return d==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,r)).state==="completed"?"completed":d}}catch{return{kind:"unavailable"}}}var ue=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},T=(e,t)=>{if(!e)throw new ue(t)};function ye(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function Ee(e){T(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return T(ye(t)===e,"malformed"),t}var fr=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),Mt=(e,t)=>e.length===t.length&&e.every((n,r)=>n===t[r]);function nt(e,t,n){T(n<8&&t<e.length,"malformed");let r=e[t]>>5,o=e[t]&31,d=t+1,u=o;if(r===7)return T(o>=20&&o<=22,"malformed"),[[!1,!0,null][o-20],d];if(o>=24){T(o<=26,"malformed");let m=1<<o-24;T(d+m<=e.length,"malformed"),u=0;for(let h of e.subarray(d,d+m))u=u*256+h;T(u>=[24,256,65536][o-24],"malformed"),d+=m}if(r===0)return[u,d];if(r===1)return[-1-u,d];if(r===2||r===3){T(u<=e.length-d,"malformed");let m=e.subarray(d,d+u);return[r===2?m:mr(m),d+u]}T(r!==6,"malformed");let f=()=>{let[m,h]=nt(e,d,n+1);return d=h,m};if(r===4){let m=[];for(let h=0;h<u;h++)m.push(f());return[m,d]}let b=new Map;for(let m=0;m<u;m++){let h=f();T(["string","number"].includes(typeof h)&&!b.has(h),"malformed"),b.set(h,f())}return[b,d]}function hr(e){let[t,n]=nt(e,0,0);return T(n===e.length,"malformed"),t}function mr(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new ue("malformed")}}function gr(e,{type:t,challenge:n,origin:r}){let o=mr(e),d;try{d=JSON.parse(o)}catch{throw new ue("malformed")}T(d!==null&&typeof d=="object"&&!Array.isArray(d)&&JSON.stringify(d)===o.replaceAll("\\/","/"),"malformed"),T(d.type===t,"type"),T(typeof n=="string"&&n.length>0&&d.challenge===n,"challenge"),T(typeof r=="string"&&d.origin===r,"origin"),T((d.crossOrigin===void 0||d.crossOrigin===!1)&&d.topOrigin===void 0,"cross_origin")}async function Er(e,t,n){T(e.length>=37,"malformed"),T(typeof t=="string"&&t.length>0&&Mt(e.subarray(0,32),await fr(new TextEncoder().encode(t))),"rp_id");let r=e[32];T(r&1,"user_presence"),T(r&4,"user_verification");let o=!!(r&8),d=!!(r&16);T(o||!d,"backup_flags");let u=new DataView(e.buffer,e.byteOffset).getUint32(33);T(!!(r&64)===n,"malformed");let f={signCount:u,backupEligible:o,backupState:d},b=37;if(n){T(e.length>=55,"malformed");let m=e[53]*256+e[54];b=55+m,T(m>=1&&m<=1023&&b<e.length,"credential_id"),f.credentialId=e.subarray(55,b);let[,h]=nt(e,b,0);f.publicKey=e.subarray(b,h),b=h}if(r&128){let[m,h]=nt(e,b,0);T(m instanceof Map,"malformed"),b=h}return T(b===e.length,"malformed"),f}var Lt=2n**256n-2n**224n+2n**192n+2n**96n-1n,lo=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,pr=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function uo(e,t){return e<Lt&&t<Lt&&(t*t-e*e*e+3n*e-lo)%Lt===0n}async function yr(e){let t=hr(e);T(t instanceof Map,"public_key");let n=(b,m)=>{let h=t.get(b);return T(h instanceof Uint8Array&&(m===void 0||h.length===m),"public_key"),h},r=t.get(3);T(r===-7||r===-257,"algorithm");let o,d,u,f;if(r===-7){T(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let b=n(-2,32),m=n(-3,32);T(uo(pr(b),pr(m)),"public_key"),o="raw",d=Uint8Array.from([4,...b,...m]),u={name:"ECDSA",namedCurve:"P-256"}}else{let b=n(-1),m=n(-2);f=b.length,T(t.size===4&&t.get(1)===3&&b.length>=256&&b.length<=512&&b[0]>=(b.length===256?128:1)&&b.at(-1)%2===1&&Mt(m,[1,0,1]),"public_key"),o="jwk",d={kty:"RSA",n:ye(b),e:ye(m)},u={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:r,signatureLength:f,key:await crypto.subtle.importKey(o,d,u,!1,["verify"])}}catch{throw new ue("public_key")}}function po(e){let t=new Uint8Array(64);T(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let r of[32,64]){let o=e[n+1],d=e.subarray(n+2,n+2+o);T(e[n]===2&&o>=1&&o<=33&&d.length===o,"signature");let u=d[0]===0;T(d[0]<128&&(u?o>1&&d[1]>=128:o<=32),"signature");let f=u?d.subarray(1):d;t.set(f,r-f.length),n+=2+o}return T(n===e.length,"signature"),t}async function fo(e,t,n){let{algorithm:r,signatureLength:o,key:d}=await yr(e),u;r===-7?u=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},d,po(t),n):(T(t.length===o,"signature"),u=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",d,t,n)),T(u===!0,"signature")}async function br({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:r,origin:o,rpId:d}){gr(Ee(t),{type:"webauthn.create",challenge:r,origin:o});let u=hr(Ee(n));T(u instanceof Map&&u.size===3&&typeof u.get("fmt")=="string"&&u.get("attStmt")instanceof Map&&u.get("authData")instanceof Uint8Array,"malformed");let f=await Er(u.get("authData"),d,!0);return T(Mt(f.credentialId,Ee(e)),"credential_id"),await yr(f.publicKey),{credentialId:e,publicKey:ye(f.publicKey),signCount:f.signCount,backupEligible:f.backupEligible,backupState:f.backupState}}async function Ar({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:r,challenge:o,origin:d,rpId:u,passkey:f}){T(typeof f?.credentialId=="string"&&e===f.credentialId,"credential_id");let b=Ee(t),m=Ee(n);gr(b,{type:"webauthn.get",challenge:o,origin:d});let{signCount:h,backupEligible:A,backupState:E}=await Er(m,u,!1);T(A===f.backupEligible,"backup_flags");let g=new Uint8Array(m.length+32);return g.set(m),g.set(await fr(b),m.length),await fo(Ee(f.publicKey),Ee(r),g),T(h>f.signCount||h===0&&f.signCount===0,"counter"),{signCount:h,backupState:E}}var ho=Object.freeze(["register","confirm","refuse"]),mo=ho.slice(1),Ht=()=>ye(crypto.getRandomValues(new Uint8Array(32))),Nr=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),be=async e=>Array.from(await Nr(e),t=>t.toString(16).padStart(2,"0")).join(""),rt=/^[A-Za-z0-9_-]{43}$/,wr=/^[A-Za-z0-9_-]{1,256}$/,go=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Wt(e,t,...n){return ye(await Nr(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Eo(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var at=class extends Error{},X=(e,t)=>{if(!e)throw new at(t)},it=e=>async t=>{try{return await e(t)}catch(n){return n instanceof at?{kind:"refused",reason:n.message}:n instanceof ue?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function _r({store:e,origin:t,rpId:n,accepts:r=[N.testChange]}){let o=new URL(t);if(o.origin!==t||o.hostname!==n||o.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function d(h){let A=await h;return A.kind==="unknown"&&(A=await e.resolve(A.claimId)),A.kind}async function u(h,A,E,g){let k=await d(h);if(k==="won")return null;if(k!=="refused")return{kind:k};let $=await e.challenges.retryAfter(A,E,g);return X($!==null,"store"),{kind:"limited",retryAfter:$}}async function f(h,A){X(wr.test(h)&&wr.test(A),"input");let E=await e.enrollments.get(h,A);return X(E?.state==="active","enrollment"),X(Eo(E.admin_origin,n),"admin_host"),E}async function b(h,A,E,g){X(mo.includes(g),"purpose"),X(go.test(E),"input");let k=await e.operations.get(h,A,E);return X(k&&r.includes(k.required_action),"operation"),k}let m=(h,A,E)=>Wt(h,A,E.tenant,E.site,E.id,E.digest,E.enrollment_revision,E.policy_revision);return Object.freeze({origin:t,beginRegistration:it(async({tenant:h,site:A,link:E})=>{X(rt.test(E),"input");let g=await f(h,A),k=Ht(),$=await be(E),H=await Wt(k,"register",h,A,$),M=await u(e.challenges.issue({claimId:J(),actor:"passkey-page",tenant:h,site:A,purpose:"register",digest:await be(H),linkDigest:$,ttl:V.challenge}),h,A,{linkDigest:$});return M||{kind:"ok",nonce:k,adminOrigin:g.admin_origin,options:{challenge:H,rp:{id:n,name:"Pagefeather management at "+o.host},user:{id:Ht(),name:A,displayName:A},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:V.challenge}}}),finishRegistration:it(async({tenant:h,site:A,link:E,nonce:g,credentialId:k,clientDataJSON:$,attestationObject:H})=>{X(rt.test(E)&&rt.test(g),"input"),await f(h,A);let M=await be(E),K=await Wt(g,"register",h,A,M),Y=await br({credentialId:k,clientDataJSON:$,attestationObject:H,challenge:K,origin:t,rpId:n}),G=J(),F=await d(e.passkeys.register({claimId:G,tenant:h,site:A,linkDigest:M,challengeDigest:await be(K),...Y,ttl:V.registration}));return X(F!=="refused","store"),F!=="won"?{kind:F}:{kind:"ok",pendingId:G,shortCode:await kt(Y.publicKey)}}),beginDecision:it(async({tenant:h,site:A,operationId:E,purpose:g})=>{let k=await f(h,A),$=await b(h,A,E,g),H=await e.policies.get(h,A),M=Ht(),K=await m(M,g,$),Y=await u(e.challenges.issue({claimId:J(),actor:"passkey-page",tenant:h,site:A,purpose:g,digest:await be(K),operationId:E,ttl:V.challenge}),h,A,{operationId:E});return Y||{kind:"ok",nonce:M,options:{challenge:K,rpId:n,allowCredentials:[],userVerification:"required",timeout:V.challenge},change:{operationId:E,changeId:$.change_id,action:$.required_action,request:JSON.parse($.request),digest:$.digest,created:$.created,expiresAt:$.expires_at,adminOrigin:k.admin_origin,onePersonConfirms:H?.self_confirm===1}}}),finishDecision:it(async({tenant:h,site:A,operationId:E,purpose:g,nonce:k,credentialId:$,clientDataJSON:H,authenticatorData:M,signature:K})=>{X(rt.test(k),"input");let Y=await f(h,A),G=await b(h,A,E,g),F=await e.passkeys.get(h,A,$);X(F?.enabled===1,"passkey");let ne=await m(k,g,G),se=g==="confirm"&&G.required_action===N.testChange&&["running","completed"].includes(G.state),{signCount:ce,backupState:de}=await Ar({credentialId:$,clientDataJSON:H,authenticatorData:M,signature:K,challenge:ne,origin:t,rpId:n,passkey:{credentialId:F.credential_id,publicKey:F.public_key,signCount:se?0:F.sign_count,backupEligible:F.backup_eligible===1}});if(se)X(await e.challenges.startedWith({tenant:h,site:A,operationId:E,challengeDigest:await be(ne),credentialId:$}),"store");else{g==="confirm"&&await e.operations.completeLeftTest({tenant:h,site:A});let I=await d(e.challenges[g]({claimId:J(),tenant:h,site:A,operationId:E,challengeDigest:await be(ne),credentialId:$,signCount:ce,backupState:de}));if(X(I!=="refused","store"),I!=="won")return{kind:I}}let U="refused";return g==="confirm"&&(U=(await ur(e,{tenant:h,site:A,operationId:E})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:E,changeId:G.change_id,state:U,final:U!=="running",adminOrigin:Y.admin_origin}})})}var yo={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Sr=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ae=(e,t)=>Sr(yo[e],{error:{kind:e,retryAfter:t}}),kr=()=>ae("unavailable"),bo=16384;async function Ao(e){let t=e.body?.getReader(),n=[],r=0;for(;t;){let{done:u,value:f}=await t.read();if(u)break;if(r+=f.length,r>bo)return t.cancel().catch(()=>{}),null;n.push(f)}let o=new Uint8Array(r),d=0;for(let u of n)o.set(u,d),d+=u.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(o)}var ot=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(r,{flow:o,params:{tenant:d,site:u}}){if(r.method!=="POST")return ae("method_not_allowed");if(r.headers.has("authorization")||new URL(r.url).search)return ae("invalid_request");if(r.headers.get("sec-fetch-site")!=="same-origin"||r.headers.get("origin")!==o.origin)return ae("wrong_origin");if(r.headers.get("content-type")!=="application/json")return ae("unsupported_media_type");let f;try{let A=await Ao(r);if(A===null)return ae("too_large");if(f=JSON.parse(A),JSON.stringify(f)!==A||Object.keys(f).sort().join()!==[...n].sort().join()||!Object.values(f).every(E=>typeof E=="string"))return ae("invalid_request")}catch{return ae("invalid_request")}let b=await o[t]({...f,tenant:d,site:u});if(b.kind!=="ok")return ae(b.kind,b.retryAfter);let{kind:m,...h}=b;return Sr(200,h)}}),Tr=Object.freeze([ot("registration/begin","beginRegistration",["link"]),ot("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),ot("decision/begin","beginDecision",["operationId","purpose"]),ot("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var wo=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),jt="text/javascript; charset=utf-8",No=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",or]],["/assets/pages/ui.js",[jt,ar]],["/assets/pages/register.js",[jt,sr]],["/assets/pages/confirm.js",[jt,cr]]]),_o={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},Ae=e=>String(e).replace(/[&<>"']/g,t=>_o[t]);function vr({title:e,module:t,data:n,main:r}){let o=Object.entries(n).map(([d,u])=>" data-"+d+'="'+Ae(u)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${Ae(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${Ae(t)}"><\/script>
</head>
<body>
<main${o.join("")}>
<h1>${Ae(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${r}
</main>
</body>
</html>
`}var $r=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",Dr=(e,t)=>`<dt>Tenant</dt><dd class="stored">${Ae(e)}</dd>
<dt>Site</dt><dd class="stored">${Ae(t)}</dd>`,So=(e,t,n)=>vr({title:"Register a passkey",module:"register.js",data:{api:$r(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${Ae(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${Dr(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),ko=(e,t,n)=>vr({title:"Confirm a change",module:"confirm.js",data:{api:$r(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${Dr(e,t)}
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
</section>`}),st="([A-Za-z0-9_-]{1,256})",To="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Ro=new RegExp("^/changes/"+st+"/"+st+"/"+To+"$"),vo=Tr.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",st).replace("{site}",st)+"$")})),Or=(e,t)=>new Response(t,{headers:{...wo,"content-type":e}}),Rr=e=>Or("text/html; charset=utf-8",e);function xr({flow:e,ready:t=async()=>{}}){return async n=>{let r=new URL(n.url).pathname;for(let{route:u,pattern:f}of vo){let b=f.exec(r);if(b){try{await t()}catch{return kr()}return await u.handle(n,{flow:e,params:{tenant:b[1],site:b[2]}})}}if(n.method!=="GET")return null;let o=No.get(r);if(o)return Or(...o);let d=lr.exec(r);return d?Rr(So(e,d[1],d[2])):(d=Ro.exec(r),d?Rr(ko(d[1],d[2],d[3])):null)}}var Lr=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead,operationId:"getOperation"}],$o={operationId:{type:"string"},state:{type:"string"}},Ir={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+ie+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},qt=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:$o}}}}),Do=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+He.join(" or "),enum:He.map(e=>JSON.parse(e))}}}},responses:{...Ir,200:qt("The operation of an earlier request with this key"),201:qt("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Ir,200:qt("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function Oo({writes:e=!1,preflight:t,adds:n=!1}={}){let r={};for(let o of Lr){let d=[...o.path.matchAll(/\{(\w+)\}/g)].map(u=>({name:u[1],in:"path",required:!0,schema:{type:"string"}}));o.path.endsWith("/operations")&&d.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),r[o.path]={[o.method.toLowerCase()]:{operationId:o.operationId,parameters:d,security:o.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}r["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(r,Kn(t),n?ir():{});for(let{path:o,parameters:d,...u}of e?Do:[]){let f=[...o.matchAll(/\{(\w+)\}/g)].map(b=>({name:b[1],in:"path",required:!0,schema:{type:"string"}}));r[o]={...r[o],post:{parameters:[...f,...d],security:[{bearer:[]}],...u}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:r}}function Cr(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?Ce(JSON.parse(e.result)):null),n}function L(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function Mr({auth:e,operations:t,siteStatus:n,preflight:r,writeStore:o,siteAdd:d,versions:u,origin:f,ready:b=async()=>{}}){let m=o&&f?.rpId?xr({flow:_r({store:o,origin:f.origin,rpId:f.rpId}),ready:b}):void 0,h=async(g,k,$,H)=>{let M=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(g.headers.get("authorization")??"")?.[1];return pe(e,M,{tenant:k,site:$,action:H})},A=async(...g)=>{try{await b()}catch{return{allowed:!1,kind:"store_unavailable"}}return h(...g)},E=({kind:g})=>L({unauthenticated:401,forbidden:403,store_unavailable:503}[g]??503,{error:{kind:g}});return async g=>{let k=await m?.(g);if(k)return k;let $=new URL(g.url).pathname;if(g.method==="GET"&&$==="/api/v1/health")return L(200,{version:"1",status:"ok"});if(g.method==="GET"&&$==="/api/v1/openapi.json")return L(200,Oo({writes:!!o,preflight:r?.schema,adds:!!d?.live}));let H=Xn(g);if(H)return L(...await Jn(H,g,{auth:e,siteStatus:n,writeStore:o,preflight:r,siteAdd:d,versions:u,ready:b}));let M=nr(g);if(M)return L(...await rr(M,g,{auth:e,siteAdd:d,ready:b}));let K=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec($);if(g.method==="GET"&&K){let[,U,I]=K,re=Lr.find(oe=>oe.path.endsWith("/status")),O=await A(g,U,I,re.action);if(!O.allowed)return E(O);if(new URL(g.url).search||g.body)return L(400,{error:{kind:"invalid_query"}});if(!n)return L(503,{error:{kind:"unavailable"}});try{let oe=await n(U,I,{signal:g.signal,principal:O.principal,digest:O.digest});return oe.kind==="not_found"?L(404,{error:{kind:"not_found"}}):oe.kind!=="status"?L(503,{error:{kind:oe.kind}}):L(200,oe)}catch{return L(503,{error:{kind:"unavailable"}})}}let Y=o&&g.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec($);if(Y){let[,U,I,re]=Y,O=await A(g,U,I,N.testChange);if(!O.allowed)return E(O);try{return L(...await(re?qn:jn)(o,{tenant:U,site:I,id:re,caller:O,request:g}))}catch{return L(503,{error:{kind:"store_unavailable"}})}}let G=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec($);if(g.method!=="GET"||!G)return L(404,{error:{kind:"not_found"}});let[,F,ne,se]=G,ce=await A(g,F,ne,N.operationsRead),de=o&&se&&ce.kind==="forbidden"?await h(g,F,ne,N.testChange):ce;if(!de.allowed)return E(de);try{if(se){let O=await t.get(F,ne,se);return O&&(ce.allowed||Rt(O,de))?L(200,Cr(O,!0)):L(404,{error:{kind:"not_found"}})}let U=new URL(g.url).searchParams,I=U.get("limit");if([...U.keys()].some(O=>!["limit","cursor"].includes(O))||I!==null&&!/^[0-9]{1,3}$/.test(I))return L(400,{error:{kind:"invalid_query"}});let re;try{re=await t.historyPage(F,ne,{limit:I===null?50:Number(I),cursor:U.get("cursor")})}catch(O){if(["Invalid limit","Invalid cursor"].includes(O.message))return L(400,{error:{kind:"invalid_query"}});throw O}return L(200,{operations:re.operations.map(O=>Cr(O)),nextCursor:re.nextCursor})}catch{return L(503,{error:{kind:"store_unavailable"}})}}}function xo(){let e=new Map,t=0;return{take(n){let r=e.get(n)??0;if(t>=4||r>=2)return null;t++,e.set(n,r+1);let o=!1;return()=>{o||(o=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function Hr(e,{share:t=!0,pool:n=xo()}={}){let r=new Map;return async(o,d,{signal:u,principal:f,digest:b}={})=>{let m=JSON.stringify([o,d]);if(u?.aborted)return{kind:"unknown"};let h=r.get(m);if(!h){let g=n.take(o);if(!g)return{kind:"busy"};h=Object.assign(new Set,{release:g}),r.set(m,h)}if(h.size>=32||[...h].some(g=>g.controller.signal.aborted))return{kind:"busy"};let A=t?h.values().next().value:void 0;if(!A){let g=new AbortController,k=Promise.resolve().then(()=>e(o,d,{signal:g.signal,principal:f,digest:b})).finally(()=>{h.delete(A),h.size===0&&(r.delete(m),h.release())});A={controller:g,promise:k,callers:0},h.add(A)}A.callers++;let E;try{if(!u)return await A.promise;let g=new Promise(k=>{E=()=>k({kind:"unknown"}),u.addEventListener("abort",E,{once:!0}),u.aborted&&E()});return await Promise.race([A.promise,g])}finally{E&&u.removeEventListener("abort",E),A.callers--,A.callers===0&&u?.aborted&&A.controller.abort()}}}var Io=["completed","failed","refused","partial"],Co=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function Wr(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Io[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Co.includes(n.error?.kind)))return{kind:"unknown"};let r={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(r.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:r}}var Lo=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function jr({auth:e,operations:t,executor:n,revision:r,writeStore:o,origin:d,ready:u}={}){let f=Lo(r)&&typeof n?.status=="function"?Hr(async(m,h,{signal:A,principal:E,digest:g})=>{let k=await n.status({tenant:m,site:h,principal:E,digest:g,command:"site status",revision:r},{signal:A});return Wr(k,h)},{share:!1}):void 0;return Mr({auth:e,operations:t,siteStatus:f&&((m,h,A)=>f(m,h,{...A,signal:AbortSignal.any([A.signal,AbortSignal.timeout(12e3)])})),writeStore:o,origin:d,ready:u})}var Mo="private, no-store, no-cache, max-age=0",Ho={"cache-control":Mo,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Wo={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},jo="max-age=31536000",ct="PF_MANAGEMENT_WRITES",Ft="test-change",je=e=>e===Ft,qr=(e,t)=>!e||je(t)?e:An(e),qo=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function dt(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!qo.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function Fr(e,t=!1){let n=new Headers(e.headers);for(let[r,o]of Object.entries(Ho))n.set(r,o);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",jo);for(let[r,o]of Object.entries(Wo))n.has(r)||n.set(r,o);return new Response(e.body,{status:e.status,headers:n})}function $e(e,t,n){return Fr(Response.json({error:{kind:t}},{status:e}),n)}function Ur({origin:e,handler:t,accepts:n=()=>!0}){let r=e?.origin.startsWith("http:");return async o=>{if(!e)return $e(503,"origin_not_configured");let d=null;try{d=new URL(o.url).origin}catch{}if(d!==e.origin||!n(o))return $e(421,"wrong_origin",r);try{return Fr(await t(o),r)}catch{return $e(503,"unavailable",r)}}}function Pr(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function Br(e,t){return e&&t?Pr(t(e)):{}}var Fo="self-checked";function zr({ready:e,...t}){return e===Fo?t:Pr({...t,ready:e})}var lt="PF_MANAGEMENT_STORE_ID",ut="PF_MANAGEMENT_GENERATION";var Xr=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var Gr=e=>Xr(e)||e.some(t=>/^BUNNY[A-Z0-9_]*KEY$/i.test(t)),Jr="PF_MANAGEMENT_DB_URL",Kr="PF_MANAGEMENT_DB_TOKEN";function Uo({origin:e,driver:t,createStore:n,writes:r,environmentNames:o,...d}={}){if(!Array.isArray(o))return()=>Promise.resolve($e(503,"environment_unreadable"));if(Gr(o))return()=>Promise.resolve($e(503,"forbidden_credential"));if(d.auth&&(t||n))throw new TypeError("two_stores");let u={...zr(d),...Br(qr(t,r),n)},f=dt(e);return Ur({origin:f,handler:jr({...u,origin:f,writeStore:je(r)?u:void 0})})}function Yr(e,t){return e.net.http.serve(Uo(t))}var Po=!0,Zr=e=>Nt(Go(e),Po),Bo=15e3,pt=e=>({type:"ok",step:e}),zo=e=>e===null?{type:"null"}:typeof e=="string"?{type:"text",value:e}:{type:"integer",value:String(e)};function Xo(e){if(e?.type==="null")return null;if(e?.type==="text"&&typeof e.value=="string")return e.value;let t=e?.type==="integer"?Number(e.value):NaN;if(!Number.isSafeInteger(t))throw new Error("Invalid SQL value");return t}function Vr(e){if(!Array.isArray(e?.cols)||!Array.isArray(e.rows)||!Number.isSafeInteger(e.affected_row_count))throw new Error("Invalid SQL result");return{rows:e.rows.map(t=>Object.fromEntries(e.cols.map((n,r)=>[n.name,Xo(t[r])]))),changes:e.cols.length?0:e.affected_row_count}}function Go({endpoint:e,token:t,fetcher:n=fetch,timeout:r=Bo}){let o=new URL(e);if(o.protocol!=="https:"||o.port||o.username||o.password||o.search||o.hash||o.pathname!=="/v2/pipeline"||!/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(o.hostname)||!t)throw new Error("Invalid Bunny database configuration");async function d(u,f,b){let m=[{stmt:{sql:u}}];for(let{sql:H,params:M}of f)m.push({condition:pt(m.length-1),stmt:{sql:H,args:M.map(zo)}});let h=m.length;m.push({condition:pt(h-1),stmt:{sql:b}}),b==="COMMIT"&&m.push({condition:{type:"and",conds:[pt(0),{type:"not",cond:pt(h)}]},stmt:{sql:"ROLLBACK"}});let A=await n(o,{method:"POST",redirect:"error",signal:AbortSignal.timeout(r),headers:{authorization:"Bearer "+t,"content-type":"application/json"},body:JSON.stringify({baton:null,requests:[{type:"batch",batch:{steps:m}},{type:"close"}]})});if(A.status===401||A.status===403)throw new q("unavailable");if(!A.ok)throw new Error("Database unavailable");let E=await A.json(),g=E.results?.[0]?.type==="ok"&&E.results[0].response?.type==="batch"?E.results[0].response.result:null,{step_results:k,step_errors:$}=g??{};if(k?.length!==m.length||$?.length!==m.length)throw new Error("Invalid SQL result");return{results:k,errors:$,last:h}}return{work:fe.testChange,async atomic(u){if(!Array.isArray(u)||!u.length)throw new q("unavailable");u.forEach(Ke);try{let{results:f,errors:b,last:m}=await d("BEGIN IMMEDIATE",u,"COMMIT");if(f[m])return f.slice(1,m).map(Vr);if(b[m])throw new Error("Commit failed");let h=b.find(Boolean);throw h?new q(wn("constraint "+h.message),{cause:h}):new Error("Invalid SQL result")}catch(f){throw f instanceof q?f:new q("unknown",{cause:f})}},async read(u){Ke(u);try{let{results:f,last:b}=await d("BEGIN",[u],"ROLLBACK");if(!f[1]||!f[b])throw new Error("Read failed");return{rows:Vr(f[1]).rows,changes:0}}catch(f){throw f instanceof q?f:new q("unavailable",{cause:f})}}}}var Ut=4,Jo="62b99ad30bc97c76d9f10ba4d53c28437aa663be9218e090b0cb388c42c37278",Ko=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Yo=`SELECT type, name, tbl_name, trim(replace(replace(replace(${Ko}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function Vo(e){let{rows:t}=await e.read({sql:Yo+" ORDER BY type, name",params:[]});if(!t.length)throw new q("unavailable");let n=t.map(o=>[o.type,o.name,o.tbl_name,o.sql]),r=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(r),o=>o.toString(16).padStart(2,"0")).join("")}async function Qr(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function ei(e){if(await Vo(e)!==Jo)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+Ut)}async function Zo(e){if(await Qr(e)!==Ut)throw new Error("unsupported_schema");await ei(e)}async function Qo(e,{storeId:t,generation:n}){if(!await Mn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function ti({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let r;try{r=Tt(n,{storeId:e,generation:Number(t)})}catch{return{}}let o,d,u=async()=>{await(o??=Zo(n).catch(h=>{throw o=void 0,h})),await Qo(n,{storeId:e,generation:Number(t)})},f=()=>d=u().catch(h=>{throw d=void 0,h}),b=()=>d??f(),m=(h,A)=>typeof h[A]!="function"?Object.fromEntries(Object.keys(h[A]).map(E=>[E,m(h[A],E)])):async(...E)=>(await b(),h[A](...E));return{...Object.fromEntries(Object.keys(r).map(h=>[h,m(r,h)])),ready:f}}}function ni(e,{fetcher:t}={}){let n;try{let r=new URL(e(Jr)).hostname.toLowerCase();n=Zr({endpoint:`https://${r}/v2/pipeline`,token:e(Kr),fetcher:t})}catch{}return{driver:n,createStore:ti({storeId:e(lt),generation:e(ut)})}}var ri=null;try{ri=Object.keys(Deno.env.toObject())}catch{}var Pt=e=>{try{return Deno.env.get(e)}catch{return}};Yr(wt,{origin:Pt("PF_MANAGEMENT_ORIGIN"),writes:Pt(ct),environmentNames:ri,...ni(Pt)});
