"""Offline checks for the disposable Bunny/Azure deployment example."""
import base64
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from zipfile import ZipFile

from site_operations import check_archive, firewall_drift, monitor_url

SPEC = importlib.util.spec_from_file_location('deploy_example', Path(__file__).with_name('deploy-example.py'))
example = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(example)


class FakeScriptEnv:
    """The variables and secrets of one Edge Script, as the Bunny API serves them."""
    def __init__(self, secrets=None):
        self.secrets = dict(secrets or {})
        self.variables = {}
        self.calls = []
        self.failure = None

    def __call__(self, method, path, *, body=None, statuses=(200,)):
        self.calls.append((method, path))
        if method == 'DELETE':
            if self.failure == 'delete-fails':
                raise RuntimeError('DELETE api.bunny.net returned HTTP 500')
            if self.failure != 'delete-ignored':
                kind, identifier = path.split('/')[-2:]
                del getattr(self, kind)[int(identifier)]
            return 204, None
        if path.endswith('/secrets'):
            return 200, {'Secrets': [{'Id': key, 'Name': name} for key, name in self.secrets.items()]}
        return 200, {'EdgeScriptVariables': [{'Id': key, 'Name': name} for key, name in self.variables.items()]}


class ExampleTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.name = 'pf-edge-0000000000000001'
        self.run = example.Deployment(self.directory, 'test-account-key', {
            'name': self.name, 'subscription': '00000000-0000-0000-0000-000000000001',
        })

    def test_database_probe_reports_an_authenticated_connection_failure(self):
        self.run.state.update(backend='mysql', origin='https://fixture.bunny.run')
        example.private_write(self.directory / 'probe-token', 'test-probe')
        body = b'{"status":"unavailable","phase":"tls","errno":9000,"detail":"private"}'
        response = HTTPError(self.run.state['origin'], 503, 'unavailable', {}, io.BytesIO(body))
        with patch.object(example.CLIENT, 'open', side_effect=response) as call:
            with self.assertRaisesRegex(RuntimeError, r'^mysql database unavailable at tls \(MySQL 9000\)$'):
                self.run.check_database()
        self.assertEqual(call.call_args.args[0].get_header('X-pagefeather-probe'), 'test-probe')

    def test_transfer_environment_stays_on_the_site_owned_bunny_zone(self):
        media = {'endpoint': f'https://ny.storage.bunnycdn.com/{self.name}-media/', 'accessKey': 'test-key'}
        config = {'BUNNY_SQL_TOKEN': 'test-sql-token', 'BUNNY_SQL_URL': 'https://fixture.lite.bunnydb.net/v2/pipeline'}
        with patch.dict(os.environ, {'CLOUDFLARE_API_TOKEN': 'unused', 'R2_ENDPOINT': 'https://example.com'}):
            with example.transfer_env(self.directory, config, media, 'https://fixture.bunny.run', 'sqlite', self.name) as env:
                self.assertNotIn('CLOUDFLARE_API_TOKEN', env)
                self.assertEqual(env['MEDIA_PROTOCOL'], 'bunny')
                self.assertEqual(env['R2_ENDPOINT'], 'https://ny.storage.bunnycdn.com')
                credential = Path(env['BUNNY_SQL_TOKEN_FILE'])
                self.assertEqual(credential.stat().st_mode & 0o777, 0o600)
        self.assertFalse(credential.exists())
        with self.assertRaisesRegex(ValueError, 'site-owned Bunny media zone'):
            with example.transfer_env(self.directory, config, {**media, 'endpoint': 'https://example.com/'},
                                      'https://fixture.bunny.run', 'sqlite', self.name):
                self.fail('an unrelated endpoint must be rejected')

    def test_resume_preserves_terraform_identity(self):
        for storage, upstash in ((False, True), (True, False), (True, True), (False, False)):
            with self.subTest(storage=storage, upstash=upstash):
                state = {'name': self.name, 'backend': 'sqlite', 'script_id': 9, 'asset_id': 4,
                         'storage_owner': 'terraform' if storage else 'fixture'}
                run = example.Deployment(self.directory, 'test-key', state)
                args = SimpleNamespace(resume=True, prepare_only=True,
                                       terraform_upstash=self.directory if upstash else None,
                                       terraform_storage=self.directory if storage else None)
                with (patch.object(run, 'down_bunny'), patch.object(run, 'down_sqlite'),
                      patch.object(run, 'prepare_site') as prepare,
                      patch.object(example.secrets, 'token_hex', return_value='a' * 16)):
                    run.up(args, [])
                prepare.assert_called_once()
                expected = self.name if storage or upstash else 'pf-edge-' + 'a' * 16
                self.assertEqual(run.name, expected)
                self.assertEqual(run.group, expected + '-rg')
                ledger = json.loads((self.directory / 'run.json').read_text())
                self.assertEqual(ledger['name'], expected)
                self.assertEqual(ledger.get('asset_id'), 4 if storage else None)
                self.assertNotIn('script_id', ledger)

    def test_resume_refuses_changed_terraform_name_before_cleanup(self):
        key = self.directory / 'key'
        example.private_write(key, 'test-key')
        for name in ('php.wasm', 'site.zip'):
            (self.directory / name).write_bytes(b'fixture')
        self.run.save(install_intent='unchanged', script_id=9)
        before = (self.directory / 'run.json').read_bytes()
        other = 'pf-edge-' + 'a' * 16
        for flag in ('--terraform-storage', '--terraform-upstash'):
            argv = ['deploy-example.py', 'up', str(self.directory), '--resume', '--sqlite',
                    '--bunny-key-file', str(key), '--assets', str(self.directory), flag, str(self.directory)]
            with (patch.object(sys, 'argv', argv), patch.object(example.shutil, 'which', return_value='fixture'),
                  patch.object(example, 'terraform_storage', return_value={'site_name': other}),
                  patch.object(example, 'terraform_upstash', return_value=(other, {})),
                  patch.object(example, 'install_intent', return_value='unchanged'),
                  patch.object(example.Deployment, 'up') as up, patch('sys.stderr', io.StringIO()) as err):
                self.assertEqual(example.main(), 2)
                self.assertIn('Terraform', err.getvalue())
                up.assert_not_called()
                self.assertEqual((self.directory / 'run.json').read_bytes(), before)

    def test_storage_name_diagnostic_is_allowlisted(self):
        reason = 'The storage zone is currently being deleted.'
        detail = 'test-key private diagnostics ' + reason
        for stdout, stderr in ((detail, ''), ('', detail), ('', 'test-key other')):
            result = CompletedProcess([], 1, stdout, stderr)
            with (patch.object(example.subprocess, 'run', return_value=result),
                  self.assertRaises(RuntimeError) as caught):
                self.run.bunny('storage', 'zones', 'create', self.name + '-assets')
            message = str(caught.exception)
            self.assertEqual(reason in message, detail in (stdout, stderr))
            self.assertNotIn('test-key', message)
            self.assertNotIn('private diagnostics', message)
            self.assertIn('exited 1', message)

    def test_resume_from_prepared_inputs_skips_provisioning_and_database_writes(self):
        self.run.state.update(install_prepared=True, install_database_started=True, install_database_ready=True,
                              origin='https://fixture.bunny.run', script_id=7)
        example.private_write(self.directory / 'site.env', 'PROBE_TOKEN=local-test-token\n')
        with (patch.object(self.run, 'prepare_site') as prepare,
              patch.object(self.run, 'install_database') as database,
              patch.object(self.run, 'publish_initial') as publish,
              patch.object(self.run, 'bunny_api', FakeScriptEnv())):
            self.run.up(SimpleNamespace(resume=True, font=None), [])
        prepare.assert_not_called()
        database.assert_not_called()
        publish.assert_called_once()
        self.assertTrue(self.run.state['install_complete'])

    def test_cache_removal(self):
        namespace = self.name + ':' + 'a' * 32
        endpoint = 'https://cache.upstash.io'
        self.run.state.update(cache_namespace=namespace, cache_endpoint=endpoint)
        path = self.directory / 'site.env'
        settings = f'UPSTASH_REDIS_REST_URL={endpoint}\nUPSTASH_REDIS_REST_TOKEN=test-only\n'
        path.write_text(settings + 'BUNNY_CACHE_NAMESPACE=wrong\n')
        prefix = 'pagefeather:bunny:' + namespace
        owned = {prefix + ':theme-json', prefix + ':guest', prefix + ':guest:31'}
        retained = {key.replace(self.name, 'pf-edge-' + '2' * 16) for key in owned}
        retained.update({'pagefeather:theme-json:v1:old', prefix + ':other'})
        keys = owned | retained

        def pipeline(method, url, headers, body):
            self.assertEqual((method, url), ('POST', endpoint + '/pipeline'))
            self.assertEqual(headers['Authorization'], 'Bearer test-only')
            replies = []
            for op, key in body:
                self.assertIn(op, ('DEL', 'EXISTS'))
                replies.append({'result': int(key in keys)})
                if op == 'DEL':
                    keys.discard(key)
            return 200, json.dumps(replies).encode()

        with (patch.object(self.run, 'down_bunny'), patch.object(self.run, 'down_azure'),
              patch.object(example, 'http') as call):
            self.run.down(keep_data=True)
            with self.assertRaises(example.PartialTeardown):
                self.run.down()
            call.assert_not_called()
            path.write_text(settings + f'BUNNY_CACHE_NAMESPACE={namespace}\n')
            call.return_value = (200, json.dumps([{'result': 1}] * 34).encode())
            with self.assertRaises(example.PartialTeardown):
                self.run.down()
            self.assertTrue(path.exists())
            call.side_effect = pipeline
            self.run.down()
            self.assertEqual(call.call_args.kwargs['body'][0][0], 'EXISTS')
            self.assertEqual(keys, retained)
            self.assertFalse(path.exists())

    def test_remove_keeps_database_and_private_media_configuration(self):
        self.run.state.update(backend='sqlite', database_owner='bunny')
        self.run.database_owner = 'bunny'
        example.private_write(self.directory / 'site.env', 'test')
        with patch.object(self.run, 'down_bunny') as bunny, patch.object(self.run, 'down_sqlite') as sql:
            self.run.down(keep_data=True)
            self.assertTrue((self.directory / 'site.env').is_file())
            self.assertTrue(self.run.state['retained_data'])
            sql.assert_not_called()
            bunny.assert_called_once_with(True)
            self.run.down()
            sql.assert_called_once()
        self.assertFalse((self.directory / 'site.env').exists())

    def test_firewall_detects_removed_broad_and_missing_addresses(self):
        feed = '192.0.2.1\n192.0.2.3\n'
        networks = ['192.0.2.0/24']
        def rule(name, first, last):
            return dict(name=name, startIpAddress=first, endIpAddress=last)
        exact = [rule('bunny-one', '192.0.2.1', '192.0.2.1'), rule('bunny-three', '192.0.2.3', '192.0.2.3')]
        ready = firewall_drift(feed, networks, exact)
        self.assertFalse(any(value for key, value in ready.items() if key != 'expectedAddresses'))
        drift = firewall_drift(feed, networks, [rule('bunny-old', '192.0.2.1', '192.0.2.2'),
                                               rule('unsafe', '0.0.0.0', '255.255.255.255')])
        self.assertEqual(drift['missingAddresses'], ['192.0.2.3'])
        self.assertEqual(drift['unexpectedRules'], ['bunny-old'])
        self.assertEqual(drift['wildcardRules'], ['unsafe'])

    def test_firewall_flags_broad_rules_and_keeps_exact_cloudflare_ranges(self):
        rules = [
            dict(name='unmanaged', startIpAddress='1.0.0.0', endIpAddress='255.255.255.255'),
            dict(name='cf-104_16_0_0-13', startIpAddress='104.16.0.0', endIpAddress='104.23.255.255'),
            dict(name='cf-wider', startIpAddress='104.16.0.0', endIpAddress='104.24.255.255'),
            dict(name='workstation', startIpAddress='192.0.2.40', endIpAddress='192.0.2.40'),
            dict(name='bunny-one', startIpAddress='192.0.2.1', endIpAddress='192.0.2.1'),
        ]
        report = firewall_drift('192.0.2.1', ['192.0.2.1/32'], rules, '104.16.0.0/13')
        self.assertEqual(report['wildcardRules'], ['cf-wider', 'unmanaged'])
        self.assertEqual(report['missingAddresses'], [])

    def test_backup_resumes_writes_when_export_fails(self):
        self.run.state['origin'] = 'https://fixture.bunny.run'
        example.private_write(self.directory / 'site.env', 'BUNNY_SQL_TOKEN=fixture\n')
        example.private_write(self.directory / 'storage-access.json', '{}')
        hook = self.directory / 'freeze'
        commands = []
        def command(args, label, **kwargs):
            commands.append(label)
            if label == 'Export Bunny site':
                raise RuntimeError('export stopped')
        from contextlib import nullcontext
        with (patch.object(self.run, 'verify_release_site'),
              patch.object(example, 'transfer_env', return_value=nullcontext({})),
              patch.object(example, 'command', side_effect=command)):
            with self.assertRaisesRegex(RuntimeError, 'export stopped'):
                self.run.backup(self.directory / 'backup.tar.gz', hook)
        self.assertEqual(commands, ['Pause site writes and drain jobs', 'Export Bunny site', 'Resume site writes and jobs'])
        self.assertFalse((self.directory / 'backup.json').exists())

    def test_backup_check_reports_age_and_refuses_changed_archive(self):
        archive = self.directory / 'backup.tar.gz'
        archive.write_bytes(b'verified archive')
        record = dict(archive=str(archive), verifiedAt=10, bytes=archive.stat().st_size,
                      modifiedAtNs=archive.stat().st_mtime_ns)
        self.assertEqual(check_archive(record, 1, now=30)['ageSeconds'], 20)
        with self.assertRaisesRegex(RuntimeError, 'outside the allowed age'):
            check_archive(record, 1, now=4000)
        archive.write_bytes(b'changed')
        with self.assertRaisesRegex(RuntimeError, 'changed after verification'):
            check_archive(record, 1, now=30)
        self.assertEqual(monitor_url('https://monitor.example/heartbeat', True), 'https://monitor.example/heartbeat/fail')
        with self.assertRaisesRegex(ValueError, 'Use a private HTTPS'):
            monitor_url('https://monitor.example/heartbeat?secret=fixture', False)

    def test_build_asset_upload_retries_the_same_object(self):
        with patch.object(self.run, 'bunny', side_effect=[RuntimeError('temporary'), None]) as upload, \
                patch.object(example.time, 'sleep') as sleep:
            self.run.upload_build_asset('site.zip', {'Id': 42})
        sleep.assert_called_once_with(3)
        self.assertEqual(upload.call_count, 2)
        self.assertEqual(upload.call_args_list[0], upload.call_args_list[1])

    def release_fixture(self):
        site = self.directory
        (site / 'wordpress.mjs').write_text('initial script')
        candidate = site / 'candidate'
        candidate.mkdir()
        for directory in (site, candidate):
            (directory / 'php.wasm').write_bytes(b'fixture')
            with ZipFile(directory / 'site.zip', 'w') as archive:
                archive.writestr('wordpress/wp-includes/version.php', "<?php\n$wp_db_version = 123;")
                archive.writestr('wordpress/wp-content/db.php', '<?php // sqlite-database-integration')
        self.run.state.update(script_id=7, origin='https://fixture.bunny.run', current_release='initial')
        self.run.verify_release_site = Mock()
        self.run.probe_release = Mock()
        self.run.bunny = Mock()
        self.run.terraform_zones = Mock(return_value=({'Id': 1}, {}))
        self.run.upload_build_asset = Mock()
        self.run.serves_public_assets = Mock(return_value=False)

        def build(directory, metadata):
            (directory / 'wordpress.mjs').write_text(metadata)

        self.api = FakeScriptEnv()
        self.run.bunny_api = self.api
        return candidate, build

    # GHSA-qrp2-f3g6-rjc8: the site never holds the operator's QStash API token.
    def install_with_token(self, *, resume=False, stale=False, api=None):
        token = 'sentinel-qstash-account-token'
        for name in ('php.wasm', 'site.zip'):
            (self.directory / name).write_bytes(b'fixture')
        ca = self.directory / 'ca.pem'
        ca.write_text('-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n')
        run_dir = self.directory / 'run'
        run_dir.mkdir()
        self.run.directory = run_dir
        args = SimpleNamespace(assets=self.directory, azure_ca=ca, workstation_ip='192.0.2.8', font=None,
                               public_assets=None, wordpress_only=True, qstash_token=token,
                               qstash_region='eu-central-1', qstash_external_schedules=False, snapshot=False,
                               cron='*/2 * * * *', resume=resume,
                               qstash_keys={'current': 'current-test-key', 'next': 'next-test-key'})
        credentials = {'host': 'db.mysql.database.azure.com', 'port': 3306, 'user': 'pfwp',
                       'database': 'wordpress', 'password': 'test-only-password'}
        if stale:
            # What an interrupted install by an older release leaves behind.
            self.run.state.update(install_prepared=True, install_database_ready=True, script_id=7,
                                  origin='https://test.bunny.run')
            example.private_write(run_dir / 'site.env', f'PROBE_TOKEN=probe\nQSTASH_WAKE_TOKEN={token}\n'
                                  'QSTASH_CURRENT_SIGNING_KEY=current-test-key\n')
        pushed = []

        def bunny(*call):
            if call[:3] == ('scripts', 'env', 'push'):
                pushed.append((Path(call[3]).read_text(), call[-1].split(',')))

        script = {'id': 7, 'hostname': 'https://test.bunny.run'}
        asset = {'Id': 2, 'PullZone': {'url': 'https://assets.b-cdn.net'}}
        media = {'endpoint': 'https://ny.storage.bunnycdn.com/test-media/', 'accessKey': 'test-media-key'}
        with (patch.object(self.run, 'provision_azure', return_value=credentials),
              patch.object(self.run, 'provision_bunny', return_value=(script, asset, media)),
              patch.object(self.run, 'bunny', side_effect=bunny),
              patch.object(self.run, 'bunny_api', api or FakeScriptEnv()),
              patch.object(example, 'command'),
              patch.object(example, 'http', return_value=(200, b'Pagefeather Bunny research')),
              patch.object(self.run, 'jobs') as jobs, patch('sys.stdout', io.StringIO())):
            self.run.up(args, [])
        jobs.assert_called_once_with('start', token, 'eu-central-1', cron='*/2 * * * *', snapshot=False)
        return token, run_dir, pushed

    def assert_token_absent(self, token, run_dir, pushed):
        encoded = base64.b64encode(token.encode()).decode()
        (content, secret_names), = pushed
        for text in (content, *(path.read_text(errors='replace') for path in run_dir.rglob('*') if path.is_file())):
            self.assertNotIn(token, text)
            self.assertNotIn(encoded, text)
        self.assertNotIn('QSTASH_WAKE_TOKEN', secret_names)
        self.assertIn('QSTASH_CURRENT_SIGNING_KEY=current-test-key', content)

    def test_no_site_variable_secret_or_run_file_holds_the_qstash_api_token(self):
        self.assert_token_absent(*self.install_with_token())

    def test_resume_of_an_older_install_neither_pushes_nor_keeps_the_token(self):
        api = FakeScriptEnv(secrets={11: 'QSTASH_WAKE_TOKEN', 12: 'PROBE_TOKEN'})
        self.assert_token_absent(*self.install_with_token(resume=True, stale=True, api=api))
        self.assertEqual(api.secrets, {12: 'PROBE_TOKEN'})

    def test_update_removes_the_old_token_secret_reads_it_back_and_repeats_safely(self):
        candidate, build = self.release_fixture()
        self.api.secrets.update({11: 'QSTASH_WAKE_TOKEN', 12: 'QSTASH_CURRENT_SIGNING_KEY'})
        self.api.variables.update({21: 'QSTASH_WAKE_TOKEN', 22: 'PROBE_DB'})
        example.private_write(self.directory / 'site.env', 'PROBE_DB=mysql\nQSTASH_WAKE_TOKEN=sentinel\n')
        with patch('sys.stdout', io.StringIO()) as out:
            example.SiteReleases(self.run, build).update(candidate, None)
        self.assertEqual(self.api.secrets, {12: 'QSTASH_CURRENT_SIGNING_KEY'})
        self.assertEqual(self.api.variables, {22: 'PROBE_DB'})
        self.assertEqual(self.api.calls[-2:], [('GET', '/compute/script/7/secrets'), ('GET', '/compute/script/7')])
        self.assertEqual((self.directory / 'site.env').read_text(), 'PROBE_DB=mysql\n')
        self.assertEqual((self.directory / 'site.env').stat().st_mode & 0o777, 0o600)
        self.assertIn('rotate the QStash token', out.getvalue())
        # A second run, and a site that never had it: no delete and no message.
        self.api.calls.clear()
        with patch('sys.stdout', io.StringIO()) as out:
            example.SiteReleases(self.run, build).update(candidate, None)
        self.assertNotIn('DELETE', [method for method, _ in self.api.calls])
        self.assertNotIn('rotate', out.getvalue())

    def test_update_does_not_switch_or_succeed_when_the_token_secret_stays(self):
        candidate, build = self.release_fixture()
        for failure in ('delete-fails', 'delete-ignored'):
            with self.subTest(failure):
                self.api.secrets.clear()
                self.api.secrets[11] = 'QSTASH_WAKE_TOKEN'
                self.api.failure = failure
                with self.assertRaisesRegex(RuntimeError, 'Could not remove QSTASH_WAKE_TOKEN.*Run this command again'):
                    example.SiteReleases(self.run, build).update(candidate, None)
                self.run.bunny.assert_not_called()
                self.assertEqual(self.run.state['current_release'], 'initial')
                self.assertIsNone(self.run.state.get('pending_release'))

    def test_keep_data_removal_stops_jobs_with_the_operator_token_and_scrubs_the_run_directory(self):
        self.run.state['jobs'] = {'region': 'us-east-1'}
        example.private_write(self.directory / 'site.env', 'PROBE_DB=mysql\nQSTASH_WAKE_TOKEN=sentinel\n')
        with (patch.object(self.run, 'jobs') as jobs, patch.object(self.run, 'down_bunny'),
              patch('sys.stdout', io.StringIO())):
            self.run.down('operator-token', keep_data=True)
        jobs.assert_called_once_with('stop', 'operator-token', 'us-east-1')
        self.assertEqual((self.directory / 'site.env').read_text(), 'PROBE_DB=mysql\n')

    def test_release_update_and_rollback_preserve_the_previous_bundle(self):
        candidate, build = self.release_fixture()
        example.SiteReleases(self.run, build).update(candidate, None)
        version = self.run.state['current_release']
        prefix = f'/releases/{version}'
        self.assertEqual([entry.kwargs['prefix'] for entry in self.run.upload_build_asset.call_args_list], [prefix, prefix])
        target = self.directory / 'releases' / version / 'wordpress.mjs'
        self.assertEqual(json.loads(target.read_text())['prefix'], prefix)
        self.run.bunny.assert_called_once_with('scripts', 'deploy', str(target), '7')
        self.assertEqual(self.run.state['previous_release'], 'initial')
        self.assertIsNone(self.run.state['pending_release'])
        self.assertEqual((self.directory / 'wordpress.mjs').read_text(), 'initial script')
        self.run.probe_release.reset_mock()
        # A broken active release must still be recoverable.
        self.run.probe_release.side_effect = lambda release: self.assertEqual(release, 'initial')
        example.SiteReleases(self.run, build).rollback()
        self.run.bunny.assert_called_with('scripts', 'deploy', str(self.directory / 'wordpress.mjs'), '7')
        self.run.probe_release.assert_called_once_with('initial')
        self.assertEqual(self.run.state['current_release'], 'initial')
        self.assertEqual(self.run.state['previous_release'], version)

    def test_failed_release_restores_the_last_serving_bundle(self):
        candidate, build = self.release_fixture()

        def probe(release):
            if release != 'initial':
                raise RuntimeError('bad release')

        self.run.probe_release.side_effect = probe
        with (patch('releases.time.sleep'),
              self.assertRaisesRegex(RuntimeError, 'Restored initial')):
            example.SiteReleases(self.run, build).update(candidate, None)
        self.assertEqual(self.run.bunny.call_count, 2)
        self.run.bunny.assert_called_with('scripts', 'deploy', str(self.directory / 'wordpress.mjs'), '7')
        self.assertEqual(self.run.state['current_release'], 'initial')
        self.assertIsNone(self.run.state['pending_release'])

    def test_rollback_recovers_an_interrupted_release(self):
        _, build = self.release_fixture()
        self.run.state['pending_release'] = '1' * 24
        example.SiteReleases(self.run, build).rollback()
        self.run.bunny.assert_called_once_with('scripts', 'deploy', str(self.directory / 'wordpress.mjs'), '7')
        self.run.probe_release.assert_called_once_with('initial')
        self.assertIsNone(self.run.state['pending_release'])

    def test_runtime_only_update_reuses_browser_assets(self):
        candidate, build = self.release_fixture()
        self.run.serves_public_assets.return_value = True
        (candidate / 'site.zip').write_bytes((self.directory / 'site.zip').read_bytes())
        self.run.upload_public = Mock()
        example.SiteReleases(self.run, build).update(candidate, None)
        release = self.directory / 'releases' / self.run.state['current_release']
        metadata = json.loads((release / 'wordpress.mjs').read_text())
        self.assertTrue(metadata['publicAssets'])
        self.assertEqual(metadata['publicPrefix'], '')
        self.assertNotEqual(metadata['prefix'], '')
        self.run.upload_public.assert_not_called()

    def test_update_refuses_a_wordpress_schema_change_before_uploading(self):
        candidate, build = self.release_fixture()
        with ZipFile(candidate / 'site.zip', 'w') as archive:
            archive.writestr('wordpress/wp-includes/version.php', "<?php\n$wp_db_version = 456;")
            archive.writestr('wordpress/wp-content/db.php', '<?php // sqlite-database-integration')
        with self.assertRaisesRegex(ValueError, 'database schema version or backend'):
            example.SiteReleases(self.run, build).update(candidate, None)
        self.run.upload_build_asset.assert_not_called()
        self.run.bunny.assert_not_called()

    def test_public_asset_inventory_excludes_uploads_and_php(self):
        for key in ('wp-admin/css/common.css', 'wp-includes/js/jquery.js', 'wp-content/uploads/private.png',
                    'wp-content/plugins/example/config.php', 'wp-content/.hidden.json'):
            path = self.directory / key
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()
        self.assertEqual([key for key, _ in example.public_files(self.directory)],
                         ['wp-admin/css/common.css', 'wp-includes/js/jquery.js'])

    def test_external_mysql_preflight_accepts_only_a_private_empty_scoped_schema(self):
        config = self.directory / 'external.json'
        config.write_text(json.dumps({
            'host': 'db.example.test', 'port': 3307, 'database': 'wordpress',
            'user': 'pfwp', 'password': 'fixture # password',
        }))
        config.chmod(0o644)
        ca = self.directory / 'ca.pem'
        with self.assertRaisesRegex(ValueError, 'private'):
            example.external_mysql_config(config, ca)
        config.chmod(0o600)
        ca.write_text('-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n')
        credentials = example.external_mysql_config(config, ca)
        scoped = 'GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, INDEX ON `wordpress`.* TO `pfwp`@`%`'
        with patch.object(example, 'command', return_value='wordpress\t0\n' + scoped) as cli:
            example.check_external_mysql(credentials, ca)
        argv, _ = cli.call_args.args
        self.assertIn('--ssl-mode=VERIFY_IDENTITY', argv)
        self.assertNotIn(credentials['password'], repr(argv))
        self.assertEqual(cli.call_args.kwargs['env']['MYSQL_PWD'], credentials['password'])
        for output in ('wordpress\t1\n' + scoped, 'other\t0\n' + scoped,
                       'wordpress\t0\nGRANT ALL PRIVILEGES ON *.* TO `pfwp`@`%`'):
            with (patch.object(example, 'command', return_value=output),
                  self.assertRaises(ValueError)):
                example.check_external_mysql(credentials, ca)

    def test_planetscale_preflight_reads_the_vitess_keyspace_scope(self):
        config = self.directory / 'planet.json'
        ca = self.directory / 'ca.pem'
        config.write_text(json.dumps({
            'host': 'us-east.connect.psdb.cloud', 'port': 3306, 'database': 'my-store',
            'user': 'fixture-user', 'password': 'fixture-password',
        }))
        config.chmod(0o600)
        ca.write_text('-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n')
        row = example.external_mysql_config(config, ca)
        simulated_grants = 'my-store\t0\nGRANT ALL PRIVILEGES ON *.* TO vt_app@localhost'
        with patch.object(example, 'command', side_effect=[
                simulated_grants, '8.0.30-Vitess\ninformation_schema\nmy-store', '', '']) as cli:
            example.check_external_mysql(row, ca)
        create, drop = [entry.args[0][-1] for entry in cli.call_args_list[2:]]
        table = create.split()[2]
        self.assertRegex(table, r'^pf_install_probe_[0-9a-f]{24}$')
        self.assertEqual(drop, f'--execute=DROP TABLE {table}')
        self.assertIn('--ssl-mode=VERIFY_IDENTITY', cli.call_args.args[0])
        with patch.object(example, 'command', side_effect=[
                simulated_grants, '8.0.30-Vitess\ninformation_schema\nmy-store\nother-store']):
            with self.assertRaisesRegex(ValueError, 'one accessible site database'):
                example.check_external_mysql(row, ca)

    def test_planetscale_preflight_rejects_a_read_only_login_before_install(self):
        row = {'host': 'us-east.connect.psdb.cloud', 'port': 3306, 'database': 'my-store',
               'user': 'fixture-user', 'password': 'fixture-password'}
        ca = self.directory / 'ca.pem'
        with (patch.object(example, 'command', side_effect=[
                'my-store\t0\nGRANT ALL PRIVILEGES ON *.* TO vt_app@localhost',
                '8.0.30-Vitess\nmy-store', RuntimeError('fixture denies CREATE TABLE')]) as cli,
              self.assertRaisesRegex(ValueError, 'PlanetScale.*install')):
            example.check_external_mysql(row, ca)
        self.assertTrue(cli.call_args.args[0][-1].startswith('--execute=CREATE TABLE '))

    def test_planetscale_preflight_reports_a_failed_probe_cleanup(self):
        row = {'host': 'us-east.connect.psdb.cloud', 'port': 3306, 'database': 'my-store',
               'user': 'fixture-user', 'password': 'fixture-password'}
        with (patch.object(example, 'command', side_effect=[
                'my-store\t0\nGRANT ALL PRIVILEGES ON *.* TO vt_app@localhost',
                '8.0.30-Vitess\nmy-store', '', RuntimeError('fixture denies DROP TABLE')]) as cli,
              self.assertRaisesRegex(ValueError, 'could not remove pf_install_probe_')):
            example.check_external_mysql(row, self.directory / 'ca.pem')
        self.assertTrue(cli.call_args.args[0][-1].startswith('--execute=DROP TABLE pf_install_probe_'))

    def test_optimizer_config_requires_a_private_complete_credential_file(self):
        config = self.directory / 'optimizer.json'
        values = {
            'BUNNY_OPTIMIZER_ORIGIN': 'https://image-zone.b-cdn.net',
            'BUNNY_OPTIMIZER_TOKEN': 'test-optimizer-token',
            'BUNNY_OPTIMIZER_STORAGE_ENDPOINT': 'https://ny.storage.bunnycdn.com/staging-zone/',
            'BUNNY_OPTIMIZER_STORAGE_KEY': 'test-optimizer-storage-key',
        }
        config.write_text(json.dumps(values))
        config.chmod(0o644)
        with self.assertRaisesRegex(ValueError, 'private'):
            example.optimizer_config(config)
        config.chmod(0o600)
        self.assertEqual(example.optimizer_config(config), values)
        values['BUNNY_OPTIMIZER_ORIGIN'] = 'https://image-zone.b-cdn.net/path'
        config.write_text(json.dumps(values))
        with self.assertRaisesRegex(ValueError, 'credential fields'):
            example.optimizer_config(config)

    def test_external_mysql_teardown_never_removes_the_database(self):
        run = example.Deployment(self.directory, 'test-key', {
            'name': self.name, 'backend': 'mysql', 'database_owner': 'external',
        })
        with (patch.object(run, 'down_bunny') as bunny,
              patch.object(run, 'down_sqlite') as sqlite,
              patch.object(run, 'down_azure') as azure):
            run.down()
        bunny.assert_called_once()
        sqlite.assert_not_called()
        azure.assert_not_called()
        self.assertTrue(run.state['removed'])
        with self.assertRaisesRegex(ValueError, 'ledger'):
            example.Deployment(self.directory, 'test-key', {
                'name': self.name, 'backend': 'mysql', 'database_owner': 'external',
                'subscription': self.run.subscription,
            })

    def test_exact_published_firewall_ranges(self):
        feed = '192.0.2.18\n192.0.2.15\n198.51.100.1\n192.0.2.16\n192.0.2.15\n'
        self.assertEqual(example.firewall_ranges(feed, ['192.0.2.0/24']),
                         [('192.0.2.15', '192.0.2.16'), ('192.0.2.18', '192.0.2.18')])
        self.assertEqual(example.firewall_ranges(feed, []),
                         [('192.0.2.15', '192.0.2.16'), ('192.0.2.18', '192.0.2.18'),
                          ('198.51.100.1', '198.51.100.1')])
        with self.assertRaisesRegex(ValueError, 'no matching'):
            example.firewall_ranges(feed, ['198.51.100.2'])

    def test_azure_uses_tls_site_helper_and_only_selected_firewall_rules(self):
        commands = []
        applied = []

        def fake_cli(args, label, **kwargs):
            commands.append((args, kwargs))
            if label.startswith('Azure group exists'):
                return 'false'
            if label.startswith('Azure account get-access-token'):
                return 'test-arm-token'
            if args[1:4] == ['deployment', 'group', 'create']:
                self.assertEqual(args[args.index('--mode') + 1], 'Incremental')
                template = json.loads(Path(args[args.index('--template-file') + 1]).read_text())
                for resource in template['resources']:
                    self.assertEqual(resource['type'], 'Microsoft.DBforMySQL/flexibleServers/firewallRules')
                    self.assertTrue(resource['name'].startswith(self.name + '/'))
                    applied.append({'name': resource['name'].split('/')[1], **resource['properties']})
            if args[1:4] == ['deployment', 'group', 'show']:
                return 'Succeeded'
            if args[1:5] == ['mysql', 'flexible-server', 'firewall-rule', 'list']:
                return json.dumps(applied)
            if label == 'Azure site schema and user':
                out = Path(args[args.index('--out') + 1])
                out.write_text(json.dumps({'host': kwargs['env']['AZ_MYSQL_HOST'], 'port': 3306}))
            return ''

        with (patch.object(example, 'command', side_effect=fake_cli),
              patch.object(example, 'http', side_effect=[(202, b''), (200, b'{"properties":{"state":"Ready"}}')]) as api):
            result = self.run.provision_azure(self.directory / 'ca.pem', '192.0.2.80',
                                              [('198.51.100.1', '198.51.100.2')])
        self.assertEqual(result['host'], self.name + '.mysql.database.azure.com')
        payload = api.call_args_list[0].kwargs['body']['properties']
        self.assertEqual(payload['network']['publicNetworkAccess'], 'Enabled')
        self.assertEqual(api.call_args_list[0].kwargs['headers'], {'Authorization': 'Bearer test-arm-token'})
        self.assertEqual(commands[-1][1]['env']['AZ_MYSQL_ADMIN_PASSWORD'], payload['administratorLoginPassword'])
        self.assertNotIn(payload['administratorLoginPassword'], str(commands[-1][0]))
        self.assertEqual([(r['startIpAddress'], r['endIpAddress']) for r in applied],
                         [('192.0.2.80', '192.0.2.80'), ('198.51.100.1', '198.51.100.2')])

    def test_azure_firewall_requires_readback_before_continuing(self):
        with patch.object(self.run, 'az', side_effect=['', 'Succeeded', '[]']):
            with self.assertRaisesRegex(RuntimeError, 'firewall readback'):
                self.run.provision_firewall('192.0.2.80', [('198.51.100.1', '198.51.100.2')])

    def test_azure_firewall_reports_failed_deployment(self):
        with patch.object(self.run, 'az', side_effect=['', 'Failed']):
            with self.assertRaisesRegex(RuntimeError, 'state Failed'):
                self.run.provision_firewall('192.0.2.80', [('198.51.100.1', '198.51.100.2')])

    def test_reads_only_the_terraform_deployment_output(self):
        values = {'site_name': self.name, 'asset_id': 4, 'asset_zone_id': 6, 'media_id': 5}
        with patch.object(example, 'command', return_value=json.dumps(values)) as terraform:
            self.assertEqual(example.terraform_storage(self.directory), values)
        self.assertEqual(terraform.call_args.args[0][2:], ['output', '-json', 'deployment'])
        for invalid in ({**values, 'media_id': True}, {**values, 'asset_id': 5}, {**values, 'site_name': 'other'}):
            with (patch.object(example, 'command', return_value=json.dumps(invalid)),
                  self.assertRaisesRegex(ValueError, 'Terraform deployment output')):
                example.terraform_storage(self.directory)

    def test_reads_only_named_upstash_outputs_and_checks_the_redis_origin(self):
        values = {'UPSTASH_REDIS_REST_URL': 'https://test-cache.upstash.io',
                  'UPSTASH_REDIS_REST_TOKEN': 'test-redis-key'}
        with patch.object(example, 'command', side_effect=[json.dumps(self.name), json.dumps(values)]) as terraform:
            self.assertEqual(example.terraform_upstash(self.directory), (self.name, values))
        self.assertEqual([call.args[0][2:] for call in terraform.call_args_list],
                         [['output', '-json', 'site_name'], ['output', '-json', 'redis_environment']])
        wrong_host = {**values, 'UPSTASH_REDIS_REST_URL': 'https://test-cache.upstash.io.example.org'}
        with (patch.object(example, 'command', side_effect=[json.dumps(self.name), json.dumps(wrong_host)]),
              self.assertRaisesRegex(ValueError, 'Invalid Upstash Terraform outputs')):
            example.terraform_upstash(self.directory)

    def test_terraform_storage_is_verified_and_retained(self):
        run = example.Deployment(self.directory, 'key', {
            'name': self.name, 'backend': 'mysql', 'database_owner': 'external',
            'storage_owner': 'terraform', 'asset_id': 4, 'asset_zone_id': 6, 'media_id': 5,
        })
        asset = {'Id': 4, 'Name': self.name + '-assets', 'StorageHostname': 'ny.storage.bunnycdn.com'}
        media = {'Id': 5, 'Name': self.name + '-media', 'StorageHostname': 'ny.storage.bunnycdn.com',
                 'PullZones': [], 'Password': 'test-zone-key'}
        zone = {'Id': 6, 'Name': asset['Name'], 'StorageZoneId': 4,
                'CacheControlMaxAgeOverride': 3600, 'CacheErrorResponses': False}
        script = {'id': 3, 'hostname': 'https://site.bunny.run'}
        with (patch.object(run, 'bunny', return_value=script) as cli,
              patch.object(run, 'find', return_value=None),
              patch.object(run, 'bunny_api', side_effect=[(200, asset), (200, media), (200, zone), (200, media)]),
              patch.object(run, 'script_zone', return_value={'Id': 7, 'Name': 'test-edge'}),
              patch.object(run, 'configure_asset_cache') as asset_cache,
              patch.object(run, 'configure_wordpress_cache'),
              patch.object(run, 'configure_wordpress_security')):
            _, found, media_cfg = run.provision_bunny()
        self.assertEqual(found['PullZone']['id'], 6)
        self.assertEqual(media_cfg['accessKey'], 'test-zone-key')
        self.assertEqual(cli.call_count, 1)
        asset_cache.assert_not_called()
        with (patch.object(run, 'terraform_zones', return_value=(asset, media)),
              patch.object(run, 'find', return_value=script),
              patch.object(run, 'bunny') as create,
              self.assertRaisesRegex(RuntimeError, 'already uses')):
            run.provision_bunny()
        create.assert_not_called()

        with (patch.object(run, 'remove_bunny') as delete, patch.object(run, 'owned_bunny', return_value=script)):
            run.down_bunny()
        self.assertEqual([call.args[:2] for call in delete.call_args_list], [('pullzone', 7), ('compute/script', 3)])

        with (patch.object(run, 'bunny_api', side_effect=[(200, asset), (200, media), (200, {**zone, 'StorageZoneId': 5})]),
              self.assertRaisesRegex(RuntimeError, 'do not match Terraform')):
            run.terraform_zones()

    def test_bunny_provisions_public_assets_and_private_media_and_persists_ids(self):
        answers = [
            {'id': 3, 'hostname': 'https://test.bunny.run'},
            {'Id': 4, 'PullZone': {'id': 6, 'url': 'https://test-assets.b-cdn.net'}},
            {'Id': 5, 'StorageHostname': 'ny.storage.bunnycdn.com', 'Name': self.name + '-media'},
        ]
        api = [(200, {'Name': self.name + '-media', 'PullZones': [], 'Password': 'test-zone-key'})]
        with (patch.object(self.run, 'bunny', side_effect=answers) as cli,
              patch.object(self.run, 'configure_wordpress_cache') as cache,
              patch.object(self.run, 'configure_asset_cache') as asset_cache,
              patch.object(self.run, 'configure_wordpress_security') as security,
              patch.object(self.run, 'bunny_api', side_effect=api),
              patch.object(self.run, 'script_zone', return_value={'Id': 7, 'Name': 'test-edge'})):
            _, _, media = self.run.provision_bunny()
        cache.assert_called_once_with(7)
        asset_cache.assert_called_once_with(6)
        security.assert_called_once_with(7)
        self.assertIn('--pull-zone', cli.call_args_list[1].args)
        self.assertIn('--no-pull-zone', cli.call_args_list[2].args)
        self.assertEqual(media['accessKey'], 'test-zone-key')
        self.assertEqual(self.run.state['asset_zone_id'], 6)
        self.assertNotIn('test-zone-key', (self.directory / 'run.json').read_text())
        self.assertEqual((self.directory / 'run.json').stat().st_mode & 0o777, 0o600)

    def test_wordpress_cache_setup_is_confined_to_the_script_zone(self):
        settings = {'CacheControlMaxAgeOverride': 0, 'CacheControlPublicMaxAgeOverride': -1,
                    'CacheErrorResponses': False, 'DisableCookies': False}
        rules = []

        def zone_api(method, path, **kwargs):
            self.assertIn(path, ('/pullzone/7', '/pullzone/7/edgerules/addOrUpdate'))
            if method == 'GET':
                return 200, {**settings, 'EdgeRules': rules.copy()}
            if path.endswith('addOrUpdate'):
                rules.append(kwargs['body'])
            else:
                self.assertEqual(kwargs['body'], settings)
            return 200, None

        with patch.object(self.run, 'bunny_api', side_effect=zone_api):
            self.run.configure_wordpress_cache(7)
        self.assertEqual([rule['ActionType'] for rule in rules], [5, 26])
        self.assertEqual(rules[0]['ActionParameter1'], 'Cache-Control')
        self.assertEqual(rules[0]['ActionParameter2'], '%{ResponseHeaders.X-Pagefeather-Cache-Control}')
        self.assertEqual(rules[1]['Triggers'][0]['PatternMatches'], ['(absent)'])

    def test_wordpress_cache_setup_requires_rule_readback(self):
        settings = {'CacheControlMaxAgeOverride': 0, 'CacheControlPublicMaxAgeOverride': -1,
                    'CacheErrorResponses': False, 'DisableCookies': False, 'EdgeRules': []}
        with patch.object(self.run, 'bunny_api', return_value=(200, settings)):
            with self.assertRaisesRegex(RuntimeError, 'Edge Rule'):
                self.run.configure_wordpress_cache(7)

    def test_asset_cache_is_applied_and_verified_on_the_asset_zone(self):
        settings = {'CacheControlMaxAgeOverride': 3600, 'CacheErrorResponses': False}
        with patch.object(self.run, 'bunny_api', return_value=(200, settings)) as api:
            self.run.configure_asset_cache(6)
        api.assert_any_call('POST', '/pullzone/6', body=settings)
        api.assert_any_call('GET', '/pullzone/6')
        with patch.object(self.run, 'bunny_api', return_value=(200, {})), self.assertRaisesRegex(
                RuntimeError, 'asset Pull Zone'):
            self.run.configure_asset_cache(6)

    def test_shield_is_basic_with_managed_rules_and_post_login_limit(self):
        zone = {'shieldZoneId': 11, 'pullZoneId': 7, 'planType': 0, 'wafEnabled': True,
                'wafExecutionMode': 1, 'learningMode': False, 'wafRequestHeaderLoggingEnabled': False,
                'requestBodyLoggingEnabled': False, 'wafRequestBodyLimitAction': 2,
                'wafResponseBodyLimitAction': 2}
        rate_limits = []
        calls = []
        zone_created = False

        def api(method, path, **kwargs):
            nonlocal zone_created
            calls.append((method, path))
            if path == '/shield/shield-zone/get-by-pullzone/7':
                if zone_created:
                    return 200, {'data': zone}
                return 202, {'error': {'errorKey': 'not_found_or_unauthorised_access.shieldzone'}}
            if path == '/shield/shield-zone' and method == 'POST':
                self.assertEqual(kwargs['body']['pullZoneId'], 7)
                self.assertEqual(kwargs['body']['shieldZone']['planType'], 0)
                zone_created = True
                return 200, {}
            if path == '/shield/rate-limits/11':
                return 200, {'data': rate_limits}
            self.assertEqual((method, path), ('POST', '/shield/rate-limit'))
            body = kwargs['body']
            self.assertEqual(body['shieldZoneId'], 11)
            rule = body['ruleConfiguration']
            self.assertEqual(rule['counterKeyType'], 0)
            self.assertEqual(rule['requestCount'], 5)
            self.assertEqual(rule['chainedRuleConditions'][0]['value'], 'POST')
            rate_limits.append({**body, 'id': 13})
            return 200, rate_limits[0]

        with patch.object(self.run, 'bunny_api', side_effect=api):
            self.run.configure_shield(7)
            self.run.configure_shield(7)
        self.assertEqual(calls.count(('POST', '/shield/shield-zone')), 1)
        self.assertEqual(calls.count(('POST', '/shield/rate-limit')), 1)

    def test_old_sqlite_refused_before_run_creation(self):
        key = self.directory / 'key'
        example.private_write(key, 'fixture-key')
        for name in ('php.wasm', 'site.zip'):
            (self.directory / name).write_bytes(b'fixture')
        run = self.directory / 'fresh'
        argv = ['deploy-example.py', 'up', str(run), '--assets', str(self.directory), '--sqlite',
                '--bunny-key-file', str(key)]
        with (patch.object(sys, 'argv', argv), patch('sqlite3.sqlite_version_info', (3, 34, 1)),
              patch.object(example.shutil, 'which', return_value='fixture'),
              patch.object(example, 'http') as http, patch.object(example.Deployment, 'up') as up,
              patch('sys.stderr', io.StringIO()) as err):
            self.assertNotEqual(example.main(), 0)
        self.assertIn('SQLite 3.37.0', err.getvalue())
        self.assertFalse(run.exists())
        http.assert_not_called()
        up.assert_not_called()

    def test_qstash_region_checked_before_run_creation(self):
        key, token = self.directory / 'key', self.directory / 'token'
        example.private_write(key, 'fixture-key')
        example.private_write(token, 'fixture-token')
        for name in ('php.wasm', 'site.zip'):
            (self.directory / name).write_bytes(b'fixture')
        run = self.directory / 'fresh'
        argv = ['deploy-example.py', 'up', str(run), '--assets', str(self.directory), '--sqlite',
                '--bunny-key-file', str(key), '--qstash-token-file', str(token), '--qstash-region', 'eu-central-1']
        base = 'https://qstash-eu-central-1.upstash.io/v2/'
        headers = {'Authorization': 'Bearer fixture-token'}
        schedules = (200, b'[]')
        keys = (200, b'{"current":"first","next":"second"}')
        for responses in ([RuntimeError('HTTP 404 fixture-token')], [OSError('fixture-token')],
                          [schedules, RuntimeError('HTTP 403')], [schedules, (200, b'{}')], [schedules, keys]):
            with (self.subTest(responses=len(responses)), patch.object(sys, 'argv', argv),
                  patch("sqlite3.sqlite_version_info", (3, 37, 0)),
                  patch.object(example.shutil, 'which', return_value='fixture'),
                  patch.object(example, 'http', side_effect=responses) as read,
                  patch.object(example.Deployment, 'up') as up, patch('sys.stderr', io.StringIO()) as err):
                code = example.main()
                self.assertNotIn('fixture-token', err.getvalue())
                if responses[-1] == keys:
                    self.assertEqual(code, 0)
                    up.assert_called_once()
                    self.assertEqual(up.call_args.args[0].qstash_keys['current'], 'first')
                    self.assertNotIn('first', (run / 'run.json').read_text())
                else:
                    self.assertEqual(code, 2)
                    self.assertIn('eu-central-1', err.getvalue())
                    up.assert_not_called()
                    self.assertFalse(run.exists())
                self.assertEqual(read.call_count, len(responses))
                for call, endpoint in zip(read.call_args_list, ['schedules', 'keys']):
                    self.assertEqual(call.args, ('GET', base + endpoint))
                    self.assertEqual(call.kwargs, {'headers': headers})

        ledger = (run / 'run.json').read_bytes()
        with (patch.object(sys, 'argv', argv), patch.object(example.shutil, 'which', return_value='fixture'),
              patch.object(example, 'http', side_effect=RuntimeError('denied')) as read,
              patch.object(example.Deployment, 'up') as up, patch('sys.stderr', io.StringIO()) as err):
            self.assertEqual(example.main(), 2)
            self.assertIn('does not exist', err.getvalue())
            read.assert_not_called()
            with patch.object(sys, 'argv', [*argv, '--resume']):
                self.assertEqual(example.main(), 2)
            read.assert_called_once_with('GET', base + 'schedules', headers=headers)
            up.assert_not_called()
            self.assertEqual((run / 'run.json').read_bytes(), ledger)

    def test_up_packages_fixture_secrets_and_publishes_after_install(self):
        for name in ('php.wasm', 'site.zip', 'ca.pem'):
            (self.directory / name).write_bytes(b'fixture')
        run_dir = self.directory / 'run'
        run_dir.mkdir()
        self.run.directory = run_dir
        args = SimpleNamespace(assets=self.directory, azure_ca=self.directory / 'ca.pem',
                               workstation_ip='192.0.2.8', font=None, public_assets=None, wordpress_only=False,
                               smtp_plugin_relay='smtp.example.com:587', mail_allowed_to='tester@example.com',
                               redis={'UPSTASH_REDIS_REST_URL': 'https://test-cache.upstash.io',
                                      'UPSTASH_REDIS_REST_TOKEN': 'test-redis-key'},
                               qstash_token='test-qstash-token', qstash_region='eu-central-1',
                               qstash_external_schedules=True, snapshot=False)
        credentials = {'host': 'db.mysql.database.azure.com', 'port': 3306, 'user': 'pfwp',
                       'database': 'wordpress', 'password': 'test-only-password'}
        script = {'id': 7, 'hostname': 'https://test.bunny.run'}
        asset = {'Id': 2, 'PullZone': {'url': 'https://assets.b-cdn.net'}}
        media = {'endpoint': 'https://ny.storage.bunnycdn.com/test-media/', 'accessKey': 'test-media-key'}
        steps = []
        def http(_method, url, **_kwargs):
            if url == 'https://qstash-eu-central-1.upstash.io/v2/schedules':
                return 200, b'[]'
            if url == 'https://qstash-eu-central-1.upstash.io/v2/keys':
                return 200, b'{"current":"current-test-key","next":"next-test-key"}'
            return 200, b'Pagefeather Bunny research'

        with (patch.object(self.run, 'provision_azure', return_value=credentials),
              patch.object(self.run, 'provision_bunny', return_value=(script, asset, media)),
              patch.object(self.run, 'bunny', side_effect=lambda *args: steps.append(args)),
              patch.object(example, 'command', side_effect=lambda args, label, **kw: steps.append((label, args))),
              patch.object(example, 'http', side_effect=http),
              patch.object(self.run, 'jobs') as jobs):
            example.qstash_preflight(args)
            self.run.up(args, [])
        jobs.assert_not_called()
        self.assertEqual(steps[-3][0], 'Prepare WordPress and WooCommerce')
        self.assertEqual(steps[-2][:3], ('scripts', 'env', 'push'))
        self.assertEqual(steps[-1][:2], ('scripts', 'deploy'))
        self.assertNotIn(credentials['password'], repr(steps))
        self.assertNotIn(media['accessKey'], repr(steps))
        self.assertNotIn('test-redis-key', repr(steps))
        self.assertNotIn('test-qstash-token', repr(steps))
        self.assertIn('UPSTASH_REDIS_REST_TOKEN', steps[-2][-1].split(','))
        self.assertIn(credentials['password'], (run_dir / 'site.env').read_text())
        env = dict(line.split('=', 1) for line in (run_dir / 'site.env').read_text().splitlines())
        self.assertEqual(env['SMTP_PLUGIN_RELAY'], 'smtp.example.com:587')
        self.assertEqual(env['MAIL_ALLOWED_TO'], 'tester@example.com')
        self.assertRegex(env['BUNNY_CACHE_NAMESPACE'], '^' + self.name + ':[0-9a-f]{32}$')
        self.assertEqual(self.run.state['cache_namespace'], env['BUNNY_CACHE_NAMESPACE'])
        self.assertEqual(env['UPSTASH_REDIS_REST_TOKEN'], 'test-redis-key')
        self.assertEqual(env['QSTASH_CURRENT_SIGNING_KEY'], 'current-test-key')
        self.assertEqual(env['QSTASH_REGION'], 'eu-central-1')
        self.assertNotIn('BUNNY_RESEND_TOKEN', env)
        self.assertEqual((run_dir / 'site.env').stat().st_mode & 0o777, 0o600)
        self.assertTrue(self.run.state['published'])

    def test_up_installs_on_external_mysql_using_only_a_site_secret(self):
        for name in ('php.wasm', 'site.zip'):
            (self.directory / name).touch()
        ca = self.directory / 'ca.pem'
        ca.write_text('-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n')
        directory = self.directory / 'run'
        directory.mkdir()
        run = example.Deployment(directory, 'test-key', {
            'name': self.name, 'backend': 'mysql', 'database_owner': 'external',
        })
        credentials = {'host': 'db.example.test', 'port': 3307, 'user': 'pfwp',
                       'database': 'wordpress', 'password': 'fixture # password\n'}
        args = SimpleNamespace(assets=self.directory, external_mysql=credentials, mysql_ca=ca,
                               font=None, public_assets=None, wordpress_only=True,
                               optimizer={'BUNNY_OPTIMIZER_TOKEN': 'test-only-signing-token',
                                          'BUNNY_OPTIMIZER_STORAGE_KEY': 'test-only-storage-secret'})
        script = {'id': 7, 'hostname': 'https://test.bunny.run'}
        asset = {'Id': 2, 'PullZone': {'url': 'https://assets.b-cdn.net'}}
        media = {'endpoint': 'https://ny.storage.bunnycdn.com/test-media/', 'accessKey': 'test-media-key'}
        steps = []
        with (patch.object(run, 'provision_azure') as azure, patch.object(run, 'provision_sqlite') as sqlite,
              patch.object(run, 'provision_bunny', return_value=(script, asset, media)),
              patch.object(run, 'bunny', side_effect=lambda *args: steps.append(args)),
              patch.object(example, 'check_external_mysql', side_effect=lambda *args: steps.append(('preflight',))),
              patch.object(example, 'command', side_effect=lambda args, label, **kw: steps.append((label, *args))),
              patch.object(example, 'http', return_value=(200, b'Pagefeather Bunny research'))):
            run.up(args, [])
        azure.assert_not_called()
        sqlite.assert_not_called()
        self.assertEqual(steps[-4], ('preflight',))
        self.assertEqual(steps[-3][0], 'Prepare WordPress')
        self.assertIn('--allow-net=db.example.test:3307', steps[-3])
        self.assertEqual(steps[-2][:3], ('scripts', 'env', 'push'))
        secret_names = steps[-2][-1].split(',')
        self.assertIn('BUNNY_MYSQL_PASSWORD_B64', secret_names)
        self.assertIn('BUNNY_OPTIMIZER_TOKEN', secret_names)
        self.assertIn('BUNNY_OPTIMIZER_STORAGE_KEY', secret_names)
        self.assertNotIn('test-only-signing-token', repr(steps))
        env = dict(line.split('=', 1) for line in (directory / 'site.env').read_text().splitlines())
        self.assertNotIn('BUNNY_MYSQL_PASSWORD', env)
        self.assertEqual(base64.b64decode(env['BUNNY_MYSQL_PASSWORD_B64']).decode(), credentials['password'])

    def test_teardown_records_script_pull_zone_and_removes_azure_after_bunny_error(self):
        self.run.state.update(script_id=3, asset_id=4, asset_zone_id=6, media_id=5)
        with (patch.object(self.run, 'script_zone', return_value={'Id': 7, 'Name': 'test-edge'}),
              patch.object(self.run, 'owned_bunny', return_value={'Name': self.name}),
              patch.object(self.run, 'remove_bunny', side_effect=RuntimeError('Bunny error')) as remove,
              patch.object(self.run, 'down_azure') as azure):
            with self.assertRaisesRegex(RuntimeError, 'Teardown incomplete'):
                self.run.down()
        remove.assert_called_once_with('pullzone', 7, 'test-edge', edge_script_id=3)
        azure.assert_called_once()
        self.assertEqual(json.loads((self.directory / 'run.json').read_text())['script_zone_id'], 7)
        self.assertFalse(self.run.state.get('removed'))

    # pagefeather#3207: the exit codes of `down`, through main(): 0 done, 1 failed, 2 refused before any write, 3 partly done.
    def main_code(self, *argv):
        key = self.directory / 'bunny.key'
        example.private_write(key, 'test-account-key')
        self.run.save()
        err = io.StringIO()
        with (patch.object(sys, 'argv', ['deploy-example.py', 'down', str(self.directory), '--bunny-key-file', str(key), *argv]),
              patch('sys.stderr', err)):
            return example.main(), err.getvalue()

    def test_a_partial_teardown_exits_3(self):
        self.run.state.update(script_id=3, asset_id=4, asset_zone_id=6, media_id=5)
        with (patch.object(example.Deployment, 'script_zone', return_value={'Id': 7, 'Name': 'test-edge'}),
              patch.object(example.Deployment, 'owned_bunny', return_value={'Name': self.name}),
              patch.object(example.Deployment, 'remove_bunny', side_effect=RuntimeError('Bunny error')),
              patch.object(example.Deployment, 'down_azure')):
            code, err = self.main_code()
        self.assertEqual(code, 3)
        self.assertIn('Teardown incomplete', err)

    def test_a_teardown_that_needs_the_qstash_token_is_refused_with_exit_2(self):
        self.run.state.update(jobs={'region': 'us-east-1'})
        with patch.object(example.Deployment, 'down_bunny') as bunny:
            code, err = self.main_code()
        self.assertEqual(code, 2)
        self.assertIn('Supply the QStash token', err)
        bunny.assert_not_called()

    def test_a_failure_that_is_not_a_partial_teardown_stays_exit_1(self):
        with patch.object(example.Deployment, 'down', side_effect=OSError('disk')):
            code, err = self.main_code()
        self.assertEqual(code, 1)

    def test_a_teardown_that_finishes_exits_0(self):
        with (patch.object(example.Deployment, 'down_bunny'), patch.object(example.Deployment, 'down_sqlite'),
              patch.object(example.Deployment, 'down_azure')):
            code, err = self.main_code('--keep-data')
        self.assertEqual(code, 0)

    def test_a_bad_run_directory_or_credential_is_refused_with_exit_2(self):
        key = self.directory / 'bunny.key'
        example.private_write(key, 'two words')
        with (patch.object(sys, 'argv', ['deploy-example.py', 'down', str(self.directory), '--bunny-key-file', str(key)]),
              patch('sys.stderr', io.StringIO())):
            self.assertEqual(example.main(), 2)

    # pagefeather#3207: `up` that stops after it made something is PARTLY done (exit 3); one that made nothing is a plain failure.
    def test_an_up_that_stops_after_it_made_resources_exits_3(self):
        self.run.save(script_id=3, asset_id=4)
        self.assertEqual(example.failure_code(RuntimeError('Bunny error'), 'up', self.directory), 3)

    def test_an_up_that_stops_before_it_made_anything_exits_1(self):
        self.run.save(install_intent='x')
        self.assertEqual(example.failure_code(RuntimeError('Bunny error'), 'up', self.directory), 1)
        self.assertEqual(example.failure_code(RuntimeError('x'), 'up', self.directory / 'missing'), 1)

    def test_a_refused_up_stays_exit_2_even_with_a_ledger(self):
        self.run.save(script_id=3)
        self.assertEqual(example.failure_code(example.Refused('no'), 'up', self.directory), 2)

    # pagefeather#3307: an error of a kind the installer did not list (a KeyError from a changed API answer) still leaves exit 3 when resources exist.
    def test_an_unexpected_error_after_resources_exist_exits_3_through_main(self):
        key = self.directory / 'bunny.key'
        example.private_write(key, 'test-account-key')
        self.run.save(script_id=3, install_intent='x')
        assets = self.directory / 'assets'
        assets.mkdir()
        for name in ('php.wasm', 'site.zip'):
            (assets / name).write_bytes(b'x')
        err = io.StringIO()
        with (patch.object(sys, 'argv', ['deploy-example.py', 'up', str(self.directory), '--bunny-key-file', str(key), '--sqlite', '--resume', '--assets', str(assets)]),
              patch.object(example.shutil, 'which', return_value='/usr/bin/stub'),
              patch.object(example, 'install_intent', return_value='x'),
              patch.object(example.Deployment, 'up', side_effect=KeyError('Id')),
              patch('sys.stderr', err)):
            code = example.main()
        self.assertEqual(code, 3, err.getvalue())
        self.assertIn('up stopped', err.getvalue())

    def test_a_failed_check_with_a_ledger_is_not_a_partial_install(self):
        self.run.save(script_id=3)
        self.assertEqual(example.failure_code(RuntimeError('check'), 'check', self.directory), 1)

    def test_teardown_refuses_unowned_resources(self):
        with patch.object(self.run, 'bunny_api', return_value=(200, {'Name': 'different'})) as api:
            with self.assertRaisesRegex(RuntimeError, 'unexpected name'):
                self.run.remove_bunny('storagezone', 8, self.name + '-media')
        api.assert_called_once_with('GET', '/storagezone/8', statuses=(200, 404, 410))
        with patch.object(self.run, 'az', side_effect=['true', 'different']) as az:
            with self.assertRaisesRegex(RuntimeError, 'ownership tag'):
                self.run.down_azure()
        self.assertEqual(az.call_count, 2)

    def test_teardown_rejects_a_recorded_pull_zone_for_another_script(self):
        self.run.state.update(script_id=3, script_zone_id=7, script_zone_name='test-edge')
        with patch.object(self.run, 'bunny_api', side_effect=[
            (200, {'Name': self.name}),
            (200, {'Name': 'test-edge', 'EdgeScriptId': 4}),
        ]) as api:
            with self.assertRaisesRegex(RuntimeError, 'different Edge Script'):
                self.run.down_bunny()
        self.assertEqual([call.args for call in api.call_args_list],
                         [('GET', '/compute/script/3'), ('GET', '/pullzone/7')])

    def test_conformance_prepare_failure_removes_the_private_environment_file(self):
        spec = importlib.util.spec_from_file_location('wp_conformance', Path(__file__).with_name('wp-conformance.py'))
        conformance = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(conformance)
        probe = self.directory / 'probe'
        password = self.directory / 'password'
        run = self.directory / 'results'
        probe.write_text('a' * 64)
        password.write_text('synthetic-password')
        (self.directory / f'wp-{conformance.PIN}/node_modules/playwright-core').mkdir(parents=True)
        args = ['wp-conformance.py', 'https://test.bunny.run', '--probe-token-file', str(probe),
                '--password-file', str(password), '--work-dir', str(self.directory), '--run-dir', str(run)]

        def stop_after_write(_args):
            (run / 'env').write_text(password.read_text())
            raise conformance.runner.Stop('test setup failure')

        with (patch.object(sys, 'argv', args), patch.dict(os.environ),
              patch.object(conformance.subprocess, 'run', return_value=CompletedProcess([], 0, conformance.PIN)),
              patch.object(conformance, 'seed_wordpress'),
              patch.object(conformance.runner, 'cmd_prepare', side_effect=stop_after_write)):
            self.assertEqual(conformance.main(), 3)
            self.assertNotIn('WP_PASSWORD', os.environ)
        self.assertFalse((run / 'env').exists())

    def test_removes_login_limit_and_disables_detached_shield(self):
        self.run.state['shield_zone_id'] = 11
        zone = {'pullZoneId': 7, 'shieldZoneId': 11, 'planType': 0, 'wafEnabled': True}
        rule = {'id': 13, 'shieldZoneId': 11, 'ruleName': 'Pagefeather WordPress login submissions'}
        with patch.object(self.run, 'bunny_api', side_effect=[
            (200, {'data': zone}), (200, {'data': [rule]}), (200, None), (200, None),
            (200, {'data': {**zone, 'wafEnabled': False}}), (200, {'data': []}),
        ]) as api:
            self.run.down_shield(7)
        api.assert_any_call('DELETE', '/shield/rate-limit/13', statuses=(200, 202, 204, 404))
        api.assert_any_call('PATCH', '/shield/shield-zone',
                            body={'shieldZoneId': 11, 'shieldZone': {'wafEnabled': False}}, statuses=(200, 202))

    def test_successful_teardown_uses_recorded_ids_and_removes_credentials(self):
        self.run.state.update(script_id=3, script_zone_id=7, script_zone_name='test-edge',
                              asset_id=4, asset_zone_id=6, media_id=5, shield_zone_id=11)
        (self.directory / 'site.env').write_text('test secret')
        with (patch.object(self.run, 'owned_bunny', return_value={'Name': self.name}),
              patch.object(self.run, 'remove_bunny') as remove,
              patch.object(self.run, 'bunny_api', return_value=(202, {})) as api,
              patch.object(self.run, 'down_azure') as azure):
            self.run.down()
        self.assertEqual([call.args[1] for call in remove.call_args_list], [7, 3, 6, 4, 5])
        api.assert_called_once_with('GET', '/shield/shield-zone/get-by-pullzone/7', statuses=(200, 202, 404))
        azure.assert_called_once()
        self.assertFalse((self.directory / 'site.env').exists())
        self.assertTrue(self.run.state['removed'])


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main()
