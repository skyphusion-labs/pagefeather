"""Offline controls for the disposable Azion WordPress adapter (#4153)."""
from contextlib import redirect_stdout
import io
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch
import zipfile

spec = importlib.util.spec_from_file_location('direct', Path(__file__).with_name('wp-conformance.py'))
direct = importlib.util.module_from_spec(spec)
spec.loader.exec_module(direct)
runner = direct.runner

# Fixed test inputs, independent of the exported fixture and the runtime environment.
# A change to either input must also be reflected in the simulated output below.
SEED_SAMPLE = '{"url":"https://pf-azion-fixture.example.workers.dev","password":"login-redaction-canary"}'
MOCK_OUTPUT = 'a' * 64 + ' login-redaction-canary'


class Direct(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.site = root = Path(scratch.name)
        self.origin = 'https://pf-azion-fixture.example.workers.dev'
        self.key = 'a' * 64
        self.sample = json.loads(SEED_SAMPLE)
        self.spec = dict(name='pf-azion-fixture', workers_subdomain='example', account_id='1' * 32,
                         backend='sqlite', woocommerce=False)
        self.record('site', self.spec)
        self.record('staging', dict(name=self.spec['name'], account=self.spec['account_id'], backend='sqlite',
                                    gateway=self.origin, gateway_worker=self.spec['name'], ready_workers=['gateway_worker']))
        self.seed_record(SEED_SAMPLE)
        self.record('secrets', dict(access=self.key, origin='must-not-be-shared'))
        self.args = SimpleNamespace(site=root, work_dir=root, run_dir=root / 'results', hello=True)
        self.suite = root / ('wp-' + direct.PIN)
        (self.suite / 'node_modules/playwright-core').mkdir(parents=True)
        (self.suite / direct.HELLO).parent.mkdir(parents=True)
        (self.suite / direct.HELLO).touch()
        self.token = root / 'token'
        self.token.write_text(self.key)
        env = patch.dict(os.environ, {'PF_AZION_CONFORMANCE_ORIGIN': self.origin,
                                      'PF_AZION_CONFORMANCE_TOKEN_FILE': str(self.token)}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def seed_record(self, sample):
        target = self.site / 'seed-config.json'
        target.write_text(sample)
        target.chmod(0o600)

    def record(self, name, data):
        path = self.site / (name + '.json')
        path.write_text(json.dumps(data))
        path.chmod(0o600)

    def test_archive_joins_public_without_overwriting_php_or_the_marker(self):
        marker = direct.CONFORMANCE / 'php/pf-conformance-throwaway.php'
        script = self.site / 'public/wp-includes/js/jquery/jquery.min.js'
        script.parent.mkdir(parents=True)
        script.write_text('example')
        (self.site / 'public/_headers').write_text('internal')
        archive = self.site / 'site.zip'
        output = self.site / 'packed.zip'
        # Entries with shared PHP / public paths must retain their original offsets.
        with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED, compresslevel=1) as z:
            z.writestr('wordpress/wp-includes/index.php', 'original' * 4096)
            z.writestr('wordpress/wp-load.php', 'php')
            z.writestr('wordpress/shared.css', 'shared')
        (self.site / 'public/shared.css').write_text('shared')
        with zipfile.ZipFile(archive, 'a') as z:
            z.writestr('wordpress/wp-content/themes/twentytwentyone/style.css', 'Version: ' + direct.VERSION)
        with self.assertRaisesRegex(runner.Stop, 'marker'):
            direct.pack(self.site, output)
        self.assertFalse(output.exists())
        with zipfile.ZipFile(archive, 'a') as z:
            z.write(marker, 'wordpress/wp-content/mu-plugins/' + marker.name)
        direct.pack(self.site, output)
        with zipfile.ZipFile(output) as z:
            self.assertEqual(z.read('wordpress/wp-includes/js/jquery/jquery.min.js'), b'example')
            self.assertNotIn('wordpress/_headers', z.namelist())
            self.assertEqual(z.read('wordpress/wp-load.php'), b'php')
        with self.assertRaises(FileExistsError):
            direct.pack(self.site, output)
        directory = self.site / 'assets-run'
        direct.assets(output, directory, 'pf-fixture-test')
        self.assertEqual((directory / 'parts/part-0.bin').read_bytes(), output.read_bytes())
        config = (directory / 'wrangler.toml').read_text()
        self.assertIn('run_worker_first = true', config)
        self.assertIn(f'ARCHIVE_BYTES = "{output.stat().st_size}"', config)
        with self.assertRaises(FileExistsError):
            direct.assets(output, directory, 'pf-fixture-test')
        (self.site / 'public/sneaky.js').symlink_to(self.site / 'secrets.json')
        with self.assertRaises(runner.Stop):
            direct.pack(self.site, self.site / 'other.zip')

    def test_unsafe_archive_entries(self):
        script = self.site / 'public/wp-includes/js/jquery/jquery.min.js'
        script.parent.mkdir(parents=True)
        script.touch()
        for name in ('outside', 'wordpress/../outside', 'wordpress/link'):
            with self.subTest(name=name):
                with zipfile.ZipFile(self.site / 'site.zip', 'w') as archive:
                    archive.writestr('wordpress/wp-load.php', 'php')
                    archive.write(direct.CONFORMANCE / 'php' / direct.MARKER,
                                  'wordpress/wp-content/mu-plugins/' + direct.MARKER)
                    archive.writestr('wordpress/wp-content/themes/twentytwentyone/style.css', 'Version: ' + direct.VERSION)
                    entry = zipfile.ZipInfo(name)
                    if name.endswith('/link'):
                        entry.external_attr = 0o120777 << 16
                    archive.writestr(entry, 'target')
                with self.assertRaisesRegex(runner.Stop, 'Unsafe WordPress archive'):
                    direct.pack(self.site, self.site / 'bad.zip')

    def test_matching_but_foreign_origin(self):
        foreign = 'https://other.example.workers.dev'
        with patch.dict(os.environ, PF_AZION_CONFORMANCE_ORIGIN=foreign):
            with self.assertRaisesRegex(runner.Stop, 'exact gateway'):
                runner.Site(foreign)

    def test_private_direct_records_only(self):
        self.site.chmod(0o755)
        with self.assertRaisesRegex(ValueError, 'mode 700'):
            direct.fixture(self.site)
        self.site.chmod(0o700)
        for name in ('site', 'seed-config', 'secrets', 'staging'):
            path = self.site / (name + '.json')
            target = path.rename(path.with_suffix('.copy'))
            path.symlink_to(target)
            with self.subTest(name=name), self.assertRaisesRegex(runner.Stop, 'directly'):
                direct.fixture(self.site)
            path.unlink()
            target.rename(path)
        for key in ('a' * 63, 'g' * 64):
            self.record('secrets', dict(access=key))
            with self.assertRaisesRegex(runner.Stop, 'matching WordPress'):
                direct.fixture(self.site)
        self.record('secrets', dict(access=self.key))
        self.seed_record(json.dumps(dict(self.sample, password='short')))
        with self.assertRaisesRegex(runner.Stop, 'matching WordPress'):
            direct.fixture(self.site)

    def test_prepare_masks_both_output_and_stop(self):
        def stop(args):
            print(MOCK_OUTPUT)
            raise runner.Stop('stop ' + MOCK_OUTPUT)

        capture = io.StringIO()
        with (patch.object(direct.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, direct.PIN)),
              patch.object(direct, 'seed_wordpress'), patch.object(runner, 'cmd_prepare', side_effect=stop),
              redirect_stdout(capture), self.assertRaisesRegex(runner.Stop, 'stop') as caught):
            direct.run(self.args)
        for value in (self.key, self.sample['password']):
            self.assertNotIn(value, capture.getvalue())
            self.assertNotIn(value, str(caught.exception))

    def test_key_is_for_one_origin_and_request_only(self):
        for wrong in [self.origin + '.invalid', self.origin + ':8443', self.origin.replace('https:', 'http:')]:
            with self.assertRaises(runner.Stop):
                runner.Site(wrong)
        site = runner.Site(self.origin)
        with patch.object(site.op, 'open') as send:
            site.req('GET', '/')
            self.assertEqual(send.call_args.args[0].get_header('X-stage-key'), self.key)
            with self.assertRaises(runner.Stop):
                site.req('GET', '@other.invalid/')
            self.assertEqual(send.call_count, 1)
        os.environ['PF_BUNNY_CONFORMANCE_ORIGIN'] = 'https://fixture.bunny.run'
        with self.assertRaises(runner.Stop):
            runner.Site(self.origin)

    def test_azion_key_requires_exactly_64_hex_characters(self):
        for value in ('a' * 63, 'a' * 65, 'z' * 64):
            with self.subTest(length=len(value)):
                self.token.write_text(value)
                with self.assertRaisesRegex(runner.Stop, 'invalid Azion staging key'):
                    runner.Site(self.origin)

    def test_fixture_requires_wordpress_only_sqlite_even_with_matching_records(self):
        for backend, woo in [('mysql', False), ('sqlite', True)]:
            with self.subTest(backend=backend, woo=woo):
                self.record('site', dict(self.spec, backend=backend, woocommerce=woo))
                # Match staging metadata so only the fixture scope check can refuse this site.
                state = json.loads((self.site / 'staging.json').read_text())
                self.record('staging', dict(state, backend=backend))
                with self.assertRaisesRegex(runner.Stop, 'WordPress-only SQLite'):
                    direct.fixture(self.site)

    def test_missing_or_foreign_marker_stops_before_login(self):
        for response in [(401, None), (200, {'throwaway': True, 'host': 'wrong'})]:
            with patch.object(runner.Site, 'json', return_value=response), patch.object(runner.Site, 'login') as login:
                with self.assertRaisesRegex(runner.Stop, 'marker'):
                    direct.seed_wordpress(self.origin, self.sample['password'], 'stageadmin', direct.VERSION)
                login.assert_not_called()

    def test_preflight_requires_matching_theme_and_logs_in_as_stageadmin(self):
        replies = [(200, {'throwaway': True, 'host': self.origin.split('//')[1]}),
                   (200, {'version': direct.VERSION}), (200, {'id': 3}), (200, {})]
        requests = [(200, {}, b'{"namespaces":["wp/v2"]}'), (200, {'Content-Type': 'text/javascript'}, b'')]
        for version in ['0', direct.VERSION]:
            replies[1] = (200, {'version': version})
            with (patch.object(runner.Site, 'json', side_effect=replies) as rest,
                  patch.object(runner.Site, 'req', side_effect=requests),
                  patch.object(runner.Site, 'login') as login):
                if version == '0':
                    with self.assertRaisesRegex(runner.Stop, 'theme'):
                        direct.seed_wordpress(self.origin, self.sample['password'], 'stageadmin', direct.VERSION)
                    self.assertEqual(rest.call_count, 2)
                else:
                    direct.seed_wordpress(self.origin, self.sample['password'], 'stageadmin', direct.VERSION)
                    self.assertEqual(rest.call_args.args[:2], ('POST', '/wp-json/wp/v2/users/3'))
                login.assert_called_once_with('stageadmin', self.sample['password'])

    def test_mismatched_or_public_records_refused(self):
        self.seed_record(SEED_SAMPLE.replace('.dev', '.dev.invalid'))
        with self.assertRaises(runner.Stop):
            direct.fixture(self.site)
        self.seed_record(SEED_SAMPLE)
        (self.site / 'secrets.json').chmod(0o644)
        with self.assertRaises(runner.Stop):
            direct.fixture(self.site)

    def test_export_has_only_the_two_fixture_credentials(self):
        directory = self.site / 'export'
        direct.export(self.site, directory)
        self.assertEqual(direct.fixture(directory), (self.origin, self.key, self.sample['password']))
        self.assertEqual(json.loads((directory / 'secrets.json').read_text()), {'access': self.key})
        self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
        with self.assertRaises(FileExistsError):
            direct.export(self.site, directory)

    def test_private_mode_no_artifacts_no_baseline(self):
        config = runner.config_text('wp', str(self.site), str(self.suite))
        for flag in ["trace: 'off'", "screenshot: 'off'", "video: 'off'", "serviceWorkers: 'block'"]:
            self.assertIn(flag, config)
        with self.assertRaises(runner.Stop):
            runner.config_text('wp', str(self.site), str(self.suite), stock=True)

    def test_hello_and_full_inventory_are_distinct(self):
        row = {'file': 'hello.test.js', 'status': 'expected'}
        direct.check_inventory([row], True)
        with self.assertRaisesRegex(runner.Stop, '118'):
            direct.check_inventory([row], False)
        for bad in [dict(row, file='other.test.js'), dict(row, status='skipped')]:
            with self.assertRaises(runner.Stop):
                direct.check_inventory([bad], True)

    def test_full_inventory_requires_unique_results_and_execution(self):
        # runner.walk preserves the nested title and the project, which can be unnamed.
        total = direct.expected_total('wp', 'azion')
        suite = {'file': 'specs/editor.test.js', 'specs': [
            {'title': f'case {i}', 'tests': [{'status': 'skipped'}]} for i in range(total - 1)]}
        suite['specs'][0]['tests'].append({'projectName': 'other', 'status': 'skipped'})
        rows = list(runner.walk(suite))
        with self.assertRaisesRegex(runner.Stop, 'executed'):
            direct.check_inventory(rows, False)
        for status in ('expected', 'unexpected', 'flaky'):
            rows[0]['status'] = status
            direct.check_inventory(rows, False)
        with self.assertRaisesRegex(runner.Stop, 'duplicate'):
            direct.check_inventory(rows[:-1] + [dict(rows[0], status='unexpected')], False)
        with self.assertRaisesRegex(runner.Stop, 'invalid'):
            direct.check_inventory(rows[:-1] + [dict(rows[-1], status='unknown')], False)
        with self.assertRaisesRegex(runner.Stop, 'invalid'):
            direct.check_inventory(rows[:-1] + [dict(rows[-1], file=None)], False)

    def test_only_masked_results_survive_playwright(self):
        os.environ['CLOUDFLARE_API_TOKEN'] = 'nonfixture-test-value'
        def launch(command, env, **kwargs):
            self.assertNotIn('CLOUDFLARE_API_TOKEN', env)
            self.assertEqual(env['PF_WORKERS'], '1')
            self.assertEqual(env['PF_SPECS'], direct.HELLO)
            self.assertIn('conformance-preload.cjs', env['NODE_OPTIONS'])
            private = Path(command[-1])
            body = MOCK_OUTPUT
            self.assertIn(self.key, body)
            self.assertIn(self.sample['password'], body)
            (private / 'report.json').write_text(json.dumps({'suites': [{'specs': [{
                'file': 'hello.test.js', 'title': body, 'tests': [{'status': 'expected'}]}]}]}))
            (private / 'env').write_text(body)
            (private / 'extra.txt').write_text(body)
            proc = MagicMock()
            proc.__enter__.return_value = proc
            proc.stdout = [body + '\n']
            proc.wait.return_value = 0
            return proc
        with (patch.object(direct.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, direct.PIN)),
              patch.object(direct, 'seed_wordpress'), patch.object(runner, 'cmd_prepare'),
              patch.object(direct.subprocess, 'Popen', side_effect=launch)):
            self.assertEqual(direct.run(self.args), 0)
        files = list(self.args.run_dir.iterdir())
        self.assertEqual(sorted(path.name for path in files), ['playwright.log', 'report.json', 'results.json'])
        for path in files:
            body = path.read_text()
            self.assertNotIn(self.key, body)
            self.assertNotIn(self.sample['password'], body)
            self.assertIn('***', body)

    def test_control_and_full_run_remove_private_state_on_failure(self):
        for hello in [True, False]:
            out = self.site / str(hello)
            self.args.run_dir = out
            self.args.hello = hello
            def suite(args, forms, **kwargs):
                self.assertNotIn('WP_PASSWORD', os.environ)
                (args.run_dir / 'playwright.log').write_text(MOCK_OUTPUT)
                self.assertEqual(args.spec, [direct.HELLO] if hello else [])
                self.assertIn(self.key, forms)
                self.assertIn(self.sample['password'], forms)
                token_file = Path(os.environ['PF_AZION_CONFORMANCE_TOKEN_FILE'])
                self.assertEqual(token_file.read_text().strip(), self.key)
                self.assertEqual(token_file.stat().st_mode & 0o777, 0o600)
                (args.run_dir / 'env').write_text(MOCK_OUTPUT)
                raise runner.Stop('fixture refusal')
            with (patch.object(direct.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, direct.PIN)),
                  patch.object(direct, 'seed_wordpress') as seed,
                  patch.object(runner, 'cmd_prepare'), patch.object(direct, 'run_suite', side_effect=suite)):
                with self.assertRaisesRegex(runner.Stop, 'fixture refusal'):
                    direct.run(self.args)
                seed.assert_called_once_with(self.origin, self.sample['password'], 'stageadmin', direct.VERSION)
            exported = (out / 'playwright.log').read_text()
            for value in (self.key, self.sample['password']):
                self.assertNotIn(value, exported)
            self.assertFalse((out / 'env').exists())
            self.assertNotIn('WP_PASSWORD', os.environ)


if __name__ == '__main__':
    unittest.main()
