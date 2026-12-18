#!/bin/bash
echo "bash $BASH_VERSION; $(timeout --version | head -1)"
echo "self SigIgn: $(grep SigIgn /proc/$$/status) SigCgt: $(grep SigCgt /proc/$$/status)"
d=$(mktemp -d); mkdir -p $d/run
cat > $d/vps-run.sh <<'EOT'
#!/bin/bash
echo "fake SigIgn: $(grep SigIgn /proc/$$/status)" > "$4/../fake.txt"
trap 'echo partial > "$4/report.json"; exit 130' INT
sleep 30 & wait $!
EOT
run() {  # run <label> <timeout args...>
  rm -f $d/run/report.json
  ( C=$d; ARM_SECS=1; R=$d/run; timeout "${@:2}" "$ARM_SECS" bash $C/vps-run.sh run wp w "$R" ); echo "$1: rc $? report=$([ -s $d/run/report.json ] && echo yes || echo no) $(cat $d/fake.txt)"
}
run plain-INT --signal=INT --kill-after=300
run plain-TERM --signal=TERM
echo "--- inside \$( )"
x=$(run in-subst-INT --signal=INT --kill-after=300); echo "$x"
echo "--- with INT ignored on entry (a background-started shell)"
( trap '' INT; bash -c 'true' ; run ignored-INT --signal=INT --kill-after=300 )
echo "--- python restores INT"
cat > $d/vps-run2.sh <<'EOT'
#!/bin/bash
trap 'echo partial > "$4/report.json"; exit 130' INT
sleep 30 & wait $!
EOT
( C=$d; R=$d/run; rm -f $R/report.json; timeout --signal=INT --kill-after=300 1 python3 -c 'import signal,os,sys; signal.signal(signal.SIGINT, signal.SIG_DFL); os.execvp("bash", ["bash"]+sys.argv[1:])' $d/vps-run2.sh run wp w $R; echo "pyrestore rc $? report=$([ -s $R/report.json ] && echo yes || echo no)" )
