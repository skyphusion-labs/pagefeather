#!/bin/bash
# Mutation run of the pagefeather#1781 checks. The original and an unmutated copy must pass.
# Each edit must change the copy, and bind-host-test.mjs must report a failed assertion for every mutant.
#   deploy/provision/tests/bind-host-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
DEPLOY=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/bind-host-mut.XXXXXX")
trap 'rm -rf "$T"' EXIT
node "$HERE/bind-host-test.mjs" > "$T/before" 2>&1 || { echo "FAIL the original is not green before the mutations"; tail -3 "$T/before"; exit 1; }
echo "PASS the original is green before the mutations"
copy_source() {
  mkdir -p "$1" && cp -R "$DEPLOY/provision" "$DEPLOY/onboard" "$DEPLOY/release" "$1/"
}
control=$T/control
copy_source "$control" || exit 1
PF_SRC=$control node "$HERE/bind-host-test.mjs" > "$T/control.out" 2>&1 || {
  echo "FAIL the unmutated copy is not green"
  cat "$T/control.out"
  exit 1
}
echo "PASS the unmutated copy is green before the mutations"
bad=0; n=0
mutate() { # <name> <file under provision/> <old> <new>
  n=$((n + 1))
  local d=$T/m$n
  copy_source "$d" || exit 1
  python3 -I - "$d/provision/$2" "$3" "$4" << 'PY' || { echo "FAIL $1: the mutation did not apply (the text to break is not in $2 once)"; bad=$((bad + 1)); return; }
import sys
f, old, new = sys.argv[1:4]
s = open(f).read()
if s.count(old) != 1:
    raise SystemExit(1)
open(f, "w").write(s.replace(old, new))
PY
  if cmp -s "$DEPLOY/provision/$2" "$d/provision/$2"; then echo "FAIL $1: the copy equals the original"; bad=$((bad + 1)); return; fi
  local status=0 failed
  PF_SRC=$d node "$HERE/bind-host-test.mjs" > "$T/out.$n" 2>&1 || status=$?
  failed=$(grep -c '^FAIL ' "$T/out.$n")
  if [ "$status" = 1 ] && [ "$failed" -gt 0 ] && [ "$(tail -1 "$T/out.$n")" = "$failed failing" ]; then
    echo "PASS $1: red"
    grep '^FAIL ' "$T/out.$n" | sed 's/^FAIL /  Failed assertion: /'
  else
    echo "FAIL $1: expected a completed test run with failed assertions (exit $status)"
    cat "$T/out.$n"
    bad=$((bad + 1))
  fi
}
mutate "cli remove: the entry script check" cli.mjs "if (entry && entry.script !== \`site-\${name}\`) {" "if (false) {"
mutate "removeNamespaceSite: the entry script check" provision.mjs "if (entry && entry.script !== \`site-\${name}\`) throw" "if (false) throw"
mutate "hostname add and status: the entry script check" cli.mjs "if (!own || own.script !== \`site-\${parsed.name}\`) {" "if (!own) {"
mutate "hostInZone: a lookalike suffix passes" preflight.mjs 'h.endsWith(`.${z}`)' 'h.endsWith(z)'
mutate "bindSaasHost: the zone check is skipped" preflight.mjs "if (!hostInZone(host, z.name)) return" "if (false) return"
mutate "bindSaasHost: an unset host is not derived" preflight.mjs "const derived = !env.WP_HOSTNAME;" "const derived = false;"
mutate "siteHostname: the workers.dev default stays on the SaaS path" cli.mjs "if (!env.WP_HOSTNAME && env.WFP_SAAS_ZONE_ID) throw" "if (false) throw"
mutate "add: the zone binding is skipped" cli.mjs "env = await withBoundHost(ctx, parsed.name, env, err); // #1781: inside" "// #1781: inside"
mutate "remove: the zone binding is skipped" cli.mjs "env = await withBoundHost(ctx, parsed.name, env, (m) => console.error(m)); // #1781, also for --no-entry" "// #1781, also for --no-entry"
mutate "update: the zone binding is skipped" cli.mjs "env = await withBoundHost(ctx, parsed.name, env, (m) => console.error(m)); // #1781
" "// #1781
"
mutate "hostname: the zone binding is skipped" cli.mjs "env = await withBoundHost(ctx, parsed.name, env, err);
  const siteKey" "const siteKey"
mutate "preflight: the zone binding is skipped" preflight.mjs "const b = await bindSaasHost(ctx, parsed.name, env);" "const b = { host: env.WP_HOSTNAME };"
mutate "deleteProxiedHostname: any content is deleted" ops.mjs "&& rec.content === '100::' && rec.proxied === true;" ";"
mutate "deleteProxiedHostname: any type is deleted" ops.mjs "&& rec.type === 'AAAA' && typeof rec.name" "&& typeof rec.name"
mutate "deleteProxiedHostname: another name is deleted" ops.mjs "rec.name.toLowerCase() === String(hostname).toLowerCase()" "true"
mutate "FQDN check of the host is skipped" preflight.mjs "if (typeof host !== 'string' || !DOMAIN_RE.test(host)) return" "if (false) return"
mutate "FQDN check of the zone name is skipped" preflight.mjs "if (!DOMAIN_RE.test(z.name)) return" "if (false) return"
mutate "install follows redirects" ops.mjs "{ method: 'POST', headers, redirect: 'manual' }" "{ method: 'POST', headers }"
mutate "cache versions follow redirects" ops.mjs "{ method, headers, redirect: 'manual' }" "{ method, headers }"
mutate "install treats a 3xx as a try that can pass" ops.mjs "if (status >= 300 && status < 400) throw new Error(\`HTTP" "if (false) throw new Error(\`HTTP"
mutate "cache versions treat a 3xx like any other" ops.mjs "if (res.status >= 300 && res.status < 400) throw new Error(\`/_ocversions" "if (false) throw new Error(\`/_ocversions"
mutate "the apex refusal no longer says how to attach an apex customer domain" preflight.mjs "attach it with: site hostname add" "attach it with: site host add"
mutate "an apex customer domain is checked against the SaaS zone" cli.mjs "const fallbackHostname = env.WFP_SAAS_FALLBACK;" "const fallbackHostname = env.WFP_SAAS_FALLBACK; if (!parsed.domain.endsWith('.skyphusionwp.dev')) throw new Error('domain not in the zone');"
mutate "the zone apex is accepted as a site host" preflight.mjs "return h.endsWith(\`.\${z}\`);" "return h.endsWith(\`.\${z}\`) || h === z;"
echo "$n mutants, $bad not killed"
[ "$bad" = 0 ]
