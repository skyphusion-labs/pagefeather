"""Copy the uploads volume using credentials returned for the recorded Wasmer app."""

import json
import os
import re
import stat
import subprocess
from urllib.parse import urlsplit

MOUNT = '/app/wp-content/uploads'


def upload_files(directory):
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError('Use a local directory containing the recovered uploads')
    for path in sorted(directory.rglob('*')):
        mode = path.lstat().st_mode
        if stat.S_ISREG(mode):
            yield path
        elif not stat.S_ISDIR(mode):
            raise ValueError(f'The upload copy contains a link or special file: {path.name}')


def uploads_volume(provider, app, package):
    volumes = json.loads(provider.cli('app', 'volume', 'list', app, '--format', 'json',
                                      '--color', 'never', cwd=package))
    if not isinstance(volumes, list) or any(not isinstance(volume, dict) for volume in volumes):
        raise ValueError('Wasmer returned an unexpected volume list')
    matches = [volume for volume in volumes
               if volume.get('name') == 'uploads' and volume.get('mount_path') == MOUNT]
    if len(matches) != 1:
        raise ValueError('Wasmer did not report one volume at the WordPress uploads mount')
    volume = matches[0]
    volume_id = volume.get('volume_id')
    if not isinstance(volume_id, str) or not re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', volume_id):
        raise ValueError('Wasmer did not return a usable S3 volume ID')
    return volume


class UploadVolume:
    def __init__(self, provider, app, config, package):
        self.origin = provider.origin(app, config, package)
        volume = uploads_volume(provider, app, package)
        if volume.get('s3_enabled') is not True:
            raise ValueError("Enable S3 access for this app's Wasmer uploads volume")
        self.volume_id = volume['volume_id']
        self.remote = 'pfwasmer:' + self.volume_id
        records = json.loads(provider.cli('app', 'volume', 'credentials', app, '--format', 'json',
                                          '--color', 'never', cwd=package))
        if not isinstance(records, list) or any(not isinstance(record, dict) for record in records):
            raise ValueError('Wasmer returned an unexpected volume credential list')
        matches = [record for record in records
                   if record.get('app_name') == config['name'] and record.get('volume') == MOUNT]
        if len(matches) != 1:
            raise ValueError("Enable S3 access for this app's Wasmer uploads volume")
        record = matches[0]
        endpoint = record.get('endpoint')
        if not isinstance(endpoint, str) or not re.fullmatch(r'https://[a-zA-Z0-9.-]+(?::[0-9]{1,5})?(?:/[a-zA-Z0-9._~/-]*)?', endpoint):
            raise ValueError('Wasmer did not return an HTTPS volume endpoint')
        url = urlsplit(endpoint)
        host = url.hostname.rstrip('.')
        if url.port == 0 or not host:
            raise ValueError('Wasmer did not return a valid volume host and port')
        if host == 'cloudflarestorage.com' or host.endswith('.cloudflarestorage.com'):
            raise ValueError('The uploads endpoint must belong to the Wasmer volume')
        access, secret = record.get('access_key'), record.get('secret_key')
        if not all(isinstance(value, str) and re.fullmatch(r'[!-~]+', value) for value in (access, secret)):
            raise ValueError('Wasmer did not return usable uploads volume credentials')
        self.env = {key: os.environ[key] for key in ('PATH', 'HOME', 'TMPDIR', 'LANG') if key in os.environ}
        self.env.update(
            RCLONE_CONFIG_PFWASMER_TYPE='s3',
            RCLONE_CONFIG_PFWASMER_PROVIDER='Other',
            RCLONE_CONFIG_PFWASMER_ENDPOINT=endpoint,
            RCLONE_CONFIG_PFWASMER_ACCESS_KEY_ID=access,
            RCLONE_CONFIG_PFWASMER_SECRET_ACCESS_KEY=secret,
            RCLONE_CONFIG_PFWASMER_ACL='private',
            # Wasmer's S3 endpoint returned HTTP 500 for ListObjects on the live volume.
            RCLONE_CONFIG_PFWASMER_LIST_VERSION='2',
        )

    def rclone(self, *args):
        result = subprocess.run(
            # Wasmer returns nested keys in flat listings. Request a recursive listing.
            ['rclone', '--config', os.devnull, '--s3-no-check-bucket', '--fast-list', *args],
            env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if result.returncode:
            raise RuntimeError(f'Wasmer uploads {args[0]} failed (rclone exit {result.returncode})')

    def download(self, directory):
        directory.mkdir(mode=0o700)
        self.rclone('copy', self.remote, str(directory))
        self.rclone('check', '--download', self.remote, str(directory))

    def verify(self, directory):
        for _ in upload_files(directory):
            pass
        self.rclone('check', '--download', str(directory), self.remote)

    def upload(self, directory):
        for _ in upload_files(directory):
            pass
        # Allow retries with files already copied in full, and reject differences before a write.
        self.rclone('check', '--download', '--one-way', self.remote, str(directory))
        self.rclone('copy', '--ignore-existing', str(directory), self.remote)
        self.verify(directory)
