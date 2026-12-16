"""Copy the uploads volume using credentials returned for the recorded Wasmer app."""

import json
import os
import re
import stat
import subprocess
from urllib.parse import urlsplit

MOUNT = '/app/wp-content/uploads'
REMOTE = 'pfwasmer:uploads'


class UploadVolume:
    def __init__(self, provider, app, config, package):
        self.origin = provider.origin(app, config, package)
        records = json.loads(provider.cli('app', 'volume', 'credentials', app, '--format', 'json',
                                          '--color', 'never', cwd=package))
        if not isinstance(records, list) or any(not isinstance(record, dict) for record in records):
            raise ValueError('Wasmer returned an unexpected volume credential list')
        uploads = [record for record in records
                   if record.get('app_name') == config['name'] and record.get('volume') == MOUNT]
        if len(uploads) != 1:
            raise ValueError("Enable S3 access for this app's Wasmer uploads volume")
        record = uploads[0]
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
        )

    def rclone(self, *args):
        result = subprocess.run(
            ['rclone', '--config', os.devnull, '--s3-no-check-bucket', *args],
            env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if result.returncode:
            raise RuntimeError(f'Wasmer uploads {args[0]} failed (rclone exit {result.returncode})')

    def download(self, directory):
        directory.mkdir(mode=0o700)
        self.rclone('copy', REMOTE, str(directory))
        self.rclone('check', '--download', REMOTE, str(directory))

    def upload(self, directory):
        if directory.is_symlink() or not directory.is_dir():
            raise ValueError('Use a local directory containing the recovered uploads')
        for path in directory.rglob('*'):
            mode = path.lstat().st_mode
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise ValueError(f'The upload copy contains a link or special file: {path.name}')
        # Allow retries with files already copied in full, and reject differences before a write.
        self.rclone('check', '--download', '--one-way', REMOTE, str(directory))
        self.rclone('copy', '--ignore-existing', str(directory), REMOTE)
        self.rclone('check', '--download', str(directory), REMOTE)
