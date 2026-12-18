#!/bin/bash
echo "bash $BASH_VERSION; $(timeout --version | head -1); $(lsb_release -ds 2>/dev/null)"; which -a timeout
d=$(mktemp -d); mkdir -p $d/run
cat > $d/vps-run.sh <<'EOT'
#!/bin/bash
trap 'echo "got INT" >> "$4/../sig.txt"; echo partial > "$4/report.json"; exit 130' INT
trap 'echo "got TERM" >> "$4/../sig.txt"; exit 143' TERM
sleep 30 & wait $!
EOT
run() {
  rm -f $d/run/report.json $d/sig.txt; s=$(date +%s)
  ( R=$d/run; timeout "$@" bash $d/vps-run.sh run wp w "$R" ); echo "[$*]: rc $? $(( $(date +%s)-s )) s report=$([ -s $d/run/report.json ] && echo yes || echo no) sig=$(tr '\n' ',' < $d/sig.txt 2>/dev/null)"
}
run --signal=INT 1
run -s INT 1
run --signal=INT --kill-after=5 1
run -s INT -k 5 1
run --signal=INT --kill-after=300 1
run --foreground --signal=INT 1
run --signal=TERM 1
