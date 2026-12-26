#!/usr/bin/env python3
"""The box side of the failure summary (#4176, epic #4733, TM-RP1226 N13, N14). box-job.sh calls it from its EXIT trap, before redact.py, once for each
report-<arm>.json of the stage (the first counted report of the arm), and writes the result as summary-<arm>.json next to it.

The content is summary.extract of the raw report: the closed fields of one failure, no trace, no report body, no request. One thing is added here: each name
is the name of the REDACTED report, because that is the report COLLECT reads the names from, and a summary with another name is refused. Two tests with one
name after the masks are one entry; the other one counts under `over`.

redact.py reads the finished file too. A joined name (suite > test) can have a shape there that its parts in the report do not have. Such an entry is left out
and counts under `over`: with another name than the report has, COLLECT refuses the whole arm.

Writes the whole file or nothing: exit 0 with the file, any other exit without one. The output of this program holds a fixed word only.
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "round")]
import summary as S        # noqa: E402 (it puts tests/ci on the path)
import failures as FL      # noqa: E402
import failure_rows as FR  # noqa: E402
import failure_summary_rows as SR  # noqa: E402
import redact as RD        # noqa: E402
import repeats as RP       # noqa: E402


class Refused(Exception):
    pass


def _masks(text, forms):
    """The two masks of redact.py, over the whole text, as redact.py runs them."""
    return RD.redact_text(RD.mask_values(text, forms)[0])[0]


def _section(out):
    return SR.section_ok({"state": SR.READ, "failures": out["failures"], "over": out["over"], "masked": out["masked"]})


def build(report_path, forms):
    """The box form of one report, as the bytes of the file. Raises Refused when the report gives none."""
    with open(report_path, "rb") as f:
        data = f.read(FL.MAX_REPORT + 1)
    box = S.extract(data, 0, forms)
    if box is None:
        raise Refused("report")
    text = _masks(data.decode("utf-8", "surrogateescape"), forms)
    listed = FL.read_report(text.encode("utf-8", "surrogateescape"))
    if listed["state"] != FR.READ:
        raise Refused("redacted report")
    renamed = RP._masked_names(report_path, forms, text)
    kept, changed = {}, set()
    for f in box["failures"]:
        old = f["name"]
        name = renamed[old] if old in renamed else FR.encode_name(RP.mask_title(FR.decode_name(old), forms))
        if name in listed["names"] and name not in kept:
            kept[name] = dict(f, name=name)
            if name != old:
                changed.add(name)
    while True:   # each round that goes on leaves out one entry or more
        out = {"v": 1, "failures": [kept[n] for n in sorted(kept)], "over": min(len(listed["names"]) + listed["unreadable"] - len(kept), SR.MAX_COUNT),
               "masked": min(box["masked"] + len(changed & set(kept)), SR.MAX_COUNT)}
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
    a = ap.parse_args(argv)
    try:
        raw = build(a.report, RD.all_forms(RD.load_values(a.values_file)))
        with open(a.out, "wb") as f:
            f.write(raw)
    except Exception:   # noqa: BLE001 - N17: the report is untrusted text, and no error of it may show in an output or change the job
        print("summary: refused", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
