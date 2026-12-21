"""Stage the old capture/transfer and random routing with today's identical Woo cache and probes."""
from pathlib import Path
import shutil,subprocess,sys
src=Path(__file__).resolve().parents[2]
out=Path(sys.argv[1]).resolve()
out.mkdir()
shutil.copytree(src/'runtime',out/'runtime',symlinks=True,ignore=shutil.ignore_patterns('.wrangler','cache','wordpress','public'))
shutil.copytree(src/'research/replica',out/'research/replica',ignore=shutil.ignore_patterns('.wrangler','__pycache__'))
(out/'deploy').symlink_to(src/'deploy')
old=subprocess.check_output(['git','-C',str(src),'show','e579e08ad92028b530a6e10de5928a0263e3f1fa:runtime/replica.mjs'],text=True)
p=out/'runtime/replica.mjs'
new=p.read_text()
assert new.count('const batch = object.waitingReaders ??= {};')==1
new=new.replace('const batch = object.waitingReaders ??= {};','const batch = {};')
p.write_text(new[:new.index('// A trigger shares')]+old[old.index('export function capture'):old.index('// Only a reader')]+new[new.index('// Only a reader'):])
p=out/'runtime/index.js'
s=p.read_text()
assert s.count('const {index, release} = takeReader(readers);')==1
p.write_text(s.replace('const {index, release} = takeReader(readers);','const index = Math.floor(Math.random()*readers), release = ()=>{};'))
