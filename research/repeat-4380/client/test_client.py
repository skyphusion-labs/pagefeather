import json,sys,io,os,subprocess,tempfile,unittest,tarfile,time,hashlib,base64
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parent))
os.umask(0o077)  # the client refuses a file that others can read, as its own main sets it
import client,guest
import payload as payload_mod
import http.server,threading

class Fake(client.Client):
    def __init__(self,path):
        super().__init__(dict(endpoint='https://'+'d'*32+'.r2.cloudflarestorage.com',bucket='fixture',
             access_key='test',secret_key='dummy-value',session_token='simulated',expires=time.time()+43200),path)
        self.live={}
        self.r2={}
        self.sentinel=True
        self.v6=''
        self.exit=0
        self.group='a'*36
    def obj(self,m,key,data=None):
        if m=='PUT':
            self.r2[key]=data
            if key=='input':
                self.r2['received']=b'1'
                rec=dict(cpus=4,code=self.exit,job_exit=self.exit)
                for name in client.OUTPUTS:
                    self.r2[name]=b'result'
                    rec[name]=hashlib.sha256(b'result').hexdigest()
                self.r2['result.json']=json.dumps(rec).encode()
            return 200,b''
        if m=='DELETE':
            self.r2.pop(key,None)
            return 204,b''
        return (200,self.r2[key]) if key in self.r2 else (404,b'')
    def api(self,m,path,body=None):
        if path.startswith('plans?'):return 200,dict(plans=[dict(id=client.PLAN,vcpu_count=4,locations=['ord'])])
        if path.startswith('regions/'):return 200,dict(available_plans=[client.PLAN])
        if path.endswith('rules'):
            if m=='POST':
                self.rule=body
                return 201,{}
            return 200,dict(firewall_rules=[self.rule] if self.sentinel else [])
        fw=path.startswith('firewalls')
        iid=('a' if fw else 'b')*36
        if '?' in path:return 200,{'firewall_groups' if fw else 'instances':[self.live[iid]] if iid in self.live else []}
        prop='firewall_group' if fw else 'instance'
        if m=='POST':
            if not fw:
                self.script=base64.b64decode(body['user_data'])
                assert body['enable_ipv6']==False and body['firewall_group_id']=='a'*36
                self.r2['started']=b'1'
            self.live[iid]=dict(body,id=iid,status='active',instance_count=0,v6_main_ip=self.v6)
            if not fw:self.live[iid]['firewall_group_id']=self.group
            return 201,{prop:self.live[iid]}
        assert path.endswith(iid)
        if m=='DELETE':
            del self.live[iid]
            return 204,{}
        return (200,{prop:self.live[iid]}) if iid in self.live else (404,{})

CONFIG=b'{"origin":"https://window.example","load_key":"dummy-value","window":"c1"}'
def payload(p,name='job.sh',cmd=b'echo ok >"$PF_OUT/result"',config=CONFIG,extra=()):
    with tarfile.open(p,'w:gz') as t:
        for member,data in ((name,cmd),('config.json',config),('load.py',b''),('warm.py',b''),*extra):
            item=tarfile.TarInfo(member)
            item.size=len(data)
            t.addfile(item,io.BytesIO(data))
    p.chmod(0o600)
    return p

class Attachments(unittest.TestCase):
    def test_firewall(self):
        from client import Client
        c=object.__new__(Client)
        for row in [{}, {'firewall_group_id':'held'}, {'firewall_group_id':None}]:
            c.inventory=lambda kind:[row]
            with self.assertRaises(RuntimeError):c.require_detached('held')
        c.inventory=lambda kind:[{'firewall_group_id':'other'}]
        c.require_detached('held')

class Tests(unittest.TestCase):
    def setUp(self):
        d=tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root=Path(d.name)
        self.c=Fake(self.root/'ledger')
        self.p=payload(self.root/'in')
    def runjob(self):
        with patch('time.sleep',return_value=None):
            return self.c.run(300,self.p)
    def test_lifecycle(self):
        self.assertEqual(self.runjob(),0)
        self.assertFalse(self.c.live or self.c.r2)
        self.assertTrue(self.c.state['objects_absent'] and self.c.state['resources_absent'])
        self.assertEqual((self.c.path/'output.tar.gz').read_bytes(),b'result')
        self.assertEqual(subprocess.run(['/bin/bash','-n'],input=self.c.script).returncode,0)
        self.assertIn('X-Amz-Security-Token=simulated',self.c.signed('PUT','started'))
        self.assertNotIn('dummy-value',self.c.signed('PUT','started'))
    def test_quota(self):
        self.c.exit=75
        self.assertEqual(self.runjob(),75)
        self.assertFalse(self.c.live or self.c.r2)
    def test_short_expiry(self):
        self.c.c['expires']=time.time()+1000
        with self.assertRaisesRegex(RuntimeError,'expires'):self.runjob()
        self.assertFalse(self.c.live or self.c.r2)
    def test_missing_sentinel(self):
        self.c.sentinel=False
        with self.assertRaisesRegex(RuntimeError,'sentinel'):self.runjob()
        self.assertFalse(self.c.live or self.c.r2)
    def test_ipv6(self):
        self.c.v6='2001:db8::1'
        with self.assertRaisesRegex(RuntimeError,'networking'):self.runjob()
        self.assertFalse(self.c.live or self.c.r2)
    def test_unsafe_archive(self):
        payload(self.p,'../job.sh')
        with self.assertRaisesRegex(RuntimeError,'job'):self.runjob()
        self.assertFalse(self.c.live or self.c.r2)
    def test_refuse_mismatched_label(self):
        self.runjob()
        self.c.live['b'*36]=dict(id='b'*36,label='other')
        with self.assertRaisesRegex(RuntimeError,'ownership'):self.c.destroy()
        self.assertIn('b'*36,self.c.live)
    def test_interrupted_poll(self):
        normal=self.c.obj
        def obj(m,name,data=None):
            if name=='result.json' and m=='GET':raise KeyboardInterrupt()
            return normal(m,name,data)
        with patch.object(self.c,'obj',obj),self.assertRaises(KeyboardInterrupt):
            self.runjob()
        self.assertFalse(self.c.live or self.c.r2)
    def test_failed_download_preserved_for_recovery(self):
        normal=self.c.obj
        def obj(m,name,data=None):
            if name=='cpu.jsonl' and m=='GET':return 503,b''
            return normal(m,name,data)
        with patch.object(self.c,'obj',obj),self.assertRaisesRegex(RuntimeError,'artifact mismatch'):
            self.runjob()
        self.assertFalse(self.c.live)
        self.assertNotIn('input',self.c.r2)
        self.assertIn('output.tar.gz',self.c.r2)
        with patch('time.sleep',return_value=None):
            self.c.destroy()
        self.assertFalse(self.c.r2)
        self.assertTrue((self.c.path/'cpu.jsonl').exists())
    def test_ambiguous_create(self):
        normal=self.c.api
        def api(m,path,body=None):
            response=normal(m,path,body)
            if m=='POST' and path=='instances':return 0,{}
            return response
        with patch.object(self.c,'api',api),self.assertRaisesRegex(RuntimeError,'ambiguous'):
            self.runjob()
        self.assertEqual(self.c.state['pending'],'instance')
        self.assertEqual(len(self.c.live),2)
        self.assertNotIn('input',self.c.r2)
    def guest(self,cmd):
        orig=Path.cwd()
        self.addCleanup(os.chdir,orig)
        os.chdir(self.root)
        file=payload(self.p,cmd=cmd).read_bytes()
        records={}
        def xfer(url,data=None):
            if url=='input':return file
            records[url]=data
        with patch.object(guest,'transfer',xfer),patch.object(guest,'cpu',return_value=(10,2)),patch.object(guest.os,'cpu_count',return_value=4):
            guest.monitor.__defaults__=(lambda:(10,2),)
            guest.main(dict(deadline=time.time()+90,seconds=10,urls={k:k for k in client.NAMES},sha=hashlib.sha256(file).hexdigest()))
        return records
    def test_guest(self):
        records=self.guest(b'echo good > "$PF_OUT/ok"')
        self.assertEqual(json.loads(records['result.json'])['code'],0)
        with tarfile.open(fileobj=io.BytesIO(records['output.tar.gz'])) as t:
            self.assertEqual(t.extractfile('ok').read(),b'good\n')
        self.assertTrue(records['cpu.jsonl'])
    def test_guest_stop(self):
        records=self.guest(b'touch "$PF_QUOTA_STOP"; sleep 15')
        self.assertEqual(json.loads(records['result.json'])['code'],75)
        self.assertEqual(records['quota'],b'1')
class Cleanup(unittest.TestCase):
    """A cleanup that fails must be reported: a non-zero exit, no "absent" mark in the ledger, no secret in the output."""
    setUp=Tests.setUp
    runjob=Tests.runjob
    def refused(self,attr,fake,reason,mark):
        with patch.object(self.c,attr,fake),self.assertRaisesRegex(RuntimeError,reason):
            self.runjob()
        self.assertNotIn(mark,self.c.state)
    def api_with(self,method,prefix,answer):
        normal=self.c.api
        def api(m,path,body=None):
            if m==method and path.startswith(prefix) and not path.endswith('rules'):return answer
            return normal(m,path,body)
        return api
    def obj_with(self,method,name,answer):
        normal=self.c.obj
        def obj(m,key,data=None):
            if m==method and key==name:return answer
            return normal(m,key,data)
        return obj
    def test_instance_delete_refused(self):
        self.refused('api',self.api_with('DELETE','instances/',(500,{})),'delete failed','resources_absent')
        self.assertTrue(self.c.live)
    def test_instance_stays_after_delete(self):
        self.refused('api',self.api_with('DELETE','instances/',(204,{})),'still present','resources_absent')
    def test_firewall_delete_refused(self):
        self.refused('api',self.api_with('DELETE','firewalls/',(500,{})),'delete failed','resources_absent')
        self.assertIn('a'*36,self.c.live)
    def test_unreadable_instance(self):
        self.refused('api',self.api_with('GET','instances/'+'b'*36,(500,{})),'wrong instance|unreadable id','resources_absent')
    def test_object_delete_refused(self):
        self.refused('obj',self.obj_with('DELETE','output.tar.gz',(500,b'')),'R2 delete','objects_absent')
    def test_object_stays_after_delete(self):
        self.refused('obj',self.obj_with('DELETE','output.tar.gz',(204,b'')),'R2 still present','objects_absent')
    def test_object_head_refused(self):
        normal=self.c.obj
        def obj(m,key,data=None):
            # Refused only at cleanup. Before the upload the same request checks that the prefix is empty.
            if m=='HEAD' and key=='cpu.jsonl' and self.c.state.get('pending_download') is False:return 403,b''
            return normal(m,key,data)
        self.refused('obj',obj,'R2 head','objects_absent')
    def test_exit_status(self):
        self.runjob()
        config=self.root/'config'
        config.write_text(json.dumps(self.c.c))
        config.chmod(0o600)
        self.c.live['b'*36]=dict(id='b'*36,label='other')
        argv=['client.py','destroy','--config',str(config),'--ledger',str(self.c.path)]
        err,out=io.StringIO(),io.StringIO()
        with patch.object(client,'Client',lambda c,p:self.c),patch.object(client,'HERE',self.root), \
             patch.object(sys,'argv',argv),patch.object(client.signal,'signal'), \
             patch.object(sys,'stderr',err),patch.object(sys,'stdout',out),patch('time.sleep',return_value=None):
            self.assertEqual(client.cli(),1)
        self.assertIn('Stopped: cleanup failed: instance id='+'b'*36+' label='+self.c.state['label']+': ownership mismatch',err.getvalue())
        self.assertNotIn('dummy-value',out.getvalue()+err.getvalue())

    def failure(self):
        with self.assertRaises(RuntimeError) as caught:
            self.runjob()
        return str(caught.exception)
    def test_machine_outside_our_group_is_deleted(self):
        for group in ('','f'*36,None):
            with self.subTest(group=group):
                self.setUp()
                self.c.group=group
                text=self.failure()
                self.assertFalse(self.c.live or self.c.r2)
                self.assertTrue(self.c.state['resources_absent'])
                self.assertIn('instance id=%s label=%s: deleted, and it was not in the firewall group'%('b'*36,self.c.state['label']),text)
    def test_outside_group_exits_1(self):
        self.c.group=''
        self.p.chmod(0o600)
        config=self.root/'config'
        config.write_text(json.dumps(self.c.c))
        config.chmod(0o600)
        argv=['client.py','run','--config',str(config),'--ledger',str(self.c.path),'--payload',str(self.p),'--seconds','300']
        err=io.StringIO()
        with patch.object(client,'Client',lambda c,p:self.c),patch.object(client,'HERE',self.root),\
             patch.object(sys,'argv',argv),patch.object(client.signal,'signal'),\
             patch.object(client,'cloud',lambda config:base64.b64encode(b'x').decode()),\
             patch.object(sys,'stderr',err),patch.object(sys,'stdout',io.StringIO()),patch('time.sleep',return_value=None):
            self.assertEqual(client.cli(),1)
        self.assertIn('not in the firewall group',err.getvalue())
    def test_vultr_and_r2_both_reported(self):
        self.c.api=self.api_with('DELETE','instances/',(500,{}))
        self.c.obj=self.obj_with('DELETE','output.tar.gz',(403,b''))
        text=self.failure()
        label=self.c.state['label']
        self.assertIn('instance id=%s label=%s: delete failed'%('b'*36,label),text)
        self.assertIn('firewall id=%s label=%s sentinel: kept'%('a'*36,label),text)
        self.assertIn('R2 object run/%s/output.tar.gz: R2 delete'%label,text)
        self.assertIn('a'*36,self.c.live)
        self.assertNotIn('resources_absent',self.c.state)
        self.assertNotIn('objects_absent',self.c.state)
        self.assertNotIn('dummy-value',text)
        self.assertNotIn('X-Amz',text)
    def test_no_objects_mark_while_the_machine_can_write(self):
        self.c.api=self.api_with('DELETE','instances/',(500,{}))
        self.assertIn('the machine can write until',self.failure())
        self.assertNotIn('objects_absent',self.c.state)
    def test_ambiguous_instance_prints_the_label(self):
        normal=self.c.api
        def api(m,path,body=None):
            if m=='POST' and path=='instances':return 0,{}
            return normal(m,path,body)
        self.c.api=api
        text=self.failure()
        self.assertIn('instance id=unknown label=%s: ambiguous create'%self.c.state['label'],text)
        self.assertIn('a'*36,self.c.live)

class Upload(unittest.TestCase):
    setUp=Tests.setUp
    runjob=Tests.runjob
    def refused(self,reason,**kw):
        payload(self.p,**kw)
        with self.assertRaisesRegex(RuntimeError,reason):self.runjob()
        self.assertFalse(self.c.live or self.c.r2 or self.c.path.exists())
    def test_operator_config(self):
        self.refused('not a client config',config=b'{"origin":"https://w.example","spike_token":"dummy-value","window":"c1"}')
    def test_extra_field(self):
        self.refused('not a client config',config=CONFIG[:-1]+b',"spike_token":"dummy-value"}')
    def test_extra_file(self):
        self.refused('not the files',extra=(('keys.json',b'{}'),))
    def test_url_expiry(self):
        seen=[]
        signed=self.c.signed
        def record(m,name,ttl=180):
            if ttl!=180:seen.append((time.time()+ttl,ttl))
            return signed(m,name,ttl)
        self.c.signed=record
        self.assertEqual(self.runjob(),0)
        self.assertEqual(len(seen),len(client.NAMES))
        for until,_ in seen:
            self.assertLess(until,self.c.state['deadline']+362)

# A stand-in for the harness load.py: the names that warm.py imports, and a main that writes the two fields job.sh reads.
STAND_IN="""import http.client,json,sys
AGENT='x'
PRODUCT_IDS=[1,2]
def connect(origin,timeout): return http.client.HTTPConnection(origin.split('//')[1],timeout=timeout)
def quota(status,body): return status==429
if __name__=='__main__':
    json.dump(dict(quota_stop=%s),open(sys.argv[2],'x'))
"""

HARNESS=Path(client.__file__).resolve().parent.parent/'load.py'

@unittest.skipUnless(HARNESS.exists(),'the harness of #4380 (load.py) is not in this tree yet')
class Harness(unittest.TestCase):
    def test_names_used_from_load(self):
        src=HARNESS.read_text()
        for text in ('def connect(origin, timeout)','def quota(status, body)','PRODUCT_IDS =','AGENT =','quota_stop='):
            self.assertIn(text,src)

class Job(unittest.TestCase):
    """The payload of a window, unpacked and run as the guest runs it, against a local server."""
    def setUp(self):
        d=tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root=Path(d.name)
        self.seen=[]
        self.status=200
        case=self
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(h):
                case.seen.append((h.headers['x-perf-id'],h.headers['Authorization']))
                h.send_response(case.status)
                h.send_header('Content-Length','0')
                h.end_headers()
            def log_message(h,*a):pass
        self.server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        threading.Thread(target=self.server.serve_forever,daemon=True).start()
        self.config=self.root/'client.config.json'
        self.config.write_text(json.dumps(dict(origin='https://window.example',load_key='dummy-value',window='c1')))
        self.config.chmod(0o600)
    def pack(self,stop='False'):
        (self.root/'load.py').write_text(STAND_IN%stop)
        payload_mod.build(self.config,self.root/'payload.tar.gz',self.root)
        return self.root/'payload.tar.gz'
    def runjob(self,stop='False'):
        work,out=self.root/'work',self.root/'out'
        work.mkdir()
        out.mkdir()
        with tarfile.open(self.pack(stop)) as t:
            t.extractall(work,filter='data')
        local=json.loads((work/'config.json').read_text())
        local['origin']='http://127.0.0.1:%d'%self.server.server_port
        (work/'config.json').write_text(json.dumps(local))
        flag=self.root/'stop'
        env=dict(os.environ,PF_OUT=str(out),PF_QUOTA_STOP=str(flag))
        code=subprocess.run(['/bin/bash','job.sh'],cwd=work,env=env,capture_output=True,timeout=60).returncode
        return code,flag.exists(),sorted(p.name for p in out.iterdir())
    def test_payload(self):
        with tarfile.open(self.pack()) as t:
            self.assertEqual(sorted(t.getnames()),['config.json','job.sh','load.py','warm.py'])
        self.assertEqual((self.root/'payload.tar.gz').stat().st_mode&0o777,0o600)
        with self.assertRaises(FileExistsError):self.pack()
    def test_payload_is_accepted_by_the_client(self):
        fake=Fake(self.root/'ledger')
        with patch('time.sleep',return_value=None):
            self.assertEqual(fake.run(300,self.pack()),0)
    def test_payload_refuses_an_operator_config(self):
        self.config.write_text(json.dumps(dict(origin='https://window.example',spike_token='dummy-value',window='c1')))
        with self.assertRaisesRegex(RuntimeError,'operator token'):self.pack()
        self.assertFalse((self.root/'payload.tar.gz').exists())
    def test_payload_refuses_an_open_config(self):
        self.config.chmod(0o644)
        with self.assertRaisesRegex(RuntimeError,'private'):self.pack()
    def test_warm_then_load(self):
        self.assertEqual(self.runjob(),(0,False,['client.json','warm.json']))
        self.assertEqual(len(self.seen),8)
        self.assertEqual(self.seen[0],('c1-warm-0-1','Bearer dummy-value'))
        self.assertNotIn('dummy-value',(self.root/'out'/'warm.json').read_text())
    def test_failed_warm_starts_no_load(self):
        self.status=500
        self.assertEqual(self.runjob(),(1,False,['warm.json']))
    def test_quota_in_warm(self):
        self.status=429
        self.assertEqual(self.runjob(),(75,True,['warm.json']))
    def test_quota_in_load(self):
        self.assertEqual(self.runjob('True'),(75,True,['client.json','warm.json']))
if __name__=='__main__':unittest.main()
