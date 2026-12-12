#!/bin/bash
# az1212: rebuild the README table from the perf files. Usage: bash table.sh (run in this folder).
set -euo pipefail
ms() { python3 -I -c "import datetime as d,sys;print(int(d.datetime.fromisoformat(sys.argv[1].replace('Z','+00:00')).timestamp()*1000))" "$1"; }
while read -r r arm a b; do
  f=$(mktemp); gunzip -c "perf-$r.jsonl.gz" > "$f"
  python3 -I stats.py "$r-$arm" "$f" "$(ms "$a")" "$(ms "$b")" | head -1; rm -f "$f"
done <<'W'
z1 serial 2026-12-12T10:04:01Z 2026-12-12T10:06:54Z
z1 wp 2026-12-12T10:06:54Z 2026-12-12T10:13:03Z
z2 serial 2026-12-12T10:27:13Z 2026-12-12T10:29:43Z
z2 wp 2026-12-12T10:29:43Z 2026-12-12T10:35:15Z
p1 serial 2026-12-12T10:01:39Z 2026-12-12T10:05:08Z
p1 wp 2026-12-12T10:05:08Z 2026-12-12T10:12:46Z
p2 serial 2026-12-12T10:25:27Z 2026-12-12T10:28:41Z
p2 wp 2026-12-12T10:28:41Z 2026-12-12T10:35:25Z
W
