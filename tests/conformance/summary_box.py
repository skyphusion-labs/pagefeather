#!/usr/bin/env python3
"""The box side of the failure summary (#4176, epic #4733, TM-RP1226 N13, N14). box-job.sh calls it from its EXIT trap, before redact.py, once for each
report-<arm>.json of the stage (the first counted report of the arm), and writes the result as summary-<arm>.json next to it.

The content is summary.extract of the raw report: the closed fields of one failure, no trace, no report body, no request. One thing is added here: each name
is the name of the REDACTED report, because that is the report COLLECT reads the names from, and a summary with another name is refused. Two tests with one
name after the masks are one entry; the other one counts under `over`.

redact.py reads the finished file too. A joined name (suite > test) can have a shape there that its parts in the report do not have. Such an entry is left out
and counts under `over`: with another name than the report has, COLLECT refuses the whole arm.

With --repeats-dir (the folder of the repeat step of this job for the arm, #4807), each entry also gets one line for each failed first try of the counted run:
the run number, the class, the line and one filtered line of error text, made the same way as the line of the first run. Each line, and each first
run, also has the record of its whole message (#4808: fingerprint, length, element lines); a file that is refused with the records is made without them. The raw reports stay in that folder. A name
with no readable report gets no line, and COLLECT reads that as a missing error, never as the same one. The lines never cost the summary of the first run: when the
file with them is refused, the file is made without them.

Writes the whole file or nothing: exit 0 with the file, any other exit without one. The output of this program holds a fixed word only.
"""
import argparse
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "round")]
import summary as S        # noqa: E402 (it puts tests/ci on the path)
import failures as FL      # noqa: E402
import failure_rows as FR  # noqa: E402
import failure_summary_rows as SR  # noqa: E402
import redact as RD        # noqa: E402
import repeats as RP       # noqa: E402

REPEAT_BUDGET_S = 10   # after this, no counted report is read and no line is made. A read that has started is not cut: the step has one time limit for the whole file


class Refused(Exception):
    pass


def _masks(text, forms):
    """The two masks of redact.py, over the whole text, as redact.py runs them."""
    return RD.redact_text(RD.mask_values(text, forms)[0])[0]


def _section(out):
    return SR.section_ok({"state": SR.READ, "failures": out["failures"], "over": out["over"], "masked": out["masked"]})


def repeat_lines(repeats_dir, forms, records):
    """{escaped name of the first report: ([line], masks in those lines)} from the counted run of one arm. Never raises."""
    out, stop = {}, time.monotonic() + REPEAT_BUDGET_S

    def late():
        return time.monotonic() > stop

    try:
        for name, spec_file, tries in RP.failed_tries(os.path.join(repeats_dir, "plan.json"), os.path.join(repeats_dir, "counted"), late):
            lines, masked = [], 0
            for run, result in tries:
                if late():
                    return out
                f, n = S._failure(name, spec_file, {"results": [result]}, run, forms, records)
                lines.append({k: f[k] for k in SR.REPEAT_KEYS + ("full",)})
                masked += n
            out[name] = lines, masked
    except Exception:   # noqa: BLE001 - N17: untrusted reports; a missing line is a named state at COLLECT
        pass
    return out


def build(report_path, forms, repeats_dir=None):
    """The box form of one report, as the bytes of the file. Raises Refused when the report gives none."""
    records = S.Records()
    lines = repeat_lines(repeats_dir, forms, records) if repeats_dir else {}
    for again, full in ((lines, True), (lines, False)):
        try:
            return _build(report_path, forms, again, full, records)
        except Exception:   # noqa: BLE001 - neither the records of #4808 nor the lines of the repeats cost the summary of the first run
            pass
    return _build(report_path, forms, {}, False, records)


def _build(report_path, forms, lines, full, records):
    with open(report_path, "rb") as f:
        data = f.read(FL.MAX_REPORT + 1)
    box = S.extract(data, 0, forms, records if full else S.Records(0))   # no time is spent on records that are dropped
    if box is None:
        raise Refused("report")
    if not full:
        box["failures"] = SR.without_full(box)["failures"]
        lines = {n: ([{k: r[k] for k in SR.REPEAT_KEYS} for r in rows], m) for n, (rows, m) in lines.items()}
    text = RD.mask_report(data.decode("utf-8", "surrogateescape"), forms)[0]   # the report as redact.py will leave it
    listed = FL.read_report(text.encode("utf-8", "surrogateescape"))
    if listed["state"] != FR.READ:
        raise Refused("redacted report")
    renamed = RP._masked_names(report_path, forms, text)
    kept, changed, hidden = {}, set(), {}
    for f in box["failures"]:
        old = f["name"]
        name = renamed[old] if old in renamed else FR.encode_name(RP.mask_title(FR.decode_name(old), forms))
        # #5097: scan.py reads each name of this file decoded, so a name the plain mask changes is not written (it counts under `over`)
        if name in listed["names"] and name not in kept and RP._mask_plain(name, forms) == name:
            again, hidden[name] = lines.get(old, ([], 0))
            kept[name] = dict(f, name=name, repeats=again)
            if name != old:
                changed.add(name)
    while True:   # each round that goes on leaves out one entry or more
        out = {"v": 1, "failures": [kept[n] for n in sorted(kept)], "over": min(len(listed["names"]) + listed["unreadable"] - len(kept), SR.MAX_COUNT),
               "masked": min(box["masked"] + len(changed & set(kept)) + sum(hidden[n] for n in kept), SR.MAX_COUNT)}
        if not _section(out):   # every bound and closed field of N14, on the box too
            raise Refused("section")
        plain = json.dumps(out, sort_keys=True, indent=1, ensure_ascii=True) + "\n"   # one field on each line: redact.py reads the file next
        after = _masks(plain, forms)
        if after == plain:
            break
        left = json.loads(after)   # what redact.py will leave; a text that is no JSON any more ends in Refused
        renamed_again = [f["name"] for f, g in zip(out["failures"], left["failures"]) if f["name"] != g["name"]]
        if not renamed_again:
            try:   # the reader of COLLECT, which masks each text again: a mask of redact.py in a text is not in the alphabet of the strict rule
                S._box_section(after.encode("ascii"), forms)
            except ValueError:
                raise Refused("redacted section") from None
            break
        for name in renamed_again:
            del kept[name]
    raw = plain.encode("ascii")
    if len(raw) > S.MAX_BYTES:
        raise Refused("size")
    return raw


def main(argv=None):
    ap = argparse.ArgumentParser(prog="summary_box")
    ap.add_argument("--values-file", required=True)
    ap.add_argument("--report", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--repeats-dir")
    a = ap.parse_args(argv)
    try:
        raw = build(a.report, RD.all_forms(RD.load_values(a.values_file)), a.repeats_dir)
        with open(a.out, "wb") as f:
            f.write(raw)
    except Exception:   # noqa: BLE001 - N17: the report is untrusted text, and no error of it may show in an output or change the job
        print("summary: refused", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
