"""Exercise Wasmer release staging, verified activation, and recovery."""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.dont_write_bytecode = True
from bundle import digest, package_digest, private_json, save_private  # noqa: E402
from releases import Releases  # noqa: E402
from wasmer import Wasmer  # noqa: E402


ORIGIN = 'https://example.wasmer.app'
OLD = {'version': 'dav_old', 'release': 'a' * 24}
NEW = {'version': 'dav_new', 'release': 'b' * 24}
PREVIEWS = {OLD['version']: 'https://old.id.wasmer.app', NEW['version']: 'https://new.id.wasmer.app'}


class Provider:
    def __init__(self):
        self.active = OLD['version']
        self.staged = False
        self.activations = []
        self.spec = ''
        self.deployments = 0

    def versions(self, app):
        return {
            version: {'url': url, 'active': self.active == version}
            for version, url in PREVIEWS.items() if self.staged or version == OLD['version']
        }

    def cli(self, *args, cwd):
        assert '--no-default' in args and '--no-persist-id' in args
        self.spec = Path(args[args.index('--path') + 1]).read_text()
        self.deployments += 1
        self.staged = True

    def activate(self, version, cwd):
        self.activations.append(version)
        self.active = version


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name).resolve()
        self.run = root / 'run'
        self.candidate = root / 'candidate'
        self.config = {
            'owner': 'operator', 'name': 'example', 'region': 'fr-roub1',
            'wordpress': '7.2', 'woocommerce': '11.2.1', 'public': False,
            'persistent_uploads': True, 'title': 'Pagefeather',
        }
        self.credentials = {'PF_AZ_HOST': 'site.mysql.database.azure.com', 'PF_AZ_PORT': '3306',
                            'PF_AZ_DATABASE': 'site', 'PF_AZ_USER': 'siteuser', 'PF_AZ_PASSWORD': 'fixture'}
        for path, release in ((self.run, OLD['release']), (self.candidate, NEW['release'])):
            package = path / 'package'
            (package / 'control').mkdir(parents=True)
            (package / 'control/release').write_text(release)
            (package / 'php.wasm').write_bytes(b'fixture-engine')
            save_private(path / 'deployment.json',
                         {**self.config, 'release': release, 'wasm_sha256': digest(package / 'php.wasm'),
                          'package_sha256': package_digest(package)})
            save_private(path / 'credentials.json', self.credentials)
        self.provider = Provider()
        self.health = Mock(side_effect=lambda origin, release: {'origin': origin, 'release': release})
        self.state = {'current': OLD.copy()}
        self.manager = Releases(self.provider, 'da_app', ORIGIN, self.run, self.state, self.health)

    def test_stages_before_activation_and_rolls_back(self):
        result = self.manager.update(self.candidate)
        self.assertEqual(result['release'], NEW['release'])
        self.assertEqual(self.provider.activations, [NEW['version']])
        self.assertIn('app_id: da_app', self.provider.spec)
        self.assertIn('mount: /app/wp-content/uploads', self.provider.spec)
        self.assertEqual([call.args for call in self.health.call_args_list], [
            (ORIGIN, OLD['release']), (PREVIEWS[NEW['version']], NEW['release']), (ORIGIN, NEW['release']),
        ])
        state = private_json(self.run / 'progress.json')
        self.assertEqual(state, {'current': NEW, 'previous': OLD})
        result = self.manager.rollback()
        self.assertEqual(result['release'], OLD['release'])
        self.assertEqual(self.provider.activations, [NEW['version'], OLD['version']])
        self.assertEqual(private_json(self.run / 'progress.json'), {'current': OLD, 'previous': NEW})

    def test_refuses_a_different_database_before_upload(self):
        save_private(self.candidate / 'credentials.json', {**self.credentials, 'PF_AZ_DATABASE': 'wrong'})
        with self.assertRaisesRegex(ValueError, 'existing Azure database'):
            self.manager.update(self.candidate)
        self.assertFalse(self.provider.staged)

    def test_refuses_a_schema_changing_upgrade_before_upload(self):
        path = self.candidate / 'deployment.json'
        save_private(path, {**private_json(path), 'wordpress': '7.3'})
        with self.assertRaisesRegex(ValueError, 'same site, WordPress'):
            self.manager.update(self.candidate)
        self.assertFalse(self.provider.staged)

    def test_edited_candidate_is_refused_before_upload(self):
        (self.candidate / 'package/control/router.php').write_text('<?php echo "changed";')
        with self.assertRaisesRegex(ValueError, 'package fingerprint'):
            self.manager.update(self.candidate)
        self.assertFalse(self.provider.staged)

    def test_failed_live_health_recovers_previous_version(self):
        def health(origin, target, **kwargs):
            if origin == ORIGIN and target == NEW:
                raise RuntimeError('new release is unhealthy')
            return {'release': target['release']}

        with patch.object(self.manager, 'wait_healthy', side_effect=health):
            with self.assertRaisesRegex(RuntimeError, 'previous verified version was restored'):
                self.manager.update(self.candidate)
        self.assertEqual(self.provider.activations, [NEW['version'], OLD['version']])
        self.assertEqual(private_json(self.run / 'progress.json'), {
            'current': OLD, 'staged': {
                'current': OLD['version'], 'target': NEW,
                'package_sha256': package_digest(self.candidate / 'package'),
            },
        })

    def test_retry_keeps_a_preview_after_a_failed_probe(self):
        with patch.object(self.manager, 'wait_healthy', side_effect=RuntimeError('preview TLS failed')):
            with self.assertRaisesRegex(RuntimeError, 'preview TLS failed'):
                self.manager.update(self.candidate)
        self.assertEqual(self.provider.deployments, 1)
        self.assertEqual(self.provider.activations, [])
        self.assertEqual(self.manager.update(self.candidate)['release'], NEW['release'])
        self.assertEqual(self.provider.deployments, 1)

    def test_rollback_recovers_an_interrupted_switch(self):
        self.state['pending'] = {'previous': OLD, 'target': NEW}
        self.provider.active = NEW['version']
        self.provider.staged = True
        self.manager.rollback()
        self.assertEqual(self.provider.activations, [OLD['version']])
        self.assertNotIn('pending', private_json(self.run / 'progress.json'))

    def test_unrelated_preview_hostname_is_refused(self):
        provider = Wasmer.__new__(Wasmer)
        provider.call = Mock(return_value={'content': [{'text': (
            '{"edges":[{"node":{"id":"dav_id","isActive":true,"url":"https://elsewhere.example/"}}]}'
        )}]})
        with self.assertRaisesRegex(RuntimeError, 'unexpected app version list'):
            provider.versions('da_app')


if __name__ == '__main__':
    unittest.main()
