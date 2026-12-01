#!/bin/bash
# protocol P: label, rounds. Heavy batch series then keep the isolate hot with light writes-free GETs; ends after rounds.
cd ~/scratch/bd1201-rc
L=$1; R=${2:-2}
echo "start $(date -u +%FT%TZ)" > P-$L.txt
for r in $(seq 1 $R); do
  for n in 5 10 10 25 25 50 5 5; do python3 -I heavy.py $n P$L >> P-$L.txt; sleep 8; done
done
echo "end $(date -u +%FT%TZ)" >> P-$L.txt
