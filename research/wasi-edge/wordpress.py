"""Prepare the probe source or the full local WordPress fixture."""

import argparse
import base64
from contextlib import closing
import gzip
import hashlib
from pathlib import Path
import re
import shutil
import sqlite3
import sys
import subprocess
import tempfile
from zipfile import ZipFile


HERE = Path(__file__).resolve().parent
RUNTIME = HERE.parents[1] / 'runtime'


def runtime_pin(name):
    build = (RUNTIME / 'build.sh').read_text()
    match = re.search(rf'^{name}=([a-zA-Z0-9.]+)$', build, re.MULTILINE)
    if not match:
        raise ValueError(f'Missing {name} in the runtime build')
    return match[1]


def verify_archive(archive):
    if hashlib.sha1(archive.read_bytes()).hexdigest() != runtime_pin('WP_SHA1'):
        raise ValueError('WordPress archive does not match the runtime pin')


def pack(archive, output):
    entries = ('version.php', 'plugin.php', 'class-wp-hook.php', 'class-wp-filter-sentinel.php')
    with ZipFile(archive) as files:
        outer = '$pf_core = [\n'
        for name in entries:
            source = files.read('wordpress/wp-includes/' + name)
            outer += f"    '{name}' => base64_decode('{base64.b64encode(source).decode()}'),\n"
    source = (outer + '];\n' + (HERE / 'probe.php').read_text().removeprefix('<?php\n')).encode()
    with output.open('w') as header:
        header.write('static const char php_probe[] = {\n')
        for offset in range(0, len(source), 16):
            header.write('    ' + ', '.join(f'0x{byte:02x}' for byte in source[offset:offset + 16]) + ',\n')
        header.write('    0,\n};\n')


def stage_mysql_bridge(output):
    fixture = HERE / 'wordpress'
    site = output / 'wordpress'
    content = site / 'wp-content'
    shutil.copyfile(fixture / 'mysql-site.php', output / 'mysql-site.php')
    (content / 'db.php').rename(content / 'pagefeather-sqlite-db.php')
    shutil.copyfile(RUNTIME / 'php' / 'hyperdrive-db.php', content / 'pagefeather-mysql-db.php')
    (content / 'db.php').write_text(
        "<?php\n"
        "require __DIR__ . (defined('PF_WASI_MYSQL_RENDER') && PF_WASI_MYSQL_RENDER\n"
        "    ? '/pagefeather-mysql-db.php' : '/pagefeather-sqlite-db.php');\n"
    )
    for name in ('hyperdrive-sql-mode.php', 'hyperdrive-literals.php', 'hyperdrive-mysqli.php', 'hyperdrive-qtrace.php'):
        shutil.copyfile(RUNTIME / 'php' / name, content / name)


def stage(archive, sqlite_checkout, output, woo_archive, binary_seed=False, browser_site=False,
          mysql_bridge=False, woo_hpos=False, rehearsal_theme=None):
    def git(*args):
        return subprocess.check_output(['git', '-C', str(sqlite_checkout), *args], text=True).strip()

    if git('rev-parse', 'HEAD') != git('rev-parse', runtime_pin('SQLITE_DI_REF') + '^{commit}') or git('status', '--porcelain'):
        raise ValueError('Use a clean SQLite Integration checkout at the runtime pin')
    output.mkdir()
    with ZipFile(archive) as files:
        files.extractall(output)
    site = output / 'wordpress'
    plugin = site / 'wp-content/plugins/sqlite-database-integration'
    if woo_archive:
        if hashlib.sha256(woo_archive.read_bytes()).hexdigest() != runtime_pin('WOO_SHA256'):
            raise ValueError('WooCommerce archive does not match the runtime pin')
        with ZipFile(woo_archive) as files:
            files.extractall(plugin.parent)
    shutil.copytree(sqlite_checkout / 'packages/plugin-sqlite-database-integration', plugin)
    shutil.copyfile(plugin / 'db.copy', site / 'wp-content/db.php')

    # Use the same existing connection for the schema and data on the in-memory database.
    installer = plugin / 'wp-includes/sqlite/install-functions.php'
    text, count = re.subn(r'\$translator = new WP_MySQL_On_SQLite\(.*?\);\s*\$translator->setAttribute\([^;]*;[^\n]*',
                          '$translator = $wpdb->dbh;', installer.read_text(), count=1, flags=re.S)
    if count != 1:
        raise ValueError('The SQLite install connection patch did not apply')
    installer.write_text(text)

    fixture = HERE / 'wordpress'
    themes = site / 'wp-content/themes'
    for theme in themes.iterdir():
        if theme.is_dir():
            shutil.rmtree(theme)
    theme = themes / 'pagefeather-wasi-fixture'
    theme.mkdir()
    for name in ('index.php', 'style.css'):
        shutil.copyfile(fixture / name, theme / name)
    shutil.copyfile(fixture / 'wp-config.php', site / 'wp-config.php')
    for name in ('request.php', 'boot.php', 'outbound.php', 'durable.php', 'snapshot.php', 'cron.php', 'mail.php', 'smtp-probe.php', 'uploads.php', 'media-types.php', 'object-cache-proof.php', 'woo-store-api.php', 'woo-stages.php', 'site.php', 'site-media.php', 'site-jobs.php'):
        shutil.copyfile(fixture / name, output / name)

    content = site / 'wp-content'
    shutil.copyfile(HERE.parent / 'theme-redis.php', output / 'theme-redis.php')
    for name in ('object-cache.php', 'object-cache-js.php', 'theme-json-cache.php'):
        shutil.copyfile(RUNTIME / 'php' / name, content / name)
    mu_plugins = content / 'mu-plugins'
    mu_plugins.mkdir(exist_ok=True)
    shutil.copyfile(fixture / 'theme-cache-plugin.php', mu_plugins / 'pagefeather-wasi-theme.php')
    if woo_archive:
        shutil.copyfile(fixture / 'woo-deferred-mail.php', mu_plugins / 'pagefeather-wasi-woo-deferred-mail.php')

    with tempfile.TemporaryDirectory(prefix='pf-wasi-seed-') as temporary:
        seed = Path(temporary) / 'fixture.sqlite'
        seed_command = ['php', str(fixture / 'seed.php'), str(site.resolve()), str(seed)]
        if woo_hpos:
            seed_command.append('--woocommerce-hpos')
        subprocess.run(seed_command, check=True, stdout=subprocess.DEVNULL)
        if woo_archive:
            subprocess.run(
                ['php', str(fixture / 'seed-woo-migrations.php'), str(site.resolve()), str(seed)],
                check=True,
                stdout=subprocess.DEVNULL,
            )
        with closing(sqlite3.connect(seed)) as database:
            if woo_archive:
                migrations = dict(database.execute(
                    'SELECT option_name, option_value FROM wp_options WHERE option_name IN '
                    "('action_scheduler_migration_status', 'wc_variation_gallery_migration_completed_at')"
                ))
                if (migrations.get('action_scheduler_migration_status') != 'complete'
                        or not int(migrations.get('wc_variation_gallery_migration_completed_at', '0'))):
                    raise ValueError('The WooCommerce setup jobs did not finish in the seed database')
            # A native WordPress boot can enable WAL. SQLite cannot deserialize a WAL image.
            if binary_seed and database.execute('PRAGMA journal_mode=DELETE').fetchone() != ('delete',):
                raise ValueError('The SQLite seed is still using WAL')
            statements = '\n'.join(database.iterdump()) + '\n'
        if binary_seed:
            shutil.copyfile(seed, output / 'fixture.sqlite')
    (output / 'fixture.sql').write_text(statements)
    driver = plugin / 'wp-includes/sqlite/class-wp-sqlite-db.php'
    text = driver.read_text()
    normal = '\t\t\t$dbh     = new WP_MySQL_On_SQLite('
    if text.count(normal) != 1:
        raise ValueError('The SQLite seed connection patch did not apply')
    seeded = (fixture / 'seed-connection.php').read_text().removeprefix('<?php\n')
    driver.write_text(text.replace(normal, seeded + normal, 1))
    if rehearsal_theme:
        sys.path.insert(0, str(HERE.parent))
        from conformance_content import stage_content
        stage_content(content, rehearsal_theme)
    if rehearsal_theme and browser_site:
        # This component only serves static files. Keep both debug and minified
        # versions, including the editor and image processing worker.
        for path in list(output.rglob('*')):
            if not path.is_file():
                continue
            if path.suffix in {'.js', '.css', '.svg', '.png', '.jpg', '.gif', '.webp', '.woff', '.woff2'}:
                path.write_bytes(gzip.compress(path.read_bytes(), compresslevel=6, mtime=0))
            else:
                path.unlink()
        (output / 'wp-assets-only').touch()
        return
    if not browser_site:
        subprocess.run(['bash', str(RUNTIME / 'prune-php-tree.sh'), str(site)], check=True)
    if woo_archive and not browser_site:
        # This fixture exposes the Store API and a PHP theme. Browser bundles
        # belong in a separate static deployment and consume guest memory if packed here.
        assets = plugin.parent / 'woocommerce/assets'
        for asset in assets.rglob('*.js'):
            asset.unlink()
        for log in (site / 'wp-content/uploads/wc-logs').glob('*.log'):
            log.unlink()
    if mysql_bridge:
        stage_mysql_bridge(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest='command', required=True)
    pack_probe = actions.add_parser('pack')
    stage_site = actions.add_parser('stage')
    for command in (pack_probe, stage_site):
        command.add_argument('archive', type=Path)
        command.add_argument('output', type=Path)
    stage_site.add_argument('--woocommerce', type=Path, help='The WooCommerce ZIP pinned by the runtime')
    stage_site.add_argument('--woocommerce-hpos', action='store_true',
                            help='Use dedicated WooCommerce order tables in the fresh SQLite fixture')
    stage_site.add_argument('--browser-site', action='store_true', help='Keep browser assets in the site fixture')
    stage_site.add_argument('--wp-rehearsal-theme', type=Path, help='Pinned theme ZIP for a disposable WP conformance fixture')
    stage_site.add_argument('--binary-seed', action='store_true', help='Also stage the binary SQLite seed for the WASI fixture')
    stage_site.add_argument('--mysql-bridge', action='store_true', help='Use the Pagefeather MySQL bridge for the hosted database experiment')
    stage_site.add_argument('--sqlite-checkout', type=Path, required=True)
    args = parser.parse_args()
    try:
        verify_archive(args.archive)
        if args.command == 'pack':
            pack(args.archive, args.output)
        else:
            if args.woocommerce_hpos and not args.woocommerce:
                parser.error('--woocommerce-hpos requires --woocommerce')
            stage(args.archive, args.sqlite_checkout, args.output, args.woocommerce, args.binary_seed,
                  args.browser_site, args.mysql_bridge, args.woocommerce_hpos, args.wp_rehearsal_theme)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
