#!/bin/bash
# psa1206 load job (#1706 approach A, #1819 WfP kind a), run on a deploy/box throwaway (no --creds).
# Template: make-job.sh replaces @@B_A@@ and @@B_K@@ with the two site urls (the only per-run values).
# R1 (TM-PSA1206): this job holds two public urls and a pinned public sha. No admin password, operator
# token, Cloudflare/PlanetScale/Vultr/R2 key or database name ever reaches the box. load.py runs with
# SETUP=0 CLEANUP=0 ADMINS=0 and never sends x-spike-token.
# Method matches results.md row 187 (Azure): LEVELS x 20 s, nocache, BUYERS 0.2. One load.py run per level,
# so client CPU can be sampled (/proc/stat, 1 s) over exactly that level.
# Outputs (BOX_OUTPUTS): tier-A.txt tier-K.txt errlog-A.jsonl errlog-K.jsonl info.txt run.log
set -u
export HOME=/root
B_A=@@B_A@@
B_K=@@B_K@@
PF_SHA=e1595009883ade5da3431a8b17db1f7e00b5f6f5
LOAD_SHA256=ac1e839d529a441d0164ea37028e25b5855a07034dcb8ee47632af7216700603
LEVELS_LIST="1 5 10 25 50 100"
SECS=20
OUT=/root/out
mkdir -p $OUT; cd /root
exec > $OUT/run.log 2>&1

curl -q -fsSL "https://raw.githubusercontent.com/skyphusion-labs/pagefeather/$PF_SHA/tests/load/load.py" -o load.py || { echo "load.py fetch failed"; exit 2; }
got=$(sha256sum load.py | cut -d' ' -f1)
[ "$got" = "$LOAD_SHA256" ] || { echo "load.py sha256 mismatch: $got"; exit 3; }
command -v python3 >/dev/null || { echo "no python3"; exit 4; }

{
  echo "date_utc $(date -u +%FT%TZ)"; echo "pf_sha $PF_SHA"; echo "load_sha256 $got"
  echo "nproc $(nproc)"; echo "mem_kib $(awk '/MemTotal/{print $2}' /proc/meminfo)"
  echo "kernel $(uname -r)"; echo "python $(python3 -V 2>&1)"
  echo "method LEVELS=$LEVELS_LIST SECONDS=$SECS LOAD_MODE=nocache BUYERS=0.2 SETUP=0 CLEANUP=0 ADMINS=0"; echo "note approach A (tier A) runs the deploy.sh cron every minute; tier K is WfP kind a"
  for b in "$B_A" "$B_K"; do [ "$b" = none ] && continue; echo "preflight $b GET / $(curl -q -s -o /dev/null -m 60 -w '%{http_code} %{time_total}s' "$b/")"; done
} > $OUT/info.txt

cpu() { awk '/^cpu /{idle=$5+$6; t=0; for(i=2;i<=9;i++) t+=$i; print idle, t}' /proc/stat; }
sample() { # $1 file; one busy percent per second until /root/.stopsamp exists
  local pi pt i t d
  read -r pi pt < <(cpu)
  while [ ! -e /root/.stopsamp ]; do
    sleep 1; read -r i t < <(cpu); d=$((t-pt))
    [ "$d" -gt 0 ] && echo $(( 100*(d-(i-pi))/d ))
    pi=$i; pt=$t
  done > "$1"
}

run_level() { # tier url users
  local tier=$1 b=$2 n=$3 f=/root/lv.$1.$3
  rm -f /root/.stopsamp
  sample $f.cpu & local sp=$!
  B=$b SETUP=0 CLEANUP=0 ADMINS=0 LEVELS=$n SECONDS=$SECS BUYERS=0.2 LOAD_MODE=nocache ERRLOG=$OUT/errlog-$tier.jsonl python3 load.py > $f.out 2> $f.err
  local rc=$?
  touch /root/.stopsamp; wait $sp
  local stats; stats=$(awk '{s+=$1; if($1>m)m=$1; c++} END{if(c)printf "cpu_mean_pct=%.1f cpu_max_pct=%d cpu_samples=%d",s/c,m,c; else print "cpu_mean_pct=NA"}' $f.cpu)
  {
    echo "@@level tier=$tier users=$n rc=$rc $stats nproc=$(nproc) loadavg=\"$(cut -d' ' -f1-3 /proc/loadavg)\" end=$(date -u +%FT%TZ)"
    cat $f.out
    echo "@@stderr"; tail -n 5 $f.err
  } >> $OUT/tier-$tier.txt
}

fail=0
for pair in "A $B_A" "K $B_K"; do
  tier=${pair%% *}; url=${pair#* }
  [ "$url" = none ] && continue   # a tier whose url is "none" is not run (a one-tier job)
  : > $OUT/tier-$tier.txt
  for n in $LEVELS_LIST; do run_level "$tier" "$url" "$n"; done
  sleep 30
done
echo "job done"
exit $fail
