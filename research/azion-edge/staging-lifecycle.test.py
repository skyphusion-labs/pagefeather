"""Exercise release recovery with no Cloudflare or Azion requests."""

from contextlib import closing, redirect_stdout
from email.message import Message
from io import StringIO
import json
import sqlite3
from pathlib import Path
from types import SimpleNamespace
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from probe import Lifecycle
from staging import Staging


class ReleaseRecovery(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        (self.path / "site.json").write_text(json.dumps({
            "name": "pf-azion-test", "backend": "sqlite", "account_id": "a" * 32,
            "workers_subdomain": "example", "woocommerce": True,
        }))
        self.site = Staging(self.path)
        self.old = {"release": "R1", "revision": "1" * 16}
        self.new = {"release": "R2", "revision": "2" * 16}
        self.site.save(**self.old, domain="fixture.azion.run")
        self.site.wait_ready = Mock()
        self.site.check_origin = Mock()
        self.control = Mock()
        self.control.active_release_id.return_value = self.old["release"]

    def test_cron_runner_limits_batches_and_keeps_the_bunny_default(self):
        source = (Path(__file__).resolve().parents[1] / "bunny-edge" / "cron-run.php").read_text()
        program = source.replace("require '/wordpress/wp-load.php';", "", 1).removeprefix("<?php")
        fixture = r'''<?php
function post_message_to_js( $data ) {}
function wp_json_encode( $data ) { return json_encode( $data ); }
function wp_get_ready_cron_jobs() {
    $hooks = array( 'action_scheduler_run_queue' => array( array( 'args' => array() ) ) );
    foreach ( range( 1, 6 ) as $event ) {
        $hooks["fixture_$event"] = array( array( 'args' => array( $event ) ) );
    }
    return array( 1 => $hooks );
}
function wp_unschedule_event( ...$event ) { return true; }
function do_action_ref_array( $hook, $args ) { echo "$hook\n"; }
'''
        for mode, expected in (("", 1), ("define( 'PAGEFEATHER_CRON_MAX_EVENTS', 4 );", 4)):
            with self.subTest(expected=expected):
                result = subprocess.run(["php"], input=fixture + mode + program, text=True,
                                        check=True, capture_output=True)
                self.assertEqual(result.stdout.splitlines()[:expected], [f"fixture_{i}" for i in range(1, expected + 1)])
                self.assertIn(f"PAGEFEATHER_CRON:{expected}:0", result.stdout)
                self.assertNotIn(f"fixture_{expected + 1}", result.stdout)

    def test_restore_prepares_a_fresh_database_and_preserves_the_source(self):
        self.site.state = {}
        self.site.state_file.unlink()
        snapshot = self.path / "original.sqlite"
        with closing(sqlite3.connect(snapshot)) as db, db:
            db.execute("CREATE TABLE wp_users (user_login)")
            db.execute("INSERT INTO wp_users VALUES ('stageadmin')")
            db.execute("CREATE TABLE wp_options (option_name, option_value)")
            db.execute("INSERT INTO wp_options VALUES ('active_plugins', ?)", ('a:1:{i:0;s:27:"woocommerce/woocommerce.php";}',))
        login = self.path / "original.json"
        login.write_text(json.dumps({"url": "https://source.invalid", "password": "fixture-password"}))
        login.chmod(0o600)
        args = SimpleNamespace(snapshot=snapshot, login_file=login, mysql_config=None)
        with patch.object(self.site, "build_bundle", return_value=b"bundle"), patch.object(self.site, "cloudflare") as remote:
            self.site.setup(args)
        remote.assert_not_called()
        self.assertEqual((self.path / "seed.sqlite").read_bytes(), snapshot.read_bytes())
        self.assertEqual(json.loads((self.path / "seed-config.json").read_text()),
                         {"url": self.site.gateway, "password": "fixture-password"})
        self.assertEqual((self.path / "bundle/site.mjs").read_bytes(), b"bundle")
        self.assertEqual((self.path / "seed.sqlite").stat().st_mode & 0o777, 0o600)

    def test_restore_requires_real_wordpress_tables(self):
        self.site.state = {}
        self.site.state_file.unlink()
        login = self.path / "original.json"
        login.write_text('{"password": "fixture-password"}')
        login.chmod(0o600)
        for view in ("wp_users", "wp_options"):
            with self.subTest(view=view):
                snapshot = self.path / (view + ".sqlite")
                with closing(sqlite3.connect(snapshot)) as db, db:
                    if view == "wp_users":
                        db.execute("CREATE VIEW wp_users AS SELECT 'stageadmin' AS user_login")
                        db.execute("CREATE TABLE wp_options (option_name, option_value)")
                        db.execute("INSERT INTO wp_options VALUES ('active_plugins', 'woocommerce/woocommerce.php')")
                    else:
                        db.execute("CREATE TABLE wp_users (user_login)")
                        db.execute("INSERT INTO wp_users VALUES ('stageadmin')")
                        db.execute("CREATE VIEW wp_options AS WITH plugins(name, value) AS "
                                   "(VALUES ('active_plugins', 'woocommerce/woocommerce.php')) "
                                   "SELECT name AS option_name, value AS option_value FROM plugins")
                args = SimpleNamespace(snapshot=snapshot, login_file=login, mysql_config=None)
                with patch.object(self.site, "build_bundle") as build:
                    with self.assertRaisesRegex(ValueError, "must contain WordPress tables"):
                        self.site.setup(args)
                build.assert_not_called()
                self.assertFalse((self.path / "seed.sqlite").exists())

    def test_restore_refuses_a_real_table_that_exceeds_the_query_budget(self):
        # A view is refused by the table-type check before any query runs, so the budget needs a REAL table that is
        # expensive to read: wp_users has a generated column (SQLite 3.31+) of 100 nested calls, evaluated for each of
        # 20,000 rows by the staging login lookup. That is about 2,000,000 steps against a budget of 1,000,000.
        self.site.state = {}
        self.site.state_file.unlink()
        snapshot = self.path / "expensive.sqlite"
        expensive = "abs(" * 100 + "id" + ")" * 100
        with closing(sqlite3.connect(snapshot)) as db, db:
            db.execute(f"CREATE TABLE wp_users (id INTEGER PRIMARY KEY, user_login AS ({expensive}))")
            db.execute("CREATE TABLE wp_options (option_name, option_value)")
            db.execute("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) "
                       "INSERT INTO wp_users(id) SELECT i FROM n")
        login = self.path / "original.json"
        login.write_text('{"password": "fixture-password"}')
        login.chmod(0o600)
        args = SimpleNamespace(snapshot=snapshot, login_file=login, mysql_config=None)
        with patch.object(self.site, "build_bundle") as build:
            with self.assertRaisesRegex(ValueError, "exceeded the SQLite query budget"):
                self.site.setup(args)
        build.assert_not_called()
        self.assertFalse((self.path / "seed.sqlite").exists())

    def test_remove_without_a_deployment_reports_no_workload(self):
        with redirect_stdout(StringIO()) as output:
            self.site.remove(Path("fixture-token"))
        self.assertIn("No gateway or Azion workload was deployed", output.getvalue())

    def test_native_mysql_setup_reuses_the_schema_seed_installer(self):
        self.site.state_file.unlink()
        self.site.backend = "mysql"
        config = self.path / "mysql.json"
        config.write_text("{}")
        config.chmod(0o600)
        args = SimpleNamespace(snapshot=None, mysql_config=config, wordpress_archive=self.path / "wordpress.zip",
                               woocommerce_archive=self.path / "woo.zip")
        with patch.object(self.site, "build_bundle", return_value=b"bundle"), patch("staging.subprocess.run") as run:
            self.site.setup(args)
        command = run.call_args.args[0]
        self.assertEqual(Path(command[2]).name, "staging-seed.py")
        self.assertEqual(command[3:], [str(self.path.resolve()), str(args.wordpress_archive), "--woocommerce",
                                       str(args.woocommerce_archive), "--mysql", str(config)])
        self.assertFalse((self.path / "seed.sqlite").exists())
        self.assertEqual((self.path / "bundle/site.mjs").read_bytes(), b"bundle")

    def test_restore_refuses_live_sites_before_building(self):
        with patch.object(self.site, "build_bundle") as build:
            with self.assertRaisesRegex(RuntimeError, "fresh"):
                self.site.setup(SimpleNamespace())
        build.assert_not_called()

    def test_archive_backups_keep_distinct_revisions_and_refuse_to_replace_an_output(self):
        archive = self.path / "archive"
        archive.mkdir(mode=0o700)
        source = self.path / "source.sqlite"
        with closing(sqlite3.connect(source)) as db, db:
            db.execute("CREATE TABLE fixture (id)")
        image = source.read_bytes()
        self.site.save(snapshot_worker=self.site.name + "-db", snapshot_seeded=True)
        with patch("staging.request", side_effect=[
            (200, {"etag": "3"}, image),
            (200, {"etag": "4"}, image),
            (200, {"etag": "4"}, image),
        ]):
            self.site.backup_sqlite(None, archive)
            self.site.backup_sqlite(None, archive)
            with self.assertRaises(FileExistsError):
                self.site.backup_sqlite(source)
        copies = list(archive.glob("*.sqlite"))
        self.assertEqual(len(copies), 2)
        self.assertEqual({copy.name.rsplit("-", 1)[-1] for copy in copies}, {"r3.sqlite", "r4.sqlite"})
        self.assertTrue(all(copy.read_bytes() == image and copy.stat().st_mode & 0o777 == 0o600 for copy in copies))
        self.assertEqual(source.read_bytes(), image)

    def test_backup_history_requires_a_recent_valid_site_snapshot(self):
        archive = self.path / "archive"
        archive.mkdir(mode=0o700)
        backup = archive / f"{self.site.name}-19700101T001640.000000Z-r3.sqlite"
        other = archive / "unrelated-site-20261217T000000.000000Z-r3.sqlite"
        backup.write_bytes(b"invalid")
        with patch("staging.time.time", return_value=1100):
            with self.assertRaisesRegex(RuntimeError, "integrity"):
                self.site.verify_backup_age(archive, 1)
        backup.unlink()
        with closing(sqlite3.connect(other)) as db, db:
            db.execute("CREATE TABLE fixture (id)")
        with self.assertRaisesRegex(RuntimeError, "No backup"):
            self.site.verify_backup_age(archive, 1)
        other.rename(backup)
        with patch("staging.time.time", return_value=5000):
            with self.assertRaisesRegex(RuntimeError, "older"):
                self.site.verify_backup_age(archive, 1)
        with patch("staging.time.time", return_value=1100):
            self.site.verify_backup_age(archive, 1)

    def test_add_refuses_an_unrecognized_bundle_before_provisioning(self):
        self.site.state.clear()
        bundle = self.path / "other.mjs"
        bundle.write_text("export default {}")
        with patch.object(self.site, "cloudflare") as remote:
            with self.assertRaisesRegex(ValueError, "trusted Azion staging build"):
                self.site.up(Path("fixture"), bundle=bundle)
        remote.assert_not_called()

    def test_create_recovers_owned_id_without_repeating_the_post(self):
        token = self.path / "probe.token"
        token.write_text("test")
        control = Lifecycle(token, self.path / "azion.json")
        name = control.state["name"]
        control.api = Mock(side_effect=[
            TimeoutError(),
            {"results": [{"name": name + "-other", "id": 7}, {"name": name, "id": 8}]},
            {"id": 8, "name": name},
        ])
        self.assertEqual(control.create("function", {"name": name})["id"], 8)
        self.assertEqual(json.loads(control.ledger.read_text())["ids"], {"function": 8})
        self.assertEqual(control.api.call_count, 3)
        self.assertIn("name=" + name, control.api.call_args_list[1].args[0])
        self.assertEqual(control.api.call_args.args[0], "/workspace/functions/8")

    def test_active_release_lookup_filters_out_inactive_release_pages(self):
        token = self.path / "probe.token"
        token.write_text("test")
        control = Lifecycle(token, self.path / "azion.json")
        control.state["ids"] = {"application": 1, "function": 2}
        control.api = Mock(return_value={"results": [{"id": "R2", "traffic_role": "ACTIVE", "resources": [
            {"resource_type": "application", "resource_id": 1, "version_id": "V1"},
            {"resource_type": "function", "resource_id": 2, "version_id": "V2"},
        ]}]})
        self.assertEqual(control.active_release("/deployments/3/releases")["id"], "R2")
        control.api.assert_called_once_with("/deployments/3/releases?traffic_role=active")

    def test_release_is_recorded_before_activation_and_verified_before_commit(self):
        self.site.begin_rollout(self.old, self.new, "update")
        def activate(release):
            self.assertEqual(json.loads(self.site.state_file.read_text())["pending_release"]["to"], self.new)
            self.assertEqual(self.site.state["release"], self.old["release"])
            self.assertEqual(release, self.new["release"])
        self.control.activate_owned_release.side_effect = activate
        self.site.finish_rollout(self.control)
        self.site.wait_ready.assert_called_once_with(revision=self.new["revision"])
        self.assertEqual(self.site.state["release"], self.new["release"])
        self.assertEqual(self.site.state["previous_release"], self.old)
        self.assertIsNone(self.site.state["pending_release"])

    def test_retry_reconciles_an_activation_with_a_lost_response(self):
        self.site.begin_rollout(self.old, self.new, "update")
        self.control.active_release_id.return_value = self.new["release"]
        self.site.finish_rollout(self.control)
        self.control.activate_owned_release.assert_not_called()
        self.assertEqual(self.site.state["revision"], self.new["revision"])

    def test_failed_readback_keeps_both_release_ids_for_recovery(self):
        self.site.begin_rollout(self.old, self.new, "update")
        self.site.wait_ready.side_effect = RuntimeError("no edge readback")
        with self.assertRaisesRegex(RuntimeError, "no edge readback"):
            self.site.finish_rollout(self.control)
        self.assertEqual(self.site.state["release"], self.old["release"])
        self.assertEqual(self.site.state["pending_release"]["to"], self.new)

    def test_refuses_to_replace_an_unrecorded_active_release(self):
        self.site.begin_rollout(self.old, self.new, "update")
        self.control.active_release_id.return_value = "other"
        with self.assertRaisesRegex(RuntimeError, "active release"):
            self.site.finish_rollout(self.control)
        self.control.activate_owned_release.assert_not_called()

    def test_only_the_new_schedule_gets_a_bootstrap_wait_budget(self):
        self.site.save(schedule_requested_at=1000)
        self.assertEqual(self.site.cron_wait_seconds(1100), 1040)
        self.assertEqual(self.site.cron_wait_seconds(2200), 360)
        self.site.save(last_verified_mail_digest="verified")
        self.assertEqual(self.site.cron_wait_seconds(1100), 360)

    def test_private_gateway_retries_an_edge_that_has_not_seen_the_worker(self):
        with patch("probe.time.sleep"), patch("staging.request", side_effect=[
            (404, {}, b""), (401, {}, b""),
        ]) as http:
            self.site.wait_private_gateway()
        self.assertEqual(http.call_count, 2)

    def test_private_gateway_refuses_an_unauthenticated_success(self):
        with patch("staging.request", return_value=(200, {}, b"")) as http:
            with self.assertRaisesRegex(RuntimeError, "unauthenticated"):
                self.site.wait_private_gateway()
        self.assertEqual(http.call_count, 1)

    def test_dashboard_retry_reuses_the_existing_session(self):
        form = Message()
        form["Set-Cookie"] = "wordpress_test_cookie=1; Path=/"
        login = Message()
        login["Set-Cookie"] = "wordpress_logged_in_fixture=2; Path=/"
        (self.path / "seed-config.json").write_text('{"password":"fixture-password"}')
        with patch.object(self.site, "wait_ready"), patch("probe.time.sleep"), patch("staging.request", side_effect=[
            (200, form, b'id="loginform"'),
            (302, login, b""),
            (503, {}, b""),
            (200, {}, b'id="wpadminbar"'),
        ]) as http:
            self.site.verify_admin()
        self.assertEqual(sum(call.kwargs.get("method") == "POST" for call in http.call_args_list), 1)
        self.assertEqual(http.call_args_list[-2].kwargs["headers"], http.call_args_list[-1].kwargs["headers"])

    def test_snapshot_seed_retries_until_the_new_worker_is_reachable(self):
        seed = b"fixture"
        (self.path / "seed.sqlite").write_bytes(seed)
        url = "https://snapshot.example.invalid"
        with patch("staging.request", side_effect=[
            (500, {}, b""),
            (404, {}, b""), (404, {}, b""),
            (404, {}, b""), (204, {}, b""),
            (200, {"etag": "1"}, seed),
        ]) as http, patch("probe.time.sleep"):
            self.site.prepare_snapshot(url)
        self.assertTrue(self.site.state["snapshot_seeded"])
        puts = [call for call in http.call_args_list if call.kwargs.get("method") == "PUT"]
        self.assertEqual(len(puts), 2)
        self.assertTrue(all(call.kwargs["headers"]["if-match"] == "0" for call in puts))

    def test_snapshot_seed_cannot_adopt_different_existing_bytes(self):
        (self.path / "seed.sqlite").write_bytes(b"fixture")
        with patch("staging.request", return_value=(200, {"etag": "1"}, b"other")) as http:
            with self.assertRaisesRegex(RuntimeError, "does not match"):
                self.site.prepare_snapshot("https://snapshot.example.invalid")
        self.assertFalse(self.site.state.get("snapshot_seeded"))
        self.assertEqual(http.call_count, 1)


    def test_remove_refuses_an_unowned_gateway_before_writing_state(self):
        (self.path / "azion.json").write_text("{}")
        domain = "owned.azion.run"
        self.site.save(domain=domain, gateway_worker=self.site.name)
        self.site.cf_path = Mock(return_value=(200, {"result": {"bindings": [{
            "name": "PF_ORIGIN", "type": "plain_text", "text": "https://someone-else.azion.run",
        }]}}))
        self.site.cloudflare = Mock()
        with patch("staging.Lifecycle") as lifecycle:
            lifecycle.return_value.owned_domain.return_value = domain
            with self.assertRaisesRegex(RuntimeError, "gateway binding"):
                self.site.remove(Path("fixture-token"))
            lifecycle.return_value.cleanup.assert_not_called()
        self.site.cloudflare.assert_not_called()
        self.assertFalse(self.site.state.get("removing"))

    def test_remove_checks_for_absence_and_keeps_data_workers(self):
        (self.path / "azion.json").write_text("{}")
        domain = "owned.azion.run"
        snapshot = self.site.name + "-db"
        self.site.save(domain=domain, gateway_worker=self.site.name, snapshot_worker=snapshot)
        self.site.cf_path = Mock(side_effect=[
            (200, {"result": {"bindings": [{
                "name": "PF_ORIGIN", "type": "plain_text", "text": "https://" + domain,
            }]}}),
            (404, {}),
        ])
        self.site.cloudflare = Mock(return_value=(204, {}))
        with patch("staging.Lifecycle") as lifecycle:
            lifecycle.return_value.owned_domain.return_value = domain
            self.site.remove(Path("fixture-token"))
            lifecycle.return_value.cleanup.assert_called_once()
        self.site.cloudflare.assert_called_once_with("/workers/scripts/" + self.site.name, method="DELETE")
        self.assertEqual(self.site.state["snapshot_worker"], snapshot)
        self.assertTrue(self.site.state["removed"])

    def test_namespace_envelope_and_page_counts(self):
        info = {"page": 1, "per_page": 1000, "count": 1, "total_count": 1}
        for success, metadata in ((False, info), (True, {"total_pages": 0}),
                                  (True, {k: v for k, v in info.items() if k != "page"}),
                                  (True, {k: v for k, v in info.items() if k != "count"})):
            with self.subTest(success=success, info=metadata):
                self.site.cloudflare = Mock(return_value=(200, {
                    "success": success, "result": [{"id": "a"}], "result_info": metadata,
                }))
                with self.assertRaisesRegex(RuntimeError, "namespace inventory"):
                    self.site.namespaces()

    def test_namespace_count_inventory(self):
        rows = [{"id": str(i)} for i in range(3)]
        for result in (rows, []):
            info = {"page": 1, "per_page": 1000, "count": len(result), "total_count": len(result)}
            self.site.cloudflare = Mock(return_value=(200, {
                "success": True, "result": result, "result_info": info,
            }))
            self.assertEqual(self.site.namespaces(), result)
            self.site.cloudflare.assert_called_once_with("/workers/durable_objects/namespaces?page=1&per_page=1000")

    def test_page_total_alone_cannot_prove_absence(self):
        self.site.cloudflare = Mock(return_value=(200, {
            "success": True, "result": [], "result_info": {"total_pages": 1},
        }))
        with self.assertRaisesRegex(RuntimeError, "namespace inventory"):
            self.site.namespaces(require_counts=True)

    def test_namespace_pagination(self):
        rows = [{"id": str(i)} for i in range(3)]
        for counts in (False, True):
            def response(number, result):
                info = ({"page": number, "per_page": 2, "count": len(result), "total_count": 3}
                        if counts else {"page": number, "total_pages": 2})
                return 200, {"success": True, "result": result, "result_info": info}
            self.site.cloudflare = Mock(side_effect=[response(1, rows[:2]), response(2, rows[2:])])
            self.assertEqual(self.site.namespaces(), rows)
            self.assertEqual(self.site.cloudflare.call_args.args[0], "/workers/durable_objects/namespaces?page=2&per_page=1000")

    def test_namespace_pages_must_be_distinct_and_consistent(self):
        first = {"page": 1, "per_page": 1, "count": 1, "total_count": 2}
        second = {**first, "page": 2}
        for info, row in ((second, {"id": "a"}), (second, {}),
                          ({**second, "total_count": 3}, {"id": "b"}),
                          ({**second, "per_page": 2}, {"id": "b"}),
                          ({"total_pages": 2}, {"id": "b"})):
            with self.subTest(info=info, row=row):
                self.site.cloudflare = Mock(side_effect=[
                    (200, {"success": True, "result": [{"id": "a"}], "result_info": first}),
                    (200, {"success": True, "result": [row], "result_info": info}),
                ])
                with self.assertRaisesRegex(RuntimeError, "namespace inventory"):
                    self.site.namespaces()

    def test_ambiguous_namespace_inventory_stops_before_delete(self):
        ops = self.site.name + "-ops"
        self.site.save(ops_worker=ops)
        self.site.cf_path = Mock(return_value=(200, {"result": {"bindings": [
            {"name": "PF_STATE", "type": "durable_object_namespace", "class_name": "StagingState"},
            {"name": "PF_ORIGIN_TOKEN", "type": "secret_text"},
        ]}}))
        valid = {"page": 1, "per_page": 1000, "count": 1, "total_count": 1}
        for info in (None, {}, {"count": 1}, {"total_pages": 1, "count": 0}, {**valid, "total_count": 2}, {**valid, "total_count": 0},
                     {**valid, "page": True}, {**valid, "page": 2}, {**valid, "count": 0},
                     {**valid, "per_page": 0}, {**valid, "total_pages": None}, {**valid, "total_pages": 0},
                     {**valid, "total_pages": 1, "per_page": 1, "total_count": 2},
                     {**valid, "total_pages": 2}, {**valid, "per_page": 1001}, {"total_pages": 10001},
                     {**valid, "total_count": True}, {**valid, "per_page": 1, "total_count": 10001}):
            with self.subTest(info=info):
                self.site.cloudflare = Mock(return_value=(200, {
                    "success": True, "result_info": info,
                    "result": [{"id": "a", "script": ops, "class": "StagingState"}],
                }))
                with self.assertRaisesRegex(RuntimeError, "namespace inventory"):
                    self.site.remove(Path("fixture-token"), delete_data=True)
                self.site.cloudflare.assert_called_once_with("/workers/durable_objects/namespaces?page=1&per_page=1000")
                self.assertFalse(self.site.state.get("removing"))

    def test_delete_data_checks_owned_workers_and_namespaces(self):
        ops = self.site.name + "-ops"
        db = self.site.name + "-db"
        self.site.save(ops_worker=ops, snapshot_worker=db)
        bindings = {
            ops: [{"name": "PF_STATE", "type": "durable_object_namespace", "class_name": "StagingState"},
                  {"name": "PF_ORIGIN_TOKEN", "type": "secret_text"}],
            db: [{"name": "FIXTURE", "type": "durable_object_namespace", "class_name": "Snapshot"},
                 {"name": "PF_SQLITE_RELAY_TOKEN", "type": "secret_text"}],
        }
        namespaces = [{"script": ops, "class": "StagingState", "id": "a"},
                      {"script": db, "class": "Snapshot", "id": "b"}]
        deleted = []
        delete_paths = []
        linger = {}

        def remote(path, method="GET", payload=None):
            if path.startswith("/workers/durable_objects/namespaces?"):
                for name in list(linger):
                    linger[name] -= 1
                    if linger[name] <= 0:
                        namespaces[:] = [row for row in namespaces if row["script"] != name]
                        del linger[name]
                return 200, {"success": True, "result": namespaces, "result_info": {
                    "page": 1, "per_page": 1000, "count": len(namespaces), "total_count": len(namespaces)}}
            if method == "DELETE":
                delete_paths.append(path)
                name = path.removeprefix("/workers/scripts/").removesuffix("?force=true")
                deleted.append(name)
                bindings.pop(name)
                linger[name] = 3
                return 200, {"success": True}
            raise AssertionError(path)

        self.site.cf_path = lambda name: (200, {"result": {"bindings": bindings[name]}}) if name in bindings else (404, {})
        self.site.cloudflare = remote
        def fast_poll(label, read, seconds):
            for _ in range(5):
                if read():
                    return
            raise RuntimeError("Timed out waiting for " + label)
        with patch("staging.poll", fast_poll), patch.object(self.site, "namespaces", wraps=self.site.namespaces) as inventory:
            self.site.remove(Path("fixture-token"), delete_data=True)
        self.assertTrue(inventory.called)
        self.assertTrue(all(c.kwargs.get("require_counts") for c in inventory.call_args_list))
        self.assertEqual(deleted, [ops, db])
        self.assertEqual(delete_paths, [f"/workers/scripts/{ops}?force=true", f"/workers/scripts/{db}?force=true"])
        self.assertTrue(self.site.state["data_removed"])
        self.assertEqual(namespaces, [])

    def test_delete_data_refuses_unowned_binding_before_any_delete(self):
        ops = self.site.name + "-ops"
        self.site.save(ops_worker=ops)
        self.site.cf_path = Mock(return_value=(200, {"result": {"bindings": []}}))
        self.site.cloudflare = Mock()
        with self.assertRaisesRegex(RuntimeError, "ownership"):
            self.site.remove(Path("fixture-token"), delete_data=True)
        self.site.cloudflare.assert_not_called()
        self.assertFalse(self.site.state.get("removing"))

    def test_delete_data_refuses_namespace_mismatch(self):
        ops = self.site.name + "-ops"
        self.site.save(ops_worker=ops)
        self.site.cf_path = Mock(return_value=(200, {"result": {"bindings": [
            {"name": "PF_STATE", "type": "durable_object_namespace", "class_name": "StagingState"},
            {"name": "PF_ORIGIN_TOKEN", "type": "secret_text"},
        ]}}))
        self.site.cloudflare = Mock(return_value=(200, {
            "success": True, "result_info": {"page": 1, "per_page": 1000, "count": 1, "total_count": 1},
            "result": [{"script": ops, "class": "Other", "id": "a"}],
        }))
        with self.assertRaisesRegex(RuntimeError, "namespace ownership"):
            self.site.remove(Path("fixture-token"), delete_data=True)
        self.assertTrue(all(c.kwargs.get("method", "GET") == "GET" for c in self.site.cloudflare.call_args_list))

    def test_delete_confirm_precedes_credential_read(self):
        command = [sys.executable, "-B", str(Path(__file__).with_name("staging.py")),
                   "remove", str(self.path), "--token-file", str(self.path / "missing"),
                   "--delete-data", "--confirm", "wrong"]
        result = subprocess.run(command, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("--confirm must name the site", result.stderr)


if __name__ == "__main__":
    unittest.main()
