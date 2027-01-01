#!/usr/bin/env python3
"""A failed site add explains itself after the box is gone (#4185, #4787).

The add log stays on the box. Only the box log line leaves it: a class word, a step word, the seconds, and for a site wait the last
HTTP code and a reason word. This file runs the real functions of box-job.sh, then the real COLLECT functions on their output.
Run: python3 -I tests/conformance/round/add_cause_test.py"""
import os
import re
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.dont_write_bytecode = True
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))
import classify as C  # noqa: E402
import results as R  # noqa: E402
sys.path.insert(0, os.path.join(ROOT, "tests", "ci"))
import readme_conformance as RC  # noqa: E402


def read(*p):
    with open(os.path.join(ROOT, *p), encoding="utf-8") as f:
        return f.read()


BOX = read("tests", "conformance", "box-job.sh")
BOXPATH = os.path.join(ROOT, "tests", "conformance", "box-job.sh")


def fn(name, text=None):
    """The source of one shell function: a one-liner, or up to the first line that is only a closing brace."""
    lines = (text if text is not None else BOX).split("\n")
    for i, l in enumerate(lines):
        if l.startswith(name + "() {"):
            if re.search(r"}\s*(#.*)?$", l) and l.count("{") == l.count("}"):
                return l
            for j in range(i + 1, len(lines)):
                if lines[j].startswith("}"):
                    return "\n".join(lines[i:j + 1])
    raise AssertionError("no function %s" % name)


def bash(script, *args, want_rc=0):
    r = subprocess.run(["/bin/bash", "-c", script, "t"] + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != want_rc or "command not found" in r.stderr:
        raise AssertionError("bash rc %d: %s" % (r.returncode, r.stderr))
    return r.stdout


def on_log(name, text):
    with tempfile.NamedTemporaryFile("w", suffix=".log", delete=False) as f:
        f.write(text)
    try:
        return bash(fn(name) + "\n" + name + ' "$1"', f.name).strip()
    finally:
        os.unlink(f.name)


BODY = "https://secret-host.example.net/p?tok=SECRETcanary_q7Wm2"
WAIT = "the site did not answer in 300 s; last: HTTP "
# (script, the text the script holds, the stop line it prints, the class word)
STOPS = [
    ("deploy/deploy.sh", "deploy: the upload failed; the deploy stops", "deploy: the upload failed; the deploy stops", "upload"),
    ("deploy/wfp/site.sh", "the dispatcher did not deploy to $ORIGIN:", "the dispatcher did not deploy to https://wp-s.example.workers.dev:", "upload"),
    ("deploy/wfp/lib.sh", "is not on the account after deploy (API", "dispatcher wp-s is not on the account after deploy (API 404); not waiting for the site", "upload"),
    ("deploy/wfp/site.sh", "the user Worker is UPLOADED but not routed, and its query-string redaction did NOT read back", "site s: the user Worker is UPLOADED but not routed, and its query-string redaction did NOT read back, so its logs are now OFF; the add stops", "redact"),
    ("deploy/wfp/site.sh", "is DEPLOYED, but its query-string redaction did NOT read back", "site s: the dispatcher wp-s is DEPLOYED, but its query-string redaction did NOT read back, so its logs are now OFF", "redact"),
    ("deploy/wfp/site.sh", "is DEPLOYED, but its query-string redaction did NOT read back", "site s: the cron-only copy wp-s is DEPLOYED, but its query-string redaction did NOT read back, so its logs are now OFF", "redact"),
    ("deploy/wfp/lib.sh", "the site did not answer in ${cap} s; last: HTTP $code", WAIT + "000, body: ", "unreachable"),
    ("deploy/wfp/lib.sh", "the dispatcher answered $code $err: a configuration fault", "the dispatcher answered 500 bad-entry: a configuration fault, not a delay (x)", "unreachable"),
    ("deploy/wfp/lib.sh", "a fault in the site script, not a cold boot", "the dispatcher answered 502 dispatch for 120 s: a fault in the site script, not a cold boot (x)", "unreachable"),
    ("deploy/deploy.sh", "deploy: the WordPress install failed; the deploy stops", "deploy: the WordPress install failed; the deploy stops", "install"),
    ("deploy/deploy.sh", "deploy: the WordPress install failed (WooCommerce did not activate)", "deploy: the WordPress install failed (WooCommerce did not activate); the deploy stops", "install"),
    ("deploy/wfp/site.sh", "WordPress install or WooCommerce activation failed at $ORIGIN", "site s: WordPress install or WooCommerce activation failed at " + BODY + " (deploy/install.sh); stopping", "install"),
    ("deploy/deploy.sh", "build.sh failed:", "build.sh failed:", "build-failed"),
    ("deploy/deploy.sh", "prepare.sh failed: the loader was not rebuilt", "prepare.sh failed: the loader was not rebuilt", "build-failed"),
    ("deploy/deploy.sh", "opcache.sh failed; last lines of build/opcache.log:", "opcache.sh failed; last lines of build/opcache.log:", "build-failed"),
    ("deploy/wfp/lib.sh", "opcache.sh failed:", "opcache.sh failed:", "build-failed"),
    ("deploy/wfp/site", "b-dosql is not built (run up.sh, or BUILD=1)", "b-dosql is not built (run up.sh, or BUILD=1)", "build-failed"),
    ("deploy/wfp/lib.sh", "is not an approach A build", "KIND=a: the build in /x is not an approach A build", "build-failed"),
    ("deploy/deploy.sh", "the remote assets check refused $CONF", "the remote assets check refused /x/wrangler.toml", "build-failed"),
    ("deploy/wfp/lib.sh", "the shared Terraform outputs did not read (terraform output -json failed)",
     "the shared Terraform outputs did not read (terraform output -json failed):", "terraform"),
    ("deploy/wfp/lib.sh", "the shared Terraform outputs did not read (the answer is not a JSON object)",
     "the shared Terraform outputs did not read (the answer is not a JSON object)", "terraform"),
    ("deploy/wfp/lib.sh", "bundle size: missing ", "bundle size: missing build/site.zip (build first)", "build-failed"),
    ("deploy/wfp/lib.sh", "is over the %.0f MiB gate", "bundle size: 63.00 MiB is over the 62 MiB gate (Worker limit 64 MiB): x", "build-failed"),
    ("deploy/wfp/site", "ADDED, but the post-install check FAILED", "site add s: ADDED, but the post-install check FAILED (read it above). The site is up at " + BODY, "post-check"),
    ("deploy/wfp/site", "not every part is there after the add:", "site s: not every part is there after the add:", "incomplete"),
    ("deploy/wfp/site", "already exists, in part or in full; nothing was changed:", "site s already exists, in part or in full; nothing was changed:", "refused"),
    ("deploy/wfp/site", "not every part could be read, so nothing was changed:", "site s: not every part could be read, so nothing was changed:", "refused"),
    ("deploy/wfp/site", "bad site name '$s'", "bad site name 'X': lower case", "refused"),
    ("deploy/wfp/site.sh", "the shared stack has no kv_namespace_id output", "site.sh up s: the shared stack has no kv_namespace_id output (run deploy/wfp/up.sh first); nothing was changed", "terraform"),
    ("deploy/wfp/site.sh", "terraform init or the workspace select failed", "site s: terraform init or the workspace select failed (read the error above); nothing was made by this step", "terraform"),
    ("deploy/wfp/site", "the workspace list could not be read", "site s: the workspace list could not be read (terraform init or workspace list failed); nothing was changed", "terraform"),
    ("deploy/wfp/r2-name-retry.sh", "the R2 bucket name is still blocked (code 10073)", "the R2 bucket name is still blocked (code 10073) after 90 s; run the add again", "terraform"),
    ("deploy/wfp/site.sh", "the grants guard could not read the grants", "site s: the grants guard could not read the grants (HTTP status above); REFUSED, nothing was installed", "grants-other"),
    ("deploy/wfp/site", "terraform init of the shared root failed (read the error above); nothing was changed",
     "site add: terraform init of the shared root failed (read the error above); nothing was changed", "terraform"),
    ("deploy/wfp/site", "terraform init of the site root failed", "site s: terraform init of the site root failed (read the error above); stopping before any change", "terraform"),
    ("deploy/wfp/site", "its workspace could not be selected", "site s: its workspace could not be selected; stopping before any change", "terraform"),
    ("deploy/lib/tf-init.sh", "failed after $i attempts (registry or network error); giving up",
     "tf_init: terraform init in /x/deploy/terraform failed after 4 attempts (registry or network error); giving up", "terraform"),
    ("deploy/lib/tf-init.sh", "and it is not a registry or network error; not retried",
     "tf_init: terraform init in /x/deploy/terraform failed (status 1) and it is not a registry or network error; not retried", "terraform"),
    ("deploy/wfp/lib.sh", "the PHP engine cannot be resolved", "the PHP engine cannot be resolved", "build-failed"),
    # our own refusals that hold the text MySQL: the last-line fallback read them as mysql
    ("deploy/deploy.sh", "mysql_transport_changed: the serving version changed.", "mysql_transport_changed: the serving version changed. Check the current deployment before retrying.", "refused"),
    ("deploy/deploy.sh", "mysql_transport_refused:", "mysql_transport_refused: check the transport inputs. Use only Hyperdrive for deployment. x MySQL", "refused"),
    ("deploy/deploy.sh", "mysql_stage_refused:", "mysql_stage_refused: check the direct staging inputs, external MySQL", "refused"),
    ("deploy/deploy.sh", "mysql_budget_refused:", "mysql_budget_refused: the connection limits were not accepted. No configuration was printed.", "refused"),
    ("deploy/wfp/site", "KIND=a has no scheduled snapshot", "KIND=a has no scheduled snapshot (the data is the owner's MySQL): SNAPSHOT_CRON is refused", "refused"),
    ("deploy/lib/apply-retry.sh", "A Hyperdrive config named like this site already exists",
     "  A Hyperdrive config named like this site already exists in the account (x). delete it (docs/guide/start-here-mysql.md, step 4).", "refused"),
]
LEFT = ("\ndeploy stopped (exit 1) AFTER Terraform made the data plane for s (a): the Terraform state is still there:\n"
        "  the D1 database, the Durable Object or Hyperdrive config for this variant.\n  Run the deploy again to carry on.\n")


class Class(unittest.TestCase):
    def test_each_stop_line_has_its_word_and_the_script_still_prints_it(self):
        for script, src, line, word in STOPS:
            with self.subTest(line=line):
                self.assertIn(src, read(*script.split("/")))
                self.assertEqual(on_log("add_log_class", "noise\n" + line + "\n"), word)
                # site add's own last line and deploy.sh's left-behind block come after: they do not hide the word
                self.assertEqual(on_log("add_log_class", line + "\nsite s: the add failed after its Hyperdrive config was made; run deploy/wfp/site remove s\n" + LEFT), word)

    def test_a_trailer_does_not_hide_the_last_line(self):
        err = " X [ERROR] A request to the Cloudflare API failed.\n"
        self.assertEqual(on_log("add_log_class", err + "site s: the add failed after its Hyperdrive config was made; run x\n"), "wrangler")
        self.assertEqual(on_log("add_log_class", err + LEFT), "wrangler")
        self.assertEqual(on_log("add_log_class", LEFT), "empty")

    def test_foreign_text_before_our_stop_line_does_not_pick_the_word(self):
        fake = WAIT + "000, body: \n"
        self.assertEqual(on_log("add_log_class", fake + "deploy: the WordPress install failed; the deploy stops\n"), "install")
        self.assertEqual(on_log("add_log_class", "install failed: the site said: deploy: the upload failed\n"), "other")
        # after a build header comes the tail of a third-party build log: it is not read
        self.assertEqual(on_log("add_log_class", "build.sh failed:\n" + fake), "build-failed")
        self.assertEqual(on_log("add_log_cause", "== build\nbuild.sh failed:\n== install\n" + fake), "step=build")

    def test_a_wait_line_with_text_in_its_body_is_unreachable_not_timeout_or_mysql(self):
        self.assertEqual(on_log("add_log_class", WAIT + "503, body: mysql timeout [error] \n"), "unreachable")


HEADERS = [
    ("== build b-dosql (runtime)", "build"),
    ("== terraform: MySQL box for s (h)", "data-plane"),
    ("== terraform: a data plane for s (enam)", "data-plane"),
    ("== site s: data plane and site map entry (workspace s)", "data-plane"),
    ("== site s: user Worker site-s in ns", "user-upload"),
    ("== deploy", "user-upload"),
    ("== site s: dispatcher wp-s, with the scheduled snapshot of this site (#533)", "dispatcher"),
    ("== site s: dispatcher wp-s (kind a: no scheduled snapshot)", "dispatcher"),
    ("== site s: phase B, routed by the shared d and this site's Custom Domain h", "dispatcher"),
    ("== site s: its cron-only copy wp-s (no route, no workers.dev), for the scheduled snapshot (#533)", "dispatcher"),
    ("== site s: wait for https://h (the site itself, lib.sh wait_site), then install", "site-wait"),
    ("  the site answered HTTP 403 after 0 s", "install"),
    ("== site s: install WordPress, then activate WooCommerce (x)", "install"),
    ("== grants guard", "grants-guard"),
    ("== install", "install"),
    ("== activate WooCommerce", "install"),
    ("== measure", "measure"),
    ("site s: up at https://h", "artifact"),
    ("site check https://h (kind b-dosql, WooCommerce 1)", "site-check"),
    ("site add s: ADDED, but the post-install check FAILED (read it above).", "site-check"),
]


class Step(unittest.TestCase):
    def test_each_header_names_its_step_and_the_last_one_wins(self):
        for line, step in HEADERS:
            with self.subTest(line=line):
                self.assertEqual(on_log("add_log_cause", "== build\n" + line + "\nnoise\n"), "step=" + step)
        self.assertEqual(on_log("add_log_cause", "bad input\n"), "step=none")
        self.assertEqual(on_log("add_log_cause", ""), "step=none")

    def test_a_remove_after_the_add_does_not_move_the_step(self):
        self.assertEqual(on_log("add_log_cause", "== grants guard\n" + REMOVE), "step=grants-guard")

    def test_a_kind_a_grants_refusal_is_the_grants_guard_step(self):
        # site.sh runs the guard with no header, after the site answered; then site add removes every part
        site_sh = read("deploy", "wfp", "site.sh")
        for src in ("the grants guard could not read the grants", "the MySQL user is REFUSED (the grants guard"):
            self.assertIn(src, site_sh)
        for guard, rc, word in [
            (["grants guard: GET /_sqlimport?grants=1 answered HTTP 404 after 10 tries; x-wfp-error: no-site; body: x",
              "site s: the grants guard could not read the grants (HTTP status above); REFUSED, nothing was installed"], 2, "grants-404"),
            (["grants guard: a grant on the schema x, not MYSQL_DATABASE y", "site s: the MySQL user is REFUSED (the grants guard, #1545); nothing was installed"], 2, "grants-other"),
        ]:
            log = ANSWERED + "\n".join(guard) + "\nsite s: removing every part made so far\n" + REMOVE + "site add s: REFUSED (x); every part was removed\n"
            jf, _box = real_addsite(log, rc)
            self.assertRegex(jf[0], r"class=%s step=grants-guard secs=" % word)
            for line in guard:   # each line alone names the step
                self.assertEqual(on_log("add_log_cause", ANSWERED + line + "\n" + REMOVE), "step=grants-guard", line)
        self.assertEqual(on_log("add_log_cause", ANSWERED + "  grants guard: the MySQL user reaches wpdb only\n"), "step=install")

    def test_the_site_wait_gives_the_http_code_and_a_reason_word(self):
        for tail, want in [
            ("000, body: ", "http=000 reason=none"),
            ("404, x-wfp-error no-site, body: No site", "http=404 reason=no-site"),
            ("404, x-wfp-error not-deployed, body: x", "http=404 reason=not-deployed"),
            ("503, x-wfp-error moving, body: x", "http=503 reason=moving"),
            ("403, Cloudflare edge error code: 1104, body: error code: 1104", "http=403 reason=edge-error"),
            ("404, x-wfp-error " + "SECRETcanary_q7Wm2, body: x", "http=404 reason=other"),
            ("522, body: " + BODY + ", x-wfp-error no-site, Cloudflare edge error code: 1", "http=522 reason=none"),
        ]:
            with self.subTest(tail=tail):
                self.assertEqual(on_log("add_log_cause", WAIT + tail + "\n  if the Advanced Certificate for h is still issuing, re-run\n"), "step=site-wait " + want)
        self.assertEqual(on_log("add_log_cause", "the dispatcher answered 500 bad-entry: a configuration fault (x)\n"), "step=site-wait http=500 reason=bad-entry")
        self.assertEqual(on_log("add_log_cause", "the dispatcher answered 502 dispatch for 120 s: a fault (x)\n"), "step=site-wait http=502 reason=dispatch")


ANSWERED = "== site s: wait for https://h (the site itself)\n  the site answered HTTP 403 after 0 s\n"
# the headers of the remove that site add runs after a refusal
REMOVE = ("== site s: dispatcher wp-s (the hostname first)\n== site s: user Worker site-s\n"
          "== site s: phase B, detach the Custom Domain h first\n== site s: its cron-only copy wp-s (#533)\n")


def real_wait_log():
    """The output of the real wait_site of this tree, with a curl that never answers."""
    lib = read("deploy", "wfp", "lib.sh")
    src = "\n".join(fn(n, lib) for n in ("site_wait_cap", "site_gate_body", "edge_error_code", "wait_site"))
    r = subprocess.run(["/bin/bash", "-c", "set -u\n" + src + "\nwait_now() { echo $N; }\nwait_sleep() { N=$((N + $1)); }\nN=0\ncurl() { printf 000; return 28; }\n"
                        "wait_site https://wp-s.example.workers.dev"], capture_output=True, text=True, timeout=120, env={"PATH": os.environ["PATH"], "SITE_WAIT_STEP": "100"})
    assert r.returncode == 1, r.stderr
    return "== site s: wait for https://wp-s.example.workers.dev (the site itself, lib.sh wait_site), then install\n" + r.stdout + r.stderr


def real_addsite(log_text, rc, site="cqol7xwb05a", class1="", before="", drop_log=False, after="", refused=None, got=None):
    """The real addsite with a deploy that prints log_text and exits rc. Returns (the jobfail lines, the box log lines).
    A good add goes through the real register_site_values: with no sensitive output by default, so no terraform read. refused is a made
    site value that the #5200 check refuses (the job then ends with 27). got, a dict, gets the finalize-values.txt text."""
    d = tempfile.mkdtemp()
    with open(os.path.join(d, "deploy.out"), "w") as f:
        f.write(log_text)
    funcs = "\n".join(fn(n) for n in ("jobfail", "add_log_class", "add_log_cause", "addval", "regname", "vet_fail", "vet_stop", "register_site_values", "addsite"))
    script = funcs + r'''
ROOT=$1; O=$1; PFD=$1; S=$5; SITE_SENSITIVE=""; C=c; SITE_WP=$3; SITE_KIND=b-dosql; ARMS=wp; TS=""; ADDED=""; ADDOK=""; ADD_PLAIN=1; ADD_CLASS1=$4
want_arm() { return 0; }; store_needed() { return 0; }; resources_add() { :; }; mysql_tier() { return 1; }; standalone() { return 1; }
log() { printf '2026-12-26T19:36:27Z %s\n' "$*" >> "$ROOT/box.log"; }
deploy_site() { cat "$ROOT/deploy.out"; ''' + ('rm -f "$ROOT/add-$1.log"; ' if drop_log else "") + r'''return ''' + str(int(rc)) + r'''; }
''' + ('SITE_SENSITIVE=admin_password; tmo() { shift; "$@"; }; tf_out() { echo \'' + refused + '\'; }\n' if refused else "") + before + r'''
addsite "$3" wp
''' + after + r'''
true
'''
    def lines(n):
        p = os.path.join(d, n)
        return open(p).read().splitlines() if os.path.exists(p) else []

    try:
        bash(script, d, BOXPATH, site, class1, os.path.join(ROOT, "tests", "conformance"), want_rc=27 if refused else 0)
    finally:
        # that file takes the stderr of register_site_values: a function that the list above lacks can show only there
        values = "\n".join(lines("finalize-values.txt"))
        assert "command not found" not in values, values
    if got is not None:
        got["values"] = values
    return lines("jobfail.txt"), lines("box.log")


class ToTheIssue(unittest.TestCase):
    """The #4787 case, whole: real wait_site, real addsite, the box log filter, COLLECT classify, the issue and the results row."""

    @classmethod
    def setUpClass(cls):
        cls.jf, cls.box = real_addsite(real_wait_log(), 1)
        cls.failed = "2026-12-26T19:36:27Z job FAILED: %s;arm upgrade: no upgrade-after.json;" % cls.jf[0]

    def test_the_box_line_names_class_step_seconds_code_and_reason(self):
        self.assertEqual(len(self.jf), 1)
        self.assertRegex(self.jf[0], r"^site add cqol7xwb05a failed \(exit 1\) class=unreachable step=site-wait secs=[0-9]+ http=000 reason=none$")
        self.assertIn("2026-12-26T19:36:27Z " + self.jf[0], self.box)   # logged at once: the line is out even if the box dies later
        self.assertNotIn("workers.dev", "\n".join(self.jf))

    def test_the_stream_filter_ships_both_lines_unchanged(self):
        import boxlog_ship as S
        for line in ("2026-12-26T19:36:27Z " + self.jf[0], self.failed):
            self.assertEqual(S.filter_line(line, []), (line, "ok"))

    def test_the_issue_line_and_the_results_row_carry_the_words(self):
        end = C.classify_end({"scan": "release", "status": "FAILED", "arms": ["upgrade"], "arm_secs": 1800, "kind": "b-dosql",
                              "files": {"job.log": ("\n".join(self.box) + "\n" + self.failed + "\nfinalize start (job rc 22)\n").encode(), "conditions.txt": b""}})
        self.assertEqual((end["end"], end["code"]), ("defect", "JOB_FAILED"))
        self.assertTrue(end["line"].startswith(self.jf[0] + ";arm upgrade: no upgrade-after.json"[:C.LINE_LEN - len(self.jf[0])]), end["line"])
        self.assertEqual(end["line"], C.safe_line(end["line"]))
        self.assertEqual(R._failed_result("JOB_FAILED", None, end["line"]), "**STOP, box failed: JOB_FAILED; site add unreachable at step site-wait.**")
        self.assertIsNotNone(re.fullmatch(R._RESULT[-1], R._failed_result("JOB_FAILED", {"expected": 1, "unexpected": 0, "total": 1}, end["line"])))

    def test_the_longest_line_is_not_cut_in_its_fixed_fields(self):
        item = "site add cqol7xwb05a failed (exit 255) class=build-failed step=grants-guard secs=1234567 http=000 reason=not-deployed"
        line = "2026-12-26T19:36:27Z job FAILED: install x exit 1;%s class1=grants-other;" % item
        out = C.add_first(line)
        self.assertTrue(C.safe_line(out).startswith(item), out)
        self.assertEqual(C.add_words(C.safe_line(out)), ("build-failed", "grants-guard"))

    def test_the_stream_line_of_a_lost_box_puts_the_add_first(self):
        import collect as K
        real, K._stream_clean = K._stream_clean, lambda *a: True
        try:
            for text in (self.failed, "2026-12-26T19:36:27Z " + self.jf[0]):
                line, code = K._stream_pick([(0, 0, text)], "stem", None, None)
                self.assertTrue(line.startswith(self.jf[0]), line)
                self.assertIsNone(code)
        finally:
            K._stream_clean = real

    def test_other_lines_are_not_changed(self):
        for line in ("2026-12-26T19:36:27Z job FAILED: arm wp: no report;", "x site add s failed (exit 1) class=SECRET step=none secs=1;", ""):
            self.assertEqual(C.add_first(line), line)
            self.assertIsNone(C.add_words(line))
            self.assertEqual(R._failed_result("JOB_FAILED", None, line), "**STOP, box failed: JOB_FAILED.**")


class Edges(unittest.TestCase):
    def test_a_missing_add_log_still_has_a_step_field(self):
        jf, _box = real_addsite("", 1, drop_log=True)
        self.assertRegex(jf[0], r" class=empty step=none secs=[0-9]+$")

    def test_addsite_does_not_keep_an_older_failure_line(self):
        for before in ('ADD_FAIL_LINE="an earlier line"',):
            _jf, box = real_addsite("ok\n", 0, before=before, after='log "left=[${ADD_FAIL_LINE-unset}]"')
            self.assertTrue(box[-1].endswith("left=[]"), box[-1])

    def test_a_refused_site_value_ends_the_add_and_is_not_shown(self):
        value, got = "made@value-5200", {}
        _jf, box = real_addsite("ok\n", 0, refused=value, got=got)
        self.assertIn("job FAILED: the value check stopped the job (exit 27)", box[-1])
        self.assertIn("admin_password", got["values"] + "\n".join(box))
        self.assertNotIn(value, "\n".join(box) + got["values"])

    def test_a_streamed_line_picks_no_word_in_the_results_row(self):
        # collect.py: nothing a box log stream gives reaches the results PR gate
        line = "site add x failed (exit 1) class=refused step=measure secs=1"
        for src, cell in (("stream", "**STOP, box failed: JOB_FAILED.**"), (None, "**STOP, box failed: JOB_FAILED; site add refused at step measure.**")):
            import results_test as T
            end = {"end": "defect", "code": "JOB_FAILED", "line": line, "arms": {}, "rc": None}
            if src:
                end["line_src"] = src
            rec = dict(T.INFO, boxes={"cq7k2mp-b01": dict(T.INFO["boxes"]["cq7k2mp-b01"], end=end)})
            rows, issues = R.build_rows(rec)
            self.assertIn(cell, "\n".join(str(r) for r in rows))
            self.assertIn(line, issues[0]["body"])   # the words stay in the issue


class Lists(unittest.TestCase):
    """Each list of words is the same list in every place."""

    def emitted(self):
        body = fn("add_log_class")
        words = set(re.findall(r'\bw = "([a-z0-9-]+)"', body))
        for l in body.split("\n"):
            words.update(w for w in re.findall(r"\becho ([a-z][a-z0-9-]*)", l.split(" #")[0]))
        return words

    def test_the_class_words(self):
        emitted = self.emitted()
        class1 = re.search(r"case \$\{ADD_CLASS1:-\} in ([a-z0-9|-]+)\)", BOX).group(1).split("|")
        self.assertEqual(sorted(class1), sorted(emitted))
        self.assertEqual(sorted(C.ADD_CLASSES), sorted(emitted | {"grants-job"}))

    def test_the_results_and_readme_rows_take_every_word(self):
        self.assertEqual((sorted(RC._ADD_CLASSES), sorted(RC._ADD_STEPS)), (sorted(C.ADD_CLASSES), sorted(C.ADD_STEPS)))
        for c in C.ADD_CLASSES:
            cell = "**STOP, box failed: JOB_FAILED; site add %s at step site-wait.**" % c
            self.assertIsNotNone(re.fullmatch(R._RESULT[-1], cell), c)
            self.assertTrue(RC.unclean(cell), c)
        self.assertIsNone(re.fullmatch(R._RESULT[-1], "**STOP, box failed: JOB_FAILED; site add SECRET at step none.**"))
        self.assertEqual(RC.unclean("**STOP, box failed: JOB_FAILED; site add anything at step none.**"), "")

    def test_the_step_and_reason_words(self):
        body = fn("add_log_cause")
        steps = set(re.findall(r'\bstep = "([a-z-]+)"', body)) | {"none"}
        self.assertEqual(sorted(C.ADD_STEPS), sorted(steps))
        self.assertIn("cz=step=grants-guard", fn("addsite"))
        known = re.search(r"reason ~ /\^\(([a-z|-]+)\)\$/", body).group(1).split("|")
        self.assertEqual(sorted(C.ADD_REASONS), sorted(set(known) | {"edge-error", "none", "other"}))
        worker = set(re.findall(r"^//   [0-9]{3} ([a-z-]+) ", read("deploy", "wfp", "dispatcher", "worker.js"), re.M)) - {"not-public"}   # not-public answers /_dbsnapshot only
        self.assertEqual(sorted(known), sorted(worker))

    def test_the_document_lists_every_word(self):
        doc = read("docs", "engineering", "conformance.md")
        for label, words in (("Add class words", C.ADD_CLASSES), ("Add step words", C.ADD_STEPS), ("Add reason words", C.ADD_REASONS)):
            m = re.search(r"^%s: (.+)\.$" % label, doc, re.M)
            self.assertIsNotNone(m, label)
            self.assertEqual(sorted(re.findall(r"`([a-z0-9-]+)`", m.group(1))), sorted(words), label)


if __name__ == "__main__":
    unittest.main()
