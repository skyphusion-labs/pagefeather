#!/usr/bin/env python3
"""pagefeather#4317. load-job.sh and records.py on stand-ins: a local git repository with a fake load.py, and
stub curl and vmstat. It proves the decision paths, not a live site."""
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.dirname(HERE)
ROOT = os.path.dirname(os.path.dirname(TOOL))
sys.path.insert(0, TOOL)
import records  # noqa: E402

FAKE_LOAD = '''import json, os, time
mode, level = os.environ["LOAD_MODE"], int(os.environ["LEVELS"])
with open(os.environ["CALLS"], "a") as f:
    f.write("%s %d setup=%s seconds=%s woo=%s\\n" % (mode, level, os.environ["SETUP"], os.environ["SECONDS"], os.environ["WOO"]))
if os.environ.get("EMPTY_PATTERNS"):
    open(os.path.join(os.environ["BOX_ROOT"], "patterns"), "w").close()
if os.environ.get("UNREADABLE"):
    locked = os.path.join(os.path.dirname(os.environ["ERRLOG"]), "locked")
    if not os.path.exists(locked):
        open(locked, "w").close()
        os.chmod(locked, 0)
bad = os.environ.get("FAIL_STEP") == "%s-%d" % (mode, level)
with open(os.environ["ERRLOG"], "a") as f:
    f.write(json.dumps({"users": level, "k": "browse", "c": 503, "t0": 1798070400.0, "s": 1.5, "h": {"cf-ray": "abc123-LAX"}}) + "\\n")
if os.environ.get("LEAK"):
    print(os.environ["ADMIN_PASSWORD"])
print(json.dumps({"steps": [{"requests": 10, "errors": 10 if bad else 1}]}))
'''
CURL = '''#!/bin/bash
echo "$*" >> "$CALLS.curl"
case "$*" in
  *_activate*) printf '%s' "${ACT_ANSWER-{\\"out\\":\\"{\\\\\\"active\\\\\\":true,\\\\\\"installed\\\\\\":true}\\"}}" ;;
  *) printf '%s' "${STORE_CODE-200}" ;;
esac
'''
VMSTAT = '''#!/bin/bash
echo " r  b   swpd   free   buff  cache   si   so    bi    bo   in   cs us sy id wa st                 UTC"
echo " 1  0      0      1      1      1    0    0     0     0    1    1 40  7 53  0  0 2026-12-24 00:00:01"
'''
# The stand-in makes its own dummy values, so this test holds none and writes none.
MAKE_CREDS = '''umask 077
printf 'B=%s\\nADMIN_PASSWORD=Admin%05d%05d\\nSPIKE_TOKEN=Spike%05d%05d\\n' "$1" $RANDOM $RANDOM $RANDOM $RANDOM > "$2"
'''
# Puts one character at the end of one value, as written.
APPEND = '''while IFS= read -r l; do case $l in "$1="*) printf '%s%s\\n' "$l" "$2" ;; *) printf '%s\\n' "$l" ;; esac; done < "$3" > "$3.new"
mv "$3.new" "$3"
'''


class Job(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d, True)
        repo = os.path.join(self.d, 'repo')
        os.makedirs(os.path.join(repo, 'tests', 'load'))
        os.makedirs(os.path.join(repo, 'tools', 'mysql-live'))
        with open(os.path.join(repo, 'tests', 'load', 'load.py'), 'w') as f:
            f.write(FAKE_LOAD)
        shutil.copy(os.path.join(TOOL, 'records.py'), os.path.join(repo, 'tools', 'mysql-live'))
        git = ['git', '-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null']
        for args in (['init', '-q'], ['add', '-A'], ['commit', '-qm', 'x']):
            subprocess.run(git + args, check=True)
        self.sha = subprocess.run(git + ['rev-parse', 'HEAD'], check=True, capture_output=True, text=True).stdout.strip()
        self.bin, self.rt = os.path.join(self.d, 'bin'), os.path.join(self.d, 'root')
        os.makedirs(self.bin)
        os.makedirs(self.rt)
        for name, text in (('curl', CURL), ('vmstat', VMSTAT), ('timeout', '#!/bin/bash\nshift 3\nexec "$@"\n')):
            path = os.path.join(self.bin, name)
            with open(path, 'w') as f:
                f.write(text)
            os.chmod(path, 0o755)
        self.repo = repo

    def run_job(self, sha=None, site='https://site1.acct.workers.dev', bad=None, **env):
        with open(os.path.join(TOOL, 'load-job.sh')) as f:
            text = f.read().replace('\nPF_SHA=__PF_SHA__\n', '\nPF_SHA=%s\n' % (sha or self.sha))
        job = os.path.join(self.d, 'job.sh')
        with open(job, 'w') as f:
            f.write(text)
        creds = os.path.join(self.rt, 'creds.env')
        subprocess.run(['bash', '-c', MAKE_CREDS, 'make-creds', site, creds], check=True)
        if bad:  # one character outside the safe set, at the end of one value
            subprocess.run(['bash', '-c', APPEND, 'append', bad[0], bad[1], creds], check=True)
        made = dict(line.split('=', 1) for line in self.read(creds).splitlines())
        if bad:
            self.assertTrue(made[bad[0]].endswith(bad[1]), 'the bad character did not reach the file')
        self.calls = os.path.join(self.d, 'calls')
        full = dict(PATH=self.bin + ':' + os.environ['PATH'], BOX_ROOT=self.rt, PF_REPO_URL=self.repo, CALLS=self.calls, ACT_PAUSE_S='0', **env)
        r = subprocess.run(['bash', job], env=full, capture_output=True, text=True, timeout=120)
        self.token = made['SPIKE_TOKEN']
        for value in (made['ADMIN_PASSWORD'], self.token):
            self.assertGreaterEqual(len(value), 15)
            self.assertNotIn(value, r.stdout + r.stderr)
        return r

    def read(self, path):
        try:
            with open(path) as f:
                return f.read()
        except FileNotFoundError:
            return ''

    def out(self, name):
        with tarfile.open(os.path.join(self.rt, 'out', 'out.tgz')) as t:
            return t.extractfile('./' + name).read().decode()

    def test_activates_then_runs_six_steps_and_records_four_fields(self):
        r = self.run_job()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.read(self.calls).splitlines(), [
            'cached-sbjs 1 setup=1 seconds=60 woo=1', 'cached-sbjs 100 setup=0 seconds=60 woo=1', 'cached 1 setup=0 seconds=60 woo=1',
            'cached 100 setup=0 seconds=60 woo=1', 'nocache 1 setup=0 seconds=60 woo=1', 'nocache 100 setup=0 seconds=60 woo=1'])
        curls = self.read(self.calls + '.curl')
        self.assertIn('_activate?plugin=woocommerce/woocommerce.php', curls)
        self.assertNotIn(self.token, curls)
        rows = [json.loads(x) for x in self.out('errors.jsonl').splitlines()]
        self.assertEqual(len(rows), 6)
        for row in rows:
            self.assertEqual((row['status'], row['request_id'], row['client_cpu_pct'], row['answered_utc']), (503, 'abc123-LAX', 47, '2026-12-24 00:00:01'))

    def refused(self, code, **kw):
        r = self.run_job(**kw)
        self.assertEqual(r.returncode, code, r.stdout + r.stderr)
        return r

    def test_no_load_before_woocommerce_is_active_and_read_back(self):
        self.refused(13, ACT_ANSWER='{"out":"{}"}')
        self.assertEqual(self.read(self.calls), '')
        shutil.rmtree(self.rt)
        os.makedirs(self.rt)
        self.refused(14, STORE_CODE='404')
        self.assertEqual(self.read(self.calls), '')

    def test_refuses_a_bad_commit_and_another_site(self):
        self.refused(9, sha='main')
        self.refused(9, site='https://example.com')
        self.assertEqual(self.read(self.calls + '.curl'), '')

    def test_stops_when_every_request_of_a_step_fails_and_keeps_the_records(self):
        self.refused(22, FAIL_STEP='cached-1')
        self.assertEqual(len(self.read(self.calls).splitlines()), 3)
        self.assertEqual(len(self.out('errors.jsonl').splitlines()), 3)

    def test_ships_nothing_when_a_secret_is_in_the_output(self):
        self.refused(23, LEAK='1')
        self.assertFalse(os.path.exists(os.path.join(self.rt, 'out', 'out.tgz')))

    def test_empty_patterns_prevent_success(self):
        self.refused(23, EMPTY_PATTERNS="1")
        self.assertFalse(os.path.exists(os.path.join(self.rt, "out", "out.tgz")))

    def test_ships_nothing_when_the_scan_cannot_read_a_file(self):
        # A real read error from grep: one staged file has mode 0.
        r = self.refused(23, UNREADABLE='1')
        self.assertFalse(os.path.exists(os.path.join(self.rt, 'out', 'out.tgz')))
        self.assertIn('the secret scan failed (grep exit 2); nothing shipped', r.stdout)

    def test_refuses_a_value_outside_the_safe_set_before_the_job_starts(self):
        # A space, a plus, an ampersand, a quote and a backslash: each has another written form somewhere.
        for name in ('ADMIN_PASSWORD', 'SPIKE_TOKEN'):
            for char in (' ', '+', '&', '"', '\\'):
                shutil.rmtree(self.rt)
                os.makedirs(self.rt)
                r = self.refused(9, bad=(name, char))
                self.assertIn(name + ' has a character outside', r.stdout)
                self.assertEqual(self.read(self.calls + '.curl'), '')

    def test_the_dummy_values_have_a_fixed_length(self):
        # RANDOM as an ordinary variable with a small number, the case that was too short.
        path = os.path.join(self.d, 'small.env')
        subprocess.run(['bash', '-c', 'unset RANDOM; RANDOM=7\n' + MAKE_CREDS, 'make-creds', 'x', path], check=True)
        self.assertEqual([len(line.split('=', 1)[1]) for line in self.read(path).splitlines()[1:]], [15, 15])


class Join(unittest.TestCase):
    def records(self):
        return [dict(request_id='abc123-LAX', status=503, client_cpu_pct=47), dict(request_id='fff999-LAX', status=500, client_cpu_pct=1)]

    def test_takes_the_log_line_and_connection_state_and_says_when_it_cannot(self):
        events = [
            {'$metadata': {'requestId': 'r1', 'rayId': 'abc123'}, '$workers': {'outcome': 'ok', 'event': {'response': {'status': 503}}}},
            {'$metadata': {'requestId': 'r1'}, 'source': {'@event': 'mysql-direct-failure', 'reason': 'query_failed', 'errno': 1226}},
        ]
        one, two = records.join(self.records(), events)
        self.assertEqual(one['worker_log'], {'log_request_id': 'r1', 'outcome': 'ok', 'status': 503})
        self.assertEqual(one['db_state'], [{'reason': 'query_failed', 'errno': 1226}])
        self.assertEqual((two['worker_log'], two['db_state']), ('not found', 'could not measure'))

    def test_exit_code_says_a_record_is_incomplete(self):
        with tempfile.TemporaryDirectory() as d:
            errors = os.path.join(d, 'errors.jsonl')
            with open(errors, 'w') as f:
                f.write(''.join(json.dumps(x) + '\n' for x in self.records()))
            events = [{'$metadata': {'requestId': 'r1', 'rayId': 'abc123'}}]
            args = ['join', '--errors', errors, '--service', 's', '--from', '1', '--to', '2']
            self.assertEqual(records.main(args + ['--out', os.path.join(d, 'a')], query=lambda body: events), 1)
            events.append({'$metadata': {'requestId': 'r2', 'rayId': 'fff999'}})
            self.assertEqual(records.main(args + ['--out', os.path.join(d, 'b')], query=lambda body: events), 0)
            self.assertEqual(os.stat(os.path.join(d, 'b')).st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()
