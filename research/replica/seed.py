"""Add the test-only plugin to a fresh, disposable WOO=1 build."""
from pathlib import Path
from zipfile import ZipFile,ZIP_DEFLATED
base=Path(__file__).resolve().parent
with ZipFile(base/'../../runtime/build/site.zip','a',compression=ZIP_DEFLATED) as z:
    name='wordpress/wp-content/mu-plugins/replica-trial.php'
    if name in z.namelist(): raise SystemExit('rebuild before adding fixture')
    z.write(base/'fixture.php',name)
