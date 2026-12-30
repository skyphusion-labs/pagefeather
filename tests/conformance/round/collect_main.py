#!/usr/bin/env python3
"""The two entry points of the COLLECT workflow (#2762; ernst TM-CA1216 MUST 23, 24, 25, 31).

  collect_main.py cloud --out DIR     job `collect` (environment conformance): checks EVERY secret against its pin before the first network call, runs one pass, writes DIR/out.json
  collect_main.py delivered --in DIR  job `delivered` (environment conformance, R2 keys only), after a green results-pr: deletes the kept artifact of the round (#4760)
  collect_main.py pr --in DIR         job `results-pr` (environment conformance-pr, no cloud secret): re-validates out.json as data, opens the issues, writes the rows and opens the PR

A pin mismatch or an absent secret is a fixed code and the secret NAME (MUST 31.3): no cloud call, a refusal artifact, an issue that says a round may be open. No decision value comes from the
environment (MUST 31.4): the account ids, endpoint, bucket and Azure ids are constants of config.py. Nothing printed holds a value, an id past 8 characters or an API answer (MUST 25).
Stdlib only; runs under `python3 -I`.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
import collect as CO  # noqa: E402
import kinds as K  # noqa: E402
import results as R  # noqa: E402
import verdict as VD  # noqa: E402

GH_APP_ID = 6258046   # the conformance GitHub App: a small public number, a CONSTANT here, not a secret (ernst MUST 31.5); same value as start.GH_APP_ID
CLOUD_SECRETS = ("CF_MINT_TOKEN", "CF_SWEEP_TOKEN", "CF_BOXLOG_KV_TOKEN", "VULTR_API_KEY", "RESULTS_R2_ACCESS_KEY_ID", "RESULTS_R2_SECRET_ACCESS_KEY", "RUN_RECORD_HMAC_KEY",
                 "AZURE_CLIENT_ID", "AZURE_TENANT_ID", "AZURE_SUBSCRIPTION_ID",
                 "AZ_MYSQL_ADMIN_PASSWORD_MR1214P_MYSQL_1", "AZ_MYSQL_ADMIN_PASSWORD_MR1214P_MYSQL_2", "AZ_MYSQL_ADMIN_PASSWORD_MR1214W_MYSQL_1",
                 "AZ_MYSQL_ADMIN_PASSWORD_MR1214W_MYSQL_2", "AZ_MYSQL_ADMIN_PASSWORD_MR1214W_MYSQL_3", "CF_OBS_READ_TOKEN")
STREAM_ONLY = ("CF_OBS_READ_TOKEN",)   # in CLOUD_SECRETS because the collect job is the only job that holds it and a bad pin must refuse the pass like any other (SM-09: one pin list, one workflow env); never in the results-pr job, never given to the broker (ernst #3379, pf#3384)
PR_SECRETS = ("GH_APP_PRIVATE_KEY",)
DELIVERED_SECRETS = ("RESULTS_R2_ACCESS_KEY_ID", "RESULTS_R2_SECRET_ACCESS_KEY")   # #4760: job `delivered` deletes one object; a subset of CLOUD_SECRETS
ALL_SECRET_NAMES = CLOUD_SECRETS + PR_SECRETS


def refusal(code, name=""):
    """The artifact of a refused run: fixed text, the code and the NAME only (MUST 31.3). It says a round may be open and what still holds."""
    body = ("COLLECT refused to run: %s%s.\nNo cloud call was made. A round may be open: its tokens end at their dates (24 h at most), and the outside alert on the record deadline "
            "(skyphusion-monitor) and the named lead duty in the runbook still hold.\n" % (code, (" " + name) if name else ""))
    return {"status": "pin_refused", "tag": "?", "codes": [code], "rows": [],
            "issues": [{"title": "conformance COLLECT refused: secret check", "code": code, "body": body}], "closed": False}


def write_out(out, d):
    R.validate_out(d)
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "out.json"), "w") as f:
        json.dump(d, f, sort_keys=True)


def cloud(out_dir, environ=None, now=None, make_ops=None, make_store=None, pins_path=None):
    """Returns the exit code. `make_ops` and `make_store` are TEST SEAMS; the workflow passes none."""
    import time
    import pins
    from parallel import Refused as PRefused
    environ = os.environ if environ is None else environ
    try:
        sec = pins.load_secrets(CLOUD_SECRETS, environ, pins_path)   # BEFORE any network call, in the process that uses the values (MUST 31.2)
    except PRefused as e:
        code, _, name = str(e).partition(" ")
        code = code.rstrip(":")
        write_out(out_dir, refusal(code, name[:64]))
        print("COLLECT REFUSED %s %s" % (code, name[:64]))
        return 0
    kept_lines, source = [], []
    try:
        store = make_store(sec) if make_store else _store(sec)
        ops = make_ops(sec) if make_ops else _ops(sec, store)
        out = CO.run_collect(store, ops, int(now if now is not None else time.time()), log_kept=kept_lines.append, saved=source.append)
    except Exception as e:   # a code from our own fixed set, never str(e): an API exception string can hold a value (MUST 25e)
        code = getattr(e, "code", None) or e.__class__.__name__.upper()
        code = code if isinstance(code, str) and code.replace("_", "").isalnum() and len(code) <= 40 else "COLLECT_ERROR"
        sub = getattr(e, "subject", None)
        sub = sub if isinstance(sub, str) and K.STEM_RE.fullmatch(sub) else ""   # the box stem a refusal names (#3256): only a string of the stem shape, never box data
        status = CO.http_status(getattr(e, "status", None))   # pagefeather#3843: the number of the read that failed, nothing else
        write_out(out_dir, {"status": "stopped", "tag": "?", "codes": [code], "rows": [], "closed": False,
                            "issues": [{"title": "conformance COLLECT stopped: " + code, "code": code,
                                        "body": "COLLECT stopped with code %s%s%s. A round may be open; the again job dispatches the next pass in about 13 minutes, and the chain goes on until a pass closes the round.\n" % (code, (" at box " + sub) if sub else "", "" if status is None else ", HTTP status %d" % status)}]})
        print("COLLECT STOPPED %s%s%s" % (code, (" box " + sub) if sub else "", "" if status is None else " http_status=%d" % status))
        return 1
    while True:   # each turn drops one optional part that the check refuses
        try:
            write_out(out_dir, out)
            break
        except ValueError as e:
            if not R.drop_refused(out, str(e)):
                raise
    print("COLLECT %s tag %s codes %s rows %d issues %d" % (out["status"], out["tag"], ",".join(out["codes"]) or "-", len(out["rows"]), len(out["issues"])))
    for line in kept_lines:
        print(line)
    word = out.get("verdict", {}).get("verdict") or out.get("saved_verdict")
    if word:
        print("COLLECT verdict %s" % word)   # the word only: a job log holds no test name (SM-11)
    got = out.get("verdict", {})
    if "baseline_owed" in got:   # round tags are not test names
        print("COLLECT verdict baseline %s" % ("not judged" if got["baseline_owed"] is None else "owes " + " ".join(got["baseline_owed"])))
    if "baseline_old_pins" in got:
        print("COLLECT verdict baseline has older pins")
    for v in source:   # where the word came from, read back from the saved state: hex and a closed mode word (the strict parser of the state checked them)
        print("COLLECT verdict source baseline=%s commit=%s mode=%s" % (v["baseline"], v["commit"], v["mode"]) if v else "COLLECT verdict source not read")
    # The artifact is written first, so the issues and the PR still post; the run itself is red (ernst #2778 finding 1; #4658).
    # A verdict word that is not "pass" does NOT fail this step: the `verdict` job makes the run red, so "Re-run failed jobs" never repeats this job.
    return 1 if set(out["codes"]) & {"LEFTOVERS_PAST_DEADLINE", "BASELINE_UNREAD", "COMMIT_UNREAD", "OUTBOX_WRITE", "OUTBOX_UNREADABLE", "NEWER_UNREAD", "DELIVERY_GAVE_UP"} else 0


def _store(sec):
    import collect_io as IO
    import r2
    import config
    c = config.CONSTANTS
    def bucket(name):
        return r2.R2("https://%s.r2.cloudflarestorage.com" % c["results_account"], c[name], sec["RESULTS_R2_ACCESS_KEY_ID"], sec["RESULTS_R2_SECRET_ACCESS_KEY"])

    return IO.RoundStore(bucket("results_bucket"), sec["RUN_RECORD_HMAC_KEY"], markers=IO.RoundStore(bucket("marker_bucket"), None))


def _ops(sec, store):
    import broker
    import collect_io as IO
    loaded = store.load()
    if loaded is None or loaded[0]["state"] == "closed":
        return None   # run_collect needs no box operations
    rec, _cs = loaded
    tag = rec["stems"][0]["stem"][:6]
    inputs = broker.inputs_from_env({n: sec[n] for n in CLOUD_SECRETS if n not in STREAM_ONLY})   # the log reader token is for boxlog.read alone: the broker library never holds it
    inputs.update(_plan_inputs(store, rec))
    arm = IO.ArmClient(IO.oidc_arm_token(os.environ, sec["AZURE_TENANT_ID"], sec["AZURE_CLIENT_ID"]), sec["AZURE_SUBSCRIPTION_ID"])
    root = os.environ.get("RUNNER_TEMP") or "/tmp"
    ops = IO.BrokerOps(broker, tag, inputs, os.path.join(root, "pf-collect"), arm)
    ops.arm = arm
    ops.obs_token = sec["CF_OBS_READ_TOKEN"]   # pf#3325 part 2: the log reader
    ops.kv_token = sec["CF_BOXLOG_KV_TOKEN"]   # pf#3387: the N10 proof (namespace 200, key 404) reads KV with this token; pinned by load_secrets and held by the collect step only
    broker.configure_boxlog(None, rec["run_id"], sec["CF_BOXLOG_KV_TOKEN"])   # teardown deletes the registry key of every stem (pf#3323)
    return ops.prime()


def _plan_inputs(store, rec):
    """baseline.json and perm_allow.json: the plan data the broker reads. The baseline is the record's (MUST 21); START writes it sealed under run/<run_id>/baseline.json (contract with #2761)."""
    import kinds as K
    try:
        import rundoc   # START's module (#2761): the one writer and reader of the sealed baseline, so the bytes cannot diverge
    except ImportError:
        raise CO.RecordBad("BASELINE_READER_MISSING")
    raw = store.r2.get(rundoc.baseline_key(rec["run_id"]))
    if raw[0] != 200:
        raise CO.RecordBad("BASELINE_MISSING", raw[0])
    try:
        base = rundoc.open_baseline(rec["run_id"], raw[1], store.key)
    except Exception:
        raise CO.RecordBad("BASELINE_BAD")
    names = sorted({n for v in K.PERMISSIONS.values() for n in v})
    out = {"baseline.json": json.dumps(base, sort_keys=True), "perm_allow.json": json.dumps({"names": names})}
    import rotation   # pagefeather#3604: the lead-signed release of a round whose baseline went stale when a resident token was rotated
    rot, why = rotation.read_for_run(rec["run_id"])
    if why:
        print("COLLECT rotation input refused %s" % why)   # a fixed code: the round holds as if there were no input
    elif rot is not None:
        out["rotation.json"] = rot.decode("ascii")
        print("COLLECT rotation input signed and read for this run")
    return out


def pr(in_dir, environ=None, api=None, readme="README.md", results="docs/results.md", pins_path=None):
    """The results-pr job. Returns the exit code. `api` is a TEST SEAM; the real one signs an App JWT."""
    import pins
    from parallel import Refused as PRefused
    environ = os.environ if environ is None else environ
    with open(os.path.join(in_dir, "out.json")) as f:
        out = R.validate_out(json.load(f))   # the artifact is data (MUST 23)
    try:
        key = pins.load_secrets(PR_SECRETS, environ, pins_path)["GH_APP_PRIVATE_KEY"]
    except PRefused as e:
        code, _, name = str(e).partition(" ")
        code = code.rstrip(":")
        print("PR JOB REFUSED %s %s" % (code, name[:64]))
        return 1
    if GH_APP_ID is None and api is None:
        print("PR JOB REFUSED APP_ID_NOT_SET")
        return 1
    api = api or _app_api(GH_APP_ID, key)
    seen = set()
    again = bool({"REDELIVERY", "DELIVERY_GAVE_UP"} & set(out["codes"]))   # #4760: the verdict of an earlier delivery counts also when a person closed its issue
    for n, i in enumerate(out["issues"]):
        if i["title"] in seen:   # the search index lags by seconds: two issues of one title in one artifact are posted once (ernst #2778 note 4)
            continue
        seen.add(i["title"])
        print("issue", R.open_issue(api, i, n < out.get("kept_issues", 0)))
    if out["closed"] and out["verdict"]["verdict"] != VD.PASS:
        print("issue", R.open_issue(api, VD.issue(out["tag"], out["verdict"]), again))
    wants_pr = out["closed"] and (out["rows"] or out.get("latency") or out.get("failures"))
    made = R.existing_pr(api, out["tag"]) if wants_pr and "outbox" in out else None   # before any file is built: the rows of a merged PR are on main already
    if made is not None:
        print("pr exists", made)
    elif wants_pr:
        files, newer, was = {}, [], {}   # was: the blob id of each file of the checkout that this job rewrites (#4893)
        checkout = os.path.dirname(os.path.dirname(os.path.abspath(results)))
        if out["rows"]:
            out["rows"] = R.release_label(api, out["rows"])   # #4218: from the tag list, never from the artifact; open_pr validates the rows again
            old_results = open(results).read()
            was["docs/results.md"] = R.blob_id(results)
            newer = R.newer_in(old_results, out.get("newer", []))
            new_results = R.apply_rows(old_results, out["rows"], newer)
            files["docs/results.md"] = new_results
            old_readme = open(readme).read()
            new_readme = R.apply_readme(old_readme, new_results, failures_text=R.failures_file(out)[1] if out.get("failures") else None, runs_dir=os.path.join(os.path.dirname(results), "results", "runs"),
                                        failures_tag=out["tag"] if out.get("failures") else None, failures_dir=os.path.join(os.path.dirname(results), "results", "failures"))   # the run files of the checkout the PR is built from (pagefeather#3146)
            if new_readme != old_readme:   # Only the rows of a full round change the table (#4731).
                files["README.md"] = new_readme
                was["README.md"] = R.blob_id(readme)
        if out.get("summary"):   # #4176: the one new file of the masked evidence, built here from the validated rows
            path, text = R.summary_file(out)
            files[path] = text
        if out.get("where"):   # pagefeather#4939: beside the values of the last pinned round of this checkout
            path, text = R.where_file(out, checkout)
            files[path] = text
        if out.get("latency"):   # TM-LT1218 MUST 13 to 17: the one new file, built here from the validated cells
            path, text = R.latency_file(out)
            files[path] = text
        if out.get("failures"):   # #3215: the one failing-test file, built here from the validated names; open_pr refuses an incomplete one before any API call
            path, text = R.failures_file(out)
            files[path] = text
        print("pr", R.open_pr(api, out, files, redo="outbox" in out, newer=newer, was=was, root=checkout))   # redo: existing_pr above read that this round has no PR
    return 0


def delivered(in_dir, environ=None, make_store=None, pins_path=None):
    """Job `delivered`, after a green `results-pr` (#4760): the kept artifact of this round goes, so no later pass gives it again. `make_store` is a TEST SEAM."""
    import pins
    from parallel import Refused as PRefused
    environ = os.environ if environ is None else environ
    with open(os.path.join(in_dir, "out.json")) as f:
        out = R.validate_out(json.load(f))
    if "outbox" not in out:
        print("DELIVERED nothing kept")
        return 0
    try:
        sec = pins.load_secrets(DELIVERED_SECRETS, environ, pins_path)
    except PRefused as e:
        code, _, name = str(e).partition(" ")
        print("DELIVERED REFUSED %s %s" % (code.rstrip(":"), name[:64]))
        return 1
    try:
        store = (make_store or _plain_store)(sec)
        (store.park_outbox if "DELIVERY_GAVE_UP" in out["codes"] else store.drop_outbox)(out["outbox"])
    except Exception:   # noqa: BLE001 - no text of an API error (MUST 25e)
        print("DELIVERED STOPPED OUTBOX_DELETE")
        return 1
    print("DELIVERED tag %s" % out["tag"])
    return 0


def _plain_store(sec):
    """A store that can delete and cannot sign or verify: the job holds no HMAC key."""
    import collect_io as IO
    import r2
    import config
    c = config.CONSTANTS
    return IO.RoundStore(r2.R2("https://%s.r2.cloudflarestorage.com" % c["results_account"], c["results_bucket"], sec["RESULTS_R2_ACCESS_KEY_ID"], sec["RESULTS_R2_SECRET_ACCESS_KEY"]), None)


def _app_api(app_id, pem):
    import app_auth
    return app_auth.installation_api(app_id, pem, R.REPO)


VERDICT_OUTPUT = {VD.PASS: "pass", VD.NEW: "new_failures", VD.UNMEASURED: "not_measured"}


def flag(in_dir):
    """Emit fixed words for the PR, dispatch and verdict jobs (MUST 25)."""
    try:
        with open(os.path.join(in_dir, "out.json")) as f:
            out = R.validate_out(json.load(f))
    except (OSError, ValueError, KeyError, TypeError):
        print("work=no")
        print("again=no")
        print("verdict=unreadable")
        print("baseline=unknown")
        return 0
    print("work=%s" % ("yes" if R.deliverable(out) else "no"))
    # run_collect sets status "open" only after the record verified (collect.run_collect). A verified open round always needs another pass,
    # even if cloud exits 1 for LEFTOVERS_PAST_DEADLINE. The again job uses always() so it can dispatch after that failure.
    # `stopped` (a pass that raised, for example a state refused at save or an R2 5xx) also dispatches again: the cron proved not to fire, so a stop must not end the chain, and the next pass tears down past the deadline (#3259).
    # Every other status (no_round, closed, record_bad, pin_refused) ends the chain: a refusal cannot close a round, and the cron and the MUST 28 alert cover it (#2850).
    again = (out["status"] == "open" and not out["closed"]) or out["status"] == "stopped"
    print("again=%s" % ("yes" if again else "no"))
    word = out["verdict"]["verdict"] if out["closed"] else out.get("saved_verdict")   # the second: a later pass that found the closed round
    print("verdict=%s" % ("none" if word is None else VERDICT_OUTPUT.get(word, "unreadable")))
    # #4810: a pass that only finds a closed round has no verdict object, so it cannot say what the list was: "unknown".
    print("baseline=%s" % (VD.baseline_word(out["verdict"]) if out["closed"] else "none" if word is None else "unknown"))
    return 0


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) == 3 and a[0] == "flag" and a[1] == "--in":
        sys.exit(flag(a[2]))
    if len(a) == 3 and a[0] == "cloud" and a[1] == "--out":
        sys.exit(cloud(a[2]))
    if len(a) == 3 and a[0] == "pr" and a[1] == "--in":
        sys.exit(pr(a[2]))
    if len(a) == 3 and a[0] == "delivered" and a[1] == "--in":
        sys.exit(delivered(a[2]))
    print("usage: collect_main.py cloud --out DIR | pr --in DIR | delivered --in DIR")
    sys.exit(2)
