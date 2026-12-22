"""Publish versioned Bunny artifacts and track the active release."""

import filecmp
import hashlib
import json
import re
import secrets
import shutil
import subprocess
import time
from urllib.error import URLError
from zipfile import BadZipFile, ZipFile

RELEASE_ID = re.compile(r'initial|legacy|[a-f0-9]{24}')
ASSETS = ('php.wasm', 'site.zip')
PUBLIC_CHECK = 'wp-includes/js/jquery/jquery.min.js'


def definition(directory, release, public_assets, *, versioned=False, public_prefix=None):
    prefix = f'/releases/{release}' if versioned else ''
    return json.dumps({
        'id': release,
        'prefix': prefix,
        'publicPrefix': prefix if public_prefix is None else public_prefix,
        'wasm': hashlib.sha256((directory / 'php.wasm').read_bytes()).hexdigest(),
        'site': hashlib.sha256((directory / 'site.zip').read_bytes()).hexdigest(),
        'publicAssets': bool(public_assets),
    })


def compatible_database(current, candidate):
    def schema(path):
        try:
            with ZipFile(path) as archive:
                source = archive.read('wordpress/wp-includes/version.php')
                driver = archive.read('wordpress/wp-content/db.php')
        except (BadZipFile, KeyError) as error:
            raise ValueError('Use a Pagefeather WordPress build with its database driver') from error
        version = re.search(rb"(?m)^\$wp_db_version\s*=\s*(\d+)\s*;", source)
        if not version:
            raise ValueError('The WordPress build has no database schema version')
        return version[1], b'sqlite-database-integration' in driver

    if schema(current) != schema(candidate):
        raise ValueError('This update changes the WordPress database schema version or backend')


class SiteReleases:
    def __init__(self, site, build):
        self.site = site
        self.build = build
        self.current = site.state.get('current_release', 'legacy')
        self.previous = site.state.get('previous_release')
        self.pending = site.state.get('pending_release')
        self.pending_action = site.state.get('pending_action')
        for release in (self.current, self.previous, self.pending):
            if release is not None and (not isinstance(release, str) or not RELEASE_ID.fullmatch(release)):
                raise ValueError('Invalid release identifier in the Bunny ledger')
        site.verify_release_site()

    def directory(self, release):
        return self.site.directory if release in ('initial', 'legacy') else self.site.directory / 'releases' / release

    def source(self, release):
        source = self.directory(release) / 'wordpress.mjs'
        if not source.is_file():
            raise ValueError(f'Release {release} is missing its local Edge Script bundle')
        return source

    def check(self, qstash_token, checks=()):
        if self.pending is not None:
            raise RuntimeError(f'Release {self.pending} is pending. Run bunny rollback to recover the last verified release')
        result = {'origin': self.site.state['origin'], 'database': self.site.backend, 'release': self.current,
                  'previousRelease': self.previous, 'failures': {}}
        for name, run in (
            ('http', lambda: self.site.probe_release(self.current)),
            ('databaseHealth', self.site.check_database),
            ('jobs', lambda: self.site.check_release_jobs(qstash_token)),
            *checks,
        ):
            try:
                value = run()
                result[name] = 'ready' if name == 'http' else value
            except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
                result['failures'][name] = str(error)
        print(json.dumps(result), flush=True)
        if result['failures']:
            raise RuntimeError('Bunny site checks failed for ' + ', '.join(result['failures']))

    def update(self, assets, public_assets):
        self.check_before_switch()
        self.source(self.current)
        existing_public = self.site.serves_public_assets()
        if public_assets is not None and not (public_assets / PUBLIC_CHECK).is_file():
            raise ValueError('Use a generated WordPress public asset directory')
        for filename in ASSETS:
            if not (assets / filename).is_file():
                raise ValueError(f'Missing {filename} in the asset directory')

        release = secrets.token_hex(12)
        directory = self.directory(release)
        directory.mkdir(mode=0o700, parents=True)
        for filename in ASSETS:
            shutil.copyfile(assets / filename, directory / filename)
        current_site = self.directory(self.current) / 'site.zip'
        new_site = directory / 'site.zip'
        compatible_database(current_site, new_site)
        # Before the switch: every release runs without this secret, so a later failure leaves a working site.
        self.site.retire_wake_token()
        prefix = f'/releases/{release}'
        public_prefix = prefix
        if existing_public and public_assets is None:
            if not filecmp.cmp(current_site, new_site, shallow=False):
                raise ValueError('Supply --public-assets from the new WordPress build')
            marker = self.directory(self.current) / 'public-assets'
            public_prefix = marker.read_text().strip() if marker.is_file() else ''
            if not re.fullmatch(r'(?:/releases/[a-f0-9]{24})?', public_prefix):
                raise ValueError('Invalid browser asset prefix in the current release')
        self.build(directory, definition(directory, release, existing_public or public_assets is not None,
                                         versioned=True, public_prefix=public_prefix))
        asset, _ = self.site.terraform_zones()
        for filename in ASSETS:
            self.site.upload_build_asset(filename, asset, directory=directory, prefix=prefix)
        if public_assets is not None:
            self.site.upload_public(public_assets, asset, prefix=prefix)
        if existing_public or public_assets is not None:
            (directory / 'public-assets').write_text(public_prefix + '\n')
        self.switch(release)

    def rollback(self):
        if self.pending is not None:
            if self.pending_action == 'rollback':
                self.switch(self.pending, action='rollback')
                return
            self.publish(self.current)
            self.site.save(pending_release=None, pending_action=None)
            print(f'Recovered release {self.current}', flush=True)
            return
        if self.previous is None:
            raise ValueError('The Bunny ledger has no previous release')
        self.switch(self.previous, action='rollback')

    def check_before_switch(self):
        if self.pending is not None:
            raise RuntimeError(f'Release {self.pending} is pending. Run bunny rollback first')
        self.site.probe_release(self.current)

    def switch(self, release, *, action='update'):
        self.source(release)
        self.source(self.current)
        self.site.save(pending_release=release, pending_action=action)
        try:
            self.publish(release)
        except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
            if action == 'rollback':
                raise RuntimeError(f'Rollback to {release} could not be verified. Run bunny rollback again: {error}') from error
            try:
                self.publish(self.current)
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as recovery:
                raise RuntimeError(f'Release {release} failed and recovery could not be verified. Run bunny rollback: {recovery}') from error
            self.site.save(pending_release=None, pending_action=None)
            raise RuntimeError(f'Release {release} failed. Restored {self.current}: {error}') from error
        self.site.save(current_release=release, previous_release=self.current, pending_release=None, pending_action=None)
        print(f'WordPress is serving release {release}', flush=True)

    def publish(self, release):
        self.site.bunny('scripts', 'deploy', str(self.source(release)), str(self.site.state['script_id']))
        for attempt in range(12):
            try:
                self.site.probe_release(release)
                return
            except (OSError, RuntimeError, URLError):
                if attempt == 11:
                    raise
                time.sleep(5)
