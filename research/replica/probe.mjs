export async function explain(response,env) {
 if (response.status < 500) return response;
 const id = response.headers.get('x-pf-req');
 if (!id) return response;
 const out = new Response(response.body,response);
 let marker='unavailable';
 try {
  const stub=env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName('php-0'));
  const check=await stub.fetch(new Request('https://php-object/_frame?id='+encodeURIComponent(id)));
  if(check.ok) {
   const {frame}=await check.json();
   if(frame===null) marker='absent';
   else if(frame.req===id && ['kept','open','rolled-back','ended-at-reset'].includes(frame.state) && Number.isInteger(frame.points) && Number.isInteger(frame.undone)) {
    marker=[frame.state,frame.points,frame.undone].join('/');
   }
  }
 } catch {}
 out.headers.set('x-trial-frame',marker);
 return out;
}
