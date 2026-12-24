#!/usr/bin/env python3
"""docs/results/route-evidence.md: the table and the notes carry the same mark for each cell (pagefeather#3829).
Links and anchors are checked by tests/ci/doc_links.py. Run: python3 -I tests/ci/route_evidence_test.py"""
import os
import re
import sys

PAGE = os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../docs/results/route-evidence.md')
MARK = re.compile(r'^(unsupported|unmeasured|fixture|hosted|hosted, other command|upstream)( \((failed|mixed|part)\))?$')


def problems(text):
    # Inside a "### N." section every line that is not empty is a note: a line that the pattern does not read is a fault.
    cols, table, notes, route, bad = [], {}, {}, None, []
    for line in text.splitlines():
        cells = [c.strip() for c in line.strip('|').split('|')]
        if line.startswith('## '):
            route = None
        if line.startswith('| # | Route |'):
            cols = cells[2:]
        elif cols and re.match(r'\| \d+ \|', line):
            table.update({(cells[0], c): m for c, m in zip(cols, cells[2:], strict=True)})
        elif m := re.match(r'### (\d+)\. ', line):
            route = m[1]
        elif route and line.strip():
            m = re.match(r'- \*\*(.+?)\*\* \((.+?(?:\((?:failed|mixed|part)\))?)\): ', line)
            if not m:
                bad.append(f'route {route}: a line that is not a note: "{line[:60]}"')
            elif (route, m[1]) in notes:
                bad.append(f'route {route}, {m[1]}: two notes')
            else:
                notes[route, m[1]] = m[2]
    if not table:
        bad.append('no table was found')
    for key, mark in table.items():
        if not MARK.match(mark):
            bad.append(f'route {key[0]}, {key[1]}: unknown mark "{mark}"')
        if key in notes and notes[key] != mark:
            bad.append(f'route {key[0]}, {key[1]}: the table says "{mark}", the note says "{notes[key]}"')
        if key not in notes and mark not in ('unmeasured', 'unsupported'):
            bad.append(f'route {key[0]}, {key[1]}: "{mark}" has no note')
    bad += [f'route {r}, {c}: a note with no table cell' for r, c in notes if (r, c) not in table]
    return bad


def main():
    with open(PAGE, encoding='utf-8') as f:
        text = f.read()
    # Controls: each planted defect must be reported.
    plants = [('| hosted | upstream |', '| fixture | upstream |'), ('- **Add** (hosted)', '- **Add** (fixture)'), ('- **Add** (', '- **Nothing** ('),
              ('- **Add** (', '- **Add** hosted : '), ('- **Add** (', '* **Add** ('),
              ('- **Add** (', '- **Add** (fixture): x\n- **Add** (')]
    for old, new in plants:
        assert old in text and problems(text.replace(old, new, 1)), f'control not caught: {new}'
    bad = problems(text)
    for b in bad:
        print('FAIL', b)
    if not bad:
        print('ok    route evidence: the table and the notes agree')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
