#!/bin/bash
# #4368: start script of the throwaway endpoint box (box.sh puts it in the instance metadata). No inbound port but
# 3306 is open, so there is no SSH: the listener's lines go to the serial console.
set -euo pipefail
attr() { curl -q -sf -H 'Metadata-Flavor: Google' "http://metadata.google.internal/computeMetadata/v1/instance/attributes/$1"; }
install -d -m 0755 /opt/l3
install -d -m 0700 -o nobody /opt/l3/certs
attr l3-listener > /opt/l3/listener.py
chmod 0644 /opt/l3/listener.py
umask 077
for f in g.pem g.key u.pem u.key; do attr "l3-${f/./-}" > "/opt/l3/certs/$f"; done
# E comes only when its certificate was given.
if attr l3-e-pem > /opt/l3/certs/e.pem; then attr l3-e-key > /opt/l3/certs/e.key; else rm -f /opt/l3/certs/e.pem; fi
chown nobody /opt/l3/certs/*
# The console is how the box shows its state: 3306 does not answer the operator.
for f in /opt/l3/certs/*.pem; do echo "l3-cert $(basename "$f") $(openssl x509 -noout -enddate -fingerprint -sha256 -in "$f" | tr '\n' ' ')"; done
echo tls > /opt/l3/mode
chmod 0644 /opt/l3/mode
systemd-run --unit=l3-listener -p User=nobody -p StandardOutput=journal+console -p Restart=on-failure \
  python3 -I /opt/l3/listener.py --sub-zone "$(attr l3-sub-zone)" --certs /opt/l3/certs --mode-file /opt/l3/mode
# The case S switch is instance metadata, so it needs no inbound port.
while sleep 5; do
  new=$(attr l3-mode) || new=tls
  [ "$new" = "$(cat /opt/l3/mode)" ] || { echo "$new" > /opt/l3/mode; echo "l3-mode $new"; }
done
