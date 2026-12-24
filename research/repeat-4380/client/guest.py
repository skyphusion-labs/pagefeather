"""Private s4 guest. No credentials, output or URLs to serial logs."""
import hashlib,json,os,signal,subprocess,sys,tarfile,time,urllib.request
from pathlib import Path

class NoFollow(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a):
        return None

def transfer(url,data=None):
    op=urllib.request.build_opener(NoFollow)
    for _ in range(90 if data is None else 4):
        try:
            cmd='GET' if data is None else 'PUT'
            with op.open(urllib.request.Request(url,method=cmd,data=data),timeout=35) as r:
                if r.status==200:
                    return r.read(67108865)
        except Exception:
            time.sleep(2)
    raise RuntimeError('transfer')

def cpu():
    vals=list(map(int,Path('/proc/stat').read_text().splitlines()[0].split()[1:9]))
    return sum(vals),vals[3]+vals[4]

def monitor(work,out,deadline,load,cpu_fn=cpu):
    flag=out.parent/'stop'
    env=dict(os.environ,PF_QUOTA_STOP=str(flag),PF_OUT=str(out),PF_DEADLINE=str(deadline))
    old=cpu_fn()
    with load.open('w') as f:
        job=subprocess.Popen(['/bin/bash','job.sh'],cwd=work,env=env,start_new_session=True,
            stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,stdin=subprocess.DEVNULL)
        try:
            while True:
                code=job.poll()
                if flag.exists() or time.time()>=deadline:
                    code=75 if flag.exists() else 124
                    break
                if code is not None: break
                time.sleep(.5)
                now=cpu_fn()
                dt=now[0]-old[0]
                busy=round(100*(1-(now[1]-old[1])/dt),3) if dt>0 else None
                print(json.dumps(dict(time=time.time(),cpu=busy,load=os.getloadavg()[0])),file=f,flush=True)
                old=now
        finally:
            if job.poll() is None:
                try:
                    os.killpg(job.pid,signal.SIGTERM)
                    job.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    if job.poll() is None: os.killpg(job.pid,signal.SIGKILL)
                except ProcessLookupError: pass
            job.wait()
    return code

def archive(out,target):
    total=0
    with tarfile.open(target,'w:gz',dereference=True) as t:
        for p in sorted(out.rglob('*')):
            if p.is_symlink(): raise ValueError('link')
            if p.is_dir(): continue
            if not p.is_file() or p.stat().st_nlink!=1: raise ValueError('file')
            total+=p.stat().st_size
            if total>60*1024**2: raise ValueError('large')
            t.add(p,arcname=p.relative_to(out),recursive=False)
    return target.read_bytes()

def main(config):
    root=Path.cwd()
    guard=root/'once'
    guard.touch(exist_ok=False)
    work=root/'work'; out=root/'out'
    work.mkdir(); out.mkdir()
    rec=dict(code=70,cpus=os.cpu_count(),started=int(time.time()))
    urls=config['urls']
    def put(name,data):
        transfer(urls[name],data)
        rec[name]=hashlib.sha256(data).hexdigest()
    try:
        put('started',b'1')
        if os.cpu_count()!=4: raise ValueError('cpu')
        payload=transfer(urls['input'])
        if hashlib.sha256(payload).hexdigest()!=config['sha']: raise ValueError('payload')
        put('received',b'1')
        (root/'input').write_bytes(payload)
        with tarfile.open(root/'input','r:gz') as t:
            t.extractall(work,filter='data')
        (root/'input').unlink()
        rc=monitor(work,out,min(config['deadline'],int(time.time())+config['seconds']),root/'cpu.jsonl')
        rec['job_exit']=rc
        if rc==75: put('quota',b'1')
        put('cpu.jsonl',(root/'cpu.jsonl').read_bytes())
        put('output.tar.gz',archive(out,root/'output.tar.gz'))
        rec['code']=rc
    finally:
        rec['ended']=int(time.time())
        transfer(urls['result.json'],json.dumps(rec).encode())

if __name__=='__main__':
    os.umask(0o077)
    try: main(json.loads(Path(sys.argv[1]).read_text()))
    except BaseException: sys.exit(1)
