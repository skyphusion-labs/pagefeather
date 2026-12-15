#!/bin/bash
# preflight fake of vps-run.sh: install does nothing; run writes the Playwright report the job reads, with the tier's expected total.
case "${1:-}" in
  install) exit 0 ;;
  run)
    suite=$2; R=$4; mkdir -p "$R"
    kind=${SITE_KIND:-b-dosql}
    n=$(bash -c 'eval "$(sed -n "/^expected_total()/,/^}/p" "$1")"; expected_total "$2" "$3"' _ "${PF_PREFLIGHT_JOB:?}" "$suite" "$kind")
    printf '{"stats":{"expected":%s,"unexpected":0,"skipped":0,"flaky":0,"duration":1}}\n' "$n" > "$R/report.json"
    echo "fake suite $suite: $n tests"; exit 0 ;;
esac
exit 2
