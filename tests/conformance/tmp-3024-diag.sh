#!/bin/bash
echo "$(timeout --version | head -1)"
d=$(mktemp -d); mkdir -p $d/run
cat > $d/child.sh <<'EOT'
#!/bin/bash
trap 'echo "child got INT" >> "$1/sig.txt"; echo partial > "$1/run/report.json"; exit 130' INT
sleep 30 & wait $!
EOT
cat > $d/vps-run.sh <<'EOT'
#!/bin/bash
# like vps-run.sh: the suite runs as a foreground child of this script
bash "$(dirname "$0")/child.sh" "$(dirname "$0")"
echo "parent continues rc $?" >> "$(dirname "$0")/sig.txt"
EOT
run() {
  rm -f $d/run/report.json $d/sig.txt; s=$(date +%s)
  ( timeout "$@" bash $d/vps-run.sh ); echo "[$*]: rc $? $(( $(date +%s)-s )) s report=$([ -s $d/run/report.json ] && echo yes || echo no) sig=$(tr '\n' ',' < $d/sig.txt 2>/dev/null)"
}
run --signal=INT 1
run --foreground --signal=INT 1
run --signal=TERM 1
echo "--- node child"
cat > $d/n.js <<'EOT'
process.on('SIGINT', () => { require('fs').writeFileSync(process.argv[2] + '/run/report.json', 'partial'); process.exit(130); });
setTimeout(() => {}, 30000);
EOT
cat > $d/vps-run.sh <<'EOT'
#!/bin/bash
d=$(dirname "$0")
npx_like() { node "$d/n.js" "$d"; }
npx_like
echo "parent continues rc $?" >> "$d/sig.txt"
EOT
run --signal=INT 1
