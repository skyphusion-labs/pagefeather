#!/usr/bin/env python3
"""Mutants of the COLLECT member read (pagefeather#3009, #3010, #3011). Each mutant is a copy of tests/conformance with ONE edit to round/collect_io.py (or to the file a third field of an edit names); the named tests of main_test.py must go red there.
The read has two layers, the held check and the repeated-name refusal, so the fetch_scan hold tests (a clean alias of a held name) go red only when BOTH are off: that mutant is the 'held check off' of ernst's review.
The repeats member and object (#4732) have their own list, VERDICT_MUTANTS: each runs only its named tests of verdict_test.py, green first in an unchanged copy.
Run: python3 -I tests/conformance/round/collect_io_mutants_test.py. It runs in GitHub CI; it is slow-ish on a laptop (one copy and one run per mutant)."""
import ast
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.dirname(HERE)   # tests/conformance
CI_SRC = os.path.join(os.path.dirname(SRC), "ci")   # tests/ci
# Files of tests/ci that round/*.py imports (pagefeather#3053). A copy of tests/conformance alone lacks them, so each is copied to <x>/ci beside <x>/conformance, where round/ code finds it with sys.path.insert(HERE/../../ci). Never copy all of tests/ci: that puts the README generator in the copy and turns the four BASELINE_RED tests green.
CI_DEPS = ("latency_rows.py", "failure_rows.py", "name_baseline.py", "name_baseline.json", "readme_conformance.py")   # what round/ imports from tests/ci (round/latency.py, #2996; round/failures.py, #3215; name_baseline.py imports readme_conformance, #4731)

HELD_OFF = ("    return any((\"results/\" + n) in held or n in held for n in MEMBERS) or \"STOP.txt\" in held\n", "    return False\n")
DUP_OFF = ("                    if n in seen:\n                        raise Refused(\"MEMBER_DUPLICATE\", \"the archive names a member twice\")\n", "                    if False:\n                        raise Refused(\"MEMBER_DUPLICATE\", \"the archive names a member twice\")\n")
NORM_OFF = ("                n = _norm(m.name)\n", "                n = m.name[2:] if m.name.startswith(\"./\") else m.name\n")   # the old strip: `.//job.log` no longer matches the name
BASELINE_RED = {"test_lock_recovery_does_not_publish_the_rows_twice", "test_the_pr_job_names_the_build_from_the_tag_list_and_never_from_the_artifact", "test_the_pr_job_opens_the_issue_then_the_pr", "test_the_pr_job_creates_the_where_run_file"}   # red in a copy of tests/conformance alone: ValueError README_GENERATOR (the generator lives outside the copy)
FETCH_OFF = ("                if _held_reads(held):\n                    raise Refused(\"MEMBER_HELD\"", "                if False:\n                    raise Refused(\"MEMBER_HELD\"")

# pagefeather#3843: the retry of a record GET (round/r2.py) and the status that collect_io.py carries into a refusal
RETRY_GONE = ("        return self.retry(lambda: self._call(\"GET\", key))   # each attempt is signed anew\n", "        return self._call(\"GET\", key)\n", "r2.py")
RETRY_ANY = ("    return status in (0, 429) or 500 <= status <= 599\n", "    return status != 200\n", "r2.py")
LATCH_OFF = ("            self.gave_up = True\n", "            pass\n", "r2.py")
BUDGET_OFF = (" or self.added + wait >= GET_BUDGET_S:\n", ":\n", "r2.py")
STATUS_DROPPED = ("raise CO.RecordBad(e.code, getattr(e, \"status\", None))", "raise CO.RecordBad(e.code)")

FETCH_HOLDS = ["test_a_clean_job_log_then_a_nul_job_log_is_a_hold", "test_a_nul_job_log_then_a_clean_job_log_is_a_hold", "test_a_dot_slash_nul_job_log_with_a_clean_job_log_is_a_hold",
               "test_a_clean_double_slash_job_log_with_a_nul_job_log_is_a_hold", "test_a_backslash_nul_job_log_with_a_clean_job_log_is_a_hold"]
STUBS = ["test_a_job_log_named_in_held_back_cap_is_a_hold_even_when_the_stub_releases", "test_a_stop_txt_named_held_is_a_hold_even_when_the_stub_releases"]
DIRECT_HELD = ["test_read_members_refuses_a_held_member_on_its_own"]
DIRECT_DUP = ["test_read_members_refuses_a_repeated_member_name_on_its_own"]

CI_DEPS += ("failure_text.py", "failure_summary_rows.py")   # round/summary.py (#4176)

MUTANTS = [   # (name, [edits], tests that must go red)
    ("latency cap removed", [('if n == "latency.txt" and m.size > LAT.MAX_FILE:', 'if False:')], ["test_latency_member_release_and_size"]),
    ("latency release bypassed", [('if n not in MEMBERS or ("results/" + n) not in released or not m.isfile():',
                                    'if n not in MEMBERS or (n != "latency.txt" and ("results/" + n) not in released) or not m.isfile():')],
     ["test_latency_member_release_and_size"]),
    ("held check off in _held_reads (both fetch_scan and _read_members)", [HELD_OFF], STUBS + DIRECT_HELD),
    ("repeated-name refusal off", [DUP_OFF], DIRECT_DUP),
    ("held check off AND repeated-name refusal off: a clean alias releases the held name", [HELD_OFF, DUP_OFF], FETCH_HOLDS + STUBS + DIRECT_HELD + DIRECT_DUP),
    ("name normalisation back to the old ./ strip: the .//job.log pair is no longer one name", [NORM_OFF], DIRECT_DUP),
    ("fetch_scan held check off alone: _read_members still refuses (defense in depth), nothing goes red", [FETCH_OFF], []),
    ("no retry of a record GET", [RETRY_GONE], ["test_one_transient_failure_of_a_history_read_passes", "test_a_failure_that_stays_refuses_with_the_status"]),
    ("a final status is retried too", [RETRY_ANY], ["test_a_final_status_is_read_once"]),
    ("no stop after the first object that stays unread", [LATCH_OFF], ["test_after_one_object_stays_unread_no_later_read_is_repeated"]),
    ("no time budget for a pass", [BUDGET_OFF], ["test_the_time_a_pass_may_add_is_bounded"]),
    ("the status is not carried into the refusal", [STATUS_DROPPED], ["test_a_failure_that_stays_refuses_with_the_status", "test_a_pass_that_cannot_read_prints_the_status_and_puts_it_in_the_issue"]),
]


VERDICT_MUTANTS = [   # (name, [edits], tests of verdict_test.py Wired that must go red)
    ("the repeats member is read when it is not released or is held",
     [('if ("results/" + n) not in released or n in held or ("results/" + n) in held:\n                        files[n + ".held"] = b"1"   # not read', 'if False:\n                        files[n + ".held"] = b"1"   # not read')],
     ["test_a_repeats_file_that_the_scan_holds_reads_scan_hold", "test_the_repeats_member_is_read_only_when_released_and_named_once"]),
    ("a repeated repeats member is not refused", [("                    if n in pseen:\n", "                    if False:\n")], ["test_the_repeats_member_is_read_only_when_released_and_named_once"]),
    ("the status of the repeats PUT is ignored", [('raise Refused("REPEATS_WRITE", "the repeats object was not written")', "pass")], ["test_a_put_that_the_bucket_does_not_take_is_refused"]),
    ("the status of the failures PUT is ignored", [('raise Refused("FAILURES_WRITE", "the failing-test object was not written")', "pass")], ["test_a_put_that_the_bucket_does_not_take_is_refused"]),
    ("the repeats object is read with no signature check", [("return RR.open_signed(b, self.key, run_id, stem)", 'return __import__("json").loads(b)["state"]["arms"]')],
     ["test_the_stored_object_is_refused_under_another_domain_stem_or_size"]),
    ("the counts of the repeats object are not compared with the state", [("if RR.counts(full) != cnt:", "if False:", "collect.py")], ["test_a_repeats_object_that_cannot_be_read_at_close_blocks"]),
]


SUMMARY_MUTANTS = [   # (name, [edits], tests of summary_collect_test.py that must go red); the failure summary (#4176), the recording word (#4781) and the assignee (#4785)
    ("the summary member is read when it is not released or is held",
     [('if ("results/" + n) not in released or n in held or ("results/" + n) in held:\n                        files[n + ".held"] = b"1"\n                    else:\n                        files[n] = t.extractfile(m).read(S.MAX_BYTES + 1)',
       'if False:\n                        files[n + ".held"] = b"1"\n                    else:\n                        files[n] = t.extractfile(m).read(S.MAX_BYTES + 1)')], ["Members.test_a_summary_is_read_only_when_released_and_once"]),
    ("a repeated summary member is not refused", [("                    if n in mseen:\n", "                    if False:\n")], ["Members.test_a_summary_is_read_only_when_released_and_once"]),
    ("the status of the summary PUT is ignored", [('raise Refused("SUMMARY_WRITE", "the failure-summary object was not written")', "pass")], ["Store.test_the_real_store_signs_reads_back_and_tells_absent_from_broken"]),
    ("the summary object is read with no signature check", [("return S.open_summary(b, self.key, run_id, stem)", 'return __import__("json").loads(b)["state"]["arms"]')],
     ["Store.test_the_real_store_signs_reads_back_and_tells_absent_from_broken"]),
    ("a box with no forms is read with no mask", [("        secs = {a: S.SR.no_read(\"REFUSED\") for a in arms}\n", "        secs = S.read_box(files, arms, names, scan=decision)\n", "collect.py")],
     ["Pass.test_a_value_the_job_holds_is_masked_with_the_forms_of_the_ops"]),
    ("a failed summary write is silent", [('            codes.append("SUMMARY_WRITE")\n', "            pass\n", "collect.py")], ["Pass.test_a_write_that_fails_says_so_and_the_round_closes_the_same"]),
    ("a summary row is not checked by validate_out", [("        summary_file(obj)\n    if len(obj", "    if len(obj", "results.py")],
     ["Entry.test_a_row_the_strict_check_refuses_never_leaves_the_collect_job_and_a_planted_one_never_becomes_a_pr"]),
    ("the failure-summary file is not compared with the rows", [("if sum_paths[0] != want_path or files[want_path] != want_text:", "if sum_paths[0] != want_path:", "results.py")],
     ["Entry.test_the_summary_path_is_the_one_of_this_round_and_the_file_must_be_the_rendered_one"]),
    ("the recording word is not carried into the run file", [('word = (b["end"].get("recording") or {}).get(a, "unknown")', 'word = "unknown"', "results.py")],
     ["Recording.test_the_run_file_holds_the_word_of_each_arm"]),
    ("a refused assignee loses the issue", [("    if c == 422:", "    if False:", "results.py")], ["Assignee.test_a_refused_assignee_never_loses_the_issue"]),
    ("a box past the deadline does not say DEADLINE", [('    if code == "DEADLINE":\n', "    if False:\n", "collect.py")],
     ["Pass.test_a_box_past_the_deadline_says_deadline_for_each_suite_arm", "Entry.test_the_artifact_of_a_box_past_the_deadline_says_deadline"]),
    ("a held box with no object says NO_SUMMARY", [('absent = "SCAN_HOLD" if code == "SCAN_HIT" else "NO_SUMMARY"', 'absent = "NO_SUMMARY"', "collect.py")],
     ["Pass.test_a_held_box_says_scan_hold_also_when_its_object_is_not_written"]),
    ("the scan decision is not given to the summary reader", [("S.read_box(files, arms, names, scan=decision, forms=forms)", "S.read_box(files, arms, names, forms=forms)", "collect.py")],
     ["Pass.test_a_held_box_says_scan_hold_also_when_its_object_is_not_written"]),
    ("a held box asks for forms", [(' if decision == "release" else ()', "", "collect.py")], ["Pass.test_a_held_box_needs_no_forms_and_says_the_hold"]),
    ("an ops with no mask_forms is read with no mask", [('ops.mask_forms(stem, v["azure_host"]) if', 'getattr(ops, "mask_forms", lambda s, h: ())(stem, v["azure_host"]) if', "collect.py")],
     ["Pass.test_an_ops_with_no_mask_forms_gives_no_text"]),
    ("mask_forms of the broker ops is renamed", [("    def mask_forms(self, stem, azure_host):", "    def mask_formz(self, stem, azure_host):")],
     ["Forms.test_the_broker_ops_give_every_form_of_the_values_and_the_database_password"]),
    ("a failed summary read is not read again", [("    for _ in range(2):   # a closed round", "    for _ in range(1):   # a closed round", "collect.py")],
     ["Pass.test_one_failed_read_of_the_summary_is_read_again"]),
    ("a failed summary read is silent", [('        codes.append("SUMMARY_READ")', "        pass", "collect.py")],
     ["Pass.test_a_read_that_keeps_failing_is_named_and_changes_nothing_else"]),
    ("a summary the check refuses costs the artifact", [('            if not R.drop_refused(out, str(e)):\n', "            if True:\n", "collect.py")],
     ["Entry.test_a_summary_the_artifact_check_refuses_never_costs_the_artifact_of_a_closed_round"]),
    ("a where the check refuses costs the artifact", [('    elif code == "OUT_WHERE" and "where" in out:\n', "    elif False:\n", "results.py")],
     ["Entry.test_a_where_the_artifact_check_refuses_never_costs_the_artifact_of_a_closed_round"]),
    ("an issue with no assignee is silent", [('    if not d.get("assignees"):', "    if False:", "results.py")], ["Assignee.test_an_issue_that_github_left_without_the_assignee_is_named"]),
    ("the repeat lines of the box have no record", [('SR.REPEAT_KEYS + ("full",)', "SR.REPEAT_KEYS", "../summary_box.py")],
     ["Pass.test_the_record_of_each_message_reaches_the_artifact_and_a_value_of_the_job_is_masked_in_it"]),
    ("an element line of a box is not masked again", [("        text, n = FT.clean_text(t, forms)\n", "        text, n = t, 0\n", "summary.py")],
     ["Pass.test_the_record_of_each_message_reaches_the_artifact_and_a_value_of_the_job_is_masked_in_it"]),
    ("a value attribute is kept in an element line", [('_VALUE_ATTR.subn("value=(secret)", line.strip())', "(line.strip(), 0)", "../../ci/failure_text.py")],
     ["Pass.test_the_record_of_each_message_reaches_the_artifact_and_a_value_of_the_job_is_masked_in_it"]),
    ("an application password is kept in an element line", [('_APP_PASSWORD.subn("(secret)", line)', "(line, 0)", "../../ci/failure_text.py")],
     ["Pass.test_the_record_of_each_message_reaches_the_artifact_and_a_value_of_the_job_is_masked_in_it"]),
    ("a fingerprint that is a value of the job is kept", [('RD.mask_values(full["sha"], forms)[1]', "False", "summary.py")],
     ["Pass.test_a_fingerprint_that_is_a_value_of_the_job_and_a_long_message_give_a_word"]),
    ("a message longer than the masks read is hashed", [("FULL_MAX = _RAW_CUT", "FULL_MAX = 100000", "../../ci/failure_text.py")],
     ["Pass.test_a_fingerprint_that_is_a_value_of_the_job_and_a_long_message_give_a_word"]),
    ("the records have no time budget", [("        if self.left <= 0:\n", "        if False:\n", "summary.py")],
     ["Pass.test_the_records_of_a_box_file_have_one_time_budget"]),
    ("each repeat has a time budget of its own", [('{"results": [result]}, run, forms, records)', '{"results": [result]}, run, forms, S.Records())', "../summary_box.py")],
     ["Pass.test_the_records_of_a_box_file_have_one_time_budget"]),
    ("a new names file may use the old form", [("    if not form2 and tag not in OLD_FORM_TAGS:", "    if False:", "../../ci/failure_rows.py")],
     ["Recording.test_a_new_form_file_with_no_word_or_a_wrong_word_is_refused"]),
]

SKIP_MUTANTS = [   # (name, [edits], tests of verdict_test.py SkippedNames that must go red), #4759
    ("skipped tests are not read", [("            if left:\n", "            if False:\n", "failures.py")],
     ["test_a_planted_skip_with_no_failure_is_not_a_pass_and_is_listed", "test_a_failed_serial_group_gives_new_failures_with_the_names"]),
    ("every skip is explained", [("alone = group not in failed or bool(readers.get(group_text(n), set()) - {group}) or any(_declared(t) for t in tests)", "alone = False", "failures.py")],
     ["test_a_failure_in_a_suite_that_only_reads_the_same_explains_no_skip"]),
    ("a declared skip is explained by a failure", [(" or any(_declared(t) for t in tests)", "", "failures.py")],
     ["test_a_skip_that_the_test_declares_is_not_explained_by_a_failure_beside_it"]),
    ("the skipped names are not stored with no failure", [('    return bool(sec["names"]) or bool(s and (s["explained"] or s["alone"]))', '    return bool(sec["names"])', "failures.py")],
     ["test_a_planted_skip_with_no_failure_is_not_a_pass_and_is_listed"]),
    ("an unexplained skip does not stop the arm", [("    elif unexplained - listed:\n", "    elif False:\n", "verdict.py")],
     ["test_a_planted_skip_with_no_failure_is_not_a_pass_and_is_listed", "test_a_failure_in_another_suite_explains_no_skip"]),
    ("the skip count is not compared with the names", [('r["skipped"] != len(left) + skips["unreadable"]', "False", "verdict.py")],
     ["test_a_skipped_count_with_no_name_for_it_is_not_measured"]),
    ("a skipped listed name is now passing", [('entry["now_passing"] if n not in left]', 'entry["now_passing"]]', "verdict.py")], ["test_a_skipped_name_on_the_list_is_no_reason_and_did_not_pass"]),
    ("a skip with no name is passed over", [('    if sec["unreadable"] or skips["unreadable"]:', '    if sec["unreadable"]:', "verdict.py")],
     ["test_a_skipped_name_that_cannot_be_written_is_not_measured"]),
    ("a failure that does not block explains a skip", [("if FL.group_text(n) not in blocked}", "if False}", "verdict.py")],
     ["test_a_known_failure_explains_no_skip_and_the_report_names_both", "test_an_entry_for_the_skipped_test_is_the_way_out"]),
    ("a suite that reads the same explains a skip", [(" or bool(readers.get(group_text(n), set()) - {group})", "", "failures.py")],
     ["test_a_blocking_failure_of_a_suite_that_reads_the_same_explains_no_skip"]),
    ("the not_run entries are not read", [(' + baseline.get("not_run", {}).get(arm, [])', "", "verdict.py")], ["test_an_entry_for_the_skipped_test_is_the_way_out"]),
    ("the report does not name the failure before a skip", [('if before else ""', 'if False else ""', "verdict.py")], ["test_a_known_failure_explains_no_skip_and_the_report_names_both"]),
]


# #4760. Each mutant runs in a copy that also holds what the results-pr job reads (repo_copy): README.md, docs/results.md, docs/results/ and tests/ci.
UNDELIVERED_MUTANTS = [   # (name, [edits], tests of verdict_test.py Undelivered that must go red)
    ("an open record is read as closed", [('rec is None or rec["state"] != "closed":', "rec is None:")], ["test_an_open_record_is_never_read_as_closed"]),
    ("the word of the copy is not compared with the saved word", [('saved is None or saved["word"] != out["verdict"]["verdict"]', "saved is None")],
     ["test_an_artifact_that_differs_from_the_saved_word_is_not_delivered"]),
    ("the copy is read with no signature check", [('if not ok or not hmac.compare_digest(want.encode("ascii"), env["mac"].encode("utf-8", "replace")):', "if not ok:", "outbox.py")],
     ["test_a_changed_artifact_is_not_delivered_and_is_red"]),
    ("no bound on the number of deliveries", [("if tries >= OB.MAX_TRIES:", "if False:", "collect.py")], ["test_after_five_more_passes_every_pass_asks_until_results_pr_is_green"]),
    ("the give-up issue is asked for one time only", [("if tries >= OB.MAX_TRIES:", "if tries >= OB.MAX_TRIES and not store.drop_outbox(run_id):", "collect.py")],
     ["test_after_five_more_passes_every_pass_asks_until_results_pr_is_green"]),
    ("the delivered job deletes a given-up copy", [('(store.park_outbox if "DELIVERY_GAVE_UP" in out["codes"] else store.drop_outbox)', "store.drop_outbox", "collect_main.py")],
     ["test_after_five_more_passes_every_pass_asks_until_results_pr_is_green"]),
    ("a locked round gives the copy of another round", [("if first is None or r == first", "if True", "collect.py")],
     ["test_a_locked_round_without_its_copy_keeps_its_word", "test_a_locked_round_with_a_refused_copy_keeps_its_word"]),
    ("the copy is not bound to the closing pass", [('if state.get("close") != close:', "if False:")],
     ["test_the_copy_of_a_pass_whose_record_write_failed_is_not_given", "test_the_copy_of_a_pass_whose_state_write_failed_is_not_given"]),
    ("a PR from another author counts", [('return isinstance(user, dict) and user.get("login") == APP_LOGIN and user.get("type") == "Bot"', "return True", "results.py")],
     ["test_a_pr_that_the_app_did_not_open_does_not_count"]),
    ("the code of the artifact deletes a branch", [("if c not in (200, 201) and redo:", 'if c not in (200, 201) and (redo or "REDELIVERY" in out.get("codes", [])):', "results.py")],
     ["test_the_code_redelivery_alone_deletes_no_branch"]),
    ("a failed write of the copy holds the round", [('    except Exception:   # noqa: BLE001\n        del out["outbox"]', '    except KeyError:\n        del out["outbox"]', "collect.py")],
     ["test_a_failed_write_of_the_copy_closes_the_round_and_is_red"]),
    ("the delivered job keeps the copy", [("        self.delete(OB.key_for(run_id))", "        pass")], ["test_a_delivered_round_is_not_delivered_again_to_the_next_pass"]),
    ("the delivered job reads no pin", [("sec = pins.load_secrets(DELIVERED_SECRETS, environ, pins_path)", "sec = dict(environ)", "collect_main.py")],
     ["test_the_delivered_job_deletes_only_what_an_artifact_names_and_only_with_pinned_secrets"]),
    ("a transient error on the saved word is not read again", [("for wait in GET_WAITS:", "for wait in ():", "r2.py")], ["test_two_server_errors_on_the_saved_word_do_not_lose_it"]),
    ("the newer rounds are not named", [('out["newer"] = newer', "pass", "collect.py")], ["test_a_redelivered_round_names_the_newer_rounds_and_goes_above_their_rows"]),
    ("a late round goes after the newer rows", [("at = next((i for i, l in enumerate(lines) if _row_of(l, newer)), last + 1)", "at = last + 1", "results.py")],
     ["test_a_redelivered_round_names_the_newer_rounds_and_goes_above_their_rows"]),
    ("every issue of a redelivery counts a closed one", [('n < out.get("kept_issues", 0)', "again", "collect_main.py")], ["test_a_closed_issue_does_not_hide_a_problem_of_this_pass"]),
    ("no issue of the kept copy counts a closed one", [('n < out.get("kept_issues", 0)', "False", "collect_main.py")], ["test_a_closed_issue_of_the_kept_copy_is_not_opened_again"]),
    ("a changed results file on main is written over", [('if cur.get("sha") != old:', "if False:", "results.py")],
     ["test_a_results_pr_from_an_old_results_file_is_refused", "test_a_results_pr_from_an_old_readme_is_refused"]),
    ("a failed read of the newer rounds reads as a bad copy", [("            unread = True\n", "            bad.append(run_id)\n", "collect.py")],
     ["test_a_failed_read_of_the_newer_rounds_is_not_a_bad_copy"]),
    ("a LIST is sent once", [('c, body = self.retry(lambda: self._call("GET", None, q))', 'c, body = self._call("GET", None, q)', "r2.py")], ["test_one_failed_list_is_read_again"]),
    ("every newer round is said to stay in the README", [('any(line.startswith("| " + ROUND_EPIC + " ") and _row_of(line, [t]) for line in lines)', "True", "results.py")],
     ["test_a_newer_canary_round_is_not_said_to_stay_in_the_readme"]),
    ("the give-up pass opens a closed verdict issue again", [('{"REDELIVERY", "DELIVERY_GAVE_UP"}', '{"REDELIVERY"}', "collect_main.py")],
     ["test_the_give_up_pass_does_not_open_a_closed_verdict_issue_again"]),
]


def repo_copy(root):
    """copy_tree at root/tests, plus the repo files that the results-pr job reads. Returns the conformance dir."""
    conf = copy_tree(os.path.join(root, "tests"))
    repo = os.path.join(SRC, "..", "..")
    shutil.copytree(CI_SRC, os.path.join(root, "tests", "ci"), ignore=shutil.ignore_patterns("__pycache__", "*.pyc"), dirs_exist_ok=True)
    shutil.copytree(os.path.join(repo, "docs", "results"), os.path.join(root, "docs", "results"))
    shutil.copy2(os.path.join(repo, "docs", "results.md"), os.path.join(root, "docs", "results.md"))
    shutil.copy2(os.path.join(repo, "README.md"), os.path.join(root, "README.md"))
    return conf


def apply(tree, edits):
    """True when every edit found its text in the copy and was written."""
    texts = {}
    for old, new, *target in edits:
        f = os.path.join(tree, "round", target[0] if target else "collect_io.py")
        s = texts[f] if f in texts else open(f).read()
        if old not in s:
            return False
        texts[f] = s.replace(old, new)
    for f, s in texts.items():
        open(f, "w").write(s)
    return True


def run_named(tree, names, test="verdict_test.py", prefix="Wired."):
    """(rc, red test names, tests run) of the named tests of one test file in a copy."""
    p = subprocess.run([sys.executable, "-I", os.path.join(tree, "round", test)] + [prefix + n for n in names], capture_output=True, text=True, timeout=600,
                       env={"PATH": os.environ.get("PATH", ""), "PYTHONDONTWRITEBYTECODE": "1"})
    out = p.stdout + p.stderr
    m = re.findall(r"^Ran (\d+) tests? in ", out, re.M)
    return p.returncode, set(re.findall(r"^(?:FAIL|ERROR): (\S+)", out, re.M)), (int(m[-1]) if len(m) == 1 else None)


def _ev(node, env):
    """Evaluate a path expression to a str, or None when it is not static (sys.argv, a call this guard does not model)."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Name):
        return env.get(node.id)
    if isinstance(node, ast.Call):
        f = ast.unparse(node.func)
        a = [_ev(x, env) for x in node.args]
        if f in ("os.path.abspath", "os.path.realpath", "os.path.normpath") and len(a) == 1 and a[0] is not None:
            return os.path.normpath(a[0])
        if f == "os.path.dirname" and len(a) == 1 and a[0] is not None:
            return os.path.dirname(a[0])
        if f == "os.path.join" and a and None not in a:
            return os.path.join(*a)
        if f in ("Path", "pathlib.Path") and len(a) == 1 and a[0] is not None:
            return a[0]
        if f.endswith(".resolve") and not node.args:
            return _ev(node.func.value, env)
    if isinstance(node, ast.Attribute) and node.attr == "parent":
        v = _ev(node.value, env)
        return None if v is None else os.path.dirname(v)
    return None


def _imported(path):
    out = set()
    for n in ast.walk(ast.parse(open(path).read(), path)):
        if isinstance(n, ast.Import):
            out |= {a.name.split(".")[0] for a in n.names}
        elif isinstance(n, ast.ImportFrom) and n.module and not n.level:
            out.add(n.module.split(".")[0])
    return out


def outside_imports(round_dir, ci_dir, deps):
    """The static guard (pagefeather#3053). Returns problems as strings, [] when green.
    1. A sys.path.insert in round/*.py whose target resolves outside tests/conformance must be tests/ci (file:line otherwise). A target that is not static (sys.argv, a runtime arg) is not modelled and is skipped.
    2. Every module those files import that is a file of tests/ci (and every module a dep imports in turn) must be in CI_DEPS."""
    conf = os.path.dirname(round_dir)
    problems = []
    ci_mods = {f[:-3] for f in os.listdir(ci_dir) if f.endswith(".py")} if os.path.isdir(ci_dir) else set()
    names = sorted(f for f in os.listdir(round_dir) if f.endswith(".py"))
    local = {f[:-3] for f in names}
    for fn in names:
        tree = ast.parse(open(os.path.join(round_dir, fn)).read(), fn)
        env = {"__file__": os.path.join(round_dir, fn)}
        for st in tree.body:   # module-level simple assignments, in order (HERE, BROKER_DIR)
            if isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name):
                v = _ev(st.value, env)
                if v is not None:
                    env[st.targets[0].id] = v
        for n in ast.walk(tree):
            if isinstance(n, ast.Call) and ast.unparse(n.func) == "sys.path.insert" and len(n.args) == 2:
                t = _ev(n.args[1], env)
                if t is None:
                    continue
                t = os.path.normpath(t)
                if t != conf and not t.startswith(conf + os.sep) and t != os.path.normpath(ci_dir):
                    problems.append("%s:%d: sys.path.insert reaches %s, outside tests/conformance and not tests/ci" % (fn, n.lineno, t))
    need = {}
    todo = [(os.path.join(round_dir, f), f) for f in names]
    while todo:
        path, who = todo.pop()
        for m in _imported(path):
            if m in ci_mods and m not in local and m not in need:
                need[m] = who
                todo.append((os.path.join(ci_dir, m + ".py"), m + ".py"))
    for m in sorted(need):
        if m + ".py" not in deps:
            problems.append("%s imports %s from tests/ci but %s.py is not in CI_DEPS" % (need[m], m, m))
    return problems


def copy_tree(dst):
    """A copy of tests/conformance at dst/conformance, with CI_DEPS at dst/ci where round/ finds them (../../ci). Returns the conformance dir. Layout from 09adc9bb (lt1218)."""
    conf = os.path.join(dst, "conformance")
    shutil.copytree(SRC, conf, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    os.makedirs(os.path.join(dst, "ci"))
    for n in CI_DEPS:
        shutil.copy2(os.path.join(SRC, "..", "ci", n), os.path.join(dst, "ci", n))
    return conf


def run(tree):
    p = subprocess.run([sys.executable, "-I", os.path.join(tree, "round", "main_test.py"), "-v"], capture_output=True, text=True, timeout=600, env={"PATH": os.environ.get("PATH", ""), "PYTHONDONTWRITEBYTECODE": "1"})
    out = p.stdout + p.stderr
    m = re.findall(r"^MAIN TESTS: ran (\d+)$", out, re.M)
    if not m:   # the run died before it counted: name the crash (only the Traceback and exception lines, bounded)
        hits = [l for l in out.splitlines() if l.startswith("Traceback") or re.match(r"^\w*(Error|Exception)\b", l)]
        print("     no MAIN TESTS count in %s; first lines: %s" % (tree, " | ".join(hits[:8]) or "(no Traceback or Error line)"))
    return p.returncode, set(re.findall(r"^(?:FAIL|ERROR): (\S+)", out, re.M)), (int(m[-1]) if len(m) == 1 else None), out


def main():
    bad = 0

    def check(ok, text):
        nonlocal bad
        print("%s %s" % ("ok " if ok else "BAD", text))
        bad += not ok

    probs = outside_imports(HERE, CI_SRC, CI_DEPS)
    check(not probs, "outside-import guard: round/*.py reaches only tests/ci and imports only CI_DEPS from it%s" % "".join("\n     " + p for p in probs))
    with tempfile.TemporaryDirectory(prefix="collect-io-mutants-") as tmp:
        base = copy_tree(os.path.join(tmp, "base"))
        rc0, red0, n0, out0 = run(base)   # the copy lacks the repo files outside tests/conformance, so four README tests are red in it: PINNED to those four, so any other red in the baseline fails here
        check(red0 == BASELINE_RED and "README_GENERATOR" in out0 and rc0 == 1 and n0 is not None, "baseline copy: exactly the four named README tests red (%s), count %s" % (", ".join(sorted(red0)), n0))
        rc, red, n, _ = run(SRC)
        check(rc == 0 and not red and n is not None, "baseline tree: rc=%d red=%d count=%s" % (rc, len(red), n))
        for i, (name, edits, want) in enumerate(MUTANTS):
            tree = copy_tree(os.path.join(tmp, "m%d" % i))
            texts = {}
            for old, new, *target in edits:
                f = os.path.join(tree, "round", target[0] if target else "collect_io.py")
                s = texts[f] if f in texts else open(f).read()
                if old not in s:
                    break
                texts[f] = s.replace(old, new)
            else:
                for f, s in texts.items():
                    open(f, "w").write(s)
                rc, red, cnt, _ = run(tree)
                extra = red - BASELINE_RED
                # the real rc must agree with the reds read (a run that died reads rc!=0 with no red), and the count line must be the real tree's: "stayed green" can never be "did not run"
                ok = cnt == n and rc == (1 if red else 0) and set(want) <= extra and (bool(want) == bool(extra))
                check(ok, "%s: rc=%d count=%s (want %s) red=%d, wanted %d red" % (name, rc, cnt, n, len(extra), len(want)))
                if not ok and want:
                    print("     missing red: %s" % sorted(set(want) - extra))
                continue
            check(False, "%s: the edit did not apply" % name)
        named = sorted({t for _n, _e, want in VERDICT_MUTANTS for t in want})
        rc, red, cnt = run_named(os.path.join(tmp, "base", "conformance"), named)
        check(rc == 0 and not red and cnt == len(named), "baseline copy, verdict_test.py: rc=%d red=%s count=%s (want %d green)" % (rc, sorted(red), cnt, len(named)))
        for i, (name, edits, want) in enumerate(VERDICT_MUTANTS):
            tree = copy_tree(os.path.join(tmp, "v%d" % i))
            if not apply(tree, edits):
                check(False, "%s: the edit did not apply" % name)
                continue
            rc, red, cnt = run_named(tree, want)
            check(rc == 1 and cnt == len(want) and red == set(want), "%s: rc=%d count=%s red=%s, wanted %s red" % (name, rc, cnt, sorted(red), sorted(want)))
        named = sorted({t for _n, _e, want in UNDELIVERED_MUTANTS for t in want})
        rc, red, cnt = run_named(repo_copy(os.path.join(tmp, "ubase")), named, "verdict_test.py", "Undelivered.")
        check(rc == 0 and not red and cnt == len(named), "baseline copy, Undelivered: rc=%d red=%s count=%s (want %d green)" % (rc, sorted(red), cnt, len(named)))
        for i, (name, edits, want) in enumerate(UNDELIVERED_MUTANTS):
            tree = repo_copy(os.path.join(tmp, "u%d" % i))
            if not apply(tree, edits):
                check(False, "%s: the edit did not apply" % name)
                continue
            rc, red, cnt = run_named(tree, want, "verdict_test.py", "Undelivered.")
            check(rc == 1 and cnt == len(want) and red == set(want), "%s: rc=%d count=%s red=%s, wanted %s red" % (name, rc, cnt, sorted(red), sorted(want)))
        named = sorted({t for _n, _e, want in SKIP_MUTANTS for t in want})
        rc, red, cnt = run_named(os.path.join(tmp, "base", "conformance"), named, prefix="SkippedNames.")
        check(rc == 0 and not red and cnt == len(named), "baseline copy, verdict_test.py SkippedNames: rc=%d red=%s count=%s (want %d green)" % (rc, sorted(red), cnt, len(named)))
        for i, (name, edits, want) in enumerate(SKIP_MUTANTS):
            tree = copy_tree(os.path.join(tmp, "k%d" % i))
            if not apply(tree, edits):
                check(False, "%s: the edit did not apply" % name)
                continue
            rc, red, cnt = run_named(tree, want, prefix="SkippedNames.")
            check(rc == 1 and cnt == len(want) and red == set(want), "%s: rc=%d count=%s red=%s, wanted %s red" % (name, rc, cnt, sorted(red), sorted(want)))
        named = sorted({t for _n, _e, want in SUMMARY_MUTANTS for t in want})
        rc, red, cnt = run_named(os.path.join(tmp, "base", "conformance"), named, "summary_collect_test.py", "")
        check(rc == 0 and not red and cnt == len(named), "baseline copy, summary_collect_test.py: rc=%d red=%s count=%s (want %d green)" % (rc, sorted(red), cnt, len(named)))
        for i, (name, edits, want) in enumerate(SUMMARY_MUTANTS):
            tree = copy_tree(os.path.join(tmp, "s%d" % i))
            if not apply(tree, edits):
                check(False, "%s: the edit did not apply" % name)
                continue
            rc, red, cnt = run_named(tree, want, "summary_collect_test.py", "")
            methods = {w.split(".")[-1] for w in want}
            check(rc == 1 and cnt == len(want) and red == methods, "%s: rc=%d count=%s red=%s, wanted %s red" % (name, rc, cnt, sorted(red), sorted(methods)))
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
