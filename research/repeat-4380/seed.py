"""Add the ledger mu-plugin to the built site.zip (a build output, never a source file).

    python3 -B seed.py runtime/build/site.zip"""
import os
import sys
import zipfile

NAME = 'wordpress/wp-content/mu-plugins/pf-ledger.php'


def seed(site, ledger):
    with zipfile.ZipFile(site, 'a', zipfile.ZIP_DEFLATED) as z:
        if NAME in z.namelist():
            raise SystemExit('the ledger is in %s already: build again' % site)
        z.writestr(NAME, ledger)


if __name__ == '__main__':
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'ledger.php'), 'rb') as f:
        seed(sys.argv[1], f.read())
