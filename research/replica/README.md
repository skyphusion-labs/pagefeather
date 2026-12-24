# Disposable b-dosql reader benchmark

Use a fresh isolated checkout and disposable resources only. The harness permits synthetic writes.
Give the two Worker secrets SPIKE_TOKEN and LOAD_KEY independent random values. Use the operator
key for setup. The load key permits a fixed set of test operations. Do not attach real site data.

Build the store once from the repository root for both arms.

```sh
set -e
(cd runtime && npm ci --ignore-scripts && bash prepare.sh && ENGINE=b-dosql WOO=1 bash build.sh)
python3 research/replica/seed.py
(
  cd runtime
  export WOO_ACTIVE=1 DEV_ENV=dosql-local OPCACHE_REMOTE=1 SITE_REMOTE=1
  source ../deploy/lib/remote-packs.sh
  bash opcache.sh
  remote_pack_build 1
  mkdir build/trial-assets
  cp -R build/public/_pf build/trial-assets/
)
python3 research/replica/baseline.py "$S/baseline"
```

The staged control uses the two runtime modules from 0be6682f. Both builds use the
same plugin, assets, harness, L1 object cache and 16 readers. Give each deployment
its own database. Upgrade the same store between trials. Render the WfP scripts
with `wfp.py NAMESPACE KV_ID - OUTPUT` for each arm. Require a 404 for anonymous
access to the actual site-hot.zip asset before testing.

Set S to a private directory containing tokens.json with both keys. From this
directory in the repository, run `python3 woo.py HOST` to install and seed 160
products. Use `resume` after activation or `recheck` after upgrading. Check the
Store API cart and cash-on-delivery checkout using `python3 shop.py HOST`.
This buys two units of SKU 9 and checks order state, total and remaining stock.
Run `python3 prime.py HOST` to set the first eight SKUs to Version6 and warm the pool.

Before a load window run `S=$S python3 warm.py HOST warm.jsonl` (#4379). A reader
keeps its object cache only in memory, and an idle object can lose it after about
10 s, so the reads go at the same time, one for each reader. Each line holds the
time, duration, reader, object id and hits of one read. Go on only if it exits 0:
a read had a cache hit on an object that had served an earlier read, no read
failed or fell back to the primary, and each reader served a read. Check also
that `longestIdle` is a few seconds. The cron settings stay as they ship; a cron
write empties each reader cache once, so a few reads without hits are expected.
`python3 warm_test.py` tests the client with no network.

The client provides hosts (woo and wide to hostname), product_ids (the JSON list
in S/HOST.ids), product_id (the first id), reader_count, key, plan and temporary
write-only result URLs to load.py. Use a separate client per deployment. Plan
`[["woo",100,45],["woo",100,45],["wide",100,120]]` runs two single-product trials
then rotates eight products for two minutes. Each holds 96 readers and four
writers. Writes are paired SQL edits through WordPress. Checkout is separate.
The client resets the initial version between runs. Count valid responses in
the admission window and report latency including drain. Check every result
with `python3 check_history.py RESULT.json`. Each product must have a serial
order consistent with real time, beginning at Version6.

After load, run `python3 recover.py HOST` on the disposable site only. It pins
one replica while another observes 34 commits, restarts a replica and the
primary, then interrupts transfer after capture. Check the post-restart
version, full image reload and rollback. Fault injection exists only in this
gated research harness. Never point it at a live customer database.

## Separate timing probe

The normal Worker clock can stand still through a PHP turn. The gateway
and object can also disagree about time. Negative inbox values and zeros
from that clock cannot explain client latency. For a separate diagnostic
run only, use `python3 research/replica/probe.py SOURCE EMPTY_DESTINATION`
with a built control or candidate source tree and a new destination path.
Deploy the generated WfP user script to the disposable namespace. Repeat
the hot-product test after priming. No new binding is needed. The harness
uses a separate object named trial-clock. All timestamps come from that
one object. The probe takes two readings before requesting the lock, one
at grant and one after the whole PHP turn, including frame processing.

The client records floorMs (back-to-back clock calls), queueMs (until
grant) and turnMs (through completion). Every interval includes observer
overhead. None measures pure CPU time. Keep diagnostic timings separate
from the uninstrumented throughput results. Require coherent timestamps
and a positive control before interpreting them.
