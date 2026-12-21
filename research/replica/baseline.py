"""Stage the previous queued-reader implementation with identical store and probes."""
from pathlib import Path
import shutil,subprocess,sys
src=Path(__file__).resolve().parents[2]
out=Path(sys.argv[1]).resolve()
out.mkdir()
shutil.copytree(src/'runtime',out/'runtime',symlinks=True,ignore=shutil.ignore_patterns('.wrangler','cache','wordpress','public'))
shutil.copytree(src/'research/replica',out/'research/replica',ignore=shutil.ignore_patterns('.wrangler','__pycache__'))
(out/'deploy').symlink_to(src/'deploy')
revision='0be6682f3735ca8c49ff2b340b8e745fafec7a55'
for module in ('runtime/index.js','runtime/replica.mjs'):
    (out/module).write_bytes(subprocess.check_output(['git','-C',str(src),'show',revision+':'+module]))
