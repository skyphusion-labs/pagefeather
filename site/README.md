# pagefeather.dev marketing site

The live marketing theme for [www.pagefeather.dev](https://www.pagefeather.dev/) lives in a separate repository:

**https://github.com/skyphusion-labs/pagefeather-dev**

Do not add the theme tree back here. The product mark for this engine README is a copy at [assets/logo.svg](assets/logo.svg). The source of truth for the mark is in the marketing repository (`assets/logo.svg` there, and `wp-content/themes/pagefeather-site/assets/img/mark.svg` in the theme).

## Deploy

Worker IaC and `deploy/deploy.sh` stay in this engine repository. No zone change without a CR issue.

The live site has no Terraform state (the clone that made it is gone), and `deploy.sh` without state refuses to deploy over an existing Worker (#2235). Redeploy the theme with `CODE_ONLY=1`: it builds and uploads the code and the theme, and skips Terraform, the secrets and the install. The live Worker has no R2 media bucket, so `MEDIA=0`.

Clone the marketing repository, then import the theme from that checkout:

```sh
MARKETING=/path/to/pagefeather-dev

CODE_ONLY=1 IMPORT_CONTENT="$MARKETING/wp-content" IMPORT_THEMES=pagefeather-site \
  VARIANT=b-dosql LOCATION=enam MEDIA=0 WOO_ACTIVE=0 BENCH=0 \
  OPCACHE_REMOTE=1 SITE_REMOTE=1 \
  SITE_ORIGIN=https://www.pagefeather.dev MAIL_FROM=wordpress@www.pagefeather.dev \
  NAME=pagefeather ./deploy/deploy.sh
```

Run it with `DRY_RUN=1` first and compare the vars and bindings in `runtime/wrangler.deploy.pagefeather.toml` with the live Worker's active version. Then deploy, and purge the host `www.pagefeather.dev` on the zone: guest HTML is cached at the zone for `PAGE_CACHE_ZONE_TTL` seconds, and purge on publish is unbuilt here (below). The theme is already active; a code-only deploy does not change it. The full steps are in the pagefeather-dev README. Measured 2026-12-14 (the 0.5.0 site update): the dry run matched the live bindings, and the deploy exited 0.

## Zone edge cache (CR #1461)

Guest HTML on `www.pagefeather.dev` uses the zone Cache Rules in
[deploy/zone](../deploy/zone/). The life of a page at the zone comes from the
Worker: add `PAGE_CACHE_ZONE_TTL=31536000` to the deploy command above. Without
it the zone gives no useful hit. For the first change from `EDGE_TTL`: deploy the
Worker, run the command below, then purge the host once.

```sh
CLOUDFLARE_API_TOKEN=... \
  ACCOUNT_ID=fabcb25d9c7eb087110ec474a03e50d2 \
  ZONE_ID=ed4aedb29f0a0f498ff756de2b5a72c4 \
  HOSTNAME=www.pagefeather.dev \
  WORKER_SERVICE=pagefeather \
  ./deploy/zone/apply.sh
```

The first Durable Object hit pays TTFB. After that the edge should serve
anonymous guests.

### Purge on update: UNBUILT

Purge-on-publish is **UNBUILT** for this product site. A content change can stay
stale at the edge until `PAGE_CACHE_ZONE_TTL` ends, or until someone purges by hand. Do not
claim automatic purge for www.pagefeather.dev yet. Customer auto-apply of cache
rules is later. This apply is the marketing site only.

## Privacy

The product site collects no Cloudflare Web Analytics / Insights. The zone
setting `rum` stays off. The marketing theme does not embed
`static.cloudflareinsights.com` or a `data-cf-beacon` script. Zone apply keeps
RUM off; see [deploy/zone/README.md](../deploy/zone/README.md#web-analytics-rum-stays-off).

## Cutover

Removing the theme from this repository does not change the live Worker by itself. The theme already on www.pagefeather.dev stays until the next deploy that runs with `IMPORT_CONTENT` from pagefeather-dev (or another path that still holds the theme). Keep a marketing checkout ready before that deploy.
