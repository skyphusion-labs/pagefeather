"""Use the shared Pagefeather transfer format for Bunny site recovery."""

import base64
from contextlib import contextmanager
import os
from pathlib import Path
import re
import tempfile
from urllib.parse import urlsplit


@contextmanager
def transfer_env(directory, configuration, media, origin, backend, name):
    storage = urlsplit(media['endpoint'])
    if (storage.scheme != 'https' or not re.fullmatch(r'(?:[a-z]+\.)?storage\.bunnycdn\.com', storage.netloc)
            or storage.path != f'/{name}-media/' or storage.query or storage.fragment):
        raise ValueError('The transfer requires the site-owned Bunny media zone')
    token = media['accessKey']
    if not re.fullmatch(r'[A-Za-z0-9_-]+', token):
        raise ValueError('Invalid Bunny Storage credential format')
    env = {key: os.environ[key] for key in ('PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'SSL_CERT_FILE',
                                           'SSL_CERT_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY')
           if key in os.environ}
    with tempfile.TemporaryDirectory(prefix='transfer-', dir=directory) as temporary:
        root = Path(temporary)
        credentials = root / 'media.env'
        credentials.write_text(f'BUNNY_STORAGE_ACCESS_KEY={token}\n')
        credentials.chmod(0o600)
        env.update(URL=origin, VARIANT='bunny-' + backend, MEDIA_PROTOCOL='bunny', MEDIA_BUCKET=name + '-media',
                   R2_ENDPOINT='https://' + storage.netloc, R2_CRED_FILE=str(credentials))
        if backend == 'sqlite':
            token_file = root / 'sqlite-token'
            token_file.write_text(configuration['BUNNY_SQL_TOKEN'])
            token_file.chmod(0o600)
            env.update(BUNNY_SQL_URL=configuration['BUNNY_SQL_URL'], BUNNY_SQL_TOKEN_FILE=str(token_file))
        else:
            password = configuration.get('BUNNY_MYSQL_PASSWORD')
            if password is None:
                password = base64.b64decode(configuration['BUNNY_MYSQL_PASSWORD_B64'], validate=True).decode()
            env.update(MYSQL_HOST=configuration['BUNNY_MYSQL_HOST'], MYSQL_PORT=configuration['BUNNY_MYSQL_PORT'],
                       MYSQL_USER=configuration['BUNNY_MYSQL_USER'], MYSQL_PASSWORD=password,
                       MYSQL_DATABASE=configuration['BUNNY_MYSQL_DATABASE'], MYSQL_SSL_MODE='VERIFY_IDENTITY')
            ca = ''.join(configuration.get(f'BUNNY_MYSQL_CA_{index}', '') for index in range(1, 5))
            if ca:
                ca_path = root / 'mysql-ca.pem'
                ca_path.write_bytes(base64.b64decode(ca, validate=True))
                env['MYSQL_SSL_CA'] = str(ca_path)
        yield env
