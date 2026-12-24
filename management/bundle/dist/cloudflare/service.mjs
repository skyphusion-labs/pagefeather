var k=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change",siteAdd:"sites.add",siteAddApprove:"sites.add.approve"}),$e=Object.freeze([k.siteAdd,k.siteAddApprove]),da=Object.freeze([k.preflight,k.siteRead,...$e]),qe=Object.freeze([k.packagesWrite,k.testChange]),Ae=Object.freeze([k.write,k.restore,k.remove,k.deleteData,k.siteAdd]),Re=JSON.stringify({command:"test-change"}),Ut=e=>JSON.stringify({command:"site-add",name:e}),Mr=new Map([["write",k.write],["restore",k.restore],["remove",k.remove],["delete_data",k.deleteData],["site-add",k.siteAdd]]);function Pt(e){try{return Mr.get(JSON.parse(e)?.command)??null}catch{return null}}async function le(e,t,n,i){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let a=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),d=Array.from(new Uint8Array(a),u=>u.toString(16).padStart(2,"0")).join("");return await Bt(e,d,n,i)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Fe(e,t,n,i){let a,d=await le({async lookup(u){let g=await e.lookup(u);return a=g?.grants,Array.isArray(a)?{...g,grants:[...a,{site:null,action:"caller"}]}:g}},t,{tenant:n,site:null,action:"caller"},i);return d.allowed?{...d,grants:a}:d}async function Bt(e,t,{tenant:n,site:i,action:a},d){let u;try{u=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!u||u.revokedAt!==null||!Number.isFinite(u.expiresAt)||u.expiresAt<=(d??Date.now()))return{allowed:!1,kind:"unauthenticated"};let g=y=>typeof y=="string"&&y.length>0;return!g(u.tenant)||!g(u.principal)||!Array.isArray(u.grants)||u.grants.some(y=>!y||typeof y!="object"||!g(y.action)||!(y.site===null||g(y.site)))?{allowed:!1,kind:"store_unavailable"}:!g(n)||u.tenant!==n||!g(a)||!(i===null||g(i))||!u.grants.some(y=>y.action===a&&y.site===i)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:u.principal,tenant:u.tenant}}function zt(e,t,{limit:n=50,cursor:i=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let a=null;if(i!==null){if(typeof i!="string"||i.length>256||!/^[A-Za-z0-9_-]+$/.test(i))throw new Error("Invalid cursor");try{a=JSON.parse(atob(i.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(a)||a.length!==2||!Number.isSafeInteger(a[0])||typeof a[1]!="string"||!/^[a-f0-9-]{36}$/.test(a[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(a?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...a?[a[0],a[0],a[1]]:[],n+1],page(d){let u=d.slice(0,n),g=u.at(-1);return{operations:u,nextCursor:d.length<=n?null:btoa(JSON.stringify([g.created,g.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}var Hr=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function ve(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Hr.has(e.error?.kind)?e.error.kind:"execution"}),t}var Ue=Object.freeze(["probe","reservation","database","bucket","kv","packs","script","route","install"]);function Xt(e,t,n){let i=n?.steps;return!n||Object.keys(n).length!==1||!Array.isArray(i)||new Set(i).size!==i.length||!i.every(a=>Ue.includes(a))?null:{site:e,state:t,steps:Ue.filter(a=>i.includes(a))}}function Gt(e,t=""){return{async sites(n){return(await e("SELECT id, state FROM sites WHERE tenant = ? ORDER BY id",[n])).map(({id:i,state:a})=>({id:i,state:a}))},async lookup(n){let i=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(i.length!==1)return null;let a=i[0];if(!["tenant","principal","expires_at","revoked_at"].every(u=>Object.hasOwn(a,u)))throw new Error("Invalid token row");let d=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[a.tenant,a.principal]);return{tenant:a.tenant,principal:a.principal,expiresAt:a.expires_at,revokedAt:a.revoked_at,grants:d}}}}var ue=Object.freeze({any:"any",testChange:"test-change"}),F=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function ot(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new F("unavailable",{cause:new Error("Invalid statement")});return e}var Jt=new WeakSet;function c(e,...t){let n=e[0],i=[];t.forEach((d,u)=>{if(d!==null&&typeof d=="object"){if(!Jt.has(d))throw new Error("Invalid SQL value");n+=d.sql,i.push(...d.params)}else n+="?",i.push(d);n+=e[u+1]});let a=Object.freeze({sql:n,params:Object.freeze(i)});return Jt.add(a),a}var R=c`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,Wr=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function jr(e){let t=ot(e).sql.replace(Wr," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new F("unavailable",{cause:new Error("This statement is not a read")});return e}function ct(e,t){return Object.freeze({work:e.work,read:async n=>e.read(jr(n)),atomic:async n=>{if(t!==!0)throw new F("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var Kt=e=>ct(e,!1),Yt=e=>/constraint/i.test(e)?"unavailable":"unknown";var V=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),qr=5,Fr=20,Ur=60,Pr=5,Br=15,Zt=36e5,zr=10,Xr=5,Gr=2,Jr=Object.freeze(["site-add"]),Vt=Object.freeze({nothing_left:Object.freeze(["refused","failed"]),site_answers:Object.freeze(["completed"]),left_as_named:Object.freeze(["refused","failed","partial"])}),Kr=10,Yr=864e5,Zr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),on=Object.values(k),Vr=[k.operationsRead,k.siteRead,k.preflight,k.approve,k.siteAddApprove],Qr=on.filter(e=>!Vr.includes(e)),ei=["completed","refused","failed","partial"],ti={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:Zr,action:e=>on.includes(e),writeAction:e=>Qr.includes(e),outcome:e=>ei.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function S(e,t){for(let[n,i]of Object.entries(t))if(!ti[i](e?.[n]))throw new Error("Invalid store input: "+n)}function ke(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return c`${R} + ${e}`}async function Ge(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function ut(e){return(await Ge(e)).slice(0,16).match(/.{4}/g).join("-")}var cn=e=>Ge(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),ni=(e,t)=>Ge(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),ri=Object.freeze({count:0,last:null,full:null});async function ii({count:e,last:t,full:n},i){return i.previous!==t?{reason:"previous"}:i.digest!==await cn(i)?{reason:"digest"}:{count:e+1,last:i.digest,full:await ni(n,i)}}var lt=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),dn=e=>c([`(${e.map(t=>`'${t}'`).join(", ")})`]),Xe=c`(SELECT event FROM audit WHERE event IN ${dn(Object.keys(lt))} ORDER BY seq DESC LIMIT 1)`,Qt=c`COALESCE(${Xe}, 'none') NOT IN ${dn(Object.keys(lt).filter(e=>lt[e]))}`,en=c`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,tn=e=>({optional:c`UPDATE tokens SET revoked_at = ${R} WHERE revoked_at IS NULL AND ${e}`}),Pe=e=>c`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,K=()=>crypto.randomUUID(),X=(...e)=>e.reduce((t,n)=>c`${t} AND ${n}`),ln=c`(${$e[0]}, ${$e[1]})`,nn=e=>c`CASE ${e} WHEN ${k.siteAdd} THEN ${k.siteAddApprove}
  ELSE ${k.approve} END`,pe=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s
  WHERE s.tenant = ${e} AND s.id = ${t} AND s.state = ${n})`,De=({token:e,tenant:t,principal:n,site:i,action:a})=>c`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${R} AND g.action = ${a}
    AND CASE WHEN g.action IN ${ln} THEN g.site IS NULL ELSE g.site = ${i} END)`,rn=e=>c`(SELECT principal FROM tokens WHERE digest = ${e})`,dt=De({token:c`o.requester_token`,tenant:c`o.tenant`,principal:c`o.principal`,site:c`o.site`,action:c`o.required_action`}),ai=c`(${qe[0]}, ${qe[1]})`,an=c`o.required_action IN (${Ae[0]}, ${Ae[1]},
  ${Ae[2]}, ${Ae[3]}, ${Ae[4]})`,si=c`CASE o.required_action WHEN ${k.siteAdd}
  THEN ${pe(c`o.tenant`,c`o.site`,"pending")}
    AND NOT EXISTS (SELECT 1 FROM operations r WHERE r.tenant = o.tenant AND r.state IN ('running', 'unknown')
      AND r.required_action = ${k.siteAdd})
    AND (SELECT count(*) FROM operations r WHERE r.state = 'running'
      AND r.required_action = ${k.siteAdd}) < ${Gr}
  ELSE ${pe(c`o.tenant`,c`o.site`,"active")} END`,oi=c`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Be=c`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${ai}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,ze=c`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${R}`,sn=c`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function un(e,{storeId:t,generation:n}){let i=await pt(e,{storeId:t,generation:n}).writers.get();return i?.store_id===t&&i.generation===n}function ci(e,{storeId:t,generation:n,commands:i=[]}){if(S({storeId:t,generation:n},{storeId:"id",generation:"positive"}),!Array.isArray(i)||!i.every(o=>Jr.includes(o)))throw new Error("Invalid store input: commands");let a=Number(i.includes("site-add")),d=c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:u}=e,g=(o,s)=>u===ue.any||u===ue.testChange&&o===k.testChange&&s===Re,y=u===ue.any?c`(o.required_action <> ${k.siteAdd} OR ${a} = 1)`:u===ue.testChange?c`o.required_action = ${k.testChange} AND o.request = ${Re}`:c`1 = 0`,E=async o=>(await e.read(o)).rows,f=async o=>(await E(o))[0]??null;async function b({claimId:o,event:s,tenant:r=null,site:l=null,subject:p,actor:m},A,N,_){S({claimId:o},{claimId:"uuid"}),typeof m=="string"?(S({actor:m},{actor:"id"}),m="operator:"+m):m=m.kind+":"+m.name;let D=await cn({claim_id:o,event:s,tenant:r,site:l,subject:p,actor:m}),I=c`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${o})`,x=[c`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${o}, ${r}, ${l}, ${s}, ${p}, ${m}, ${R}, ${D},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${_} AND ${A}`,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${I}`];for(let te of N(I,o)){if(te.optional){x.push(te.optional);continue}x.push(te,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${I}`)}let z;try{z=await e.atomic(x)}catch(te){if(!(te instanceof F)||te.kind!=="unavailable")return{kind:"unknown",claimId:o};try{return{kind:(await f(c`SELECT digest FROM audit WHERE claim_id = ${o}`))?.digest===D?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:o}}}let ee=Array.isArray(z)&&z.length===x.length?z[0]?.changes:null;return ee===1?{kind:"won",claimId:o}:ee===0?{kind:"refused"}:{kind:"unknown",claimId:o}}async function h(o,s,r,l=d){let p=await b(o,s,r,l);return p.kind==="stored"?{kind:"unknown",claimId:o.claimId}:p}let w={tenant:"id",site:"id"},T=(o,s,r,l)=>c`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${o} AND o.site = ${s} AND ${l})`,v={add({claimId:o,actor:s,tenant:r}){return S({actor:s,tenant:r},{actor:"id",tenant:"id"}),h({claimId:o,event:"tenant.add",tenant:r,subject:r,actor:s},c`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,l=>[c`INSERT INTO tenants (id) SELECT ${r} WHERE ${l}`])},list:()=>E(c`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${R}) AS tokens
      FROM tenants t ORDER BY t.id`)},W=o=>c`EXISTS (SELECT 1 FROM tenants WHERE id = ${o})`,U={add({claimId:o,actor:s,tenant:r,principal:l}){return S({actor:s,tenant:r,principal:l},{actor:"id",tenant:"id",principal:"id"}),h({claimId:o,event:"principal.add",tenant:r,subject:l,actor:s},c`${W(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${l})`,p=>[c`INSERT INTO principals (tenant, id) SELECT ${r}, ${l} WHERE ${p}`])}},Y={add({claimId:o,actor:s,tenant:r,site:l}){return S({actor:s,tenant:r,site:l},{actor:"id",...w}),h({claimId:o,event:"site.add",tenant:r,site:l,subject:l,actor:s},c`${W(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${l})`,p=>[c`INSERT INTO sites (tenant, id) SELECT ${r}, ${l} WHERE ${p}`])},list:o=>E(c`SELECT tenant, id, state FROM sites WHERE tenant = ${o} ORDER BY id`)},Z={issue({claimId:o,actor:s,tenant:r,principal:l,digest:p,ttl:m}){S({actor:s,tenant:r,principal:l,digest:p},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let A=ke(m,V.token);return h({claimId:o,event:"token.issue",tenant:r,subject:p,actor:s},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${l})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${p})`,N=>[c`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${p}, ${r}, ${l}, ${A} WHERE ${N}`])},revoke({claimId:o,actor:s,tenant:r,digest:l}){return S({actor:s,tenant:r,digest:l},{actor:"id",tenant:"id",digest:"digest"}),h({claimId:o,event:"token.revoke",tenant:r,subject:l,actor:s},c`EXISTS (SELECT 1 FROM tokens WHERE digest = ${l} AND tenant = ${r} AND revoked_at IS NULL)`,p=>[c`UPDATE tokens SET revoked_at = ${R} WHERE digest = ${l} AND ${p}`])},list:o=>E(c`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${o} ORDER BY t.principal, t.digest`)};function P({actor:o,tenant:s,principal:r,site:l,action:p}){return S({actor:o,tenant:s,principal:r,action:p},{actor:"id",tenant:"id",principal:"id",action:"action"}),l!==null&&S({site:l},{site:"id"}),{subject:JSON.stringify([r,l,p]),match:c`tenant = ${s} AND principal = ${r} AND site IS ${l} AND action = ${p}`}}let j={list:(o,s)=>E(c`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${o} AND site IS ${s} ORDER BY principal, action`),add(o){let{claimId:s,actor:r,tenant:l,principal:p,site:m,action:A}=o,{subject:N,match:_}=P(o);return h({claimId:s,event:"grant.add",tenant:l,site:m,subject:N,actor:r},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${l} AND id = ${p})
          AND (${m} IS NULL OR ${pe(l,m,"active")})
          AND ${+(m===null||!$e.includes(A))} = 1
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${_})`,D=>[c`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${l}, ${p}, ${m}, ${A} WHERE ${D}`])},remove(o){let{claimId:s,actor:r,tenant:l,site:p}=o,{subject:m,match:A}=P(o);return h({claimId:s,event:"grant.remove",tenant:l,site:p,subject:m,actor:r},c`EXISTS (SELECT 1 FROM grants WHERE ${A})`,N=>[c`DELETE FROM grants WHERE ${A} AND ${N}`])}},ie={get:(o,s)=>f(c`SELECT * FROM enrollments WHERE tenant = ${o} AND site = ${s}`),set({claimId:o,actor:s,tenant:r,site:l,adminOrigin:p,state:m,expectedRevision:A,resume:N=!1}){if(S({actor:s,tenant:r,site:l,adminOrigin:p,expectedRevision:A},{actor:"id",...w,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(m)||N&&m!=="active")throw new Error("Invalid store input: state");return h({claimId:o,event:"enrollment."+(N?"resumed":m),tenant:r,site:l,subject:p,actor:s},X(c`${pe(r,l,"active")}
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${l}), 0) = ${A}`,...N?[c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${l}
            AND state = 'suspended' AND admin_origin = ${p})`]:[]),_=>[c`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${l}, ${p}, 1, ${m} WHERE ${_}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},oe={get:(o,s)=>f(c`SELECT * FROM policies WHERE tenant = ${o} AND site = ${s}`),set({claimId:o,actor:s,tenant:r,site:l,selfConfirm:p,expectedRevision:m}){return S({actor:s,tenant:r,site:l,selfConfirm:p,expectedRevision:m},{actor:"id",...w,selfConfirm:"flag",expectedRevision:"count"}),h({claimId:o,event:"policy.set",tenant:r,site:l,subject:"self_confirm="+p,actor:s},c`${pe(r,l,"active")}
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${l}), 0) = ${m}`,A=>[c`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${l}, 1, ${Number(p)} WHERE ${A}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},ce=(o,s,r,l)=>({optional:c`DELETE FROM sites
    WHERE tenant = ${o} AND id = ${s} AND state = 'pending' AND ${l}
      AND EXISTS (SELECT 1 FROM operations o WHERE o.id = ${r}
        AND o.required_action = ${k.siteAdd} AND o.run_claim IS NULL)`}),B=({claimId:o,actor:s,tenant:r,site:l,operationId:p})=>h({claimId:o,event:"operation.expire",tenant:r,site:l,subject:p,actor:s},T(r,l,p,c`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${R})`),m=>[c`UPDATE operations SET state = 'expired', updated = ${R} WHERE id = ${p} AND ${m}`,ce(r,l,p,m)]);async function q(o,s){try{let r=await f(c`SELECT id FROM operations WHERE tenant = ${o} AND site = ${s}
        AND state = 'queued' AND required_action = ${k.siteAdd} AND expires_at <= ${R}`);r&&await B({claimId:K(),actor:{kind:"service",name:"site-add"},tenant:o,site:s,operationId:r.id})}catch{}}let L={get:(o,s,r)=>f(c`SELECT * FROM operations WHERE tenant = ${o} AND site = ${s} AND id = ${r}`),async historyPage(o,s,r){let l=zt(o,s,r);return l.page(await E(l))},async submit({claimId:o,tenant:s,site:r,key:l,request:p,action:m,requesterDigest:A,ttl:N,changeId:_=null,enrollmentRevision:D=null,policyRevision:I=null}){S({tenant:s,site:r,key:l,request:p,action:m,requesterDigest:A},{...w,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let x=qe.includes(m);if(Pt(p)!==(x?null:m))throw new Error("Invalid store input: action");if(x)S({changeId:_,enrollmentRevision:D,policyRevision:I},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(_!==null||D!==null||I!==null)throw new Error("Invalid store input: changeId");let z=m===k.siteAdd;if(z&&p!==Ut(r))throw new Error("Invalid store input: request");let ee=ke(N,V.operation);if(!g(m,p))return{kind:"unsupported"};let te=await Ge(JSON.stringify([r,p])),ne=rn(A),jt=De({token:A,tenant:s,principal:ne,site:r,action:m}),_e=[jt,c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND principal = ${ne} AND key = ${l})`];z?_e.push(c`${a} = 1`,c`NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${s} AND id = ${r})`):_e.push(pe(s,r,"active")),x&&_e.push(c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND site = ${r} AND change_id = ${_})`,c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${s} AND site = ${r}
            AND state = 'active' AND revision = ${D})`,c`EXISTS (SELECT 1 FROM policies WHERE tenant = ${s} AND site = ${r} AND revision = ${I})`);let qt=c`tenant = ${s} AND state = 'queued' AND expires_at > ${R}`,He=c`tenant = ${s} AND created > ${R} - ${Zt}`,it=c`principal = ${ne}`,Ft=c`expires_at - ${R}`,We=c`created + ${Zt} - ${R}`,at=[[qt,Ft,Fr],[He,We,Ur],[X(qt,it),Ft,Pr],[X(He,it),We,Br]];if(z){let M=c`required_action = ${k.siteAdd}`;at.push([X(He,M),We,zr],[X(He,it,M),We,Xr])}let Cr=X(...at.map(([M,,be])=>c`(SELECT count(*) FROM operations WHERE ${M}) < ${be}`)),Lr=at.map(([M,be,je])=>c`coalesce((SELECT ${be} FROM operations WHERE ${M} ORDER BY 1 DESC LIMIT 1 OFFSET ${je-1}), 0)`).reduce((M,be)=>c`${M}, ${be}`);await L.completeLeftTest({tenant:s,site:r}),z&&await q(s,r);let ye=await b({claimId:o,event:"operation.submit",tenant:s,site:r,subject:o,actor:{kind:"token",name:A}},X(..._e,Cr),M=>[...z?[c`INSERT INTO sites (tenant, id, state) SELECT ${s}, ${r}, 'pending' WHERE ${M}`]:[],c`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${o}, ${s}, ${ne}, ${r}, ${l}, ${te}, 'queued', ${R}, ${R},
          ${p}, ${m}, ${A}, ${ee}, ${_}, ${D}, ${I}
        WHERE ${M}`],d);if(!["refused","stored"].includes(ye.kind))return ye;let st=ye.kind==="stored"?{kind:"unknown",claimId:o}:ye;try{let M=await f(c`SELECT * FROM operations WHERE tenant = ${s} AND principal = ${ne}
          AND key = ${l} AND ${jt}`);if(!M){let je=ye.kind==="refused"&&await f(c`SELECT max(${Lr}) AS wait WHERE ${X(..._e)}`);return je?.wait>0?{kind:"limited",retryAfter:je.wait}:st}return M.digest===te&&M.required_action===m&&M.requester_token===A&&M.change_id===_?{kind:"existing",operation:M}:{kind:"conflict"}}catch{return st===ye?{kind:"unavailable"}:st}},cancel({claimId:o,tenant:s,site:r,operationId:l,requesterDigest:p}){S({tenant:s,site:r,operationId:l,requesterDigest:p},{...w,operationId:"uuid",requesterDigest:"digest"});let m=De({token:p,tenant:s,principal:c`o.principal`,site:r,action:c`o.required_action`});return h({claimId:o,event:"operation.cancel",tenant:s,site:r,subject:l,actor:{kind:"token",name:p}},T(s,r,l,c`o.state = 'queued' AND ${m}`),A=>[c`UPDATE operations SET state = 'cancelled', updated = ${R} WHERE id = ${l} AND ${A}`,ce(s,r,l,A)])},expire({claimId:o,actor:s,tenant:r,site:l,operationId:p}){return S({actor:s,tenant:r,site:l,operationId:p},{actor:"id",...w,operationId:"uuid"}),B({claimId:o,actor:s,tenant:r,site:l,operationId:p})},claim({claimId:o,tenant:s,site:r,operationId:l,approvalId:p,configRevision:m}){S({tenant:s,site:r,operationId:l,approvalId:p,configRevision:m},{...w,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let A=De({token:c`a.approver_token`,tenant:c`a.tenant`,principal:c`a.approver`,site:c`a.site`,action:nn(c`a.action`)});return h({claimId:o,event:"operation.claim",tenant:s,site:r,subject:l,actor:{kind:"approval",name:p}},T(s,r,l,X(y,an,ze,dt,Be,sn,si,c`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${p} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${R}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${m}
          AND ${A})`)),N=>[c`UPDATE approvals SET consumed_at = ${R}, consumed_claim = ${o}
          WHERE id = ${p} AND consumed_at IS NULL AND ${N}`,c`UPDATE operations SET state = 'running', run_claim = ${o}, updated = ${R}
          WHERE id = ${l} AND state = 'queued' AND ${N}`])},finish({claimId:o,actor:s,tenant:r,site:l,operationId:p,runClaimId:m,state:A,result:N}){S({actor:s,tenant:r,site:l,operationId:p,runClaimId:m},{actor:"id",...w,operationId:"uuid",runClaimId:"uuid"}),A!=="unknown"&&S({state:A},{state:"outcome"});let _=N!==null&&typeof N=="object"&&"steps"in N&&!("code"in N),D=_?Xt(l,A,N):ve(N);if(_&&!D)throw new Error("Invalid store input: result");if(_&&A!=="unknown"&&D.steps.length===0!=(A==="refused"||A==="failed"))throw new Error("Invalid store input: result");let I=_?c`o.required_action = ${k.siteAdd}`:N===null&&A==="unknown"?c`1 = 1`:c`o.required_action <> ${k.siteAdd}`;return h({claimId:o,event:"operation."+A,tenant:r,site:l,subject:p,actor:s},T(r,l,p,c`o.state = 'running' AND o.run_claim = ${m} AND ${I}`),x=>[c`UPDATE operations SET state = ${A}, result = ${JSON.stringify(D)}, updated = ${R}
          WHERE id = ${p} AND state = 'running' AND ${x}`,..._&&A==="completed"?[c`UPDATE sites SET state = 'active'
            WHERE tenant = ${r} AND id = ${l} AND ${x}`]:[]])},completeTest({claimId:o,tenant:s,site:r,operationId:l,runClaimId:p}){return S({tenant:s,site:r,operationId:l,runClaimId:p},{...w,operationId:"uuid",runClaimId:"uuid"}),h({claimId:o,event:"operation.completed",tenant:s,site:r,subject:l,actor:{kind:"service",name:"test-change"}},T(s,r,l,c`o.state = 'running' AND o.run_claim = ${p}
        AND o.required_action = ${k.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),m=>[c`UPDATE operations SET state = 'completed', result = ${JSON.stringify(ve({code:0,ok:!0}))},
        updated = ${R} WHERE id = ${l} AND state = 'running' AND ${m}`])},async completeLeftTest({tenant:o,site:s}){S({tenant:o,site:s},w);try{let r=await f(c`SELECT id, run_claim FROM operations WHERE tenant = ${o} AND site = ${s}
          AND state = 'running' AND required_action = ${k.testChange}`);return r?await L.completeTest({claimId:K(),tenant:o,site:s,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:o,actor:s,tenant:r,site:l,operationId:p}){return S({actor:s,tenant:r,site:l,operationId:p},{actor:"id",...w,operationId:"uuid"}),h({claimId:o,event:"operation.recover",tenant:r,site:l,subject:p,actor:s},T(r,l,p,c`o.state = 'running'`),m=>[c`UPDATE operations SET state = 'unknown', updated = ${R}
          WHERE id = ${p} AND state = 'running' AND ${m}`])},async recoverAdds({actor:o}){S({actor:o},{actor:"id"});let s;try{s=await E(c`SELECT tenant, site, id FROM operations WHERE state = 'running'
          AND required_action = ${k.siteAdd} ORDER BY created, id`)}catch{return{kind:"unavailable"}}let r=[],l=[];for(let{tenant:p,site:m,id:A}of s){let{kind:N}=await L.recover({claimId:K(),actor:o,tenant:p,site:m,operationId:A});(N==="won"?r:l).push(A)}return{kind:"done",recovered:r,left:l}},settle({claimId:o,actor:s,tenant:r,site:l,operationId:p,state:m,evidence:A=null}){if(S({actor:s,tenant:r,site:l,operationId:p,state:m},{actor:"id",...w,operationId:"uuid",state:"outcome"}),A===null)return h({claimId:o,event:"operation.settle",tenant:r,site:l,subject:p,actor:s},T(r,l,p,c`o.state = 'unknown' AND o.required_action IS NOT ${k.siteAdd}`),_=>[c`UPDATE operations SET state = ${m}, updated = ${R}
            WHERE id = ${p} AND state = 'unknown' AND ${_}`]);if(!Object.hasOwn(Vt,A)||!Vt[A].includes(m))throw new Error("Invalid store input: evidence");let N=c`NOT EXISTS (SELECT 1 FROM audit e WHERE e.subject = o.id
        AND e.event IN ('operation.settle.refused.nothing_left', 'operation.settle.failed.nothing_left'))`;return h({claimId:o,event:"operation.settle."+m+"."+A,tenant:r,site:l,subject:p,actor:s},T(r,l,p,X(c`o.required_action = ${k.siteAdd}
        AND o.state IN ('unknown', 'refused', 'failed', 'partial')`,pe(c`o.tenant`,c`o.site`,"pending"),N)),_=>[c`UPDATE operations SET state = ${m}, updated = ${R},
          result = CASE WHEN result IS NULL OR result = 'null' THEN result ELSE json_set(result, '$.state', ${m}) END
          WHERE id = ${p} AND ${_}`,...A==="nothing_left"?[c`DELETE FROM sites
          WHERE tenant = ${r} AND id = ${l} AND state = 'pending' AND ${_}`]:[],...A==="site_answers"?[c`UPDATE sites SET state = 'active'
          WHERE tenant = ${r} AND id = ${l} AND ${_}`]:[]])},handOver({claimId:o,actor:s,tenant:r,site:l,operationId:p}){return S({actor:s,tenant:r,site:l,operationId:p},{actor:"id",...w,operationId:"uuid"}),h({claimId:o,event:"operation.handover",tenant:r,site:l,subject:p,actor:s},T(r,l,p,c`o.required_action = ${k.siteAdd}
          AND o.state IN ('completed', 'refused', 'failed')`),()=>[])},async getAdd({tenant:o,operationId:s,callerDigest:r}){return S({tenant:o,operationId:s,callerDigest:r},{tenant:"id",operationId:"uuid",callerDigest:"digest"}),f(c`SELECT o.id, o.tenant, o.site, o.state, o.digest, o.request, o.result, o.created, o.updated, o.expires_at
        FROM operations o WHERE o.id = ${s} AND o.tenant = ${o} AND o.required_action = ${k.siteAdd}
          AND EXISTS (SELECT 1 FROM tokens t WHERE t.digest = ${r} AND t.tenant = o.tenant
            AND t.revoked_at IS NULL AND t.expires_at > ${R}
            AND (t.principal = o.principal OR EXISTS (SELECT 1 FROM grants g WHERE g.tenant = t.tenant
              AND g.principal = t.principal AND g.site IS NULL AND g.action IN ${ln})))`)}},O={issue({claimId:o,tenant:s,site:r,operationId:l,approverDigest:p,configRevision:m,ttl:A,digest:N=null}){S({tenant:s,site:r,operationId:l,approverDigest:p,configRevision:m},{...w,operationId:"uuid",approverDigest:"digest",configRevision:"id"}),N!==null&&S({digest:N},{digest:"digest"});let _=ke(A,V.approval),D=rn(p);return h({claimId:o,event:"approval.issue",tenant:s,site:r,subject:l,actor:{kind:"token",name:p}},T(s,r,l,X(y,ze,an,dt,Be,De({token:p,tenant:s,principal:D,site:r,action:nn(c`o.required_action`)}),c`${D} <> o.principal`,c`(o.digest = ${N} OR (${N} IS NULL AND o.required_action <> ${k.siteAdd}))`)),I=>[c`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${o}, ${D}, o.principal, o.tenant, o.site, o.id, ${_},
            o.digest, ${m}, o.required_action, o.requester_token, ${p}
          FROM operations o WHERE o.id = ${l} AND ${I}`])}},ae=(o,s,r)=>c`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${o} AND e.site = ${s} AND e.state = 'active' AND e.revision = ${r})`,It=(o,s,r)=>c`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${o} AND l.site = ${s} AND l.used_claim IS NULL
      AND l.expires_at > ${R} AND ${ae(o,s,c`l.enrollment_revision`)})`,Ct=(o,s,r)=>c`UPDATE challenges SET used_claim = ${s}
    WHERE digest = ${o} AND used_claim IS NULL AND ${r}`;function Lt(o,s){let{claimId:r,tenant:l,site:p,operationId:m,challengeDigest:A,credentialId:N,signCount:_,backupState:D}=s;S({tenant:l,site:p,operationId:m,challengeDigest:A,credentialId:N,signCount:_,backupState:D},{...w,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let I=o==="confirm",x=c`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${N} AND k.enabled = 1
      AND (${_} > k.sign_count OR (${_} = 0 AND k.sign_count = 0)))`,z=c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${A}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${o} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${R})`,ee=[ze,Be,x,z],te=c`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${N} AND g.action = o.required_action)`;return I&&ee.push(y,oi,te,dt,sn),h({claimId:r,event:"operation."+o,tenant:l,site:p,subject:m,actor:{kind:"passkey",name:N}},T(l,p,m,X(...ee)),ne=>[Ct(A,r,ne),c`UPDATE passkeys SET sign_count = ${_}, backup_state = ${Number(D)}
        WHERE tenant = ${l} AND site = ${p} AND credential_id = ${N} AND ${ne}`,I?c`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${R}
          WHERE id = ${m} AND state = 'queued' AND ${ne}`:c`UPDATE operations SET state = 'refused', updated = ${R}
          WHERE id = ${m} AND state = 'queued' AND ${ne}`])}let Mt=o=>c`${o} AND used_claim IS NULL AND expires_at > ${R}`,rt=o=>c`(SELECT count(*) FROM challenges WHERE ${Mt(o)}) < ${qr}`,Ht=o=>({optional:c`DELETE FROM challenges WHERE ${o} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${R} ORDER BY expires_at LIMIT ${Kr})`}),Rr={issue({claimId:o,actor:s,tenant:r,site:l,purpose:p,digest:m,ttl:A,operationId:N=null,linkDigest:_=null}){S({actor:s,tenant:r,site:l,digest:m},{actor:"id",...w,digest:"digest"});let D=ke(A,V.challenge),I={claimId:o,event:"challenge."+p,tenant:r,site:l,subject:m,actor:{kind:"page",name:s}};if(p==="register"&&N===null)return S({linkDigest:_},{linkDigest:"digest"}),h(I,c`${It(r,l,_)} AND ${rt(c`link_digest = ${_}`)}`,x=>[Ht(x),c`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${m}, l.tenant, l.site, ${p}, l.digest, l.enrollment_revision, ${D}
            FROM registration_links l WHERE l.digest = ${_} AND ${x}`]);if(!["confirm","refuse"].includes(p)||_!==null)throw new Error("Invalid store input: purpose");return S({operationId:N},{operationId:"uuid"}),h(I,T(r,l,N,X(ze,Be,c`o.enrollment_revision IS NOT NULL`,rt(c`operation_id = ${N}`))),x=>[Ht(x),c`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${m}, o.tenant, o.site, ${p}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${D}
          FROM operations o WHERE o.id = ${N} AND ${x}`])},async retryAfter(o,s,{operationId:r=null,linkDigest:l=null}){if(S({tenant:o,site:s},w),r===null==(l===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?S({linkDigest:l},{linkDigest:"digest"}):S({operationId:r},{operationId:"uuid"});let p=r===null?c`link_digest = ${l}`:c`operation_id = ${r}`;return(await f(c`SELECT min(expires_at) - ${R} AS wait FROM challenges
        WHERE tenant = ${o} AND site = ${s} AND ${Mt(p)} AND NOT ${rt(p)}`)).wait},async startedWith({tenant:o,site:s,operationId:r,challengeDigest:l,credentialId:p}){return S({tenant:o,site:s,operationId:r,challengeDigest:l,credentialId:p},{...w,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await f(c`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${o} AND o.site = ${s}
          AND c.digest = ${l}
          AND a.actor = ${"passkey:"+p}`)!=null},confirm:o=>Lt("confirm",o),refuse:o=>Lt("refuse",o)},Wt=(o,s,r,l)=>c`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${o} AND r.site = ${s} AND r.state = 'pending' AND ${l})`,vr={get:(o,s,r)=>f(c`SELECT * FROM passkeys WHERE tenant = ${o}
      AND site = ${s} AND credential_id = ${r}`),list:(o,s)=>E(c`SELECT * FROM passkeys WHERE tenant = ${o} AND site = ${s} ORDER BY created, credential_id`),pending:(o,s)=>E(c`SELECT * FROM pending_registrations WHERE tenant = ${o} AND site = ${s}
      AND state = 'pending' AND expires_at > ${R} ORDER BY expires_at, id`),issueLink({claimId:o,actor:s,tenant:r,site:l,principal:p,digest:m,ttl:A}){S({actor:s,tenant:r,site:l,principal:p,digest:m},{actor:"id",...w,principal:"id",digest:"digest"});let N=ke(A,V.link);return h({claimId:o,event:"passkey.link",tenant:r,site:l,subject:m,actor:s},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${p})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${l} AND state = 'active')`,_=>[c`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${m}, e.tenant, e.site, ${p}, e.revision, ${N}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${l} AND ${_}`])},async register({claimId:o,tenant:s,site:r,linkDigest:l,challengeDigest:p,credentialId:m,publicKey:A,signCount:N,backupEligible:_,backupState:D,ttl:I}){S({tenant:s,site:r,linkDigest:l,challengeDigest:p,credentialId:m,publicKey:A,signCount:N,backupEligible:_,backupState:D},{...w,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let x=ke(I,V.registration),z=await ut(A);return h({claimId:o,event:"passkey.register",tenant:s,site:r,subject:o,actor:{kind:"link",name:l}},X(It(s,r,l),c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${p}
        AND c.purpose = 'register' AND c.link_digest = ${l} AND c.tenant = ${s} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${R})`),ee=>[Ct(p,o,ee),c`UPDATE registration_links SET used_claim = ${o}
          WHERE digest = ${l} AND used_claim IS NULL AND ${ee}`,c`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${o}, l.digest, l.tenant, l.site, l.principal, ${m}, ${A}, ${z},
            ${N}, ${Number(_)}, ${Number(D)}, l.enrollment_revision, ${x}, 'pending'
          FROM registration_links l WHERE l.digest = ${l} AND ${ee}`])},accept({claimId:o,actor:s,tenant:r,site:l,pendingId:p,code:m}){return S({actor:s,tenant:r,site:l,pendingId:p,code:m},{actor:"id",...w,pendingId:"uuid",code:"id"}),h({claimId:o,event:"passkey.accept",tenant:r,site:l,subject:p,actor:s},Wt(r,l,p,c`r.short_code = ${m} AND r.expires_at > ${R}
          AND ${ae(r,l,c`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),A=>[c`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${p} AND state = 'pending' AND ${A}`,c`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${R}
            FROM pending_registrations r WHERE r.id = ${p} AND ${A}`])},refuse({claimId:o,actor:s,tenant:r,site:l,pendingId:p}){return S({actor:s,tenant:r,site:l,pendingId:p},{actor:"id",...w,pendingId:"uuid"}),h({claimId:o,event:"passkey.refuse",tenant:r,site:l,subject:p,actor:s},Wt(r,l,p,c`1 = 1`),m=>[c`UPDATE pending_registrations SET state = 'refused' WHERE id = ${p} AND ${m}`])},disable({claimId:o,actor:s,tenant:r,site:l,credentialId:p}){S({actor:s,tenant:r,site:l,credentialId:p},{actor:"id",...w,credentialId:"blob"});let m=c`tenant = ${r} AND site = ${l} AND credential_id = ${p}`;return h({claimId:o,event:"passkey.disable",tenant:r,site:l,subject:p,actor:s},c`EXISTS (SELECT 1 FROM passkeys WHERE ${m} AND enabled = 1)`,A=>[c`UPDATE passkeys SET enabled = 0 WHERE ${m} AND ${A}`])},enable({claimId:o,actor:s,tenant:r,site:l,credentialId:p,host:m}){S({actor:s,tenant:r,site:l,credentialId:p,host:m},{actor:"id",...w,credentialId:"blob",host:"host"});let A=c`k.tenant = ${r} AND k.site = ${l} AND k.credential_id = ${p}`,N=c`json_extract(r.subject, '$[2]')`;return h({claimId:o,event:"passkey.enable",tenant:r,site:l,subject:p,actor:s},c`EXISTS (SELECT 1 FROM passkeys k WHERE ${A} AND k.enabled = 0
          AND (SELECT ${N} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${m}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${N} <> ${m}
            AND r.at > k.created - ${Yr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,_=>[c`UPDATE passkeys AS k SET enabled = 1 WHERE ${A} AND ${_}`])}},Le=o=>c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${o})`,Te=(o,s)=>c`UPDATE writer_authority SET generation = ${n+1}, phase = ${o}
    WHERE singleton = 1 AND ${s}`,Me=(o,s)=>{if(S({other:o,snapshot:s},{other:"id",snapshot:"digest"}),o===t)throw new Error("Invalid store input: other");return JSON.stringify([o,s])},Dr={get:()=>f(c`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:o,actor:s}){return S({actor:s},{actor:"id"}),h({claimId:o,event:"writer.initialize",subject:t+"/1",actor:s},c`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[c`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],c`1 = 1`)},advance({claimId:o,actor:s,phase:r,idle:l=!1}){if(S({actor:s,idle:l},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return h({claimId:o,event:"writer."+r,subject:t+"/"+(n+1),actor:s},c`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Qt} AND (${+!l} = 1 OR ${en})`,p=>[Te(r,p)],c`1 = 1`)}},Or={retire({claimId:o,actor:s,destination:r,snapshot:l,last:p}){return S({actor:s,last:p},{actor:"id",last:"digest"}),h({claimId:o,event:"writer.moved",subject:Me(r,l),actor:s},c`${Qt} AND ${en} AND ${Pe(p)}`,m=>[Te("paused",m),tn(m)],Le("paused"))},open({claimId:o,actor:s,source:r,snapshot:l,last:p}){return S({actor:s,last:p},{actor:"id",last:"digest"}),h({claimId:o,event:"writer.open",subject:Me(r,l),actor:s},c`${Xe} = 'store.restore' AND ${Pe(p)}`,m=>[Te("active",m)],Le("paused"))},abandon({claimId:o,actor:s,source:r,snapshot:l,last:p,phase:m}){return S({actor:s,last:p},{actor:"id",last:"digest"}),h({claimId:o,event:"writer.abandoned",subject:Me(r,l),actor:s},c`${Xe} IN ('store.restore', 'writer.open') AND ${Pe(p)}`,A=>[Te("paused",A),tn(A)],Le(m))},reclaim({claimId:o,actor:s,destination:r,snapshot:l,last:p}){return S({actor:s,last:p},{actor:"id",last:"digest"}),h({claimId:o,event:"writer.reclaimed",subject:Me(r,l),actor:s},c`${Xe} = 'writer.moved' AND ${Pe(p)}`,m=>[Te("active",m)],Le("paused"))}};async function xr(o){S({claimId:o},{claimId:"uuid"});try{let s=await f(c`SELECT event, subject FROM audit WHERE claim_id = ${o}`);return s?{kind:"won",claimId:o,event:s.event,subject:s.subject}:{kind:"unknown",claimId:o}}catch{return{kind:"unknown",claimId:o}}}let Ir={list:o=>E(c`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${o} ORDER BY a.seq`),async verify({pageSize:o=500,count:s=null}={}){S({pageSize:o},{pageSize:"positive"}),s!==null&&S({count:s},{count:"positive"});let r=ri,l=0;for(;;){let p=s===null?o:Math.min(o,s-r.count),m=await E(c`SELECT * FROM audit WHERE seq > ${l} ORDER BY seq LIMIT ${p}`);for(let A of m){let N=await ii(r,A);if(N.reason)return{ok:!1,seq:A.seq,claimId:A.claim_id,reason:N.reason};r=N,l=A.seq}if(r.count===s)return{ok:!0,...r};if(m.length<p)return s!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:Or,store:{auth:Gt((o,s)=>E({sql:o,params:s})," AND expires_at > "+R.sql),tenants:v,principals:U,sites:Y,tokens:Z,grants:j,enrollments:ie,policies:oe,operations:L,approvals:O,challenges:Rr,passkeys:vr,writers:Dr,audit:Ir,resolve:xr}}}var pt=(e,t)=>ci(e,t).store;var Oe=Object.freeze([Re]),re=1024,di=36e5,Q=(e,t)=>[e,{error:{kind:t}}];async function we(e){let t=e.body?.getReader(),n=new Uint8Array(re),i=0;for(;t;){let{done:a,value:d}=await t.read();if(a)break;if(i+d.length>re)return t.cancel().catch(()=>{}),null;n.set(d,i),i+=d.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,i))}async function pn(e,t){if(new URL(e.url).search)return Q(400,"invalid_query");let n;try{n=await we(e)}catch{return Q(400,"invalid_request")}return n===null?Q(413,"too_large"):t.includes(n)?null:Q(400,"invalid_request")}async function li(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),i=>i.toString(16).padStart(2,"0")).join("")}async function fn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var ft=(e,t)=>e?.required_action===k.testChange&&e.principal===t.principal;async function hn(e,{tenant:t,site:n,caller:i,request:a}){if(a.headers.get("content-type")!=="application/json")return Q(415,"unsupported_media_type");let d=await pn(a,Oe);if(d)return d;let u=a.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(u))return Q(400,"invalid_idempotency_key");let g=await e.enrollments.get(t,n),y=await e.policies.get(t,n),E=await fn(e,e.operations.submit({claimId:K(),tenant:t,site:n,key:u,request:Oe[0],action:k.testChange,requesterDigest:i.digest,ttl:di,changeId:await li(i.principal,u),enrollmentRevision:g?.revision??1,policyRevision:y?.revision??1}));if(E.kind==="won")return[201,{operationId:E.claimId,state:"queued"}];if(E.kind==="existing")return[200,{operationId:E.operation.id,state:E.operation.state}];if(E.kind==="limited")return[...Q(429,"limited"),{"retry-after":String(Math.ceil(E.retryAfter/1e3))}];let f={conflict:409,refused:409,unsupported:409}[E.kind];return f?Q(f,E.kind):Q(503,"store_unavailable")}async function gn(e,{tenant:t,site:n,id:i,caller:a,request:d}){let u=await pn(d,[""]);if(u)return u;let g=await e.operations.get(t,n,i);if(!ft(g,a))return Q(404,"not_found");let y=[200,{operationId:i,state:"cancelled"}];if(g.state==="cancelled")return y;let{kind:E}=await fn(e,e.operations.cancel({claimId:K(),tenant:t,site:n,operationId:i,requesterDigest:a.digest}));return E==="won"?y:E==="refused"?Q(409,"refused"):Q(503,"store_unavailable")}var ui=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,pi={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},mt=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function An(e){let t=ui.exec(new URL(e.url).pathname);if(!(!t||e.method!==pi[t[2]]))return{tenant:t[1],name:t[2]}}var mn=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],ht=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],G=(e,t)=>[e,{error:{kind:t}}],kn=(e,t)=>{let n=e.filter(i=>i.action===t);return{tenantWide:n.some(i=>i.site===null),sites:[...new Set(n.map(i=>i.site).filter(i=>i!==null))].sort()}};function fi(e,t,{auth:n,siteStatus:i,writeStore:a,preflight:d,siteAdd:u}){let g={[k.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!i,"site"]],[k.preflight]:[["site.add.preflight",!!d?.available(t),"tenant"]],[k.operationsRead]:[["operations.read",!0,"site"]],[k.testChange]:[["operations.test_change",!!a,"site"]],[k.siteAdd]:[["site.add",!!u?.available(t),"tenant"]],[k.siteAddApprove]:[["site.add.approve",!!u?.available(t),"tenant"]]},y=[];for(let E of[...new Set(e.map(f=>f.action))].sort()){let f=kn(e,E);for(let[b,h,w]of g[E]??[[E,!1]]){let T=h?w==="tenant"&&!f.tenantWide?"tenant_grant_needed":w==="site"&&!f.sites.length?"site_grant_needed":void 0:"not_served";y.push({capability:b,action:E,...f,support:T?"unavailable":"available",...T&&{reason:T}})}}return{capabilities:y}}async function hi(e,t,n){if(new URL(e.url).search)return G(400,"invalid_query");if(!n?.available(t))return G(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return G(415,"unsupported_media_type");let i,a;try{i=await we(e)}catch{return G(400,"invalid_input")}if(i===null)return[413,{error:{kind:"too_large",limit:re}}];if(!mt.test(i))return G(400,"invalid_input");try{a=JSON.parse(i)}catch{return G(400,"invalid_input")}let d=await n.run(t,{name:a.name},{signal:e.signal});return d.kind==="preflight"?[200,{kind:"preflight",...d.result}]:d.kind==="invalid_input"?G(400,"invalid_input"):d.kind==="limited"?G(429,"limited"):G(503,d.kind==="busy"?"busy":"unavailable")}async function wn(e,t,n){let{auth:i,preflight:a,ready:d}=n,{tenant:u,name:g}=e;try{await d()}catch{return G(503,"store_unavailable")}if(g==="preflights/site-add"){let f=await le(i,mn(t),{tenant:u,site:null,action:k.preflight});if(!f.allowed)return ht(f);try{return await hi(t,u,a)}catch{return G(503,"unavailable")}}let y=await Fe(i,mn(t),u);if(!y.allowed)return ht(y);let E=kn(y.grants,k.siteRead);if(g==="sites"&&!E.tenantWide&&!E.sites.length)return ht({kind:"forbidden"});if(new URL(t.url).search||t.body)return G(400,"invalid_query");if(g==="capabilities")return[200,fi(y.grants,u,n)];if(typeof i.sites!="function")return G(501,"capability_unavailable");try{return[200,{sites:(await i.sites(u)).filter(({id:b})=>E.tenantWide||E.sites.includes(b)).map(({id:b,state:h})=>({siteId:b,state:h}))}]}catch{return G(503,"store_unavailable")}}var xe={type:"string"},gt=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),En=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),yn={403:{description:"Refused"},503:{description:"Store unavailable"}},bn={name:"tenant",in:"path",required:!0,schema:xe};function Nn(e){let t="/api/v1/tenants/{tenant}/",n=(a,d)=>({get:{operationId:a,parameters:[bn],security:[{bearer:[]}],responses:{200:En("Success",d),400:{description:"Unexpected query or request body"},...yn}}}),i={[t+"capabilities"]:n("listCapabilities",gt({capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:xe,action:xe,tenantWide:{type:"boolean"},sites:{type:"array",items:xe},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}})),[t+"sites"]:n("listSites",gt({sites:{type:"array",items:gt({siteId:xe,state:{enum:["pending","active"],description:"pending: an add holds this name, and the site is not ready"}})}}))};return e&&(i[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[bn],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:En("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...yn,413:{description:"Body above "+re+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),i}var gi=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/site-adds(?:\/([a-zA-Z0-9_-]+)(?:\/(approve|cancel))?)?$/,mi=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,Ei=/^\s*\{\s*"digest"\s*:\s*"[0-9a-f]{64}"\s*\}\s*$/,vn=/^[A-Za-z0-9_-]{1,128}$/,At="from_operator";function Dn(e){let t=gi.exec(new URL(e.url).pathname);if(!t)return;let[,n,i,a]=t,d=i===void 0?"submit":a??"lookup";return e.method===(d==="lookup"?"GET":"POST")?{tenant:n,id:i,name:d}:void 0}var yi=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],H=(e,t)=>[e,{error:{kind:t}}],kt=()=>H(503,"store_unavailable"),Se=()=>H(404,"not_found");async function bi(e,t,n){let{tenant:i,name:a}=e,d=yi(t);if(a==="submit"||a==="approve"){let g=a==="submit"?k.siteAdd:k.siteAddApprove,y=await le(n,d,{tenant:i,site:null,action:g});return y.allowed?{digest:y.digest,holds:!0}:y.kind==="store_unavailable"?{reply:kt()}:{reply:a==="submit"?H(403,"forbidden"):Se()}}let u=await Fe(n,d,i);return u.allowed?{digest:u.digest,holds:u.grants.some(g=>g.site===null&&(g.action===k.siteAdd||g.action===k.siteAddApprove))}:{reply:u.kind==="store_unavailable"?kt():Se()}}async function Sn(e,t){if(e.headers.get("content-type")!=="application/json")return{reply:H(415,"unsupported_media_type")};let n;try{n=await we(e)}catch{return{reply:H(400,"invalid_input")}}if(n===null)return{reply:[413,{error:{kind:"too_large",limit:re}}]};if(!t.test(n))return{reply:H(400,"invalid_input")};try{return{body:JSON.parse(n)}}catch{return{reply:H(400,"invalid_input")}}}function Et(e){return e==="invalid_input"?H(400,"invalid_input"):e==="not_found"?Se():["refused","conflict","unsupported"].includes(e)?H(409,e==="conflict"?"conflict":"refused"):H(503,e==="busy"||e==="unknown"?e:"unavailable")}var Ai={async submit({tenant:e},t,n,i){if(!n.available(e))return H(501,"capability_unavailable");let{body:a,reply:d}=await Sn(t,mt);if(d)return d;let u=t.headers.get("idempotency-key")??"";if(!vn.test(u))return H(400,"invalid_idempotency_key");let g=await n.submit(i,e,a.name,u);return g.kind==="limited"?[429,{error:{kind:"limited"}},{"retry-after":String(Math.ceil(g.retryAfter/1e3))}]:g.kind!=="submitted"&&g.kind!=="existing"?Et(g.kind):[g.kind==="submitted"?201:200,{kind:g.kind,operationId:g.operationId,state:g.state,digest:g.digest}]},async approve({tenant:e,id:t},n,i,a){if(!i.available(e))return H(501,"capability_unavailable");if(!mi.test(t))return Se();let{body:d,reply:u}=await Sn(n,Ei);if(u)return u;let g=await i.approve(a,e,t,d.digest);return g.kind!=="started"?Et(g.kind):[202,{kind:"started",operationId:g.operationId,credentials:At}]},async lookup({tenant:e,id:t},n,i,a){let d=await i.lookup(a,e,t);if(d.kind!=="add")return Se();let{operationId:u,site:g,state:y,steps:E,created:f,updated:b,expiresAt:h}=d;return[200,{kind:"add",operationId:u,site:g,state:y,digest:d.digest,steps:E,created:f,updated:b,expiresAt:h,credentials:At}]},async cancel({tenant:e,id:t},n,i,a){let d;try{d=await we(n)}catch{return H(400,"invalid_input")}if(d!=="")return H(400,"invalid_input");let u=await i.cancel(a,e,t);return u.kind==="cancelled"?[200,{operationId:u.operationId,state:"cancelled"}]:Et(u.kind)}};async function On(e,t,{auth:n,siteAdd:i,ready:a}){try{await a()}catch{return kt()}let d=await bi(e,t,n);if(d.reply)return d.reply;if(new URL(t.url).search)return H(400,"invalid_query");if(!i)return d.holds?H(501,"capability_unavailable"):Se();try{return await Ai[e.name](e,t,i,d.digest)}catch{return H(503,e.name==="lookup"?"unavailable":"unknown")}}var fe={type:"string"},yt={type:"string",pattern:"^[0-9a-f]{64}$"},Ne=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),Ie=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),Tn=e=>({name:e,in:"path",required:!0,schema:fe}),_n=e=>({required:!0,content:{"application/json":{schema:e}}}),Je={400:{description:"Unexpected query or input"},501:{description:"This service cannot run an add"},503:{description:"Service or store unavailable, busy, or the result is not known. After unknown, look up the operation or send the same key again"}},bt={description:"No such operation, no grant for it, or another tenant. One reply for all"},$n={413:{description:"Body above "+re+" bytes"},415:{description:"Content type is not application/json"}},Rn={const:At,description:"The operator gives the site URL and the credentials"};function xn(){let e="/api/v1/tenants/{tenant}/site-adds",t=(a,d,u,g)=>({operationId:a,parameters:[Tn("tenant"),...d],security:[{bearer:[]}],responses:u,...g}),n=Tn("operationId"),i=a=>Ne({kind:{const:a},operationId:fe,state:fe,digest:yt});return{[e]:{post:t("submitSiteAdd",[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:vn.source}}],{201:Ie("Queued. Another person must approve it",i("submitted")),200:Ie("The operation of an earlier request with this key",i("existing")),...Je,403:{description:"Refused"},...$n,409:{description:"The name is taken or not allowed, or another request has this key"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}},{requestBody:_n(Ne({name:{type:"string",pattern:"^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$"}}))})},[e+"/{operationId}"]:{get:t("getSiteAdd",[n],{200:Ie("The state of the add",Ne({kind:{const:"add"},operationId:fe,site:fe,state:{enum:["queued","running","completed","refused","failed","partial","unknown","cancelled","expired"]},digest:yt,steps:{type:"array",items:{enum:Ue},description:"What the run can have made at the provider"},created:{type:"integer"},updated:{type:"integer"},expiresAt:{type:["integer","null"]},credentials:Rn})),...Je,404:bt})},[e+"/{operationId}/approve"]:{post:t("approveSiteAdd",[n],{202:Ie("The run started. Look up its state",Ne({kind:{const:"started"},operationId:fe,credentials:Rn})),...Je,404:bt,...$n,409:{description:"Refused: the requester, a wrong digest, or not queued"}},{summary:"A second person approves the change with this digest",requestBody:_n(Ne({digest:yt}))})},[e+"/{operationId}/cancel"]:{post:t("cancelSiteAdd",[n],{200:Ie("Cancelled. Nothing was started",Ne({operationId:fe,state:{const:"cancelled"}})),...Je,404:bt,409:{description:"Refused: not queued, or not the requester. No signal goes to a run"}},{summary:"The requester stops a queued add. The body is empty"})}}}var In=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Cn=String.raw`export const TEXT_LIMIT = 200;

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
`,Ln=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,Mn=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var Hn="([A-Za-z0-9_-]{1,256})";var Wn=new RegExp("^/passkeys/register/"+Hn+"/"+Hn+"$");async function jn(e,{tenant:t,site:n,operationId:i}){try{let a=await e.operations.get(t,n,i);if(a?.required_action!==k.testChange)return{kind:"refused"};if(a.state==="completed")return{kind:"completed"};if(a.state!=="running")return{kind:"refused"};let{kind:d}=await e.operations.completeTest({claimId:K(),tenant:t,site:n,operationId:i,runClaimId:a.run_claim});return d==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,i)).state==="completed"?"completed":d}}catch{return{kind:"unavailable"}}}var de=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},$=(e,t)=>{if(!e)throw new de(t)};function ge(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function he(e){$(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return $(ge(t)===e,"malformed"),t}var Fn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),Nt=(e,t)=>e.length===t.length&&e.every((n,i)=>n===t[i]);function Ke(e,t,n){$(n<8&&t<e.length,"malformed");let i=e[t]>>5,a=e[t]&31,d=t+1,u=a;if(i===7)return $(a>=20&&a<=22,"malformed"),[[!1,!0,null][a-20],d];if(a>=24){$(a<=26,"malformed");let E=1<<a-24;$(d+E<=e.length,"malformed"),u=0;for(let f of e.subarray(d,d+E))u=u*256+f;$(u>=[24,256,65536][a-24],"malformed"),d+=E}if(i===0)return[u,d];if(i===1)return[-1-u,d];if(i===2||i===3){$(u<=e.length-d,"malformed");let E=e.subarray(d,d+u);return[i===2?E:Pn(E),d+u]}$(i!==6,"malformed");let g=()=>{let[E,f]=Ke(e,d,n+1);return d=f,E};if(i===4){let E=[];for(let f=0;f<u;f++)E.push(g());return[E,d]}let y=new Map;for(let E=0;E<u;E++){let f=g();$(["string","number"].includes(typeof f)&&!y.has(f),"malformed"),y.set(f,g())}return[y,d]}function Un(e){let[t,n]=Ke(e,0,0);return $(n===e.length,"malformed"),t}function Pn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new de("malformed")}}function Bn(e,{type:t,challenge:n,origin:i}){let a=Pn(e),d;try{d=JSON.parse(a)}catch{throw new de("malformed")}$(d!==null&&typeof d=="object"&&!Array.isArray(d)&&JSON.stringify(d)===a.replaceAll("\\/","/"),"malformed"),$(d.type===t,"type"),$(typeof n=="string"&&n.length>0&&d.challenge===n,"challenge"),$(typeof i=="string"&&d.origin===i,"origin"),$((d.crossOrigin===void 0||d.crossOrigin===!1)&&d.topOrigin===void 0,"cross_origin")}async function zn(e,t,n){$(e.length>=37,"malformed"),$(typeof t=="string"&&t.length>0&&Nt(e.subarray(0,32),await Fn(new TextEncoder().encode(t))),"rp_id");let i=e[32];$(i&1,"user_presence"),$(i&4,"user_verification");let a=!!(i&8),d=!!(i&16);$(a||!d,"backup_flags");let u=new DataView(e.buffer,e.byteOffset).getUint32(33);$(!!(i&64)===n,"malformed");let g={signCount:u,backupEligible:a,backupState:d},y=37;if(n){$(e.length>=55,"malformed");let E=e[53]*256+e[54];y=55+E,$(E>=1&&E<=1023&&y<e.length,"credential_id"),g.credentialId=e.subarray(55,y);let[,f]=Ke(e,y,0);g.publicKey=e.subarray(y,f),y=f}if(i&128){let[E,f]=Ke(e,y,0);$(E instanceof Map,"malformed"),y=f}return $(y===e.length,"malformed"),g}var wt=2n**256n-2n**224n+2n**192n+2n**96n-1n,ki=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,qn=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function wi(e,t){return e<wt&&t<wt&&(t*t-e*e*e+3n*e-ki)%wt===0n}async function Xn(e){let t=Un(e);$(t instanceof Map,"public_key");let n=(y,E)=>{let f=t.get(y);return $(f instanceof Uint8Array&&(E===void 0||f.length===E),"public_key"),f},i=t.get(3);$(i===-7||i===-257,"algorithm");let a,d,u,g;if(i===-7){$(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let y=n(-2,32),E=n(-3,32);$(wi(qn(y),qn(E)),"public_key"),a="raw",d=Uint8Array.from([4,...y,...E]),u={name:"ECDSA",namedCurve:"P-256"}}else{let y=n(-1),E=n(-2);g=y.length,$(t.size===4&&t.get(1)===3&&y.length>=256&&y.length<=512&&y[0]>=(y.length===256?128:1)&&y.at(-1)%2===1&&Nt(E,[1,0,1]),"public_key"),a="jwk",d={kty:"RSA",n:ge(y),e:ge(E)},u={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:i,signatureLength:g,key:await crypto.subtle.importKey(a,d,u,!1,["verify"])}}catch{throw new de("public_key")}}function Ni(e){let t=new Uint8Array(64);$(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let i of[32,64]){let a=e[n+1],d=e.subarray(n+2,n+2+a);$(e[n]===2&&a>=1&&a<=33&&d.length===a,"signature");let u=d[0]===0;$(d[0]<128&&(u?a>1&&d[1]>=128:a<=32),"signature");let g=u?d.subarray(1):d;t.set(g,i-g.length),n+=2+a}return $(n===e.length,"signature"),t}async function Si(e,t,n){let{algorithm:i,signatureLength:a,key:d}=await Xn(e),u;i===-7?u=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},d,Ni(t),n):($(t.length===a,"signature"),u=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",d,t,n)),$(u===!0,"signature")}async function Gn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:i,origin:a,rpId:d}){Bn(he(t),{type:"webauthn.create",challenge:i,origin:a});let u=Un(he(n));$(u instanceof Map&&u.size===3&&typeof u.get("fmt")=="string"&&u.get("attStmt")instanceof Map&&u.get("authData")instanceof Uint8Array,"malformed");let g=await zn(u.get("authData"),d,!0);return $(Nt(g.credentialId,he(e)),"credential_id"),await Xn(g.publicKey),{credentialId:e,publicKey:ge(g.publicKey),signCount:g.signCount,backupEligible:g.backupEligible,backupState:g.backupState}}async function Jn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:i,challenge:a,origin:d,rpId:u,passkey:g}){$(typeof g?.credentialId=="string"&&e===g.credentialId,"credential_id");let y=he(t),E=he(n);Bn(y,{type:"webauthn.get",challenge:a,origin:d});let{signCount:f,backupEligible:b,backupState:h}=await zn(E,u,!1);$(b===g.backupEligible,"backup_flags");let w=new Uint8Array(E.length+32);return w.set(E),w.set(await Fn(y),E.length),await Si(he(g.publicKey),he(i),w),$(f>g.signCount||f===0&&g.signCount===0,"counter"),{signCount:f,backupState:h}}var Ti=Object.freeze(["register","confirm","refuse"]),_i=Ti.slice(1),St=()=>ge(crypto.getRandomValues(new Uint8Array(32))),Yn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),me=async e=>Array.from(await Yn(e),t=>t.toString(16).padStart(2,"0")).join(""),Ye=/^[A-Za-z0-9_-]{43}$/,Kn=/^[A-Za-z0-9_-]{1,256}$/,$i=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Tt(e,t,...n){return ge(await Yn(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Ri(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var Qe=class extends Error{},J=(e,t)=>{if(!e)throw new Qe(t)},Ze=e=>async t=>{try{return await e(t)}catch(n){return n instanceof Qe?{kind:"refused",reason:n.message}:n instanceof de?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Zn({store:e,origin:t,rpId:n,accepts:i=[k.testChange]}){let a=new URL(t);if(a.origin!==t||a.hostname!==n||a.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function d(f){let b=await f;return b.kind==="unknown"&&(b=await e.resolve(b.claimId)),b.kind}async function u(f,b,h,w){let T=await d(f);if(T==="won")return null;if(T!=="refused")return{kind:T};let v=await e.challenges.retryAfter(b,h,w);return J(v!==null,"store"),{kind:"limited",retryAfter:v}}async function g(f,b){J(Kn.test(f)&&Kn.test(b),"input");let h=await e.enrollments.get(f,b);return J(h?.state==="active","enrollment"),J(Ri(h.admin_origin,n),"admin_host"),h}async function y(f,b,h,w){J(_i.includes(w),"purpose"),J($i.test(h),"input");let T=await e.operations.get(f,b,h);return J(T&&i.includes(T.required_action),"operation"),T}let E=(f,b,h)=>Tt(f,b,h.tenant,h.site,h.id,h.digest,h.enrollment_revision,h.policy_revision);return Object.freeze({origin:t,beginRegistration:Ze(async({tenant:f,site:b,link:h})=>{J(Ye.test(h),"input");let w=await g(f,b),T=St(),v=await me(h),W=await Tt(T,"register",f,b,v),U=await u(e.challenges.issue({claimId:K(),actor:"passkey-page",tenant:f,site:b,purpose:"register",digest:await me(W),linkDigest:v,ttl:V.challenge}),f,b,{linkDigest:v});return U||{kind:"ok",nonce:T,adminOrigin:w.admin_origin,options:{challenge:W,rp:{id:n,name:"Pagefeather management at "+a.host},user:{id:St(),name:b,displayName:b},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:V.challenge}}}),finishRegistration:Ze(async({tenant:f,site:b,link:h,nonce:w,credentialId:T,clientDataJSON:v,attestationObject:W})=>{J(Ye.test(h)&&Ye.test(w),"input"),await g(f,b);let U=await me(h),Y=await Tt(w,"register",f,b,U),Z=await Gn({credentialId:T,clientDataJSON:v,attestationObject:W,challenge:Y,origin:t,rpId:n}),P=K(),j=await d(e.passkeys.register({claimId:P,tenant:f,site:b,linkDigest:U,challengeDigest:await me(Y),...Z,ttl:V.registration}));return J(j!=="refused","store"),j!=="won"?{kind:j}:{kind:"ok",pendingId:P,shortCode:await ut(Z.publicKey)}}),beginDecision:Ze(async({tenant:f,site:b,operationId:h,purpose:w})=>{let T=await g(f,b),v=await y(f,b,h,w),W=await e.policies.get(f,b),U=St(),Y=await E(U,w,v),Z=await u(e.challenges.issue({claimId:K(),actor:"passkey-page",tenant:f,site:b,purpose:w,digest:await me(Y),operationId:h,ttl:V.challenge}),f,b,{operationId:h});return Z||{kind:"ok",nonce:U,options:{challenge:Y,rpId:n,allowCredentials:[],userVerification:"required",timeout:V.challenge},change:{operationId:h,changeId:v.change_id,action:v.required_action,request:JSON.parse(v.request),digest:v.digest,created:v.created,expiresAt:v.expires_at,adminOrigin:T.admin_origin,onePersonConfirms:W?.self_confirm===1}}}),finishDecision:Ze(async({tenant:f,site:b,operationId:h,purpose:w,nonce:T,credentialId:v,clientDataJSON:W,authenticatorData:U,signature:Y})=>{J(Ye.test(T),"input");let Z=await g(f,b),P=await y(f,b,h,w),j=await e.passkeys.get(f,b,v);J(j?.enabled===1,"passkey");let ie=await E(T,w,P),oe=w==="confirm"&&P.required_action===k.testChange&&["running","completed"].includes(P.state),{signCount:ce,backupState:B}=await Jn({credentialId:v,clientDataJSON:W,authenticatorData:U,signature:Y,challenge:ie,origin:t,rpId:n,passkey:{credentialId:j.credential_id,publicKey:j.public_key,signCount:oe?0:j.sign_count,backupEligible:j.backup_eligible===1}});if(oe)J(await e.challenges.startedWith({tenant:f,site:b,operationId:h,challengeDigest:await me(ie),credentialId:v}),"store");else{w==="confirm"&&await e.operations.completeLeftTest({tenant:f,site:b});let L=await d(e.challenges[w]({claimId:K(),tenant:f,site:b,operationId:h,challengeDigest:await me(ie),credentialId:v,signCount:ce,backupState:B}));if(J(L!=="refused","store"),L!=="won")return{kind:L}}let q="refused";return w==="confirm"&&(q=(await jn(e,{tenant:f,site:b,operationId:h})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:h,changeId:P.change_id,state:q,final:q!=="running",adminOrigin:Z.admin_origin}})})}var vi={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Vn=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),se=(e,t)=>Vn(vi[e],{error:{kind:e,retryAfter:t}}),Qn=()=>se("unavailable"),Di=16384;async function Oi(e){let t=e.body?.getReader(),n=[],i=0;for(;t;){let{done:u,value:g}=await t.read();if(u)break;if(i+=g.length,i>Di)return t.cancel().catch(()=>{}),null;n.push(g)}let a=new Uint8Array(i),d=0;for(let u of n)a.set(u,d),d+=u.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(a)}var Ve=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(i,{flow:a,params:{tenant:d,site:u}}){if(i.method!=="POST")return se("method_not_allowed");if(i.headers.has("authorization")||new URL(i.url).search)return se("invalid_request");if(i.headers.get("sec-fetch-site")!=="same-origin"||i.headers.get("origin")!==a.origin)return se("wrong_origin");if(i.headers.get("content-type")!=="application/json")return se("unsupported_media_type");let g;try{let b=await Oi(i);if(b===null)return se("too_large");if(g=JSON.parse(b),JSON.stringify(g)!==b||Object.keys(g).sort().join()!==[...n].sort().join()||!Object.values(g).every(h=>typeof h=="string"))return se("invalid_request")}catch{return se("invalid_request")}let y=await a[t]({...g,tenant:d,site:u});if(y.kind!=="ok")return se(y.kind,y.retryAfter);let{kind:E,...f}=y;return Vn(200,f)}}),er=Object.freeze([Ve("registration/begin","beginRegistration",["link"]),Ve("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Ve("decision/begin","beginDecision",["operationId","purpose"]),Ve("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var xi=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),_t="text/javascript; charset=utf-8",Ii=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",In]],["/assets/pages/ui.js",[_t,Cn]],["/assets/pages/register.js",[_t,Ln]],["/assets/pages/confirm.js",[_t,Mn]]]),Ci={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},Ee=e=>String(e).replace(/[&<>"']/g,t=>Ci[t]);function nr({title:e,module:t,data:n,main:i}){let a=Object.entries(n).map(([d,u])=>" data-"+d+'="'+Ee(u)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${Ee(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${Ee(t)}"><\/script>
</head>
<body>
<main${a.join("")}>
<h1>${Ee(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${i}
</main>
</body>
</html>
`}var rr=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",ir=(e,t)=>`<dt>Tenant</dt><dd class="stored">${Ee(e)}</dd>
<dt>Site</dt><dd class="stored">${Ee(t)}</dd>`,Li=(e,t,n)=>nr({title:"Register a passkey",module:"register.js",data:{api:rr(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${Ee(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${ir(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),Mi=(e,t,n)=>nr({title:"Confirm a change",module:"confirm.js",data:{api:rr(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${ir(e,t)}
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
</section>`}),et="([A-Za-z0-9_-]{1,256})",Hi="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Wi=new RegExp("^/changes/"+et+"/"+et+"/"+Hi+"$"),ji=er.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",et).replace("{site}",et)+"$")})),ar=(e,t)=>new Response(t,{headers:{...xi,"content-type":e}}),tr=e=>ar("text/html; charset=utf-8",e);function sr({flow:e,ready:t=async()=>{}}){return async n=>{let i=new URL(n.url).pathname;for(let{route:u,pattern:g}of ji){let y=g.exec(i);if(y){try{await t()}catch{return Qn()}return await u.handle(n,{flow:e,params:{tenant:y[1],site:y[2]}})}}if(n.method!=="GET")return null;let a=Ii.get(i);if(a)return ar(...a);let d=Wn.exec(i);return d?tr(Li(e,d[1],d[2])):(d=Wi.exec(i),d?tr(Mi(d[1],d[2],d[3])):null)}}var dr=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:k.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:k.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:k.operationsRead,operationId:"getOperation"}],qi={operationId:{type:"string"},state:{type:"string"}},or={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+re+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},$t=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:qi}}}}),Fi=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+Oe.join(" or "),enum:Oe.map(e=>JSON.parse(e))}}}},responses:{...or,200:$t("The operation of an earlier request with this key"),201:$t("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...or,200:$t("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function Ui({writes:e=!1,preflight:t,adds:n=!1}={}){let i={};for(let a of dr){let d=[...a.path.matchAll(/\{(\w+)\}/g)].map(u=>({name:u[1],in:"path",required:!0,schema:{type:"string"}}));a.path.endsWith("/operations")&&d.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),i[a.path]={[a.method.toLowerCase()]:{operationId:a.operationId,parameters:d,security:a.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}i["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(i,Nn(t),n?xn():{});for(let{path:a,parameters:d,...u}of e?Fi:[]){let g=[...a.matchAll(/\{(\w+)\}/g)].map(y=>({name:y[1],in:"path",required:!0,schema:{type:"string"}}));i[a]={...i[a],post:{parameters:[...g,...d],security:[{bearer:[]}],...u}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:i}}function cr(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?ve(JSON.parse(e.result)):null),n}function C(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function lr({auth:e,operations:t,siteStatus:n,preflight:i,writeStore:a,siteAdd:d,origin:u,ready:g=async()=>{}}){let y=a&&u?.rpId?sr({flow:Zn({store:a,origin:u.origin,rpId:u.rpId}),ready:g}):void 0,E=async(h,w,T,v)=>{let W=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(h.headers.get("authorization")??"")?.[1];return le(e,W,{tenant:w,site:T,action:v})},f=async(...h)=>{try{await g()}catch{return{allowed:!1,kind:"store_unavailable"}}return E(...h)},b=({kind:h})=>C({unauthenticated:401,forbidden:403,store_unavailable:503}[h]??503,{error:{kind:h}});return async h=>{let w=await y?.(h);if(w)return w;let T=new URL(h.url).pathname;if(h.method==="GET"&&T==="/api/v1/health")return C(200,{version:"1",status:"ok"});if(h.method==="GET"&&T==="/api/v1/openapi.json")return C(200,Ui({writes:!!a,preflight:i?.schema,adds:!!d?.live}));let v=An(h);if(v)return C(...await wn(v,h,{auth:e,siteStatus:n,writeStore:a,preflight:i,siteAdd:d,ready:g}));let W=Dn(h);if(W)return C(...await On(W,h,{auth:e,siteAdd:d,ready:g}));let U=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(T);if(h.method==="GET"&&U){let[,B,q]=U,L=dr.find(ae=>ae.path.endsWith("/status")),O=await f(h,B,q,L.action);if(!O.allowed)return b(O);if(new URL(h.url).search||h.body)return C(400,{error:{kind:"invalid_query"}});if(!n)return C(503,{error:{kind:"unavailable"}});try{let ae=await n(B,q,{signal:h.signal,principal:O.principal,digest:O.digest});return ae.kind==="not_found"?C(404,{error:{kind:"not_found"}}):ae.kind!=="status"?C(503,{error:{kind:ae.kind}}):C(200,ae)}catch{return C(503,{error:{kind:"unavailable"}})}}let Y=a&&h.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(T);if(Y){let[,B,q,L]=Y,O=await f(h,B,q,k.testChange);if(!O.allowed)return b(O);try{return C(...await(L?gn:hn)(a,{tenant:B,site:q,id:L,caller:O,request:h}))}catch{return C(503,{error:{kind:"store_unavailable"}})}}let Z=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(T);if(h.method!=="GET"||!Z)return C(404,{error:{kind:"not_found"}});let[,P,j,ie]=Z,oe=await f(h,P,j,k.operationsRead),ce=a&&ie&&oe.kind==="forbidden"?await E(h,P,j,k.testChange):oe;if(!ce.allowed)return b(ce);try{if(ie){let O=await t.get(P,j,ie);return O&&(oe.allowed||ft(O,ce))?C(200,cr(O,!0)):C(404,{error:{kind:"not_found"}})}let B=new URL(h.url).searchParams,q=B.get("limit");if([...B.keys()].some(O=>!["limit","cursor"].includes(O))||q!==null&&!/^[0-9]{1,3}$/.test(q))return C(400,{error:{kind:"invalid_query"}});let L;try{L=await t.historyPage(P,j,{limit:q===null?50:Number(q),cursor:B.get("cursor")})}catch(O){if(["Invalid limit","Invalid cursor"].includes(O.message))return C(400,{error:{kind:"invalid_query"}});throw O}return C(200,{operations:L.operations.map(O=>cr(O)),nextCursor:L.nextCursor})}catch{return C(503,{error:{kind:"store_unavailable"}})}}}function Pi(){let e=new Map,t=0;return{take(n){let i=e.get(n)??0;if(t>=4||i>=2)return null;t++,e.set(n,i+1);let a=!1;return()=>{a||(a=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function ur(e,{share:t=!0,pool:n=Pi()}={}){let i=new Map;return async(a,d,{signal:u,principal:g,digest:y}={})=>{let E=JSON.stringify([a,d]);if(u?.aborted)return{kind:"unknown"};let f=i.get(E);if(!f){let w=n.take(a);if(!w)return{kind:"busy"};f=Object.assign(new Set,{release:w}),i.set(E,f)}if(f.size>=32||[...f].some(w=>w.controller.signal.aborted))return{kind:"busy"};let b=t?f.values().next().value:void 0;if(!b){let w=new AbortController,T=Promise.resolve().then(()=>e(a,d,{signal:w.signal,principal:g,digest:y})).finally(()=>{f.delete(b),f.size===0&&(i.delete(E),f.release())});b={controller:w,promise:T,callers:0},f.add(b)}b.callers++;let h;try{if(!u)return await b.promise;let w=new Promise(T=>{h=()=>T({kind:"unknown"}),u.addEventListener("abort",h,{once:!0}),u.aborted&&h()});return await Promise.race([b.promise,w])}finally{h&&u.removeEventListener("abort",h),b.callers--,b.callers===0&&u?.aborted&&b.controller.abort()}}}var Bi=["completed","failed","refused","partial"],zi=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function pr(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Bi[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!zi.includes(n.error?.kind)))return{kind:"unknown"};let i={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(i.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:i}}var Xi=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function Rt({auth:e,operations:t,executor:n,revision:i,writeStore:a,origin:d,ready:u}={}){let g=Xi(i)&&typeof n?.status=="function"?ur(async(E,f,{signal:b,principal:h,digest:w})=>{let T=await n.status({tenant:E,site:f,principal:h,digest:w,command:"site status",revision:i},{signal:b});return pr(T,f)},{share:!1}):void 0;return lr({auth:e,operations:t,siteStatus:g&&((E,f,b)=>g(E,f,{...b,signal:AbortSignal.any([b.signal,AbortSignal.timeout(12e3)])})),writeStore:a,origin:d,ready:u})}var Gi="private, no-store, no-cache, max-age=0",Ji={"cache-control":Gi,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Ki={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},Yi="max-age=31536000",tt="PF_MANAGEMENT_WRITES",fr="test-change",nt=e=>e===fr,hr=(e,t)=>!e||nt(t)?e:Kt(e),Zi=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function vt(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Zi.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function gr(e,t=!1){let n=new Headers(e.headers);for(let[i,a]of Object.entries(Ji))n.set(i,a);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",Yi);for(let[i,a]of Object.entries(Ki))n.has(i)||n.set(i,a);return new Response(e.body,{status:e.status,headers:n})}function Ce(e,t,n){return gr(Response.json({error:{kind:t}},{status:e}),n)}function mr({origin:e,handler:t,accepts:n=()=>!0}){let i=e?.origin.startsWith("http:");return async a=>{if(!e)return Ce(503,"origin_not_configured");let d=null;try{d=new URL(a.url).origin}catch{}if(d!==e.origin||!n(a))return Ce(421,"wrong_origin",i);try{return gr(await t(a),i)}catch{return Ce(503,"unavailable",i)}}}function Er(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function yr(e,t){return e&&t?Er(t(e)):{}}var Vi="self-checked";function br({ready:e,...t}){return e===Vi?t:Er({...t,ready:e})}var Dt="PF_MANAGEMENT_STORE_ID",Ot="PF_MANAGEMENT_GENERATION";var Ar="DB",kr="PF_MANAGEMENT_ORIGIN",wr=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var xt=3,Qi="5491401441bd3b55c698dc300abe143175b91dc7e3b6e5a53db1a8d3f7c1eeb9",ea=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),ta=`SELECT type, name, tbl_name, trim(replace(replace(replace(${ea}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function na(e){let{rows:t}=await e.read({sql:ta+" ORDER BY type, name",params:[]});if(!t.length)throw new F("unavailable");let n=t.map(a=>[a.type,a.name,a.tbl_name,a.sql]),i=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(i),a=>a.toString(16).padStart(2,"0")).join("")}async function Nr(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Sr(e){if(await na(e)!==Qi)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+xt)}async function ra(e){if(await Nr(e)!==xt)throw new Error("unsupported_schema");await Sr(e)}async function ia(e,{storeId:t,generation:n}){if(!await un(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function Tr({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let i;try{i=pt(n,{storeId:e,generation:Number(t)})}catch{return{}}let a,d,u=async()=>{await(a??=ra(n).catch(f=>{throw a=void 0,f})),await ia(n,{storeId:e,generation:Number(t)})},g=()=>d=u().catch(f=>{throw d=void 0,f}),y=()=>d??g(),E=(f,b)=>typeof f[b]!="function"?Object.fromEntries(Object.keys(f[b]).map(h=>[h,E(f[b],h)])):async(...h)=>(await y(),f[b](...h));return{...Object.fromEntries(Object.keys(i).map(f=>[f,E(i,f)])),ready:g}}}var aa=!0,$r=e=>ct(oa(e),aa),sa=15e3;async function _r(e,t){let n,i=new Promise((a,d)=>{n=setTimeout(()=>d(new Error("D1 gave no reply in time")),t)});try{return await Promise.race([e,i])}finally{clearTimeout(n)}}function oa(e,t=sa){let n=a=>{let{sql:d,params:u}=ot(a);return e.prepare(d).bind(...u)},i=a=>{if(a?.success!==!0||!Array.isArray(a.results)||!Number.isSafeInteger(a.meta?.changes))throw new Error("Invalid D1 result");return{rows:a.results.map(d=>({...d})),changes:a.meta.changes}};return{work:ue.any,async atomic(a){if(!Array.isArray(a)||!a.length)throw new F("unavailable");let d;try{d=a.map(n)}catch(u){throw new F("unavailable",{cause:u})}try{let u=await _r(e.batch(d),t);if(u.length!==a.length)throw new Error("Invalid D1 result");return u.map(i)}catch(u){throw new F(Yt(String(u?.message)),{cause:u})}},async read(a){let d;try{d=await _r(n(a).all(),t)}catch(u){throw new F("unavailable",{cause:u})}if(d?.meta?.changed_db!==!1||d.meta.rows_written!==0)throw new F("unknown",{cause:new Error("D1 does not report this as a read")});try{return{rows:i(d).rows,changes:0}}catch(u){throw new F("unavailable",{cause:u})}}}}function ca({createDriver:e=$r,createStore:t}={}){let n=new WeakMap,i=Rt(),a=(d,u)=>{let g=nt(d[tt]),y=d.CONTROLLER&&typeof d.CONTROLLER=="object"?d.CONTROLLER:d;n.has(y)||n.set(y,new Map);let E=n.get(y),f=g+" "+u.origin;if(!E.has(f)){let b=d[Ar],h=y===d.CONTROLLER?br(y):yr(hr(b&&e(b),d[tt]),t??Tr({storeId:d[Dt],generation:d[Ot]}));E.set(f,g||h.auth||h.executor?Rt({...h,origin:u,writeStore:g?h:void 0}):i)}return E.get(f)};return{fetch(d,u={}){if(wr(Object.keys(u)))return Promise.resolve(Ce(503,"forbidden_credential"));let g=vt(u[kr]);return mr({origin:g,handler:y=>a(u,g)(y)})(d)}}}var xs=ca();export{ca as cloudflareHost,xs as default};
