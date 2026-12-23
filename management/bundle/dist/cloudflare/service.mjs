var S=Object.freeze({operationsRead:"operations.read",siteRead:"sites.read",preflight:"sites.preflight",write:"sites.write",restore:"sites.restore",remove:"sites.remove",deleteData:"sites.delete_data",approve:"operations.approve",packagesWrite:"packages.write",testChange:"packages.test_change"}),Re=Object.freeze([S.packagesWrite,S.testChange]),ge=Object.freeze([S.write,S.restore,S.remove,S.deleteData]),me=JSON.stringify({command:"test-change"}),ir=new Map([["write",S.write],["restore",S.restore],["remove",S.remove],["delete_data",S.deleteData]]);function kt(e){try{return ir.get(JSON.parse(e)?.command)??null}catch{return null}}var ar=new Set(["usage","refused","locked","unsupported","auth","provider","partial"]);function Ee(e){if(!e||![0,1,2,3].includes(e.code)||e.ok!==(e.code===0))return null;let t={code:e.code,ok:e.ok};return e.code!==0&&(t.error={kind:ar.has(e.error?.kind)?e.error.kind:"execution"}),t}async function ye(e,t,n,r){if(typeof t!="string"||!/^[A-Za-z0-9_-]{43}$/.test(t))return{allowed:!1,kind:"unauthenticated"};try{let o=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)),c=Array.from(new Uint8Array(o),f=>f.toString(16).padStart(2,"0")).join("");return await At(e,c,n,r)}catch{return{allowed:!1,kind:"store_unavailable"}}}async function wt(e,t,n,r){let o,c=await ye({async lookup(f){let g=await e.lookup(f);return o=g?.grants,Array.isArray(o)?{...g,grants:[...o,{site:null,action:"caller"}]}:g}},t,{tenant:n,site:null,action:"caller"},r);return c.allowed?{...c,grants:o}:c}async function At(e,t,{tenant:n,site:r,action:o},c){let f;try{f=await e.lookup(t)}catch{return{allowed:!1,kind:"store_unavailable"}}if(!f||f.revokedAt!==null||!Number.isFinite(f.expiresAt)||f.expiresAt<=(c??Date.now()))return{allowed:!1,kind:"unauthenticated"};let g=m=>typeof m=="string"&&m.length>0;return!g(f.tenant)||!g(f.principal)||!Array.isArray(f.grants)||f.grants.some(m=>!m||typeof m!="object"||!g(m.action)||!(m.site===null||g(m.site)))?{allowed:!1,kind:"store_unavailable"}:!g(n)||f.tenant!==n||!g(o)||!(r===null||g(r))||!f.grants.some(m=>m.action===o&&m.site===r)?{allowed:!1,kind:"forbidden"}:{allowed:!0,digest:t,principal:f.principal,tenant:f.tenant}}function St(e,t,{limit:n=50,cursor:r=null}={}){if(!Number.isInteger(n)||n<1||n>100)throw new Error("Invalid limit");let o=null;if(r!==null){if(typeof r!="string"||r.length>256||!/^[A-Za-z0-9_-]+$/.test(r))throw new Error("Invalid cursor");try{o=JSON.parse(atob(r.replaceAll("-","+").replaceAll("_","/")))}catch{throw new Error("Invalid cursor")}if(!Array.isArray(o)||o.length!==2||!Number.isSafeInteger(o[0])||typeof o[1]!="string"||!/^[a-f0-9-]{36}$/.test(o[1]))throw new Error("Invalid cursor")}return{sql:"SELECT * FROM operations WHERE tenant = ? AND site = ?"+(o?" AND (created < ? OR (created = ? AND id > ?))":"")+" ORDER BY created DESC, id ASC LIMIT ?",params:[e,t,...o?[o[0],o[0],o[1]]:[],n+1],page(c){let f=c.slice(0,n),g=f.at(-1);return{operations:f,nextCursor:c.length<=n?null:btoa(JSON.stringify([g.created,g.id])).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}}}}function Tt(e,t=""){return{async sites(n){return(await e("SELECT id FROM sites WHERE tenant = ? ORDER BY id",[n])).map(r=>r.id)},async lookup(n){let r=await e("SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?"+t,[n]);if(r.length!==1)return null;let o=r[0];if(!["tenant","principal","expires_at","revoked_at"].every(f=>Object.hasOwn(o,f)))throw new Error("Invalid token row");let c=await e("SELECT site, action FROM grants WHERE tenant = ? AND principal = ?",[o.tenant,o.principal]);return{tenant:o.tenant,principal:o.principal,expiresAt:o.expires_at,revokedAt:o.revoked_at,grants:c}}}}var se=Object.freeze({any:"any",testChange:"test-change"}),L=class extends Error{constructor(t,n){if(!["unavailable","unknown"].includes(t))throw new Error("Invalid store error kind");super("Store "+t,n),this.name="StoreError",this.kind=t}};function Be(e){if(typeof e?.sql!="string"||!Array.isArray(e.params)||!e.params.every(t=>t===null||typeof t=="string"||Number.isSafeInteger(t)))throw new L("unavailable",{cause:new Error("Invalid statement")});return e}var Nt=new WeakSet;function d(e,...t){let n=e[0],r=[];t.forEach((c,f)=>{if(c!==null&&typeof c=="object"){if(!Nt.has(c))throw new Error("Invalid SQL value");n+=c.sql,r.push(...c.params)}else n+="?",r.push(c);n+=e[f+1]});let o=Object.freeze({sql:n,params:Object.freeze(r)});return Nt.add(o),o}var _=d`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,sr=/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;function or(e){let t=Be(e).sql.replace(sr," x ");if(!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(t)||/;|--|\/\*|['"`[]/.test(t)||/[$@#:]/.test(t)||/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(t))throw new L("unavailable",{cause:new Error("This statement is not a read")});return e}function ze(e,t){return Object.freeze({work:e.work,read:async n=>e.read(or(n)),atomic:async n=>{if(t!==!0)throw new L("unavailable",{cause:new Error("Hosted writes are off")});return e.atomic(n)}})}var _t=e=>ze(e,!1),Rt=e=>/constraint/i.test(e)?"unavailable":"unknown";var Z=Object.freeze({approval:3e5,challenge:3e5,link:6e5,registration:864e5,operation:864e5,token:366*864e5}),cr=5,lr=20,dr=60,ur=5,pr=15,$t=36e5,fr=10,hr=864e5,gr=e=>typeof e=="string"&&e.length<=253&&/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(e),Lt=Object.values(S),mr=[S.operationsRead,S.siteRead,S.preflight,S.approve],Er=Lt.filter(e=>!mr.includes(e)),yr=["completed","refused","failed","partial"],br={id:e=>typeof e=="string"&&e.length>0&&e.length<=256,uuid:e=>typeof e=="string"&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e),digest:e=>typeof e=="string"&&/^[a-f0-9]{64}$/.test(e),key:e=>typeof e=="string"&&e.length>0&&e.length<=128,blob:e=>typeof e=="string"&&e.length>0&&e.length<=4096&&/^[A-Za-z0-9_-]+$/.test(e),count:e=>Number.isSafeInteger(e)&&e>=0,positive:e=>Number.isSafeInteger(e)&&e>0,flag:e=>typeof e=="boolean",host:gr,action:e=>Lt.includes(e),writeAction:e=>Er.includes(e),outcome:e=>yr.includes(e),origin:e=>{try{let t=new URL(e);return t.protocol==="https:"&&t.origin===e}catch{return!1}},canonical:e=>{try{return e.length<=65536&&JSON.stringify(JSON.parse(e))===e}catch{return!1}}};function A(e,t){for(let[n,r]of Object.entries(t))if(!br[r](e?.[n]))throw new Error("Invalid store input: "+n)}function fe(e,t){if(!Number.isSafeInteger(e)||e<=0||e>t)throw new Error("Invalid store input: ttl");return d`${_} + ${e}`}async function xe(e){let t=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e));return Array.from(new Uint8Array(t),n=>n.toString(16).padStart(2,"0")).join("")}async function Ge(e){return(await xe(e)).slice(0,16).match(/.{4}/g).join("-")}var Mt=e=>xe(JSON.stringify([1,e.claim_id,e.event,e.tenant,e.site,e.subject,e.actor])),kr=(e,t)=>xe(JSON.stringify([e,t.seq,t.claim_id,t.tenant,t.site,t.event,t.subject,t.actor,t.at,t.digest,t.previous])),wr=Object.freeze({count:0,last:null,full:null});async function Ar({count:e,last:t,full:n},r){return r.previous!==t?{reason:"previous"}:r.digest!==await Mt(r)?{reason:"digest"}:{count:e+1,last:r.digest,full:await kr(n,r)}}var Je=Object.freeze({"store.restore":!0,"writer.moved":!0,"writer.abandoned":!0,"writer.open":!1,"writer.reclaimed":!1}),Ht=e=>d([`(${e.map(t=>`'${t}'`).join(", ")})`]),Oe=d`(SELECT event FROM audit WHERE event IN ${Ht(Object.keys(Je))} ORDER BY seq DESC LIMIT 1)`,vt=d`COALESCE(${Oe}, 'none') NOT IN ${Ht(Object.keys(Je).filter(e=>Je[e]))}`,Dt=d`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`,Ot=e=>({optional:d`UPDATE tokens SET revoked_at = ${_} WHERE revoked_at IS NULL AND ${e}`}),$e=e=>d`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${e}`,te=()=>crypto.randomUUID(),ee=(...e)=>e.reduce((t,n)=>d`${t} AND ${n}`),be=({token:e,tenant:t,principal:n,site:r,action:o})=>d`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${e} AND t.tenant = ${t} AND t.principal = ${n}
    AND t.revoked_at IS NULL AND t.expires_at > ${_} AND g.site = ${r} AND g.action = ${o})`,xt=e=>d`(SELECT principal FROM tokens WHERE digest = ${e})`,Xe=be({token:d`o.requester_token`,tenant:d`o.tenant`,principal:d`o.principal`,site:d`o.site`,action:d`o.required_action`}),Sr=d`(${Re[0]}, ${Re[1]})`,It=d`o.required_action IN (${ge[0]}, ${ge[1]},
  ${ge[2]}, ${ge[3]})`,Tr=d`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`,ve=d`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${Sr}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`,De=d`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${_}`,Ct=d`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;async function Wt(e,{storeId:t,generation:n}){let r=await Ye(e,{storeId:t,generation:n}).writers.get();return r?.store_id===t&&r.generation===n}function Nr(e,{storeId:t,generation:n}){A({storeId:t,generation:n},{storeId:"id",generation:"positive"});let r=d`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = 'active')`,{work:o}=e,c=(s,a)=>o===se.any||o===se.testChange&&s===S.testChange&&a===me,f=o===se.any?d`1 = 1`:o===se.testChange?d`o.required_action = ${S.testChange} AND o.request = ${me}`:d`1 = 0`,g=async s=>(await e.read(s)).rows,m=async s=>(await g(s))[0]??null;async function y({claimId:s,event:a,tenant:i=null,site:l=null,subject:u,actor:E},k,T,R){A({claimId:s},{claimId:"uuid"}),typeof E=="string"?(A({actor:E},{actor:"id"}),E="operator:"+E):E=E.kind+":"+E.name;let O=await Mt({claim_id:s,event:a,tenant:i,site:l,subject:u,actor:E}),C=d`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${s})`,I=[d`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${s}, ${i}, ${l}, ${a}, ${u}, ${E}, ${_}, ${O},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${R} AND ${k}`,d`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${C}`];for(let P of T(C,s)){if(P.optional){I.push(P.optional);continue}I.push(P,d`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${C}`)}let ne;try{ne=await e.atomic(I)}catch(P){if(!(P instanceof L)||P.kind!=="unavailable")return{kind:"unknown",claimId:s};try{return{kind:(await m(d`SELECT digest FROM audit WHERE claim_id = ${s}`))?.digest===O?"stored":"unavailable"}}catch{return{kind:"unknown",claimId:s}}}let Y=Array.isArray(ne)&&ne.length===I.length?ne[0]?.changes:null;return Y===1?{kind:"won",claimId:s}:Y===0?{kind:"refused"}:{kind:"unknown",claimId:s}}async function p(s,a,i,l=r){let u=await y(s,a,i,l);return u.kind==="stored"?{kind:"unknown",claimId:s.claimId}:u}let h={tenant:"id",site:"id"},b=(s,a,i,l)=>d`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${i} AND o.tenant = ${s} AND o.site = ${a} AND ${l})`,w={add({claimId:s,actor:a,tenant:i}){return A({actor:a,tenant:i},{actor:"id",tenant:"id"}),p({claimId:s,event:"tenant.add",tenant:i,subject:i,actor:a},d`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${i})`,l=>[d`INSERT INTO tenants (id) SELECT ${i} WHERE ${l}`])},list:()=>g(d`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id) AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${_}) AS tokens
      FROM tenants t ORDER BY t.id`)},$=s=>d`EXISTS (SELECT 1 FROM tenants WHERE id = ${s})`,v={add({claimId:s,actor:a,tenant:i,principal:l}){return A({actor:a,tenant:i,principal:l},{actor:"id",tenant:"id",principal:"id"}),p({claimId:s,event:"principal.add",tenant:i,subject:l,actor:a},d`${$(i)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${l})`,u=>[d`INSERT INTO principals (tenant, id) SELECT ${i}, ${l} WHERE ${u}`])}},X={add({claimId:s,actor:a,tenant:i,site:l}){return A({actor:a,tenant:i,site:l},{actor:"id",...h}),p({claimId:s,event:"site.add",tenant:i,site:l,subject:l,actor:a},d`${$(i)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${l})`,u=>[d`INSERT INTO sites (tenant, id) SELECT ${i}, ${l} WHERE ${u}`])},list:s=>g(d`SELECT tenant, id FROM sites WHERE tenant = ${s} ORDER BY id`)},M={issue({claimId:s,actor:a,tenant:i,principal:l,digest:u,ttl:E}){A({actor:a,tenant:i,principal:l,digest:u},{actor:"id",tenant:"id",principal:"id",digest:"digest"});let k=fe(E,Z.token);return p({claimId:s,event:"token.issue",tenant:i,subject:u,actor:a},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${l})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${u})`,T=>[d`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${u}, ${i}, ${l}, ${k} WHERE ${T}`])},revoke({claimId:s,actor:a,tenant:i,digest:l}){return A({actor:a,tenant:i,digest:l},{actor:"id",tenant:"id",digest:"digest"}),p({claimId:s,event:"token.revoke",tenant:i,subject:l,actor:a},d`EXISTS (SELECT 1 FROM tokens WHERE digest = ${l} AND tenant = ${i} AND revoked_at IS NULL)`,u=>[d`UPDATE tokens SET revoked_at = ${_} WHERE digest = ${l} AND ${u}`])},list:s=>g(d`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${s} ORDER BY t.principal, t.digest`)};function H({actor:s,tenant:a,principal:i,site:l,action:u}){return A({actor:s,tenant:a,principal:i,action:u},{actor:"id",tenant:"id",principal:"id",action:"action"}),l!==null&&A({site:l},{site:"id"}),{subject:JSON.stringify([i,l,u]),match:d`tenant = ${a} AND principal = ${i} AND site IS ${l} AND action = ${u}`}}let F={list:(s,a)=>g(d`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${s} AND site IS ${a} ORDER BY principal, action`),add(s){let{claimId:a,actor:i,tenant:l,principal:u,site:E,action:k}=s,{subject:T,match:R}=H(s);return p({claimId:a,event:"grant.add",tenant:l,site:E,subject:T,actor:i},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${l} AND id = ${u})
          AND (${E} IS NULL OR EXISTS (SELECT 1 FROM sites WHERE tenant = ${l} AND id = ${E}))
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${R})`,O=>[d`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${l}, ${u}, ${E}, ${k} WHERE ${O}`])},remove(s){let{claimId:a,actor:i,tenant:l,site:u}=s,{subject:E,match:k}=H(s);return p({claimId:a,event:"grant.remove",tenant:l,site:u,subject:E,actor:i},d`EXISTS (SELECT 1 FROM grants WHERE ${k})`,T=>[d`DELETE FROM grants WHERE ${k} AND ${T}`])}},J={get:(s,a)=>m(d`SELECT * FROM enrollments WHERE tenant = ${s} AND site = ${a}`),set({claimId:s,actor:a,tenant:i,site:l,adminOrigin:u,state:E,expectedRevision:k,resume:T=!1}){if(A({actor:a,tenant:i,site:l,adminOrigin:u,expectedRevision:k},{actor:"id",...h,adminOrigin:"origin",expectedRevision:"count"}),!["active","suspended"].includes(E)||T&&E!=="active")throw new Error("Invalid store input: state");return p({claimId:s,event:"enrollment."+(T?"resumed":E),tenant:i,site:l,subject:u,actor:a},ee(d`EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${l})
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${i} AND site = ${l}), 0) = ${k}`,...T?[d`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${l}
            AND state = 'suspended' AND admin_origin = ${u})`]:[]),R=>[d`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${i}, ${l}, ${u}, 1, ${E} WHERE ${R}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`])}},W={get:(s,a)=>m(d`SELECT * FROM policies WHERE tenant = ${s} AND site = ${a}`),set({claimId:s,actor:a,tenant:i,site:l,selfConfirm:u,expectedRevision:E}){return A({actor:a,tenant:i,site:l,selfConfirm:u,expectedRevision:E},{actor:"id",...h,selfConfirm:"flag",expectedRevision:"count"}),p({claimId:s,event:"policy.set",tenant:i,site:l,subject:"self_confirm="+u,actor:a},d`EXISTS (SELECT 1 FROM sites WHERE tenant = ${i} AND id = ${l})
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${i} AND site = ${l}), 0) = ${E}`,k=>[d`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${i}, ${l}, 1, ${Number(u)} WHERE ${k}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`])}},Q={get:(s,a,i)=>m(d`SELECT * FROM operations WHERE tenant = ${s} AND site = ${a} AND id = ${i}`),async historyPage(s,a,i){let l=St(s,a,i);return l.page(await g(l))},async submit({claimId:s,tenant:a,site:i,key:l,request:u,action:E,requesterDigest:k,ttl:T,changeId:R=null,enrollmentRevision:O=null,policyRevision:C=null}){A({tenant:a,site:i,key:l,request:u,action:E,requesterDigest:k},{...h,key:"key",request:"canonical",action:"writeAction",requesterDigest:"digest"});let I=Re.includes(E);if(kt(u)!==(I?null:E))throw new Error("Invalid store input: action");if(I)A({changeId:R,enrollmentRevision:O,policyRevision:C},{changeId:"id",enrollmentRevision:"positive",policyRevision:"positive"});else if(R!==null||O!==null||C!==null)throw new Error("Invalid store input: changeId");let ne=fe(T,Z.operation);if(!c(E,u))return{kind:"unsupported"};let Y=await xe(JSON.stringify([i,u])),P=xt(k),ie=be({token:k,tenant:a,principal:P,site:i,action:E}),Ue=[ie,d`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND principal = ${P} AND key = ${l})`];I&&Ue.push(d`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${a} AND site = ${i} AND change_id = ${R})`,d`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${a} AND site = ${i}
            AND state = 'active' AND revision = ${O})`,d`EXISTS (SELECT 1 FROM policies WHERE tenant = ${a} AND site = ${i} AND revision = ${C})`);let ht=d`tenant = ${a} AND state = 'queued' AND expires_at > ${_}`,gt=d`tenant = ${a} AND created > ${_} - ${$t}`,mt=d`principal = ${P}`,Et=d`expires_at - ${_}`,yt=d`created + ${$t} - ${_}`,bt=[[ht,Et,lr],[gt,yt,dr],[ee(ht,mt),Et,ur],[ee(gt,mt),yt,pr]],Qn=ee(...bt.map(([K,,Ne])=>d`(SELECT count(*) FROM operations WHERE ${K}) < ${Ne}`)),[er,tr,nr,rr]=bt.map(([K,Ne,_e])=>d`coalesce((SELECT ${Ne} FROM operations WHERE ${K} ORDER BY 1 DESC LIMIT 1 OFFSET ${_e-1}), 0)`);await Q.completeLeftTest({tenant:a,site:i});let pe=await y({claimId:s,event:"operation.submit",tenant:a,site:i,subject:s,actor:{kind:"token",name:k}},ee(...Ue,Qn),K=>[d`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${s}, ${a}, ${P}, ${i}, ${l}, ${Y}, 'queued', ${_}, ${_},
          ${u}, ${E}, ${k}, ${ne}, ${R}, ${O}, ${C}
        WHERE ${K}`],r);if(!["refused","stored"].includes(pe.kind))return pe;let Pe=pe.kind==="stored"?{kind:"unknown",claimId:s}:pe;try{let K=await m(d`SELECT * FROM operations WHERE tenant = ${a} AND principal = ${P}
          AND key = ${l} AND ${ie}`);if(!K){let _e=pe.kind==="refused"&&await m(d`SELECT max(${er}, ${tr}, ${nr}, ${rr}) AS wait WHERE ${ee(...Ue)}`);return _e?.wait>0?{kind:"limited",retryAfter:_e.wait}:Pe}return K.digest===Y&&K.required_action===E&&K.requester_token===k&&K.change_id===R?{kind:"existing",operation:K}:{kind:"conflict"}}catch{return Pe===pe?{kind:"unavailable"}:Pe}},cancel({claimId:s,tenant:a,site:i,operationId:l,requesterDigest:u}){A({tenant:a,site:i,operationId:l,requesterDigest:u},{...h,operationId:"uuid",requesterDigest:"digest"});let E=be({token:u,tenant:a,principal:d`o.principal`,site:i,action:d`o.required_action`});return p({claimId:s,event:"operation.cancel",tenant:a,site:i,subject:l,actor:{kind:"token",name:u}},b(a,i,l,d`o.state = 'queued' AND ${E}`),k=>[d`UPDATE operations SET state = 'cancelled', updated = ${_} WHERE id = ${l} AND ${k}`])},expire({claimId:s,actor:a,tenant:i,site:l,operationId:u}){return A({actor:a,tenant:i,site:l,operationId:u},{actor:"id",...h,operationId:"uuid"}),p({claimId:s,event:"operation.expire",tenant:i,site:l,subject:u,actor:a},b(i,l,u,d`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${_})`),E=>[d`UPDATE operations SET state = 'expired', updated = ${_} WHERE id = ${u} AND ${E}`])},claim({claimId:s,tenant:a,site:i,operationId:l,approvalId:u,configRevision:E}){A({tenant:a,site:i,operationId:l,approvalId:u,configRevision:E},{...h,operationId:"uuid",approvalId:"uuid",configRevision:"id"});let k=be({token:d`a.approver_token`,tenant:d`a.tenant`,principal:d`a.approver`,site:d`a.site`,action:S.approve});return p({claimId:s,event:"operation.claim",tenant:a,site:i,subject:l,actor:{kind:"approval",name:u}},b(a,i,l,ee(f,It,De,Xe,ve,Ct,d`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${u} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${_}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${E}
          AND ${k})`)),T=>[d`UPDATE approvals SET consumed_at = ${_}, consumed_claim = ${s}
          WHERE id = ${u} AND consumed_at IS NULL AND ${T}`,d`UPDATE operations SET state = 'running', run_claim = ${s}, updated = ${_}
          WHERE id = ${l} AND state = 'queued' AND ${T}`])},finish({claimId:s,actor:a,tenant:i,site:l,operationId:u,runClaimId:E,state:k,result:T}){return A({actor:a,tenant:i,site:l,operationId:u,runClaimId:E},{actor:"id",...h,operationId:"uuid",runClaimId:"uuid"}),k!=="unknown"&&A({state:k},{state:"outcome"}),p({claimId:s,event:"operation."+k,tenant:i,site:l,subject:u,actor:a},b(i,l,u,d`o.state = 'running' AND o.run_claim = ${E}`),R=>[d`UPDATE operations SET state = ${k}, result = ${JSON.stringify(Ee(T))}, updated = ${_}
          WHERE id = ${u} AND state = 'running' AND ${R}`])},completeTest({claimId:s,tenant:a,site:i,operationId:l,runClaimId:u}){return A({tenant:a,site:i,operationId:l,runClaimId:u},{...h,operationId:"uuid",runClaimId:"uuid"}),p({claimId:s,event:"operation.completed",tenant:a,site:i,subject:l,actor:{kind:"service",name:"test-change"}},b(a,i,l,d`o.state = 'running' AND o.run_claim = ${u}
        AND o.required_action = ${S.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),E=>[d`UPDATE operations SET state = 'completed', result = ${JSON.stringify(Ee({code:0,ok:!0}))},
        updated = ${_} WHERE id = ${l} AND state = 'running' AND ${E}`])},async completeLeftTest({tenant:s,site:a}){A({tenant:s,site:a},h);try{let i=await m(d`SELECT id, run_claim FROM operations WHERE tenant = ${s} AND site = ${a}
          AND state = 'running' AND required_action = ${S.testChange}`);return i?await Q.completeTest({claimId:te(),tenant:s,site:a,operationId:i.id,runClaimId:i.run_claim}):{kind:"none"}}catch{return{kind:"unavailable"}}},recover({claimId:s,actor:a,tenant:i,site:l,operationId:u}){return A({actor:a,tenant:i,site:l,operationId:u},{actor:"id",...h,operationId:"uuid"}),p({claimId:s,event:"operation.recover",tenant:i,site:l,subject:u,actor:a},b(i,l,u,d`o.state = 'running'`),E=>[d`UPDATE operations SET state = 'unknown', updated = ${_}
          WHERE id = ${u} AND state = 'running' AND ${E}`])},settle({claimId:s,actor:a,tenant:i,site:l,operationId:u,state:E}){return A({actor:a,tenant:i,site:l,operationId:u,state:E},{actor:"id",...h,operationId:"uuid",state:"outcome"}),p({claimId:s,event:"operation.settle",tenant:i,site:l,subject:u,actor:a},b(i,l,u,d`o.state = 'unknown'`),k=>[d`UPDATE operations SET state = ${E}, updated = ${_}
          WHERE id = ${u} AND state = 'unknown' AND ${k}`])}},q={issue({claimId:s,tenant:a,site:i,operationId:l,approverDigest:u,configRevision:E,ttl:k}){A({tenant:a,site:i,operationId:l,approverDigest:u,configRevision:E},{...h,operationId:"uuid",approverDigest:"digest",configRevision:"id"});let T=fe(k,Z.approval),R=xt(u);return p({claimId:s,event:"approval.issue",tenant:a,site:i,subject:l,actor:{kind:"token",name:u}},b(a,i,l,ee(f,De,It,Xe,ve,be({token:u,tenant:a,principal:R,site:i,action:S.approve}),d`${R} <> o.principal`)),O=>[d`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${s}, ${R}, o.principal, o.tenant, o.site, o.id, ${T},
            o.digest, ${E}, o.required_action, o.requester_token, ${u}
          FROM operations o WHERE o.id = ${l} AND ${O}`])}},j=(s,a,i)=>d`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${s} AND e.site = ${a} AND e.state = 'active' AND e.revision = ${i})`,G=(s,a,i)=>d`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${i} AND l.tenant = ${s} AND l.site = ${a} AND l.used_claim IS NULL
      AND l.expires_at > ${_} AND ${j(s,a,d`l.enrollment_revision`)})`,D=(s,a,i)=>d`UPDATE challenges SET used_claim = ${a}
    WHERE digest = ${s} AND used_claim IS NULL AND ${i}`;function U(s,a){let{claimId:i,tenant:l,site:u,operationId:E,challengeDigest:k,credentialId:T,signCount:R,backupState:O}=a;A({tenant:l,site:u,operationId:E,challengeDigest:k,credentialId:T,signCount:R,backupState:O},{...h,operationId:"uuid",challengeDigest:"digest",credentialId:"blob",signCount:"count",backupState:"flag"});let C=s==="confirm",I=d`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${T} AND k.enabled = 1
      AND (${R} > k.sign_count OR (${R} = 0 AND k.sign_count = 0)))`,ne=d`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${k}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${s} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${_})`,Y=[De,ve,I,ne],P=d`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${T} AND g.action = o.required_action)`;return C&&Y.push(f,Tr,P,Xe,Ct),p({claimId:i,event:"operation."+s,tenant:l,site:u,subject:E,actor:{kind:"passkey",name:T}},b(l,u,E,ee(...Y)),ie=>[D(k,i,ie),d`UPDATE passkeys SET sign_count = ${R}, backup_state = ${Number(O)}
        WHERE tenant = ${l} AND site = ${u} AND credential_id = ${T} AND ${ie}`,C?d`UPDATE operations SET state = 'running', run_claim = ${i}, updated = ${_}
          WHERE id = ${E} AND state = 'queued' AND ${ie}`:d`UPDATE operations SET state = 'refused', updated = ${_}
          WHERE id = ${E} AND state = 'queued' AND ${ie}`])}let ut=s=>d`${s} AND used_claim IS NULL AND expires_at > ${_}`,qe=s=>d`(SELECT count(*) FROM challenges WHERE ${ut(s)}) < ${cr}`,pt=s=>({optional:d`DELETE FROM challenges WHERE ${s} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${_} ORDER BY expires_at LIMIT ${fr})`}),Jn={issue({claimId:s,actor:a,tenant:i,site:l,purpose:u,digest:E,ttl:k,operationId:T=null,linkDigest:R=null}){A({actor:a,tenant:i,site:l,digest:E},{actor:"id",...h,digest:"digest"});let O=fe(k,Z.challenge),C={claimId:s,event:"challenge."+u,tenant:i,site:l,subject:E,actor:{kind:"page",name:a}};if(u==="register"&&T===null)return A({linkDigest:R},{linkDigest:"digest"}),p(C,d`${G(i,l,R)} AND ${qe(d`link_digest = ${R}`)}`,I=>[pt(I),d`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${E}, l.tenant, l.site, ${u}, l.digest, l.enrollment_revision, ${O}
            FROM registration_links l WHERE l.digest = ${R} AND ${I}`]);if(!["confirm","refuse"].includes(u)||R!==null)throw new Error("Invalid store input: purpose");return A({operationId:T},{operationId:"uuid"}),p(C,b(i,l,T,ee(De,ve,d`o.enrollment_revision IS NOT NULL`,qe(d`operation_id = ${T}`))),I=>[pt(I),d`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${E}, o.tenant, o.site, ${u}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${O}
          FROM operations o WHERE o.id = ${T} AND ${I}`])},async retryAfter(s,a,{operationId:i=null,linkDigest:l=null}){if(A({tenant:s,site:a},h),i===null==(l===null))throw new Error("Invalid store input: operationId or linkDigest");i===null?A({linkDigest:l},{linkDigest:"digest"}):A({operationId:i},{operationId:"uuid"});let u=i===null?d`link_digest = ${l}`:d`operation_id = ${i}`;return(await m(d`SELECT min(expires_at) - ${_} AS wait FROM challenges
        WHERE tenant = ${s} AND site = ${a} AND ${ut(u)} AND NOT ${qe(u)}`)).wait},async startedWith({tenant:s,site:a,operationId:i,challengeDigest:l,credentialId:u}){return A({tenant:s,site:a,operationId:i,challengeDigest:l,credentialId:u},{...h,operationId:"uuid",challengeDigest:"digest",credentialId:"blob"}),await m(d`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${i} AND o.tenant = ${s} AND o.site = ${a}
          AND c.digest = ${l}
          AND a.actor = ${"passkey:"+u}`)!=null},confirm:s=>U("confirm",s),refuse:s=>U("refuse",s)},ft=(s,a,i,l)=>d`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${i} AND r.tenant = ${s} AND r.site = ${a} AND r.state = 'pending' AND ${l})`,Gn={get:(s,a,i)=>m(d`SELECT * FROM passkeys WHERE tenant = ${s}
      AND site = ${a} AND credential_id = ${i}`),list:(s,a)=>g(d`SELECT * FROM passkeys WHERE tenant = ${s} AND site = ${a} ORDER BY created, credential_id`),pending:(s,a)=>g(d`SELECT * FROM pending_registrations WHERE tenant = ${s} AND site = ${a}
      AND state = 'pending' AND expires_at > ${_} ORDER BY expires_at, id`),issueLink({claimId:s,actor:a,tenant:i,site:l,principal:u,digest:E,ttl:k}){A({actor:a,tenant:i,site:l,principal:u,digest:E},{actor:"id",...h,principal:"id",digest:"digest"});let T=fe(k,Z.link);return p({claimId:s,event:"passkey.link",tenant:i,site:l,subject:E,actor:a},d`EXISTS (SELECT 1 FROM principals WHERE tenant = ${i} AND id = ${u})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${i} AND site = ${l} AND state = 'active')`,R=>[d`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${E}, e.tenant, e.site, ${u}, e.revision, ${T}
          FROM enrollments e WHERE e.tenant = ${i} AND e.site = ${l} AND ${R}`])},async register({claimId:s,tenant:a,site:i,linkDigest:l,challengeDigest:u,credentialId:E,publicKey:k,signCount:T,backupEligible:R,backupState:O,ttl:C}){A({tenant:a,site:i,linkDigest:l,challengeDigest:u,credentialId:E,publicKey:k,signCount:T,backupEligible:R,backupState:O},{...h,linkDigest:"digest",challengeDigest:"digest",credentialId:"blob",publicKey:"blob",signCount:"count",backupEligible:"flag",backupState:"flag"});let I=fe(C,Z.registration),ne=await Ge(k);return p({claimId:s,event:"passkey.register",tenant:a,site:i,subject:s,actor:{kind:"link",name:l}},ee(G(a,i,l),d`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${u}
        AND c.purpose = 'register' AND c.link_digest = ${l} AND c.tenant = ${a} AND c.site = ${i}
        AND c.used_claim IS NULL AND c.expires_at > ${_})`),Y=>[D(u,s,Y),d`UPDATE registration_links SET used_claim = ${s}
          WHERE digest = ${l} AND used_claim IS NULL AND ${Y}`,d`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${s}, l.digest, l.tenant, l.site, l.principal, ${E}, ${k}, ${ne},
            ${T}, ${Number(R)}, ${Number(O)}, l.enrollment_revision, ${I}, 'pending'
          FROM registration_links l WHERE l.digest = ${l} AND ${Y}`])},accept({claimId:s,actor:a,tenant:i,site:l,pendingId:u,code:E}){return A({actor:a,tenant:i,site:l,pendingId:u,code:E},{actor:"id",...h,pendingId:"uuid",code:"id"}),p({claimId:s,event:"passkey.accept",tenant:i,site:l,subject:u,actor:a},ft(i,l,u,d`r.short_code = ${E} AND r.expires_at > ${_}
          AND ${j(i,l,d`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),k=>[d`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${u} AND state = 'pending' AND ${k}`,d`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${_}
            FROM pending_registrations r WHERE r.id = ${u} AND ${k}`])},refuse({claimId:s,actor:a,tenant:i,site:l,pendingId:u}){return A({actor:a,tenant:i,site:l,pendingId:u},{actor:"id",...h,pendingId:"uuid"}),p({claimId:s,event:"passkey.refuse",tenant:i,site:l,subject:u,actor:a},ft(i,l,u,d`1 = 1`),E=>[d`UPDATE pending_registrations SET state = 'refused' WHERE id = ${u} AND ${E}`])},disable({claimId:s,actor:a,tenant:i,site:l,credentialId:u}){A({actor:a,tenant:i,site:l,credentialId:u},{actor:"id",...h,credentialId:"blob"});let E=d`tenant = ${i} AND site = ${l} AND credential_id = ${u}`;return p({claimId:s,event:"passkey.disable",tenant:i,site:l,subject:u,actor:a},d`EXISTS (SELECT 1 FROM passkeys WHERE ${E} AND enabled = 1)`,k=>[d`UPDATE passkeys SET enabled = 0 WHERE ${E} AND ${k}`])},enable({claimId:s,actor:a,tenant:i,site:l,credentialId:u,host:E}){A({actor:a,tenant:i,site:l,credentialId:u,host:E},{actor:"id",...h,credentialId:"blob",host:"host"});let k=d`k.tenant = ${i} AND k.site = ${l} AND k.credential_id = ${u}`,T=d`json_extract(r.subject, '$[2]')`;return p({claimId:s,event:"passkey.enable",tenant:i,site:l,subject:u,actor:a},d`EXISTS (SELECT 1 FROM passkeys k WHERE ${k} AND k.enabled = 0
          AND (SELECT ${T} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${E}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${T} <> ${E}
            AND r.at > k.created - ${hr})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,R=>[d`UPDATE passkeys AS k SET enabled = 1 WHERE ${k} AND ${R}`])}},Se=s=>d`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${t} AND generation = ${n} AND phase = ${s})`,he=(s,a)=>d`UPDATE writer_authority SET generation = ${n+1}, phase = ${s}
    WHERE singleton = 1 AND ${a}`,Te=(s,a)=>{if(A({other:s,snapshot:a},{other:"id",snapshot:"digest"}),s===t)throw new Error("Invalid store input: other");return JSON.stringify([s,a])},Yn={get:()=>m(d`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),initialize({claimId:s,actor:a}){return A({actor:a},{actor:"id"}),p({claimId:s,event:"writer.initialize",subject:t+"/1",actor:a},d`${n} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,i=>[d`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${t}, 1, 'active' WHERE ${i}`],d`1 = 1`)},advance({claimId:s,actor:a,phase:i,idle:l=!1}){if(A({actor:a,idle:l},{actor:"id",idle:"flag"}),!["active","paused"].includes(i))throw new Error("Invalid store input: phase");return p({claimId:s,event:"writer."+i,subject:t+"/"+(n+1),actor:a},d`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${t} AND generation = ${n})
          AND ${vt} AND (${+!l} = 1 OR ${Dt})`,u=>[he(i,u)],d`1 = 1`)}},Kn={retire({claimId:s,actor:a,destination:i,snapshot:l,last:u}){return A({actor:a,last:u},{actor:"id",last:"digest"}),p({claimId:s,event:"writer.moved",subject:Te(i,l),actor:a},d`${vt} AND ${Dt} AND ${$e(u)}`,E=>[he("paused",E),Ot(E)],Se("paused"))},open({claimId:s,actor:a,source:i,snapshot:l,last:u}){return A({actor:a,last:u},{actor:"id",last:"digest"}),p({claimId:s,event:"writer.open",subject:Te(i,l),actor:a},d`${Oe} = 'store.restore' AND ${$e(u)}`,E=>[he("active",E)],Se("paused"))},abandon({claimId:s,actor:a,source:i,snapshot:l,last:u,phase:E}){return A({actor:a,last:u},{actor:"id",last:"digest"}),p({claimId:s,event:"writer.abandoned",subject:Te(i,l),actor:a},d`${Oe} IN ('store.restore', 'writer.open') AND ${$e(u)}`,k=>[he("paused",k),Ot(k)],Se(E))},reclaim({claimId:s,actor:a,destination:i,snapshot:l,last:u}){return A({actor:a,last:u},{actor:"id",last:"digest"}),p({claimId:s,event:"writer.reclaimed",subject:Te(i,l),actor:a},d`${Oe} = 'writer.moved' AND ${$e(u)}`,E=>[he("active",E)],Se("paused"))}};async function Zn(s){A({claimId:s},{claimId:"uuid"});try{let a=await m(d`SELECT event, subject FROM audit WHERE claim_id = ${s}`);return a?{kind:"won",claimId:s,event:a.event,subject:a.subject}:{kind:"unknown",claimId:s}}catch{return{kind:"unknown",claimId:s}}}let Vn={list:s=>g(d`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${s} ORDER BY a.seq`),async verify({pageSize:s=500,count:a=null}={}){A({pageSize:s},{pageSize:"positive"}),a!==null&&A({count:a},{count:"positive"});let i=wr,l=0;for(;;){let u=a===null?s:Math.min(s,a-i.count),E=await g(d`SELECT * FROM audit WHERE seq > ${l} ORDER BY seq LIMIT ${u}`);for(let k of E){let T=await Ar(i,k);if(T.reason)return{ok:!1,seq:k.seq,claimId:k.claim_id,reason:T.reason};i=T,l=k.seq}if(i.count===a)return{ok:!0,...i};if(E.length<u)return a!==null?{ok:!1,seq:null,claimId:null,reason:"count"}:{ok:!0,...i}}}};return{steps:Kn,store:{auth:Tt((s,a)=>g({sql:s,params:a})," AND expires_at > "+_.sql),tenants:w,principals:v,sites:X,tokens:M,grants:F,enrollments:J,policies:W,operations:Q,approvals:q,challenges:Jn,passkeys:Gn,writers:Yn,audit:Vn,resolve:Zn}}}var Ye=(e,t)=>Nr(e,t).store;var ke=Object.freeze([me]),oe=1024,_r=36e5,V=(e,t)=>[e,{error:{kind:t}}];async function Ke(e){let t=e.body?.getReader(),n=new Uint8Array(oe),r=0;for(;t;){let{done:o,value:c}=await t.read();if(o)break;if(r+c.length>oe)return t.cancel().catch(()=>{}),null;n.set(c,r),r+=c.length}return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(n.subarray(0,r))}async function jt(e,t){if(new URL(e.url).search)return V(400,"invalid_query");let n;try{n=await Ke(e)}catch{return V(400,"invalid_request")}return n===null?V(413,"too_large"):t.includes(n)?null:V(400,"invalid_request")}async function Rr(e,t){let n=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e,t])));return Array.from(new Uint8Array(n),r=>r.toString(16).padStart(2,"0")).join("")}async function Ft(e,t){let n=await t;return n.kind==="unknown"?e.resolve(n.claimId):n}var Ze=(e,t)=>e?.required_action===S.testChange&&e.principal===t.principal;async function qt(e,{tenant:t,site:n,caller:r,request:o}){if(o.headers.get("content-type")!=="application/json")return V(415,"unsupported_media_type");let c=await jt(o,ke);if(c)return c;let f=o.headers.get("idempotency-key")??"";if(!/^[A-Za-z0-9_-]{1,128}$/.test(f))return V(400,"invalid_idempotency_key");let g=await e.enrollments.get(t,n),m=await e.policies.get(t,n),y=await Ft(e,e.operations.submit({claimId:te(),tenant:t,site:n,key:f,request:ke[0],action:S.testChange,requesterDigest:r.digest,ttl:_r,changeId:await Rr(r.principal,f),enrollmentRevision:g?.revision??1,policyRevision:m?.revision??1}));if(y.kind==="won")return[201,{operationId:y.claimId,state:"queued"}];if(y.kind==="existing")return[200,{operationId:y.operation.id,state:y.operation.state}];if(y.kind==="limited")return[...V(429,"limited"),{"retry-after":String(Math.ceil(y.retryAfter/1e3))}];let p={conflict:409,refused:409,unsupported:409}[y.kind];return p?V(p,y.kind):V(503,"store_unavailable")}async function Ut(e,{tenant:t,site:n,id:r,caller:o,request:c}){let f=await jt(c,[""]);if(f)return f;let g=await e.operations.get(t,n,r);if(!Ze(g,o))return V(404,"not_found");let m=[200,{operationId:r,state:"cancelled"}];if(g.state==="cancelled")return m;let{kind:y}=await Ft(e,e.operations.cancel({claimId:te(),tenant:t,site:n,operationId:r,requesterDigest:o.digest}));return y==="won"?m:y==="refused"?V(409,"refused"):V(503,"store_unavailable")}var $r=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/,vr={capabilities:"GET",sites:"GET","preflights/site-add":"POST"},Dr=/^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;function Jt(e){let t=$r.exec(new URL(e.url).pathname);if(!(!t||e.method!==vr[t[2]]))return{tenant:t[1],name:t[2]}}var Pt=e=>/^Bearer ([A-Za-z0-9_-]+)$/i.exec(e.headers.get("authorization")??"")?.[1],Ve=({kind:e})=>e==="store_unavailable"?[503,{error:{kind:e}}]:[403,{error:{kind:"forbidden"}}],B=(e,t)=>[e,{error:{kind:t}}],Gt=(e,t)=>{let n=e.filter(r=>r.action===t);return{tenantWide:n.some(r=>r.site===null),sites:[...new Set(n.map(r=>r.site).filter(r=>r!==null))].sort()}};function Or(e,t,{auth:n,siteStatus:r,writeStore:o,preflight:c}){let f={[S.siteRead]:[["sites.list",typeof n?.sites=="function"],["site.status",!!r,"site"]],[S.preflight]:[["site.add.preflight",!!c?.available(t),"tenant"]],[S.operationsRead]:[["operations.read",!0,"site"]],[S.testChange]:[["operations.test_change",!!o,"site"]]},g=[];for(let m of[...new Set(e.map(y=>y.action))].sort()){let y=Gt(e,m);for(let[p,h,b]of f[m]??[[m,!1]]){let w=h?b==="tenant"&&!y.tenantWide?"tenant_grant_needed":b==="site"&&!y.sites.length?"site_grant_needed":void 0:"not_served";g.push({capability:p,action:m,...y,support:w?"unavailable":"available",...w&&{reason:w}})}}return{capabilities:g}}async function xr(e,t,n){if(new URL(e.url).search)return B(400,"invalid_query");if(!n?.available(t))return B(501,"capability_unavailable");if(e.headers.get("content-type")!=="application/json")return B(415,"unsupported_media_type");let r,o;try{r=await Ke(e)}catch{return B(400,"invalid_input")}if(r===null)return[413,{error:{kind:"too_large",limit:oe}}];if(!Dr.test(r))return B(400,"invalid_input");try{o=JSON.parse(r)}catch{return B(400,"invalid_input")}let c=await n.run(t,{name:o.name},{signal:e.signal});return c.kind==="preflight"?[200,{kind:"preflight",...c.result}]:c.kind==="invalid_input"?B(400,"invalid_input"):c.kind==="limited"?B(429,"limited"):B(503,c.kind==="busy"?"busy":"unavailable")}async function Yt(e,t,n){let{auth:r,preflight:o,ready:c}=n,{tenant:f,name:g}=e;try{await c()}catch{return B(503,"store_unavailable")}if(g==="preflights/site-add"){let p=await ye(r,Pt(t),{tenant:f,site:null,action:S.preflight});if(!p.allowed)return Ve(p);try{return await xr(t,f,o)}catch{return B(503,"unavailable")}}let m=await wt(r,Pt(t),f);if(!m.allowed)return Ve(m);let y=Gt(m.grants,S.siteRead);if(g==="sites"&&!y.tenantWide&&!y.sites.length)return Ve({kind:"forbidden"});if(new URL(t.url).search||t.body)return B(400,"invalid_query");if(g==="capabilities")return[200,Or(m.grants,f,n)];if(typeof r.sites!="function")return B(501,"capability_unavailable");try{return[200,{sites:(await r.sites(f)).filter(h=>y.tenantWide||y.sites.includes(h)).map(h=>({siteId:h}))}]}catch{return B(503,"store_unavailable")}}var we={type:"string"},Qe=e=>({type:"object",additionalProperties:!1,required:Object.keys(e),properties:e}),Bt=(e,t)=>({description:e,content:{"application/json":{schema:t}}}),zt={403:{description:"Refused"},503:{description:"Store unavailable"}},Xt={name:"tenant",in:"path",required:!0,schema:we};function Kt(e){let t="/api/v1/tenants/{tenant}/",n=(o,c)=>({get:{operationId:o,parameters:[Xt],security:[{bearer:[]}],responses:{200:Bt("Success",c),400:{description:"Unexpected query or request body"},...zt}}}),r={[t+"capabilities"]:n("listCapabilities",Qe({capabilities:{type:"array",items:{type:"object",additionalProperties:!1,required:["capability","action","tenantWide","sites","support"],properties:{capability:we,action:we,tenantWide:{type:"boolean"},sites:{type:"array",items:we},support:{enum:["available","unavailable"]},reason:{enum:["not_served","tenant_grant_needed","site_grant_needed"]}}}}})),[t+"sites"]:n("listSites",Qe({sites:{type:"array",items:Qe({siteId:we})}}))};return e&&(r[t+"preflights/site-add"]={post:{operationId:"preflightSiteAdd",summary:e.summary,parameters:[Xt],security:[{bearer:[]}],requestBody:{required:!0,content:{"application/json":{schema:e.request}}},responses:{200:Bt("The checks of the preflight. Nothing was written",e.response),400:{description:"Unexpected query or input"},...zt,413:{description:"Body above "+oe+" bytes"},415:{description:"Content type is not application/json"},429:{description:"Too many preflight starts. Try again later"},501:{description:"This service cannot run a preflight for this tenant"},503:{description:"Service or store unavailable, or busy"}}}}),r}var Zt=String.raw`:root { color-scheme: light dark; --accent: #0b57d0; --on-accent: #ffffff; }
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
`,Vt=String.raw`export const TEXT_LIMIT = 200;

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
`,Qt=String.raw`import { byId, clean, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`,en=String.raw`import { byId, clean, fact, failureText, fromBase64, limitedText, messages, post, say, toBase64 } from '/assets/pages/ui.js';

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
`;var tn="([A-Za-z0-9_-]{1,256})";var nn=new RegExp("^/passkeys/register/"+tn+"/"+tn+"$");async function rn(e,{tenant:t,site:n,operationId:r}){try{let o=await e.operations.get(t,n,r);if(o?.required_action!==S.testChange)return{kind:"refused"};if(o.state==="completed")return{kind:"completed"};if(o.state!=="running")return{kind:"refused"};let{kind:c}=await e.operations.completeTest({claimId:te(),tenant:t,site:n,operationId:r,runClaimId:o.run_claim});return c==="won"?{kind:"completed"}:{kind:(await e.operations.get(t,n,r)).state==="completed"?"completed":c}}catch{return{kind:"unavailable"}}}var ae=class extends Error{constructor(t){super("WebAuthn "+t),this.name="WebAuthnError",this.code=t}},N=(e,t)=>{if(!e)throw new ae(t)};function le(e){let t="";for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll("+","-").replaceAll("/","_").replaceAll("=","")}function ce(e){N(typeof e=="string"&&/^[A-Za-z0-9_-]+$/.test(e)&&e.length%4!==1,"malformed");let t=Uint8Array.from(atob(e.replaceAll("-","+").replaceAll("_","/")),n=>n.charCodeAt(0));return N(le(t)===e,"malformed"),t}var sn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",e)),tt=(e,t)=>e.length===t.length&&e.every((n,r)=>n===t[r]);function Ie(e,t,n){N(n<8&&t<e.length,"malformed");let r=e[t]>>5,o=e[t]&31,c=t+1,f=o;if(r===7)return N(o>=20&&o<=22,"malformed"),[[!1,!0,null][o-20],c];if(o>=24){N(o<=26,"malformed");let y=1<<o-24;N(c+y<=e.length,"malformed"),f=0;for(let p of e.subarray(c,c+y))f=f*256+p;N(f>=[24,256,65536][o-24],"malformed"),c+=y}if(r===0)return[f,c];if(r===1)return[-1-f,c];if(r===2||r===3){N(f<=e.length-c,"malformed");let y=e.subarray(c,c+f);return[r===2?y:cn(y),c+f]}N(r!==6,"malformed");let g=()=>{let[y,p]=Ie(e,c,n+1);return c=p,y};if(r===4){let y=[];for(let p=0;p<f;p++)y.push(g());return[y,c]}let m=new Map;for(let y=0;y<f;y++){let p=g();N(["string","number"].includes(typeof p)&&!m.has(p),"malformed"),m.set(p,g())}return[m,c]}function on(e){let[t,n]=Ie(e,0,0);return N(n===e.length,"malformed"),t}function cn(e){try{return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(e)}catch{throw new ae("malformed")}}function ln(e,{type:t,challenge:n,origin:r}){let o=cn(e),c;try{c=JSON.parse(o)}catch{throw new ae("malformed")}N(c!==null&&typeof c=="object"&&!Array.isArray(c)&&JSON.stringify(c)===o.replaceAll("\\/","/"),"malformed"),N(c.type===t,"type"),N(typeof n=="string"&&n.length>0&&c.challenge===n,"challenge"),N(typeof r=="string"&&c.origin===r,"origin"),N((c.crossOrigin===void 0||c.crossOrigin===!1)&&c.topOrigin===void 0,"cross_origin")}async function dn(e,t,n){N(e.length>=37,"malformed"),N(typeof t=="string"&&t.length>0&&tt(e.subarray(0,32),await sn(new TextEncoder().encode(t))),"rp_id");let r=e[32];N(r&1,"user_presence"),N(r&4,"user_verification");let o=!!(r&8),c=!!(r&16);N(o||!c,"backup_flags");let f=new DataView(e.buffer,e.byteOffset).getUint32(33);N(!!(r&64)===n,"malformed");let g={signCount:f,backupEligible:o,backupState:c},m=37;if(n){N(e.length>=55,"malformed");let y=e[53]*256+e[54];m=55+y,N(y>=1&&y<=1023&&m<e.length,"credential_id"),g.credentialId=e.subarray(55,m);let[,p]=Ie(e,m,0);g.publicKey=e.subarray(m,p),m=p}if(r&128){let[y,p]=Ie(e,m,0);N(y instanceof Map,"malformed"),m=p}return N(m===e.length,"malformed"),g}var et=2n**256n-2n**224n+2n**192n+2n**96n-1n,Ir=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,an=e=>e.reduce((t,n)=>t<<8n|BigInt(n),0n);function Cr(e,t){return e<et&&t<et&&(t*t-e*e*e+3n*e-Ir)%et===0n}async function un(e){let t=on(e);N(t instanceof Map,"public_key");let n=(m,y)=>{let p=t.get(m);return N(p instanceof Uint8Array&&(y===void 0||p.length===y),"public_key"),p},r=t.get(3);N(r===-7||r===-257,"algorithm");let o,c,f,g;if(r===-7){N(t.size===5&&t.get(1)===2&&t.get(-1)===1,"public_key");let m=n(-2,32),y=n(-3,32);N(Cr(an(m),an(y)),"public_key"),o="raw",c=Uint8Array.from([4,...m,...y]),f={name:"ECDSA",namedCurve:"P-256"}}else{let m=n(-1),y=n(-2);g=m.length,N(t.size===4&&t.get(1)===3&&m.length>=256&&m.length<=512&&m[0]>=(m.length===256?128:1)&&m.at(-1)%2===1&&tt(y,[1,0,1]),"public_key"),o="jwk",c={kty:"RSA",n:le(m),e:le(y)},f={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}}try{return{algorithm:r,signatureLength:g,key:await crypto.subtle.importKey(o,c,f,!1,["verify"])}}catch{throw new ae("public_key")}}function Lr(e){let t=new Uint8Array(64);N(e.length>=8&&e.length<=72&&e[0]===48&&e[1]===e.length-2,"signature");let n=2;for(let r of[32,64]){let o=e[n+1],c=e.subarray(n+2,n+2+o);N(e[n]===2&&o>=1&&o<=33&&c.length===o,"signature");let f=c[0]===0;N(c[0]<128&&(f?o>1&&c[1]>=128:o<=32),"signature");let g=f?c.subarray(1):c;t.set(g,r-g.length),n+=2+o}return N(n===e.length,"signature"),t}async function Mr(e,t,n){let{algorithm:r,signatureLength:o,key:c}=await un(e),f;r===-7?f=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},c,Lr(t),n):(N(t.length===o,"signature"),f=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",c,t,n)),N(f===!0,"signature")}async function pn({credentialId:e,clientDataJSON:t,attestationObject:n,challenge:r,origin:o,rpId:c}){ln(ce(t),{type:"webauthn.create",challenge:r,origin:o});let f=on(ce(n));N(f instanceof Map&&f.size===3&&typeof f.get("fmt")=="string"&&f.get("attStmt")instanceof Map&&f.get("authData")instanceof Uint8Array,"malformed");let g=await dn(f.get("authData"),c,!0);return N(tt(g.credentialId,ce(e)),"credential_id"),await un(g.publicKey),{credentialId:e,publicKey:le(g.publicKey),signCount:g.signCount,backupEligible:g.backupEligible,backupState:g.backupState}}async function fn({credentialId:e,clientDataJSON:t,authenticatorData:n,signature:r,challenge:o,origin:c,rpId:f,passkey:g}){N(typeof g?.credentialId=="string"&&e===g.credentialId,"credential_id");let m=ce(t),y=ce(n);ln(m,{type:"webauthn.get",challenge:o,origin:c});let{signCount:p,backupEligible:h,backupState:b}=await dn(y,f,!1);N(h===g.backupEligible,"backup_flags");let w=new Uint8Array(y.length+32);return w.set(y),w.set(await sn(m),y.length),await Mr(ce(g.publicKey),ce(r),w),N(p>g.signCount||p===0&&g.signCount===0,"counter"),{signCount:p,backupState:b}}var Hr=Object.freeze(["register","confirm","refuse"]),Wr=Hr.slice(1),nt=()=>le(crypto.getRandomValues(new Uint8Array(32))),gn=async e=>new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(e))),de=async e=>Array.from(await gn(e),t=>t.toString(16).padStart(2,"0")).join(""),Ce=/^[A-Za-z0-9_-]{43}$/,hn=/^[A-Za-z0-9_-]{1,256}$/,jr=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;async function rt(e,t,...n){return le(await gn(JSON.stringify(["pagefeather-passkey-1",e,t,...n])))}function Fr(e,t){let{hostname:n}=new URL(e);return n!==t&&!n.endsWith("."+t)}var He=class extends Error{},z=(e,t)=>{if(!e)throw new He(t)},Le=e=>async t=>{try{return await e(t)}catch(n){return n instanceof He?{kind:"refused",reason:n.message}:n instanceof ae?{kind:"refused",reason:n.code}:{kind:"unavailable",error:n}}};function mn({store:e,origin:t,rpId:n,accepts:r=[S.testChange]}){let o=new URL(t);if(o.origin!==t||o.hostname!==n||o.protocol!=="https:"&&n!=="localhost")throw new Error("The RP ID must be the full host of the management origin");async function c(p){let h=await p;return h.kind==="unknown"&&(h=await e.resolve(h.claimId)),h.kind}async function f(p,h,b,w){let $=await c(p);if($==="won")return null;if($!=="refused")return{kind:$};let v=await e.challenges.retryAfter(h,b,w);return z(v!==null,"store"),{kind:"limited",retryAfter:v}}async function g(p,h){z(hn.test(p)&&hn.test(h),"input");let b=await e.enrollments.get(p,h);return z(b?.state==="active","enrollment"),z(Fr(b.admin_origin,n),"admin_host"),b}async function m(p,h,b,w){z(Wr.includes(w),"purpose"),z(jr.test(b),"input");let $=await e.operations.get(p,h,b);return z($&&r.includes($.required_action),"operation"),$}let y=(p,h,b)=>rt(p,h,b.tenant,b.site,b.id,b.digest,b.enrollment_revision,b.policy_revision);return Object.freeze({origin:t,beginRegistration:Le(async({tenant:p,site:h,link:b})=>{z(Ce.test(b),"input");let w=await g(p,h),$=nt(),v=await de(b),X=await rt($,"register",p,h,v),M=await f(e.challenges.issue({claimId:te(),actor:"passkey-page",tenant:p,site:h,purpose:"register",digest:await de(X),linkDigest:v,ttl:Z.challenge}),p,h,{linkDigest:v});return M||{kind:"ok",nonce:$,adminOrigin:w.admin_origin,options:{challenge:X,rp:{id:n,name:"Pagefeather management at "+o.host},user:{id:nt(),name:h,displayName:h},pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],authenticatorSelection:{residentKey:"required",requireResidentKey:!0,userVerification:"required"},attestation:"none",timeout:Z.challenge}}}),finishRegistration:Le(async({tenant:p,site:h,link:b,nonce:w,credentialId:$,clientDataJSON:v,attestationObject:X})=>{z(Ce.test(b)&&Ce.test(w),"input"),await g(p,h);let M=await de(b),H=await rt(w,"register",p,h,M),F=await pn({credentialId:$,clientDataJSON:v,attestationObject:X,challenge:H,origin:t,rpId:n}),J=te(),W=await c(e.passkeys.register({claimId:J,tenant:p,site:h,linkDigest:M,challengeDigest:await de(H),...F,ttl:Z.registration}));return z(W!=="refused","store"),W!=="won"?{kind:W}:{kind:"ok",pendingId:J,shortCode:await Ge(F.publicKey)}}),beginDecision:Le(async({tenant:p,site:h,operationId:b,purpose:w})=>{let $=await g(p,h),v=await m(p,h,b,w),X=await e.policies.get(p,h),M=nt(),H=await y(M,w,v),F=await f(e.challenges.issue({claimId:te(),actor:"passkey-page",tenant:p,site:h,purpose:w,digest:await de(H),operationId:b,ttl:Z.challenge}),p,h,{operationId:b});return F||{kind:"ok",nonce:M,options:{challenge:H,rpId:n,allowCredentials:[],userVerification:"required",timeout:Z.challenge},change:{operationId:b,changeId:v.change_id,action:v.required_action,request:JSON.parse(v.request),digest:v.digest,created:v.created,expiresAt:v.expires_at,adminOrigin:$.admin_origin,onePersonConfirms:X?.self_confirm===1}}}),finishDecision:Le(async({tenant:p,site:h,operationId:b,purpose:w,nonce:$,credentialId:v,clientDataJSON:X,authenticatorData:M,signature:H})=>{z(Ce.test($),"input");let F=await g(p,h),J=await m(p,h,b,w),W=await e.passkeys.get(p,h,v);z(W?.enabled===1,"passkey");let Q=await y($,w,J),q=w==="confirm"&&J.required_action===S.testChange&&["running","completed"].includes(J.state),{signCount:j,backupState:G}=await fn({credentialId:v,clientDataJSON:X,authenticatorData:M,signature:H,challenge:Q,origin:t,rpId:n,passkey:{credentialId:W.credential_id,publicKey:W.public_key,signCount:q?0:W.sign_count,backupEligible:W.backup_eligible===1}});if(q)z(await e.challenges.startedWith({tenant:p,site:h,operationId:b,challengeDigest:await de(Q),credentialId:v}),"store");else{w==="confirm"&&await e.operations.completeLeftTest({tenant:p,site:h});let U=await c(e.challenges[w]({claimId:te(),tenant:p,site:h,operationId:b,challengeDigest:await de(Q),credentialId:v,signCount:j,backupState:G}));if(z(U!=="refused","store"),U!=="won")return{kind:U}}let D="refused";return w==="confirm"&&(D=(await rn(e,{tenant:p,site:h,operationId:b})).kind==="completed"?"completed":"running"),{kind:"ok",operationId:b,changeId:J.change_id,state:D,final:D!=="running",adminOrigin:F.admin_origin}})})}var qr={invalid_request:400,refused:403,wrong_origin:403,method_not_allowed:405,too_large:413,unsupported_media_type:415,limited:429,unavailable:503,unknown:503},En=(e,t)=>Response.json(t,{status:e,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}),re=(e,t)=>En(qr[e],{error:{kind:e,retryAfter:t}}),yn=()=>re("unavailable"),Ur=16384;async function Pr(e){let t=e.body?.getReader(),n=[],r=0;for(;t;){let{done:f,value:g}=await t.read();if(f)break;if(r+=g.length,r>Ur)return t.cancel().catch(()=>{}),null;n.push(g)}let o=new Uint8Array(r),c=0;for(let f of n)o.set(f,c),c+=f.length;return new TextDecoder("utf-8",{fatal:!0,ignoreBOM:!0}).decode(o)}var Me=(e,t,n)=>Object.freeze({method:"POST",path:"/api/v1/tenants/{tenant}/sites/{site}/passkeys/"+e,async handle(r,{flow:o,params:{tenant:c,site:f}}){if(r.method!=="POST")return re("method_not_allowed");if(r.headers.has("authorization")||new URL(r.url).search)return re("invalid_request");if(r.headers.get("sec-fetch-site")!=="same-origin"||r.headers.get("origin")!==o.origin)return re("wrong_origin");if(r.headers.get("content-type")!=="application/json")return re("unsupported_media_type");let g;try{let h=await Pr(r);if(h===null)return re("too_large");if(g=JSON.parse(h),JSON.stringify(g)!==h||Object.keys(g).sort().join()!==[...n].sort().join()||!Object.values(g).every(b=>typeof b=="string"))return re("invalid_request")}catch{return re("invalid_request")}let m=await o[t]({...g,tenant:c,site:f});if(m.kind!=="ok")return re(m.kind,m.retryAfter);let{kind:y,...p}=m;return En(200,p)}}),bn=Object.freeze([Me("registration/begin","beginRegistration",["link"]),Me("registration/finish","finishRegistration",["link","nonce","credentialId","clientDataJSON","attestationObject"]),Me("decision/begin","beginDecision",["operationId","purpose"]),Me("decision/finish","finishDecision",["operationId","purpose","nonce","credentialId","clientDataJSON","authenticatorData","signature"])]);var Br=Object.freeze({"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'","cross-origin-opener-policy":"same-origin","cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY","cache-control":"no-store"}),it="text/javascript; charset=utf-8",zr=new Map([["/assets/pages/style.css",["text/css; charset=utf-8",Zt]],["/assets/pages/ui.js",[it,Vt]],["/assets/pages/register.js",[it,Qt]],["/assets/pages/confirm.js",[it,en]]]),Xr={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},ue=e=>String(e).replace(/[&<>"']/g,t=>Xr[t]);function wn({title:e,module:t,data:n,main:r}){let o=Object.entries(n).map(([c,f])=>" data-"+c+'="'+ue(f)+'"');return`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${ue(e)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${ue(t)}"><\/script>
</head>
<body>
<main${o.join("")}>
<h1>${ue(e)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${r}
</main>
</body>
</html>
`}var An=(e,t)=>"/api/v1/tenants/"+e+"/sites/"+t+"/passkeys/",Sn=(e,t)=>`<dt>Tenant</dt><dd class="stored">${ue(e)}</dd>
<dt>Site</dt><dd class="stored">${ue(t)}</dd>`,Jr=(e,t,n)=>wn({title:"Register a passkey",module:"register.js",data:{api:An(t,n)},main:`<p class="note">This passkey is tied to the host
<strong id="host">${ue(new URL(e.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${Sn(t,n)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`}),Gr=(e,t,n)=>wn({title:"Confirm a change",module:"confirm.js",data:{api:An(e,t),operation:n},main:`<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${Sn(e,t)}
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
</section>`}),We="([A-Za-z0-9_-]{1,256})",Yr="([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})",Kr=new RegExp("^/changes/"+We+"/"+We+"/"+Yr+"$"),Zr=bn.map(e=>({route:e,pattern:new RegExp("^"+e.path.replace("{tenant}",We).replace("{site}",We)+"$")})),Tn=(e,t)=>new Response(t,{headers:{...Br,"content-type":e}}),kn=e=>Tn("text/html; charset=utf-8",e);function Nn({flow:e,ready:t=async()=>{}}){return async n=>{let r=new URL(n.url).pathname;for(let{route:f,pattern:g}of Zr){let m=g.exec(r);if(m){try{await t()}catch{return yn()}return await f.handle(n,{flow:e,params:{tenant:m[1],site:m[2]}})}}if(n.method!=="GET")return null;let o=zr.get(r);if(o)return Tn(...o);let c=nn.exec(r);return c?kn(Jr(e,c[1],c[2])):(c=Kr.exec(r),c?kn(Gr(c[1],c[2],c[3])):null)}}var $n=[{method:"GET",path:"/api/v1/health",public:!0,operationId:"getHealth"},{method:"GET",path:"/api/v1/openapi.json",public:!0,operationId:"getOpenapi"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/status",action:S.siteRead,operationId:"getSiteStatus"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",action:S.operationsRead,operationId:"listOperations"},{method:"GET",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}",action:S.operationsRead,operationId:"getOperation"}],Vr={operationId:{type:"string"},state:{type:"string"}},_n={400:{description:"Unexpected query, body or key"},401:{description:"Invalid token"},403:{description:"Permission denied"},413:{description:"Body above "+oe+" bytes"},503:{description:"Store unavailable, or the result is not known. Send the same request again"}},at=e=>({description:e,content:{"application/json":{schema:{type:"object",properties:Vr}}}}),Qr=[{operationId:"submitOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations",parameters:[{name:"Idempotency-Key",in:"header",required:!0,schema:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}],requestBody:{required:!0,content:{"application/json":{schema:{description:"The exact text, with no space: "+ke.join(" or "),enum:ke.map(e=>JSON.parse(e))}}}},responses:{..._n,200:at("The operation of an earlier request with this key"),201:at("Queued. A passkey must confirm it"),409:{description:"Refused, not supported by this store, or another request has this key"},415:{description:"Content type is not application/json"},429:{description:"The person or the tenant is at a limit",headers:{"Retry-After":{description:"Seconds until a place is free",schema:{type:"integer"}}}}}},{operationId:"cancelOperation",path:"/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel",parameters:[],responses:{..._n,200:at("Cancelled"),404:{description:"No such operation of this person"},409:{description:"The operation is not queued"}}}];function ei({writes:e=!1,preflight:t}={}){let n={};for(let r of $n){let o=[...r.path.matchAll(/\{(\w+)\}/g)].map(c=>({name:c[1],in:"path",required:!0,schema:{type:"string"}}));r.path.endsWith("/operations")&&o.push({name:"limit",in:"query",schema:{type:"integer",minimum:1,maximum:100,default:50}},{name:"cursor",in:"query",schema:{type:"string",maxLength:256}}),n[r.path]={[r.method.toLowerCase()]:{operationId:r.operationId,parameters:o,security:r.public?[]:[{bearer:[]}],responses:{200:{description:"Success"},401:{description:"Invalid token"},403:{description:"Permission denied"},503:{description:"Store unavailable"}}}}}n["/api/v1/tenants/{tenant}/sites/{site}/status"].get.responses={200:{description:"CLI result, including refusals and failures",content:{"application/json":{schema:{$ref:"#/components/schemas/SiteStatus"}}}},400:{description:"Unexpected query or request body"},401:{description:"Invalid token"},403:{description:"Permission denied"},404:{description:"Site unavailable"},503:{description:"Execution outcome unknown, service unavailable, or busy"}},Object.assign(n,Kt(t));for(let{path:r,parameters:o,...c}of e?Qr:[]){let f=[...r.matchAll(/\{(\w+)\}/g)].map(g=>({name:g[1],in:"path",required:!0,schema:{type:"string"}}));n[r]={...n[r],post:{parameters:[...f,...o],security:[{bearer:[]}],...c}}}return{openapi:"3.1.0",info:{title:"Pagefeather management API",version:"1.0.0"},components:{securitySchemes:{bearer:{type:"http",scheme:"bearer"}},schemas:{SiteStatus:{type:"object",required:["kind","siteId","outcome","cli"],properties:{kind:{const:"status"},siteId:{type:"string"},outcome:{enum:["completed","failed","refused","partial"]},cli:{type:"object",required:["schema","command","code","ok","error"],properties:{schema:{const:1},command:{type:["string","null"]},code:{enum:[0,1,2,3]},ok:{type:"boolean"},state:{enum:["present","absent","unowned","unreadable"]},error:{type:["object","null"],properties:{kind:{type:"string"}}}}}}}}},paths:n}}function Rn(e,t=!1){let n={operationId:e.id,state:e.state,created:e.created,updated:e.updated};return t&&(n.result=e.result?Ee(JSON.parse(e.result)):null),n}function x(e,t,n={}){return Response.json(t,{status:e,headers:{"cache-control":"no-store",...n}})}function vn({auth:e,operations:t,siteStatus:n,preflight:r,writeStore:o,origin:c,ready:f=async()=>{}}){let g=o&&c?.rpId?Nn({flow:mn({store:o,origin:c.origin,rpId:c.rpId}),ready:f}):void 0,m=async(h,b,w,$)=>{let v=/^Bearer ([A-Za-z0-9_-]+)$/i.exec(h.headers.get("authorization")??"")?.[1];return ye(e,v,{tenant:b,site:w,action:$})},y=async(...h)=>{try{await f()}catch{return{allowed:!1,kind:"store_unavailable"}}return m(...h)},p=({kind:h})=>x({unauthenticated:401,forbidden:403,store_unavailable:503}[h]??503,{error:{kind:h}});return async h=>{let b=await g?.(h);if(b)return b;let w=new URL(h.url).pathname;if(h.method==="GET"&&w==="/api/v1/health")return x(200,{version:"1",status:"ok"});if(h.method==="GET"&&w==="/api/v1/openapi.json")return x(200,ei({writes:!!o,preflight:r?.schema}));let $=Jt(h);if($)return x(...await Yt($,h,{auth:e,siteStatus:n,writeStore:o,preflight:r,ready:f}));let v=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(w);if(h.method==="GET"&&v){let[,q,j]=v,G=$n.find(U=>U.path.endsWith("/status")),D=await y(h,q,j,G.action);if(!D.allowed)return p(D);if(new URL(h.url).search||h.body)return x(400,{error:{kind:"invalid_query"}});if(!n)return x(503,{error:{kind:"unavailable"}});try{let U=await n(q,j,{signal:h.signal,principal:D.principal,digest:D.digest});return U.kind==="not_found"?x(404,{error:{kind:"not_found"}}):U.kind!=="status"?x(503,{error:{kind:U.kind}}):x(200,U)}catch{return x(503,{error:{kind:"unavailable"}})}}let X=o&&h.method==="POST"&&/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(w);if(X){let[,q,j,G]=X,D=await y(h,q,j,S.testChange);if(!D.allowed)return p(D);try{return x(...await(G?Ut:qt)(o,{tenant:q,site:j,id:G,caller:D,request:h}))}catch{return x(503,{error:{kind:"store_unavailable"}})}}let M=/^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(w);if(h.method!=="GET"||!M)return x(404,{error:{kind:"not_found"}});let[,H,F,J]=M,W=await y(h,H,F,S.operationsRead),Q=o&&J&&W.kind==="forbidden"?await m(h,H,F,S.testChange):W;if(!Q.allowed)return p(Q);try{if(J){let D=await t.get(H,F,J);return D&&(W.allowed||Ze(D,Q))?x(200,Rn(D,!0)):x(404,{error:{kind:"not_found"}})}let q=new URL(h.url).searchParams,j=q.get("limit");if([...q.keys()].some(D=>!["limit","cursor"].includes(D))||j!==null&&!/^[0-9]{1,3}$/.test(j))return x(400,{error:{kind:"invalid_query"}});let G;try{G=await t.historyPage(H,F,{limit:j===null?50:Number(j),cursor:q.get("cursor")})}catch(D){if(["Invalid limit","Invalid cursor"].includes(D.message))return x(400,{error:{kind:"invalid_query"}});throw D}return x(200,{operations:G.operations.map(D=>Rn(D)),nextCursor:G.nextCursor})}catch{return x(503,{error:{kind:"store_unavailable"}})}}}function ti(){let e=new Map,t=0;return{take(n){let r=e.get(n)??0;if(t>=4||r>=2)return null;t++,e.set(n,r+1);let o=!1;return()=>{o||(o=!0,t--,e.set(n,e.get(n)-1),e.get(n)||e.delete(n))}}}}function Dn(e,{share:t=!0,pool:n=ti()}={}){let r=new Map;return async(o,c,{signal:f,principal:g,digest:m}={})=>{let y=JSON.stringify([o,c]);if(f?.aborted)return{kind:"unknown"};let p=r.get(y);if(!p){let w=n.take(o);if(!w)return{kind:"busy"};p=Object.assign(new Set,{release:w}),r.set(y,p)}if(p.size>=32||[...p].some(w=>w.controller.signal.aborted))return{kind:"busy"};let h=t?p.values().next().value:void 0;if(!h){let w=new AbortController,$=Promise.resolve().then(()=>e(o,c,{signal:w.signal,principal:g,digest:m})).finally(()=>{p.delete(h),p.size===0&&(r.delete(y),p.release())});h={controller:w,promise:$,callers:0},p.add(h)}h.callers++;let b;try{if(!f)return await h.promise;let w=new Promise($=>{b=()=>$({kind:"unknown"}),f.addEventListener("abort",b,{once:!0}),f.aborted&&b()});return await Promise.race([h.promise,w])}finally{b&&f.removeEventListener("abort",b),h.callers--,h.callers===0&&f?.aborted&&h.controller.abort()}}}var ni=["completed","failed","refused","partial"],ri=["usage","refused","locked","unsupported","auth","provider","partial","failed"];function On(e,t){if(e?.kind!=="status")return{kind:["busy","unknown","not_found"].includes(e?.kind)?e.kind:"unavailable"};let n=e.cli;if(e.siteId!==t||n?.schema!==1||![0,1,2,3].includes(n.code)||n.ok!==(n.code===0)||e.outcome!==ni[n.code]||n.command!=="site status"&&!(n.command===null&&n.code===2&&n.error?.kind==="refused")||(n.ok?n.error!==null:!ri.includes(n.error?.kind)))return{kind:"unknown"};let r={schema:1,command:n.command,code:n.code,ok:n.ok,error:n.ok?null:{kind:n.error.kind}};return["present","absent","unowned","unreadable"].includes(n.state)&&(r.state=n.state),{kind:"status",siteId:t,outcome:e.outcome,cli:r}}var ii=e=>typeof e=="string"&&/^[a-f0-9]{40}$/.test(e);function st({auth:e,operations:t,executor:n,revision:r,writeStore:o,origin:c,ready:f}={}){let g=ii(r)&&typeof n?.status=="function"?Dn(async(y,p,{signal:h,principal:b,digest:w})=>{let $=await n.status({tenant:y,site:p,principal:b,digest:w,command:"site status",revision:r},{signal:h});return On($,p)},{share:!1}):void 0;return vn({auth:e,operations:t,siteStatus:g&&((y,p,h)=>g(y,p,{...h,signal:AbortSignal.any([h.signal,AbortSignal.timeout(12e3)])})),writeStore:o,origin:c,ready:f})}var ai="private, no-store, no-cache, max-age=0",si={"cache-control":ai,"cdn-cache-control":"no-store","surrogate-control":"no-store"},oi={"content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer"},ci="max-age=31536000",je="PF_MANAGEMENT_WRITES",xn="test-change",Fe=e=>e===xn,In=(e,t)=>!e||Fe(t)?e:_t(e),li=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;function ot(e,{localPort:t}={}){if(typeof e!="string")return null;let n;try{n=new URL(e)}catch{return null}if(n.origin!==e)return null;if(t===void 0){if(n.protocol!=="https:"||!li.test(n.hostname))return null}else if(n.protocol!=="http:"||!["127.0.0.1","localhost"].includes(n.hostname)||Number(n.port||80)!==t)return null;return Object.freeze({origin:e,host:n.host,rpId:n.hostname==="127.0.0.1"?null:n.hostname})}function Cn(e,t=!1){let n=new Headers(e.headers);for(let[r,o]of Object.entries(si))n.set(r,o);n.set("x-content-type-options","nosniff"),t||n.set("strict-transport-security",ci);for(let[r,o]of Object.entries(oi))n.has(r)||n.set(r,o);return new Response(e.body,{status:e.status,headers:n})}function Ae(e,t,n){return Cn(Response.json({error:{kind:t}},{status:e}),n)}function Ln({origin:e,handler:t,accepts:n=()=>!0}){let r=e?.origin.startsWith("http:");return async o=>{if(!e)return Ae(503,"origin_not_configured");let c=null;try{c=new URL(o.url).origin}catch{}if(c!==e.origin||!n(o))return Ae(421,"wrong_origin",r);try{return Cn(await t(o),r)}catch{return Ae(503,"unavailable",r)}}}function Mn(e){if(e.auth&&typeof e.ready!="function")throw console.error("pagefeather management: store_check_missing"),new TypeError("store_check_missing");return e}function Hn(e,t){return e&&t?Mn(t(e)):{}}var di="self-checked";function Wn({ready:e,...t}){return e===di?t:Mn({...t,ready:e})}var ct="PF_MANAGEMENT_STORE_ID",lt="PF_MANAGEMENT_GENERATION";var jn="DB",Fn="PF_MANAGEMENT_ORIGIN",qn=e=>e.some(t=>/^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(t)||/API_?(TOKEN|KEY)/i.test(t));var dt=2,ui="9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10",pi=["char(9)","char(10)","char(13)"].reduce((e,t)=>`replace(${e}, ${t}, ' ')`,"sql"),fi=`SELECT type, name, tbl_name, trim(replace(replace(replace(${pi}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;async function hi(e){let{rows:t}=await e.read({sql:fi+" ORDER BY type, name",params:[]});if(!t.length)throw new L("unavailable");let n=t.map(o=>[o.type,o.name,o.tbl_name,o.sql]),r=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(n)));return Array.from(new Uint8Array(r),o=>o.toString(16).padStart(2,"0")).join("")}async function Un(e){let{rows:t}=await e.read({sql:"SELECT version FROM schema_version LIMIT 2",params:[]});return t.length===1?t[0].version:null}async function Pn(e){if(await hi(e)!==ui)throw new Error("Unsupported management schema. The tables, indexes or triggers are not those of version "+dt)}async function gi(e){if(await Un(e)!==dt)throw new Error("unsupported_schema");await Pn(e)}async function mi(e,{storeId:t,generation:n}){if(!await Wt(e,{storeId:t,generation:n}))throw new Error("wrong_store")}function Bn({storeId:e,generation:t}){return n=>{if(!/^[1-9][0-9]{0,8}$/.test(t??""))return{};let r;try{r=Ye(n,{storeId:e,generation:Number(t)})}catch{return{}}let o,c,f=async()=>{await(o??=gi(n).catch(p=>{throw o=void 0,p})),await mi(n,{storeId:e,generation:Number(t)})},g=()=>c=f().catch(p=>{throw c=void 0,p}),m=()=>c??g(),y=(p,h)=>typeof p[h]!="function"?Object.fromEntries(Object.keys(p[h]).map(b=>[b,y(p[h],b)])):async(...b)=>(await m(),p[h](...b));return{...Object.fromEntries(Object.keys(r).map(p=>[p,y(r,p)])),ready:g}}}var Ei=!0,Xn=e=>ze(bi(e),Ei),yi=15e3;async function zn(e,t){let n,r=new Promise((o,c)=>{n=setTimeout(()=>c(new Error("D1 gave no reply in time")),t)});try{return await Promise.race([e,r])}finally{clearTimeout(n)}}function bi(e,t=yi){let n=o=>{let{sql:c,params:f}=Be(o);return e.prepare(c).bind(...f)},r=o=>{if(o?.success!==!0||!Array.isArray(o.results)||!Number.isSafeInteger(o.meta?.changes))throw new Error("Invalid D1 result");return{rows:o.results.map(c=>({...c})),changes:o.meta.changes}};return{work:se.any,async atomic(o){if(!Array.isArray(o)||!o.length)throw new L("unavailable");let c;try{c=o.map(n)}catch(f){throw new L("unavailable",{cause:f})}try{let f=await zn(e.batch(c),t);if(f.length!==o.length)throw new Error("Invalid D1 result");return f.map(r)}catch(f){throw new L(Rt(String(f?.message)),{cause:f})}},async read(o){let c;try{c=await zn(n(o).all(),t)}catch(f){throw new L("unavailable",{cause:f})}if(c?.meta?.changed_db!==!1||c.meta.rows_written!==0)throw new L("unknown",{cause:new Error("D1 does not report this as a read")});try{return{rows:r(c).rows,changes:0}}catch(f){throw new L("unavailable",{cause:f})}}}}function ki({createDriver:e=Xn,createStore:t}={}){let n=new WeakMap,r=st(),o=(c,f)=>{let g=Fe(c[je]),m=c.CONTROLLER&&typeof c.CONTROLLER=="object"?c.CONTROLLER:c;n.has(m)||n.set(m,new Map);let y=n.get(m),p=g+" "+f.origin;if(!y.has(p)){let h=c[jn],b=m===c.CONTROLLER?Wn(m):Hn(In(h&&e(h),c[je]),t??Bn({storeId:c[ct],generation:c[lt]}));y.set(p,g||b.auth||b.executor?st({...b,origin:f,writeStore:g?b:void 0}):r)}return y.get(p)};return{fetch(c,f={}){if(qn(Object.keys(f)))return Promise.resolve(Ae(503,"forbidden_credential"));let g=ot(f[Fn]);return Ln({origin:g,handler:m=>o(f,g)(m)})(c)}}}var Ma=ki();export{ki as cloudflareHost,Ma as default};
