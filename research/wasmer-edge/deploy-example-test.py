"""Local tests for preparing and operating a Wasmer deployment."""

import argparse
from contextlib import redirect_stderr, redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
import ssl
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch
from urllib.error import URLError

import bundle
import diagnostics
import firewall

spec = importlib.util.spec_from_file_location('deploy_example', Path(__file__).with_name('deploy-example.py'))
example = importlib.util.module_from_spec(spec)
spec.loader.exec_module(example)


class DeploymentTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.run = Path(temporary.name).resolve()
        self.package = self.run / 'package'
        self.package.mkdir()
        self.engine = self.package / 'php.wasm'
        self.engine.write_bytes(b'\x00asm\x01\x00\x00\x00')
        self.sha = hashlib.sha256(self.engine.read_bytes()).hexdigest()
        self.config = {'owner': 'operator', 'name': 'site', 'region': 'us-ashburn',
                       'wordpress': '7.2', 'woocommerce': '11.2.1', 'persistent_uploads': False, 'public': False,
                       'wasm_sha256': self.sha}
        bundle.save_private(self.run / 'deployment.json', self.config)
        bundle.save_private(self.run / 'credentials.json', {'PF_PROBE_TOKEN': 'fixture-value'})
        self.yaml = self.package / 'app.yaml'
        self.yaml.write_text(bundle.configuration(self.config))
        self.origin = 'https://site.wasmer.app'
        self.app = 'da_fixture'

    def args(self, command='deploy', **overrides):
        options = {'run': self.run, 'command': command, 'token_file': None,
                   'stage_only': False, 'confirm': '', 'discard_uploads': False, 'discard_database': False, 'wasmer_volume': False, 'verify_only': False, 'diagnose': False}
        return argparse.Namespace(**(options | overrides))

    def record_app(self):
        with self.yaml.open('a') as app_yaml:
            app_yaml.write(f'app_id: {self.app}\n')

    def test_planetscale_tls_health_requires_the_managed_vitess_control(self):
        proof = {'version': '8.4.13-Vitess', 'cipher': None, 'tls_verification': 'planetscale-required'}
        with patch.object(diagnostics, 'probe', return_value=({'ok': True}, {'database': proof})):
            self.assertTrue(diagnostics.mysql(self.origin, 'fixture')['ok'])
        with patch.object(diagnostics, 'probe', return_value=({'ok': True}, {
                'database': {**proof, 'version': '8.4.13'}})):
            self.assertFalse(diagnostics.mysql(self.origin, 'fixture')['ok'])

    def test_external_mysql_refuses_overbroad_grants_before_uploading_secrets(self):
        bundle.save_private(self.run / 'credentials.json', {
            'PF_PROBE_TOKEN': 'fixture-value', 'PF_AZ_HOST': 'db.example.test',
            'PF_AZ_PORT': '3306', 'PF_AZ_USER': 'pfwp', 'PF_AZ_DATABASE': 'wordpress',
            'PF_AZ_PASSWORD': 'fixture-password',
        })
        grants = ('wordpress\n8.4.9\nGRANT ALL PRIVILEGES ON *.* TO `pfwp`@`%`\n')
        for stage_only in (True, False):
            with (self.subTest(stage_only=stage_only),
                  patch('subprocess.run', return_value=Mock(returncode=0, stdout=grants)) as mysql,
                  patch.object(example, 'token', return_value='wasmer-test-token'),
                  patch.object(example, 'Wasmer') as provider):
                with self.assertRaisesRegex(ValueError, 'scoped to the selected schema'):
                    example.operation(self.args(stage_only=stage_only))
                mysql.assert_called_once()
                provider.assert_not_called()

    def test_external_mysql_requires_install_privileges_and_verified_tls(self):
        credentials = {'PF_AZ_HOST': 'db.example.test', 'PF_AZ_PORT': '3307',
                       'PF_AZ_USER': 'pfwp', 'PF_AZ_DATABASE': 'my_site',
                       'PF_AZ_PASSWORD': 'fixture-password'}
        scoped = " ON `my\\_site`.* TO `pfwp`@`%`"
        base = 'my_site\n8.4.9\n'
        allowed = ('GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, INDEX' + scoped)
        with patch('subprocess.run', return_value=Mock(returncode=0, stdout=base + allowed)) as mysql:
            example.site_transfer.check_external_mysql(self.run, credentials)
        argv = mysql.call_args.args[0]
        self.assertIn('--ssl-mode=VERIFY_IDENTITY', argv)
        self.assertIn(f'--ssl-ca={self.package / "certs/mysql.pem"}', argv)
        self.assertNotIn(credentials['PF_AZ_PASSWORD'], repr(argv))
        self.assertEqual(mysql.call_args.kwargs['env']['MYSQL_PWD'], credentials['PF_AZ_PASSWORD'])
        for grant, error in (
                ('GRANT SELECT' + scoped, 'install privileges'),
                (allowed.replace(r'my\_site', 'my_site'), 'escape underscores'),
                (allowed + ' WITH GRANT OPTION', 'grant delegation'),
                (allowed.replace(r'my\_site', 'other'), 'scoped to the selected schema')):
            with (self.subTest(grant=grant),
                  patch('subprocess.run', return_value=Mock(returncode=0, stdout=base + grant)),
                  self.assertRaisesRegex(ValueError, error)):
                example.site_transfer.check_external_mysql(self.run, credentials)

    def test_external_planetscale_checks_vitess_keyspace(self):
        credentials = {'PF_AZ_HOST': 'us-east.connect.psdb.cloud', 'PF_AZ_PORT': '3306',
                       'PF_AZ_USER': 'pfwp', 'PF_AZ_DATABASE': 'my-store',
                       'PF_AZ_PASSWORD': 'fixture-password'}
        valid = 'my-store\n8.4.13-Vitess\ninformation_schema\nmy-store\n'
        with patch('subprocess.run', return_value=Mock(returncode=0, stdout=valid)) as mysql:
            example.site_transfer.check_external_mysql(self.run, credentials)
        self.assertTrue(mysql.call_args.args[0][-1].endswith('SHOW DATABASES'))
        with (patch('subprocess.run', return_value=Mock(returncode=0, stdout=valid + 'other-store\n')),
              self.assertRaisesRegex(ValueError, 'one accessible site database')):
            example.site_transfer.check_external_mysql(self.run, credentials)

    def test_stage_and_resume_reuse_package_and_secrets(self):
        provider = Mock()
        provider.exists.return_value = False
        provider.origin.return_value = self.origin
        provider.cli.side_effect = lambda *args, **kwargs: self.record_app()
        ping = (200, {'php': '8.3.36', 'public': False})
        ready = (200, {'installed': True, 'wordpress': '7.2', 'woocommerce': '11.2.1',
                       'persistent_uploads': False, 'public': False, 'database': {'cipher': 'TLS_AES_256_GCM_SHA384'}})
        with patch.object(example, 'token', return_value='wasmer-test-token'), patch.object(example, 'Wasmer', return_value=provider), patch.object(example, 'app_request', side_effect=[ping, ping, (200, {}), ready, ready]) as http:
            example.operation(self.args(stage_only=True))
            self.assertEqual([call.args[2] for call in http.call_args_list], ['ping'])
            example.operation(self.args())
        provider.cli.assert_called_once_with('deploy', '--non-interactive', '--publish-package', '--no-wait', cwd=self.package)
        provider.set_secrets.assert_called_once_with(self.app, {'PF_PROBE_TOKEN': 'fixture-value', 'PF_ORIGIN': self.origin, 'PF_PUBLIC_SITE': '0'})
        self.assertEqual([call.args[2] for call in http.call_args_list], ['ping', 'ping', 'database', 'install', 'status'])
        self.assertTrue(http.call_args_list[3].kwargs['post'])
        self.assertNotIn('fixture-value', self.yaml.read_text())

    def test_install_timeout_requires_verified_readback_without_replaying_post(self):
        self.record_app()
        release = 'a' * 24
        bundle.save_private(self.run / 'deployment.json', self.config | {'release': release})
        provider = Mock()
        provider.origin.return_value = self.origin
        ready = {'installed': True, 'wordpress': '7.2', 'woocommerce': '11.2.1',
                 'persistent_uploads': False, 'public': False, 'database': {'cipher': 'TLS'},
                 'origin_matches': True, 'release': release}
        for error, change in [(TimeoutError(), {}), (URLError(TimeoutError()), {'installed': False}),
                              (TimeoutError(), {'release': 'b' * 24}), (TimeoutError(), {'origin_matches': False}),
                              (TimeoutError(), {'origin_matches': None}), (TimeoutError(), {'database': {}})]:
            status = {k: v for k, v in (ready | change).items() if v is not None}
            responses = [(200, {'php': '8.3', 'public': False}), (200, {}), error, (200, status)]
            with (self.subTest(change=change), patch.object(example, 'token', return_value='fixture'),
                  patch.object(example, 'Wasmer', return_value=provider),
                  patch.object(example, 'app_request', side_effect=responses) as http,
                  patch.object(example.Releases, 'record_initial') as record, redirect_stderr(io.StringIO())):
                if change:
                    with self.assertRaisesRegex(RuntimeError, 'differs|stored origin'):
                        example.operation(self.args())
                    record.assert_not_called()
                else:
                    example.operation(self.args())
                    record.assert_called_once()
                self.assertEqual([c.args[2] for c in http.call_args_list], ['ping', 'database', 'install', 'status'])
                self.assertEqual([c.args[2] for c in http.call_args_list if c.kwargs.get('post')], ['install'])

    def test_deploy_probe_errors_keep_the_stage_and_non_timeout_failures(self):
        with patch.object(example, 'app_request', side_effect=URLError(TimeoutError())):
            with self.assertRaisesRegex(TimeoutError, 'database request timed out'):
                example.validate(self.origin, {'PF_PROBE_TOKEN': 'fixture'}, 'database')
        with patch.object(example, 'app_request', side_effect=URLError('unreachable')):
            with self.assertRaises(URLError):
                example.validate(self.origin, {'PF_PROBE_TOKEN': 'fixture'}, 'install', post=True)
        with patch.object(example, 'app_request', return_value=(409, {})):
            with self.assertRaisesRegex(RuntimeError, 'install returned HTTP 409'):
                example.validate(self.origin, {'PF_PROBE_TOKEN': 'fixture'}, 'install', post=True)

    def test_npm_command_cannot_use_a_different_or_public_run(self):
        matching = {'npm_release': 'v0.5.0', 'managed_mysql': True, 'public': False, 'region': 'fr-roub1'}
        for different in ({'npm_release': 'v0.4.0'}, {'public': True}):
            with self.subTest(different=different):
                bundle.save_private(self.run / 'deployment.json', self.config | matching | different)
                with patch.object(example, 'Wasmer') as provider:
                    with self.assertRaisesRegex(ValueError, 'same Pagefeather version'):
                        example.operation(self.args('check', require_npm_release='v0.5.0'))
                    provider.assert_not_called()

    def test_npm_remove_checks_the_database_ownership_acknowledgement(self):
        for managed in (False, True):
            with self.subTest(managed=managed):
                bundle.save_private(self.run / 'deployment.json', self.config | {
                    'npm_release': 'v0.5.0', 'managed_mysql': managed,
                })
                with patch.object(example, 'Wasmer') as provider:
                    with self.assertRaisesRegex(ValueError, 'managed MySQL or --keep-data'):
                        example.operation(self.args('remove', require_npm_release='v0.5.0',
                                                    discard_database=not managed))
                    provider.assert_not_called()

    def test_public_access_is_enabled_after_private_install(self):
        self.config['public'] = True
        bundle.save_private(self.run / 'deployment.json', self.config)
        provider = Mock()
        provider.exists.return_value = False
        provider.origin.return_value = self.origin
        provider.cli.side_effect = lambda *args, **kwargs: self.record_app()
        events = []

        def set_secrets(app, settings):
            events.append(('public-secret', settings['PF_PUBLIC_SITE']))

        def http(origin, token, endpoint, **kwargs):
            events.append(('request', endpoint))
            public = ('public-secret', '1') in events
            return 200, {
                'php': '8.3.36', 'installed': True, 'public': public,
                'wordpress': '7.2', 'woocommerce': '11.2.1',
                'persistent_uploads': False, 'database': {'cipher': 'TLS_AES_256_GCM_SHA384'},
            }

        provider.set_secrets.side_effect = set_secrets
        with patch.object(example, 'token', return_value='wasmer-test-token'), patch.object(example, 'Wasmer', return_value=provider), patch.object(example, 'app_request', side_effect=http):
            example.operation(self.args())
        self.assertEqual(events, [
            ('public-secret', '0'), ('request', 'ping'), ('request', 'database'),
            ('request', 'install'), ('request', 'status'), ('public-secret', '1'),
            ('request', 'ping'), ('request', 'status'),
        ])

    def test_custom_origin_is_verified_before_database_install(self):
        custom = 'https://wasmer.pagefeather.dev'
        self.config['site_origin'] = custom
        bundle.save_private(self.run / 'deployment.json', self.config)
        provider = Mock()
        provider.exists.return_value = False
        provider.origin.return_value = self.origin
        provider.cli.side_effect = lambda *args, **kwargs: self.record_app()
        ping = (200, {'php': '8.3.36', 'public': False, 'site_origin': custom})
        ready = (200, {'installed': True, 'wordpress': '7.2', 'woocommerce': '11.2.1',
                       'persistent_uploads': False, 'public': False, 'database': {'cipher': 'TLS_AES_256_GCM_SHA384'}})
        responses = [ping, ping, (200, {}), ready, ping, ready]
        with patch.object(example, 'token', return_value='fixture'), patch.object(example, 'Wasmer', return_value=provider), \
                patch.object(example, 'app_request', side_effect=responses) as http:
            example.operation(self.args())
        self.assertEqual([(one.args[0], one.args[2]) for one in http.call_args_list], [
            (self.origin, 'ping'), (custom, 'ping'), (self.origin, 'database'),
            (self.origin, 'install'), (custom, 'ping'), (custom, 'status'),
        ])
        self.assertEqual(provider.set_secrets.call_args.args[1]['PF_ORIGIN'], custom)

    def test_origin_rewrite_requires_matching_source_and_keeps_serialized_lengths(self):
        origin = 'https://old.example.com'
        target = 'https://wasmer.pagefeather.dev'
        value = f'a:1:{{s:3:"url";s:{len(origin)}:"{origin}";}}'
        dump = self.run / 'database.sql'
        dump.write_text(
            'CREATE TABLE `wp_options` (\n  `option_name` varchar(191),\n  `option_value` longtext\n);\n'
            f"INSERT INTO `wp_options` VALUES ('home','{origin}'),('siteurl','{origin}/'),('font','{value}');\n"
        )
        with self.assertRaisesRegex(ValueError, 'matching --from-origin'):
            example.site_transfer.rewrite_origin(dump, self.run, 'https://wrong.example.com', target)
        self.assertFalse((self.run / 'rewritten.sql').exists())
        rewritten = example.site_transfer.rewrite_origin(dump, self.run, origin, target).read_text()
        self.assertIn(f's:{len(target)}:"{target}";', rewritten)
        self.assertNotIn(origin, rewritten)

    def test_diagnostic_keeps_testing_database_when_custom_tls_fails(self):
        self.record_app()
        self.config['site_origin'] = 'https://wasmer.pagefeather.dev'
        bundle.save_private(self.run / 'deployment.json', self.config)
        bundle.save_private(self.run / 'progress.json', {'app': self.app, 'origin': self.origin, 'public': False})
        bundle.save_private(self.run / example.site_transfer.RECOVERY, {'phase': 'uploads_pending'})
        runtime = (200, {'php': '8.3.36', 'site_origin': self.config['site_origin'], 'public': False})
        tls_rejected = URLError(ssl.SSLCertVerificationError('certificate hostname mismatch'))
        firewall = (502, {'error': 'mysqli_sql_exception', 'code': 9000, 'client_ip': '192.0.2.10',
                          'message': 'provider-private-response'})
        stdout = io.StringIO()
        with patch.object(example, 'Wasmer') as provider, patch.object(example, 'token', return_value='fixture'), \
                patch.object(diagnostics, 'app_request', side_effect=[runtime, tls_rejected, firewall]) as request, \
                redirect_stdout(stdout):
            provider.return_value.origin.return_value = self.origin
            code = example.operation(self.args('check', diagnose=True))
        self.assertEqual(code, 1)
        report = json.loads(stdout.getvalue())
        self.assertFalse(report['ready'])
        self.assertEqual(report['checks']['recovery'], {'ok': False, 'phase': 'uploads_pending'})
        self.assertEqual(report['checks']['custom_hostname']['problem'], 'certificate_verification')
        self.assertEqual(report['checks']['database'], {
            'ok': False, 'http': 502, 'problem': 'azure_client_ip_denied', 'mysql_code': 9000,
            'client_ip': '192.0.2.10',
        })
        self.assertNotIn('provider-private-response', stdout.getvalue())
        self.assertEqual([one.args[2] for one in request.call_args_list], ['ping', 'ping', 'database'])
        provider.return_value.set_secrets.assert_not_called()
        provider.return_value.cli.assert_not_called()

    def test_diagnostic_prepared_run_needs_no_provider(self):
        stdout = io.StringIO()
        with patch.object(example, 'Wasmer') as provider, redirect_stdout(stdout):
            code = example.operation(self.args('check', diagnose=True))
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(stdout.getvalue()), {
            'ready': False, 'checks': {'staging': {'ok': False, 'problem': 'site_not_staged'}},
        })
        provider.assert_not_called()

    def test_wordpress_checks_report_stored_origin_mismatch(self):
        status = {'installed': True, 'wordpress': self.config['wordpress'], 'woocommerce': self.config['woocommerce'],
                  'persistent_uploads': False, 'public': False, 'database': {'cipher': 'TLS_AES_256_GCM_SHA384'},
                  'origin_matches': False}
        self.assertEqual(diagnostics.wordpress_checks(status, self.config, False, None), ['stored_origin'])

    def test_firewall_plan_includes_preview_and_preserves_existing_addresses(self):
        self.record_app()
        provider = Mock()
        provider.origin.return_value = self.origin
        provider.versions.return_value = {'dav_fixture': {'url': 'https://preview.id.wasmer.app', 'active': False}}
        existing = self.run / 'firewall.tfvars.json'
        existing.write_text(json.dumps({'additional_firewall_ipv4': ['8.8.8.8']}))
        responses = [
            (200, {'ip': '1.1.1.1'}), (200, {'ip': '1.1.1.1'}), (200, {'database': {'cipher': 'cipher'}}),
            (200, {'ip': '9.9.9.9'}), (200, {'ip': '9.9.9.9'}),
            (502, {'error': 'mysqli_sql_exception', 'client_ip': '1.0.0.1'}),
        ]
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(example, 'Wasmer', return_value=provider), patch.object(example, 'token', return_value='fixture'), \
                patch.object(firewall, 'app_request', side_effect=responses) as probe, \
                redirect_stdout(stdout), redirect_stderr(stderr):
            example.operation(self.args('firewall-plan', samples=2, version=['dav_fixture'], existing=existing))
        self.assertEqual(json.loads(stdout.getvalue()), {'additional_firewall_ipv4': ['1.0.0.1', '1.1.1.1', '8.8.8.8', '9.9.9.9']})
        self.assertIn('Azure reported denied client IPv4 1.0.0.1', stderr.getvalue())
        self.assertEqual([call.args[0] for call in probe.call_args_list],
                         [self.origin] * 3 + ['https://preview.id.wasmer.app'] * 3)
        provider.cli.assert_not_called()
        provider.set_secrets.assert_not_called()

    def test_firewall_plan_refuses_special_addresses_before_printing_rules(self):
        self.record_app()
        provider = Mock()
        provider.origin.return_value = self.origin
        stdout = io.StringIO()
        with patch.object(example, 'Wasmer', return_value=provider), patch.object(example, 'token', return_value='fixture'), \
                patch.object(firewall, 'app_request', return_value=(200, {'ip': '0.0.0.0'})), redirect_stdout(stdout):
            with self.assertRaisesRegex(ValueError, 'public IPv4'):
                example.operation(self.args('firewall-plan', samples=1, version=[], existing=None))
        self.assertEqual(stdout.getvalue(), '')

    def test_existing_unrelated_app_is_refused(self):
        provider = Mock()
        provider.exists.return_value = True
        with patch.object(example, 'token', return_value='wasmer-test-token'), patch.object(example, 'Wasmer', return_value=provider):
            with self.assertRaisesRegex(RuntimeError, 'already exists outside this run'):
                example.operation(self.args())
        provider.cli.assert_not_called()

    def test_restore_and_rollback_preflight_exit_two_without_provider_writes(self):
        self.record_app()
        provider = Mock()
        provider.origin.return_value = self.origin
        cases = [
            (['restore', str(self.run), str(self.run / 'unused.bundle')], {'public': True}, 'fresh prepared'),
            (['rollback', str(self.run)], {'current': {'version': 'dav_fixture', 'release': 'a' * 24}},
             'no previous verified'),
        ]
        for argv, progress, message in cases:
            bundle.save_private(self.run / 'progress.json', progress)
            with (self.subTest(command=argv[0]),
                  patch.object(example, 'token', return_value='fixture'),
                  patch.object(example, 'Wasmer', return_value=provider),
                  patch.object(example, 'transfer_environment', return_value={}),
                  patch('sys.argv', ['deploy-example.py', *argv]),
                  redirect_stderr(io.StringIO()) as stderr):
                with self.assertRaises(SystemExit) as result:
                    example.main()
                self.assertEqual(result.exception.code, 2)
                self.assertIn(message, stderr.getvalue())
                provider.cli.assert_not_called()
                provider.activate.assert_not_called()

    def test_unclassified_failure_remains_exit_one(self):
        with (patch.object(example, 'operation', side_effect=ValueError('failure after write')),
              patch('sys.argv', ['deploy-example.py', 'rollback', str(self.run)]),
              redirect_stderr(io.StringIO()) as stderr):
            with self.assertRaises(SystemExit) as result:
                example.main()
            self.assertEqual(result.exception.code, 1)
            self.assertIn('failure after write', stderr.getvalue())

    def test_remove_requires_confirmation_and_verifies_absence(self):
        self.record_app()
        provider = Mock()
        provider.exists.side_effect = [True, True, False]
        with patch.object(example, 'token', return_value='wasmer-test-token'), patch.object(example, 'Wasmer', return_value=provider):
            with self.assertRaisesRegex(ValueError, '--confirm'):
                example.operation(self.args('remove'))
            provider.cli.assert_not_called()
            example.operation(self.args('remove', confirm='operator/site'))
        provider.cli.assert_called_once_with('app', 'delete', '--non-interactive', self.app, cwd=self.package)

    def test_persistent_upload_mount_is_opt_in(self):
        self.assertNotIn('volumes:', self.yaml.read_text())
        result = bundle.configuration(self.config | {'persistent_uploads': True, 'region': 'fr-roub1'})
        self.assertIn('mount: /app/wp-content/uploads', result)
        self.assertIn('- fr-roub1', result)

    def test_backup_uses_local_content_and_ignores_ambient_storage_settings(self):
        bundle.save_private(self.run / 'credentials.json', {
            'PF_AZ_HOST': 'fixture.mysql.database.azure.com', 'PF_AZ_PORT': '3306',
            'PF_AZ_USER': 'fixture', 'PF_AZ_DATABASE': 'fixture', 'PF_AZ_PASSWORD': 'test-value',
        })
        bundle.save_private(self.run / 'deployment.json', self.config | {'persistent_uploads': True})
        volume = self.run / 'volume'
        (volume / 'fonts').mkdir(parents=True)
        (volume / 'fonts/proof.woff2').write_bytes(b'wOF2')
        output = self.run / 'backup.tar.gz'

        def exporter(argv, env):
            self.assertTrue(argv[-1].endswith('/deploy/export.sh'))
            self.assertEqual(env['MYSQL_SSL_MODE'], 'VERIFY_IDENTITY')
            self.assertEqual(env['OUT'], str(output))
            self.assertFalse({'MEDIA_BUCKET', 'R2_ENDPOINT', 'MYSQL_STAGED_CNF'} & env.keys())
            with tarfile.open(env['CONTENT']) as content:
                with content.extractfile('wp-content/uploads/fonts/proof.woff2') as font:
                    self.assertEqual(font.read(), b'wOF2')

        ambient = {'MEDIA_BUCKET': 'unused-fixture', 'R2_ENDPOINT': 'https://example.test',
                   'MYSQL_STAGED_CNF': '/outside/client.cnf'}
        with patch.dict(os.environ, ambient), patch.object(example, 'Wasmer') as provider, \
                patch.object(example.site_transfer, 'command', side_effect=exporter) as command:
            example.operation(self.args('backup', output=output, uploads_dir=volume))
        provider.assert_not_called()
        command.assert_called_once()

    def test_volume_credentials_are_selected_by_mount_and_reject_r2(self):
        provider = Mock()
        record = {'app_name': 'site', 'volume': '/app/wp-content/uploads',
                  'access_key': 'fixture-key', 'secret_key': 'fixture-value',
                  'endpoint': 'https://fixture.wasmer.app'}
        volume_id = 'a234bbee972634297be9d374d57624c18'
        volumes = json.dumps([
            {'name': 'uploads', 'mount_path': '/app/wp-content/uploads', 'volume_id': volume_id,
             's3_enabled': True},
        ])
        provider.cli.side_effect = [volumes, json.dumps([{**record, 'volume': '/app/other'}, record])]
        with patch.dict(os.environ, {'RCLONE_CONFIG_PFWASMER_ENDPOINT': 'https://example.test',
                                     'AWS_ENDPOINT_URL': 'https://example.test'}):
            volume = example.UploadVolume(provider, self.app, self.config, self.package)
        self.assertEqual(volume.env['RCLONE_CONFIG_PFWASMER_ENDPOINT'], record['endpoint'])
        self.assertNotIn('AWS_ENDPOINT_URL', volume.env)
        self.assertEqual(volume.env['RCLONE_CONFIG_PFWASMER_LIST_VERSION'], '2')
        with patch('volume.subprocess.run') as rclone:
            rclone.return_value.returncode = 0
            volume.rclone('check', '--download', volume.remote, str(self.run))
        argv = rclone.call_args.args[0]
        self.assertIn('--fast-list', argv)
        self.assertIn('pfwasmer:' + volume_id, argv)
        self.assertEqual(provider.cli.call_args_list, [
            call('app', 'volume', 'list', self.app, '--format', 'json', '--color', 'never', cwd=self.package),
            call('app', 'volume', 'credentials', self.app, '--format', 'json', '--color', 'never', cwd=self.package),
        ])
        provider.cli.side_effect = [
            volumes, json.dumps([{**record, 'endpoint': 'https://fixture.r2.cloudflarestorage.com./'}]),
        ]
        with self.assertRaisesRegex(ValueError, 'Wasmer volume'):
            example.UploadVolume(provider, self.app, self.config, self.package)

    def test_backup_downloads_volume_before_calling_the_shared_exporter(self):
        self.record_app()
        self.config['persistent_uploads'] = True
        bundle.save_private(self.run / 'deployment.json', self.config)
        output = self.run / 'backup.tar.gz'

        def download(directory):
            directory.mkdir()
            (directory / 'font.woff2').write_bytes(b'wOF2')

        def backup(args, config, env):
            self.assertEqual((args.uploads_dir / 'font.woff2').read_bytes(), b'wOF2')
            self.assertEqual(args.output, output)

        with patch.object(example, 'token', return_value='fixture'), patch.object(example, 'Wasmer'), \
                patch.object(example, 'UploadVolume') as volume, \
                patch.object(example.site_transfer, 'mysql_environment', return_value={}), \
                patch.object(example.site_transfer, 'backup', side_effect=backup) as export:
            volume.return_value.download.side_effect = download
            example.operation(self.args('backup', output=output, wasmer_volume=True))
            download_path = volume.return_value.download.call_args.args[0]
        export.assert_called_once()
        self.assertFalse(download_path.exists())

    def test_upload_refuses_a_destination_that_is_public_live(self):
        self.record_app()
        self.config['persistent_uploads'] = True
        bundle.save_private(self.run / 'deployment.json', self.config)
        bundle.save_private(self.run / 'progress.json', {'app': self.app, 'origin': self.origin, 'public': False})
        with patch.object(example, 'token', return_value='fixture'), patch.object(example, 'Wasmer'), \
                patch.object(example, 'UploadVolume') as volume, \
                patch.object(example, 'app_request', return_value=(200, {'public': True})):
            volume.return_value.origin = self.origin
            with self.assertRaisesRegex(ValueError, 'private staging'):
                example.operation(self.args('restore-uploads', uploads_dir=self.run / 'recovered'))
        volume.return_value.upload.assert_not_called()

    def test_recovery_blocks_final_deploy_until_uploads_match_this_app(self):
        self.config['persistent_uploads'] = True
        bundle.save_private(self.run / 'deployment.json', self.config)
        self.record_app()
        recovery = self.run / example.site_transfer.RECOVERY
        cases = (
            ({'phase': 'loading'}, 'database restore did not finish'),
            ({'phase': 'uploads_pending', 'uploads_sha256': 'fixture'}, 'Verify the recovered uploads'),
            ({'phase': 'ready', 'uploads_sha256': 'fixture', 'app': 'da_other'}, 'Verify the recovered uploads'),
        )
        with patch.object(example, 'Wasmer') as provider:
            for data, reason in cases:
                with self.subTest(data=data):
                    bundle.save_private(recovery, data)
                    with self.assertRaisesRegex(ValueError, reason):
                        example.operation(self.args())
        provider.assert_not_called()

    def test_verify_only_records_the_original_uploads_and_deploy_consumes_proof(self):
        self.config['persistent_uploads'] = True
        bundle.save_private(self.run / 'deployment.json', self.config)
        bundle.save_private(self.run / 'progress.json', {'app': self.app, 'origin': self.origin, 'public': False})
        self.record_app()
        tree = self.run / 'recovered'
        tree.mkdir()
        font = tree / 'proof.woff2'
        font.write_bytes(b'wOF2')
        recovery = self.run / example.site_transfer.RECOVERY
        checksum = example.site_transfer.uploads_digest(tree)
        bundle.save_private(recovery, {'phase': 'uploads_pending', 'uploads_sha256': checksum})
        ready = {'installed': True, 'wordpress': '7.2', 'woocommerce': '11.2.1',
                 'persistent_uploads': True, 'public': False, 'database': {'cipher': 'TLS_AES_256_GCM_SHA384'}}
        ping = {'php': '8.3.36', 'public': False}
        with patch.object(example, 'token', return_value='fixture'), patch.object(example, 'Wasmer') as provider, \
                patch.object(example, 'UploadVolume') as volume, \
                patch.object(example, 'uploads_volume') as listed_volume, \
                patch.object(example, 'app_request', side_effect=[(200, ping)] * 2 + [(200, {}), (200, ready), (200, ready)]):
            provider.return_value.origin.return_value = self.origin
            volume.return_value.origin = self.origin
            volume.return_value.volume_id = 'fixture-volume'
            listed_volume.return_value = {'volume_id': 'replacement-volume'}
            font.write_bytes(b'alt2')
            with self.assertRaisesRegex(ValueError, 'differs from the restored backup'):
                example.operation(self.args('restore-uploads', uploads_dir=tree, verify_only=True))
            volume.assert_not_called()
            font.write_bytes(b'wOF2')
            example.operation(self.args('restore-uploads', uploads_dir=tree, verify_only=True))
            volume.return_value.verify.assert_called_once_with(tree)
            volume.return_value.upload.assert_not_called()
            self.assertEqual(bundle.private_json(recovery), {
                'phase': 'ready', 'uploads_sha256': checksum, 'app': self.app, 'volume_id': 'fixture-volume',
            })
            with self.assertRaisesRegex(ValueError, 'uploads volume changed'):
                example.operation(self.args())
            listed_volume.return_value = {'volume_id': 'fixture-volume'}
            example.operation(self.args())
        self.assertEqual(bundle.private_json(recovery)['phase'], 'complete')

    def test_engine_bundle_requires_the_published_checksum(self):
        checksums = self.engine.with_name('SHA256SUMS')
        checksums.write_text(f'{self.sha}  php.wasm\n')
        target = self.run / 'copy.wasm'
        self.assertEqual(bundle.copy_engine(self.engine, target), self.sha)
        self.engine.write_bytes(b'wrong')
        with self.assertRaisesRegex(ValueError, 'SHA256SUMS'):
            bundle.copy_engine(self.engine, target)

    def test_managed_mysql_uses_the_recorded_app_credentials_and_tls(self):
        self.config['managed_mysql'] = True
        self.config['region'] = 'fr-roub1'
        spec = bundle.configuration(self.config)
        self.assertIn('  database:\n    engine: mysql', spec)
        self.record_app()
        provider = Mock()
        provider.cli.return_value = json.dumps([{'host': 'db.fixture.example', 'port': '3306',
                                                'name': 'fixture', 'username': 'fixture', 'password': 'fixture-value'}])
        with patch.object(example, 'Wasmer', return_value=provider), patch.object(example, 'token', return_value='fixture'):
            env = example.transfer_environment(self.args(), self.run, self.config, {})
        self.assertEqual(env['MYSQL_SSL_MODE'], 'REQUIRED')
        self.assertEqual(env['MYSQL_HOST'], 'db.fixture.example')
        provider.origin.assert_called_once_with(self.app, self.config, self.package)
        provider.cli.assert_called_once_with('app', 'database', 'list', self.app, '--format', 'json',
                                             '--with-password', cwd=self.package)

    def test_database_file_must_be_private(self):
        path = self.run / 'database.json'
        data = {'host': 'fixture.mysql.database.azure.com', 'port': 3306,
                'user': 'fixture', 'database': 'fixture', 'password': 'test-value'}
        bundle.save_private(path, data)
        self.assertEqual(bundle.load_database(path), data)
        path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, 'private file'):
            bundle.load_database(path)


    def test_external_mysql_accepts_a_named_mysql_endpoint(self):
        path = self.run / 'database.json'
        data = {'host': 'fixture.cluster-sample.us-east-1.rds.amazonaws.com', 'port': 3307,
                'user': 'fixture', 'database': 'fixture-db', 'password': 'test-value'}
        bundle.save_private(path, data)
        self.assertEqual(bundle.load_database(path, external=True), data)
        with self.assertRaisesRegex(ValueError, 'Invalid Azure MySQL site connection'):
            bundle.load_database(path)
        for host in ('localhost', '127.0.0.1', 'https://database.example', 'bad+.example'):
            bundle.save_private(path, {**data, 'host': host})
            with self.assertRaisesRegex(ValueError, 'Invalid external MySQL site connection'):
                bundle.load_database(path, external=True)


if __name__ == '__main__':
    unittest.main()
