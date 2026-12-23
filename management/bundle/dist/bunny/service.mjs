var xr=Object.defineProperty;var Ir=(e,t)=>{for(var n in t)xr(e,n,{get:t[n],enumerable:!0})};var nt={};Ir(nt,{net:()=>xt});var Cr=Object.defineProperty,he=(e,t)=>{for(var n in t)Cr(e,n,{get:t[n],enumerable:!0})},xt={};he(xt,{http:()=>Ft,ip:()=>Lt,socketAddr:()=>Ct,tcp:()=>It});var It={};he(It,{bind:()=>tt,isTcpListener:()=>Qe,toString:()=>Fr,unstable_local_addr:()=>jt,unstable_new:()=>et});var Ot=e=>(e=e.toLowerCase(),e.includes("ios")?"iOS":e==="android"?"Android":e==="darwin"?"MacOS":e==="win32"?"Windows":e==="freebsd"?"FreeBSD":e==="openbsd"?"OpenBSD":e==="linux"?"Linux":e?`Other:${e}`:"Unknown"),Ze=()=>{if(typeof Bunny<"u")return{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"bunny",runtime_version:"unknown"};if(typeof Deno<"u"&&Deno.build!=null)return{_tag:"_Platform",version:"0.13.0",name:Ot(Deno.build.os),runtime:"deno",runtime_version:typeof Deno.version=="string"?Deno.version:Deno.version?.deno??"unknown"};let e=globalThis.process;return Object.prototype.toString.call(typeof e<"u"?e:0)==="[object process]"?{_tag:"_Platform",version:"0.13.0",name:Ot(e.platform),runtime:"node",runtime_version:e.version}:{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"unknown",runtime_version:"unknown"}},Ct={};he(Ct,{InvalidAddr:()=>jr,isV4:()=>Wt,v4:()=>oe});var oe={};he(oe,{ip:()=>Mr,port:()=>Lr,tryFromString:()=>Hr});var Lt={};he(Lt,{toString:()=>Mt,tryParseFromString:()=>Ht});function Mt(e){return`${e[0]}.${e[1]}.${e[2]}.${e[3]}`}function Ht(e){let t=e.split(".").map(Number);return t.length!==4||t.some(n=>isNaN(n)||n<0||n>255)?new SyntaxError("Invalid IP address"):[t[0],t[1],t[2],t[3]]}function Lr(e){return e.port}function Mr(e){return e.ip}function Hr(e){let t=e.split(":");if(t.length!==2)return new SyntaxError("Invalid SocketAddrV4 address");let n=Ht(t[0]);if(n instanceof SyntaxError)return n;let r=Number(t[1]);return isNaN(r)||r<0||r>65535?new SyntaxError("Invalid Port"):{_tag:"SocketAddrV4",port:r,ip:n}}function Wt(e){return e._tag==="SocketAddrV4"}var Wr=Symbol("invalidAddr"),jr=class extends Error{_guard=Wr;constructor(e){super(e),this.name="InvalidAddr"}toString(){return`${this.name}: ${this.message}`}};function Qe(e){return e instanceof Object&&e._tag==="TcpListener"}function jt(e){return e.addr}function Fr(e){switch(e.addr._tag){case"SocketAddrV4":return`${oe.ip(e.addr).join(".")}:${oe.port(e.addr)}`;case"NoAddr":return"No addr associated to this listener. You should be running in a controlled environment."}}function et(){switch(Ze().runtime){case"bunny":return{_tag:"TcpListener",addr:{_tag:"NoAddr"}};default:return{_tag:"TcpListener",addr:{_tag:"SocketAddrV4",port:8080,ip:[127,0,0,1]}}}}function tt(e){return{_tag:"TcpListener",addr:e}}var Ft={};he(Ft,{internal_buildPullZoneHandler:()=>qt,serve:()=>Pt,servePullZone:()=>Ur});var qr={get:()=>{}},lo=new Proxy({},qr);function Oe(e){return e instanceof Response}function Dt(e){return e instanceof Request}function qt(e,t,n="node"){let r=async(o,c)=>{let f={status:o.status,statusText:o.statusText,headers:c};if(n==="node"&&c.get("content-type")==="text/html"&&o.body!==null){let m=await o.text();return c.delete("content-encoding"),new Response(m,f)}return new Response(o.body,f)};return async o=>{let c=new URL(o.url),f=new URL(e);c.protocol=f.protocol,c.hostname=f.hostname,c.port=f.port;let m=new Request(c,o);for(let b of t.onClientRequest){let w=await b({request:m});if(Oe(w))return w;Dt(w)&&(m=w)}let g,E=!1;for(let b of t.onOriginRequest){let w=await b({request:m});if(Oe(w)){g=w,E=!0;break}Dt(w)&&(m=w)}g===void 0&&(g=await fetch(m));let u=new Headers;for(let[b,w]of g.headers.entries())u.set(b,w);let h=await r(g,u);if(!E)for(let b of t.onOriginResponse){let w=await b({request:m,response:h});Oe(w)&&(h=w)}for(let b of t.onClientResponse){let w=await b({request:m,response:h});Oe(w)&&(h=w)}return h}}function Ut(e){if(typeof e=="object"&&e!==null){let t=e.port;return t!==void 0&&typeof t=="number"&&e.hostname!==void 0}return!1}function Pt(e,t){let n,r;if(Ut(e)){let c=oe.tryFromString(`${e.hostname}:${e.port}`);if(c instanceof Error)throw c;r=tt(c),n=t}else Qe(e)?(n=t,r=e):(n=e,r=et());if(n===void 0)throw new Error("An issue happened.");switch(Ze().runtime){case"bunny":return Bunny.v1.serve(n),{};case"node":return(void 0)(r,n);case"deno":{let c=jt(r);if(!Wt(c))throw new Error("An issue happened with the addr.");let f=oe.port(c),m=Mt(oe.ip(c));return Deno.serve({port:f,hostname:m},n),{}}case"unknown":return{}}}function Ur(e,t){let n,r={url:"https://bunny.net"};if(t&&(r=t),Ut(e)){let u=oe.tryFromString(`${e.hostname}:${e.port}`);if(u instanceof Error)throw u;n=tt(u)}else Qe(e)?n=e:(e&&(r=e),n=et());let o=[],c=[],f=[],m=[],g=Ze();switch(g.runtime){case"bunny":{Bunny.v1.registerMiddlewares({onOriginRequest:o,onOriginResponse:c,onClientRequest:f,onClientResponse:m});break}default:{let u=qt(r.url,{onClientRequest:f,onOriginRequest:o,onOriginResponse:c,onClientResponse:m},g.runtime==="node"?"node":"deno");Pt(n,u)}}let E={};return E.onOriginResponse=u=>(c.push(u),E),E.onOriginRequest=u=>(o.push(u),E),E.onClientResponse=u=>(m.push(u),E),E.onClientRequest=u=>(f.push(u),E),E}var S=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),De=Object.freeze([S.packagesWrite,S.testChange]),ye=Object.freeze([S.write,S.restore,S.remove,S.deleteData]),be=JSON.stringify({command:"test-change"}),Pr=new Map([["write",S.write],["restore",S.restore],["remove",S.remove],["delete_data",S.deleteData]]);function Bt(e){try{return Pr.get(JSON.parse(e)?.command)??null}catch{return null}}var Br=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function we(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Br.has(e.error?.kind)?e.error.kind:"execution"}),t}async function ke(e,t,n,r){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let o=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),c=Array.from(new Uint8Array(o),f=>f.toString(16).padStart(2,"0")).join("");return await Xt(e,c,n,r)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function zt(e,t,n,r){let o,c=await ke({async lookup(f){let m=await e.lookup(f);return o=m?.grants,Array.isArray(o)?{...m,grants:[...o,{site:null,action:"caller"}]}:m}},t,{tenant:n,site:null,action:"caller"},r);return c.allowed?{...c,grants:o}:c}async function Xt(e,t,{tenant:n,site:r,action:o},c){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(c??Date.now()))return{allowed:!1,kind:"unauthenticated"};let m=g=>typeof g=="string"&&g.length>0;return!m(f.tenant)||!m(f.principal)||!Array.isArray(f.grants)||f.grants.some(g=>!g||typeof g!="object"||!m(g.action)||!(g.site===null||m(g.site)))?{allowed:!1,kind:"store_unavailable"}:!m(n)||f.tenant!==n||!m(o)||!(r===null||m(r))||!f.grants.some(g=>g.action===o&&g.site===r)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}function Gt(e,t,{limit:n=50,cursor:r=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let o=null;if(r!==null){if(typeof r!="string"||r.length>256||!/^[A-Za-z0-9_-]+$/.test(r))throw new Error("Invalid cursor");try{o=JSON.parse(atob(r.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(o)||o.length!==2||!Number.isSafeInteger(o[0])||typeof o[1]!="string"||!/^[a-f0-9-]{36}$/.test(o[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(o?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...o?[o[0],o[0],o[1]]:[],n+1],page(c){let f=c.slice(0,n),m=f.at(-1);return{operations:f,nextCursor:c.length<=n?null:btoa(JSON.stringify([m.created,m.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function Jt(e,t=""){return{async sites(n){return(await e("SELECT id FROM sites WHERE tenant = ? ORDER BY id",[n])).map(r=>r.id)},async lookup(n){let r=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(r.length!==1)return null;let o=r[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(o,f)))throw new Error("Invalid token row");let c=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[o.tenant,o.principal]);return{tenant:o.tenant,principal:o.principal,expiresAt:o.expires_at,revokedAt:o.revoked_at,grants:c}}}}var se=Object.freeze({any:"any",testChange:"test-change"}),L=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function xe(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new L("unavailable",{cause:new Error("Invalid statement")});return e}var Kt=new WeakSet;function l(e,...t){let n=e[0],r=[];t.forEach((c,f)=>{if(c!==null&&typeof c=="object"){if(!Kt.has(c))throw new Error("Invalid SQL value");n+=c.sql,r.push(...c.params)}else n+="?",r.push(c);n+=e[f+1]});let o=Object.freeze({sql:n,params:Object.freeze(r)});return Kt.add(o),o}var N=l`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,zr=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function Xr(e){let t=xe(e).sql.replace(zr," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new L("unavailable",{cause:new Error("This statement is not a read")});return e}function rt(e,t){return Object.freeze({work:e.work,read:async n=>e.read(Xr(n)),atomic:async n=>{if(t!==!0)throw new L("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var Vt=e=>rt(e,!1),Yt=e=>/constraint/i.test(e)?"unavailable":"unknown";var Y=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Gr=5,Jr=20,Kr=60,Vr=5,Yr=15,Zt=36e5,Zr=10,Qr=864e5,ei=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),an=Object.values(S),ti=[S.operationsRead,S.siteRead,S.preflight,S.approve],ni=an.filter(e=>!ti.includes(e)),ri=["completed","refused","failed","partial"],ii={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:ei,action:e=>an.includes(e),writeAction:e=>ni.includes(e),outcome:e=>ri.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function A(e,t){for(let[n,r]of Object.entries(t))if(!ii[r](e?.[n]))throw new Error("Invalid store input: "+n)}function me(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return l`${N} + ${e}`}async function He(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function at(e){return(await He(e)).slice(0,16).match(/.{4}/g).join("-")}var sn=e=>He(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),oi=(e,t)=>He(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),ai=Object.freeze({count:0,last:null,full:null});async function si({count:e,last:t,full:n},r){return r.previous!==t?{reason:"previous"}:r.digest!==await sn(r)?{reason:"digest"}:{count:e+1,last:r.digest,full:await oi(n,r)}}var ot=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),cn=e=>l([`(${e.map(t=>`'${t}'`).join(", ")})`]),Me=l`(SELECT event FROM audit WHERE event IN ${cn(Object.keys(ot))} ORDER BY seq DESC LIMIT 1)`,Qt=l`COALESCE(${Me}, 'none') NOT IN ${cn(Object.keys(ot).filter(e=>ot[e]))}`,en=l`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,tn=e=>({optional:l`UPDATE tokens SET revoked_at = ${N} WHERE revoked_at IS NULL AND ${e}`}),Ie=e=>l`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,te=()=>crypto.randomUUID(),ee=(...e)=>e.reduce((t,n)=>l`${t} AND ${n}`),Ae=({token:e,tenant:t,principal:n,site:r,action:o})=>l`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${N} AND g.site = ${r} AND g.action = ${o})`,nn=e=>l`(SELECT principal FROM tokens WHERE digest = ${e})`,it=Ae({token:l`o.requester_token`,tenant:l`o.tenant`,principal:l`o.principal`,site:l`o.site`,action:l`o.required_action`}),ci=l`(${De[0]}, ${De[1]})`,rn=l`o.required_action IN (${ye[0]}, ${ye[1]},
  ${ye[2]}, ${ye[3]})`,di=l`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Ce=l`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${ci}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Le=l`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${N}`,on=l`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function dn(e,{storeId:t,generation:n}){let r=await st(e,{storeId:t,generation:n}).writers.get();return r?.store_id===t&&r.generation===n}function li(e,{storeId:t,generation:n}){A({storeId:t,generation:n},{storeId:"id",generation:"positive"});let r=l`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:o}=e,c=(s,a)=>o===se.any||o===se.testChange&&s===S.testChange&&a===be,f=o===se.any?l`1 = 1`:o===se.testChange?l`o.required_action = ${S.testChange} AND o.request = ${be}`:l`1 = 0`,m=async s=>(await e.read(s)).rows,g=async s=>(await m(s))[0]??null;async function E({claimId:s,event:a,tenant:i=null,site:d=null,subject:p,actor:y},k,_,R){A({claimId:s},{claimId:"uuid"}),typeof y=="string"?(A({actor:y},{actor:"id"}),y="operator:"+y):y=y.kind+":"+y.name;let D=await sn({claim_id:s,event:a,tenant:i,site:d,subject:p,actor:y}),M=l`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${s})`,I=[l`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${s}, ${i}, ${d}, ${a}, ${p}, ${y}, ${N}, ${D},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${R} AND ${k}`,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${M}`];for(let B of _(M,s)){if(B.optional){I.push(B.optional);continue}I.push(B,l`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${M}`)}let ne;try{ne=await e.atomic(I)}catch(B){if(!(B instanceof L)||B.kind!=="unavailable")return{kind:"unknown",claimId:s};try{return{kind:(await g(l`SELECT digest FROM audit WHERE claim_id = ${s}`))?.digest===D?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:s}}}let K=Array.isArray(ne)&&ne.length===I.length?ne[0]?.changes:null;return K===1?{kind:"won",claimId:s}:K===0?{kind:"refused"}:{kind:"unknown",claimId:s}}async function u(s,a,i,d=r){let p=await E(s,a,i,d);return p.kind==="stored"?{kind:"unknown",claimId:s.claimId}:p}let h={tenant:"id",site:"id"},b=(s,a,i,d)=>l`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${i} AND o.tenant = ${s} AND o.site = ${a} AND ${d})`,w={add({claimId:s,actor:a,tenant:i}){return A({actor:a,tenant:i},{actor:"id",tenant:"id"}),u({claimId:s,event:"tenant.add",tenant:i,subject:i,actor:a},l`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${i})`,d=>[l`INSERT INTO tenants (id) SELECT ${i} WHERE ${d}`])},list:()=>m(l`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${N}) AS tokens
      FROM tenants t ORDER BY t.id`)},v=s=>l`EXISTS (SELECT 1 FROM tenants WHERE id = ${s})`,$={add({claimId:s,actor:a,tenant:i,principal:d}){return A({actor:a,tenant:i,principal:d},{actor:"id",tenant:"id",principal:"id"}),u({claimId:s,event:"principal.add",tenant:i,subject:d,actor:a},l`${v(i)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${d})`,p=>[l`INSERT INTO principals (tenant, id) SELECT ${i}, ${d} WHERE ${p}`])}},H={add({claimId:s,actor:a,tenant:i,site:d}){return A({actor:a,tenant:i,site:d},{actor:"id",...h}),u({claimId:s,event:"site.add",tenant:i,site:d,subject:d,actor:a},l`${v(i)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${d})`,p=>[l`INSERT INTO sites (tenant, id) SELECT ${i}, ${d} WHERE ${p}`])},list:s=>m(l`SELECT tenant, id FROM sites WHERE tenant = ${s} ORDER BY id`)},C={issue({claimId:s,actor:a,tenant:i,principal:d,digest:p,ttl:y}){A({actor:a,tenant:i,principal:d,digest:p},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let k=me(y,Y.token);return u({claimId:s,event:"token.issue",tenant:i,subject:p,actor:a},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${d})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${p})`,_=>[l`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${p}, ${i}, ${d}, ${k} WHERE ${_}`])},revoke({claimId:s,actor:a,tenant:i,digest:d}){return A({actor:a,tenant:i,digest:d},{actor:"id",tenant:"id",digest:"digest"}),u({claimId:s,event:"token.revoke",tenant:i,subject:d,actor:a},l`EXISTS (SELECT 1 FROM tokens WHERE digest = ${d} AND tenant = ${i} AND revoked_at IS NULL)`,p=>[l`UPDATE tokens SET revoked_at = ${N} WHERE digest = ${d} AND ${p}`])},list:s=>m(l`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${s} ORDER BY t.principal, t.digest`)};function W({actor:s,tenant:a,principal:i,site:d,action:p}){return A({actor:s,tenant:a,principal:i,action:p},{actor:"id",tenant:"id",principal:"id",action:"action"}),d!==null&&A({site:d},{site:"id"}),{subject:JSON.stringify([i,d,p]),match:l`tenant = ${a} AND principal = ${i} AND site IS ${d} AND action = ${p}`}}let q={list:(s,a)=>m(l`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${s} AND site IS ${a} ORDER BY principal, action`),add(s){let{claimId:a,actor:i,tenant:d,principal:p,site:y,action:k}=s,{subject:_,match:R}=W(s);return u({claimId:a,event:"grant.add",tenant:d,site:y,subject:_,actor:i},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${d} AND id = ${p})
          AND (${y} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${d} AND id = ${y}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${R})`,D=>[l`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${d}, ${p}, ${y}, ${k} WHERE ${D}`])},remove(s){let{claimId:a,actor:i,tenant:d,site:p}=s,{subject:y,match:k}=W(s);return u({claimId:a,event:"grant.remove",tenant:d,site:p,subject:y,actor:i},l`EXISTS (SELECT 1 FROM grants WHERE ${k})`,_=>[l`DELETE FROM grants WHERE ${k} AND ${_}`])}},G={get:(s,a)=>g(l`SELECT * FROM enrollments WHERE tenant = ${s} AND site = ${a}`),set({claimId:s,actor:a,tenant:i,site:d,adminOrigin:p,state:y,expectedRevision:k,resume:_=!1}){if(A({actor:a,tenant:i,site:d,adminOrigin:p,expectedRevision:k},{actor:"id",...h,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(y)||_&&y!=="active")throw new Error("Invalid store input: state");return u({claimId:s,event:"enrollment."+(_?"resumed":y),tenant:i,site:d,subject:p,actor:a},ee(l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${d})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${i} AND site = ${d}), 0) = ${k}`,..._?[l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${d}
            AND state = 'suspended' AND admin_origin = ${p})`]:[]),R=>[l`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${i}, ${d}, ${p}, 1, ${y} WHERE ${R}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},j={get:(s,a)=>g(l`SELECT * FROM policies WHERE tenant = ${s} AND site = ${a}`),set({claimId:s,actor:a,tenant:i,site:d,selfConfirm:p,expectedRevision:y}){return A({actor:a,tenant:i,site:d,selfConfirm:p,expectedRevision:y},{actor:"id",...h,selfConfirm:"flag",expectedRevision:"count"}),u({claimId:s,event:"policy.set",tenant:i,site:d,subject:"self_confirm="+p,actor:a},l`EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${d})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${i} AND site = ${d}), 0) = ${y}`,k=>[l`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${i}, ${d}, 1, ${Number(p)} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},Q={get:(s,a,i)=>g(l`SELECT * FROM operations WHERE tenant = ${s} AND site = ${a} AND id = ${i}`),async historyPage(s,a,i){let d=Gt(s,a,i);return d.page(await m(d))},async submit({claimId:s,tenant:a,site:i,key:d,request:p,action:y,requesterDigest:k,ttl:_,changeId:R=null,enrollmentRevision:D=null,policyRevision:M=null}){A({tenant:a,site:i,key:d,request:p,action:y,requesterDigest:k},{...h,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let I=De.includes(y);if(Bt(p)!==(I?null:y))throw new Error("Invalid store input: action");if(I)A({changeId:R,enrollmentRevision:D,policyRevision:M},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(R!==null||D!==null||M!==null)throw new Error("Invalid store input: changeId");let ne=me(_,Y.operation);if(!c(y,p))return{kind:"unsupported"};let K=await He(JSON.stringify([i,p])),B=nn(k),ie=Ae({token:k,tenant:a,principal:B,site:i,action:y}),Ve=[ie,l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND principal = ${B} AND key = ${d})`];I&&Ve.push(l`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND site = ${i} AND change_id = ${R})`,l`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${a} AND site = ${i}
            AND state = 'active' AND revision = ${D})`,l`EXISTS (SELECT 1 FROM policies WHERE tenant = ${a} AND site = ${i} AND revision = ${M})`);let _t=l`tenant = ${a} AND state = 'queued' AND expires_at > ${N}`,Tt=l`tenant = ${a} AND created > ${N} - ${Zt}`,Nt=l`principal = ${B}`,Rt=l`expires_at - ${N}`,vt=l`created + ${Zt} - ${N}`,$t=[[_t,Rt,Jr],[Tt,vt,Kr],[ee(_t,Nt),Rt,Vr],[ee(Tt,Nt),vt,Yr]],Rr=ee(...$t.map(([V,,ve])=>l`(SELECT count(*) FROM operations WHERE ${V}) < ${ve}`)),[vr,$r,Or,Dr]=$t.map(([V,ve,$e])=>l`coalesce((SELECT ${ve} FROM operations WHERE ${V} ORDER BY 1 DESC LIMIT 1 OFFSET ${$e-1}), 0)`);await Q.completeLeftTest({tenant:a,site:i});let fe=await E({claimId:s,event:"operation.submit",tenant:a,site:i,subject:s,actor:{kind:"token",name:k}},ee(...Ve,Rr),V=>[l`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${s}, ${a}, ${B}, ${i}, ${d}, ${K}, 'queued', ${N}, ${N},
          ${p}, ${y}, ${k}, ${ne}, ${R}, ${D}, ${M}
        WHERE ${V}`],r);if(!["refused","stored"].includes(fe.kind))return fe;let Ye=fe.kind==="stored"?{kind:"unknown",claimId:s}:fe;try{let V=await g(l`SELECT * FROM operations WHERE tenant = ${a} AND principal = ${B}
          AND key = ${d} AND ${ie}`);if(!V){let $e=fe.kind==="refused"&&await g(l`SELECT max(${vr}, ${$r}, ${Or}, ${Dr}) AS wait WHERE ${ee(...Ve)}`);return $e?.wait>0?{kind:"limited",retryAfter:$e.wait}:Ye}return V.digest===K&&V.required_action===y&&V.requester_token===k&&V.change_id===R?{kind:"existing",operation:V}:{kind:"conflict"}}catch{return Ye===fe?{kind:"unavailable"}:Ye}},cancel({claimId:s,tenant:a,site:i,operationId:d,requesterDigest:p}){A({tenant:a,site:i,operationId:d,requesterDigest:p},{...h,operationId:"uuid",requesterDigest:"digest"});let y=Ae({token:p,tenant:a,principal:l`o.principal`,site:i,action:l`o.required_action`});return u({claimId:s,event:"operation.cancel",tenant:a,site:i,subject:d,actor:{kind:"token",name:p}},b(a,i,d,l`o.state = 'queued' AND ${y}`),k=>[l`UPDATE operations SET state = 'cancelled', updated = ${N} WHERE id = ${d} AND ${k}`])},expire({claimId:s,actor:a,tenant:i,site:d,operationId:p}){return A({actor:a,tenant:i,site:d,operationId:p},{actor:"id",...h,operationId:"uuid"}),u({claimId:s,event:"operation.expire",tenant:i,site:d,subject:p,actor:a},b(i,d,p,l`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${N})`),y=>[l`UPDATE operations SET state = 'expired', updated = ${N} WHERE id = ${p} AND ${y}`])},claim({claimId:s,tenant:a,site:i,operationId:d,approvalId:p,configRevision:y}){A({tenant:a,site:i,operationId:d,approvalId:p,configRevision:y},{...h,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let k=Ae({token:l`a.approver_token`,tenant:l`a.tenant`,principal:l`a.approver`,site:l`a.site`,action:S.approve});return u({claimId:s,event:"operation.claim",tenant:a,site:i,subject:d,actor:{kind:"approval",name:p}},b(a,i,d,ee(f,rn,Le,it,Ce,on,l`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${p} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${N}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${y}
          AND ${k})`)),_=>[l`UPDATE approvals SET consumed_at = ${N}, consumed_claim = ${s}
          WHERE id = ${p} AND consumed_at IS NULL AND ${_}`,l`UPDATE operations SET state = 'running', run_claim = ${s}, updated = ${N}
          WHERE id = ${d} AND state = 'queued' AND ${_}`])},finish({claimId:s,actor:a,tenant:i,site:d,operationId:p,runClaimId:y,state:k,result:_}){return A({actor:a,tenant:i,site:d,operationId:p,runClaimId:y},{actor:"id",...h,operationId:"uuid",runClaimId:"uuid"}),k!=="unknown"&&A({state:k},{state:"outcome"}),u({claimId:s,event:"operation."+k,tenant:i,site:d,subject:p,actor:a},b(i,d,p,l`o.state = 'running' AND o.run_claim = ${y}`),R=>[l`UPDATE operations SET state = ${k}, result = ${JSON.stringify(we(_))}, updated = ${N}
          WHERE id = ${p} AND state = 'running' AND ${R}`])},completeTest({claimId:s,tenant:a,site:i,operationId:d,runClaimId:p}){return A({tenant:a,site:i,operationId:d,runClaimId:p},{...h,operationId:"uuid",runClaimId:"uuid"}),u({claimId:s,event:"operation.completed",tenant:a,site:i,subject:d,actor:{kind:"service",name:"test-change"}},b(a,i,d,l`o.state = 'running' AND o.run_claim = ${p}
        AND o.required_action = ${S.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),y=>[l`UPDATE operations SET state = 'completed', result = ${JSON.stringify(we({code:0,ok:!0}))},
        updated = ${N} WHERE id = ${d} AND state = 'running' AND ${y}`])},async completeLeftTest({tenant:s,site:a}){A({tenant:s,site:a},h);try{let i=await g(l`SELECT id, run_claim FROM operations WHERE tenant = ${s} AND site = ${a}
          AND state = 'running' AND required_action = ${S.testChange}`);return i?await Q.completeTest({claimId:te(),tenant:s,site:a,operationId:i.id,runClaimId:i.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:s,actor:a,tenant:i,site:d,operationId:p}){return A({actor:a,tenant:i,site:d,operationId:p},{actor:"id",...h,operationId:"uuid"}),u({claimId:s,event:"operation.recover",tenant:i,site:d,subject:p,actor:a},b(i,d,p,l`o.state = 'running'`),y=>[l`UPDATE operations SET state = 'unknown', updated = ${N}
          WHERE id = ${p} AND state = 'running' AND ${y}`])},settle({claimId:s,actor:a,tenant:i,site:d,operationId:p,state:y}){return A({actor:a,tenant:i,site:d,operationId:p,state:y},{actor:"id",...h,operationId:"uuid",state:"outcome"}),u({claimId:s,event:"operation.settle",tenant:i,site:d,subject:p,actor:a},b(i,d,p,l`o.state = 'unknown'`),k=>[l`UPDATE operations SET state = ${y}, updated = ${N}
          WHERE id = ${p} AND state = 'unknown' AND ${k}`])}},U={issue({claimId:s,tenant:a,site:i,operationId:d,approverDigest:p,configRevision:y,ttl:k}){A({tenant:a,site:i,operationId:d,approverDigest:p,configRevision:y},{...h,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let _=me(k,Y.approval),R=nn(p);return u({claimId:s,event:"approval.issue",tenant:a,site:i,subject:d,actor:{kind:"token",name:p}},b(a,i,d,ee(f,Le,rn,it,Ce,Ae({token:p,tenant:a,principal:R,site:i,action:S.approve}),l`${R} <> o.principal`)),D=>[l`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${s}, ${R}, o.principal, o.tenant, o.site, o.id, ${_},
            o.digest, ${y}, o.required_action, o.requester_token, ${p}
          FROM operations o WHERE o.id = ${d} AND ${D}`])}},F=(s,a,i)=>l`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${s} AND e.site = ${a} AND e.state = 'active' AND e.revision = ${i})`,J=(s,a,i)=>l`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${i} AND l.tenant = ${s} AND l.site = ${a} AND l.used_claim IS NULL
      AND l.expires_at > ${N} AND ${F(s,a,l`l.enrollment_revision`)})`,O=(s,a,i)=>l`UPDATE challenges SET used_claim = ${a}
    WHERE digest = ${s} AND used_claim IS NULL AND ${i}`;function P(s,a){let{claimId:i,tenant:d,site:p,operationId:y,challengeDigest:k,credentialId:_,signCount:R,backupState:D}=a;A({tenant:d,site:p,operationId:y,challengeDigest:k,credentialId:_,signCount:R,backupState:D},{...h,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let M=s==="confirm",I=l`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${_} AND k.enabled = 1
      AND (${R} > k.sign_count OR (${R} = 0 AND k.sign_count = 0)))`,ne=l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${k}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${s} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${N})`,K=[Le,Ce,I,ne],B=l`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${_} AND g.action = o.required_action)`;return M&&K.push(f,di,B,it,on),u({claimId:i,event:"operation."+s,tenant:d,site:p,subject:y,actor:{kind:"passkey",name:_}},b(d,p,y,ee(...K)),ie=>[O(k,i,ie),l`UPDATE passkeys SET sign_count = ${R}, backup_state = ${Number(D)}
        WHERE tenant = ${d} AND site = ${p} AND credential_id = ${_} AND ${ie}`,M?l`UPDATE operations SET state = 'running', run_claim = ${i}, updated = ${N}
          WHERE id = ${y} AND state = 'queued' AND ${ie}`:l`UPDATE operations SET state = 'refused', updated = ${N}
          WHERE id = ${y} AND state = 'queued' AND ${ie}`])}let kt=s=>l`${s} AND used_claim IS NULL AND expires_at > ${N}`,Ke=s=>l`(SELECT count(*) FROM challenges WHERE ${kt(s)}) < ${Gr}`,At=s=>({optional:l`DELETE FROM challenges WHERE ${s} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${N} ORDER BY expires_at LIMIT ${Zr})`}),kr={issue({claimId:s,actor:a,tenant:i,site:d,purpose:p,digest:y,ttl:k,operationId:_=null,linkDigest:R=null}){A({actor:a,tenant:i,site:d,digest:y},{actor:"id",...h,digest:"digest"});let D=me(k,Y.challenge),M={claimId:s,event:"challenge."+p,tenant:i,site:d,subject:y,actor:{kind:"page",name:a}};if(p==="register"&&_===null)return A({linkDigest:R},{linkDigest:"digest"}),u(M,l`${J(i,d,R)} AND ${Ke(l`link_digest = ${R}`)}`,I=>[At(I),l`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${y}, l.tenant, l.site, ${p}, l.digest, l.enrollment_revision, ${D}
            FROM registration_links l WHERE l.digest = ${R} AND ${I}`]);if(!["confirm","refuse"].includes(p)||R!==null)throw new Error("Invalid store input: purpose");return A({operationId:_},{operationId:"uuid"}),u(M,b(i,d,_,ee(Le,Ce,l`o.enrollment_revision IS NOT NULL`,Ke(l`operation_id = ${_}`))),I=>[At(I),l`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${y}, o.tenant, o.site, ${p}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${D}
          FROM operations o WHERE o.id = ${_} AND ${I}`])},async retryAfter(s,a,{operationId:i=null,linkDigest:d=null}){if(A({tenant:s,site:a},h),i===null==(d===null))throw new Error("Invalid store input: operationId or linkDigest");i===null?A({linkDigest:d},{linkDigest:"digest"}):A({operationId:i},{operationId:"uuid"});let p=i===null?l`link_digest = ${d}`:l`operation_id = ${i}`;return(await g(l`SELECT min(expires_at) - ${N} AS wait FROM challenges
        WHERE tenant = ${s} AND site = ${a} AND ${kt(p)} AND NOT ${Ke(p)}`)).wait},async startedWith({tenant:s,site:a,operationId:i,challengeDigest:d,credentialId:p}){return A({tenant:s,site:a,operationId:i,challengeDigest:d,credentialId:p},{...h,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await g(l`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${i} AND o.tenant = ${s} AND o.site = ${a}
          AND c.digest = ${d}
          AND a.actor = ${"passkey:"+p}`)!=null},confirm:s=>P("confirm",s),refuse:s=>P("refuse",s)},St=(s,a,i,d)=>l`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${i} AND r.tenant = ${s} AND r.site = ${a} AND r.state = 'pending' AND ${d})`,Ar={get:(s,a,i)=>g(l`SELECT * FROM passkeys WHERE tenant = ${s}
      AND site = ${a} AND credential_id = ${i}`),list:(s,a)=>m(l`SELECT * FROM passkeys WHERE tenant = ${s} AND site = ${a} ORDER BY created, credential_id`),pending:(s,a)=>m(l`SELECT * FROM pending_registrations WHERE tenant = ${s} AND site = ${a}
      AND state = 'pending' AND expires_at > ${N} ORDER BY expires_at, id`),issueLink({claimId:s,actor:a,tenant:i,site:d,principal:p,digest:y,ttl:k}){A({actor:a,tenant:i,site:d,principal:p,digest:y},{actor:"id",...h,principal:"id",digest:"digest"});let _=me(k,Y.link);return u({claimId:s,event:"passkey.link",tenant:i,site:d,subject:y,actor:a},l`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${p})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${d} AND state = 'active')`,R=>[l`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${y}, e.tenant, e.site, ${p}, e.revision, ${_}
          FROM enrollments e WHERE e.tenant = ${i} AND e.site = ${d} AND ${R}`])},async register({claimId:s,tenant:a,site:i,linkDigest:d,challengeDigest:p,credentialId:y,publicKey:k,signCount:_,backupEligible:R,backupState:D,ttl:M}){A({tenant:a,site:i,linkDigest:d,challengeDigest:p,credentialId:y,publicKey:k,signCount:_,backupEligible:R,backupState:D},{...h,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let I=me(M,Y.registration),ne=await at(k);return u({claimId:s,event:"passkey.register",tenant:a,site:i,subject:s,actor:{kind:"link",name:d}},ee(J(a,i,d),l`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${p}
        AND c.purpose = 'register' AND c.link_digest = ${d} AND c.tenant = ${a} AND c.site = ${i}
        AND c.used_claim IS NULL AND c.expires_at > ${N})`),K=>[O(p,s,K),l`UPDATE registration_links SET used_claim = ${s}
          WHERE digest = ${d} AND used_claim IS NULL AND ${K}`,l`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${s}, l.digest, l.tenant, l.site, l.principal, ${y}, ${k}, ${ne},
            ${_}, ${Number(R)}, ${Number(D)}, l.enrollment_revision, ${I}, 'pending'
          FROM registration_links l WHERE l.digest = ${d} AND ${K}`])},accept({claimId:s,actor:a,tenant:i,site:d,pendingId:p,code:y}){return A({actor:a,tenant:i,site:d,pendingId:p,code:y},{actor:"id",...h,pendingId:"uuid",code:"id"}),u({claimId:s,event:"passkey.accept",tenant:i,site:d,subject:p,actor:a},St(i,d,p,l`r.short_code = ${y} AND r.expires_at > ${N}
          AND ${F(i,d,l`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),k=>[l`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${p} AND state = 'pending' AND ${k}`,l`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${N}
            FROM pending_registrations r WHERE r.id = ${p} AND ${k}`])},refuse({claimId:s,actor:a,tenant:i,site:d,pendingId:p}){return A({actor:a,tenant:i,site:d,pendingId:p},{actor:"id",...h,pendingId:"uuid"}),u({claimId:s,event:"passkey.refuse",tenant:i,site:d,subject:p,actor:a},St(i,d,p,l`1 = 1`),y=>[l`UPDATE pending_registrations SET state = 'refused' WHERE id = ${p} AND ${y}`])},disable({claimId:s,actor:a,tenant:i,site:d,credentialId:p}){A({actor:a,tenant:i,site:d,credentialId:p},{actor:"id",...h,credentialId:"blob"});let y=l`tenant = ${i} AND site = ${d} AND credential_id = ${p}`;return u({claimId:s,event:"passkey.disable",tenant:i,site:d,subject:p,actor:a},l`EXISTS (SELECT 1 FROM passkeys WHERE ${y} AND enabled = 1)`,k=>[l`UPDATE passkeys SET enabled = 0 WHERE ${y} AND ${k}`])},enable({claimId:s,actor:a,tenant:i,site:d,credentialId:p,host:y}){A({actor:a,tenant:i,site:d,credentialId:p,host:y},{actor:"id",...h,credentialId:"blob",host:"host"});let k=l`k.tenant = ${i} AND k.site = ${d} AND k.credential_id = ${p}`,_=l`json_extract(r.subject, '$[2]')`;return u({claimId:s,event:"passkey.enable",tenant:i,site:d,subject:p,actor:a},l`EXISTS (SELECT 1 FROM passkeys k WHERE ${k} AND k.enabled = 0
          AND (SELECT ${_} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${y}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${_} <> ${y}
            AND r.at > k.created - ${Qr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,R=>[l`UPDATE passkeys AS k SET enabled = 1 WHERE ${k} AND ${R}`])}},Ne=s=>l`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${s})`,Ee=(s,a)=>l`UPDATE writer_authority SET generation = ${n+1}, phase = ${s}
    WHERE singleton = 1 AND ${a}`,Re=(s,a)=>{if(A({other:s,snapshot:a},{other:"id",snapshot:"digest"}),s===t)throw new Error("Invalid store input: other");return JSON.stringify([s,a])},Sr={get:()=>g(l`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:s,actor:a}){return A({actor:a},{actor:"id"}),u({claimId:s,event:"writer.initialize",subject:t+"/1",actor:a},l`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,i=>[l`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${i}`],l`1 = 1`)},advance({claimId:s,actor:a,phase:i,idle:d=!1}){if(A({actor:a,idle:d},{actor:"id",idle:"flag"}),!["active","paused"].includes(i))throw new Error("Invalid store input: phase");return u({claimId:s,event:"writer."+i,subject:t+"/"+(n+1),actor:a},l`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Qt} AND (${+!d} = 1 OR ${en})`,p=>[Ee(i,p)],l`1 = 1`)}},_r={retire({claimId:s,actor:a,destination:i,snapshot:d,last:p}){return A({actor:a,last:p},{actor:"id",last:"digest"}),u({claimId:s,event:"writer.moved",subject:Re(i,d),actor:a},l`${Qt} AND ${en} AND ${Ie(p)}`,y=>[Ee("paused",y),tn(y)],Ne("paused"))},open({claimId:s,actor:a,source:i,snapshot:d,last:p}){return A({actor:a,last:p},{actor:"id",last:"digest"}),u({claimId:s,event:"writer.open",subject:Re(i,d),actor:a},l`${Me} = 'store.restore' AND ${Ie(p)}`,y=>[Ee("active",y)],Ne("paused"))},abandon({claimId:s,actor:a,source:i,snapshot:d,last:p,phase:y}){return A({actor:a,last:p},{actor:"id",last:"digest"}),u({claimId:s,event:"writer.abandoned",subject:Re(i,d),actor:a},l`${Me} IN ('store.restore', 'writer.open') AND ${Ie(p)}`,k=>[Ee("paused",k),tn(k)],Ne(y))},reclaim({claimId:s,actor:a,destination:i,snapshot:d,last:p}){return A({actor:a,last:p},{actor:"id",last:"digest"}),u({claimId:s,event:"writer.reclaimed",subject:Re(i,d),actor:a},l`${Me} = 'writer.moved' AND ${Ie(p)}`,y=>[Ee("active",y)],Ne("paused"))}};async function Tr(s){A({claimId:s},{claimId:"uuid"});try{let a=await g(l`SELECT event, subject FROM audit WHERE claim_id = ${s}`);return a?{kind:"won",claimId:s,event:a.event,subject:a.subject}:{kind:"unknown",claimId:s}}catch{return{kind:"unknown",claimId:s}}}let Nr={list:s=>m(l`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${s} ORDER BY a.seq`),async verify({pageSize:s=500,count:a=null}={}){A({pageSize:s},{pageSize:"positive"}),a!==null&&A({count:a},{count:"positive"});let i=ai,d=0;for(;;){let p=a===null?s:Math.min(s,a-i.count),y=await m(l`SELECT * FROM audit WHERE seq > ${d} ORDER BY seq LIMIT ${p}`);for(let k of y){let _=await si(i,k);if(_.reason)return{ok:!1,seq:k.seq,claimId:k.claim_id,reason:_.reason};i=_,d=k.seq}if(i.count===a)return{ok:!0,...i};if(y.length<p)return a!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...i}}}};return{steps:_r,store:{auth:Jt((s,a)=>m({sql:s,params:a})," AND expires_at > "+N.sql),tenants:w,principals:$,sites:H,tokens:C,grants:q,enrollments:G,policies:j,operations:Q,approvals:U,challenges:kr,passkeys:Ar,writers:Sr,audit:Nr,resolve:Tr}}}var st=(e,t)=>li(e,t).store;var Se=Object.freeze([be]),ce=1024,ui=36e5,Z=(e,t)=>[e,{error:{kind:t}}];async function ct(e){let t=e.body?.getReader(),n=new Uint8Array(ce),r=0;for(;t;){let{done:o,value:c}=await t.read();if(o)break;if(r+c.length>ce)return t.cancel().catch(()=>{}),null;n.set(c,r),r+=c.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,r))}async function ln(e,t){if(new URL(e.url).search)return Z(400,"invalid_query");let n;try{n=await ct(e)}catch{return Z(400,"invalid_request")}return n===null?Z(413,"too_large"):t.includes(n)?null:Z(400,"invalid_request")}async function pi(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),r=>r.toString(16).padStart(2,"0")).join("")}async function un(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var dt=(e,t)=>e?.required_action===S.testChange&&e.principal===t.principal;async function pn(e,{tenant:t,site:n,caller:r,request:o}){if(o.headers.get("content-type")!=="application/json")return Z(415,"unsupported_media_type");let c=await ln(o,Se);if(c)return c;let f=o.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return Z(400,"invalid_idempotency_key");let m=await e.enrollments.get(t,n),g=await e.policies.get(t,n),E=await un(e,e.operations.submit({claimId:te(),tenant:t,site:n,key:f,request:Se[0],action:S.testChange,requesterDigest:r.digest,ttl:ui,changeId:await pi(r.principal,f),enrollmentRevision:m?.revision??1,policyRevision:g?.revision??1}));if(E.kind==="won")return[201,{operationId:E.claimId,state:"queued"}];if(E.kind==="existing")return[200,{operationId:E.operation.id,state:E.operation.state}];if(E.kind==="limited")return[...Z(429,"limited"),{"retry-after":String(Math.ceil(E.retryAfter/1e3))}];let u={conflict:409,refused:409,unsupported:409}[E.kind];return u?Z(u,E.kind):Z(503,"store_unavailable")}async function fn(e,{tenant:t,site:n,id:r,caller:o,request:c}){let f=await ln(c,[""]);if(f)return f;let m=await e.operations.get(t,n,r);if(!dt(m,o))return Z(404,"not_found");let g=[200,{operationId:r,state:"cancelled"}];if(m.state==="cancelled")return g;let{kind:E}=await un(e,e.operations.cancel({claimId:te(),tenant:t,site:n,operationId:r,requesterDigest:o.digest}));return E==="won"?g:E==="refused"?Z(409,"refused"):Z(503,"store_unavailable")}var fi=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,hi={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},mi=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function yn(e){let t=fi.exec(new URL(e.url).pathname);if(!(!t||e.method!==hi[t[2]]))return{tenant:t[1],name:t[2]}}var hn=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],lt=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],z=(e,t)=>[e,{error:{kind:t}}],bn=(e,t)=>{let n=e.filter(r=>r.action===t);return{tenantWide:n.some(r=>r.site===null),sites:[...new Set(n.map(r=>r.site).filter(r=>r!==null))].sort()}};function gi(e,t,{auth:n,siteStatus:r,writeStore:o,preflight:c}){let f={[S.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!r,"site"]],[S.preflight]:[["site.add.preflight",!!c?.available(t),"tenant"]],[S.operationsRead]:[["operations.read",!0,"site"]],[S.testChange]:[["operations.test_change",!!o,"site"]]},m=[];for(let g of[...new Set(e.map(E=>E.action))].sort()){let E=bn(e,g);for(let[u,h,b]of f[g]??[[g,!1]]){let w=h?b==="tenant"&&!E.tenantWide?"tenant_grant_needed":b==="site"&&!E.sites.length?"site_grant_needed":void 0:"not_served";m.push({capability:u,action:g,...E,support:w?"unavailable":"available",...w&&{reason:w}})}}return{capabilities:m}}async function Ei(e,t,n){if(new URL(e.url).search)return z(400,"invalid_query");if(!n?.available(t))return z(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return z(415,"unsupported_media_type");let r,o;try{r=await ct(e)}catch{return z(400,"invalid_input")}if(r===null)return[413,{error:{kind:"too_large",limit:ce}}];if(!mi.test(r))return z(400,"invalid_input");try{o=JSON.parse(r)}catch{return z(400,"invalid_input")}let c=await n.run(t,{name:o.name},{signal:e.signal});return c.kind==="preflight"?[200,{kind:"preflight",...c.result}]:c.kind==="invalid_input"?z(400,"invalid_input"):c.kind==="limited"?z(429,"limited"):z(503,c.kind==="busy"?"busy":"unavailable")}async function wn(e,t,n){let{auth:r,preflight:o,ready:c}=n,{tenant:f,name:m}=e;try{await c()}catch{return z(503,"store_unavailable")}if(m==="preflights/site-add"){let u=await ke(r,hn(t),{tenant:f,site:null,action:S.preflight});if(!u.allowed)return lt(u);try{return await Ei(t,f,o)}catch{return z(503,"unavailable")}}let g=await zt(r,hn(t),f);if(!g.allowed)return lt(g);let E=bn(g.grants,S.siteRead);if(m==="sites"&&!E.tenantWide&&!E.sites.length)return lt({kind:"forbidden"});if(new URL(t.url).search||t.body)return z(400,"invalid_query");if(m==="capabilities")return[200,gi(g.grants,f,n)];if(typeof r.sites!="function")return z(501,"capability_unavailable");try{return[200,{sites:(await r.sites(f)).filter(h=>E.tenantWide||E.sites.includes(h)).map(h=>({siteId:h}))}]}catch{return z(503,"store_unavailable")}}var _e={type:"string"},ut=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),mn=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),gn={403:{description:"Refused"},503:{description:"Store unavailable"}},En={name:"tenant",in:"path",required:!0,schema:_e};function kn(e){let t="/api/v1/tenants/{tenant}/",n=(o,c)=>({get:{operationId:o,parameters:[En],security:[{bearer:[]}],responses:{200:mn("Success",c),400:{description:"Unexpected query or request body"},...gn}}}),r={[t+"capabilities"]:n("listCapabilities",ut({capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:_e,action:_e,tenantWide:{type:"boolean"},sites:{type:"array",items:_e},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}})),[t+"sites"]:n("listSites",ut({sites:{type:"array",items:ut({siteId:_e})}}))};return e&&(r[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[En],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:mn("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...gn,413:{description:"Body above "+ce+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),r}var An=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Sn=String.raw`export const TEXT_LIMIT = 200;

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
`,_n=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,Tn=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var Nn="([A-Za-z0-9_-]{1,256})";var Rn=new RegExp("^/passkeys/register/"+Nn+"/"+Nn+"$");async function vn(e,{tenant:t,site:n,operationId:r}){try{let o=await e.operations.get(t,n,r);if(o?.required_action!==S.testChange)return{kind:"refused"};if(o.state==="completed")return{kind:"completed"};if(o.state!=="running")return{kind:"refused"};let{kind:c}=await e.operations.completeTest({claimId:te(),tenant:t,site:n,operationId:r,runClaimId:o.run_claim});return c==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,r)).state==="completed"?"completed":c}}catch{return{kind:"unavailable"}}}var ae=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},T=(e,t)=>{if(!e)throw new ae(t)};function le(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function de(e){T(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return T(le(t)===e,"malformed"),t}var On=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),ft=(e,t)=>e.length===t.length&&e.every((n,r)=>n===t[r]);function We(e,t,n){T(n<8&&t<e.length,"malformed");let r=e[t]>>5,o=e[t]&31,c=t+1,f=o;if(r===7)return T(o>=20&&o<=22,"malformed"),[[!1,!0,null][o-20],c];if(o>=24){T(o<=26,"malformed");let E=1<<o-24;T(c+E<=e.length,"malformed"),f=0;for(let u of e.subarray(c,c+E))f=f*256+u;T(f>=[24,256,65536][o-24],"malformed"),c+=E}if(r===0)return[f,c];if(r===1)return[-1-f,c];if(r===2||r===3){T(f<=e.length-c,"malformed");let E=e.subarray(c,c+f);return[r===2?E:xn(E),c+f]}T(r!==6,"malformed");let m=()=>{let[E,u]=We(e,c,n+1);return c=u,E};if(r===4){let E=[];for(let u=0;u<f;u++)E.push(m());return[E,c]}let g=new Map;for(let E=0;E<f;E++){let u=m();T(["string","number"].includes(typeof u)&&!g.has(u),"malformed"),g.set(u,m())}return[g,c]}function Dn(e){let[t,n]=We(e,0,0);return T(n===e.length,"malformed"),t}function xn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new ae("malformed")}}function In(e,{type:t,challenge:n,origin:r}){let o=xn(e),c;try{c=JSON.parse(o)}catch{throw new ae("malformed")}T(c!==null&&typeof c=="object"&&!Array.isArray(c)&&JSON.stringify(c)===o.replaceAll("\\/","/"),"malformed"),T(c.type===t,"type"),T(typeof n=="string"&&n.length>0&&c.challenge===n,"challenge"),T(typeof r=="string"&&c.origin===r,"origin"),T((c.crossOrigin===void 0||c.crossOrigin===!1)&&c.topOrigin===void 0,"cross_origin")}async function Cn(e,t,n){T(e.length>=37,"malformed"),T(typeof t=="string"&&t.length>0&&ft(e.subarray(0,32),await On(new TextEncoder().encode(t))),"rp_id");let r=e[32];T(r&1,"user_presence"),T(r&4,"user_verification");let o=!!(r&8),c=!!(r&16);T(o||!c,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);T(!!(r&64)===n,"malformed");let m={signCount:f,backupEligible:o,backupState:c},g=37;if(n){T(e.length>=55,"malformed");let E=e[53]*256+e[54];g=55+E,T(E>=1&&E<=1023&&g<e.length,"credential_id"),m.credentialId=e.subarray(55,g);let[,u]=We(e,g,0);m.publicKey=e.subarray(g,u),g=u}if(r&128){let[E,u]=We(e,g,0);T(E instanceof Map,"malformed"),g=u}return T(g===e.length,"malformed"),m}var pt=2n**256n-2n**224n+2n**192n+2n**96n-1n,yi=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,$n=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function bi(e,t){return e<pt&&t<pt&&(t*t-e*e*e+3n*e-yi)%pt===0n}async function Ln(e){let t=Dn(e);T(t instanceof Map,"public_key");let n=(g,E)=>{let u=t.get(g);return T(u instanceof Uint8Array&&(E===void 0||u.length===E),"public_key"),u},r=t.get(3);T(r===-7||r===-257,"algorithm");let o,c,f,m;if(r===-7){T(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let g=n(-2,32),E=n(-3,32);T(bi($n(g),$n(E)),"public_key"),o="raw",c=Uint8Array.from([4,...g,...E]),f={name:"ECDSA",namedCurve:"P-256"}}else{let g=n(-1),E=n(-2);m=g.length,T(t.size===4&&t.get(1)===3&&g.length>=256&&g.length<=512&&g[0]>=(g.length===256?128:1)&&g.at(-1)%2===1&&ft(E,[1,0,1]),"public_key"),o="jwk",c={kty:"RSA",n:le(g),e:le(E)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:r,signatureLength:m,key:await crypto.subtle.importKey(o,c,f,!1,["verify"])}}catch{throw new ae("public_key")}}function wi(e){let t=new Uint8Array(64);T(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let r of[32,64]){let o=e[n+1],c=e.subarray(n+2,n+2+o);T(e[n]===2&&o>=1&&o<=33&&c.length===o,"signature");let f=c[0]===0;T(c[0]<128&&(f?o>1&&c[1]>=128:o<=32),"signature");let m=f?c.subarray(1):c;t.set(m,r-m.length),n+=2+o}return T(n===e.length,"signature"),t}async function ki(e,t,n){let{algorithm:r,signatureLength:o,key:c}=await Ln(e),f;r===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},c,wi(t),n):(T(t.length===o,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",c,t,n)),T(f===!0,"signature")}async function Mn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:r,origin:o,rpId:c}){In(de(t),{type:"webauthn.create",challenge:r,origin:o});let f=Dn(de(n));T(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let m=await Cn(f.get("authData"),c,!0);return T(ft(m.credentialId,de(e)),"credential_id"),await Ln(m.publicKey),{credentialId:e,publicKey:le(m.publicKey),signCount:m.signCount,backupEligible:m.backupEligible,backupState:m.backupState}}async function Hn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:r,challenge:o,origin:c,rpId:f,passkey:m}){T(typeof m?.credentialId=="string"&&e===m.credentialId,"credential_id");let g=de(t),E=de(n);In(g,{type:"webauthn.get",challenge:o,origin:c});let{signCount:u,backupEligible:h,backupState:b}=await Cn(E,f,!1);T(h===m.backupEligible,"backup_flags");let w=new Uint8Array(E.length+32);return w.set(E),w.set(await On(g),E.length),await ki(de(m.publicKey),de(r),w),T(u>m.signCount||u===0&&m.signCount===0,"counter"),{signCount:u,backupState:b}}var Ai=Object.freeze(["register","confirm","refuse"]),Si=Ai.slice(1),ht=()=>le(crypto.getRandomValues(new Uint8Array(32))),jn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ue=async e=>Array.from(await jn(e),t=>t.toString(16).padStart(2,"0")).join(""),je=/^[A-Za-z0-9_-]{43}$/,Wn=/^[A-Za-z0-9_-]{1,256}$/,_i=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function mt(e,t,...n){return le(await jn(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Ti(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var Ue=class extends Error{},X=(e,t)=>{if(!e)throw new Ue(t)},Fe=e=>async t=>{try{return await e(t)}catch(n){return n instanceof Ue?{kind:"refused",reason:n.message}:n instanceof ae?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Fn({store:e,origin:t,rpId:n,accepts:r=[S.testChange]}){let o=new URL(t);if(o.origin!==t||o.hostname!==n||o.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function c(u){let h=await u;return h.kind==="unknown"&&(h=await e.resolve(h.claimId)),h.kind}async function f(u,h,b,w){let v=await c(u);if(v==="won")return null;if(v!=="refused")return{kind:v};let $=await e.challenges.retryAfter(h,b,w);return X($!==null,"store"),{kind:"limited",retryAfter:$}}async function m(u,h){X(Wn.test(u)&&Wn.test(h),"input");let b=await e.enrollments.get(u,h);return X(b?.state==="active","enrollment"),X(Ti(b.admin_origin,n),"admin_host"),b}async function g(u,h,b,w){X(Si.includes(w),"purpose"),X(_i.test(b),"input");let v=await e.operations.get(u,h,b);return X(v&&r.includes(v.required_action),"operation"),v}let E=(u,h,b)=>mt(u,h,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Fe(async({tenant:u,site:h,link:b})=>{X(je.test(b),"input");let w=await m(u,h),v=ht(),$=await ue(b),H=await mt(v,"register",u,h,$),C=await f(e.challenges.issue({claimId:te(),actor:"passkey-page",tenant:u,site:h,purpose:"register",digest:await ue(H),linkDigest:$,ttl:Y.challenge}),u,h,{linkDigest:$});return C||{kind:"ok",nonce:v,adminOrigin:w.admin_origin,options:{challenge:H,rp:{id:n,name:"Pagefeather management at "+o.host},user:{id:ht(),name:h,displayName:h},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:Y.challenge}}}),finishRegistration:Fe(async({tenant:u,site:h,link:b,nonce:w,credentialId:v,clientDataJSON:$,attestationObject:H})=>{X(je.test(b)&&je.test(w),"input"),await m(u,h);let C=await ue(b),W=await mt(w,"register",u,h,C),q=await Mn({credentialId:v,clientDataJSON:$,attestationObject:H,challenge:W,origin:t,rpId:n}),G=te(),j=await c(e.passkeys.register({claimId:G,tenant:u,site:h,linkDigest:C,challengeDigest:await ue(W),...q,ttl:Y.registration}));return X(j!=="refused","store"),j!=="won"?{kind:j}:{kind:"ok",pendingId:G,shortCode:await at(q.publicKey)}}),beginDecision:Fe(async({tenant:u,site:h,operationId:b,purpose:w})=>{let v=await m(u,h),$=await g(u,h,b,w),H=await e.policies.get(u,h),C=ht(),W=await E(C,w,$),q=await f(e.challenges.issue({claimId:te(),actor:"passkey-page",tenant:u,site:h,purpose:w,digest:await ue(W),operationId:b,ttl:Y.challenge}),u,h,{operationId:b});return q||{kind:"ok",nonce:C,options:{challenge:W,rpId:n,allowCredentials:[],userVerification:"required",timeout:Y.challenge},change:{operationId:b,changeId:$.change_id,action:$.required_action,request:JSON.parse($.request),digest:$.digest,created:$.created,expiresAt:$.expires_at,adminOrigin:v.admin_origin,onePersonConfirms:H?.self_confirm===1}}}),finishDecision:Fe(async({tenant:u,site:h,operationId:b,purpose:w,nonce:v,credentialId:$,clientDataJSON:H,authenticatorData:C,signature:W})=>{X(je.test(v),"input");let q=await m(u,h),G=await g(u,h,b,w),j=await e.passkeys.get(u,h,$);X(j?.enabled===1,"passkey");let Q=await E(v,w,G),U=w==="confirm"&&G.required_action===S.testChange&&["running","completed"].includes(G.state),{signCount:F,backupState:J}=await Hn({credentialId:$,clientDataJSON:H,authenticatorData:C,signature:W,challenge:Q,origin:t,rpId:n,passkey:{credentialId:j.credential_id,publicKey:j.public_key,signCount:U?0:j.sign_count,backupEligible:j.backup_eligible===1}});if(U)X(await e.challenges.startedWith({tenant:u,site:h,operationId:b,challengeDigest:await ue(Q),credentialId:$}),"store");else{w==="confirm"&&await e.operations.completeLeftTest({tenant:u,site:h});let P=await c(e.challenges[w]({claimId:te(),tenant:u,site:h,operationId:b,challengeDigest:await ue(Q),credentialId:$,signCount:F,backupState:J}));if(X(P!=="refused","store"),P!=="won")return{kind:P}}let O="refused";return w==="confirm"&&(O=(await vn(e,{tenant:u,site:h,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:G.change_id,state:O,final:O!=="running",adminOrigin:q.admin_origin}})})}var Ni={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},qn=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),re=(e,t)=>qn(Ni[e],{error:{kind:e,retryAfter:t}}),Un=()=>re("unavailable"),Ri=16384;async function vi(e){let t=e.body?.getReader(),n=[],r=0;for(;t;){let{done:f,value:m}=await t.read();if(f)break;if(r+=m.length,r>Ri)return t.cancel().catch(()=>{}),null;n.push(m)}let o=new Uint8Array(r),c=0;for(let f of n)o.set(f,c),c+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(o)}var qe=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(r,{flow:o,params:{tenant:c,site:f}}){if(r.method!=="POST")return re("method_not_allowed");if(r.headers.has("authorization")||new URL(r.url).search)return re("invalid_request");if(r.headers.get("sec-fetch-site")!=="same-origin"||r.headers.get("origin")!==o.origin)return re("wrong_origin");if(r.headers.get("content-type")!=="application/json")return re("unsupported_media_type");let m;try{let h=await vi(r);if(h===null)return re("too_large");if(m=JSON.parse(h),JSON.stringify(m)!==h||Object.keys(m).sort().join()!==[...n].sort().join()||!Object.values(m).every(b=>typeof b=="string"))return re("invalid_request")}catch{return re("invalid_request")}let g=await o[t]({...m,tenant:c,site:f});if(g.kind!=="ok")return re(g.kind,g.retryAfter);let{kind:E,...u}=g;return qn(200,u)}}),Pn=Object.freeze([qe("registration/begin","beginRegistration",["link"]),qe("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),qe("decision/begin","beginDecision",["operationId","purpose"]),qe("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var $i=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),gt="text/javascript; charset=utf-8",Oi=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",An]],["/assets/pages/ui.js",[gt,Sn]],["/assets/pages/register.js",[gt,_n]],["/assets/pages/confirm.js",[gt,Tn]]]),Di={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},pe=e=>String(e).replace(/[&<>"']/g,t=>Di[t]);function zn({title:e,module:t,data:n,main:r}){let o=Object.entries(n).map(([c,f])=>" data-"+c+'="'+pe(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${pe(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${pe(t)}"><\/script>
</head>
<body>
<main${o.join("")}>
<h1>${pe(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${r}
</main>
</body>
</html>
`}var Xn=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",Gn=(e,t)=>`<dt>Tenant</dt><dd class="stored">${pe(e)}</dd>
<dt>Site</dt><dd class="stored">${pe(t)}</dd>`,xi=(e,t,n)=>zn({title:"Register a passkey",module:"register.js",data:{api:Xn(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${pe(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${Gn(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),Ii=(e,t,n)=>zn({title:"Confirm a change",module:"confirm.js",data:{api:Xn(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${Gn(e,t)}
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
</section>`}),Pe="([A-Za-z0-9_-]{1,256})",Ci="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Li=new RegExp("^/changes/"+Pe+"/"+Pe+"/"+Ci+"$"),Mi=Pn.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",Pe).replace("{site}",Pe)+"$")})),Jn=(e,t)=>new Response(t,{headers:{...$i,"content-type":e}}),Bn=e=>Jn("text/html; charset=utf-8",e);function Kn({flow:e,ready:t=async()=>{}}){return async n=>{let r=new URL(n.url).pathname;for(let{route:f,pattern:m}of Mi){let g=m.exec(r);if(g){try{await t()}catch{return Un()}return await f.handle(n,{flow:e,params:{tenant:g[1],site:g[2]}})}}if(n.method!=="GET")return null;let o=Oi.get(r);if(o)return Jn(...o);let c=Rn.exec(r);return c?Bn(xi(e,c[1],c[2])):(c=Li.exec(r),c?Bn(Ii(c[1],c[2],c[3])):null)}}var Zn=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:S.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:S.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:S.operationsRead,operationId:"getOperation"}],Hi={operationId:{type:"string"},state:{type:"string"}},Vn={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+ce+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},Et=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Hi}}}}),Wi=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+Se.join(" or "),enum:Se.map(e=>JSON.parse(e))}}}},responses:{...Vn,200:Et("The operation of an earlier request with this key"),201:Et("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...Vn,200:Et("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function ji({writes:e=!1,preflight:t}={}){let n={};for(let r of Zn){let o=[...r.path.matchAll(/\{(\w+)\}/g)].map(c=>({name:c[1],in:"path",required:!0,schema:{type:"string"}}));r.path.endsWith("/operations")&&o.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),n[r.path]={[r.method.toLowerCase()]:{operationId:r.operationId,parameters:o,security:r.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}n["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(n,kn(t));for(let{path:r,parameters:o,...c}of e?Wi:[]){let f=[...r.matchAll(/\{(\w+)\}/g)].map(m=>({name:m[1],in:"path",required:!0,schema:{type:"string"}}));n[r]={...n[r],post:{parameters:[...f,...o],security:[{bearer:[]}],...c}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:n}}function Yn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?we(JSON.parse(e.result)):null),n}function x(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function Qn({auth:e,operations:t,siteStatus:n,preflight:r,writeStore:o,origin:c,ready:f=async()=>{}}){let m=o&&c?.rpId?Kn({flow:Fn({store:o,origin:c.origin,rpId:c.rpId}),ready:f}):void 0,g=async(h,b,w,v)=>{let $=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(h.headers.get("authorization")??"")?.[1];return ke(e,$,{tenant:b,site:w,action:v})},E=async(...h)=>{try{await f()}catch{return{allowed:!1,kind:"store_unavailable"}}return g(...h)},u=({kind:h})=>x({unauthenticated:401,forbidden:403,store_unavailable:503}[h]??503,{error:{kind:h}});return async h=>{let b=await m?.(h);if(b)return b;let w=new URL(h.url).pathname;if(h.method==="GET"&&w==="/api/v1/health")return x(200,{version:"1",status:"ok"});if(h.method==="GET"&&w==="/api/v1/openapi.json")return x(200,ji({writes:!!o,preflight:r?.schema}));let v=yn(h);if(v)return x(...await wn(v,h,{auth:e,siteStatus:n,writeStore:o,preflight:r,ready:f}));let $=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(w);if(h.method==="GET"&&$){let[,U,F]=$,J=Zn.find(P=>P.path.endsWith("/status")),O=await E(h,U,F,J.action);if(!O.allowed)return u(O);if(new URL(h.url).search||h.body)return x(400,{error:{kind:"invalid_query"}});if(!n)return x(503,{error:{kind:"unavailable"}});try{let P=await n(U,F,{signal:h.signal,principal:O.principal,digest:O.digest});return P.kind==="not_found"?x(404,{error:{kind:"not_found"}}):P.kind!=="status"?x(503,{error:{kind:P.kind}}):x(200,P)}catch{return x(503,{error:{kind:"unavailable"}})}}let H=o&&h.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(w);if(H){let[,U,F,J]=H,O=await E(h,U,F,S.testChange);if(!O.allowed)return u(O);try{return x(...await(J?fn:pn)(o,{tenant:U,site:F,id:J,caller:O,request:h}))}catch{return x(503,{error:{kind:"store_unavailable"}})}}let C=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(w);if(h.method!=="GET"||!C)return x(404,{error:{kind:"not_found"}});let[,W,q,G]=C,j=await E(h,W,q,S.operationsRead),Q=o&&G&&j.kind==="forbidden"?await g(h,W,q,S.testChange):j;if(!Q.allowed)return u(Q);try{if(G){let O=await t.get(W,q,G);return O&&(j.allowed||dt(O,Q))?x(200,Yn(O,!0)):x(404,{error:{kind:"not_found"}})}let U=new URL(h.url).searchParams,F=U.get("limit");if([...U.keys()].some(O=>!["limit","cursor"].includes(O))||F!==null&&!/^[0-9]{1,3}$/.test(F))return x(400,{error:{kind:"invalid_query"}});let J;try{J=await t.historyPage(W,q,{limit:F===null?50:Number(F),cursor:U.get("cursor")})}catch(O){if(["Invalid limit","Invalid cursor"].includes(O.message))return x(400,{error:{kind:"invalid_query"}});throw O}return x(200,{operations:J.operations.map(O=>Yn(O)),nextCursor:J.nextCursor})}catch{return x(503,{error:{kind:"store_unavailable"}})}}}function Fi(){let e=new Map,t=0;return{take(n){let r=e.get(n)??0;if(t>=4||r>=2)return null;t++,e.set(n,r+1);let o=!1;return()=>{o||(o=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function er(e,{share:t=!0,pool:n=Fi()}={}){let r=new Map;return async(o,c,{signal:f,principal:m,digest:g}={})=>{let E=JSON.stringify([o,c]);if(f?.aborted)return{kind:"unknown"};let u=r.get(E);if(!u){let w=n.take(o);if(!w)return{kind:"busy"};u=Object.assign(new Set,{release:w}),r.set(E,u)}if(u.size>=32||[...u].some(w=>w.controller.signal.aborted))return{kind:"busy"};let h=t?u.values().next().value:void 0;if(!h){let w=new AbortController,v=Promise.resolve().then(()=>e(o,c,{signal:w.signal,principal:m,digest:g})).finally(()=>{u.delete(h),u.size===0&&(r.delete(E),u.release())});h={controller:w,promise:v,callers:0},u.add(h)}h.callers++;let b;try{if(!f)return await h.promise;let w=new Promise(v=>{b=()=>v({kind:"unknown"}),f.addEventListener("abort",b,{once:!0}),f.aborted&&b()});return await Promise.race([h.promise,w])}finally{b&&f.removeEventListener("abort",b),h.callers--,h.callers===0&&f?.aborted&&h.controller.abort()}}}var qi=["completed","failed","refused","partial"],Ui=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function tr(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==qi[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Ui.includes(n.error?.kind)))return{kind:"unknown"};let r={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(r.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:r}}var Pi=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function nr({auth:e,operations:t,executor:n,revision:r,writeStore:o,origin:c,ready:f}={}){let m=Pi(r)&&typeof n?.status=="function"?er(async(E,u,{signal:h,principal:b,digest:w})=>{let v=await n.status({tenant:E,site:u,principal:b,digest:w,command:"site status",revision:r},{signal:h});return tr(v,u)},{share:!1}):void 0;return Qn({auth:e,operations:t,siteStatus:m&&((E,u,h)=>m(E,u,{...h,signal:AbortSignal.any([h.signal,AbortSignal.timeout(12e3)])})),writeStore:o,origin:c,ready:f})}var Bi="private, no-store, no-cache, max-age=0",zi={"cache-control":Bi,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Xi={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},Gi="max-age=31536000",Be="PF_MANAGEMENT_WRITES",yt="test-change",Te=e=>e===yt,rr=(e,t)=>!e||Te(t)?e:Vt(e),Ji=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function ze(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Ji.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function ir(e,t=!1){let n=new Headers(e.headers);for(let[r,o]of Object.entries(zi))n.set(r,o);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",Gi);for(let[r,o]of Object.entries(Xi))n.has(r)||n.set(r,o);return new Response(e.body,{status:e.status,headers:n})}function ge(e,t,n){return ir(Response.json({error:{kind:t}},{status:e}),n)}function or({origin:e,handler:t,accepts:n=()=>!0}){let r=e?.origin.startsWith("http:");return async o=>{if(!e)return ge(503,"origin_not_configured");let c=null;try{c=new URL(o.url).origin}catch{}if(c!==e.origin||!n(o))return ge(421,"wrong_origin",r);try{return ir(await t(o),r)}catch{return ge(503,"unavailable",r)}}}function ar(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function sr(e,t){return e&&t?ar(t(e)):{}}var Ki="self-checked";function cr({ready:e,...t}){return e===Ki?t:ar({...t,ready:e})}var Xe="PF_MANAGEMENT_STORE_ID",Ge="PF_MANAGEMENT_GENERATION";var dr=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var lr=e=>dr(e)||e.some(t=>/^BUNNY[A-Z0-9_]*KEY$/i.test(t)),ur="PF_MANAGEMENT_DB_URL",pr="PF_MANAGEMENT_DB_TOKEN";function Vi({origin:e,driver:t,createStore:n,writes:r,environmentNames:o,...c}={}){if(!Array.isArray(o))return()=>Promise.resolve(ge(503,"environment_unreadable"));if(lr(o))return()=>Promise.resolve(ge(503,"forbidden_credential"));if(c.auth&&(t||n))throw new TypeError("two_stores");let f={...cr(c),...sr(rr(t,r),n)},m=ze(e);return or({origin:m,handler:nr({...f,origin:m,writeStore:Te(r)?f:void 0})})}function fr(e,t){return e.net.http.serve(Vi(t))}var Yi=!0,mr=e=>rt(to(e),Yi),Zi=15e3,Je=e=>({type:"ok",step:e}),Qi=e=>e===null?{type:"null"}:typeof e=="string"?{type:"text",value:e}:{type:"integer",value:String(e)};function eo(e){if(e?.type==="null")return null;if(e?.type==="text"&&typeof e.value=="string")return e.value;let t=e?.type==="integer"?Number(e.value):NaN;if(!Number.isSafeInteger(t))throw new Error("Invalid SQL value");return t}function hr(e){if(!Array.isArray(e?.cols)||!Array.isArray(e.rows)||!Number.isSafeInteger(e.affected_row_count))throw new Error("Invalid SQL result");return{rows:e.rows.map(t=>Object.fromEntries(e.cols.map((n,r)=>[n.name,eo(t[r])]))),changes:e.cols.length?0:e.affected_row_count}}function to({endpoint:e,token:t,fetcher:n=fetch,timeout:r=Zi}){let o=new URL(e);if(o.protocol!=="https:"||o.port||o.username||o.password||o.search||o.hash||o.pathname!=="/v2/pipeline"||!/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(o.hostname)||!t)throw new Error("Invalid Bunny database configuration");async function c(f,m,g){let E=[{stmt:{sql:f}}];for(let{sql:H,params:C}of m)E.push({condition:Je(E.length-1),stmt:{sql:H,args:C.map(Qi)}});let u=E.length;E.push({condition:Je(u-1),stmt:{sql:g}}),g==="COMMIT"&&E.push({condition:{type:"and",conds:[Je(0),{type:"not",cond:Je(u)}]},stmt:{sql:"ROLLBACK"}});let h=await n(o,{method:"POST",redirect:"error",signal:AbortSignal.timeout(r),headers:{authorization:"Bearer "+t,"content-type":"application/json"},body:JSON.stringify({baton:null,requests:[{type:"batch",batch:{steps:E}},{type:"close"}]})});if(h.status===401||h.status===403)throw new L("unavailable");if(!h.ok)throw new Error("Database unavailable");let b=await h.json(),w=b.results?.[0]?.type==="ok"&&b.results[0].response?.type==="batch"?b.results[0].response.result:null,{step_results:v,step_errors:$}=w??{};if(v?.length!==E.length||$?.length!==E.length)throw new Error("Invalid SQL result");return{results:v,errors:$,last:u}}return{work:se.testChange,async atomic(f){if(!Array.isArray(f)||!f.length)throw new L("unavailable");f.forEach(xe);try{let{results:m,errors:g,last:E}=await c("BEGIN IMMEDIATE",f,"COMMIT");if(m[E])return m.slice(1,E).map(hr);if(g[E])throw new Error("Commit failed");let u=g.find(Boolean);throw u?new L(Yt("constraint "+u.message),{cause:u}):new Error("Invalid SQL result")}catch(m){throw m instanceof L?m:new L("unknown",{cause:m})}},async read(f){xe(f);try{let{results:m,last:g}=await c("BEGIN",[f],"ROLLBACK");if(!m[1]||!m[g])throw new Error("Read failed");return{rows:hr(m[1]).rows,changes:0}}catch(m){throw m instanceof L?m:new L("unavailable",{cause:m})}}}}var bt=2,no="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",ro=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),io=`SELECT type, name, tbl_name, trim(replace(replace(replace(${ro}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function oo(e){let{rows:t}=await e.read({sql:io+" ORDER BY type, name",params:[]});if(!t.length)throw new L("unavailable");let n=t.map(o=>[o.type,o.name,o.tbl_name,o.sql]),r=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(r),o=>o.toString(16).padStart(2,"0")).join("")}async function gr(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Er(e){if(await oo(e)!==no)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+bt)}async function ao(e){if(await gr(e)!==bt)throw new Error("unsupported_schema");await Er(e)}async function so(e,{storeId:t,generation:n}){if(!await dn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function yr({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let r;try{r=st(n,{storeId:e,generation:Number(t)})}catch{return{}}let o,c,f=async()=>{await(o??=ao(n).catch(u=>{throw o=void 0,u})),await so(n,{storeId:e,generation:Number(t)})},m=()=>c=f().catch(u=>{throw c=void 0,u}),g=()=>c??m(),E=(u,h)=>typeof u[h]!="function"?Object.fromEntries(Object.keys(u[h]).map(b=>[b,E(u[h],b)])):async(...b)=>(await g(),u[h](...b));return{...Object.fromEntries(Object.keys(r).map(u=>[u,E(r,u)])),ready:m}}}function br(e,{fetcher:t}={}){let n;try{let r=new URL(e(ur)).hostname.toLowerCase();n=mr({endpoint:`https://${r}/v2/pipeline`,token:e(pr),fetcher:t})}catch{}return{driver:n,createStore:yr({storeId:e(Xe),generation:e(Ge)})}}var wr=null;try{wr=Object.keys(Deno.env.toObject())}catch{}var wt=e=>{try{return Deno.env.get(e)}catch{return}};fr(nt,{origin:wt("PF_MANAGEMENT_ORIGIN"),writes:wt(Be),environmentNames:wr,...br(wt)});
