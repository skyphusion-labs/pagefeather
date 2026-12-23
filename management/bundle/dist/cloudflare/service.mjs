var S=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change",siteAdd:"sites.add",siteAddApprove:"sites.add.approve"}),Oe=Object.freeze([S.siteAdd,S.siteAddApprove]),xe=Object.freeze([S.packagesWrite,S.testChange]),he=Object.freeze([S.write,S.restore,S.remove,S.deleteData,S.siteAdd]),Ae=JSON.stringify({command:"test-change"}),$t=e=>JSON.stringify({command:"site-add",name:e}),hr=new Map([["write",S.write],["restore",S.restore],["remove",S.remove],["delete_data",S.deleteData],["site-add",S.siteAdd]]);function Rt(e){try{return hr.get(JSON.parse(e)?.command)??null}catch{return null}}var gr=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function be(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:gr.has(e.error?.kind)?e.error.kind:"execution"}),t}var Dt=Object.freeze(["probe","reservation","database","bucket","kv","packs","script","route","install"]);function vt(e,t,n){let a=n?.steps;return!n||Object.keys(n).length!==1||!Array.isArray(a)||new Set(a).size!==a.length||!a.every(d=>Dt.includes(d))?null:{site:e,state:t,steps:Dt.filter(d=>a.includes(d))}}async function Ne(e,t,n,a){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),l=Array.from(new Uint8Array(d),p=>p.toString(16).padStart(2,"0")).join("");return await xt(e,l,n,a)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Ot(e,t,n,a){let d,l=await Ne({async lookup(p){let y=await e.lookup(p);return d=y?.grants,Array.isArray(d)?{...y,grants:[...d,{site:null,action:"caller"}]}:y}},t,{tenant:n,site:null,action:"caller"},a);return l.allowed?{...l,grants:d}:l}async function xt(e,t,{tenant:n,site:a,action:d},l){let p;try{p=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!p||p.revokedAt!==null||!Number.isFinite(p.expiresAt)||p.expiresAt<=(l??Date.now()))return{allowed:!1,kind:"unauthenticated"};let y=A=>typeof A=="string"&&A.length>0;return!y(p.tenant)||!y(p.principal)||!Array.isArray(p.grants)||p.grants.some(A=>!A||typeof A!="object"||!y(A.action)||!(A.site===null||y(A.site)))?{allowed:!1,kind:"store_unavailable"}:!y(n)||p.tenant!==n||!y(d)||!(a===null||y(a))||!p.grants.some(A=>A.action===d&&A.site===a)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:p.principal,tenant:p.tenant}}function It(e,t,{limit:n=50,cursor:a=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let d=null;if(a!==null){if(typeof a!="string"||a.length>256||!/^[A-Za-z0-9_-]+$/.test(a))throw new Error("Invalid cursor");try{d=JSON.parse(atob(a.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(d)||d.length!==2||!Number.isSafeInteger(d[0])||typeof d[1]!="string"||!/^[a-f0-9-]{36}$/.test(d[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(d?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...d?[d[0],d[0],d[1]]:[],n+1],page(l){let p=l.slice(0,n),y=p.at(-1);return{operations:p,nextCursor:l.length<=n?null:btoa(JSON.stringify([y.created,y.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function Ct(e,t=""){return{async sites(n){return(await e("SELECT id FROM sites WHERE tenant = ? ORDER BY id",[n])).map(a=>a.id)},async lookup(n){let a=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(a.length!==1)return null;let d=a[0];if(!["tenant","principal","expires_at","revoked_at"].every(p=>Object.hasOwn(d,p)))throw new Error("Invalid token row");let l=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[d.tenant,d.principal]);return{tenant:d.tenant,principal:d.principal,expiresAt:d.expires_at,revokedAt:d.revoked_at,grants:l}}}}var se=Object.freeze({any:"any",testChange:"test-change"}),H=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function Ke(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new H("unavailable",{cause:new Error("Invalid statement")});return e}var Lt=new WeakSet;function o(e,...t){let n=e[0],a=[];t.forEach((l,p)=>{if(l!==null&&typeof l=="object"){if(!Lt.has(l))throw new Error("Invalid SQL value");n+=l.sql,a.push(...l.params)}else n+="?",a.push(l);n+=e[p+1]});let d=Object.freeze({sql:n,params:Object.freeze(a)});return Lt.add(d),d}var R=o`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,mr=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function yr(e){let t=Ke(e).sql.replace(mr," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new H("unavailable",{cause:new Error("This statement is not a read")});return e}function Ze(e,t){return Object.freeze({work:e.work,read:async n=>e.read(yr(n)),atomic:async n=>{if(t!==!0)throw new H("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var Mt=e=>Ze(e,!1),Ht=e=>/constraint/i.test(e)?"unavailable":"unknown";var V=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Ar=5,br=20,Nr=60,Sr=5,kr=15,Wt=36e5,wr=10,Tr=5,_r=2,$r=Object.freeze(["site-add"]),jt=Object.freeze({nothing_left:Object.freeze(["refused","failed"]),site_answers:Object.freeze(["completed"]),left_as_named:Object.freeze(["refused","failed","partial"])}),Rr=10,Dr=864e5,vr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),Gt=Object.values(S),Or=[S.operationsRead,S.siteRead,S.preflight,S.approve,S.siteAddApprove],xr=Gt.filter(e=>!Or.includes(e)),Ir=["completed","refused","failed","partial"],Cr={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:vr,action:e=>Gt.includes(e),writeAction:e=>xr.includes(e),outcome:e=>Ir.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function w(e,t){for(let[n,a]of Object.entries(t))if(!Cr[a](e?.[n]))throw new Error("Invalid store input: "+n)}function ge(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return o`${R} + ${e}`}async function He(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function et(e){return(await He(e)).slice(0,16).match(/.{4}/g).join("-")}var Jt=e=>He(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),Lr=(e,t)=>He(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),Mr=Object.freeze({count:0,last:null,full:null});async function Hr({count:e,last:t,full:n},a){return a.previous!==t?{reason:"previous"}:a.digest!==await Jt(a)?{reason:"digest"}:{count:e+1,last:a.digest,full:await Lr(n,a)}}var Qe=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),Yt=e=>o([`(${e.map(t=>`'${t}'`).join(", ")})`]),Me=o`(SELECT event FROM audit WHERE event IN ${Yt(Object.keys(Qe))} ORDER BY seq DESC LIMIT 1)`,Ft=o`COALESCE(${Me}, 'none') NOT IN ${Yt(Object.keys(Qe).filter(e=>Qe[e]))}`,qt=o`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,Ut=e=>({optional:o`UPDATE tokens SET revoked_at = ${R} WHERE revoked_at IS NULL AND ${e}`}),Ie=e=>o`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,Z=()=>crypto.randomUUID(),G=(...e)=>e.reduce((t,n)=>o`${t} AND ${n}`),Kt=o`(${Oe[0]}, ${Oe[1]})`,Pt=e=>o`CASE ${e} WHEN ${S.siteAdd} THEN ${S.siteAddApprove}
  ELSE ${S.approve} END`,oe=(e,t,n)=>o`EXISTS (SELECT 1 FROM sites s
  WHERE s.tenant = ${e} AND s.id = ${t} AND s.state = ${n})`,Se=({token:e,tenant:t,principal:n,site:a,action:d})=>o`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${R} AND g.action = ${d}
    AND CASE WHEN g.action IN ${Kt} THEN g.site IS NULL ELSE g.site = ${a} END)`,Bt=e=>o`(SELECT principal FROM tokens WHERE digest = ${e})`,Ve=Se({token:o`o.requester_token`,tenant:o`o.tenant`,principal:o`o.principal`,site:o`o.site`,action:o`o.required_action`}),Wr=o`(${xe[0]}, ${xe[1]})`,zt=o`o.required_action IN (${he[0]}, ${he[1]},
  ${he[2]}, ${he[3]}, ${he[4]})`,jr=o`CASE o.required_action WHEN ${S.siteAdd}
  THEN ${oe(o`o.tenant`,o`o.site`,"pending")}
    AND NOT EXISTS (SELECT 1 FROM operations r WHERE r.tenant = o.tenant AND r.state IN ('running', 'unknown')
      AND r.required_action = ${S.siteAdd})
    AND (SELECT count(*) FROM operations r WHERE r.state = 'running'
      AND r.required_action = ${S.siteAdd}) < ${_r}
  ELSE ${oe(o`o.tenant`,o`o.site`,"active")} END`,Fr=o`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Ce=o`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Wr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Le=o`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${R}`,Xt=o`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Zt(e,{storeId:t,generation:n}){let a=await tt(e,{storeId:t,generation:n}).writers.get();return a?.store_id===t&&a.generation===n}function qr(e,{storeId:t,generation:n,commands:a=[]}){if(w({storeId:t,generation:n},{storeId:"id",generation:"positive"}),!Array.isArray(a)||!a.every(s=>$r.includes(s)))throw new Error("Invalid store input: commands");let d=Number(a.includes("site-add")),l=o`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:p}=e,y=(s,i)=>p===se.any||p===se.testChange&&s===S.testChange&&i===Ae,A=p===se.any?o`(o.required_action <> ${S.siteAdd} OR ${d} = 1)`:p===se.testChange?o`o.required_action = ${S.testChange} AND o.request = ${Ae}`:o`1 = 0`,m=async s=>(await e.read(s)).rows,f=async s=>(await m(s))[0]??null;async function h({claimId:s,event:i,tenant:r=null,site:c=null,subject:u,actor:E},b,k,T){w({claimId:s},{claimId:"uuid"}),typeof E=="string"?(w({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let v=await Jt({claim_id:s,event:i,tenant:r,site:c,subject:u,actor:E}),I=o`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${s})`,x=[o`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${s}, ${r}, ${c}, ${i}, ${u}, ${E}, ${R}, ${v},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${T} AND ${b}`,o`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${I}`];for(let te of k(I,s)){if(te.optional){x.push(te.optional);continue}x.push(te,o`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${I}`)}let X;try{X=await e.atomic(x)}catch(te){if(!(te instanceof H)||te.kind!=="unavailable")return{kind:"unknown",claimId:s};try{return{kind:(await f(o`SELECT digest FROM audit WHERE claim_id = ${s}`))?.digest===v?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:s}}}let ee=Array.isArray(X)&&X.length===x.length?X[0]?.changes:null;return ee===1?{kind:"won",claimId:s}:ee===0?{kind:"refused"}:{kind:"unknown",claimId:s}}async function g(s,i,r,c=l){let u=await h(s,i,r,c);return u.kind==="stored"?{kind:"unknown",claimId:s.claimId}:u}let N={tenant:"id",site:"id"},$=(s,i,r,c)=>o`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${s} AND o.site = ${i} AND ${c})`,D={add({claimId:s,actor:i,tenant:r}){return w({actor:i,tenant:r},{actor:"id",tenant:"id"}),g({claimId:s,event:"tenant.add",tenant:r,subject:r,actor:i},o`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,c=>[o`INSERT INTO tenants (id) SELECT ${r} WHERE ${c}`])},list:()=>m(o`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${R}) AS tokens
      FROM tenants t ORDER BY t.id`)},q=s=>o`EXISTS (SELECT 1 FROM tenants WHERE id = ${s})`,W={add({claimId:s,actor:i,tenant:r,principal:c}){return w({actor:i,tenant:r,principal:c},{actor:"id",tenant:"id",principal:"id"}),g({claimId:s,event:"principal.add",tenant:r,subject:c,actor:i},o`${q(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})`,u=>[o`INSERT INTO principals (tenant, id) SELECT ${r}, ${c} WHERE ${u}`])}},U={add({claimId:s,actor:i,tenant:r,site:c}){return w({actor:i,tenant:r,site:c},{actor:"id",...N}),g({claimId:s,event:"site.add",tenant:r,site:c,subject:c,actor:i},o`${q(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${c})`,u=>[o`INSERT INTO sites (tenant, id) SELECT ${r}, ${c} WHERE ${u}`])},list:s=>m(o`SELECT tenant, id, state FROM sites WHERE tenant = ${s} ORDER BY id`)},P={issue({claimId:s,actor:i,tenant:r,principal:c,digest:u,ttl:E}){w({actor:i,tenant:r,principal:c,digest:u},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let b=ge(E,V.token);return g({claimId:s,event:"token.issue",tenant:r,subject:u,actor:i},o`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${c})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${u})`,k=>[o`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${u}, ${r}, ${c}, ${b} WHERE ${k}`])},revoke({claimId:s,actor:i,tenant:r,digest:c}){return w({actor:i,tenant:r,digest:c},{actor:"id",tenant:"id",digest:"digest"}),g({claimId:s,event:"token.revoke",tenant:r,subject:c,actor:i},o`EXISTS (SELECT 1 FROM tokens WHERE digest = ${c} AND tenant = ${r} AND revoked_at IS NULL)`,u=>[o`UPDATE tokens SET revoked_at = ${R} WHERE digest = ${c} AND ${u}`])},list:s=>m(o`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${s} ORDER BY t.principal, t.digest`)};function B({actor:s,tenant:i,principal:r,site:c,action:u}){return w({actor:s,tenant:i,principal:r,action:u},{actor:"id",tenant:"id",principal:"id",action:"action"}),c!==null&&w({site:c},{site:"id"}),{subject:JSON.stringify([r,c,u]),match:o`tenant = ${i} AND principal = ${r} AND site IS ${c} AND action = ${u}`}}let j={list:(s,i)=>m(o`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${s} AND site IS ${i} ORDER BY principal, action`),add(s){let{claimId:i,actor:r,tenant:c,principal:u,site:E,action:b}=s,{subject:k,match:T}=B(s);return g({claimId:i,event:"grant.add",tenant:c,site:E,subject:k,actor:r},o`EXISTS (SELECT 1 FROM principals WHERE tenant = ${c} AND id = ${u})
          AND (${E} IS NULL OR ${oe(c,E,"active")})
          AND ${+(E===null||!Oe.includes(b))} = 1
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${T})`,v=>[o`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${c}, ${u}, ${E}, ${b} WHERE ${v}`])},remove(s){let{claimId:i,actor:r,tenant:c,site:u}=s,{subject:E,match:b}=B(s);return g({claimId:i,event:"grant.remove",tenant:c,site:u,subject:E,actor:r},o`EXISTS (SELECT 1 FROM grants WHERE ${b})`,k=>[o`DELETE FROM grants WHERE ${b} AND ${k}`])}},re={get:(s,i)=>f(o`SELECT * FROM enrollments WHERE tenant = ${s} AND site = ${i}`),set({claimId:s,actor:i,tenant:r,site:c,adminOrigin:u,state:E,expectedRevision:b,resume:k=!1}){if(w({actor:i,tenant:r,site:c,adminOrigin:u,expectedRevision:b},{actor:"id",...N,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||k&&E!=="active")throw new Error("Invalid store input: state");return g({claimId:s,event:"enrollment."+(k?"resumed":E),tenant:r,site:c,subject:u,actor:i},G(o`${oe(r,c,"active")}
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${c}), 0) = ${b}`,...k?[o`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${c}
            AND state = 'suspended' AND admin_origin = ${u})`]:[]),T=>[o`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${c}, ${u}, 1, ${E} WHERE ${T}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},z={get:(s,i)=>f(o`SELECT * FROM policies WHERE tenant = ${s} AND site = ${i}`),set({claimId:s,actor:i,tenant:r,site:c,selfConfirm:u,expectedRevision:E}){return w({actor:i,tenant:r,site:c,selfConfirm:u,expectedRevision:E},{actor:"id",...N,selfConfirm:"flag",expectedRevision:"count"}),g({claimId:s,event:"policy.set",tenant:r,site:c,subject:"self_confirm="+u,actor:i},o`${oe(r,c,"active")}
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${c}), 0) = ${E}`,b=>[o`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${c}, 1, ${Number(u)} WHERE ${b}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},F=(s,i,r,c)=>({optional:o`DELETE FROM sites
    WHERE tenant = ${s} AND id = ${i} AND state = 'pending' AND ${c}
      AND EXISTS (SELECT 1 FROM operations o WHERE o.id = ${r}
        AND o.required_action = ${S.siteAdd} AND o.run_claim IS NULL)`}),K=({claimId:s,actor:i,tenant:r,site:c,operationId:u})=>g({claimId:s,event:"operation.expire",tenant:r,site:c,subject:u,actor:i},$(r,c,u,o`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${R})`),E=>[o`UPDATE operations SET state = 'expired', updated = ${R} WHERE id = ${u} AND ${E}`,F(r,c,u,E)]);async function O(s,i){try{let r=await f(o`SELECT id FROM operations WHERE tenant = ${s} AND site = ${i}
        AND state = 'queued' AND required_action = ${S.siteAdd} AND expires_at <= ${R}`);r&&await K({claimId:Z(),actor:{kind:"service",name:"site-add"},tenant:s,site:i,operationId:r.id})}catch{}}let M={get:(s,i,r)=>f(o`SELECT * FROM operations WHERE tenant = ${s} AND site = ${i} AND id = ${r}`),async historyPage(s,i,r){let c=It(s,i,r);return c.page(await m(c))},async submit({claimId:s,tenant:i,site:r,key:c,request:u,action:E,requesterDigest:b,ttl:k,changeId:T=null,enrollmentRevision:v=null,policyRevision:I=null}){w({tenant:i,site:r,key:c,request:u,action:E,requesterDigest:b},{...N,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let x=xe.includes(E);if(Rt(u)!==(x?null:E))throw new Error("Invalid store input: action");if(x)w({changeId:T,enrollmentRevision:v,policyRevision:I},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(T!==null||v!==null||I!==null)throw new Error("Invalid store input: changeId");let X=E===S.siteAdd;if(X&&u!==$t(r))throw new Error("Invalid store input: request");let ee=ge(k,V.operation);if(!y(E,u))return{kind:"unsupported"};let te=await He(JSON.stringify([r,u])),ne=Bt(b),wt=Se({token:b,tenant:i,principal:ne,site:r,action:E}),ye=[wt,o`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND principal = ${ne} AND key = ${c})`];X?ye.push(o`${d} = 1`,o`NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${r})`):ye.push(oe(i,r,"active")),x&&ye.push(o`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${i} AND site = ${r} AND change_id = ${T})`,o`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${r}
            AND state = 'active' AND revision = ${v})`,o`EXISTS (SELECT 1 FROM policies WHERE tenant = ${i} AND site = ${r} AND revision = ${I})`);let Tt=o`tenant = ${i} AND state = 'queued' AND expires_at > ${R}`,Re=o`tenant = ${i} AND created > ${R} - ${Wt}`,Ge=o`principal = ${ne}`,_t=o`expires_at - ${R}`,De=o`created + ${Wt} - ${R}`,Je=[[Tt,_t,br],[Re,De,Nr],[G(Tt,Ge),_t,Sr],[G(Re,Ge),De,kr]];if(X){let L=o`required_action = ${S.siteAdd}`;Je.push([G(Re,L),De,wr],[G(Re,Ge,L),De,Tr])}let fr=G(...Je.map(([L,,Ee])=>o`(SELECT count(*) FROM operations WHERE ${L}) < ${Ee}`)),Er=Je.map(([L,Ee,ve])=>o`coalesce((SELECT ${Ee} FROM operations WHERE ${L} ORDER BY 1 DESC LIMIT 1 OFFSET ${ve-1}), 0)`).reduce((L,Ee)=>o`${L}, ${Ee}`);await M.completeLeftTest({tenant:i,site:r}),X&&await O(i,r);let fe=await h({claimId:s,event:"operation.submit",tenant:i,site:r,subject:s,actor:{kind:"token",name:b}},G(...ye,fr),L=>[...X?[o`INSERT INTO sites (tenant, id, state) SELECT ${i}, ${r}, 'pending' WHERE ${L}`]:[],o`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${s}, ${i}, ${ne}, ${r}, ${c}, ${te}, 'queued', ${R}, ${R},
          ${u}, ${E}, ${b}, ${ee}, ${T}, ${v}, ${I}
        WHERE ${L}`],l);if(!["refused","stored"].includes(fe.kind))return fe;let Ye=fe.kind==="stored"?{kind:"unknown",claimId:s}:fe;try{let L=await f(o`SELECT * FROM operations WHERE tenant = ${i} AND principal = ${ne}
          AND key = ${c} AND ${wt}`);if(!L){let ve=fe.kind==="refused"&&await f(o`SELECT max(${Er}) AS wait WHERE ${G(...ye)}`);return ve?.wait>0?{kind:"limited",retryAfter:ve.wait}:Ye}return L.digest===te&&L.required_action===E&&L.requester_token===b&&L.change_id===T?{kind:"existing",operation:L}:{kind:"conflict"}}catch{return Ye===fe?{kind:"unavailable"}:Ye}},cancel({claimId:s,tenant:i,site:r,operationId:c,requesterDigest:u}){w({tenant:i,site:r,operationId:c,requesterDigest:u},{...N,operationId:"uuid",requesterDigest:"digest"});let E=Se({token:u,tenant:i,principal:o`o.principal`,site:r,action:o`o.required_action`});return g({claimId:s,event:"operation.cancel",tenant:i,site:r,subject:c,actor:{kind:"token",name:u}},$(i,r,c,o`o.state = 'queued' AND ${E}`),b=>[o`UPDATE operations SET state = 'cancelled', updated = ${R} WHERE id = ${c} AND ${b}`,F(i,r,c,b)])},expire({claimId:s,actor:i,tenant:r,site:c,operationId:u}){return w({actor:i,tenant:r,site:c,operationId:u},{actor:"id",...N,operationId:"uuid"}),K({claimId:s,actor:i,tenant:r,site:c,operationId:u})},claim({claimId:s,tenant:i,site:r,operationId:c,approvalId:u,configRevision:E}){w({tenant:i,site:r,operationId:c,approvalId:u,configRevision:E},{...N,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let b=Se({token:o`a.approver_token`,tenant:o`a.tenant`,principal:o`a.approver`,site:o`a.site`,action:Pt(o`a.action`)});return g({claimId:s,event:"operation.claim",tenant:i,site:r,subject:c,actor:{kind:"approval",name:u}},$(i,r,c,G(A,zt,Le,Ve,Ce,Xt,jr,o`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${u} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${R}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${b})`)),k=>[o`UPDATE approvals SET consumed_at = ${R}, consumed_claim = ${s}
          WHERE id = ${u} AND consumed_at IS NULL AND ${k}`,o`UPDATE operations SET state = 'running', run_claim = ${s}, updated = ${R}
          WHERE id = ${c} AND state = 'queued' AND ${k}`])},finish({claimId:s,actor:i,tenant:r,site:c,operationId:u,runClaimId:E,state:b,result:k}){w({actor:i,tenant:r,site:c,operationId:u,runClaimId:E},{actor:"id",...N,operationId:"uuid",runClaimId:"uuid"}),b!=="unknown"&&w({state:b},{state:"outcome"});let T=k!==null&&typeof k=="object"&&"steps"in k&&!("code"in k),v=T?vt(c,b,k):be(k);if(T&&!v)throw new Error("Invalid store input: result");if(T&&b!=="unknown"&&v.steps.length===0!=(b==="refused"||b==="failed"))throw new Error("Invalid store input: result");let I=T?o`o.required_action = ${S.siteAdd}`:k===null&&b==="unknown"?o`1 = 1`:o`o.required_action <> ${S.siteAdd}`;return g({claimId:s,event:"operation."+b,tenant:r,site:c,subject:u,actor:i},$(r,c,u,o`o.state = 'running' AND o.run_claim = ${E} AND ${I}`),x=>[o`UPDATE operations SET state = ${b}, result = ${JSON.stringify(v)}, updated = ${R}
          WHERE id = ${u} AND state = 'running' AND ${x}`,...T&&b==="completed"?[o`UPDATE sites SET state = 'active'
            WHERE tenant = ${r} AND id = ${c} AND ${x}`]:[]])},completeTest({claimId:s,tenant:i,site:r,operationId:c,runClaimId:u}){return w({tenant:i,site:r,operationId:c,runClaimId:u},{...N,operationId:"uuid",runClaimId:"uuid"}),g({claimId:s,event:"operation.completed",tenant:i,site:r,subject:c,actor:{kind:"service",name:"test-change"}},$(i,r,c,o`o.state = 'running' AND o.run_claim = ${u}
        AND o.required_action = ${S.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[o`UPDATE operations SET state = 'completed', result = ${JSON.stringify(be({code:0,ok:!0}))},
        updated = ${R} WHERE id = ${c} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:s,site:i}){w({tenant:s,site:i},N);try{let r=await f(o`SELECT id, run_claim FROM operations WHERE tenant = ${s} AND site = ${i}
          AND state = 'running' AND required_action = ${S.testChange}`);return r?await M.completeTest({claimId:Z(),tenant:s,site:i,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:s,actor:i,tenant:r,site:c,operationId:u}){return w({actor:i,tenant:r,site:c,operationId:u},{actor:"id",...N,operationId:"uuid"}),g({claimId:s,event:"operation.recover",tenant:r,site:c,subject:u,actor:i},$(r,c,u,o`o.state = 'running'`),E=>[o`UPDATE operations SET state = 'unknown', updated = ${R}
          WHERE id = ${u} AND state = 'running' AND ${E}`])},async recoverAdds({actor:s}){w({actor:s},{actor:"id"});let i;try{i=await m(o`SELECT tenant, site, id FROM operations WHERE state = 'running'
          AND required_action = ${S.siteAdd} ORDER BY created, id`)}catch{return{kind:"unavailable"}}let r=[],c=[];for(let{tenant:u,site:E,id:b}of i){let{kind:k}=await M.recover({claimId:Z(),actor:s,tenant:u,site:E,operationId:b});(k==="won"?r:c).push(b)}return{kind:"done",recovered:r,left:c}},settle({claimId:s,actor:i,tenant:r,site:c,operationId:u,state:E,evidence:b=null}){if(w({actor:i,tenant:r,site:c,operationId:u,state:E},{actor:"id",...N,operationId:"uuid",state:"outcome"}),b===null)return g({claimId:s,event:"operation.settle",tenant:r,site:c,subject:u,actor:i},$(r,c,u,o`o.state = 'unknown' AND o.required_action IS NOT ${S.siteAdd}`),T=>[o`UPDATE operations SET state = ${E}, updated = ${R}
            WHERE id = ${u} AND state = 'unknown' AND ${T}`]);if(!Object.hasOwn(jt,b)||!jt[b].includes(E))throw new Error("Invalid store input: evidence");let k=o`NOT EXISTS (SELECT 1 FROM audit e WHERE e.subject = o.id
        AND e.event IN ('operation.settle.refused.nothing_left', 'operation.settle.failed.nothing_left'))`;return g({claimId:s,event:"operation.settle."+E+"."+b,tenant:r,site:c,subject:u,actor:i},$(r,c,u,G(o`o.required_action = ${S.siteAdd}
        AND o.state IN ('unknown', 'refused', 'failed', 'partial')`,oe(o`o.tenant`,o`o.site`,"pending"),k)),T=>[o`UPDATE operations SET state = ${E}, updated = ${R},
          result = CASE WHEN result IS NULL OR result = 'null' THEN result ELSE json_set(result, '$.state', ${E}) END
          WHERE id = ${u} AND ${T}`,...b==="nothing_left"?[o`DELETE FROM sites
          WHERE tenant = ${r} AND id = ${c} AND state = 'pending' AND ${T}`]:[],...b==="site_answers"?[o`UPDATE sites SET state = 'active'
          WHERE tenant = ${r} AND id = ${c} AND ${T}`]:[]])},async getAdd({tenant:s,operationId:i,callerDigest:r}){return w({tenant:s,operationId:i,callerDigest:r},{tenant:"id",operationId:"uuid",callerDigest:"digest"}),f(o`SELECT o.id, o.tenant, o.site, o.state, o.digest, o.request, o.result, o.created, o.updated, o.expires_at
        FROM operations o WHERE o.id = ${i} AND o.tenant = ${s} AND o.required_action = ${S.siteAdd}
          AND EXISTS (SELECT 1 FROM tokens t WHERE t.digest = ${r} AND t.tenant = o.tenant
            AND t.revoked_at IS NULL AND t.expires_at > ${R}
            AND (t.principal = o.principal OR EXISTS (SELECT 1 FROM grants g WHERE g.tenant = t.tenant
              AND g.principal = t.principal AND g.site IS NULL AND g.action IN ${Kt})))`)}},sr={issue({claimId:s,tenant:i,site:r,operationId:c,approverDigest:u,configRevision:E,ttl:b,digest:k=null}){w({tenant:i,site:r,operationId:c,approverDigest:u,configRevision:E},{...N,operationId:"uuid",approverDigest:"digest",configRevision:"id"}),k!==null&&w({digest:k},{digest:"digest"});let T=ge(b,V.approval),v=Bt(u);return g({claimId:s,event:"approval.issue",tenant:i,site:r,subject:c,actor:{kind:"token",name:u}},$(i,r,c,G(A,Le,zt,Ve,Ce,Se({token:u,tenant:i,principal:v,site:r,action:Pt(o`o.required_action`)}),o`${v} <> o.principal`,o`(o.digest = ${k} OR (${k} IS NULL AND o.required_action <> ${S.siteAdd}))`)),I=>[o`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${s}, ${v}, o.principal, o.tenant, o.site, o.id, ${T},
            o.digest, ${E}, o.required_action, o.requester_token, ${u}
          FROM operations o WHERE o.id = ${c} AND ${I}`])}},mt=(s,i,r)=>o`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${s} AND e.site = ${i} AND e.state = 'active' AND e.revision = ${r})`,yt=(s,i,r)=>o`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${s} AND l.site = ${i} AND l.used_claim IS NULL
      AND l.expires_at > ${R} AND ${mt(s,i,o`l.enrollment_revision`)})`,At=(s,i,r)=>o`UPDATE challenges SET used_claim = ${i}
    WHERE digest = ${s} AND used_claim IS NULL AND ${r}`;function bt(s,i){let{claimId:r,tenant:c,site:u,operationId:E,challengeDigest:b,credentialId:k,signCount:T,backupState:v}=i;w({tenant:c,site:u,operationId:E,challengeDigest:b,credentialId:k,signCount:T,backupState:v},{...N,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let I=s==="confirm",x=o`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${k} AND k.enabled = 1
      AND (${T} > k.sign_count OR (${T} = 0 AND k.sign_count = 0)))`,X=o`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${b}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${s} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${R})`,ee=[Le,Ce,x,X],te=o`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${k} AND g.action = o.required_action)`;return I&&ee.push(A,Fr,te,Ve,Xt),g({claimId:r,event:"operation."+s,tenant:c,site:u,subject:E,actor:{kind:"passkey",name:k}},$(c,u,E,G(...ee)),ne=>[At(b,r,ne),o`UPDATE passkeys SET sign_count = ${T}, backup_state = ${Number(v)}
        WHERE tenant = ${c} AND site = ${u} AND credential_id = ${k} AND ${ne}`,I?o`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${R}
          WHERE id = ${E} AND state = 'queued' AND ${ne}`:o`UPDATE operations SET state = 'refused', updated = ${R}
          WHERE id = ${E} AND state = 'queued' AND ${ne}`])}let Nt=s=>o`${s} AND used_claim IS NULL AND expires_at > ${R}`,Xe=s=>o`(SELECT count(*) FROM challenges WHERE ${Nt(s)}) < ${Ar}`,St=s=>({optional:o`DELETE FROM challenges WHERE ${s} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${R} ORDER BY expires_at LIMIT ${Rr})`}),or={issue({claimId:s,actor:i,tenant:r,site:c,purpose:u,digest:E,ttl:b,operationId:k=null,linkDigest:T=null}){w({actor:i,tenant:r,site:c,digest:E},{actor:"id",...N,digest:"digest"});let v=ge(b,V.challenge),I={claimId:s,event:"challenge."+u,tenant:r,site:c,subject:E,actor:{kind:"page",name:i}};if(u==="register"&&k===null)return w({linkDigest:T},{linkDigest:"digest"}),g(I,o`${yt(r,c,T)} AND ${Xe(o`link_digest = ${T}`)}`,x=>[St(x),o`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${u}, l.digest, l.enrollment_revision, ${v}
            FROM registration_links l WHERE l.digest = ${T} AND ${x}`]);if(!["confirm","refuse"].includes(u)||T!==null)throw new Error("Invalid store input: purpose");return w({operationId:k},{operationId:"uuid"}),g(I,$(r,c,k,G(Le,Ce,o`o.enrollment_revision IS NOT NULL`,Xe(o`operation_id = ${k}`))),x=>[St(x),o`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${u}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${v}
          FROM operations o WHERE o.id = ${k} AND ${x}`])},async retryAfter(s,i,{operationId:r=null,linkDigest:c=null}){if(w({tenant:s,site:i},N),r===null==(c===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?w({linkDigest:c},{linkDigest:"digest"}):w({operationId:r},{operationId:"uuid"});let u=r===null?o`link_digest = ${c}`:o`operation_id = ${r}`;return(await f(o`SELECT min(expires_at) - ${R} AS wait FROM challenges
        WHERE tenant = ${s} AND site = ${i} AND ${Nt(u)} AND NOT ${Xe(u)}`)).wait},async startedWith({tenant:s,site:i,operationId:r,challengeDigest:c,credentialId:u}){return w({tenant:s,site:i,operationId:r,challengeDigest:c,credentialId:u},{...N,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await f(o`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${s} AND o.site = ${i}
          AND c.digest = ${c}
          AND a.actor = ${"passkey:"+u}`)!=null},confirm:s=>bt("confirm",s),refuse:s=>bt("refuse",s)},kt=(s,i,r,c)=>o`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${s} AND r.site = ${i} AND r.state = 'pending' AND ${c})`,cr={get:(s,i,r)=>f(o`SELECT * FROM passkeys WHERE tenant = ${s}
      AND site = ${i} AND credential_id = ${r}`),list:(s,i)=>m(o`SELECT * FROM passkeys WHERE tenant = ${s} AND site = ${i} ORDER BY created, credential_id`),pending:(s,i)=>m(o`SELECT * FROM pending_registrations WHERE tenant = ${s} AND site = ${i}
      AND state = 'pending' AND expires_at > ${R} ORDER BY expires_at, id`),issueLink({claimId:s,actor:i,tenant:r,site:c,principal:u,digest:E,ttl:b}){w({actor:i,tenant:r,site:c,principal:u,digest:E},{actor:"id",...N,principal:"id",digest:"digest"});let k=ge(b,V.link);return g({claimId:s,event:"passkey.link",tenant:r,site:c,subject:E,actor:i},o`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${u})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${c} AND state = 'active')`,T=>[o`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${u}, e.revision, ${k}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${c} AND ${T}`])},async register({claimId:s,tenant:i,site:r,linkDigest:c,challengeDigest:u,credentialId:E,publicKey:b,signCount:k,backupEligible:T,backupState:v,ttl:I}){w({tenant:i,site:r,linkDigest:c,challengeDigest:u,credentialId:E,publicKey:b,signCount:k,backupEligible:T,backupState:v},{...N,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let x=ge(I,V.registration),X=await et(b);return g({claimId:s,event:"passkey.register",tenant:i,site:r,subject:s,actor:{kind:"link",name:c}},G(yt(i,r,c),o`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${u}
        AND c.purpose = 'register' AND c.link_digest = ${c} AND c.tenant = ${i} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${R})`),ee=>[At(u,s,ee),o`UPDATE registration_links SET used_claim = ${s}
          WHERE digest = ${c} AND used_claim IS NULL AND ${ee}`,o`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${s}, l.digest, l.tenant, l.site, l.principal, ${E}, ${b}, ${X},
            ${k}, ${Number(T)}, ${Number(v)}, l.enrollment_revision, ${x}, 'pending'
          FROM registration_links l WHERE l.digest = ${c} AND ${ee}`])},accept({claimId:s,actor:i,tenant:r,site:c,pendingId:u,code:E}){return w({actor:i,tenant:r,site:c,pendingId:u,code:E},{actor:"id",...N,pendingId:"uuid",code:"id"}),g({claimId:s,event:"passkey.accept",tenant:r,site:c,subject:u,actor:i},kt(r,c,u,o`r.short_code = ${E} AND r.expires_at > ${R}
          AND ${mt(r,c,o`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),b=>[o`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${u} AND state = 'pending' AND ${b}`,o`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${R}
            FROM pending_registrations r WHERE r.id = ${u} AND ${b}`])},refuse({claimId:s,actor:i,tenant:r,site:c,pendingId:u}){return w({actor:i,tenant:r,site:c,pendingId:u},{actor:"id",...N,pendingId:"uuid"}),g({claimId:s,event:"passkey.refuse",tenant:r,site:c,subject:u,actor:i},kt(r,c,u,o`1 = 1`),E=>[o`UPDATE pending_registrations SET state = 'refused' WHERE id = ${u} AND ${E}`])},disable({claimId:s,actor:i,tenant:r,site:c,credentialId:u}){w({actor:i,tenant:r,site:c,credentialId:u},{actor:"id",...N,credentialId:"blob"});let E=o`tenant = ${r} AND site = ${c} AND credential_id = ${u}`;return g({claimId:s,event:"passkey.disable",tenant:r,site:c,subject:u,actor:i},o`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,b=>[o`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${b}`])},enable({claimId:s,actor:i,tenant:r,site:c,credentialId:u,host:E}){w({actor:i,tenant:r,site:c,credentialId:u,host:E},{actor:"id",...N,credentialId:"blob",host:"host"});let b=o`k.tenant = ${r} AND k.site = ${c} AND k.credential_id = ${u}`,k=o`json_extract(r.subject, '$[2]')`;return g({claimId:s,event:"passkey.enable",tenant:r,site:c,subject:u,actor:i},o`EXISTS (SELECT 1 FROM passkeys k WHERE ${b} AND k.enabled = 0
          AND (SELECT ${k} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${E}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${k} <> ${E}
            AND r.at > k.created - ${Dr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,T=>[o`UPDATE passkeys AS k SET enabled = 1 WHERE ${b} AND ${T}`])}},_e=s=>o`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${s})`,me=(s,i)=>o`UPDATE writer_authority SET generation = ${n+1}, phase = ${s}
    WHERE singleton = 1 AND ${i}`,$e=(s,i)=>{if(w({other:s,snapshot:i},{other:"id",snapshot:"digest"}),s===t)throw new Error("Invalid store input: other");return JSON.stringify([s,i])},dr={get:()=>f(o`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:s,actor:i}){return w({actor:i},{actor:"id"}),g({claimId:s,event:"writer.initialize",subject:t+"/1",actor:i},o`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[o`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],o`1 = 1`)},advance({claimId:s,actor:i,phase:r,idle:c=!1}){if(w({actor:i,idle:c},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return g({claimId:s,event:"writer."+r,subject:t+"/"+(n+1),actor:i},o`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Ft} AND (${+!c} = 1 OR ${qt})`,u=>[me(r,u)],o`1 = 1`)}},lr={retire({claimId:s,actor:i,destination:r,snapshot:c,last:u}){return w({actor:i,last:u},{actor:"id",last:"digest"}),g({claimId:s,event:"writer.moved",subject:$e(r,c),actor:i},o`${Ft} AND ${qt} AND ${Ie(u)}`,E=>[me("paused",E),Ut(E)],_e("paused"))},open({claimId:s,actor:i,source:r,snapshot:c,last:u}){return w({actor:i,last:u},{actor:"id",last:"digest"}),g({claimId:s,event:"writer.open",subject:$e(r,c),actor:i},o`${Me} = 'store.restore' AND ${Ie(u)}`,E=>[me("active",E)],_e("paused"))},abandon({claimId:s,actor:i,source:r,snapshot:c,last:u,phase:E}){return w({actor:i,last:u},{actor:"id",last:"digest"}),g({claimId:s,event:"writer.abandoned",subject:$e(r,c),actor:i},o`${Me} IN ('store.restore', 'writer.open') AND ${Ie(u)}`,b=>[me("paused",b),Ut(b)],_e(E))},reclaim({claimId:s,actor:i,destination:r,snapshot:c,last:u}){return w({actor:i,last:u},{actor:"id",last:"digest"}),g({claimId:s,event:"writer.reclaimed",subject:$e(r,c),actor:i},o`${Me} = 'writer.moved' AND ${Ie(u)}`,E=>[me("active",E)],_e("paused"))}};async function ur(s){w({claimId:s},{claimId:"uuid"});try{let i=await f(o`SELECT event, subject FROM audit WHERE claim_id = ${s}`);return i?{kind:"won",claimId:s,event:i.event,subject:i.subject}:{kind:"unknown",claimId:s}}catch{return{kind:"unknown",claimId:s}}}let pr={list:s=>m(o`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${s} ORDER BY a.seq`),async verify({pageSize:s=500,count:i=null}={}){w({pageSize:s},{pageSize:"positive"}),i!==null&&w({count:i},{count:"positive"});let r=Mr,c=0;for(;;){let u=i===null?s:Math.min(s,i-r.count),E=await m(o`SELECT * FROM audit WHERE seq > ${c} ORDER BY seq LIMIT ${u}`);for(let b of E){let k=await Hr(r,b);if(k.reason)return{ok:!1,seq:b.seq,claimId:b.claim_id,reason:k.reason};r=k,c=b.seq}if(r.count===i)return{ok:!0,...r};if(E.length<u)return i!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:lr,store:{auth:Ct((s,i)=>m({sql:s,params:i})," AND expires_at > "+R.sql),tenants:D,principals:W,sites:U,tokens:P,grants:j,enrollments:re,policies:z,operations:M,approvals:sr,challenges:or,passkeys:cr,writers:dr,audit:pr,resolve:ur}}}var tt=(e,t)=>qr(e,t).store;var ke=Object.freeze([Ae]),ce=1024,Ur=36e5,Q=(e,t)=>[e,{error:{kind:t}}];async function nt(e){let t=e.body?.getReader(),n=new Uint8Array(ce),a=0;for(;t;){let{done:d,value:l}=await t.read();if(d)break;if(a+l.length>ce)return t.cancel().catch(()=>{}),null;n.set(l,a),a+=l.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,a))}async function Vt(e,t){if(new URL(e.url).search)return Q(400,"invalid_query");let n;try{n=await nt(e)}catch{return Q(400,"invalid_request")}return n===null?Q(413,"too_large"):t.includes(n)?null:Q(400,"invalid_request")}async function Pr(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),a=>a.toString(16).padStart(2,"0")).join("")}async function Qt(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var rt=(e,t)=>e?.required_action===S.testChange&&e.principal===t.principal;async function en(e,{tenant:t,site:n,caller:a,request:d}){if(d.headers.get("content-type")!=="application/json")return Q(415,"unsupported_media_type");let l=await Vt(d,ke);if(l)return l;let p=d.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(p))return Q(400,"invalid_idempotency_key");let y=await e.enrollments.get(t,n),A=await e.policies.get(t,n),m=await Qt(e,e.operations.submit({claimId:Z(),tenant:t,site:n,key:p,request:ke[0],action:S.testChange,requesterDigest:a.digest,ttl:Ur,changeId:await Pr(a.principal,p),enrollmentRevision:y?.revision??1,policyRevision:A?.revision??1}));if(m.kind==="won")return[201,{operationId:m.claimId,state:"queued"}];if(m.kind==="existing")return[200,{operationId:m.operation.id,state:m.operation.state}];if(m.kind==="limited")return[...Q(429,"limited"),{"retry-after":String(Math.ceil(m.retryAfter/1e3))}];let f={conflict:409,refused:409,unsupported:409}[m.kind];return f?Q(f,m.kind):Q(503,"store_unavailable")}async function tn(e,{tenant:t,site:n,id:a,caller:d,request:l}){let p=await Vt(l,[""]);if(p)return p;let y=await e.operations.get(t,n,a);if(!rt(y,d))return Q(404,"not_found");let A=[200,{operationId:a,state:"cancelled"}];if(y.state==="cancelled")return A;let{kind:m}=await Qt(e,e.operations.cancel({claimId:Z(),tenant:t,site:n,operationId:a,requesterDigest:d.digest}));return m==="won"?A:m==="refused"?Q(409,"refused"):Q(503,"store_unavailable")}var Br=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,zr={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},Xr=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function on(e){let t=Br.exec(new URL(e.url).pathname);if(!(!t||e.method!==zr[t[2]]))return{tenant:t[1],name:t[2]}}var nn=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],it=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],J=(e,t)=>[e,{error:{kind:t}}],cn=(e,t)=>{let n=e.filter(a=>a.action===t);return{tenantWide:n.some(a=>a.site===null),sites:[...new Set(n.map(a=>a.site).filter(a=>a!==null))].sort()}};function Gr(e,t,{auth:n,siteStatus:a,writeStore:d,preflight:l}){let p={[S.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!a,"site"]],[S.preflight]:[["site.add.preflight",!!l?.available(t),"tenant"]],[S.operationsRead]:[["operations.read",!0,"site"]],[S.testChange]:[["operations.test_change",!!d,"site"]]},y=[];for(let A of[...new Set(e.map(m=>m.action))].sort()){let m=cn(e,A);for(let[f,h,g]of p[A]??[[A,!1]]){let N=h?g==="tenant"&&!m.tenantWide?"tenant_grant_needed":g==="site"&&!m.sites.length?"site_grant_needed":void 0:"not_served";y.push({capability:f,action:A,...m,support:N?"unavailable":"available",...N&&{reason:N}})}}return{capabilities:y}}async function Jr(e,t,n){if(new URL(e.url).search)return J(400,"invalid_query");if(!n?.available(t))return J(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return J(415,"unsupported_media_type");let a,d;try{a=await nt(e)}catch{return J(400,"invalid_input")}if(a===null)return[413,{error:{kind:"too_large",limit:ce}}];if(!Xr.test(a))return J(400,"invalid_input");try{d=JSON.parse(a)}catch{return J(400,"invalid_input")}let l=await n.run(t,{name:d.name},{signal:e.signal});return l.kind==="preflight"?[200,{kind:"preflight",...l.result}]:l.kind==="invalid_input"?J(400,"invalid_input"):l.kind==="limited"?J(429,"limited"):J(503,l.kind==="busy"?"busy":"unavailable")}async function dn(e,t,n){let{auth:a,preflight:d,ready:l}=n,{tenant:p,name:y}=e;try{await l()}catch{return J(503,"store_unavailable")}if(y==="preflights/site-add"){let f=await Ne(a,nn(t),{tenant:p,site:null,action:S.preflight});if(!f.allowed)return it(f);try{return await Jr(t,p,d)}catch{return J(503,"unavailable")}}let A=await Ot(a,nn(t),p);if(!A.allowed)return it(A);let m=cn(A.grants,S.siteRead);if(y==="sites"&&!m.tenantWide&&!m.sites.length)return it({kind:"forbidden"});if(new URL(t.url).search||t.body)return J(400,"invalid_query");if(y==="capabilities")return[200,Gr(A.grants,p,n)];if(typeof a.sites!="function")return J(501,"capability_unavailable");try{return[200,{sites:(await a.sites(p)).filter(h=>m.tenantWide||m.sites.includes(h)).map(h=>({siteId:h}))}]}catch{return J(503,"store_unavailable")}}var we={type:"string"},at=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),rn=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),an={403:{description:"Refused"},503:{description:"Store unavailable"}},sn={name:"tenant",in:"path",required:!0,schema:we};function ln(e){let t="/api/v1/tenants/{tenant}/",n=(d,l)=>({get:{operationId:d,parameters:[sn],security:[{bearer:[]}],responses:{200:rn("Success",l),400:{description:"Unexpected query or request body"},...an}}}),a={[t+"capabilities"]:n("listCapabilities",at({capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:we,action:we,tenantWide:{type:"boolean"},sites:{type:"array",items:we},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}})),[t+"sites"]:n("listSites",at({sites:{type:"array",items:at({siteId:we})}}))};return e&&(a[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[sn],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:rn("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...an,413:{description:"Body above "+ce+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),a}var un=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,pn=String.raw`export const TEXT_LIMIT = 200;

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
`,fn=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,En=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var hn="([A-Za-z0-9_-]{1,256})";var gn=new RegExp("^/passkeys/register/"+hn+"/"+hn+"$");async function mn(e,{tenant:t,site:n,operationId:a}){try{let d=await e.operations.get(t,n,a);if(d?.required_action!==S.testChange)return{kind:"refused"};if(d.state==="completed")return{kind:"completed"};if(d.state!=="running")return{kind:"refused"};let{kind:l}=await e.operations.completeTest({claimId:Z(),tenant:t,site:n,operationId:a,runClaimId:d.run_claim});return l==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,a)).state==="completed"?"completed":l}}catch{return{kind:"unavailable"}}}var ae=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},_=(e,t)=>{if(!e)throw new ae(t)};function le(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function de(e){_(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return _(le(t)===e,"malformed"),t}var An=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),ot=(e,t)=>e.length===t.length&&e.every((n,a)=>n===t[a]);function We(e,t,n){_(n<8&&t<e.length,"malformed");let a=e[t]>>5,d=e[t]&31,l=t+1,p=d;if(a===7)return _(d>=20&&d<=22,"malformed"),[[!1,!0,null][d-20],l];if(d>=24){_(d<=26,"malformed");let m=1<<d-24;_(l+m<=e.length,"malformed"),p=0;for(let f of e.subarray(l,l+m))p=p*256+f;_(p>=[24,256,65536][d-24],"malformed"),l+=m}if(a===0)return[p,l];if(a===1)return[-1-p,l];if(a===2||a===3){_(p<=e.length-l,"malformed");let m=e.subarray(l,l+p);return[a===2?m:Nn(m),l+p]}_(a!==6,"malformed");let y=()=>{let[m,f]=We(e,l,n+1);return l=f,m};if(a===4){let m=[];for(let f=0;f<p;f++)m.push(y());return[m,l]}let A=new Map;for(let m=0;m<p;m++){let f=y();_(["string","number"].includes(typeof f)&&!A.has(f),"malformed"),A.set(f,y())}return[A,l]}function bn(e){let[t,n]=We(e,0,0);return _(n===e.length,"malformed"),t}function Nn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new ae("malformed")}}function Sn(e,{type:t,challenge:n,origin:a}){let d=Nn(e),l;try{l=JSON.parse(d)}catch{throw new ae("malformed")}_(l!==null&&typeof l=="object"&&!Array.isArray(l)&&JSON.stringify(l)===d.replaceAll("\\/","/"),"malformed"),_(l.type===t,"type"),_(typeof n=="string"&&n.length>0&&l.challenge===n,"challenge"),_(typeof a=="string"&&l.origin===a,"origin"),_((l.crossOrigin===void 0||l.crossOrigin===!1)&&l.topOrigin===void 0,"cross_origin")}async function kn(e,t,n){_(e.length>=37,"malformed"),_(typeof t=="string"&&t.length>0&&ot(e.subarray(0,32),await An(new TextEncoder().encode(t))),"rp_id");let a=e[32];_(a&1,"user_presence"),_(a&4,"user_verification");let d=!!(a&8),l=!!(a&16);_(d||!l,"backup_flags");let p=new DataView(e.buffer,e.byteOffset).getUint32(33);_(!!(a&64)===n,"malformed");let y={signCount:p,backupEligible:d,backupState:l},A=37;if(n){_(e.length>=55,"malformed");let m=e[53]*256+e[54];A=55+m,_(m>=1&&m<=1023&&A<e.length,"credential_id"),y.credentialId=e.subarray(55,A);let[,f]=We(e,A,0);y.publicKey=e.subarray(A,f),A=f}if(a&128){let[m,f]=We(e,A,0);_(m instanceof Map,"malformed"),A=f}return _(A===e.length,"malformed"),y}var st=2n**256n-2n**224n+2n**192n+2n**96n-1n,Yr=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,yn=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Kr(e,t){return e<st&&t<st&&(t*t-e*e*e+3n*e-Yr)%st===0n}async function wn(e){let t=bn(e);_(t instanceof Map,"public_key");let n=(A,m)=>{let f=t.get(A);return _(f instanceof Uint8Array&&(m===void 0||f.length===m),"public_key"),f},a=t.get(3);_(a===-7||a===-257,"algorithm");let d,l,p,y;if(a===-7){_(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let A=n(-2,32),m=n(-3,32);_(Kr(yn(A),yn(m)),"public_key"),d="raw",l=Uint8Array.from([4,...A,...m]),p={name:"ECDSA",namedCurve:"P-256"}}else{let A=n(-1),m=n(-2);y=A.length,_(t.size===4&&t.get(1)===3&&A.length>=256&&A.length<=512&&A[0]>=(A.length===256?128:1)&&A.at(-1)%2===1&&ot(m,[1,0,1]),"public_key"),d="jwk",l={kty:"RSA",n:le(A),e:le(m)},p={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:a,signatureLength:y,key:await crypto.subtle.importKey(d,l,p,!1,["verify"])}}catch{throw new ae("public_key")}}function Zr(e){let t=new Uint8Array(64);_(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let a of[32,64]){let d=e[n+1],l=e.subarray(n+2,n+2+d);_(e[n]===2&&d>=1&&d<=33&&l.length===d,"signature");let p=l[0]===0;_(l[0]<128&&(p?d>1&&l[1]>=128:d<=32),"signature");let y=p?l.subarray(1):l;t.set(y,a-y.length),n+=2+d}return _(n===e.length,"signature"),t}async function Vr(e,t,n){let{algorithm:a,signatureLength:d,key:l}=await wn(e),p;a===-7?p=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},l,Zr(t),n):(_(t.length===d,"signature"),p=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",l,t,n)),_(p===!0,"signature")}async function Tn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:a,origin:d,rpId:l}){Sn(de(t),{type:"webauthn.create",challenge:a,origin:d});let p=bn(de(n));_(p instanceof Map&&p.size===3&&typeof p.get("fmt")=="string"&&p.get("attStmt")instanceof Map&&p.get("authData")instanceof Uint8Array,"malformed");let y=await kn(p.get("authData"),l,!0);return _(ot(y.credentialId,de(e)),"credential_id"),await wn(y.publicKey),{credentialId:e,publicKey:le(y.publicKey),signCount:y.signCount,backupEligible:y.backupEligible,backupState:y.backupState}}async function _n({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:a,challenge:d,origin:l,rpId:p,passkey:y}){_(typeof y?.credentialId=="string"&&e===y.credentialId,"credential_id");let A=de(t),m=de(n);Sn(A,{type:"webauthn.get",challenge:d,origin:l});let{signCount:f,backupEligible:h,backupState:g}=await kn(m,p,!1);_(h===y.backupEligible,"backup_flags");let N=new Uint8Array(m.length+32);return N.set(m),N.set(await An(A),m.length),await Vr(de(y.publicKey),de(a),N),_(f>y.signCount||f===0&&y.signCount===0,"counter"),{signCount:f,backupState:g}}var Qr=Object.freeze(["register","confirm","refuse"]),ei=Qr.slice(1),ct=()=>le(crypto.getRandomValues(new Uint8Array(32))),Rn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ue=async e=>Array.from(await Rn(e),t=>t.toString(16).padStart(2,"0")).join(""),je=/^[A-Za-z0-9_-]{43}$/,$n=/^[A-Za-z0-9_-]{1,256}$/,ti=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function dt(e,t,...n){return le(await Rn(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function ni(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var Ue=class extends Error{},Y=(e,t)=>{if(!e)throw new Ue(t)},Fe=e=>async t=>{try{return await e(t)}catch(n){return n instanceof Ue?{kind:"refused",reason:n.message}:n instanceof ae?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Dn({store:e,origin:t,rpId:n,accepts:a=[S.testChange]}){let d=new URL(t);if(d.origin!==t||d.hostname!==n||d.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function l(f){let h=await f;return h.kind==="unknown"&&(h=await e.resolve(h.claimId)),h.kind}async function p(f,h,g,N){let $=await l(f);if($==="won")return null;if($!=="refused")return{kind:$};let D=await e.challenges.retryAfter(h,g,N);return Y(D!==null,"store"),{kind:"limited",retryAfter:D}}async function y(f,h){Y($n.test(f)&&$n.test(h),"input");let g=await e.enrollments.get(f,h);return Y(g?.state==="active","enrollment"),Y(ni(g.admin_origin,n),"admin_host"),g}async function A(f,h,g,N){Y(ei.includes(N),"purpose"),Y(ti.test(g),"input");let $=await e.operations.get(f,h,g);return Y($&&a.includes($.required_action),"operation"),$}let m=(f,h,g)=>dt(f,h,g.tenant,g.site,g.id,g.digest,g.enrollment_revision,g.policy_revision);return Object.freeze({origin:t,beginRegistration:Fe(async({tenant:f,site:h,link:g})=>{Y(je.test(g),"input");let N=await y(f,h),$=ct(),D=await ue(g),q=await dt($,"register",f,h,D),W=await p(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:f,site:h,purpose:"register",digest:await ue(q),linkDigest:D,ttl:V.challenge}),f,h,{linkDigest:D});return W||{kind:"ok",nonce:$,adminOrigin:N.admin_origin,options:{challenge:q,rp:{id:n,name:"Pagefeather management at "+d.host},user:{id:ct(),name:h,displayName:h},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:V.challenge}}}),finishRegistration:Fe(async({tenant:f,site:h,link:g,nonce:N,credentialId:$,clientDataJSON:D,attestationObject:q})=>{Y(je.test(g)&&je.test(N),"input"),await y(f,h);let W=await ue(g),U=await dt(N,"register",f,h,W),P=await Tn({credentialId:$,clientDataJSON:D,attestationObject:q,challenge:U,origin:t,rpId:n}),B=Z(),j=await l(e.passkeys.register({claimId:B,tenant:f,site:h,linkDigest:W,challengeDigest:await ue(U),...P,ttl:V.registration}));return Y(j!=="refused","store"),j!=="won"?{kind:j}:{kind:"ok",pendingId:B,shortCode:await et(P.publicKey)}}),beginDecision:Fe(async({tenant:f,site:h,operationId:g,purpose:N})=>{let $=await y(f,h),D=await A(f,h,g,N),q=await e.policies.get(f,h),W=ct(),U=await m(W,N,D),P=await p(e.challenges.issue({claimId:Z(),actor:"passkey-page",tenant:f,site:h,purpose:N,digest:await ue(U),operationId:g,ttl:V.challenge}),f,h,{operationId:g});return P||{kind:"ok",nonce:W,options:{challenge:U,rpId:n,allowCredentials:[],userVerification:"required",timeout:V.challenge},change:{operationId:g,changeId:D.change_id,action:D.required_action,request:JSON.parse(D.request),digest:D.digest,created:D.created,expiresAt:D.expires_at,adminOrigin:$.admin_origin,onePersonConfirms:q?.self_confirm===1}}}),finishDecision:Fe(async({tenant:f,site:h,operationId:g,purpose:N,nonce:$,credentialId:D,clientDataJSON:q,authenticatorData:W,signature:U})=>{Y(je.test($),"input");let P=await y(f,h),B=await A(f,h,g,N),j=await e.passkeys.get(f,h,D);Y(j?.enabled===1,"passkey");let re=await m($,N,B),z=N==="confirm"&&B.required_action===S.testChange&&["running","completed"].includes(B.state),{signCount:F,backupState:K}=await _n({credentialId:D,clientDataJSON:q,authenticatorData:W,signature:U,challenge:re,origin:t,rpId:n,passkey:{credentialId:j.credential_id,publicKey:j.public_key,signCount:z?0:j.sign_count,backupEligible:j.backup_eligible===1}});if(z)Y(await e.challenges.startedWith({tenant:f,site:h,operationId:g,challengeDigest:await ue(re),credentialId:D}),"store");else{N==="confirm"&&await e.operations.completeLeftTest({tenant:f,site:h});let M=await l(e.challenges[N]({claimId:Z(),tenant:f,site:h,operationId:g,challengeDigest:await ue(re),credentialId:D,signCount:F,backupState:K}));if(Y(M!=="refused","store"),M!=="won")return{kind:M}}let O="refused";return N==="confirm"&&(O=(await mn(e,{tenant:f,site:h,operationId:g})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:g,changeId:B.change_id,state:O,final:O!=="running",adminOrigin:P.admin_origin}})})}var ri={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},vn=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),ie=(e,t)=>vn(ri[e],{error:{kind:e,retryAfter:t}}),On=()=>ie("unavailable"),ii=16384;async function ai(e){let t=e.body?.getReader(),n=[],a=0;for(;t;){let{done:p,value:y}=await t.read();if(p)break;if(a+=y.length,a>ii)return t.cancel().catch(()=>{}),null;n.push(y)}let d=new Uint8Array(a),l=0;for(let p of n)d.set(p,l),l+=p.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(d)}var qe=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(a,{flow:d,params:{tenant:l,site:p}}){if(a.method!=="POST")return ie("method_not_allowed");if(a.headers.has("authorization")||new URL(a.url).search)return ie("invalid_request");if(a.headers.get("sec-fetch-site")!=="same-origin"||a.headers.get("origin")!==d.origin)return ie("wrong_origin");if(a.headers.get("content-type")!=="application/json")return ie("unsupported_media_type");let y;try{let h=await ai(a);if(h===null)return ie("too_large");if(y=JSON.parse(h),JSON.stringify(y)!==h||Object.keys(y).sort().join()!==[...n].sort().join()||!Object.values(y).every(g=>typeof g=="string"))return ie("invalid_request")}catch{return ie("invalid_request")}let A=await d[t]({...y,tenant:l,site:p});if(A.kind!=="ok")return ie(A.kind,A.retryAfter);let{kind:m,...f}=A;return vn(200,f)}}),xn=Object.freeze([qe("registration/begin","beginRegistration",["link"]),qe("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),qe("decision/begin","beginDecision",["operationId","purpose"]),qe("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var si=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),lt="text/javascript; charset=utf-8",oi=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",un]],["/assets/pages/ui.js",[lt,pn]],["/assets/pages/register.js",[lt,fn]],["/assets/pages/confirm.js",[lt,En]]]),ci={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},pe=e=>String(e).replace(/[&<>"']/g,t=>ci[t]);function Cn({title:e,module:t,data:n,main:a}){let d=Object.entries(n).map(([l,p])=>" data-"+l+'="'+pe(p)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${pe(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${pe(t)}"><\/script>
</head>
<body>
<main${d.join("")}>
<h1>${pe(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${a}
</main>
</body>
</html>
`}var Ln=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",Mn=(e,t)=>`<dt>Tenant</dt><dd class="stored">${pe(e)}</dd>
<dt>Site</dt><dd class="stored">${pe(t)}</dd>`,di=(e,t,n)=>Cn({title:"Register a passkey",module:"register.js",data:{api:Ln(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${pe(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${Mn(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),li=(e,t,n)=>Cn({title:"Confirm a change",module:"confirm.js",data:{api:Ln(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${Mn(e,t)}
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
</section>`}),Pe="([A-Za-z0-9_-]{1,256})",ui="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",pi=new RegExp("^/changes/"+Pe+"/"+Pe+"/"+ui+"$"),fi=xn.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",Pe).replace("{site}",Pe)+"$")})),Hn=(e,t)=>new Response(t,{headers:{...si,"content-type":e}}),In=e=>Hn("text/html; charset=utf-8",e);function Wn({flow:e,ready:t=async()=>{}}){return async n=>{let a=new URL(n.url).pathname;for(let{route:p,pattern:y}of fi){let A=y.exec(a);if(A){try{await t()}catch{return On()}return await p.handle(n,{flow:e,params:{tenant:A[1],site:A[2]}})}}if(n.method!=="GET")return null;let d=oi.get(a);if(d)return Hn(...d);let l=gn.exec(a);return l?In(di(e,l[1],l[2])):(l=pi.exec(a),l?In(li(l[1],l[2],l[3])):null)}}var qn=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:S.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:S.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:S.operationsRead,operationId:"getOperation"}],Ei={operationId:{type:"string"},state:{type:"string"}},jn={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+ce+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},ut=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Ei}}}}),hi=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+ke.join(" or "),enum:ke.map(e=>JSON.parse(e))}}}},responses:{...jn,200:ut("The operation of an earlier request with this key"),201:ut("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...jn,200:ut("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function gi({writes:e=!1,preflight:t}={}){let n={};for(let a of qn){let d=[...a.path.matchAll(/\{(\w+)\}/g)].map(l=>({name:l[1],in:"path",required:!0,schema:{type:"string"}}));a.path.endsWith("/operations")&&d.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),n[a.path]={[a.method.toLowerCase()]:{operationId:a.operationId,parameters:d,security:a.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}n["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(n,ln(t));for(let{path:a,parameters:d,...l}of e?hi:[]){let p=[...a.matchAll(/\{(\w+)\}/g)].map(y=>({name:y[1],in:"path",required:!0,schema:{type:"string"}}));n[a]={...n[a],post:{parameters:[...p,...d],security:[{bearer:[]}],...l}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:n}}function Fn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?be(JSON.parse(e.result)):null),n}function C(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function Un({auth:e,operations:t,siteStatus:n,preflight:a,writeStore:d,origin:l,ready:p=async()=>{}}){let y=d&&l?.rpId?Wn({flow:Dn({store:d,origin:l.origin,rpId:l.rpId}),ready:p}):void 0,A=async(h,g,N,$)=>{let D=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(h.headers.get("authorization")??"")?.[1];return Ne(e,D,{tenant:g,site:N,action:$})},m=async(...h)=>{try{await p()}catch{return{allowed:!1,kind:"store_unavailable"}}return A(...h)},f=({kind:h})=>C({unauthenticated:401,forbidden:403,store_unavailable:503}[h]??503,{error:{kind:h}});return async h=>{let g=await y?.(h);if(g)return g;let N=new URL(h.url).pathname;if(h.method==="GET"&&N==="/api/v1/health")return C(200,{version:"1",status:"ok"});if(h.method==="GET"&&N==="/api/v1/openapi.json")return C(200,gi({writes:!!d,preflight:a?.schema}));let $=on(h);if($)return C(...await dn($,h,{auth:e,siteStatus:n,writeStore:d,preflight:a,ready:p}));let D=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(N);if(h.method==="GET"&&D){let[,z,F]=D,K=qn.find(M=>M.path.endsWith("/status")),O=await m(h,z,F,K.action);if(!O.allowed)return f(O);if(new URL(h.url).search||h.body)return C(400,{error:{kind:"invalid_query"}});if(!n)return C(503,{error:{kind:"unavailable"}});try{let M=await n(z,F,{signal:h.signal,principal:O.principal,digest:O.digest});return M.kind==="not_found"?C(404,{error:{kind:"not_found"}}):M.kind!=="status"?C(503,{error:{kind:M.kind}}):C(200,M)}catch{return C(503,{error:{kind:"unavailable"}})}}let q=d&&h.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(N);if(q){let[,z,F,K]=q,O=await m(h,z,F,S.testChange);if(!O.allowed)return f(O);try{return C(...await(K?tn:en)(d,{tenant:z,site:F,id:K,caller:O,request:h}))}catch{return C(503,{error:{kind:"store_unavailable"}})}}let W=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(N);if(h.method!=="GET"||!W)return C(404,{error:{kind:"not_found"}});let[,U,P,B]=W,j=await m(h,U,P,S.operationsRead),re=d&&B&&j.kind==="forbidden"?await A(h,U,P,S.testChange):j;if(!re.allowed)return f(re);try{if(B){let O=await t.get(U,P,B);return O&&(j.allowed||rt(O,re))?C(200,Fn(O,!0)):C(404,{error:{kind:"not_found"}})}let z=new URL(h.url).searchParams,F=z.get("limit");if([...z.keys()].some(O=>!["limit","cursor"].includes(O))||F!==null&&!/^[0-9]{1,3}$/.test(F))return C(400,{error:{kind:"invalid_query"}});let K;try{K=await t.historyPage(U,P,{limit:F===null?50:Number(F),cursor:z.get("cursor")})}catch(O){if(["Invalid limit","Invalid cursor"].includes(O.message))return C(400,{error:{kind:"invalid_query"}});throw O}return C(200,{operations:K.operations.map(O=>Fn(O)),nextCursor:K.nextCursor})}catch{return C(503,{error:{kind:"store_unavailable"}})}}}function mi(){let e=new Map,t=0;return{take(n){let a=e.get(n)??0;if(t>=4||a>=2)return null;t++,e.set(n,a+1);let d=!1;return()=>{d||(d=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function Pn(e,{share:t=!0,pool:n=mi()}={}){let a=new Map;return async(d,l,{signal:p,principal:y,digest:A}={})=>{let m=JSON.stringify([d,l]);if(p?.aborted)return{kind:"unknown"};let f=a.get(m);if(!f){let N=n.take(d);if(!N)return{kind:"busy"};f=Object.assign(new Set,{release:N}),a.set(m,f)}if(f.size>=32||[...f].some(N=>N.controller.signal.aborted))return{kind:"busy"};let h=t?f.values().next().value:void 0;if(!h){let N=new AbortController,$=Promise.resolve().then(()=>e(d,l,{signal:N.signal,principal:y,digest:A})).finally(()=>{f.delete(h),f.size===0&&(a.delete(m),f.release())});h={controller:N,promise:$,callers:0},f.add(h)}h.callers++;let g;try{if(!p)return await h.promise;let N=new Promise($=>{g=()=>$({kind:"unknown"}),p.addEventListener("abort",g,{once:!0}),p.aborted&&g()});return await Promise.race([h.promise,N])}finally{g&&p.removeEventListener("abort",g),h.callers--,h.callers===0&&p?.aborted&&h.controller.abort()}}}var yi=["completed","failed","refused","partial"],Ai=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function Bn(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==yi[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Ai.includes(n.error?.kind)))return{kind:"unknown"};let a={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(a.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:a}}var bi=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function pt({auth:e,operations:t,executor:n,revision:a,writeStore:d,origin:l,ready:p}={}){let y=bi(a)&&typeof n?.status=="function"?Pn(async(m,f,{signal:h,principal:g,digest:N})=>{let $=await n.status({tenant:m,site:f,principal:g,digest:N,command:"site status",revision:a},{signal:h});return Bn($,f)},{share:!1}):void 0;return Un({auth:e,operations:t,siteStatus:y&&((m,f,h)=>y(m,f,{...h,signal:AbortSignal.any([h.signal,AbortSignal.timeout(12e3)])})),writeStore:d,origin:l,ready:p})}var Ni="private, no-store, no-cache, max-age=0",Si={"cache-control":Ni,"cdn-cache-control":"no-store","surrogate-control":"no-store"},ki={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},wi="max-age=31536000",Be="PF_MANAGEMENT_WRITES",zn="test-change",ze=e=>e===zn,Xn=(e,t)=>!e||ze(t)?e:Mt(e),Ti=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function ft(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Ti.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function Gn(e,t=!1){let n=new Headers(e.headers);for(let[a,d]of Object.entries(Si))n.set(a,d);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",wi);for(let[a,d]of Object.entries(ki))n.has(a)||n.set(a,d);return new Response(e.body,{status:e.status,headers:n})}function Te(e,t,n){return Gn(Response.json({error:{kind:t}},{status:e}),n)}function Jn({origin:e,handler:t,accepts:n=()=>!0}){let a=e?.origin.startsWith("http:");return async d=>{if(!e)return Te(503,"origin_not_configured");let l=null;try{l=new URL(d.url).origin}catch{}if(l!==e.origin||!n(d))return Te(421,"wrong_origin",a);try{return Gn(await t(d),a)}catch{return Te(503,"unavailable",a)}}}function Yn(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function Kn(e,t){return e&&t?Yn(t(e)):{}}var _i="self-checked";function Zn({ready:e,...t}){return e===_i?t:Yn({...t,ready:e})}var Et="PF_MANAGEMENT_STORE_ID",ht="PF_MANAGEMENT_GENERATION";var Vn="DB",Qn="PF_MANAGEMENT_ORIGIN",er=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var gt=3,$i="5491401441bd3b55c698dc300abe143175b91dc7e3b6e5a53db1a8d3f7c1eeb9",Ri=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),Di=`SELECT type, name, tbl_name, trim(replace(replace(replace(${Ri}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function vi(e){let{rows:t}=await e.read({sql:Di+" ORDER BY type, name",params:[]});if(!t.length)throw new H("unavailable");let n=t.map(d=>[d.type,d.name,d.tbl_name,d.sql]),a=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(a),d=>d.toString(16).padStart(2,"0")).join("")}async function tr(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function nr(e){if(await vi(e)!==$i)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+gt)}async function Oi(e){if(await tr(e)!==gt)throw new Error("unsupported_schema");await nr(e)}async function xi(e,{storeId:t,generation:n}){if(!await Zt(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function rr({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let a;try{a=tt(n,{storeId:e,generation:Number(t)})}catch{return{}}let d,l,p=async()=>{await(d??=Oi(n).catch(f=>{throw d=void 0,f})),await xi(n,{storeId:e,generation:Number(t)})},y=()=>l=p().catch(f=>{throw l=void 0,f}),A=()=>l??y(),m=(f,h)=>typeof f[h]!="function"?Object.fromEntries(Object.keys(f[h]).map(g=>[g,m(f[h],g)])):async(...g)=>(await A(),f[h](...g));return{...Object.fromEntries(Object.keys(a).map(f=>[f,m(a,f)])),ready:y}}}var Ii=!0,ar=e=>Ze(Li(e),Ii),Ci=15e3;async function ir(e,t){let n,a=new Promise((d,l)=>{n=setTimeout(()=>l(new Error("D1 gave no reply in time")),t)});try{return await Promise.race([e,a])}finally{clearTimeout(n)}}function Li(e,t=Ci){let n=d=>{let{sql:l,params:p}=Ke(d);return e.prepare(l).bind(...p)},a=d=>{if(d?.success!==!0||!Array.isArray(d.results)||!Number.isSafeInteger(d.meta?.changes))throw new Error("Invalid D1 result");return{rows:d.results.map(l=>({...l})),changes:d.meta.changes}};return{work:se.any,async atomic(d){if(!Array.isArray(d)||!d.length)throw new H("unavailable");let l;try{l=d.map(n)}catch(p){throw new H("unavailable",{cause:p})}try{let p=await ir(e.batch(l),t);if(p.length!==d.length)throw new Error("Invalid D1 result");return p.map(a)}catch(p){throw new H(Ht(String(p?.message)),{cause:p})}},async read(d){let l;try{l=await ir(n(d).all(),t)}catch(p){throw new H("unavailable",{cause:p})}if(l?.meta?.changed_db!==!1||l.meta.rows_written!==0)throw new H("unknown",{cause:new Error("D1 does not report this as a read")});try{return{rows:a(l).rows,changes:0}}catch(p){throw new H("unavailable",{cause:p})}}}}function Mi({createDriver:e=ar,createStore:t}={}){let n=new WeakMap,a=pt(),d=(l,p)=>{let y=ze(l[Be]),A=l.CONTROLLER&&typeof l.CONTROLLER=="object"?l.CONTROLLER:l;n.has(A)||n.set(A,new Map);let m=n.get(A),f=y+" "+p.origin;if(!m.has(f)){let h=l[Vn],g=A===l.CONTROLLER?Zn(A):Kn(Xn(h&&e(h),l[Be]),t??rr({storeId:l[Et],generation:l[ht]}));m.set(f,y||g.auth||g.executor?pt({...g,origin:p,writeStore:y?g:void 0}):a)}return m.get(f)};return{fetch(l,p={}){if(er(Object.keys(p)))return Promise.resolve(Te(503,"forbidden_credential"));let y=ft(p[Qn]);return Jn({origin:y,handler:A=>d(p,y)(A)})(l)}}}var Va=Mi();export{Mi as cloudflareHost,Va as default};
