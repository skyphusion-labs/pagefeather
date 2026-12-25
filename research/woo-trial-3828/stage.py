"""Stage a b-dosql tree for the hosted checkout trials (#3828): stage.py <tree>. Edits that tree: use a throwaway checkout."""
import shutil
import sys
from pathlib import Path

# JSON.stringify writes a double-quoted PHP string, where PHP would read "$name". The values are a
# host, a host and 64 hex characters, so none can hold "$".
DEFINES = ("\tif (ctx.env.WOO_KEY) lines.push(\"define('PF_WOO_TEST', true);\", "
           "`define('PF_WOO_ORIGIN', ${JSON.stringify(ctx.env.SITE_ORIGIN)});`, "
           "`define('PF_WOO_SINK', ${JSON.stringify(ctx.env.TRIAL_SINK)});`, "
           "`define('PF_WOO_KEY', ${JSON.stringify(ctx.env.WOO_KEY)});`);\n")


def patch(text, anchor, new, where):
    """Insert `new` in front of the one `anchor`. Any other count stops the stage."""
    if text.count(anchor) != 1:
        raise SystemExit(f'stage: {where}: expected one anchor, found {text.count(anchor)}')
    return text.replace(anchor, new + anchor)


def stage(root):
    root = Path(root)
    here = Path(__file__).resolve().parent  # the harness, which the tree need not hold
    edits = {
        'runtime/index/boot.mjs': ("\tphp.writeFile(DOCROOT + '/wp-runtime.php'", DEFINES),
        'runtime/index/http-op.mjs': ("\t\t\tconst loc = res.headers.get('location');\n",
                                      "\t\t\tafterSinkResponse(url, res, ctx.env.TRIAL_SINK);\n"),
        'runtime/build.sh': (')\ncp "${MU_PLUGINS[@]}"', '\tphp/woo-fixture.php\n'),
    }
    out = {}
    for name, (anchor, new) in edits.items():
        out[name] = patch((root / name).read_text(), anchor, new, name)
    out['runtime/index/http-op.mjs'] = ("import { afterSinkResponse } from '../woo-gate.mjs';\n"
                                        + out['runtime/index/http-op.mjs'])
    for name, text in out.items():
        (root / name).write_text(text)
    for source, target in ((root / 'tests/live/woo-gate.mjs', 'runtime/woo-gate.mjs'),
                           (root / 'tests/live/woo-fixture.php', 'runtime/php/woo-fixture.php'),
                           (here / 'woo-entry.js', 'runtime/woo-entry.js')):
        shutil.copyfile(source, root / target)


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('usage: stage.py <tree>')
    stage(sys.argv[1])
