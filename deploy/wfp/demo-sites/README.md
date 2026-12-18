# deploy/wfp/demo-sites

One file per public demo site. Presence means the next WfP config render sets `DEMO_LOCK=on`, which locks code changes in wp-admin and shows the framework and database-variant notice on the home page. These markers contain no settings and no secrets.

Demo and marketing sites (pagefeather.dev, wispress.dev, ggc.sh and the shopdemo store) live on the production Cloudflare account, never on a test account (Conrad, 2026-12-18). `shopdemo` is the sm1218 demo store at https://shopdemo.ggc.sh. `shopdemo-sm1218` is the earlier copy of it on the test account `32ce15b8`, kept by Conrad's decision of 2026-12-18; the rule applies to new demos.
