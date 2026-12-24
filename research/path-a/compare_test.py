"""Offline controls for the Path A comparison. No DNS, TLS or real client needed."""
import hashlib
import io
import zipfile
import json
import os
import re
from pathlib import Path
import socket
import ssl
import struct
import sys
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch, Mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import compare as C
import store_replay as R
import stage
import wfp
import install_once as I

CONFIG = {"base": "https://base.lab.workers.dev", "cold": "https://cold.lab.workers.dev",
          "warm": "https://warm.lab.workers.dev", "marker": "First post"}
BODY = b'<html><a class="wp-block-post-title" href="/wp-content/">First post</a></html>'


def reply(boot=0, served=0, n=5, status=200, body=BODY):
    headers = {"x-trial": json.dumps(dict(boot=boot, served=served, n=n)),
               "cf-ray": "deadbeef12345678-ORD", "cf-placement": "remote-IAD"}
    return C.reading(status, headers.get, body, b"First post")


class Tests(unittest.TestCase):
    def test_order_is_seeded_and_balanced(self):
        for profile, arms in C.ARMS.items():
            a = list(C.schedule(profile, 23, 3, (1, 10, 50, 100)))
            self.assertEqual(a, list(C.schedule(profile, 23, 3, (1, 10, 50, 100))))
            self.assertEqual(len(a), 12 * len(arms))
            for clients in (1, 10, 50, 100):
                blocks = [[arm for c, p, arm in a if c == clients and p == i] for i in (1, 2, 3)]
                for block in blocks:
                    self.assertCountEqual(block, arms)
                if profile == "prefetch":
                    for pos in zip(*blocks):
                        self.assertCountEqual(pos, arms)
                else:
                    self.assertEqual(blocks[0], blocks[1][::-1])
                    self.assertEqual(blocks[0], blocks[2])

    def test_origins(self):
        self.assertEqual(C.targets(CONFIG, "prefetch")["base"], "base.lab.workers.dev")
        for host in ("base.lab.workers.dev", "http://extra.lab.workers.dev",
                     "https://warm.lab.workers.dev", "https://extra.other.workers.dev",
                     "https://extra.lab.workers.dev/", "https://extra.lab.workers.dev.attacker",
                     "https://extra@cold.lab.workers.dev", "https://extra.lab.workers.dev:443"):
            with self.subTest(host), self.assertRaises(ValueError):
                C.targets(dict(CONFIG, cold=host), "prefetch")

    def test_reading(self):
        self.assertEqual(reply(1, 3)["served"], 3)
        for item in (reply(2), reply(served=-1), reply(n=0), reply(body=b"First post"),
                     reply(body=b"wp-content/"), reply(status=302), reply(boot=True),
                     C.reading(200, {}.get, BODY, b"First post")):
            self.assertFalse(item["valid"])
        for text in ("null", "[1]", '{"n":2}', 'invalid'):
            self.assertFalse(C.reading(200, {"x-trial": text}.get, BODY, b"First post")["valid"])

    def test_errors_and_privacy(self):
        item = reply(status=503, body=b"private-body")
        self.assertEqual(item["status"], 503)
        self.assertRegex(item["ray_hash"], r"^[a-f0-9]{16}$")
        self.assertNotIn("deadbeef", json.dumps(item))
        self.assertNotIn("private", json.dumps(item))
        bad = C.reading(502, {"cf-ray": "secret", "cf-placement": "secret"}.get, b"", b"post")
        self.assertNotIn("secret", json.dumps(bad))
        self.assertIsNone(bad["ray_hash"])

    def test_summary(self):
        rows = [dict(reply(1, 2), ms=100, ended=2), dict(reply(0, 3), ms=10, ended=4),
                dict(reply(), ms=20, ended=7)]
        r = C.summarize(rows, [15, 40], 5, 7)
        self.assertEqual(r["valid_rps"], 0.4)
        self.assertEqual(r["served_queries"], 5)
        self.assertEqual(r["using_prefetch"], 2)
        self.assertEqual(r["boot_hits"], 1)
        self.assertEqual(r["nonboot_hits"], 1)
        self.assertEqual(r["cold"]["p50_ms"], 100)
        self.assertEqual(r["warm"]["p50_ms"], 10)
        self.assertEqual(r["warm"]["p95_ms"], 20)
        self.assertEqual(r["all"]["p99_ms"], 100)
        self.assertEqual(r["all"]["max_ms"], 100)
        self.assertEqual(r["placements"], {"remote-IAD": 3})
        self.assertTrue(r["usable"])
        for cpus in ([], [20, 95], [100]):
            self.assertFalse(C.summarize(rows, cpus, 5, 7)["usable"])
        rows.append(dict(reply(status=501), ms=200, ended=4))
        result = C.summarize(rows, [10], 5, 7)
        self.assertFalse(result["usable"])
        self.assertEqual(result["errors"][0]["status"], 501)
        self.assertEqual(result["valid"], 3)
        self.assertEqual(C.summarize([], [0], 5, 5)["cold"], None)

    def test_window_preserves_5xx_and_stops(self):
        response = Mock(status=503)
        response.getheader.side_effect = {"cf-ray": "abcd1234abcd1234-IAD"}.get
        conn = Mock()
        conn.getresponse.return_value = response
        token = os.urandom(24).hex()
        with patch.object(C, "Connection", return_value=conn), \
                patch.object(C, "cpu_ticks", side_effect=[(500, 400), (600, 480)]):
            result = C.window("example.invalid", b"First post", token, 1, 5)
        self.assertFalse(result["usable"])
        self.assertAlmostEqual(result["cpu_pct"][0], 20)
        self.assertEqual(result["errors"][0]["status"], 503)
        self.assertRegex(result["errors"][0]["ray_hash"], r"^[0-9a-f]{16}$")
        self.assertNotIn(token, json.dumps(result))
        self.assertEqual(conn.request.call_args.args, ("GET", "/"))
        self.assertEqual(conn.request.call_args.kwargs["headers"]["Authorization"], "Bearer " + token)
        conn.request.assert_called_once()
        response.read.assert_not_called()
        conn.close.assert_called_once()

    def test_window_transport_error(self):
        conn = Mock()
        conn.request.side_effect = TimeoutError("private address")
        with patch.object(C, "Connection", return_value=conn), \
                patch.object(C, "cpu_ticks", side_effect=[(100, 40), (101, 41)]):
            result = C.window("example.invalid", b"First post", os.urandom(24).hex(), 1, 5)
        self.assertEqual(result["errors"][0]["error"], "transport")
        self.assertEqual(result["errors"][0]["reason"], "timeout")
        self.assertIsNone(result["errors"][0]["status"])
        self.assertNotIn("private address", json.dumps(result))
        self.assertFalse(result["usable"])

    def test_unknown_fault_is_other_and_counted(self):
        conn = Mock()
        conn.request.side_effect = RuntimeError("private address")
        with patch.object(C, "Connection", return_value=conn), \
                patch.object(C, "cpu_ticks", side_effect=[(100, 40), (101, 41)]):
            result = C.window("example.invalid", b"First post", os.urandom(24).hex(), 1, 5)
        self.assertEqual((result["sent"], result["valid"], result["failed"]), (1, 0, 1))
        self.assertEqual(result["errors"][0]["reason"], "other")
        self.assertNotIn("private address", json.dumps(result))

    def test_complete_window_accounts_for_drain(self):
        response = Mock(status=200)
        response.getheader.side_effect = {"x-trial": '{"boot":1,"served":1,"n":3}'}.get
        response.read.return_value = BODY
        conn = Mock()
        conn.getresponse.return_value = response
        with patch.object(C, "Connection", return_value=conn), \
                patch.object(C, "cpu_ticks", side_effect=[(100, 40), (101, 41)]), \
                patch.object(C, "time") as clock:
            clock.monotonic.side_effect = [0, 0.01, 0.3, 0.4, 1.2, 1.3, 1.5]
            result = C.window("example.invalid", b"First post", os.urandom(24).hex(), 1, 1)
        self.assertTrue(result["usable"])
        self.assertEqual(result["valid_rps"], 1)
        self.assertEqual(result["valid"], 2)
        self.assertEqual(result["drain_s"], 0.5)
        self.assertEqual(result["cold"]["count"], 2)
        self.assertEqual(result["served_queries"], 2)

    def test_plan_and_limits(self):
        with tempfile.TemporaryDirectory() as d:
            file = Path(d, "config.json")
            file.write_text(json.dumps(CONFIG))
            args = ["--config", str(file), "--profile", "prefetch", "--seed", "23"]
            with patch.object(C, "window") as call, patch("sys.stdout", new_callable=io.StringIO) as out:
                self.assertEqual(C.main(args), 0)
                self.assertEqual(len(json.loads(out.getvalue())["schedule"]), 36)
                self.assertNotIn("lab.workers.dev", out.getvalue())
                call.assert_not_called()
            for extra in (["--run"], ["--pairs", "2"], ["--seconds", "61"], ["--clients", "1,100,100"]):
                with self.subTest(extra), self.assertRaises(ValueError):
                    C.main(args + extra)
            key = Path(d, "key")
            key.write_bytes(os.urandom(24).hex().encode())
            key.chmod(0o644)
            with self.assertRaises(ValueError):
                C.main(args + ["--run", "--token-file", str(key)])

    def test_prefetch_arm_checks_by_phase(self):
        cases = [
            ("base", [(1, 1)], "unexpected-prefetch"),
            ("base", [(0, 1)], "unexpected-prefetch"),
            ("base", [(0, 0), (1, 0)], None),
            ("warm", [(1, 1)] + [(0, 0)] * 99, "missing-nonboot-prefetch"),
            ("warm", [(1, 0), (0, 1)], "missing-boot-prefetch"),
            ("warm", [(0, 0)], "missing-nonboot-prefetch"),
            ("warm", [(1, 1), (0, 1), (0, 0)], None),
            ("warm", [(0, 2)], None),
            ("warm", [(1, 2)], None),
            ("cold", [(1, 1), (0, 1)], "unexpected-nonboot-prefetch"),
            ("cold", [(0, 1)], "unexpected-nonboot-prefetch"),
            ("cold", [(1, 0)] * 100, "missing-boot-prefetch"),
            ("cold", [(1, 1), (1, 0), (0, 0)], None),
            ("cold", [(0, 0)], None),
        ]
        with tempfile.TemporaryDirectory() as d:
            cfg = Path(d, "cfg")
            cfg.write_text(json.dumps(CONFIG))
            for arm, requests, reason in cases:
                rows = [dict(reply(boot, served), ended=1, ms=10) for boot, served in requests]
                summary = C.summarize(rows, [1], 25, 25)
                with self.subTest(arm=arm, reason=reason), \
                        patch.object(C, "schedule", return_value=[(1, 1, arm)]), \
                        patch.object(C, "window", return_value=summary), patch.object(C, "load_key"), \
                        patch("sys.stdout", new_callable=io.StringIO) as out:
                    rc = C.main(["--config", str(cfg), "--profile", "prefetch", "--seed", "23", "--run"])
                    result = json.loads(out.getvalue().splitlines()[1])
                    self.assertEqual(rc, int(reason is not None))
                    self.assertIs(result["usable"], reason is None)
                    self.assertEqual(result.get("reason"), reason)
                    self.assertEqual(result.get("prefetch_unobserved", False),
                                     arm == "cold" and requests == [(0, 0)])

    def test_stops_after_bad_window(self):
        with tempfile.TemporaryDirectory() as d:
            cfg, key = Path(d, "cfg"), Path(d, "key")
            cfg.write_text(json.dumps(CONFIG))
            key.write_text(os.urandom(24).hex())
            key.chmod(0o600)
            with patch.object(C, "window", return_value={"usable": False}) as call, \
                    patch("sys.stdout", new_callable=io.StringIO) as out:
                rc = C.main(["--config", str(cfg), "--profile", "prefetch", "--seed", "23",
                             "--token-file", str(key), "--run"])
                self.assertEqual(rc, 1)
                self.assertEqual(call.call_count, 1)
                self.assertNotIn(key.read_text(), out.getvalue())


class FaultTests(unittest.TestCase):
    """Each reason code, made by a real server on the loopback address. The certificate is made for this run only."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.cert, key = os.path.join(cls.tmp.name, "cert.pem"), os.path.join(cls.tmp.name, "key.pem")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
                        "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cls.cert],
                       check=True, capture_output=True)
        cls.server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        cls.server.load_cert_chain(cls.cert, key)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def run_window(self, serve, tls=True):
        listener = socket.create_server(("127.0.0.1", 0))
        done = threading.Event()

        def accept():
            raw = listener.accept()[0]
            raw.settimeout(10)
            try:
                with (self.server.wrap_socket(raw, server_side=True) if tls else raw) as sock:
                    sock.recv(65536)
                    serve(sock, done)
            except OSError:
                pass

        thread = None
        if serve is None:
            port = listener.getsockname()[1]
            listener.close()
        else:
            port = listener.getsockname()[1]
            thread = threading.Thread(target=accept, daemon=True)
            thread.start()
        context = ssl.create_default_context(cafile=self.cert)
        try:
            with patch.object(C.ssl, "create_default_context", return_value=context), \
                    patch.object(C, "TIMEOUT", 0.5), patch.object(C, "cpu_ticks", return_value=(1, 1)):
                result = C.window("127.0.0.1:%d" % port, b"First post", os.urandom(24).hex(), 1, 5)
        finally:
            done.set()
            if thread:
                thread.join(10)
            listener.close()
        self.assertEqual((result["sent"], result["valid"], result["failed"]), (1, 0, 1))
        text = json.dumps(result)
        self.assertNotIn("127.0.0.1", text)
        self.assertNotIn("http", text.replace("bad_http", ""))
        row = result["errors"][0]
        self.assertEqual(row["error"], "transport")
        self.assertGreaterEqual(row["ms"], 0)
        return row

    def check(self, row, reason, phase, status=None):
        self.assertEqual((row["reason"], row["phase"], row["status"]), (reason, phase, status))

    def test_connect(self):
        self.check(self.run_window(None), "connect", "connect")

    def test_tls(self):
        self.check(self.run_window(lambda sock, done: sock.sendall(b"not TLS at all\r\n" * 4), tls=False), "tls", "tls")

    def test_read_timeout(self):
        row = self.run_window(lambda sock, done: done.wait(10))
        self.check(row, "timeout", "headers")
        self.assertGreaterEqual(row["ms"], 450)

    def test_reset(self):
        def serve(sock, done):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        self.check(self.run_window(serve), "reset", "headers")

    def test_closed_before_the_reply(self):
        self.check(self.run_window(lambda sock, done: None), "closed_early", "headers")

    def test_closed_in_the_body(self):
        def serve(sock, done):
            sock.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort")
        self.check(self.run_window(serve), "closed_early", "body", 200)

    def test_bad_http(self):
        self.check(self.run_window(lambda sock, done: sock.sendall(b"nonsense\r\n\r\n")), "bad_http", "headers")


class StageTests(unittest.TestCase):
    def cfg(self, profile="prefetch", region="azure:eastus", control="none"):
        return stage.configs("pf-s4-check", "0" * 32, "sample", profile, region, control)

    def test_stage_requires_throwaway_and_registry(self):
        with patch.dict(os.environ, {"THROWAWAY": "0"}), self.assertRaises(ValueError):
            self.cfg()
        with patch.dict(os.environ, {"THROWAWAY": "1"}):
            with self.assertRaises(ValueError):
                self.cfg("placement", "none")
            with self.assertRaises(ValueError):
                self.cfg("prefetch", "unknown")
            with self.assertRaises(ValueError):
                stage.configs("live-worker", "0" * 32, "lab", "prefetch", "none", "none")
            with patch.object(stage.subprocess, "run", side_effect=subprocess.CalledProcessError(2, "registry")), \
                    self.assertRaises(subprocess.CalledProcessError):
                self.cfg()
            placement = self.cfg("placement")
            self.assertNotIn("placement", placement["base"])
            self.assertEqual(placement["placed"]["placement"], {"region": "azure:eastus"})
            self.assertTrue(all("BOOT_SQL_PREFETCH" not in c["vars"] for c in placement.values()))
        source = (stage.ROOT / "runtime/index/php-request.mjs").read_text()
        with self.assertRaises(ValueError):
            stage.instrument(source + source)
        with self.assertRaises(ValueError):
            stage.stage(stage.ROOT / "bad", {}, stage.ROOT / "runtime")

    def test_pack_integrity_and_private_routing(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"THROWAWAY": "1"}):
            app = Path(tmp).resolve()
            build = app / "build"
            directory = build / "public/_pf/trial"
            directory.mkdir(parents=True)
            (build / "build-id.js").write_text('export default "trial";')
            for kind, name in (("site", "st-0.zip"), ("opcache", "oc-0.zip")):
                path = directory / name
                with zipfile.ZipFile(path, "w") as z:
                    z.writestr("wordpress/wp-content/db.php", "sample")
                data = path.read_bytes()
                item = dict(name=name, bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
                index = json.dumps(dict(id="trial", packs=[item]))
                (build / (kind + "-remote-index.js")).write_text("export default " + index + ";")
            (directory / "other").write_text("exclude")
            assets, db = stage.packs(build)
            self.assertEqual(db, [b"sample"])
            self.assertEqual({p.name for p in assets}, {"st-0.zip", "oc-0.zip"})
            path.write_bytes(data[:-1] + b"!")
            with self.assertRaisesRegex(ValueError, "digest"):
                stage.packs(build)
            path.unlink()
            with self.assertRaises(FileNotFoundError):
                stage.packs(build)
            config = app / "trial.toml"
            content = stage.packed_config(self.cfg()["warm"])
            for expected, text in [(0, content), (2, content.replace("/_pf/*", "/else/*"))]:
                config.write_text(text)
                result = subprocess.run([sys.executable, "-I", stage.ROOT / "deploy/wfp/remote_assets_check.py",
                                         config, app], capture_output=True)
                self.assertEqual(result.returncode, expected, result.stderr)

    def test_private_dispatch_renderer(self):
        args = ("pf-s4-check", "1" * 32, "lab", "pf-s4-trial", "2" * 32)
        with patch.dict(os.environ, {"THROWAWAY": "0"}), self.assertRaises(ValueError):
            wfp.configs(*args)
        with patch.dict(os.environ, {"THROWAWAY": "1"}):
            for ns, kv in [("production", args[-1]), (args[-2], args[1]), (args[-2], "bad")]:
                with self.assertRaises(ValueError):
                    wfp.configs(*args[:3], ns, kv)
            with tempfile.TemporaryDirectory() as tmp, patch.object(stage, "stage") as build:
                dest = Path(tmp)
                runtime = Path("packed")
                wfp.render(dest, runtime, *args)
                arms = build.call_args.args[1]
                build.assert_called_once_with(dest, arms, runtime, remote=True)
                self.assertEqual(tuple(arms), stage.PREFETCH)
                mapping = json.loads((dest / "site-map.json").read_text())
                self.assertEqual(len(mapping), 3)
                for arm, guest in arms.items():
                    dispatcher = json.loads((dest / (arm + "-dispatcher.jsonc")).read_text())
                    self.assertFalse(guest["workers_dev"])
                    self.assertFalse(guest["preview_urls"])
                    self.assertNotIn("placement", guest)
                    self.assertNotIn("vars", dispatcher)
                    self.assertNotIn("hyperdrive", dispatcher)
                    self.assertTrue(dispatcher["workers_dev"])
                    self.assertFalse(dispatcher["preview_urls"])
                    self.assertEqual(dispatcher["dispatch_namespaces"], [dict(binding="DISPATCHER", namespace=args[3])])
                    self.assertEqual(dispatcher["kv_namespaces"], [dict(binding="SITES", id=args[4])])
                    host = dispatcher["name"] + ".lab.workers.dev"
                    self.assertEqual(guest["vars"]["TRIAL_ORIGIN"], "https://" + host)
                    self.assertEqual(guest["vars"].get("BOOT_SQL_PREFETCH") == "on", arm != "base")
                    self.assertEqual(guest["name"], "site-" + arm)
                    self.assertEqual(json.loads(next(v["value"] for v in mapping if v["key"] == host)),
                                     dict(script=guest["name"], outbound=False))
                program = """
                import assert from 'node:assert/strict';
                import dispatcher from './dispatcher.mjs';
                import {readFileSync} from 'node:fs';
                const mapping = JSON.parse(readFileSync('site-map.json'));
                const env = {
                  SITES: {get: async key => mapping.find(record => key === record.key)?.value ?? null},
                  DISPATCHER: {get: name => ({fetch: req => Response.json([name,req.url,req.method])})}
                };
                for (const {key,value} of mapping) {
                  const req = new Request('https://'+key+'/');
                  assert.deepEqual(await (await dispatcher.fetch(req,env)).json(),
                    [JSON.parse(value).script,req.url,'GET']);
                }
                assert.equal((await dispatcher.fetch(new Request('https://unknown.invalid'),env)).status,404);
                """
                subprocess.run(["node", "--input-type=module", "-e", program], cwd=dest, check=True)

    def test_setup_claim_survives_lost_reply(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(I.http.client, "HTTPSConnection") as connect:
            dest = Path(tmp)
            origin = "https://pf-s4-check-base.lab.workers.dev"
            key = dest / "key"
            key.write_text("a" * 64)
            key.chmod(0o600)
            record = dest / "setup.jsonl"
            (dest / "setup-origin").write_text(origin + "\n")
            with self.assertRaises(ValueError):
                I.attempt(dest, origin.replace("check", "other"), key)
            connect.assert_not_called()

            def lost():
                self.assertEqual(json.loads(record.read_text()), {"setup": "started"})
                raise TimeoutError("private response")

            conn = connect.return_value
            conn.getresponse.side_effect = lost
            self.assertEqual(I.attempt(dest, origin, key), "no_reply")
            with self.assertRaises(FileExistsError):
                I.attempt(dest, origin, key)
            conn.request.assert_called_once_with("POST", "/_install",
                                                 headers={"Authorization": "Bearer " + key.read_text()})
            self.assertEqual([json.loads(line) for line in record.read_text().splitlines()],
                             [{"setup": "started"}, {"setup": "no_reply"}])

    def test_setup_client_only_returns_fixed_codes(self):
        with patch.object(I.http.client, "HTTPSConnection") as connect:
            response = connect.return_value.getresponse.return_value
            for status, report, expected in (
                (200, {"installed": True}, "installed"),
                (502, {"installed": False, "reason": "already_installed"}, "already_installed"),
                (502, {"installed": False, "reason": "private"}, "unexpected_reply"),
                (200, {"installed": 1}, "unexpected_reply"),
                (200, {"installed": True, "error": "private"}, "unexpected_reply"),
                (302, {"installed": True}, "unexpected_reply"),
            ):
                response.status = status
                response.read.return_value = json.dumps(report).encode()
                self.assertEqual(I.submit("host.invalid", "dummy"), expected)

    def test_staged_arms_gate_and_telemetry(self):
        with patch.dict(os.environ, {"THROWAWAY": "1"}):
            arms = self.cfg()
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            # Load the actual gate and the two inserted hooks with a stand-in for PHP.
            # Simulate one served boot query when enabled and check the client contract.
            copied = stage.ROOT / "research/path-a/harness.mjs"
            (folder / "harness.mjs").write_text(copied.read_text())
            (folder / "runtime").mkdir()
            stage.shutil.copyfile(stage.ROOT / "runtime/token-equal.mjs", folder / "runtime/token-equal.mjs")
            (folder / "runtime/package.json").write_text('{"type":"module"}')
            source = """
            export default {async fetch(req, env) {
              if (req.headers.has('authorization') || req.headers.has('cookie')) throw Error('forwarded');
              if (req.method === 'POST') {
                if (req.headers.get('x-spike-token') !== env.SPIKE_TOKEN) throw Error('admin');
                if (env.REPLY === 'throw') throw Error(env.SPIKE_TOKEN);
                if (env.REPLY) return env.REPLY;
                return Response.json({out: JSON.stringify({installed:true,password_set:true}), errors:'private'});
              }
              if (req.headers.has('x-spike-token')) throw Error('operator header');
              const booted = env.BOOT, out = new Headers(), d = {calls: 5};
              let on = false, served = 7;
              const bootWaitMs = 4, phpOnlyMs = 9, tBoot = Date.now(), ISOLATE_ID = 'abc123', conn0 = {ms: 2};
              const dbConnStats = () => ({ms: 5});
              d.ms = 6;
              const workerState = {runLockWaitMs: 3, dbClockCur: {summary: () => ({waitMax: 7})}, dbHandler: {
                prefetchStart(env) { on = env.BOOT_SQL_PREFETCH === 'on'; },
                prefetchStats() { return {served}; }
              }};
              if (booted && workerState.dbHandler && typeof workerState.dbHandler.prefetchStart === 'function') workerState.dbHandler.prefetchStart(env);
              const pf0 = workerState.dbHandler.prefetchStats();
              if (on) served++;
              out.set('x-perf-worker','hidden');
              return new Response('wp-block-post-title Hello world!', {headers:out});
            }};
            """
            (folder / "runtime/index-a-lean.js").write_text(stage.instrument(source))
            program = """
            import assert from 'node:assert/strict';
            import gate from './harness.mjs';
            const env = JSON.parse(process.argv[1]);
            env.SPIKE_TOKEN = crypto.randomUUID();
            env.LOAD_KEY = crypto.randomUUID();
            const run = (key, target='/', method='GET') => gate.fetch(new Request(env.TRIAL_ORIGIN+target,
              {method,headers:{authorization:'Bearer '+key, cookie:'ignore','x-spike-token':'ignore'}}),env,{});
            assert.equal((await run('invalid')).status,404);
            assert.equal((await run(env.LOAD_KEY,'/_install','POST')).status,404);
            assert.equal((await run(env.LOAD_KEY,'/?var')).status,404);
            assert.equal((await run(env.LOAD_KEY,'/_pf/trial/site-hot.zip')).status,404);
            assert.equal((await run(env.SPIKE_TOKEN)).status,404);
            const post = () => run(env.SPIKE_TOKEN,'/_install','POST');
            if (env.TRIAL_INSTALL === 'on') {
              const completed = await post();
              assert.equal(completed.status,200);
              assert.deepEqual(await completed.json(),{installed:true});
              const detail = (inner,status=200) => Response.json({
                out: JSON.stringify(inner), errors:env.SPIKE_TOKEN
              },{status,headers:{'x-debug':env.SPIKE_TOKEN,'set-cookie':'private'}});
              for (const [response,reason] of [
                [detail({installed:'already'}),'already_installed'],
                [detail({installed:false,error:env.LOAD_KEY}),'install_refused'],
                [detail({installed:true,password_set:false}),'password_not_set'],
                [detail({installed:1}),'unexpected_result'],
                [detail(null),'unexpected_result'],
                [detail({installed:true},503),'upstream_reported_installed'],
                [new Response(env.SPIKE_TOKEN,{status:503}),'upstream_status'],
                [new Response(env.SPIKE_TOKEN),'invalid_envelope'],
                [Response.json({out:{installed:true}}),'invalid_envelope'],
                [Response.json({out:env.SPIKE_TOKEN}),'invalid_output'],
                ['throw','no_reply']
              ]) {
                env.REPLY = response;
                const result = await post();
                assert.equal(result.status,502);
                assert.deepEqual(await result.json(),{installed:false,reason});
                assert.deepEqual([...result.headers.keys()].sort(),['cache-control','content-type']);
                assert.equal(result.headers.get('cache-control'),'private, no-store');
              }
              delete env.REPLY;
            } else {
              assert.equal((await post()).status,404);
            }
            for (const boot of [true,false]) {
              env.BOOT = boot;
              const res = await run(env.LOAD_KEY);
              assert.equal(res.status,200);
              assert.equal(res.headers.has('x-perf-worker'),false);
              console.log(JSON.stringify({trial:res.headers.get('x-trial'), body:await res.text()}));
            }
            env.SPIKE_TOKEN = env.LOAD_KEY;
            assert.equal((await run(env.LOAD_KEY)).status,404);
            """
            self.assertEqual([k for k, v in arms.items() if v["vars"].get("TRIAL_INSTALL") == "on"], ["base"])
            for arm, expected in {"base": [0, 0], "cold": [1, 0], "warm": [1, 1]}.items():
                result = subprocess.check_output(["node", "--input-type=module", "-e", program,
                                                  json.dumps(arms[arm]["vars"])], cwd=folder, text=True)
                rows = [json.loads(line) for line in result.splitlines()]
                accepted = [C.reading(200, {"x-trial": r["trial"]}.get, r["body"].encode(), b"Hello world!")
                            for r in rows]
                self.assertEqual([r["served"] for r in accepted], expected)
                self.assertEqual([r["boot"] for r in accepted], [1, 0])
                for r in accepted:
                    self.assertLessEqual(r["stages"].pop("wallMs"), 1000)
                    self.assertEqual(r["stages"], dict(lockMs=3, bootMs=4, phpMs=9, dbMs=6, dbConnMs=3,
                                                       dbWaitMax=7, iso="abc123"))

    def test_stage_times_are_saved_per_request(self):
        trial = dict(boot=0, served=0, n=5, lockMs=120, wallMs=80, depth=3, iso="ab12",
                     dbMs=-1, phpMs="9", bootMs=True, other="private")
        item = C.reading(200, {"x-trial": json.dumps(trial)}.get, BODY, b"First post")
        self.assertEqual(item["stages"], dict(lockMs=120, wallMs=80, depth=3, iso="ab12"))
        result = C.summarize([dict(item, ms=250, ended=1)], [10], 1, 1)
        self.assertEqual(result["requests"], [dict(ended=1, ms=250, boot=0, ray_hash=None, **item["stages"])])

    def test_queue_hook_reports_the_depth_at_arrival(self):
        source = (stage.ROOT / "runtime/index.js").read_text()
        with self.assertRaises(ValueError):
            stage.instrument_queue(source + source)
        program = '''
        import assert from 'node:assert/strict';
        const PHP_SHED = Symbol(), phpShedResponse = () => 'shed', tagCallId = r => r, callId = 'c';
        for (const [workerRun, expected] of [
          [new Response('', {headers: {'x-trial': '{"boot":0}'}}), '{"boot":0,"depth":3}'],
          [new Response(''), null]]) {
          const phpLock = {waiting: 2, running: 1};
          const out = (() => { HOOKS })();
          assert.equal(out.headers.get('x-trial'), expected);
        }
        '''
        hooked = stage.instrument_queue("const lockT0 = Date.now();\n        "
                                        "return tagCallId(workerRun === PHP_SHED ? phpShedResponse() : workerRun, callId);")
        subprocess.run(["node", "--input-type=module", "-e", program.replace("HOOKS", hooked)], check=True)
        with tempfile.TemporaryDirectory() as tmp:
            staged = Path(tmp, "index.js")
            staged.write_text(stage.instrument_queue(source))
            Path(tmp, "package.json").write_text('{"type":"module"}')
            subprocess.run(["node", "--check", staged], check=True)
            staged = Path(tmp, "php-request.js")
            staged.write_text(stage.instrument((stage.ROOT / "runtime/index/php-request.mjs").read_text()))
            subprocess.run(["node", "--check", staged], check=True)

    def test_stage_copies_every_deploy_import_of_the_runtime(self):
        wanted, queue = set(), [p for p in (stage.ROOT / "runtime").glob("**/*.*js")
                                if p.parent.name in ("runtime", "index")]
        while queue:
            path = queue.pop()
            for target in re.findall(r"(?:from|import)\s+'(\.[^']+)'", path.read_text()):
                found = (path.parent / target).resolve()
                if found.parent == stage.ROOT / "deploy/provision" and found.name not in wanted:
                    wanted.add(found.name)
                    if found.suffix == ".mjs":
                        queue.append(found)
        self.assertGreaterEqual(wanted, {"mysql-endpoint.mjs", "provider-caps.mjs"})
        self.assertLessEqual(wanted, set(stage.DEPLOY_FILES))

    def test_every_arm_keeps_logs_and_times_statements(self):
        with patch.dict(os.environ, {"THROWAWAY": "1"}):
            for profile in ("prefetch", "placement"):
                for cfg in self.cfg(profile).values():
                    self.assertEqual(cfg["vars"]["DB_CLOCK_TICK"], "on")
                    self.assertEqual(cfg["observability"], dict(enabled=True, head_sampling_rate=1))
                    text = stage.packed_config(cfg)
                    self.assertIn("[observability]\nenabled = true\nhead_sampling_rate = 1\n[vars]", text)


class StoreReplayTests(unittest.TestCase):
    def test_real_guest_step_without_network(self):
        env = R.arm.child_env("https://sample.lab.workers.dev", "uncached", 1, "1")
        with patch.dict(os.environ, env, clear=True):
            spec = R.importlib.util.spec_from_file_location("load", R.arm.LOAD)
            load = R.importlib.util.module_from_spec(spec)
            spec.loader.exec_module(load)
        load.MAX_REQUESTS = 3
        load.products = lambda: [{"permalink": "/product/one"}]
        replies = [dict(code=c, body=b"private", h={"cf-ray": "deadbeef12345678-ORD"},
                        t0=1, s=0.01) for c in (200, 502, 429)]
        load.req = Mock(side_effect=replies)
        with patch.object(C, "cpu_ticks", side_effect=[(100, 40), (200, 40)]):
            result = R.observe(load, 1)
        self.assertEqual(load.req.call_count, 3)
        for call in load.req.call_args_list:
            self.assertIn("nocache=", call.args[1])
        self.assertTrue(result["quota_stop"])
        self.assertTrue(result["client_saturated"])
        self.assertEqual(result["errors_5xx"][0]["status"], 502)
        self.assertEqual(result["errors_5xx"][0]["ray_hash"], reply()["ray_hash"])
        self.assertNotIn("private", json.dumps(result))
        self.assertNotIn("deadbeef", json.dumps(result))
        self.assertEqual(R.arm.cell_from((0, json.dumps(result).encode())), [10, 10, 3, 1, 1, 0])

    def test_six_cells(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d, "out")
            args = ["--site", "sample", "--sub", "lab", "--out", str(out)]
            payload = dict(steps=[dict(status={"200": 120}, requests=120, p4xx={},
                                      answered=dict(n=120, p50=0.5, p95=0.7))],
                           quota_stop=False, errors_5xx=[], client_saturated=False)
            proc = Mock(returncode=0, stdout=json.dumps(payload).encode())
            with patch.object(R.subprocess, "run", return_value=proc) as run, \
                    patch("sys.stdout", new_callable=io.StringIO):
                self.assertEqual(R.main(args), 0)
                run.assert_not_called()
                self.assertFalse(out.exists())
                self.assertEqual(R.main(args + ["--run"]), 0)
                self.assertEqual(run.call_count, 6)
                cells = list(R.arm.L.cells())
                for (route, count), call in zip(cells, run.call_args_list):
                    self.assertEqual(call.kwargs["env"], R.arm.child_env(
                        "https://sample.lab.workers.dev", route, count, "1"))
                self.assertEqual((out / "latency.txt").read_text().splitlines(),
                                 [f"cell {route} {count} 500 700 120 0 0 0" for route, count in cells])
                with self.assertRaises(FileExistsError):
                    R.main(args + ["--run"])

    def test_timeout_and_environment_refusal(self):
        with self.assertRaises(ValueError):
            R.child("https://sample.lab.workers.dev", "browse", 100)
        with tempfile.TemporaryDirectory() as d:
            out = Path(d, "out")
            with patch.object(R.subprocess, "run", side_effect=R.subprocess.TimeoutExpired("cmd", 1)) as run, \
                    patch("sys.stdout", new_callable=io.StringIO):
                self.assertEqual(R.main(["--site", "sample", "--sub", "lab", "--out", str(out), "--run"]), 1)
                run.assert_called_once()
            self.assertEqual((out / "latency.txt").read_text(), "state ARM_FAILED\n")
            self.assertTrue(json.loads((out / "evidence.jsonl").read_text())["timeout"])


if __name__ == "__main__":
    unittest.main()
