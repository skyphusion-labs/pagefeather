var S=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change",siteAdd:"sites.add",siteAddApprove:"sites.add.approve"}),De=Object.freeze([S.siteAdd,S.siteAddApprove]),ha=Object.freeze([S.preflight,S.siteRead,...De]),Ue=Object.freeze([S.packagesWrite,S.testChange]),Se=Object.freeze([S.write,S.restore,S.remove,S.deleteData,S.siteAdd]),ve=JSON.stringify({command:"test-change"}),Ut=e=>JSON.stringify({command:"site-add",name:e}),jr=new Map([["write",S.write],["restore",S.restore],["remove",S.remove],["delete_data",S.deleteData],["site-add",S.siteAdd]]);function Pt(e){try{return jr.get(JSON.parse(e)?.command)??null}catch{return null}}var Bt=Object.freeze(["sites.update","sites.rollback","sites.backup","sites.rotate_secrets","sites.reset_password","sites.remove.approve","sites.delete_data.approve","sites.restore.approve"]);async function ue(e,t,n,i){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let a=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),d=Array.from(new Uint8Array(a),p=>p.toString(16).padStart(2,"0")).join("");return await zt(e,d,n,i)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Pe(e,t,n,i){let a,d=await ue({async lookup(p){let E=await e.lookup(p);return a=E?.grants,Array.isArray(a)?{...E,grants:[...a,{site:null,action:"caller"}]}:E}},t,{tenant:n,site:null,action:"caller"},i);return d.allowed?{...d,grants:a}:d}async function zt(e,t,{tenant:n,site:i,action:a},d){let p;try{p=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!p||p.revokedAt!==null||!Number.isFinite(p.expiresAt)||p.expiresAt<=(d??Date.now()))return{allowed:!1,kind:"unauthenticated"};let E=g=>typeof g=="string"&&g.length>0;return!E(p.tenant)||!E(p.principal)||!Array.isArray(p.grants)||p.grants.some(g=>!g||typeof g!="object"||!E(g.action)||!(g.site===null||E(g.site)))?{allowed:!1,kind:"store_unavailable"}:!E(n)||p.tenant!==n||!E(a)||!(i===null||E(i))||!p.grants.some(g=>g.action===a&&g.site===i)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:p.principal,tenant:p.tenant}}function Xt(e,t,{limit:n=50,cursor:i=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let a=null;if(i!==null){if(typeof i!="string"||i.length>256||!/^[A-Za-z0-9_-]+$/.test(i))throw new Error("Invalid cursor");try{a=JSON.parse(atob(i.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(a)||a.length!==2||!Number.isSafeInteger(a[0])||typeof a[1]!="string"||!/^[a-f0-9-]{36}$/.test(a[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(a?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...a?[a[0],a[0],a[1]]:[],n+1],page(d){let p=d.slice(0,n),E=p.at(-1);return{operations:p,nextCursor:d.length<=n?null:btoa(JSON.stringify([E.created,E.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}var qr=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function Oe(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:qr.has(e.error?.kind)?e.error.kind:"execution"}),t}var Be=Object.freeze(["probe","reservation","database","bucket","kv","packs","script","route","install"]);function Gt(e,t,n){let i=n?.steps;return!n||Object.keys(n).length!==1||!Array.isArray(i)||new Set(i).size!==i.length||!i.every(a=>Be.includes(a))?null:{site:e,state:t,steps:Be.filter(a=>i.includes(a))}}function Jt(e,t=""){return{async sites(n){return(await e("SELECT id, state FROM sites WHERE tenant = ? AND state <> 'removed' ORDER BY id",[n])).map(({id:i,state:a})=>({id:i,state:a}))},async lookup(n){let i=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(i.length!==1)return null;let a=i[0];if(!["tenant","principal","expires_at","revoked_at"].every(p=>Object.hasOwn(a,p)))throw new Error("Invalid token row");let d=await e(`SELECT site, action FROM grants WHERE tenant = ? AND principal = ? AND (site IS NULL OR action = 'operations.read'
          OR NOT EXISTS (SELECT 1 FROM sites s WHERE s.tenant = grants.tenant AND s.id = grants.site AND s.state = 'removed'))`,[a.tenant,a.principal]);return{tenant:a.tenant,principal:a.principal,expiresAt:a.expires_at,revokedAt:a.revoked_at,grants:d}}}}var pe=Object.freeze({any:"any",testChange:"test-change"}),U=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function dt(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new U("unavailable",{cause:new Error("Invalid statement")});return e}var Yt=new WeakSet;function c(e,...t){let n=e[0],i=[];t.forEach((d,p)=>{if(d!==null&&typeof d=="object"){if(!Yt.has(d))throw new Error("Invalid SQL value");n+=d.sql,i.push(...d.params)}else n+="?",i.push(d);n+=e[p+1]});let a=Object.freeze({sql:n,params:Object.freeze(i)});return Yt.add(a),a}var $=c`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,Fr=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function Ur(e){let t=dt(e).sql.replace(Fr," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new U("unavailable",{cause:new Error("This statement is not a read")});return e}function lt(e,t){return Object.freeze({work:e.work,read:async n=>e.read(Ur(n)),atomic:async n=>{if(t!==!0)throw new U("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var Kt=e=>lt(e,!1),Zt=e=>/constraint/i.test(e)?"unavailable":"unknown";var Z=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),Pr=5,Br=20,zr=60,Xr=5,Gr=15,Vt=36e5,Jr=10,Yr=5,Kr=2,Zr=Object.freeze(["site-add"]),Qt=Object.freeze({nothing_left:Object.freeze(["refused","failed"]),site_answers:Object.freeze(["completed"]),left_as_named:Object.freeze(["refused","failed","partial"])}),Vr=10,Qr=864e5,ei=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),dn=Object.values(S),ti=[S.operationsRead,S.siteRead,S.preflight,S.approve,S.siteAddApprove],ni=dn.filter(e=>!ti.includes(e)),ri=["completed","refused","failed","partial"],ii={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),hex32:e=>typeof e=="string"&&/^[a-f0-9]{32}$/.test(e),hex20:e=>typeof e=="string"&&/^[a-f0-9]{20}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:ei,action:e=>dn.includes(e),word:e=>typeof e=="string"&&/^[a-z][a-z0-9_.]{0,63}$/.test(e),writeAction:e=>ni.includes(e),outcome:e=>ri.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function T(e,t){for(let[n,i]of Object.entries(t))if(!ii[i](e?.[n]))throw new Error("Invalid store input: "+n)}function we(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return c`${$} + ${e}`}async function Ye(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function ft(e){return(await Ye(e)).slice(0,16).match(/.{4}/g).join("-")}var ln=e=>Ye(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor]));var ai=(e,t)=>Ye(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),si=Object.freeze({count:0,last:null,full:null});async function oi({count:e,last:t,full:n},i){return i.previous!==t?{reason:"previous"}:i.digest!==await ln(i)?{reason:"digest"}:{count:e+1,last:i.digest,full:await ai(n,i)}}var pt=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),un=e=>c([`(${e.map(t=>`'${t}'`).join(", ")})`]),Je=c`(SELECT event FROM audit WHERE event IN ${un(Object.keys(pt))} ORDER BY seq DESC LIMIT 1)`,en=c`COALESCE(${Je}, 'none') NOT IN ${un(Object.keys(pt).filter(e=>pt[e]))}`,tn=c`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,nn=e=>({optional:c`UPDATE tokens SET revoked_at = ${$} WHERE revoked_at IS NULL AND ${e}`}),ze=e=>c`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,J=()=>crypto.randomUUID(),B=(...e)=>e.reduce((t,n)=>c`${t} AND ${n}`),pn=c`(${De[0]}, ${De[1]})`,rn=e=>c`CASE ${e} WHEN ${S.siteAdd} THEN ${S.siteAddApprove}
  ELSE ${S.approve} END`,fe=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s
  WHERE s.tenant = ${e} AND s.id = ${t} AND s.state = ${n})`,ci=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s WHERE s.tenant = ${e} AND s.id = ${t}
  AND s.state = CASE ${n} WHEN ${S.siteAdd} THEN 'pending' ELSE 'active' END)`,Ie=ci(c`o.tenant`,c`o.site`,c`o.required_action`),an=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s WHERE s.tenant = ${e} AND s.id = ${t}
  AND s.state = 'pending' AND (s.add_id IS NULL OR s.add_id = ${n}))`,xe=({token:e,tenant:t,principal:n,site:i,action:a})=>c`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${$} AND g.action = ${a}
    AND CASE WHEN g.action IN ${pn} THEN g.site IS NULL ELSE g.site = ${i} END)`,sn=e=>c`(SELECT principal FROM tokens WHERE digest = ${e})`,ut=xe({token:c`o.requester_token`,tenant:c`o.tenant`,principal:c`o.principal`,site:c`o.site`,action:c`o.required_action`}),di=c`(${Ue[0]}, ${Ue[1]})`,on=c`o.required_action IN (${Se[0]}, ${Se[1]},
  ${Se[2]}, ${Se[3]}, ${Se[4]})`,li=c`CASE o.required_action WHEN ${S.siteAdd}
  THEN ${Ie}
    AND NOT EXISTS (SELECT 1 FROM operations r WHERE r.tenant = o.tenant AND r.state IN ('running', 'unknown')
      AND r.required_action = ${S.siteAdd})
    AND (SELECT count(*) FROM operations r WHERE r.state = 'running'
      AND r.required_action = ${S.siteAdd}) < ${Kr}
  ELSE ${Ie} END`,ui=c`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,Xe=c`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${di}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Ge=c`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${$}`,cn=c`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function fn(e,{storeId:t,generation:n}){let i=await Et(e,{storeId:t,generation:n}).writers.get();return i?.store_id===t&&i.generation===n}function pi(e,{storeId:t,generation:n,commands:i=[]}){if(T({storeId:t,generation:n},{storeId:"id",generation:"positive"}),!Array.isArray(i)||!i.every(o=>Zr.includes(o)))throw new Error("Invalid store input: commands");let a=Number(i.includes("site-add")),d=c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:p}=e,E=(o,s)=>p===pe.any||p===pe.testChange&&o===S.testChange&&s===ve,g=p===pe.any?c`(o.required_action <> ${S.siteAdd} OR ${a} = 1)`:p===pe.testChange?c`o.required_action = ${S.testChange} AND o.request = ${ve}`:c`1 = 0`,y=async o=>(await e.read(o)).rows,f=async o=>(await y(o))[0]??null;async function b({claimId:o,event:s,tenant:r=null,site:l=null,subject:u,actor:h},N,w,_){T({claimId:o},{claimId:"uuid"}),typeof h=="string"?(T({actor:h},{actor:"id"}),h="operator:"+h):h=h.kind+":"+h.name;let D=await ln({claim_id:o,event:s,tenant:r,site:l,subject:u,actor:h}),x=c`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${o})`,L=[c`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${o}, ${r}, ${l}, ${s}, ${u}, ${h}, ${$}, ${D},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${_} AND ${N}`,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${x}`];for(let ee of w(x,o)){if(ee.optional){L.push(ee.optional);continue}L.push(ee,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${x}`)}let M;try{M=await e.atomic(L)}catch(ee){if(!(ee instanceof U)||ee.kind!=="unavailable")return{kind:"unknown",claimId:o};try{return{kind:(await f(c`SELECT digest FROM audit WHERE claim_id = ${o}`))?.digest===D?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:o}}}let Q=Array.isArray(M)&&M.length===L.length?M[0]?.changes:null;return Q===1?{kind:"won",claimId:o}:Q===0?{kind:"refused"}:{kind:"unknown",claimId:o}}async function m(o,s,r,l=d){let u=await b(o,s,r,l);return u.kind==="stored"?{kind:"unknown",claimId:o.claimId}:u}let A={tenant:"id",site:"id"},k=(o,s,r,l)=>c`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${o} AND o.site = ${s} AND ${l})`,v={add({claimId:o,actor:s,tenant:r}){return T({actor:s,tenant:r},{actor:"id",tenant:"id"}),m({claimId:o,event:"tenant.add",tenant:r,subject:r,actor:s},c`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,l=>[c`INSERT INTO tenants (id) SELECT ${r} WHERE ${l}`])},list:()=>y(c`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id AND state <> 'removed') AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${$}) AS tokens
      FROM tenants t ORDER BY t.id`)},q=o=>c`EXISTS (SELECT 1 FROM tenants WHERE id = ${o})`,j={add({claimId:o,actor:s,tenant:r,principal:l}){return T({actor:s,tenant:r,principal:l},{actor:"id",tenant:"id",principal:"id"}),m({claimId:o,event:"principal.add",tenant:r,subject:l,actor:s},c`${q(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${l})`,u=>[c`INSERT INTO principals (tenant, id) SELECT ${r}, ${l} WHERE ${u}`])}},Y={add({claimId:o,actor:s,tenant:r,site:l}){return T({actor:s,tenant:r,site:l},{actor:"id",...A}),m({claimId:o,event:"site.add",tenant:r,site:l,subject:l,actor:s},c`${q(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${l})`,u=>[c`INSERT INTO sites (tenant, id) SELECT ${r}, ${l} WHERE ${u}`])},list:o=>y(c`SELECT tenant, id, state,
      (account_id IS NOT NULL AND worker_name IS NOT NULL AND worker_id IS NOT NULL) AS confirmed
      FROM sites WHERE tenant = ${o} ORDER BY id`),identity:(o,s)=>f(c`SELECT account_id, worker_name, worker_id, nonce FROM sites
      WHERE tenant = ${o} AND id = ${s}`)},K={issue({claimId:o,actor:s,tenant:r,principal:l,digest:u,ttl:h}){T({actor:s,tenant:r,principal:l,digest:u},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let N=we(h,Z.token);return m({claimId:o,event:"token.issue",tenant:r,subject:u,actor:s},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${l})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${u})`,w=>[c`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${u}, ${r}, ${l}, ${N} WHERE ${w}`])},revoke({claimId:o,actor:s,tenant:r,digest:l}){return T({actor:s,tenant:r,digest:l},{actor:"id",tenant:"id",digest:"digest"}),m({claimId:o,event:"token.revoke",tenant:r,subject:l,actor:s},c`EXISTS (SELECT 1 FROM tokens WHERE digest = ${l} AND tenant = ${r} AND revoked_at IS NULL)`,u=>[c`UPDATE tokens SET revoked_at = ${$} WHERE digest = ${l} AND ${u}`])},list:o=>y(c`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${o} ORDER BY t.principal, t.digest`)};function G({actor:o,tenant:s,principal:r,site:l,action:u},h="action"){return T({actor:o,tenant:s,principal:r,action:u},{actor:"id",tenant:"id",principal:"id",action:h}),l!==null&&T({site:l},{site:"id"}),{subject:JSON.stringify([r,l,u]),match:c`tenant = ${s} AND principal = ${r} AND site IS ${l} AND action = ${u}`}}let F={list:(o,s)=>y(c`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${o} AND site IS ${s} ORDER BY principal, action`),add(o){let{claimId:s,actor:r,tenant:l,principal:u,site:h,action:N}=o,{subject:w,match:_}=G(o);return m({claimId:s,event:"grant.add",tenant:l,site:h,subject:w,actor:r},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${l} AND id = ${u})
          AND (${h} IS NULL OR ${fe(l,h,"active")})
          AND ${+(h===null||!De.includes(N))} = 1
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${_})`,D=>[c`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${l}, ${u}, ${h}, ${N} WHERE ${D}`])},remove(o){let{claimId:s,actor:r,tenant:l,site:u}=o,{subject:h,match:N}=G(o,"word");return m({claimId:s,event:"grant.remove",tenant:l,site:u,subject:h,actor:r},c`EXISTS (SELECT 1 FROM grants WHERE ${N})`,w=>[c`DELETE FROM grants WHERE ${N} AND ${w}`])}},ne={get:(o,s)=>f(c`SELECT * FROM enrollments WHERE tenant = ${o} AND site = ${s}`),set({claimId:o,actor:s,tenant:r,site:l,adminOrigin:u,state:h,expectedRevision:N,resume:w=!1}){if(T({actor:s,tenant:r,site:l,adminOrigin:u,expectedRevision:N},{actor:"id",...A,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(h)||w&&h!=="active")throw new Error("Invalid store input: state");return m({claimId:o,event:"enrollment."+(w?"resumed":h),tenant:r,site:l,subject:u,actor:s},B(c`${fe(r,l,"active")}
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${l}), 0) = ${N}`,...w?[c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${l}
            AND state = 'suspended' AND admin_origin = ${u})`]:[]),_=>[c`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${l}, ${u}, 1, ${h} WHERE ${_}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},oe={get:(o,s)=>f(c`SELECT * FROM policies WHERE tenant = ${o} AND site = ${s}`),set({claimId:o,actor:s,tenant:r,site:l,selfConfirm:u,expectedRevision:h}){return T({actor:s,tenant:r,site:l,selfConfirm:u,expectedRevision:h},{actor:"id",...A,selfConfirm:"flag",expectedRevision:"count"}),m({claimId:o,event:"policy.set",tenant:r,site:l,subject:"self_confirm="+u,actor:s},c`${fe(r,l,"active")}
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${l}), 0) = ${h}`,N=>[c`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${l}, 1, ${Number(u)} WHERE ${N}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},ce=(o,s,r,l)=>({optional:c`DELETE FROM sites
    WHERE tenant = ${o} AND id = ${s} AND state = 'pending' AND ${l}
      AND EXISTS (SELECT 1 FROM operations o WHERE o.id = ${r}
        AND o.required_action = ${S.siteAdd} AND o.run_claim IS NULL)`}),de=({claimId:o,actor:s,tenant:r,site:l,operationId:u})=>m({claimId:o,event:"operation.expire",tenant:r,site:l,subject:u,actor:s},k(r,l,u,c`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${$})`),h=>[c`UPDATE operations SET state = 'expired', updated = ${$} WHERE id = ${u} AND ${h}`,ce(r,l,u,h)]);async function P(o,s){try{let r=await f(c`SELECT id FROM operations WHERE tenant = ${o} AND site = ${s}
        AND state = 'queued' AND required_action = ${S.siteAdd} AND expires_at <= ${$}`);r&&await de({claimId:J(),actor:{kind:"service",name:"site-add"},tenant:o,site:s,operationId:r.id})}catch{}}let I={get:(o,s,r)=>f(c`SELECT * FROM operations WHERE tenant = ${o} AND site = ${s} AND id = ${r}`),async historyPage(o,s,r){let l=Xt(o,s,r);return l.page(await y(l))},async submit({claimId:o,tenant:s,site:r,key:l,request:u,action:h,requesterDigest:N,ttl:w,changeId:_=null,enrollmentRevision:D=null,policyRevision:x=null}){T({tenant:s,site:r,key:l,request:u,action:h,requesterDigest:N},{...A,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let L=Ue.includes(h);if(Pt(u)!==(L?null:h))throw new Error("Invalid store input: action");if(L)T({changeId:_,enrollmentRevision:D,policyRevision:x},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(_!==null||D!==null||x!==null)throw new Error("Invalid store input: changeId");let M=h===S.siteAdd;if(M&&u!==Ut(r))throw new Error("Invalid store input: request");let Q=we(w,Z.operation);if(!E(h,u))return{kind:"unsupported"};let ee=await Ye(JSON.stringify([r,u])),te=sn(N),jt=xe({token:N,tenant:s,principal:te,site:r,action:h}),$e=[jt,c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND principal = ${te} AND key = ${l})`];M?$e.push(c`${a} = 1`,c`NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${s} AND id = ${r})`):$e.push(fe(s,r,"active")),L&&$e.push(c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND site = ${r} AND change_id = ${_})`,c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${s} AND site = ${r}
            AND state = 'active' AND revision = ${D})`,c`EXISTS (SELECT 1 FROM policies WHERE tenant = ${s} AND site = ${r} AND revision = ${x})`);let qt=c`tenant = ${s} AND state = 'queued' AND expires_at > ${$}`,je=c`tenant = ${s} AND created > ${$} - ${Vt}`,st=c`principal = ${te}`,Ft=c`expires_at - ${$}`,qe=c`created + ${Vt} - ${$}`,ot=[[qt,Ft,Br],[je,qe,zr],[B(qt,st),Ft,Xr],[B(je,st),qe,Gr]];if(M){let H=c`required_action = ${S.siteAdd}`;ot.push([B(je,H),qe,Jr],[B(je,st,H),qe,Yr])}let Hr=B(...ot.map(([H,,Ne])=>c`(SELECT count(*) FROM operations WHERE ${H}) < ${Ne}`)),Wr=ot.map(([H,Ne,Fe])=>c`coalesce((SELECT ${Ne} FROM operations WHERE ${H} ORDER BY 1 DESC LIMIT 1 OFFSET ${Fe-1}), 0)`).reduce((H,Ne)=>c`${H}, ${Ne}`);await I.completeLeftTest({tenant:s,site:r}),M&&await P(s,r);let be=await b({claimId:o,event:"operation.submit",tenant:s,site:r,subject:o,actor:{kind:"token",name:N}},B(...$e,Hr),H=>[...M?[c`INSERT INTO sites (tenant, id, state, add_id) SELECT ${s}, ${r}, 'pending', ${o} WHERE ${H}`]:[],c`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${o}, ${s}, ${te}, ${r}, ${l}, ${ee}, 'queued', ${$}, ${$},
          ${u}, ${h}, ${N}, ${Q}, ${_}, ${D}, ${x}
        WHERE ${H}`],d);if(!["refused","stored"].includes(be.kind))return be;let ct=be.kind==="stored"?{kind:"unknown",claimId:o}:be;try{let H=await f(c`SELECT * FROM operations WHERE tenant = ${s} AND principal = ${te}
          AND key = ${l} AND ${jt}`);if(!H){let Fe=be.kind==="refused"&&await f(c`SELECT max(${Wr}) AS wait WHERE ${B(...$e)}`);return Fe?.wait>0?{kind:"limited",retryAfter:Fe.wait}:ct}return H.digest===ee&&H.required_action===h&&H.requester_token===N&&H.change_id===_?{kind:"existing",operation:H}:{kind:"conflict"}}catch{return ct===be?{kind:"unavailable"}:ct}},cancel({claimId:o,tenant:s,site:r,operationId:l,requesterDigest:u}){T({tenant:s,site:r,operationId:l,requesterDigest:u},{...A,operationId:"uuid",requesterDigest:"digest"});let h=xe({token:u,tenant:s,principal:c`o.principal`,site:r,action:c`o.required_action`});return m({claimId:o,event:"operation.cancel",tenant:s,site:r,subject:l,actor:{kind:"token",name:u}},k(s,r,l,c`o.state = 'queued' AND ${h}`),N=>[c`UPDATE operations SET state = 'cancelled', updated = ${$} WHERE id = ${l} AND ${N}`,ce(s,r,l,N)])},expire({claimId:o,actor:s,tenant:r,site:l,operationId:u}){return T({actor:s,tenant:r,site:l,operationId:u},{actor:"id",...A,operationId:"uuid"}),de({claimId:o,actor:s,tenant:r,site:l,operationId:u})},claim({claimId:o,tenant:s,site:r,operationId:l,approvalId:u,configRevision:h}){T({tenant:s,site:r,operationId:l,approvalId:u,configRevision:h},{...A,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let N=xe({token:c`a.approver_token`,tenant:c`a.tenant`,principal:c`a.approver`,site:c`a.site`,action:rn(c`a.action`)});return m({claimId:o,event:"operation.claim",tenant:s,site:r,subject:l,actor:{kind:"approval",name:u}},k(s,r,l,B(g,on,Ge,ut,Xe,cn,li,c`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${u} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${$}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${h}
          AND ${N})`)),w=>[c`UPDATE approvals SET consumed_at = ${$}, consumed_claim = ${o}
          WHERE id = ${u} AND consumed_at IS NULL AND ${w}`,c`UPDATE operations SET state = 'running', run_claim = ${o}, updated = ${$}
          WHERE id = ${l} AND state = 'queued' AND ${w}`])},finish({claimId:o,actor:s,tenant:r,site:l,operationId:u,runClaimId:h,state:N,result:w,identity:_}){T({actor:s,tenant:r,site:l,operationId:u,runClaimId:h},{actor:"id",...A,operationId:"uuid",runClaimId:"uuid"}),N!=="unknown"&&T({state:N},{state:"outcome"});let D=w!==null&&typeof w=="object"&&"steps"in w&&!("code"in w),x=D?Gt(l,N,w):Oe(w);if(D&&!x)throw new Error("Invalid store input: result");if(D&&N!=="unknown"&&x.steps.length===0!=(N==="refused"||N==="failed"))throw new Error("Invalid store input: result");if(_!==void 0){if(!D||N!=="completed")throw new Error("Invalid store input: identity");T(_,{accountId:"hex32",workerId:"hex32",nonce:"hex20"})}let L=D?c`o.required_action = ${S.siteAdd}`:w===null&&N==="unknown"?c`1 = 1`:c`o.required_action <> ${S.siteAdd}`;return m({claimId:o,event:"operation."+N,tenant:r,site:l,subject:u,actor:s},k(r,l,u,c`o.state = 'running' AND o.run_claim = ${h} AND ${L}
          AND ${D&&N==="completed"?an(r,l,u):c`1 = 1`}`),M=>[c`UPDATE operations SET state = ${N}, result = ${JSON.stringify(x)}, updated = ${$}
          WHERE id = ${u} AND state = 'running' AND ${M}`,...D&&N==="completed"?[c`UPDATE sites SET state = 'active'
            WHERE tenant = ${r} AND id = ${l} AND state = 'pending'
              AND (add_id IS NULL OR add_id = ${u}) AND ${M}`]:[],..._===void 0?[]:[{optional:c`UPDATE sites SET account_id = ${_.accountId},
              worker_name = ${l}, worker_id = ${_.workerId}, nonce = ${_.nonce}
            WHERE tenant = ${r} AND id = ${l} AND state = 'active' AND account_id IS NULL
              AND (add_id IS NULL OR add_id = ${u}) AND ${M}
              AND NOT EXISTS (SELECT 1 FROM sites x WHERE x.account_id = ${_.accountId} AND x.state <> 'removed'
                AND (x.worker_id = ${_.workerId} OR x.worker_name = ${l}))`}]])},completeTest({claimId:o,tenant:s,site:r,operationId:l,runClaimId:u}){return T({tenant:s,site:r,operationId:l,runClaimId:u},{...A,operationId:"uuid",runClaimId:"uuid"}),m({claimId:o,event:"operation.completed",tenant:s,site:r,subject:l,actor:{kind:"service",name:"test-change"}},k(s,r,l,c`o.state = 'running' AND o.run_claim = ${u}
        AND o.required_action = ${S.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),h=>[c`UPDATE operations SET state = 'completed', result = ${JSON.stringify(Oe({code:0,ok:!0}))},
        updated = ${$} WHERE id = ${l} AND state = 'running' AND ${h}`])},async completeLeftTest({tenant:o,site:s}){T({tenant:o,site:s},A);try{let r=await f(c`SELECT id, run_claim FROM operations WHERE tenant = ${o} AND site = ${s}
          AND state = 'running' AND required_action = ${S.testChange}`);return r?await I.completeTest({claimId:J(),tenant:o,site:s,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:o,actor:s,tenant:r,site:l,operationId:u}){return T({actor:s,tenant:r,site:l,operationId:u},{actor:"id",...A,operationId:"uuid"}),m({claimId:o,event:"operation.recover",tenant:r,site:l,subject:u,actor:s},k(r,l,u,c`o.state = 'running'`),h=>[c`UPDATE operations SET state = 'unknown', updated = ${$}
          WHERE id = ${u} AND state = 'running' AND ${h}`])},async recoverAdds({actor:o}){T({actor:o},{actor:"id"});let s;try{s=await y(c`SELECT tenant, site, id FROM operations WHERE state = 'running'
          AND required_action = ${S.siteAdd} ORDER BY created, id`)}catch{return{kind:"unavailable"}}let r=[],l=[];for(let{tenant:u,site:h,id:N}of s){let{kind:w}=await I.recover({claimId:J(),actor:o,tenant:u,site:h,operationId:N});(w==="won"?r:l).push(N)}return{kind:"done",recovered:r,left:l}},settle({claimId:o,actor:s,tenant:r,site:l,operationId:u,state:h,evidence:N=null}){if(T({actor:s,tenant:r,site:l,operationId:u,state:h},{actor:"id",...A,operationId:"uuid",state:"outcome"}),N===null)return m({claimId:o,event:"operation.settle",tenant:r,site:l,subject:u,actor:s},k(r,l,u,c`o.state = 'unknown' AND o.required_action IS NOT ${S.siteAdd}`),D=>[c`UPDATE operations SET state = ${h}, updated = ${$}
            WHERE id = ${u} AND state = 'unknown' AND ${D}`]);if(!Object.hasOwn(Qt,N)||!Qt[N].includes(h))throw new Error("Invalid store input: evidence");let w=c`NOT EXISTS (SELECT 1 FROM audit e WHERE e.subject = o.id
        AND e.event IN ('operation.settle.refused.nothing_left', 'operation.settle.failed.nothing_left'))`,_=an(r,l,u);return m({claimId:o,event:"operation.settle."+h+"."+N,tenant:r,site:l,subject:u,actor:s},k(r,l,u,B(c`o.required_action = ${S.siteAdd}
        AND o.state IN ('unknown', 'refused', 'failed', 'partial')`,N==="left_as_named"?c`(o.state = 'unknown' OR ${_})`:_,w)),D=>[c`UPDATE operations SET state = ${h}, updated = ${$},
          result = CASE WHEN result IS NULL OR result = 'null' THEN result ELSE json_set(result, '$.state', ${h}) END
          WHERE id = ${u} AND ${D}`,...N==="nothing_left"?[c`DELETE FROM sites
          WHERE tenant = ${r} AND id = ${l} AND state = 'pending'
            AND (add_id IS NULL OR add_id = ${u}) AND ${D}`]:[],...N==="site_answers"?[c`UPDATE sites SET state = 'active'
          WHERE tenant = ${r} AND id = ${l} AND state = 'pending'
            AND (add_id IS NULL OR add_id = ${u}) AND ${D}`]:[]])},handOver({claimId:o,actor:s,tenant:r,site:l,operationId:u}){return T({actor:s,tenant:r,site:l,operationId:u},{actor:"id",...A,operationId:"uuid"}),m({claimId:o,event:"operation.handover",tenant:r,site:l,subject:u,actor:s},k(r,l,u,c`o.required_action = ${S.siteAdd}
          AND o.state IN ('completed', 'refused', 'failed')`),()=>[])},async getAdd({tenant:o,operationId:s,callerDigest:r}){return T({tenant:o,operationId:s,callerDigest:r},{tenant:"id",operationId:"uuid",callerDigest:"digest"}),f(c`SELECT o.id, o.tenant, o.site, o.state, o.digest, o.request, o.result, o.created, o.updated, o.expires_at
        FROM operations o WHERE o.id = ${s} AND o.tenant = ${o} AND o.required_action = ${S.siteAdd}
          AND EXISTS (SELECT 1 FROM tokens t WHERE t.digest = ${r} AND t.tenant = o.tenant
            AND t.revoked_at IS NULL AND t.expires_at > ${$}
            AND (t.principal = o.principal OR EXISTS (SELECT 1 FROM grants g WHERE g.tenant = t.tenant
              AND g.principal = t.principal AND g.site IS NULL AND g.action IN ${pn})))`)}},re={issue({claimId:o,tenant:s,site:r,operationId:l,approverDigest:u,configRevision:h,ttl:N,digest:w=null}){T({tenant:s,site:r,operationId:l,approverDigest:u,configRevision:h},{...A,operationId:"uuid",approverDigest:"digest",configRevision:"id"}),w!==null&&T({digest:w},{digest:"digest"});let _=we(N,Z.approval),D=sn(u);return m({claimId:o,event:"approval.issue",tenant:s,site:r,subject:l,actor:{kind:"token",name:u}},k(s,r,l,B(g,Ge,on,ut,Xe,Ie,xe({token:u,tenant:s,principal:D,site:r,action:rn(c`o.required_action`)}),c`${D} <> o.principal`,c`(o.digest = ${w} OR (${w} IS NULL AND o.required_action <> ${S.siteAdd}))`)),x=>[c`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${o}, ${D}, o.principal, o.tenant, o.site, o.id, ${_},
            o.digest, ${h}, o.required_action, o.requester_token, ${u}
          FROM operations o WHERE o.id = ${l} AND ${x}`])}},O=(o,s,r)=>c`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${o} AND e.site = ${s} AND e.state = 'active' AND e.revision = ${r}
      AND ${fe(o,s,"active")})`,ae=(o,s,r)=>c`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${o} AND l.site = ${s} AND l.used_claim IS NULL
      AND l.expires_at > ${$} AND ${O(o,s,c`l.enrollment_revision`)})`,Lt=(o,s,r)=>c`UPDATE challenges SET used_claim = ${s}
    WHERE digest = ${o} AND used_claim IS NULL AND ${r}`;function Ct(o,s){let{claimId:r,tenant:l,site:u,operationId:h,challengeDigest:N,credentialId:w,signCount:_,backupState:D}=s;T({tenant:l,site:u,operationId:h,challengeDigest:N,credentialId:w,signCount:_,backupState:D},{...A,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let x=o==="confirm",L=c`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${w} AND k.enabled = 1
      AND (${_} > k.sign_count OR (${_} = 0 AND k.sign_count = 0)))`,M=c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${N}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${o} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${$})`,Q=[Ge,Xe,L,M],ee=c`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${w} AND g.action = o.required_action)`;return x&&Q.push(g,ui,ee,ut,cn,Ie),m({claimId:r,event:"operation."+o,tenant:l,site:u,subject:h,actor:{kind:"passkey",name:w}},k(l,u,h,B(...Q)),te=>[Lt(N,r,te),c`UPDATE passkeys SET sign_count = ${_}, backup_state = ${Number(D)}
        WHERE tenant = ${l} AND site = ${u} AND credential_id = ${w} AND ${te}`,x?c`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${$}
          WHERE id = ${h} AND state = 'queued' AND ${te}`:c`UPDATE operations SET state = 'refused', updated = ${$}
          WHERE id = ${h} AND state = 'queued' AND ${te}`])}let Mt=o=>c`${o} AND used_claim IS NULL AND expires_at > ${$}`,at=o=>c`(SELECT count(*) FROM challenges WHERE ${Mt(o)}) < ${Pr}`,Ht=o=>({optional:c`DELETE FROM challenges WHERE ${o} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${$} ORDER BY expires_at LIMIT ${Vr})`}),Or={issue({claimId:o,actor:s,tenant:r,site:l,purpose:u,digest:h,ttl:N,operationId:w=null,linkDigest:_=null}){T({actor:s,tenant:r,site:l,digest:h},{actor:"id",...A,digest:"digest"});let D=we(N,Z.challenge),x={claimId:o,event:"challenge."+u,tenant:r,site:l,subject:h,actor:{kind:"page",name:s}};if(u==="register"&&w===null)return T({linkDigest:_},{linkDigest:"digest"}),m(x,c`${ae(r,l,_)} AND ${at(c`link_digest = ${_}`)}`,L=>[Ht(L),c`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${h}, l.tenant, l.site, ${u}, l.digest, l.enrollment_revision, ${D}
            FROM registration_links l WHERE l.digest = ${_} AND ${L}`]);if(!["confirm","refuse"].includes(u)||_!==null)throw new Error("Invalid store input: purpose");return T({operationId:w},{operationId:"uuid"}),m(x,k(r,l,w,B(Ge,Xe,c`o.enrollment_revision IS NOT NULL`,at(c`operation_id = ${w}`),u==="confirm"?Ie:c`1 = 1`)),L=>[Ht(L),c`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${h}, o.tenant, o.site, ${u}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${D}
          FROM operations o WHERE o.id = ${w} AND ${L}`])},async retryAfter(o,s,{operationId:r=null,linkDigest:l=null}){if(T({tenant:o,site:s},A),r===null==(l===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?T({linkDigest:l},{linkDigest:"digest"}):T({operationId:r},{operationId:"uuid"});let u=r===null?c`link_digest = ${l}`:c`operation_id = ${r}`;return(await f(c`SELECT min(expires_at) - ${$} AS wait FROM challenges
        WHERE tenant = ${o} AND site = ${s} AND ${Mt(u)} AND NOT ${at(u)}`)).wait},async startedWith({tenant:o,site:s,operationId:r,challengeDigest:l,credentialId:u}){return T({tenant:o,site:s,operationId:r,challengeDigest:l,credentialId:u},{...A,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await f(c`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${o} AND o.site = ${s}
          AND c.digest = ${l}
          AND a.actor = ${"passkey:"+u}`)!=null},confirm:o=>Ct("confirm",o),refuse:o=>Ct("refuse",o)},Wt=(o,s,r,l)=>c`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${o} AND r.site = ${s} AND r.state = 'pending' AND ${l})`,xr={get:(o,s,r)=>f(c`SELECT * FROM passkeys WHERE tenant = ${o}
      AND site = ${s} AND credential_id = ${r}`),list:(o,s)=>y(c`SELECT * FROM passkeys WHERE tenant = ${o} AND site = ${s} ORDER BY created, credential_id`),pending:(o,s)=>y(c`SELECT * FROM pending_registrations WHERE tenant = ${o} AND site = ${s}
      AND state = 'pending' AND expires_at > ${$} ORDER BY expires_at, id`),issueLink({claimId:o,actor:s,tenant:r,site:l,principal:u,digest:h,ttl:N}){T({actor:s,tenant:r,site:l,principal:u,digest:h},{actor:"id",...A,principal:"id",digest:"digest"});let w=we(N,Z.link);return m({claimId:o,event:"passkey.link",tenant:r,site:l,subject:h,actor:s},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${u})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${l} AND state = 'active')
          AND ${fe(r,l,"active")}`,_=>[c`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${h}, e.tenant, e.site, ${u}, e.revision, ${w}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${l} AND ${_}`])},async register({claimId:o,tenant:s,site:r,linkDigest:l,challengeDigest:u,credentialId:h,publicKey:N,signCount:w,backupEligible:_,backupState:D,ttl:x}){T({tenant:s,site:r,linkDigest:l,challengeDigest:u,credentialId:h,publicKey:N,signCount:w,backupEligible:_,backupState:D},{...A,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let L=we(x,Z.registration),M=await ft(N);return m({claimId:o,event:"passkey.register",tenant:s,site:r,subject:o,actor:{kind:"link",name:l}},B(ae(s,r,l),c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${u}
        AND c.purpose = 'register' AND c.link_digest = ${l} AND c.tenant = ${s} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${$})`),Q=>[Lt(u,o,Q),c`UPDATE registration_links SET used_claim = ${o}
          WHERE digest = ${l} AND used_claim IS NULL AND ${Q}`,c`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${o}, l.digest, l.tenant, l.site, l.principal, ${h}, ${N}, ${M},
            ${w}, ${Number(_)}, ${Number(D)}, l.enrollment_revision, ${L}, 'pending'
          FROM registration_links l WHERE l.digest = ${l} AND ${Q}`])},accept({claimId:o,actor:s,tenant:r,site:l,pendingId:u,code:h}){return T({actor:s,tenant:r,site:l,pendingId:u,code:h},{actor:"id",...A,pendingId:"uuid",code:"id"}),m({claimId:o,event:"passkey.accept",tenant:r,site:l,subject:u,actor:s},Wt(r,l,u,c`r.short_code = ${h} AND r.expires_at > ${$}
          AND ${O(r,l,c`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),N=>[c`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${u} AND state = 'pending' AND ${N}`,c`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${$}
            FROM pending_registrations r WHERE r.id = ${u} AND ${N}`])},refuse({claimId:o,actor:s,tenant:r,site:l,pendingId:u}){return T({actor:s,tenant:r,site:l,pendingId:u},{actor:"id",...A,pendingId:"uuid"}),m({claimId:o,event:"passkey.refuse",tenant:r,site:l,subject:u,actor:s},Wt(r,l,u,c`1 = 1`),h=>[c`UPDATE pending_registrations SET state = 'refused' WHERE id = ${u} AND ${h}`])},disable({claimId:o,actor:s,tenant:r,site:l,credentialId:u}){T({actor:s,tenant:r,site:l,credentialId:u},{actor:"id",...A,credentialId:"blob"});let h=c`tenant = ${r} AND site = ${l} AND credential_id = ${u}`;return m({claimId:o,event:"passkey.disable",tenant:r,site:l,subject:u,actor:s},c`EXISTS (SELECT 1 FROM passkeys WHERE ${h} AND (enabled = 1 OR NOT EXISTS (SELECT 1 FROM audit d
          WHERE d.event = 'passkey.disable' AND d.tenant = ${r} AND d.site = ${l} AND d.subject = ${u})))`,N=>[c`UPDATE passkeys SET enabled = 0 WHERE ${h} AND ${N}`])},enable({claimId:o,actor:s,tenant:r,site:l,credentialId:u,host:h}){T({actor:s,tenant:r,site:l,credentialId:u,host:h},{actor:"id",...A,credentialId:"blob",host:"host"});let N=c`k.tenant = ${r} AND k.site = ${l} AND k.credential_id = ${u}`,w=c`json_extract(r.subject, '$[2]')`;return m({claimId:o,event:"passkey.enable",tenant:r,site:l,subject:u,actor:s},c`EXISTS (SELECT 1 FROM passkeys k WHERE ${N} AND k.enabled = 0 AND ${fe(r,l,"active")}
          AND (SELECT ${w} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${h}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${w} <> ${h}
            AND r.at > k.created - ${Qr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,_=>[c`UPDATE passkeys AS k SET enabled = 1 WHERE ${N} AND ${_}`])}},He=o=>c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${o})`,Re=(o,s)=>c`UPDATE writer_authority SET generation = ${n+1}, phase = ${o}
    WHERE singleton = 1 AND ${s}`,We=(o,s)=>{if(T({other:o,snapshot:s},{other:"id",snapshot:"digest"}),o===t)throw new Error("Invalid store input: other");return JSON.stringify([o,s])},Ir={get:()=>f(c`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:o,actor:s}){return T({actor:s},{actor:"id"}),m({claimId:o,event:"writer.initialize",subject:t+"/1",actor:s},c`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[c`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],c`1 = 1`)},advance({claimId:o,actor:s,phase:r,idle:l=!1}){if(T({actor:s,idle:l},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return m({claimId:o,event:"writer."+r,subject:t+"/"+(n+1),actor:s},c`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${en} AND (${+!l} = 1 OR ${tn})`,u=>[Re(r,u)],c`1 = 1`)}},Lr={retire({claimId:o,actor:s,destination:r,snapshot:l,last:u}){return T({actor:s,last:u},{actor:"id",last:"digest"}),m({claimId:o,event:"writer.moved",subject:We(r,l),actor:s},c`${en} AND ${tn} AND ${ze(u)}`,h=>[Re("paused",h),nn(h)],He("paused"))},open({claimId:o,actor:s,source:r,snapshot:l,last:u}){return T({actor:s,last:u},{actor:"id",last:"digest"}),m({claimId:o,event:"writer.open",subject:We(r,l),actor:s},c`${Je} = 'store.restore' AND ${ze(u)}`,h=>[Re("active",h)],He("paused"))},abandon({claimId:o,actor:s,source:r,snapshot:l,last:u,phase:h}){return T({actor:s,last:u},{actor:"id",last:"digest"}),m({claimId:o,event:"writer.abandoned",subject:We(r,l),actor:s},c`${Je} IN ('store.restore', 'writer.open') AND ${ze(u)}`,N=>[Re("paused",N),nn(N)],He(h))},reclaim({claimId:o,actor:s,destination:r,snapshot:l,last:u}){return T({actor:s,last:u},{actor:"id",last:"digest"}),m({claimId:o,event:"writer.reclaimed",subject:We(r,l),actor:s},c`${Je} = 'writer.moved' AND ${ze(u)}`,h=>[Re("active",h)],He("paused"))}};async function Cr(o){T({claimId:o},{claimId:"uuid"});try{let s=await f(c`SELECT event, subject FROM audit WHERE claim_id = ${o}`);return s?{kind:"won",claimId:o,event:s.event,subject:s.subject}:{kind:"unknown",claimId:o}}catch{return{kind:"unknown",claimId:o}}}let Mr={list:o=>y(c`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${o} ORDER BY a.seq`),async verify({pageSize:o=500,count:s=null}={}){T({pageSize:o},{pageSize:"positive"}),s!==null&&T({count:s},{count:"positive"});let r=si,l=0;for(;;){let u=s===null?o:Math.min(o,s-r.count),h=await y(c`SELECT * FROM audit WHERE seq > ${l} ORDER BY seq LIMIT ${u}`);for(let N of h){let w=await oi(r,N);if(w.reason)return{ok:!1,seq:N.seq,claimId:N.claim_id,reason:w.reason};r=w,l=N.seq}if(r.count===s)return{ok:!0,...r};if(h.length<u)return s!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:Lr,store:{auth:Jt((o,s)=>y({sql:o,params:s})," AND expires_at > "+$.sql),tenants:v,principals:j,sites:Y,tokens:K,grants:F,enrollments:ne,policies:oe,operations:I,approvals:re,challenges:Or,passkeys:xr,writers:Ir,audit:Mr,resolve:Cr}}}var Et=(e,t)=>pi(e,t).store;var Le=Object.freeze([ve]),ie=1024,fi=36e5,V=(e,t)=>[e,{error:{kind:t}}];async function Te(e){let t=e.body?.getReader(),n=new Uint8Array(ie),i=0;for(;t;){let{done:a,value:d}=await t.read();if(a)break;if(i+d.length>ie)return t.cancel().catch(()=>{}),null;n.set(d,i),i+=d.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,i))}async function En(e,t){if(new URL(e.url).search)return V(400,"invalid_query");let n;try{n=await Te(e)}catch{return V(400,"invalid_request")}return n===null?V(413,"too_large"):t.includes(n)?null:V(400,"invalid_request")}async function Ei(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),i=>i.toString(16).padStart(2,"0")).join("")}async function hn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var ht=(e,t)=>e?.required_action===S.testChange&&e.principal===t.principal;async function mn(e,{tenant:t,site:n,caller:i,request:a}){if(a.headers.get("content-type")!=="application/json")return V(415,"unsupported_media_type");let d=await En(a,Le);if(d)return d;let p=a.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(p))return V(400,"invalid_idempotency_key");let E=await e.enrollments.get(t,n),g=await e.policies.get(t,n),y=await hn(e,e.operations.submit({claimId:J(),tenant:t,site:n,key:p,request:Le[0],action:S.testChange,requesterDigest:i.digest,ttl:fi,changeId:await Ei(i.principal,p),enrollmentRevision:E?.revision??1,policyRevision:g?.revision??1}));if(y.kind==="won")return[201,{operationId:y.claimId,state:"queued"}];if(y.kind==="existing")return[200,{operationId:y.operation.id,state:y.operation.state}];if(y.kind==="limited")return[...V(429,"limited"),{"retry-after":String(Math.ceil(y.retryAfter/1e3))}];let f={conflict:409,refused:409,unsupported:409}[y.kind];return f?V(f,y.kind):V(503,"store_unavailable")}async function gn(e,{tenant:t,site:n,id:i,caller:a,request:d}){let p=await En(d,[""]);if(p)return p;let E=await e.operations.get(t,n,i);if(!ht(E,a))return V(404,"not_found");let g=[200,{operationId:i,state:"cancelled"}];if(E.state==="cancelled")return g;let{kind:y}=await hn(e,e.operations.cancel({claimId:J(),tenant:t,site:n,operationId:i,requesterDigest:a.digest}));return y==="won"?g:y==="refused"?V(409,"refused"):V(503,"store_unavailable")}var hi=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,mi={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},gt=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function wn(e){let t=hi.exec(new URL(e.url).pathname);if(!(!t||e.method!==mi[t[2]]))return{tenant:t[1],name:t[2]}}var yn=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],mt=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],z=(e,t)=>[e,{error:{kind:t}}],Tn=(e,t)=>{let n=e.filter(i=>i.action===t);return{tenantWide:n.some(i=>i.site===null),sites:[...new Set(n.map(i=>i.site).filter(i=>i!==null))].sort()}};function gi(e,t,{auth:n,siteStatus:i,writeStore:a,preflight:d,siteAdd:p,versions:E}){let g={[S.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!i,"site"]],[S.preflight]:[["site.add.preflight",!!d?.available(t),"tenant"]],[S.operationsRead]:[["operations.read",!0,"site"]],[S.testChange]:[["operations.test_change",!!a,"site"]],[S.siteAdd]:[["site.add",!!p?.available(t),"tenant"]],[S.siteAddApprove]:[["site.add.approve",!!p?.available(t),"tenant"]]},y=[];for(let f of[...new Set(e.map(b=>b.action))].sort()){let b=Tn(e,f);for(let[m,A,k]of g[f]??[[f,!1]]){let v=A?k==="tenant"&&!b.tenantWide?"tenant_grant_needed":k==="site"&&!b.sites.length?"site_grant_needed":void 0:"not_served";y.push({capability:m,action:f,...b,support:v?"unavailable":"available",...v&&{reason:v}})}}return{capabilities:y,...E&&{versions:E}}}async function yi(e,t,n){if(new URL(e.url).search)return z(400,"invalid_query");if(!n?.available(t))return z(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return z(415,"unsupported_media_type");let i,a;try{i=await Te(e)}catch{return z(400,"invalid_input")}if(i===null)return[413,{error:{kind:"too_large",limit:ie}}];if(!gt.test(i))return z(400,"invalid_input");try{a=JSON.parse(i)}catch{return z(400,"invalid_input")}let d=await n.run(t,{name:a.name},{signal:e.signal});return d.kind==="preflight"?[200,{kind:"preflight",...d.result}]:d.kind==="invalid_input"?z(400,"invalid_input"):d.kind==="limited"?z(429,"limited"):z(503,d.kind==="busy"?"busy":"unavailable")}async function kn(e,t,n){let{auth:i,preflight:a,ready:d}=n,{tenant:p,name:E}=e;try{await d()}catch{return z(503,"store_unavailable")}if(E==="preflights/site-add"){let f=await ue(i,yn(t),{tenant:p,site:null,action:S.preflight});if(!f.allowed)return mt(f);try{return await yi(t,p,a)}catch{return z(503,"unavailable")}}let g=await Pe(i,yn(t),p);if(!g.allowed)return mt(g);let y=Tn(g.grants,S.siteRead);if(E==="sites"&&!y.tenantWide&&!y.sites.length)return mt({kind:"forbidden"});if(new URL(t.url).search||t.body)return z(400,"invalid_query");if(E==="capabilities")return[200,gi(g.grants,p,n)];if(typeof i.sites!="function")return z(501,"capability_unavailable");try{return[200,{sites:(await i.sites(p)).filter(({id:b})=>y.tenantWide||y.sites.includes(b)).map(({id:b,state:m})=>({siteId:b,state:m}))}]}catch{return z(503,"store_unavailable")}}var Ee={type:"string"},An=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),bn=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),Nn={403:{description:"Refused"},503:{description:"Store unavailable"}},Sn={name:"tenant",in:"path",required:!0,schema:Ee};function _n(e){let t="/api/v1/tenants/{tenant}/",n={type:"object",additionalProperties:!1,required:["cli"],properties:{cli:Ee,nodejs:Ee},description:"The pinned CLI version and the Node version. Only a host that runs the CLI gives them"},i=(d,p)=>({get:{operationId:d,parameters:[Sn],security:[{bearer:[]}],responses:{200:bn("Success",p),400:{description:"Unexpected query or request body"},...Nn}}}),a={[t+"capabilities"]:i("listCapabilities",{type:"object",additionalProperties:!1,required:["capabilities"],properties:{versions:n,capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:Ee,action:Ee,tenantWide:{type:"boolean"},sites:{type:"array",items:Ee},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}}}),[t+"sites"]:i("listSites",An({sites:{type:"array",items:An({siteId:Ee,state:{enum:["pending","active"],description:"pending: an add holds this name, and the site is not ready"}})}}))};return e&&(a[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[Sn],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:bn("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...Nn,413:{description:"Body above "+ie+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),a}var Ai=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/site-adds(?:\/([a-zA-Z0-9_-]+)(?:\/(approve|cancel))?)?$/,bi=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,Ni=/^\s*\{\s*"digest"\s*:\s*"[0-9a-f]{64}"\s*\}\s*$/,xn=/^[A-Za-z0-9_-]{1,128}$/,Nt="from_operator";function In(e){let t=Ai.exec(new URL(e.url).pathname);if(!t)return;let[,n,i,a]=t,d=i===void 0?"submit":a??"lookup";return e.method===(d==="lookup"?"GET":"POST")?{tenant:n,id:i,name:d}:void 0}var Si=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],W=(e,t)=>[e,{error:{kind:t}}],St=()=>W(503,"store_unavailable"),_e=()=>W(404,"not_found");async function wi(e,t,n){let{tenant:i,name:a}=e,d=Si(t);if(a==="submit"||a==="approve"){let E=a==="submit"?S.siteAdd:S.siteAddApprove,g=await ue(n,d,{tenant:i,site:null,action:E});return g.allowed?{digest:g.digest,holds:!0}:g.kind==="store_unavailable"?{reply:St()}:{reply:a==="submit"?W(403,"forbidden"):_e()}}let p=await Pe(n,d,i);return p.allowed?{digest:p.digest,holds:p.grants.some(E=>E.site===null&&(E.action===S.siteAdd||E.action===S.siteAddApprove))}:{reply:p.kind==="store_unavailable"?St():_e()}}async function Rn(e,t){if(e.headers.get("content-type")!=="application/json")return{reply:W(415,"unsupported_media_type")};let n;try{n=await Te(e)}catch{return{reply:W(400,"invalid_input")}}if(n===null)return{reply:[413,{error:{kind:"too_large",limit:ie}}]};if(!t.test(n))return{reply:W(400,"invalid_input")};try{return{body:JSON.parse(n)}}catch{return{reply:W(400,"invalid_input")}}}function yt(e){return e==="invalid_input"?W(400,"invalid_input"):e==="not_found"?_e():["refused","conflict","unsupported"].includes(e)?W(409,e==="conflict"?"conflict":"refused"):W(503,e==="busy"||e==="unknown"?e:"unavailable")}var Ti={async submit({tenant:e},t,n,i){if(!n.available(e))return W(501,"capability_unavailable");let{body:a,reply:d}=await Rn(t,gt);if(d)return d;let p=t.headers.get("idempotency-key")??"";if(!xn.test(p))return W(400,"invalid_idempotency_key");let E=await n.submit(i,e,a.name,p);return E.kind==="limited"?[429,{error:{kind:"limited"}},{"retry-after":String(Math.ceil(E.retryAfter/1e3))}]:E.kind!=="submitted"&&E.kind!=="existing"?yt(E.kind):[E.kind==="submitted"?201:200,{kind:E.kind,operationId:E.operationId,state:E.state,digest:E.digest}]},async approve({tenant:e,id:t},n,i,a){if(!i.available(e))return W(501,"capability_unavailable");if(!bi.test(t))return _e();let{body:d,reply:p}=await Rn(n,Ni);if(p)return p;let E=await i.approve(a,e,t,d.digest);return E.kind!=="started"?yt(E.kind):[202,{kind:"started",operationId:E.operationId,credentials:Nt}]},async lookup({tenant:e,id:t},n,i,a){let d=await i.lookup(a,e,t);if(d.kind!=="add")return _e();let{operationId:p,site:E,state:g,steps:y,created:f,updated:b,expiresAt:m}=d;return[200,{kind:"add",operationId:p,site:E,state:g,digest:d.digest,steps:y,created:f,updated:b,expiresAt:m,credentials:Nt}]},async cancel({tenant:e,id:t},n,i,a){let d;try{d=await Te(n)}catch{return W(400,"invalid_input")}if(d!=="")return W(400,"invalid_input");let p=await i.cancel(a,e,t);return p.kind==="cancelled"?[200,{operationId:p.operationId,state:"cancelled"}]:yt(p.kind)}};async function Ln(e,t,{auth:n,siteAdd:i,ready:a}){try{await a()}catch{return St()}let d=await wi(e,t,n);if(d.reply)return d.reply;if(new URL(t.url).search)return W(400,"invalid_query");if(!i)return d.holds?W(501,"capability_unavailable"):_e();try{return await Ti[e.name](e,t,i,d.digest)}catch{return W(503,e.name==="lookup"?"unavailable":"unknown")}}var he={type:"string"},At={type:"string",pattern:"^[0-9a-f]{64}$"},ke=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),Ce=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),$n=e=>({name:e,in:"path",required:!0,schema:he}),Dn=e=>({required:!0,content:{"application/json":{schema:e}}}),Ke={400:{description:"Unexpected query or input"},501:{description:"This service cannot run an add"},503:{description:"Service or store unavailable, busy, or the result is not known. After unknown, look up the operation or send the same key again"}},bt={description:"No such operation, no grant for it, or another tenant. One reply for all"},vn={413:{description:"Body above "+ie+" bytes"},415:{description:"Content type is not application/json"}},On={const:Nt,description:"The operator gives the site URL and the credentials"};function Cn(){let e="/api/v1/tenants/{tenant}/site-adds",t=(a,d,p,E)=>({operationId:a,parameters:[$n("tenant"),...d],security:[{bearer:[]}],responses:p,...E}),n=$n("operationId"),i=a=>ke({kind:{const:a},operationId:he,state:he,digest:At});return{[e]:{post:t("submitSiteAdd",[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:xn.source}}],{201:Ce("Queued. Another person must approve it",i("submitted")),200:Ce("The operation of an earlier request with this key",i("existing")),...Ke,403:{description:"Refused"},...vn,409:{description:"The name is taken or not allowed, or another request has this key"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}},{requestBody:Dn(ke({name:{type:"string",pattern:"^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$"}}))})},[e+"/{operationId}"]:{get:t("getSiteAdd",[n],{200:Ce("The state of the add",ke({kind:{const:"add"},operationId:he,site:he,state:{enum:["queued","running","completed","refused","failed","partial","unknown","cancelled","expired"]},digest:At,steps:{type:"array",items:{enum:Be},description:"What the run can have made at the provider"},created:{type:"integer"},updated:{type:"integer"},expiresAt:{type:["integer","null"]},credentials:On})),...Ke,404:bt})},[e+"/{operationId}/approve"]:{post:t("approveSiteAdd",[n],{202:Ce("The run started. Look up its state",ke({kind:{const:"started"},operationId:he,credentials:On})),...Ke,404:bt,...vn,409:{description:"Refused: the requester, a wrong digest, or not queued"}},{summary:"A second person approves the change with this digest",requestBody:Dn(ke({digest:At}))})},[e+"/{operationId}/cancel"]:{post:t("cancelSiteAdd",[n],{200:Ce("Cancelled. Nothing was started",ke({operationId:he,state:{const:"cancelled"}})),...Ke,404:bt,409:{description:"Refused: not queued, or not the requester. No signal goes to a run"}},{summary:"The requester stops a queued add. The body is empty"})}}}var Mn=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Hn=String.raw`export const TEXT_LIMIT = 200;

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
`,Wn=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,jn=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var qn="([A-Za-z0-9_-]{1,256})";var Fn=new RegExp("^/passkeys/register/"+qn+"/"+qn+"$");async function Un(e,{tenant:t,site:n,operationId:i}){try{let a=await e.operations.get(t,n,i);if(a?.required_action!==S.testChange)return{kind:"refused"};if(a.state==="completed")return{kind:"completed"};if(a.state!=="running")return{kind:"refused"};let{kind:d}=await e.operations.completeTest({claimId:J(),tenant:t,site:n,operationId:i,runClaimId:a.run_claim});return d==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,i)).state==="completed"?"completed":d}}catch{return{kind:"unavailable"}}}var le=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},R=(e,t)=>{if(!e)throw new le(t)};function ge(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function me(e){R(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return R(ge(t)===e,"malformed"),t}var Bn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),Tt=(e,t)=>e.length===t.length&&e.every((n,i)=>n===t[i]);function Ze(e,t,n){R(n<8&&t<e.length,"malformed");let i=e[t]>>5,a=e[t]&31,d=t+1,p=a;if(i===7)return R(a>=20&&a<=22,"malformed"),[[!1,!0,null][a-20],d];if(a>=24){R(a<=26,"malformed");let y=1<<a-24;R(d+y<=e.length,"malformed"),p=0;for(let f of e.subarray(d,d+y))p=p*256+f;R(p>=[24,256,65536][a-24],"malformed"),d+=y}if(i===0)return[p,d];if(i===1)return[-1-p,d];if(i===2||i===3){R(p<=e.length-d,"malformed");let y=e.subarray(d,d+p);return[i===2?y:Xn(y),d+p]}R(i!==6,"malformed");let E=()=>{let[y,f]=Ze(e,d,n+1);return d=f,y};if(i===4){let y=[];for(let f=0;f<p;f++)y.push(E());return[y,d]}let g=new Map;for(let y=0;y<p;y++){let f=E();R(["string","number"].includes(typeof f)&&!g.has(f),"malformed"),g.set(f,E())}return[g,d]}function zn(e){let[t,n]=Ze(e,0,0);return R(n===e.length,"malformed"),t}function Xn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new le("malformed")}}function Gn(e,{type:t,challenge:n,origin:i}){let a=Xn(e),d;try{d=JSON.parse(a)}catch{throw new le("malformed")}R(d!==null&&typeof d=="object"&&!Array.isArray(d)&&JSON.stringify(d)===a.replaceAll("\\/","/"),"malformed"),R(d.type===t,"type"),R(typeof n=="string"&&n.length>0&&d.challenge===n,"challenge"),R(typeof i=="string"&&d.origin===i,"origin"),R((d.crossOrigin===void 0||d.crossOrigin===!1)&&d.topOrigin===void 0,"cross_origin")}async function Jn(e,t,n){R(e.length>=37,"malformed"),R(typeof t=="string"&&t.length>0&&Tt(e.subarray(0,32),await Bn(new TextEncoder().encode(t))),"rp_id");let i=e[32];R(i&1,"user_presence"),R(i&4,"user_verification");let a=!!(i&8),d=!!(i&16);R(a||!d,"backup_flags");let p=new DataView(e.buffer,e.byteOffset).getUint32(33);R(!!(i&64)===n,"malformed");let E={signCount:p,backupEligible:a,backupState:d},g=37;if(n){R(e.length>=55,"malformed");let y=e[53]*256+e[54];g=55+y,R(y>=1&&y<=1023&&g<e.length,"credential_id"),E.credentialId=e.subarray(55,g);let[,f]=Ze(e,g,0);E.publicKey=e.subarray(g,f),g=f}if(i&128){let[y,f]=Ze(e,g,0);R(y instanceof Map,"malformed"),g=f}return R(g===e.length,"malformed"),E}var wt=2n**256n-2n**224n+2n**192n+2n**96n-1n,ki=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,Pn=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function _i(e,t){return e<wt&&t<wt&&(t*t-e*e*e+3n*e-ki)%wt===0n}async function Yn(e){let t=zn(e);R(t instanceof Map,"public_key");let n=(g,y)=>{let f=t.get(g);return R(f instanceof Uint8Array&&(y===void 0||f.length===y),"public_key"),f},i=t.get(3);R(i===-7||i===-257,"algorithm");let a,d,p,E;if(i===-7){R(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let g=n(-2,32),y=n(-3,32);R(_i(Pn(g),Pn(y)),"public_key"),a="raw",d=Uint8Array.from([4,...g,...y]),p={name:"ECDSA",namedCurve:"P-256"}}else{let g=n(-1),y=n(-2);E=g.length,R(t.size===4&&t.get(1)===3&&g.length>=256&&g.length<=512&&g[0]>=(g.length===256?128:1)&&g.at(-1)%2===1&&Tt(y,[1,0,1]),"public_key"),a="jwk",d={kty:"RSA",n:ge(g),e:ge(y)},p={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:i,signatureLength:E,key:await crypto.subtle.importKey(a,d,p,!1,["verify"])}}catch{throw new le("public_key")}}function Ri(e){let t=new Uint8Array(64);R(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let i of[32,64]){let a=e[n+1],d=e.subarray(n+2,n+2+a);R(e[n]===2&&a>=1&&a<=33&&d.length===a,"signature");let p=d[0]===0;R(d[0]<128&&(p?a>1&&d[1]>=128:a<=32),"signature");let E=p?d.subarray(1):d;t.set(E,i-E.length),n+=2+a}return R(n===e.length,"signature"),t}async function $i(e,t,n){let{algorithm:i,signatureLength:a,key:d}=await Yn(e),p;i===-7?p=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},d,Ri(t),n):(R(t.length===a,"signature"),p=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",d,t,n)),R(p===!0,"signature")}async function Kn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:i,origin:a,rpId:d}){Gn(me(t),{type:"webauthn.create",challenge:i,origin:a});let p=zn(me(n));R(p instanceof Map&&p.size===3&&typeof p.get("fmt")=="string"&&p.get("attStmt")instanceof Map&&p.get("authData")instanceof Uint8Array,"malformed");let E=await Jn(p.get("authData"),d,!0);return R(Tt(E.credentialId,me(e)),"credential_id"),await Yn(E.publicKey),{credentialId:e,publicKey:ge(E.publicKey),signCount:E.signCount,backupEligible:E.backupEligible,backupState:E.backupState}}async function Zn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:i,challenge:a,origin:d,rpId:p,passkey:E}){R(typeof E?.credentialId=="string"&&e===E.credentialId,"credential_id");let g=me(t),y=me(n);Gn(g,{type:"webauthn.get",challenge:a,origin:d});let{signCount:f,backupEligible:b,backupState:m}=await Jn(y,p,!1);R(b===E.backupEligible,"backup_flags");let A=new Uint8Array(y.length+32);return A.set(y),A.set(await Bn(g),y.length),await $i(me(E.publicKey),me(i),A),R(f>E.signCount||f===0&&E.signCount===0,"counter"),{signCount:f,backupState:m}}var Di=Object.freeze(["register","confirm","refuse"]),vi=Di.slice(1),kt=()=>ge(crypto.getRandomValues(new Uint8Array(32))),Qn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ye=async e=>Array.from(await Qn(e),t=>t.toString(16).padStart(2,"0")).join(""),Ve=/^[A-Za-z0-9_-]{43}$/,Vn=/^[A-Za-z0-9_-]{1,256}$/,Oi=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function _t(e,t,...n){return ge(await Qn(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function xi(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var tt=class extends Error{},X=(e,t)=>{if(!e)throw new tt(t)},Qe=e=>async t=>{try{return await e(t)}catch(n){return n instanceof tt?{kind:"refused",reason:n.message}:n instanceof le?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function er({store:e,origin:t,rpId:n,accepts:i=[S.testChange]}){let a=new URL(t);if(a.origin!==t||a.hostname!==n||a.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function d(f){let b=await f;return b.kind==="unknown"&&(b=await e.resolve(b.claimId)),b.kind}async function p(f,b,m,A){let k=await d(f);if(k==="won")return null;if(k!=="refused")return{kind:k};let v=await e.challenges.retryAfter(b,m,A);return X(v!==null,"store"),{kind:"limited",retryAfter:v}}async function E(f,b){X(Vn.test(f)&&Vn.test(b),"input");let m=await e.enrollments.get(f,b);return X(m?.state==="active","enrollment"),X(xi(m.admin_origin,n),"admin_host"),m}async function g(f,b,m,A){X(vi.includes(A),"purpose"),X(Oi.test(m),"input");let k=await e.operations.get(f,b,m);return X(k&&i.includes(k.required_action),"operation"),k}let y=(f,b,m)=>_t(f,b,m.tenant,m.site,m.id,m.digest,m.enrollment_revision,m.policy_revision);return Object.freeze({origin:t,beginRegistration:Qe(async({tenant:f,site:b,link:m})=>{X(Ve.test(m),"input");let A=await E(f,b),k=kt(),v=await ye(m),q=await _t(k,"register",f,b,v),j=await p(e.challenges.issue({claimId:J(),actor:"passkey-page",tenant:f,site:b,purpose:"register",digest:await ye(q),linkDigest:v,ttl:Z.challenge}),f,b,{linkDigest:v});return j||{kind:"ok",nonce:k,adminOrigin:A.admin_origin,options:{challenge:q,rp:{id:n,name:"Pagefeather management at "+a.host},user:{id:kt(),name:b,displayName:b},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:Z.challenge}}}),finishRegistration:Qe(async({tenant:f,site:b,link:m,nonce:A,credentialId:k,clientDataJSON:v,attestationObject:q})=>{X(Ve.test(m)&&Ve.test(A),"input"),await E(f,b);let j=await ye(m),Y=await _t(A,"register",f,b,j),K=await Kn({credentialId:k,clientDataJSON:v,attestationObject:q,challenge:Y,origin:t,rpId:n}),G=J(),F=await d(e.passkeys.register({claimId:G,tenant:f,site:b,linkDigest:j,challengeDigest:await ye(Y),...K,ttl:Z.registration}));return X(F!=="refused","store"),F!=="won"?{kind:F}:{kind:"ok",pendingId:G,shortCode:await ft(K.publicKey)}}),beginDecision:Qe(async({tenant:f,site:b,operationId:m,purpose:A})=>{let k=await E(f,b),v=await g(f,b,m,A),q=await e.policies.get(f,b),j=kt(),Y=await y(j,A,v),K=await p(e.challenges.issue({claimId:J(),actor:"passkey-page",tenant:f,site:b,purpose:A,digest:await ye(Y),operationId:m,ttl:Z.challenge}),f,b,{operationId:m});return K||{kind:"ok",nonce:j,options:{challenge:Y,rpId:n,allowCredentials:[],userVerification:"required",timeout:Z.challenge},change:{operationId:m,changeId:v.change_id,action:v.required_action,request:JSON.parse(v.request),digest:v.digest,created:v.created,expiresAt:v.expires_at,adminOrigin:k.admin_origin,onePersonConfirms:q?.self_confirm===1}}}),finishDecision:Qe(async({tenant:f,site:b,operationId:m,purpose:A,nonce:k,credentialId:v,clientDataJSON:q,authenticatorData:j,signature:Y})=>{X(Ve.test(k),"input");let K=await E(f,b),G=await g(f,b,m,A),F=await e.passkeys.get(f,b,v);X(F?.enabled===1,"passkey");let ne=await y(k,A,G),oe=A==="confirm"&&G.required_action===S.testChange&&["running","completed"].includes(G.state),{signCount:ce,backupState:de}=await Zn({credentialId:v,clientDataJSON:q,authenticatorData:j,signature:Y,challenge:ne,origin:t,rpId:n,passkey:{credentialId:F.credential_id,publicKey:F.public_key,signCount:oe?0:F.sign_count,backupEligible:F.backup_eligible===1}});if(oe)X(await e.challenges.startedWith({tenant:f,site:b,operationId:m,challengeDigest:await ye(ne),credentialId:v}),"store");else{A==="confirm"&&await e.operations.completeLeftTest({tenant:f,site:b});let I=await d(e.challenges[A]({claimId:J(),tenant:f,site:b,operationId:m,challengeDigest:await ye(ne),credentialId:v,signCount:ce,backupState:de}));if(X(I!=="refused","store"),I!=="won")return{kind:I}}let P="refused";return A==="confirm"&&(P=(await Un(e,{tenant:f,site:b,operationId:m})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:m,changeId:G.change_id,state:P,final:P!=="running",adminOrigin:K.admin_origin}})})}var Ii={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},tr=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),se=(e,t)=>tr(Ii[e],{error:{kind:e,retryAfter:t}}),nr=()=>se("unavailable"),Li=16384;async function Ci(e){let t=e.body?.getReader(),n=[],i=0;for(;t;){let{done:p,value:E}=await t.read();if(p)break;if(i+=E.length,i>Li)return t.cancel().catch(()=>{}),null;n.push(E)}let a=new Uint8Array(i),d=0;for(let p of n)a.set(p,d),d+=p.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(a)}var et=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(i,{flow:a,params:{tenant:d,site:p}}){if(i.method!=="POST")return se("method_not_allowed");if(i.headers.has("authorization")||new URL(i.url).search)return se("invalid_request");if(i.headers.get("sec-fetch-site")!=="same-origin"||i.headers.get("origin")!==a.origin)return se("wrong_origin");if(i.headers.get("content-type")!=="application/json")return se("unsupported_media_type");let E;try{let b=await Ci(i);if(b===null)return se("too_large");if(E=JSON.parse(b),JSON.stringify(E)!==b||Object.keys(E).sort().join()!==[...n].sort().join()||!Object.values(E).every(m=>typeof m=="string"))return se("invalid_request")}catch{return se("invalid_request")}let g=await a[t]({...E,tenant:d,site:p});if(g.kind!=="ok")return se(g.kind,g.retryAfter);let{kind:y,...f}=g;return tr(200,f)}}),rr=Object.freeze([et("registration/begin","beginRegistration",["link"]),et("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),et("decision/begin","beginDecision",["operationId","purpose"]),et("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var Mi=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),Rt="text/javascript; charset=utf-8",Hi=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",Mn]],["/assets/pages/ui.js",[Rt,Hn]],["/assets/pages/register.js",[Rt,Wn]],["/assets/pages/confirm.js",[Rt,jn]]]),Wi={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},Ae=e=>String(e).replace(/[&<>"']/g,t=>Wi[t]);function ar({title:e,module:t,data:n,main:i}){let a=Object.entries(n).map(([d,p])=>" data-"+d+'="'+Ae(p)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${Ae(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${Ae(t)}"><\/script>
</head>
<body>
<main${a.join("")}>
<h1>${Ae(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${i}
</main>
</body>
</html>
`}var sr=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",or=(e,t)=>`<dt>Tenant</dt><dd class="stored">${Ae(e)}</dd>
<dt>Site</dt><dd class="stored">${Ae(t)}</dd>`,ji=(e,t,n)=>ar({title:"Register a passkey",module:"register.js",data:{api:sr(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${Ae(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${or(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),qi=(e,t,n)=>ar({title:"Confirm a change",module:"confirm.js",data:{api:sr(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${or(e,t)}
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
</section>`}),nt="([A-Za-z0-9_-]{1,256})",Fi="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Ui=new RegExp("^/changes/"+nt+"/"+nt+"/"+Fi+"$"),Pi=rr.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",nt).replace("{site}",nt)+"$")})),cr=(e,t)=>new Response(t,{headers:{...Mi,"content-type":e}}),ir=e=>cr("text/html; charset=utf-8",e);function dr({flow:e,ready:t=async()=>{}}){return async n=>{let i=new URL(n.url).pathname;for(let{route:p,pattern:E}of Pi){let g=E.exec(i);if(g){try{await t()}catch{return nr()}return await p.handle(n,{flow:e,params:{tenant:g[1],site:g[2]}})}}if(n.method!=="GET")return null;let a=Hi.get(i);if(a)return cr(...a);let d=Fn.exec(i);return d?ir(ji(e,d[1],d[2])):(d=Ui.exec(i),d?ir(qi(d[1],d[2],d[3])):null)}}var pr=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:S.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:S.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:S.operationsRead,operationId:"getOperation"}],Bi={operationId:{type:"string"},state:{type:"string"}},lr={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+ie+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},$t=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Bi}}}}),zi=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+Le.join(" or "),enum:Le.map(e=>JSON.parse(e))}}}},responses:{...lr,200:$t("The operation of an earlier request with this key"),201:$t("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...lr,200:$t("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function Xi({writes:e=!1,preflight:t,adds:n=!1}={}){let i={};for(let a of pr){let d=[...a.path.matchAll(/\{(\w+)\}/g)].map(p=>({name:p[1],in:"path",required:!0,schema:{type:"string"}}));a.path.endsWith("/operations")&&d.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),i[a.path]={[a.method.toLowerCase()]:{operationId:a.operationId,parameters:d,security:a.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}i["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(i,_n(t),n?Cn():{});for(let{path:a,parameters:d,...p}of e?zi:[]){let E=[...a.matchAll(/\{(\w+)\}/g)].map(g=>({name:g[1],in:"path",required:!0,schema:{type:"string"}}));i[a]={...i[a],post:{parameters:[...E,...d],security:[{bearer:[]}],...p}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:i}}function ur(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?Oe(JSON.parse(e.result)):null),n}function C(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function fr({auth:e,operations:t,siteStatus:n,preflight:i,writeStore:a,siteAdd:d,versions:p,origin:E,ready:g=async()=>{}}){let y=a&&E?.rpId?dr({flow:er({store:a,origin:E.origin,rpId:E.rpId}),ready:g}):void 0,f=async(A,k,v,q)=>{let j=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(A.headers.get("authorization")??"")?.[1];return ue(e,j,{tenant:k,site:v,action:q})},b=async(...A)=>{try{await g()}catch{return{allowed:!1,kind:"store_unavailable"}}return f(...A)},m=({kind:A})=>C({unauthenticated:401,forbidden:403,store_unavailable:503}[A]??503,{error:{kind:A}});return async A=>{let k=await y?.(A);if(k)return k;let v=new URL(A.url).pathname;if(A.method==="GET"&&v==="/api/v1/health")return C(200,{version:"1",status:"ok"});if(A.method==="GET"&&v==="/api/v1/openapi.json")return C(200,Xi({writes:!!a,preflight:i?.schema,adds:!!d?.live}));let q=wn(A);if(q)return C(...await kn(q,A,{auth:e,siteStatus:n,writeStore:a,preflight:i,siteAdd:d,versions:p,ready:g}));let j=In(A);if(j)return C(...await Ln(j,A,{auth:e,siteAdd:d,ready:g}));let Y=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(v);if(A.method==="GET"&&Y){let[,P,I]=Y,re=pr.find(ae=>ae.path.endsWith("/status")),O=await b(A,P,I,re.action);if(!O.allowed)return m(O);if(new URL(A.url).search||A.body)return C(400,{error:{kind:"invalid_query"}});if(!n)return C(503,{error:{kind:"unavailable"}});try{let ae=await n(P,I,{signal:A.signal,principal:O.principal,digest:O.digest});return ae.kind==="not_found"?C(404,{error:{kind:"not_found"}}):ae.kind!=="status"?C(503,{error:{kind:ae.kind}}):C(200,ae)}catch{return C(503,{error:{kind:"unavailable"}})}}let K=a&&A.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(v);if(K){let[,P,I,re]=K,O=await b(A,P,I,S.testChange);if(!O.allowed)return m(O);try{return C(...await(re?gn:mn)(a,{tenant:P,site:I,id:re,caller:O,request:A}))}catch{return C(503,{error:{kind:"store_unavailable"}})}}let G=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(v);if(A.method!=="GET"||!G)return C(404,{error:{kind:"not_found"}});let[,F,ne,oe]=G,ce=await b(A,F,ne,S.operationsRead),de=a&&oe&&ce.kind==="forbidden"?await f(A,F,ne,S.testChange):ce;if(!de.allowed)return m(de);try{if(oe){let O=await t.get(F,ne,oe);return O&&(ce.allowed||ht(O,de))?C(200,ur(O,!0)):C(404,{error:{kind:"not_found"}})}let P=new URL(A.url).searchParams,I=P.get("limit");if([...P.keys()].some(O=>!["limit","cursor"].includes(O))||I!==null&&!/^[0-9]{1,3}$/.test(I))return C(400,{error:{kind:"invalid_query"}});let re;try{re=await t.historyPage(F,ne,{limit:I===null?50:Number(I),cursor:P.get("cursor")})}catch(O){if(["Invalid limit","Invalid cursor"].includes(O.message))return C(400,{error:{kind:"invalid_query"}});throw O}return C(200,{operations:re.operations.map(O=>ur(O)),nextCursor:re.nextCursor})}catch{return C(503,{error:{kind:"store_unavailable"}})}}}function Gi(){let e=new Map,t=0;return{take(n){let i=e.get(n)??0;if(t>=4||i>=2)return null;t++,e.set(n,i+1);let a=!1;return()=>{a||(a=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function Er(e,{share:t=!0,pool:n=Gi()}={}){let i=new Map;return async(a,d,{signal:p,principal:E,digest:g}={})=>{let y=JSON.stringify([a,d]);if(p?.aborted)return{kind:"unknown"};let f=i.get(y);if(!f){let A=n.take(a);if(!A)return{kind:"busy"};f=Object.assign(new Set,{release:A}),i.set(y,f)}if(f.size>=32||[...f].some(A=>A.controller.signal.aborted))return{kind:"busy"};let b=t?f.values().next().value:void 0;if(!b){let A=new AbortController,k=Promise.resolve().then(()=>e(a,d,{signal:A.signal,principal:E,digest:g})).finally(()=>{f.delete(b),f.size===0&&(i.delete(y),f.release())});b={controller:A,promise:k,callers:0},f.add(b)}b.callers++;let m;try{if(!p)return await b.promise;let A=new Promise(k=>{m=()=>k({kind:"unknown"}),p.addEventListener("abort",m,{once:!0}),p.aborted&&m()});return await Promise.race([b.promise,A])}finally{m&&p.removeEventListener("abort",m),b.callers--,b.callers===0&&p?.aborted&&b.controller.abort()}}}var Ji=["completed","failed","refused","partial"],Yi=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function hr(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Ji[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!Yi.includes(n.error?.kind)))return{kind:"unknown"};let i={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(i.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:i}}var Ki=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function Dt({auth:e,operations:t,executor:n,revision:i,writeStore:a,origin:d,ready:p}={}){let E=Ki(i)&&typeof n?.status=="function"?Er(async(y,f,{signal:b,principal:m,digest:A})=>{let k=await n.status({tenant:y,site:f,principal:m,digest:A,command:"site status",revision:i},{signal:b});return hr(k,f)},{share:!1}):void 0;return fr({auth:e,operations:t,siteStatus:E&&((y,f,b)=>E(y,f,{...b,signal:AbortSignal.any([b.signal,AbortSignal.timeout(12e3)])})),writeStore:a,origin:d,ready:p})}var Zi="private, no-store, no-cache, max-age=0",Vi={"cache-control":Zi,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Qi={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},ea="max-age=31536000",rt="PF_MANAGEMENT_WRITES",mr="test-change",it=e=>e===mr,gr=(e,t)=>!e||it(t)?e:Kt(e),ta=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function vt(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!ta.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function yr(e,t=!1){let n=new Headers(e.headers);for(let[i,a]of Object.entries(Vi))n.set(i,a);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",ea);for(let[i,a]of Object.entries(Qi))n.has(i)||n.set(i,a);return new Response(e.body,{status:e.status,headers:n})}function Me(e,t,n){return yr(Response.json({error:{kind:t}},{status:e}),n)}function Ar({origin:e,handler:t,accepts:n=()=>!0}){let i=e?.origin.startsWith("http:");return async a=>{if(!e)return Me(503,"origin_not_configured");let d=null;try{d=new URL(a.url).origin}catch{}if(d!==e.origin||!n(a))return Me(421,"wrong_origin",i);try{return yr(await t(a),i)}catch{return Me(503,"unavailable",i)}}}function br(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function Nr(e,t){return e&&t?br(t(e)):{}}var na="self-checked";function Sr({ready:e,...t}){return e===na?t:br({...t,ready:e})}var Ot="PF_MANAGEMENT_STORE_ID",xt="PF_MANAGEMENT_GENERATION";var wr="DB",Tr="PF_MANAGEMENT_ORIGIN",kr=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var It=4,ra="62b99ad30bc97c76d9f10ba4d53c28437aa663be9218e090b0cb388c42c37278",ia=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),aa=`FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`,sa=`SELECT type, name, tbl_name, trim(replace(replace(replace(${ia}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql ${aa}`;var oa=`action IN (${Bt.map(e=>`'${e}'`).join(", ")})
  OR length(CAST(action AS BLOB)) > 64 OR length(CAST(action AS BLOB)) <> length(action)
  OR action NOT GLOB '[a-z]*' OR action GLOB '*[^a-z0-9_.]*'`,Rs=`SELECT json_group_array(json_array(tenant, principal, site, action))
  FROM (SELECT tenant, principal, site, action FROM grants WHERE ${oa} ORDER BY 1, 2, 3, 4)`;async function ca(e){let{rows:t}=await e.read({sql:sa+" ORDER BY type, name",params:[]});if(!t.length)throw new U("unavailable");let n=t.map(a=>[a.type,a.name,a.tbl_name,a.sql]),i=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(i),a=>a.toString(16).padStart(2,"0")).join("")}async function _r(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Rr(e){if(await ca(e)!==ra)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+It)}async function da(e){if(await _r(e)!==It)throw new Error("unsupported_schema");await Rr(e)}async function la(e,{storeId:t,generation:n}){if(!await fn(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function $r({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let i;try{i=Et(n,{storeId:e,generation:Number(t)})}catch{return{}}let a,d,p=async()=>{await(a??=da(n).catch(f=>{throw a=void 0,f})),await la(n,{storeId:e,generation:Number(t)})},E=()=>d=p().catch(f=>{throw d=void 0,f}),g=()=>d??E(),y=(f,b)=>typeof f[b]!="function"?Object.fromEntries(Object.keys(f[b]).map(m=>[m,y(f[b],m)])):async(...m)=>(await g(),f[b](...m));return{...Object.fromEntries(Object.keys(i).map(f=>[f,y(i,f)])),ready:E}}}var ua=!0,vr=e=>lt(fa(e),ua),pa=15e3;async function Dr(e,t){let n,i=new Promise((a,d)=>{n=setTimeout(()=>d(new Error("D1 gave no reply in time")),t)});try{return await Promise.race([e,i])}finally{clearTimeout(n)}}function fa(e,t=pa){let n=a=>{let{sql:d,params:p}=dt(a);return e.prepare(d).bind(...p)},i=a=>{if(a?.success!==!0||!Array.isArray(a.results)||!Number.isSafeInteger(a.meta?.changes))throw new Error("Invalid D1 result");return{rows:a.results.map(d=>({...d})),changes:a.meta.changes}};return{work:pe.any,async atomic(a){if(!Array.isArray(a)||!a.length)throw new U("unavailable");let d;try{d=a.map(n)}catch(p){throw new U("unavailable",{cause:p})}try{let p=await Dr(e.batch(d),t);if(p.length!==a.length)throw new Error("Invalid D1 result");return p.map(i)}catch(p){throw new U(Zt(String(p?.message)),{cause:p})}},async read(a){let d;try{d=await Dr(n(a).all(),t)}catch(p){throw new U("unavailable",{cause:p})}if(d?.meta?.changed_db!==!1||d.meta.rows_written!==0)throw new U("unknown",{cause:new Error("D1 does not report this as a read")});try{return{rows:i(d).rows,changes:0}}catch(p){throw new U("unavailable",{cause:p})}}}}function Ea({createDriver:e=vr,createStore:t}={}){let n=new WeakMap,i=Dt(),a=(d,p)=>{let E=it(d[rt]),g=d.CONTROLLER&&typeof d.CONTROLLER=="object"?d.CONTROLLER:d;n.has(g)||n.set(g,new Map);let y=n.get(g),f=E+" "+p.origin;if(!y.has(f)){let b=d[wr],m=g===d.CONTROLLER?Sr(g):Nr(gr(b&&e(b),d[rt]),t??$r({storeId:d[Ot],generation:d[xt]}));y.set(f,E||m.auth||m.executor?Dt({...m,origin:p,writeStore:E?m:void 0}):i)}return y.get(f)};return{fetch(d,p={}){if(kr(Object.keys(p)))return Promise.resolve(Me(503,"forbidden_credential"));let E=vt(p[Tr]);return Ar({origin:E,handler:g=>a(p,E)(g)})(d)}}}var qs=Ea();export{Ea as cloudflareHost,qs as default};
