#!/usr/bin/env python3
"""Mutants of the rotation release path (pagefeather#3604). Each mutant is a copy of tests/conformance with ONE edit; the named tests of broker/tests/test_3604.py or round/rotation_test.py
must go red there. A mutant whose edit does not apply is a failure (the edit must LOAD), and the baseline copy must be green except the one runbook test, which reads docs/ outside the copy.
Run: python3 -I tests/conformance/round/rotation_mutants_test.py. It runs in GitHub CI only (a copy and two runs per mutant)."""
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.dirname(HERE)   # tests/conformance
CI_DEPS = ("latency_rows.py", "failure_rows.py", "name_baseline.py", "name_baseline.json", "readme_conformance.py")
COPY_RED = {"test_the_runbook_names_the_guard_and_the_release_input"}   # reads docs/runbooks outside the copy

B = "broker/broker.py"
R = "round/rotation.py"
G = "round/rotation_guard.py"
C = "round/collect_main.py"
BT = "broker/tests/test_3604.py"
RT = "round/rotation_test.py"
MUTANTS = [   # (name, file, old, new, tests that must go red)
    ("accept rule: the kind is not checked", B, '    if not isinstance(rot, dict) or set(rot) != ROTATION_KEYS or rot.get("kind") != "tokens":\n        return False', '    if not isinstance(rot, dict) or set(rot) != ROTATION_KEYS:\n        return False',
     ["test_rule_a_wrong_kind_holds"]),
    ("accept rule: the name list is not checked", B, 'if _RESIDENT_TOKEN_RE.fullmatch(name) is None or v["pol"]', 'if v["pol"]', ["test_rule_b_a_name_outside_the_pinned_list_holds"]),
    ("accept rule: an old id still live is accepted", B, 'if old not in base or old in byid or new in base', 'if old not in base or new in base', ["test_rule_c_an_old_id_still_live_holds_even_when_another_gone_token_shares_its_id8"]),
    ("accept rule: an old id outside the baseline is accepted", B, 'if old not in base or old in byid', 'if old in byid', ["test_rule_d_an_old_id_outside_the_baseline_holds_even_when_a_gone_baseline_token_shares_its_id8"]),
    ("accept rule: a new id that is not live is accepted", B, ' or new not in byid:', ':', ["test_rule_e_a_new_id_not_live_holds"]),
    ("accept rule: the policy hash of the new token is not compared (SF1)", B, 'or v["pol"].get(name) != rot["new_policies_sha256"]:', 'or v["pol"].get(name) is None:', ["test_sf1_the_signed_policy_hash_is_compared_every_pass"]),
    ("the broker does not bind the run (SF2)", B, ' or rot["run_id"] != BOXLOG.get("run"):', ':', ["test_sf2_the_broker_binds_the_run_and_the_version_itself"]),
    ("the broker takes a non-integer version (SF2)", B, 'if type(rot.get("v")) is not int or rot["v"] != 1 or ', 'if rot.get("v") != 1 or ', ["test_sf2_the_broker_binds_the_run_and_the_version_itself"]),
    ("the signed reader takes a repeated key (SF3)", R, ", object_pairs_hook=_no_duplicates", "", ["test_a_float_version_and_a_repeated_key_are_refused"]),
    ("the signed reader takes a float version (SF3)", R, 'type(r["v"]) is not int or ', "", ["test_a_float_version_and_a_repeated_key_are_refused"]),
    ("the signed reader takes any policy hash (SF1)", R, ' or not isinstance(r["new_policies_sha256"], str) or HASH_RE.fullmatch(r["new_policies_sha256"]) is None', "", ["test_a_signed_but_malformed_input_is_refused_bad"]),
    ("the loader reads any kind", B, '    if r.get("kind") != "tokens" or any(', '    if any(', ["test_the_input_loader_reads_only_the_strict_shape"]),
    ("the sweep never passes the input to compare", B, "rep = compare(inv, lb, scope=scope, rotation=rot)", "rep = compare(inv, lb, scope=scope)", ["test_the_real_sweep_is_clean_only_with_the_input"]),
    ("a rotation clears a second difference too", B, '    left.remove(name)\n', '    left.clear()\n', ["test_every_other_difference_still_holds"]),
    ("signature not checked", R, "    if not _verify(payload, sig, signers):", "    if False:", ["test_unsigned_is_refused", "test_a_signature_of_other_bytes_is_refused", "test_a_key_outside_the_signers_file_is_refused"]),
    ("signature namespace not checked", R, '"-n", NAMESPACE,', '"-n", "git",', ["test_a_signed_input_is_read_and_made_canonical"]),
    ("run id not bound", R, ' or r["run_id"] != run_id:', ':', ["test_a_signed_input_for_another_run_is_refused"]),
    ("kind not checked in the signed reader", R, ' or r["kind"] != "tokens"', '', ["test_a_signed_but_malformed_input_is_refused_bad"]),
    ("strict key set not checked", R, "set(r) != KEYS or ", "", ["test_a_signed_but_malformed_input_is_refused_bad"]),
    ("plan input never carries the rotation", C, '        out["rotation.json"] = rot.decode("ascii")\n', "        pass\n", ["test_a_signed_pair_becomes_the_plan_input"]),
    ("guard: a lock key reads as free", G, 'return "LOCK_HELD" if LOCK_KEY in keys else "FREE"', 'return "FREE"', ["test_a_lock_key_holds"]),
    ("guard: a truncated page reads as whole", G, '    if isinstance(ri, dict) and (ri.get("is_truncated") or ri.get("cursor")):', "    if False:", ["test_every_unreadable_answer_is_unreadable_never_free"]),
    ("guard: a non-200 reads as whole", G, "    if code != 200:\n        return \"UNREADABLE\"", "    if False:\n        return \"UNREADABLE\"", ["test_free_only_for_a_whole_200_without_the_exact_lock_key"]),
    ("guard: no token reads as free", G, '    if not token or not account or not bucket:\n        return "UNREADABLE"', "    if False:\n        return \"UNREADABLE\"", ["test_exit_codes_and_the_output_holds_no_secret"]),
]


CI_DEPS += ("failure_text.py", "failure_summary_rows.py")   # round/summary.py (#4176)


def copy_tree(dst):
    conf = os.path.join(dst, "conformance")
    shutil.copytree(SRC, conf, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    os.makedirs(os.path.join(dst, "ci"))
    for n in CI_DEPS:
        shutil.copy2(os.path.join(SRC, "..", "ci", n), os.path.join(dst, "ci", n))
    return conf


def run(tree):
    env = {"PATH": os.environ.get("PATH", ""), "PYTHONDONTWRITEBYTECODE": "1"}
    boot = "import sys,unittest;sys.path.insert(0,'.');sys.path.insert(0,'..');import test_3604;unittest.main(module=test_3604,argv=['x'],verbosity=2)"
    a = subprocess.run([sys.executable, "-I", "-c", boot], capture_output=True, text=True, timeout=600, env=env, cwd=os.path.join(tree, "broker", "tests"))
    b = subprocess.run([sys.executable, "-I", os.path.join(tree, "round", "rotation_test.py"), "-v"], capture_output=True, text=True, timeout=600, env=env)
    out = a.stdout + a.stderr + b.stdout + b.stderr
    ran = sum(int(x) for x in re.findall(r"^Ran (\d+) tests?", out, re.M))
    return set(re.findall(r"^(?:FAIL|ERROR): (\S+)", out, re.M)), ran, a.returncode, b.returncode


def main():
    bad = 0

    def check(ok, text):
        nonlocal bad
        print("%s %s" % ("ok " if ok else "BAD", text))
        bad += not ok

    with tempfile.TemporaryDirectory(prefix="rotation-mutants-") as tmp:
        red0, n0, ra, rb = run(copy_tree(os.path.join(tmp, "base")))
        check(red0 == COPY_RED and n0 > 0, "baseline copy: only the runbook test is red (%s), %d tests ran" % (", ".join(sorted(red0)) or "none", n0))
        for i, (name, rel, old, new, want) in enumerate(MUTANTS):
            conf = copy_tree(os.path.join(tmp, "m%d" % i))
            f = os.path.join(conf, rel)
            s = open(f).read()
            if s.count(old) != 1:
                check(False, "%s: the edit did not apply exactly once (found %d)" % (name, s.count(old)))
                continue
            open(f, "w").write(s.replace(old, new))
            red, n, ra, rb = run(conf)
            extra = red - COPY_RED
            check(n == n0 and set(want) <= extra and (ra != 0 or rb != 0), "%s: ran %d (want %d), red %s" % (name, n, n0, sorted(extra)))
            if not set(want) <= extra:
                print("     missing red: %s" % sorted(set(want) - extra))
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
