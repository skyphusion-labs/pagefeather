#!/bin/bash
# protocol W: like P, but each heavy batch is preceded by a light GET (boots a fresh runtime alone) and a 6 s wait.
cd ~/scratch/bd1201-rc
L=$1; R=${2:-2}
echo "start $(date -u +%FT%TZ)" > P-$L.txt
for r in $(seq 1 $R); do
  for n in 5 10 10 25 25 50 5 5; do
    curl -s -o /dev/null -A bd1201-rollins/1 "https://wp-bd1201.skyphusion.workers.dev/wp-json/?warm=$RANDOM"; sleep 6
    python3 -I heavy.py $n P$L >> P-$L.txt; sleep 8
  done
done
echo "end $(date -u +%FT%TZ)" >> P-$L.txt
