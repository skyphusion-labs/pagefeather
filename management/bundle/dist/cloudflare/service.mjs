var N=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change",siteAdd:"sites.add",siteAddApprove:"sites.add.approve"}),ve=Object.freeze([N.siteAdd,N.siteAddApprove]),da=Object.freeze([N.preflight,N.siteRead,...ve]),Fe=Object.freeze([N.packagesWrite,N.testChange]),Ne=Object.freeze([N.write,N.restore,N.remove,N.deleteData,N.siteAdd]),De=JSON.stringify({command:"test-change"}),Ft=e=>JSON.stringify({command:"site-add",name:e}),Mr=new Map([["write",N.write],["restore",N.restore],["remove",N.remove],["delete_data",N.deleteData],["site-add",N.siteAdd]]);function Ut(e){try{return Mr.get(JSON.parse(e)?.command)??null}catch{return null}}async function ue(e,t,n,i){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let a=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),d=Array.from(new Uint8Array(a),u=>u.toString(16).padStart(2,"0")).join("");return await Pt(e,d,n,i)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function Ue(e,t,n,i){let a,d=await ue({async lookup(u){let h=await e.lookup(u);return a=h?.grants,Array.isArray(a)?{...h,grants:[...a,{site:null,action:"caller"}]}:h}},t,{tenant:n,site:null,action:"caller"},i);return d.allowed?{...d,grants:a}:d}async function Pt(e,t,{tenant:n,site:i,action:a},d){let u;try{u=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!u||u.revokedAt!==null||!Number.isFinite(u.expiresAt)||u.expiresAt<=(d??Date.now()))return{allowed:!1,kind:"unauthenticated"};let h=E=>typeof E=="string"&&E.length>0;return!h(u.tenant)||!h(u.principal)||!Array.isArray(u.grants)||u.grants.some(E=>!E||typeof E!="object"||!h(E.action)||!(E.site===null||h(E.site)))?{allowed:!1,kind:"store_unavailable"}:!h(n)||u.tenant!==n||!h(a)||!(i===null||h(i))||!u.grants.some(E=>E.action===a&&E.site===i)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:u.principal,tenant:u.tenant}}function Bt(e,t,{limit:n=50,cursor:i=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let a=null;if(i!==null){if(typeof i!="string"||i.length>256||!/^[A-Za-z0-9_-]+$/.test(i))throw new Error("Invalid cursor");try{a=JSON.parse(atob(i.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(a)||a.length!==2||!Number.isSafeInteger(a[0])||typeof a[1]!="string"||!/^[a-f0-9-]{36}$/.test(a[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(a?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...a?[a[0],a[0],a[1]]:[],n+1],page(d){let u=d.slice(0,n),h=u.at(-1);return{operations:u,nextCursor:d.length<=n?null:btoa(JSON.stringify([h.created,h.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}var Hr=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function Oe(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:Hr.has(e.error?.kind)?e.error.kind:"execution"}),t}var Pe=Object.freeze(["probe","reservation","database","bucket","kv","packs","script","route","install"]);function zt(e,t,n){let i=n?.steps;return!n||Object.keys(n).length!==1||!Array.isArray(i)||new Set(i).size!==i.length||!i.every(a=>Pe.includes(a))?null:{site:e,state:t,steps:Pe.filter(a=>i.includes(a))}}function Xt(e,t=""){return{async sites(n){return(await e("SELECT id, state FROM sites WHERE tenant = ? ORDER BY id",[n])).map(({id:i,state:a})=>({id:i,state:a}))},async lookup(n){let i=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(i.length!==1)return null;let a=i[0];if(!["tenant","principal","expires_at","revoked_at"].every(u=>Object.hasOwn(a,u)))throw new Error("Invalid token row");let d=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[a.tenant,a.principal]);return{tenant:a.tenant,principal:a.principal,expiresAt:a.expires_at,revokedAt:a.revoked_at,grants:d}}}}var pe=Object.freeze({any:"any",testChange:"test-change"}),F=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function ct(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new F("unavailable",{cause:new Error("Invalid statement")});return e}var Gt=new WeakSet;function c(e,...t){let n=e[0],i=[];t.forEach((d,u)=>{if(d!==null&&typeof d=="object"){if(!Gt.has(d))throw new Error("Invalid SQL value");n+=d.sql,i.push(...d.params)}else n+="?",i.push(d);n+=e[u+1]});let a=Object.freeze({sql:n,params:Object.freeze(i)});return Gt.add(a),a}var R=c`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,Wr=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function jr(e){let t=ct(e).sql.replace(Wr," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new F("unavailable",{cause:new Error("This statement is not a read")});return e}function dt(e,t){return Object.freeze({work:e.work,read:async n=>e.read(jr(n)),atomic:async n=>{if(t!==!0)throw new F("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var Jt=e=>dt(e,!1),Kt=e=>/constraint/i.test(e)?"unavailable":"unknown";var Z=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),qr=5,Fr=20,Ur=60,Pr=5,Br=15,Yt=36e5,zr=10,Xr=5,Gr=2,Jr=Object.freeze(["site-add"]),Zt=Object.freeze({nothing_left:Object.freeze(["refused","failed"]),site_answers:Object.freeze(["completed"]),left_as_named:Object.freeze(["refused","failed","partial"])}),Kr=10,Yr=864e5,Zr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),sn=Object.values(N),Vr=[N.operationsRead,N.siteRead,N.preflight,N.approve,N.siteAddApprove],Qr=sn.filter(e=>!Vr.includes(e)),ei=["completed","refused","failed","partial"],ti={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:Zr,action:e=>sn.includes(e),writeAction:e=>Qr.includes(e),outcome:e=>ei.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function S(e,t){for(let[n,i]of Object.entries(t))if(!ti[i](e?.[n]))throw new Error("Invalid store input: "+n)}function we(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return c`${R} + ${e}`}async function Je(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function pt(e){return(await Je(e)).slice(0,16).match(/.{4}/g).join("-")}var on=e=>Je(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),ni=(e,t)=>Je(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),ri=Object.freeze({count:0,last:null,full:null});async function ii({count:e,last:t,full:n},i){return i.previous!==t?{reason:"previous"}:i.digest!==await on(i)?{reason:"digest"}:{count:e+1,last:i.digest,full:await ni(n,i)}}var ut=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),cn=e=>c([`(${e.map(t=>`'${t}'`).join(", ")})`]),Ge=c`(SELECT event FROM audit WHERE event IN ${cn(Object.keys(ut))} ORDER BY seq DESC LIMIT 1)`,Vt=c`COALESCE(${Ge}, 'none') NOT IN ${cn(Object.keys(ut).filter(e=>ut[e]))}`,Qt=c`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,en=e=>({optional:c`UPDATE tokens SET revoked_at = ${R} WHERE revoked_at IS NULL AND ${e}`}),Be=e=>c`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,J=()=>crypto.randomUUID(),B=(...e)=>e.reduce((t,n)=>c`${t} AND ${n}`),dn=c`(${ve[0]}, ${ve[1]})`,tn=e=>c`CASE ${e} WHEN ${N.siteAdd} THEN ${N.siteAddApprove}
  ELSE ${N.approve} END`,fe=(e,t,n)=>c`EXISTS (SELECT 1 FROM sites s
  WHERE s.tenant = ${e} AND s.id = ${t} AND s.state = ${n})`,xe=({token:e,tenant:t,principal:n,site:i,action:a})=>c`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${R} AND g.action = ${a}
    AND CASE WHEN g.action IN ${dn} THEN g.site IS NULL ELSE g.site = ${i} END)`,nn=e=>c`(SELECT principal FROM tokens WHERE digest = ${e})`,lt=xe({token:c`o.requester_token`,tenant:c`o.tenant`,principal:c`o.principal`,site:c`o.site`,action:c`o.required_action`}),ai=c`(${Fe[0]}, ${Fe[1]})`,rn=c`o.required_action IN (${Ne[0]}, ${Ne[1]},
  ${Ne[2]}, ${Ne[3]}, ${Ne[4]})`,si=c`CASE o.required_action WHEN ${N.siteAdd}
  THEN ${fe(c`o.tenant`,c`o.site`,"pending")}
    AND NOT EXISTS (SELECT 1 FROM operations r WHERE r.tenant = o.tenant AND r.state IN ('running', 'unknown')
      AND r.required_action = ${N.siteAdd})
    AND (SELECT count(*) FROM operations r WHERE r.state = 'running'
      AND r.required_action = ${N.siteAdd}) < ${Gr}
  ELSE ${fe(c`o.tenant`,c`o.site`,"active")} END`,oi=c`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,ze=c`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${ai}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,Xe=c`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${R}`,an=c`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function ln(e,{storeId:t,generation:n}){let i=await ft(e,{storeId:t,generation:n}).writers.get();return i?.store_id===t&&i.generation===n}function ci(e,{storeId:t,generation:n,commands:i=[]}){if(S({storeId:t,generation:n},{storeId:"id",generation:"positive"}),!Array.isArray(i)||!i.every(o=>Jr.includes(o)))throw new Error("Invalid store input: commands");let a=Number(i.includes("site-add")),d=c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:u}=e,h=(o,s)=>u===pe.any||u===pe.testChange&&o===N.testChange&&s===De,E=u===pe.any?c`(o.required_action <> ${N.siteAdd} OR ${a} = 1)`:u===pe.testChange?c`o.required_action = ${N.testChange} AND o.request = ${De}`:c`1 = 0`,y=async o=>(await e.read(o)).rows,f=async o=>(await y(o))[0]??null;async function A({claimId:o,event:s,tenant:r=null,site:l=null,subject:p,actor:g},k,w,_){S({claimId:o},{claimId:"uuid"}),typeof g=="string"?(S({actor:g},{actor:"id"}),g="operator:"+g):g=g.kind+":"+g.name;let D=await on({claim_id:o,event:s,tenant:r,site:l,subject:p,actor:g}),C=c`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${o})`,x=[c`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${o}, ${r}, ${l}, ${s}, ${p}, ${g}, ${R}, ${D},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${_} AND ${k}`,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${C}`];for(let ee of w(C,o)){if(ee.optional){x.push(ee.optional);continue}x.push(ee,c`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${C}`)}let P;try{P=await e.atomic(x)}catch(ee){if(!(ee instanceof F)||ee.kind!=="unavailable")return{kind:"unknown",claimId:o};try{return{kind:(await f(c`SELECT digest FROM audit WHERE claim_id = ${o}`))?.digest===D?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:o}}}let Q=Array.isArray(P)&&P.length===x.length?P[0]?.changes:null;return Q===1?{kind:"won",claimId:o}:Q===0?{kind:"refused"}:{kind:"unknown",claimId:o}}async function m(o,s,r,l=d){let p=await A(o,s,r,l);return p.kind==="stored"?{kind:"unknown",claimId:o.claimId}:p}let b={tenant:"id",site:"id"},T=(o,s,r,l)=>c`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${r} AND o.tenant = ${o} AND o.site = ${s} AND ${l})`,v={add({claimId:o,actor:s,tenant:r}){return S({actor:s,tenant:r},{actor:"id",tenant:"id"}),m({claimId:o,event:"tenant.add",tenant:r,subject:r,actor:s},c`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${r})`,l=>[c`INSERT INTO tenants (id) SELECT ${r} WHERE ${l}`])},list:()=>y(c`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${R}) AS tokens
      FROM tenants t ORDER BY t.id`)},j=o=>c`EXISTS (SELECT 1 FROM tenants WHERE id = ${o})`,W={add({claimId:o,actor:s,tenant:r,principal:l}){return S({actor:s,tenant:r,principal:l},{actor:"id",tenant:"id",principal:"id"}),m({claimId:o,event:"principal.add",tenant:r,subject:l,actor:s},c`${j(r)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${l})`,p=>[c`INSERT INTO principals (tenant, id) SELECT ${r}, ${l} WHERE ${p}`])}},K={add({claimId:o,actor:s,tenant:r,site:l}){return S({actor:s,tenant:r,site:l},{actor:"id",...b}),m({claimId:o,event:"site.add",tenant:r,site:l,subject:l,actor:s},c`${j(r)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${r} AND id = ${l})`,p=>[c`INSERT INTO sites (tenant, id) SELECT ${r}, ${l} WHERE ${p}`])},list:o=>y(c`SELECT tenant, id, state FROM sites WHERE tenant = ${o} ORDER BY id`)},Y={issue({claimId:o,actor:s,tenant:r,principal:l,digest:p,ttl:g}){S({actor:s,tenant:r,principal:l,digest:p},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let k=we(g,Z.token);return m({claimId:o,event:"token.issue",tenant:r,subject:p,actor:s},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${l})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${p})`,w=>[c`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${p}, ${r}, ${l}, ${k} WHERE ${w}`])},revoke({claimId:o,actor:s,tenant:r,digest:l}){return S({actor:s,tenant:r,digest:l},{actor:"id",tenant:"id",digest:"digest"}),m({claimId:o,event:"token.revoke",tenant:r,subject:l,actor:s},c`EXISTS (SELECT 1 FROM tokens WHERE digest = ${l} AND tenant = ${r} AND revoked_at IS NULL)`,p=>[c`UPDATE tokens SET revoked_at = ${R} WHERE digest = ${l} AND ${p}`])},list:o=>y(c`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${o} ORDER BY t.principal, t.digest`)};function G({actor:o,tenant:s,principal:r,site:l,action:p}){return S({actor:o,tenant:s,principal:r,action:p},{actor:"id",tenant:"id",principal:"id",action:"action"}),l!==null&&S({site:l},{site:"id"}),{subject:JSON.stringify([r,l,p]),match:c`tenant = ${s} AND principal = ${r} AND site IS ${l} AND action = ${p}`}}let q={list:(o,s)=>y(c`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${o} AND site IS ${s} ORDER BY principal, action`),add(o){let{claimId:s,actor:r,tenant:l,principal:p,site:g,action:k}=o,{subject:w,match:_}=G(o);return m({claimId:s,event:"grant.add",tenant:l,site:g,subject:w,actor:r},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${l} AND id = ${p})
          AND (${g} IS NULL OR ${fe(l,g,"active")})
          AND ${+(g===null||!ve.includes(k))} = 1
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${_})`,D=>[c`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${l}, ${p}, ${g}, ${k} WHERE ${D}`])},remove(o){let{claimId:s,actor:r,tenant:l,site:p}=o,{subject:g,match:k}=G(o);return m({claimId:s,event:"grant.remove",tenant:l,site:p,subject:g,actor:r},c`EXISTS (SELECT 1 FROM grants WHERE ${k})`,w=>[c`DELETE FROM grants WHERE ${k} AND ${w}`])}},ne={get:(o,s)=>f(c`SELECT * FROM enrollments WHERE tenant = ${o} AND site = ${s}`),set({claimId:o,actor:s,tenant:r,site:l,adminOrigin:p,state:g,expectedRevision:k,resume:w=!1}){if(S({actor:s,tenant:r,site:l,adminOrigin:p,expectedRevision:k},{actor:"id",...b,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(g)||w&&g!=="active")throw new Error("Invalid store input: state");return m({claimId:o,event:"enrollment."+(w?"resumed":g),tenant:r,site:l,subject:p,actor:s},B(c`${fe(r,l,"active")}
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${r} AND site = ${l}), 0) = ${k}`,...w?[c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${l}
            AND state = 'suspended' AND admin_origin = ${p})`]:[]),_=>[c`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${r}, ${l}, ${p}, 1, ${g} WHERE ${_}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},oe={get:(o,s)=>f(c`SELECT * FROM policies WHERE tenant = ${o} AND site = ${s}`),set({claimId:o,actor:s,tenant:r,site:l,selfConfirm:p,expectedRevision:g}){return S({actor:s,tenant:r,site:l,selfConfirm:p,expectedRevision:g},{actor:"id",...b,selfConfirm:"flag",expectedRevision:"count"}),m({claimId:o,event:"policy.set",tenant:r,site:l,subject:"self_confirm="+p,actor:s},c`${fe(r,l,"active")}
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${r} AND site = ${l}), 0) = ${g}`,k=>[c`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${r}, ${l}, 1, ${Number(p)} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},ce=(o,s,r,l)=>({optional:c`DELETE FROM sites
    WHERE tenant = ${o} AND id = ${s} AND state = 'pending' AND ${l}
      AND EXISTS (SELECT 1 FROM operations o WHERE o.id = ${r}
        AND o.required_action = ${N.siteAdd} AND o.run_claim IS NULL)`}),de=({claimId:o,actor:s,tenant:r,site:l,operationId:p})=>m({claimId:o,event:"operation.expire",tenant:r,site:l,subject:p,actor:s},T(r,l,p,c`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${R})`),g=>[c`UPDATE operations SET state = 'expired', updated = ${R} WHERE id = ${p} AND ${g}`,ce(r,l,p,g)]);async function U(o,s){try{let r=await f(c`SELECT id FROM operations WHERE tenant = ${o} AND site = ${s}
        AND state = 'queued' AND required_action = ${N.siteAdd} AND expires_at <= ${R}`);r&&await de({claimId:J(),actor:{kind:"service",name:"site-add"},tenant:o,site:s,operationId:r.id})}catch{}}let I={get:(o,s,r)=>f(c`SELECT * FROM operations WHERE tenant = ${o} AND site = ${s} AND id = ${r}`),async historyPage(o,s,r){let l=Bt(o,s,r);return l.page(await y(l))},async submit({claimId:o,tenant:s,site:r,key:l,request:p,action:g,requesterDigest:k,ttl:w,changeId:_=null,enrollmentRevision:D=null,policyRevision:C=null}){S({tenant:s,site:r,key:l,request:p,action:g,requesterDigest:k},{...b,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let x=Fe.includes(g);if(Ut(p)!==(x?null:g))throw new Error("Invalid store input: action");if(x)S({changeId:_,enrollmentRevision:D,policyRevision:C},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(_!==null||D!==null||C!==null)throw new Error("Invalid store input: changeId");let P=g===N.siteAdd;if(P&&p!==Ft(r))throw new Error("Invalid store input: request");let Q=we(w,Z.operation);if(!h(g,p))return{kind:"unsupported"};let ee=await Je(JSON.stringify([r,p])),te=nn(k),Wt=xe({token:k,tenant:s,principal:te,site:r,action:g}),Re=[Wt,c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND principal = ${te} AND key = ${l})`];P?Re.push(c`${a} = 1`,c`NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${s} AND id = ${r})`):Re.push(fe(s,r,"active")),x&&Re.push(c`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${s} AND site = ${r} AND change_id = ${_})`,c`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${s} AND site = ${r}
            AND state = 'active' AND revision = ${D})`,c`EXISTS (SELECT 1 FROM policies WHERE tenant = ${s} AND site = ${r} AND revision = ${C})`);let jt=c`tenant = ${s} AND state = 'queued' AND expires_at > ${R}`,We=c`tenant = ${s} AND created > ${R} - ${Yt}`,at=c`principal = ${te}`,qt=c`expires_at - ${R}`,je=c`created + ${Yt} - ${R}`,st=[[jt,qt,Fr],[We,je,Ur],[B(jt,at),qt,Pr],[B(We,at),je,Br]];if(P){let M=c`required_action = ${N.siteAdd}`;st.push([B(We,M),je,zr],[B(We,at,M),je,Xr])}let Cr=B(...st.map(([M,,ke])=>c`(SELECT count(*) FROM operations WHERE ${M}) < ${ke}`)),Lr=st.map(([M,ke,qe])=>c`coalesce((SELECT ${ke} FROM operations WHERE ${M} ORDER BY 1 DESC LIMIT 1 OFFSET ${qe-1}), 0)`).reduce((M,ke)=>c`${M}, ${ke}`);await I.completeLeftTest({tenant:s,site:r}),P&&await U(s,r);let Ae=await A({claimId:o,event:"operation.submit",tenant:s,site:r,subject:o,actor:{kind:"token",name:k}},B(...Re,Cr),M=>[...P?[c`INSERT INTO sites (tenant, id, state) SELECT ${s}, ${r}, 'pending' WHERE ${M}`]:[],c`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${o}, ${s}, ${te}, ${r}, ${l}, ${ee}, 'queued', ${R}, ${R},
          ${p}, ${g}, ${k}, ${Q}, ${_}, ${D}, ${C}
        WHERE ${M}`],d);if(!["refused","stored"].includes(Ae.kind))return Ae;let ot=Ae.kind==="stored"?{kind:"unknown",claimId:o}:Ae;try{let M=await f(c`SELECT * FROM operations WHERE tenant = ${s} AND principal = ${te}
          AND key = ${l} AND ${Wt}`);if(!M){let qe=Ae.kind==="refused"&&await f(c`SELECT max(${Lr}) AS wait WHERE ${B(...Re)}`);return qe?.wait>0?{kind:"limited",retryAfter:qe.wait}:ot}return M.digest===ee&&M.required_action===g&&M.requester_token===k&&M.change_id===_?{kind:"existing",operation:M}:{kind:"conflict"}}catch{return ot===Ae?{kind:"unavailable"}:ot}},cancel({claimId:o,tenant:s,site:r,operationId:l,requesterDigest:p}){S({tenant:s,site:r,operationId:l,requesterDigest:p},{...b,operationId:"uuid",requesterDigest:"digest"});let g=xe({token:p,tenant:s,principal:c`o.principal`,site:r,action:c`o.required_action`});return m({claimId:o,event:"operation.cancel",tenant:s,site:r,subject:l,actor:{kind:"token",name:p}},T(s,r,l,c`o.state = 'queued' AND ${g}`),k=>[c`UPDATE operations SET state = 'cancelled', updated = ${R} WHERE id = ${l} AND ${k}`,ce(s,r,l,k)])},expire({claimId:o,actor:s,tenant:r,site:l,operationId:p}){return S({actor:s,tenant:r,site:l,operationId:p},{actor:"id",...b,operationId:"uuid"}),de({claimId:o,actor:s,tenant:r,site:l,operationId:p})},claim({claimId:o,tenant:s,site:r,operationId:l,approvalId:p,configRevision:g}){S({tenant:s,site:r,operationId:l,approvalId:p,configRevision:g},{...b,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let k=xe({token:c`a.approver_token`,tenant:c`a.tenant`,principal:c`a.approver`,site:c`a.site`,action:tn(c`a.action`)});return m({claimId:o,event:"operation.claim",tenant:s,site:r,subject:l,actor:{kind:"approval",name:p}},T(s,r,l,B(E,rn,Xe,lt,ze,an,si,c`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${p} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${R}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${g}
          AND ${k})`)),w=>[c`UPDATE approvals SET consumed_at = ${R}, consumed_claim = ${o}
          WHERE id = ${p} AND consumed_at IS NULL AND ${w}`,c`UPDATE operations SET state = 'running', run_claim = ${o}, updated = ${R}
          WHERE id = ${l} AND state = 'queued' AND ${w}`])},finish({claimId:o,actor:s,tenant:r,site:l,operationId:p,runClaimId:g,state:k,result:w}){S({actor:s,tenant:r,site:l,operationId:p,runClaimId:g},{actor:"id",...b,operationId:"uuid",runClaimId:"uuid"}),k!=="unknown"&&S({state:k},{state:"outcome"});let _=w!==null&&typeof w=="object"&&"steps"in w&&!("code"in w),D=_?zt(l,k,w):Oe(w);if(_&&!D)throw new Error("Invalid store input: result");if(_&&k!=="unknown"&&D.steps.length===0!=(k==="refused"||k==="failed"))throw new Error("Invalid store input: result");let C=_?c`o.required_action = ${N.siteAdd}`:w===null&&k==="unknown"?c`1 = 1`:c`o.required_action <> ${N.siteAdd}`;return m({claimId:o,event:"operation."+k,tenant:r,site:l,subject:p,actor:s},T(r,l,p,c`o.state = 'running' AND o.run_claim = ${g} AND ${C}`),x=>[c`UPDATE operations SET state = ${k}, result = ${JSON.stringify(D)}, updated = ${R}
          WHERE id = ${p} AND state = 'running' AND ${x}`,..._&&k==="completed"?[c`UPDATE sites SET state = 'active'
            WHERE tenant = ${r} AND id = ${l} AND ${x}`]:[]])},completeTest({claimId:o,tenant:s,site:r,operationId:l,runClaimId:p}){return S({tenant:s,site:r,operationId:l,runClaimId:p},{...b,operationId:"uuid",runClaimId:"uuid"}),m({claimId:o,event:"operation.completed",tenant:s,site:r,subject:l,actor:{kind:"service",name:"test-change"}},T(s,r,l,c`o.state = 'running' AND o.run_claim = ${p}
        AND o.required_action = ${N.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),g=>[c`UPDATE operations SET state = 'completed', result = ${JSON.stringify(Oe({code:0,ok:!0}))},
        updated = ${R} WHERE id = ${l} AND state = 'running' AND ${g}`])},async completeLeftTest({tenant:o,site:s}){S({tenant:o,site:s},b);try{let r=await f(c`SELECT id, run_claim FROM operations WHERE tenant = ${o} AND site = ${s}
          AND state = 'running' AND required_action = ${N.testChange}`);return r?await I.completeTest({claimId:J(),tenant:o,site:s,operationId:r.id,runClaimId:r.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:o,actor:s,tenant:r,site:l,operationId:p}){return S({actor:s,tenant:r,site:l,operationId:p},{actor:"id",...b,operationId:"uuid"}),m({claimId:o,event:"operation.recover",tenant:r,site:l,subject:p,actor:s},T(r,l,p,c`o.state = 'running'`),g=>[c`UPDATE operations SET state = 'unknown', updated = ${R}
          WHERE id = ${p} AND state = 'running' AND ${g}`])},async recoverAdds({actor:o}){S({actor:o},{actor:"id"});let s;try{s=await y(c`SELECT tenant, site, id FROM operations WHERE state = 'running'
          AND required_action = ${N.siteAdd} ORDER BY created, id`)}catch{return{kind:"unavailable"}}let r=[],l=[];for(let{tenant:p,site:g,id:k}of s){let{kind:w}=await I.recover({claimId:J(),actor:o,tenant:p,site:g,operationId:k});(w==="won"?r:l).push(k)}return{kind:"done",recovered:r,left:l}},settle({claimId:o,actor:s,tenant:r,site:l,operationId:p,state:g,evidence:k=null}){if(S({actor:s,tenant:r,site:l,operationId:p,state:g},{actor:"id",...b,operationId:"uuid",state:"outcome"}),k===null)return m({claimId:o,event:"operation.settle",tenant:r,site:l,subject:p,actor:s},T(r,l,p,c`o.state = 'unknown' AND o.required_action IS NOT ${N.siteAdd}`),_=>[c`UPDATE operations SET state = ${g}, updated = ${R}
            WHERE id = ${p} AND state = 'unknown' AND ${_}`]);if(!Object.hasOwn(Zt,k)||!Zt[k].includes(g))throw new Error("Invalid store input: evidence");let w=c`NOT EXISTS (SELECT 1 FROM audit e WHERE e.subject = o.id
        AND e.event IN ('operation.settle.refused.nothing_left', 'operation.settle.failed.nothing_left'))`;return m({claimId:o,event:"operation.settle."+g+"."+k,tenant:r,site:l,subject:p,actor:s},T(r,l,p,B(c`o.required_action = ${N.siteAdd}
        AND o.state IN ('unknown', 'refused', 'failed', 'partial')`,fe(c`o.tenant`,c`o.site`,"pending"),w)),_=>[c`UPDATE operations SET state = ${g}, updated = ${R},
          result = CASE WHEN result IS NULL OR result = 'null' THEN result ELSE json_set(result, '$.state', ${g}) END
          WHERE id = ${p} AND ${_}`,...k==="nothing_left"?[c`DELETE FROM sites
          WHERE tenant = ${r} AND id = ${l} AND state = 'pending' AND ${_}`]:[],...k==="site_answers"?[c`UPDATE sites SET state = 'active'
          WHERE tenant = ${r} AND id = ${l} AND ${_}`]:[]])},handOver({claimId:o,actor:s,tenant:r,site:l,operationId:p}){return S({actor:s,tenant:r,site:l,operationId:p},{actor:"id",...b,operationId:"uuid"}),m({claimId:o,event:"operation.handover",tenant:r,site:l,subject:p,actor:s},T(r,l,p,c`o.required_action = ${N.siteAdd}
          AND o.state IN ('completed', 'refused', 'failed')`),()=>[])},async getAdd({tenant:o,operationId:s,callerDigest:r}){return S({tenant:o,operationId:s,callerDigest:r},{tenant:"id",operationId:"uuid",callerDigest:"digest"}),f(c`SELECT o.id, o.tenant, o.site, o.state, o.digest, o.request, o.result, o.created, o.updated, o.expires_at
        FROM operations o WHERE o.id = ${s} AND o.tenant = ${o} AND o.required_action = ${N.siteAdd}
          AND EXISTS (SELECT 1 FROM tokens t WHERE t.digest = ${r} AND t.tenant = o.tenant
            AND t.revoked_at IS NULL AND t.expires_at > ${R}
            AND (t.principal = o.principal OR EXISTS (SELECT 1 FROM grants g WHERE g.tenant = t.tenant
              AND g.principal = t.principal AND g.site IS NULL AND g.action IN ${dn})))`)}},re={issue({claimId:o,tenant:s,site:r,operationId:l,approverDigest:p,configRevision:g,ttl:k,digest:w=null}){S({tenant:s,site:r,operationId:l,approverDigest:p,configRevision:g},{...b,operationId:"uuid",approverDigest:"digest",configRevision:"id"}),w!==null&&S({digest:w},{digest:"digest"});let _=we(k,Z.approval),D=nn(p);return m({claimId:o,event:"approval.issue",tenant:s,site:r,subject:l,actor:{kind:"token",name:p}},T(s,r,l,B(E,Xe,rn,lt,ze,xe({token:p,tenant:s,principal:D,site:r,action:tn(c`o.required_action`)}),c`${D} <> o.principal`,c`(o.digest = ${w} OR (${w} IS NULL AND o.required_action <> ${N.siteAdd}))`)),C=>[c`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${o}, ${D}, o.principal, o.tenant, o.site, o.id, ${_},
            o.digest, ${g}, o.required_action, o.requester_token, ${p}
          FROM operations o WHERE o.id = ${l} AND ${C}`])}},O=(o,s,r)=>c`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${o} AND e.site = ${s} AND e.state = 'active' AND e.revision = ${r})`,ae=(o,s,r)=>c`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${r} AND l.tenant = ${o} AND l.site = ${s} AND l.used_claim IS NULL
      AND l.expires_at > ${R} AND ${O(o,s,c`l.enrollment_revision`)})`,It=(o,s,r)=>c`UPDATE challenges SET used_claim = ${s}
    WHERE digest = ${o} AND used_claim IS NULL AND ${r}`;function Ct(o,s){let{claimId:r,tenant:l,site:p,operationId:g,challengeDigest:k,credentialId:w,signCount:_,backupState:D}=s;S({tenant:l,site:p,operationId:g,challengeDigest:k,credentialId:w,signCount:_,backupState:D},{...b,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let C=o==="confirm",x=c`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${w} AND k.enabled = 1
      AND (${_} > k.sign_count OR (${_} = 0 AND k.sign_count = 0)))`,P=c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${k}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${o} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${R})`,Q=[Xe,ze,x,P],ee=c`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${w} AND g.action = o.required_action)`;return C&&Q.push(E,oi,ee,lt,an),m({claimId:r,event:"operation."+o,tenant:l,site:p,subject:g,actor:{kind:"passkey",name:w}},T(l,p,g,B(...Q)),te=>[It(k,r,te),c`UPDATE passkeys SET sign_count = ${_}, backup_state = ${Number(D)}
        WHERE tenant = ${l} AND site = ${p} AND credential_id = ${w} AND ${te}`,C?c`UPDATE operations SET state = 'running', run_claim = ${r}, updated = ${R}
          WHERE id = ${g} AND state = 'queued' AND ${te}`:c`UPDATE operations SET state = 'refused', updated = ${R}
          WHERE id = ${g} AND state = 'queued' AND ${te}`])}let Lt=o=>c`${o} AND used_claim IS NULL AND expires_at > ${R}`,it=o=>c`(SELECT count(*) FROM challenges WHERE ${Lt(o)}) < ${qr}`,Mt=o=>({optional:c`DELETE FROM challenges WHERE ${o} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${R} ORDER BY expires_at LIMIT ${Kr})`}),Rr={issue({claimId:o,actor:s,tenant:r,site:l,purpose:p,digest:g,ttl:k,operationId:w=null,linkDigest:_=null}){S({actor:s,tenant:r,site:l,digest:g},{actor:"id",...b,digest:"digest"});let D=we(k,Z.challenge),C={claimId:o,event:"challenge."+p,tenant:r,site:l,subject:g,actor:{kind:"page",name:s}};if(p==="register"&&w===null)return S({linkDigest:_},{linkDigest:"digest"}),m(C,c`${ae(r,l,_)} AND ${it(c`link_digest = ${_}`)}`,x=>[Mt(x),c`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${g}, l.tenant, l.site, ${p}, l.digest, l.enrollment_revision, ${D}
            FROM registration_links l WHERE l.digest = ${_} AND ${x}`]);if(!["confirm","refuse"].includes(p)||_!==null)throw new Error("Invalid store input: purpose");return S({operationId:w},{operationId:"uuid"}),m(C,T(r,l,w,B(Xe,ze,c`o.enrollment_revision IS NOT NULL`,it(c`operation_id = ${w}`))),x=>[Mt(x),c`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${g}, o.tenant, o.site, ${p}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${D}
          FROM operations o WHERE o.id = ${w} AND ${x}`])},async retryAfter(o,s,{operationId:r=null,linkDigest:l=null}){if(S({tenant:o,site:s},b),r===null==(l===null))throw new Error("Invalid store input: operationId or linkDigest");r===null?S({linkDigest:l},{linkDigest:"digest"}):S({operationId:r},{operationId:"uuid"});let p=r===null?c`link_digest = ${l}`:c`operation_id = ${r}`;return(await f(c`SELECT min(expires_at) - ${R} AS wait FROM challenges
        WHERE tenant = ${o} AND site = ${s} AND ${Lt(p)} AND NOT ${it(p)}`)).wait},async startedWith({tenant:o,site:s,operationId:r,challengeDigest:l,credentialId:p}){return S({tenant:o,site:s,operationId:r,challengeDigest:l,credentialId:p},{...b,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await f(c`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${r} AND o.tenant = ${o} AND o.site = ${s}
          AND c.digest = ${l}
          AND a.actor = ${"passkey:"+p}`)!=null},confirm:o=>Ct("confirm",o),refuse:o=>Ct("refuse",o)},Ht=(o,s,r,l)=>c`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${r} AND r.tenant = ${o} AND r.site = ${s} AND r.state = 'pending' AND ${l})`,vr={get:(o,s,r)=>f(c`SELECT * FROM passkeys WHERE tenant = ${o}
      AND site = ${s} AND credential_id = ${r}`),list:(o,s)=>y(c`SELECT * FROM passkeys WHERE tenant = ${o} AND site = ${s} ORDER BY created, credential_id`),pending:(o,s)=>y(c`SELECT * FROM pending_registrations WHERE tenant = ${o} AND site = ${s}
      AND state = 'pending' AND expires_at > ${R} ORDER BY expires_at, id`),issueLink({claimId:o,actor:s,tenant:r,site:l,principal:p,digest:g,ttl:k}){S({actor:s,tenant:r,site:l,principal:p,digest:g},{actor:"id",...b,principal:"id",digest:"digest"});let w=we(k,Z.link);return m({claimId:o,event:"passkey.link",tenant:r,site:l,subject:g,actor:s},c`EXISTS (SELECT 1 FROM principals WHERE tenant = ${r} AND id = ${p})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${r} AND site = ${l} AND state = 'active')`,_=>[c`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${g}, e.tenant, e.site, ${p}, e.revision, ${w}
          FROM enrollments e WHERE e.tenant = ${r} AND e.site = ${l} AND ${_}`])},async register({claimId:o,tenant:s,site:r,linkDigest:l,challengeDigest:p,credentialId:g,publicKey:k,signCount:w,backupEligible:_,backupState:D,ttl:C}){S({tenant:s,site:r,linkDigest:l,challengeDigest:p,credentialId:g,publicKey:k,signCount:w,backupEligible:_,backupState:D},{...b,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let x=we(C,Z.registration),P=await pt(k);return m({claimId:o,event:"passkey.register",tenant:s,site:r,subject:o,actor:{kind:"link",name:l}},B(ae(s,r,l),c`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${p}
        AND c.purpose = 'register' AND c.link_digest = ${l} AND c.tenant = ${s} AND c.site = ${r}
        AND c.used_claim IS NULL AND c.expires_at > ${R})`),Q=>[It(p,o,Q),c`UPDATE registration_links SET used_claim = ${o}
          WHERE digest = ${l} AND used_claim IS NULL AND ${Q}`,c`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${o}, l.digest, l.tenant, l.site, l.principal, ${g}, ${k}, ${P},
            ${w}, ${Number(_)}, ${Number(D)}, l.enrollment_revision, ${x}, 'pending'
          FROM registration_links l WHERE l.digest = ${l} AND ${Q}`])},accept({claimId:o,actor:s,tenant:r,site:l,pendingId:p,code:g}){return S({actor:s,tenant:r,site:l,pendingId:p,code:g},{actor:"id",...b,pendingId:"uuid",code:"id"}),m({claimId:o,event:"passkey.accept",tenant:r,site:l,subject:p,actor:s},Ht(r,l,p,c`r.short_code = ${g} AND r.expires_at > ${R}
          AND ${O(r,l,c`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),k=>[c`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${p} AND state = 'pending' AND ${k}`,c`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${R}
            FROM pending_registrations r WHERE r.id = ${p} AND ${k}`])},refuse({claimId:o,actor:s,tenant:r,site:l,pendingId:p}){return S({actor:s,tenant:r,site:l,pendingId:p},{actor:"id",...b,pendingId:"uuid"}),m({claimId:o,event:"passkey.refuse",tenant:r,site:l,subject:p,actor:s},Ht(r,l,p,c`1 = 1`),g=>[c`UPDATE pending_registrations SET state = 'refused' WHERE id = ${p} AND ${g}`])},disable({claimId:o,actor:s,tenant:r,site:l,credentialId:p}){S({actor:s,tenant:r,site:l,credentialId:p},{actor:"id",...b,credentialId:"blob"});let g=c`tenant = ${r} AND site = ${l} AND credential_id = ${p}`;return m({claimId:o,event:"passkey.disable",tenant:r,site:l,subject:p,actor:s},c`EXISTS (SELECT 1 FROM passkeys WHERE ${g} AND enabled = 1)`,k=>[c`UPDATE passkeys SET enabled = 0 WHERE ${g} AND ${k}`])},enable({claimId:o,actor:s,tenant:r,site:l,credentialId:p,host:g}){S({actor:s,tenant:r,site:l,credentialId:p,host:g},{actor:"id",...b,credentialId:"blob",host:"host"});let k=c`k.tenant = ${r} AND k.site = ${l} AND k.credential_id = ${p}`,w=c`json_extract(r.subject, '$[2]')`;return m({claimId:o,event:"passkey.enable",tenant:r,site:l,subject:p,actor:s},c`EXISTS (SELECT 1 FROM passkeys k WHERE ${k} AND k.enabled = 0
          AND (SELECT ${w} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${g}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${w} <> ${g}
            AND r.at > k.created - ${Yr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,_=>[c`UPDATE passkeys AS k SET enabled = 1 WHERE ${k} AND ${_}`])}},Me=o=>c`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${o})`,$e=(o,s)=>c`UPDATE writer_authority SET generation = ${n+1}, phase = ${o}
    WHERE singleton = 1 AND ${s}`,He=(o,s)=>{if(S({other:o,snapshot:s},{other:"id",snapshot:"digest"}),o===t)throw new Error("Invalid store input: other");return JSON.stringify([o,s])},Dr={get:()=>f(c`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:o,actor:s}){return S({actor:s},{actor:"id"}),m({claimId:o,event:"writer.initialize",subject:t+"/1",actor:s},c`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,r=>[c`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${r}`],c`1 = 1`)},advance({claimId:o,actor:s,phase:r,idle:l=!1}){if(S({actor:s,idle:l},{actor:"id",idle:"flag"}),!["active","paused"].includes(r))throw new Error("Invalid store input: phase");return m({claimId:o,event:"writer."+r,subject:t+"/"+(n+1),actor:s},c`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${Vt} AND (${+!l} = 1 OR ${Qt})`,p=>[$e(r,p)],c`1 = 1`)}},Or={retire({claimId:o,actor:s,destination:r,snapshot:l,last:p}){return S({actor:s,last:p},{actor:"id",last:"digest"}),m({claimId:o,event:"writer.moved",subject:He(r,l),actor:s},c`${Vt} AND ${Qt} AND ${Be(p)}`,g=>[$e("paused",g),en(g)],Me("paused"))},open({claimId:o,actor:s,source:r,snapshot:l,last:p}){return S({actor:s,last:p},{actor:"id",last:"digest"}),m({claimId:o,event:"writer.open",subject:He(r,l),actor:s},c`${Ge} = 'store.restore' AND ${Be(p)}`,g=>[$e("active",g)],Me("paused"))},abandon({claimId:o,actor:s,source:r,snapshot:l,last:p,phase:g}){return S({actor:s,last:p},{actor:"id",last:"digest"}),m({claimId:o,event:"writer.abandoned",subject:He(r,l),actor:s},c`${Ge} IN ('store.restore', 'writer.open') AND ${Be(p)}`,k=>[$e("paused",k),en(k)],Me(g))},reclaim({claimId:o,actor:s,destination:r,snapshot:l,last:p}){return S({actor:s,last:p},{actor:"id",last:"digest"}),m({claimId:o,event:"writer.reclaimed",subject:He(r,l),actor:s},c`${Ge} = 'writer.moved' AND ${Be(p)}`,g=>[$e("active",g)],Me("paused"))}};async function xr(o){S({claimId:o},{claimId:"uuid"});try{let s=await f(c`SELECT event, subject FROM audit WHERE claim_id = ${o}`);return s?{kind:"won",claimId:o,event:s.event,subject:s.subject}:{kind:"unknown",claimId:o}}catch{return{kind:"unknown",claimId:o}}}let Ir={list:o=>y(c`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${o} ORDER BY a.seq`),async verify({pageSize:o=500,count:s=null}={}){S({pageSize:o},{pageSize:"positive"}),s!==null&&S({count:s},{count:"positive"});let r=ri,l=0;for(;;){let p=s===null?o:Math.min(o,s-r.count),g=await y(c`SELECT * FROM audit WHERE seq > ${l} ORDER BY seq LIMIT ${p}`);for(let k of g){let w=await ii(r,k);if(w.reason)return{ok:!1,seq:k.seq,claimId:k.claim_id,reason:w.reason};r=w,l=k.seq}if(r.count===s)return{ok:!0,...r};if(g.length<p)return s!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...r}}}};return{steps:Or,store:{auth:Xt((o,s)=>y({sql:o,params:s})," AND expires_at > "+R.sql),tenants:v,principals:W,sites:K,tokens:Y,grants:q,enrollments:ne,policies:oe,operations:I,approvals:re,challenges:Rr,passkeys:vr,writers:Dr,audit:Ir,resolve:xr}}}var ft=(e,t)=>ci(e,t).store;var Ie=Object.freeze([De]),ie=1024,di=36e5,V=(e,t)=>[e,{error:{kind:t}}];async function Se(e){let t=e.body?.getReader(),n=new Uint8Array(ie),i=0;for(;t;){let{done:a,value:d}=await t.read();if(a)break;if(i+d.length>ie)return t.cancel().catch(()=>{}),null;n.set(d,i),i+=d.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,i))}async function un(e,t){if(new URL(e.url).search)return V(400,"invalid_query");let n;try{n=await Se(e)}catch{return V(400,"invalid_request")}return n===null?V(413,"too_large"):t.includes(n)?null:V(400,"invalid_request")}async function li(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),i=>i.toString(16).padStart(2,"0")).join("")}async function pn(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var ht=(e,t)=>e?.required_action===N.testChange&&e.principal===t.principal;async function fn(e,{tenant:t,site:n,caller:i,request:a}){if(a.headers.get("content-type")!=="application/json")return V(415,"unsupported_media_type");let d=await un(a,Ie);if(d)return d;let u=a.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(u))return V(400,"invalid_idempotency_key");let h=await e.enrollments.get(t,n),E=await e.policies.get(t,n),y=await pn(e,e.operations.submit({claimId:J(),tenant:t,site:n,key:u,request:Ie[0],action:N.testChange,requesterDigest:i.digest,ttl:di,changeId:await li(i.principal,u),enrollmentRevision:h?.revision??1,policyRevision:E?.revision??1}));if(y.kind==="won")return[201,{operationId:y.claimId,state:"queued"}];if(y.kind==="existing")return[200,{operationId:y.operation.id,state:y.operation.state}];if(y.kind==="limited")return[...V(429,"limited"),{"retry-after":String(Math.ceil(y.retryAfter/1e3))}];let f={conflict:409,refused:409,unsupported:409}[y.kind];return f?V(f,y.kind):V(503,"store_unavailable")}async function hn(e,{tenant:t,site:n,id:i,caller:a,request:d}){let u=await un(d,[""]);if(u)return u;let h=await e.operations.get(t,n,i);if(!ht(h,a))return V(404,"not_found");let E=[200,{operationId:i,state:"cancelled"}];if(h.state==="cancelled")return E;let{kind:y}=await pn(e,e.operations.cancel({claimId:J(),tenant:t,site:n,operationId:i,requesterDigest:a.digest}));return y==="won"?E:y==="refused"?V(409,"refused"):V(503,"store_unavailable")}var ui=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,pi={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},mt=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function An(e){let t=ui.exec(new URL(e.url).pathname);if(!(!t||e.method!==pi[t[2]]))return{tenant:t[1],name:t[2]}}var gn=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],gt=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],z=(e,t)=>[e,{error:{kind:t}}],kn=(e,t)=>{let n=e.filter(i=>i.action===t);return{tenantWide:n.some(i=>i.site===null),sites:[...new Set(n.map(i=>i.site).filter(i=>i!==null))].sort()}};function fi(e,t,{auth:n,siteStatus:i,writeStore:a,preflight:d,siteAdd:u,versions:h}){let E={[N.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!i,"site"]],[N.preflight]:[["site.add.preflight",!!d?.available(t),"tenant"]],[N.operationsRead]:[["operations.read",!0,"site"]],[N.testChange]:[["operations.test_change",!!a,"site"]],[N.siteAdd]:[["site.add",!!u?.available(t),"tenant"]],[N.siteAddApprove]:[["site.add.approve",!!u?.available(t),"tenant"]]},y=[];for(let f of[...new Set(e.map(A=>A.action))].sort()){let A=kn(e,f);for(let[m,b,T]of E[f]??[[f,!1]]){let v=b?T==="tenant"&&!A.tenantWide?"tenant_grant_needed":T==="site"&&!A.sites.length?"site_grant_needed":void 0:"not_served";y.push({capability:m,action:f,...A,support:v?"unavailable":"available",...v&&{reason:v}})}}return{capabilities:y,...h&&{versions:h}}}async function hi(e,t,n){if(new URL(e.url).search)return z(400,"invalid_query");if(!n?.available(t))return z(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return z(415,"unsupported_media_type");let i,a;try{i=await Se(e)}catch{return z(400,"invalid_input")}if(i===null)return[413,{error:{kind:"too_large",limit:ie}}];if(!mt.test(i))return z(400,"invalid_input");try{a=JSON.parse(i)}catch{return z(400,"invalid_input")}let d=await n.run(t,{name:a.name},{signal:e.signal});return d.kind==="preflight"?[200,{kind:"preflight",...d.result}]:d.kind==="invalid_input"?z(400,"invalid_input"):d.kind==="limited"?z(429,"limited"):z(503,d.kind==="busy"?"busy":"unavailable")}async function Nn(e,t,n){let{auth:i,preflight:a,ready:d}=n,{tenant:u,name:h}=e;try{await d()}catch{return z(503,"store_unavailable")}if(h==="preflights/site-add"){let f=await ue(i,gn(t),{tenant:u,site:null,action:N.preflight});if(!f.allowed)return gt(f);try{return await hi(t,u,a)}catch{return z(503,"unavailable")}}let E=await Ue(i,gn(t),u);if(!E.allowed)return gt(E);let y=kn(E.grants,N.siteRead);if(h==="sites"&&!y.tenantWide&&!y.sites.length)return gt({kind:"forbidden"});if(new URL(t.url).search||t.body)return z(400,"invalid_query");if(h==="capabilities")return[200,fi(E.grants,u,n)];if(typeof i.sites!="function")return z(501,"capability_unavailable");try{return[200,{sites:(await i.sites(u)).filter(({id:A})=>y.tenantWide||y.sites.includes(A)).map(({id:A,state:m})=>({siteId:A,state:m}))}]}catch{return z(503,"store_unavailable")}}var he={type:"string"},mn=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),En=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),yn={403:{description:"Refused"},503:{description:"Store unavailable"}},bn={name:"tenant",in:"path",required:!0,schema:he};function wn(e){let t="/api/v1/tenants/{tenant}/",n={type:"object",additionalProperties:!1,required:["cli"],properties:{cli:he,nodejs:he},description:"The pinned CLI version and the Node version. Only a host that runs the CLI gives them"},i=(d,u)=>({get:{operationId:d,parameters:[bn],security:[{bearer:[]}],responses:{200:En("Success",u),400:{description:"Unexpected query or request body"},...yn}}}),a={[t+"capabilities"]:i("listCapabilities",{type:"object",additionalProperties:!1,required:["capabilities"],properties:{versions:n,capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:he,action:he,tenantWide:{type:"boolean"},sites:{type:"array",items:he},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}}}),[t+"sites"]:i("listSites",mn({sites:{type:"array",items:mn({siteId:he,state:{enum:["pending","active"],description:"pending: an add holds this name, and the site is not ready"}})}}))};return e&&(a[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[bn],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:En("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...yn,413:{description:"Body above "+ie+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),a}var gi=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/site-adds(?:\/([a-zA-Z0-9_-]+)(?:\/(approve|cancel))?)?$/,mi=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,Ei=/^\s*\{\s*"digest"\s*:\s*"[0-9a-f]{64}"\s*\}\s*$/,vn=/^[A-Za-z0-9_-]{1,128}$/,At="from_operator";function Dn(e){let t=gi.exec(new URL(e.url).pathname);if(!t)return;let[,n,i,a]=t,d=i===void 0?"submit":a??"lookup";return e.method===(d==="lookup"?"GET":"POST")?{tenant:n,id:i,name:d}:void 0}var yi=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],H=(e,t)=>[e,{error:{kind:t}}],kt=()=>H(503,"store_unavailable"),_e=()=>H(404,"not_found");async function bi(e,t,n){let{tenant:i,name:a}=e,d=yi(t);if(a==="submit"||a==="approve"){let h=a==="submit"?N.siteAdd:N.siteAddApprove,E=await ue(n,d,{tenant:i,site:null,action:h});return E.allowed?{digest:E.digest,holds:!0}:E.kind==="store_unavailable"?{reply:kt()}:{reply:a==="submit"?H(403,"forbidden"):_e()}}let u=await Ue(n,d,i);return u.allowed?{digest:u.digest,holds:u.grants.some(h=>h.site===null&&(h.action===N.siteAdd||h.action===N.siteAddApprove))}:{reply:u.kind==="store_unavailable"?kt():_e()}}async function Sn(e,t){if(e.headers.get("content-type")!=="application/json")return{reply:H(415,"unsupported_media_type")};let n;try{n=await Se(e)}catch{return{reply:H(400,"invalid_input")}}if(n===null)return{reply:[413,{error:{kind:"too_large",limit:ie}}]};if(!t.test(n))return{reply:H(400,"invalid_input")};try{return{body:JSON.parse(n)}}catch{return{reply:H(400,"invalid_input")}}}function Et(e){return e==="invalid_input"?H(400,"invalid_input"):e==="not_found"?_e():["refused","conflict","unsupported"].includes(e)?H(409,e==="conflict"?"conflict":"refused"):H(503,e==="busy"||e==="unknown"?e:"unavailable")}var Ai={async submit({tenant:e},t,n,i){if(!n.available(e))return H(501,"capability_unavailable");let{body:a,reply:d}=await Sn(t,mt);if(d)return d;let u=t.headers.get("idempotency-key")??"";if(!vn.test(u))return H(400,"invalid_idempotency_key");let h=await n.submit(i,e,a.name,u);return h.kind==="limited"?[429,{error:{kind:"limited"}},{"retry-after":String(Math.ceil(h.retryAfter/1e3))}]:h.kind!=="submitted"&&h.kind!=="existing"?Et(h.kind):[h.kind==="submitted"?201:200,{kind:h.kind,operationId:h.operationId,state:h.state,digest:h.digest}]},async approve({tenant:e,id:t},n,i,a){if(!i.available(e))return H(501,"capability_unavailable");if(!mi.test(t))return _e();let{body:d,reply:u}=await Sn(n,Ei);if(u)return u;let h=await i.approve(a,e,t,d.digest);return h.kind!=="started"?Et(h.kind):[202,{kind:"started",operationId:h.operationId,credentials:At}]},async lookup({tenant:e,id:t},n,i,a){let d=await i.lookup(a,e,t);if(d.kind!=="add")return _e();let{operationId:u,site:h,state:E,steps:y,created:f,updated:A,expiresAt:m}=d;return[200,{kind:"add",operationId:u,site:h,state:E,digest:d.digest,steps:y,created:f,updated:A,expiresAt:m,credentials:At}]},async cancel({tenant:e,id:t},n,i,a){let d;try{d=await Se(n)}catch{return H(400,"invalid_input")}if(d!=="")return H(400,"invalid_input");let u=await i.cancel(a,e,t);return u.kind==="cancelled"?[200,{operationId:u.operationId,state:"cancelled"}]:Et(u.kind)}};async function On(e,t,{auth:n,siteAdd:i,ready:a}){try{await a()}catch{return kt()}let d=await bi(e,t,n);if(d.reply)return d.reply;if(new URL(t.url).search)return H(400,"invalid_query");if(!i)return d.holds?H(501,"capability_unavailable"):_e();try{return await Ai[e.name](e,t,i,d.digest)}catch{return H(503,e.name==="lookup"?"unavailable":"unknown")}}var ge={type:"string"},yt={type:"string",pattern:"^[0-9a-f]{64}$"},Te=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),Ce=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),Tn=e=>({name:e,in:"path",required:!0,schema:ge}),_n=e=>({required:!0,content:{"application/json":{schema:e}}}),Ke={400:{description:"Unexpected query or input"},501:{description:"This service cannot run an add"},503:{description:"Service or store unavailable, busy, or the result is not known. After unknown, look up the operation or send the same key again"}},bt={description:"No such operation, no grant for it, or another tenant. One reply for all"},$n={413:{description:"Body above "+ie+" bytes"},415:{description:"Content type is not application/json"}},Rn={const:At,description:"The operator gives the site URL and the credentials"};function xn(){let e="/api/v1/tenants/{tenant}/site-adds",t=(a,d,u,h)=>({operationId:a,parameters:[Tn("tenant"),...d],security:[{bearer:[]}],responses:u,...h}),n=Tn("operationId"),i=a=>Te({kind:{const:a},operationId:ge,state:ge,digest:yt});return{[e]:{post:t("submitSiteAdd",[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:vn.source}}],{201:Ce("Queued. Another person must approve it",i("submitted")),200:Ce("The operation of an earlier request with this key",i("existing")),...Ke,403:{description:"Refused"},...$n,409:{description:"The name is taken or not allowed, or another request has this key"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}},{requestBody:_n(Te({name:{type:"string",pattern:"^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$"}}))})},[e+"/{operationId}"]:{get:t("getSiteAdd",[n],{200:Ce("The state of the add",Te({kind:{const:"add"},operationId:ge,site:ge,state:{enum:["queued","running","completed","refused","failed","partial","unknown","cancelled","expired"]},digest:yt,steps:{type:"array",items:{enum:Pe},description:"What the run can have made at the provider"},created:{type:"integer"},updated:{type:"integer"},expiresAt:{type:["integer","null"]},credentials:Rn})),...Ke,404:bt})},[e+"/{operationId}/approve"]:{post:t("approveSiteAdd",[n],{202:Ce("The run started. Look up its state",Te({kind:{const:"started"},operationId:ge,credentials:Rn})),...Ke,404:bt,...$n,409:{description:"Refused: the requester, a wrong digest, or not queued"}},{summary:"A second person approves the change with this digest",requestBody:_n(Te({digest:yt}))})},[e+"/{operationId}/cancel"]:{post:t("cancelSiteAdd",[n],{200:Ce("Cancelled. Nothing was started",Te({operationId:ge,state:{const:"cancelled"}})),...Ke,404:bt,409:{description:"Refused: not queued, or not the requester. No signal goes to a run"}},{summary:"The requester stops a queued add. The body is empty"})}}}var In=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`;var Hn="([A-Za-z0-9_-]{1,256})";var Wn=new RegExp("^/passkeys/register/"+Hn+"/"+Hn+"$");async function jn(e,{tenant:t,site:n,operationId:i}){try{let a=await e.operations.get(t,n,i);if(a?.required_action!==N.testChange)return{kind:"refused"};if(a.state==="completed")return{kind:"completed"};if(a.state!=="running")return{kind:"refused"};let{kind:d}=await e.operations.completeTest({claimId:J(),tenant:t,site:n,operationId:i,runClaimId:a.run_claim});return d==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,i)).state==="completed"?"completed":d}}catch{return{kind:"unavailable"}}}var le=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},$=(e,t)=>{if(!e)throw new le(t)};function Ee(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function me(e){$(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return $(Ee(t)===e,"malformed"),t}var Fn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),wt=(e,t)=>e.length===t.length&&e.every((n,i)=>n===t[i]);function Ye(e,t,n){$(n<8&&t<e.length,"malformed");let i=e[t]>>5,a=e[t]&31,d=t+1,u=a;if(i===7)return $(a>=20&&a<=22,"malformed"),[[!1,!0,null][a-20],d];if(a>=24){$(a<=26,"malformed");let y=1<<a-24;$(d+y<=e.length,"malformed"),u=0;for(let f of e.subarray(d,d+y))u=u*256+f;$(u>=[24,256,65536][a-24],"malformed"),d+=y}if(i===0)return[u,d];if(i===1)return[-1-u,d];if(i===2||i===3){$(u<=e.length-d,"malformed");let y=e.subarray(d,d+u);return[i===2?y:Pn(y),d+u]}$(i!==6,"malformed");let h=()=>{let[y,f]=Ye(e,d,n+1);return d=f,y};if(i===4){let y=[];for(let f=0;f<u;f++)y.push(h());return[y,d]}let E=new Map;for(let y=0;y<u;y++){let f=h();$(["string","number"].includes(typeof f)&&!E.has(f),"malformed"),E.set(f,h())}return[E,d]}function Un(e){let[t,n]=Ye(e,0,0);return $(n===e.length,"malformed"),t}function Pn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new le("malformed")}}function Bn(e,{type:t,challenge:n,origin:i}){let a=Pn(e),d;try{d=JSON.parse(a)}catch{throw new le("malformed")}$(d!==null&&typeof d=="object"&&!Array.isArray(d)&&JSON.stringify(d)===a.replaceAll("\\/","/"),"malformed"),$(d.type===t,"type"),$(typeof n=="string"&&n.length>0&&d.challenge===n,"challenge"),$(typeof i=="string"&&d.origin===i,"origin"),$((d.crossOrigin===void 0||d.crossOrigin===!1)&&d.topOrigin===void 0,"cross_origin")}async function zn(e,t,n){$(e.length>=37,"malformed"),$(typeof t=="string"&&t.length>0&&wt(e.subarray(0,32),await Fn(new TextEncoder().encode(t))),"rp_id");let i=e[32];$(i&1,"user_presence"),$(i&4,"user_verification");let a=!!(i&8),d=!!(i&16);$(a||!d,"backup_flags");let u=new DataView(e.buffer,e.byteOffset).getUint32(33);$(!!(i&64)===n,"malformed");let h={signCount:u,backupEligible:a,backupState:d},E=37;if(n){$(e.length>=55,"malformed");let y=e[53]*256+e[54];E=55+y,$(y>=1&&y<=1023&&E<e.length,"credential_id"),h.credentialId=e.subarray(55,E);let[,f]=Ye(e,E,0);h.publicKey=e.subarray(E,f),E=f}if(i&128){let[y,f]=Ye(e,E,0);$(y instanceof Map,"malformed"),E=f}return $(E===e.length,"malformed"),h}var Nt=2n**256n-2n**224n+2n**192n+2n**96n-1n,ki=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,qn=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Ni(e,t){return e<Nt&&t<Nt&&(t*t-e*e*e+3n*e-ki)%Nt===0n}async function Xn(e){let t=Un(e);$(t instanceof Map,"public_key");let n=(E,y)=>{let f=t.get(E);return $(f instanceof Uint8Array&&(y===void 0||f.length===y),"public_key"),f},i=t.get(3);$(i===-7||i===-257,"algorithm");let a,d,u,h;if(i===-7){$(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let E=n(-2,32),y=n(-3,32);$(Ni(qn(E),qn(y)),"public_key"),a="raw",d=Uint8Array.from([4,...E,...y]),u={name:"ECDSA",namedCurve:"P-256"}}else{let E=n(-1),y=n(-2);h=E.length,$(t.size===4&&t.get(1)===3&&E.length>=256&&E.length<=512&&E[0]>=(E.length===256?128:1)&&E.at(-1)%2===1&&wt(y,[1,0,1]),"public_key"),a="jwk",d={kty:"RSA",n:Ee(E),e:Ee(y)},u={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:i,signatureLength:h,key:await crypto.subtle.importKey(a,d,u,!1,["verify"])}}catch{throw new le("public_key")}}function wi(e){let t=new Uint8Array(64);$(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let i of[32,64]){let a=e[n+1],d=e.subarray(n+2,n+2+a);$(e[n]===2&&a>=1&&a<=33&&d.length===a,"signature");let u=d[0]===0;$(d[0]<128&&(u?a>1&&d[1]>=128:a<=32),"signature");let h=u?d.subarray(1):d;t.set(h,i-h.length),n+=2+a}return $(n===e.length,"signature"),t}async function Si(e,t,n){let{algorithm:i,signatureLength:a,key:d}=await Xn(e),u;i===-7?u=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},d,wi(t),n):($(t.length===a,"signature"),u=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",d,t,n)),$(u===!0,"signature")}async function Gn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:i,origin:a,rpId:d}){Bn(me(t),{type:"webauthn.create",challenge:i,origin:a});let u=Un(me(n));$(u instanceof Map&&u.size===3&&typeof u.get("fmt")=="string"&&u.get("attStmt")instanceof Map&&u.get("authData")instanceof Uint8Array,"malformed");let h=await zn(u.get("authData"),d,!0);return $(wt(h.credentialId,me(e)),"credential_id"),await Xn(h.publicKey),{credentialId:e,publicKey:Ee(h.publicKey),signCount:h.signCount,backupEligible:h.backupEligible,backupState:h.backupState}}async function Jn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:i,challenge:a,origin:d,rpId:u,passkey:h}){$(typeof h?.credentialId=="string"&&e===h.credentialId,"credential_id");let E=me(t),y=me(n);Bn(E,{type:"webauthn.get",challenge:a,origin:d});let{signCount:f,backupEligible:A,backupState:m}=await zn(y,u,!1);$(A===h.backupEligible,"backup_flags");let b=new Uint8Array(y.length+32);return b.set(y),b.set(await Fn(E),y.length),await Si(me(h.publicKey),me(i),b),$(f>h.signCount||f===0&&h.signCount===0,"counter"),{signCount:f,backupState:m}}var Ti=Object.freeze(["register","confirm","refuse"]),_i=Ti.slice(1),St=()=>Ee(crypto.getRandomValues(new Uint8Array(32))),Yn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),ye=async e=>Array.from(await Yn(e),t=>t.toString(16).padStart(2,"0")).join(""),Ze=/^[A-Za-z0-9_-]{43}$/,Kn=/^[A-Za-z0-9_-]{1,256}$/,$i=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function Tt(e,t,...n){return Ee(await Yn(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Ri(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var et=class extends Error{},X=(e,t)=>{if(!e)throw new et(t)},Ve=e=>async t=>{try{return await e(t)}catch(n){return n instanceof et?{kind:"refused",reason:n.message}:n instanceof le?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function Zn({store:e,origin:t,rpId:n,accepts:i=[N.testChange]}){let a=new URL(t);if(a.origin!==t||a.hostname!==n||a.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function d(f){let A=await f;return A.kind==="unknown"&&(A=await e.resolve(A.claimId)),A.kind}async function u(f,A,m,b){let T=await d(f);if(T==="won")return null;if(T!=="refused")return{kind:T};let v=await e.challenges.retryAfter(A,m,b);return X(v!==null,"store"),{kind:"limited",retryAfter:v}}async function h(f,A){X(Kn.test(f)&&Kn.test(A),"input");let m=await e.enrollments.get(f,A);return X(m?.state==="active","enrollment"),X(Ri(m.admin_origin,n),"admin_host"),m}async function E(f,A,m,b){X(_i.includes(b),"purpose"),X($i.test(m),"input");let T=await e.operations.get(f,A,m);return X(T&&i.includes(T.required_action),"operation"),T}let y=(f,A,m)=>Tt(f,A,m.tenant,m.site,m.id,m.digest,m.enrollment_revision,m.policy_revision);return Object.freeze({origin:t,beginRegistration:Ve(async({tenant:f,site:A,link:m})=>{X(Ze.test(m),"input");let b=await h(f,A),T=St(),v=await ye(m),j=await Tt(T,"register",f,A,v),W=await u(e.challenges.issue({claimId:J(),actor:"passkey-page",tenant:f,site:A,purpose:"register",digest:await ye(j),linkDigest:v,ttl:Z.challenge}),f,A,{linkDigest:v});return W||{kind:"ok",nonce:T,adminOrigin:b.admin_origin,options:{challenge:j,rp:{id:n,name:"Pagefeather management at "+a.host},user:{id:St(),name:A,displayName:A},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:Z.challenge}}}),finishRegistration:Ve(async({tenant:f,site:A,link:m,nonce:b,credentialId:T,clientDataJSON:v,attestationObject:j})=>{X(Ze.test(m)&&Ze.test(b),"input"),await h(f,A);let W=await ye(m),K=await Tt(b,"register",f,A,W),Y=await Gn({credentialId:T,clientDataJSON:v,attestationObject:j,challenge:K,origin:t,rpId:n}),G=J(),q=await d(e.passkeys.register({claimId:G,tenant:f,site:A,linkDigest:W,challengeDigest:await ye(K),...Y,ttl:Z.registration}));return X(q!=="refused","store"),q!=="won"?{kind:q}:{kind:"ok",pendingId:G,shortCode:await pt(Y.publicKey)}}),beginDecision:Ve(async({tenant:f,site:A,operationId:m,purpose:b})=>{let T=await h(f,A),v=await E(f,A,m,b),j=await e.policies.get(f,A),W=St(),K=await y(W,b,v),Y=await u(e.challenges.issue({claimId:J(),actor:"passkey-page",tenant:f,site:A,purpose:b,digest:await ye(K),operationId:m,ttl:Z.challenge}),f,A,{operationId:m});return Y||{kind:"ok",nonce:W,options:{challenge:K,rpId:n,allowCredentials:[],userVerification:"required",timeout:Z.challenge},change:{operationId:m,changeId:v.change_id,action:v.required_action,request:JSON.parse(v.request),digest:v.digest,created:v.created,expiresAt:v.expires_at,adminOrigin:T.admin_origin,onePersonConfirms:j?.self_confirm===1}}}),finishDecision:Ve(async({tenant:f,site:A,operationId:m,purpose:b,nonce:T,credentialId:v,clientDataJSON:j,authenticatorData:W,signature:K})=>{X(Ze.test(T),"input");let Y=await h(f,A),G=await E(f,A,m,b),q=await e.passkeys.get(f,A,v);X(q?.enabled===1,"passkey");let ne=await y(T,b,G),oe=b==="confirm"&&G.required_action===N.testChange&&["running","completed"].includes(G.state),{signCount:ce,backupState:de}=await Jn({credentialId:v,clientDataJSON:j,authenticatorData:W,signature:K,challenge:ne,origin:t,rpId:n,passkey:{credentialId:q.credential_id,publicKey:q.public_key,signCount:oe?0:q.sign_count,backupEligible:q.backup_eligible===1}});if(oe)X(await e.challenges.startedWith({tenant:f,site:A,operationId:m,challengeDigest:await ye(ne),credentialId:v}),"store");else{b==="confirm"&&await e.operations.completeLeftTest({tenant:f,site:A});let I=await d(e.challenges[b]({claimId:J(),tenant:f,site:A,operationId:m,challengeDigest:await ye(ne),credentialId:v,signCount:ce,backupState:de}));if(X(I!=="refused","store"),I!=="won")return{kind:I}}let U="refused";return b==="confirm"&&(U=(await jn(e,{tenant:f,site:A,operationId:m})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:m,changeId:G.change_id,state:U,final:U!=="running",adminOrigin:Y.admin_origin}})})}var vi={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},Vn=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),se=(e,t)=>Vn(vi[e],{error:{kind:e,retryAfter:t}}),Qn=()=>se("unavailable"),Di=16384;async function Oi(e){let t=e.body?.getReader(),n=[],i=0;for(;t;){let{done:u,value:h}=await t.read();if(u)break;if(i+=h.length,i>Di)return t.cancel().catch(()=>{}),null;n.push(h)}let a=new Uint8Array(i),d=0;for(let u of n)a.set(u,d),d+=u.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(a)}var Qe=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(i,{flow:a,params:{tenant:d,site:u}}){if(i.method!=="POST")return se("method_not_allowed");if(i.headers.has("authorization")||new URL(i.url).search)return se("invalid_request");if(i.headers.get("sec-fetch-site")!=="same-origin"||i.headers.get("origin")!==a.origin)return se("wrong_origin");if(i.headers.get("content-type")!=="application/json")return se("unsupported_media_type");let h;try{let A=await Oi(i);if(A===null)return se("too_large");if(h=JSON.parse(A),JSON.stringify(h)!==A||Object.keys(h).sort().join()!==[...n].sort().join()||!Object.values(h).every(m=>typeof m=="string"))return se("invalid_request")}catch{return se("invalid_request")}let E=await a[t]({...h,tenant:d,site:u});if(E.kind!=="ok")return se(E.kind,E.retryAfter);let{kind:y,...f}=E;return Vn(200,f)}}),er=Object.freeze([Qe("registration/begin","beginRegistration",["link"]),Qe("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Qe("decision/begin","beginDecision",["operationId","purpose"]),Qe("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var xi=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),_t="text/javascript; charset=utf-8",Ii=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",In]],["/assets/pages/ui.js",[_t,Cn]],["/assets/pages/register.js",[_t,Ln]],["/assets/pages/confirm.js",[_t,Mn]]]),Ci={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},be=e=>String(e).replace(/[&<>"']/g,t=>Ci[t]);function nr({title:e,module:t,data:n,main:i}){let a=Object.entries(n).map(([d,u])=>" data-"+d+'="'+be(u)+'"');return`<!doctype html>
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
${i}
</main>
</body>
</html>
`}var rr=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",ir=(e,t)=>`<dt>Tenant</dt><dd class="stored">${be(e)}</dd>
<dt>Site</dt><dd class="stored">${be(t)}</dd>`,Li=(e,t,n)=>nr({title:"Register a passkey",module:"register.js",data:{api:rr(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${be(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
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
</section>`}),tt="([A-Za-z0-9_-]{1,256})",Hi="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Wi=new RegExp("^/changes/"+tt+"/"+tt+"/"+Hi+"$"),ji=er.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",tt).replace("{site}",tt)+"$")})),ar=(e,t)=>new Response(t,{headers:{...xi,"content-type":e}}),tr=e=>ar("text/html; charset=utf-8",e);function sr({flow:e,ready:t=async()=>{}}){return async n=>{let i=new URL(n.url).pathname;for(let{route:u,pattern:h}of ji){let E=h.exec(i);if(E){try{await t()}catch{return Qn()}return await u.handle(n,{flow:e,params:{tenant:E[1],site:E[2]}})}}if(n.method!=="GET")return null;let a=Ii.get(i);if(a)return ar(...a);let d=Wn.exec(i);return d?tr(Li(e,d[1],d[2])):(d=Wi.exec(i),d?tr(Mi(d[1],d[2],d[3])):null)}}var dr=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:N.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:N.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:N.operationsRead,operationId:"getOperation"}],qi={operationId:{type:"string"},state:{type:"string"}},or={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+ie+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},$t=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:qi}}}}),Fi=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+Ie.join(" or "),enum:Ie.map(e=>JSON.parse(e))}}}},responses:{...or,200:$t("The operation of an earlier request with this key"),201:$t("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{...or,200:$t("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function Ui({writes:e=!1,preflight:t,adds:n=!1}={}){let i={};for(let a of dr){let d=[...a.path.matchAll(/\{(\w+)\}/g)].map(u=>({name:u[1],in:"path",required:!0,schema:{type:"string"}}));a.path.endsWith("/operations")&&d.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),i[a.path]={[a.method.toLowerCase()]:{operationId:a.operationId,parameters:d,security:a.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}i["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(i,wn(t),n?xn():{});for(let{path:a,parameters:d,...u}of e?Fi:[]){let h=[...a.matchAll(/\{(\w+)\}/g)].map(E=>({name:E[1],in:"path",required:!0,schema:{type:"string"}}));i[a]={...i[a],post:{parameters:[...h,...d],security:[{bearer:[]}],...u}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:i}}function cr(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?Oe(JSON.parse(e.result)):null),n}function L(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function lr({auth:e,operations:t,siteStatus:n,preflight:i,writeStore:a,siteAdd:d,versions:u,origin:h,ready:E=async()=>{}}){let y=a&&h?.rpId?sr({flow:Zn({store:a,origin:h.origin,rpId:h.rpId}),ready:E}):void 0,f=async(b,T,v,j)=>{let W=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(b.headers.get("authorization")??"")?.[1];return ue(e,W,{tenant:T,site:v,action:j})},A=async(...b)=>{try{await E()}catch{return{allowed:!1,kind:"store_unavailable"}}return f(...b)},m=({kind:b})=>L({unauthenticated:401,forbidden:403,store_unavailable:503}[b]??503,{error:{kind:b}});return async b=>{let T=await y?.(b);if(T)return T;let v=new URL(b.url).pathname;if(b.method==="GET"&&v==="/api/v1/health")return L(200,{version:"1",status:"ok"});if(b.method==="GET"&&v==="/api/v1/openapi.json")return L(200,Ui({writes:!!a,preflight:i?.schema,adds:!!d?.live}));let j=An(b);if(j)return L(...await Nn(j,b,{auth:e,siteStatus:n,writeStore:a,preflight:i,siteAdd:d,versions:u,ready:E}));let W=Dn(b);if(W)return L(...await On(W,b,{auth:e,siteAdd:d,ready:E}));let K=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(v);if(b.method==="GET"&&K){let[,U,I]=K,re=dr.find(ae=>ae.path.endsWith("/status")),O=await A(b,U,I,re.action);if(!O.allowed)return m(O);if(new URL(b.url).search||b.body)return L(400,{error:{kind:"invalid_query"}});if(!n)return L(503,{error:{kind:"unavailable"}});try{let ae=await n(U,I,{signal:b.signal,principal:O.principal,digest:O.digest});return ae.kind==="not_found"?L(404,{error:{kind:"not_found"}}):ae.kind!=="status"?L(503,{error:{kind:ae.kind}}):L(200,ae)}catch{return L(503,{error:{kind:"unavailable"}})}}let Y=a&&b.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(v);if(Y){let[,U,I,re]=Y,O=await A(b,U,I,N.testChange);if(!O.allowed)return m(O);try{return L(...await(re?hn:fn)(a,{tenant:U,site:I,id:re,caller:O,request:b}))}catch{return L(503,{error:{kind:"store_unavailable"}})}}let G=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(v);if(b.method!=="GET"||!G)return L(404,{error:{kind:"not_found"}});let[,q,ne,oe]=G,ce=await A(b,q,ne,N.operationsRead),de=a&&oe&&ce.kind==="forbidden"?await f(b,q,ne,N.testChange):ce;if(!de.allowed)return m(de);try{if(oe){let O=await t.get(q,ne,oe);return O&&(ce.allowed||ht(O,de))?L(200,cr(O,!0)):L(404,{error:{kind:"not_found"}})}let U=new URL(b.url).searchParams,I=U.get("limit");if([...U.keys()].some(O=>!["limit","cursor"].includes(O))||I!==null&&!/^[0-9]{1,3}$/.test(I))return L(400,{error:{kind:"invalid_query"}});let re;try{re=await t.historyPage(q,ne,{limit:I===null?50:Number(I),cursor:U.get("cursor")})}catch(O){if(["Invalid limit","Invalid cursor"].includes(O.message))return L(400,{error:{kind:"invalid_query"}});throw O}return L(200,{operations:re.operations.map(O=>cr(O)),nextCursor:re.nextCursor})}catch{return L(503,{error:{kind:"store_unavailable"}})}}}function Pi(){let e=new Map,t=0;return{take(n){let i=e.get(n)??0;if(t>=4||i>=2)return null;t++,e.set(n,i+1);let a=!1;return()=>{a||(a=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function ur(e,{share:t=!0,pool:n=Pi()}={}){let i=new Map;return async(a,d,{signal:u,principal:h,digest:E}={})=>{let y=JSON.stringify([a,d]);if(u?.aborted)return{kind:"unknown"};let f=i.get(y);if(!f){let b=n.take(a);if(!b)return{kind:"busy"};f=Object.assign(new Set,{release:b}),i.set(y,f)}if(f.size>=32||[...f].some(b=>b.controller.signal.aborted))return{kind:"busy"};let A=t?f.values().next().value:void 0;if(!A){let b=new AbortController,T=Promise.resolve().then(()=>e(a,d,{signal:b.signal,principal:h,digest:E})).finally(()=>{f.delete(A),f.size===0&&(i.delete(y),f.release())});A={controller:b,promise:T,callers:0},f.add(A)}A.callers++;let m;try{if(!u)return await A.promise;let b=new Promise(T=>{m=()=>T({kind:"unknown"}),u.addEventListener("abort",m,{once:!0}),u.aborted&&m()});return await Promise.race([A.promise,b])}finally{m&&u.removeEventListener("abort",m),A.callers--,A.callers===0&&u?.aborted&&A.controller.abort()}}}var Bi=["completed","failed","refused","partial"],zi=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function pr(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==Bi[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!zi.includes(n.error?.kind)))return{kind:"unknown"};let i={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(i.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:i}}var Xi=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function Rt({auth:e,operations:t,executor:n,revision:i,writeStore:a,origin:d,ready:u}={}){let h=Xi(i)&&typeof n?.status=="function"?ur(async(y,f,{signal:A,principal:m,digest:b})=>{let T=await n.status({tenant:y,site:f,principal:m,digest:b,command:"site status",revision:i},{signal:A});return pr(T,f)},{share:!1}):void 0;return lr({auth:e,operations:t,siteStatus:h&&((y,f,A)=>h(y,f,{...A,signal:AbortSignal.any([A.signal,AbortSignal.timeout(12e3)])})),writeStore:a,origin:d,ready:u})}var Gi="private, no-store, no-cache, max-age=0",Ji={"cache-control":Gi,"cdn-cache-control":"no-store","surrogate-control":"no-store"},Ki={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},Yi="max-age=31536000",nt="PF_MANAGEMENT_WRITES",fr="test-change",rt=e=>e===fr,hr=(e,t)=>!e||rt(t)?e:Jt(e),Zi=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function vt(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!Zi.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function gr(e,t=!1){let n=new Headers(e.headers);for(let[i,a]of Object.entries(Ji))n.set(i,a);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",Yi);for(let[i,a]of Object.entries(Ki))n.has(i)||n.set(i,a);return new Response(e.body,{status:e.status,headers:n})}function Le(e,t,n){return gr(Response.json({error:{kind:t}},{status:e}),n)}function mr({origin:e,handler:t,accepts:n=()=>!0}){let i=e?.origin.startsWith("http:");return async a=>{if(!e)return Le(503,"origin_not_configured");let d=null;try{d=new URL(a.url).origin}catch{}if(d!==e.origin||!n(a))return Le(421,"wrong_origin",i);try{return gr(await t(a),i)}catch{return Le(503,"unavailable",i)}}}function Er(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function yr(e,t){return e&&t?Er(t(e)):{}}var Vi="self-checked";function br({ready:e,...t}){return e===Vi?t:Er({...t,ready:e})}var Dt="PF_MANAGEMENT_STORE_ID",Ot="PF_MANAGEMENT_GENERATION";var Ar="DB",kr="PF_MANAGEMENT_ORIGIN",Nr=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var xt=3,Qi="5491401441bd3b55c698dc300abe143175b91dc7e3b6e5a53db1a8d3f7c1eeb9",ea=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),ta=`SELECT type, name, tbl_name, trim(replace(replace(replace(${ea}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function na(e){let{rows:t}=await e.read({sql:ta+" ORDER BY type, name",params:[]});if(!t.length)throw new F("unavailable");let n=t.map(a=>[a.type,a.name,a.tbl_name,a.sql]),i=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(i),a=>a.toString(16).padStart(2,"0")).join("")}async function wr(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Sr(e){if(await na(e)!==Qi)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+xt)}async function ra(e){if(await wr(e)!==xt)throw new Error("unsupported_schema");await Sr(e)}async function ia(e,{storeId:t,generation:n}){if(!await ln(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function Tr({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let i;try{i=ft(n,{storeId:e,generation:Number(t)})}catch{return{}}let a,d,u=async()=>{await(a??=ra(n).catch(f=>{throw a=void 0,f})),await ia(n,{storeId:e,generation:Number(t)})},h=()=>d=u().catch(f=>{throw d=void 0,f}),E=()=>d??h(),y=(f,A)=>typeof f[A]!="function"?Object.fromEntries(Object.keys(f[A]).map(m=>[m,y(f[A],m)])):async(...m)=>(await E(),f[A](...m));return{...Object.fromEntries(Object.keys(i).map(f=>[f,y(i,f)])),ready:h}}}var aa=!0,$r=e=>dt(oa(e),aa),sa=15e3;async function _r(e,t){let n,i=new Promise((a,d)=>{n=setTimeout(()=>d(new Error("D1 gave no reply in time")),t)});try{return await Promise.race([e,i])}finally{clearTimeout(n)}}function oa(e,t=sa){let n=a=>{let{sql:d,params:u}=ct(a);return e.prepare(d).bind(...u)},i=a=>{if(a?.success!==!0||!Array.isArray(a.results)||!Number.isSafeInteger(a.meta?.changes))throw new Error("Invalid D1 result");return{rows:a.results.map(d=>({...d})),changes:a.meta.changes}};return{work:pe.any,async atomic(a){if(!Array.isArray(a)||!a.length)throw new F("unavailable");let d;try{d=a.map(n)}catch(u){throw new F("unavailable",{cause:u})}try{let u=await _r(e.batch(d),t);if(u.length!==a.length)throw new Error("Invalid D1 result");return u.map(i)}catch(u){throw new F(Kt(String(u?.message)),{cause:u})}},async read(a){let d;try{d=await _r(n(a).all(),t)}catch(u){throw new F("unavailable",{cause:u})}if(d?.meta?.changed_db!==!1||d.meta.rows_written!==0)throw new F("unknown",{cause:new Error("D1 does not report this as a read")});try{return{rows:i(d).rows,changes:0}}catch(u){throw new F("unavailable",{cause:u})}}}}function ca({createDriver:e=$r,createStore:t}={}){let n=new WeakMap,i=Rt(),a=(d,u)=>{let h=rt(d[nt]),E=d.CONTROLLER&&typeof d.CONTROLLER=="object"?d.CONTROLLER:d;n.has(E)||n.set(E,new Map);let y=n.get(E),f=h+" "+u.origin;if(!y.has(f)){let A=d[Ar],m=E===d.CONTROLLER?br(E):yr(hr(A&&e(A),d[nt]),t??Tr({storeId:d[Dt],generation:d[Ot]}));y.set(f,h||m.auth||m.executor?Rt({...m,origin:u,writeStore:h?m:void 0}):i)}return y.get(f)};return{fetch(d,u={}){if(Nr(Object.keys(u)))return Promise.resolve(Le(503,"forbidden_credential"));let h=vt(u[kr]);return mr({origin:h,handler:E=>a(u,h)(E)})(d)}}}var xs=ca();export{ca as cloudflareHost,xs as default};
