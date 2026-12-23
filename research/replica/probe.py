"""Instrument a disposable copy only. Never use the instrumented build for throughput."""
from pathlib import Path
import shutil,sys
base=Path(sys.argv[1]).resolve()
out=Path(sys.argv[2]).resolve()
out.mkdir()
ignore=shutil.ignore_patterns('.wrangler','cache','wordpress','public','__pycache__')
for folder in ('research/replica','runtime'):
    shutil.copytree(base/folder,out/folder,symlinks=True,ignore=ignore)
(out/'deploy').symlink_to((base/'deploy').resolve())

def edit(path,before,after):
    p=out/path
    text=p.read_text()
    assert text.count(before)==1,before
    p.write_text(text.replace(before,after))

harness='research/replica/harness.mjs'
edit(harness,'trialIdentity() {','trialClock() { return Date.now(); }\n\ttrialIdentity() {')
edit(harness,'const timing = {waitMs:',"""const timing = {...JSON.parse(result.headers.get('x-trial-clock') || '{}'),waitMs:""")
module='runtime/index/object-request.mjs'
edit(module,'const objectRun = await withPhp(async () => {',"""const clock = raw.method === 'POST' && ['abort','commit','savepoint'].includes(raw.headers.get('x-trial-op'))
        ? env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName('trial-clock')) : null;
    const tick0 = clock && await clock.trialClock();
    const tick1 = clock && await clock.trialClock();
    const objectRun = await withPhp(async () => {""")
edit(module,'return await objectTurn();',"""if (!clock) return await objectTurn();
            const start = await clock.trialClock();
            const response = await objectTurn();
            const finish = await clock.trialClock();
            const measured = new Response(response.body,response);
            measured.headers.set('x-trial-clock',JSON.stringify({
                floorMs:tick1-tick0, queueMs:start-tick1, turnMs:finish-start
            }));
            return measured;""")
