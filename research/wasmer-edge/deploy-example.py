#!/usr/bin/env python3
"""Prepare, deploy, and verify a Research Pagefeather site on Wasmer."""

import argparse
import fcntl
import json
import os
import re
import sys
import tarfile
import tempfile
import time
from pathlib import Path
from urllib.error import URLError

sys.dont_write_bytecode = True
from bundle import BeforeWriteRefusal, DbError, HOST_RE, REGIONS, digest, package_digest, prepare, private_json, save_private, site_origin  # noqa: E402
from diagnostics import diagnose, wordpress_checks  # noqa: E402
from firewall import plan as firewall_plan  # noqa: E402
from releases import Releases  # noqa: E402
import site_transfer  # noqa: E402
from volume import UploadVolume, uploads_volume  # noqa: E402
from wasmer import APP_ID, Wasmer, app_request  # noqa: E402


def token(args):
    value = args.token_file.read_text().strip() if args.token_file else os.environ.get('WASMER_TOKEN', '').strip()
    if not value or any(c.isspace() for c in value):
        raise ValueError('Set WASMER_TOKEN or pass --token-file before the subcommand')
    return value


def saved_app(package):
    text = (package / 'app.yaml').read_text()
    matches = re.findall(r'^app_id:\s*(\S+)\s*$', text, re.MULTILINE)
    if not matches:
        return None
    if len(matches) != 1 or not APP_ID.fullmatch(matches[0]):
        raise ValueError('The Wasmer app identifier in app.yaml is invalid')
    return matches[0]


def operation(args):
    run = args.run.resolve()
    package = run / 'package'
    config = private_json(run / 'deployment.json')
    npm_release = getattr(args, 'require_npm_release', None)
    if npm_release and (
            config.get('npm_release') != npm_release or config.get('public') is not False):
        raise ValueError('Use the same Pagefeather version that prepared this private Wasmer npm run')
    if npm_release and args.command == 'remove' and args.discard_database != bool(config.get('managed_mysql')):
        raise ValueError('Use --discard-database for managed MySQL or --keep-data for external MySQL')
    credentials = private_json(run / 'credentials.json')
    if args.command == 'restore-uploads' or (args.command == 'backup' and args.wasmer_volume):
        transfer_volume(args, run, package, config, credentials)
        return
    if args.command in ('backup', 'restore'):
        env = transfer_environment(args, run, config, credentials)
        if args.command == 'backup':
            site_transfer.backup(args, config, env)
        else:
            site_transfer.restore(args, run, config, env)
        return
    progress = run / 'progress.json'
    state = private_json(progress) if progress.exists() else {}
    app = saved_app(package)
    if args.command == 'check' and args.diagnose:
        report = diagnose(run, config, credentials, state, app, lambda: Wasmer(token(args)))
        print(json.dumps(report, indent=2))
        return int(not report['ready'])
    identity = f"{config['owner']}/{config['name']}"
    recovery = site_transfer.recovery_state(run) if args.command == 'deploy' and not args.stage_only else None
    if recovery and recovery['phase'] != 'complete':
        if recovery['phase'] == 'loading':
            raise ValueError('The database restore did not finish. Rerun restore against an empty schema.')
        if config['persistent_uploads'] and (recovery['phase'] == 'uploads_pending'
                                             or not app or recovery.get('app') != app):
            raise ValueError('Verify the recovered uploads for this app with restore-uploads before deploying')
    host = credentials.get('PF_AZ_HOST')
    # Older runs predate the marker. The Azure-specific preparation only accepts Azure hostnames.
    if args.command == 'deploy' and (config.get('external_mysql') or (host and not HOST_RE.fullmatch(host))):
        site_transfer.check_external_mysql(run, credentials)
    provider = Wasmer(token(args))

    if app is None:
        if args.command != 'deploy':
            raise ValueError('Deploy this run before using this command')
        if provider.exists(identity):
            raise RuntimeError(f'App {identity} already exists outside this run')
        if config['wasm_sha256'] != digest(package / 'php.wasm'):
            raise ValueError('The prepared WASIX artifact changed')
        if config.get('package_sha256') and config['package_sha256'] != package_digest(package):
            raise ValueError('The prepared Wasmer package changed')
        provider.cli('deploy', '--non-interactive', '--publish-package', '--no-wait', cwd=package)
        app = saved_app(package)
        if not app:
            raise RuntimeError('Wasmer deployed the app without recording its ID in app.yaml')
    if args.command == 'remove' and not provider.exists(app):
        print(f'App {identity} is already absent')
        return
    origin = provider.origin(app, config, package)
    if args.command == 'firewall-plan':
        if config.get('managed_mysql'):
            raise ValueError('The Azure firewall plan applies to the Azure database path')
        print(json.dumps(firewall_plan(provider, app, origin, credentials, args), indent=2))
        return
    if recovery and recovery['phase'] == 'ready' and config['persistent_uploads']:
        current_volume = uploads_volume(provider, app, package)
        if current_volume['volume_id'] != recovery.get('volume_id'):
            raise ValueError('The Wasmer uploads volume changed. Verify the replacement with restore-uploads.')

    if args.command == 'remove':
        if args.confirm != identity:
            raise ValueError(f'Use --confirm {identity} to remove this app')
        if config['persistent_uploads'] and not args.discard_uploads:
            raise ValueError('Export the upload volume before using --discard-uploads')
        if config.get('managed_mysql') and not args.discard_database:
            raise ValueError('Export the managed database before using --discard-database')
        provider.cli('app', 'delete', '--non-interactive', app, cwd=package)
        for _ in range(10):
            if not provider.exists(app):
                print(f'Removed {identity}.' if config.get('managed_mysql') else
                      f'Removed {identity}. The external database and user remain in place.')
                return
            time.sleep(2)
        raise RuntimeError(f'Wasmer still lists {identity} after deletion')

    custom = site_origin(config['site_origin']) if config.get('site_origin') else None
    canonical = custom or origin

    def health(url, release):
        if custom and url == canonical:
            ping = validate(url, credentials, 'ping')
            if ping.get('site_origin') != canonical:
                raise RuntimeError('The custom hostname does not serve the configured Wasmer site origin')
        return verify(url, config, credentials, state.get('public', False), release)

    releases = Releases(provider, app, canonical, run, state, health)
    if args.command in ('update', 'rollback'):
        result = releases.update(args.candidate.resolve()) if args.command == 'update' else releases.rollback()
        print(json.dumps(result, indent=2))
        return

    release = state.get('current', {}).get('release', config.get('release'))
    if args.command == 'deploy':
        if state.get('pending'):
            raise RuntimeError('An interrupted release change is pending. Run rollback before resuming deploy.')
        if state.get('app') != app or state.get('origin') != origin or (custom and state.get('site_origin') != canonical):
            if state.get('current') or state.get('public'):
                raise RuntimeError('The deployed site identity changed. Prepare a separate recovery run.')
            provider.set_secrets(app, {**credentials, 'PF_ORIGIN': canonical, 'PF_PUBLIC_SITE': '0'})
            state.update(app=app, origin=origin, site_origin=canonical, public=False)
            save_private(progress, state)
        wait_runtime(origin, credentials, state['public'], custom)
        if args.stage_only:
            print(f'Staged {identity} at {origin}')
            return
        if custom:
            wait_runtime(canonical, credentials, state['public'], custom)
        validate(origin, credentials, 'database')
        try:
            validate(origin, credentials, 'install', post=True)
        except TimeoutError:
            # The server may have committed the install. Do not repeat the POST.
            if not release:
                raise
            print('Wasmer install timed out. Checking the installed release.', file=sys.stderr)
            status = health(canonical, release)
            if status.get('origin_matches') is not True:
                raise RuntimeError('Cannot confirm the stored origin after the Wasmer install timeout')
        else:
            status = health(canonical, release)
        if config['public'] and not state['public']:
            provider.set_secrets(app, {'PF_PUBLIC_SITE': '1'})
            state['public'] = True
            save_private(progress, state)
            wait_runtime(canonical, credentials, True, custom)
            status = health(canonical, release)
        if 'current' not in state:
            releases.record_initial()
        if recovery and recovery['phase'] == 'ready':
            save_private(run / site_transfer.RECOVERY, {**recovery, 'phase': 'complete'})
        print(json.dumps(status, indent=2))
        print(f'WordPress administrator credentials are in {run / "credentials.json"}')
    elif args.command == 'check':
        print(json.dumps(health(canonical, release), indent=2))
    else:
        if args.version:
            version = provider.versions(app).get(args.version)
            if not version:
                raise ValueError('Wasmer did not list that version under this app')
            origin = version['url']
        body = validate(origin, credentials, 'egress')
        print(f'Observed Wasmer HTTPS egress IPv4: {body["ip"]}')


def transfer_environment(args, run, config, credentials):
    if not config.get('managed_mysql'):
        return site_transfer.mysql_environment(run, credentials)
    package = run / 'package'
    app = saved_app(package)
    if not app:
        raise ValueError('Stage the managed database app before running a transfer')
    provider = Wasmer(token(args))
    provider.origin(app, config, package)
    return site_transfer.managed_environment(provider, app, package)


def transfer_volume(args, run, package, config, credentials):
    app = saved_app(package)
    if not app or not config['persistent_uploads']:
        raise ValueError('Stage the app with persistent uploads before transferring the Wasmer volume')
    if args.command == 'backup':
        if args.output.exists() or args.output.is_symlink():
            raise ValueError('Use a new backup archive path')
        volume = UploadVolume(Wasmer(token(args)), app, config, package)
        with tempfile.TemporaryDirectory(prefix='pf-wasmer-volume-') as scratch:
            args.uploads_dir = Path(scratch) / 'uploads'
            volume.download(args.uploads_dir)
            site_transfer.backup(args, config, transfer_environment(args, run, config, credentials))
        return

    progress = run / 'progress.json'
    state = private_json(progress) if progress.exists() else {}
    if not (state.get('app') == app and state.get('public') is False
            and state.get('origin') and not state.get('current') and not state.get('pending')):
        raise ValueError('Stage a fresh private destination before restoring uploads')
    directory = args.uploads_dir.absolute()
    recovery = site_transfer.recovery_state(run)
    if recovery:
        if recovery['phase'] not in ('uploads_pending', 'ready') or not recovery.get('uploads_sha256'):
            raise ValueError('Finish restoring the site backup before verifying its uploads')
        if site_transfer.uploads_digest(directory) != recovery['uploads_sha256']:
            raise ValueError('The upload directory differs from the restored backup')
        save_private(run / site_transfer.RECOVERY, {**recovery, 'phase': 'uploads_pending'})
    volume = UploadVolume(Wasmer(token(args)), app, config, package)
    if state['origin'] != volume.origin or validate(volume.origin, credentials, 'ping').get('public') is not False:
        raise ValueError('The destination app is not the recorded private staging site')
    if args.verify_only:
        volume.verify(directory)
    else:
        volume.upload(directory)
    if recovery:
        if site_transfer.uploads_digest(directory) != recovery['uploads_sha256']:
            raise ValueError('The upload directory changed during verification. Retry with the original files.')
        save_private(run / site_transfer.RECOVERY,
                     {**recovery, 'phase': 'ready', 'app': app, 'volume_id': volume.volume_id})
    print('Verified the Wasmer uploads volume.')


def wait_runtime(origin, credentials, public, canonical=None):
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        try:
            status, body = app_request(origin, credentials['PF_PROBE_TOKEN'], 'ping', timeout=8)
            if (status == 200 and body.get('php') and body.get('public') is public
                    and (canonical is None or body.get('site_origin') == canonical)):
                return
        except (URLError, TimeoutError, ValueError):
            pass
        time.sleep(2)
    raise RuntimeError('The authenticated Wasmer runtime did not become ready. Run deploy again to resume.')


def validate(origin, credentials, path, *, post=False):
    try:
        status, body = app_request(origin, credentials['PF_PROBE_TOKEN'], path, post=post)
    except (TimeoutError, URLError) as error:
        if not isinstance(getattr(error, 'reason', error), TimeoutError):
            raise
        raise TimeoutError(f'Wasmer {path} request timed out') from error
    if status != 200:
        context = {key: body[key] for key in ('error', 'code', 'client_ip') if body.get(key) is not None}
        message = f'{path} returned HTTP {status} {json.dumps(context)}'
        if path == 'database':
            message += '. Check database network access, the TLS CA, and the site credentials, then resume deploy.'
        raise RuntimeError(message)
    return body


def verify(origin, config, credentials, public, release):
    status = validate(origin, credentials, 'status')
    mismatches = wordpress_checks(status, config, public, release)
    if mismatches:
        raise RuntimeError('The live site differs from its deployment: ' + ', '.join(mismatches))
    return {'origin': origin, **status}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--require-npm-release', help=argparse.SUPPRESS)
    parser.add_argument('--token-file', type=Path, help='Wasmer access token file')
    actions = parser.add_subparsers(dest='command', required=True)
    build = actions.add_parser('prepare', help='Assemble the package without creating live resources')
    build.add_argument('run', type=Path)
    build.add_argument('--engine', type=Path, required=True)
    build.add_argument('--owner', required=True)
    build.add_argument('--name', required=True)
    database = build.add_mutually_exclusive_group(required=True)
    database.add_argument('--azure-credentials', type=Path)
    database.add_argument('--mysql-config', type=Path, help='External MySQL credentials JSON. Requires --mysql-ca.')
    database.add_argument('--managed-mysql', action='store_true', help='Use Wasmer-managed MySQL with encrypted transport')
    build.add_argument('--mysql-ca', '--ca-file', dest='ca_file', type=Path, help='Public PEM CA bundle for external MySQL')
    build.add_argument('--archives', type=Path, help='Local copies of the pinned WordPress and WooCommerce ZIPs')
    build.add_argument('--title', default='Pagefeather on Wasmer')
    build.add_argument('--admin-email', required=True)
    build.add_argument('--region', choices=REGIONS, default='us-ashburn')
    build.add_argument('--woocommerce', action='store_true')
    build.add_argument('--site-origin', help='Canonical HTTPS origin on a custom Wasmer domain')
    build.add_argument('--cache-path', action='append', help='Allow opt-in guest caching on this exact public path')
    build.add_argument('--cron', action='store_true', help='Configure a native Wasmer WordPress cron job')
    build.add_argument('--smtp-credentials', type=Path, help='Private SMTP TLS credentials in JSON')
    build.add_argument('--public', action='store_true', help='Allow public requests outside operator routes')
    build.add_argument('--persistent-uploads', action='store_true')

    deploy = actions.add_parser('deploy', help='Deploy or resume a prepared run')
    deploy.add_argument('run', type=Path)
    deploy.add_argument('--stage-only', action='store_true', help='Stop before connecting to MySQL or installing WordPress')
    check = actions.add_parser('check')
    check.add_argument('run', type=Path)
    check.add_argument('--diagnose', action='store_true', help='Report read-only checks for each part of the deployment')
    egress = actions.add_parser('egress')
    egress.add_argument('run', type=Path)
    egress.add_argument('--version', help='Probe a staged version belonging to this app')
    firewall = actions.add_parser('firewall-plan', help='Sample observed IPv4 addresses for egress diagnostics')
    firewall.add_argument('run', type=Path)
    firewall.add_argument('--version', action='append', default=[], help='Include a preview version of this app')
    firewall.add_argument('--samples', type=int, choices=range(1, 11), default=3,
                          metavar='1-10', help='HTTPS requests per hostname (default: 3)')
    firewall.add_argument('--existing', type=Path, help='Keep the IPv4 addresses from an existing Terraform JSON fragment')
    update = actions.add_parser('update', help='Verify a prepared candidate before activating it')
    update.add_argument('run', type=Path)
    update.add_argument('candidate', type=Path)
    rollback = actions.add_parser('rollback', help='Restore the previous verified version')
    rollback.add_argument('run', type=Path)
    backup = actions.add_parser('backup', help='Export MySQL and uploads to a portable bundle')
    backup.add_argument('run', type=Path)
    backup.add_argument('output', type=Path)
    source = backup.add_mutually_exclusive_group()
    source.add_argument('--uploads-dir', type=Path)
    source.add_argument('--wasmer-volume', action='store_true', help='Copy the existing Wasmer volume over S3')
    restore = actions.add_parser('restore', help='Restore a portable bundle into a fresh schema and local directory')
    restore.add_argument('run', type=Path)
    restore.add_argument('bundle', type=Path)
    restore.add_argument('--uploads-out', type=Path)
    restore.add_argument('--from-origin', help='Rewrite URLs from the original site into this staged site')
    upload = actions.add_parser('restore-uploads', help='Copy recovered files into a staged private Wasmer app')
    upload.add_argument('run', type=Path)
    upload.add_argument('uploads_dir', type=Path)
    upload.add_argument('--verify-only', action='store_true', help='Verify files already copied to the volume')
    remove = actions.add_parser('remove', help='Remove the Wasmer app while keeping Azure data')
    remove.add_argument('run', type=Path)
    remove.add_argument('--confirm', required=True, metavar='OWNER/APP')
    remove.add_argument('--discard-uploads', action='store_true')
    remove.add_argument('--discard-database', action='store_true', help='Remove the app and its managed database')
    args = parser.parse_args()
    try:
        if args.command == 'prepare':
            prepare(args)
        else:
            with (args.run / '.operation.lock').open('a') as lock:
                try:
                    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError as error:
                    raise RuntimeError('Another operation is using this Wasmer run') from error
                return operation(args)
    except BeforeWriteRefusal as error:
        parser.exit(2, f'{error}\n')
    except (DbError, OSError, RuntimeError, ValueError, tarfile.TarError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    sys.exit(main())
