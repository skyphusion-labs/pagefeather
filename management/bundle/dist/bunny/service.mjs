var fi=Object.defineProperty;var hi=(e,t)=>{for(var n in t)fi(e,n,{get:t[n],enumerable:!0})};var wt={};hi(wt,{net:()=>en});var Ei=Object.defineProperty,Se=(e,t)=>{for(var n in t)Ei(e,n,{get:t[n],enumerable:!0})},en={};Se(en,{http:()=>dn,ip:()=>rn,socketAddr:()=>nn,tcp:()=>tn});var tn={};Se(tn,{bind:()=>bt,isTcpListener:()=>yt,toString:()=>wi,unstable_local_addr:()=>cn,unstable_new:()=>At});var Zt=e=>(e=e.toLowerCase(),e.includes("ios")?"iOS":e==="android"?"Android":e==="darwin"?"MacOS":e==="win32"?"Windows":e==="freebsd"?"FreeBSD":e==="openbsd"?"OpenBSD":e==="linux"?"Linux":e?`Other:${e}`:"Unknown"),gt=()=>{if(typeof Bunny<"u")return{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"bunny",runtime_version:"unknown"};if(typeof Deno<"u"&&Deno.build!=null)return{_tag:"_Platform",version:"0.13.0",name:Zt(Deno.build.os),runtime:"deno",runtime_version:typeof Deno.version=="string"?Deno.version:Deno.version?.deno??"unknown"};let e=globalThis.process;return Object.prototype.toString.call(typeof e<"u"?e:0)==="[object process]"?{_tag:"_Platform",version:"0.13.0",name:Zt(e.platform),runtime:"node",runtime_version:e.version}:{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"unknown",runtime_version:"unknown"}},nn={};Se(nn,{InvalidAddr:()=>bi,isV4:()=>sn,v4:()=>le});var le={};Se(le,{ip:()=>gi,port:()=>mi,tryFromString:()=>yi});var rn={};Se(rn,{toString:()=>on,tryParseFromString:()=>an});function on(e){return`${e[0]}.${e[1]}.${e[2]}.${e[3]}`}function an(e){let t=e.split(".").map(Number);return t.length!==4||t.some(n=>isNaN(n)||n<0||n>255)?new SyntaxError("Invalid IP address"):[t[0],t[1],t[2],t[3]]}function mi(e){return e.port}function gi(e){return e.ip}function yi(e){let t=e.split(":");if(t.length!==2)return new SyntaxError("Invalid SocketAddrV4 address");let n=an(t[0]);if(n instanceof SyntaxError)return n;let r=Number(t[1]);return isNaN(r)||r<0||r>65535?new SyntaxError("Invalid Port"):{_tag:"SocketAddrV4",port:r,ip:n}}function sn(e){return e._tag==="SocketAddrV4"}var Ai=Symbol("invalidAddr"),bi=class extends Error{_guard=Ai;constructor(e){super(e),this.name="InvalidAddr"}toString(){return`${this.name}: ${this.message}`}};function yt(e){return e instanceof Object&&e._tag==="TcpListener"}function cn(e){return e.addr}function wi(e){switch(e.addr._tag){case"SocketAddrV4":return`${le.ip(e.addr).join(".")}:${le.port(e.addr)}`;case"NoAddr":return"No addr associated to this listener. You should be running in a controlled environment."}}function At(){switch(gt().runtime){case"bunny":return{_tag:"TcpListener",addr:{_tag:"NoAddr"}};default:return{_tag:"TcpListener",addr:{_tag:"SocketAddrV4",port:8080,ip:[127,0,0,1]}}}}function bt(e){return{_tag:"TcpListener",addr:e}}var dn={};Se(dn,{internal_buildPullZoneHandler:()=>ln,serve:()=>pn,servePullZone:()=>Si});var Ni={get:()=>{}},ia=new Proxy({},Ni);function ze(e){return e instanceof Response}function Qt(e){return e instanceof Request}function ln(e,t,n="node"){let r=async(o,d)=>{let p={status:o.status,statusText:o.statusText,headers:d};if(n==="node"&&d.get("content-type")==="text/html"&&o.body!==null){let f=await o.text();return d.delete("content-encoding"),new Response(f,p)}return new Response(o.body,p)};return async o=>{let d=new URL(o.url),p=new URL(e);d.protocol=p.protocol,d.hostname=p.hostname,d.port=p.port;let f=new Request(d,o);for(let g of t.onClientRequest){let m=await g({request:f});if(ze(m))return m;Qt(m)&&(f=m)}let A,E=!1;for(let g of t.onOriginRequest){let m=await g({request:f});if(ze(m)){A=m,E=!0;break}Qt(m)&&(f=m)}A===void 0&&(A=await fetch(f));let h=new Headers;for(let[g,m]of A.headers.entries())h.set(g,m);let b=await r(A,h);if(!E)for(let g of t.onOriginResponse){let m=await g({request:f,response:b});ze(m)&&(b=m)}for(let g of t.onClientResponse){let m=await g({request:f,response:b});ze(m)&&(b=m)}return b}}function un(e){if(typeof e=="object"&&e!==null){let t=e.port;return t!==void 0&&typeof t=="number"&&e.hostname!==void 0}return!1}function pn(e,t){let n,r;if(un(e)){let d=le.tryFromString(`${e.hostname}:${e.port}`);if(d instanceof Error)throw d;r=bt(d),n=t}else yt(e)?(n=t,r=e):(n=e,r=At());if(n===void 0)throw new Error("An issue happened.");switch(gt().runtime){case"bunny":return Bunny.v1.serve(n),{};case"node":return(void 0)(r,n);case"deno":{let d=cn(r);if(!sn(d))throw new Error("An issue happened with the addr.");let p=le.port(d),f=on(le.ip(d));return Deno.serve({port:p,hostname:f},n),{}}case"unknown":return{}}}function Si(e,t){let n,r={url:"https://bunny.net"};if(t&&(r=t),un(e)){let h=le.tryFromString(`${e.hostname}:${e.port}`);if(h instanceof Error)throw h;n=bt(h)}else yt(e)?n=e:(e&&(r=e),n=At());let o=[],d=[],p=[],f=[],A=gt();switch(A.runtime){case"bunny":{Bunny.v1.registerMiddlewares({onOriginRequest:o,onOriginResponse:d,onClientRequest:p,onClientResponse:f});break}default:{let h=ln(r.url,{onClientRequest:p,onOriginRequest:o,onOriginResponse:d,onClientResponse:f},A.runtime==="node"?"node":"deno");pn(n,h)}}let E={};return E.onOriginResponse=h=>(d.push(h),E),E.onOriginRequest=h=>(o.push(h),E),E.onClientResponse=h=>(f.push(h),E),E.onClientRequest=h=>(p.push(h),E),E}var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change",siteAdd:"sites.add",siteAddApprove:"sites.add.approve"}),xe=Object.freeze([N.siteAdd,N.siteAddApprove]),aa=Object.freeze([N.preflight,N.siteRead,...xe]),Xe=Object.freeze([N.packagesWrite,N.testChange]),_e=Object.freeze([N.write,N.restore,N.remove,N.deleteData,N.siteAdd]),Ie=JSON.stringify({command:"test-change"}),fn=e=>JSON.stringify({command:"site-add",name:e}),_i=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData],["site-add",N.siteAdd]]);function hn(e){try{return _i.get(JSON.parse(e)?.command)??null}catch{return null}}var En=Object.freeze(["sites.update","sites.rollback","sites.backup","sites.rotate_secrets","sites.reset_password","sites.remove.approve","sites.delete_data.approve","sites.restore.approve"]);async function pe(e,t,n,r){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let o=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),d=Array.from(new Uint8Array(o),p=>p.toString(16).padStart(2,"0")).join("");return await mn(e,d,n,r)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Ge(e,t,n,r){let o,d=await pe({async lookup(p){let f=await e.lookup(p);return o=f?.grants,Array.isArray(o)?{...f,grants:[...o,{site:null,action:"caller"}]}:f}},t,{tenant:n,site:null,action:"caller"},r);return d.allowed?{...d,grants:o}:d}async function mn(e,t,{tenant:n,site:r,action:o},d){let p;try{p=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!p||p.revokedAt!==null||!Number.isFinite(p.expiresAt)||p.expiresAt<=(d??Date.now()))return{allowed:!1,kind:"unauthenticated"};let f=A=>typeof A=="string"&&A.length>0;return!f(p.tenant)||!f(p.principal)||!Array.isArray(p.grants)||p.grants.some(A=>!A||typeof A!="object"||!f(A.action)||!(A.site===null||f(A.site)))?{allowed:!1,kind:"store_unavailable"}:!f(n)||p.tenant!==n||!f(o)||!(r===null||f(r))||!p.grants.some(A=>A.action===o&&A.site===r)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:p.principal,tenant:p.tenant}}function gn(e,t,{limit:n=50,cursor:r=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let o=null;if(r!==null){if(typeof r!="string"||r.length>256||!/^[A-Za-z0-9_-]+$/.test(r))throw new Error("Invalid cursor");try{o=JSON.parse(atob(r.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(o)||o.length!==2||!Number.isSafeInteger(o[0])||typeof o[1]!="string"||!/^[a-f0-9-]{36}$/.test(o[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(o?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...o?[o[0],o[0],o[1]]:[],n+1],page(d){let p=d.slice(0,n),f=p.at(-1);return{operations:p,nextCursor:d.length<=n?null:btoa(JSON.stringify([f.created,f.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}var Ti=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function Le(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Ti.has(e.error?.kind)?e.error.kind:"execution"}),t}var Je=Object.freeze(["probe","reservation","database","bucket","kv","packs","script","route","install"]);function yn(e,t,n){let r=n?.steps;return!n||Object.keys(n).length!==1||!Array.isArray(r)||new Set(r).size!==r.length||!r.every(o=>Je.includes(o))?null:{site:e,state:t,steps:Je.filter(o=>r.includes(o))}}function An(e,t=""){return{async sites(n){return(await e("SELECT id, state FROM sites WHERE tenant = ? AND state <> 'removed' ORDER BY id",[n])).map(({id:r,state:o})=>({id:r,state:o}))},async lookup(n){let r=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(r.length!==1)return null;let o=r[0];if(!["tenant","principal","expires_at","revoked_at"].every(p=>Object.hasOwn(o,p)))throw new Error("Invalid token row");let d=await e(`SELECT site, action FROM grants WHERE tenant = ? AND principal = ? AND (site IS NULL OR action = 'operations.read'
          OR NOT EXISTS (SELECT 1 FROM sites s WHERE s.tenant = grants.tenant AND s.id = grants.site AND s.state = 'removed'))`,[o.tenant,o.principal]);return{tenant:o.tenant,principal:o.principal,expiresAt:o.expires_at,revokedAt:o.revoked_at,grants:d}}}}var fe=Object.freeze({any:"any",testChange:"test-change"}),F=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function Ke(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new F("unavailable",{cause:new Error("Invalid statement")});return e}var bn=new WeakSet;function c(e,...t){let n=e[0],r=[];t.forEach((d,p)=>{if(d!==null&&typeof d=="object"){if(!bn.has(d))throw new Error("Invalid SQL value");n+=d.sql,r.push(...d.params)}else n+="?",r.push(d);n+=e[p+1]});let o=Object.freeze({sql:n,params:Object.freeze(r)});return bn.add(o),o}var $=c`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,ki=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function Ri(e){let t=Ke(e).sql.replace(ki," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new F("unavailable",{cause:new Error("This statement is not a read")});return e}function Nt(e,t){return Object.freeze({work:e.work,read:async n=>e.read(Ri(n)),atomic:async n=>{if(t!==!0)throw new F("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var wn=e=>Nt(e,!1),Nn=e=>/constraint/i.test(e)?"unavailable":"unknown";var V=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),$i=5,vi=20,Di=60,Oi=5,xi=15,Sn=36e5,Ii=10,Li=5,Ci=2,Mi=Object.freeze(["site-add"]),_n=Object.freeze({nothing_left:Object.freeze(["refused","failed"]),site_answers:Object.freeze(["completed"]),left_as_named:Object.freeze(["refused","failed","partial"])}),Hi=10,Wi=864e5,ji=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),In=Object.values(N),qi=[N.operationsRead,N.siteRead,N.preflight,N.approve,N.siteAddApprove],Fi=In.filter(e=>!qi.includes(e)),Ui=["completed","refused","failed","partial"],Pi={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),hex32:e=>typeof e=="string"&&/^[a-f0-9]{32}$/.test(e),hex20:e=>typeof e=="string"&&/^[a-f0-9]{20}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:ji,action:e=>In.includes(e),word:e=>typeof e=="string"&&/^[a-z][a-z0-9_.]{0,63}$/.test(e),writeAction:e=>Fi.includes(e),outcome:e=>Ui.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function _(e,t){for(let[n,r]of Object.entries(t))if(!Pi[r](e?.[n]))throw new Error("Invalid store input: "+n)}function Te(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return c`${$} + ${e}`}async function et(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function Tt(e){return(await et(e)).slice(0,16).match(/.{4}/g).join("-")}var Ln=e=>et(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor]));var Bi=(e,t)=>et(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),zi=Object.freeze({count:0,last:null,full:null});async function Xi({count:e,last:t,full:n},r){return r.previous!==t?{reason:"previous"}:r.digest!==await Ln(r)?{reason:"digest"}:{count:e+1,last:r.digest,full:await Bi(n,r)}}var _t=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),Cn=e=>c([`(${e.map(t=>`'${t}'`).join(", ")})`]),Qe=c`(SELECT event FROM audit WHERE event IN ${Cn(Object.keys(_t))} ORDER BY seq DESC LIMIT 1)`,Tn=c`COALESCE(${Qe}, 'none') NOT IN ${Cn(Object.keys(_t).filter(e=>_t[e]))}`,kn=c`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,Rn=e=>({optional:c`UPDATE tokens SET revoked_at = ${$} WHERE revoked_at IS NULL AND ${e}`}),Ye=e=>c`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,J=()=>crypto.randomUUID(),B=(...e)=>e.reduce((t,n)=>c`${t} AND ${n}`),Mn=c`(${xe[0]}, ${xe[1]})`,$n=e=>c`CASE ${e} WHEN ${N.siteAdd} THEN ${N.siteAddApprove}
  ELSE ${N.approve} END`,he=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s
  WHERE s.tenant = ${e} AND s.id = ${t} AND s.state = ${n})`,Gi=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s WHERE s.tenant = ${e} AND s.id = ${t}
  AND s.state = CASE ${n} WHEN ${N.siteAdd} THEN 'pending' ELSE 'active' END)`,Me=Gi(c`o.tenant`,c`o.site`,c`o.required_action`),vn=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s WHERE s.tenant = ${e} AND s.id = ${t}
  AND s.state = 'pending' AND (s.add_id IS NULL OR s.add_id = ${n}))`,Ce=({token:e,tenant:t,principal:n,site:r,action:o})=>c`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${$} AND g.action = ${o}
    AND CASE WHEN g.action IN ${Mn} THEN g.site IS NULL ELSE g.site = ${r} END)`,Dn=e=>c`(SELECT principal FROM tokens WHERE digest = ${e})`,St=Ce({token:c`o.requester_token`,tenant:c`o.tenant`,principal:c`o.principal`,site:c`o.site`,action:c`o.required_action`}),Ji=c`(${Xe[0]}, ${Xe[1]})`,On=c`o.required_action IN (${_e[0]}, ${_e[1]},
  ${_e[2]}, ${_e[3]}, ${_e[4]})`,Ki=c`CASE o.required_action WHEN ${N.siteAdd}
  THEN ${Me}
    AND NOT EXISTS (SELECT 1 FROM operations r WHERE r.tenant = o.tenant AND r.state IN ('running', 'unknown')
      AND r.required_action = ${N.siteAdd})
    AND (SELECT count(*) FROM operations r WHERE r.state = 'running'
      AND r.required_action = ${N.siteAdd}) < ${Ci}
  ELSE ${Me} END`,Yi=c`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Ve=c`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Ji}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Ze=c`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${$}`,xn=c`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Hn(e,{storeId:t,generation:n}){let r=await kt(e,{storeId:t,generation:n}).writers.get();return r?.store_id===t&&r.generation===n}function Vi(e,{storeId:t,generation:n,commands:r=[]}){if(_({storeId:t,generation:n},{storeId:"id",generation:"positive"}),!Array.isArray(r)||!r.every(s=>Mi.includes(s)))throw new Error("Invalid store input: commands");let o=Number(r.includes("site-add")),d=c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:p}=e,f=(s,a)=>p===fe.any||p===fe.testChange&&s===N.testChange&&a===Ie,A=p===fe.any?c`(o.required_action <> ${N.siteAdd} OR ${o} = 1)`:p===fe.testChange?c`o.required_action = ${N.testChange} AND o.request = ${Ie}`:c`1 = 0`,E=async s=>(await e.read(s)).rows,h=async s=>(await E(s))[0]??null;async function b({claimId:s,event:a,tenant:i=null,site:l=null,subject:u,actor:y},w,S,k){_({claimId:s},{claimId:"uuid"}),typeof y=="string"?(_({actor:y},{actor:"id"}),y="operator:"+y):y=y.kind+":"+y.name;let D=await Ln({claim_id:s,event:a,tenant:i,site:l,subject:u,actor:y}),x=c`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${s})`,L=[c`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${s}, ${i}, ${l}, ${a}, ${u}, ${y}, ${$}, ${D},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${k} AND ${w}`,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${x}`];for(let ee of S(x,s)){if(ee.optional){L.push(ee.optional);continue}L.push(ee,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${x}`)}let W;try{W=await e.atomic(L)}catch(ee){if(!(ee instanceof F)||ee.kind!=="unavailable")return{kind:"unknown",claimId:s};try{return{kind:(await h(c`SELECT digest FROM audit WHERE claim_id = ${s}`))?.digest===D?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:s}}}let Q=Array.isArray(W)&&W.length===L.length?W[0]?.changes:null;return Q===1?{kind:"won",claimId:s}:Q===0?{kind:"refused"}:{kind:"unknown",claimId:s}}async function g(s,a,i,l=d){let u=await b(s,a,i,l);return u.kind==="stored"?{kind:"unknown",claimId:s.claimId}:u}let m={tenant:"id",site:"id"},T=(s,a,i,l)=>c`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${i} AND o.tenant = ${s} AND o.site = ${a} AND ${l})`,v={add({claimId:s,actor:a,tenant:i}){return _({actor:a,tenant:i},{actor:"id",tenant:"id"}),g({claimId:s,event:"tenant.add",tenant:i,subject:i,actor:a},c`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${i})`,l=>[c`INSERT INTO tenants (id) SELECT ${i} WHERE ${l}`])},list:()=>E(c`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id AND state <> 'removed') AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${$}) AS tokens
      FROM tenants t ORDER BY t.id`)},H=s=>c`EXISTS (SELECT 1 FROM tenants WHERE id = ${s})`,M={add({claimId:s,actor:a,tenant:i,principal:l}){return _({actor:a,tenant:i,principal:l},{actor:"id",tenant:"id",principal:"id"}),g({claimId:s,event:"principal.add",tenant:i,subject:l,actor:a},c`${H(i)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${l})`,u=>[c`INSERT INTO principals (tenant, id) SELECT ${i}, ${l} WHERE ${u}`])}},K={add({claimId:s,actor:a,tenant:i,site:l}){return _({actor:a,tenant:i,site:l},{actor:"id",...m}),g({claimId:s,event:"site.add",tenant:i,site:l,subject:l,actor:a},c`${H(i)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${l})`,u=>[c`INSERT INTO sites (tenant, id) SELECT ${i}, ${l} WHERE ${u}`])},list:s=>E(c`SELECT tenant, id, state,
      (account_id IS NOT NULL AND worker_name IS NOT NULL AND worker_id IS NOT NULL) AS confirmed
      FROM sites WHERE tenant = ${s} ORDER BY id`),identity:(s,a)=>h(c`SELECT account_id, worker_name, worker_id, nonce FROM sites
      WHERE tenant = ${s} AND id = ${a}`)},Y={issue({claimId:s,actor:a,tenant:i,principal:l,digest:u,ttl:y}){_({actor:a,tenant:i,principal:l,digest:u},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let w=Te(y,V.token);return g({claimId:s,event:"token.issue",tenant:i,subject:u,actor:a},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${l})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${u})`,S=>[c`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${u}, ${i}, ${l}, ${w} WHERE ${S}`])},revoke({claimId:s,actor:a,tenant:i,digest:l}){return _({actor:a,tenant:i,digest:l},{actor:"id",tenant:"id",digest:"digest"}),g({claimId:s,event:"token.revoke",tenant:i,subject:l,actor:a},c`EXISTS (SELECT 1 FROM tokens WHERE digest = ${l} AND tenant = ${i} AND revoked_at IS NULL)`,u=>[c`UPDATE tokens SET revoked_at = ${$} WHERE digest = ${l} AND ${u}`])},list:s=>E(c`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${s} ORDER BY t.principal, t.digest`)};function G({actor:s,tenant:a,principal:i,site:l,action:u},y="action"){return _({actor:s,tenant:a,principal:i,action:u},{actor:"id",tenant:"id",principal:"id",action:y}),l!==null&&_({site:l},{site:"id"}),{subject:JSON.stringify([i,l,u]),match:c`tenant = ${a} AND principal = ${i} AND site IS ${l} AND action = ${u}`}}let U={list:(s,a)=>E(c`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${s} AND site IS ${a} ORDER BY principal, action`),add(s){let{claimId:a,actor:i,tenant:l,principal:u,site:y,action:w}=s,{subject:S,match:k}=G(s);return g({claimId:a,event:"grant.add",tenant:l,site:y,subject:S,actor:i},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${l} AND id = ${u})
          AND (${y} IS NULL OR ${he(l,y,"active")})
          AND ${+(y===null||!xe.includes(w))} = 1
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${k})`,D=>[c`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${l}, ${u}, ${y}, ${w} WHERE ${D}`])},remove(s){let{claimId:a,actor:i,tenant:l,site:u}=s,{subject:y,match:w}=G(s,"word");return g({claimId:a,event:"grant.remove",tenant:l,site:u,subject:y,actor:i},c`EXISTS (SELECT 1 FROM grants WHERE ${w})`,S=>[c`DELETE FROM grants WHERE ${w} AND ${S}`])}},ne={get:(s,a)=>h(c`SELECT * FROM enrollments WHERE tenant = ${s} AND site = ${a}`),set({claimId:s,actor:a,tenant:i,site:l,adminOrigin:u,state:y,expectedRevision:w,resume:S=!1}){if(_({actor:a,tenant:i,site:l,adminOrigin:u,expectedRevision:w},{actor:"id",...m,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(y)||S&&y!=="active")throw new Error("Invalid store input: state");return g({claimId:s,event:"enrollment."+(S?"resumed":y),tenant:i,site:l,subject:u,actor:a},B(c`${he(i,l,"active")}
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${i} AND site = ${l}), 0) = ${w}`,...S?[c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${l}
            AND state = 'suspended' AND admin_origin = ${u})`]:[]),k=>[c`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${i}, ${l}, ${u}, 1, ${y} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},se={get:(s,a)=>h(c`SELECT * FROM policies WHERE tenant = ${s} AND site = ${a}`),set({claimId:s,actor:a,tenant:i,site:l,selfConfirm:u,expectedRevision:y}){return _({actor:a,tenant:i,site:l,selfConfirm:u,expectedRevision:y},{actor:"id",...m,selfConfirm:"flag",expectedRevision:"count"}),g({claimId:s,event:"policy.set",tenant:i,site:l,subject:"self_confirm="+u,actor:a},c`${he(i,l,"active")}
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${i} AND site = ${l}), 0) = ${y}`,w=>[c`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${i}, ${l}, 1, ${Number(u)} WHERE ${w}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},ce=(s,a,i,l)=>({optional:c`DELETE FROM sites
    WHERE tenant = ${s} AND id = ${a} AND state = 'pending' AND ${l}
      AND EXISTS (SELECT 1 FROM operations o WHERE o.id = ${i}
        AND o.required_action = ${N.siteAdd} AND o.run_claim IS NULL)`}),de=({claimId:s,actor:a,tenant:i,site:l,operationId:u})=>g({claimId:s,event:"operation.expire",tenant:i,site:l,subject:u,actor:a},T(i,l,u,c`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${$})`),y=>[c`UPDATE operations SET state = 'expired', updated = ${$} WHERE id = ${u} AND ${y}`,ce(i,l,u,y)]);async function P(s,a){try{let i=await h(c`SELECT id FROM operations WHERE tenant = ${s} AND site = ${a}
        AND state = 'queued' AND required_action = ${N.siteAdd} AND expires_at <= ${$}`);i&&await de({claimId:J(),actor:{kind:"service",name:"site-add"},tenant:s,site:a,operationId:i.id})}catch{}}let I={get:(s,a,i)=>h(c`SELECT * FROM operations WHERE tenant = ${s} AND site = ${a} AND id = ${i}`),async historyPage(s,a,i){let l=gn(s,a,i);return l.page(await E(l))},async submit({claimId:s,tenant:a,site:i,key:l,request:u,action:y,requesterDigest:w,ttl:S,changeId:k=null,enrollmentRevision:D=null,policyRevision:x=null}){_({tenant:a,site:i,key:l,request:u,action:y,requesterDigest:w},{...m,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let L=Xe.includes(y);if(hn(u)!==(L?null:y))throw new Error("Invalid store input: action");if(L)_({changeId:k,enrollmentRevision:D,policyRevision:x},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(k!==null||D!==null||x!==null)throw new Error("Invalid store input: changeId");let W=y===N.siteAdd;if(W&&u!==fn(i))throw new Error("Invalid store input: request");let Q=Te(S,V.operation);if(!f(y,u))return{kind:"unsupported"};let ee=await et(JSON.stringify([i,u])),te=Dn(w),Kt=Ce({token:w,tenant:a,principal:te,site:i,action:y}),Oe=[Kt,c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND principal = ${te} AND key = ${l})`];W?Oe.push(c`${o} = 1`,c`NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${a} AND id = ${i})`):Oe.push(he(a,i,"active")),L&&Oe.push(c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND site = ${i} AND change_id = ${k})`,c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${a} AND site = ${i}
            AND state = 'active' AND revision = ${D})`,c`EXISTS (SELECT 1 FROM policies WHERE tenant = ${a} AND site = ${i} AND revision = ${x})`);let Yt=c`tenant = ${a} AND state = 'queued' AND expires_at > ${$}`,Ue=c`tenant = ${a} AND created > ${$} - ${Sn}`,ht=c`principal = ${te}`,Vt=c`expires_at - ${$}`,Pe=c`created + ${Sn} - ${$}`,Et=[[Yt,Vt,vi],[Ue,Pe,Di],[B(Yt,ht),Vt,Oi],[B(Ue,ht),Pe,xi]];if(W){let j=c`required_action = ${N.siteAdd}`;Et.push([B(Ue,j),Pe,Ii],[B(Ue,ht,j),Pe,Li])}let ui=B(...Et.map(([j,,Ne])=>c`(SELECT count(*) FROM operations WHERE ${j}) < ${Ne}`)),pi=Et.map(([j,Ne,Be])=>c`coalesce((SELECT ${Ne} FROM operations WHERE ${j} ORDER BY 1 DESC LIMIT 1 OFFSET ${Be-1}), 0)`).reduce((j,Ne)=>c`${j}, ${Ne}`);await I.completeLeftTest({tenant:a,site:i}),W&&await P(a,i);let we=await b({claimId:s,event:"operation.submit",tenant:a,site:i,subject:s,actor:{kind:"token",name:w}},B(...Oe,ui),j=>[...W?[c`INSERT INTO sites (tenant, id, state, add_id) SELECT ${a}, ${i}, 'pending', ${s} WHERE ${j}`]:[],c`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${s}, ${a}, ${te}, ${i}, ${l}, ${ee}, 'queued', ${$}, ${$},
          ${u}, ${y}, ${w}, ${Q}, ${k}, ${D}, ${x}
        WHERE ${j}`],d);if(!["refused","stored"].includes(we.kind))return we;let mt=we.kind==="stored"?{kind:"unknown",claimId:s}:we;try{let j=await h(c`SELECT * FROM operations WHERE tenant = ${a} AND principal = ${te}
          AND key = ${l} AND ${Kt}`);if(!j){let Be=we.kind==="refused"&&await h(c`SELECT max(${pi}) AS wait WHERE ${B(...Oe)}`);return Be?.wait>0?{kind:"limited",retryAfter:Be.wait}:mt}return j.digest===ee&&j.required_action===y&&j.requester_token===w&&j.change_id===k?{kind:"existing",operation:j}:{kind:"conflict"}}catch{return mt===we?{kind:"unavailable"}:mt}},cancel({claimId:s,tenant:a,site:i,operationId:l,requesterDigest:u}){_({tenant:a,site:i,operationId:l,requesterDigest:u},{...m,operationId:"uuid",requesterDigest:"digest"});let y=Ce({token:u,tenant:a,principal:c`o.principal`,site:i,action:c`o.required_action`});return g({claimId:s,event:"operation.cancel",tenant:a,site:i,subject:l,actor:{kind:"token",name:u}},T(a,i,l,c`o.state = 'queued' AND ${y}`),w=>[c`UPDATE operations SET state = 'cancelled', updated = ${$} WHERE id = ${l} AND ${w}`,ce(a,i,l,w)])},expire({claimId:s,actor:a,tenant:i,site:l,operationId:u}){return _({actor:a,tenant:i,site:l,operationId:u},{actor:"id",...m,operationId:"uuid"}),de({claimId:s,actor:a,tenant:i,site:l,operationId:u})},claim({claimId:s,tenant:a,site:i,operationId:l,approvalId:u,configRevision:y}){_({tenant:a,site:i,operationId:l,approvalId:u,configRevision:y},{...m,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let w=Ce({token:c`a.approver_token`,tenant:c`a.tenant`,principal:c`a.approver`,site:c`a.site`,action:$n(c`a.action`)});return g({claimId:s,event:"operation.claim",tenant:a,site:i,subject:l,actor:{kind:"approval",name:u}},T(a,i,l,B(A,On,Ze,St,Ve,xn,Ki,c`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${u} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${$}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${y}
          AND ${w})`)),S=>[c`UPDATE approvals SET consumed_at = ${$}, consumed_claim = ${s}
          WHERE id = ${u} AND consumed_at IS NULL AND ${S}`,c`UPDATE operations SET state = 'running', run_claim = ${s}, updated = ${$}
          WHERE id = ${l} AND state = 'queued' AND ${S}`])},finish({claimId:s,actor:a,tenant:i,site:l,operationId:u,runClaimId:y,state:w,result:S,identity:k}){_({actor:a,tenant:i,site:l,operationId:u,runClaimId:y},{actor:"id",...m,operationId:"uuid",runClaimId:"uuid"}),w!=="unknown"&&_({state:w},{state:"outcome"});let D=S!==null&&typeof S=="object"&&"steps"in S&&!("code"in S),x=D?yn(l,w,S):Le(S);if(D&&!x)throw new Error("Invalid store input: result");if(D&&w!=="unknown"&&x.steps.length===0!=(w==="refused"||w==="failed"))throw new Error("Invalid store input: result");if(k!==void 0){if(!D||w!=="completed")throw new Error("Invalid store input: identity");_(k,{accountId:"hex32",workerId:"hex32",nonce:"hex20"})}let L=D?c`o.required_action = ${N.siteAdd}`:S===null&&w==="unknown"?c`1 = 1`:c`o.required_action <> ${N.siteAdd}`;return g({claimId:s,event:"operation."+w,tenant:i,site:l,subject:u,actor:a},T(i,l,u,c`o.state = 'running' AND o.run_claim = ${y} AND ${L}
          AND ${D&&w==="completed"?vn(i,l,u):c`1 = 1`}`),W=>[c`UPDATE operations SET state = ${w}, result = ${JSON.stringify(x)}, updated = ${$}
          WHERE id = ${u} AND state = 'running' AND ${W}`,...D&&w==="completed"?[c`UPDATE sites SET state = 'active'
            WHERE tenant = ${i} AND id = ${l} AND state = 'pending'
              AND (add_id IS NULL OR add_id = ${u}) AND ${W}`]:[],...k===void 0?[]:[{optional:c`UPDATE sites SET account_id = ${k.accountId},
              worker_name = ${l}, worker_id = ${k.workerId}, nonce = ${k.nonce}
            WHERE tenant = ${i} AND id = ${l} AND state = 'active' AND account_id IS NULL
              AND (add_id IS NULL OR add_id = ${u}) AND ${W}
              AND NOT EXISTS (SELECT 1 FROM sites x WHERE x.account_id = ${k.accountId} AND x.state <> 'removed'
                AND (x.worker_id = ${k.workerId} OR x.worker_name = ${l}))`}]])},completeTest({claimId:s,tenant:a,site:i,operationId:l,runClaimId:u}){return _({tenant:a,site:i,operationId:l,runClaimId:u},{...m,operationId:"uuid",runClaimId:"uuid"}),g({claimId:s,event:"operation.completed",tenant:a,site:i,subject:l,actor:{kind:"service",name:"test-change"}},T(a,i,l,c`o.state = 'running' AND o.run_claim = ${u}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),y=>[c`UPDATE operations SET state = 'completed', result = ${JSON.stringify(Le({code:0,ok:!0}))},
        updated = ${$} WHERE id = ${l} AND state = 'running' AND ${y}`])},async completeLeftTest({tenant:s,site:a}){_({tenant:s,site:a},m);try{let i=await h(c`SELECT id, run_claim FROM operations WHERE tenant = ${s} AND site = ${a}
          AND state = 'running' AND required_action = ${N.testChange}`);return i?await I.completeTest({claimId:J(),tenant:s,site:a,operationId:i.id,runClaimId:i.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:s,actor:a,tenant:i,site:l,operationId:u}){return _({actor:a,tenant:i,site:l,operationId:u},{actor:"id",...m,operationId:"uuid"}),g({claimId:s,event:"operation.recover",tenant:i,site:l,subject:u,actor:a},T(i,l,u,c`o.state = 'running'`),y=>[c`UPDATE operations SET state = 'unknown', updated = ${$}
          WHERE id = ${u} AND state = 'running' AND ${y}`])},async recoverAdds({actor:s}){_({actor:s},{actor:"id"});let a;try{a=await E(c`SELECT tenant, site, id FROM operations WHERE state = 'running'
          AND required_action = ${N.siteAdd} ORDER BY created, id`)}catch{return{kind:"unavailable"}}let i=[],l=[];for(let{tenant:u,site:y,id:w}of a){let{kind:S}=await I.recover({claimId:J(),actor:s,tenant:u,site:y,operationId:w});(S==="won"?i:l).push(w)}return{kind:"done",recovered:i,left:l}},settle({claimId:s,actor:a,tenant:i,site:l,operationId:u,state:y,evidence:w=null}){if(_({actor:a,tenant:i,site:l,operationId:u,state:y},{actor:"id",...m,operationId:"uuid",state:"outcome"}),w===null)return g({claimId:s,event:"operation.settle",tenant:i,site:l,subject:u,actor:a},T(i,l,u,c`o.state = 'unknown' AND o.required_action IS NOT ${N.siteAdd}`),D=>[c`UPDATE operations SET state = ${y}, updated = ${$}
            WHERE id = ${u} AND state = 'unknown' AND ${D}`]);if(!Object.hasOwn(_n,w)||!_n[w].includes(y))throw new Error("Invalid store input: evidence");let S=c`NOT EXISTS (SELECT 1 FROM audit e WHERE e.subject = o.id
        AND e.event IN ('operation.settle.refused.nothing_left', 'operation.settle.failed.nothing_left'))`,k=vn(i,l,u);return g({claimId:s,event:"operation.settle."+y+"."+w,tenant:i,site:l,subject:u,actor:a},T(i,l,u,B(c`o.required_action = ${N.siteAdd}
        AND o.state IN ('unknown', 'refused', 'failed', 'partial')`,w==="left_as_named"?c`(o.state = 'unknown' OR ${k})`:k,S)),D=>[c`UPDATE operations SET state = ${y}, updated = ${$},
          result = CASE WHEN result IS NULL OR result = 'null' THEN result ELSE json_set(result, '$.state', ${y}) END
          WHERE id = ${u} AND ${D}`,...w==="nothing_left"?[c`DELETE FROM sites
          WHERE tenant = ${i} AND id = ${l} AND state = 'pending'
            AND (add_id IS NULL OR add_id = ${u}) AND ${D}`]:[],...w==="site_answers"?[c`UPDATE sites SET state = 'active'
          WHERE tenant = ${i} AND id = ${l} AND state = 'pending'
            AND (add_id IS NULL OR add_id = ${u}) AND ${D}`]:[]])},handOver({claimId:s,actor:a,tenant:i,site:l,operationId:u}){return _({actor:a,tenant:i,site:l,operationId:u},{actor:"id",...m,operationId:"uuid"}),g({claimId:s,event:"operation.handover",tenant:i,site:l,subject:u,actor:a},T(i,l,u,c`o.required_action = ${N.siteAdd}
          AND o.state IN ('completed', 'refused', 'failed')`),()=>[])},async getAdd({tenant:s,operationId:a,callerDigest:i}){return _({tenant:s,operationId:a,callerDigest:i},{tenant:"id",operationId:"uuid",callerDigest:"digest"}),h(c`SELECT o.id, o.tenant, o.site, o.state, o.digest, o.request, o.result, o.created, o.updated, o.expires_at
        FROM operations o WHERE o.id = ${a} AND o.tenant = ${s} AND o.required_action = ${N.siteAdd}
          AND EXISTS (SELECT 1 FROM tokens t WHERE t.digest = ${i} AND t.tenant = o.tenant
            AND t.revoked_at IS NULL AND t.expires_at > ${$}
            AND (t.principal = o.principal OR EXISTS (SELECT 1 FROM grants g WHERE g.tenant = t.tenant
              AND g.principal = t.principal AND g.site IS NULL AND g.action IN ${Mn})))`)}},re={issue({claimId:s,tenant:a,site:i,operationId:l,approverDigest:u,configRevision:y,ttl:w,digest:S=null}){_({tenant:a,site:i,operationId:l,approverDigest:u,configRevision:y},{...m,operationId:"uuid",approverDigest:"digest",configRevision:"id"}),S!==null&&_({digest:S},{digest:"digest"});let k=Te(w,V.approval),D=Dn(u);return g({claimId:s,event:"approval.issue",tenant:a,site:i,subject:l,actor:{kind:"token",name:u}},T(a,i,l,B(A,Ze,On,St,Ve,Me,Ce({token:u,tenant:a,principal:D,site:i,action:$n(c`o.required_action`)}),c`${D} <> o.principal`,c`(o.digest = ${S} OR (${S} IS NULL AND o.required_action <> ${N.siteAdd}))`)),x=>[c`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${s}, ${D}, o.principal, o.tenant, o.site, o.id, ${k},
            o.digest, ${y}, o.required_action, o.requester_token, ${u}
          FROM operations o WHERE o.id = ${l} AND ${x}`])}},O=(s,a,i)=>c`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${s} AND e.site = ${a} AND e.state = 'active' AND e.revision = ${i}
      AND ${he(s,a,"active")})`,oe=(s,a,i)=>c`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${i} AND l.tenant = ${s} AND l.site = ${a} AND l.used_claim IS NULL
      AND l.expires_at > ${$} AND ${O(s,a,c`l.enrollment_revision`)})`,Bt=(s,a,i)=>c`UPDATE challenges SET used_claim = ${a}
    WHERE digest = ${s} AND used_claim IS NULL AND ${i}`;function zt(s,a){let{claimId:i,tenant:l,site:u,operationId:y,challengeDigest:w,credentialId:S,signCount:k,backupState:D}=a;_({tenant:l,site:u,operationId:y,challengeDigest:w,credentialId:S,signCount:k,backupState:D},{...m,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let x=s==="confirm",L=c`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${S} AND k.enabled = 1
      AND (${k} > k.sign_count OR (${k} = 0 AND k.sign_count = 0)))`,W=c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${w}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${s} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${$})`,Q=[Ze,Ve,L,W],ee=c`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${S} AND g.action = o.required_action)`;return x&&Q.push(A,Yi,ee,St,xn,Me),g({claimId:i,event:"operation."+s,tenant:l,site:u,subject:y,actor:{kind:"passkey",name:S}},T(l,u,y,B(...Q)),te=>[Bt(w,i,te),c`UPDATE passkeys SET sign_count = ${k}, backup_state = ${Number(D)}
        WHERE tenant = ${l} AND site = ${u} AND credential_id = ${S} AND ${te}`,x?c`UPDATE operations SET state = 'running', run_claim = ${i}, updated = ${$}
          WHERE id = ${y} AND state = 'queued' AND ${te}`:c`UPDATE operations SET state = 'refused', updated = ${$}
          WHERE id = ${y} AND state = 'queued' AND ${te}`])}let Xt=s=>c`${s} AND used_claim IS NULL AND expires_at > ${$}`,ft=s=>c`(SELECT count(*) FROM challenges WHERE ${Xt(s)}) < ${$i}`,Gt=s=>({optional:c`DELETE FROM challenges WHERE ${s} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${$} ORDER BY expires_at LIMIT ${Hi})`}),oi={issue({claimId:s,actor:a,tenant:i,site:l,purpose:u,digest:y,ttl:w,operationId:S=null,linkDigest:k=null}){_({actor:a,tenant:i,site:l,digest:y},{actor:"id",...m,digest:"digest"});let D=Te(w,V.challenge),x={claimId:s,event:"challenge."+u,tenant:i,site:l,subject:y,actor:{kind:"page",name:a}};if(u==="register"&&S===null)return _({linkDigest:k},{linkDigest:"digest"}),g(x,c`${oe(i,l,k)} AND ${ft(c`link_digest = ${k}`)}`,L=>[Gt(L),c`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${y}, l.tenant, l.site, ${u}, l.digest, l.enrollment_revision, ${D}
            FROM registration_links l WHERE l.digest = ${k} AND ${L}`]);if(!["confirm","refuse"].includes(u)||k!==null)throw new Error("Invalid store input: purpose");return _({operationId:S},{operationId:"uuid"}),g(x,T(i,l,S,B(Ze,Ve,c`o.enrollment_revision IS NOT NULL`,ft(c`operation_id = ${S}`),u==="confirm"?Me:c`1 = 1`)),L=>[Gt(L),c`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${y}, o.tenant, o.site, ${u}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${D}
          FROM operations o WHERE o.id = ${S} AND ${L}`])},async retryAfter(s,a,{operationId:i=null,linkDigest:l=null}){if(_({tenant:s,site:a},m),i===null==(l===null))throw new Error("Invalid store input: operationId or linkDigest");i===null?_({linkDigest:l},{linkDigest:"digest"}):_({operationId:i},{operationId:"uuid"});let u=i===null?c`link_digest = ${l}`:c`operation_id = ${i}`;return(await h(c`SELECT min(expires_at) - ${$} AS wait FROM challenges
        WHERE tenant = ${s} AND site = ${a} AND ${Xt(u)} AND NOT ${ft(u)}`)).wait},async startedWith({tenant:s,site:a,operationId:i,challengeDigest:l,credentialId:u}){return _({tenant:s,site:a,operationId:i,challengeDigest:l,credentialId:u},{...m,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await h(c`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${i} AND o.tenant = ${s} AND o.site = ${a}
          AND c.digest = ${l}
          AND a.actor = ${"passkey:"+u}`)!=null},confirm:s=>zt("confirm",s),refuse:s=>zt("refuse",s)},Jt=(s,a,i,l)=>c`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${i} AND r.tenant = ${s} AND r.site = ${a} AND r.state = 'pending' AND ${l})`,ai={get:(s,a,i)=>h(c`SELECT * FROM passkeys WHERE tenant = ${s}
      AND site = ${a} AND credential_id = ${i}`),list:(s,a)=>E(c`SELECT * FROM passkeys WHERE tenant = ${s} AND site = ${a} ORDER BY created, credential_id`),pending:(s,a)=>E(c`SELECT * FROM pending_registrations WHERE tenant = ${s} AND site = ${a}
      AND state = 'pending' AND expires_at > ${$} ORDER BY expires_at, id`),issueLink({claimId:s,actor:a,tenant:i,site:l,principal:u,digest:y,ttl:w}){_({actor:a,tenant:i,site:l,principal:u,digest:y},{actor:"id",...m,principal:"id",digest:"digest"});let S=Te(w,V.link);return g({claimId:s,event:"passkey.link",tenant:i,site:l,subject:y,actor:a},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${u})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${l} AND state = 'active')
          AND ${he(i,l,"active")}`,k=>[c`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${y}, e.tenant, e.site, ${u}, e.revision, ${S}
          FROM enrollments e WHERE e.tenant = ${i} AND e.site = ${l} AND ${k}`])},async register({claimId:s,tenant:a,site:i,linkDigest:l,challengeDigest:u,credentialId:y,publicKey:w,signCount:S,backupEligible:k,backupState:D,ttl:x}){_({tenant:a,site:i,linkDigest:l,challengeDigest:u,credentialId:y,publicKey:w,signCount:S,backupEligible:k,backupState:D},{...m,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let L=Te(x,V.registration),W=await Tt(w);return g({claimId:s,event:"passkey.register",tenant:a,site:i,subject:s,actor:{kind:"link",name:l}},B(oe(a,i,l),c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${u}
        AND c.purpose = 'register' AND c.link_digest = ${l} AND c.tenant = ${a} AND c.site = ${i}
        AND c.used_claim IS NULL AND c.expires_at > ${$})`),Q=>[Bt(u,s,Q),c`UPDATE registration_links SET used_claim = ${s}
          WHERE digest = ${l} AND used_claim IS NULL AND ${Q}`,c`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${s}, l.digest, l.tenant, l.site, l.principal, ${y}, ${w}, ${W},
            ${S}, ${Number(k)}, ${Number(D)}, l.enrollment_revision, ${L}, 'pending'
          FROM registration_links l WHERE l.digest = ${l} AND ${Q}`])},accept({claimId:s,actor:a,tenant:i,site:l,pendingId:u,code:y}){return _({actor:a,tenant:i,site:l,pendingId:u,code:y},{actor:"id",...m,pendingId:"uuid",code:"id"}),g({claimId:s,event:"passkey.accept",tenant:i,site:l,subject:u,actor:a},Jt(i,l,u,c`r.short_code = ${y} AND r.expires_at > ${$}
          AND ${O(i,l,c`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),w=>[c`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${u} AND state = 'pending' AND ${w}`,c`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${$}
            FROM pending_registrations r WHERE r.id = ${u} AND ${w}`])},refuse({claimId:s,actor:a,tenant:i,site:l,pendingId:u}){return _({actor:a,tenant:i,site:l,pendingId:u},{actor:"id",...m,pendingId:"uuid"}),g({claimId:s,event:"passkey.refuse",tenant:i,site:l,subject:u,actor:a},Jt(i,l,u,c`1 = 1`),y=>[c`UPDATE pending_registrations SET state = 'refused' WHERE id = ${u} AND ${y}`])},disable({claimId:s,actor:a,tenant:i,site:l,credentialId:u}){_({actor:a,tenant:i,site:l,credentialId:u},{actor:"id",...m,credentialId:"blob"});let y=c`tenant = ${i} AND site = ${l} AND credential_id = ${u}`;return g({claimId:s,event:"passkey.disable",tenant:i,site:l,subject:u,actor:a},c`EXISTS (SELECT 1 FROM passkeys WHERE ${y} AND (enabled = 1 OR NOT EXISTS (SELECT 1 FROM audit d
          WHERE d.event = 'passkey.disable' AND d.tenant = ${i} AND d.site = ${l} AND d.subject = ${u})))`,w=>[c`UPDATE passkeys SET enabled = 0 WHERE ${y} AND ${w}`])},enable({claimId:s,actor:a,tenant:i,site:l,credentialId:u,host:y}){_({actor:a,tenant:i,site:l,credentialId:u,host:y},{actor:"id",...m,credentialId:"blob",host:"host"});let w=c`k.tenant = ${i} AND k.site = ${l} AND k.credential_id = ${u}`,S=c`json_extract(r.subject, '$[2]')`;return g({claimId:s,event:"passkey.enable",tenant:i,site:l,subject:u,actor:a},c`EXISTS (SELECT 1 FROM passkeys k WHERE ${w} AND k.enabled = 0 AND ${he(i,l,"active")}
          AND (SELECT ${S} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${y}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${S} <> ${y}
            AND r.at > k.created - ${Wi})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,k=>[c`UPDATE passkeys AS k SET enabled = 1 WHERE ${w} AND ${k}`])}},qe=s=>c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${s})`,De=(s,a)=>c`UPDATE writer_authority SET generation = ${n+1}, phase = ${s}
    WHERE singleton = 1 AND ${a}`,Fe=(s,a)=>{if(_({other:s,snapshot:a},{other:"id",snapshot:"digest"}),s===t)throw new Error("Invalid store input: other");return JSON.stringify([s,a])},si={get:()=>h(c`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:s,actor:a}){return _({actor:a},{actor:"id"}),g({claimId:s,event:"writer.initialize",subject:t+"/1",actor:a},c`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,i=>[c`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${i}`],c`1 = 1`)},advance({claimId:s,actor:a,phase:i,idle:l=!1}){if(_({actor:a,idle:l},{actor:"id",idle:"flag"}),!["active","paused"].includes(i))throw new Error("Invalid store input: phase");return g({claimId:s,event:"writer."+i,subject:t+"/"+(n+1),actor:a},c`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Tn} AND (${+!l} = 1 OR ${kn})`,u=>[De(i,u)],c`1 = 1`)}},ci={retire({claimId:s,actor:a,destination:i,snapshot:l,last:u}){return _({actor:a,last:u},{actor:"id",last:"digest"}),g({claimId:s,event:"writer.moved",subject:Fe(i,l),actor:a},c`${Tn} AND ${kn} AND ${Ye(u)}`,y=>[De("paused",y),Rn(y)],qe("paused"))},open({claimId:s,actor:a,source:i,snapshot:l,last:u}){return _({actor:a,last:u},{actor:"id",last:"digest"}),g({claimId:s,event:"writer.open",subject:Fe(i,l),actor:a},c`${Qe} = 'store.restore' AND ${Ye(u)}`,y=>[De("active",y)],qe("paused"))},abandon({claimId:s,actor:a,source:i,snapshot:l,last:u,phase:y}){return _({actor:a,last:u},{actor:"id",last:"digest"}),g({claimId:s,event:"writer.abandoned",subject:Fe(i,l),actor:a},c`${Qe} IN ('store.restore', 'writer.open') AND ${Ye(u)}`,w=>[De("paused",w),Rn(w)],qe(y))},reclaim({claimId:s,actor:a,destination:i,snapshot:l,last:u}){return _({actor:a,last:u},{actor:"id",last:"digest"}),g({claimId:s,event:"writer.reclaimed",subject:Fe(i,l),actor:a},c`${Qe} = 'writer.moved' AND ${Ye(u)}`,y=>[De("active",y)],qe("paused"))}};async function di(s){_({claimId:s},{claimId:"uuid"});try{let a=await h(c`SELECT event, subject FROM audit WHERE claim_id = ${s}`);return a?{kind:"won",claimId:s,event:a.event,subject:a.subject}:{kind:"unknown",claimId:s}}catch{return{kind:"unknown",claimId:s}}}let li={list:s=>E(c`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${s} ORDER BY a.seq`),async verify({pageSize:s=500,count:a=null}={}){_({pageSize:s},{pageSize:"positive"}),a!==null&&_({count:a},{count:"positive"});let i=zi,l=0;for(;;){let u=a===null?s:Math.min(s,a-i.count),y=await E(c`SELECT * FROM audit WHERE seq > ${l} ORDER BY seq LIMIT ${u}`);for(let w of y){let S=await Xi(i,w);if(S.reason)return{ok:!1,seq:w.seq,claimId:w.claim_id,reason:S.reason};i=S,l=w.seq}if(i.count===a)return{ok:!0,...i};if(y.length<u)return a!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...i}}}};return{steps:ci,store:{auth:An((s,a)=>E({sql:s,params:a})," AND expires_at > "+$.sql),tenants:v,principals:M,sites:K,tokens:Y,grants:U,enrollments:ne,policies:se,operations:I,approvals:re,challenges:oi,passkeys:ai,writers:si,audit:li,resolve:di}}}var kt=(e,t)=>Vi(e,t).store;var He=Object.freeze([Ie]),ie=1024,Zi=36e5,Z=(e,t)=>[e,{error:{kind:t}}];async function ke(e){let t=e.body?.getReader(),n=new Uint8Array(ie),r=0;for(;t;){let{done:o,value:d}=await t.read();if(o)break;if(r+d.length>ie)return t.cancel().catch(()=>{}),null;n.set(d,r),r+=d.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,r))}async function Wn(e,t){if(new URL(e.url).search)return Z(400,"invalid_query");let n;try{n=await ke(e)}catch{return Z(400,"invalid_request")}return n===null?Z(413,"too_large"):t.includes(n)?null:Z(400,"invalid_request")}async function Qi(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),r=>r.toString(16).padStart(2,"0")).join("")}async function jn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var Rt=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function qn(e,{tenant:t,site:n,caller:r,request:o}){if(o.headers.get("content-type")!=="application/json")return Z(415,"unsupported_media_type");let d=await Wn(o,He);if(d)return d;let p=o.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(p))return Z(400,"invalid_idempotency_key");let f=await e.enrollments.get(t,n),A=await e.policies.get(t,n),E=await jn(e,e.operations.submit({claimId:J(),tenant:t,site:n,key:p,request:He[0],action:N.testChange,requesterDigest:r.digest,ttl:Zi,changeId:await Qi(r.principal,p),enrollmentRevision:f?.revision??1,policyRevision:A?.revision??1}));if(E.kind==="won")return[201,{operationId:E.claimId,state:"queued"}];if(E.kind==="existing")return[200,{operationId:E.operation.id,state:E.operation.state}];if(E.kind==="limited")return[...Z(429,"limited"),{"retry-after":String(Math.ceil(E.retryAfter/1e3))}];let h={conflict:409,refused:409,unsupported:409}[E.kind];return h?Z(h,E.kind):Z(503,"store_unavailable")}async function Fn(e,{tenant:t,site:n,id:r,caller:o,request:d}){let p=await Wn(d,[""]);if(p)return p;let f=await e.operations.get(t,n,r);if(!Rt(f,o))return Z(404,"not_found");let A=[200,{operationId:r,state:"cancelled"}];if(f.state==="cancelled")return A;let{kind:E}=await jn(e,e.operations.cancel({claimId:J(),tenant:t,site:n,operationId:r,requesterDigest:o.digest}));return E==="won"?A:E==="refused"?Z(409,"refused"):Z(503,"store_unavailable")}var eo=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,to={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},vt=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function Gn(e){let t=eo.exec(new URL(e.url).pathname);if(!(!t||e.method!==to[t[2]]))return{tenant:t[1],name:t[2]}}var Un=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],$t=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],z=(e,t)=>[e,{error:{kind:t}}],Jn=(e,t)=>{let n=e.filter(r=>r.action===t);return{tenantWide:n.some(r=>r.site===null),sites:[...new Set(n.map(r=>r.site).filter(r=>r!==null))].sort()}};function no(e,t,{auth:n,siteStatus:r,writeStore:o,preflight:d,siteAdd:p,versions:f}){let A={[N.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!r,"site"]],[N.preflight]:[["site.add.preflight",!!d?.available(t),"tenant"]],[N.operationsRead]:[["operations.read",!0,"site"]],[N.testChange]:[["operations.test_change",!!o,"site"]],[N.siteAdd]:[["site.add",!!p?.available(t),"tenant"]],[N.siteAddApprove]:[["site.add.approve",!!p?.available(t),"tenant"]]},E=[];for(let h of[...new Set(e.map(b=>b.action))].sort()){let b=Jn(e,h);for(let[g,m,T]of A[h]??[[h,!1]]){let v=m?T==="tenant"&&!b.tenantWide?"tenant_grant_needed":T==="site"&&!b.sites.length?"site_grant_needed":void 0:"not_served";E.push({capability:g,action:h,...b,support:v?"unavailable":"available",...v&&{reason:v}})}}return{capabilities:E,...f&&{versions:f}}}async function ro(e,t,n){if(new URL(e.url).search)return z(400,"invalid_query");if(!n?.available(t))return z(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return z(415,"unsupported_media_type");let r,o;try{r=await ke(e)}catch{return z(400,"invalid_input")}if(r===null)return[413,{error:{kind:"too_large",limit:ie}}];if(!vt.test(r))return z(400,"invalid_input");try{o=JSON.parse(r)}catch{return z(400,"invalid_input")}let d=await n.run(t,{name:o.name},{signal:e.signal});return d.kind==="preflight"?[200,{kind:"preflight",...d.result}]:d.kind==="invalid_input"?z(400,"invalid_input"):d.kind==="limited"?z(429,"limited"):z(503,d.kind==="busy"?"busy":"unavailable")}async function Kn(e,t,n){let{auth:r,preflight:o,ready:d}=n,{tenant:p,name:f}=e;try{await d()}catch{return z(503,"store_unavailable")}if(f==="preflights/site-add"){let h=await pe(r,Un(t),{tenant:p,site:null,action:N.preflight});if(!h.allowed)return $t(h);try{return await ro(t,p,o)}catch{return z(503,"unavailable")}}let A=await Ge(r,Un(t),p);if(!A.allowed)return $t(A);let E=Jn(A.grants,N.siteRead);if(f==="sites"&&!E.tenantWide&&!E.sites.length)return $t({kind:"forbidden"});if(new URL(t.url).search||t.body)return z(400,"invalid_query");if(f==="capabilities")return[200,no(A.grants,p,n)];if(typeof r.sites!="function")return z(501,"capability_unavailable");try{return[200,{sites:(await r.sites(p)).filter(({id:b})=>E.tenantWide||E.sites.includes(b)).map(({id:b,state:g})=>({siteId:b,state:g}))}]}catch{return z(503,"store_unavailable")}}var Ee={type:"string"},Pn=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),Bn=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),zn={403:{description:"Refused"},503:{description:"Store unavailable"}},Xn={name:"tenant",in:"path",required:!0,schema:Ee};function Yn(e){let t="/api/v1/tenants/{tenant}/",n={type:"object",additionalProperties:!1,required:["cli"],properties:{cli:Ee,nodejs:Ee},description:"The pinned CLI version and the Node version. Only a host that runs the CLI gives them"},r=(d,p)=>({get:{operationId:d,parameters:[Xn],security:[{bearer:[]}],responses:{200:Bn("Success",p),400:{description:"Unexpected query or request body"},...zn}}}),o={[t+"capabilities"]:r("listCapabilities",{type:"object",additionalProperties:!1,required:["capabilities"],properties:{versions:n,capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:Ee,action:Ee,tenantWide:{type:"boolean"},sites:{type:"array",items:Ee},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}}}),[t+"sites"]:r("listSites",Pn({sites:{type:"array",items:Pn({siteId:Ee,state:{enum:["pending","active"],description:"pending: an add holds this name, and the site is not ready"}})}}))};return e&&(o[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[Xn],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:Bn("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...zn,413:{description:"Body above "+ie+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),o}var io=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/site-adds(?:\/([a-zA-Z0-9_-]+)(?:\/(approve|cancel))?)?$/,oo=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,ao=/^\s*\{\s*"digest"\s*:\s*"[0-9a-f]{64}"\s*\}\s*$/,nr=/^[A-Za-z0-9_-]{1,128}$/,It="from_operator";function rr(e){let t=io.exec(new URL(e.url).pathname);if(!t)return;let[,n,r,o]=t,d=r===void 0?"submit":o??"lookup";return e.method===(d==="lookup"?"GET":"POST")?{tenant:n,id:r,name:d}:void 0}var so=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],q=(e,t)=>[e,{error:{kind:t}}],Lt=()=>q(503,"store_unavailable"),$e=()=>q(404,"not_found");async function co(e,t,n){let{tenant:r,name:o}=e,d=so(t);if(o==="submit"||o==="approve"){let f=o==="submit"?N.siteAdd:N.siteAddApprove,A=await pe(n,d,{tenant:r,site:null,action:f});return A.allowed?{digest:A.digest,holds:!0}:A.kind==="store_unavailable"?{reply:Lt()}:{reply:o==="submit"?q(403,"forbidden"):$e()}}let p=await Ge(n,d,r);return p.allowed?{digest:p.digest,holds:p.grants.some(f=>f.site===null&&(f.action===N.siteAdd||f.action===N.siteAddApprove))}:{reply:p.kind==="store_unavailable"?Lt():$e()}}async function Vn(e,t){if(e.headers.get("content-type")!=="application/json")return{reply:q(415,"unsupported_media_type")};let n;try{n=await ke(e)}catch{return{reply:q(400,"invalid_input")}}if(n===null)return{reply:[413,{error:{kind:"too_large",limit:ie}}]};if(!t.test(n))return{reply:q(400,"invalid_input")};try{return{body:JSON.parse(n)}}catch{return{reply:q(400,"invalid_input")}}}function Dt(e){return e==="invalid_input"?q(400,"invalid_input"):e==="not_found"?$e():["refused","conflict","unsupported"].includes(e)?q(409,e==="conflict"?"conflict":"refused"):q(503,e==="busy"||e==="unknown"?e:"unavailable")}var lo={async submit({tenant:e},t,n,r){if(!n.available(e))return q(501,"capability_unavailable");let{body:o,reply:d}=await Vn(t,vt);if(d)return d;let p=t.headers.get("idempotency-key")??"";if(!nr.test(p))return q(400,"invalid_idempotency_key");let f=await n.submit(r,e,o.name,p);return f.kind==="limited"?[429,{error:{kind:"limited"}},{"retry-after":String(Math.ceil(f.retryAfter/1e3))}]:f.kind!=="submitted"&&f.kind!=="existing"?Dt(f.kind):[f.kind==="submitted"?201:200,{kind:f.kind,operationId:f.operationId,state:f.state,digest:f.digest}]},async approve({tenant:e,id:t},n,r,o){if(!r.available(e))return q(501,"capability_unavailable");if(!oo.test(t))return $e();let{body:d,reply:p}=await Vn(n,ao);if(p)return p;let f=await r.approve(o,e,t,d.digest);return f.kind!=="started"?Dt(f.kind):[202,{kind:"started",operationId:f.operationId,credentials:It}]},async lookup({tenant:e,id:t},n,r,o){let d=await r.lookup(o,e,t);if(d.kind!=="add")return $e();let{operationId:p,site:f,state:A,steps:E,created:h,updated:b,expiresAt:g}=d;return[200,{kind:"add",operationId:p,site:f,state:A,digest:d.digest,steps:E,created:h,updated:b,expiresAt:g,credentials:It}]},async cancel({tenant:e,id:t},n,r,o){let d;try{d=await ke(n)}catch{return q(400,"invalid_input")}if(d!=="")return q(400,"invalid_input");let p=await r.cancel(o,e,t);return p.kind==="cancelled"?[200,{operationId:p.operationId,state:"cancelled"}]:Dt(p.kind)}};async function ir(e,t,{auth:n,siteAdd:r,ready:o}){try{await o()}catch{return Lt()}let d=await co(e,t,n);if(d.reply)return d.reply;if(new URL(t.url).search)return q(400,"invalid_query");if(!r)return d.holds?q(501,"capability_unavailable"):$e();try{return await lo[e.name](e,t,r,d.digest)}catch{return q(503,e.name==="lookup"?"unavailable":"unknown")}}var me={type:"string"},Ot={type:"string",pattern:"^[0-9a-f]{64}$"},Re=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),We=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),Zn=e=>({name:e,in:"path",required:!0,schema:me}),Qn=e=>({required:!0,content:{"application/json":{schema:e}}}),tt={400:{description:"Unexpected query or input"},501:{description:"This service cannot run an add"},503:{description:"Service or store unavailable, busy, or the result is not known. After unknown, look up the operation or send the same key again"}},xt={description:"No such operation, no grant for it, or another tenant. One reply for all"},er={413:{description:"Body above "+ie+" bytes"},415:{description:"Content type is not application/json"}},tr={const:It,description:"The operator gives the site URL and the credentials"};function or(){let e="/api/v1/tenants/{tenant}/site-adds",t=(o,d,p,f)=>({operationId:o,parameters:[Zn("tenant"),...d],security:[{bearer:[]}],responses:p,...f}),n=Zn("operationId"),r=o=>Re({kind:{const:o},operationId:me,state:me,digest:Ot});return{[e]:{post:t("submitSiteAdd",[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:nr.source}}],{201:We("Queued. Another person must approve it",r("submitted")),200:We("The operation of an earlier request with this key",r("existing")),...tt,403:{description:"Refused"},...er,409:{description:"The name is taken or not allowed, or another request has this key"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}},{requestBody:Qn(Re({name:{type:"string",pattern:"^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$"}}))})},[e+"/{operationId}"]:{get:t("getSiteAdd",[n],{200:We("The state of the add",Re({kind:{const:"add"},operationId:me,site:me,state:{enum:["queued","running","completed","refused","failed","partial","unknown","cancelled","expired"]},digest:Ot,steps:{type:"array",items:{enum:Je},description:"What the run can have made at the provider"},created:{type:"integer"},updated:{type:"integer"},expiresAt:{type:["integer","null"]},credentials:tr})),...tt,404:xt})},[e+"/{operationId}/approve"]:{post:t("approveSiteAdd",[n],{202:We("The run started. Look up its state",Re({kind:{const:"started"},operationId:me,credentials:tr})),...tt,404:xt,...er,409:{description:"Refused: the requester, a wrong digest, or not queued"}},{summary:"A second person approves the change with this digest",requestBody:Qn(Re({digest:Ot}))})},[e+"/{operationId}/cancel"]:{post:t("cancelSiteAdd",[n],{200:We("Cancelled. Nothing was started",Re({operationId:me,state:{const:"cancelled"}})),...tt,404:xt,409:{description:"Refused: not queued, or not the requester. No signal goes to a run"}},{summary:"The requester stops a queued add. The body is empty"})}}}var ar=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,sr=String.raw`export const TEXT_LIMIT = 200;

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
`,cr=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,dr=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var lr="([A-Za-z0-9_-]{1,256})";var ur=new RegExp("^/passkeys/register/"+lr+"/"+lr+"$");async function pr(e,{tenant:t,site:n,operationId:r}){try{let o=await e.operations.get(t,n,r);if(o?.required_action!==N.testChange)return{kind:"refused"};if(o.state==="completed")return{kind:"completed"};if(o.state!=="running")return{kind:"refused"};let{kind:d}=await e.operations.completeTest({claimId:J(),tenant:t,site:n,operationId:r,runClaimId:o.run_claim});return d==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,r)).state==="completed"?"completed":d}}catch{return{kind:"unavailable"}}}var ue=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},R=(e,t)=>{if(!e)throw new ue(t)};function ye(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function ge(e){R(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return R(ye(t)===e,"malformed"),t}var hr=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),Mt=(e,t)=>e.length===t.length&&e.every((n,r)=>n===t[r]);function nt(e,t,n){R(n<8&&t<e.length,"malformed");let r=e[t]>>5,o=e[t]&31,d=t+1,p=o;if(r===7)return R(o>=20&&o<=22,"malformed"),[[!1,!0,null][o-20],d];if(o>=24){R(o<=26,"malformed");let E=1<<o-24;R(d+E<=e.length,"malformed"),p=0;for(let h of e.subarray(d,d+E))p=p*256+h;R(p>=[24,256,65536][o-24],"malformed"),d+=E}if(r===0)return[p,d];if(r===1)return[-1-p,d];if(r===2||r===3){R(p<=e.length-d,"malformed");let E=e.subarray(d,d+p);return[r===2?E:mr(E),d+p]}R(r!==6,"malformed");let f=()=>{let[E,h]=nt(e,d,n+1);return d=h,E};if(r===4){let E=[];for(let h=0;h<p;h++)E.push(f());return[E,d]}let A=new Map;for(let E=0;E<p;E++){let h=f();R(["string","number"].includes(typeof h)&&!A.has(h),"malformed"),A.set(h,f())}return[A,d]}function Er(e){let[t,n]=nt(e,0,0);return R(n===e.length,"malformed"),t}function mr(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new ue("malformed")}}function gr(e,{type:t,challenge:n,origin:r}){let o=mr(e),d;try{d=JSON.parse(o)}catch{throw new ue("malformed")}R(d!==null&&typeof d=="object"&&!Array.isArray(d)&&JSON.stringify(d)===o.replaceAll("\\/","/"),"malformed"),R(d.type===t,"type"),R(typeof n=="string"&&n.length>0&&d.challenge===n,"challenge"),R(typeof r=="string"&&d.origin===r,"origin"),R((d.crossOrigin===void 0||d.crossOrigin===!1)&&d.topOrigin===void 0,"cross_origin")}async function yr(e,t,n){R(e.length>=37,"malformed"),R(typeof t=="string"&&t.length>0&&Mt(e.subarray(0,32),await hr(new TextEncoder().encode(t))),"rp_id");let r=e[32];R(r&1,"user_presence"),R(r&4,"user_verification");let o=!!(r&8),d=!!(r&16);R(o||!d,"backup_flags");let p=new DataView(e.buffer,e.byteOffset).getUint32(33);R(!!(r&64)===n,"malformed");let f={signCount:p,backupEligible:o,backupState:d},A=37;if(n){R(e.length>=55,"malformed");let E=e[53]*256+e[54];A=55+E,R(E>=1&&E<=1023&&A<e.length,"credential_id"),f.credentialId=e.subarray(55,A);let[,h]=nt(e,A,0);f.publicKey=e.subarray(A,h),A=h}if(r&128){let[E,h]=nt(e,A,0);R(E instanceof Map,"malformed"),A=h}return R(A===e.length,"malformed"),f}var Ct=2n**256n-2n**224n+2n**192n+2n**96n-1n,uo=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,fr=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function po(e,t){return e<Ct&&t<Ct&&(t*t-e*e*e+3n*e-uo)%Ct===0n}async function Ar(e){let t=Er(e);R(t instanceof Map,"public_key");let n=(A,E)=>{let h=t.get(A);return R(h instanceof Uint8Array&&(E===void 0||h.length===E),"public_key"),h},r=t.get(3);R(r===-7||r===-257,"algorithm");let o,d,p,f;if(r===-7){R(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let A=n(-2,32),E=n(-3,32);R(po(fr(A),fr(E)),"public_key"),o="raw",d=Uint8Array.from([4,...A,...E]),p={name:"ECDSA",namedCurve:"P-256"}}else{let A=n(-1),E=n(-2);f=A.length,R(t.size===4&&t.get(1)===3&&A.length>=256&&A.length<=512&&A[0]>=(A.length===256?128:1)&&A.at(-1)%2===1&&Mt(E,[1,0,1]),"public_key"),o="jwk",d={kty:"RSA",n:ye(A),e:ye(E)},p={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:r,signatureLength:f,key:await crypto.subtle.importKey(o,d,p,!1,["verify"])}}catch{throw new ue("public_key")}}function fo(e){let t=new Uint8Array(64);R(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let r of[32,64]){let o=e[n+1],d=e.subarray(n+2,n+2+o);R(e[n]===2&&o>=1&&o<=33&&d.length===o,"signature");let p=d[0]===0;R(d[0]<128&&(p?o>1&&d[1]>=128:o<=32),"signature");let f=p?d.subarray(1):d;t.set(f,r-f.length),n+=2+o}return R(n===e.length,"signature"),t}async function ho(e,t,n){let{algorithm:r,signatureLength:o,key:d}=await Ar(e),p;r===-7?p=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},d,fo(t),n):(R(t.length===o,"signature"),p=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",d,t,n)),R(p===!0,"signature")}async function br({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:r,origin:o,rpId:d}){gr(ge(t),{type:"webauthn.create",challenge:r,origin:o});let p=Er(ge(n));R(p instanceof Map&&p.size===3&&typeof p.get("fmt")=="string"&&p.get("attStmt")instanceof Map&&p.get("authData")instanceof Uint8Array,"malformed");let f=await yr(p.get("authData"),d,!0);return R(Mt(f.credentialId,ge(e)),"credential_id"),await Ar(f.publicKey),{credentialId:e,publicKey:ye(f.publicKey),signCount:f.signCount,backupEligible:f.backupEligible,backupState:f.backupState}}async function wr({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:r,challenge:o,origin:d,rpId:p,passkey:f}){R(typeof f?.credentialId=="string"&&e===f.credentialId,"credential_id");let A=ge(t),E=ge(n);gr(A,{type:"webauthn.get",challenge:o,origin:d});let{signCount:h,backupEligible:b,backupState:g}=await yr(E,p,!1);R(b===f.backupEligible,"backup_flags");let m=new Uint8Array(E.length+32);return m.set(E),m.set(await hr(A),E.length),await ho(ge(f.publicKey),ge(r),m),R(h>f.signCount||h===0&&f.signCount===0,"counter"),{signCount:h,backupState:g}}var Eo=Object.freeze(["register","confirm","refuse"]),mo=Eo.slice(1),Ht=()=>ye(crypto.getRandomValues(new Uint8Array(32))),Sr=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),Ae=async e=>Array.from(await Sr(e),t=>t.toString(16).padStart(2,"0")).join(""),rt=/^[A-Za-z0-9_-]{43}$/,Nr=/^[A-Za-z0-9_-]{1,256}$/,go=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Wt(e,t,...n){return ye(await Sr(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function yo(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var at=class extends Error{},X=(e,t)=>{if(!e)throw new at(t)},it=e=>async t=>{try{return await e(t)}catch(n){return n instanceof at?{kind:"refused",reason:n.message}:n instanceof ue?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function _r({store:e,origin:t,rpId:n,accepts:r=[N.testChange]}){let o=new URL(t);if(o.origin!==t||o.hostname!==n||o.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function d(h){let b=await h;return b.kind==="unknown"&&(b=await e.resolve(b.claimId)),b.kind}async function p(h,b,g,m){let T=await d(h);if(T==="won")return null;if(T!=="refused")return{kind:T};let v=await e.challenges.retryAfter(b,g,m);return X(v!==null,"store"),{kind:"limited",retryAfter:v}}async function f(h,b){X(Nr.test(h)&&Nr.test(b),"input");let g=await e.enrollments.get(h,b);return X(g?.state==="active","enrollment"),X(yo(g.admin_origin,n),"admin_host"),g}async function A(h,b,g,m){X(mo.includes(m),"purpose"),X(go.test(g),"input");let T=await e.operations.get(h,b,g);return X(T&&r.includes(T.required_action),"operation"),T}let E=(h,b,g)=>Wt(h,b,g.tenant,g.site,g.id,g.digest,g.enrollment_revision,g.policy_revision);return Object.freeze({origin:t,beginRegistration:it(async({tenant:h,site:b,link:g})=>{X(rt.test(g),"input");let m=await f(h,b),T=Ht(),v=await Ae(g),H=await Wt(T,"register",h,b,v),M=await p(e.challenges.issue({claimId:J(),actor:"passkey-page",tenant:h,site:b,purpose:"register",digest:await Ae(H),linkDigest:v,ttl:V.challenge}),h,b,{linkDigest:v});return M||{kind:"ok",nonce:T,adminOrigin:m.admin_origin,options:{challenge:H,rp:{id:n,name:"Pagefeather management at "+o.host},user:{id:Ht(),name:b,displayName:b},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:V.challenge}}}),finishRegistration:it(async({tenant:h,site:b,link:g,nonce:m,credentialId:T,clientDataJSON:v,attestationObject:H})=>{X(rt.test(g)&&rt.test(m),"input"),await f(h,b);let M=await Ae(g),K=await Wt(m,"register",h,b,M),Y=await br({credentialId:T,clientDataJSON:v,attestationObject:H,challenge:K,origin:t,rpId:n}),G=J(),U=await d(e.passkeys.register({claimId:G,tenant:h,site:b,linkDigest:M,challengeDigest:await Ae(K),...Y,ttl:V.registration}));return X(U!=="refused","store"),U!=="won"?{kind:U}:{kind:"ok",pendingId:G,shortCode:await Tt(Y.publicKey)}}),beginDecision:it(async({tenant:h,site:b,operationId:g,purpose:m})=>{let T=await f(h,b),v=await A(h,b,g,m),H=await e.policies.get(h,b),M=Ht(),K=await E(M,m,v),Y=await p(e.challenges.issue({claimId:J(),actor:"passkey-page",tenant:h,site:b,purpose:m,digest:await Ae(K),operationId:g,ttl:V.challenge}),h,b,{operationId:g});return Y||{kind:"ok",nonce:M,options:{challenge:K,rpId:n,allowCredentials:[],userVerification:"required",timeout:V.challenge},change:{operationId:g,changeId:v.change_id,action:v.required_action,request:JSON.parse(v.request),digest:v.digest,created:v.created,expiresAt:v.expires_at,adminOrigin:T.admin_origin,onePersonConfirms:H?.self_confirm===1}}}),finishDecision:it(async({tenant:h,site:b,operationId:g,purpose:m,nonce:T,credentialId:v,clientDataJSON:H,authenticatorData:M,signature:K})=>{X(rt.test(T),"input");let Y=await f(h,b),G=await A(h,b,g,m),U=await e.passkeys.get(h,b,v);X(U?.enabled===1,"passkey");let ne=await E(T,m,G),se=m==="confirm"&&G.required_action===N.testChange&&["running","completed"].includes(G.state),{signCount:ce,backupState:de}=await wr({credentialId:v,clientDataJSON:H,authenticatorData:M,signature:K,challenge:ne,origin:t,rpId:n,passkey:{credentialId:U.credential_id,publicKey:U.public_key,signCount:se?0:U.sign_count,backupEligible:U.backup_eligible===1}});if(se)X(await e.challenges.startedWith({tenant:h,site:b,operationId:g,challengeDigest:await Ae(ne),credentialId:v}),"store");else{m==="confirm"&&await e.operations.completeLeftTest({tenant:h,site:b});let I=await d(e.challenges[m]({claimId:J(),tenant:h,site:b,operationId:g,challengeDigest:await Ae(ne),credentialId:v,signCount:ce,backupState:de}));if(X(I!=="refused","store"),I!=="won")return{kind:I}}let P="refused";return m==="confirm"&&(P=(await pr(e,{tenant:h,site:b,operationId:g})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:g,changeId:G.change_id,state:P,final:P!=="running",adminOrigin:Y.admin_origin}})})}var Ao={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Tr=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ae=(e,t)=>Tr(Ao[e],{error:{kind:e,retryAfter:t}}),kr=()=>ae("unavailable"),bo=16384;async function wo(e){let t=e.body?.getReader(),n=[],r=0;for(;t;){let{done:p,value:f}=await t.read();if(p)break;if(r+=f.length,r>bo)return t.cancel().catch(()=>{}),null;n.push(f)}let o=new Uint8Array(r),d=0;for(let p of n)o.set(p,d),d+=p.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(o)}var ot=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(r,{flow:o,params:{tenant:d,site:p}}){if(r.method!=="POST")return ae("method_not_allowed");if(r.headers.has("authorization")||new URL(r.url).search)return ae("invalid_request");if(r.headers.get("sec-fetch-site")!=="same-origin"||r.headers.get("origin")!==o.origin)return ae("wrong_origin");if(r.headers.get("content-type")!=="application/json")return ae("unsupported_media_type");let f;try{let b=await wo(r);if(b===null)return ae("too_large");if(f=JSON.parse(b),JSON.stringify(f)!==b||Object.keys(f).sort().join()!==[...n].sort().join()||!Object.values(f).every(g=>typeof g=="string"))return ae("invalid_request")}catch{return ae("invalid_request")}let A=await o[t]({...f,tenant:d,site:p});if(A.kind!=="ok")return ae(A.kind,A.retryAfter);let{kind:E,...h}=A;return Tr(200,h)}}),Rr=Object.freeze([ot("registration/begin","beginRegistration",["link"]),ot("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),ot("decision/begin","beginDecision",["operationId","purpose"]),ot("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var No=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),jt="text/javascript; charset=utf-8",So=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",ar]],["/assets/pages/ui.js",[jt,sr]],["/assets/pages/register.js",[jt,cr]],["/assets/pages/confirm.js",[jt,dr]]]),_o={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},be=e=>String(e).replace(/[&<>"']/g,t=>_o[t]);function vr({title:e,module:t,data:n,main:r}){let o=Object.entries(n).map(([d,p])=>" data-"+d+'="'+be(p)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${be(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${be(t)}"><\/script>
</head>
<body>
<main${o.join("")}>
<h1>${be(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${r}
</main>
</body>
</html>
`}var Dr=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",Or=(e,t)=>`<dt>Tenant</dt><dd class="stored">${be(e)}</dd>
<dt>Site</dt><dd class="stored">${be(t)}</dd>`,To=(e,t,n)=>vr({title:"Register a passkey",module:"register.js",data:{api:Dr(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${be(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${Or(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),ko=(e,t,n)=>vr({title:"Confirm a change",module:"confirm.js",data:{api:Dr(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${Or(e,t)}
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
</section>`}),st="([A-Za-z0-9_-]{1,256})",Ro="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",$o=new RegExp("^/changes/"+st+"/"+st+"/"+Ro+"$"),vo=Rr.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",st).replace("{site}",st)+"$")})),xr=(e,t)=>new Response(t,{headers:{...No,"content-type":e}}),$r=e=>xr("text/html; charset=utf-8",e);function Ir({flow:e,ready:t=async()=>{}}){return async n=>{let r=new URL(n.url).pathname;for(let{route:p,pattern:f}of vo){let A=f.exec(r);if(A){try{await t()}catch{return kr()}return await p.handle(n,{flow:e,params:{tenant:A[1],site:A[2]}})}}if(n.method!=="GET")return null;let o=So.get(r);if(o)return xr(...o);let d=ur.exec(r);return d?$r(To(e,d[1],d[2])):(d=$o.exec(r),d?$r(ko(d[1],d[2],d[3])):null)}}var Mr=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead,operationId:"getOperation"}],Do={operationId:{type:"string"},state:{type:"string"}},Lr={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+ie+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},qt=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Do}}}}),Oo=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+He.join(" or "),enum:He.map(e=>JSON.parse(e))}}}},responses:{...Lr,200:qt("The operation of an earlier request with this key"),201:qt("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Lr,200:qt("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function xo({writes:e=!1,preflight:t,adds:n=!1}={}){let r={};for(let o of Mr){let d=[...o.path.matchAll(/\{(\w+)\}/g)].map(p=>({name:p[1],in:"path",required:!0,schema:{type:"string"}}));o.path.endsWith("/operations")&&d.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),r[o.path]={[o.method.toLowerCase()]:{operationId:o.operationId,parameters:d,security:o.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}r["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(r,Yn(t),n?or():{});for(let{path:o,parameters:d,...p}of e?Oo:[]){let f=[...o.matchAll(/\{(\w+)\}/g)].map(A=>({name:A[1],in:"path",required:!0,schema:{type:"string"}}));r[o]={...r[o],post:{parameters:[...f,...d],security:[{bearer:[]}],...p}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:r}}function Cr(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?Le(JSON.parse(e.result)):null),n}function C(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function Hr({auth:e,operations:t,siteStatus:n,preflight:r,writeStore:o,siteAdd:d,versions:p,origin:f,ready:A=async()=>{}}){let E=o&&f?.rpId?Ir({flow:_r({store:o,origin:f.origin,rpId:f.rpId}),ready:A}):void 0,h=async(m,T,v,H)=>{let M=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(m.headers.get("authorization")??"")?.[1];return pe(e,M,{tenant:T,site:v,action:H})},b=async(...m)=>{try{await A()}catch{return{allowed:!1,kind:"store_unavailable"}}return h(...m)},g=({kind:m})=>C({unauthenticated:401,forbidden:403,store_unavailable:503}[m]??503,{error:{kind:m}});return async m=>{let T=await E?.(m);if(T)return T;let v=new URL(m.url).pathname;if(m.method==="GET"&&v==="/api/v1/health")return C(200,{version:"1",status:"ok"});if(m.method==="GET"&&v==="/api/v1/openapi.json")return C(200,xo({writes:!!o,preflight:r?.schema,adds:!!d?.live}));let H=Gn(m);if(H)return C(...await Kn(H,m,{auth:e,siteStatus:n,writeStore:o,preflight:r,siteAdd:d,versions:p,ready:A}));let M=rr(m);if(M)return C(...await ir(M,m,{auth:e,siteAdd:d,ready:A}));let K=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(v);if(m.method==="GET"&&K){let[,P,I]=K,re=Mr.find(oe=>oe.path.endsWith("/status")),O=await b(m,P,I,re.action);if(!O.allowed)return g(O);if(new URL(m.url).search||m.body)return C(400,{error:{kind:"invalid_query"}});if(!n)return C(503,{error:{kind:"unavailable"}});try{let oe=await n(P,I,{signal:m.signal,principal:O.principal,digest:O.digest});return oe.kind==="not_found"?C(404,{error:{kind:"not_found"}}):oe.kind!=="status"?C(503,{error:{kind:oe.kind}}):C(200,oe)}catch{return C(503,{error:{kind:"unavailable"}})}}let Y=o&&m.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(v);if(Y){let[,P,I,re]=Y,O=await b(m,P,I,N.testChange);if(!O.allowed)return g(O);try{return C(...await(re?Fn:qn)(o,{tenant:P,site:I,id:re,caller:O,request:m}))}catch{return C(503,{error:{kind:"store_unavailable"}})}}let G=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(v);if(m.method!=="GET"||!G)return C(404,{error:{kind:"not_found"}});let[,U,ne,se]=G,ce=await b(m,U,ne,N.operationsRead),de=o&&se&&ce.kind==="forbidden"?await h(m,U,ne,N.testChange):ce;if(!de.allowed)return g(de);try{if(se){let O=await t.get(U,ne,se);return O&&(ce.allowed||Rt(O,de))?C(200,Cr(O,!0)):C(404,{error:{kind:"not_found"}})}let P=new URL(m.url).searchParams,I=P.get("limit");if([...P.keys()].some(O=>!["limit","cursor"].includes(O))||I!==null&&!/^[0-9]{1,3}$/.test(I))return C(400,{error:{kind:"invalid_query"}});let re;try{re=await t.historyPage(U,ne,{limit:I===null?50:Number(I),cursor:P.get("cursor")})}catch(O){if(["Invalid limit","Invalid cursor"].includes(O.message))return C(400,{error:{kind:"invalid_query"}});throw O}return C(200,{operations:re.operations.map(O=>Cr(O)),nextCursor:re.nextCursor})}catch{return C(503,{error:{kind:"store_unavailable"}})}}}function Io(){let e=new Map,t=0;return{take(n){let r=e.get(n)??0;if(t>=4||r>=2)return null;t++,e.set(n,r+1);let o=!1;return()=>{o||(o=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function Wr(e,{share:t=!0,pool:n=Io()}={}){let r=new Map;return async(o,d,{signal:p,principal:f,digest:A}={})=>{let E=JSON.stringify([o,d]);if(p?.aborted)return{kind:"unknown"};let h=r.get(E);if(!h){let m=n.take(o);if(!m)return{kind:"busy"};h=Object.assign(new Set,{release:m}),r.set(E,h)}if(h.size>=32||[...h].some(m=>m.controller.signal.aborted))return{kind:"busy"};let b=t?h.values().next().value:void 0;if(!b){let m=new AbortController,T=Promise.resolve().then(()=>e(o,d,{signal:m.signal,principal:f,digest:A})).finally(()=>{h.delete(b),h.size===0&&(r.delete(E),h.release())});b={controller:m,promise:T,callers:0},h.add(b)}b.callers++;let g;try{if(!p)return await b.promise;let m=new Promise(T=>{g=()=>T({kind:"unknown"}),p.addEventListener("abort",g,{once:!0}),p.aborted&&g()});return await Promise.race([b.promise,m])}finally{g&&p.removeEventListener("abort",g),b.callers--,b.callers===0&&p?.aborted&&b.controller.abort()}}}var Lo=["completed","failed","refused","partial"],Co=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function jr(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Lo[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Co.includes(n.error?.kind)))return{kind:"unknown"};let r={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(r.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:r}}var Mo=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function qr({auth:e,operations:t,executor:n,revision:r,writeStore:o,origin:d,ready:p}={}){let f=Mo(r)&&typeof n?.status=="function"?Wr(async(E,h,{signal:b,principal:g,digest:m})=>{let T=await n.status({tenant:E,site:h,principal:g,digest:m,command:"site status",revision:r},{signal:b});return jr(T,h)},{share:!1}):void 0;return Hr({auth:e,operations:t,siteStatus:f&&((E,h,b)=>f(E,h,{...b,signal:AbortSignal.any([b.signal,AbortSignal.timeout(12e3)])})),writeStore:o,origin:d,ready:p})}var Ho="private, no-store, no-cache, max-age=0",Wo={"cache-control":Ho,"cdn-cache-control":"no-store","surrogate-control":"no-store"},jo={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},qo="max-age=31536000",ct="PF_MANAGEMENT_WRITES",Ft="test-change",je=e=>e===Ft,Fr=(e,t)=>!e||je(t)?e:wn(e),Fo=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function dt(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Fo.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function Ur(e,t=!1){let n=new Headers(e.headers);for(let[r,o]of Object.entries(Wo))n.set(r,o);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",qo);for(let[r,o]of Object.entries(jo))n.has(r)||n.set(r,o);return new Response(e.body,{status:e.status,headers:n})}function ve(e,t,n){return Ur(Response.json({error:{kind:t}},{status:e}),n)}function Pr({origin:e,handler:t,accepts:n=()=>!0}){let r=e?.origin.startsWith("http:");return async o=>{if(!e)return ve(503,"origin_not_configured");let d=null;try{d=new URL(o.url).origin}catch{}if(d!==e.origin||!n(o))return ve(421,"wrong_origin",r);try{return Ur(await t(o),r)}catch{return ve(503,"unavailable",r)}}}function Br(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function zr(e,t){return e&&t?Br(t(e)):{}}var Uo="self-checked";function Xr({ready:e,...t}){return e===Uo?t:Br({...t,ready:e})}var lt="PF_MANAGEMENT_STORE_ID",ut="PF_MANAGEMENT_GENERATION";var Gr=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var Jr=e=>Gr(e)||e.some(t=>/^BUNNY[A-Z0-9_]*KEY$/i.test(t)),Kr="PF_MANAGEMENT_DB_URL",Yr="PF_MANAGEMENT_DB_TOKEN";function Po({origin:e,driver:t,createStore:n,writes:r,environmentNames:o,...d}={}){if(!Array.isArray(o))return()=>Promise.resolve(ve(503,"environment_unreadable"));if(Jr(o))return()=>Promise.resolve(ve(503,"forbidden_credential"));if(d.auth&&(t||n))throw new TypeError("two_stores");let p={...Xr(d),...zr(Fr(t,r),n)},f=dt(e);return Pr({origin:f,handler:qr({...p,origin:f,writeStore:je(r)?p:void 0})})}function Vr(e,t){return e.net.http.serve(Po(t))}var Bo=!0,Qr=e=>Nt(Jo(e),Bo),zo=15e3,pt=e=>({type:"ok",step:e}),Xo=e=>e===null?{type:"null"}:typeof e=="string"?{type:"text",value:e}:{type:"integer",value:String(e)};function Go(e){if(e?.type==="null")return null;if(e?.type==="text"&&typeof e.value=="string")return e.value;let t=e?.type==="integer"?Number(e.value):NaN;if(!Number.isSafeInteger(t))throw new Error("Invalid SQL value");return t}function Zr(e){if(!Array.isArray(e?.cols)||!Array.isArray(e.rows)||!Number.isSafeInteger(e.affected_row_count))throw new Error("Invalid SQL result");return{rows:e.rows.map(t=>Object.fromEntries(e.cols.map((n,r)=>[n.name,Go(t[r])]))),changes:e.cols.length?0:e.affected_row_count}}function Jo({endpoint:e,token:t,fetcher:n=fetch,timeout:r=zo}){let o=new URL(e);if(o.protocol!=="https:"||o.port||o.username||o.password||o.search||o.hash||o.pathname!=="/v2/pipeline"||!/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(o.hostname)||!t)throw new Error("Invalid Bunny database configuration");async function d(p,f,A){let E=[{stmt:{sql:p}}];for(let{sql:H,params:M}of f)E.push({condition:pt(E.length-1),stmt:{sql:H,args:M.map(Xo)}});let h=E.length;E.push({condition:pt(h-1),stmt:{sql:A}}),A==="COMMIT"&&E.push({condition:{type:"and",conds:[pt(0),{type:"not",cond:pt(h)}]},stmt:{sql:"ROLLBACK"}});let b=await n(o,{method:"POST",redirect:"error",signal:AbortSignal.timeout(r),headers:{authorization:"Bearer "+t,"content-type":"application/json"},body:JSON.stringify({baton:null,requests:[{type:"batch",batch:{steps:E}},{type:"close"}]})});if(b.status===401||b.status===403)throw new F("unavailable");if(!b.ok)throw new Error("Database unavailable");let g=await b.json(),m=g.results?.[0]?.type==="ok"&&g.results[0].response?.type==="batch"?g.results[0].response.result:null,{step_results:T,step_errors:v}=m??{};if(T?.length!==E.length||v?.length!==E.length)throw new Error("Invalid SQL result");return{results:T,errors:v,last:h}}return{work:fe.testChange,async atomic(p){if(!Array.isArray(p)||!p.length)throw new F("unavailable");p.forEach(Ke);try{let{results:f,errors:A,last:E}=await d("BEGIN IMMEDIATE",p,"COMMIT");if(f[E])return f.slice(1,E).map(Zr);if(A[E])throw new Error("Commit failed");let h=A.find(Boolean);throw h?new F(Nn("constraint "+h.message),{cause:h}):new Error("Invalid SQL result")}catch(f){throw f instanceof F?f:new F("unknown",{cause:f})}},async read(p){Ke(p);try{let{results:f,last:A}=await d("BEGIN",[p],"ROLLBACK");if(!f[1]||!f[A])throw new Error("Read failed");return{rows:Zr(f[1]).rows,changes:0}}catch(f){throw f instanceof F?f:new F("unavailable",{cause:f})}}}}var Ut=4,Ko="62b99ad30bc97c76d9f10ba4d53c28437aa663be9218e090b0cb388c42c37278",Yo=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Vo=`FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`,Zo=`SELECT type, name, tbl_name, trim(replace(replace(replace(${Yo}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql ${Vo}`;var Qo=`action IN (${En.map(e=>`'${e}'`).join(", ")})
  OR length(CAST(action AS BLOB)) > 64 OR length(CAST(action AS BLOB)) <> length(action)
  OR action NOT GLOB '[a-z]*' OR action GLOB '*[^a-z0-9_.]*'`,vs=`SELECT json_group_array(json_array(tenant, principal, site, action))
  FROM (SELECT tenant, principal, site, action FROM grants WHERE ${Qo} ORDER BY 1, 2, 3, 4)`;async function ea(e){let{rows:t}=await e.read({sql:Zo+" ORDER BY type, name",params:[]});if(!t.length)throw new F("unavailable");let n=t.map(o=>[o.type,o.name,o.tbl_name,o.sql]),r=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(r),o=>o.toString(16).padStart(2,"0")).join("")}async function ei(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function ti(e){if(await ea(e)!==Ko)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+Ut)}async function ta(e){if(await ei(e)!==Ut)throw new Error("unsupported_schema");await ti(e)}async function na(e,{storeId:t,generation:n}){if(!await Hn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function ni({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let r;try{r=kt(n,{storeId:e,generation:Number(t)})}catch{return{}}let o,d,p=async()=>{await(o??=ta(n).catch(h=>{throw o=void 0,h})),await na(n,{storeId:e,generation:Number(t)})},f=()=>d=p().catch(h=>{throw d=void 0,h}),A=()=>d??f(),E=(h,b)=>typeof h[b]!="function"?Object.fromEntries(Object.keys(h[b]).map(g=>[g,E(h[b],g)])):async(...g)=>(await A(),h[b](...g));return{...Object.fromEntries(Object.keys(r).map(h=>[h,E(r,h)])),ready:f}}}function ri(e,{fetcher:t}={}){let n;try{let r=new URL(e(Kr)).hostname.toLowerCase();n=Qr({endpoint:`https://${r}/v2/pipeline`,token:e(Yr),fetcher:t})}catch{}return{driver:n,createStore:ni({storeId:e(lt),generation:e(ut)})}}var ii=null;try{ii=Object.keys(Deno.env.toObject())}catch{}var Pt=e=>{try{return Deno.env.get(e)}catch{return}};Vr(wt,{origin:Pt("PF_MANAGEMENT_ORIGIN"),writes:Pt(ct),environmentNames:ii,...ri(Pt)});
