"""Prepare a private Wasmer deployment package from pinned WordPress and WASIX inputs."""

import hashlib
import json
import os
import re
import secrets
import shutil
import ssl
import stat
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / 'deploy' / 'azure-mysql'))
sys.path.insert(0, str(ROOT / 'deploy' / 'lib'))
sys.dont_write_bytecode = True
from mysql_connection import read_connection  # noqa: E402
from site_db import DbError, HOST_RE, vendored_ca_pem  # noqa: E402

NAME = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?')
MYSQL_DNS = re.compile(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}')
MYSQL_NAME = re.compile(r'[A-Za-z0-9_]{1,64}')
REGIONS = ('us-ashburn', 'us-losa1', 'us-hillsboro', 'fr-roub1', 'de-falkenstein')
OPCACHE_ARGS = ['-n', '-d', 'opcache.enable_cli=1', '-d', 'display_errors=0', '-d', 'log_errors=1']


class BeforeWriteRefusal(ValueError):
    """A request rejected before any provider write."""


def private_json(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError(f'Use a private file owned by the current user: {path}')
        return json.load(source)


def save_private(path, data):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            json.dump(data, handle, indent=2)
            handle.write('\n')
            handle.flush()
            os.fsync(handle.fileno())
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def load_database(path, *, external=False):
    if external:
        row = read_connection(path)
        if not MYSQL_DNS.fullmatch(row['host']):
            raise ValueError('Invalid external MySQL site connection. Use a DNS hostname.')
        return row
    row = private_json(path)
    if not isinstance(row, dict) or set(row) != {'host', 'port', 'user', 'password', 'database'}:
        raise ValueError('Use the site credential JSON from deploy/azure-mysql/site_db.py')
    if not all(isinstance(row[key], str) for key in ('host', 'database', 'user', 'password')):
        raise ValueError('Invalid Azure MySQL credentials')
    if not (len(row['host']) <= 253 and HOST_RE.fullmatch(row['host']) and MYSQL_NAME.fullmatch(row['database'])
            and MYSQL_NAME.fullmatch(row['user']) and type(row['port']) is int and row['port'] == 3306
            and row['password'] and '\x00' not in row['password']):
        raise ValueError('Invalid Azure MySQL site connection')
    return row


def digest(path, algorithm='sha256'):
    hash_value = hashlib.new(algorithm)
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            hash_value.update(chunk)
    return hash_value.hexdigest()


def package_digest(package):
    """Identify the prepared payload independently of the mutable app manifest."""
    result = hashlib.sha256()
    for path in sorted(package.rglob('*')):
        relative = path.relative_to(package).as_posix()
        if relative == 'app.yaml' or re.fullmatch(r'\.release-[A-Za-z0-9_\-]+\.yaml', relative):
            continue
        if path.is_symlink():
            raise ValueError(f'Unexpected symbolic link in prepared package: {relative}')
        if path.is_file():
            result.update(relative.encode())
            result.update(b'\0')
            result.update(bytes.fromhex(digest(path)))
    return result.hexdigest()


def copy_engine(engine, target):
    matches = [
        line.split()[0] for line in (engine.parent / 'SHA256SUMS').read_text().splitlines()
        if re.fullmatch(r'[a-f0-9]{64} +\*?(?:\./)?' + re.escape(engine.name), line)
    ]
    shutil.copyfile(engine, target)
    sha = digest(target)
    if matches != [sha]:
        raise ValueError('The WASIX build does not match its adjacent SHA256SUMS')
    return sha


def download(url, target, algorithm, expected, source=None):
    if source:
        shutil.copyfile(source, target)
    else:
        subprocess.run(['curl', '-qfsSL', '--retry', '2', '--max-time', '120', url, '-o', str(target)], check=True)
    if digest(target, algorithm) != expected:
        raise ValueError(f'Checksum mismatch for {target.name}')


def assemble_wordpress(stage, package, woo, archives):
    pins = dict(re.findall(r'^(WP_VERSION|WP_SHA1|WOO_VERSION|WOO_SHA256)=([a-z0-9.]+)$',
                           (ROOT / 'runtime/build.sh').read_text(), re.MULTILINE))
    wp_file = f"wordpress-{pins['WP_VERSION']}.zip"
    wp = stage / wp_file
    download(f'https://wordpress.org/{wp_file}', wp, 'sha1', pins['WP_SHA1'],
             archives / wp_file if archives else None)
    with zipfile.ZipFile(wp) as archive:
        archive.extractall(package)
    if woo:
        woo_file = f"woocommerce-{pins['WOO_VERSION']}.zip"
        plugin = stage / woo_file
        download(f"https://downloads.wordpress.org/plugin/woocommerce.{pins['WOO_VERSION']}.zip",
                 plugin, 'sha256', pins['WOO_SHA256'], archives / woo_file if archives else None)
        with zipfile.ZipFile(plugin) as archive:
            archive.extractall(package / 'wordpress/wp-content/plugins')
    wordpress = package / 'wordpress'
    wpdb = wordpress / 'wp-includes/class-wpdb.php'
    text = wpdb.read_text()
    anchor = '\t\t$this->dbh = mysqli_init();\n'
    if text.count(anchor) != 1:
        raise ValueError('The pinned wpdb connection no longer has one expected MySQL initialization')
    tls = (
        '\t\tmysqli_options( $this->dbh, MYSQLI_OPT_CONNECT_TIMEOUT, 6 );\n'
        '\t\t$pf_managed_mysql = getenv( "PF_MANAGED_MYSQL" ) === "1";\n'
        '\t\tmysqli_options( $this->dbh, MYSQLI_OPT_SSL_VERIFY_SERVER_CERT, ! $pf_managed_mysql );\n'
        '\t\tif ( ! $pf_managed_mysql ) {\n'
        '\t\t\tmysqli_ssl_set( $this->dbh, null, null, "/certs/mysql.pem", null, null );\n'
        '\t\t}\n'
    )
    wpdb.write_text(text.replace(anchor, anchor + tls))
    (wordpress / 'wp-content/mu-plugins').mkdir()
    (wordpress / 'wp-content/uploads').mkdir(exist_ok=True)
    shutil.copyfile(HERE / 'wordpress/wp-config.php', wordpress / 'wp-config.php')
    for name in ('wasmer-policy.php', 'guest-cache.php'):
        shutil.copyfile(HERE / 'wordpress' / name, wordpress / 'wp-content/mu-plugins' / name)
    for name in ('router.php', 'mysql.php', 'cron.php'):
        shutil.copyfile(HERE / 'wordpress' / name, package / 'control' / name)
    return {'wordpress': pins['WP_VERSION'], 'woocommerce': pins['WOO_VERSION'] if woo else None}


def configuration(config):
    args = [*OPCACHE_ARGS, '-S', '0.0.0.0:8080', '-t', '/app', '/pf/router.php']
    lines = [
        'kind: wasmer.io/App.v0',
        f"owner: {json.dumps(config['owner'])}",
        f"name: {json.dumps(config['name'])}",
        'description: Pagefeather WASIX research deployment',
        'package: .',
        'cli_args: ' + json.dumps(args),
        'locality:',
        '  regions:',
        f"    - {config['region']}",
        'capabilities:',
        '  cdn_cache:',
        '    enabled: ' + ('true' if config.get('cache_paths') else 'false'),
    ]
    if config.get('managed_mysql'):
        lines += ['  database:', '    engine: mysql']
    if config.get('cron'):
        lines += ['jobs:', '  - name: wordpress-cron', '    trigger: "2m"', '    timeout: "60s"',
                  '    action:', '      execute:', '        command: php',
                  '        cli_args: ["-n", "/pf/cron.php"]']
    if config['persistent_uploads']:
        lines += ['volumes:', '  - name: uploads', '    mount: /app/wp-content/uploads']
    return '\n'.join(lines) + '\n'


def site_origin(value):
    if not re.fullmatch(r'https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+', value):
        raise ValueError('Use an HTTPS site origin with a DNS hostname and no path or port')
    return value


def smtp_credentials(path):
    settings = private_json(path)
    required = {'host', 'port', 'user', 'password', 'from'}
    if not isinstance(settings, dict) or set(settings) != required:
        raise ValueError('Use private SMTP settings with host, port, user, password and from')
    if (settings['port'] not in (465, 587)
            or any(not isinstance(settings[key], str) or not settings[key] or re.search(r'[\x00-\x1f]', settings[key])
                   for key in required - {'port'})
            or not re.fullmatch(r'[A-Za-z0-9.-]+', settings['host'])
            or not re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+', settings['from'])):
        raise ValueError('Use an SMTP hostname, valid sender, credentials, and TLS port 465 or 587')
    return {f'PF_SMTP_{key.upper()}': str(value) for key, value in settings.items()}


def prepare(args):
    if not NAME.fullmatch(args.owner) or not NAME.fullmatch(args.name):
        raise ValueError('Use Wasmer-compatible lowercase owner and app names')
    if args.persistent_uploads and args.region != 'fr-roub1':
        raise ValueError('Persistent Wasmer volumes currently require the fr-roub1 region')
    if not re.fullmatch(r'[A-Za-z0-9.!#$%&\'*+/=?^_{}|~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+', args.admin_email):
        raise ValueError('Supply a valid WordPress administrator email')
    if not args.title.strip() or len(args.title) > 120 or '\x00' in args.title:
        raise ValueError('Supply a WordPress title from 1 to 120 characters')
    if args.managed_mysql and (args.region != 'fr-roub1' or args.ca_file):
        raise ValueError('Wasmer-managed MySQL requires fr-roub1 and does not accept an Azure CA file')
    external = getattr(args, 'mysql_config', None)
    if external is not None and args.ca_file is None:
        raise ValueError('External MySQL requires --mysql-ca for TLS hostname verification')
    database = None if args.managed_mysql else load_database(
        external if external is not None else args.azure_credentials, external=external is not None)
    ca = args.ca_file.read_text() if args.ca_file else vendored_ca_pem()
    if not re.fullmatch(r'\s*(?:-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\s*)+', ca):
        raise ValueError('Use a public PEM certificate bundle as the MySQL CA file')
    ssl.create_default_context(cadata=ca)

    run = args.run.resolve()
    if run.exists():
        raise ValueError('Use a new directory for a new deployment')
    config = {'owner': args.owner, 'name': args.name, 'region': args.region, 'public': args.public,
              'persistent_uploads': args.persistent_uploads, 'title': args.title, 'release': secrets.token_hex(12)}
    npm_release = getattr(args, 'require_npm_release', None)
    if npm_release:
        if not re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+', npm_release) or args.public or not (args.managed_mysql or external):
            raise ValueError('The Wasmer npm operator requires a release tag, private access and a MySQL configuration')
        config['npm_release'] = npm_release
    if args.managed_mysql:
        config['managed_mysql'] = True
    if external is not None:
        config['external_mysql'] = True
    if args.cache_path:
        if not args.public or any(not re.fullmatch(r'/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]*', path)
                                  for path in args.cache_path):
            raise ValueError('Guest caching requires --public and exact paths without a query string')
        config['cache_paths'] = sorted(set(args.cache_path))
    if args.cron:
        config['cron'] = True
    if args.smtp_credentials:
        config['smtp'] = True
    if args.site_origin:
        config['site_origin'] = site_origin(args.site_origin)
    private = {
        'PF_SITE_TITLE': args.title,
        'PF_ADMIN_USER': 'pagefeather', 'PF_ADMIN_EMAIL': args.admin_email,
        'PF_ADMIN_PASSWORD': secrets.token_urlsafe(32), 'PF_WP_SALT': secrets.token_urlsafe(48),
        'PF_PROBE_TOKEN': secrets.token_hex(32), 'PF_PUBLIC_SITE': str(int(args.public)),
        'PF_WOOCOMMERCE': str(int(args.woocommerce)), 'PF_PERSIST_UPLOADS': str(int(args.persistent_uploads)),
    }
    if database is not None:
        for name in ('host', 'port', 'database', 'user', 'password'):
            private['PF_AZ_' + name.upper()] = str(database[name])
    else:
        private['PF_MANAGED_MYSQL'] = '1'
    if args.cache_path:
        private['PF_CACHE_PATHS'] = ','.join(config['cache_paths'])
    if args.cron:
        private['PF_ENABLE_CRON'] = '1'
    if getattr(args, 'redis_config', None):
        sys.path.insert(0, str(HERE.parent))
        from theme_redis import read_redis
        private.update(read_redis(args.redis_config))
        config['theme_redis'] = True
    if args.smtp_credentials:
        private.update(smtp_credentials(args.smtp_credentials))
    with tempfile.TemporaryDirectory(prefix='.prepare-', dir=run.parent) as scratch:
        stage = Path(scratch)
        ready = stage / 'prepared'
        package = ready / 'package'
        (package / 'control').mkdir(parents=True, mode=0o700)
        ready.chmod(0o700)
        (package / 'certs').mkdir()
        (package / 'certs/mysql.pem').write_text(ca)
        (package / 'control/release').write_text(config['release'] + '\n')
        config['wasm_sha256'] = copy_engine(args.engine, package / 'php.wasm')
        config.update(assemble_wordpress(stage, package, args.woocommerce, args.archives))
        if config.get('theme_redis'):
            content = package / 'wordpress/wp-content'
            for file in ('object-cache.php', 'object-cache-js.php'):
                shutil.copyfile(ROOT / 'runtime/php' / file, content / file)
            shutil.copyfile(ROOT / 'runtime/php/theme-json-cache.php', content / 'mu-plugins/theme-json-cache.php')
            shutil.copyfile(HERE.parent / 'theme-redis.php', package / 'control/theme-redis.php')
            shutil.copyfile(HERE / 'wordpress/redis.php', package / 'control/redis.php')
        shutil.copyfile(HERE / 'wasmer.toml', package / 'wasmer.toml')
        (package / 'app.yaml').write_text(configuration(config))
        config['package_sha256'] = package_digest(package)
        save_private(ready / 'deployment.json', config)
        save_private(ready / 'credentials.json', private)
        # mkdir reserves the requested name, so a concurrent prepare cannot replace its contents.
        run.mkdir(mode=0o700)
        ready.rename(run)
    print(f'Prepared {config["owner"]}/{config["name"]} in {run}')
