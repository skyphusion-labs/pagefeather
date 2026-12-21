import os,json,sys,re,urllib.request as u,urllib.error
origin=sys.argv[1]
def hit(path):
    post=path not in ('/','/primary','/wp-json/wp/v2/posts/1','/wp-json/wp/v2/posts')
    req=u.Request(origin+path,data=b'n=1' if post else None,method='POST' if post else 'GET',headers={'user-agent':'Pagefeather-Replication-3793/1.0','authorization':'Bearer '+os.environ['SPIKE_TOKEN']})
    try:
        with u.urlopen(req,timeout=70) as res:
            body=res.read().decode()
            reader=res.headers.get('x-pf-reader')
            print(path,res.status,reader,res.headers.get('x-pf-reader-tables'),res.headers.get('x-pf-reader-queries'),body[:150] if post else len(body),flush=True)
            if post or path.startswith('/wp-json'):return json.loads(body),reader
            return body,reader
    except urllib.error.HTTPError as e:
        print(path,e.code,e.read()[:150]);raise

if __name__=='__main__':
    if 'resume' not in sys.argv:assert hit('/_install')[0]['installed']
    if 'resume' not in sys.argv:assert 'Hello world!' in hit('/primary')[0]
    assert hit('/commit/1')[0]['after']=='Version1'
    observed=set()
    def verify(n):
        body,reader=hit('/')
        assert 'Version'+str(n) in body and 'Forbidden' not in body and reader is not None
        observed.add(reader)
        post,reader=hit('/wp-json/wp/v2/posts/1')
        assert reader is not None and post['title']['rendered']=='Version'+str(n) and ('Pair'+str(n)) in post['content']['rendered']
        observed.add(reader)
    verify(1)
    rb=hit('/abort/999')[0]
    assert rb['during']=='Version999' and rb['after']=='Version1'
    verify(1)
    assert hit('/savepoint/2')[0]['after']=='Version2'
    verify(2)
    pid=hit('/insert/77')[0]['id']
    assert pid>1
    html,r=hit('/')
    assert r is not None and 'Extra77' in html
    hit('/delete/'+str(pid))
    html,r=hit('/')
    assert r is not None and 'Extra77' not in html
    for n in range(3,7):
        hit('/commit/'+str(n))
        verify(n)
    for count in range(int(os.getenv('PRIOR_COUNT','0'))+1,int(os.getenv('PRIOR_COUNT','0'))+3):
        reply,reader=hit('/wp-json/wp/v2/posts')
        assert reader is None and reply['count']==count
    try:
        assert hit('/inflate')[0]=={'rows':16,'error':''}
        page,reader=hit('/')
        assert reader is None and 'Version6' in page
        assert hit('/abort/998')[0]['after']=='Version6'
    finally:
        assert hit('/shrink')[0]=={'rows':0,'error':''}
    verify(6)
    print('verified',sorted(observed))
