#!/bin/bash
# #4368: the throwaway endpoint box on Google Cloud. One network of its own, one inbound port (tcp 3306), no service
# account. The port is open to Cloudflare's published ranges only, the standard list and the Worker TCP list, as a
# direct site's database is (deploy/azure-mysql/README.md, "Plan the Cloudflare Worker TCP allowlist"), read fresh by
# the same generator. IPv4 only: the box has no IPv6 address. Never widen the rule to make a case pass.
# NOTHING here runs before the change request for the live parts is approved.
# The project is one made for this test (pf-l3-...), and up refuses one that already holds anything. The keys travel
# in instance metadata: every reader of the project can read them until the instance is gone.
#   PF_L3_PROJECT=... box.sh up <sub-zone> <folder with g.pem g.key [e.pem e.key]> <out folder>   prints the address
#   PF_L3_PROJECT=... box.sh mode tls|S | log | down [out folder]
# up writes egress-record.json (for the run record) and egress-ranges.txt in the out folder. The list file stays until
# down has read the teardown back.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd -P)
P=${PF_L3_PROJECT:?set PF_L3_PROJECT}
case "$P" in pf-l3-?*) ;; *) echo "box.sh: the project is not one made for this test (pf-l3-...)" >&2; exit 2 ;; esac
ZONE=${PF_L3_ZONE:-us-central1-a}
REGION=${ZONE%-*}
N=l3-endpoint
gc() { gcloud --project "$P" --quiet "$@"; }

# Each list must answer, and answer nothing. A list that fails is not a teardown.
absent() {
  local what=$1 got
  shift
  got=$(gc "$@" --format='value(name)') || { echo "box.sh: could not read the $what list" >&2; return 1; }
  [ -z "$got" ] || { echo "box.sh: $what still there: $got" >&2; return 1; }
  echo "read back: no $what"
}

case "${1:-}" in
  up)
    sub=${2:?sub-zone} certs=${3:?certificate folder} out=${4:?out folder}
    [ -d "$out" ] || { echo "box.sh: $out is not a folder" >&2; exit 2; }
    [ ! -e "$out/egress-ranges.txt" ] || { echo "box.sh: $out has the list of a box that was not torn down" >&2; exit 2; }
    # The names, keys, dates and public chains of G and E, and the folder itself.
    node "$HERE/certs.mjs" check --dir "$certs" --sub-zone "$sub" --out "$out" >&2
    work=$(mktemp -d "${TMPDIR:-/tmp}/l3-box.XXXXXX")
    trap 'rm -rf "${work:?}"' EXIT
    umask 077
    # Case U: a chain of its own, right name, valid dates. Its CA key is deleted with the folder.
    openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=l3 untrusted CA' -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
    openssl req -newkey rsa:2048 -nodes -subj "/CN=u.$sub" -keyout "$work/u.key" -out "$work/u.csr" 2>/dev/null
    printf 'subjectAltName=DNS:u.%s\nbasicConstraints=CA:FALSE\n' "$sub" > "$work/u.ext"
    openssl x509 -req -in "$work/u.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial -days 2 -extfile "$work/u.ext" -out "$work/u-leaf.pem" 2>/dev/null
    cat "$work/u-leaf.pem" "$work/ca.pem" > "$work/u.pem"
    # Before the first cloud call: a feed that fails or is empty stops here.
    egress="$HERE/../../deploy/lib/edge_egress.py"
    python3 -I "$egress" cloudflare-hyperdrive --family ipv4 --output "$work/standard.json"
    python3 -I "$egress" cloudflare-direct --family ipv4 --output "$work/direct.json"
    python3 -I "$HERE/egress.py" "$work/standard.json" "$work/direct.json" "$out"
    # The project holds nothing, so that down can only find what this run made.
    absent instance compute instances list >&2
    absent address compute addresses list >&2
    absent disk compute disks list >&2
    absent 'firewall rule' compute firewall-rules list >&2
    absent network compute networks list --filter="name=$N" >&2
    files="l3-listener=$HERE/listener.py,l3-g-pem=$certs/g.pem,l3-g-key=$certs/g.key,l3-u-pem=$work/u.pem,l3-u-key=$work/u.key"
    [ ! -s "$certs/e.pem" ] || files="$files,l3-e-pem=$certs/e.pem,l3-e-key=$certs/e.key"
    gc compute networks create "$N" --subnet-mode=custom >&2
    gc compute networks subnets create "$N" --network="$N" --region="$REGION" --range=192.168.77.0/29 >&2
    rule=1
    while read -r ranges; do
      name=$N
      [ "$rule" -eq 1 ] || name=$N-$rule
      gc compute firewall-rules create "$name" --network="$N" --direction=INGRESS --action=ALLOW --rules=tcp:3306 --source-ranges="$ranges" >&2 </dev/null
      rule=$((rule + 1))
    done < "$out/egress-ranges.txt"
    gc compute instances create "$N" --zone="$ZONE" --machine-type=e2-micro --subnet="$N" \
      --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud \
      --no-service-account --no-scopes --max-run-duration=12h --instance-termination-action=DELETE \
      --metadata="l3-sub-zone=$sub,l3-mode=tls" --metadata-from-file="startup-script=$HERE/box-start.sh,$files" >&2
    gc compute instances describe "$N" --zone="$ZONE" --format='value(networkInterfaces[0].accessConfigs[0].natIP)'
    ;;
  mode)
    case "${2:-}" in tls | S) ;; *) echo "box.sh: mode is tls or S" >&2; exit 2 ;; esac
    gc compute instances add-metadata "$N" --zone="$ZONE" --metadata="l3-mode=$2"
    ;;
  log) gc compute instances get-serial-port-output "$N" --zone="$ZONE" ;;
  down)
    # A part that was never made must not stop the rest. The read-backs below decide.
    gc compute instances delete "$N" --zone="$ZONE" || true
    for name in $(gc compute firewall-rules list --filter="name~^$N" --format='value(name)'); do
      gc compute firewall-rules delete "$name" || true
    done
    gc compute networks subnets delete "$N" --region="$REGION" || true
    gc compute networks delete "$N" || true
    rc=0
    absent instance compute instances list --filter="name=$N" || rc=1
    absent address compute addresses list || rc=1
    absent disk compute disks list --filter="name=$N" || rc=1
    absent 'firewall rule' compute firewall-rules list --filter="name~^$N" || rc=1
    absent subnet compute networks subnets list --filter="name=$N" || rc=1
    absent network compute networks list --filter="name=$N" || rc=1
    [ "$rc" -ne 0 ] || [ -z "${2:-}" ] || rm -f "${2:?}/egress-ranges.txt"
    exit "$rc"
    ;;
  *) echo "box.sh: up, mode, log or down" >&2; exit 2 ;;
esac
