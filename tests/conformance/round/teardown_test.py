#!/usr/bin/env python3
"""Tests of the COLLECT teardown (#2762 item 7, #2763 rows KEPT or LEFT BEHIND and START killed mid-run; ernst TM-CA1216 MUST 9, 14, 17, 19, 29).
Run: python3 -I tests/conformance/round/teardown_test.py. Every case that must refuse asserts the fake saw ZERO delete requests."""
import os
import sys
import unittest
from types import SimpleNamespace

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import teardown as T  # noqa: E402
from collect import _end_box  # noqa: E402
from fakes import FakeOps, UUID, TID, STEM_P, STEM_W, HOST_P, HOST_W, LIVE_HOST  # noqa: E402
from kinds import Refused  # noqa: E402

STEMS = [STEM_P, STEM_W]


def mk(stems=STEMS, **kw):
    o = FakeOps()
    o.azure = {HOST_P: set(), HOST_W: set()}
    o.sleeps = []
    kw.setdefault("sleep", o.sleeps.append)   # no test sleeps for real
    kw.setdefault("group_seen", {s: 0 for s in stems})   # a group a test does not time has waited long enough (#4895)
    return o, T.Teardown(o, stems, **kw)


class Vultr(unittest.TestCase):
    def test_the_mail_host_label_is_refused_and_no_delete_is_sent(self):   # the red case of #2762 item 7
        o, td = mk()
        o.vultr["instance"][UUID(1)] = "postern-mail"
        with self.assertRaises(T.Kept) as c:
            td.owned_vultr(STEM_P, UUID(1))
        self.assertEqual(c.exception.code, "VULTR_LABEL_REFUSED")
        self.assertEqual(o.deletes(), [])
        self.assertIn(UUID(1), o.vultr["instance"])

    def test_a_personal_box_and_a_label_of_another_stem_are_refused(self):
        o, td = mk()
        o.vultr["instance"][UUID(2)] = "my-temp"
        o.vultr["instance"][UUID(3)] = "pfbox-" + STEM_W
        for vid in (UUID(2), UUID(3)):
            with self.assertRaises(T.Kept):
                td.owned_vultr(STEM_P, vid)
        self.assertEqual(o.deletes(), [])

    def test_an_unreadable_label_is_refused_not_guessed(self):
        o, td = mk()
        o.vultr["instance"][UUID(4)] = "pfbox-" + STEM_P
        o.unreadable.add(UUID(4))
        with self.assertRaises(T.Kept):
            td.owned_vultr(STEM_P, UUID(4))
        self.assertEqual(o.deletes(), [])

    def test_the_owned_label_is_deleted_and_read_404(self):
        o, td = mk()
        o.vultr["instance"][UUID(5)] = "pfbox-" + STEM_P
        self.assertEqual(td.owned_vultr(STEM_P, UUID(5)), "gone")
        self.assertEqual([c[0] for c in o.calls], ["vultr_get", "vultr_delete", "vultr_get"])   # read by id, DELETE, read back
        self.assertNotIn(UUID(5), o.vultr["instance"])

    def test_a_delete_that_does_not_read_404_is_kept(self):
        o, td = mk()
        o.vultr["instance"][UUID(6)] = "pfbox-" + STEM_P
        o.stuck.add(UUID(6))
        with self.assertRaises(T.Kept) as c:
            td.owned_vultr(STEM_P, UUID(6))
        self.assertEqual(c.exception.code, "VULTR_NOT_GONE")

    def test_a_firewall_group_needs_the_sentinel_description(self):
        o, td = mk()
        o.vultr["firewall"][UUID(7)] = "pfbox-" + STEM_P            # no sentinel
        o.vultr["firewall"][UUID(8)] = "pfbox-%s sentinel" % STEM_P
        with self.assertRaises(T.Kept):
            td.owned_vultr(STEM_P, UUID(7), "firewall")
        self.assertEqual(td.owned_vultr(STEM_P, UUID(8), "firewall"), "gone")

    def test_a_stem_outside_the_record_or_the_grammar_makes_no_call(self):
        o, td = mk()
        for s in ("cq0000p-b01", "mr1214p-b01", "postern-mail", "cq7k2mp-b01 ", None):
            with self.assertRaises(T.Kept):
                td.owned_vultr(s, UUID(9))
        self.assertEqual(o.calls, [])

    def test_an_id_that_is_not_a_uuid_makes_no_call(self):
        o, td = mk()
        for vid in ("postern-mail", "../instances", UUID(1) + "x", "", None, 5):
            with self.assertRaises(T.Kept):
                td.owned_vultr(STEM_P, vid)
        self.assertEqual(o.calls, [])


class Azure(unittest.TestCase):
    def test_only_404_confirms_an_async_delete(self):
        for status in (0, 403, 409, 500, 503):
            with self.subTest(status=status):
                o, td = mk()
                o.azure[HOST_P] = {STEM_P}
                # The first read proves ownership. Only the read-back fails.
                answers = iter([(200, STEM_P)] + [(status, None)] * T.AZURE_GONE_READS)
                o.azure_get = lambda host, rule: next(answers)
                with self.assertRaises(T.Kept) as error:
                    td.owned_azure_rule(STEM_P, HOST_P, STEM_P)
                self.assertEqual(error.exception.code, "AZURE_NOT_GONE")

    def test_default_poll_delay_uses_real_sleep(self):
        import time
        self.assertIs(T.Teardown(FakeOps(), STEMS).sleep, time.sleep)

    def test_the_stem_rule_is_deleted_and_read_404(self):
        o, td = mk()
        o.azure[HOST_P] = {STEM_P}
        self.assertEqual(td.owned_azure_rule(STEM_P, HOST_P, STEM_P), "gone")
        self.assertEqual(o.azure[HOST_P], set())

    def test_a_rule_name_that_is_not_the_stem_is_refused(self):
        o, td = mk()
        o.azure[HOST_P] = {"allow-all", "AllowAllWindowsAzureIps"}
        for r in ("allow-all", "AllowAllWindowsAzureIps", STEM_P + "x", ""):
            with self.assertRaises(T.Kept):
                td.owned_azure_rule(STEM_P, HOST_P, r)
        self.assertEqual(o.deletes(), [])

    def test_the_live_server_and_another_lanes_server_are_refused_with_no_call(self):
        o, td = mk()
        for h in (LIVE_HOST, "pf-mysql-test", HOST_P + ".evil", HOST_W, "mr1214p-mysql-9.mysql.database.azure.com", None):
            with self.assertRaises(T.Kept) as c:
                td.owned_azure_rule(STEM_P, h, STEM_P)
            self.assertEqual(c.exception.code, "AZURE_HOST_REFUSED")
        self.assertEqual(o.calls, [])

    def test_a_rule_that_stays_is_kept(self):
        o, td = mk()
        o.azure[HOST_P] = {STEM_P}
        o.stuck.add((HOST_P, STEM_P))
        with self.assertRaises(T.Kept) as c:
            td.owned_azure_rule(STEM_P, HOST_P, STEM_P)
        self.assertEqual(c.exception.code, "AZURE_NOT_GONE")

    def test_an_async_delete_that_reads_200_at_first_is_gone_within_the_pass(self):   # #2927: red if the poll is removed
        o, td = mk()
        o.azure[HOST_P] = {STEM_P}
        o.azure_lag[(HOST_P, STEM_P)] = 3   # three reads still answer 200 after the DELETE
        self.assertEqual(td.owned_azure_rule(STEM_P, HOST_P, STEM_P), "gone")
        self.assertEqual([c[0] for c in o.calls].count("azure_delete"), 1)   # polled, never re-deleted
        self.assertEqual(o.sleeps, [T.AZURE_GONE_GAP] * 3)

    def test_the_last_read_of_the_budget_still_counts(self):
        o, td = mk()
        o.azure[HOST_P] = {STEM_P}
        o.azure_lag[(HOST_P, STEM_P)] = T.AZURE_GONE_READS - 1
        self.assertEqual(td.owned_azure_rule(STEM_P, HOST_P, STEM_P), "gone")

    def test_a_rule_still_there_at_the_end_of_the_budget_is_kept_after_every_read(self):   # fail closed
        o, td = mk()
        o.azure[HOST_P] = {STEM_P}
        o.azure_lag[(HOST_P, STEM_P)] = T.AZURE_GONE_READS   # 200 on every read of the budget, 404 only after it
        with self.assertRaises(T.Kept) as c:
            td.owned_azure_rule(STEM_P, HOST_P, STEM_P)
        self.assertEqual(c.exception.code, "AZURE_NOT_GONE")
        self.assertEqual([c[0] for c in o.calls].count("azure_get"), 1 + T.AZURE_GONE_READS)   # the first read, then the whole budget
        self.assertEqual(o.sleeps, [T.AZURE_GONE_GAP] * (T.AZURE_GONE_READS - 1))
        self.assertEqual(sum(o.sleeps), 25)   # bounded: 25 s, never open ended


class Token(unittest.TestCase):
    def test_a_token_whose_name_is_not_the_stem_is_refused(self):
        o, td = mk()
        o.tokens[TID("a")] = "pf-conformance-mint"
        with self.assertRaises(T.Kept) as c:
            td.owned_token(STEM_P, TID("a"))
        self.assertEqual(c.exception.code, "TOKEN_NAME_REFUSED")
        self.assertEqual(o.deletes(), [])

    def test_a_protected_id_and_a_bad_id_are_refused_with_no_call(self):
        o, td = mk(protected_tokens=[TID("b")])
        for t in (TID("b"), "x" * 32, TID("c")[:-1], None):
            with self.assertRaises(T.Kept):
                td.owned_token(STEM_P, t)
        self.assertEqual(o.calls, [])

    def test_the_box_token_is_deleted_by_id_and_read_404(self):
        o, td = mk()
        o.tokens[TID("d")] = STEM_P + "-cf"
        self.assertEqual(td.revoke(STEM_P, TID("d")), "gone")
        self.assertEqual(o.tokens, {})

    def test_known_token_is_deleted_but_fetch_stays_blocked_when_list_fails(self):
        o, td = mk()
        tid = TID("d")
        o.tokens[tid] = STEM_P + "-cf"
        o.broken.add("token_list")
        revoked = set()
        ops = SimpleNamespace(mark_revoked=revoked.add)
        state = {}

        _end_box(STEM_P, {"token_id": tid}, state, {}, "done", td, ops, None, "run000000000000")

        self.assertEqual(state["teardown"]["token"], "kept:TOKEN_LIST_UNREADABLE")
        self.assertNotIn(STEM_P, revoked)
        self.assertEqual([call[0] for call in o.calls],
                         ["cf_token_get", "cf_token_delete", "cf_token_get", "cf_token_find"])
        self.assertTrue(("cf_token_delete", tid) in o.calls)

    def test_revoke_lists_duplicate_names_and_requires_final_absence(self):
        o, td = mk()
        name = STEM_P + "-cf"
        o.tokens.update({TID("d"): name, TID("e"): name, TID("f"): "resident"})
        find = o.cf_token_find
        o.cf_token_find = lambda n: find(n) + ([TID("e")] if TID("e") not in o.tokens else [])
        with self.assertRaisesRegex(T.Kept, "^TOKEN_NOT_GONE$"):
            td.revoke(STEM_P, TID("d"))
        self.assertEqual(list(o.tokens.values()), ["resident"])
        o.cf_token_find = find
        self.assertEqual(td.revoke(STEM_P, TID("d")), "gone")

    def test_a_token_that_survives_its_delete_is_not_proven_and_kept(self):
        o, td = mk()
        o.tokens[TID("e")] = STEM_P + "-cf"
        o.stuck.add(TID("e"))
        with self.assertRaises(T.Kept) as c:
            td.revoke(STEM_P, TID("e"))
        self.assertEqual(c.exception.code, "TOKEN_NOT_GONE")


class Box(unittest.TestCase):
    def full(self):
        o, td = mk()
        o.tokens[TID("a")] = STEM_P + "-cf"
        o.vultr["instance"][UUID(1)] = "pfbox-" + STEM_P
        o.vultr["firewall"][UUID(2)] = "pfbox-%s sentinel" % STEM_P
        o.azure[HOST_P] = {STEM_P}
        return o, td

    def test_azure_rule_is_deleted_before_the_instance(self):
        o, td = mk()
        host = next(h for h in T.K.AZURE_HOSTS if T.azure_server_for(STEM_P, h))
        o.azure[host] = {STEM_P}
        o.vultr["instance"][UUID(1)] = T.label_for(STEM_P, "instance")
        result = td.box(STEM_P, {"instance": UUID(1), "azure_host": host})
        self.assertEqual((result["azure_rule"], result["instance"]), ("gone", "gone"))
        order = [call[0] for call in o.calls]
        self.assertLess(order.index("azure_delete"), order.index("vultr_delete"))

    def test_a_box_whose_azure_rule_lags_is_gone_in_one_pass(self):   # #2927
        o, td = self.full()
        o.azure_lag[(HOST_P, STEM_P)] = 2
        r = td.box(STEM_P, {"token": TID("a"), "instance": UUID(1), "firewall": UUID(2), "azure_host": HOST_P})
        self.assertTrue(T.all_gone(r), r)

    def test_every_item_is_deleted_and_read_back(self):
        o, td = self.full()
        r = td.box(STEM_P, {"token": TID("a"), "instance": UUID(1), "firewall": UUID(2), "azure_host": HOST_P})
        self.assertTrue(T.all_gone(r), r)
        self.assertEqual(sorted(r), ["azure_rule", "boxlog", "cf", "creds", "firewall", "instance", "r2", "token"])
        self.assertEqual((o.tokens, o.vultr["instance"], o.vultr["firewall"], o.azure[HOST_P]), ({}, {}, {}, set()))

    def test_an_id_the_record_lacks_is_found_by_name_start_killed_mid_run(self):   # #2763: START killed mid-run
        o, td = self.full()
        r = td.box(STEM_P, {})   # START died after the mint and the create: the record names no id
        self.assertTrue(T.all_gone(r), r)
        self.assertEqual((o.tokens, o.vultr["instance"], o.vultr["firewall"], o.azure[HOST_P]), ({}, {}, {}, set()))

    def test_an_item_not_proven_gone_stays_kept_and_names_the_item(self):   # #2763: KEPT items
        o, td = self.full()
        o.creds = 200      # a creds object still reads present
        o.r2_ok = False    # box/<stem>/ is not empty
        o.cf_clean = False
        r = td.box(STEM_P, {"token": TID("a"), "instance": UUID(1), "firewall": UUID(2), "azure_host": HOST_P})
        self.assertFalse(T.all_gone(r))
        self.assertEqual(T.kept_items(r), ["cf", "creds", "r2"])
        o.creds, o.r2_ok, o.cf_clean = 404, True, True   # the next pass
        self.assertTrue(T.all_gone(td.box(STEM_P, {})))

    def test_a_resident_in_the_id_slot_of_the_record_is_never_deleted(self):   # a forged or wrong id: the label check is the control
        o, td = self.full()
        o.vultr["instance"][UUID(3)] = "postern-mail"
        r = td.box(STEM_P, {"token": TID("a"), "instance": UUID(3), "firewall": UUID(2), "azure_host": HOST_P})
        self.assertEqual(r["instance"], "kept:VULTR_LABEL_REFUSED")
        self.assertIn(UUID(3), o.vultr["instance"])
        self.assertNotIn(("vultr_delete", "instance", UUID(3)), o.calls)


class GroupOfALiveBox(unittest.TestCase):   # #4982: an instance with no firewall group takes all inbound
    def world(self):
        o, td = mk()
        o.vultr["instance"][UUID(1)] = "pfbox-" + STEM_P
        o.vultr["firewall"][UUID(2)] = "pfbox-%s sentinel" % STEM_P
        return o, td

    def group_deletes(self, o):
        return [c for c in o.deletes() if c[0] == "vultr_delete" and c[1] == "firewall"]

    def test_an_instance_that_stays_keeps_its_group_in_box_and_in_leftovers(self):
        o, td = self.world()
        o.stuck.add(UUID(1))
        r = td.box(STEM_P, {"instance": UUID(1), "firewall": UUID(2)})
        self.assertEqual((r["instance"], r["firewall"]), ("kept:VULTR_NOT_GONE", "kept:VULTR_INSTANCE_UNPROVEN"))
        self.assertEqual(td.leftovers(only=STEMS)["firewall:" + STEM_P], "kept:VULTR_INSTANCE_UNPROVEN")
        self.assertEqual(self.group_deletes(o), [])

    def test_leftovers_alone_keeps_the_group_of_an_instance_that_stays(self):
        o, td = self.world()
        o.stuck.add(UUID(1))
        o.vultr["instance"][UUID(3)] = "pfbox-" + STEM_P   # a second instance of the stem that does go: it frees nothing
        self.assertEqual(td.leftovers(only=STEMS)["firewall:" + STEM_P], "kept:VULTR_INSTANCE_UNPROVEN")
        self.assertEqual(self.group_deletes(o), [])

    def test_every_instance_with_the_label_is_tried_and_one_that_stays_keeps_the_group(self):
        for ids in ({}, {"instance": UUID(1)}):
            for stays, goes in ((1, 3), (3, 1)):
                o, td = self.world()
                o.vultr["instance"][UUID(3)] = "pfbox-" + STEM_P
                o.stuck.add(UUID(stays))
                r = td.box(STEM_P, ids)
                self.assertEqual((r["instance"], r["firewall"]), ("kept:VULTR_NOT_GONE", "kept:VULTR_INSTANCE_UNPROVEN"), (ids, stays))
                self.assertNotIn(UUID(goes), o.vultr["instance"], (ids, stays))
                self.assertEqual(self.group_deletes(o), [], (ids, stays))

    def test_a_listed_instance_with_no_readable_id_keeps_the_group(self):
        for run in ("box", "leftovers"):
            o, td = self.world()
            del o.vultr["instance"][UUID(1)]
            o.vultr["instance"][None] = "pfbox-" + STEM_P
            if run == "box":
                r = td.box(STEM_P, {})
                got = (r["instance"], r["firewall"])
            else:
                r = td.leftovers(only=STEMS)
                got = (r["instance:" + STEM_P], r["firewall:" + STEM_P])
            self.assertEqual(got, ("kept:VULTR_ID_BAD", "kept:VULTR_INSTANCE_UNPROVEN"), run)
            self.assertEqual(self.group_deletes(o), [], run)

    def test_an_instance_that_cannot_be_read_keeps_the_group(self):
        o, td = self.world()
        o.unreadable.add(UUID(1))
        self.assertEqual(td.box(STEM_P, {"instance": UUID(1), "firewall": UUID(2)})["firewall"], "kept:VULTR_INSTANCE_UNPROVEN")
        self.assertEqual(self.group_deletes(o), [])

    def test_an_instance_list_that_cannot_be_read_keeps_the_recorded_group(self):
        o, td = self.world()
        o.broken.add("vultr_list")
        self.assertEqual(td.box(STEM_P, {"firewall": UUID(2)})["firewall"], "kept:VULTR_INSTANCE_UNPROVEN")
        self.assertEqual(self.group_deletes(o), [])

    def test_a_group_that_is_already_gone_still_reads_gone(self):
        o, td = self.world()
        o.stuck.add(UUID(1))
        del o.vultr["firewall"][UUID(2)]
        self.assertEqual(td.box(STEM_P, {"instance": UUID(1), "firewall": UUID(2)})["firewall"], "gone")


class YoungGroup(unittest.TestCase):   # #4895: the instance of an unclear create can still appear, so its group stays
    NOW = 1_800_000_000

    def case(self, ago=None, **kw):
        o, td = mk(now=lambda: self.NOW, group_seen={} if ago is None else {STEM_P: self.NOW - ago}, **kw)
        o.vultr["firewall"][UUID(2)] = "pfbox-%s sentinel" % STEM_P
        return o, td

    def sent(self, o):
        return [c[0] for c in o.calls if c[0] == "vultr_delete"]

    def test_the_first_sight_is_kept_and_noted_by_box_and_by_leftovers(self):
        o, td = self.case()
        self.assertEqual(td.box(STEM_P, {})["firewall"], "kept:VULTR_GROUP_YOUNG")
        self.assertEqual(td.leftovers(only=STEMS)["firewall:" + STEM_P], "kept:VULTR_GROUP_YOUNG")
        self.assertEqual((self.sent(o), td.group_seen), ([], {STEM_P: self.NOW}))

    def test_the_wait_ends_at_its_length(self):
        o, td = self.case(ago=T.GROUP_WAIT_SECS - 1)
        self.assertEqual(td.box(STEM_P, {})["firewall"], "kept:VULTR_GROUP_YOUNG")
        o, td = self.case(ago=T.GROUP_WAIT_SECS)
        self.assertEqual(td.box(STEM_P, {})["firewall"], "gone")

    def test_a_recorded_instance_frees_the_group(self):
        o, td = self.case()
        self.assertEqual(td.box(STEM_P, {"instance": UUID(1)})["firewall"], "gone")
        o, td = self.case(had_instance=[STEM_P])
        self.assertEqual(td.leftovers(only=STEMS)["firewall:" + STEM_P], "gone")

    def test_an_instance_that_appears_is_deleted_and_then_its_group(self):
        o, td = self.case()
        o.vultr["instance"][UUID(1)] = "pfbox-" + STEM_P
        r = td.box(STEM_P, {})
        self.assertEqual((r["instance"], r["firewall"]), ("gone", "gone"))


class Leftovers(unittest.TestCase):
    def test_owned_labels_of_the_open_record_are_found_by_listing_and_residents_are_not_touched(self):
        o, td = mk()
        o.vultr["instance"].update({UUID(1): "pfbox-" + STEM_P, UUID(2): "postern-mail", UUID(3): "my-temp", UUID(4): "pfbox-cq0000p-b01", UUID(5): "pfbox-cq7k2mp-b99"})
        o.vultr["firewall"].update({UUID(6): "pfbox-%s sentinel" % STEM_W, UUID(7): "office"})
        o.azure[HOST_P] = {STEM_P, "keep-me"}
        o.azure[HOST_W] = {"cq0000w-b01"}
        r = td.leftovers(only=STEMS)
        self.assertEqual(sorted(k for k in r if k != "ignored"), ["azure_rule:" + STEM_P, "firewall:" + STEM_W, "instance:" + STEM_P])
        self.assertTrue(T.all_gone(r), r)
        self.assertEqual(set(o.vultr["instance"]), {UUID(2), UUID(3), UUID(4), UUID(5)})   # residents, another round, a stem not in the record: all still there
        self.assertEqual(o.vultr["firewall"], {UUID(7): "office"})
        self.assertEqual(o.azure[HOST_P], {"keep-me"})
        self.assertEqual(r["ignored"], 4 + 1 + 1 + 1)
        order = [call[0] for call in o.calls]
        self.assertLess(order.index("azure_delete"), order.index("vultr_delete"))

    def test_only_limits_the_sweep_so_a_running_box_is_not_destroyed(self):
        o, td = mk()
        o.vultr["instance"].update({UUID(1): "pfbox-" + STEM_P, UUID(2): "pfbox-" + STEM_W})
        r = td.leftovers(only=[STEM_W])   # STEM_P is a RUNNING box; only the box START never finished is swept
        self.assertEqual(set(o.vultr["instance"]), {UUID(1)})
        self.assertEqual([k for k in r if k != "ignored"], ["instance:" + STEM_W])

    def test_an_instance_that_stays_after_the_sweep_is_reported_kept(self):
        o, td = mk()
        o.vultr["instance"][UUID(1)] = "pfbox-" + STEM_P
        o.stuck.add(UUID(1))
        self.assertEqual(T.kept_items(td.leftovers(only=STEMS)), ["instance:" + STEM_P])


class Isolation(unittest.TestCase):
    """Ernst #2777 notes 1 and 2, #2778 findings 1 and 3: an ops call that raises costs one item, never the pass."""

    def test_a_raising_ops_call_keeps_that_item_and_the_next_items_still_run(self):
        o, td = mk()
        o.tokens[TID("a")] = STEM_W + "-cf"
        o.vultr["instance"][UUID(1)] = "pfbox-" + STEM_W
        o.broken.add("azure_list:" + HOST_P)
        r = td.box(STEM_P, {})   # lane p: no host in the record, so the list of lane p hosts is read and raises
        self.assertEqual(r["azure_rule"], "kept:OPS_ERROR")
        self.assertEqual((r["creds"], r["r2"], r["cf"]), ("gone", "gone", "gone"))   # the items after it still ran
        r2 = td.box(STEM_W, {})                                                          # and the NEXT box is torn down in the same pass
        self.assertTrue(T.all_gone(r2), r2)
        self.assertEqual((o.tokens, o.vultr["instance"]), ({}, {}))

    def test_an_unreadable_vultr_list_keeps_the_instance_and_firewall_items_only(self):
        o, td = mk()
        o.broken.add("vultr_list")
        r = td.box(STEM_P, {"token": None})
        self.assertEqual((r["instance"], r["firewall"]), ("kept:OPS_ERROR", "kept:OPS_ERROR"))
        self.assertEqual(r["token"], "gone")

    def test_two_tokens_with_the_name_are_both_deleted_by_the_owned_rule(self):
        o, td = mk()
        o.tokens[TID("a")] = STEM_P + "-cf"
        o.tokens[TID("b")] = STEM_P + "-cf"
        self.assertEqual(td.box(STEM_P, {})["token"], "gone")
        self.assertEqual(o.tokens, {})

    def test_an_incomplete_token_list_is_kept_never_read_as_none(self):
        o, td = mk()
        o.tokens[TID("a")] = STEM_P + "-cf"
        o.broken.add("token_list")
        self.assertEqual(td.box(STEM_P, {})["token"], "kept:TOKEN_LIST_UNREADABLE")
        self.assertEqual(o.tokens, {TID("a"): STEM_P + "-cf"})

    def test_a_404_on_an_azure_rule_needs_a_readable_host_list_that_lacks_it(self):
        o, td = mk()
        o.broken.add("azure_list:" + HOST_P)
        r = td.box(STEM_P, {"azure_host": HOST_P})
        self.assertEqual(r["azure_rule"], "kept:OPS_ERROR")   # the GET said 404, but a wrong parent also says 404: not proof

    def test_leftovers_needs_the_stems_named_and_the_empty_set_sweeps_nothing(self):
        o, td = mk()
        o.vultr["instance"][UUID(1)] = "pfbox-" + STEM_P
        with self.assertRaises(TypeError):
            td.leftovers()
        td.leftovers(only=[])
        self.assertEqual(o.deletes(), [])

    def test_the_r2_purge_runs_before_the_creds_read(self):
        o, td = mk()
        order = []
        o.r2_purge = lambda s: order.append("r2") or True
        o.creds_status = lambda s: order.append("creds") or 404
        td.box(STEM_P, {})
        self.assertEqual(order, ["r2", "creds"])


class DuplicateRows(unittest.TestCase):   # ernst #2777 note 1, #2778 finding 4
    def test_two_rows_of_one_label_never_let_gone_replace_kept(self):
        o, td = mk()
        o.vultr["instance"].update({UUID(1): "pfbox-" + STEM_P, UUID(2): "pfbox-" + STEM_P})
        o.stuck.add(UUID(1))   # the first row survives its delete, the second is deleted
        r = td.leftovers(only=STEMS)
        self.assertEqual(sorted(k for k in r if k != "ignored"), ["instance:" + STEM_P, "instance:" + STEM_P + "#2"])
        self.assertEqual(T.kept_items(r), ["instance:" + STEM_P])
        self.assertFalse(T.all_gone(r))

    def test_one_rule_name_on_two_hosts_keeps_two_results(self):
        o, td = mk()
        o.azure[HOST_P] = {STEM_P}
        o.azure["mr1214p-mysql-2.mysql.database.azure.com"] = {STEM_P}
        o.stuck.add((HOST_P, STEM_P))
        r = td.leftovers(only=STEMS)
        self.assertEqual(len([k for k in r if k != "ignored"]), 2)
        self.assertEqual(len(T.kept_items(r)), 1)

    def test_try_never_replaces_a_kept_item_by_gone(self):
        o, td = mk()
        out = {}
        td._try(out, STEM_P, "x", lambda: T._kept("R2_NOT_EMPTY"))
        td._try(out, STEM_P, "x", lambda: "gone")
        self.assertTrue(out == {"x": "kept:R2_NOT_EMPTY"})

    def test_try_records_only_fixed_exception_codes(self):
        o, td = mk()
        for exc, expected in (
            (T.Kept("UNKNOWN"), "OPS_ERROR"),
            (T.Kept("TOKEN_NOT_GONE\n::"), "OPS_ERROR"),
            (Refused("UNKNOWN", "response"), "OPS_ERROR"),
            (Refused("R2_NOT_EMPTY", "response"), "R2_NOT_EMPTY"),
            (RuntimeError("R2_NOT_EMPTY"), "OPS_ERROR"),
        ):
            with self.subTest(exception_type=type(exc).__name__, expected=expected):
                def fail():
                    raise exc

                out = {}
                td._try(out, STEM_P, "r2", fail)
                self.assertTrue(out == {"r2": "kept:" + expected})


class Grammar(unittest.TestCase):
    def test_a_record_stem_outside_the_grammar_is_refused_at_construction(self):
        for bad in ("postern-mail", "cq7k2mp-b1", "CQ7K2MP-B01", "cq7k2mx-b01"):
            with self.assertRaises(ValueError):
                T.Teardown(FakeOps(), [bad])


class Boxlog(unittest.TestCase):   # pf#3323, ernst TM-BS1219 N9, SM-18 to SM-20
    def test_every_stem_of_the_record_deletes_its_key_after_the_token_and_reads_it_back(self):
        o, td = mk()
        for stem in STEMS:
            r = td.box(stem, {})
            self.assertEqual(r["boxlog"], "gone", r)
        self.assertEqual([c for c in o.calls if c[0] == "boxlog_delete"], [("boxlog_delete", STEM_P), ("boxlog_delete", STEM_W)])
        order = [c[0] for c in o.calls[:o.calls.index(("boxlog_delete", STEM_P))]]
        self.assertIn("cf_token_find", order)   # N10: the token is revoked before the key goes

    def test_a_200_after_the_delete_keeps_the_stem(self):
        o, td = mk()
        o.boxlog = {"delete": 200, "get": 200, "gone": False}
        r = td.box(STEM_P, {})
        self.assertEqual(r["boxlog"], "kept:BOXLOG_NOT_GONE")
        self.assertEqual(T.kept_items(r), ["boxlog"])
        self.assertFalse(T.all_gone(r))

    def test_a_gone_claim_without_a_404_read_keeps_the_stem(self):
        o, td = mk()
        for bad in ({"gone": True, "get": 500}, {"gone": True}, {"get": 404}, None, "gone"):
            o.boxlog = bad
            self.assertEqual(td.box(STEM_P, {})["boxlog"], "kept:BOXLOG_NOT_GONE", bad)

    def test_a_stem_outside_the_record_is_refused_before_any_api_call(self):
        o, td = mk()
        with self.assertRaises(T.Kept) as c:
            td.box("cq7k2mp-b99", {})
        self.assertEqual(c.exception.code, "STEM_NOT_OWNED")
        self.assertEqual(o.calls, [])

    def test_the_item_is_known_to_the_saved_state(self):
        import cstate as CS
        self.assertIn("boxlog", CS.ITEM_KEYS)
        self.assertIn("boxlog", T.ITEMS)
        self.assertIn("BOXLOG_NOT_GONE", T.KEPT_CODES)


if __name__ == "__main__":
    r = unittest.main(exit=False, verbosity=1).result
    n = r.testsRun
    print("TEARDOWN TESTS: ran %d" % n)
    sys.exit(0 if r.wasSuccessful() and not r.skipped and n >= 34 else 1)
