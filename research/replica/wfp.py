"""Render isolated WfP test scripts for the same harnesses used standalone.

Use a new namespace, four new dispatcher hostnames, a private site map and a
fresh Hyperdrive test binding. No outbound Worker is needed for these fixtures.
"""
from pathlib import Path
import json,sys
base=Path(__file__).resolve().parent
def render(ns,kv,arms,out):
    out.mkdir()
    for arm in (('sql',) if str(arms)=='-' else ('sql','base','cold','warm')):
        src=base/'wrangler.jsonc' if arm=='sql' else arms/(arm+'.jsonc')
        user=json.loads(src.read_text())
        user['name']='site-'+arm
        user['main']=str((src.parent/user['main']).resolve())
        if 'assets' in user:
            user['assets']['directory']=str((src.parent/user['assets']['directory']).resolve())
        for field in ('workers_dev','preview_urls','placement'):
            user.pop(field,None)
        if arm=='sql':user['vars']['DOSQL_READERS']='16'
        assert user['vars']['PAGE_CACHE_TTL']=='0' and user['vars']['OBJECT_CACHE']==('on' if arm=='sql' else 'off')
        dispatcher=dict(name=ns+'-'+arm,workers_dev=True,preview_urls=False,
            main=str((base/'../../deploy/wfp/dispatcher/worker.js').resolve()),
            compatibility_date=user['compatibility_date'],
            kv_namespaces=[dict(binding='SITES',id=kv)],
            dispatch_namespaces=[dict(binding='DISPATCHER',namespace=ns)])
        for cfg in (dispatcher,user):
            (out/(cfg['name']+'.jsonc')).write_text(json.dumps(cfg))
if __name__=='__main__':render(sys.argv[1],sys.argv[2],Path(sys.argv[3]),Path(sys.argv[4]))
