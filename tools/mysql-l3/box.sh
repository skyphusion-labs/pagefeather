#!/bin/bash
# #4368: the throwaway endpoint box on Google Cloud. One network of its own, one inbound rule (tcp 3306), no service
# account. NOTHING here runs before the change request for the live parts is approved.
#   PF_L3_PROJECT=... box.sh up <sub-zone> <folder with g.pem g.key [e.pem e.key]>   prints the address
#   PF_L3_PROJECT=... box.sh mode tls|S | log | down
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd -P)
P=${PF_L3_PROJECT:?set PF_L3_PROJECT}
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
    sub=${2:?sub-zone} certs=${3:?certificate folder}
    for f in g.pem g.key; do [ -s "$certs/$f" ] || { echo "box.sh: $certs/$f is missing" >&2; exit 2; }; done
    work=$(mktemp -d "${TMPDIR:-/tmp}/l3-box.XXXXXX")
    trap 'rm -rf "${work:?}"' EXIT
    umask 077
    # Case U: a chain of its own, right name, valid dates. Its CA key is deleted with the folder.
    openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=l3 untrusted CA' -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
    openssl req -newkey rsa:2048 -nodes -subj "/CN=u.$sub" -keyout "$work/u.key" -out "$work/u.csr" 2>/dev/null
    printf 'subjectAltName=DNS:u.%s\nbasicConstraints=CA:FALSE\n' "$sub" > "$work/u.ext"
    openssl x509 -req -in "$work/u.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial -days 2 -extfile "$work/u.ext" -out "$work/u-leaf.pem" 2>/dev/null
    cat "$work/u-leaf.pem" "$work/ca.pem" > "$work/u.pem"
    files="l3-listener=$HERE/listener.py,l3-g-pem=$certs/g.pem,l3-g-key=$certs/g.key,l3-u-pem=$work/u.pem,l3-u-key=$work/u.key"
    [ ! -s "$certs/e.pem" ] || files="$files,l3-e-pem=$certs/e.pem,l3-e-key=$certs/e.key"
    gc compute networks create "$N" --subnet-mode=custom >&2
    gc compute networks subnets create "$N" --network="$N" --region="$REGION" --range=192.168.77.0/29 >&2
    gc compute firewall-rules create "$N" --network="$N" --direction=INGRESS --action=ALLOW --rules=tcp:3306 --source-ranges=0.0.0.0/0 >&2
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
    gc compute firewall-rules delete "$N" || true
    gc compute networks subnets delete "$N" --region="$REGION" || true
    gc compute networks delete "$N" || true
    rc=0
    absent instance compute instances list --filter="name=$N" || rc=1
    absent address compute addresses list || rc=1
    absent disk compute disks list --filter="name=$N" || rc=1
    absent 'firewall rule' compute firewall-rules list --filter="name=$N" || rc=1
    absent subnet compute networks subnets list --filter="name=$N" || rc=1
    absent network compute networks list --filter="name=$N" || rc=1
    exit "$rc"
    ;;
  *) echo "box.sh: up, mode, log or down" >&2; exit 2 ;;
esac
