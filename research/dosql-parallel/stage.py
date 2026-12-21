"""Stage the hosted probe in a fresh directory without editing the engine."""
from pathlib import Path
import shutil
import sys

here = Path(__file__).resolve().parent
root = here.parents[1]
out = Path(sys.argv[1]).resolve()
out.mkdir()
runtime = out / 'runtime'
shutil.copytree(root / 'runtime', runtime, ignore=shutil.ignore_patterns('build', 'node_modules', '.wrangler', '.dev.vars*', '.env*'))
(runtime / 'node_modules').symlink_to(root / 'runtime/node_modules')
(runtime / 'build').mkdir()
for pattern in ['*.js', '*.zip']:
    for f in (root / 'runtime/build').glob(pattern):
        shutil.copyfile(f, runtime / 'build' / f.name)
dest = out / 'research/dosql-parallel'
dest.mkdir(parents=True)
for f in ['hosted.mjs', 'wrangler.jsonc', 'worker.mjs']:
    shutil.copyfile(here / f, dest / f)


def replace(path, source, target):
    text = path.read_text()
    if text.count(source) != 1:
        raise ValueError(source)
    path.write_text(text.replace(source, target))


msg = runtime / 'index/php-message.mjs'
replace(msg, 'const reply = sqlStatement(dbState.sqlDb,',
        'const reply = globalThis.readers?.has(dbState.sqlDb) ? await globalThis.readers.get(dbState.sqlDb)(m) : sqlStatement(dbState.sqlDb,')
fixture = dest / 'worker.mjs'
replace(fixture, """        if (++counts.queries === 1) {
          const gate = await this.env.BARRIER.fetch('https://gate.invalid/' + this.env.ROLE);
          if (!gate.ok) throw new Error('overlap check failed');
        }""", '        counts.queries++;')
replace(fixture, 'if (home) return { html:', 'if (home) return { body: result, html:')
(out / 'deploy').symlink_to(root / 'deploy')
