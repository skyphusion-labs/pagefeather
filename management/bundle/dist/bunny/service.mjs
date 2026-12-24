var Pr=Object.defineProperty;var Br=(e,t)=>{for(var n in t)Pr(e,n,{get:t[n],enumerable:!0})};var ct={};Br(ct,{net:()=>jt});var zr=Object.defineProperty,ge=(e,t)=>{for(var n in t)zr(e,n,{get:t[n],enumerable:!0})},jt={};ge(jt,{http:()=>Gt,ip:()=>Ut,socketAddr:()=>Ft,tcp:()=>qt});var qt={};ge(qt,{bind:()=>at,isTcpListener:()=>ot,toString:()=>Yr,unstable_local_addr:()=>Xt,unstable_new:()=>st});var Ht=e=>(e=e.toLowerCase(),e.includes("ios")?"iOS":e==="android"?"Android":e==="darwin"?"MacOS":e==="win32"?"Windows":e==="freebsd"?"FreeBSD":e==="openbsd"?"OpenBSD":e==="linux"?"Linux":e?`Other:${e}`:"Unknown"),it=()=>{if(typeof Bunny<"u")return{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"bunny",runtime_version:"unknown"};if(typeof Deno<"u"&&Deno.build!=null)return{_tag:"_Platform",version:"0.13.0",name:Ht(Deno.build.os),runtime:"deno",runtime_version:typeof Deno.version=="string"?Deno.version:Deno.version?.deno??"unknown"};let e=globalThis.process;return Object.prototype.toString.call(typeof e<"u"?e:0)==="[object process]"?{_tag:"_Platform",version:"0.13.0",name:Ht(e.platform),runtime:"node",runtime_version:e.version}:{_tag:"_Platform",version:"0.13.0",name:"Unknown",runtime:"unknown",runtime_version:"unknown"}},Ft={};ge(Ft,{InvalidAddr:()=>Vr,isV4:()=>zt,v4:()=>oe});var oe={};ge(oe,{ip:()=>Gr,port:()=>Xr,tryFromString:()=>Jr});var Ut={};ge(Ut,{toString:()=>Pt,tryParseFromString:()=>Bt});function Pt(e){return`${e[0]}.${e[1]}.${e[2]}.${e[3]}`}function Bt(e){let t=e.split(".").map(Number);return t.length!==4||t.some(n=>isNaN(n)||n<0||n>255)?new SyntaxError("Invalid IP address"):[t[0],t[1],t[2],t[3]]}function Xr(e){return e.port}function Gr(e){return e.ip}function Jr(e){let t=e.split(":");if(t.length!==2)return new SyntaxError("Invalid SocketAddrV4 address");let n=Bt(t[0]);if(n instanceof SyntaxError)return n;let r=Number(t[1]);return isNaN(r)||r<0||r>65535?new SyntaxError("Invalid Port"):{_tag:"SocketAddrV4",port:r,ip:n}}function zt(e){return e._tag==="SocketAddrV4"}var Kr=Symbol("invalidAddr"),Vr=class extends Error{_guard=Kr;constructor(e){super(e),this.name="InvalidAddr"}toString(){return`${this.name}: ${this.message}`}};function ot(e){return e instanceof Object&&e._tag==="TcpListener"}function Xt(e){return e.addr}function Yr(e){switch(e.addr._tag){case"SocketAddrV4":return`${oe.ip(e.addr).join(".")}:${oe.port(e.addr)}`;case"NoAddr":return"No addr associated to this listener. You should be running in a controlled environment."}}function st(){switch(it().runtime){case"bunny":return{_tag:"TcpListener",addr:{_tag:"NoAddr"}};default:return{_tag:"TcpListener",addr:{_tag:"SocketAddrV4",port:8080,ip:[127,0,0,1]}}}}function at(e){return{_tag:"TcpListener",addr:e}}var Gt={};ge(Gt,{internal_buildPullZoneHandler:()=>Jt,serve:()=>Vt,servePullZone:()=>Qr});var Zr={get:()=>{}},To=new Proxy({},Zr);function Ce(e){return e instanceof Response}function Wt(e){return e instanceof Request}function Jt(e,t,n="node"){let r=async(c,l)=>{let f={status:c.status,statusText:c.statusText,headers:l};if(n==="node"&&l.get("content-type")==="text/html"&&c.body!==null){let E=await c.text();return l.delete("content-encoding"),new Response(E,f)}return new Response(c.body,f)};return async c=>{let l=new URL(c.url),f=new URL(e);l.protocol=f.protocol,l.hostname=f.hostname,l.port=f.port;let E=new Request(l,c);for(let m of t.onClientRequest){let A=await m({request:E});if(Ce(A))return A;Wt(A)&&(E=A)}let b,h=!1;for(let m of t.onOriginRequest){let A=await m({request:E});if(Ce(A)){b=A,h=!0;break}Wt(A)&&(E=A)}b===void 0&&(b=await fetch(E));let p=new Headers;for(let[m,A]of b.headers.entries())p.set(m,A);let g=await r(b,p);if(!h)for(let m of t.onOriginResponse){let A=await m({request:E,response:g});Ce(A)&&(g=A)}for(let m of t.onClientResponse){let A=await m({request:E,response:g});Ce(A)&&(g=A)}return g}}function Kt(e){if(typeof e=="object"&&e!==null){let t=e.port;return t!==void 0&&typeof t=="number"&&e.hostname!==void 0}return!1}function Vt(e,t){let n,r;if(Kt(e)){let l=oe.tryFromString(`${e.hostname}:${e.port}`);if(l instanceof Error)throw l;r=at(l),n=t}else ot(e)?(n=t,r=e):(n=e,r=st());if(n===void 0)throw new Error("An issue happened.");switch(it().runtime){case"bunny":return Bunny.v1.serve(n),{};case"node":return(void 0)(r,n);case"deno":{let l=Xt(r);if(!zt(l))throw new Error("An issue happened with the addr.");let f=oe.port(l),E=Pt(oe.ip(l));return Deno.serve({port:f,hostname:E},n),{}}case"unknown":return{}}}function Qr(e,t){let n,r={url:"https://bunny.net"};if(t&&(r=t),Kt(e)){let p=oe.tryFromString(`${e.hostname}:${e.port}`);if(p instanceof Error)throw p;n=at(p)}else ot(e)?n=e:(e&&(r=e),n=st());let c=[],l=[],f=[],E=[],b=it();switch(b.runtime){case"bunny":{Bunny.v1.registerMiddlewares({onOriginRequest:c,onOriginResponse:l,onClientRequest:f,onClientResponse:E});break}default:{let p=Jt(r.url,{onClientRequest:f,onOriginRequest:c,onOriginResponse:l,onClientResponse:E},b.runtime==="node"?"node":"deno");Vt(n,p)}}let h={};return h.onOriginResponse=p=>(l.push(p),h),h.onOriginRequest=p=>(c.push(p),h),h.onClientResponse=p=>(E.push(p),h),h.onClientRequest=p=>(f.push(p),h),h}var S=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change",siteAdd:"sites.add",siteAddApprove:"sites.add.approve"}),Le=Object.freeze([S.siteAdd,S.siteAddApprove]),Me=Object.freeze([S.packagesWrite,S.testChange]),me=Object.freeze([S.write,S.restore,S.remove,S.deleteData,S.siteAdd]),Se=JSON.stringify({command:"test-change"}),Yt=e=>JSON.stringify({command:"site-add",name:e}),ei=new Map([["write",S.write],["restore",S.restore],["remove",S.remove],["delete_data",S.deleteData],["site-add",S.siteAdd]]);function Zt(e){try{return ei.get(JSON.parse(e)?.command)??null}catch{return null}}var ti=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function Ne(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:ti.has(e.error?.kind)?e.error.kind:"execution"}),t}var Qt=Object.freeze(["probe","reservation","database","bucket","kv","packs","script","route","install"]);function en(e,t,n){let r=n?.steps;return!n||Object.keys(n).length!==1||!Array.isArray(r)||new Set(r).size!==r.length||!r.every(c=>Qt.includes(c))?null:{site:e,state:t,steps:Qt.filter(c=>r.includes(c))}}async function _e(e,t,n,r){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let c=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),l=Array.from(new Uint8Array(c),f=>f.toString(16).padStart(2,"0")).join("");return await nn(e,l,n,r)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function tn(e,t,n,r){let c,l=await _e({async lookup(f){let E=await e.lookup(f);return c=E?.grants,Array.isArray(c)?{...E,grants:[...c,{site:null,action:"caller"}]}:E}},t,{tenant:n,site:null,action:"caller"},r);return l.allowed?{...l,grants:c}:l}async function nn(e,t,{tenant:n,site:r,action:c},l){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(l??Date.now()))return{allowed:!1,kind:"unauthenticated"};let E=b=>typeof b=="string"&&b.length>0;return!E(f.tenant)||!E(f.principal)||!Array.isArray(f.grants)||f.grants.some(b=>!b||typeof b!="object"||!E(b.action)||!(b.site===null||E(b.site)))?{allowed:!1,kind:"store_unavailable"}:!E(n)||f.tenant!==n||!E(c)||!(r===null||E(r))||!f.grants.some(b=>b.action===c&&b.site===r)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}function rn(e,t,{limit:n=50,cursor:r=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let c=null;if(r!==null){if(typeof r!="string"||r.length>256||!/^[A-Za-z0-9_-]+$/.test(r))throw new Error("Invalid cursor");try{c=JSON.parse(atob(r.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(c)||c.length!==2||!Number.isSafeInteger(c[0])||typeof c[1]!="string"||!/^[a-f0-9-]{36}$/.test(c[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(c?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...c?[c[0],c[0],c[1]]:[],n+1],page(l){let f=l.slice(0,n),E=f.at(-1);return{operations:f,nextCursor:l.length<=n?null:btoa(JSON.stringify([E.created,E.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function on(e,t=""){return{async sites(n){return(await e("SELECT id FROM sites WHERE tenant = ? ORDER BY id",[n])).map(r=>r.id)},async lookup(n){let r=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(r.length!==1)return null;let c=r[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(c,f)))throw new Error("Invalid token row");let l=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[c.tenant,c.principal]);return{tenant:c.tenant,principal:c.principal,expiresAt:c.expires_at,revokedAt:c.revoked_at,grants:l}}}}var ae=Object.freeze({any:"any",testChange:"test-change"}),H=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function He(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new H("unavailable",{cause:new Error("Invalid statement")});return e}var sn=new WeakSet;function a(e,...t){let n=e[0],r=[];t.forEach((l,f)=>{if(l!==null&&typeof l=="object"){if(!sn.has(l))throw new Error("Invalid SQL value");n+=l.sql,r.push(...l.params)}else n+="?",r.push(l);n+=e[f+1]});let c=Object.freeze({sql:n,params:Object.freeze(r)});return sn.add(c),c}var $=a`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,ni=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function ri(e){let t=He(e).sql.replace(ni," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new H("unavailable",{cause:new Error("This statement is not a read")});return e}function dt(e,t){return Object.freeze({work:e.work,read:async n=>e.read(ri(n)),atomic:async n=>{if(t!==!0)throw new H("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var an=e=>dt(e,!1),cn=e=>/constraint/i.test(e)?"unavailable":"unknown";var Z=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),ii=5,oi=20,si=60,ai=5,ci=15,dn=36e5,di=10,li=5,ui=2,pi=Object.freeze(["site-add"]),ln=Object.freeze({nothing_left:Object.freeze(["refused","failed"]),site_answers:Object.freeze(["completed"]),left_as_named:Object.freeze(["refused","failed","partial"])}),fi=10,Ei=864e5,hi=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),yn=Object.values(S),gi=[S.operationsRead,S.siteRead,S.preflight,S.approve,S.siteAddApprove],mi=yn.filter(e=>!gi.includes(e)),yi=["completed","refused","failed","partial"],bi={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:hi,action:e=>yn.includes(e),writeAction:e=>mi.includes(e),outcome:e=>yi.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function _(e,t){for(let[n,r]of Object.entries(t))if(!bi[r](e?.[n]))throw new Error("Invalid store input: "+n)}function ye(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return a`${$} + ${e}`}async function Ue(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function pt(e){return(await Ue(e)).slice(0,16).match(/.{4}/g).join("-")}var bn=e=>Ue(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),Ai=(e,t)=>Ue(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),wi=Object.freeze({count:0,last:null,full:null});async function Si({count:e,last:t,full:n},r){return r.previous!==t?{reason:"previous"}:r.digest!==await bn(r)?{reason:"digest"}:{count:e+1,last:r.digest,full:await Ai(n,r)}}var ut=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),An=e=>a([`(${e.map(t=>`'${t}'`).join(", ")})`]),Fe=a`(SELECT event FROM audit WHERE event IN ${An(Object.keys(ut))} ORDER BY seq DESC LIMIT 1)`,un=a`COALESCE(${Fe}, 'none') NOT IN ${An(Object.keys(ut).filter(e=>ut[e]))}`,pn=a`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,fn=e=>({optional:a`UPDATE tokens SET revoked_at = ${$} WHERE revoked_at IS NULL AND ${e}`}),We=e=>a`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,Y=()=>crypto.randomUUID(),G=(...e)=>e.reduce((t,n)=>a`${t} AND ${n}`),wn=a`(${Le[0]}, ${Le[1]})`,En=e=>a`CASE ${e} WHEN ${S.siteAdd} THEN ${S.siteAddApprove}
  ELSE ${S.approve} END`,ce=(e,t,n)=>a`EXISTS (SELECT 1 FROM sites s
  WHERE s.tenant = ${e} AND s.id = ${t} AND s.state = ${n})`,ke=({token:e,tenant:t,principal:n,site:r,action:c})=>a`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${$} AND g.action = ${c}
    AND CASE WHEN g.action IN ${wn} THEN g.site IS NULL ELSE g.site = ${r} END)`,hn=e=>a`(SELECT principal FROM tokens WHERE digest = ${e})`,lt=ke({token:a`o.requester_token`,tenant:a`o.tenant`,principal:a`o.principal`,site:a`o.site`,action:a`o.required_action`}),Ni=a`(${Me[0]}, ${Me[1]})`,gn=a`o.required_action IN (${me[0]}, ${me[1]},
  ${me[2]}, ${me[3]}, ${me[4]})`,_i=a`CASE o.required_action WHEN ${S.siteAdd}
  THEN ${ce(a`o.tenant`,a`o.site`,"pending")}
    AND NOT EXISTS (SELECT 1 FROM operations r WHERE r.tenant = o.tenant AND r.state IN ('running', 'unknown')
      AND r.required_action = ${S.siteAdd})
    AND (SELECT count(*) FROM operations r WHERE r.state = 'running'
      AND r.required_action = ${S.siteAdd}) < ${ui}
  ELSE ${ce(a`o.tenant`,a`o.site`,"active")} END`,ki=a`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,je=a`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Ni}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,qe=a`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${$}`,mn=a`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Sn(e,{storeId:t,generation:n}){let r=await ft(e,{storeId:t,generation:n}).writers.get();return r?.store_id===t&&r.generation===n}function Ti(e,{storeId:t,generation:n,commands:r=[]}){if(_({storeId:t,generation:n},{storeId:"id",generation:"positive"}),!Array.isArray(r)||!r.every(s=>pi.includes(s)))throw new Error("Invalid store input: commands");let c=Number(r.includes("site-add")),l=a`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:f}=e,E=(s,o)=>f===ae.any||f===ae.testChange&&s===S.testChange&&o===Se,b=f===ae.any?a`(o.required_action <> ${S.siteAdd} OR ${c} = 1)`:f===ae.testChange?a`o.required_action = ${S.testChange} AND o.request = ${Se}`:a`1 = 0`,h=async s=>(await e.read(s)).rows,p=async s=>(await h(s))[0]??null;async function g({claimId:s,event:o,tenant:i=null,site:d=null,subject:u,actor:y},w,N,T){_({claimId:s},{claimId:"uuid"}),typeof y=="string"?(_({actor:y},{actor:"id"}),y="operator:"+y):y=y.kind+":"+y.name;let D=await bn({claim_id:s,event:o,tenant:i,site:d,subject:u,actor:y}),I=a`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${s})`,x=[a`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${s}, ${i}, ${d}, ${o}, ${u}, ${y}, ${$}, ${D},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${T} AND ${w}`,a`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${I}`];for(let te of N(I,s)){if(te.optional){x.push(te.optional);continue}x.push(te,a`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${I}`)}let X;try{X=await e.atomic(x)}catch(te){if(!(te instanceof H)||te.kind!=="unavailable")return{kind:"unknown",claimId:s};try{return{kind:(await p(a`SELECT digest FROM audit WHERE claim_id = ${s}`))?.digest===D?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:s}}}let ee=Array.isArray(X)&&X.length===x.length?X[0]?.changes:null;return ee===1?{kind:"won",claimId:s}:ee===0?{kind:"refused"}:{kind:"unknown",claimId:s}}async function m(s,o,i,d=l){let u=await g(s,o,i,d);return u.kind==="stored"?{kind:"unknown",claimId:s.claimId}:u}let A={tenant:"id",site:"id"},k=(s,o,i,d)=>a`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${i} AND o.tenant = ${s} AND o.site = ${o} AND ${d})`,v={add({claimId:s,actor:o,tenant:i}){return _({actor:o,tenant:i},{actor:"id",tenant:"id"}),m({claimId:s,event:"tenant.add",tenant:i,subject:i,actor:o},a`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${i})`,d=>[a`INSERT INTO tenants (id) SELECT ${i} WHERE ${d}`])},list:()=>h(a`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${$}) AS tokens
      FROM tenants t ORDER BY t.id`)},W=s=>a`EXISTS (SELECT 1 FROM tenants WHERE id = ${s})`,M={add({claimId:s,actor:o,tenant:i,principal:d}){return _({actor:o,tenant:i,principal:d},{actor:"id",tenant:"id",principal:"id"}),m({claimId:s,event:"principal.add",tenant:i,subject:d,actor:o},a`${W(i)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${d})`,u=>[a`INSERT INTO principals (tenant, id) SELECT ${i}, ${d} WHERE ${u}`])}},U={add({claimId:s,actor:o,tenant:i,site:d}){return _({actor:o,tenant:i,site:d},{actor:"id",...A}),m({claimId:s,event:"site.add",tenant:i,site:d,subject:d,actor:o},a`${W(i)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${d})`,u=>[a`INSERT INTO sites (tenant, id) SELECT ${i}, ${d} WHERE ${u}`])},list:s=>h(a`SELECT tenant, id, state FROM sites WHERE tenant = ${s} ORDER BY id`)},P={issue({claimId:s,actor:o,tenant:i,principal:d,digest:u,ttl:y}){_({actor:o,tenant:i,principal:d,digest:u},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let w=ye(y,Z.token);return m({claimId:s,event:"token.issue",tenant:i,subject:u,actor:o},a`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${d})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${u})`,N=>[a`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${u}, ${i}, ${d}, ${w} WHERE ${N}`])},revoke({claimId:s,actor:o,tenant:i,digest:d}){return _({actor:o,tenant:i,digest:d},{actor:"id",tenant:"id",digest:"digest"}),m({claimId:s,event:"token.revoke",tenant:i,subject:d,actor:o},a`EXISTS (SELECT 1 FROM tokens WHERE digest = ${d} AND tenant = ${i} AND revoked_at IS NULL)`,u=>[a`UPDATE tokens SET revoked_at = ${$} WHERE digest = ${d} AND ${u}`])},list:s=>h(a`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${s} ORDER BY t.principal, t.digest`)};function B({actor:s,tenant:o,principal:i,site:d,action:u}){return _({actor:s,tenant:o,principal:i,action:u},{actor:"id",tenant:"id",principal:"id",action:"action"}),d!==null&&_({site:d},{site:"id"}),{subject:JSON.stringify([i,d,u]),match:a`tenant = ${o} AND principal = ${i} AND site IS ${d} AND action = ${u}`}}let q={list:(s,o)=>h(a`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${s} AND site IS ${o} ORDER BY principal, action`),add(s){let{claimId:o,actor:i,tenant:d,principal:u,site:y,action:w}=s,{subject:N,match:T}=B(s);return m({claimId:o,event:"grant.add",tenant:d,site:y,subject:N,actor:i},a`EXISTS (SELECT 1 FROM principals WHERE tenant = ${d} AND id = ${u})
          AND (${y} IS NULL OR ${ce(d,y,"active")})
          AND ${+(y===null||!Le.includes(w))} = 1
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${T})`,D=>[a`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${d}, ${u}, ${y}, ${w} WHERE ${D}`])},remove(s){let{claimId:o,actor:i,tenant:d,site:u}=s,{subject:y,match:w}=B(s);return m({claimId:o,event:"grant.remove",tenant:d,site:u,subject:y,actor:i},a`EXISTS (SELECT 1 FROM grants WHERE ${w})`,N=>[a`DELETE FROM grants WHERE ${w} AND ${N}`])}},re={get:(s,o)=>p(a`SELECT * FROM enrollments WHERE tenant = ${s} AND site = ${o}`),set({claimId:s,actor:o,tenant:i,site:d,adminOrigin:u,state:y,expectedRevision:w,resume:N=!1}){if(_({actor:o,tenant:i,site:d,adminOrigin:u,expectedRevision:w},{actor:"id",...A,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(y)||N&&y!=="active")throw new Error("Invalid store input: state");return m({claimId:s,event:"enrollment."+(N?"resumed":y),tenant:i,site:d,subject:u,actor:o},G(a`${ce(i,d,"active")}
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${i} AND site = ${d}), 0) = ${w}`,...N?[a`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${d}
            AND state = 'suspended' AND admin_origin = ${u})`]:[]),T=>[a`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${i}, ${d}, ${u}, 1, ${y} WHERE ${T}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},z={get:(s,o)=>p(a`SELECT * FROM policies WHERE tenant = ${s} AND site = ${o}`),set({claimId:s,actor:o,tenant:i,site:d,selfConfirm:u,expectedRevision:y}){return _({actor:o,tenant:i,site:d,selfConfirm:u,expectedRevision:y},{actor:"id",...A,selfConfirm:"flag",expectedRevision:"count"}),m({claimId:s,event:"policy.set",tenant:i,site:d,subject:"self_confirm="+u,actor:o},a`${ce(i,d,"active")}
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${i} AND site = ${d}), 0) = ${y}`,w=>[a`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${i}, ${d}, 1, ${Number(u)} WHERE ${w}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},F=(s,o,i,d)=>({optional:a`DELETE FROM sites
    WHERE tenant = ${s} AND id = ${o} AND state = 'pending' AND ${d}
      AND EXISTS (SELECT 1 FROM operations o WHERE o.id = ${i}
        AND o.required_action = ${S.siteAdd} AND o.run_claim IS NULL)`}),V=({claimId:s,actor:o,tenant:i,site:d,operationId:u})=>m({claimId:s,event:"operation.expire",tenant:i,site:d,subject:u,actor:o},k(i,d,u,a`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${$})`),y=>[a`UPDATE operations SET state = 'expired', updated = ${$} WHERE id = ${u} AND ${y}`,F(i,d,u,y)]);async function O(s,o){try{let i=await p(a`SELECT id FROM operations WHERE tenant = ${s} AND site = ${o}
        AND state = 'queued' AND required_action = ${S.siteAdd} AND expires_at <= ${$}`);i&&await V({claimId:Y(),actor:{kind:"service",name:"site-add"},tenant:s,site:o,operationId:i.id})}catch{}}let j={get:(s,o,i)=>p(a`SELECT * FROM operations WHERE tenant = ${s} AND site = ${o} AND id = ${i}`),async historyPage(s,o,i){let d=rn(s,o,i);return d.page(await h(d))},async submit({claimId:s,tenant:o,site:i,key:d,request:u,action:y,requesterDigest:w,ttl:N,changeId:T=null,enrollmentRevision:D=null,policyRevision:I=null}){_({tenant:o,site:i,key:d,request:u,action:y,requesterDigest:w},{...A,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let x=Me.includes(y);if(Zt(u)!==(x?null:y))throw new Error("Invalid store input: action");if(x)_({changeId:T,enrollmentRevision:D,policyRevision:I},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(T!==null||D!==null||I!==null)throw new Error("Invalid store input: changeId");let X=y===S.siteAdd;if(X&&u!==Yt(i))throw new Error("Invalid store input: request");let ee=ye(N,Z.operation);if(!E(y,u))return{kind:"unsupported"};let te=await Ue(JSON.stringify([i,u])),ne=hn(w),Ct=ke({token:w,tenant:o,principal:ne,site:i,action:y}),we=[Ct,a`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${o} AND principal = ${ne} AND key = ${d})`];X?we.push(a`${c} = 1`,a`NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${o} AND id = ${i})`):we.push(ce(o,i,"active")),x&&we.push(a`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${o} AND site = ${i} AND change_id = ${T})`,a`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${o} AND site = ${i}
            AND state = 'active' AND revision = ${D})`,a`EXISTS (SELECT 1 FROM policies WHERE tenant = ${o} AND site = ${i} AND revision = ${I})`);let Lt=a`tenant = ${o} AND state = 'queued' AND expires_at > ${$}`,Oe=a`tenant = ${o} AND created > ${$} - ${dn}`,tt=a`principal = ${ne}`,Mt=a`expires_at - ${$}`,xe=a`created + ${dn} - ${$}`,nt=[[Lt,Mt,oi],[Oe,xe,si],[G(Lt,tt),Mt,ai],[G(Oe,tt),xe,ci]];if(X){let L=a`required_action = ${S.siteAdd}`;nt.push([G(Oe,L),xe,di],[G(Oe,tt,L),xe,li])}let Fr=G(...nt.map(([L,,he])=>a`(SELECT count(*) FROM operations WHERE ${L}) < ${he}`)),Ur=nt.map(([L,he,Ie])=>a`coalesce((SELECT ${he} FROM operations WHERE ${L} ORDER BY 1 DESC LIMIT 1 OFFSET ${Ie-1}), 0)`).reduce((L,he)=>a`${L}, ${he}`);await j.completeLeftTest({tenant:o,site:i}),X&&await O(o,i);let Ee=await g({claimId:s,event:"operation.submit",tenant:o,site:i,subject:s,actor:{kind:"token",name:w}},G(...we,Fr),L=>[...X?[a`INSERT INTO sites (tenant, id, state) SELECT ${o}, ${i}, 'pending' WHERE ${L}`]:[],a`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${s}, ${o}, ${ne}, ${i}, ${d}, ${te}, 'queued', ${$}, ${$},
          ${u}, ${y}, ${w}, ${ee}, ${T}, ${D}, ${I}
        WHERE ${L}`],l);if(!["refused","stored"].includes(Ee.kind))return Ee;let rt=Ee.kind==="stored"?{kind:"unknown",claimId:s}:Ee;try{let L=await p(a`SELECT * FROM operations WHERE tenant = ${o} AND principal = ${ne}
          AND key = ${d} AND ${Ct}`);if(!L){let Ie=Ee.kind==="refused"&&await p(a`SELECT max(${Ur}) AS wait WHERE ${G(...we)}`);return Ie?.wait>0?{kind:"limited",retryAfter:Ie.wait}:rt}return L.digest===te&&L.required_action===y&&L.requester_token===w&&L.change_id===T?{kind:"existing",operation:L}:{kind:"conflict"}}catch{return rt===Ee?{kind:"unavailable"}:rt}},cancel({claimId:s,tenant:o,site:i,operationId:d,requesterDigest:u}){_({tenant:o,site:i,operationId:d,requesterDigest:u},{...A,operationId:"uuid",requesterDigest:"digest"});let y=ke({token:u,tenant:o,principal:a`o.principal`,site:i,action:a`o.required_action`});return m({claimId:s,event:"operation.cancel",tenant:o,site:i,subject:d,actor:{kind:"token",name:u}},k(o,i,d,a`o.state = 'queued' AND ${y}`),w=>[a`UPDATE operations SET state = 'cancelled', updated = ${$} WHERE id = ${d} AND ${w}`,F(o,i,d,w)])},expire({claimId:s,actor:o,tenant:i,site:d,operationId:u}){return _({actor:o,tenant:i,site:d,operationId:u},{actor:"id",...A,operationId:"uuid"}),V({claimId:s,actor:o,tenant:i,site:d,operationId:u})},claim({claimId:s,tenant:o,site:i,operationId:d,approvalId:u,configRevision:y}){_({tenant:o,site:i,operationId:d,approvalId:u,configRevision:y},{...A,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let w=ke({token:a`a.approver_token`,tenant:a`a.tenant`,principal:a`a.approver`,site:a`a.site`,action:En(a`a.action`)});return m({claimId:s,event:"operation.claim",tenant:o,site:i,subject:d,actor:{kind:"approval",name:u}},k(o,i,d,G(b,gn,qe,lt,je,mn,_i,a`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${u} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${$}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${y}
          AND ${w})`)),N=>[a`UPDATE approvals SET consumed_at = ${$}, consumed_claim = ${s}
          WHERE id = ${u} AND consumed_at IS NULL AND ${N}`,a`UPDATE operations SET state = 'running', run_claim = ${s}, updated = ${$}
          WHERE id = ${d} AND state = 'queued' AND ${N}`])},finish({claimId:s,actor:o,tenant:i,site:d,operationId:u,runClaimId:y,state:w,result:N}){_({actor:o,tenant:i,site:d,operationId:u,runClaimId:y},{actor:"id",...A,operationId:"uuid",runClaimId:"uuid"}),w!=="unknown"&&_({state:w},{state:"outcome"});let T=N!==null&&typeof N=="object"&&"steps"in N&&!("code"in N),D=T?en(d,w,N):Ne(N);if(T&&!D)throw new Error("Invalid store input: result");if(T&&w!=="unknown"&&D.steps.length===0!=(w==="refused"||w==="failed"))throw new Error("Invalid store input: result");let I=T?a`o.required_action = ${S.siteAdd}`:N===null&&w==="unknown"?a`1 = 1`:a`o.required_action <> ${S.siteAdd}`;return m({claimId:s,event:"operation."+w,tenant:i,site:d,subject:u,actor:o},k(i,d,u,a`o.state = 'running' AND o.run_claim = ${y} AND ${I}`),x=>[a`UPDATE operations SET state = ${w}, result = ${JSON.stringify(D)}, updated = ${$}
          WHERE id = ${u} AND state = 'running' AND ${x}`,...T&&w==="completed"?[a`UPDATE sites SET state = 'active'
            WHERE tenant = ${i} AND id = ${d} AND ${x}`]:[]])},completeTest({claimId:s,tenant:o,site:i,operationId:d,runClaimId:u}){return _({tenant:o,site:i,operationId:d,runClaimId:u},{...A,operationId:"uuid",runClaimId:"uuid"}),m({claimId:s,event:"operation.completed",tenant:o,site:i,subject:d,actor:{kind:"service",name:"test-change"}},k(o,i,d,a`o.state = 'running' AND o.run_claim = ${u}
        AND o.required_action = ${S.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),y=>[a`UPDATE operations SET state = 'completed', result = ${JSON.stringify(Ne({code:0,ok:!0}))},
        updated = ${$} WHERE id = ${d} AND state = 'running' AND ${y}`])},async completeLeftTest({tenant:s,site:o}){_({tenant:s,site:o},A);try{let i=await p(a`SELECT id, run_claim FROM operations WHERE tenant = ${s} AND site = ${o}
          AND state = 'running' AND required_action = ${S.testChange}`);return i?await j.completeTest({claimId:Y(),tenant:s,site:o,operationId:i.id,runClaimId:i.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:s,actor:o,tenant:i,site:d,operationId:u}){return _({actor:o,tenant:i,site:d,operationId:u},{actor:"id",...A,operationId:"uuid"}),m({claimId:s,event:"operation.recover",tenant:i,site:d,subject:u,actor:o},k(i,d,u,a`o.state = 'running'`),y=>[a`UPDATE operations SET state = 'unknown', updated = ${$}
          WHERE id = ${u} AND state = 'running' AND ${y}`])},async recoverAdds({actor:s}){_({actor:s},{actor:"id"});let o;try{o=await h(a`SELECT tenant, site, id FROM operations WHERE state = 'running'
          AND required_action = ${S.siteAdd} ORDER BY created, id`)}catch{return{kind:"unavailable"}}let i=[],d=[];for(let{tenant:u,site:y,id:w}of o){let{kind:N}=await j.recover({claimId:Y(),actor:s,tenant:u,site:y,operationId:w});(N==="won"?i:d).push(w)}return{kind:"done",recovered:i,left:d}},settle({claimId:s,actor:o,tenant:i,site:d,operationId:u,state:y,evidence:w=null}){if(_({actor:o,tenant:i,site:d,operationId:u,state:y},{actor:"id",...A,operationId:"uuid",state:"outcome"}),w===null)return m({claimId:s,event:"operation.settle",tenant:i,site:d,subject:u,actor:o},k(i,d,u,a`o.state = 'unknown' AND o.required_action IS NOT ${S.siteAdd}`),T=>[a`UPDATE operations SET state = ${y}, updated = ${$}
            WHERE id = ${u} AND state = 'unknown' AND ${T}`]);if(!Object.hasOwn(ln,w)||!ln[w].includes(y))throw new Error("Invalid store input: evidence");let N=a`NOT EXISTS (SELECT 1 FROM audit e WHERE e.subject = o.id
        AND e.event IN ('operation.settle.refused.nothing_left', 'operation.settle.failed.nothing_left'))`;return m({claimId:s,event:"operation.settle."+y+"."+w,tenant:i,site:d,subject:u,actor:o},k(i,d,u,G(a`o.required_action = ${S.siteAdd}
        AND o.state IN ('unknown', 'refused', 'failed', 'partial')`,ce(a`o.tenant`,a`o.site`,"pending"),N)),T=>[a`UPDATE operations SET state = ${y}, updated = ${$},
          result = CASE WHEN result IS NULL OR result = 'null' THEN result ELSE json_set(result, '$.state', ${y}) END
          WHERE id = ${u} AND ${T}`,...w==="nothing_left"?[a`DELETE FROM sites
          WHERE tenant = ${i} AND id = ${d} AND state = 'pending' AND ${T}`]:[],...w==="site_answers"?[a`UPDATE sites SET state = 'active'
          WHERE tenant = ${i} AND id = ${d} AND ${T}`]:[]])},async getAdd({tenant:s,operationId:o,callerDigest:i}){return _({tenant:s,operationId:o,callerDigest:i},{tenant:"id",operationId:"uuid",callerDigest:"digest"}),p(a`SELECT o.id, o.tenant, o.site, o.state, o.digest, o.request, o.result, o.created, o.updated, o.expires_at
        FROM operations o WHERE o.id = ${o} AND o.tenant = ${s} AND o.required_action = ${S.siteAdd}
          AND EXISTS (SELECT 1 FROM tokens t WHERE t.digest = ${i} AND t.tenant = o.tenant
            AND t.revoked_at IS NULL AND t.expires_at > ${$}
            AND (t.principal = o.principal OR EXISTS (SELECT 1 FROM grants g WHERE g.tenant = t.tenant
              AND g.principal = t.principal AND g.site IS NULL AND g.action IN ${wn})))`)}},Cr={issue({claimId:s,tenant:o,site:i,operationId:d,approverDigest:u,configRevision:y,ttl:w,digest:N=null}){_({tenant:o,site:i,operationId:d,approverDigest:u,configRevision:y},{...A,operationId:"uuid",approverDigest:"digest",configRevision:"id"}),N!==null&&_({digest:N},{digest:"digest"});let T=ye(w,Z.approval),D=hn(u);return m({claimId:s,event:"approval.issue",tenant:o,site:i,subject:d,actor:{kind:"token",name:u}},k(o,i,d,G(b,qe,gn,lt,je,ke({token:u,tenant:o,principal:D,site:i,action:En(a`o.required_action`)}),a`${D} <> o.principal`,a`(o.digest = ${N} OR (${N} IS NULL AND o.required_action <> ${S.siteAdd}))`)),I=>[a`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${s}, ${D}, o.principal, o.tenant, o.site, o.id, ${T},
            o.digest, ${y}, o.required_action, o.requester_token, ${u}
          FROM operations o WHERE o.id = ${d} AND ${I}`])}},Rt=(s,o,i)=>a`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${s} AND e.site = ${o} AND e.state = 'active' AND e.revision = ${i})`,$t=(s,o,i)=>a`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${i} AND l.tenant = ${s} AND l.site = ${o} AND l.used_claim IS NULL
      AND l.expires_at > ${$} AND ${Rt(s,o,a`l.enrollment_revision`)})`,vt=(s,o,i)=>a`UPDATE challenges SET used_claim = ${o}
    WHERE digest = ${s} AND used_claim IS NULL AND ${i}`;function Dt(s,o){let{claimId:i,tenant:d,site:u,operationId:y,challengeDigest:w,credentialId:N,signCount:T,backupState:D}=o;_({tenant:d,site:u,operationId:y,challengeDigest:w,credentialId:N,signCount:T,backupState:D},{...A,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let I=s==="confirm",x=a`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${N} AND k.enabled = 1
      AND (${T} > k.sign_count OR (${T} = 0 AND k.sign_count = 0)))`,X=a`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${w}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${s} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${$})`,ee=[qe,je,x,X],te=a`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${N} AND g.action = o.required_action)`;return I&&ee.push(b,ki,te,lt,mn),m({claimId:i,event:"operation."+s,tenant:d,site:u,subject:y,actor:{kind:"passkey",name:N}},k(d,u,y,G(...ee)),ne=>[vt(w,i,ne),a`UPDATE passkeys SET sign_count = ${T}, backup_state = ${Number(D)}
        WHERE tenant = ${d} AND site = ${u} AND credential_id = ${N} AND ${ne}`,I?a`UPDATE operations SET state = 'running', run_claim = ${i}, updated = ${$}
          WHERE id = ${y} AND state = 'queued' AND ${ne}`:a`UPDATE operations SET state = 'refused', updated = ${$}
          WHERE id = ${y} AND state = 'queued' AND ${ne}`])}let Ot=s=>a`${s} AND used_claim IS NULL AND expires_at > ${$}`,et=s=>a`(SELECT count(*) FROM challenges WHERE ${Ot(s)}) < ${ii}`,xt=s=>({optional:a`DELETE FROM challenges WHERE ${s} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${$} ORDER BY expires_at LIMIT ${fi})`}),Lr={issue({claimId:s,actor:o,tenant:i,site:d,purpose:u,digest:y,ttl:w,operationId:N=null,linkDigest:T=null}){_({actor:o,tenant:i,site:d,digest:y},{actor:"id",...A,digest:"digest"});let D=ye(w,Z.challenge),I={claimId:s,event:"challenge."+u,tenant:i,site:d,subject:y,actor:{kind:"page",name:o}};if(u==="register"&&N===null)return _({linkDigest:T},{linkDigest:"digest"}),m(I,a`${$t(i,d,T)} AND ${et(a`link_digest = ${T}`)}`,x=>[xt(x),a`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${y}, l.tenant, l.site, ${u}, l.digest, l.enrollment_revision, ${D}
            FROM registration_links l WHERE l.digest = ${T} AND ${x}`]);if(!["confirm","refuse"].includes(u)||T!==null)throw new Error("Invalid store input: purpose");return _({operationId:N},{operationId:"uuid"}),m(I,k(i,d,N,G(qe,je,a`o.enrollment_revision IS NOT NULL`,et(a`operation_id = ${N}`))),x=>[xt(x),a`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${y}, o.tenant, o.site, ${u}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${D}
          FROM operations o WHERE o.id = ${N} AND ${x}`])},async retryAfter(s,o,{operationId:i=null,linkDigest:d=null}){if(_({tenant:s,site:o},A),i===null==(d===null))throw new Error("Invalid store input: operationId or linkDigest");i===null?_({linkDigest:d},{linkDigest:"digest"}):_({operationId:i},{operationId:"uuid"});let u=i===null?a`link_digest = ${d}`:a`operation_id = ${i}`;return(await p(a`SELECT min(expires_at) - ${$} AS wait FROM challenges
        WHERE tenant = ${s} AND site = ${o} AND ${Ot(u)} AND NOT ${et(u)}`)).wait},async startedWith({tenant:s,site:o,operationId:i,challengeDigest:d,credentialId:u}){return _({tenant:s,site:o,operationId:i,challengeDigest:d,credentialId:u},{...A,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await p(a`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${i} AND o.tenant = ${s} AND o.site = ${o}
          AND c.digest = ${d}
          AND a.actor = ${"passkey:"+u}`)!=null},confirm:s=>Dt("confirm",s),refuse:s=>Dt("refuse",s)},It=(s,o,i,d)=>a`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${i} AND r.tenant = ${s} AND r.site = ${o} AND r.state = 'pending' AND ${d})`,Mr={get:(s,o,i)=>p(a`SELECT * FROM passkeys WHERE tenant = ${s}
      AND site = ${o} AND credential_id = ${i}`),list:(s,o)=>h(a`SELECT * FROM passkeys WHERE tenant = ${s} AND site = ${o} ORDER BY created, credential_id`),pending:(s,o)=>h(a`SELECT * FROM pending_registrations WHERE tenant = ${s} AND site = ${o}
      AND state = 'pending' AND expires_at > ${$} ORDER BY expires_at, id`),issueLink({claimId:s,actor:o,tenant:i,site:d,principal:u,digest:y,ttl:w}){_({actor:o,tenant:i,site:d,principal:u,digest:y},{actor:"id",...A,principal:"id",digest:"digest"});let N=ye(w,Z.link);return m({claimId:s,event:"passkey.link",tenant:i,site:d,subject:y,actor:o},a`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${u})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${d} AND state = 'active')`,T=>[a`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${y}, e.tenant, e.site, ${u}, e.revision, ${N}
          FROM enrollments e WHERE e.tenant = ${i} AND e.site = ${d} AND ${T}`])},async register({claimId:s,tenant:o,site:i,linkDigest:d,challengeDigest:u,credentialId:y,publicKey:w,signCount:N,backupEligible:T,backupState:D,ttl:I}){_({tenant:o,site:i,linkDigest:d,challengeDigest:u,credentialId:y,publicKey:w,signCount:N,backupEligible:T,backupState:D},{...A,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let x=ye(I,Z.registration),X=await pt(w);return m({claimId:s,event:"passkey.register",tenant:o,site:i,subject:s,actor:{kind:"link",name:d}},G($t(o,i,d),a`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${u}
        AND c.purpose = 'register' AND c.link_digest = ${d} AND c.tenant = ${o} AND c.site = ${i}
        AND c.used_claim IS NULL AND c.expires_at > ${$})`),ee=>[vt(u,s,ee),a`UPDATE registration_links SET used_claim = ${s}
          WHERE digest = ${d} AND used_claim IS NULL AND ${ee}`,a`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${s}, l.digest, l.tenant, l.site, l.principal, ${y}, ${w}, ${X},
            ${N}, ${Number(T)}, ${Number(D)}, l.enrollment_revision, ${x}, 'pending'
          FROM registration_links l WHERE l.digest = ${d} AND ${ee}`])},accept({claimId:s,actor:o,tenant:i,site:d,pendingId:u,code:y}){return _({actor:o,tenant:i,site:d,pendingId:u,code:y},{actor:"id",...A,pendingId:"uuid",code:"id"}),m({claimId:s,event:"passkey.accept",tenant:i,site:d,subject:u,actor:o},It(i,d,u,a`r.short_code = ${y} AND r.expires_at > ${$}
          AND ${Rt(i,d,a`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),w=>[a`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${u} AND state = 'pending' AND ${w}`,a`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${$}
            FROM pending_registrations r WHERE r.id = ${u} AND ${w}`])},refuse({claimId:s,actor:o,tenant:i,site:d,pendingId:u}){return _({actor:o,tenant:i,site:d,pendingId:u},{actor:"id",...A,pendingId:"uuid"}),m({claimId:s,event:"passkey.refuse",tenant:i,site:d,subject:u,actor:o},It(i,d,u,a`1 = 1`),y=>[a`UPDATE pending_registrations SET state = 'refused' WHERE id = ${u} AND ${y}`])},disable({claimId:s,actor:o,tenant:i,site:d,credentialId:u}){_({actor:o,tenant:i,site:d,credentialId:u},{actor:"id",...A,credentialId:"blob"});let y=a`tenant = ${i} AND site = ${d} AND credential_id = ${u}`;return m({claimId:s,event:"passkey.disable",tenant:i,site:d,subject:u,actor:o},a`EXISTS (SELECT 1 FROM passkeys WHERE ${y} AND enabled = 1)`,w=>[a`UPDATE passkeys SET enabled = 0 WHERE ${y} AND ${w}`])},enable({claimId:s,actor:o,tenant:i,site:d,credentialId:u,host:y}){_({actor:o,tenant:i,site:d,credentialId:u,host:y},{actor:"id",...A,credentialId:"blob",host:"host"});let w=a`k.tenant = ${i} AND k.site = ${d} AND k.credential_id = ${u}`,N=a`json_extract(r.subject, '$[2]')`;return m({claimId:s,event:"passkey.enable",tenant:i,site:d,subject:u,actor:o},a`EXISTS (SELECT 1 FROM passkeys k WHERE ${w} AND k.enabled = 0
          AND (SELECT ${N} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${y}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${N} <> ${y}
            AND r.at > k.created - ${Ei})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,T=>[a`UPDATE passkeys AS k SET enabled = 1 WHERE ${w} AND ${T}`])}},ve=s=>a`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${s})`,Ae=(s,o)=>a`UPDATE writer_authority SET generation = ${n+1}, phase = ${s}
    WHERE singleton = 1 AND ${o}`,De=(s,o)=>{if(_({other:s,snapshot:o},{other:"id",snapshot:"digest"}),s===t)throw new Error("Invalid store input: other");return JSON.stringify([s,o])},Hr={get:()=>p(a`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:s,actor:o}){return _({actor:o},{actor:"id"}),m({claimId:s,event:"writer.initialize",subject:t+"/1",actor:o},a`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,i=>[a`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${i}`],a`1 = 1`)},advance({claimId:s,actor:o,phase:i,idle:d=!1}){if(_({actor:o,idle:d},{actor:"id",idle:"flag"}),!["active","paused"].includes(i))throw new Error("Invalid store input: phase");return m({claimId:s,event:"writer."+i,subject:t+"/"+(n+1),actor:o},a`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${un} AND (${+!d} = 1 OR ${pn})`,u=>[Ae(i,u)],a`1 = 1`)}},Wr={retire({claimId:s,actor:o,destination:i,snapshot:d,last:u}){return _({actor:o,last:u},{actor:"id",last:"digest"}),m({claimId:s,event:"writer.moved",subject:De(i,d),actor:o},a`${un} AND ${pn} AND ${We(u)}`,y=>[Ae("paused",y),fn(y)],ve("paused"))},open({claimId:s,actor:o,source:i,snapshot:d,last:u}){return _({actor:o,last:u},{actor:"id",last:"digest"}),m({claimId:s,event:"writer.open",subject:De(i,d),actor:o},a`${Fe} = 'store.restore' AND ${We(u)}`,y=>[Ae("active",y)],ve("paused"))},abandon({claimId:s,actor:o,source:i,snapshot:d,last:u,phase:y}){return _({actor:o,last:u},{actor:"id",last:"digest"}),m({claimId:s,event:"writer.abandoned",subject:De(i,d),actor:o},a`${Fe} IN ('store.restore', 'writer.open') AND ${We(u)}`,w=>[Ae("paused",w),fn(w)],ve(y))},reclaim({claimId:s,actor:o,destination:i,snapshot:d,last:u}){return _({actor:o,last:u},{actor:"id",last:"digest"}),m({claimId:s,event:"writer.reclaimed",subject:De(i,d),actor:o},a`${Fe} = 'writer.moved' AND ${We(u)}`,y=>[Ae("active",y)],ve("paused"))}};async function jr(s){_({claimId:s},{claimId:"uuid"});try{let o=await p(a`SELECT event, subject FROM audit WHERE claim_id = ${s}`);return o?{kind:"won",claimId:s,event:o.event,subject:o.subject}:{kind:"unknown",claimId:s}}catch{return{kind:"unknown",claimId:s}}}let qr={list:s=>h(a`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${s} ORDER BY a.seq`),async verify({pageSize:s=500,count:o=null}={}){_({pageSize:s},{pageSize:"positive"}),o!==null&&_({count:o},{count:"positive"});let i=wi,d=0;for(;;){let u=o===null?s:Math.min(s,o-i.count),y=await h(a`SELECT * FROM audit WHERE seq > ${d} ORDER BY seq LIMIT ${u}`);for(let w of y){let N=await Si(i,w);if(N.reason)return{ok:!1,seq:w.seq,claimId:w.claim_id,reason:N.reason};i=N,d=w.seq}if(i.count===o)return{ok:!0,...i};if(y.length<u)return o!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...i}}}};return{steps:Wr,store:{auth:on((s,o)=>h({sql:s,params:o})," AND expires_at > "+$.sql),tenants:v,principals:M,sites:U,tokens:P,grants:q,enrollments:re,policies:z,operations:j,approvals:Cr,challenges:Lr,passkeys:Mr,writers:Hr,audit:qr,resolve:jr}}}var ft=(e,t)=>Ti(e,t).store;var Te=Object.freeze([Se]),de=1024,Ri=36e5,Q=(e,t)=>[e,{error:{kind:t}}];async function Et(e){let t=e.body?.getReader(),n=new Uint8Array(de),r=0;for(;t;){let{done:c,value:l}=await t.read();if(c)break;if(r+l.length>de)return t.cancel().catch(()=>{}),null;n.set(l,r),r+=l.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,r))}async function Nn(e,t){if(new URL(e.url).search)return Q(400,"invalid_query");let n;try{n=await Et(e)}catch{return Q(400,"invalid_request")}return n===null?Q(413,"too_large"):t.includes(n)?null:Q(400,"invalid_request")}async function $i(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),r=>r.toString(16).padStart(2,"0")).join("")}async function _n(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var ht=(e,t)=>e?.required_action===S.testChange&&e.principal===t.principal;async function kn(e,{tenant:t,site:n,caller:r,request:c}){if(c.headers.get("content-type")!=="application/json")return Q(415,"unsupported_media_type");let l=await Nn(c,Te);if(l)return l;let f=c.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return Q(400,"invalid_idempotency_key");let E=await e.enrollments.get(t,n),b=await e.policies.get(t,n),h=await _n(e,e.operations.submit({claimId:Y(),tenant:t,site:n,key:f,request:Te[0],action:S.testChange,requesterDigest:r.digest,ttl:Ri,changeId:await $i(r.principal,f),enrollmentRevision:E?.revision??1,policyRevision:b?.revision??1}));if(h.kind==="won")return[201,{operationId:h.claimId,state:"queued"}];if(h.kind==="existing")return[200,{operationId:h.operation.id,state:h.operation.state}];if(h.kind==="limited")return[...Q(429,"limited"),{"retry-after":String(Math.ceil(h.retryAfter/1e3))}];let p={conflict:409,refused:409,unsupported:409}[h.kind];return p?Q(p,h.kind):Q(503,"store_unavailable")}async function Tn(e,{tenant:t,site:n,id:r,caller:c,request:l}){let f=await Nn(l,[""]);if(f)return f;let E=await e.operations.get(t,n,r);if(!ht(E,c))return Q(404,"not_found");let b=[200,{operationId:r,state:"cancelled"}];if(E.state==="cancelled")return b;let{kind:h}=await _n(e,e.operations.cancel({claimId:Y(),tenant:t,site:n,operationId:r,requesterDigest:c.digest}));return h==="won"?b:h==="refused"?Q(409,"refused"):Q(503,"store_unavailable")}var vi=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,Di={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},Oi=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function On(e){let t=vi.exec(new URL(e.url).pathname);if(!(!t||e.method!==Di[t[2]]))return{tenant:t[1],name:t[2]}}var Rn=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],gt=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],J=(e,t)=>[e,{error:{kind:t}}],xn=(e,t)=>{let n=e.filter(r=>r.action===t);return{tenantWide:n.some(r=>r.site===null),sites:[...new Set(n.map(r=>r.site).filter(r=>r!==null))].sort()}};function xi(e,t,{auth:n,siteStatus:r,writeStore:c,preflight:l}){let f={[S.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!r,"site"]],[S.preflight]:[["site.add.preflight",!!l?.available(t),"tenant"]],[S.operationsRead]:[["operations.read",!0,"site"]],[S.testChange]:[["operations.test_change",!!c,"site"]]},E=[];for(let b of[...new Set(e.map(h=>h.action))].sort()){let h=xn(e,b);for(let[p,g,m]of f[b]??[[b,!1]]){let A=g?m==="tenant"&&!h.tenantWide?"tenant_grant_needed":m==="site"&&!h.sites.length?"site_grant_needed":void 0:"not_served";E.push({capability:p,action:b,...h,support:A?"unavailable":"available",...A&&{reason:A}})}}return{capabilities:E}}async function Ii(e,t,n){if(new URL(e.url).search)return J(400,"invalid_query");if(!n?.available(t))return J(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return J(415,"unsupported_media_type");let r,c;try{r=await Et(e)}catch{return J(400,"invalid_input")}if(r===null)return[413,{error:{kind:"too_large",limit:de}}];if(!Oi.test(r))return J(400,"invalid_input");try{c=JSON.parse(r)}catch{return J(400,"invalid_input")}let l=await n.run(t,{name:c.name},{signal:e.signal});return l.kind==="preflight"?[200,{kind:"preflight",...l.result}]:l.kind==="invalid_input"?J(400,"invalid_input"):l.kind==="limited"?J(429,"limited"):J(503,l.kind==="busy"?"busy":"unavailable")}async function In(e,t,n){let{auth:r,preflight:c,ready:l}=n,{tenant:f,name:E}=e;try{await l()}catch{return J(503,"store_unavailable")}if(E==="preflights/site-add"){let p=await _e(r,Rn(t),{tenant:f,site:null,action:S.preflight});if(!p.allowed)return gt(p);try{return await Ii(t,f,c)}catch{return J(503,"unavailable")}}let b=await tn(r,Rn(t),f);if(!b.allowed)return gt(b);let h=xn(b.grants,S.siteRead);if(E==="sites"&&!h.tenantWide&&!h.sites.length)return gt({kind:"forbidden"});if(new URL(t.url).search||t.body)return J(400,"invalid_query");if(E==="capabilities")return[200,xi(b.grants,f,n)];if(typeof r.sites!="function")return J(501,"capability_unavailable");try{return[200,{sites:(await r.sites(f)).filter(g=>h.tenantWide||h.sites.includes(g)).map(g=>({siteId:g}))}]}catch{return J(503,"store_unavailable")}}var Re={type:"string"},mt=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),$n=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),vn={403:{description:"Refused"},503:{description:"Store unavailable"}},Dn={name:"tenant",in:"path",required:!0,schema:Re};function Cn(e){let t="/api/v1/tenants/{tenant}/",n=(c,l)=>({get:{operationId:c,parameters:[Dn],security:[{bearer:[]}],responses:{200:$n("Success",l),400:{description:"Unexpected query or request body"},...vn}}}),r={[t+"capabilities"]:n("listCapabilities",mt({capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:Re,action:Re,tenantWide:{type:"boolean"},sites:{type:"array",items:Re},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}})),[t+"sites"]:n("listSites",mt({sites:{type:"array",items:mt({siteId:Re})}}))};return e&&(r[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[Dn],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:$n("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...vn,413:{description:"Body above "+de+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),r}var Ln=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Mn=String.raw`export const TEXT_LIMIT = 200;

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
`,Hn=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,Wn=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var jn="([A-Za-z0-9_-]{1,256})";var qn=new RegExp("^/passkeys/register/"+jn+"/"+jn+"$");async function Fn(e,{tenant:t,site:n,operationId:r}){try{let c=await e.operations.get(t,n,r);if(c?.required_action!==S.testChange)return{kind:"refused"};if(c.state==="completed")return{kind:"completed"};if(c.state!=="running")return{kind:"refused"};let{kind:l}=await e.operations.completeTest({claimId:Y(),tenant:t,site:n,operationId:r,runClaimId:c.run_claim});return l==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,r)).state==="completed"?"completed":l}}catch{return{kind:"unavailable"}}}var se=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},R=(e,t)=>{if(!e)throw new se(t)};function ue(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function le(e){R(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return R(ue(t)===e,"malformed"),t}var Pn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),bt=(e,t)=>e.length===t.length&&e.every((n,r)=>n===t[r]);function Pe(e,t,n){R(n<8&&t<e.length,"malformed");let r=e[t]>>5,c=e[t]&31,l=t+1,f=c;if(r===7)return R(c>=20&&c<=22,"malformed"),[[!1,!0,null][c-20],l];if(c>=24){R(c<=26,"malformed");let h=1<<c-24;R(l+h<=e.length,"malformed"),f=0;for(let p of e.subarray(l,l+h))f=f*256+p;R(f>=[24,256,65536][c-24],"malformed"),l+=h}if(r===0)return[f,l];if(r===1)return[-1-f,l];if(r===2||r===3){R(f<=e.length-l,"malformed");let h=e.subarray(l,l+f);return[r===2?h:zn(h),l+f]}R(r!==6,"malformed");let E=()=>{let[h,p]=Pe(e,l,n+1);return l=p,h};if(r===4){let h=[];for(let p=0;p<f;p++)h.push(E());return[h,l]}let b=new Map;for(let h=0;h<f;h++){let p=E();R(["string","number"].includes(typeof p)&&!b.has(p),"malformed"),b.set(p,E())}return[b,l]}function Bn(e){let[t,n]=Pe(e,0,0);return R(n===e.length,"malformed"),t}function zn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new se("malformed")}}function Xn(e,{type:t,challenge:n,origin:r}){let c=zn(e),l;try{l=JSON.parse(c)}catch{throw new se("malformed")}R(l!==null&&typeof l=="object"&&!Array.isArray(l)&&JSON.stringify(l)===c.replaceAll("\\/","/"),"malformed"),R(l.type===t,"type"),R(typeof n=="string"&&n.length>0&&l.challenge===n,"challenge"),R(typeof r=="string"&&l.origin===r,"origin"),R((l.crossOrigin===void 0||l.crossOrigin===!1)&&l.topOrigin===void 0,"cross_origin")}async function Gn(e,t,n){R(e.length>=37,"malformed"),R(typeof t=="string"&&t.length>0&&bt(e.subarray(0,32),await Pn(new TextEncoder().encode(t))),"rp_id");let r=e[32];R(r&1,"user_presence"),R(r&4,"user_verification");let c=!!(r&8),l=!!(r&16);R(c||!l,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);R(!!(r&64)===n,"malformed");let E={signCount:f,backupEligible:c,backupState:l},b=37;if(n){R(e.length>=55,"malformed");let h=e[53]*256+e[54];b=55+h,R(h>=1&&h<=1023&&b<e.length,"credential_id"),E.credentialId=e.subarray(55,b);let[,p]=Pe(e,b,0);E.publicKey=e.subarray(b,p),b=p}if(r&128){let[h,p]=Pe(e,b,0);R(h instanceof Map,"malformed"),b=p}return R(b===e.length,"malformed"),E}var yt=2n**256n-2n**224n+2n**192n+2n**96n-1n,Ci=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,Un=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Li(e,t){return e<yt&&t<yt&&(t*t-e*e*e+3n*e-Ci)%yt===0n}async function Jn(e){let t=Bn(e);R(t instanceof Map,"public_key");let n=(b,h)=>{let p=t.get(b);return R(p instanceof Uint8Array&&(h===void 0||p.length===h),"public_key"),p},r=t.get(3);R(r===-7||r===-257,"algorithm");let c,l,f,E;if(r===-7){R(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let b=n(-2,32),h=n(-3,32);R(Li(Un(b),Un(h)),"public_key"),c="raw",l=Uint8Array.from([4,...b,...h]),f={name:"ECDSA",namedCurve:"P-256"}}else{let b=n(-1),h=n(-2);E=b.length,R(t.size===4&&t.get(1)===3&&b.length>=256&&b.length<=512&&b[0]>=(b.length===256?128:1)&&b.at(-1)%2===1&&bt(h,[1,0,1]),"public_key"),c="jwk",l={kty:"RSA",n:ue(b),e:ue(h)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:r,signatureLength:E,key:await crypto.subtle.importKey(c,l,f,!1,["verify"])}}catch{throw new se("public_key")}}function Mi(e){let t=new Uint8Array(64);R(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let r of[32,64]){let c=e[n+1],l=e.subarray(n+2,n+2+c);R(e[n]===2&&c>=1&&c<=33&&l.length===c,"signature");let f=l[0]===0;R(l[0]<128&&(f?c>1&&l[1]>=128:c<=32),"signature");let E=f?l.subarray(1):l;t.set(E,r-E.length),n+=2+c}return R(n===e.length,"signature"),t}async function Hi(e,t,n){let{algorithm:r,signatureLength:c,key:l}=await Jn(e),f;r===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},l,Mi(t),n):(R(t.length===c,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",l,t,n)),R(f===!0,"signature")}async function Kn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:r,origin:c,rpId:l}){Xn(le(t),{type:"webauthn.create",challenge:r,origin:c});let f=Bn(le(n));R(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let E=await Gn(f.get("authData"),l,!0);return R(bt(E.credentialId,le(e)),"credential_id"),await Jn(E.publicKey),{credentialId:e,publicKey:ue(E.publicKey),signCount:E.signCount,backupEligible:E.backupEligible,backupState:E.backupState}}async function Vn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:r,challenge:c,origin:l,rpId:f,passkey:E}){R(typeof E?.credentialId=="string"&&e===E.credentialId,"credential_id");let b=le(t),h=le(n);Xn(b,{type:"webauthn.get",challenge:c,origin:l});let{signCount:p,backupEligible:g,backupState:m}=await Gn(h,f,!1);R(g===E.backupEligible,"backup_flags");let A=new Uint8Array(h.length+32);return A.set(h),A.set(await Pn(b),h.length),await Hi(le(E.publicKey),le(r),A),R(p>E.signCount||p===0&&E.signCount===0,"counter"),{signCount:p,backupState:m}}var Wi=Object.freeze(["register","confirm","refuse"]),ji=Wi.slice(1),At=()=>ue(crypto.getRandomValues(new Uint8Array(32))),Zn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),pe=async e=>Array.from(await Zn(e),t=>t.toString(16).padStart(2,"0")).join(""),Be=/^[A-Za-z0-9_-]{43}$/,Yn=/^[A-Za-z0-9_-]{1,256}$/,qi=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function wt(e,t,...n){return ue(await Zn(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Fi(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var Ge=class extends Error{},K=(e,t)=>{if(!e)throw new Ge(t)},ze=e=>async t=>{try{return await e(t)}catch(n){return n instanceof Ge?{kind:"refused",reason:n.message}:n instanceof se?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Qn({store:e,origin:t,rpId:n,accepts:r=[S.testChange]}){let c=new URL(t);if(c.origin!==t||c.hostname!==n||c.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function l(p){let g=await p;return g.kind==="unknown"&&(g=await e.resolve(g.claimId)),g.kind}async function f(p,g,m,A){let k=await l(p);if(k==="won")return null;if(k!=="refused")return{kind:k};let v=await e.challenges.retryAfter(g,m,A);return K(v!==null,"store"),{kind:"limited",retryAfter:v}}async function E(p,g){K(Yn.test(p)&&Yn.test(g),"input");let m=await e.enrollments.get(p,g);return K(m?.state==="active","enrollment"),K(Fi(m.admin_origin,n),"admin_host"),m}async function b(p,g,m,A){K(ji.includes(A),"purpose"),K(qi.test(m),"input");let k=await e.operations.get(p,g,m);return K(k&&r.includes(k.required_action),"operation"),k}let h=(p,g,m)=>wt(p,g,m.tenant,m.site,m.id,m.digest,m.enrollment_revision,m.policy_revision);return Object.freeze({origin:t,beginRegistration:ze(async({tenant:p,site:g,link:m})=>{K(Be.test(m),"input");let A=await E(p,g),k=At(),v=await pe(m),W=await wt(k,"register",p,g,v),M=await f(e.challenges.issue({claimId:Y(),actor:"passkey-page",tenant:p,site:g,purpose:"register",digest:await pe(W),linkDigest:v,ttl:Z.challenge}),p,g,{linkDigest:v});return M||{kind:"ok",nonce:k,adminOrigin:A.admin_origin,options:{challenge:W,rp:{id:n,name:"Pagefeather management at "+c.host},user:{id:At(),name:g,displayName:g},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:Z.challenge}}}),finishRegistration:ze(async({tenant:p,site:g,link:m,nonce:A,credentialId:k,clientDataJSON:v,attestationObject:W})=>{K(Be.test(m)&&Be.test(A),"input"),await E(p,g);let M=await pe(m),U=await wt(A,"register",p,g,M),P=await Kn({credentialId:k,clientDataJSON:v,attestationObject:W,challenge:U,origin:t,rpId:n}),B=Y(),q=await l(e.passkeys.register({claimId:B,tenant:p,site:g,linkDigest:M,challengeDigest:await pe(U),...P,ttl:Z.registration}));return K(q!=="refused","store"),q!=="won"?{kind:q}:{kind:"ok",pendingId:B,shortCode:await pt(P.publicKey)}}),beginDecision:ze(async({tenant:p,site:g,operationId:m,purpose:A})=>{let k=await E(p,g),v=await b(p,g,m,A),W=await e.policies.get(p,g),M=At(),U=await h(M,A,v),P=await f(e.challenges.issue({claimId:Y(),actor:"passkey-page",tenant:p,site:g,purpose:A,digest:await pe(U),operationId:m,ttl:Z.challenge}),p,g,{operationId:m});return P||{kind:"ok",nonce:M,options:{challenge:U,rpId:n,allowCredentials:[],userVerification:"required",timeout:Z.challenge},change:{operationId:m,changeId:v.change_id,action:v.required_action,request:JSON.parse(v.request),digest:v.digest,created:v.created,expiresAt:v.expires_at,adminOrigin:k.admin_origin,onePersonConfirms:W?.self_confirm===1}}}),finishDecision:ze(async({tenant:p,site:g,operationId:m,purpose:A,nonce:k,credentialId:v,clientDataJSON:W,authenticatorData:M,signature:U})=>{K(Be.test(k),"input");let P=await E(p,g),B=await b(p,g,m,A),q=await e.passkeys.get(p,g,v);K(q?.enabled===1,"passkey");let re=await h(k,A,B),z=A==="confirm"&&B.required_action===S.testChange&&["running","completed"].includes(B.state),{signCount:F,backupState:V}=await Vn({credentialId:v,clientDataJSON:W,authenticatorData:M,signature:U,challenge:re,origin:t,rpId:n,passkey:{credentialId:q.credential_id,publicKey:q.public_key,signCount:z?0:q.sign_count,backupEligible:q.backup_eligible===1}});if(z)K(await e.challenges.startedWith({tenant:p,site:g,operationId:m,challengeDigest:await pe(re),credentialId:v}),"store");else{A==="confirm"&&await e.operations.completeLeftTest({tenant:p,site:g});let j=await l(e.challenges[A]({claimId:Y(),tenant:p,site:g,operationId:m,challengeDigest:await pe(re),credentialId:v,signCount:F,backupState:V}));if(K(j!=="refused","store"),j!=="won")return{kind:j}}let O="refused";return A==="confirm"&&(O=(await Fn(e,{tenant:p,site:g,operationId:m})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:m,changeId:B.change_id,state:O,final:O!=="running",adminOrigin:P.admin_origin}})})}var Ui={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},er=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ie=(e,t)=>er(Ui[e],{error:{kind:e,retryAfter:t}}),tr=()=>ie("unavailable"),Pi=16384;async function Bi(e){let t=e.body?.getReader(),n=[],r=0;for(;t;){let{done:f,value:E}=await t.read();if(f)break;if(r+=E.length,r>Pi)return t.cancel().catch(()=>{}),null;n.push(E)}let c=new Uint8Array(r),l=0;for(let f of n)c.set(f,l),l+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(c)}var Xe=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(r,{flow:c,params:{tenant:l,site:f}}){if(r.method!=="POST")return ie("method_not_allowed");if(r.headers.has("authorization")||new URL(r.url).search)return ie("invalid_request");if(r.headers.get("sec-fetch-site")!=="same-origin"||r.headers.get("origin")!==c.origin)return ie("wrong_origin");if(r.headers.get("content-type")!=="application/json")return ie("unsupported_media_type");let E;try{let g=await Bi(r);if(g===null)return ie("too_large");if(E=JSON.parse(g),JSON.stringify(E)!==g||Object.keys(E).sort().join()!==[...n].sort().join()||!Object.values(E).every(m=>typeof m=="string"))return ie("invalid_request")}catch{return ie("invalid_request")}let b=await c[t]({...E,tenant:l,site:f});if(b.kind!=="ok")return ie(b.kind,b.retryAfter);let{kind:h,...p}=b;return er(200,p)}}),nr=Object.freeze([Xe("registration/begin","beginRegistration",["link"]),Xe("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Xe("decision/begin","beginDecision",["operationId","purpose"]),Xe("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var zi=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),St="text/javascript; charset=utf-8",Xi=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",Ln]],["/assets/pages/ui.js",[St,Mn]],["/assets/pages/register.js",[St,Hn]],["/assets/pages/confirm.js",[St,Wn]]]),Gi={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},fe=e=>String(e).replace(/[&<>"']/g,t=>Gi[t]);function ir({title:e,module:t,data:n,main:r}){let c=Object.entries(n).map(([l,f])=>" data-"+l+'="'+fe(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${fe(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${fe(t)}"><\/script>
</head>
<body>
<main${c.join("")}>
<h1>${fe(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${r}
</main>
</body>
</html>
`}var or=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",sr=(e,t)=>`<dt>Tenant</dt><dd class="stored">${fe(e)}</dd>
<dt>Site</dt><dd class="stored">${fe(t)}</dd>`,Ji=(e,t,n)=>ir({title:"Register a passkey",module:"register.js",data:{api:or(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${fe(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${sr(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),Ki=(e,t,n)=>ir({title:"Confirm a change",module:"confirm.js",data:{api:or(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${sr(e,t)}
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
</section>`}),Je="([A-Za-z0-9_-]{1,256})",Vi="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Yi=new RegExp("^/changes/"+Je+"/"+Je+"/"+Vi+"$"),Zi=nr.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",Je).replace("{site}",Je)+"$")})),ar=(e,t)=>new Response(t,{headers:{...zi,"content-type":e}}),rr=e=>ar("text/html; charset=utf-8",e);function cr({flow:e,ready:t=async()=>{}}){return async n=>{let r=new URL(n.url).pathname;for(let{route:f,pattern:E}of Zi){let b=E.exec(r);if(b){try{await t()}catch{return tr()}return await f.handle(n,{flow:e,params:{tenant:b[1],site:b[2]}})}}if(n.method!=="GET")return null;let c=Xi.get(r);if(c)return ar(...c);let l=qn.exec(r);return l?rr(Ji(e,l[1],l[2])):(l=Yi.exec(r),l?rr(Ki(l[1],l[2],l[3])):null)}}var ur=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:S.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:S.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:S.operationsRead,operationId:"getOperation"}],Qi={operationId:{type:"string"},state:{type:"string"}},dr={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+de+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},Nt=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Qi}}}}),eo=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+Te.join(" or "),enum:Te.map(e=>JSON.parse(e))}}}},responses:{...dr,200:Nt("The operation of an earlier request with this key"),201:Nt("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...dr,200:Nt("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function to({writes:e=!1,preflight:t}={}){let n={};for(let r of ur){let c=[...r.path.matchAll(/\{(\w+)\}/g)].map(l=>({name:l[1],in:"path",required:!0,schema:{type:"string"}}));r.path.endsWith("/operations")&&c.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),n[r.path]={[r.method.toLowerCase()]:{operationId:r.operationId,parameters:c,security:r.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}n["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(n,Cn(t));for(let{path:r,parameters:c,...l}of e?eo:[]){let f=[...r.matchAll(/\{(\w+)\}/g)].map(E=>({name:E[1],in:"path",required:!0,schema:{type:"string"}}));n[r]={...n[r],post:{parameters:[...f,...c],security:[{bearer:[]}],...l}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:n}}function lr(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?Ne(JSON.parse(e.result)):null),n}function C(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function pr({auth:e,operations:t,siteStatus:n,preflight:r,writeStore:c,origin:l,ready:f=async()=>{}}){let E=c&&l?.rpId?cr({flow:Qn({store:c,origin:l.origin,rpId:l.rpId}),ready:f}):void 0,b=async(g,m,A,k)=>{let v=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(g.headers.get("authorization")??"")?.[1];return _e(e,v,{tenant:m,site:A,action:k})},h=async(...g)=>{try{await f()}catch{return{allowed:!1,kind:"store_unavailable"}}return b(...g)},p=({kind:g})=>C({unauthenticated:401,forbidden:403,store_unavailable:503}[g]??503,{error:{kind:g}});return async g=>{let m=await E?.(g);if(m)return m;let A=new URL(g.url).pathname;if(g.method==="GET"&&A==="/api/v1/health")return C(200,{version:"1",status:"ok"});if(g.method==="GET"&&A==="/api/v1/openapi.json")return C(200,to({writes:!!c,preflight:r?.schema}));let k=On(g);if(k)return C(...await In(k,g,{auth:e,siteStatus:n,writeStore:c,preflight:r,ready:f}));let v=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(A);if(g.method==="GET"&&v){let[,z,F]=v,V=ur.find(j=>j.path.endsWith("/status")),O=await h(g,z,F,V.action);if(!O.allowed)return p(O);if(new URL(g.url).search||g.body)return C(400,{error:{kind:"invalid_query"}});if(!n)return C(503,{error:{kind:"unavailable"}});try{let j=await n(z,F,{signal:g.signal,principal:O.principal,digest:O.digest});return j.kind==="not_found"?C(404,{error:{kind:"not_found"}}):j.kind!=="status"?C(503,{error:{kind:j.kind}}):C(200,j)}catch{return C(503,{error:{kind:"unavailable"}})}}let W=c&&g.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(A);if(W){let[,z,F,V]=W,O=await h(g,z,F,S.testChange);if(!O.allowed)return p(O);try{return C(...await(V?Tn:kn)(c,{tenant:z,site:F,id:V,caller:O,request:g}))}catch{return C(503,{error:{kind:"store_unavailable"}})}}let M=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(A);if(g.method!=="GET"||!M)return C(404,{error:{kind:"not_found"}});let[,U,P,B]=M,q=await h(g,U,P,S.operationsRead),re=c&&B&&q.kind==="forbidden"?await b(g,U,P,S.testChange):q;if(!re.allowed)return p(re);try{if(B){let O=await t.get(U,P,B);return O&&(q.allowed||ht(O,re))?C(200,lr(O,!0)):C(404,{error:{kind:"not_found"}})}let z=new URL(g.url).searchParams,F=z.get("limit");if([...z.keys()].some(O=>!["limit","cursor"].includes(O))||F!==null&&!/^[0-9]{1,3}$/.test(F))return C(400,{error:{kind:"invalid_query"}});let V;try{V=await t.historyPage(U,P,{limit:F===null?50:Number(F),cursor:z.get("cursor")})}catch(O){if(["Invalid limit","Invalid cursor"].includes(O.message))return C(400,{error:{kind:"invalid_query"}});throw O}return C(200,{operations:V.operations.map(O=>lr(O)),nextCursor:V.nextCursor})}catch{return C(503,{error:{kind:"store_unavailable"}})}}}function no(){let e=new Map,t=0;return{take(n){let r=e.get(n)??0;if(t>=4||r>=2)return null;t++,e.set(n,r+1);let c=!1;return()=>{c||(c=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function fr(e,{share:t=!0,pool:n=no()}={}){let r=new Map;return async(c,l,{signal:f,principal:E,digest:b}={})=>{let h=JSON.stringify([c,l]);if(f?.aborted)return{kind:"unknown"};let p=r.get(h);if(!p){let A=n.take(c);if(!A)return{kind:"busy"};p=Object.assign(new Set,{release:A}),r.set(h,p)}if(p.size>=32||[...p].some(A=>A.controller.signal.aborted))return{kind:"busy"};let g=t?p.values().next().value:void 0;if(!g){let A=new AbortController,k=Promise.resolve().then(()=>e(c,l,{signal:A.signal,principal:E,digest:b})).finally(()=>{p.delete(g),p.size===0&&(r.delete(h),p.release())});g={controller:A,promise:k,callers:0},p.add(g)}g.callers++;let m;try{if(!f)return await g.promise;let A=new Promise(k=>{m=()=>k({kind:"unknown"}),f.addEventListener("abort",m,{once:!0}),f.aborted&&m()});return await Promise.race([g.promise,A])}finally{m&&f.removeEventListener("abort",m),g.callers--,g.callers===0&&f?.aborted&&g.controller.abort()}}}var ro=["completed","failed","refused","partial"],io=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function Er(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==ro[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!io.includes(n.error?.kind)))return{kind:"unknown"};let r={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(r.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:r}}var oo=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function hr({auth:e,operations:t,executor:n,revision:r,writeStore:c,origin:l,ready:f}={}){let E=oo(r)&&typeof n?.status=="function"?fr(async(h,p,{signal:g,principal:m,digest:A})=>{let k=await n.status({tenant:h,site:p,principal:m,digest:A,command:"site status",revision:r},{signal:g});return Er(k,p)},{share:!1}):void 0;return pr({auth:e,operations:t,siteStatus:E&&((h,p,g)=>E(h,p,{...g,signal:AbortSignal.any([g.signal,AbortSignal.timeout(12e3)])})),writeStore:c,origin:l,ready:f})}var so="private, no-store, no-cache, max-age=0",ao={"cache-control":so,"cdn-cache-control":"no-store","surrogate-control":"no-store"},co={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},lo="max-age=31536000",Ke="PF_MANAGEMENT_WRITES",_t="test-change",$e=e=>e===_t,gr=(e,t)=>!e||$e(t)?e:an(e),uo=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function Ve(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!uo.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function mr(e,t=!1){let n=new Headers(e.headers);for(let[r,c]of Object.entries(ao))n.set(r,c);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",lo);for(let[r,c]of Object.entries(co))n.has(r)||n.set(r,c);return new Response(e.body,{status:e.status,headers:n})}function be(e,t,n){return mr(Response.json({error:{kind:t}},{status:e}),n)}function yr({origin:e,handler:t,accepts:n=()=>!0}){let r=e?.origin.startsWith("http:");return async c=>{if(!e)return be(503,"origin_not_configured");let l=null;try{l=new URL(c.url).origin}catch{}if(l!==e.origin||!n(c))return be(421,"wrong_origin",r);try{return mr(await t(c),r)}catch{return be(503,"unavailable",r)}}}function br(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function Ar(e,t){return e&&t?br(t(e)):{}}var po="self-checked";function wr({ready:e,...t}){return e===po?t:br({...t,ready:e})}var Ye="PF_MANAGEMENT_STORE_ID",Ze="PF_MANAGEMENT_GENERATION";var Sr=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var Nr=e=>Sr(e)||e.some(t=>/^BUNNY[A-Z0-9_]*KEY$/i.test(t)),_r="PF_MANAGEMENT_DB_URL",kr="PF_MANAGEMENT_DB_TOKEN";function fo({origin:e,driver:t,createStore:n,writes:r,environmentNames:c,...l}={}){if(!Array.isArray(c))return()=>Promise.resolve(be(503,"environment_unreadable"));if(Nr(c))return()=>Promise.resolve(be(503,"forbidden_credential"));if(l.auth&&(t||n))throw new TypeError("two_stores");let f={...wr(l),...Ar(gr(t,r),n)},E=Ve(e);return yr({origin:E,handler:hr({...f,origin:E,writeStore:$e(r)?f:void 0})})}function Tr(e,t){return e.net.http.serve(fo(t))}var Eo=!0,$r=e=>dt(yo(e),Eo),ho=15e3,Qe=e=>({type:"ok",step:e}),go=e=>e===null?{type:"null"}:typeof e=="string"?{type:"text",value:e}:{type:"integer",value:String(e)};function mo(e){if(e?.type==="null")return null;if(e?.type==="text"&&typeof e.value=="string")return e.value;let t=e?.type==="integer"?Number(e.value):NaN;if(!Number.isSafeInteger(t))throw new Error("Invalid SQL value");return t}function Rr(e){if(!Array.isArray(e?.cols)||!Array.isArray(e.rows)||!Number.isSafeInteger(e.affected_row_count))throw new Error("Invalid SQL result");return{rows:e.rows.map(t=>Object.fromEntries(e.cols.map((n,r)=>[n.name,mo(t[r])]))),changes:e.cols.length?0:e.affected_row_count}}function yo({endpoint:e,token:t,fetcher:n=fetch,timeout:r=ho}){let c=new URL(e);if(c.protocol!=="https:"||c.port||c.username||c.password||c.search||c.hash||c.pathname!=="/v2/pipeline"||!/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(c.hostname)||!t)throw new Error("Invalid Bunny database configuration");async function l(f,E,b){let h=[{stmt:{sql:f}}];for(let{sql:W,params:M}of E)h.push({condition:Qe(h.length-1),stmt:{sql:W,args:M.map(go)}});let p=h.length;h.push({condition:Qe(p-1),stmt:{sql:b}}),b==="COMMIT"&&h.push({condition:{type:"and",conds:[Qe(0),{type:"not",cond:Qe(p)}]},stmt:{sql:"ROLLBACK"}});let g=await n(c,{method:"POST",redirect:"error",signal:AbortSignal.timeout(r),headers:{authorization:"Bearer "+t,"content-type":"application/json"},body:JSON.stringify({baton:null,requests:[{type:"batch",batch:{steps:h}},{type:"close"}]})});if(g.status===401||g.status===403)throw new H("unavailable");if(!g.ok)throw new Error("Database unavailable");let m=await g.json(),A=m.results?.[0]?.type==="ok"&&m.results[0].response?.type==="batch"?m.results[0].response.result:null,{step_results:k,step_errors:v}=A??{};if(k?.length!==h.length||v?.length!==h.length)throw new Error("Invalid SQL result");return{results:k,errors:v,last:p}}return{work:ae.testChange,async atomic(f){if(!Array.isArray(f)||!f.length)throw new H("unavailable");f.forEach(He);try{let{results:E,errors:b,last:h}=await l("BEGIN IMMEDIATE",f,"COMMIT");if(E[h])return E.slice(1,h).map(Rr);if(b[h])throw new Error("Commit failed");let p=b.find(Boolean);throw p?new H(cn("constraint "+p.message),{cause:p}):new Error("Invalid SQL result")}catch(E){throw E instanceof H?E:new H("unknown",{cause:E})}},async read(f){He(f);try{let{results:E,last:b}=await l("BEGIN",[f],"ROLLBACK");if(!E[1]||!E[b])throw new Error("Read failed");return{rows:Rr(E[1]).rows,changes:0}}catch(E){throw E instanceof H?E:new H("unavailable",{cause:E})}}}}var kt=3,bo="5491401441bd3b55c698dc300abe143175b91dc7e3b6e5a53db1a8d3f7c1eeb9",Ao=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),wo=`SELECT type, name, tbl_name, trim(replace(replace(replace(${Ao}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function So(e){let{rows:t}=await e.read({sql:wo+" ORDER BY type, name",params:[]});if(!t.length)throw new H("unavailable");let n=t.map(c=>[c.type,c.name,c.tbl_name,c.sql]),r=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(r),c=>c.toString(16).padStart(2,"0")).join("")}async function vr(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Dr(e){if(await So(e)!==bo)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+kt)}async function No(e){if(await vr(e)!==kt)throw new Error("unsupported_schema");await Dr(e)}async function _o(e,{storeId:t,generation:n}){if(!await Sn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function Or({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let r;try{r=ft(n,{storeId:e,generation:Number(t)})}catch{return{}}let c,l,f=async()=>{await(c??=No(n).catch(p=>{throw c=void 0,p})),await _o(n,{storeId:e,generation:Number(t)})},E=()=>l=f().catch(p=>{throw l=void 0,p}),b=()=>l??E(),h=(p,g)=>typeof p[g]!="function"?Object.fromEntries(Object.keys(p[g]).map(m=>[m,h(p[g],m)])):async(...m)=>(await b(),p[g](...m));return{...Object.fromEntries(Object.keys(r).map(p=>[p,h(r,p)])),ready:E}}}function xr(e,{fetcher:t}={}){let n;try{let r=new URL(e(_r)).hostname.toLowerCase();n=$r({endpoint:`https://${r}/v2/pipeline`,token:e(kr),fetcher:t})}catch{}return{driver:n,createStore:Or({storeId:e(Ye),generation:e(Ze)})}}var Ir=null;try{Ir=Object.keys(Deno.env.toObject())}catch{}var Tt=e=>{try{return Deno.env.get(e)}catch{return}};Tr(ct,{origin:Tt("PF_MANAGEMENT_ORIGIN"),writes:Tt(Ke),environmentNames:Ir,...xr(Tt)});
