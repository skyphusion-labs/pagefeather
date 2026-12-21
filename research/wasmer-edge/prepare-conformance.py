"""Build an isolated WordPress rehearsal. Never modify an existing site or package."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import sys

from bundle import HERE, ROOT, package_digest, private_json, save_private
sys.path.insert(0, str(HERE.parent))
from conformance_content import stage_content


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path)
    parser.add_argument('--engine', type=Path, required=True)
    parser.add_argument('--theme', type=Path, required=True)
    parser.add_argument('--owner', required=True)
    parser.add_argument('--name', required=True)
    parser.add_argument('--archives', type=Path)
    args = parser.parse_args()
    if (os.getenv('CONFORMANCE') != 'on' or os.getenv('THROWAWAY') != '1'
            or not re.fullmatch('pf-wp-[a-z0-9]{5,16}', args.name)
            or any(list(directory.glob(args.name + '*')) for directory in
                   (ROOT / 'deploy/live-sites', ROOT / 'deploy/wfp/live-sites'))):
        parser.error('Use explicit throwaway mode and a fresh pf-wp- rehearsal name')
    run = args.run
    if run.exists() or run.is_symlink():
        parser.error('Use a new run directory')
    # Prepare privately. A partial build must never publish the marker.
    subprocess.run([sys.executable, HERE / 'deploy-example.py', 'prepare', run,
                    '--engine', args.engine, '--owner', args.owner, '--name', args.name,
                    '--managed-mysql', '--persistent-uploads', '--region', 'fr-roub1', '--admin-email', 'admin@example.invalid',
                    *(['--archives', args.archives] if args.archives else [])], check=True)
    config = private_json(run / 'deployment.json')
    package = run / 'package'
    stage_content(package / 'wordpress/wp-content', args.theme)
    # The WP-only fixture has no reset operation. Never trust client-supplied reset headers.
    path = package / 'wordpress/wp-config.php'
    path.write_text("<?php\nunset($_SERVER['HTTP_X_PF_CONFORMANCE_RESET'], $_SERVER['HTTP_X_SPIKE_TOKEN']);\n"
                    + path.read_text().removeprefix('<?php'))
    config.update(public=True, package_sha256=package_digest(package), conformance_suite='wp')
    save_private(run / 'deployment.json', config)


if __name__ == '__main__':
    main()
