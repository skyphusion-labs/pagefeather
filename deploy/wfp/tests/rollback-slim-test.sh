#!/bin/bash
# Test of #507: the slim rollback artifact. It holds only what the deploy uploads, and a rollback
# from it deploys upload inputs byte-equal to the original deploy's. It runs the pinned wrangler
# (deploy/wr) with --dry-run --outdir on a small app shaped like b-dosql: the four build/ imports,
# vendor/ wasm and loader, a node_modules package, a node: built-in (unenv from deploy/tools), the
# static assets with _pf/ boot packs, and the build/ parts the deploy never uploads (wordpress/,
# cache/, logs). The artifact goes through the real lib.sh write_rollback_artifact,
# save_rollback_tree and rollback_deploy_dir and the real rollback_artifact.py, against a stand-in
# S3 (fake-s3.py). The app sits in a root with copies of deploy/wr and deploy/tools, as
# runtime sits in the repo, so the original deploy and the rollback both run as they
# do for a real site. No account.
#   deploy/wfp/tests/rollback-slim-test.sh
# What is compared: every file wrangler writes to --outdir (the bundle and its modules) except
# README.md (a note with a timestamp) and index.js.map (its sourceRoot is the out dir; the site
# config sets no upload_source_maps, so it is never uploaded), and every file of build/public.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
"$REPO/deploy/wr" --version > /dev/null 2>&1 || { echo "FAIL the pinned wrangler (deploy/wr) does not run"; exit 1; }
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
T=$(cd "$(mktemp -d)" && pwd -P)   # physical, as lib.sh ROOT and the rollback mirror are
python3 -I "$HERE/fake-s3.py" "$T/port" & S3PID=$!
trap 'kill $S3PID 2>/dev/null; wait $S3PID 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
export WFP_S3_ENDPOINT="http://127.0.0.1:$(cat "$T/port")" WFP_S3_KEY_ID=test-key WFP_S3_SECRET=test-secret CLOUDFLARE_ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
# shellcheck disable=SC1091
. "$HERE/../lib.sh"
ROOT=$T/root; mkdir -p "$ROOT/deploy/wfp"; cp -p "$REPO/deploy/wr" "$ROOT/deploy/wr"; cp -p "$REPO/deploy/wfp/obs_settings.py" "$ROOT/deploy/wfp/"
mkdir -p "$ROOT/deploy/lib"; cp -p "$REPO/deploy/lib/cf_retry.py" "$ROOT/deploy/lib/"
python3 -I -c 'import shutil, sys; shutil.copytree(sys.argv[1], sys.argv[2], symlinks=True)' "$REPO/deploy/tools" "$ROOT/deploy/tools"
WR=$ROOT/deploy/wr

# The app, at the same depth below its root as runtime.
FA=$T/root/apps/b2-app; mkdir -p "$FA/build/public/wp-includes" "$FA/build/public/_pf/abc" "$FA/build/wordpress/wp-admin" "$FA/build/cache/src" "$FA/vendor" "$FA/node_modules/fakedep"
cat > "$FA/index.js" <<'JS'
import siteZip from './build/site.zip';
import opcacheZip from './build/opcache.zip';
import BUILD_ID from './build/build-id.js';
import OPCACHE_BOOT from './build/opcache-boot-index.js';
import wasmModule from './vendor/php_8_3.wasm';
import * as loader from './vendor/php_8_3.js';
import { performance } from 'node:perf_hooks';
import { hi } from 'fakedep';
import { helper } from './helper.mjs';
export default { async fetch() { return new Response([siteZip.byteLength, opcacheZip.byteLength, BUILD_ID, JSON.stringify(OPCACHE_BOOT), typeof wasmModule, Object.keys(loader).length, hi(), helper(), performance.now() > 0].join(' ')); } };
JS
echo 'export function helper() { return "h"; }' > "$FA/helper.mjs"
echo '{"name":"app","private":true,"type":"module"}' > "$FA/package.json"
echo '{"name":"fakedep","version":"1.0.0","type":"module","main":"index.js"}' > "$FA/node_modules/fakedep/package.json"
echo 'export function hi() { return "hi"; }' > "$FA/node_modules/fakedep/index.js"
printf '\0asm\1\0\0\0' > "$FA/vendor/php_8_3.wasm"
echo 'export const ready = 1;' > "$FA/vendor/php_8_3.js"
head -c 20000 /dev/urandom > "$FA/build/site.zip"
# Byte 100 is X. A write of X at that offset changes nothing, and the bundle
# then compares equal (1 of 256 for /dev/urandom; CI run 43660179897, #599).
# Plant it so a control that writes X goes red on every run.
python3 -c 'import sys; p=sys.argv[1]; d=bytearray(open(p,"rb").read()); d[100]=ord("X"); open(p,"wb").write(d)' "$FA/build/site.zip"
head -c 9000 /dev/urandom > "$FA/build/opcache.zip"
echo 'export default "ab96cafab127";' > "$FA/build/build-id.js"
echo 'export default {"id":"abc","chunks":["boot-0.zip"]};' > "$FA/build/opcache-boot-index.js"
echo 'a{}' > "$FA/build/public/wp-includes/a.css"; head -c 5000 /dev/urandom > "$FA/build/public/_pf/abc/boot-0.zip"
head -c 300000 /dev/urandom > "$FA/build/wordpress/wp-admin/never-uploaded.php"
head -c 300000 /dev/urandom > "$FA/build/cache/src/wordpress.zip"; echo log > "$FA/build/opcache.log"
CONF='name = "slim-test"
main = "index.js"
compatibility_date = "2025-09-01"
compatibility_flags = ["nodejs_compat"]
rules = [{ type = "Data", globs = ["**/*.zip"], fallthrough = false }]
[assets]
directory = "build/public"'
printf '%s\n' "$CONF" > "$FA/wrangler.deploy.slim-test.toml"
dry() { # dry <dir> <config> <out>: a wrangler dry-run build of <dir>, the deploy's upload inputs in <out>
  (cd "$1" && "$WR" deploy --config "$2" --dry-run --outdir "$3") > "$3.log" 2>&1
}
shas() { (cd "$1" && find . -type f ! -name README.md ! -name '*.map' -exec shasum -a 256 {} + | sort -k2); }

dry "$FA" "$FA/wrangler.deploy.slim-test.toml" "$T/out1"; check "wrangler dry-run of the original app" "$?" 0
check "  it wrote the bundle and the site.zip, opcache.zip and wasm modules (the .js imports are inlined)" "$(shas "$T/out1" | wc -l | tr -d ' ')" 4

# The artifact: written by the real write_rollback_artifact, as after a good update.
APP=$FA
write_rollback_artifact wp-wfp-s-media ab96cafab127 > "$T/w.log" 2>&1
check "write_rollback_artifact stores it" "$(grep -c 'stored wp-wfp-s-media/_build/artifact/ab96cafab127.tar.gz' "$T/w.log")" 1
python3 -I "$WFP/rollback_artifact.py" pack "$FA" ab96cafab127 "$T/a.tgz" > /dev/null
names=$(python3 -I -c 'import sys, tarfile; print("\n".join(sorted(tarfile.open(sys.argv[1]).getnames())))' "$T/a.tgz")
check "the artifact holds no build/wordpress, build/cache or build log" "$(printf '%s\n' "$names" | grep -cE '^build/(wordpress|cache|opcache\.log)')" 0
check "  it holds the four imported build/ files and build/public" "$(printf '%s\n' "$names" | grep -cxE 'build/(site\.zip|opcache\.zip|build-id\.js|opcache-boot-index\.js|public/_pf/abc/boot-0\.zip|public/wp-includes/a\.css)')" 6
check "  it holds vendor/ and the root sources" "$(printf '%s\n' "$names" | grep -cxE 'vendor/php_8_3\.(wasm|js)|index\.js|helper\.mjs|package\.json')" 5

# The rollback, as site update runs it: fetch, place beside the app, deploy from there.
SAVED=$(mktemp -d "$T/saved.XXXX")
got=$(save_rollback_tree wp-wfp-s-media ab96cafab127 "$SAVED" 2> "$T/s.log"); check "save_rollback_tree fetches the artifact" "$got:$(grep -c "site's own artifact" "$T/s.log")" "ab96cafab127:1"
IFS=$'\t' read -r RBROOT RB RBWR <<< "$(rollback_deploy_dir "$SAVED")"
check "rollback_deploy_dir puts the tree at the app's own path in a mirror, with its own wrangler" "${RB#"$RBROOT"}:${RBWR#"$RBROOT"}" "/apps/b2-app:/deploy/wr"
check "  and the mirror carries obs_settings.py next to its deploy/wr (#1410: deploy/wr re-applies the log redaction)" "$([ -f "$RBROOT/deploy/wfp/obs_settings.py" ] && echo yes || echo no)" "yes"
check "  and deploy/lib/cf_retry.py, so the mirror's obs_settings.py can import it (#2078)" "$([ -f "$RBROOT/deploy/lib/cf_retry.py" ] && echo yes || echo no)" "yes"
check "  and the mirror's obs_settings.py runs from there (imports cf_retry; show with no token fails on the env, not the import)" "$(CLOUDFLARE_API_TOKEN=x python3 -I "$RBROOT/deploy/wfp/obs_settings.py" 2>&1 | grep -c ModuleNotFoundError)" "0"
check "  node_modules and deploy/tools are real copies, not links" "$([ -d "$RB/node_modules" ] && [ ! -L "$RB/node_modules" ] && [ -d "$RBROOT/deploy/tools/node_modules" ] && [ ! -L "$RBROOT/deploy/tools" ] && echo copies || echo links)" copies
check "  the mirror is not inside the app's root" "$([[ $RBROOT == "$ROOT"* ]] && echo inside || echo outside)" outside
cp "$FA/wrangler.deploy.slim-test.toml" "$RB/wrangler.rollback.toml"
WR=$RBWR dry "$RB" "$RB/wrangler.rollback.toml" "$T/out2"; check "wrangler dry-run of the rollback tree" "$?" 0
check "#507: the rollback's bundle and modules are byte-equal to the original deploy's" "$(shas "$T/out2")" "$(shas "$T/out1")"
check "  and its static assets are byte-equal" "$(shas "$RB/build/public")" "$(shas "$FA/build/public")"

# One changed byte of site.zip, and the bundle differs (#599). The fixture's byte
# 100 is X, so the old write of X was a no-op and this check read equal. Write a
# different byte, and check each step. A failure prints what this run saw.
fails_at=$fails
ino() { python3 -c 'import os,sys; print(os.stat(sys.argv[1]).st_ino)' "$1"; }
sha256f() { shasum -a 256 "$1" | awk '{print $1}'; }
o1=$(find "$T/out1" -type f -name '*-site.zip')
o1n=$(printf '%s\n' "$o1" | grep -c .) || true
check "control: out1 holds one site.zip module" "$o1n" 1
fa_i=$(ino "$FA/build/site.zip"); rb_i=$(ino "$RB/build/site.zip"); o1_i=$(ino "$o1")
check "control: the app, the rollback tree and out1 do not share site.zip's inode" \
  "$([ -n "$fa_i" ] && [ "$fa_i" != "$rb_i" ] && [ "$fa_i" != "$o1_i" ] && [ "$rb_i" != "$o1_i" ] && echo distinct || echo shared)" distinct
out3_before=$([ -e "$T/out3" ] && echo present || echo absent)
check "control: the out dir is fresh" "$out3_before" absent
zip_before=$(sha256f "$RB/build/site.zip")
mod_before=$(sha256f "$o1")
byte_before=$(python3 -c 'import sys; print(open(sys.argv[1],"rb").read()[100])' "$RB/build/site.zip")
if [ "$byte_before" = 88 ]; then newb=Y; else newb=X; fi
printf '%s' "$newb" | dd of="$RB/build/site.zip" bs=1 seek=100 conv=notrunc >"$T/dd.out" 2>"$T/dd.err"
ddrc=$?
zip_after=$(sha256f "$RB/build/site.zip")
byte_after=$(python3 -c 'import sys; print(open(sys.argv[1],"rb").read()[100])' "$RB/build/site.zip")
check "control: dd changed site.zip" "$ddrc:$([ "$zip_before" = "$zip_after" ] && echo same || echo changed)" "0:changed"
WR=$RBWR dry "$RB" "$RB/wrangler.rollback.toml" "$T/out3"
dryrc=$?
check "control: dry-run of the changed tree" "$dryrc" 0
o3=$(find "$T/out3" -type f -name '*-site.zip')
mod_after=$(sha256f "$o3")
check "control: out3's site.zip module is the changed file" "$mod_after" "$zip_after"
check "control: out3's site.zip module differs from the original" "$([ "$mod_after" = "$mod_before" ] && echo equal || echo differs)" differs
bundle=$([ "$(shas "$T/out3")" = "$(shas "$T/out1")" ] && echo equal || echo differs)
check "control: one changed byte in site.zip makes the bundle differ" "$bundle" differs
if [ "$fails" != "$fails_at" ]; then
  printf '  control saw: dd=%s byte %s to %s zip_before=%s zip_after=%s out3_before=%s dry=%s inode_fa=%s inode_rb=%s inode_out1=%s module_before=%s module_after=%s bundle=%s\n' \
    "$ddrc" "$byte_before" "$byte_after" "$zip_before" "$zip_after" "$out3_before" "$dryrc" "$fa_i" "$rb_i" "$o1_i" "$mod_before" "$mod_after" "$bundle"
  printf '  dd stderr: %s\n' "$(tr '\n' ' ' < "$T/dd.err")"
fi
# The #466 way (a temp dir elsewhere, node_modules linked) differs in path strings: why the tree moves.
O=$(mktemp -d "$T/elsewhere/x.XXXX" 2>/dev/null || { mkdir -p "$T/elsewhere/deep/er"; mktemp -d "$T/elsewhere/deep/er/x.XXXX"; })
python3 -I "$WFP/rollback_artifact.py" get wp-wfp-s-media ab96cafab127 "$O" > /dev/null; ln -s "$FA/node_modules" "$O/node_modules"; cp "$FA/wrangler.deploy.slim-test.toml" "$O/w.toml"
dry "$O" "$O/w.toml" "$T/out4"
check "control: from a temp dir elsewhere with a linked node_modules, index.js differs" "$(cmp -s "$T/out4/index.js" "$T/out1/index.js" && echo equal || echo differs)" differs
rm -rf "$RBROOT"

# pack refuses a build that lacks a file a source imports, and finds a dynamic import().
rm "$FA/build/opcache-boot-index.js"
python3 -I "$WFP/rollback_artifact.py" pack "$FA" ab96cafab127 "$T/b.tgz" > /dev/null 2> "$T/p.err"; check "pack refuses a build without an imported file" "$?:$(grep -c 'imports build/opcache-boot-index.js, which the build did not make' "$T/p.err")" "1:1"
echo 'export default 1;' > "$FA/build/opcache-boot-index.js"; echo 'export const lazy = () => import("./build/late.js");' > "$FA/late.mjs"; echo 'export default 2;' > "$FA/build/late.js"
python3 -I "$WFP/rollback_artifact.py" pack "$FA" ab96cafab127 "$T/c.tgz" > /dev/null
check "pack takes a file a dynamic import() names" "$(python3 -I -c 'import sys, tarfile; print(int("build/late.js" in tarfile.open(sys.argv[1]).getnames()))' "$T/c.tgz")" 1
# The real sources: the scan finds every ./build/ import of runtime.
want=$(cd "$REPO/runtime" && grep -hoE "['\"]\./build/[^'\"]+['\"]" ./*.js ./*.mjs | tr -d "'\"" | sed 's|^\./build/||' | sort -u | tr '\n' ' ')
got=$(python3 -I -c 'import os, sys; sys.dont_write_bytecode = True; sys.path.insert(0, sys.argv[1]); import rollback_artifact as r; a = sys.argv[2]; print(" ".join(r.build_imports(a, sorted(n for n in os.listdir(a) if r.TOP_RE.match(n)))) + " ")' "$WFP" "$REPO/runtime")
check "the scan finds every ./build/ import of the real b-dosql sources ($want)" "$got" "$want"
echo "$fails failing check(s)"
[ "$fails" = 0 ]
