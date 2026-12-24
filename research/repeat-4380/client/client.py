"""One disposable s4 client. Never print remote replies, config, payload or presigned URLs."""
import argparse,base64,fcntl,gzip,hashlib,json,os,re,secrets,stat,sys,tarfile,time,urllib.error,urllib.request,signal
from pathlib import Path
HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE))
# The SigV4 presigner of the conformance results bucket, used from the tree and not copied. Only presign is imported.
sys.path.append(str(HERE.parents[2]/'tests'/'conformance'/'round'))
from r2 import presign
from guest import NoFollow

PLAN='vc2-4c-8gb'
SENTINEL=dict(ip_type='v4',protocol='tcp',subnet='192.0.2.1',subnet_size=32,port='1')
OUTPUTS=('cpu.jsonl','output.tar.gz')
NAMES=('input','started','received','quota','result.json',*OUTPUTS)
PAYLOAD=('config.json','job.sh','load.py','warm.py')
FIELDS={'origin','load_key','window'}
PROPS={'instance':('instances','instances','label'),'firewall':('firewalls','firewall_groups','description')}
def need(ok,reason):
    if not ok: raise RuntimeError(reason)
def reason(exc):
    """Fixed text of our own errors. Any other error gives its class name only, which carries no URL or reply."""
    return str(exc) if type(exc) is RuntimeError else type(exc).__name__
def private(path):
    st=path.lstat()
    need(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o077,'private file required')

def transfer(method,url,data=None,headers=None):
    req=urllib.request.Request(url,method=method,data=data,headers=headers or {})
    try:
        with urllib.request.build_opener(NoFollow).open(req,timeout=35) as r:
            return r.status,r.read(67108865)
    except urllib.error.HTTPError as e:return e.code,b''
    except Exception:return 0,b''

def cloud(config):
    code=base64.b64encode(gzip.compress(Path(HERE/'guest.py').read_bytes())).decode()
    settings=base64.b64encode(gzip.compress(json.dumps(config).encode())).decode()
    # Avoid command arguments for the URLs. The guest uses the root-only file.
    script=f"""#!/bin/bash
set -eu
umask 077
mkdir /root/pf-s4
cd /root/pf-s4
base64 -d <<'DATA' | gzip -dc > guest.py
{code}
DATA
base64 -d <<'DATA' | gzip -dc > config
{settings}
DATA
left=$(({config['deadline']} + 300 - $(date +%s)))
[ "$left" -gt 300 ] || exit 1
shutdown -P +$((left/60+2))
systemd-run --unit=pf-s4 --property=RuntimeMaxSec="$left" --property=KillMode=control-group --working-directory=/root/pf-s4 /usr/bin/python3 -IB guest.py config
"""
    need(len(script)<16000,'user data too large')
    return base64.b64encode(script.encode()).decode()

class Client:
    def __init__(self,c,path):
        self.c=c
        self.path=path
        self.file=path/'ids.json'
        need(re.fullmatch(r'https://[0-9a-f]{32}\.r2\.cloudflarestorage\.com',c['endpoint']),'endpoint')
        need(re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]',c['bucket']),'bucket')
        self.target=hashlib.sha256((c['endpoint']+'/'+c['bucket']).encode()).hexdigest()
    def save(self,**updates):
        self.state.update(updates)
        tmp=self.path/'ids.tmp'
        with tmp.open('w') as stream:
            json.dump(self.state,stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp,self.file)
    def api(self,m,path,body=None):
        code,data=transfer(m,'https://api.vultr.com/v2/'+path,json.dumps(body).encode() if body is not None else None,
                         {'Authorization':'Bearer '+self.c['vultr_key'],'Content-Type':'application/json'})
        return code,json.loads(data or b'{}')
    def get(self,path):
        status,body=self.api('GET',path)
        need(status==200,'Vultr read refused')
        return body
    def inventory(self,kind):
        path,key,field=PROPS[kind]
        obj=self.get(path+'?per_page=500')
        rows=obj[key]
        need(isinstance(rows,list) and not obj.get('meta',{}).get('links',{}).get('next') and len(rows)<500,'inventory incomplete')
        return rows
    def name(self,kind):
        return self.state['label']+(' sentinel' if kind=='firewall' else '')
    def tagged(self,kind):
        return [x for x in self.inventory(kind) if x[PROPS[kind][2]]==self.name(kind)]
    def signed(self,m,name,ttl=180):
        c=self.c
        q={'X-Amz-Security-Token':c['session_token']} if c.get('session_token') else {}
        return presign(m,c['endpoint'],c['bucket'],'run/'+self.state['label']+'/'+name,q,c['access_key'],c['secret_key'],expires=ttl)
    def obj(self,m,name,data=None):
        return transfer(m,self.signed(m,name),data)
    def remove(self,name):
        status,_=self.obj('HEAD',name)
        if status==404:return
        need(status==200,'R2 head')
        need(self.obj('DELETE',name)[0] in (200,204),'R2 delete')
        need(self.obj('HEAD',name)[0]==404,'R2 still present')
    def reserve(self,kind,payload):
        path,key,field=PROPS[kind]
        self.save(pending=kind)
        status,body=self.api('POST',path,payload)
        if status in (400,401,403,404,422,429) and not self.tagged(kind):
            self.save(pending=None)
        need(status in (200,201,202),'Vultr create failed')
        value=body['firewall_group' if kind=='firewall' else 'instance']['id']
        need(re.fullmatch('[a-fA-F0-9-]{36}',value),'unexpected id')
        self.save(**{kind:value},pending=None)
        return value
    def require_detached(self,fw):
        instances=self.inventory('instance')
        need(all(isinstance(row.get('firewall_group_id'),str) and
                 row['firewall_group_id']!=fw for row in instances),'firewall still attached or membership unreadable')
    def cleanup_one(self,kind):
        path,key,field=PROPS[kind]
        iid=self.state.get(kind)
        # Ambiguous POSTs require operator inspection. A label alone cannot authorize removal.
        need(self.state.get('pending')!=kind,'ambiguous create: nothing is deleted by label, find it by this label (README)')
        if not iid:
            found=[str(row.get('id')) for row in self.tagged(kind)]
            need(not found,'unknown tagged resource with ids '+' '.join(found))
            return
        need(re.fullmatch('[a-fA-F0-9-]{36}',iid),'bad id')
        path+='/'+iid
        status,doc=self.api('GET',path)
        note=None
        if status==200:
            row=doc['firewall_group' if kind=='firewall' else 'instance']
            need(row['id']==iid and row[field]==self.name(kind),'ownership mismatch')
            if kind=='instance':
                need(row['region']=='ord' and row['plan']==PLAN,'instance mismatch')
                # Never a reason to keep a machine: one outside our group has no filter. Delete it, then report.
                if row.get('firewall_group_id')!=self.state.get('firewall'):
                    note='deleted, and it was not in the firewall group of this run'
            else:
                # Vultr omits instance_count on detail and list. Read every attachment.
                need(row.get('instance_count',0)==0,'firewall still attached')
                self.require_detached(iid)
            need(self.api('DELETE',path)[0] in (200,202,204),'delete failed')
        else:need(status==404,'unreadable id')
        for _ in range(12):
            if self.api('GET',path)[0]==404:
                rows=self.inventory(kind)
                if not any(r['id']==iid or r[field]==self.name(kind) for r in rows):return note
            time.sleep(5)
        raise RuntimeError('resource still present')
    def destroy(self):
        private(self.file)
        self.state=json.loads(self.file.read_text())
        need(self.state['target']==self.target and re.fullmatch('s4-[0-9a-f]{16}',self.state['label']),'wrong target')
        # Every step runs or says why not, and every failure is reported: none replaces another.
        label=self.state['label']
        errors=[]
        gone={}
        for kind in ('instance','firewall'):
            who='%s id=%s label=%s'%(kind,self.state.get(kind) or 'unknown',self.name(kind))
            if kind=='firewall' and not gone['instance']:
                # The group stays while the machine may exist: without it the machine has no filter.
                errors.append(who+': kept, the instance is not confirmed absent')
                gone[kind]=False
                continue
            try:
                note=self.cleanup_one(kind)
                gone[kind]=True
                if note:errors.append(who+': '+note)
                if kind=='instance' and self.state.get(kind):time.sleep(20)
            except Exception as exc:
                gone[kind]=False
                errors.append(who+': '+reason(exc))
        if all(gone.values()):
            self.save(resources_absent=True)
            print('Vultr exact ids absent and labels absent',flush=True)
        if self.state.get('objects'):
            def attempt(name,step):
                try:
                    step()
                    return True
                except Exception as exc:
                    errors.append('R2 object run/%s/%s: %s'%(label,name,reason(exc)))
                    return False
            done=attempt('input',lambda:self.remove('input'))
            if self.state.get('pending_download') and not attempt('result.json',self.collect):
                done=False
                errors.append('R2 objects under run/%s/: the results are kept for another destroy'%label)
            else:
                for name in NAMES[1:]:
                    done=attempt(name,lambda:self.remove(name)) and done
            until=self.state.get('urls_expire',0)
            if done and not gone['instance'] and time.time()<until:
                errors.append('R2 objects under run/%s/: the machine can write until %s, run destroy again after that'
                              %(label,time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime(until))))
            elif done:
                self.save(objects_absent=True)
                print('R2 objects absent',flush=True)
        need(not errors,'cleanup failed: '+'; '.join(errors))
    def setup(self,user_data):
        plans=self.get('plans?type=all&per_page=500')['plans']
        plan=next(p for p in plans if p['id']==PLAN)
        need(plan['vcpu_count']==4 and 'ord' in plan['locations'],'plan unavailable')
        need(PLAN in self.get('regions/ord/availability')['available_plans'],'no availability')
        need(not any(x['label'].startswith('s4-') for x in self.inventory('instance')),'another s4 client')
        need(not self.tagged('firewall'),'label in use')
        fw=self.reserve('firewall',dict(description=self.name('firewall')))
        rules='firewalls/'+fw+'/rules'
        need(self.api('POST',rules,dict(SENTINEL,notes='sentinel'))[0] in (200,201,204),'sentinel rejected')
        time.sleep(90)
        rows=self.get(rules)['firewall_rules']
        need(len(rows)==1 and all(str(rows[0][k])==str(v) for k,v in SENTINEL.items()),'sentinel mismatch')
        label=self.name('instance')
        # os_id 2284 is Ubuntu 24.04 LTS x64 in the public list of Vultr. The guest needs its Python 3.12.
        iid=self.reserve('instance',dict(plan=PLAN,os_id=2284,region='ord',label=label,hostname=label,tags=[label],
                        enable_ipv6=False,firewall_group_id=fw,backups='disabled',user_data=user_data))
        for _ in range(30):
            row=self.get('instances/'+iid)['instance']
            need(row['id']==iid and row['label']==label and row['region']=='ord' and row['plan']==PLAN,'wrong instance')
            if row['status']=='active':
                need(row['firewall_group_id']==fw and row['v6_main_ip'] in ('','::'),'unexpected networking')
                self.save(hourly=plan.get('hourly_cost'))
                return
            time.sleep(5)
        raise RuntimeError('boot timeout')
    def collect(self):
        status,body=self.obj('GET','result.json')
        need(status==200,'unreadable report')
        rec=json.loads(body)
        (self.path/'result.json').write_bytes(body)
        for name in OUTPUTS:
            if name not in rec:continue
            for _ in range(3):
                status,data=self.obj('GET',name)
                if status==200 and hashlib.sha256(data).hexdigest()==rec[name]: break
                time.sleep(2)
            else: raise RuntimeError('artifact mismatch: retry destroy for recovery')
            (self.path/name).write_bytes(data)
        quota=rec.get('job_exit')==75 or self.obj('HEAD','quota')[0]==200
        self.save(exit=rec['code'],quota=quota,pending_download=False)
        return rec
    def fetch(self,seconds,payload):
        deadline=int(time.time())+seconds+600
        need(int(self.c['expires'])>deadline+1200,'credential expires too soon')
        need(all(self.obj('HEAD',key)[0]==404 for key in NAMES),'R2 prefix not empty')
        self.save(objects=True,deadline=deadline)
        need(self.obj('PUT','started',b'probe')[0]==200,'probe upload')
        need(self.obj('GET','started')==(200,b'probe'),'probe read')
        self.remove('started')
        # No URL outlives the read window below (deadline+300) by more than a minute, so no write can come later.
        ttl=deadline+360-int(time.time())
        self.save(urls_expire=deadline+360)
        urls={n:self.signed('GET' if n=='input' else 'PUT',n,ttl) for n in NAMES}
        self.setup(cloud(dict(seconds=seconds,deadline=deadline,urls=urls,sha=self.state['sha'])))
        print('Vultr networking and sentinel verified',flush=True)
        received=False
        while time.time()<deadline+300:
            if not received:
                need(time.time()<deadline-seconds,'payload startup timeout')
                if not self.state.get('released'):
                    status,_=self.obj('HEAD','started')
                    need(status in (200,404),'marker read')
                    if status==200:
                        need(self.obj('PUT','input',payload)[0]==200,'release')
                        self.save(released=True)
                elif self.obj('HEAD','received')[0]==200:
                    self.remove('input')
                    self.save(received=True)
                    received=True
                    print('Payload retrieved and deleted',flush=True)
            rc,body=self.obj('GET','result.json')
            if rc==200:
                self.save(pending_download=True)
                rec=self.collect()
                quota=self.state['quota']
                if quota: return 75
                need(rec['code']==0 and rec['cpus']==4 and all(k in rec for k in OUTPUTS),'failed guest')
                return 0
            need(rc in (0,404,429,500,502,503,504),'unreadable result')
            time.sleep(3 if not received else 10)
        raise RuntimeError('deadline')
    def run(self,seconds,path):
        private(path)
        need(60<=seconds<=7200 and 0<path.stat().st_size<=60*1024**2,'invalid bounds')
        payload=path.read_bytes()
        import io
        with tarfile.open(fileobj=io.BytesIO(payload),mode='r:gz') as tar:
            members=tar.getmembers()
            names=[str(Path(m.name)) for m in members]
            need(len(set(names))==len(names) and 'job.sh' in names and tar.getmember(members[names.index('job.sh')].name).isfile(),'missing or duplicate job')
            need(sum(m.size for m in members)<=256*1024**2 and all((m.isfile() or m.isdir()) and
                not Path(m.name).is_absolute() and '..' not in Path(m.name).parts for m in members),'unsafe member')
            # Only the four files of payload.py reach the machine, and its config holds no operator token.
            need(sorted(names)==sorted(PAYLOAD) and all(m.isfile() for m in members),'not the files of payload.py')
            config=json.loads(tar.extractfile(members[names.index('config.json')]).read())
            need(isinstance(config,dict) and set(config)==FIELDS,'config.json is not a client config')
        self.path.mkdir(mode=0o700)
        self.state={}
        self.save(target=self.target,label='s4-'+secrets.token_hex(8),sha=hashlib.sha256(payload).hexdigest())
        try:return self.fetch(seconds,payload)
        finally:
            # One interrupt may request teardown. Do not let a second one interrupt a delete poll.
            with_cleanup=(signal.getsignal(signal.SIGINT),signal.getsignal(signal.SIGTERM))
            signal.signal(signal.SIGINT,signal.SIG_IGN)
            signal.signal(signal.SIGTERM,signal.SIG_IGN)
            try:self.destroy()
            finally:
                signal.signal(signal.SIGINT,with_cleanup[0])
                signal.signal(signal.SIGTERM,with_cleanup[1])

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('action',choices=['run','destroy'])
    p.add_argument('--config',required=True,type=Path)
    p.add_argument('--ledger',required=True,type=Path)
    p.add_argument('--payload',type=Path)
    p.add_argument('--seconds',type=int,default=3600)
    a=p.parse_args()
    private(a.config)
    c=Client(json.loads(a.config.read_text()),a.ledger)
    def interrupt(*_):raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM,interrupt)
    with (HERE/'run.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if a.action=='run':
            need(a.payload is not None,'payload required')
            return c.run(a.seconds,a.payload)
        c.destroy()
        return 0

def cli():
    """Exit status of one command. Any failure, a cleanup failure included, is 1. Only fixed text or a class name is printed."""
    try:return main()
    except (Exception,KeyboardInterrupt) as exc:
        print('Stopped:',reason(exc),file=sys.stderr)
        return 1

if __name__=='__main__':
    os.umask(0o077)
    sys.exit(cli())
