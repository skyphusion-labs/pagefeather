"""Stage Wasmer versions and keep a journal for interrupted release changes."""

import re
import tempfile
import time
from pathlib import Path
from urllib.error import URLError

from bundle import BeforeWriteRefusal, configuration, digest, package_digest, private_json, save_private

RELEASE = re.compile(r'[a-f0-9]{24}')
UNCHANGED = ('owner', 'name', 'region', 'wordpress', 'woocommerce', 'public', 'persistent_uploads', 'title', 'site_origin', 'cron', 'smtp', 'cache_paths', 'managed_mysql', 'theme_redis')
DATABASE = ('PF_AZ_HOST', 'PF_AZ_PORT', 'PF_AZ_DATABASE', 'PF_AZ_USER', 'PF_AZ_PASSWORD')


def active_id(versions):
    return next(identifier for identifier, version in versions.items() if version['active'])


class Releases:
    def __init__(self, provider, app, origin, run, state, health):
        self.provider = provider
        self.app = app
        self.origin = origin
        self.run = run
        self.state = state
        self.health = health
        self.config = private_json(run / 'deployment.json')
        self.credentials = private_json(run / 'credentials.json')

    def save(self):
        save_private(self.run / 'progress.json', self.state)

    def record_initial(self):
        release = self.config.get('release', '')
        if not RELEASE.fullmatch(release):
            return
        versions = self.provider.versions(self.app)
        version = active_id(versions)
        self.wait_healthy(versions[version]['url'], {'version': version, 'release': release})
        self.state['current'] = {'version': version, 'release': release}
        self.save()

    def update(self, candidate):
        if self.state.get('pending'):
            raise RuntimeError('An interrupted release change is pending. Run rollback to recover the verified version.')
        previous = self.current()
        self.health(self.origin, previous['release'])
        config = private_json(candidate / 'deployment.json')
        credentials = private_json(candidate / 'credentials.json')
        package = candidate / 'package'
        if any(config.get(key) != self.config.get(key) for key in UNCHANGED):
            raise ValueError('Prepare the update with the same site, WordPress and WooCommerce versions, settings, and volume')
        if any(credentials.get(key) != self.credentials.get(key) for key in DATABASE):
            raise ValueError('Prepare the update with the existing Azure database credentials')
        if any(credentials.get(key) != self.credentials.get(key)
               for key in ('UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN')):
            raise ValueError('Prepare the update with the same Redis settings')
        if any(credentials.get(key) != value for key, value in self.credentials.items() if key.startswith('PF_SMTP_')):
            raise ValueError('Prepare the update with the same SMTP settings')
        release = config.get('release', '')
        if (not RELEASE.fullmatch(release) or (package / 'control/release').read_text().strip() != release
                or digest(package / 'php.wasm') != config['wasm_sha256']
                or package_digest(package) != config.get('package_sha256')):
            raise ValueError('The prepared update does not match its release or package fingerprint')
        if release == previous['release']:
            raise ValueError('Prepare a new candidate directory for an update')
        versions = self.provider.versions(self.app)
        if active_id(versions) != previous['version']:
            raise RuntimeError('The live Wasmer version changed outside this run')
        staged = self.state.get('staged', {})
        target = staged.get('target', {})
        if (staged.get('current') != previous['version'] or target.get('release') != release
                or staged.get('package_sha256') != config['package_sha256']
                or target.get('version') not in versions):
            target = self.stage(package, config, previous, versions)
            versions = self.provider.versions(self.app)
        preview = versions[target['version']]['url']
        print(f'Checking Wasmer preview {target["version"]} at {preview}', flush=True)
        self.wait_healthy(preview, target)
        return self.switch(target, previous)

    def stage(self, package, config, previous, versions):
        with tempfile.NamedTemporaryFile(dir=package, prefix='.release-', suffix='.yaml', mode='w') as spec:
            spec.write(configuration(config))
            spec.write(f'app_id: {self.app}\n')
            spec.flush()
            self.provider.cli('deploy', '--path', spec.name, '--non-interactive', '--publish-package',
                              '--no-wait', '--no-default', '--no-persist-id', cwd=package)
        end = time.monotonic() + 45
        while time.monotonic() < end:
            staged = self.provider.versions(self.app)
            if active_id(staged) != previous['version']:
                raise RuntimeError('Wasmer changed the active version while staging the update')
            new = set(staged) - set(versions)
            if len(new) > 1:
                raise RuntimeError('Multiple new Wasmer versions appeared during this update')
            if new:
                target = {'version': new.pop(), 'release': config['release']}
                self.state['staged'] = {'current': previous['version'], 'target': target,
                                        'package_sha256': config['package_sha256']}
                self.save()
                return target
            time.sleep(2)
        raise RuntimeError('The staged Wasmer version did not appear')

    def rollback(self):
        if self.state.get('pending'):
            return self.recover()
        current = self.current()
        previous = self.state.get('previous')
        if not previous:
            raise BeforeWriteRefusal('This run has no previous verified Wasmer release')
        versions = self.provider.versions(self.app)
        if previous['version'] not in versions:
            raise RuntimeError('Wasmer no longer lists the previous release')
        self.wait_healthy(versions[previous['version']]['url'], previous)
        return self.switch(previous, current)

    def current(self):
        if not self.state.get('current'):
            raise ValueError('Finish deploying a site prepared with release metadata before managing releases')
        return self.state['current']

    def switch(self, target, previous):
        if active_id(self.provider.versions(self.app)) != previous['version']:
            raise RuntimeError('The live Wasmer version changed outside this run')
        self.state['pending'] = {'target': target, 'previous': previous}
        self.save()
        try:
            result = self.select(target, {previous['version'], target['version']})
        except (RuntimeError, OSError, ValueError) as error:
            try:
                self.recover()
            except (RuntimeError, OSError, ValueError) as recovery:
                raise RuntimeError(f'Release change failed and recovery could not be verified. Run rollback: {recovery}') from error
            raise RuntimeError(f'Release change failed. The previous verified version was restored: {error}') from error
        self.state.update(current=target, previous=previous)
        if self.state.get('staged', {}).get('target') == target:
            del self.state['staged']
        del self.state['pending']
        self.save()
        return result

    def recover(self):
        journal = self.state['pending']
        previous = journal['previous']
        result = self.select(previous, {previous['version'], journal['target']['version']}, force=True)
        del self.state['pending']
        self.save()
        return result

    def select(self, target, allowed, *, force=False):
        active = active_id(self.provider.versions(self.app))
        if active not in allowed:
            raise RuntimeError('An unrelated Wasmer version is active')
        if force or active != target['version']:
            self.provider.activate(target['version'], self.run / 'package')
        return self.wait_healthy(self.origin, target, confirm_active=True)

    def wait_healthy(self, origin, target, *, confirm_active=False):
        deadline = time.monotonic() + 80
        error = 'the expected app version did not become active'
        while time.monotonic() < deadline:
            try:
                if not confirm_active or active_id(self.provider.versions(self.app)) == target['version']:
                    return self.health(origin, target['release'])
            except (RuntimeError, URLError, TimeoutError, ValueError) as exc:
                error = str(exc)
            time.sleep(2)
        raise RuntimeError(error)
