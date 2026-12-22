"""Install the pinned wp suite only in disposable research packages."""
import hashlib
import os
from pathlib import Path
import shutil
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def stage_content(content, theme):
    if os.getenv('CONFORMANCE') != 'on' or os.getenv('THROWAWAY') != '1':
        raise ValueError('Refusing to stage a marker outside a throwaway rehearsal')
    suite = ROOT / 'tests/conformance'
    pin = next(line.split() for line in (suite / 'themes-wp.txt').read_text().splitlines()
               if line.startswith('twentytwentyone '))
    if hashlib.sha256(theme.read_bytes()).hexdigest() != pin[2]:
        raise ValueError('Wrong WordPress suite theme')
    with zipfile.ZipFile(theme) as archive:
        archive.extractall(content / 'themes')
    for name in ('pf-conformance-throwaway.php', 'pf-conformance-gaps.php'):
        shutil.copyfile(suite / 'php' / name, content / 'mu-plugins' / name)
